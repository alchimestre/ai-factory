import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Models } from '@earendil-works/pi-ai';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { askForCall } from './advisor.ts';
import type { ModelSpec } from './model.ts';

export type SkillSet = { coder: string[]; planner: string[] };

const MAX_SKILLS = 20;
const MAX_SKILLS_CHARS = 1500;
// Longer than this, a single lesson could evict the whole list before it is even added.
const MAX_LESSON_CHARS = 300;

export async function loadSkillSet(path: string): Promise<SkillSet> {
  const text = await readFile(path, 'utf8').catch(() => undefined);
  if (!text) return { coder: [], planner: [] };
  try {
    const parsed = JSON.parse(text) as Partial<SkillSet>;
    return { coder: Array.isArray(parsed.coder) ? parsed.coder : [], planner: Array.isArray(parsed.planner) ? parsed.planner : [] };
  } catch {
    return { coder: [], planner: [] };
  }
}

export async function saveSkillSet(path: string, skills: SkillSet): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(skills, null, 2));
}

// Appends a lesson, dropping the oldest once the count or the combined length is over the cap.
export function addSkill(skills: string[], lesson: string): string[] {
  const truncated = lesson.length > MAX_LESSON_CHARS ? `${lesson.slice(0, MAX_LESSON_CHARS)}…` : lesson;
  const updated = [...skills, truncated];
  while (updated.length > MAX_SKILLS || updated.join('\n').length > MAX_SKILLS_CHARS) updated.shift();
  return updated;
}

// Text to prepend to a request, or '' when there is nothing learned yet.
export function renderSkills(skills: string[]): string {
  if (!skills.length) return '';
  return `Lessons from past rounds in this factory:\n${skills.map((skill) => `- ${skill}`).join('\n')}\n\n`;
}

export type LessonContext = { feature: string; brief: string; feedbackRounds: string[]; outcome: string };

const LESSON_TOOL = {
  name: 'record_lessons',
  description: 'Record at most one new, generalizable lesson per role. Leave a field out when nothing new and generalizable emerged, or it only restates a known lesson.',
  parameters: obj({
    coderLesson: opt(str({ description: "One short, generalizable sentence a coder should know before writing code in this codebase, not about this feature. Omit if none." })),
    plannerLesson: opt(str({ description: 'One short sentence about how a brief should be written to prevent this. Omit if none.' })),
  }),
};

// One fresh-context call: did this feature's rework reveal anything durable for the coder or the planner to know next time?
export async function distillLessons(models: Models, spec: ModelSpec, context: LessonContext, known: SkillSet): Promise<{ coder?: string; planner?: string }> {
  const prompt = 'You review why a software-factory feature needed rework, looking only for a generalizable lesson about this codebase '
    + 'or how its briefs are written - never about this feature alone.\n\n'
    + `Known coder lessons: ${known.coder.length ? known.coder.join('; ') : 'none'}\n`
    + `Known planner lessons: ${known.planner.length ? known.planner.join('; ') : 'none'}\n\n`
    + `Feature: ${context.feature}\n\nBrief given to the coder:\n${context.brief}\n\n`
    + `Feedback the coder received, in order:\n${context.feedbackRounds.map((round, index) => `Round ${index + 1}:\n${round}`).join('\n\n')}\n\n`
    + `Final outcome: ${context.outcome}`;
  const call = await askForCall(models, spec, 'You distill durable lessons from one factory feature\'s rework history.', prompt, LESSON_TOOL, 'skills', context.feature);
  if ('error' in call) return {};
  const { coderLesson, plannerLesson } = call.args as { coderLesson?: unknown; plannerLesson?: unknown };
  return {
    coder: typeof coderLesson === 'string' && coderLesson ? coderLesson : undefined,
    planner: typeof plannerLesson === 'string' && plannerLesson ? plannerLesson : undefined,
  };
}

// Distills and merges into `current` in place, then persists it; returns whether anything new was learned.
// Mutates the caller's object, rather than re-reading the file, so concurrent calls for different features compose onto
// the same in-memory state instead of each saving from a stale snapshot and dropping the other's lesson.
export async function applyLesson(models: Models, spec: ModelSpec, context: LessonContext, current: SkillSet, skillsPath: string): Promise<boolean> {
  const lessons = await distillLessons(models, spec, context, current);
  if (!lessons.coder && !lessons.planner) return false;
  if (lessons.coder) current.coder = addSkill(current.coder, lessons.coder);
  if (lessons.planner) current.planner = addSkill(current.planner, lessons.planner);
  await saveSkillSet(skillsPath, current);
  return true;
}
