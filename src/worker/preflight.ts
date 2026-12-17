import type { PatchmillConfig } from "../config/config.ts";
import {
  commandOutput,
  runCommand,
  type CommandRunner,
} from "../process/command.ts";

const MIN_VERSION = [1, 99, 0] as const;

export type PreflightResult =
  | { ok: true; version: string }
  | { ok: false; message: string };

function parseVersion(text: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function atLeast(
  version: [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index++) {
    const value = version[index] ?? 0;
    const required = minimum[index] ?? 0;
    if (value !== required) return value > required;
  }
  return true;
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function modelNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const match = /^(\S+)\s{2,}/.exec(line);
    if (match?.[1]) names.add(match[1]);
  }
  return names;
}

/**
 * The non-model preflight for a Command Code worker: CLI version, the ACP
 * initialize handshake, and that configured model overrides exist in the live
 * catalog. Never starts a prompt turn.
 */
export async function preflightCommandCode(
  config: PatchmillConfig,
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    runner?: CommandRunner;
    timeoutMs?: number;
  } = {},
): Promise<PreflightResult> {
  const runner = options.runner ?? runCommand;
  const command = config.factory.cmdBinary;
  const baseOptions = {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
  };
  const timeoutMs = options.timeoutMs ?? 20_000;

  const versionResult = await runner(command, ["--version"], baseOptions);
  const version = parseVersion(
    versionResult.code === 0
      ? versionResult.stdout
      : commandOutput(versionResult),
  );
  if (!version)
    return {
      ok: false,
      message: `Cannot read the ${command} version: ${commandOutput(versionResult)}`,
    };
  if (!atLeast(version, MIN_VERSION))
    return {
      ok: false,
      message: `Command Code ${MIN_VERSION.join(".")} or later is required; found ${version.join(".")}. Upgrade ${command}.`,
    };

  const initialize = await runner(command, ["acp", "--safe-mode"], {
    ...baseOptions,
    stdin: `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1 },
    })}\n`,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (initialize.code !== 0)
    return {
      ok: false,
      message: `ACP initialize failed: ${commandOutput(initialize)}`,
    };
  let response: Record<string, unknown> | undefined;
  for (const line of initialize.stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const message: unknown = JSON.parse(line);
      if (object(message) && message.id === 1) {
        response = object(message.result) ? message.result : undefined;
        break;
      }
    } catch {
      // Non-protocol output does not satisfy the handshake.
    }
  }
  const capabilities = response?.agentCapabilities;
  if (
    !response ||
    response.protocolVersion !== 1 ||
    !object(capabilities) ||
    capabilities.loadSession !== true ||
    !object(capabilities.sessionCapabilities)
  )
    return {
      ok: false,
      message:
        "ACP initialize did not report protocol 1 with session capabilities.",
    };

  const models = [
    ...new Set(
      Object.values(config.factory.models)
        .map((setting) => setting.model)
        .filter((model): model is string => model !== null),
    ),
  ];
  if (models.length) {
    const list = await runner(command, ["--list-models"], baseOptions);
    if (list.code !== 0)
      return {
        ok: false,
        message: `Cannot list Command Code models: ${commandOutput(list)}`,
      };
    const available = modelNames(list.stdout);
    const missing = models.filter((model) => !available.has(model));
    if (missing.length)
      return {
        ok: false,
        message: `Configured models are not in the Command Code catalog: ${missing.join(", ")}`,
      };
  }
  return { ok: true, version: version.join(".") };
}
