import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HostProviderId } from "../host/types.ts";

export const CONFIG_FILE = "patchmill.config.json";
export type LabelsConfig = {
  ready: string;
  inProgress: string;
  needsInfo: string;
  done: string;
  unsuitable: string;
  /** The opt-in label for a spec explainer at Planning. Not a status. */
  specExplainer: string;
};
export type PatchmillConfig = {
  cleanupHook?: string;
  /** A Bash script that Patchmill runs once in each new issue worktree. */
  setupHook?: string;
  host: { provider: HostProviderId; login: string; trustedAuthors: string[] };
  labels: LabelsConfig;
  paths: {
    specsDir: string;
    plansDir: string;
    worktreeDir: string;
    runsDir: string;
  };
  git: { baseBranch: string | null };
  skills: {
    triage: string;
    planning: string;
    implementation: string;
    retro: string;
    /** The Selection skill that ranks eligible issues, or null for oldest first. */
    selection: string | null;
  };
  pi: {
    agentDir: string;
    /** The Session cap in minutes, or null for no cap. */
    timeoutMinutes: number | null;
    /** Default timeout of an agent `bash` call. 0 turns it off. */
    commandTimeoutMinutes: number;
    /** Longest timeout of an agent `bash` call. 0 turns it off. */
    maxCommandTimeoutMinutes: number;
    /** Quiet time before a Stall stop in an unattended planning or implementation session. 0 turns it off. */
    stallStopMinutes: number;
    /** The Stall that ends the Run attempt. 0 turns the count off. */
    maxStalls: number;
  };
  workflow: {
    stateTracking: "labels" | "local" | "control-plane";
    specApproval: { required: boolean };
    planApproval: { required: boolean };
  };
  /** Opt-in draft pull requests for unattended runs and the first dialog option. */
  draftPullRequests: { planning: boolean; implementation: boolean };
  retro: { unattended: RetroMode };
  run: RunConfig;
  /** Where clients reach the Control plane. Only for control-plane mode. */
  controlPlane: { url: string | null };
  /** The agent worker seam. The "pi" default keeps upstream behavior. */
  factory: FactoryConfig;
};
/** Whether an unattended Run attempt runs a Retro at an Issue run end. */
export type FactoryWorker = "pi" | "command-code";
export type FactoryTransport = "acp" | "print";
export type FactoryModelSetting = {
  model: string | null;
  effort: string | null;
};
export type FactoryPhase =
  | "triage"
  | "selection"
  | "planning"
  | "implementation"
  | "retro";
