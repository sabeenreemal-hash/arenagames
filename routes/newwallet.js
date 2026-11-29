// backend/routes/newwallet.js

const express = require('express');
const router = express.Router();
const db = require('../database');
const authenticateToken = require('../middleware/auth');

// Default constants (Overridable via new_wallet_config table)
const DEFAULT_CYCLE_DAYS = 30;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// ===========================================================================
// 0. Database Auto-Migration & Schema Setup (Non-destructive)
// ===========================================================================
db.serialize(() => {
  // New Withdrawals Table
  db.run(`
    CREATE TABLE IF NOT EXISTS new_withdrawals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      payment_method TEXT NOT NULL,
      account_info TEXT NOT NULL,
      tier_id TEXT NOT NULL,
      coin_amount INTEGER NOT NULL,
      payout_amount REAL NOT NULL,
      currency TEXT DEFAULT 'NPR',
      bonus_note TEXT,
      status TEXT DEFAULT 'PENDING',
      rejection_reason TEXT,
      cycle_number INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      processed_at DATETIME,
      processed_by TEXT
    )
  `);

  // New Wallet Configuration Table
  db.run(`
    CREATE TABLE IF NOT EXISTS new_wallet_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  // Add monthly withdrawal tracking columns to users table if absent
  db.run("ALTER TABLE users ADD COLUMN last_monthly_withdrawal_at TEXT", () => {});
  db.run("ALTER TABLE users ADD COLUMN monthly_cycle_count INTEGER DEFAULT 0", () => {});

  // Seed default configuration
  const defaultConfigs = [
    ['cycle_days', '30'],
    ['old_user_grace_allowed', 'true'],
    ['whatsapp_number', '+9779800000000'],
    ['whatsapp_default_msg', 'Hello Arena Games Support, I have a question regarding my monthly redemption.'],
    ['redemption_explanation_title', 'Why does redemption take 1 month?'],
    ['redemption_explanation_body', 'We earn revenue through in-app advertisements and sponsor partner networks. These advertising partners pay out on 30 to 60-day NET billing cycles. We share 50% of our real earned revenue with players. Monthly cycles ensure Arena Games remains 100% sustainable and financially secure!'],
    ['payment_methods', JSON.stringify([
      { id: 'eSewa', name: 'eSewa Mobile Wallet', icon: '🟢', min_coins: 100000, currency: 'NPR', label: 'eSewa ID (Mobile Number)', hint: '98XXXXXXXX', enabled: true },
      { id: 'Khalti', name: 'Khalti Digital Wallet', icon: '🟣', min_coins: 100000, currency: 'NPR', label: 'Khalti ID (Mobile Number)', hint: '98XXXXXXXX', enabled: true }
    ])],
    ['redemption_tiers', JSON.stringify([
      { id: 'tier_100k', name: '1 Monthly Card', coins: 100000, payout: 1000, currency: 'NPR', popular: false, bonus: 'Standard' },
      { id: 'tier_200k', name: '2 Monthly Cards', coins: 200000, payout: 2100, currency: 'NPR', popular: true, bonus: '+ NPR 100 Bonus' },
      { id: 'tier_500k', name: '5 Monthly Cards', coins: 500000, payout: 5500, currency: 'NPR', popular: false, bonus: '+ 1 Weekly Bonus Card' },
      { id: 'tier_1m',   name: '10 Monthly Cards', coins: 1000000, payout: 11500, currency: 'NPR', popular: false, bonus: '+ 2 Weekly Cards + VIP Priority' }
    ])],
    ['promotional_offers', JSON.stringify([
      { id: 'promo_starter', title: '50/50 Revenue Guarantee', description: 'Real advertiser ad-spend shared directly with you every month.', tag: 'Transparent' },
      { id: 'promo_combo', title: 'Monthly + Weekly Card Bundle', description: 'Redeem 500k coins or higher to receive a bonus Weekly Booster Card.', tag: 'Popular Offer' }
    ])]
  ];

  defaultConfigs.forEach(([key, val]) => {
    db.run("INSERT OR IGNORE INTO new_wallet_config (key, value) VALUES (?, ?)", [key, val]);
  });
});

// Helper: Parse SQLite CURRENT_TIMESTAMP UTC
function parseUtc(val) {
  if (!val) return null;
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
    return new Date(s.replace(' ', 'T') + 'Z');
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

// Helper: Read Config Value
function getConfig(key, defaultVal, cb) {
  db.get("SELECT value FROM new_wallet_config WHERE key = ?", [key], (err, row) => {
    if (err || !row) return cb(defaultVal);
    try {
      cb(JSON.parse(row.value));
    } catch (_) {
      cb(row.value);
    }
  });
}

// ===========================================================================
// 1. User Wallet Details, Monthly Cycle Status & Eligibility
// ===========================================================================
router.get('/status', authenticateToken, (req, res) => {
  const userId = req.user.id;

  db.get(
    `SELECT id, username, email, balance, COALESCE(weekly_coins, 0) as weekly_coins, 
            created_at, last_monthly_withdrawal_at, monthly_cycle_count 
     FROM users WHERE id = ?`,
    [userId],
    (err, user) => {
      if (err || !user) return res.status(404).json({ error: 'User not found' });

      // Fetch pending monthly withdrawal if any
      db.get(
        `SELECT * FROM new_withdrawals WHERE user_id = ? AND status = 'PENDING' ORDER BY id DESC LIMIT 1`,
        [userId],
        (pErr, pendingTx) => {
          // Read configuration
          db.all("SELECT key, value FROM new_wallet_config", (cErr, configRows) => {
            const configMap = {};
            (configRows || []).forEach(r => { configMap[r.key] = r.value; });

            const cycleDays = parseInt(configMap['cycle_days'] || '30', 10);
            const cycleMs = cycleDays * ONE_DAY_MS;
            const now = Date.now();

            const joinDate = parseUtc(user.created_at) || new Date();
            const lastWithdrawal = parseUtc(user.last_monthly_withdrawal_at);

            // Calculate base date for current 30-day cycle
            const cycleBaseDate = lastWithdrawal ? lastWithdrawal : joinDate;
            const cycleBaseTime = cycleBaseDate.getTime();
            const nextEligibleTime = cycleBaseTime + cycleMs;

            const msRemaining = Math.max(0, nextEligibleTime - now);
            const daysRemaining = Math.ceil(msRemaining / ONE_DAY_MS);
            const daysPassedInCycle = Math.min(cycleDays, Math.floor((now - cycleBaseTime) / ONE_DAY_MS));

            // Old user handling: If registered > 30 days ago and no withdrawal, grant slot
            let isCycleCompleted = now >= nextEligibleTime;
            let canRedeem = isCycleCompleted && !pendingTx;
            let lockReason = null;

            if (pendingTx) {
              canRedeem = false;
              lockReason = 'PENDING_WITHDRAWAL_UNDER_REVIEW';
            } else if (!isCycleCompleted) {
              canRedeem = false;
              lockReason = 'MONTHLY_CYCLE_IN_PROGRESS';
            }

            let tiers = [];
            let paymentMethods = [];
            let promotions = [];

            try { tiers = JSON.parse(configMap['redemption_tiers'] || '[]'); } catch (_) {}
            try { paymentMethods = JSON.parse(configMap['payment_methods'] || '[]'); } catch (_) {}
            try { promotions = JSON.parse(configMap['promotional_offers'] || '[]'); } catch (_) {}

            // Calculate available monthly card credits based on balance
            const userBalance = user.balance || 0;
            const baseCardCost = (tiers.length > 0 && tiers[0].coins) ? tiers[0].coins : 100000;
            const earnedCardCredits = Math.floor(userBalance / baseCardCost);

            res.json({
              success: true,
              balance: userBalance,
              weekly_coins: user.weekly_coins || 0,
              cycle_days_total: cycleDays,
              days_passed_in_cycle: daysPassedInCycle,
              days_remaining: daysRemaining,
              cycle_progress: (daysPassedInCycle / cycleDays).clamp01(),
              next_eligible_date: new Date(nextEligibleTime).toISOString(),
              can_redeem: canRedeem,
              lock_reason: lockReason,
              has_pending: !!pendingTx,
              pending_withdrawal: pendingTx || null,
              earned_monthly_cards: earnedCardCredits,
              available_redemption_slots: canRedeem ? 1 : 0,
              tiers,
              payment_methods: paymentMethods.filter(p => p.enabled !== false),
              promotions,
              explanation: {
                title: configMap['redemption_explanation_title'] || 'Why does redemption take 1 month?',
                body: configMap['redemption_explanation_body'] || '',
                whatsapp_number: configMap['whatsapp_number'] || '+9779800000000',
                whatsapp_message: configMap['whatsapp_default_msg'] || 'Hello Arena Games Support'
              }
            });
          });
        }
      );
    }
  );
});

// Helper for numeric clamp
Number.prototype.clamp01 = function() {
  return Math.min(Math.max(this, 0), 1);
};

// ===========================================================================
// 2. Submit Monthly Redemption Request
// ===========================================================================
router.post('/redeem', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { tier_id, payment_method, account_info } = req.body;

  if (!tier_id || !payment_method || !account_info) {
    return res.status(400).json({ error: 'Please select a tier, payment gateway, and provide account details.' });
  }

  const cleanAccount = String(account_info).trim();
  if (cleanAccount.length < 5) {
    return res.status(400).json({ error: 'Invalid account identifier or phone number.' });
  }

  db.all("SELECT key, value FROM new_wallet_config", (cErr, configRows) => {
    const config = {};
    (configRows || []).forEach(r => { config[r.key] = r.value; });

    let tiers = [];
    try { tiers = JSON.parse(config['redemption_tiers'] || '[]'); } catch (_) {}
    const matchedTier = tiers.find(t => t.id === tier_id);

    if (!matchedTier) {
      return res.status(400).json({ error: 'Selected redemption tier is no longer active.' });
    }

    db.get(
      "SELECT id, balance, created_at, last_monthly_withdrawal_at, monthly_cycle_count FROM users WHERE id = ?",
      [userId],
      (uErr, user) => {
        if (uErr || !user) return res.status(404).json({ error: 'User account not found.' });

        const now = Date.now();
        const cycleDays = parseInt(config['cycle_days'] || '30', 10);
        const cycleMs = cycleDays * ONE_DAY_MS;

        const joinDate = parseUtc(user.created_at) || new Date();
        const lastWithdrawal = parseUtc(user.last_monthly_withdrawal_at);
        const cycleBaseDate = lastWithdrawal ? lastWithdrawal : joinDate;
        const nextEligibleTime = cycleBaseDate.getTime() + cycleMs;

        if (now < nextEligibleTime) {
          const daysLeft = Math.ceil((nextEligibleTime - now) / ONE_DAY_MS);
          return res.status(403).json({
            error: `Monthly cycle in progress. Your next redemption unlocks in ${daysLeft} day(s).`
          });
        }

        if ((user.balance || 0) < matchedTier.coins) {
          return res.status(400).json({
            error: `Insufficient coins. You have ${(user.balance || 0).toLocaleString()} coins, but ${matchedTier.coins.toLocaleString()} are required.`
          });
        }

        // Prevent concurrent pending withdrawals
        db.get(
          "SELECT id FROM new_withdrawals WHERE user_id = ? AND status = 'PENDING'",
          [userId],
          (pErr, pending) => {
            if (pending) {
              return res.status(400).json({
                error: 'You already have a monthly redemption pending verification. Please allow admin 2-3 business days.'
              });
            }

            const nextCycleNum = (user.monthly_cycle_count || 0) + 1;

            // Insert into new_withdrawals
            db.run(
              `INSERT INTO new_withdrawals (
                user_id, payment_method, account_info, tier_id, coin_amount, 
                payout_amount, currency, bonus_note, status, cycle_number
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
              [
                userId,
                payment_method,
                cleanAccount,
                matchedTier.id,
                matchedTier.coins,
                matchedTier.payout,
                matchedTier.currency || 'NPR',
                matchedTier.bonus || '',
                nextCycleNum
              ],
              function (insertErr) {
                if (insertErr) {
                  return res.status(500).json({ error: 'Failed to record withdrawal: ' + insertErr.message });
                }

                const newWithdrawalId = this.lastID;

                // Create audit record in existing transactions table for universal audit trail
                db.run(
                  `INSERT INTO transactions (user_id, type, amount, reference_id) 
                   VALUES (?, 'MONTHLY_REDEEM_PENDING', 0, ?)`,
                  [userId, `NEW_W_${newWithdrawalId}`]
                );

                res.json({
                  success: true,
                  message: `Successfully requested ${matchedTier.name} (₹${matchedTier.payout})! Our team will process your payout within 2-3 business days.`,
                  withdrawal_id: newWithdrawalId,
                  coins_reserved: matchedTier.coins,
                  payout_amount: matchedTier.payout
                });
              }
            );
          }
        );
      }
    );
  });
});

