import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localLauncherEnvironment } from '../launcher-env.ts';

const sandbox = { fetchImage: 'f', buildImage: 'b', buildCommand: 'npm test', runCommand: 'node server.js', ttlSeconds: 60 };

test('the local launcher gets its identity, the code repository and every sandbox setting', () => {
  const env = localLauncherEnvironment('demo', '/data/code.git', { ...sandbox, mutationCommand: 'mutate $CHANGED_FILES' });
  assert.equal(env.FACTORY_NAME, 'demo');
  assert.equal(env.CODE_REPO_DIR, '/data/code.git');
  assert.equal(env.BUILD_COMMAND, 'npm test');
  assert.equal(env.MUTATION_COMMAND, 'mutate $CHANGED_FILES');
});

test('a local launcher of a factory without a mutation command has none in its environment', () => {
  assert.equal('MUTATION_COMMAND' in localLauncherEnvironment('demo', '/data/code.git', sandbox), false);
});
