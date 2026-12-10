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
      assert.equal(table, 'creator_admins');
      const query = {
        select() { return this; },
        eq() { return this; },
        maybeSingle: async () => ({
          data: creatorActive ? { user_id: USER_ID } : null,
          error: creatorLookupError,
        }),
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
  app.use('/api/creator', creatorAdminRoutes({}));
  app.use(errorHandler);

  return { app, calls };
}

const paymentBody = {
  companyId: COMPANY_ID,
  quoteReference: 'HY-ENT-2026-001',
  amountNaira: 500000,
  paymentReference: 'BANK-TRANSFER-001',
  paymentMethod: 'bank_transfer',
  paidAt: '2026-12-04T10:30:00+01:00',
  evidenceNote: 'Payment confirmed against company bank statement',
};

const activationBody = {
  companyId: COMPANY_ID,
  quoteReference: 'HY-ENT-2026-001',
  amountNaira: 500000,
  branchLimit: 10,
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
    .send({ ...paymentBody, paymentMethod: 'crypto' });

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
  assert.equal(calls[0].name, 'record_enterprise_payment_verification');
  assert.deepEqual(calls[0].args, {
    p_company_id: COMPANY_ID,
    p_quote_reference: paymentBody.quoteReference,
    p_amount_naira: paymentBody.amountNaira,
    p_payment_reference: paymentBody.paymentReference,
    p_payment_method: paymentBody.paymentMethod,
    p_paid_at: paymentBody.paidAt,
    p_evidence_note: paymentBody.evidenceNote,
    p_actor_user_id: USER_ID,
  });
});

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
  assert.equal(calls[0].name, 'activate_enterprise_subscription_from_quote');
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
  assert.equal(calls[0].name, 'activate_enterprise_subscription_from_quote');
  assert.deepEqual(calls[0].args, {
    p_company_id: COMPANY_ID,
    p_quote_reference: activationBody.quoteReference,
    p_amount_naira: activationBody.amountNaira,
    p_branch_limit: activationBody.branchLimit,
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

test('Enterprise activation rejects branch limits below six', async () => {
  const { app, calls } = setup();
  const response = await request(app)
    .post('/api/creator/subscriptions/enterprise/activate')
    .set(auth)
    .send({ ...activationBody, branchLimit: 5 });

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
