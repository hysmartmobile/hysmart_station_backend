import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const route = readFileSync(resolve(here, '../src/routes/atg.js'), 'utf8');

test('duplicate ATG messages refresh device heartbeat without inserting another reading', () => {
  const duplicateBlock = route.match(
    /if\s*\(insert\.error\?\.code\s*===\s*'23505'\)\s*\{([\s\S]*?)\n\s*\}/
  );

  assert.ok(duplicateBlock, 'duplicate-message handling block must exist');
  assert.match(duplicateBlock[1], /last_seen_at:\s*now/);
  assert.match(duplicateBlock[1], /last_error:\s*null/);
  assert.match(duplicateBlock[1], /if\s*\(heartbeat\.error\)\s*throw heartbeat\.error/);
  assert.match(duplicateBlock[1], /duplicate:\s*true/);
  assert.doesNotMatch(duplicateBlock[1], /\.from\(['"]atg_readings['"]\)\.insert/);
});
