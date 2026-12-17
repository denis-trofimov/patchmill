import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWorktreePorcelain } from "./worktree-list.ts";

test("parses NUL records including paths with newlines", () => {
  const output =
    "worktree /repo\nname\0HEAD abc\0branch refs/heads/main\0\0" +
    "worktree /repo/.worktrees/agent-x\0HEAD def\0branch refs/heads/agent/x\0\0";
  assert.deepEqual(parseWorktreePorcelain(output, true), [
    { path: "/repo\nname", branch: "main" },
    { path: "/repo/.worktrees/agent-x", branch: "agent/x" },
  ]);
});

test("parses newline records including paths with spaces and detached worktrees", () => {
  const output =
    "worktree /repo one\nHEAD abc\nbranch refs/heads/main\n\n" +
    "worktree /repo/wt\nHEAD def\ndetached\n";
  assert.deepEqual(parseWorktreePorcelain(output, false), [
    { path: "/repo one", branch: "main" },
    { path: "/repo/wt" },
  ]);
});

test("rejects a record without a worktree path", () => {
  assert.throws(
    () => parseWorktreePorcelain("HEAD abc\nbranch refs/heads/main\n", false),
    /Invalid Git worktree registration/,
  );
});
