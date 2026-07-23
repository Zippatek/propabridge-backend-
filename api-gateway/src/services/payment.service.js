const axios = require('axios');
const { pool } = require('../config/database');
const crypto = require('crypto');

function resolvePaystackSecret() {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (secret && !secret.includes('mock') && !secret.includes('sk_test_mock')) {
    return secret;
  }
  // Never invent a mock secret — callers must fail loud when payments are attempted.
  throw new Error('PAYSTACK_SECRET_KEY is not configured for payments');
}

const PAYSTACK_BASE_URL = 'https://api.paystack.co';

class PaymentService {
  /**
   * Initialize a Paystack transaction (Card / Bank Transfer UI).
   */
  static async initializePayment({ amount, email, reference, metadata = {} }) {
    try {
      const PAYSTACK_SECRET = resolvePaystackSecret();
      const response = await axios.post(
        `${PAYSTACK_BASE_URL}/transaction/initialize`,
        {
          email,
          amount: amount * 100, // Paystack expects amount in Kobo
          reference,
          metadata,
          callback_url:
            metadata.callback_url ||
            process.env.PAYSTACK_CALLBACK_URL ||
            `${process.env.DASHBOARD_PUBLIC_URL || process.env.NEXTAUTH_URL || 'https://app.propabridge.com'}/dashboard/plots`
        },
        {
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return response.data;
    } catch (error) {
      console.error('Paystack Initialize Error:', error.response?.data || error.message);
      throw new Error('Failed to initialize payment with Paystack');
    }
  }

  /**
   * Verify a Paystack transaction status.
   */
  static async verifyTransaction(reference) {
    try {
      const PAYSTACK_SECRET = resolvePaystackSecret();
      const response = await axios.get(
        `${PAYSTACK_BASE_URL}/transaction/verify/${reference}`,
        {
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET}`
          }
        }
      );
      return response.data;
    } catch (error) {
      console.error('Paystack Verify Error:', error.response?.data || error.message);
      throw new Error('Failed to verify payment with Paystack');
    }
  }

  /**
   * Get or Create a Dedicated Virtual Account (DVA) for a user.
   */
  static async getOrCreateVirtualAccount(userId, email, firstName, lastName, phone) {
    const client = await pool.connect();
    try {
      const PAYSTACK_SECRET = resolvePaystackSecret();
      // 1. Check if user already has an active DVA
      const existingAccountQuery = await client.query(
        'SELECT * FROM virtual_accounts WHERE user_id = $1 AND status = $2',
        [userId, 'active']
      );
      
      if (existingAccountQuery.rows.length > 0) {
        return existingAccountQuery.rows[0];
      }

      // 2. Create customer on Paystack
      const customerRes = await axios.post(
        `${PAYSTACK_BASE_URL}/customer`,
        {
          email,
          first_name: firstName,
          last_name: lastName,
          phone
        },
        {
          headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` }
        }
      ).catch(err => {
        // If customer exists, Paystack returns 400 with customer info sometimes, 
        // or we can fetch by email. For robustness, let's try fetch if creation fails.
        if (err.response && err.response.data.status === false && err.response.data.message.includes('Email already exists')) {
          return axios.get(`${PAYSTACK_BASE_URL}/customer/${email}`, {
            headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` }
          });
        }
        throw err;
      });

      const customerCode = customerRes.data.data.customer_code;
      const customerId = customerRes.data.data.id;

      // 3. Create Dedicated Virtual Account
      const dvaRes = await axios.post(
        `${PAYSTACK_BASE_URL}/dedicated_account`,
        {
          customer: customerCode,
          preferred_bank: 'wema-bank' // Wema or Titan generally used for DVA
        },
        {
          headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` }
        }
      );

      const accountData = dvaRes.data.data;
      
      // 4. Save to DB
      const insertQuery = `
        INSERT INTO virtual_accounts 
        (user_id, customer_id, customer_code, bank_name, account_number, account_name)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
      `;
      
      const newDva = await client.query(insertQuery, [
        userId,
        String(customerId),
        customerCode,
        accountData.bank.name,
        accountData.account_number,
        accountData.account_name
      ]);

      return newDva.rows[0];
    } catch (error) {
      console.error('Paystack DVA Error:', error.response?.data || error.message);
      throw new Error('Failed to generate virtual account');
    } finally {
      client.release();
    }
  }

  /**
   * Verify Paystack webhook signature.
   */
  static verifyWebhookSignature(signature, rawBody) {
    if (!signature || !rawBody) return false;
    let secret;
    try {
      secret = resolvePaystackSecret();
    } catch {
      return false;
    }
    const hash = crypto.createHmac('sha512', secret)
                       .update(rawBody)
                       .digest('hex');
    return hash === signature;
  }
}

module.exports = PaymentService;