export type FactoryModelsConfig = {
  default: FactoryModelSetting;
  triage: FactoryModelSetting;
  selection: FactoryModelSetting;
  planning: FactoryModelSetting;
  implementation: FactoryModelSetting;
  retro: FactoryModelSetting;
  reviewer: FactoryModelSetting;
};
export type FactoryMaxTurnsConfig = {
  default: number;
  triage: number;
  selection: number;
  planning: number;
  implementation: number;
  retro: number;
};
export type FactoryConfig = {
  /** The agent worker. "pi" keeps the upstream bundled Pi runtime. */
  worker: FactoryWorker;
  /** The Command Code transport: ACP (default) or print fallback. */
  transport: FactoryTransport;
  cmdBinary: string;
  /** The shared skill pack directory passed to `cmd acp --skill`. */
  skillsRoot: string | null;
  /** The companion policy mod passed to `cmd acp --mod`. */
  policyMod: string | null;
  maxTurns: FactoryMaxTurnsConfig;
  models: FactoryModelsConfig;
  validation: string[];
  trustProjectConfig: boolean;
  localOnly: boolean;
};
export type RetroMode = "off" | "findings-only" | "file-issues";
export const RETRO_MODES: readonly RetroMode[] = [
  "off",
  "findings-only",
  "file-issues",
];
export type BackoffSettings = { initialSeconds: number; maxSeconds: number };
export type RunConfig = {
  triageIntervalMinutes: number;
  /** Minimum minutes between two Conflict resolutions of one pull request. */
  conflictRetryMinutes: number;
  idleBackoff: BackoffSettings;
  errorBackoff: BackoffSettings;
};
export const DEFAULT_CONFIG: PatchmillConfig = {
  host: { provider: "github-gh", login: "", trustedAuthors: [] },
  labels: {
    ready: "agent-ready",
    inProgress: "in-progress",
    needsInfo: "needs-info",
    done: "agent-done",
    unsuitable: "agent-unsuitable",
    specExplainer: "spec-explainer",
  },
  paths: {
    specsDir: "docs/specs",
    plansDir: "docs/plans",
    worktreeDir: ".worktrees",
    runsDir: ".patchmill/runs",
  },
  git: { baseBranch: null },
  skills: {
    triage: ".patchmill/skills/patchmill-issue-triage",
    planning: ".patchmill/skills/patchmill-planning",
    implementation: ".patchmill/skills/patchmill-implementation",
    retro: ".patchmill/skills/patchmill-retro",
    selection: null,
  },
  pi: {
    agentDir: ".patchmill/pi-agent",
    timeoutMinutes: null,
    commandTimeoutMinutes: 20,
    maxCommandTimeoutMinutes: 25,
    stallStopMinutes: 10,
    maxStalls: 3,
  },
  workflow: {
    stateTracking: "labels",
    specApproval: { required: false },
    planApproval: { required: false },
  },
  draftPullRequests: { planning: false, implementation: false },
  retro: { unattended: "off" },
  run: {
    triageIntervalMinutes: 5,
    conflictRetryMinutes: 30,
    idleBackoff: { initialSeconds: 60, maxSeconds: 900 },
    errorBackoff: { initialSeconds: 30, maxSeconds: 1800 },
  },
  controlPlane: { url: null },
  factory: {
    worker: "pi",
    transport: "acp",
    cmdBinary: "cmd",
    skillsRoot: null,
    policyMod: null,
    maxTurns: {
      default: 100,
      triage: 40,
      selection: 40,
      planning: 100,
      implementation: 100,
      retro: 40,
    },
    models: {
      default: { model: null, effort: null },
      triage: { model: null, effort: "low" },
      selection: { model: null, effort: "low" },
      planning: { model: null, effort: "high" },
      implementation: { model: null, effort: "high" },
      retro: { model: null, effort: "low" },
      reviewer: { model: null, effort: "high" },
    },
    validation: [],
    trustProjectConfig: false,
    localOnly: false,
  },
};
export class ConfigError extends Error {}

type Kind =
  | "string"
  | "number"
  | "boolean"
  | "string[]"
  | "string|null"
  | "number|null";
