// backend/routes/quizRoutes.js

const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const db = require('../database');
const authenticateToken = require('../middleware/auth');

// Configure Multer storage for Task Proof screenshots
const uploadDir = path.join(__dirname, '..', 'uploads', 'quiz');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    cb(null, `quiz_proof_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 }, // 8 MB limit
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|webp/;
    const ext = path.extname(file.originalname).toLowerCase().replace('.', '');
    if (allowed.test(ext)) cb(null, true);
    else cb(new Error('Only JPG, PNG, and WebP screenshots are allowed'));
  },
});

// Nepal Standard Time (UTC+5:45) Date String Helper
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
// Returns independent status for Type A and Type B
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

    // Daily count per type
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

      // Check task submission timers for both
      const subSql = `
        SELECT s.*, datetime('now') as server_now 
        FROM quiz_task_submissions s 
        WHERE s.user_id = ? AND s.status IN ('WAITING', 'CREDITED')
        ORDER BY s.id DESC
      `;

      db.all(subSql, [userId], (sErr, submissions) => {
        const subA = (submissions || []).find((s) => s.quiz_type === 'TYPE_A') || null;
        const subB = (submissions || []).find((s) => s.quiz_type === 'TYPE_B') || null;

        const formatState = (type, activeSession, sub, usedCount) => {
          let waitingTimer = null;
          if (sub && sub.status === 'WAITING') {
            const expTime = new Date(sub.timer_expires_at).getTime();
            const nowTime = new Date().getTime();
            const remainingSec = Math.max(0, Math.floor((expTime - nowTime) / 1000));
            waitingTimer = {
              submissionId: sub.id,
              remainingSeconds: remainingSec,
              expiresAt: sub.timer_expires_at,
              isExpired: remainingSec === 0,
            };
          }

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
            waitingTimer,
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

  // 1. Check daily limit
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

    // 2. Check if an active session already exists for THIS quiz type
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

        // 3. Pick 25 random questions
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
    const qIndex = session.current_question_index; // 1-based (1 to 25)

    if (qIndex > 25) {
      return res.json({ completedAllQuestions: true, status: 'QUESTIONS_COMPLETED' });
    }

    const currentQuestionId = questionIds[qIndex - 1];

    db.get('SELECT * FROM quiz_questions WHERE id = ?', [currentQuestionId], (qErr, q) => {
      if (qErr || !q) return res.status(404).json({ error: 'Question data missing' });

      // Coin reward is equal to question index (1 to 25 coins)
      const coinReward = qIndex;
      // Even questions in Type A require a rewarded ad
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
// Validates answer, enforces ads, credits question coins, advances index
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
          correctOption: null, // Don't give away answer freely
        });
      }

      // Ad enforcement for Type A even questions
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

        // 1. Credit wallet
        db.run(
          `UPDATE users 
           SET balance = balance + ?, 
               total_coins_earned = COALESCE(total_coins_earned, 0) + ? 
           WHERE id = ?`,
          [coinsAwarded, coinsAwarded, userId]
        );

        // 2. Insert transaction
        db.run(
          `INSERT INTO transactions (user_id, type, amount, reference_id) 
           VALUES (?, 'QUIZ_QUESTION_REWARD', ?, ?)`,
          [userId, coinsAwarded, refId]
        );

        // 3. Record answer log
        db.run(
          `INSERT INTO quiz_answers (session_id, user_id, question_index, question_id, selected_option, is_correct, coins_awarded, ad_watched) 
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
          [sessionId, userId, qIndex, currentQId, selectedOption, coinsAwarded, adWatched ? 1 : 0]
        );

        // 4. Increment index or mark QUESTIONS_COMPLETED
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
// Fetches the Quiz 26 Task details
// ---------------------------------------------------------------------------
router.get('/session/:sessionId/task', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  db.get('SELECT * FROM quiz_sessions WHERE id = ? AND user_id = ?', [sessionId, userId], (err, session) => {
    if (err || !session) return res.status(404).json({ error: 'Session not found' });

    if (session.status !== 'QUESTIONS_COMPLETED' && session.status !== 'TASK_SUBMITTED') {
      return res.status(400).json({ error: 'Must complete all 25 questions first.' });
    }

    db.get(
      'SELECT * FROM quiz_tasks WHERE quiz_type = ? AND is_active = 1 ORDER BY id DESC LIMIT 1',
      [session.quiz_type],
      (tErr, task) => {
        if (tErr || !task) {
          return res.status(404).json({ error: 'No active task found for this quiz type' });
        }

        res.json({
          sessionId,
          quizType: session.quiz_type,
          task: {
            id: task.id,
            title: task.title,
            description: task.description,
            instructions: task.instructions,
            rewardCoins: task.reward_coins,
          },
        });
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 6. POST /api/quiz/session/:sessionId/submit-task
// Uploads screenshot proof, assigns reviewer in round-robin, starts 5-min timer
// ---------------------------------------------------------------------------
router.post('/session/:sessionId/submit-task', authenticateToken, upload.single('screenshot'), (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  if (!req.file) {
    return res.status(400).json({ error: 'Screenshot proof image is required.' });
  }

  db.get('SELECT * FROM quiz_sessions WHERE id = ? AND user_id = ?', [sessionId, userId], (err, session) => {
    if (err || !session) return res.status(404).json({ error: 'Session not found' });

    if (session.status !== 'QUESTIONS_COMPLETED') {
      return res.status(400).json({ error: 'Session is not in QUESTIONS_COMPLETED status.' });
    }

    db.get(
      'SELECT * FROM quiz_tasks WHERE quiz_type = ? AND is_active = 1 ORDER BY id DESC LIMIT 1',
      [session.quiz_type],
      (tErr, task) => {
        if (tErr || !task) return res.status(404).json({ error: 'Active task not found' });

        getNextAssignedAdmin((assignedAdmin) => {
          const screenshotUrl = `/uploads/quiz/${req.file.filename}`;
          // 5 minutes from now in ISO string
          const timerExpiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

          db.serialize(() => {
            db.run('BEGIN TRANSACTION');

            db.run(
              `INSERT INTO quiz_task_submissions 
               (session_id, user_id, quiz_type, task_id, screenshot_url, assigned_admin, status, reward_coins, timer_expires_at) 
               VALUES (?, ?, ?, ?, ?, ?, 'WAITING', ?, ?)`,
              [sessionId, userId, session.quiz_type, task.id, screenshotUrl, assignedAdmin, task.reward_coins, timerExpiresAt],
              function (subErr) {
                if (subErr) {
                  db.run('ROLLBACK');
                  return res.status(500).json({ error: 'Failed to record task submission' });
                }

                const submissionId = this.lastID;

                db.run(
                  `UPDATE quiz_sessions 
                   SET status = 'TASK_SUBMITTED', task_submission_id = ?, updated_at = CURRENT_TIMESTAMP 
                   WHERE id = ?`,
                  [submissionId, sessionId]
                );

                db.run('COMMIT', (commitErr) => {
                  if (commitErr) return res.status(500).json({ error: 'Transaction commit failed' });

                  console.log(
                    `📸 [QUIZ SUBMISSION] User ${userId} submitted Task 26 for ${session.quiz_type}. Assigned to: ${assignedAdmin}. 5-Min Timer ends at ${timerExpiresAt}`
                  );

                  res.json({
                    success: true,
                    submissionId,
                    quizType: session.quiz_type,
                    assignedAdmin,
                    timerExpiresAt,
                    waitingSeconds: 300,
                    rewardCoins: task.reward_coins,
                    message: 'Task submitted successfully! Reward will auto-credit in 5 minutes.',
                  });
                });
              }
            );
          });
        });
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 7. GET /api/quiz/session/:sessionId/check-timer
// Direct polling for 5-minute timer status
// ---------------------------------------------------------------------------
router.get('/session/:sessionId/check-timer', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  db.get(
    `SELECT * FROM quiz_task_submissions WHERE session_id = ? AND user_id = ?`,
    [sessionId, userId],
    (err, sub) => {
      if (err || !sub) return res.status(404).json({ error: 'Submission not found' });

      const expTime = new Date(sub.timer_expires_at).getTime();
      const nowTime = new Date().getTime();
      const remainingSec = Math.max(0, Math.floor((expTime - nowTime) / 1000));

      res.json({
        submissionId: sub.id,
        quizType: sub.quiz_type,
        status: sub.status,
        isRewardCredited: sub.is_reward_credited === 1,
        remainingSeconds: remainingSec,
        rewardCoins: sub.reward_coins,
        rejectionReason: sub.rejection_reason,
      });
    }
  );
});

// ---------------------------------------------------------------------------
// 8. GET /api/quiz/history
// User's quiz session and task review history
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
      sub.screenshot_url,
      sub.rejection_reason,
      sub.credited_at,
      t.title as task_title
    FROM quiz_sessions s
    LEFT JOIN quiz_task_submissions sub ON s.id = sub.session_id
    LEFT JOIN quiz_tasks t ON sub.task_id = t.id
    WHERE s.user_id = ?
    ORDER BY s.created_at DESC LIMIT 50
  `;

  db.all(sql, [userId], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to retrieve quiz history' });
    res.json(rows || []);
  });
});

module.exports = router;
