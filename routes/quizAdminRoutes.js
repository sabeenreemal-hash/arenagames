// backend/routes/quizAdminRoutes.js

const express = require('express');
const router = express.Router();
const db = require('../database');

// ---------------------------------------------------------------------------
// 1. GET /api/admin/quiz/stats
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

    db.get("SELECT COUNT(*) as count FROM quiz_task_submissions WHERE status = 'PENDING'", (err, r) => {
      stats.pendingTasks = (r && r.count) || 0;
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
// Review queue: compares user's chosen option with the correct option
// ---------------------------------------------------------------------------
router.get('/submissions', (req, res) => {
  const { admin, status } = req.query;

  let sql = `
    SELECT 
      s.*, 
      u.username, 
      u.email,
      q.correct_option,
      q.option_a, q.option_b, q.option_c, q.option_d
    FROM quiz_task_submissions s
    JOIN users u ON s.user_id = u.id
    LEFT JOIN quiz_26_questions q ON s.question_id = q.id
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
// Approves Question 26 and immediately credits wallet
// ---------------------------------------------------------------------------
router.post('/submissions/:id/approve', (req, res) => {
  const subId = req.params.id;
  const reviewer = req.body.reviewer || 'Ruby';

  db.get('SELECT * FROM quiz_task_submissions WHERE id = ?', [subId], (err, sub) => {
    if (err || !sub) return res.status(404).json({ error: 'Submission not found' });
    if (sub.status === 'APPROVED') return res.json({ success: true, message: 'Already approved' });

    db.serialize(() => {
      db.run('BEGIN TRANSACTION');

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
        [sub.user_id, sub.reward_coins, `QUIZ_26_SUB_${sub.id}`]
      );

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
        res.json({ success: true, message: `Approved! +${sub.reward_coins} coins credited to user.` });
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 4. POST /api/admin/quiz/submissions/:id/reject
// Rejects Question 26 (Allows user to immediately re-apply!)
// ---------------------------------------------------------------------------
router.post('/submissions/:id/reject', (req, res) => {
  const subId = req.params.id;
  const { reason, reviewer } = req.body;

  db.run(
    `UPDATE quiz_task_submissions 
     SET status = 'REJECTED', 
         rejection_reason = ?, 
         reviewed_by = ?, 
         reviewed_at = CURRENT_TIMESTAMP 
     WHERE id = ?`,
    [reason || 'Incorrect answer selected. Please choose the correct option and re-apply.', reviewer || 'Admin', subId],
    (err) => {
      if (err) return res.status(500).json({ error: 'Rejection failed' });
      res.json({ success: true, message: 'Answer marked rejected. User can now re-apply.' });
    }
  );
});

// ---------------------------------------------------------------------------
// 5. POST /api/admin/quiz/submissions/:id/reassign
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
// 6. Question 26 Pool CRUD
// ---------------------------------------------------------------------------
router.get('/26-questions', (req, res) => {
  db.all('SELECT * FROM quiz_26_questions ORDER BY id DESC', (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to fetch Question 26 items' });
    res.json(rows || []);
  });
});

router.post('/26-questions', (req, res) => {
  const { quizType, questionText, optionA, optionB, optionC, optionD, correctOption, rewardCoins } = req.body;

  if (!questionText || !optionA || !optionB || !optionC || !optionD || !correctOption) {
    return res.status(400).json({ error: 'All fields are required.' });
  }

  db.run(
    `INSERT INTO quiz_26_questions (quiz_type, question_text, option_a, option_b, option_c, option_d, correct_option, reward_coins, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [quizType || 'ALL', questionText, optionA, optionB, optionC, optionD, correctOption, rewardCoins || 100],
    function (err) {
      if (err) return res.status(500).json({ error: 'Failed to insert Question 26' });
      res.json({ success: true, questionId: this.lastID });
    }
  );
});

router.delete('/26-questions/:id', (req, res) => {
  db.run('DELETE FROM quiz_26_questions WHERE id = ?', [req.params.id], (err) => {
    if (err) return res.status(500).json({ error: 'Failed to delete Question 26' });
    res.json({ success: true, message: 'Question 26 deleted' });
  });
});

// ---------------------------------------------------------------------------
// 7. Standard Questions (1–25) Pool CRUD
// ---------------------------------------------------------------------------
router.get('/questions', (req, res) => {
  db.all('SELECT * FROM quiz_questions ORDER BY id DESC', (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to fetch questions' });
    res.json(rows || []);
  });
});

router.post('/questions', (req, res) => {
  const { category, questionText, optionA, optionB, optionC, optionD, correctOption, quizType } = req.body;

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

router.delete('/questions/:id', (req, res) => {
  db.run('DELETE FROM quiz_questions WHERE id = ?', [req.params.id], (err) => {
    if (err) return res.status(500).json({ error: 'Failed to delete question' });
    res.json({ success: true, message: 'Question deleted' });
  });
});

module.exports = router;