const schema: { path: string; kind: Kind }[] = [
  { path: "cleanupHook", kind: "string" },
  { path: "setupHook", kind: "string" },
  { path: "host.provider", kind: "string" },
  { path: "host.login", kind: "string" },
  { path: "host.trustedAuthors", kind: "string[]" },
  { path: "labels.ready", kind: "string" },
  { path: "labels.inProgress", kind: "string" },
  { path: "labels.needsInfo", kind: "string" },
  { path: "labels.done", kind: "string" },
  { path: "labels.unsuitable", kind: "string" },
  { path: "labels.specExplainer", kind: "string" },
  { path: "paths.specsDir", kind: "string" },
  { path: "paths.plansDir", kind: "string" },
  { path: "paths.worktreeDir", kind: "string" },
  { path: "paths.runsDir", kind: "string" },
  { path: "git.baseBranch", kind: "string|null" },
  { path: "skills.triage", kind: "string" },
  { path: "skills.planning", kind: "string" },
  { path: "skills.implementation", kind: "string" },
  { path: "skills.retro", kind: "string" },
  { path: "skills.selection", kind: "string|null" },
  { path: "pi.agentDir", kind: "string" },
  { path: "pi.timeoutMinutes", kind: "number|null" },
  { path: "pi.commandTimeoutMinutes", kind: "number" },
  { path: "pi.maxCommandTimeoutMinutes", kind: "number" },
  { path: "pi.stallStopMinutes", kind: "number" },
  { path: "pi.maxStalls", kind: "number" },
  { path: "workflow.stateTracking", kind: "string" },
  { path: "workflow.specApproval.required", kind: "boolean" },
  { path: "workflow.planApproval.required", kind: "boolean" },
  { path: "draftPullRequests.planning", kind: "boolean" },
  { path: "draftPullRequests.implementation", kind: "boolean" },
  { path: "retro.unattended", kind: "string" },
  { path: "run.triageIntervalMinutes", kind: "number" },
  { path: "run.conflictRetryMinutes", kind: "number" },
  { path: "run.idleBackoff.initialSeconds", kind: "number" },
  { path: "run.idleBackoff.maxSeconds", kind: "number" },
  { path: "run.errorBackoff.initialSeconds", kind: "number" },
  { path: "run.errorBackoff.maxSeconds", kind: "number" },
  { path: "controlPlane.url", kind: "string|null" },
  { path: "factory.worker", kind: "string" },
  { path: "factory.transport", kind: "string" },
  { path: "factory.cmdBinary", kind: "string" },
  { path: "factory.skillsRoot", kind: "string|null" },
  { path: "factory.policyMod", kind: "string|null" },
  { path: "factory.validation", kind: "string[]" },
  { path: "factory.trustProjectConfig", kind: "boolean" },
  { path: "factory.localOnly", kind: "boolean" },
  { path: "factory.maxTurns.default", kind: "number" },
  { path: "factory.maxTurns.triage", kind: "number" },
  { path: "factory.maxTurns.selection", kind: "number" },
  { path: "factory.maxTurns.planning", kind: "number" },
  { path: "factory.maxTurns.implementation", kind: "number" },
  { path: "factory.maxTurns.retro", kind: "number" },
  { path: "factory.models.default.model", kind: "string|null" },
  { path: "factory.models.default.effort", kind: "string|null" },
  { path: "factory.models.triage.model", kind: "string|null" },
  { path: "factory.models.triage.effort", kind: "string|null" },
  { path: "factory.models.selection.model", kind: "string|null" },
  { path: "factory.models.selection.effort", kind: "string|null" },
  { path: "factory.models.planning.model", kind: "string|null" },
  { path: "factory.models.planning.effort", kind: "string|null" },
  { path: "factory.models.implementation.model", kind: "string|null" },
  { path: "factory.models.implementation.effort", kind: "string|null" },
  { path: "factory.models.retro.model", kind: "string|null" },
  { path: "factory.models.retro.effort", kind: "string|null" },
  { path: "factory.models.reviewer.model", kind: "string|null" },
  { path: "factory.models.reviewer.effort", kind: "string|null" },
];

const MAX_WAIT_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

function checkRun(run: RunConfig) {
  const positive = (path: string, value: number) => {
    if (!Number.isFinite(value) || value <= 0)
      throw new ConfigError(`Invalid value for run.${path}: use a number > 0`);
  };
  positive("triageIntervalMinutes", run.triageIntervalMinutes);
  positive("conflictRetryMinutes", run.conflictRetryMinutes);
  for (const key of ["idleBackoff", "errorBackoff"] as const) {
    positive(`${key}.initialSeconds`, run[key].initialSeconds);
    positive(`${key}.maxSeconds`, run[key].maxSeconds);
    // Node runs a longer timer after 1 ms, which would make backoff a tight loop.
    if (run[key].maxSeconds > MAX_WAIT_SECONDS)
      throw new ConfigError(
        `Invalid value for run.${key}.maxSeconds: use at most ${MAX_WAIT_SECONDS}`,
      );
    if (run[key].maxSeconds < run[key].initialSeconds)
      throw new ConfigError(
        `Invalid value for run.${key}.maxSeconds: it must be at least run.${key}.initialSeconds`,
      );
  }
}

/** Pi rejects a `bash` timeout above 2^31 - 1 ms. */
const MAX_COMMAND_TIMEOUT_MINUTES = 35791;

