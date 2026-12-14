import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "review-cases");

const CASES = readdirSync(DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

const PREFIXES = ["clean-", "code-", "safety-", "ui-", "ux-"];

// Added line numbers (post-image) per file; throws when hunk counts disagree with their header.
function addedLines(diff: string): Map<string, Set<number>> {
  const files = new Map<string, Set<number>>();
  let added = new Set<number>();
  let oldLeft = 0;
  let newLeft = 0;
  let newNo = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = line[0];
      if (c === "+") {
        added.add(newNo++);
        newLeft--;
      } else if (c === "-") {
        oldLeft--;
      } else if (c === " ") {
        oldLeft--;
        newLeft--;
        newNo++;
      } else {
        throw new Error(`hunk ended early at: ${line}`);
      }
      continue;
    }
    if (line.startsWith("+++ b/")) {
      added = new Set<number>();
      files.set(line.slice("+++ b/".length), added);
      continue;
    }
    const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      oldLeft = Number(m[1] ?? 1);
      newNo = Number(m[2]);
      newLeft = Number(m[3] ?? 1);
    }
  }
  assert.equal(oldLeft + newLeft, 0, "last hunk is shorter than its header says");
  return files;
}

for (const name of CASES) {
  test(`review case ${name} is well formed`, () => {
    assert.ok(PREFIXES.some((p) => name.startsWith(p)), `${name}: name must start with one of ${PREFIXES.join(", ")}`);
    assert.deepEqual(readdirSync(join(DIR, name)).sort(), ["brief.md", "diff.patch", "expected.json"], name);
    const expected = JSON.parse(readFileSync(join(DIR, name, "expected.json"), "utf8"));
    const diff = readFileSync(join(DIR, name, "diff.patch"), "utf8");
    assert.deepEqual(Object.keys(expected).sort(), ["defect", "file", "lines", "type"], `${name}: keys`);
    const prefix = name.split("-")[0];
    if (prefix === "clean") {
      assert.deepEqual(expected, { type: null, file: "", lines: [], defect: "" }, `${name}: clean shape`);
      return;
    }
    assert.equal(expected.type, prefix, `${name}: type must match the name prefix`);
    assert.ok(["code", "ux", "ui", "safety"].includes(expected.type), `${name}: unknown type`);
    assert.ok(typeof expected.defect === "string" && expected.defect.length > 0, `${name}: defect text`);
    const files = addedLines(diff);
    const added = files.get(expected.file);
    assert.ok(added, `${name}: file ${expected.file} has no +++ b/ header in diff.patch`);
    assert.ok(expected.lines.length > 0, `${name}: lines must not be empty`);
    for (const line of expected.lines) {
      assert.ok(added.has(line), `${name}: line ${line} is not an added line of ${expected.file}`);
    }
  });
}
