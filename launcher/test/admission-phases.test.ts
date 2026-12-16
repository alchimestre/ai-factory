import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { buildJob, fetchJob, inspectionJob, runPod } from '../sandbox.ts';
import type { SandboxConfig } from '../sandbox.ts';

type Policy = { kind: string; metadata: { name: string }; spec: { validations?: { expression: string }[] } };
type Manifest = { metadata: { labels?: { phase?: string } }; spec: { template?: { metadata: { labels: { phase: string } } } } };

const CONFIG: SandboxConfig = {
  fetchImage: 'alpine:3.22',
  buildImage: 'example.invalid/build:1',
  buildCommand: 'make',
  runCommand: 'exec ./app',
  npmRegistry: 'https://registry.example.invalid/',
};
const ID = 'sb';

function phasesAdmitted(): string[] {
  const documents = readFileSync(new URL('../../deploy/cluster.yaml', import.meta.url), 'utf8').split(/^---$/m).map((text) => parse(text) as Policy | null);
  const policy = documents.find((document) => document?.kind === 'ValidatingAdmissionPolicy' && document.metadata.name === 'sandbox-pods');
  const rule = policy?.spec.validations?.find((validation) => validation.expression.includes("labels['phase'] in"));
  assert.ok(rule, 'the sandbox-pods policy has a phase rule');
  return [...rule.expression.matchAll(/'(\w+)'/g)].map((match) => match[1]).filter((word) => word !== 'phase');
}

function phaseOf(manifest: object): string | undefined {
  const { metadata, spec } = manifest as Manifest;
  return (spec.template?.metadata ?? metadata).labels?.phase;
}

test('the cluster admission policy accepts the phase label of every pod the launcher creates', () => {
  const manifests = [
    fetchJob({ id: ID, sha: 'a'.repeat(40) }, CONFIG, () => 'https://archive.invalid/a.tar.gz'),
    buildJob(ID, CONFIG),
    runPod(ID, CONFIG),
    inspectionJob(ID, `${ID}-inspect-x`, {}, 'browser:1', 'true', 1, CONFIG),
  ];
  const admitted = phasesAdmitted();
  for (const manifest of manifests) assert.ok(admitted.includes(phaseOf(manifest) ?? ''), `phase ${phaseOf(manifest)} is refused; the policy admits ${admitted.join(', ')}`);
});
