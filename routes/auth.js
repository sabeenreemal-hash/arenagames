// backend/routes/auth.js

const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../database');
const authenticateToken = require('../middleware/auth');

const JWT_SECRET = 'ARENA_GAMES_SUPER_SECRET_KEY';

// Configurable reward amounts
const SIGNUP_BONUS_COINS = 100;    // New user welcome bonus
const REFERRER_BONUS_COINS = 200;  // Reward for the user who invited them

function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

// Mutex queue so only ONE SQLite transaction runs at a time on `db`
let txQueue = Promise.resolve();
function runInTransaction(work) {
  const result = txQueue.then(async () => {
    await dbRun('BEGIN IMMEDIATE');
    try {
      const value = await work();
      await dbRun('COMMIT');
      return value;
    } catch (err) {
      try {
        await dbRun('ROLLBACK');
      } catch (rollbackErr) {
        console.error('[Rollback Error]:', rollbackErr.message);
      }
      throw err;
    }
  });
  txQueue = result.catch(() => {});
  return result;
}

function generateReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[bytes[i] % chars.length];
  }
  return code;
}

// Normal User Registration
router.post('/register', async (req, res) => {
  try {
    const { fullName, username, email, password, referralCode } = req.body || {};

    if (
      typeof fullName !== 'string' ||
      typeof username !== 'string' ||
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      !fullName.trim() ||
      !username.trim() ||
      !email.trim() ||
      !password
    ) {
      return res.status(400).json({ error: 'All primary fields are required' });
    }

    const cleanName = fullName.trim();
    const cleanUser = username.trim();
    const cleanEmail = email.trim().toLowerCase();

    let cleanRef = (referralCode || '').toString().trim().toUpperCase();
    if (cleanRef === 'NULL' || cleanRef === 'UNDEFINED') {
      cleanRef = '';
    }

    const existing = await dbGet(
      'SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)',
      [cleanUser, cleanEmail]
    );
    if (existing) {
      return res.status(400).json({ error: 'Username or Email is already registered' });
    }

    let referrer = null;
    if (cleanRef !== '') {
      referrer = await dbGet(
        'SELECT id, username, balance FROM users WHERE UPPER(TRIM(referral_code)) = ?',
        [cleanRef]
      );
      if (!referrer) {
        return res.status(400).json({ error: 'Invalid referral code. Check spelling or leave empty.' });
      }
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const newUserId = await runInTransaction(async () => {
      const dupCheck = await dbGet(
        'SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)',
        [cleanUser, cleanEmail]
      );
      if (dupCheck) {
        const dupErr = new Error('Username or Email is already registered');
        dupErr.statusCode = 400;
        throw dupErr;
      }

      let insertedUserId = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        const generatedCode = generateReferralCode();
        try {
          const insertRes = await dbRun(
            `INSERT INTO users (
              full_name, username, email, password_hash, referral_code,
              referred_by_id, balance, created_at, last_active_at,
              monthly_cycle_count, last_monthly_withdrawal_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0, NULL)`,
            [cleanName, cleanUser, cleanEmail, passwordHash, generatedCode, referrer ? referrer.id : null, SIGNUP_BONUS_COINS]
          );
          insertedUserId = insertRes.lastID;
          break;
        } catch (err) {
          if (err.message && err.message.includes('users.referral_code')) {
            continue;
          }
          throw err;
        }
      }

      if (!insertedUserId) {
        throw new Error('Could not generate a unique referral code');
      }

      await dbRun(
        `INSERT INTO transactions (user_id, type, amount, reference_id, created_at)
         VALUES (?, 'SIGNUP_BONUS', ?, 'SYSTEM_WELCOME', CURRENT_TIMESTAMP)`,
        [insertedUserId, SIGNUP_BONUS_COINS]
      );

      if (referrer) {
        await dbRun(
          `UPDATE users
           SET balance = COALESCE(balance, 0) + ?,
               total_referrals = COALESCE(total_referrals, 0) + 1
           WHERE id = ?`,
          [REFERRER_BONUS_COINS, referrer.id]
        );

        await dbRun(
          `INSERT INTO transactions (user_id, type, amount, reference_id, created_at)
           VALUES (?, 'REFERRAL_BONUS', ?, ?, CURRENT_TIMESTAMP)`,
          [referrer.id, REFERRER_BONUS_COINS, `REF_USER_${insertedUserId}`]
        );
      }

      return insertedUserId;
    });

    return res.status(201).json({
      success: true,
      message: 'Account registered successfully! 100 bonus coins added.',
      userId: newUserId
    });
  } catch (error) {
    console.error('[Register Error]:', error);
    if (error.statusCode === 400) {
      return res.status(400).json({ error: error.message });
    }
    if (error.message && error.message.includes('UNIQUE constraint failed')) {
      return res.status(400).json({ error: 'Username or Email is already registered' });
    }
    return res.status(500).json({ error: 'An unexpected error occurred during registration' });
  }
});

// User Login
router.post('/login', (req, res) => {
  const { usernameOrEmail, password } = req.body || {};

  if (!usernameOrEmail || !password) {
    return res.status(400).json({ error: 'Username/email and password are required' });
  }

  const query = `
    SELECT 
      u.*,
      b.icon_url AS creator_badge_icon
    FROM users u
    LEFT JOIN badges b ON u.creator_badge_id = b.id
    WHERE u.username = ? OR LOWER(u.email) = LOWER(?)
  `;

  const input = String(usernameOrEmail).trim();

  db.get(query, [input, input], async (err, user) => {
    try {
      if (err || !user) return res.status(401).json({ error: 'Invalid account credentials' });
      if (user.is_banned === 1) return res.status(403).json({ error: 'Your account is banned' });

      const isValid = await bcrypt.compare(String(password), user.password_hash || '');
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
    } catch (loginErr) {
      console.error('[Login Error]:', loginErr);
      res.status(500).json({ error: 'An unexpected error occurred during login' });
    }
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