// ===========================================================================
// 3. User Redemption History (Separated from old ledger)
// ===========================================================================
router.get('/history', authenticateToken, (req, res) => {
  db.all(
    `SELECT * FROM new_withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 50`,
    [req.user.id],
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'Failed to fetch history' });
      res.json(rows || []);
    }
  );
});

// ===========================================================================
// 4. ADMIN APIs (Secured for standalone admin panel)
// ===========================================================================

// Admin Stats: Users breakdown, monthly metrics, pending review
router.get('/admin/overview', (req, res) => {
  const todayStr = new Date().toISOString().split('T')[0];
  const sevenDaysAgo = new Date(Date.now() - 7 * ONE_DAY_MS).toISOString();
  const thirtyDaysAgo = new Date(Date.now() - 30 * ONE_DAY_MS).toISOString();

  db.serialize(() => {
    db.get("SELECT COUNT(*) as total_users FROM users", (e1, r1) => {
      db.get("SELECT COUNT(*) as new_users_7d FROM users WHERE created_at >= ?", [sevenDaysAgo], (e2, r2) => {
        db.get("SELECT COUNT(*) as old_users_30d FROM users WHERE created_at < ?", [thirtyDaysAgo], (e3, r3) => {
          db.get("SELECT COUNT(*) as pending_count, COALESCE(SUM(payout_amount), 0) as pending_payout FROM new_withdrawals WHERE status = 'PENDING'", (e4, r4) => {
            db.get("SELECT COUNT(*) as approved_count, COALESCE(SUM(payout_amount), 0) as approved_payout FROM new_withdrawals WHERE status = 'APPROVED'", (e5, r5) => {
              res.json({
                total_users: r1?.total_users || 0,
                new_users_7d: r2?.new_users_7d || 0,
                old_users_30d: r3?.old_users_30d || 0,
                pending_count: r4?.pending_count || 0,
                pending_payout: r4?.pending_payout || 0,
                approved_count: r5?.approved_count || 0,
                approved_payout: r5?.approved_payout || 0,
              });
            });
          });
        });
      });
    });
  });
});

