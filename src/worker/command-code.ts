import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import readline from "node:readline";
import type { PatchmillConfig } from "../config/config.ts";
import {
  hasResultBlock,
  RESULT_REMINDER,
  validationCommandsLine,
} from "../kernel/result.ts";
import { signalGroup } from "../process/process-group.ts";
import { isObject } from "./json.ts";
import type {
  AgentWorker,
  TokenUsage,
  WorkerRequest,
  WorkerResult,
} from "./types.ts";

export const STALL_CONTINUATION =
  "Your previous run stalled. Continue the remaining work from where you stopped, then reply with the final fenced json result block described by the run envelope.";

const CLOSE_TIMEOUT_MS = 2_000;
const DEFAULT_GRACE_MS = 5_000;
const EXIT_CODE_FAILURES: Record<number, string> = {
  3: "auth",
  4: "permission",
  5: "rate-limited",
  6: "network",
  7: "api-server",
  8: "max-turns",
  9: "no-response",
  10: "credits",
  11: "upgrade-required",
  130: "interrupted",
};
const TRANSIENT_FAILURES = new Set(["network", "api-server", "no-response"]);
const MAX_TRANSIENT_RETRIES = 3;

class ProcessExitError extends Error {
  readonly exitCode: number | null;
  constructor(code: number | null, signal: NodeJS.Signals | null) {
    super(
      `Command Code exited before completing the session (code ${code ?? "none"}${signal ? `, signal ${signal}` : ""}).`,
    );
    this.name = "ProcessExitError";
    this.exitCode = code;
  }
}

function processExitOutcome(
  error: ProcessExitError,
  message: string,
): {
  kind: "failed";
  error: string;
  failureClass: string;
  exitCode: number | null;
} {
  if (error.exitCode === null || error.exitCode === 0)
    return {
      kind: "failed",
      error: message,
      failureClass: "no-response",
      exitCode: null,
    };
  return {
    kind: "failed",
    error: message,
    failureClass: EXIT_CODE_FAILURES[error.exitCode] ?? "exit-error",
    exitCode: error.exitCode,
  };
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function retryDelayMs(retry: number): number {
  return 500 * 2 ** (retry - 1);
}

function isTransientFailure(result: {
  failureClass?: string;
  exitCode: number | null;
}): boolean {
  const exitClass =
    result.exitCode === null ? undefined : EXIT_CODE_FAILURES[result.exitCode];
  return (
    (result.failureClass !== undefined &&
      TRANSIENT_FAILURES.has(result.failureClass)) ||
    (exitClass !== undefined && TRANSIENT_FAILURES.has(exitClass))
  );
}

function chunkText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((item) =>
        isObject(item) && typeof item.text === "string" ? item.text : "",
      )
      .join("");
  if (isObject(content) && typeof content.text === "string")
    return content.text;
  return "";
}

function tokenUsage(raw: unknown): TokenUsage | undefined {
  if (!isObject(raw)) return undefined;
  const input = typeof raw.inputTokens === "number" ? raw.inputTokens : 0;
  const output = typeof raw.outputTokens === "number" ? raw.outputTokens : 0;
  if (
    typeof raw.inputTokens !== "number" &&
    typeof raw.outputTokens !== "number"
  )
    return undefined;
  const cacheRead =
    typeof raw.cacheReadTokens === "number"
      ? raw.cacheReadTokens
      : typeof raw.cachedReadTokens === "number"
        ? raw.cachedReadTokens
        : 0;
  const cacheWrite =
    typeof raw.cacheWriteTokens === "number"
      ? raw.cacheWriteTokens
      : typeof raw.cachedWriteTokens === "number"
        ? raw.cachedWriteTokens
        : 0;
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function skillArgs(config: PatchmillConfig, request: WorkerRequest): string[] {
  const { skillsRoot } = config.factory;
  const args: string[] = [];
  if (skillsRoot !== null) args.push("--skill", skillsRoot);
  if (
    request.skillPath !== undefined &&
    (skillsRoot === null || !inside(request.skillPath, skillsRoot))
  )
    args.push("--skill", request.skillPath);
  return args;
}

function maxTurnsFor(config: PatchmillConfig, phase: WorkerRequest["phase"]) {
  return config.factory.maxTurns[phase] ?? config.factory.maxTurns.default;
}

function modelFor(config: PatchmillConfig, phase: WorkerRequest["phase"]) {
  return config.factory.models[phase] ?? config.factory.models.default;
}

function childEnv(
  config: PatchmillConfig,
  repoRoot: string,
  request: WorkerRequest,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(request.env ?? {}),
  };
  delete env.PI_CODING_AGENT_DIR;
  if (config.factory.skillsRoot !== null)
    env.CMD_FACTORY_SKILLS = config.factory.skillsRoot;
  if (config.factory.policyMod !== null)
    env.CMD_FACTORY_MOD = config.factory.policyMod;
  env.CMD_FACTORY_PHASE = request.phase;
  env.CMD_FACTORY_WORKTREE = request.cwd;
  env.CMD_FACTORY_REPO_ROOT = repoRoot;
  env.CMD_FACTORY_RUN_DIR = dirname(dirname(request.sessionDir));
  env.CMD_FACTORY_EVIDENCE_DIR = request.sessionDir;
  env.CMD_FACTORY_MAX_TURNS = String(maxTurnsFor(config, request.phase));
  return env;
}

