import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { parseConfig } from "../config/config.ts";
import { costLine, sumSessionUsage } from "../kernel/pi-cost.ts";
import { STALL_CONTINUATION } from "./command-code.ts";
import { createAgentWorker } from "./factory.ts";

const peerPath = fileURLToPath(
  new URL("../../test-support/fake-command-code-peer.mjs", import.meta.url),
);

type Scenario = Record<string, unknown>;
type FactoryInput = Record<string, unknown>;
type PiInput = Record<string, unknown>;

async function setup(
  t: TestContext,
  input: {
    scenario?: Scenario;
    factory?: FactoryInput;
    pi?: PiInput;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "patchmill-worker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wrapper = join(root, "fake-cmd.sh");
  await writeFile(
    wrapper,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(peerPath)} "$@"\n`,
  );
  await chmod(wrapper, 0o755);
  const scenarioPath = join(root, "scenario.json");
  await writeFile(scenarioPath, JSON.stringify(input.scenario ?? {}));
  const peerLogPath = join(root, "peer.jsonl");
  const statePath = join(root, "state.json");
  const config = parseConfig({
    skills: {
      triage: "/factory/skills/patchmill-issue-triage",
      planning: "/factory/skills/patchmill-planning",
      implementation: "/factory/skills/patchmill-implementation",
      retro: "/factory/skills/patchmill-retro",
    },
    factory: {
      worker: "command-code",
      cmdBinary: wrapper,
      skillsRoot: "/factory/skills",
      policyMod: "/factory/policy/factory-mod.ts",
      ...(input.factory ?? {}),
    },
    pi: { stallStopMinutes: 0, ...(input.pi ?? {}) },
  });
  const worker = createAgentWorker(config, root);
  assert.ok(worker, "command-code worker is created");
  const promptPath = join(root, "prompt.md");
  await writeFile(promptPath, "Do the work.");
  const sessionDir = join(root, "sessions", "1");
  const request = {
    phase: "planning" as const,
    cwd: root,
    skillPath: "/factory/skills/patchmill-planning",
    promptPath,
    sessionDir,
    logPath: join(root, "session-1.log"),
    aggregateLogPath: join(root, "pi.log"),
    timeoutMs: 5_000,
    env: {
      FAKE_CP_CONFIG: scenarioPath,
      FAKE_CP_LOG: peerLogPath,
      FAKE_CP_STATE: statePath,
      HOME: "/factory/home",
    },
  };
  const readPeerLog = async () => {
    const text = await readFile(peerLogPath, "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  const readEvidence = async () =>
    JSON.parse(
      await readFile(join(sessionDir, "evidence.json"), "utf8"),
    ) as Record<string, unknown>;
  const readAcp = async () => {
    const text = await readFile(join(sessionDir, "acp.jsonl"), "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  return {
    root,
    config,
    worker,
    request,
    readPeerLog,
    readEvidence,
    readAcp,
  };
}

test("ACP run handshakes, configures model/effort, rejects permissions and writes evidence", async (t) => {
  const f = await setup(t, {
    scenario: { emitPermission: true, cost: 0.0123 },
    factory: {
      models: { planning: { model: "model-x", effort: "high" } },
      maxTurns: { planning: 7 },
    },
  });
  const result = await f.worker.run(f.request);
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.aborted, false);
  assert.equal(result.reminded, false);
  assert.equal(result.sessionId, "acp-session-1");
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, {
    inputTokens: 20,
    outputTokens: 10,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
  });
  assert.deepEqual(result.sessionUsage, {
    inputTokens: 40,
    outputTokens: 20,
    cacheReadTokens: 7,
    cacheWriteTokens: 0,
  });
  assert.equal(result.costUsd, 0.0123);
  assert.equal(result.costSource, "acp-usage-update");
  assert.match(result.text, /"status":"done"/);

  const evidence = await f.readEvidence();
  assert.equal(evidence.worker, "command-code-acp");
  assert.equal(evidence.phase, "planning");
  assert.equal(evidence.mode, "dont-ask");
  assert.equal(evidence.sessionId, "acp-session-1");
  assert.equal(evidence.stopReason, "end_turn");
  assert.equal(evidence.costUsd, 0.0123);
  assert.equal(evidence.costSource, "acp-usage-update");
  assert.equal(evidence.exitCode, 0);
  assert.equal(evidence.timedOut, false);
  assert.equal(evidence.aborted, false);
  assert.equal(evidence.reminded, false);
  assert.equal(evidence.stallCount, 0);
  assert.equal(evidence.error, null);
  assert.equal(evidence.contextUsed, 100);
  assert.equal(evidence.contextSize, 1000);
  assert.deepEqual(evidence.usage, {
    inputTokens: 20,
    outputTokens: 10,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
  });
  assert.equal(evidence.acpLogPath, join(f.root, "sessions", "1", "acp.jsonl"));
  assert.equal(
    evidence.modLogPath,
    join(f.root, "sessions", "1", "mod-events.jsonl"),
  );

  const acp = await f.readAcp();
  const permissionAnswer = acp.find(
    (message) =>
      message.id === 9001 &&
      (message.method as string | undefined) === undefined,
  );
  assert.deepEqual(permissionAnswer?.result, {
    outcome: { outcome: "selected", optionId: "reject_once" },
  });
  const methods = acp
    .map((message) => message.method)
    .filter((method): method is string => typeof method === "string");
  for (const method of [
    "initialize",
    "session/new",
    "session/set_mode",
    "session/set_config_option",
    "session/prompt",
    "session/close",
  ])
    assert.ok(methods.includes(method), `expected ${method} in ${methods}`);

  const peer = await f.readPeerLog();
  const start = peer.find((entry) => entry.event === "start");
  assert.ok(start);
  assert.deepEqual((start.argv as string[]).slice(0, 4), [
    "acp",
    "--mod",
    "/factory/policy/factory-mod.ts",
    "--skill",
  ]);
  assert.equal(start.cwd, f.root);
  assert.equal(start.home, "/factory/home");
  assert.equal(start.phase, "planning");
  assert.equal(start.worktree, f.root);
  assert.equal(start.maxTurns, "7");
  assert.equal(start.skills, "/factory/skills");
  assert.equal(start.mod, "/factory/policy/factory-mod.ts");
  const received = peer
    .filter(
      (entry) =>
        entry.event === "recv" &&
        typeof entry.msg === "object" &&
        entry.msg !== null,
    )
    .map((entry) => entry.msg as Record<string, unknown>);
  const setMode = received.find(
    (message) => message.method === "session/set_mode",
  );
  assert.deepEqual(setMode?.params, {
    sessionId: "acp-session-1",
    modeId: "dont-ask",
  });
  const configOptions = received
    .filter((message) => message.method === "session/set_config_option")
    .map((message) => message.params);
  assert.deepEqual(configOptions, [
    { sessionId: "acp-session-1", configId: "model", value: "model-x" },
    { sessionId: "acp-session-1", configId: "effort", value: "high" },
  ]);
  const permission = peer.find((entry) => entry.event === "permission-answer");
  assert.deepEqual(permission?.answer, {
    jsonrpc: "2.0",
    id: 9001,
    result: { outcome: { outcome: "selected", optionId: "reject_once" } },
  });

  const transcript = await readFile(
    join(f.root, "sessions", "1", "transcript.txt"),
    "utf8",
  );
  assert.match(transcript, /\[tool:tool_call\] Shell: npm test/);
  assert.match(transcript, /"status":"done"/);

  const usage = await sumSessionUsage(f.request.sessionDir);
  assert.deepEqual(usage, {
    inputTokens: 40,
    outputTokens: 20,
    costUsd: 0.0123,
  });
  assert.match(costLine(usage), /40 in \/ 20 out tokens, \$0\.01/);
});

test("a missing result block gets one reminder before finishing", async (t) => {
  const f = await setup(t, { scenario: { scenario: "reminder" } });
  const result = await f.worker.run(f.request);
  assert.equal(result.exitCode, 0);
  assert.equal(result.reminded, true);
  assert.match(result.text, /"status":"done"/);
  const peer = await f.readPeerLog();
  const prompts = peer.filter(
    (entry) =>
      entry.event === "recv" &&
      typeof entry.msg === "object" &&
      entry.msg !== null &&
      (entry.msg as Record<string, unknown>).method === "session/prompt",
  );
  assert.equal(prompts.length, 2);
  const evidence = await f.readEvidence();
  assert.equal(evidence.reminded, true);
});

test("an external timeout cancels the session and records it", async (t) => {
  const f = await setup(t, { scenario: { scenario: "hang" } });
  const result = await f.worker.run({ ...f.request, timeoutMs: 150 });
  assert.equal(result.timedOut, true);
  assert.equal(result.aborted, false);
  assert.equal(result.exitCode, null);
  assert.ok(result.durationMs < 5_000);
  const evidence = await f.readEvidence();
  assert.equal(evidence.timedOut, true);
  assert.equal(evidence.exitCode, null);
});

test("a stalled session resumes by session id with a continuation prompt", async (t) => {
  const f = await setup(t, {
    scenario: { scenario: "stall-once" },
    pi: { stallStopMinutes: 0.01, maxStalls: 3 },
  });
  const result = await f.worker.run(f.request);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stalls, 1);
  assert.equal(result.sessionId, "acp-session-1");
  assert.match(result.text, /"status":"done"/);
  const evidence = await f.readEvidence();
  assert.equal(evidence.stallCount, 1);
  assert.equal(evidence.sessionId, "acp-session-1");
  const peer = await f.readPeerLog();
  const starts = peer.filter((entry) => entry.event === "start");
  assert.equal(starts.length, 2);
  const received = peer
    .filter(
      (entry) =>
        entry.event === "recv" &&
        typeof entry.msg === "object" &&
        entry.msg !== null,
    )
    .map((entry) => entry.msg as Record<string, unknown>);
  const resume = received.find(
    (message) => message.method === "session/resume",
  );
  assert.deepEqual(resume?.params, {
    sessionId: "acp-session-1",
    cwd: f.root,
    mcpServers: [],
  });
  const prompts = received
    .filter((message) => message.method === "session/prompt")
    .map(
      (message) =>
        (message.params as { prompt?: { text?: string }[] } | undefined)
          ?.prompt?.[0]?.text,
    );
  assert.deepEqual(prompts, ["Do the work.", STALL_CONTINUATION]);
});

test("a failed resume falls back to a fresh session with the original prompt", async (t) => {
  const f = await setup(t, {
    scenario: { scenario: "stall-once", resumeFails: true },
    pi: { stallStopMinutes: 0.01, maxStalls: 3 },
  });
  const result = await f.worker.run(f.request);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stalls, 1);
  const peer = await f.readPeerLog();
  const received = peer
    .filter(
      (entry) =>
        entry.event === "recv" &&
        typeof entry.msg === "object" &&
        entry.msg !== null,
    )
    .map((entry) => entry.msg as Record<string, unknown>);
  const newSessions = received.filter(
    (message) => message.method === "session/new",
  );
  assert.equal(newSessions.length, 2);
  const prompts = received
    .filter((message) => message.method === "session/prompt")
    .map(
      (message) =>
        (message.params as { prompt?: { text?: string }[] } | undefined)
          ?.prompt?.[0]?.text,
    );
  assert.deepEqual(prompts, ["Do the work.", "Do the work."]);
});

test("print transport parses the NDJSON result and records evidence", async (t) => {
  const f = await setup(t, {
    scenario: { usage: { inputTokens: 11, outputTokens: 7 } },
    factory: { transport: "print" },
  });
  const result = await f.worker.run({
    ...f.request,
    phase: "triage",
    skillPath: "/factory/skills/patchmill-issue-triage",
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.reminded, false);
  assert.match(result.text, /"status":"done"/);
  assert.deepEqual(result.usage, {
    inputTokens: 11,
    outputTokens: 7,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  });
  const evidence = await f.readEvidence();
  assert.equal(evidence.worker, "command-code-print");
  assert.equal(evidence.mode, "print");
  assert.equal(evidence.exitCode, 0);
  assert.deepEqual(evidence.usage, {
    inputTokens: 11,
    outputTokens: 7,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  });
  const peer = await f.readPeerLog();
  const start = peer.find((entry) => entry.event === "start");
  assert.ok(start);
  assert.ok((start.argv as string[]).includes("--output-format"));
  assert.ok((start.argv as string[]).includes("--max-turns"));
  const prompt = peer.find((entry) => entry.event === "prompt");
  assert.equal(prompt?.text, "Do the work.");
});

test("print transport maps a rate-limit exit code", async (t) => {
  const f = await setup(t, {
    scenario: { exitCode: 5 },
    factory: { transport: "print" },
  });
  const result = await f.worker.run({
    ...f.request,
    phase: "triage",
    skillPath: "/factory/skills/patchmill-issue-triage",
  });
  assert.equal(result.exitCode, 5);
  assert.equal(result.failureClass, "rate-limited");
  assert.match(result.error ?? "", /exited with code 5/);
});

test("print transport refuses planning and implementation phases", async (t) => {
  const f = await setup(t, { factory: { transport: "print" } });
  await assert.rejects(
    f.worker.run(f.request),
    /print transport is not supported for planning or implementation/,
  );
});

test("ACP initialize must report protocol 1 with session capabilities", async (t) => {
  const f = await setup(t, { scenario: { badHandshake: true } });
  const result = await f.worker.run(f.request);
  assert.equal(result.exitCode, 1);
  assert.equal(result.failureClass, "protocol-error");
  assert.match(result.error ?? "", /initialize did not report protocol 1/);
});

test("an ACP child exit mid-prompt is observed and retried while transient", async (t) => {
  const f = await setup(t, {
    scenario: { scenario: "exit-once", exitCode: 7 },
  });
  const result = await f.worker.run(f.request);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stalls, 0);
  assert.match(result.text, /"status":"done"/);
  const peer = await f.readPeerLog();
  const starts = peer.filter((entry) => entry.event === "start");
  assert.equal(starts.length, 2);
  const received = peer
    .filter(
      (entry) =>
        entry.event === "recv" &&
        typeof entry.msg === "object" &&
        entry.msg !== null,
    )
    .map((entry) => entry.msg as Record<string, unknown>);
  const prompts = received
    .filter((message) => message.method === "session/prompt")
    .map(
      (message) =>
        (message.params as { prompt?: { text?: string }[] } | undefined)
          ?.prompt?.[0]?.text,
    );
  assert.deepEqual(prompts, ["Do the work.", STALL_CONTINUATION]);
});

test("print transport retries transient exit codes up to three times", async (t) => {
  const f = await setup(t, {
    scenario: { exitCodes: [6, 0] },
    factory: { transport: "print" },
  });
  const result = await f.worker.run({
    ...f.request,
    phase: "triage",
    skillPath: "/factory/skills/patchmill-issue-triage",
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.text, /"status":"done"/);
  const peer = await f.readPeerLog();
  assert.equal(peer.filter((entry) => entry.event === "prompt").length, 2);
});

test("a deadline that expires during transient backoff stops the retry loop", async (t) => {
  const f = await setup(t, {
    scenario: { scenario: "exit-once", exitCode: 7 },
  });
  const result = await f.worker.run({ ...f.request, timeoutMs: 300 });
  assert.equal(result.timedOut, true);
  assert.equal(result.aborted, false);
  assert.equal(result.exitCode, null);
  const peer = await f.readPeerLog();
  assert.equal(peer.filter((entry) => entry.event === "start").length, 1);
  const evidence = await f.readEvidence();
  assert.equal(evidence.timedOut, true);
});

test("a child that exits 0 mid-prompt is treated as a transient no-response", async (t) => {
  const f = await setup(t, {
    scenario: { scenario: "exit-once", exitCode: 0 },
  });
  const result = await f.worker.run(f.request);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stalls, 0);
  assert.match(result.text, /"status":"done"/);
  const peer = await f.readPeerLog();
  assert.equal(peer.filter((entry) => entry.event === "start").length, 2);
});

test("ACP internal errors retry only when the reported status is a 5xx", async (t) => {
  const transient = await setup(t, {
    scenario: { scenario: "internal-once", internalStatus: 500 },
  });
  const retried = await transient.worker.run(transient.request);
  assert.equal(retried.exitCode, 0);
  assert.match(retried.text, /"status":"done"/);
  assert.equal(
    (await transient.readPeerLog()).filter((entry) => entry.event === "start")
      .length,
    2,
  );

  const final = await setup(t, {
    scenario: { scenario: "internal-once", internalStatus: 400 },
  });
  const stopped = await final.worker.run(final.request);
  assert.equal(stopped.exitCode, 1);
  assert.equal(stopped.failureClass, "protocol-error");
  assert.equal(
    (await final.readPeerLog()).filter((entry) => entry.event === "start")
      .length,
    1,
  );
});
