// backend/routes/quizRoutes.js

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../database');
const authenticateToken = require('../middleware/auth');

function getNepalDateStr() {
  const d = new Date();
  const utc = d.getTime() + d.getTimezoneOffset() * 60000;
  const nepalTime = new Date(utc + 5.75 * 3600000);
  return nepalTime.toISOString().split('T')[0];
}

function getSecondsUntilNepalMidnight() {
  const d = new Date();
  const utc = d.getTime() + d.getTimezoneOffset() * 60000;
  const nepalTime = new Date(utc + 5.75 * 3600000);
  
  const nextMidnight = new Date(nepalTime);
  nextMidnight.setHours(24, 0, 0, 0);
  
  return Math.max(0, Math.floor((nextMidnight.getTime() - nepalTime.getTime()) / 1000));
}

const ADMIN_ROTATION = ['Ruby', 'Subash', 'Sabeen'];
let adminRotationIndex = 0;

function getNextAssignedAdmin() {
  const admin = ADMIN_ROTATION[adminRotationIndex % ADMIN_ROTATION.length];
  adminRotationIndex = (adminRotationIndex + 1) % ADMIN_ROTATION.length;
  return admin;
}

// ---------------------------------------------------------------------------
// 1. Home Status (Tracks 20-20 Rounds & Countdown to Midnight Reset)
// ---------------------------------------------------------------------------
router.get('/home-status', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const todayNepal = getNepalDateStr();
  const secondsUntilReset = getSecondsUntilNepalMidnight();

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

      const allFinished = typeAUsed >= 20 && typeBUsed >= 20;

      // Suggest the next quiz in the alternating loop
      let suggestedNextType = 'TYPE_A';
      if (typeAUsed > typeBUsed && typeBUsed < 20) {
        suggestedNextType = 'TYPE_B';
      } else if (typeAUsed >= 20 && typeBUsed < 20) {
        suggestedNextType = 'TYPE_B';
      } else if (typeBUsed >= 20 && typeAUsed < 20) {
        suggestedNextType = 'TYPE_A';
      }

      res.json({
        success: true,
        nepalDate: todayNepal,
        secondsUntilReset,
        allFinished,
        suggestedNextType: allFinished ? null : suggestedNextType,
        typeA: {
          quizType: 'TYPE_A',
          dailyLimit: 20,
          dailySessionsUsed: typeAUsed,
          dailySessionsRemaining: Math.max(0, 20 - typeAUsed),
          canStart: typeAUsed < 20,
          activeSession: activeSessionA
            ? {
                sessionId: activeSessionA.id,
                currentQuestionIndex: activeSessionA.current_question_index,
                status: activeSessionA.status,
              }
            : null,
        },
        typeB: {
          quizType: 'TYPE_B',
          dailyLimit: 20,
          dailySessionsUsed: typeBUsed,
          dailySessionsRemaining: Math.max(0, 20 - typeBUsed),
          canStart: typeBUsed < 20,
          activeSession: activeSessionB
            ? {
                sessionId: activeSessionB.id,
                currentQuestionIndex: activeSessionB.current_question_index,
                status: activeSessionB.status,
              }
            : null,
        },
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Start Session
// ---------------------------------------------------------------------------
router.post('/start-session', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { quizType } = req.body;

  if (!['TYPE_A', 'TYPE_B'].includes(quizType)) {
    return res.status(400).json({ success: false, error: 'Invalid quiz type.' });
  }

  const todayNepal = getNepalDateStr();

  // Check 20-round limit per type
  db.get(
    `SELECT COUNT(*) as count FROM quiz_sessions WHERE user_id = ? AND quiz_type = ? AND session_date = ? AND status IN ('TASK_SUBMITTED', 'COMPLETED')`,
    [userId, quizType, todayNepal],
    (err, row) => {
      if (err) return res.status(500).json({ success: false, error: 'Limit verification failed' });
      if (row && row.count >= 20) {
        return res.status(403).json({
          success: false,
          error: `You have completed all 20 rounds of ${quizType === 'TYPE_A' ? 'Quiz A' : 'Quiz B'} for today! It will reset tomorrow at 12:00 AM.`,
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

          // Generate 25 questions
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
// 4. Submit Answer for Questions 1 to 25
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
// 6. Submit Question 26 -> Instant Coin Credit + Alternating Auto-Switch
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

    const currentQuizType = session.quiz_type || 'TYPE_A';
    const totalReward = currentQuizType === 'TYPE_A' ? 100 : 50;
    const assignedAdmin = getNextAssignedAdmin();
    const todayNepal = getNepalDateStr();

    // Block if already completed to prevent coin duping
    db.get('SELECT id, status FROM quiz_26_submissions WHERE session_id = ?', [sessionId], (subErr, existing) => {
      if (existing && existing.status !== 'REJECTED') {
        return res.status(400).json({ 
          success: false, 
          error: 'This round is already completed!' 
        });
      }

      db.get('SELECT * FROM quiz_26_questions WHERE id = ?', [questionId], (qErr, q26) => {
        const qText = q26 ? q26.question_text : 'Quiz 26 Final Question';
        const qId = q26 ? q26.id : (questionId || 1);

        // 1. Credit wallet (+100 or +50)
        db.run(
          `UPDATE users SET balance = balance + ?, total_coins_earned = COALESCE(total_coins_earned, 0) + ? WHERE id = ?`,
          [totalReward, totalReward, userId]
        );

        // 2. Add transaction history
        db.run(
          `INSERT INTO transactions (user_id, type, amount, reference_id) VALUES (?, 'QUIZ_REWARD', ?, ?)`,
          [userId, totalReward, `Quiz ${currentQuizType === 'TYPE_A' ? 'Type A' : 'Type B'} Reward`]
        );

        // 3. Complete session
        db.run(`UPDATE quiz_sessions SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?`, [sessionId]);

        // 4. Save/Update submission
        if (existing) {
          db.run(
            `UPDATE quiz_26_submissions 
             SET selected_option = ?, status = 'PENDING', rejection_reason = NULL, reward_coins = ?, is_reward_credited = 1, assigned_admin = ?, created_at = CURRENT_TIMESTAMP 
             WHERE id = ?`,
            [selectedOption, totalReward, assignedAdmin, existing.id]
          );
        } else {
          db.run(
            `INSERT INTO quiz_26_submissions 
             (session_id, user_id, quiz_type, question_id, question_text, selected_option, assigned_admin, status, reward_coins, is_reward_credited) 
             VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, 1)`,
            [sessionId, userId, currentQuizType, qId, qText, selectedOption, assignedAdmin, totalReward]
          );
        }

        // 5. Determine next quiz in alternating sequence
        db.all(
          `SELECT quiz_type, COUNT(*) as count 
           FROM quiz_sessions 
           WHERE user_id = ? AND session_date = ? AND status = 'COMPLETED' 
           GROUP BY quiz_type`,
          [userId, todayNepal],
          (cErr, counts) => {
            let typeAUsed = 0;
            let typeBUsed = 0;
            (counts || []).forEach((c) => {
              if (c.quiz_type === 'TYPE_A') typeAUsed = c.count;
              if (c.quiz_type === 'TYPE_B') typeBUsed = c.count;
            });

            // Alternate: If finished Type A -> next is Type B; If finished Type B -> next is Type A
            let nextQuizType = null;
            if (currentQuizType === 'TYPE_A') {
              if (typeBUsed < 20) {
                nextQuizType = 'TYPE_B';
              } else if (typeAUsed < 20) {
                nextQuizType = 'TYPE_A';
              }
            } else {
              if (typeAUsed < 20) {
                nextQuizType = 'TYPE_A';
              } else if (typeBUsed < 20) {
                nextQuizType = 'TYPE_B';
              }
            }

            const allFinished = typeAUsed >= 20 && typeBUsed >= 20;

            res.json({
              success: true,
              rewardCoins: totalReward,
              currentQuizType,
              nextQuizType,
              allFinished,
              typeAUsed,
              typeBUsed,
              message: `+${totalReward} Coins added to your wallet!`,
            });
          }
        );
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 7. Check Status
// ---------------------------------------------------------------------------
router.get('/session/:sessionId/check-timer', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { sessionId } = req.params;

  db.get(
    `SELECT * FROM quiz_26_submissions WHERE session_id = ? AND user_id = ?`,
    [sessionId, userId],
    (err, sub) => {
      if (err || !sub) return res.status(404).json({ success: false, error: 'Submission not found.' });

      res.json({
        success: true,
        submissionId: sub.id,
        quizType: sub.quiz_type,
        status: sub.status,
        rewardCoins: sub.reward_coins,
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