function checkPi(pi: PatchmillConfig["pi"]) {
  if (
    pi.timeoutMinutes !== null &&
    (!Number.isFinite(pi.timeoutMinutes) ||
      pi.timeoutMinutes <= 0 ||
      pi.timeoutMinutes > MAX_COMMAND_TIMEOUT_MINUTES)
  )
    throw new ConfigError(
      `Invalid value for pi.timeoutMinutes: use null for no cap, or a number greater than 0 and at most ${MAX_COMMAND_TIMEOUT_MINUTES}`,
    );
  if (
    !Number.isFinite(pi.stallStopMinutes) ||
    pi.stallStopMinutes < 0 ||
    pi.stallStopMinutes > MAX_COMMAND_TIMEOUT_MINUTES
  )
    throw new ConfigError(
      `Invalid value for pi.stallStopMinutes: use a number from 0 to ${MAX_COMMAND_TIMEOUT_MINUTES}`,
    );
  if (!Number.isInteger(pi.maxStalls) || pi.maxStalls < 0 || pi.maxStalls > 100)
    throw new ConfigError(
      "Invalid value for pi.maxStalls: use a whole number from 0 to 100",
    );
  for (const key of [
    "commandTimeoutMinutes",
    "maxCommandTimeoutMinutes",
  ] as const) {
    const value = pi[key];
    if (
      !Number.isFinite(value) ||
      value < 0 ||
      value > MAX_COMMAND_TIMEOUT_MINUTES
    )
      throw new ConfigError(
        `Invalid value for pi.${key}: use a number from 0 to ${MAX_COMMAND_TIMEOUT_MINUTES}`,
      );
  }
  if (
    pi.commandTimeoutMinutes > 0 &&
    pi.maxCommandTimeoutMinutes > 0 &&
    pi.commandTimeoutMinutes > pi.maxCommandTimeoutMinutes
  )
    throw new ConfigError(
      "Invalid value for pi.commandTimeoutMinutes: it must be at most pi.maxCommandTimeoutMinutes, or set one of them to 0",
    );
}

/**
 * Checks a Control plane URL: http or https, without user information, query,
 * or fragment. Returns the URL as given.
 */
