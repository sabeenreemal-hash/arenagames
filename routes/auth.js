// backend/routes/auth.js

const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../database');
const authenticateToken = require('../middleware/auth');

const JWT_SECRET = 'ARENA_GAMES_SUPER_SECRET_KEY';

// Configurable reward amounts
const SIGNUP_BONUS_COINS = 100;    // New user welcome bonus
const REFERRER_BONUS_COINS = 200;  // Reward for the user who invited them

function generateReferralCode() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

// Normal User Registration
router.post('/register', async (req, res) => {
  try {
    const { fullName, username, email, password, referralCode } = req.body;

    if (!fullName || !username || !email || !password) {
      return res.status(400).json({ error: 'All primary fields are required' });
    }

    const cleanUser = username.trim();
    const cleanEmail = email.trim();
    const cleanName = fullName.trim();
    const cleanRef = (referralCode || '').toString().trim().toUpperCase();

    db.get('SELECT id FROM users WHERE username = ? OR email = ?', [cleanUser, cleanEmail], async (err, existing) => {
      if (err) {
        return res.status(500).json({ error: 'Database error checking account' });
      }
      if (existing) {
        return res.status(400).json({ error: 'Username or Email is already registered' });
      }

      let passwordHash;
      try {
        passwordHash = await bcrypt.hash(password, 10);
      } catch (hashErr) {
        return res.status(500).json({ error: 'Password encryption error' });
      }

      const generatedCode = generateReferralCode();

      if (cleanRef !== '') {
        db.get('SELECT id, username, balance FROM users WHERE UPPER(TRIM(referral_code)) = ?', [cleanRef], (refErr, referrer) => {
          if (refErr || !referrer) {
            return res.status(400).json({ error: 'Invalid referral code. Check spelling or leave empty.' });
          }
          createUserRecord(cleanName, cleanUser, cleanEmail, passwordHash, generatedCode, referrer, res);
        });
      } else {
        createUserRecord(cleanName, cleanUser, cleanEmail, passwordHash, generatedCode, null, res);
      }
    });
  } catch (error) {
    console.error('[Register Error]:', error);
    res.status(500).json({ error: 'An unexpected error occurred during registration' });
  }
});

function createUserRecord(fullName, username, email, passwordHash, code, referrerObj, res) {
  const referrerId = referrerObj ? referrerObj.id : null;
  const nowIso = new Date().toISOString();

  db.serialize(() => {
    db.run('BEGIN TRANSACTION');

    // 1. Create New User with explicit created_at for 30-day monthly tracking
    db.run(
      `INSERT INTO users (
        full_name, username, email, password_hash, referral_code, 
        referred_by_id, balance, created_at, last_active_at, 
        monthly_cycle_count, last_monthly_withdrawal_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0, NULL)`,
      [fullName, username, email, passwordHash, code, referrerId, SIGNUP_BONUS_COINS],
      function (insertErr) {
        if (insertErr) {
          db.run('ROLLBACK');
          console.error('[Insert User Error]:', insertErr.message);
          return res.status(500).json({ error: 'Failed to create user record: ' + insertErr.message });
        }

        const newUserId = this.lastID;

        // 2. Audit Trail for New User's 100 Coin Signup Bonus
        db.run(
          `INSERT INTO transactions (user_id, type, amount, reference_id, created_at) 
           VALUES (?, 'SIGNUP_BONUS', ?, 'SYSTEM_WELCOME', CURRENT_TIMESTAMP)`,
          [newUserId, SIGNUP_BONUS_COINS]
        );

        // 3. If registered via a referral code, credit the referrer
        if (referrerId) {
          db.run(
            `UPDATE users 
             SET balance = balance + ?, 
                 total_referrals = COALESCE(total_referrals, 0) + 1 
             WHERE id = ?`,
            [REFERRER_BONUS_COINS, referrerId]
          );

          db.run(
            `INSERT INTO transactions (user_id, type, amount, reference_id, created_at) 
             VALUES (?, 'REFERRAL_BONUS', ?, ?, CURRENT_TIMESTAMP)`,
            [referrerId, REFERRER_BONUS_COINS, `REF_USER_${newUserId}`]
          );
        }

        db.run('COMMIT', (commitErr) => {
          if (commitErr) {
            db.run('ROLLBACK');
            return res.status(500).json({ error: 'Registration transaction failed' });
          }

          return res.status(201).json({
            success: true,
            message: 'Account registered successfully! 100 bonus coins added.',
            userId: newUserId
          });
        });
      }
    );
  });
}

