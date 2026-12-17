import type { PhaseLaunch, PhaseLauncher, PhaseRun } from "../kernel/launch.ts";
import { parseAgentResult } from "../kernel/result.ts";
import type { AgentWorker } from "./types.ts";

/** The PhaseLauncher backed by an AgentWorker (Command Code) instead of Pi RPC. */
export function commandCodeLauncher(worker: AgentWorker): PhaseLauncher {
  return async (launch: PhaseLaunch): Promise<PhaseRun> => {
    const result = await worker.run({
      phase: launch.phase,
      cwd: launch.worktree,
      skillPath: launch.skillPath,
      promptPath: launch.promptPath,
      sessionDir: launch.sessionDir,
      logPath: launch.logPath,
      aggregateLogPath: launch.aggregateLogPath,
      ...(launch.timeoutMs !== undefined
        ? { timeoutMs: launch.timeoutMs }
        : {}),
      ...(launch.signal ? { signal: launch.signal } : {}),
    });
    return {
      result: parseAgentResult(result.text, { reminded: result.reminded }),
      session: {
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        aborted: result.aborted,
      },
      ...(result.stallBlock === undefined
        ? {}
        : { stallBlock: result.stallBlock }),
    };
  };
}
