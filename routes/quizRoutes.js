// backend/routes/quizRoutes.js

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../database');
const authenticateToken = require('../middleware/auth');

// Auto-ensure required tables exist with ZERO constraint conflicts
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS quiz_26_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quiz_type TEXT NOT NULL CHECK(quiz_type IN ('ALL', 'TYPE_A', 'TYPE_B')),
      question_text TEXT NOT NULL,
      option_a TEXT NOT NULL,
      option_b TEXT NOT NULL,
      option_c TEXT NOT NULL,
      option_d TEXT NOT NULL,
      correct_option TEXT NOT NULL CHECK(correct_option IN ('A', 'B', 'C', 'D')),
      reward_coins INTEGER NOT NULL DEFAULT 100,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS quiz_26_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      quiz_type TEXT NOT NULL,
      question_id INTEGER NOT NULL,
      question_text TEXT NOT NULL,
      selected_option TEXT NOT NULL,
      assigned_admin TEXT NOT NULL,
      status TEXT DEFAULT 'PENDING',
      reward_coins INTEGER NOT NULL DEFAULT 100,
      is_reward_credited INTEGER DEFAULT 1,
      timer_expires_at DATETIME,
      reviewed_by TEXT DEFAULT NULL,
      reviewed_at DATETIME DEFAULT NULL,
      rejection_reason TEXT DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
});

function getNepalDateStr() {
  const d = new Date();
  const utc = d.getTime() + d.getTimezoneOffset() * 60000;
  const nepalTime = new Date(utc + 5.75 * 3600000);
  return nepalTime.toISOString().split('T')[0];
}

// Safely parse ISO or SQLite datetime string as UTC milliseconds
function parseUtcTime(isoOrSqlStr) {
  if (!isoOrSqlStr) return 0;
  let s = String(isoOrSqlStr).trim();
  if (!s.includes('T')) {
    s = s.replace(' ', 'T') + 'Z';
  }
  return new Date(s).getTime();
}

const ADMIN_ROTATION = ['Ruby', 'Subash', 'Sabeen'];
let adminRotationIndex = 0;

function getNextAssignedAdmin() {
  const admin = ADMIN_ROTATION[adminRotationIndex % ADMIN_ROTATION.length];
  adminRotationIndex = (adminRotationIndex + 1) % ADMIN_ROTATION.length;
  return admin;
}