class AcpError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;
  constructor(message: string, code: number | undefined, data: unknown) {
    super(message);
    this.name = "AcpError";
    this.code = code;
    this.data = data;
  }
}

function protocolError(error: unknown): AcpError {
  if (!isObject(error))
    return new AcpError(String(error), undefined, undefined);
  const code = typeof error.code === "number" ? error.code : undefined;
  const message = typeof error.message === "string" ? error.message : "";
  const data = error.data;
  const text = [code === undefined ? "" : String(code), message]
    .filter(Boolean)
    .join(" ");
  return new AcpError(text || "JSON-RPC error", code, data);
}

function closeStream(stream: WriteStream | undefined): Promise<void> {
  if (!stream) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once("error", () => resolve());
    stream.end(() => resolve());
  });
}

type EvidenceRecord = {
  worker: string;
  phase: string;
  sessionId: string | null;
  cwd: string;
  skillPath: string | null;
  mode: string;
  stopReason: string | null;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  reminded: boolean;
  stallCount: number;
  error: string | null;
  failureClass: string | null;
  usage: TokenUsage | null;
  sessionUsage: TokenUsage | null;
  costUsd: number | null;
  costSource: "acp-usage-update" | null;
  contextUsed: number | null;
  contextSize: number | null;
  durationMs: number;
  transcriptPath: string;
  acpLogPath: string | null;
  modLogPath: string;
  policyBlocksPath: string;
};

