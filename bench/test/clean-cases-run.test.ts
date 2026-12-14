import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "review-cases");

const CASES = readdirSync(DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.startsWith("clean-"))
  .map((e) => e.name)
  .sort()
  .filter((name) =>
    readFileSync(join(DIR, name, "diff.patch"), "utf8")
      .split("\n")
      .some((line) => line.startsWith("+++ b/") && line.trimEnd().endsWith(".test.js")),
  );

function run(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  return { status: r.status, out: `stdout:\n${r.stdout}\nstderr:\n${r.stderr}\n${r.error ?? ""}` };
}

for (const name of CASES) {
  test(`clean case ${name} passes its own tests`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "clean-case-"));
    try {
      const init = run("git", ["init", "-q"], dir);
      assert.equal(init.status, 0, `git init failed\n${init.out}`);
      const apply = run("git", ["apply", join(DIR, name, "diff.patch")], dir);
      assert.equal(apply.status, 0, `${name}: git apply failed\n${apply.out}`);
      await writeFile(join(dir, "package.json"), '{"type": "module"}');
      const t = run(process.execPath, ["--test"], dir);
      assert.equal(t.status, 0, `${name}: node --test failed\n${t.out}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
