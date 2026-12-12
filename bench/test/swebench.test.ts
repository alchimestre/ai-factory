import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "../swebench.ts";

const ID = "astropy__astropy-12907";
const row = {
  repo: "astropy/astropy",
  instance_id: ID,
  base_commit: "abc123",
  problem_statement: "Modeling bug in separability_matrix.",
  version: "4.3",
  patch: "MARK_PATCH",
  test_patch: "MARK_TEST_PATCH",
  FAIL_TO_PASS: "MARK_F2P",
  PASS_TO_PASS: "MARK_P2P",
};
const body = (r: unknown) => ({ rows: [{ row: r }] });
const tmp = () => mkdtempSync(join(tmpdir(), "swe-"));

test("writes the four project files", async () => {
  const dir = tmp();
  let url = "";
  let code = "";
  const out = await createProject(ID, "ds/x y", dir, {
    fetchRow: async (u) => ((url = u), body(row)),
    runPython: (c) => ((code = c), JSON.stringify(["a", "b"])),
  });
  assert.equal(out, join(dir, `swe-${ID}`));
  assert.deepEqual(readdirSync(out).sort(), ["base", "instance_id", "sandbox.json", "spec.md"]);
  assert.equal(readFileSync(join(out, "base"), "utf8"), "https://github.com/astropy/astropy.git abc123\n");
  assert.equal(readFileSync(join(out, "instance_id"), "utf8"), `${ID}\n`);
  assert.equal(
    readFileSync(join(out, "spec.md"), "utf8"),
    `# astropy/astropy ${ID}\n\n## Features\n\n### fix-astropy-astropy-12907\nModeling bug in separability_matrix.\n\nThe fix must keep the repository's existing tests passing.\n`,
  );
  assert.deepEqual(JSON.parse(readFileSync(join(out, "sandbox.json"), "utf8")), {
    buildImage: `sweb.eval.arm64.${ID.toLowerCase()}:latest`,
    buildCommand: "cd /work && a && b",
    runCommand: "exit 0",
  });
  assert.match(url, /split=test/);
  assert.ok(url.includes(encodeURIComponent("ds/x y")));
  assert.ok(url.includes(encodeURIComponent(`"instance_id"='${ID}'`)));
  assert.ok(code.includes("astropy/astropy") && code.includes("4.3") && code.includes("test_cmd"));
});

test("does not leak answers into spec.md", async () => {
  const out = await createProject(ID, "d", tmp(), {
    fetchRow: async () => body(row),
    runPython: () => '"pytest"',
  });
  const spec = readFileSync(join(out, "spec.md"), "utf8");
  for (const m of ["MARK_PATCH", "MARK_TEST_PATCH", "MARK_F2P", "MARK_P2P"]) assert.ok(!spec.includes(m));
  assert.equal(spec.match(/^### /gm)?.length, 1);
});

const okPy = () => '"pytest"';
const bad: Array<[string, () => Promise<unknown>]> = [
  ["no rows", async () => ({ rows: [] })],
  ["other id", async () => body({ ...row, instance_id: "other" })],
  ["fetch rejects", async () => { throw new Error("boom"); }],
  ["missing field", async () => body({ ...row, version: undefined })],
];
for (const [name, fetchRow] of bad) {
  test(`rejects and writes nothing: ${name}`, async () => {
    const dir = tmp();
    await assert.rejects(createProject(ID, "d", dir, { fetchRow, runPython: okPy }), new RegExp(ID));
    assert.equal(existsSync(join(dir, `swe-${ID}`)), false);
  });
}

test("missing swebench module asks to install it", async () => {
  const dir = tmp();
  await assert.rejects(
    createProject(ID, "d", dir, {
      fetchRow: async () => body(row),
      runPython: () => { throw new Error("No module named 'swebench'"); },
    }),
    /pip install swebench/,
  );
  assert.equal(existsSync(join(dir, `swe-${ID}`)), false);
});

for (const [name, py] of [
  ["python error", () => { throw new Error("KeyError"); }],
  ["not json", () => "nope"],
  ["empty array", () => "[]"],
  ["number", () => "3"],
] as Array<[string, () => string]>) {
  test(`unusable test command (${name}) names repo and version`, async () => {
    const dir = tmp();
    await assert.rejects(
      createProject(ID, "d", dir, { fetchRow: async () => body(row), runPython: py }),
      /astropy\/astropy.*4\.3/,
    );
    assert.equal(existsSync(join(dir, `swe-${ID}`)), false);
  });
}

test("rejects an unsafe instance id before fetching", async () => {
  let fetched = false;
  await assert.rejects(
    createProject("a/../b", "d", tmp(), {
      fetchRow: async () => ((fetched = true), body(row)),
      runPython: okPy,
    }),
  );
  assert.equal(fetched, false);
});
