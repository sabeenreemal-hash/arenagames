// backend/routes/quizAdminRoutes.js

const express = require('express');
const router = express.Router();
const db = require('../database');

// ---------------------------------------------------------------------------
// 1. Stats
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

    db.get('SELECT COUNT(*) as count FROM quiz_26_submissions', (err, r) => {
      stats.totalSubmittedTasks = (r && r.count) || 0;
    });

    db.get("SELECT COUNT(*) as count FROM quiz_26_submissions WHERE status = 'PENDING'", (err, r) => {
      stats.pendingTasks = (r && r.count) || 0;
    });

    db.get("SELECT COUNT(*) as count FROM quiz_26_submissions WHERE status = 'APPROVED'", (err, r) => {
      stats.approvedTasks = (r && r.count) || 0;
    });

    db.get("SELECT COUNT(*) as count FROM quiz_26_submissions WHERE status = 'REJECTED'", (err, r) => {
      stats.rejectedTasks = (r && r.count) || 0;
    });

    db.get(
      "SELECT COALESCE(SUM(amount), 0) as total FROM transactions WHERE type = 'QUIZ_TASK_REWARD'",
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
// 2. Submissions List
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
    FROM quiz_26_submissions s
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
    if (err) return res.status(500).json({ error: 'Failed to retrieve submissions: ' + err.message });
    res.json(rows || []);
  });
});

// ---------------------------------------------------------------------------
// 3. Approve -> Coins are retained (NOT MINUSED)
// ---------------------------------------------------------------------------
router.post('/submissions/:id/approve', (req, res) => {
  const subId = req.params.id;
  const reviewer = req.body.reviewer || 'Admin';

  db.get('SELECT * FROM quiz_26_submissions WHERE id = ?', [subId], (err, sub) => {
    if (err || !sub) return res.status(404).json({ error: 'Submission not found' });
    if (sub.status === 'APPROVED') return res.json({ success: true, message: 'Already approved' });

    db.serialize(() => {
      db.run('BEGIN TRANSACTION');

      // Coins were already given on submit, so no deduction and no duplicate addition
      db.run(
        `UPDATE quiz_26_submissions 
         SET status = 'APPROVED', 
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
        if (commitErr) return res.status(500).json({ error: 'Approval failed' });
        console.log(`✅ [APPROVED] Submission #${subId} approved. User retains +${sub.reward_coins} coins.`);
        res.json({ success: true, message: `Approved! User keeps their ${sub.reward_coins} coins.` });
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Reject -> DEDUCTS 100 OR 50 COINS & ALLOWS RETRY
// ---------------------------------------------------------------------------
router.post('/submissions/:id/reject', (req, res) => {
  const subId = req.params.id;
  const reviewer = req.body.reviewer || 'Admin';
  const reason = req.body.reason || 'Incorrect answer';

  db.get('SELECT * FROM quiz_26_submissions WHERE id = ?', [subId], (err, sub) => {
    if (err || !sub) return res.status(404).json({ error: 'Submission not found' });
    if (sub.status === 'REJECTED') return res.json({ success: true, message: 'Already rejected' });

    db.serialize(() => {
      db.run('BEGIN TRANSACTION');

      // 1. Deduct the coins that were granted on submit
      db.run(
        `UPDATE users 
         SET balance = balance - ?, 
             total_coins_earned = MAX(0, COALESCE(total_coins_earned, 0) - ?) 
         WHERE id = ?`,
        [sub.reward_coins, sub.reward_coins, sub.user_id]
      );

      // 2. Log deduction transaction
      db.run(
        `INSERT INTO transactions (user_id, type, amount, reference_id) 
         VALUES (?, 'QUIZ_TASK_DEDUCTION', ?, ?)`,
        [sub.user_id, -sub.reward_coins, `DEDUCT_SUB_${sub.id}`]
      );

      // 3. Mark as rejected so user can retry
      db.run(
        `UPDATE quiz_26_submissions 
         SET status = 'REJECTED', 
             is_reward_credited = 0,
             rejection_reason = ?, 
             reviewed_by = ?, 
             reviewed_at = CURRENT_TIMESTAMP 
         WHERE id = ?`,
        [reason, reviewer, subId]
      );

      db.run('COMMIT', (commitErr) => {
        if (commitErr) return res.status(500).json({ error: 'Rejection failed' });
        console.log(`❌ [REJECTED] Submission #${subId} rejected. -${sub.reward_coins} coins deducted from User ${sub.user_id}.`);
        res.json({
          success: true,
          message: `Answer rejected. -${sub.reward_coins} coins deducted. User can retry.`,
        });
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 5. 26th Quiz Questions Pool CRUD
// ---------------------------------------------------------------------------
router.get('/26-questions', (req, res) => {
  db.all('SELECT * FROM quiz_26_questions ORDER BY id DESC', (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to fetch questions' });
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
// 6. Standard Questions Pool (1–25)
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
