import type { PatchmillConfig } from "../config/config.ts";
import { createCommandCodeWorker } from "./command-code.ts";
import type { AgentWorker } from "./types.ts";

/**
 * The AgentWorker for a repo, or undefined when the repo uses the upstream Pi
 * runtime (factory.worker "pi").
 */
export function createAgentWorker(
  config: PatchmillConfig,
  repoRoot: string,
): AgentWorker | undefined {
  if (config.factory.worker !== "command-code") return undefined;
  return createCommandCodeWorker(config, repoRoot);
}
