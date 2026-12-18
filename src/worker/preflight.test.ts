import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../config/config.ts";
import type { CommandResult, CommandRunner } from "../process/command.ts";
import { preflightCommandCode } from "./preflight.ts";

const initializeOk = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { list: {}, resume: {}, close: {} },
    },
  },
});

function fakeRunner(
  responses: Record<string, CommandResult>,
  calls: { args: string[]; stdin?: string }[] = [],
): CommandRunner {
  return async (_command, args, options) => {
    calls.push({
      args,
      ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
    });
    const key = args[0] ?? "";
    return (
      responses[key] ?? {
        code: 1,
        stdout: "",
        stderr: `unexpected ${args.join(" ")}`,
      }
    );
  };
}

test("preflight passes version and ACP handshake without a model override", async () => {
  const calls: { args: string[]; stdin?: string }[] = [];
  const runner = fakeRunner(
    {
      "--version": { code: 0, stdout: "1.99.0\n", stderr: "" },
      acp: { code: 0, stdout: `${initializeOk}\n`, stderr: "" },
    },
    calls,
  );
  const config = parseConfig({
    factory: { worker: "command-code", cmdBinary: "cmd" },
  });
  const result = await preflightCommandCode(config, { runner });
  assert.deepEqual(result, { ok: true, version: "1.99.0" });
  assert.deepEqual(
    calls.map((call) => call.args),
    [["--version"], ["acp", "--safe-mode"]],
  );
  assert.match(calls[1]?.stdin ?? "", /"method":"initialize"/);
});

test("preflight rejects an old Command Code version", async () => {
  const runner = fakeRunner({
    "--version": { code: 0, stdout: "1.98.9\n", stderr: "" },
  });
  const config = parseConfig({
    factory: { worker: "command-code" },
  });
  const result = await preflightCommandCode(config, { runner });
  assert.equal(result.ok, false);
  if (!result.ok)
    assert.match(
      result.message,
      /1\.99\.0 or later is required; found 1\.98\.9/,
    );
});

test("preflight rejects an incomplete ACP initialize result", async () => {
  const runner = fakeRunner({
    "--version": { code: 0, stdout: "1.99.0\n", stderr: "" },
    acp: {
      code: 0,
      stdout: '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n',
      stderr: "",
    },
  });
  const config = parseConfig({
    factory: { worker: "command-code" },
  });
  const result = await preflightCommandCode(config, { runner });
  assert.equal(result.ok, false);
  if (!result.ok)
    assert.match(result.message, /protocol 1 with session capabilities/);
});

test("preflight checks configured model overrides against the catalog", async () => {
  const config = parseConfig({
    factory: {
      worker: "command-code",
      models: { planning: { model: "model-b", effort: "high" } },
    },
  });
  const listing = {
    code: 0,
    stdout:
      "Available models  ·  2 models\n\nOpen Source\n\n" +
      "model-a                 fast\n" +
      "model-b                 reasoning\n",
    stderr: "",
  };
  const passing = await preflightCommandCode(config, {
    runner: fakeRunner({
      "--version": { code: 0, stdout: "1.99.0\n", stderr: "" },
      acp: { code: 0, stdout: `${initializeOk}\n`, stderr: "" },
      "--list-models": listing,
    }),
  });
  assert.deepEqual(passing, { ok: true, version: "1.99.0" });

  const missingConfig = parseConfig({
    factory: {
      worker: "command-code",
      models: { planning: { model: "model-c", effort: "high" } },
    },
  });
  const failing = await preflightCommandCode(missingConfig, {
    runner: fakeRunner({
      "--version": { code: 0, stdout: "1.99.0\n", stderr: "" },
      acp: { code: 0, stdout: `${initializeOk}\n`, stderr: "" },
      "--list-models": listing,
    }),
  });
  assert.equal(failing.ok, false);
  if (!failing.ok)
    assert.match(failing.message, /not in the Command Code catalog: model-c/);
});
