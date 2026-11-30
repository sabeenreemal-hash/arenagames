// backend/routes/newwallet.js

const express = require('express');
const router = express.Router();
const db = require('../database');
const authenticateToken = require('../middleware/auth');

const CYCLE_DAYS = 30;
const CYCLE_MS = CYCLE_DAYS * 24 * 60 * 60 * 1000;
const MIN_INVOICE_COINS = 5000;
const COINS_PER_TEN_RUPEES = 1000; // 1,000 coins = ₹10 (i.e. 1 coin = ₹0.01)

// ===========================================================================
// 0. Database Auto-Migration & Schema Setup
// ===========================================================================
db.serialize(() => {
  // Invoices Table
  db.run(`
    CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_code TEXT UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      user_name TEXT,
      payment_method TEXT NOT NULL,
      payment_details TEXT NOT NULL,
      coin_amount INTEGER NOT NULL,
      rupee_amount REAL NOT NULL,
      status TEXT DEFAULT 'PENDING',
      rejection_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      processed_at DATETIME,
      processed_by TEXT
    )
  `);

  // Ensure users table has payment method and cycle columns
  db.all("PRAGMA table_info(users)", (err, columns) => {
    if (!err && columns) {
      const colNames = columns.map(c => c.name);
      if (!colNames.includes('payment_method')) {
        db.run("ALTER TABLE users ADD COLUMN payment_method TEXT", () => {});
      }
      if (!colNames.includes('payment_details')) {
        db.run("ALTER TABLE users ADD COLUMN payment_details TEXT", () => {});
      }
      if (!colNames.includes('cycle_started_at')) {
        db.run("ALTER TABLE users ADD COLUMN cycle_started_at DATETIME", () => {});
      }
    }
  });
});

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

function generateInvoiceCode(userId) {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `INV-${dateStr}-U${userId}-${rand}`;
}

