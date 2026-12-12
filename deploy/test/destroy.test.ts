import { test } from 'node:test';
import assert from 'node:assert/strict';
import { destroyFactory, type Exit } from '../destroy.ts';

function setup(handler: (args: string[]) => Exit | undefined = () => undefined, downFails = false) {
  const calls: string[][] = [];
  const events: string[] = [];
  const errors: string[] = [];
  const removed: string[] = [];
  const docker = async (args: string[]) => {
    calls.push(args);
    events.push(args.join(' '));
    return handler(args) ?? { code: 0, output: args.includes('ps') ? 'c1\nc2\n' : 'v1\nv2\n' };
  };
  const down = async () => {
    events.push('down');
    if (downFails) throw new Error('no state');
  };
  const run = (name = 'f') => destroyFactory({ name, home: '/h/.factory/f', docker, down, removeDir: (path) => { events.push('rmdir'); removed.push(path); }, stderr: (m) => errors.push(m) });
  return { calls, events, errors, removed, run };
}

test('destroy runs down, removes labelled containers then volumes, deletes the directory and exits 0', async () => {
  const { calls, events, errors, removed, run } = setup();
  assert.equal(await run(), 0);
  assert.deepEqual(errors, []);
  assert.ok(calls.every((args) => !args.includes('--filter') || args.includes('label=factory.local=f')));
  assert.deepEqual(events, [
    'down',
    'ps -a --quiet --filter label=factory.local=f',
    'rm -f c1 c2',
    'volume ls --quiet --filter label=factory.local=f',
    'volume rm v1 v2',
    'rmdir',
  ]);
  assert.deepEqual(removed, ['/h/.factory/f']);
});

test('a failed list or removal is reported, the directory is still removed and the exit is 1', async () => {
  const { errors, removed, run } = setup((args) => (args[0] === 'rm' ? { code: 1, output: 'busy' } : undefined));
  assert.equal(await run(), 1);
  assert.match(errors.join('\n'), /busy/);
  assert.equal(removed.length, 1);
  const listing = setup((args) => (args[0] === 'volume' && args[1] === 'ls' ? { code: 1, output: 'daemon down' } : undefined));
  assert.equal(await listing.run(), 1);
  assert.match(listing.errors.join('\n'), /daemon down/);
  assert.equal(listing.removed.length, 1);
});

test('a failed down is reported and destroy goes on', async () => {
  const { errors, calls, removed, run } = setup(undefined, true);
  assert.equal(await run(), 1);
  assert.match(errors.join('\n'), /no state/);
  assert.ok(calls.length > 0);
  assert.equal(removed.length, 1);
});

test('an invalid factory name removes nothing and exits 1', async () => {
  for (const name of ['', '.', '..', 'a/b', 'a\\b']) {
    const { events, errors, run } = setup();
    assert.equal(await run(name), 1);
    assert.deepEqual(events, []);
    assert.equal(errors.length, 1);
  }
});
