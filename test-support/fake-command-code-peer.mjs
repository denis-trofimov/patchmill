import fs from "node:fs";
import readline from "node:readline";

const argv = process.argv.slice(2);
const logFile = process.env.FAKE_CP_LOG;
const configFile = process.env.FAKE_CP_CONFIG;
const stateFile = process.env.FAKE_CP_STATE;
const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
const log = (entry) => fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
log({
  event: "start",
  argv,
  cwd: process.cwd(),
  home: process.env.HOME,
  phase: process.env.CMD_FACTORY_PHASE,
  worktree: process.env.CMD_FACTORY_WORKTREE,
  evidence: process.env.CMD_FACTORY_EVIDENCE_DIR,
  maxTurns: process.env.CMD_FACTORY_MAX_TURNS,
  skills: process.env.CMD_FACTORY_SKILLS,
  mod: process.env.CMD_FACTORY_MOD,
  pid: process.pid,
});

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}
function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state));
}

const block = (status, summary) =>
  `Done.\n\n\`\`\`json\n${JSON.stringify({ status, summary })}\n\`\`\``;

if (argv[0] === "-p") {
  let prompt = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    prompt += chunk;
  });
  process.stdin.on("end", () => {
    log({ event: "prompt", mode: "print", text: prompt });
    const state = readState();
    state.printCount = (state.printCount ?? 0) + 1;
    writeState(state);
    const exitCode = Array.isArray(config.exitCodes)
      ? (config.exitCodes[
          Math.min(state.printCount - 1, config.exitCodes.length - 1)
        ] ?? 0)
      : (config.exitCode ?? 0);
    const usage = config.usage ?? { inputTokens: 11, outputTokens: 7 };
    const text =
      config.assistantText ?? block(config.status ?? "done", "print ok");
    process.stdout.write(
      `${JSON.stringify({ type: "event", event: { type: "text_delta", delta: "working" } })}\n`,
    );
    process.stdout.write(
      `${JSON.stringify({
        type: "result",
        subtype: exitCode ? "error" : "success",
        usage,
        durationMs: 12,
        finalText: text,
        sessionId: config.sessionId ?? "print-session",
        ...(config.resultError ? { error: config.resultError } : {}),
      })}\n`,
      () => process.exit(exitCode),
    );
  });
} else {
  acpMode();
}

function acpMode() {
  const pendingServer = new Map();
  let nextServerId = 9000;
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const sendRequest = (method, params) =>
    new Promise((resolve) => {
      const id = ++nextServerId;
      pendingServer.set(id, resolve);
      send({ jsonrpc: "2.0", id, method, params });
    });
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("close", () => process.exit(0));
  let state = readState();
  state.promptCount ??= 0;
  rl.on("line", async (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    log({ event: "recv", msg: message });
    if (message.id !== undefined && pendingServer.has(message.id)) {
      pendingServer.get(message.id)(message);
      pendingServer.delete(message.id);
      return;
    }
    if (message.method === undefined) return;
    const id = message.id;
    const reply = (result) => send({ jsonrpc: "2.0", id, result });
    const failure = (code, text) =>
      send({ jsonrpc: "2.0", id, error: { code, message: text } });
    switch (message.method) {
      case "initialize":
        if (config.badHandshake) {
          reply({
            protocolVersion: 1,
            agentCapabilities: {},
            authMethods: [],
            agentInfo: { name: "Command Code", version: "test" },
          });
          break;
        }
        reply({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              audio: false,
              image: true,
              embeddedContext: true,
            },
            sessionCapabilities: { list: {}, resume: {}, close: {} },
          },
          authMethods: [{ id: "command-code-cli", name: "CLI" }],
          agentInfo: { name: "Command Code", version: "test" },
        });
        break;
      case "session/new":
        reply({
          sessionId: config.sessionId ?? "acp-session-1",
          modes: { currentModeId: "default", availableModes: [] },
          configOptions: [],
        });
        break;
      case "session/resume":
        if (config.resumeFails) failure(-32602, "Unknown session");
        else
          reply({
            sessionId: message.params?.sessionId,
            modes: { currentModeId: "default", availableModes: [] },
            configOptions: [],
          });
        break;
      case "session/set_mode":
        reply({});
        break;
      case "session/set_config_option":
        reply({ configOptions: [] });
        break;
      case "session/close":
        reply({});
        break;
      case "session/prompt": {
        state.promptCount++;
        writeState(state);
        if (config.scenario === "hang") return;
        if (config.scenario === "exit-once" && state.promptCount === 1)
          process.exit(config.exitCode ?? 7);
        if (config.scenario === "internal-once" && state.promptCount === 1) {
          send({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: "internal server error",
              data:
                config.internalStatus === undefined
                  ? {}
                  : { status: config.internalStatus },
            },
          });
          break;
        }
        if (config.scenario === "stall-once" && state.promptCount === 1) return;
        if (config.scenario === "reminder" && state.promptCount === 1) {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: message.params.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "I forgot the block." },
              },
            },
          });
          reply({ stopReason: "end_turn" });
          break;
        }
        if (config.emitPermission) {
          const answer = await sendRequest("session/request_permission", {
            sessionId: message.params.sessionId,
            toolCall: {
              toolCallId: "t1",
              title: "Shell: npm test",
              kind: "execute",
              status: "pending",
              rawInput: {},
            },
            options: [
              {
                optionId: "allow_once",
                name: "Allow once",
                kind: "allow_once",
              },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          });
          log({ event: "permission-answer", answer });
        }
        const text =
          config.assistantText ??
          block(config.status ?? "done", config.summary ?? "ok");
        for (const update of [
          {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Shell: npm test",
            status: "pending",
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-1",
            status: "completed",
            content: [
              {
                type: "content",
                content: { type: "text", text: "ok" },
              },
            ],
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        ])
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: message.params.sessionId,
              update,
            },
          });
        if (config.emitCost !== false)
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: message.params.sessionId,
              update: {
                sessionUpdate: "usage_update",
                used: 100,
                size: 1000,
                cost: { amount: config.cost ?? 0.0123, currency: "USD" },
              },
            },
          });
        reply({
          stopReason: "end_turn",
          usage: config.usage ?? {
            totalTokens: 30,
            inputTokens: 20,
            outputTokens: 10,
            cachedReadTokens: 5,
            cachedWriteTokens: 0,
          },
          _meta: {
            sessionUsage: config.sessionUsage ?? {
              totalTokens: 60,
              inputTokens: 40,
              outputTokens: 20,
              cachedReadTokens: 7,
              cachedWriteTokens: 0,
            },
          },
        });
        break;
      }
      default:
        if (id !== undefined) failure(-32601, "Method not found");
    }
  });
}