// ---------------------------------------------------------------------------
// 1. Home Status (Enforces independent 5-minute countdowns)
// ---------------------------------------------------------------------------
router.get('/home-status', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const todayNepal = getNepalDateStr();

  const querySessions = `
    SELECT * FROM quiz_sessions 
    WHERE user_id = ? AND status IN ('IN_PROGRESS', 'QUESTIONS_COMPLETED', 'TASK_SUBMITTED')
  `;

  db.all(querySessions, [userId], (err, activeSessions) => {
    if (err) return res.status(500).json({ success: false, error: 'Database check failed' });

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

      db.all(
        `SELECT * FROM quiz_26_submissions WHERE user_id = ? ORDER BY id DESC`,
        [userId],
        (sErr, submissions) => {
          const subA = (submissions || []).find((s) => s.quiz_type === 'TYPE_A') || null;
          const subB = (submissions || []).find((s) => s.quiz_type === 'TYPE_B') || null;

          const formatState = (type, activeSession, sub, usedCount) => {
            let waitingTimer = null;
            let isTimerActive = false;

            if (sub && sub.status === 'PENDING' && sub.timer_expires_at) {
              const expTime = parseUtcTime(sub.timer_expires_at);
              const remSec = Math.max(0, Math.floor((expTime - Date.now()) / 1000));
              if (remSec > 0) {
                isTimerActive = true;
                waitingTimer = {
                  remainingSeconds: remSec,
                  expiresAt: sub.timer_expires_at,
                };
              }
            }

            return {
              quizType: type,
              dailyLimit: 20,
              dailySessionsUsed: usedCount,
              dailySessionsRemaining: Math.max(0, 20 - usedCount),
              canStart: (20 - usedCount > 0) && !isTimerActive && (!activeSession || activeSession.status === 'COMPLETED'),
              isTimerActive,
              activeSession: activeSession
                ? {
                    sessionId: activeSession.id,
                    currentQuestionIndex: activeSession.current_question_index,
                    status: activeSession.status,
                  }
                : null,
              submissionStatus: sub ? sub.status : null,
              waitingTimer,
            };
          };

          res.json({
            success: true,
            nepalDate: todayNepal,
            typeA: formatState('TYPE_A', activeSessionA, subA, typeAUsed),
            typeB: formatState('TYPE_B', activeSessionB, subB, typeBUsed),
          });
        }
      );
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Start Session (Locks ONLY the type on 5-min timer)
// ---------------------------------------------------------------------------
router.post('/start-session', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { quizType } = req.body;

  if (!['TYPE_A', 'TYPE_B'].includes(quizType)) {
    return res.status(400).json({ success: false, error: 'Invalid quiz type.' });
  }

  // Check 5-minute timer lock on THIS specific quiz type
  db.get(
    `SELECT * FROM quiz_26_submissions 
     WHERE user_id = ? AND quiz_type = ? AND status = 'PENDING'
     ORDER BY id DESC LIMIT 1`,
    [userId, quizType],
    (tErr, pendingSub) => {
      if (pendingSub && pendingSub.timer_expires_at) {
        const exp = parseUtcTime(pendingSub.timer_expires_at);
        const remSec = Math.max(0, Math.floor((exp - Date.now()) / 1000));
        if (remSec > 0) {
          const otherType = quizType === 'TYPE_A' ? 'Type B' : 'Type A';
          return res.status(400).json({
            success: false,
            error: `${quizType === 'TYPE_A' ? 'Quiz A' : 'Quiz B'} is in 5-minute review (${remSec}s remaining). You can play ${otherType} in the meantime!`,
            isTimerActive: true,
            remainingSeconds: remSec,
          });
        }
      }

      const todayNepal = getNepalDateStr();

      // Check daily limit (20 sessions per type)
      db.get(
        `SELECT COUNT(*) as count FROM quiz_sessions WHERE user_id = ? AND quiz_type = ? AND session_date = ? AND status IN ('TASK_SUBMITTED', 'COMPLETED')`,
        [userId, quizType, todayNepal],
        (err, row) => {
          if (err) return res.status(500).json({ success: false, error: 'Limit verification failed' });
          if (row && row.count >= 20) {
            return res.status(403).json({
              success: false,
              error: `Daily limit of 20 sessions for ${quizType} reached. Resets at 12:00 AM Nepal Time.`,
            });
          }

          // Resume existing session if in-progress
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

              // Create new session
              db.all(
                `SELECT id FROM quiz_questions WHERE is_active = 1 AND (quiz_type = 'ALL' OR quiz_type = ?) ORDER BY RANDOM() LIMIT 25`,
                [quizType],
                (qErr, qRows) => {
                  if (qErr || !qRows || qRows.length < 25) {
                    return res.status(500).json({ success: false, error: 'Not enough quiz questions in pool' });
                  }

                  const questionIds = qRows.map((q) => q.id);
                  const sessionId = `QUIZ_${quizType}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

                  db.run(
                    `INSERT INTO quiz_sessions (id, user_id, quiz_type, session_date, current_question_index, questions_list, status) 
                     VALUES (?, ?, ?, ?, 1, ?, 'IN_PROGRESS')`,
                    [sessionId, userId, quizType, todayNepal, JSON.stringify(questionIds)],
                    (insertErr) => {
                      if (insertErr) return res.status(500).json({ success: false, error: 'Failed to create quiz session' });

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
        }
      );
    }
  );
});

// ---------------------------------------------------------------------------
// 3. Questions 1 to 25
// ---------------------------------------------------------------------------
router.get('/session/:sessionId/question', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  db.get('SELECT * FROM quiz_sessions WHERE id = ? AND user_id = ?', [sessionId, userId], (err, session) => {
    if (err || !session) return res.status(404).json({ success: false, error: 'Quiz session not found' });

    if (session.status !== 'IN_PROGRESS') {
      return res.json({
        success: true,
        completedAllQuestions: true,
        status: session.status,
      });
    }

    const questionIds = JSON.parse(session.questions_list || '[]');
    const qIndex = session.current_question_index;

    if (qIndex > 25) {
      return res.json({ success: true, completedAllQuestions: true, status: 'QUESTIONS_COMPLETED' });
    }

    const currentQuestionId = questionIds[qIndex - 1];

    db.get('SELECT * FROM quiz_questions WHERE id = ?', [currentQuestionId], (qErr, q) => {
      if (qErr || !q) return res.status(404).json({ success: false, error: 'Question data missing' });

      const requiresRewardedAd = session.quiz_type === 'TYPE_A' && qIndex % 2 === 0;

      res.json({
        success: true,
        sessionId,
        quizType: session.quiz_type,
        questionIndex: qIndex,
        totalQuestions: 25,
        coinReward: 0,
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
// 4. Submit Answer for Questions 1 to 25 (NO COIN ADDED)
// ---------------------------------------------------------------------------
router.post('/session/:sessionId/answer', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;
  const { selectedOption, adWatched } = req.body;

  if (!['A', 'B', 'C', 'D'].includes(selectedOption)) {
    return res.status(400).json({ success: false, error: 'Invalid option selected.' });
  }

  db.get('SELECT * FROM quiz_sessions WHERE id = ? AND user_id = ?', [sessionId, userId], (err, session) => {
    if (err || !session) return res.status(404).json({ success: false, error: 'Session not found' });
    if (session.status !== 'IN_PROGRESS') {
      return res.status(400).json({ success: false, error: 'Session questions already completed' });
    }

    const qIndex = session.current_question_index;
    const questionIds = JSON.parse(session.questions_list || '[]');
    const currentQId = questionIds[qIndex - 1];

    db.get('SELECT * FROM quiz_questions WHERE id = ?', [currentQId], (qErr, question) => {
      if (qErr || !question) return res.status(404).json({ success: false, error: 'Question not found' });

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
          success: false,
          error: 'Rewarded ad must be completed to proceed to next question.',
        });
      }

      db.run(
        `INSERT INTO quiz_answers (session_id, user_id, question_index, question_id, selected_option, is_correct) 
         VALUES (?, ?, ?, ?, ?, 1)`,
        [sessionId, userId, qIndex, currentQId, selectedOption],
        () => {}
      );

      const nextIndex = qIndex + 1;
      const newStatus = nextIndex > 25 ? 'QUESTIONS_COMPLETED' : 'IN_PROGRESS';

      db.run(
        `UPDATE quiz_sessions 
         SET current_question_index = ?, status = ?, updated_at = CURRENT_TIMESTAMP 
         WHERE id = ?`,
        [nextIndex, newStatus, sessionId],
        (updateErr) => {
          if (updateErr) return res.status(500).json({ success: false, error: 'Failed to record answer' });

          res.json({
            success: true,
            isCorrect: true,
            completedQuestionIndex: qIndex,
            nextQuestionIndex: nextIndex <= 25 ? nextIndex : null,
            allQuestionsCompleted: nextIndex > 25,
            message: 'Correct answer!',
          });
        }
      );
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Get Question 26
// ---------------------------------------------------------------------------
router.get('/session/:sessionId/task', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  db.get('SELECT * FROM quiz_sessions WHERE id = ? AND user_id = ?', [sessionId, userId], (err, session) => {
    if (err || !session) return res.status(404).json({ success: false, error: 'Session not found' });

    db.get('SELECT * FROM quiz_26_submissions WHERE session_id = ?', [sessionId], (sErr, sub) => {
      if (sub) {
        let remainingSeconds = 0;
        if (sub.status === 'PENDING' && sub.timer_expires_at) {
          const exp = parseUtcTime(sub.timer_expires_at);
          remainingSeconds = Math.max(0, Math.floor((exp - Date.now()) / 1000));
        }

        return res.json({
          success: true,
          sessionId,
          quizType: session.quiz_type,
          hasSubmitted: true,
          submission: {
            id: sub.id,
            questionText: sub.question_text,
            selectedOption: sub.selected_option,
            status: sub.status,
            rewardCoins: sub.reward_coins,
            rejectionReason: sub.rejection_reason,
            timerExpiresAt: sub.timer_expires_at,
            remainingSeconds,
          },
        });
      }

      db.get(
        `SELECT * FROM quiz_26_questions 
         WHERE is_active = 1 AND (quiz_type = 'ALL' OR quiz_type = ?) 
         ORDER BY RANDOM() LIMIT 1`,
        [session.quiz_type],
        (qErr, q26) => {
          const finalQ = q26 || {
            id: 1,
            question_text: session.quiz_type === 'TYPE_A'
                ? 'What is the highest mountain peak in the world?'
                : 'How many minutes are in 1 hour?',
            option_a: '50',
            option_b: '60',
            option_c: '70',
            option_d: '100',
            correct_option: 'B',
          };

          const totalReward = session.quiz_type === 'TYPE_A' ? 100 : 50;

          res.json({
            success: true,
            sessionId,
            quizType: session.quiz_type,
            hasSubmitted: false,
            task: {
              id: finalQ.id,
              questionText: finalQ.question_text,
              options: {
                A: finalQ.option_a,
                B: finalQ.option_b,
                C: finalQ.option_c,
                D: finalQ.option_d,
              },
              rewardCoins: totalReward,
            },
          });
        }
      );
    });
  });
});

// ---------------------------------------------------------------------------
// 6. Submit Question 26 -> BLOCKS REPEATED SUBMISSIONS WHILE PENDING
// ---------------------------------------------------------------------------
router.post('/session/:sessionId/submit-task', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;
  const { questionId, selectedOption } = req.body;

  if (!['A', 'B', 'C', 'D'].includes(selectedOption)) {
    return res.status(400).json({ success: false, error: 'Please choose an option (A, B, C, or D).' });
  }

  db.get('SELECT * FROM quiz_sessions WHERE id = ?', [sessionId], (err, session) => {
    if (err || !session) {
      return res.status(404).json({ success: false, error: 'Quiz session not found.' });
    }

    const quizType = session.quiz_type || 'TYPE_A';
    const totalReward = quizType === 'TYPE_A' ? 100 : 50;
    const assignedAdmin = getNextAssignedAdmin();
    // 5-minute ISO 8601 UTC string
    const timerExpiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    // ANTI-EXPLOIT CHECK: Block repeat submissions if already PENDING or APPROVED
    db.get('SELECT id, status FROM quiz_26_submissions WHERE session_id = ?', [sessionId], (subErr, existing) => {
      if (existing) {
        if (existing.status === 'APPROVED') {
          return res.status(400).json({ success: false, error: 'This level is already approved!' });
        }
        if (existing.status === 'PENDING') {
          return res.status(400).json({ 
            success: false, 
            error: 'Your answer is already submitted and under review. Please wait for the 5-minute timer!' 
          });
        }
      }

      db.get('SELECT * FROM quiz_26_questions WHERE id = ?', [questionId], (qErr, q26) => {
        const qText = q26 ? q26.question_text : 'Quiz 26 Final Question';
        const qId = q26 ? q26.id : (questionId || 1);

        // 1. Credit wallet (+100 or +50)
        db.run(
          `UPDATE users SET balance = balance + ?, total_coins_earned = COALESCE(total_coins_earned, 0) + ? WHERE id = ?`,
          [totalReward, totalReward, userId]
        );

        // 2. Add single transaction record for Wallet Activity
        db.run(
          `INSERT INTO transactions (user_id, type, amount, reference_id) VALUES (?, 'QUIZ_REWARD', ?, ?)`,
          [userId, totalReward, `Quiz ${quizType === 'TYPE_A' ? 'Type A' : 'Type B'} Reward`]
        );

        // 3. Update session status
        db.run(`UPDATE quiz_sessions SET status = 'TASK_SUBMITTED' WHERE id = ?`, [sessionId]);

        // 4. Save/Update submission
        if (existing) {
          // Re-apply after previous rejection
          db.run(
            `UPDATE quiz_26_submissions 
             SET selected_option = ?, 
                 status = 'PENDING', 
                 rejection_reason = NULL, 
                 reward_coins = ?, 
                 is_reward_credited = 1, 
                 timer_expires_at = ?, 
                 assigned_admin = ?,
                 created_at = CURRENT_TIMESTAMP 
             WHERE id = ?`,
            [selectedOption, totalReward, timerExpiresAt, assignedAdmin, existing.id],
            (uErr) => {
              if (uErr) {
                return res.status(500).json({ success: false, error: 'Failed to update answer: ' + uErr.message });
              }

              console.log(`🎉 [QUIZ RESUBMITTED] User ${userId} received +${totalReward} coins.`);
              return res.json({
                success: true,
                status: 'PENDING',
                rewardCoins: totalReward,
                remainingSeconds: 300,
                message: `+${totalReward} Coins added to your wallet! 5-minute review started.`,
              });
            }
          );
        } else {
          // First submission
          db.run(
            `INSERT INTO quiz_26_submissions 
             (session_id, user_id, quiz_type, question_id, question_text, selected_option, assigned_admin, status, reward_coins, is_reward_credited, timer_expires_at) 
             VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, 1, ?)`,
            [sessionId, userId, quizType, qId, qText, selectedOption, assignedAdmin, totalReward, timerExpiresAt],
            function (iErr) {
              if (iErr) {
                return res.status(500).json({ success: false, error: 'Failed to record answer: ' + iErr.message });
              }

              console.log(`🎉 [QUIZ SUBMITTED] User ${userId} received +${totalReward} coins.`);
              return res.json({
                success: true,
                status: 'PENDING',
                rewardCoins: totalReward,
                remainingSeconds: 300,
                message: `+${totalReward} Coins added to your wallet! 5-minute review started.`,
              });
            }
          );
        }
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 7. Check Timer / Status (Hides admin names)
// ---------------------------------------------------------------------------
router.get('/session/:sessionId/check-timer', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  db.get(
    `SELECT * FROM quiz_26_submissions WHERE session_id = ? AND user_id = ?`,
    [sessionId, userId],
    (err, sub) => {
      if (err || !sub) return res.status(404).json({ success: false, error: 'Submission not found.' });

      let remainingSeconds = 0;
      if (sub.status === 'PENDING' && sub.timer_expires_at) {
        const exp = parseUtcTime(sub.timer_expires_at);
        remainingSeconds = Math.max(0, Math.floor((exp - Date.now()) / 1000));
      }

      res.json({
        success: true,
        submissionId: sub.id,
        quizType: sub.quiz_type,
        status: sub.status,
        rewardCoins: sub.reward_coins,
        remainingSeconds,
        rejectionReason: sub.rejection_reason,
      });
    }
  );
});

// ---------------------------------------------------------------------------
// 8. Quiz History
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
      sub.rejection_reason
    FROM quiz_sessions s
    LEFT JOIN quiz_26_submissions sub ON s.id = sub.session_id
    WHERE s.user_id = ?
    ORDER BY s.created_at DESC LIMIT 50
  `;

  db.all(sql, [userId], (err, rows) => {
    if (err) return res.status(500).json({ success: false, error: 'Failed to retrieve quiz history.' });
    res.json(rows || []);
  });
});

module.exports = router;
