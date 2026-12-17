#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const command = process.env.CMD_BINARY ?? "cmd";

function fail(message) {
  console.error(`Command Code ACP smoke failed: ${message}`);
  process.exitCode = 1;
}

const version = spawnSync(command, ["--version"], { encoding: "utf8" });
if (version.error) {
  fail(`cannot run ${command}: ${version.error.message}`);
  process.exit();
}
const match = /(\d+)\.(\d+)\.(\d+)/.exec(version.stdout);
if (!match) {
  fail(`cannot read the version: ${version.stdout.trim()}`);
  process.exit();
}
const [major, minor] = [Number(match[1]), Number(match[2])];
if (major < 1 || (major === 1 && minor < 99)) {
  fail(`Command Code 1.99.0 or later is required; found ${match[0]}`);
  process.exit();
}

const scratch = mkdtempSync(join(tmpdir(), "patchmill-cc-smoke-"));
try {
  const env = {
    ...process.env,
    HOME: scratch,
    XDG_CONFIG_HOME: join(scratch, "config"),
  };
  delete env.COMMAND_CODE_API_KEY;
  const payload = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1 },
    },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: scratch, mcpServers: [] },
    },
    { jsonrpc: "2.0", id: 3, method: "does/notexist" },
  ]
    .map((message) => JSON.stringify(message))
    .join("\n");
  const probe = spawnSync(command, ["acp", "--safe-mode"], {
    input: `${payload}\n`,
    encoding: "utf8",
    timeout: 20_000,
    cwd: scratch,
    env,
  });
  if (probe.error) {
    fail(`ACP initialize could not run: ${probe.error.message}`);
    process.exit();
  }
  if (probe.status !== 0) {
    fail(`ACP initialize exited ${probe.status}: ${probe.stderr.trim()}`);
    process.exit();
  }
  const responses = new Map();
  for (const line of probe.stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const message = JSON.parse(line);
      if ([1, 2, 3].includes(message.id)) responses.set(message.id, message);
    } catch {
      // Non-protocol output does not satisfy the handshake.
    }
  }
  const initialized = responses.get(1)?.result;
  const capabilities = initialized?.agentCapabilities;
  if (
    initialized?.protocolVersion !== 1 ||
    capabilities?.loadSession !== true ||
    typeof capabilities?.sessionCapabilities !== "object" ||
    capabilities.sessionCapabilities === null
  ) {
    fail("ACP initialize did not report protocol 1 with session capabilities.");
    process.exit();
  }
  const newSession = responses.get(2);
  if (newSession?.result) {
    // Already authenticated (an inherited credential); the session was created.
    if (typeof newSession.result.sessionId !== "string")
      fail("ACP session/new returned no sessionId.");
  } else if (newSession?.error?.code !== -32000) {
    fail(
      `ACP session/new returned an unexpected error: ${JSON.stringify(newSession?.error)}`,
    );
  }
  const unknown = responses.get(3);
  if (unknown?.error?.code !== -32601) {
    fail(
      `ACP unknown method returned an unexpected error: ${JSON.stringify(unknown?.error)}`,
    );
  }
  if (process.exitCode === undefined || process.exitCode === 0)
    console.log(
      "Command Code ACP smoke passed (protocol 1, session capabilities, auth gate, unknown method).",
    );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
