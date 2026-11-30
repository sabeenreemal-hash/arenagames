// backend/routes/timewall.js

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../database');
const authenticateToken = require('../middleware/auth');

// Official TimeWall Server IPs
const WHITELISTED_IPS = [
  '18.156.132.55',
  '51.81.120.73',
  '142.111.248.18'
];

const DEFAULT_SECRET_KEY = '305ce6d7d1ce8999770352b17d4bf15e';
const DEFAULT_POSTBACK_URL = 'https://api.rubylune.com/api/timewall/postback';

// ===========================================================================
// 0. Auto-Migration & Schema Self-Healing
// ===========================================================================
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS timewall_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      txid TEXT UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      coins INTEGER NOT NULL,
      revenue REAL DEFAULT 0.0,
      offer_name TEXT DEFAULT '',
      offer_detail TEXT DEFAULT '',
      withdraw_id TEXT DEFAULT '',
      reason TEXT DEFAULT '',
      user_ip TEXT DEFAULT '',
      raw_query TEXT DEFAULT '',
      status TEXT DEFAULT 'COMPLETED',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  db.run(`CREATE INDEX IF NOT EXISTS idx_timewall_txid ON timewall_transactions(txid);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_timewall_user ON timewall_transactions(user_id);`);

  // Ensure default configurations exist in app_config
  db.run(`INSERT OR IGNORE INTO app_config (key, value) VALUES ('timewall_oid', '21f38a8af19d2013')`);
  db.run(`INSERT OR IGNORE INTO app_config (key, value) VALUES ('timewall_secret_key', '${DEFAULT_SECRET_KEY}')`);
  db.run(`INSERT OR IGNORE INTO app_config (key, value) VALUES ('timewall_postback_url', '${DEFAULT_POSTBACK_URL}')`);
});

// Helper: Extract clean IPv4 address (handles reverse proxies & IPv6-mapped IPv4)
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  let ip = forwarded ? forwarded.split(',')[0].trim() : (req.socket.remoteAddress || req.ip || '');
  if (ip.startsWith('::ffff:')) {
    ip = ip.replace('::ffff:', '');
  }
  return ip;
}

// Helper: Byte-order HMAC-SHA256 signature verification matching TimeWall specs
function verifyTimeWallSignature(queryParams, receivedSignature, secretKey, baseUrl) {
  const activeKey = (secretKey || DEFAULT_SECRET_KEY).trim();
  if (!activeKey) return true;
  if (!receivedSignature) return false;

  // 1. Sort all query parameter keys alphabetically in byte order (excluding 'signature')
  const sortedKeys = Object.keys(queryParams)
    .filter((k) => k.toLowerCase() !== 'signature')
    .sort();

  // 2. Start with postback base URL up to '?'
  let rawString = baseUrl.split('?')[0];

  // 3. Append each key followed directly by its value with nothing in between
  for (const key of sortedKeys) {
    const val = queryParams[key] !== undefined && queryParams[key] !== null ? String(queryParams[key]) : '';
    rawString += key + val;
  }

  // 4. Compute HMAC-SHA256 lowercase hex
  const computedHash = crypto
    .createHmac('sha256', activeKey)
    .update(rawString)
    .digest('hex')
    .toLowerCase();

  const computedBuf = Buffer.from(computedHash, 'utf8');
  const receivedBuf = Buffer.from(String(receivedSignature).toLowerCase(), 'utf8');

  if (computedBuf.length !== receivedBuf.length) return false;
  return crypto.timingSafeEqual(computedBuf, receivedBuf);
}

