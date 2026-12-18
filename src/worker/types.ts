import type { FactoryPhase } from "../config/config.ts";
import type { PiSession } from "../kernel/pi-supervisor.ts";

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type WorkerPhase = FactoryPhase;

export type WorkerRequest = {
  phase: WorkerPhase;
  cwd: string;
  skillPath?: string;
  promptPath: string;
  sessionDir: string;
  logPath: string;
  aggregateLogPath?: string;
  timeoutMs?: number;
  graceMs?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
  env?: Record<string, string | undefined>;
};

export type WorkerResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  text: string;
  durationMs: number;
  reminded: boolean;
  stalls: number;
  sessionId?: string;
  stopReason?: string;
  usage?: TokenUsage;
  sessionUsage?: TokenUsage;
  costUsd?: number | null;
  costSource?: "acp-usage-update" | null;
  stallBlock?: string;
  error?: string;
  evidencePath: string;
  /** The parsed protocol/exit failure class, for operators and tests. */
  failureClass?: string;
};

export interface AgentWorker {
  run(request: WorkerRequest): Promise<WorkerResult>;
}

/** Adapt a WorkerResult to the PiSession shape the kernel's print-mode paths read. */
export function workerPiSession(result: WorkerResult): PiSession {
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    stdout: result.text,
    durationMs: result.durationMs,
  };
}