// User Login
router.post('/login', (req, res) => {
  const { usernameOrEmail, password } = req.body;

  if (!usernameOrEmail || !password) {
    return res.status(400).json({ error: 'Username/email and password are required' });
  }

  const query = `
    SELECT 
      u.*,
      b.icon_url AS creator_badge_icon
    FROM users u
    LEFT JOIN badges b ON u.creator_badge_id = b.id
    WHERE u.username = ? OR u.email = ?
  `;

  db.get(query, [usernameOrEmail.trim(), usernameOrEmail.trim()], async (err, user) => {
    if (err || !user) return res.status(401).json({ error: 'Invalid account credentials' });
    if (user.is_banned === 1) return res.status(403).json({ error: 'Your account is banned' });

    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) return res.status(401).json({ error: 'Invalid account credentials' });

    if (typeof authenticateToken.touchUserActivity === 'function') {
      authenticateToken.touchUserActivity(user.id, true);
    }

    const isCreatorActive = user.creator_badge_enabled == 1 || user.creator_badge_enabled === true;
    const badgeIcon = isCreatorActive
      ? (user.creator_badge_icon || 'https://cdn-icons-png.flaticon.com/512/7653/7653930.png')
      : null;

    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: '30d' });

    res.json({
      token,
      user: {
        id: user.id,
        fullName: user.full_name,
        username: user.username,
        email: user.email,
        referralCode: user.referral_code,
        referred_by_id: user.referred_by_id,
        balance: user.balance,
        currentStreak: user.current_streak || 0,
        currentStone: user.current_stone || 'NONE',
        creator_badge_enabled: isCreatorActive,
        creator_badge_icon: badgeIcon,
      },
    });
  });
});

// GET /api/auth/me - Profile
router.get('/me', authenticateToken, (req, res) => {
  const query = `
    SELECT 
      u.*,
      b.icon_url AS creator_badge_icon
    FROM users u
    LEFT JOIN badges b ON u.creator_badge_id = b.id
    WHERE u.id = ?
  `;

  db.get(query, [req.user.id], (err, user) => {
    if (err || !user) return res.status(404).json({ error: 'User not found' });
    if (user.is_banned === 1) return res.status(403).json({ error: 'Your account is banned' });

    const isCreatorActive = user.creator_badge_enabled == 1 || user.creator_badge_enabled === true;
    const badgeIcon = isCreatorActive
      ? (user.creator_badge_icon || 'https://cdn-icons-png.flaticon.com/512/7653/7653930.png')
      : null;

    res.json({
      user: {
        id: user.id,
        fullName: user.full_name,
        username: user.username,
        email: user.email,
        referralCode: user.referral_code,
        referred_by_id: user.referred_by_id,
        balance: user.balance,
        currentStreak: user.current_streak || 0,
        currentStone: user.current_stone || 'NONE',
        creator_badge_enabled: isCreatorActive,
        creator_badge_icon: badgeIcon,
      },
    });
  });
});

// POST /api/auth/fcm-token - Register device token
router.post('/fcm-token', authenticateToken, (req, res) => {
  const rawToken = req.body.fcmToken || req.body.fcm_token || '';
  const fcmToken = String(rawToken).trim();

  if (!fcmToken) {
    return res.status(400).json({ error: 'fcmToken is required' });
  }

  db.serialize(() => {
    db.run(
      'UPDATE users SET fcm_token = NULL WHERE fcm_token = ? AND id != ?',
      [fcmToken, req.user.id],
      () => {}
    );

    db.run(
      'UPDATE users SET fcm_token = ?, fcm_updated_at = CURRENT_TIMESTAMP, last_active_at = CURRENT_TIMESTAMP WHERE id = ?',
      [fcmToken, req.user.id],
      (err) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to save FCM token' });
        }
        res.json({ success: true });
      }
    );
  });
});

// POST /api/auth/ping
router.post('/ping', authenticateToken, (req, res) => {
  if (typeof authenticateToken.touchUserActivity === 'function') {
    authenticateToken.touchUserActivity(req.user.id, true);
  }
  res.json({ success: true });
});

module.exports = router;
