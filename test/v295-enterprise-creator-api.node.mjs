import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { requestContext } from '../src/middleware/requestContext.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { errorHandler } from '../src/middleware/errors.js';
import creatorAdminRoutes from '../src/routes/creatorAdmin.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_ID = '22222222-2222-4222-8222-222222222222';

function setup({
  authenticated = true,
  creatorActive = true,
  creatorLookupError = null,
  rpcResult = { data: { processed: true }, error: null },
  paymentSubmission = {
    id: '33333333-3333-4333-8333-333333333333',
    company_id: COMPANY_ID,
    quote_id: '44444444-4444-4444-8444-444444444444',
    submitted_by: USER_ID,
    payment_method: 'bank_transfer',
    amount_naira: 500000,
    paystack_reference: null,
    status: 'pending',
  },
  paystackResponse = null,
  paystackSecretKey = null,
} = {}) {
  const calls = [];

  const supabase = {
    auth: {
      getUser: async token => {
        if (!authenticated || token !== 'valid-token') {
          return { data: { user: null }, error: new Error('Invalid session') };
        }
        return { data: { user: { id: USER_ID } }, error: null };
      },
    },
    from(table) {
      assert.ok(['creator_admins', 'enterprise_payment_submissions', 'enterprise_commercial_quotes'].includes(table));
      const query = {
        select() { return this; },
        eq() { return this; },
        maybeSingle: async () => table === 'creator_admins'
          ? {
              data: creatorActive ? { user_id: USER_ID } : null,
              error: creatorLookupError,
            }
          : table === 'enterprise_payment_submissions'
          ? { data: paymentSubmission, error: null }
          : { data: null, error: null },
      };
      return query;
    },
    rpc: async (name, args) => {
      calls.push({ name, args });
      return rpcResult;
    },
  };

  const app = express();
  app.use(requestContext);
  app.use(express.json());
  app.use('/api', authMiddleware(supabase));
  const fetchImpl = async () => {
    assert.ok(paystackResponse, 'Unexpected Paystack HTTP request in test');
    return {
      ok: true,
      json: async () => ({ status: true, data: paystackResponse }),
    };
  };
  app.use('/api/creator', creatorAdminRoutes({ paystackSecretKey }, { fetchImpl }));
  app.use(errorHandler);

  return { app, calls };
}

const paymentBody = {
  submissionId: '33333333-3333-4333-8333-333333333333',
  evidenceNote: 'Test bank transfer evidence verified.',
};

const activationBody = {
  quoteId: '44444444-4444-4444-8444-444444444444',
};

const auth = { Authorization: 'Bearer valid-token' };

test('creator endpoints reject requests without bearer authentication', async () => {
  const { app, calls } = setup();
  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .send(activationBody);

  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, 'AUTH_REQUIRED');
  assert.equal(calls.length, 0);
});

test('creator endpoints reject invalid bearer tokens', async () => {
  const { app, calls } = setup();
  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .set('Authorization', 'Bearer invalid-token')
    .send(activationBody);

  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, 'INVALID_SESSION');
  assert.equal(calls.length, 0);
});

test('inactive creator administrators cannot access Enterprise endpoints', async () => {
  const { app, calls } = setup({ creatorActive: false });
  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .set(auth)
    .send(activationBody);

  assert.equal(response.status, 403);
  assert.equal(response.body.error.code, 'CREATOR_ACCESS_DENIED');
  assert.equal(calls.length, 0);
});

test('creator database lookup errors fail closed', async () => {
  const { app, calls } = setup({
    creatorLookupError: new Error('database unavailable'),
  });
  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .set(auth)
    .send(activationBody);

  assert.equal(response.status, 500);
  assert.equal(response.body.error.code, 'INTERNAL_ERROR');
  assert.equal(calls.length, 0);
});

test('payment verification rejects invalid payloads before calling the RPC', async () => {
  const { app, calls } = setup();
  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/payments/verify')
    .set(auth)
    .send({ submissionId: 'not-a-uuid' });

  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, 'VALIDATION_ERROR');
  assert.equal(calls.length, 0);
});

test('payment verification calls the correct RPC with the authenticated actor', async () => {
  const rpcData = { id: 'verification-001', verified: true };
  const { app, calls } = setup({ rpcResult: { data: rpcData, error: null } });

  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/payments/verify')
    .set(auth)
    .send(paymentBody);

  assert.equal(response.status, 201);
  assert.deepEqual(response.body.data, rpcData);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'verify_enterprise_payment_submission');
  assert.deepEqual(calls[0].args, {
    p_submission_id: paymentBody.submissionId,
    p_actor_user_id: USER_ID,
    p_paystack_transaction_id: null,
    p_paid_at: null,
    p_evidence_note: paymentBody.evidenceNote,
  });
});

