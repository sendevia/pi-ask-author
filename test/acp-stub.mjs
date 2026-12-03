import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const dirIdx = args.indexOf("--gemini-dir");
const agentIdx = args.indexOf("--agent");
const geminiDir = dirIdx >= 0 ? args[dirIdx + 1] : "";
const agentName = agentIdx >= 0 ? args[agentIdx + 1] : "";

let buf = "";
let sessionSeq = 0;
let cancelled = false;
const sessionState = new Map();

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) handle(JSON.parse(line));
    nl = buf.indexOf("\n");
  }
});

function handle(msg) {
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "acp-stub", version: "1.0.0" },
        agentCapabilities: { promptCapabilities: { embeddedContext: true } },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = `sess-${++sessionSeq}`;
    sessionState.set(sessionId, { model: "gemini-4-neon", thought: "high", mcpServers: msg.params?.mcpServers });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        configOptions: [
          {
            id: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
              { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            ],
          },
          {
            id: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const state = sessionState.get(msg.params?.sessionId);
    if (state) {
      if (msg.params.configId === "model") state.model = msg.params.value;
      if (msg.params.configId === "thought_level") state.thought = msg.params.value;
    }
    const noThought = state?.model === "gemini-pro-orchestrator-neon";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: noThought
          ? [{ id: "model", type: "select", currentValue: state.model, options: [{ value: state.model }] }]
          : [
              { id: "model", type: "select", currentValue: state?.model, options: [{ value: state?.model }] },
              {
                id: "thought_level",
                type: "select",
                currentValue: state?.thought,
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
      },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    cancelled = true;
    return;
  }

  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = msg.params?.sessionId;
    const promptBlocks = msg.params?.prompt ?? [];
    const textBlock = promptBlocks.find((b) => b.type === "text")?.text ?? "";
    const resourceBlock = promptBlocks.find((b) => b.type === "resource")?.resource?.text ?? "";

    // 模拟长耗时供取消用例中断
    if (textBlock.includes("__HANG_FOR_ABORT__")) {
      return;
    }

    // 验证隔离目录内容（空 MCP 配置与零工具 agent）
    const mcpConfig = JSON.parse(fs.readFileSync(path.join(geminiDir, "config", "mcp_config.json"), "utf8"));
    const agentBody = fs.readFileSync(path.join(geminiDir, "config", "agents", agentName, "agent.md"), "utf8");
    const state = sessionState.get(sessionId);

    // 顺便向客户端发送一条反向请求，验证客户端能立即拒绝而不阻塞
    send({ jsonrpc: "2.0", id: 9001, method: "session/request_permission", params: { sessionId } });

    const reply = JSON.stringify({
      questions: [
        {
          id: `gen_${sessionSeq}`,
          title: `来自 ${state.model}/${state.thought}`,
          description: `mcp=${Object.keys(mcpConfig.mcpServers).length};hasHistory=${resourceBlock.includes("雨夜")};scrubbed=${!agentBody.includes("running inside pi, a coding agent harness") && !agentBody.includes("- When asked about: extensions (docs/")}`,
          options: [{ label: "选项甲" }, { label: "选项乙" }],
        },
      ],
      options: [],
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(0, 20) } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(20) } },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: cancelled ? "cancelled" : "end_turn",
        usage: {
          inputTokens: 120,
          outputTokens: 45,
          cachedReadTokens: 10,
          cachedWriteTokens: 0,
          thoughtTokens: 15,
          totalTokens: 165,
        },
      },
    });
  }
}