// Admin: Query Users with Monthly Eligibility Tracking
router.get('/admin/users', (req, res) => {
  const query = (req.query.q || '').trim();
  let sql = `
    SELECT u.id, u.username, u.email, u.balance, u.created_at, 
           u.last_monthly_withdrawal_at, COALESCE(u.monthly_cycle_count, 0) as monthly_cycle_count,
           (SELECT COUNT(*) FROM new_withdrawals WHERE user_id = u.id AND status = 'PENDING') as has_pending
    FROM users u
  `;
  const params = [];

  if (query) {
    sql += ` WHERE u.id LIKE ? OR u.username LIKE ? OR u.email LIKE ?`;
    params.push(`%${query}%`, `%${query}%`, `%${query}%`);
  }

  sql += ` ORDER BY u.id DESC LIMIT 100`;

  db.all(sql, params, (err, users) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(users || []);
  });
});

// Admin: View Redemptions (Filtered by PENDING, APPROVED, REJECTED)
router.get('/admin/redemptions', (req, res) => {
  const status = req.query.status || 'ALL';
  let sql = `
    SELECT w.*, u.username, u.email, u.balance as user_current_balance
    FROM new_withdrawals w
    JOIN users u ON w.user_id = u.id
  `;
  const params = [];

  if (status !== 'ALL') {
    sql += ` WHERE w.status = ?`;
    params.push(status);
  }

  sql += ` ORDER BY w.id DESC LIMIT 200`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

// Admin: Approve Monthly Withdrawal
router.post('/admin/approve', (req, res) => {
  const { withdrawal_id, admin_note } = req.body;
  if (!withdrawal_id) return res.status(400).json({ error: 'withdrawal_id required' });

  db.get("SELECT * FROM new_withdrawals WHERE id = ?", [withdrawal_id], (err, withdrawal) => {
    if (err || !withdrawal) return res.status(404).json({ error: 'Withdrawal not found' });
    if (withdrawal.status !== 'PENDING') {
      return res.status(400).json({ error: `Withdrawal already resolved as ${withdrawal.status}` });
    }

    db.get("SELECT balance FROM users WHERE id = ?", [withdrawal.user_id], (uErr, user) => {
      if (uErr || !user) return res.status(404).json({ error: 'User not found' });
      if ((user.balance || 0) < withdrawal.coin_amount) {
        return res.status(400).json({
          error: `User has only ${user.balance || 0} coins, but request requires ${withdrawal.coin_amount} coins.`
        });
      }

      const nowIso = new Date().toISOString();

      db.serialize(() => {
        db.run('BEGIN TRANSACTION');

        // 1. Deduct coins from user balance & record cycle
        db.run(
          `UPDATE users 
           SET balance = balance - ?, 
               last_monthly_withdrawal_at = ?, 
               monthly_cycle_count = COALESCE(monthly_cycle_count, 0) + 1 
           WHERE id = ?`,
          [withdrawal.coin_amount, nowIso, withdrawal.user_id]
        );

        // 2. Mark withdrawal approved
        db.run(
          `UPDATE new_withdrawals 
           SET status = 'APPROVED', processed_at = ?, processed_by = ? 
           WHERE id = ?`,
          [nowIso, admin_note || 'Admin Master', withdrawal_id]
        );

        // 3. Log to main transactions table
        db.run(
          `INSERT INTO transactions (user_id, type, amount, reference_id) 
           VALUES (?, 'MONTHLY_REDEEM_APPROVED', ?, ?)`,
          [withdrawal.user_id, -withdrawal.coin_amount, `NEW_W_APP_${withdrawal_id}`]
        );

        db.run('COMMIT', (commitErr) => {
          if (commitErr) {
            db.run('ROLLBACK');
            return res.status(500).json({ error: 'Transaction failed: ' + commitErr.message });
          }
          res.json({ success: true, message: `Withdrawal #${withdrawal_id} approved and coins deducted successfully!` });
        });
      });
    });
  });
});

// Admin: Reject Monthly Withdrawal (Coins are not deducted)
router.post('/admin/reject', (req, res) => {
  const { withdrawal_id, reason } = req.body;
  if (!withdrawal_id || !reason) {
    return res.status(400).json({ error: 'withdrawal_id and rejection reason are required.' });
  }

  db.get("SELECT * FROM new_withdrawals WHERE id = ?", [withdrawal_id], (err, withdrawal) => {
    if (err || !withdrawal) return res.status(404).json({ error: 'Withdrawal not found' });
    if (withdrawal.status !== 'PENDING') {
      return res.status(400).json({ error: `Withdrawal already resolved as ${withdrawal.status}` });
    }

    const nowIso = new Date().toISOString();
    db.serialize(() => {
      db.run(
        `UPDATE new_withdrawals 
         SET status = 'REJECTED', rejection_reason = ?, processed_at = ? 
         WHERE id = ?`,
        [reason, nowIso, withdrawal_id],
        (updateErr) => {
          if (updateErr) return res.status(500).json({ error: updateErr.message });

          // Audit log in transactions table
          db.run(
            `INSERT INTO transactions (user_id, type, amount, reference_id) 
             VALUES (?, 'MONTHLY_REDEEM_REJECTED', 0, ?)`,
            [withdrawal.user_id, `NEW_W_REJ_${withdrawal_id}`]
          );

          res.json({ success: true, message: `Withdrawal #${withdrawal_id} rejected.` });
        }
      );
    });
  });
});

// Admin: Get All System Configurations
router.get('/admin/config', (req, res) => {
  db.all("SELECT key, value FROM new_wallet_config", (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const configMap = {};
    (rows || []).forEach(r => {
      try {
        configMap[r.key] = JSON.parse(r.value);
      } catch (_) {
        configMap[r.key] = r.value;
      }
    });
    res.json(configMap);
  });
});

// Admin: Update System Configurations
router.post('/admin/config', (req, res) => {
  const { key, value } = req.body;
  if (!key || value === undefined) {
    return res.status(400).json({ error: 'Both key and value are required.' });
  }

  const strVal = typeof value === 'object' ? JSON.stringify(value) : String(value);

  db.run(
    "INSERT INTO new_wallet_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?",
    [key, strVal, strVal],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, message: `Configuration '${key}' updated successfully.` });
    }
  );
});

module.exports = router;
