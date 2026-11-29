// backend/services/quizAutoCreditor.js

const db = require('../database');

function startQuizAutoCreditor() {
  setInterval(async () => {
    try {
      // Find all submissions waiting and timer expired
      const nowIso = new Date().toISOString();
      const sql = `
        SELECT s.*, u.id as user_id, u.balance 
        FROM quiz_task_submissions s
        JOIN users u ON s.user_id = u.id
        WHERE s.status = 'WAITING' 
          AND s.is_reward_credited = 0 
          AND s.timer_expires_at <= datetime('now')
        LIMIT 10
      `;

      db.all(sql, [], (err, rows) => {
        if (err || !rows || rows.length === 0) return;

        rows.forEach((sub) => {
          const rewardAmount = sub.reward_coins;
          const refId = `QUIZ_TASK_${sub.quiz_type}_SUB_${sub.id}`;

          db.serialize(() => {
            db.run('BEGIN IMMEDIATE TRANSACTION');

            // 1. Credit wallet
            db.run(
              `UPDATE users 
               SET balance = balance + ?, 
                   total_coins_earned = COALESCE(total_coins_earned, 0) + ? 
               WHERE id = ?`,
              [rewardAmount, rewardAmount, sub.user_id]
            );

            // 2. Insert transaction
            db.run(
              `INSERT INTO transactions (user_id, type, amount, reference_id) 
               VALUES (?, 'QUIZ_TASK_REWARD', ?, ?)`,
              [sub.user_id, rewardAmount, refId]
            );

            // 3. Mark submission as CREDITED
            db.run(
              `UPDATE quiz_task_submissions 
               SET status = 'CREDITED', 
                   is_reward_credited = 1, 
                   credited_at = CURRENT_TIMESTAMP 
               WHERE id = ?`,
              [sub.id]
            );

            // 4. Mark session COMPLETED
            db.run(
              `UPDATE quiz_sessions 
               SET status = 'COMPLETED', 
                   completed_at = CURRENT_TIMESTAMP 
               WHERE id = ?`,
              [sub.session_id]
            );

            db.run('COMMIT', (commitErr) => {
              if (!commitErr) {
                console.log(
                  `⏱️ [QUIZ AUTO-CREDIT] +${rewardAmount} coins credited to User ${sub.user_id} for ${sub.quiz_type} Task (Submission #${sub.id})`
                );
              }
            });
          });
        });
      });
    } catch (e) {
      console.error('[QUIZ AUTO CREDITOR EXCEPTION]', e);
    }
  }, 10 * 1000); // Check every 10 seconds
}

module.exports = { startQuizAutoCreditor };