// ===========================================================================
// 1. TimeWall Postback Processing (GET & POST supported)
// ===========================================================================
async function handleTimeWallPostback(req, res) {
  const clientIp = getClientIp(req);
  const data = req.method === 'POST' ? { ...req.query, ...req.body } : req.query;

  console.log(`[TIMEWALL POSTBACK] From IP: ${clientIp}`, data);

  // 1. IP Whitelisting (allows local / test requests)
  const isLocal = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === 'localhost';
  const isWhitelisted = WHITELISTED_IPS.includes(clientIp) || isLocal;

  if (!isWhitelisted && process.env.NODE_ENV === 'production') {
    console.warn(`[TIMEWALL BLOCKED] Non-whitelisted IP: ${clientIp}`);
    return res.status(403).send('FORBIDDEN_IP');
  }

  const {
    userid,
    txid,
    revenue,
    currency,
    type = 'credit',
    withdrawid = '',
    reason = '',
    offername = '',
    offerdetail = '',
    signature
  } = data;

  if (!userid || !txid || currency === undefined) {
    return res.status(400).send('MISSING_REQUIRED_PARAMETERS');
  }

  const coinAmount = parseInt(currency, 10);
  const userId = parseInt(userid, 10);
  const revUsd = parseFloat(revenue) || 0.0;

  if (isNaN(userId) || isNaN(coinAmount)) {
    return res.status(400).send('INVALID_DATA_TYPES');
  }

  // 2. Signature Validation
  db.get("SELECT value FROM app_config WHERE key = 'timewall_secret_key'", (err, cfg) => {
    const secretKey = (cfg?.value || DEFAULT_SECRET_KEY).trim();
    const isValidSig = verifyTimeWallSignature(data, signature, secretKey, DEFAULT_POSTBACK_URL);

    if (!isValidSig) {
      console.warn(`[TIMEWALL REJECTED] Invalid signature for txid=${txid}`);
      return res.status(400).send('INVALID_SIGNATURE');
    }

    // 3. Idempotency Check: Prevent duplicate crediting
    db.get('SELECT id FROM timewall_transactions WHERE txid = ?', [txid], (txErr, existingTx) => {
      if (existingTx) {
        console.log(`[TIMEWALL DUPLICATE] Transaction ${txid} already credited.`);
        return res.status(200).send('OK');
      }

      // 4. Verify User Exists
      db.get('SELECT id, balance FROM users WHERE id = ?', [userId], (uErr, user) => {
        if (uErr || !user) {
          console.warn(`[TIMEWALL USER MISSING] User ID ${userId} does not exist.`);
          return res.status(404).send('USER_NOT_FOUND');
        }

        const isReversal =
          type.toLowerCase().includes('reversal') ||
          type.toLowerCase().includes('chargeback') ||
          type.toLowerCase().includes('cancelled');

        const netCoins = isReversal ? -Math.abs(coinAmount) : Math.abs(coinAmount);
        const refId = `TIMEWALL_${txid}`;

        // 5. Execute Atomic Database Updates
        db.serialize(() => {
          db.run('BEGIN TRANSACTION');

          const userSql = !isReversal
            ? `UPDATE users 
               SET balance = COALESCE(balance, 0) + ?, 
                   total_coins_earned = COALESCE(total_coins_earned, 0) + ? 
               WHERE id = ?`
            : `UPDATE users 
               SET balance = MAX(0, COALESCE(balance, 0) + ?) 
               WHERE id = ?`;

          const userParams = !isReversal ? [netCoins, netCoins, userId] : [netCoins, userId];

          db.run(userSql, userParams, function (uErr2) {
            if (uErr2) {
              console.error('[TIMEWALL USER UPDATE ERROR]:', uErr2.message);
              db.run('ROLLBACK');
              return res.status(500).send('DATABASE_ERROR');
            }

            db.run(
              `INSERT INTO transactions (user_id, type, amount, reference_id) VALUES (?, ?, ?, ?)`,
              [userId, !isReversal ? 'TIMEWALL_CREDIT' : 'TIMEWALL_REVERSAL', netCoins, refId],
              function (txErr2) {
                if (txErr2) {
                  console.error('[TIMEWALL TRANSACTIONS ERROR]:', txErr2.message);
                  db.run('ROLLBACK');
                  return res.status(500).send('DATABASE_ERROR');
                }

                db.run(
                  `INSERT INTO timewall_transactions (
                    txid, user_id, type, coins, revenue, offer_name, offer_detail, 
                    withdraw_id, reason, user_ip, raw_query, status
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED')`,
                  [
                    txid,
                    userId,
                    type,
                    netCoins,
                    revUsd,
                    offername || '',
                    offerdetail || '',
                    withdrawid || '',
                    reason || '',
                    clientIp,
                    JSON.stringify(data)
                  ],
                  function (insErr) {
                    if (insErr) {
                      console.error('[TIMEWALL INSERT ERROR]:', insErr.message);
                      db.run('ROLLBACK');
                      return res.status(500).send('DATABASE_ERROR');
                    }

                    db.run('COMMIT', (cErr) => {
                      if (cErr) {
                        console.error('[TIMEWALL COMMIT ERROR]:', cErr.message);
                        db.run('ROLLBACK');
                        return res.status(500).send('COMMIT_ERROR');
                      }

                      console.log(
                        `✅ [TIMEWALL SUCCESS] ${isReversal ? 'Deducted' : 'Credited'} ${netCoins} coins for User #${userId} (txid: ${txid})`
                      );
                      return res.status(200).send('OK');
                    });
                  }
                );
              }
            );
          });
        });
      });
    });
  });
}

router.get('/postback', handleTimeWallPostback);
router.post('/postback', handleTimeWallPostback);

// ===========================================================================
// 2. Client API: User Launch Info
// ===========================================================================
router.get('/launch-info', authenticateToken, (req, res) => {
  const userId = req.user.id;
  db.get("SELECT value FROM app_config WHERE key = 'timewall_oid'", (err, row) => {
    const oid = row?.value || '21f38a8af19d2013';
    const offerwallUrl = `https://timewall.io/users/login?oid=${encodeURIComponent(
      oid
    )}&uid=${encodeURIComponent(userId)}&tab=games`;

    res.json({
      success: true,
      offerwallUrl,
      oid,
      userId
    });
  });
});

// ===========================================================================
// 3. Client API: User History
// ===========================================================================
router.get('/my-history', authenticateToken, (req, res) => {
  db.all(
    `SELECT id, txid, type, coins, offer_name, created_at 
     FROM timewall_transactions 
     WHERE user_id = ? 
     ORDER BY id DESC LIMIT 50`,
    [req.user.id],
    (err, rows) => {
      if (err) return res.status(500).json({ success: false, error: err.message });
      res.json({ success: true, history: rows || [] });
    }
  );
});