async function writeEvidence(
  path: string,
  evidence: EvidenceRecord,
): Promise<void> {
  await fs.writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`);
}

/** The evidence file path for one phase session directory. */
export function evidencePathFor(sessionDir: string): string {
  return join(sessionDir, "evidence.json");
}

function baseEvidence(
  request: WorkerRequest,
  worker: string,
  mode: string,
  transcriptPath: string,
  acpLogPath: string | null,
): EvidenceRecord {
  return {
    worker,
    phase: request.phase,
    sessionId: null,
    cwd: request.cwd,
    skillPath: request.skillPath ?? null,
    mode,
    stopReason: null,
    exitCode: null,
    signal: null,
    timedOut: false,
    aborted: false,
    reminded: false,
    stallCount: 0,
    error: null,
    failureClass: null,
    usage: null,
    sessionUsage: null,
    costUsd: null,
    costSource: null,
    contextUsed: null,
    contextSize: null,
    durationMs: 0,
    transcriptPath,
    acpLogPath,
    modLogPath: join(request.sessionDir, "mod-events.jsonl"),
    policyBlocksPath: join(request.sessionDir, "policy-blocks.jsonl"),
  };
}

type AttemptResult =
  | { kind: "done" }
  | { kind: "stalled" }
  | { kind: "timed-out" }
  | { kind: "aborted" }
  | {
      kind: "failed";
      error: string;
      failureClass: string;
      exitCode: number | null;
    };

export class CommandCodeWorker implements AgentWorker {
  private readonly config: PatchmillConfig;
  private readonly repoRoot: string;

  constructor(config: PatchmillConfig, repoRoot: string) {
    this.config = config;
    this.repoRoot = repoRoot;
  }

  run(request: WorkerRequest): Promise<WorkerResult> {
    if (this.config.factory.transport === "print") {
      if (request.phase === "planning" || request.phase === "implementation")
        return Promise.reject(
          new Error(
            "The Command Code print transport is not supported for planning or implementation; use the acp transport.",
          ),
        );
      return runPrint(this.config, this.repoRoot, request);
    }
    return runAcp(this.config, this.repoRoot, request);
  }
}

export function createCommandCodeWorker(
  config: PatchmillConfig,
  repoRoot: string,
): CommandCodeWorker {
  return new CommandCodeWorker(config, repoRoot);
}

async function runAcp(
  config: PatchmillConfig,
  repoRoot: string,
  request: WorkerRequest,
): Promise<WorkerResult> {
  const started = performance.now();
  const promptText = await fs.readFile(request.promptPath, "utf8");
  await fs.mkdir(request.sessionDir, { recursive: true });
  const acpPath = join(request.sessionDir, "acp.jsonl");
  const transcriptPath = join(request.sessionDir, "transcript.txt");
  const evidencePath = evidencePathFor(request.sessionDir);
  const protocol: string[] = [];
  const transcriptParts: string[] = [];
  let allText = "";
  let sessionId: string | undefined;
  let reminded = false;
  let stopReason: string | undefined;
  let usage: TokenUsage | undefined;
  let sessionUsage: TokenUsage | undefined;
  let costUsd: number | undefined;
  let costSource: "acp-usage-update" | null = null;
  let contextUsed: number | null = null;
  let contextSize: number | null = null;
  let transientRetries = 0;
  let stallCount = 0;
  let stallBlock: string | undefined;
  let timedOut = false;
  let aborted = request.signal?.aborted ?? false;
  let error: string | undefined;
  let failureClass: string | undefined;
  let resultExitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  const graceMs = request.graceMs ?? DEFAULT_GRACE_MS;
  const stallMs =
    config.pi.stallStopMinutes > 0 ? config.pi.stallStopMinutes * 60_000 : 0;

  const sessionLog = createWriteStream(request.logPath, { flags: "w" });
  const aggregateLog = request.aggregateLogPath
    ? createWriteStream(request.aggregateLogPath, { flags: "a" })
    : undefined;
  const logChunk = (chunk: string) => {
    sessionLog.write(chunk);
    aggregateLog?.write(chunk);
    request.onOutput?.(chunk);
  };

  let activeTerminate:
    | ((reason: "timeout" | "abort" | "cancel") => void)
    | undefined;
  let globalTimer: NodeJS.Timeout | undefined;
  const stopGlobal = () => {
    if (globalTimer) clearTimeout(globalTimer);
    globalTimer = undefined;
  };
  if (request.timeoutMs !== undefined) {
    globalTimer = setTimeout(() => {
      timedOut = true;
      activeTerminate?.("timeout");
    }, request.timeoutMs);
  }
  const onAbort = () => {
    aborted = true;
    activeTerminate?.("abort");
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let attemptNumber = 0;
    let failed: AttemptResult | undefined;
    for (;;) {
      if (timedOut) {
        failed = { kind: "timed-out" };
        resultExitCode = null;
        break;
      }
      if (aborted || request.signal?.aborted) {
        aborted = true;
        failed = { kind: "aborted" };
        resultExitCode = null;
        break;
      }
      attemptNumber++;
      const firstAttempt = attemptNumber === 1;
      const resumeId = sessionId;
      const setting = modelFor(config, request.phase);
      let continued = false;
      let quietTimer: NodeJS.Timeout | undefined;
      let stallTriggered = false;

      const args = [
        "acp",
        ...(config.factory.policyMod !== null
          ? ["--mod", config.factory.policyMod]
          : []),
        ...skillArgs(config, request),
        ...(config.factory.localOnly ? ["--local-only"] : []),
      ];
      const child: ChildProcess = spawn(config.factory.cmdBinary, args, {
        cwd: request.cwd,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: childEnv(config, repoRoot, request),
      });
      const pending = new Map<
        number,
        { resolve: (value: unknown) => void; reject: (reason: Error) => void }
      >();
      let nextId = 0;
      let killed = false;
      let escalation: NodeJS.Timeout | undefined;
      let attemptSessionId = resumeId;
      let rejection: Error | undefined;

      const rejectPending = (reason: Error) => {
        rejection ??= reason;
        for (const entry of pending.values()) entry.reject(reason);
        pending.clear();
      };
      const closePromise = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("close", (code, sig) => {
          rejectPending(new ProcessExitError(code, sig));
          resolve({ code, signal: sig });
        });
      });
      child.once("error", (err) => {
        rejectPending(err);
      });

      const writeRaw = (line: string): boolean => {
        protocol.push(line);
        logChunk(line + "\n");
        try {
          if (!child.stdin?.writableEnded) {
            child.stdin?.write(line + "\n");
            return true;
          }
        } catch {
          // The pipe is already closed.
        }
        return false;
      };
      const terminate = (reason: "timeout" | "abort" | "cancel") => {
        if (killed) return;
        killed = true;
        if (quietTimer) clearTimeout(quietTimer);
        if (attemptSessionId) {
          writeRaw(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId: attemptSessionId },
            }),
          );
        }
        try {
          child.stdin?.end();
        } catch {
          // The pipe is already closed.
        }
        try {
          if (child.pid) signalGroup(child.pid, "SIGTERM");
        } catch {
          // The process already ended.
        }
        escalation = setTimeout(() => {
          try {
            if (child.pid) signalGroup(child.pid, "SIGKILL");
          } catch {
            // The process already ended.
          }
        }, graceMs);
        rejectPending(new Error(`cancelled (${reason})`));
      };
      activeTerminate = terminate;

      const send = (method: string, params: unknown): Promise<unknown> => {
        const id = ++nextId;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          const wrote = writeRaw(
            JSON.stringify({ jsonrpc: "2.0", id, method, params }),
          );
          if (!wrote) {
            pending.delete(id);
            reject(new Error("The command-code stdin closed."));
          }
        });
      };

      const touch = () => {
        if (stallMs <= 0 || stallTriggered || killed) return;
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => {
          if (killed || stallTriggered) return;
          stallTriggered = true;
          terminate("cancel");
        }, stallMs);
      };

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => logChunk(chunk));
      child.stdin?.on("error", () => {});

      const rl = readline.createInterface({ input: child.stdout! });
      rl.on("line", (line) => {
        touch();
        protocol.push(line);
        logChunk(line + "\n");
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (!isObject(message)) return;
        const id = message.id;
        if (typeof id === "number" && pending.has(id)) {
          const entry = pending.get(id)!;
          pending.delete(id);
          if (message.error !== undefined)
            entry.reject(protocolError(message.error));
          else entry.resolve(message.result ?? {});
          return;
        }
        if (typeof id === "number" && typeof message.method === "string") {
          if (message.method === "session/request_permission") {
            const params = isObject(message.params) ? message.params : {};
            const options = Array.isArray(params.options) ? params.options : [];
            const rejectOption =
              options.find(
                (option) =>
                  isObject(option) &&
                  typeof option.kind === "string" &&
                  option.kind.startsWith("reject"),
              ) ??
              options.find(
                (option) =>
                  isObject(option) &&
                  typeof option.optionId === "string" &&
                  /reject/i.test(option.optionId),
              );
            const optionId =
              isObject(rejectOption) &&
              typeof rejectOption.optionId === "string"
                ? rejectOption.optionId
                : undefined;
            const answer = optionId
              ? { outcome: { outcome: "selected", optionId } }
              : { outcome: { outcome: "cancelled" } };
            writeRaw(JSON.stringify({ jsonrpc: "2.0", id, result: answer }));
          } else {
            writeRaw(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: { code: -32601, message: "Method not found" },
              }),
            );
          }
          return;
        }
        if (message.method === "session/update") {
          const params = isObject(message.params) ? message.params : undefined;
          const update =
            params && isObject(params.update) ? params.update : undefined;
          if (!update) return;
          const kind = update.sessionUpdate;
          if (kind === "agent_message_chunk") {
            const text = chunkText(update.content);
            if (text) allText += text;
          } else if (kind === "usage_update") {
            if (typeof update.used === "number") contextUsed = update.used;
            if (typeof update.size === "number") contextSize = update.size;
            if (
              isObject(update.cost) &&
              typeof update.cost.amount === "number"
            ) {
              costUsd = update.cost.amount;
              costSource = "acp-usage-update";
            }
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            const title =
              typeof update.title === "string"
                ? update.title
                : typeof update.toolCallId === "string"
                  ? update.toolCallId
                  : "";
            const status =
              typeof update.status === "string" ? update.status : "";
            transcriptParts.push(`[tool:${kind}] ${title} ${status}`);
          }
        }
      });

      const cleanupAttempt = async () => {
        if (quietTimer) clearTimeout(quietTimer);
        activeTerminate = undefined;
        if (!killed) {
          killed = true;
          try {
            child.stdin?.end();
          } catch {
            // The pipe is already closed.
          }
          try {
            if (child.pid) signalGroup(child.pid, "SIGTERM");
          } catch {
            // The process already ended.
          }
        }
        let timeout: NodeJS.Timeout | undefined;
        await Promise.race([
          closePromise,
          new Promise<void>((resolve) => {
            timeout = setTimeout(() => {
              try {
                if (child.pid) signalGroup(child.pid, "SIGKILL");
              } catch {
                // The process already ended.
              }
              resolve();
            }, graceMs + 500);
          }),
        ]);
        if (timeout) clearTimeout(timeout);
        if (escalation) clearTimeout(escalation);
        rl.close();
        const closed = await Promise.race([
          closePromise,
          new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
            (resolve) =>
              setTimeout(() => resolve({ code: null, signal: null }), 500),
          ),
        ]);
        signal = closed.signal;
        return closed;
      };

      const promptOnce = async (text: string) => {
        if (!attemptSessionId)
          throw new Error("session/new returned no sessionId");
        touch();
        const response = await send("session/prompt", {
          sessionId: attemptSessionId,
          prompt: [{ type: "text", text }],
        });
        if (quietTimer) {
          clearTimeout(quietTimer);
          quietTimer = undefined;
        }
        if (isObject(response)) {
          const turnUsage = tokenUsage(response.usage);
          if (turnUsage) usage = turnUsage;
          const meta = isObject(response._meta) ? response._meta : undefined;
          const sessionTurn = meta ? tokenUsage(meta.sessionUsage) : undefined;
          if (sessionTurn) sessionUsage = sessionTurn;
          if (typeof response.stopReason === "string")
            stopReason = response.stopReason;
        }
      };

      const reminderText =
        config.factory.validation.length > 0
          ? `${RESULT_REMINDER}\n\n${validationCommandsLine(config.factory.validation)}`
          : RESULT_REMINDER;
      touch();
      try {
        const initialized = await send("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
          },
        });
        const capabilities = isObject(initialized)
          ? initialized.agentCapabilities
          : undefined;
        if (
          !isObject(initialized) ||
          initialized.protocolVersion !== 1 ||
          !isObject(capabilities) ||
          capabilities.loadSession !== true ||
          !isObject(capabilities.sessionCapabilities)
        )
          throw new AcpError(
            "Command Code ACP initialize did not report protocol 1 with loadSession and session capabilities.",
            undefined,
            undefined,
          );
        if (resumeId !== undefined) {
          try {
            await send("session/resume", {
              sessionId: resumeId,
              cwd: request.cwd,
              mcpServers: [],
            });
            attemptSessionId = resumeId;
            continued = true;
          } catch (err) {
            if (stallTriggered || timedOut || aborted) throw err;
            attemptSessionId = undefined;
          }
        }
        if (!attemptSessionId) {
          const created = await send("session/new", {
            cwd: request.cwd,
            mcpServers: [],
          });
          const newId =
            isObject(created) && typeof created.sessionId === "string"
              ? created.sessionId
              : undefined;
          if (!newId) throw new Error("session/new returned no sessionId");
          attemptSessionId = newId;
        }
        sessionId = attemptSessionId;
        await send("session/set_mode", {
          sessionId,
          modeId: "dont-ask",
        });
        if (setting.model !== null) {
          await send("session/set_config_option", {
            sessionId,
            configId: "model",
            value: setting.model,
          });
        }
        if (setting.effort !== null) {
          await send("session/set_config_option", {
            sessionId,
            configId: "effort",
            value: setting.effort,
          });
        }
        const prompt =
          firstAttempt || !continued ? promptText : STALL_CONTINUATION;
        await promptOnce(prompt);
        if (!hasResultBlock(allText) && !reminded) {
          reminded = true;
          await promptOnce(reminderText);
        }
        if (sessionId !== undefined) {
          await Promise.race([
            send("session/close", { sessionId }).catch(() => undefined),
            new Promise((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS)),
          ]);
        }
        await cleanupAttempt();
        failed = { kind: "done" };
        resultExitCode = 0;
        break;
      } catch (err) {
        const wasKilled = killed || stallTriggered;
        await cleanupAttempt();
        if (stallTriggered) {
          stallCount++;
          if (stallCount > config.pi.maxStalls) {
            stallBlock = `The worker stalled ${stallCount} times without progress.`;
            failed = { kind: "stalled" };
            break;
          }
          continue;
        }
        if (timedOut) {
          failed = { kind: "timed-out" };
          break;
        }
        if (aborted) {
          failed = { kind: "aborted" };
          break;
        }
        let outcome: AttemptResult;
        if (wasKilled) {
          outcome = {
            kind: "failed",
            error: err instanceof Error ? err.message : String(err),
            failureClass: "killed",
            exitCode: null,
          };
        } else if (err instanceof ProcessExitError) {
          outcome = processExitOutcome(err, err.message);
        } else if (err instanceof AcpError) {
          const mapped = acpFailure(err);
          outcome = {
            kind: "failed",
            error: err.message,
            failureClass: mapped.failureClass,
            exitCode: mapped.exitCode,
          };
        } else if (rejection instanceof ProcessExitError) {
          outcome = processExitOutcome(
            rejection,
            err instanceof Error ? err.message : String(err),
          );
        } else {
          outcome = {
            kind: "failed",
            error: err instanceof Error ? err.message : String(err),
            failureClass: rejection ? "process-error" : "protocol-error",
            exitCode: 1,
          };
        }
        if (
          isTransientFailure(outcome) &&
          transientRetries < MAX_TRANSIENT_RETRIES
        ) {
          transientRetries++;
          await sleep(retryDelayMs(transientRetries));
          failed = undefined;
          continue;
        }
        failed = outcome;
        break;
      } finally {
        if (quietTimer) clearTimeout(quietTimer);
        if (escalation) clearTimeout(escalation);
        activeTerminate = undefined;
      }
    }
    if (failed?.kind === "failed") {
      error = failed.error;
      failureClass = failed.failureClass;
      resultExitCode = failed.exitCode;
    } else if (failed?.kind === "stalled") {
      failureClass = "stalled";
      resultExitCode = null;
    } else if (failed?.kind === "timed-out" || failed?.kind === "aborted") {
      resultExitCode = null;
    }
  } finally {
    stopGlobal();
    request.signal?.removeEventListener("abort", onAbort);
    await fs
      .writeFile(acpPath, protocol.join("\n") + (protocol.length ? "\n" : ""))
      .catch(() => {});
    await fs
      .writeFile(
        transcriptPath,
        (transcriptParts.length ? `${transcriptParts.join("\n")}\n` : "") +
          allText,
      )
      .catch(() => {});
    const evidence = baseEvidence(
      request,
      "command-code-acp",
      "dont-ask",
      transcriptPath,
      acpPath,
    );
    evidence.sessionId = sessionId ?? null;
    evidence.stopReason = stopReason ?? null;
    evidence.exitCode = resultExitCode;
    evidence.signal = signal;
    evidence.timedOut = timedOut;
    evidence.aborted = aborted;
    evidence.reminded = reminded;
    evidence.stallCount = stallCount;
    evidence.error = error ?? null;
    evidence.failureClass = failureClass ?? null;
    evidence.usage = usage ?? null;
    evidence.sessionUsage = sessionUsage ?? null;
    evidence.costUsd = costUsd ?? null;
    evidence.costSource = costSource;
    evidence.contextUsed = contextUsed;
    evidence.contextSize = contextSize;
    evidence.durationMs = Math.round(performance.now() - started);
    await writeEvidence(evidencePath, evidence).catch(() => {});
    await closeStream(sessionLog);
    await closeStream(aggregateLog);
  }

  const result: WorkerResult = {
    exitCode: resultExitCode,
    signal,
    timedOut,
    aborted,
    text: allText,
    durationMs: performance.now() - started,
    reminded,
    stalls: stallCount,
    evidencePath,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(usage === undefined ? {} : { usage }),
    ...(sessionUsage === undefined ? {} : { sessionUsage }),
    ...(costUsd === undefined ? {} : { costUsd, costSource }),
    ...(stallBlock === undefined ? {} : { stallBlock }),
    ...(error === undefined ? {} : { error }),
    ...(failureClass === undefined ? {} : { failureClass }),
  };
  return result;
}

function acpFailure(err: AcpError): {
  failureClass: string;
  exitCode: number | null;
} {
  if (err.code === -32000) return { failureClass: "auth", exitCode: 3 };
  if (isObject(err.data) && err.data.kind === "usage_limit")
    return { failureClass: "usage-limit", exitCode: 5 };
  if (err.code === -32603) {
    const status =
      isObject(err.data) && typeof err.data.status === "number"
        ? err.data.status
        : undefined;
    return status !== undefined && status >= 500
      ? { failureClass: "api-server", exitCode: 7 }
      : { failureClass: "protocol-error", exitCode: 1 };
  }
  if (err.code === -32602)
    return { failureClass: "invalid-params", exitCode: 1 };
  return { failureClass: "protocol-error", exitCode: 1 };
}

async function runPrint(
  config: PatchmillConfig,
  repoRoot: string,
  request: WorkerRequest,
): Promise<WorkerResult> {
  for (let attempt = 1; ; attempt++) {
    const result = await runPrintOnce(config, repoRoot, request);
    if (!isTransientFailure(result) || attempt > MAX_TRANSIENT_RETRIES)
      return result;
    await sleep(retryDelayMs(attempt));
  }
}

async function runPrintOnce(
  config: PatchmillConfig,
  repoRoot: string,
  request: WorkerRequest,
): Promise<WorkerResult> {
  const started = performance.now();
  const promptText = await fs.readFile(request.promptPath, "utf8");
  await fs.mkdir(request.sessionDir, { recursive: true });
  const transcriptPath = join(request.sessionDir, "transcript.txt");
  const evidencePath = evidencePathFor(request.sessionDir);
  const graceMs = request.graceMs ?? DEFAULT_GRACE_MS;
  const maxTurns = maxTurnsFor(config, request.phase);
  const args = [
    "-p",
    "--output-format",
    "json",
    "--skip-onboarding",
    "--max-turns",
    String(maxTurns),
    ...(config.factory.policyMod !== null
      ? ["--mod", config.factory.policyMod]
      : []),
    ...skillArgs(config, request),
    ...(config.factory.localOnly ? ["--local-only"] : []),
  ];
  const child = spawn(config.factory.cmdBinary, args, {
    cwd: request.cwd,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv(config, repoRoot, request),
  });
  const sessionLog = createWriteStream(request.logPath, { flags: "w" });
  const aggregateLog = request.aggregateLogPath
    ? createWriteStream(request.aggregateLogPath, { flags: "a" })
    : undefined;
  const logChunk = (chunk: string) => {
    sessionLog.write(chunk);
    aggregateLog?.write(chunk);
    request.onOutput?.(chunk);
  };
  let finalText: string | undefined;
  let usage: TokenUsage | undefined;
  let sessionId: string | undefined;
  let stopReason: string | undefined;
  let resultError: string | undefined;
  let timedOut = false;
  let aborted = request.signal?.aborted ?? false;
  let killed = false;
  const events: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  let escalation: NodeJS.Timeout | undefined;
  const terminate = () => {
    if (killed) return;
    killed = true;
    try {
      child.stdin?.end();
    } catch {
      // The pipe is already closed.
    }
    try {
      if (child.pid) signalGroup(child.pid, "SIGTERM");
    } catch {
      // The process already ended.
    }
    escalation = setTimeout(() => {
      try {
        if (child.pid) signalGroup(child.pid, "SIGKILL");
      } catch {
        // The process already ended.
      }
    }, graceMs);
  };
  if (request.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, request.timeoutMs);
  }
  const onAbort = () => {
    aborted = true;
    terminate();
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => logChunk(chunk));
  child.stdin?.on("error", () => {});
  child.stdin?.write(promptText);
  child.stdin?.end();
  const rl = readline.createInterface({ input: child.stdout! });
  rl.on("line", (line) => {
    events.push(line);
    logChunk(line + "\n");
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(message)) return;
    if (message.type === "result") {
      if (typeof message.finalText === "string") finalText = message.finalText;
      const resultUsage = tokenUsage(message.usage);
      if (resultUsage) usage = resultUsage;
      if (typeof message.sessionId === "string") sessionId = message.sessionId;
      if (typeof message.stopReason === "string")
        stopReason = message.stopReason;
      if (typeof message.error === "string") resultError = message.error;
    }
  });
  let spawnError: string | undefined;
  const closeInfo = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("close", (code, sig) => resolve({ code, signal: sig }));
    child.once("error", (err) => {
      spawnError = err.message;
      resolve({ code: null, signal: null });
    });
  });
  if (timer) clearTimeout(timer);
  if (escalation) clearTimeout(escalation);
  request.signal?.removeEventListener("abort", onAbort);
  rl.close();
  const text = finalText ?? "";
  const exitCode = closeInfo.code;
  const failureClass =
    timedOut || aborted
      ? null
      : spawnError !== undefined
        ? "process-error"
        : exitCode !== null && exitCode !== 0
          ? (EXIT_CODE_FAILURES[exitCode] ?? "exit-error")
          : resultError
            ? "result-error"
            : null;
  const error = timedOut
    ? undefined
    : aborted
      ? undefined
      : spawnError !== undefined
        ? spawnError
        : exitCode !== null && exitCode !== 0
          ? `command code exited with code ${exitCode}`
          : resultError;
  try {
    await fs.writeFile(
      join(request.sessionDir, "acp.jsonl"),
      events.join("\n") + (events.length ? "\n" : ""),
    );
    await fs.writeFile(transcriptPath, text);
    const evidence = baseEvidence(
      request,
      "command-code-print",
      "print",
      transcriptPath,
      join(request.sessionDir, "acp.jsonl"),
    );
    evidence.sessionId = sessionId ?? null;
    evidence.stopReason = stopReason ?? null;
    evidence.exitCode = exitCode;
    evidence.signal = closeInfo.signal;
    evidence.timedOut = timedOut;
    evidence.aborted = aborted;
    evidence.reminded = false;
    evidence.stallCount = 0;
    evidence.error = error ?? null;
    evidence.failureClass = failureClass;
    evidence.usage = usage ?? null;
    evidence.sessionUsage = usage ?? null;
    evidence.costUsd = null;
    evidence.costSource = null;
    evidence.durationMs = Math.round(performance.now() - started);
    await writeEvidence(evidencePath, evidence);
  } finally {
    await closeStream(sessionLog);
    await closeStream(aggregateLog);
  }
  return {
    exitCode,
    signal: closeInfo.signal,
    timedOut,
    aborted,
    text,
    durationMs: performance.now() - started,
    reminded: false,
    stalls: 0,
    evidencePath,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(usage === undefined ? {} : { usage }),
    ...(error === undefined ? {} : { error }),
    ...(failureClass === null ? {} : { failureClass }),
  };
}
