import { loadConfig } from "../../../config/config.ts";
import { stateTrackingMode } from "../../../kernel/state-tracking-mode.ts";
import { runOneIssue, type RunOnceOptions } from "../../../kernel/run-once.ts";
import { runCommand, type CommandRunner } from "../../../process/command.ts";
import { DEFAULT_OUTPUT, type CliOutput } from "../../output.ts";
import { createRunOnceDeps } from "../run-once/deps.ts";

const HELP = `Usage: patchmill rework <issue> --note <text>
Re-run the current planning or implementation stage for an issue.
The note is appended to the run envelope as operator feedback.`;

type Options = {
  runner?: CommandRunner;
  output?: CliOutput;
  repoRoot?: string;
  runOneIssue?: typeof runOneIssue;
};

function parseArgs(args: string[]): { issue: number; note: string } {
  let issue: number | undefined;
  let note: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--note") {
      const value = args[++i];
      if (note !== undefined || value === undefined || value.trim() === "")
        throw new Error("Use --note with a non-empty feedback text.");
      note = value;
    } else if (issue === undefined && /^[1-9]\d*$/.test(arg ?? "")) {
      const number = Number(arg);
      if (!Number.isSafeInteger(number))
        throw new Error("Use an issue number that is a safe integer.");
      issue = number;
    } else if (/^-?\d+$|^--/.test(arg ?? "")) {
      throw new Error(`Unknown argument: ${arg}. Use --help for options.`);
    } else {
      throw new Error(`Unknown argument: ${arg}. Use --help for options.`);
    }
  }
  if (issue === undefined) throw new Error("Missing issue number.");
  if (note === undefined) throw new Error("Missing --note.");
  return { issue, note };
}

export async function main(
  args: string[] = process.argv.slice(2),
  options: Options = {},
): Promise<number> {
  const output = options.output ?? DEFAULT_OUTPUT;
  if (args.length === 1 && ["--help", "-h", "help"].includes(args[0]!)) {
    output.stdout(HELP);
    return 0;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  try {
    const parsed = parseArgs(args);
    const repoRoot = options.repoRoot ?? process.cwd();
    const config = await loadConfig(repoRoot);
    const gate = stateTrackingMode(config).runOnce;
    if (!gate.allowed) {
      output.stderr(gate.reason);
      return 1;
    }
    const runner = options.runner ?? runCommand;
    const deps = createRunOnceDeps({ config, repoRoot, runner, output });
    process.on("SIGINT", abort);
    process.on("SIGTERM", abort);
    const runOptions: RunOnceOptions = {
      issue: parsed.issue,
      reworkNote: parsed.note,
      signal: controller.signal,
    };
    const outcome = await (options.runOneIssue ?? runOneIssue)(
      config,
      deps,
      runOptions,
    );
    if (outcome.status === "refused") output.stderr(outcome.reason);
    if (outcome.status === "claimed-elsewhere")
      output.stderr(`Issue #${outcome.issue} was claimed elsewhere.`);
    return outcome.status === "refused" ||
      outcome.status === "claimed-elsewhere" ||
      "publicationErrors" in outcome
      ? 1
      : 0;
  } catch (error) {
    output.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}
