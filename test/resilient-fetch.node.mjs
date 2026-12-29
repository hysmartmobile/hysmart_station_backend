import test from 'node:test';
import assert from 'node:assert/strict';
import { createResilientFetch } from '../src/services/resilientFetch.js';

test('safe GET retries one transient transport failure', async () => {
  let calls = 0;
  const fetcher = createResilientFetch({
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('network unavailable');
      return new Response('ok', { status: 200 });
    },
    readTimeoutMs: 1000,
  });
  const response = await fetcher('https://example.test/data');
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
});

test('safe GET retries gateway errors once', async () => {
  let calls = 0;
  const fetcher = createResilientFetch({
    fetchImpl: async () => {
      calls += 1;
      return new Response('', { status: calls === 1 ? 503 : 200 });
    },
    readTimeoutMs: 1000,
  });
  const response = await fetcher('https://example.test/data');
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
});

test('mutating requests are never retried', async () => {
  let calls = 0;
  const fetcher = createResilientFetch({
    fetchImpl: async () => {
      calls += 1;
      throw new TypeError('network unavailable');
    },
    writeTimeoutMs: 1000,
  });
  await assert.rejects(fetcher('https://example.test/write', { method: 'POST', body: '{}' }));
  assert.equal(calls, 1);
});

test('caller abort is not retried', async () => {
  let calls = 0;
  const controller = new AbortController();
  controller.abort();
  const fetcher = createResilientFetch({
    fetchImpl: async (_input, init) => {
      calls += 1;
      if (init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      return new Response('ok');
    },
  });
  await assert.rejects(fetcher('https://example.test/data', { signal: controller.signal }));
  assert.equal(calls, 1);
});

test('safe GET applies a timeout and retries only within the configured bound', async () => {
  let calls = 0;
  const fetcher = createResilientFetch({
    fetchImpl: (_input, init) => new Promise((_resolve, reject) => {
      calls += 1;
      if (init.signal.aborted) {
        reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
        return;
      }
      init.signal.addEventListener('abort', () => {
        reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }),
    readTimeoutMs: 8,
    maxReadRetries: 1,
  });
  await assert.rejects(fetcher('https://example.test/slow'));
  assert.equal(calls, 2);
});
