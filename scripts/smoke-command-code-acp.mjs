#!/usr/bin/env node
import { spawnSync } from "node:child_process";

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

const initialize = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: 1 },
})}\n`;
const probe = spawnSync(command, ["acp", "--safe-mode"], {
  input: initialize,
  encoding: "utf8",
  timeout: 20_000,
});
if (probe.error) {
  fail(`ACP initialize could not run: ${probe.error.message}`);
  process.exit();
}
if (probe.status !== 0) {
  fail(`ACP initialize exited ${probe.status}: ${probe.stderr.trim()}`);
  process.exit();
}
let result;
for (const line of probe.stdout.split("\n")) {
  if (!line.trim()) continue;
  try {
    const message = JSON.parse(line);
    if (message.id === 1 && message.result) {
      result = message.result;
      break;
    }
  } catch {
    // Non-protocol output does not satisfy the handshake.
  }
}
const capabilities = result?.agentCapabilities;
if (
  result?.protocolVersion !== 1 ||
  capabilities?.loadSession !== true ||
  typeof capabilities?.sessionCapabilities !== "object" ||
  capabilities.sessionCapabilities === null
) {
  fail("ACP initialize did not report protocol 1 with session capabilities.");
  process.exit();
}
console.log(
  "Command Code ACP smoke passed (protocol 1, session capabilities).",
);
