import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (path) => fs.readFileSync(new URL(path, root), 'utf8');

test('server-side Supabase client uses bounded resilient transport', () => {
  const client = read('src/services/supabase.js');
  const transport = read('src/services/resilientFetch.js');
  assert.match(client, /fetch: createResilientFetch\(\)/);
  assert.match(transport, /readTimeoutMs = 20000/);
  assert.match(transport, /writeTimeoutMs = 30000/);
  assert.match(transport, /SAFE_READ_METHODS/);
  assert.match(transport, /attempt >= retries/);
});

test('Supabase transport never automatically replays write methods', () => {
  const transport = read('src/services/resilientFetch.js');
  assert.match(transport, /const retries = safeRead/);
  assert.match(transport, /const safeRead = SAFE_READ_METHODS\.has\(method\)/);
});
