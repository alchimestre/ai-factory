import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Models } from '@earendil-works/pi-ai';
import { addSkill, applyLesson, loadSkillSet, renderSkills, saveSkillSet } from '../skills.ts';

test('addSkill drops the oldest lesson once the count cap is passed', () => {
  const skills = Array.from({ length: 20 }, (_, index) => `lesson ${index}`);
  const updated = addSkill(skills, 'lesson 20');
  assert.equal(updated.length, 20);
  assert.equal(updated[0], 'lesson 1');
  assert.equal(updated.at(-1), 'lesson 20');
});

test('addSkill drops the oldest lesson once the combined length cap is passed', () => {
  const skills = ['x'.repeat(1500)];
  const updated = addSkill(skills, 'b');
  assert.deepEqual(updated, ['b']);
});

test('addSkill truncates an over-long lesson instead of letting it evict the whole list', () => {
  const updated = addSkill(['known lesson'], 'x'.repeat(400));
  assert.deepEqual(updated[0], 'known lesson');
  assert.ok(updated[1].length <= 301);
  assert.ok(updated[1].endsWith('…'));
});

test('renderSkills renders nothing for an empty list and a bullet list otherwise', () => {
  assert.equal(renderSkills([]), '');
  assert.equal(renderSkills(['use vitest']), 'Lessons from past rounds in this factory:\n- use vitest\n\n');
});

test('saveSkillSet then loadSkillSet round-trips, and a missing file loads empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skills-'));
  try {
    const path = join(dir, 'nested', 'skills.json');
    assert.deepEqual(await loadSkillSet(path), { coder: [], planner: [] });
    await saveSkillSet(path, { coder: ['use vitest'], planner: ['name the error path'] });
    assert.deepEqual(await loadSkillSet(path), { coder: ['use vitest'], planner: ['name the error path'] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A distiller whose stubbed model answers record_lessons with the given arguments.
function stubModels(args: Record<string, unknown>): Models {
  return {
    getModel: () => ({ id: 'm' }),
    completeSimple: async () => ({
      content: [{ type: 'toolCall', id: '1', name: 'record_lessons', arguments: args }],
      stopReason: 'stop',
      usage: { cost: { total: 0 } },
    }),
  } as unknown as Models;
}

const SPEC = { provider: 'p', modelId: 'm', thinkingLevel: 'off' } as never;
const CONTEXT = { feature: 'alpha', brief: 'Say hello.', feedbackRounds: ['round 1 feedback'], outcome: 'Delivered' };

test('applyLesson merges a distilled lesson into the shared set and persists it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skills-apply-'));
  try {
    const path = join(dir, 'skills.json');
    const current = { coder: [], planner: [] };
    const changed = await applyLesson(stubModels({ coderLesson: 'use vitest' }), SPEC, CONTEXT, current, path);
    assert.equal(changed, true);
    assert.deepEqual(current, { coder: ['use vitest'], planner: [] });
    assert.deepEqual(await loadSkillSet(path), { coder: ['use vitest'], planner: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('applyLesson changes and writes nothing when the model finds no generalizable lesson', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skills-apply-'));
  try {
    const path = join(dir, 'skills.json');
    const current = { coder: ['known'], planner: [] };
    const changed = await applyLesson(stubModels({}), SPEC, CONTEXT, current, path);
    assert.equal(changed, false);
    assert.deepEqual(current, { coder: ['known'], planner: [] });
    assert.deepEqual(await loadSkillSet(path), { coder: [], planner: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
