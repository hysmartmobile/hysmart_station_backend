import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const advanced = read('../src/routes/advancedOperations.js');
const payroll = read('../src/routes/payroll.js');
const companies = read('../src/routes/companies.js');
const governance = read('../src/routes/governance.js');
const operations = read('../src/routes/operations.js');
const errors = read('../src/middleware/errors.js');

test('advanced workspace exposes distinct leadership and branch operator permissions', () => {
  assert.match(advanced, /isOwner: scope\.owner, isManager: scope\.manager, isAttendant: scope\.attendant/);
});
test('company leadership cannot post shop POS checkout', () => {
  assert.match(advanced, /if \(scope\.owner\) return fail\(res, 403, 'BRANCH_POS_OPERATOR_REQUIRED'/);
});
test('supplier receipt verification is restricted to the assigned manager', () => {
  assert.match(advanced, /if \(!scope\.manager\) return fail\(res, 403, 'BRANCH_MANAGER_REQUIRED'/);
});
test('payroll and expenses require written approval/rejection reasons', () => {
  assert.match(payroll, /note:z\.string\(\)\.trim\(\)\.min\(5\)/);
  assert.match(companies, /note:z\.string\(\)\.trim\(\)\.min\(5\)/);
});
test('collection reversal decisions require a written review reason', () => {
  assert.match(governance, /note: z\.string\(\)\.trim\(\)\.min\(5\)/);
});
test('fuel-price and delivery-gauge approvals require written review reasons', () => {
  assert.match(operations, /fuel-prices\/requests\/:id\/review.*note:z\.string\(\)\.trim\(\)\.min\(5\)/);
  assert.match(operations, /deliveries\/gauge-reviews\/:id\/review.*note:z\.string\(\)\.trim\(\)\.min\(5\)/);
});
test('company inventory schema errors identify the required ordered repair migrations', () => {
  assert.match(operations, /0097_inventory_rpc_repair\.sql/);
  assert.match(operations, /0098_missing_fuel_price_schema_and_inventory_rpc\.sql/);
  assert.match(errors, /COMPANY_INVENTORY_SCHEMA_NOT_READY/);
});
