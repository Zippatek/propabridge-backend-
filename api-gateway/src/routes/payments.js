const express = require('express');
const router = express.Router();
const PaymentService = require('../services/payment.service');
const { pool } = require('../config/database');
const { proxyRoute } = require('../middleware/route-contracts');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

const requireAdmin = (req, res, next) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(401).json({ error: 'Unauthorized — admin token required' });
    }
    next();
};

/**
 * 1. Initialize Checkout (Card Payment) - Generic alternative to landmap
 * POST /payments/checkout
 */
router.post('/checkout', proxyRoute(requireAdmin, async (req, res) => {
  try {
    const { amount, reservation_id, type, user_id, user_email } = req.body;
    if (!user_id || !user_email) return res.status(400).json({ success: false, message: 'User ID and email required' });
    
    // Generate a unique reference
    const reference = `PB-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    // Initialize Paystack checkout
    const paymentData = await PaymentService.initializePayment({
      amount: parseFloat(amount),
      email: user_email,
      reference,
      metadata: { user_id, reservation_id, type }
    });

    // Save initial transaction record
    const client = await pool.connect();
    try {
      await client.query(`
        INSERT INTO payments 
        (user_id, reservation_id, provider, amount, currency, type, paystack_reference, status)
        VALUES ($1, $2, 'paystack', $3, 'NGN', $4, $5, 'initialized')
      `, [user_id, reservation_id || null, amount, type || 'full', reference]);
    } finally {
      client.release();
    }

    res.json({ success: true, authorization_url: paymentData.data.authorization_url, reference });
  } catch (error) {
    console.error('Checkout error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}));

/**
 * 2. Get or Generate Virtual Account (Bank Transfer)
 * POST /payments/virtual-account
 */
router.post('/virtual-account', proxyRoute(requireAdmin, async (req, res) => {
  try {
    const { user_id, user_email, user_name } = req.body;
    if (!user_id || !user_email) return res.status(400).json({ success: false, message: 'User ID and email required' });

    let firstName = 'Customer';
    let lastName = 'Propabridge';
    if (user_name) {
      const parts = user_name.split(' ');
      firstName = parts[0];
      if (parts.length > 1) lastName = parts.slice(1).join(' ');
    }

    const account = await PaymentService.getOrCreateVirtualAccount(
      user_id,
      user_email,
      firstName,
      lastName,
      '08000000000'
    );
    
    res.json({ success: true, data: account });
  } catch (error) {
    console.error('Virtual account error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}));

/**
 * 3. Paystack Webhook endpoint (Listens to assign.success, etc)
 * POST /payments/webhook
 */
router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.headers['x-paystack-signature'];
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));

  if (!PaymentService.verifyWebhookSignature(signature, rawBody)) {
    return res.status(401).send('Invalid signature');
  }

  res.sendStatus(200);

  const event = req.body;
  if (event.event === 'charge.success') {
    const reference = event.data && event.data.reference;
    try {
      const vo = require('../services/verification-orders');
      await vo.applyPaidByReference(reference, event.data);
    } catch (e) {
      console.error('[payments webhook] verification order apply failed:', e.message);
    }
  } else if (event.event === 'assign.success') {
    console.log('✅ Virtual account assigned:', event.data.account_number);
  }
});

module.exports = router;