// Helper: Evaluates and automatically processes a user's 30-day cycle
function processUserCycle(user, callback) {
  if (!user.payment_method || !user.payment_details || !user.cycle_started_at) {
    return callback(null, { processed: false, reason: 'NO_PAYMENT_METHOD' });
  }

  const cycleStart = parseUtc(user.cycle_started_at);
  if (!cycleStart) {
    return callback(null, { processed: false, reason: 'INVALID_CYCLE_DATE' });
  }

  const now = Date.now();
  const elapsedMs = now - cycleStart.getTime();

  // If 30 days have not passed yet, do nothing
  if (elapsedMs < CYCLE_MS) {
    return callback(null, { processed: false, reason: 'CYCLE_IN_PROGRESS' });
  }

  // 30 days have completed! Check balance
  const balance = user.balance || 0;

  if (balance < MIN_INVOICE_COINS) {
    // Under 5,000 coins: Rollover for another 30-day collection cycle without generating invoice
    db.run(
      `UPDATE users SET cycle_started_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [user.id],
      (err) => {
        if (err) console.error('[Cycle Rollover Error]:', err);
        return callback(null, { processed: true, action: 'ROLLOVER', balance });
      }
    );
    return;
  }

  // Balance >= 5,000: Convert entire balance to Rupees and generate Invoice
  const coinsToConvert = balance;
  const rupeeAmount = parseFloat((coinsToConvert / 100.0).toFixed(2)); // 1,000 coins = ₹10
  const invoiceCode = generateInvoiceCode(user.id);
  const displayName = user.username || user.full_name || `User #${user.id}`;

  db.serialize(() => {
    db.run('BEGIN TRANSACTION');

    // 1. Deduct all converted coins from user & reset cycle
    db.run(
      `UPDATE users 
       SET balance = balance - ?, 
           cycle_started_at = CURRENT_TIMESTAMP 
       WHERE id = ? AND balance >= ?`,
      [coinsToConvert, user.id, coinsToConvert],
      function (updateErr) {
        if (updateErr || this.changes === 0) {
          db.run('ROLLBACK');
          return callback(updateErr || new Error('Coin deduction failed or balance changed.'));
        }

        // 2. Insert invoice record
        db.run(
          `INSERT INTO invoices (
            invoice_code, user_id, user_name, payment_method, 
            payment_details, coin_amount, rupee_amount, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
          [
            invoiceCode,
            user.id,
            displayName,
            user.payment_method,
            user.payment_details,
            coinsToConvert,
            rupeeAmount
          ],
          function (invErr) {
            if (invErr) {
              db.run('ROLLBACK');
              return callback(invErr);
            }

            // 3. Log transaction audit record
            db.run(
              `INSERT INTO transactions (user_id, type, amount, reference_id, created_at)
               VALUES (?, 'INVOICE_GENERATED', ?, ?, CURRENT_TIMESTAMP)`,
              [user.id, -coinsToConvert, invoiceCode],
              (txErr) => {
                if (txErr) console.error('[Invoice Tx Audit Error]:', txErr);

                db.run('COMMIT', (commitErr) => {
                  if (commitErr) {
                    db.run('ROLLBACK');
                    return callback(commitErr);
                  }
                  console.log(`[Invoice Generated] ${invoiceCode} for User ${user.id}: ${coinsToConvert} coins -> ₹${rupeeAmount}`);
                  return callback(null, {
                    processed: true,
                    action: 'INVOICE_GENERATED',
                    invoiceCode,
                    coinsConverted: coinsToConvert,
                    rupeeAmount
                  });
                });
              }
            );
          }
        );
      }
    );
  });
}

// Background Cron: Automatically sweeps all users every 6 hours
setInterval(() => {
  db.all(
    `SELECT id, username, full_name, balance, payment_method, payment_details, cycle_started_at 
     FROM users 
     WHERE payment_method IS NOT NULL AND cycle_started_at IS NOT NULL`,
    (err, users) => {
      if (err || !users) return;
      users.forEach(u => processUserCycle(u, () => {}));
    }
  );
}, 6 * 60 * 60 * 1000);

// ===========================================================================
// 1. User Wallet Status, Cycle Tracking & Auto-Generation Check
// ===========================================================================
router.get('/status', authenticateToken, (req, res) => {
  const userId = req.user.id;

  db.get(
    `SELECT id, username, full_name, balance, payment_method, payment_details, cycle_started_at 
     FROM users WHERE id = ?`,
    [userId],
    (err, user) => {
      if (err || !user) return res.status(404).json({ error: 'User profile not found' });

      // Run automatic cycle check on wallet view
      processUserCycle(user, (pErr, cycleResult) => {
        // Re-read user to get up-to-date balance and cycle after any invoice creation
        db.get(
          `SELECT id, username, full_name, balance, payment_method, payment_details, cycle_started_at 
           FROM users WHERE id = ?`,
          [userId],
          (refErr, freshUser) => {
            const u = freshUser || user;
            const now = Date.now();
            let daysPassed = 0;
            let daysRemaining = CYCLE_DAYS;
            let cycleProgress = 0.0;
            let isCycleActive = false;

            if (u.payment_method && u.payment_details && u.cycle_started_at) {
              const start = parseUtc(u.cycle_started_at);
              if (start) {
                isCycleActive = true;
                const elapsedMs = Math.max(0, now - start.getTime());
                daysPassed = Math.min(CYCLE_DAYS, Math.floor(elapsedMs / (24 * 60 * 60 * 1000)));
                daysRemaining = Math.max(0, CYCLE_DAYS - daysPassed);
                cycleProgress = Math.min(1.0, daysPassed / CYCLE_DAYS);
              }
            }

            res.json({
              success: true,
              balance: u.balance || 0,
              conversion_rate: { coins: 1000, rupees: 10 },
              min_required_coins: MIN_INVOICE_COINS,
              has_payment_method: !!(u.payment_method && u.payment_details),
              payment_method: u.payment_method || null,
              payment_details: u.payment_details || null,
              cycle_days_total: CYCLE_DAYS,
              days_passed: daysPassed,
              days_remaining: daysRemaining,
              cycle_progress: cycleProgress,
              is_cycle_active: isCycleActive,
              auto_generated_event: cycleResult?.action === 'INVOICE_GENERATED' ? cycleResult : null
            });
          }
        );
      });
    }
  );
});

// ===========================================================================
// 2. Set / Update Payment Method (Starts 30-Day Cycle Automatically)
// ===========================================================================
router.post('/payment-method', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const { payment_method, payment_details } = req.body;

  const validMethods = ['GOOGLE_PLAY', 'ESEWA', 'PAYPAL'];
  if (!validMethods.includes(payment_method)) {
    return res.status(400).json({ error: 'Invalid payment method. Choose Google Play, eSewa, or PayPal.' });
  }

  const cleanDetails = String(payment_details || '').trim();
  if (cleanDetails.length < 5) {
    return res.status(400).json({ error: 'Please enter valid payment details or account number.' });
  }

  if (payment_method === 'GOOGLE_PLAY' || payment_method === 'PAYPAL') {
    if (!cleanDetails.includes('@') || !cleanDetails.includes('.')) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
  } else if (payment_method === 'ESEWA') {
    if (!/^(98|97)\d{8}$/.test(cleanDetails)) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit eSewa mobile number.' });
    }
  }

  // Update payment info and start cycle if not already started
  db.get(`SELECT cycle_started_at FROM users WHERE id = ?`, [userId], (err, row) => {
    const cycleQuery = row?.cycle_started_at
      ? `UPDATE users SET payment_method = ?, payment_details = ? WHERE id = ?`
      : `UPDATE users SET payment_method = ?, payment_details = ?, cycle_started_at = CURRENT_TIMESTAMP WHERE id = ?`;

    db.run(cycleQuery, [payment_method, cleanDetails, userId], (upErr) => {
      if (upErr) return res.status(500).json({ error: 'Failed to update payment method.' });

      res.json({
        success: true,
        message: 'Payment method saved! Your 30-day collection period is active.',
        payment_method,
        payment_details: cleanDetails
      });
    });
  });
});

// ===========================================================================
// 3. User Invoice List & Recent Coin Activity
// ===========================================================================
router.get('/invoices', authenticateToken, (req, res) => {
  db.all(
    `SELECT * FROM invoices WHERE user_id = ? ORDER BY id DESC LIMIT 50`,
    [req.user.id],
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'Failed to fetch invoices.' });
      res.json(rows || []);
    }
  );
});

router.get('/activities', authenticateToken, (req, res) => {
  db.all(
    `SELECT id, type, amount, reference_id, created_at 
     FROM transactions 
     WHERE user_id = ? 
     ORDER BY id DESC LIMIT 100`,
    [req.user.id],
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'Failed to fetch activities.' });
      res.json(rows || []);
    }
  );
});

// ===========================================================================
// 4. ADMIN INVOICE MANAGEMENT (Focused exclusively on invoices)
// ===========================================================================

// Admin: Get Invoices with category filter (ALL, PENDING, APPROVED, REJECTED)
router.get('/admin/invoices', (req, res) => {
  const status = (req.query.status || 'ALL').toUpperCase();
  const search = (req.query.q || '').trim();

  let sql = `SELECT * FROM invoices WHERE 1=1`;
  const params = [];

  if (status !== 'ALL') {
    sql += ` AND status = ?`;
    params.push(status);
  }

  if (search) {
    sql += ` AND (invoice_code LIKE ? OR user_name LIKE ? OR payment_details LIKE ? OR user_id = ?)`;
    params.push(`%${search}%`, `%${search}%`, `%${search}%`, search);
  }

  sql += ` ORDER BY id DESC LIMIT 200`;

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

// Admin: Approve Invoice
router.post('/admin/invoices/:id/approve', (req, res) => {
  const invoiceId = req.params.id;
  const adminName = req.body.admin_name || 'Admin';

  db.get(`SELECT * FROM invoices WHERE id = ?`, [invoiceId], (err, inv) => {
    if (err || !inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.status !== 'PENDING') {
      return res.status(400).json({ error: `Invoice is already ${inv.status}.` });
    }

    const now = new Date().toISOString();
    db.run(
      `UPDATE invoices 
       SET status = 'APPROVED', processed_at = ?, processed_by = ? 
       WHERE id = ?`,
      [now, adminName, invoiceId],
      (uErr) => {
        if (uErr) return res.status(500).json({ error: uErr.message });
        res.json({ success: true, message: `Invoice ${inv.invoice_code} has been marked as APPROVED!` });
      }
    );
  });
});

// Admin: Reject Invoice
router.post('/admin/invoices/:id/reject', (req, res) => {
  const invoiceId = req.params.id;
  const reason = (req.body.reason || 'Payment details rejected').trim();
  const adminName = req.body.admin_name || 'Admin';

  db.get(`SELECT * FROM invoices WHERE id = ?`, [invoiceId], (err, inv) => {
    if (err || !inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.status !== 'PENDING') {
      return res.status(400).json({ error: `Invoice is already ${inv.status}.` });
    }

    const now = new Date().toISOString();
    db.run(
      `UPDATE invoices 
       SET status = 'REJECTED', rejection_reason = ?, processed_at = ?, processed_by = ? 
       WHERE id = ?`,
      [reason, now, adminName, invoiceId],
      (uErr) => {
        if (uErr) return res.status(500).json({ error: uErr.message });
        res.json({ success: true, message: `Invoice ${inv.invoice_code} has been REJECTED.` });
      }
    );
  });
});

// Admin: Summary metrics
router.get('/admin/overview', (req, res) => {
  db.serialize(() => {
    db.get(`SELECT COUNT(*) as pending_count, COALESCE(SUM(rupee_amount), 0) as pending_rupees FROM invoices WHERE status = 'PENDING'`, (e1, r1) => {
      db.get(`SELECT COUNT(*) as approved_count, COALESCE(SUM(rupee_amount), 0) as approved_rupees FROM invoices WHERE status = 'APPROVED'`, (e2, r2) => {
        db.get(`SELECT COUNT(*) as rejected_count FROM invoices WHERE status = 'REJECTED'`, (e3, r3) => {
          res.json({
            pending_count: r1?.pending_count || 0,
            pending_rupees: r1?.pending_rupees || 0,
            approved_count: r2?.approved_count || 0,
            approved_rupees: r2?.approved_rupees || 0,
            rejected_count: r3?.rejected_count || 0,
            total_invoices: (r1?.pending_count || 0) + (r2?.approved_count || 0) + (r3?.rejected_count || 0)
          });
        });
      });
    });
  });
});

module.exports = router;
