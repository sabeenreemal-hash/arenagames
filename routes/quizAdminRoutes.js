// backend/routes/quizAdminRoutes.js

const express = require('express');
const router = express.Router();
const db = require('../database');

// ---------------------------------------------------------------------------
// 1. GET /api/admin/quiz/stats
// Comprehensive metrics for the Quiz Dashboard
// ---------------------------------------------------------------------------
router.get('/stats', (req, res) => {
  const stats = {};

  db.serialize(() => {
    db.get('SELECT COUNT(*) as count FROM quiz_sessions', (err, r) => {
      stats.totalSessions = (r && r.count) || 0;
    });

    db.get("SELECT COUNT(*) as count FROM quiz_sessions WHERE quiz_type = 'TYPE_A'", (err, r) => {
      stats.totalTypeA = (r && r.count) || 0;
    });

    db.get("SELECT COUNT(*) as count FROM quiz_sessions WHERE quiz_type = 'TYPE_B'", (err, r) => {
      stats.totalTypeB = (r && r.count) || 0;
    });

    db.get('SELECT COUNT(*) as count FROM quiz_task_submissions', (err, r) => {
      stats.totalSubmittedTasks = (r && r.count) || 0;
    });

    db.get("SELECT COUNT(*) as count FROM quiz_task_submissions WHERE status = 'WAITING'", (err, r) => {
      stats.waitingTasks = (r && r.count) || 0;
    });

    db.get("SELECT COUNT(*) as count FROM quiz_task_submissions WHERE status = 'CREDITED'", (err, r) => {
      stats.creditedTasks = (r && r.count) || 0;
    });

    db.get("SELECT COUNT(*) as count FROM quiz_task_submissions WHERE status = 'APPROVED'", (err, r) => {
      stats.approvedTasks = (r && r.count) || 0;
    });

    db.get("SELECT COUNT(*) as count FROM quiz_task_submissions WHERE status = 'REJECTED'", (err, r) => {
      stats.rejectedTasks = (r && r.count) || 0;
    });

    db.get(
      "SELECT COALESCE(SUM(amount), 0) as total FROM transactions WHERE type IN ('QUIZ_QUESTION_REWARD', 'QUIZ_TASK_REWARD')",
      (err, r) => {
        stats.totalCoinsDistributed = (r && r.total) || 0;
      }
    );

    db.get('SELECT COUNT(DISTINCT user_id) as count FROM quiz_sessions', (err, r) => {
      stats.totalActiveUsers = (r && r.count) || 0;
      res.json(stats);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. GET /api/admin/quiz/submissions
// Filter submissions by admin ('Ruby', 'Subash', 'Sabeen', 'ALL') & status
// ---------------------------------------------------------------------------
router.get('/submissions', (req, res) => {
  const { admin, status } = req.query;

  let sql = `
    SELECT 
      s.*, 
      u.username, 
      u.email, 
      u.balance,
      t.title as task_title
    FROM quiz_task_submissions s
    JOIN users u ON s.user_id = u.id
    JOIN quiz_tasks t ON s.task_id = t.id
    WHERE 1=1
  `;
  const params = [];

  if (admin && admin !== 'ALL') {
    sql += ` AND s.assigned_admin = ?`;
    params.push(admin);
  }

  if (status && status !== 'ALL') {
    sql += ` AND s.status = ?`;
    params.push(status);
  }

  sql += ` ORDER BY s.id DESC LIMIT 100`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to retrieve submissions' });
    res.json(rows || []);
  });
});

// ---------------------------------------------------------------------------
// 3. POST /api/admin/quiz/submissions/:id/approve
// Approves task proof
// ---------------------------------------------------------------------------
router.post('/submissions/:id/approve', (req, res) => {
  const subId = req.params.id;
  const reviewer = req.body.reviewer || 'Ruby';

  db.get('SELECT * FROM quiz_task_submissions WHERE id = ?', [subId], (err, sub) => {
    if (err || !sub) return res.status(404).json({ error: 'Submission not found' });
    if (sub.status === 'APPROVED') return res.json({ success: true, message: 'Already approved' });

    db.serialize(() => {
      db.run('BEGIN TRANSACTION');

      // If for any reason the 5-min timer hasn't credited yet, credit it now
      if (sub.is_reward_credited === 0) {
        db.run(
          `UPDATE users 
           SET balance = balance + ?, 
               total_coins_earned = COALESCE(total_coins_earned, 0) + ? 
           WHERE id = ?`,
          [sub.reward_coins, sub.reward_coins, sub.user_id]
        );

        db.run(
          `INSERT INTO transactions (user_id, type, amount, reference_id) 
           VALUES (?, 'QUIZ_TASK_REWARD', ?, ?)`,
          [sub.user_id, sub.reward_coins, `QUIZ_TASK_${sub.quiz_type}_SUB_${sub.id}`]
        );
      }

      db.run(
        `UPDATE quiz_task_submissions 
         SET status = 'APPROVED', 
             is_reward_credited = 1, 
             reviewed_by = ?, 
             reviewed_at = CURRENT_TIMESTAMP 
         WHERE id = ?`,
        [reviewer, subId]
      );

      db.run(
        `UPDATE quiz_sessions 
         SET status = 'COMPLETED', 
             completed_at = CURRENT_TIMESTAMP 
         WHERE id = ?`,
        [sub.session_id]
      );

      db.run('COMMIT', (commitErr) => {
        if (commitErr) return res.status(500).json({ error: 'Approval commit failed' });
        res.json({ success: true, message: 'Submission approved successfully!' });
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 4. POST /api/admin/quiz/submissions/:id/reject
// Rejects task proof and deducts credited coins from user's wallet
// ---------------------------------------------------------------------------
router.post('/submissions/:id/reject', (req, res) => {
  const subId = req.params.id;
  const { reason, reviewer } = req.body;

  if (!reason || !reason.trim()) {
    return res.status(400).json({ error: 'Rejection reason is required.' });
  }

  db.get('SELECT * FROM quiz_task_submissions WHERE id = ?', [subId], (err, sub) => {
    if (err || !sub) return res.status(404).json({ error: 'Submission not found' });
    if (sub.status === 'REJECTED') {
      return res.status(400).json({ error: 'Submission is already rejected.' });
    }

    db.serialize(() => {
      db.run('BEGIN TRANSACTION');

      // Deduct coins if they were already auto-credited or previously credited
      if (sub.is_reward_credited === 1) {
        db.run(
          `UPDATE users 
           SET balance = balance - ? 
           WHERE id = ?`,
          [sub.reward_coins, sub.user_id]
        );

        db.run(
          `INSERT INTO transactions (user_id, type, amount, reference_id) 
           VALUES (?, 'QUIZ_TASK_REJECTED_DEDUCTION', ?, ?)`,
          [sub.user_id, -sub.reward_coins, `DEDUCT_SUB_${sub.id}`]
        );
      }

      db.run(
        `UPDATE quiz_task_submissions 
         SET status = 'REJECTED', 
             rejection_reason = ?, 
             reviewed_by = ?, 
             reviewed_at = CURRENT_TIMESTAMP 
         WHERE id = ?`,
        [reason.trim(), reviewer || 'Admin', subId]
      );

      db.run('COMMIT', (commitErr) => {
        if (commitErr) return res.status(500).json({ error: 'Rejection failed' });
        res.json({
          success: true,
          message: `Submission rejected. ${sub.is_reward_credited === 1 ? 'Deducted ' + sub.reward_coins + ' coins from wallet.' : ''}`,
        });
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 5. POST /api/admin/quiz/submissions/:id/reassign
// Super Admin Reassignment
// ---------------------------------------------------------------------------
router.post('/submissions/:id/reassign', (req, res) => {
  const subId = req.params.id;
  const { targetAdmin } = req.body;

  if (!['Ruby', 'Subash', 'Sabeen'].includes(targetAdmin)) {
    return res.status(400).json({ error: 'Invalid reviewer name' });
  }

  db.run(
    `UPDATE quiz_task_submissions SET assigned_admin = ? WHERE id = ?`,
    [targetAdmin, subId],
    (err) => {
      if (err) return res.status(500).json({ error: 'Reassignment failed' });
      res.json({ success: true, message: `Reassigned to ${targetAdmin}` });
    }
  );
});

// ---------------------------------------------------------------------------
// 6. Question Management (CRUD)
// ---------------------------------------------------------------------------
router.get('/questions', (req, res) => {
  db.all('SELECT * FROM quiz_questions ORDER BY id DESC', (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to fetch questions' });
    res.json(rows || []);
  });
});

router.post('/questions', (req, res) => {
  const { category, questionText, optionA, optionB, optionC, optionD, correctOption, quizType } = req.body;

  if (!questionText || !optionA || !optionB || !optionC || !optionD || !correctOption) {
    return res.status(400).json({ error: 'All fields are required.' });
  }

  db.run(
    `INSERT INTO quiz_questions (category, question_text, option_a, option_b, option_c, option_d, correct_option, quiz_type, is_active) 
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [category || 'MATH', questionText, optionA, optionB, optionC, optionD, correctOption, quizType || 'ALL'],
    function (err) {
      if (err) return res.status(500).json({ error: 'Failed to insert question' });
      res.json({ success: true, questionId: this.lastID });
    }
  );
});

router.put('/questions/:id', (req, res) => {
  const qId = req.params.id;
  const { category, questionText, optionA, optionB, optionC, optionD, correctOption, quizType, isActive } = req.body;

  db.run(
    `UPDATE quiz_questions 
     SET category = COALESCE(?, category),
         question_text = COALESCE(?, question_text),
         option_a = COALESCE(?, option_a),
         option_b = COALESCE(?, option_b),
         option_c = COALESCE(?, option_c),
         option_d = COALESCE(?, option_d),
         correct_option = COALESCE(?, correct_option),
         quiz_type = COALESCE(?, quiz_type),
         is_active = COALESCE(?, is_active)
     WHERE id = ?`,
    [category, questionText, optionA, optionB, optionC, optionD, correctOption, quizType, isActive, qId],
    (err) => {
      if (err) return res.status(500).json({ error: 'Failed to update question' });
      res.json({ success: true, message: 'Question updated successfully' });
    }
  );
});

router.delete('/questions/:id', (req, res) => {
  db.run('DELETE FROM quiz_questions WHERE id = ?', [req.params.id], (err) => {
    if (err) return res.status(500).json({ error: 'Failed to delete question' });
    res.json({ success: true, message: 'Question deleted' });
  });
});

// ---------------------------------------------------------------------------
// 7. Task Management (CRUD)
// ---------------------------------------------------------------------------
router.get('/tasks', (req, res) => {
  db.all('SELECT * FROM quiz_tasks ORDER BY id DESC', (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to fetch tasks' });
    res.json(rows || []);
  });
});

router.post('/tasks', (req, res) => {
  const { title, description, instructions, quizType, rewardCoins, isActive } = req.body;

  db.run(
    `INSERT INTO quiz_tasks (title, description, instructions, quiz_type, reward_coins, is_active) 
     VALUES (?, ?, ?, ?, ?, ?)`,
    [title, description, instructions, quizType, rewardCoins || 100, isActive ?? 1],
    function (err) {
      if (err) return res.status(500).json({ error: 'Failed to create task' });
      res.json({ success: true, taskId: this.lastID });
    }
  );
});

router.put('/tasks/:id', (req, res) => {
  const taskId = req.params.id;
  const { title, description, instructions, quizType, rewardCoins, isActive } = req.body;

  db.run(
    `UPDATE quiz_tasks 
     SET title = COALESCE(?, title),
         description = COALESCE(?, description),
         instructions = COALESCE(?, instructions),
         quiz_type = COALESCE(?, quiz_type),
         reward_coins = COALESCE(?, reward_coins),
         is_active = COALESCE(?, is_active)
     WHERE id = ?`,
    [title, description, instructions, quizType, rewardCoins, isActive, taskId],
    (err) => {
      if (err) return res.status(500).json({ error: 'Failed to update task' });
      res.json({ success: true, message: 'Task updated successfully' });
    }
  );
});

module.exports = router;
