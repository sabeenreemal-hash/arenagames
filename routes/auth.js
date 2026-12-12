const crypto = require('crypto');

// Promisified SQLite helpers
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

    // Case-insensitive duplicate check
    const existing = await dbGet(
      'SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)',
      [cleanUser, cleanEmail]
    );
    if (existing) {
      return res.status(400).json({ error: 'Username or Email is already registered' });
    }

    // Validate referral code before hashing/inserting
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
      // Re-check inside transaction to prevent double-tap race conditions
      const dupCheck = await dbGet(
        'SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)',
        [cleanUser, cleanEmail]
      );
      if (dupCheck) {
        const dupErr = new Error('Username or Email is already registered');
        dupErr.statusCode = 400;
        throw dupErr;
      }

      // Insert user, retrying if generated referral_code collides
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

      // 2. Audit Trail for New User's 100 Coin Signup Bonus
      await dbRun(
        `INSERT INTO transactions (user_id, type, amount, reference_id, created_at)
         VALUES (?, 'SIGNUP_BONUS', ?, 'SYSTEM_WELCOME', CURRENT_TIMESTAMP)`,
        [insertedUserId, SIGNUP_BONUS_COINS]
      );

      // 3. Credit the referrer sequentially inside the same transaction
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
      userId: newUserId,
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
