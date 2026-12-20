import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRuntimeProtection } from '../src/middleware/runtimeProtection.js';

function response() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 200;
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

test('admits requests below the configured in-flight ceiling and releases on finish', () => {
  const guard = createRuntimeProtection({ maxInFlight: 1 });
  const res = response();
  let nextCalled = false;
  guard.middleware({ requestId: 'r1' }, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.deepEqual(guard.snapshot(), { inFlight: 1, maxInFlight: 1, draining: false });
  res.emit('finish');
  assert.equal(guard.snapshot().inFlight, 0);
});

test('rejects excess requests with retryable 503 and does not leak in-flight count', () => {
  const guard = createRuntimeProtection({ maxInFlight: 1 });
  guard.middleware({ requestId: 'r1' }, response(), () => {});
  const res = response();
  let nextCalled = false;
  guard.middleware({ requestId: 'r2' }, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error.code, 'SERVICE_BUSY');
  assert.equal(res.headers['Retry-After'], '2');
  assert.equal(guard.snapshot().inFlight, 1);
});

test('drain mode rejects new requests and reports not ready', () => {
  const guard = createRuntimeProtection({ maxInFlight: 5 });
  guard.beginDrain();
  const res = response();
  guard.middleware({ requestId: 'r3' }, res, () => assert.fail('must not admit during drain'));
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error.code, 'SERVICE_DRAINING');
  assert.equal(res.headers['Retry-After'], '3');
  assert.equal(guard.isReady(), false);
  assert.equal(guard.snapshot().draining, true);
});

test('releases a response only once when close and finish both fire', () => {
  const guard = createRuntimeProtection({ maxInFlight: 1 });
  const res = response();
  guard.middleware({ requestId: 'r4' }, res, () => {});
  res.emit('close');
  res.emit('finish');
  assert.equal(guard.snapshot().inFlight, 0);
});

test('rejects invalid concurrency limits', () => {
  assert.throws(() => createRuntimeProtection({ maxInFlight: 0 }), /MAX_IN_FLIGHT_REQUESTS/);
  assert.throws(() => createRuntimeProtection({ maxInFlight: 1.5 }), /MAX_IN_FLIGHT_REQUESTS/);
});

test('health probes bypass admission control so load balancers can inspect readiness', () => {
  const guard = createRuntimeProtection({ maxInFlight: 1 });
  guard.beginDrain();
  let nextCalled = false;
  guard.middleware({ path: '/health/ready', requestId: 'health' }, response(), () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});
