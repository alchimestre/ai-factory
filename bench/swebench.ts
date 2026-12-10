import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Deps = {
  fetchRow: (url: string) => Promise<unknown>;
  runPython: (code: string) => string;
};

const defaultDeps: Deps = {
  fetchRow: async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return res.json();
  },
  runPython: (code) => {
    try {
      return execFileSync("python3", ["-c", code], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const err = e as { stderr?: unknown; message?: string };
      const stderr = err.stderr ? String(err.stderr) : "";
      throw new Error(stderr || err.message || "python3 failed");
    }
  },
};

const FIELDS = ["repo", "instance_id", "base_commit", "problem_statement", "version"] as const;

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function createProject(
  instanceId: string,
  dataset: string,
  projectsDir: string,
  deps: Deps,
): Promise<string> {
  if (!/^[A-Za-z0-9_.-]+$/.test(instanceId)) {
    throw new Error(`invalid instance id ${JSON.stringify(instanceId)}: only [A-Za-z0-9_.-] allowed`);
  }
  const where = `"instance_id"='${instanceId.replaceAll("'", "''")}'`;
  const url =
    `https://datasets-server.huggingface.co/filter?dataset=${encodeURIComponent(dataset)}` +
    `&config=default&split=test&where=${encodeURIComponent(where)}`;
  let body: unknown;
  try {
    body = await deps.fetchRow(url);
  } catch (e) {
    throw new Error(`cannot fetch ${instanceId} from ${dataset}: ${msg(e)}`);
  }
  const rows = (body as { rows?: unknown } | null)?.rows;
  let row: Record<string, unknown> | undefined;
  if (Array.isArray(rows)) {
    for (const r of rows) {
      const candidate = (r as { row?: unknown } | null)?.row as Record<string, unknown> | undefined;
      if (candidate && candidate.instance_id === instanceId) {
        row = candidate;
        break;
      }
    }
  }
  if (!row) throw new Error(`instance ${instanceId} not found in ${dataset}`);
  for (const f of FIELDS) {
    if (typeof row[f] !== "string" || row[f] === "") {
      throw new Error(`instance ${instanceId}: row lacks string field ${f}`);
    }
  }
  const repo = row.repo as string;
  const version = row.version as string;
  const baseCommit = row.base_commit as string;
  const problem = row.problem_statement as string;

  const code =
    "import json\n" +
    "from swebench.harness.constants import MAP_REPO_VERSION_TO_SPECS\n" +
    `print(json.dumps(MAP_REPO_VERSION_TO_SPECS[${JSON.stringify(repo)}][${JSON.stringify(version)}]['test_cmd']))\n`;
  let out: string;
  try {
    out = deps.runPython(code);
  } catch (e) {
    if (msg(e).includes("No module named 'swebench'")) {
      throw new Error(`instance ${instanceId}: the swebench Python package is missing; run: pip install swebench`);
    }
    throw new Error(`instance ${instanceId}: cannot get test command for ${repo} version ${version}: ${msg(e)}`);
  }
  let testCmd: string | undefined;
  try {
    const parsed: unknown = JSON.parse(out);
    if (typeof parsed === "string" && parsed !== "") testCmd = parsed;
    else if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((x) => typeof x === "string")) {
      testCmd = parsed.join(" && ");
    }
  } catch {
    // falls through to the error below
  }
  if (!testCmd) {
    throw new Error(`instance ${instanceId}: no usable test command for ${repo} version ${version}`);
  }

  const dir = join(projectsDir, `swe-${instanceId}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "base"), `https://github.com/${repo}.git ${baseCommit}\n`);
  writeFileSync(join(dir, "instance_id"), `${instanceId}\n`);
  writeFileSync(
    join(dir, "spec.md"),
    `# ${repo} ${instanceId}\n\n## Features\n\n### fix-${featureNameOf(instanceId)}\n${problem}\n\nThe fix must keep the repository's existing tests passing.\n`,
  );
  const sandbox = {
    buildImage: `sweb.eval.arm64.${instanceId.toLowerCase()}:latest`,
    buildCommand: `cd /work && ${testCmd}`,
    runCommand: "exit 0",
  };
  writeFileSync(join(dir, "sandbox.json"), JSON.stringify(sandbox, null, 2) + "\n");
  return dir;
}

// Feature names allow only lower-case letters, digits and dashes (FEATURE_PATTERN in agent/coder.ts).
function featureNameOf(instanceId: string): string {
  return instanceId.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
}

if (import.meta.main) {
  const [instanceId, dataset = "princeton-nlp/SWE-bench_Verified"] = process.argv.slice(2);
  if (!instanceId) {
    console.error("usage: node bench/swebench.ts <instance_id> [dataset]");
    process.exit(1);
  }
  try {
    const dir = await createProject(instanceId, dataset, "projects", defaultDeps);
    console.log(dir);
  } catch (e) {
    console.error(msg(e));
    process.exit(1);
  }
}