// ===========================================================================
// 4. ADMIN APIs (For https://api.rubylune.com/offerwall)
// ===========================================================================

// Admin Overview Metrics
router.get('/admin/overview', (req, res) => {
  db.serialize(() => {
    db.get(
      `SELECT 
        COUNT(*) as total_claims,
        COUNT(DISTINCT user_id) as total_users,
        COALESCE(SUM(CASE WHEN coins > 0 THEN coins ELSE 0 END), 0) as total_coins_given,
        COALESCE(SUM(revenue), 0.0) as total_revenue_usd,
        COALESCE(SUM(CASE WHEN coins < 0 THEN ABS(coins) ELSE 0 END), 0) as total_coins_reversed
       FROM timewall_transactions`,
      (err, overall) => {
        if (err) return res.status(500).json({ error: err.message });

        db.get(
          `SELECT 
            COUNT(*) as today_claims,
            COUNT(DISTINCT user_id) as today_users,
            COALESCE(SUM(coins), 0) as today_coins,
            COALESCE(SUM(revenue), 0.0) as today_revenue
           FROM timewall_transactions 
           WHERE date(created_at) = date('now')`,
          (tErr, today) => {
            res.json({
              success: true,
              total_claims: overall?.total_claims || 0,
              total_users: overall?.total_users || 0,
              total_coins_given: overall?.total_coins_given || 0,
              total_revenue_usd: (overall?.total_revenue_usd || 0).toFixed(4),
              total_coins_reversed: overall?.total_coins_reversed || 0,
              today_claims: today?.today_claims || 0,
              today_users: today?.today_users || 0,
              today_coins: today?.today_coins || 0,
              today_revenue: (today?.today_revenue || 0).toFixed(4)
            });
          }
        );
      }
    );
  });
});

// Admin Users Breakdown
router.get('/admin/users', (req, res) => {
  const search = (req.query.q || '').trim();
  let sql = `
    SELECT 
      u.id as user_id,
      u.username,
      u.email,
      u.balance as current_balance,
      COUNT(t.id) as total_offers_claimed,
      COALESCE(SUM(t.coins), 0) as total_timewall_coins,
      COALESCE(SUM(t.revenue), 0.0) as total_revenue_generated,
      MAX(t.created_at) as last_claim_at
    FROM users u
    JOIN timewall_transactions t ON u.id = t.user_id
  `;

  const params = [];
  if (search) {
    sql += ` WHERE (u.id LIKE ? OR u.username LIKE ? OR u.email LIKE ?)`;
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }

  sql += ` GROUP BY u.id ORDER BY total_timewall_coins DESC LIMIT 100`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, users: rows || [] });
  });
});

// Admin Transactions Ledger
router.get('/admin/transactions', (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 50;
  const search = (req.query.q || '').trim();

  let sql = `
    SELECT 
      t.*,
      u.username,
      u.email
    FROM timewall_transactions t
    LEFT JOIN users u ON t.user_id = u.id
  `;

  const params = [];
  if (search) {
    sql += ` WHERE (t.txid LIKE ? OR t.user_id LIKE ? OR u.username LIKE ? OR t.offer_name LIKE ?)`;
    params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }

  sql += ` ORDER BY t.id DESC LIMIT ?`;
  params.push(limit);

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, transactions: rows || [] });
  });
});

// Admin Configuration Fetch
router.get('/admin/config', (req, res) => {
  db.all(
    "SELECT key, value FROM app_config WHERE key IN ('timewall_oid', 'timewall_secret_key', 'timewall_postback_url')",
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const config = {};
      (rows || []).forEach((r) => { config[r.key] = r.value; });
      res.json({
        oid: config['timewall_oid'] || '21f38a8af19d2013',
        secretKey: config['timewall_secret_key'] || DEFAULT_SECRET_KEY,
        postbackUrl: config['timewall_postback_url'] || DEFAULT_POSTBACK_URL,
        whitelistedIps: WHITELISTED_IPS
      });
    }
  );
});

// Admin Configuration Update
router.post('/admin/config', (req, res) => {
  const { secretKey, oid, postbackUrl } = req.body;

  db.serialize(() => {
    if (secretKey !== undefined) {
      db.run("INSERT INTO app_config (key, value) VALUES ('timewall_secret_key', ?) ON CONFLICT(key) DO UPDATE SET value = ?", [secretKey, secretKey]);
    }
    if (oid !== undefined) {
      db.run("INSERT INTO app_config (key, value) VALUES ('timewall_oid', ?) ON CONFLICT(key) DO UPDATE SET value = ?", [oid, oid]);
    }
    if (postbackUrl !== undefined) {
      db.run("INSERT INTO app_config (key, value) VALUES ('timewall_postback_url', ?) ON CONFLICT(key) DO UPDATE SET value = ?", [postbackUrl, postbackUrl]);
    }
    res.json({ success: true, message: 'TimeWall configuration updated successfully.' });
  });
});

module.exports = router;
