import assert from 'node:assert/strict';
import test from 'node:test';
import { verdictOf } from '../reviewer.ts';

test('the closing verdict line decides, even after a withdrawn finding', () => {
  assert.equal(verdictOf('REQUIRED: server.js:9 no limit. On reflection this is not a blocking defect.\n\n**APPROVE**').approved, true);
  assert.equal(verdictOf('OPTIONAL: server.js:1 naming.\nREQUEST CHANGES').approved, false);
});

test('a review blocks on a CRITICAL or REQUIRED finding and approves with only OPTIONAL or NIT ones', () => {
  assert.deepEqual(verdictOf('REQUIRED: test/a.test.js:3 asserts nothing.\nNIT: x\nREQUEST CHANGES'), { approved: false, findings: 'REQUIRED: test/a.test.js:3 asserts nothing.\nNIT: x\nREQUEST CHANGES' });
  assert.equal(verdictOf('  CRITICAL: server.js:9 no body limit.').approved, false);
  assert.equal(verdictOf('1. **Required:** server.js:9 no body limit.').approved, false);
  assert.equal(verdictOf('- CRITICAL: server.js:9 no body limit.').approved, false);
  assert.equal(verdictOf('OPTIONAL: server.js:1 the REQUIRED: header check could be shared.\nAPPROVE').approved, true);
});
