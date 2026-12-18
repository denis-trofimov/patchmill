import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CONFIG_FILE } from "../../../config/config.ts";
import type { RunOnceOptions } from "../../../kernel/run-once.ts";
import type { CommandRunner } from "../../../process/command.ts";
import { main } from "./main.ts";

const runner: CommandRunner = async () => ({
  code: 0,
  stdout: "",
  stderr: "",
});

async function harness(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "patchmill-rework-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, CONFIG_FILE), "{}");
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    root,
    stdout,
    stderr,
    options: {
      repoRoot: root,
      runner,
      output: {
        stdout: (line: string) => stdout.push(line),
        stderr: (line: string) => stderr.push(line),
      },
    },
  };
}

test("rework rejects missing issue, missing note and unknown arguments", async (t) => {
  const f = await harness(t);
  for (const args of [
    [],
    ["9"],
    ["--note", "feedback"],
    ["9", "--note"],
    ["9", "--note", " "],
    ["9", "--note", "x", "--wat"],
    ["0", "--note", "x"],
    ["1.5", "--note", "x"],
  ]) {
    f.stderr.length = 0;
    assert.equal(await main(args, f.options), 1);
    assert.match(f.stderr.join("\n"), /Missing|Use|Unknown/);
  }
});

test("rework forwards the issue and feedback to the kernel", async (t) => {
  const f = await harness(t);
  let seen: RunOnceOptions | undefined;
  const code = await main(["9", "--note", "please narrow the scope"], {
    ...f.options,
    runOneIssue: async (_config, deps, options) => {
      assert.equal(deps.repoRoot, f.root);
      seen = options;
      return {
        status: "stopped",
        issue: 9,
        label: "inProgress",
        summary: "ok",
      };
    },
  });
  assert.equal(code, 0);
  assert.equal(seen?.issue, 9);
  assert.equal(seen?.reworkNote, "please narrow the scope");
  assert.ok(seen?.signal instanceof AbortSignal);
});

test("rework forwards help text", async (t) => {
  const f = await harness(t);
  assert.equal(await main(["--help"], f.options), 0);
  assert.match(f.stdout.join("\n"), /patchmill rework <issue> --note/);
});
