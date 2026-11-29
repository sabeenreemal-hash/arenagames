// backend/routes/quizRoutes.js

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../database');
const authenticateToken = require('../middleware/auth');

// Nepal Standard Time (UTC+5:45) Helper
function getNepalDateStr() {
  const d = new Date();
  const utc = d.getTime() + d.getTimezoneOffset() * 60000;
  const nepalTime = new Date(utc + 5.75 * 3600000);
  return nepalTime.toISOString().split('T')[0];
}

// 3-Admin Atomic Rotation: Ruby (0) -> Subash (1) -> Sabeen (2)
const ADMIN_ROTATION = ['Ruby', 'Subash', 'Sabeen'];

function getNextAssignedAdmin(callback) {
  db.serialize(() => {
    db.run('BEGIN IMMEDIATE TRANSACTION');
    db.get('SELECT last_index FROM quiz_admin_rotation WHERE id = 1', (err, row) => {
      if (err) {
        db.run('ROLLBACK');
        return callback(ADMIN_ROTATION[0]);
      }
      const currentIndex = row ? row.last_index : 0;
      const nextIndex = (currentIndex + 1) % ADMIN_ROTATION.length;
      const assignedAdmin = ADMIN_ROTATION[currentIndex];

      db.run('UPDATE quiz_admin_rotation SET last_index = ? WHERE id = 1', [nextIndex], (upErr) => {
        if (upErr) {
          db.run('ROLLBACK');
          return callback(assignedAdmin);
        }
        db.run('COMMIT');
        callback(assignedAdmin);
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 1. GET /api/quiz/home-status
// ---------------------------------------------------------------------------
router.get('/home-status', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const todayNepal = getNepalDateStr();

  const querySessions = `
    SELECT * FROM quiz_sessions 
    WHERE user_id = ? AND status IN ('IN_PROGRESS', 'QUESTIONS_COMPLETED', 'TASK_SUBMITTED')
  `;

  db.all(querySessions, [userId], (err, activeSessions) => {
    if (err) return res.status(500).json({ error: 'Database check failed' });

    const countSql = `
      SELECT quiz_type, COUNT(*) as count 
      FROM quiz_sessions 
      WHERE user_id = ? AND session_date = ? AND status IN ('TASK_SUBMITTED', 'COMPLETED')
      GROUP BY quiz_type
    `;

    db.all(countSql, [userId, todayNepal], (cErr, counts) => {
      let typeAUsed = 0;
      let typeBUsed = 0;
      (counts || []).forEach((c) => {
        if (c.quiz_type === 'TYPE_A') typeAUsed = c.count;
        if (c.quiz_type === 'TYPE_B') typeBUsed = c.count;
      });

      const activeSessionA = (activeSessions || []).find((s) => s.quiz_type === 'TYPE_A') || null;
      const activeSessionB = (activeSessions || []).find((s) => s.quiz_type === 'TYPE_B') || null;

      const subSql = `
        SELECT * FROM quiz_task_submissions 
        WHERE user_id = ? AND status IN ('PENDING', 'APPROVED', 'REJECTED')
        ORDER BY id DESC
      `;

      db.all(subSql, [userId], (sErr, submissions) => {
        const subA = (submissions || []).find((s) => s.quiz_type === 'TYPE_A') || null;
        const subB = (submissions || []).find((s) => s.quiz_type === 'TYPE_B') || null;

        const formatState = (type, activeSession, sub, usedCount) => {
          return {
            quizType: type,
            dailyLimit: 20,
            dailySessionsUsed: usedCount,
            dailySessionsRemaining: Math.max(0, 20 - usedCount),
            canStart: (20 - usedCount > 0) && (!activeSession || activeSession.status === 'COMPLETED'),
            activeSession: activeSession
              ? {
                  sessionId: activeSession.id,
                  currentQuestionIndex: activeSession.current_question_index,
                  status: activeSession.status,
                }
              : null,
            submissionStatus: sub ? sub.status : null,
          };
        };

        res.json({
          nepalDate: todayNepal,
          typeA: formatState('TYPE_A', activeSessionA, subA, typeAUsed),
          typeB: formatState('TYPE_B', activeSessionB, subB, typeBUsed),
        });
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 2. POST /api/quiz/start-session
// ---------------------------------------------------------------------------
router.post('/start-session', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { quizType } = req.body;

  if (!['TYPE_A', 'TYPE_B'].includes(quizType)) {
    return res.status(400).json({ error: 'Invalid quiz type. Must be TYPE_A or TYPE_B' });
  }

  const todayNepal = getNepalDateStr();

  const limitSql = `
    SELECT COUNT(*) as count 
    FROM quiz_sessions 
    WHERE user_id = ? AND quiz_type = ? AND session_date = ? AND status IN ('TASK_SUBMITTED', 'COMPLETED')
  `;

  db.get(limitSql, [userId, quizType, todayNepal], (err, row) => {
    if (err) return res.status(500).json({ error: 'Limit verification failed' });
    if (row && row.count >= 20) {
      return res.status(403).json({
        error: `Daily limit of 20 sessions for ${quizType} reached. Resets at 12:00 AM Nepal Time.`,
      });
    }

    db.get(
      `SELECT * FROM quiz_sessions WHERE user_id = ? AND quiz_type = ? AND status IN ('IN_PROGRESS', 'QUESTIONS_COMPLETED')`,
      [userId, quizType],
      (activeErr, existingSession) => {
        if (existingSession) {
          return res.json({
            success: true,
            resumed: true,
            sessionId: existingSession.id,
            currentQuestionIndex: existingSession.current_question_index,
            status: existingSession.status,
          });
        }

        db.all(
          `SELECT id FROM quiz_questions WHERE is_active = 1 AND (quiz_type = 'ALL' OR quiz_type = ?) ORDER BY RANDOM() LIMIT 25`,
          [quizType],
          (qErr, qRows) => {
            if (qErr || !qRows || qRows.length < 25) {
              return res.status(500).json({ error: 'Insufficient quiz questions in database pool' });
            }

            const questionIds = qRows.map((q) => q.id);
            const sessionId = `QUIZ_${quizType}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

            db.run(
              `INSERT INTO quiz_sessions (id, user_id, quiz_type, session_date, current_question_index, questions_list, status) 
               VALUES (?, ?, ?, ?, 1, ?, 'IN_PROGRESS')`,
              [sessionId, userId, quizType, todayNepal, JSON.stringify(questionIds)],
              (insertErr) => {
                if (insertErr) return res.status(500).json({ error: 'Failed to create quiz session' });

                res.json({
                  success: true,
                  sessionId,
                  quizType,
                  currentQuestionIndex: 1,
                  totalQuestions: 25,
                });
              }
            );
          }
        );
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 3. GET /api/quiz/session/:sessionId/question
// ---------------------------------------------------------------------------
router.get('/session/:sessionId/question', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  db.get('SELECT * FROM quiz_sessions WHERE id = ? AND user_id = ?', [sessionId, userId], (err, session) => {
    if (err || !session) return res.status(404).json({ error: 'Quiz session not found' });

    if (session.status !== 'IN_PROGRESS') {
      return res.status(400).json({
        error: `Session is not active (Status: ${session.status})`,
        status: session.status,
      });
    }

    const questionIds = JSON.parse(session.questions_list || '[]');
    const qIndex = session.current_question_index;

    if (qIndex > 25) {
      return res.json({ completedAllQuestions: true, status: 'QUESTIONS_COMPLETED' });
    }

    const currentQuestionId = questionIds[qIndex - 1];

    db.get('SELECT * FROM quiz_questions WHERE id = ?', [currentQuestionId], (qErr, q) => {
      if (qErr || !q) return res.status(404).json({ error: 'Question data missing' });

      const coinReward = qIndex;
      const requiresRewardedAd = session.quiz_type === 'TYPE_A' && qIndex % 2 === 0;

      res.json({
        sessionId,
        quizType: session.quiz_type,
        questionIndex: qIndex,
        totalQuestions: 25,
        coinReward,
        requiresRewardedAd,
        category: q.category,
        questionText: q.question_text,
        options: {
          A: q.option_a,
          B: q.option_b,
          C: q.option_c,
          D: q.option_d,
        },
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 4. POST /api/quiz/session/:sessionId/answer
// ---------------------------------------------------------------------------
router.post('/session/:sessionId/answer', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;
  const { selectedOption, adWatched } = req.body;

  if (!['A', 'B', 'C', 'D'].includes(selectedOption)) {
    return res.status(400).json({ error: 'Invalid option selected. Must be A, B, C, or D' });
  }

  db.get('SELECT * FROM quiz_sessions WHERE id = ? AND user_id = ?', [sessionId, userId], (err, session) => {
    if (err || !session) return res.status(404).json({ error: 'Session not found' });
    if (session.status !== 'IN_PROGRESS') {
      return res.status(400).json({ error: 'Session questions already completed' });
    }

    const qIndex = session.current_question_index;
    const questionIds = JSON.parse(session.questions_list || '[]');
    const currentQId = questionIds[qIndex - 1];

    db.get('SELECT * FROM quiz_questions WHERE id = ?', [currentQId], (qErr, question) => {
      if (qErr || !question) return res.status(404).json({ error: 'Question not found' });

      const isCorrect = question.correct_option === selectedOption;

      if (!isCorrect) {
        return res.json({
          success: false,
          isCorrect: false,
          message: 'Incorrect answer! Please try again.',
        });
      }

      const requiresRewardedAd = session.quiz_type === 'TYPE_A' && qIndex % 2 === 0;
      if (requiresRewardedAd && !adWatched) {
        return res.status(403).json({
          error: 'Rewarded ad must be completed to claim coins for this question.',
        });
      }

      const coinsAwarded = qIndex;
      const refId = `QUIZ_Q_${session.quiz_type}_${session.id}_${qIndex}`;

      db.serialize(() => {
        db.run('BEGIN TRANSACTION');

        db.run(
          `UPDATE users 
           SET balance = balance + ?, 
               total_coins_earned = COALESCE(total_coins_earned, 0) + ? 
           WHERE id = ?`,
          [coinsAwarded, coinsAwarded, userId]
        );

        db.run(
          `INSERT INTO transactions (user_id, type, amount, reference_id) 
           VALUES (?, 'QUIZ_QUESTION_REWARD', ?, ?)`,
          [userId, coinsAwarded, refId]
        );

        db.run(
          `INSERT INTO quiz_answers (session_id, user_id, question_index, question_id, selected_option, is_correct, coins_awarded, ad_watched) 
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
          [sessionId, userId, qIndex, currentQId, selectedOption, coinsAwarded, adWatched ? 1 : 0]
        );

        const nextIndex = qIndex + 1;
        const newStatus = nextIndex > 25 ? 'QUESTIONS_COMPLETED' : 'IN_PROGRESS';

        db.run(
          `UPDATE quiz_sessions 
           SET current_question_index = ?, status = ?, updated_at = CURRENT_TIMESTAMP 
           WHERE id = ?`,
          [nextIndex, newStatus, sessionId]
        );

        db.run('COMMIT', (commitErr) => {
          if (commitErr) return res.status(500).json({ error: 'Failed to commit question progress' });

          res.json({
            success: true,
            isCorrect: true,
            coinsAwarded,
            completedQuestionIndex: qIndex,
            nextQuestionIndex: nextIndex <= 25 ? nextIndex : null,
            allQuestionsCompleted: nextIndex > 25,
            message: `+${coinsAwarded} Coins credited to your wallet!`,
          });
        });
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 5. GET /api/quiz/session/:sessionId/task
// Randomly selects an active Question 26 from the admin pool
// ---------------------------------------------------------------------------
router.get('/session/:sessionId/task', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  db.get('SELECT * FROM quiz_sessions WHERE id = ? AND user_id = ?', [sessionId, userId], (err, session) => {
    if (err || !session) return res.status(404).json({ error: 'Session not found' });

    // Check if user already submitted Question 26
    db.get('SELECT * FROM quiz_task_submissions WHERE session_id = ?', [sessionId], (sErr, sub) => {
      if (sub) {
        return res.json({
          sessionId,
          quizType: session.quiz_type,
          hasSubmitted: true,
          submission: {
            id: sub.id,
            questionText: sub.question_text,
            selectedOption: sub.selected_option,
            status: sub.status,
            assignedAdmin: sub.assigned_admin,
            rewardCoins: sub.reward_coins,
            rejectionReason: sub.rejection_reason,
          },
        });
      }

      // Randomly pick ONE Question 26 from the admin-configured pool
      db.get(
        `SELECT * FROM quiz_26_questions 
         WHERE is_active = 1 AND (quiz_type = 'ALL' OR quiz_type = ?) 
         ORDER BY RANDOM() LIMIT 1`,
        [session.quiz_type],
        (qErr, q26) => {
          if (qErr || !q26) {
            return res.status(404).json({ error: 'No active 26th quiz question found in admin pool.' });
          }

          res.json({
            sessionId,
            quizType: session.quiz_type,
            hasSubmitted: false,
            task: {
              id: q26.id,
              questionText: q26.question_text,
              options: {
                A: q26.option_a,
                B: q26.option_b,
                C: q26.option_c,
                D: q26.option_d,
              },
              rewardCoins: session.quiz_type === 'TYPE_A' ? 100 : 50,
            },
          });
        }
      );
    });
  });
});

// ---------------------------------------------------------------------------
// 6. POST /api/quiz/session/:sessionId/submit-task
// Submits Question 26 answer (no screenshot). Supports re-applying if rejected!
// ---------------------------------------------------------------------------
router.post('/session/:sessionId/submit-task', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;
  const { questionId, selectedOption } = req.body;

  if (!questionId || !['A', 'B', 'C', 'D'].includes(selectedOption)) {
    return res.status(400).json({ error: 'Please choose an option (A, B, C, or D).' });
  }

  db.get('SELECT * FROM quiz_sessions WHERE id = ? AND user_id = ?', [sessionId, userId], (err, session) => {
    if (err || !session) return res.status(404).json({ error: 'Session not found' });

    db.get('SELECT * FROM quiz_26_questions WHERE id = ?', [questionId], (qErr, q26) => {
      if (qErr || !q26) return res.status(404).json({ error: 'Question 26 data not found' });

      getNextAssignedAdmin((assignedAdmin) => {
        const reward = session.quiz_type === 'TYPE_A' ? 100 : 50;

        db.get('SELECT id, status FROM quiz_task_submissions WHERE session_id = ?', [sessionId], (subErr, existing) => {
          if (existing) {
            if (existing.status === 'APPROVED') {
              return res.status(400).json({ error: 'This task is already approved!' });
            }

            // Re-apply update
            db.run(
              `UPDATE quiz_task_submissions 
               SET selected_option = ?, status = 'PENDING', rejection_reason = NULL, assigned_admin = ?, created_at = CURRENT_TIMESTAMP
               WHERE id = ?`,
              [selectedOption, assignedAdmin, existing.id],
              (uErr) => {
                if (uErr) return res.status(500).json({ error: 'Failed to update submission' });
                res.json({
                  success: true,
                  status: 'PENDING',
                  assignedAdmin,
                  message: 'Answer updated! Admin will review your answer.',
                });
              }
            );
          } else {
            // New submission
            db.run(
              `INSERT INTO quiz_task_submissions 
               (session_id, user_id, quiz_type, question_id, question_text, selected_option, assigned_admin, status, reward_coins)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
              [sessionId, userId, session.quiz_type, q26.id, q26.question_text, selectedOption, assignedAdmin, reward],
              function (insErr) {
                if (insErr) return res.status(500).json({ error: 'Failed to record answer' });

                db.run(
                  `UPDATE quiz_sessions SET status = 'TASK_SUBMITTED' WHERE id = ?`,
                  [sessionId]
                );

                res.json({
                  success: true,
                  status: 'PENDING',
                  assignedAdmin,
                  message: 'Answer submitted! Admin will verify and approve.',
                });
              }
            );
          }
        });
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 7. GET /api/quiz/session/:sessionId/check-timer (Status Check)
// ---------------------------------------------------------------------------
router.get('/session/:sessionId/check-timer', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  db.get(
    `SELECT * FROM quiz_task_submissions WHERE session_id = ? AND user_id = ?`,
    [sessionId, userId],
    (err, sub) => {
      if (err || !sub) return res.status(404).json({ error: 'Submission not found' });

      res.json({
        submissionId: sub.id,
        quizType: sub.quiz_type,
        status: sub.status,
        isRewardCredited: sub.is_reward_credited === 1,
        rewardCoins: sub.reward_coins,
        rejectionReason: sub.rejection_reason,
        assignedAdmin: sub.assigned_admin,
      });
    }
  );
});

// ---------------------------------------------------------------------------
// 8. GET /api/quiz/history
// ---------------------------------------------------------------------------
router.get('/history', authenticateToken, (req, res) => {
  const userId = req.user.id;

  const sql = `
    SELECT 
      s.id as session_id,
      s.quiz_type,
      s.session_date,
      s.status as session_status,
      s.created_at,
      sub.id as submission_id,
      sub.status as submission_status,
      sub.reward_coins,
      sub.selected_option,
      sub.rejection_reason,
      sub.assigned_admin
    FROM quiz_sessions s
    LEFT JOIN quiz_task_submissions sub ON s.id = sub.session_id
    WHERE s.user_id = ?
    ORDER BY s.created_at DESC LIMIT 50
  `;

  db.all(sql, [userId], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to retrieve quiz history' });
    res.json(rows || []);
  });
});

module.exports = router;
