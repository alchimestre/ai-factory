import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandArgs, isLocalCaller, setupArgs } from '../commands.ts';

const files = new Map([['demo', '/repo/factories/demo.yaml']]);
const projects = ['projects/app', 'bench/specs/app'];

test('only a loopback caller naming a loopback host and sending the header may run commands', () => {
  assert.equal(isLocalCaller('127.0.0.1', 'localhost:8091', '1'), true);
  assert.equal(isLocalCaller('::1', '[::1]:8091', '1'), true);
  assert.equal(isLocalCaller('192.168.1.5', 'localhost:8091', '1'), false);
  assert.equal(isLocalCaller('127.0.0.1', 'evil.example:8091', '1'), false);
  assert.equal(isLocalCaller('127.0.0.1', 'localhost:8091', undefined), false);
});

test('a command runs only on a declared factory, and run only on a listed project', () => {
  assert.deepEqual(commandArgs({ factory: 'demo', command: 'down' }, files, projects), ['down', '/repo/factories/demo.yaml']);
  assert.deepEqual(commandArgs({ factory: 'demo', command: 'run', project: 'bench/specs/app' }, files, projects), ['run', '/repo/factories/demo.yaml', 'bench/specs/app']);
  assert.ok('error' in commandArgs({ factory: 'other', command: 'up' }, files, projects));
  assert.ok('error' in commandArgs({ factory: 'demo', command: 'status; rm -rf /' }, files, projects));
  assert.ok('error' in commandArgs({ factory: 'demo', command: 'run', project: '../../etc' }, files, projects));
  assert.ok('error' in commandArgs({ factory: 'demo', command: 'run' }, files, projects));
});

test('setup writes only factory.yaml or a file directly in factories/', () => {
  assert.deepEqual(setupArgs({ file: 'factories/new-one.yaml' }), ['setup', 'factories/new-one.yaml']);
  assert.ok('error' in setupArgs({ file: '../outside.yaml' }));
  assert.ok('error' in setupArgs({ file: 'factories/a/b.yaml' }));
  assert.ok('error' in setupArgs({ file: 42 }));
});
