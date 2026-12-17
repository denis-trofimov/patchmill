import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../config/config.ts";
import { runCommand } from "../process/command.ts";
import { preflightCommandCode } from "./preflight.ts";

test("non-model ACP smoke against the installed cmd when available", async (t) => {
  const probe = await runCommand("cmd", ["--version"]);
  if (probe.code !== 0) {
    t.skip("cmd is not installed");
    return;
  }
  const config = parseConfig({
    factory: { worker: "command-code", cmdBinary: "cmd" },
  });
  const result = await preflightCommandCode(config, {
    env: { ...process.env },
  });
  assert.equal(result.ok, true, result.ok ? "" : result.message);
  if (result.ok) assert.match(result.version, /^\d+\.\d+\.\d+$/);
});