export function checkControlPlaneUrl(value: string, source: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(
      `Invalid value for ${source}: use an http or https URL`,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new ConfigError(
      `Invalid value for ${source}: use an http or https URL`,
    );
  if (url.username || url.password || url.search || url.hash)
    throw new ConfigError(
      `Invalid value for ${source}: use a URL without user information, query, or fragment`,
    );
  return value;
}

function checkControlPlane(config: PatchmillConfig) {
  const { url } = config.controlPlane;
  if (url === null) return;
  if (config.workflow.stateTracking !== "control-plane")
    throw new ConfigError(
      'Invalid key controlPlane.url: use it only with workflow.stateTracking "control-plane"',
    );
  checkControlPlaneUrl(url, "controlPlane.url");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matches(value: unknown, kind: Kind): boolean {
  if (kind === "string[]") {
    return (
      Array.isArray(value) && value.every((item) => typeof item === "string")
    );
  }
  if (kind === "string|null")
    return value === null || typeof value === "string";
  if (kind === "number|null")
    return value === null || typeof value === "number";
  return typeof value === kind;
}

function checkFactory(factory: FactoryConfig) {
  if (factory.worker !== "pi" && factory.worker !== "command-code")
    throw new ConfigError(
      'Invalid value for factory.worker: use "pi" or "command-code"',
    );
  if (factory.transport !== "acp" && factory.transport !== "print")
    throw new ConfigError(
      'Invalid value for factory.transport: use "acp" or "print"',
    );
  if (factory.cmdBinary.trim() === "")
    throw new ConfigError(
      "Invalid value for factory.cmdBinary: use a non-empty command name or path",
    );
  for (const key of ["skillsRoot", "policyMod"] as const) {
    const value = factory[key];
    if (value !== null && value.trim() === "")
      throw new ConfigError(
        `Invalid value for factory.${key}: use a path, or null to omit it`,
      );
  }
  if (factory.validation.some((command) => command.trim() === ""))
    throw new ConfigError(
      "Invalid value for factory.validation: every command must be non-empty",
    );
  for (const [phase, turns] of Object.entries(factory.maxTurns)) {
    if (!Number.isInteger(turns) || turns < 1 || turns > 10000)
      throw new ConfigError(
        `Invalid value for factory.maxTurns.${phase}: use a whole number from 1 to 10000`,
      );
  }
  for (const [phase, setting] of Object.entries(factory.models)) {
    for (const key of ["model", "effort"] as const) {
      const value = setting[key];
      if (value !== null && value.trim() === "")
        throw new ConfigError(
          `Invalid value for factory.models.${phase}.${key}: use a non-empty string, or null`,
        );
    }
  }
}

export function parseConfig(raw: unknown): PatchmillConfig {
  if (!isObject(raw)) throw new ConfigError("Config must be an object");
  const config = structuredClone(DEFAULT_CONFIG);
  function walk(
    input: Record<string, unknown>,
    target: Record<string, unknown>,
    prefix: string,
  ) {
    for (const [key, value] of Object.entries(input)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (key.includes("."))
        throw new ConfigError(`Unknown config key: ${path}`);
      // Accept retired generated settings on upgrade, without retaining or using them.
      if (
        /^labels\.(blocked|specReview|specApproved|planReview|planApproved)$/.test(
          path,
        )
      ) {
        if (typeof value !== "string")
          throw new ConfigError(`Invalid type for ${path}`);
        continue;
      }
      const leaf = schema.find((entry) => entry.path === path);
      if (leaf) {
        if (!matches(value, leaf.kind))
          throw new ConfigError(`Invalid type for ${path}`);
        if (
          path === "host.provider" &&
          value !== "github-gh" &&
          value !== "forgejo-tea"
        ) {
          throw new ConfigError(`Invalid value for ${path}`);
        }
        if (path === "setupHook" && (value as string).trim() === "") {
          throw new ConfigError(
            `Invalid value for ${path}: use a script path, or omit it`,
          );
        }
        if (
          path === "workflow.stateTracking" &&
          value !== "labels" &&
          value !== "local" &&
          value !== "control-plane"
        ) {
          throw new ConfigError(`Invalid value for ${path}`);
        }
        if (
          path === "retro.unattended" &&
          !RETRO_MODES.includes(value as RetroMode)
        ) {
          throw new ConfigError(
            `Invalid value for ${path}: use ${RETRO_MODES.join(", ")}`,
          );
        }
        target[key] = structuredClone(value);
      } else if (schema.some((entry) => entry.path.startsWith(`${path}.`))) {
        if (!isObject(value))
          throw new ConfigError(`Expected object for ${path}`);
        walk(value, target[key] as Record<string, unknown>, path);
      } else {
        throw new ConfigError(`Unknown config key: ${path}`);
      }
    }
  }
  walk(raw, config, "");
  checkRun(config.run);
  checkControlPlane(config);
  checkPi(config.pi);
  checkFactory(config.factory);
  // Every label key, not only statuses: a status must never share the opt-in
  // label. The key order sets which pair the message names.
  const keys = Object.keys(DEFAULT_CONFIG.labels) as (keyof LabelsConfig)[];
  for (const [index, first] of keys.entries()) {
    for (const second of keys.slice(index + 1)) {
      if (
        config.labels[first].toLowerCase() ===
        config.labels[second].toLowerCase()
      ) {
        throw new ConfigError(
          `Workflow labels must be distinct: labels.${first} and labels.${second} are both "${config.labels[first]}".`,
        );
      }
    }
  }
  return config;
}

function readConfigError(file: string, error: unknown): ConfigError {
  if ((error as NodeJS.ErrnoException).code === "ENOENT")
    return new ConfigError(`Missing ${file}; run patchmill init`);
  return new ConfigError(`Cannot read ${file}: ${String(error)}`);
}

function parseConfigText(file: string, text: string): PatchmillConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError(`Invalid JSON in ${file}`);
  }
  if (!isObject(raw)) throw new ConfigError(`Expected an object in ${file}`);
  return parseConfig(raw);
}

export async function loadConfig(repoRoot: string): Promise<PatchmillConfig> {
  const file = join(repoRoot, CONFIG_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw readConfigError(file, error);
  }
  return parseConfigText(file, text);
}

/** `loadConfig` without awaiting, for start-up paths that must not yield. */
export function loadConfigSync(repoRoot: string): PatchmillConfig {
  const file = join(repoRoot, CONFIG_FILE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw readConfigError(file, error);
  }
  return parseConfigText(file, text);
}

export function trustedAuthors(config: PatchmillConfig, login = ""): string[] {
  const identities = [login];
  if (config.host.provider === "github-gh") identities.push(config.host.login);
  return [
    ...new Set([...identities.filter(Boolean), ...config.host.trustedAuthors]),
  ];
}