const paystackSubmission = {
  id: paymentBody.submissionId,
  company_id: COMPANY_ID,
  quote_id: activationBody.quoteId,
  submitted_by: USER_ID,
  payment_method: 'paystack',
  amount_naira: 500000,
  paystack_reference: 'hysmart-enterprise-test-reference',
  status: 'pending',
};

const validPaystackTransaction = {
  id: 987654321,
  status: 'success',
  reference: paystackSubmission.paystack_reference,
  amount: 50000000,
  currency: 'NGN',
  paid_at: '2026-12-09T10:00:00.000Z',
  metadata: {
    company_id: COMPANY_ID,
    quote_id: activationBody.quoteId,
    user_id: USER_ID,
    payment_purpose: 'enterprise_subscription',
  },
};

test('Paystack verification accepts a successful transaction with matching Enterprise metadata', async () => {
  const { app, calls } = setup({
    paymentSubmission: paystackSubmission,
    paystackResponse: validPaystackTransaction,
    paystackSecretKey: 'test-secret',
  });

  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/payments/verify')
    .set(auth)
    .send(paymentBody);

  assert.equal(response.status, 201);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'verify_enterprise_payment_submission');
  assert.equal(calls[0].args.p_paystack_transaction_id, '987654321');
  assert.equal(calls[0].args.p_paid_at, validPaystackTransaction.paid_at);
});

for (const [field, value] of [
  ['company_id', '99999999-9999-4999-8999-999999999999'],
  ['quote_id', '88888888-8888-4888-8888-888888888888'],
  ['user_id', '77777777-7777-4777-8777-777777777777'],
  ['payment_purpose', 'other_payment'],
]) {
  test(`Paystack verification rejects mismatched metadata ${field}`, async () => {
    const paystackResponse = {
      ...validPaystackTransaction,
      metadata: {
        ...validPaystackTransaction.metadata,
        [field]: value,
      },
    };
    const { app, calls } = setup({
      paymentSubmission: paystackSubmission,
      paystackResponse,
      paystackSecretKey: 'test-secret',
    });

    const response = await request(app)
      .post('/api/creator/subscriptions/enterprise/payments/verify')
      .set(auth)
      .send(paymentBody);

    assert.equal(response.status, 409);
    assert.equal(response.body.error.code, 'PAYSTACK_METADATA_MISMATCH');
    assert.equal(calls.length, 0);
  });
}

test('duplicate payment verification returns HTTP 409', async () => {
  const { app, calls } = setup({
    rpcResult: {
      data: null,
      error: { message: 'ENTERPRISE_PAYMENT_VERIFICATION_ALREADY_EXISTS' },
    },
  });

  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/payments/verify')
    .set(auth)
    .send(paymentBody);

  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'ENTERPRISE_PAYMENT_VERIFICATION_ALREADY_EXISTS');
  assert.equal(calls.length, 1);
});

test('activation without verified payment returns HTTP 409', async () => {
  const { app, calls } = setup({
    rpcResult: {
      data: null,
      error: { message: 'ENTERPRISE_PAYMENT_NOT_VERIFIED' },
    },
  });

  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .set(auth)
    .send(activationBody);

  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'ENTERPRISE_PAYMENT_NOT_VERIFIED');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'activate_accepted_enterprise_quote');
});

test('successful Enterprise activation returns HTTP 201 and authenticated actor', async () => {
  const rpcData = { processed: true, alreadyProcessed: false };
  const { app, calls } = setup({ rpcResult: { data: rpcData, error: null } });

  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .set(auth)
    .send(activationBody);

  assert.equal(response.status, 201);
  assert.deepEqual(response.body.data, rpcData);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'activate_accepted_enterprise_quote');
  assert.deepEqual(calls[0].args, {
    p_quote_id: activationBody.quoteId,
    p_actor_user_id: USER_ID,
  });
});

test('idempotent Enterprise activation returns HTTP 200', async () => {
  const rpcData = { processed: true, alreadyProcessed: true };
  const { app } = setup({ rpcResult: { data: rpcData, error: null } });

  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .set(auth)
    .send(activationBody);

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.data, rpcData);
});

test('Enterprise activation rejects invalid quote IDs before calling the RPC', async () => {
  const { app, calls } = setup();
  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .set(auth)
    .send({ quoteId: 'not-a-uuid' });

  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, 'VALIDATION_ERROR');
  assert.equal(calls.length, 0);
});

test('unexpected RPC errors return a generic response without exposing SQL details', async () => {
  const { app } = setup({
    rpcResult: {
      data: null,
      error: { message: 'sensitive internal database detail' },
    },
  });

  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .set(auth)
    .send(activationBody);

  assert.equal(response.status, 500);
  assert.equal(response.body.error.code, 'INTERNAL_ERROR');
  assert.equal(JSON.stringify(response.body).includes('sensitive internal database detail'), false);
});
