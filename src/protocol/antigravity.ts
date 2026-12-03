/**
 * @file protocol/antigravity.ts
 * @description Antigravity ACP 独立推演通道：隔离 MCP 与工具集的按需子进程驱动
 *
 * - 当主对话运行在 `pi-antigravity-bridge`（`api === "agy-bridge"`）之上时，主 turn 持有 bridge 的串行驱动锁并挂起等待 `ask_author` 返回
 * - 推演经独立的 `agy acp --gemini-dir <isolatedHome> --agent <name>` 进程执行，避免主对话队列阻塞与在途工具结果串扰
 * - 隔离目录配置空 `mcpServers` 与零工具 agent，推演过程无法触达工作区文件、终端命令或 `pi-bridge` MCP 服务器
 * - 单次 `ask_author` 调用期内复用同一 `agy acp` 进程，每次推演创建独立会话并在结束后关闭；退出时终止进程组并清理隔离目录
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { TEXTS } from "../core/texts.js";

/** `pi-antigravity-bridge` 注册模型使用的唯一协议标识 */
export const ANTIGRAVITY_BRIDGE_API = "agy-bridge";

/** 隔离目录前缀（携带宿主进程号，便于后续清理遗留目录） */
const STAGED_HOME_PREFIX = "ask-author-acp-";

/** 临时零工具 agent 名称 */
const EXPANSION_AGENT_NAME = "ask-author-expansion";

/** 会话初始化与配置 RPC 超时毫秒数 */
const ACP_CONTROL_TIMEOUT_MS = 20_000;

/** 推演单次生成超时毫秒数 */
const ACP_PROMPT_TIMEOUT_MS = 180_000;

/** 子进程标准错误滚动缓存字节上限 */
const STDERR_TAIL_LIMIT = 8_192;

/** 单条历史工具输出字符上限 */
const MAX_TOOL_RESULT_CHARS = 4_000;

/** 序列化会话历史的字符总量上限 */
const MAX_HISTORY_CHARS = 120_000;

/** Pi 默认系统提示词中会触发 Antigravity 429 限制的开篇片段 */
const PI_OPENING_PHRASE = "running inside pi, a coding agent harness";

/** 替换后的等价表述 */
const PI_OPENING_SAFE = "running inside the pi coding agent harness";

/** Pi 默认系统提示词中会触发 Antigravity 429 限制的文档索引行前缀 */
const PI_DOCS_LINE_PREFIX = "- When asked about: extensions (docs/";

/** 推演用量结构（与宿主 `AgentToolResult.usage` 一致） */
export type ExpansionUsage = NonNullable<AgentToolResult<unknown>["usage"]>;

/** 可识别的模型描述子集 */
export interface BridgeModelLike {
  readonly id: string;
  readonly name?: string;
  readonly api?: string;
  readonly provider?: string;
}

/** 序列化历史所需的最小消息形状 */
export interface HistoryMessageLike {
  readonly role: string;
  readonly content: unknown;
  readonly toolName?: string;
  readonly isError?: boolean;
}

/** ACP 推演客户端构造选项 */
export interface AgyAcpClientOptions {
  /** 工作目录 */
  readonly cwd: string;
  /** 当前会话模型 */
  readonly model: BridgeModelLike;
  /** 当前会话思考等级 */
  readonly thinkingLevel?: string;
  /** 拼接后的完整系统提示词（主对话系统提示词与推演协议） */
  readonly systemPrompt: string;
  /** `agy` 可执行文件路径（缺省读取 `AGY_BIN` 或 `"agy"`） */
  readonly binary?: string;
  /** 覆盖 `agy` 子命令参数（缺省为 `["acp"]`） */
  readonly binaryArgs?: readonly string[];
  /** 用户全局 `.gemini` 目录（缺省为 `~/.gemini`） */
  readonly geminiHome?: string;
  /** 隔离目录存放根目录（缺省为 `~/.pi/agent/pi-ask-author/acp-homes`） */
  readonly stagingRoot?: string;
  /** 单次控制指令超时毫秒数 */
  readonly controlTimeoutMs?: number;
  /** 单次推演生成超时毫秒数 */
  readonly promptTimeoutMs?: number;
}

/** 单次 ACP 推演请求载荷 */
export interface AgyAcpPromptInput {
  /** 已序列化的会话历史正文（空字符串时省略上下文块） */
  readonly historyText: string;
  /** 推演用户消息正文 */
  readonly userMessage: string;
  /** 取消信号 */
  readonly signal: AbortSignal;
}

/** 单次 ACP 推演返回结果 */
export interface AgyAcpPromptResult {
  /** 模型输出的完整文本 */
  readonly text: string;
  /** 服务端上报的用量统计 */
  readonly usage?: ExpansionUsage;
}

/** ACP `configOptions` 条目最小结构 */
interface AcpConfigOption {
  readonly id?: unknown;
  readonly currentValue?: unknown;
  readonly options?: readonly { readonly value?: unknown; readonly name?: unknown }[];
}

/** 未决 JSON-RPC 请求槽位 */
interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

/**
 * 判定当前模型是否由 `pi-antigravity-bridge` 提供
 * @param model - 会话当前模型
 * @returns 协议标识为 `agy-bridge` 时返回 true
 */
export function isAntigravityBridgeModel(model: { readonly api?: string } | undefined): boolean {
  return model?.api === ANTIGRAVITY_BRIDGE_API;
}

/**
 * 清洗 Pi 默认系统提示词中会触发 Antigravity 429 限制的两处片段
 * @param systemPrompt - 原始系统提示词
 * @returns 保留项目规则与推演协议、替换受限片段后的正文
 */
export function scrubSystemPromptForAntigravity(systemPrompt: string): string {
  const kept = systemPrompt
    .split("\n")
    .filter((line) => !line.startsWith(PI_DOCS_LINE_PREFIX))
    .join("\n");
  return kept.replaceAll(PI_OPENING_PHRASE, PI_OPENING_SAFE);
}

/**
 * 裁剪超长文本并保留首尾关键内容
 * @param text - 原始文本
 * @param limit - 字符上限
 * @returns 未超限时返回原文，超限时返回保留首尾与省略标记的文本
 */
function clipText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.65);
  const tail = Math.max(0, limit - head - 32);
  return `${text.slice(0, head)}\n...[truncated ${text.length - head - tail} chars]...\n${text.slice(text.length - tail)}`;
}

/**
 * 提取单条消息中的纯文本片段（跳过思考块与图片字节）
 * @param content - 消息内容字段
 * @returns 拼接后的文本片段
 */
function extractContentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const block = part as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === "toolCall" && typeof block.name === "string") {
      let argPreview = "";
      try {
        const serialized = JSON.stringify(block.arguments ?? {});
        argPreview = serialized.length > 240 ? `${serialized.slice(0, 240)}...` : serialized;
      } catch {
        argPreview = "{}";
      }
      parts.push(`[ToolCall ${block.name}: ${argPreview}]`);
    }
  }
  return parts.join("\n").trim();
}

/**
 * 将会话投影消息序列化为面向 ACP 上下文块的纯文本记录
 * 超出总量预算时优先保留最新的对话消息
 * @param messages - 经 `convertToLlm` 转换后的会话历史消息
 * @param maxChars - 字符总量上限（缺省 {@link MAX_HISTORY_CHARS}）
 * @returns 格式化后的会话历史文本；无可保留文本时返回空字符串
 */
export function formatSessionHistoryForAntigravity(
  messages: readonly HistoryMessageLike[],
  maxChars: number = MAX_HISTORY_CHARS,
): string {
  const entries: string[] = [];
  for (const message of messages) {
    const raw = extractContentText(message.content);
    if (!raw) continue;
    if (message.role === "user") {
      entries.push(`[User]\n${raw}`);
    } else if (message.role === "assistant") {
      entries.push(`[Assistant]\n${raw}`);
    } else if (message.role === "toolResult") {
      const label = message.toolName ? `ToolResult:${message.toolName}` : "ToolResult";
      const suffix = message.isError ? " (error)" : "";
      entries.push(`[${label}${suffix}]\n${clipText(raw, MAX_TOOL_RESULT_CHARS)}`);
    }
  }
  if (entries.length === 0) return "";

  const kept: string[] = [];
  let used = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const cost = entry.length + (kept.length > 0 ? 2 : 0);
    if (used + cost > maxChars) {
      if (kept.length === 0) kept.push(clipText(entry, maxChars));
      break;
    }
    kept.unshift(entry);
    used += cost;
  }
  return kept.join("\n\n");
}

/** 判定给定进程号是否存活 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 默认隔离目录根目录 */
function defaultStagingRoot(): string {
  return path.join(os.homedir(), ".pi", "agent", "pi-ask-author", "acp-homes");
}

/**
 * 清扫遗留在隔离根目录中的已退出进程目录
 * @param root - 隔离根目录
 */
export function sweepStaleAcpHomes(root: string = defaultStagingRoot()): void {
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^ask-author-acp-(\d+)-/.exec(name);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    if (pid === process.pid || isPidAlive(pid)) continue;
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {
      // 并发进程可能已先清理该目录
    }
  }
}

/**
 * 生成零工具推演 agent 定义文件正文
 * @param systemPrompt - 已经过 429 清洗的完整系统提示词
 * @returns `agent.md` 完整内容
 */
function buildExpansionAgentMarkdown(systemPrompt: string): string {
  return [
    "---",
    `name: ${EXPANSION_AGENT_NAME}`,
    'description: "Pure JSON expansion helper for ask_author"',
    "mainAgent: true",
    "model: inherit",
    "subagent: false",
    "agents: []",
    "excludeDefaultComponents: true",
    "inheritCustomizations: false",
    "inheritMcp: false",
    "mcpServers: []",
    "---",
    "",
    scrubSystemPromptForAntigravity(systemPrompt),
    "",
  ].join("\n");
}

/**
 * 创建隔离的 `--gemini-dir` 运行目录：空 MCP 配置、共享认证目录链接与零工具 agent
 * @param options - 系统提示词与目录路径选项
 * @returns 已创建的隔离目录绝对路径
 */
function stageIsolatedAgyHome(options: {
  readonly systemPrompt: string;
  readonly geminiHome?: string;
  readonly stagingRoot?: string;
}): string {
  const root = options.stagingRoot ?? defaultStagingRoot();
  sweepStaleAcpHomes(root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const staged = path.join(root, `${STAGED_HOME_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`);
  const configDir = path.join(staged, "config");
  const agentDir = path.join(configDir, "agents", EXPANSION_AGENT_NAME);

  try {
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(configDir, "mcp_config.json"), JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
    fs.writeFileSync(path.join(agentDir, "agent.md"), buildExpansionAgentMarkdown(options.systemPrompt), {
      mode: 0o600,
    });

    const geminiHome = options.geminiHome ?? path.join(os.homedir(), ".gemini");
    const appData = path.join(geminiHome, "antigravity-cli");
    if (fs.existsSync(appData)) {
      fs.symlinkSync(appData, path.join(staged, "antigravity-cli"), "junction");
    }
    return staged;
  } catch (err) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw err;
  }
}

/**
 * 从 ACP `configOptions` 中定位指定配置项
 * @param configOptions - 服务端返回的配置项数组
 * @param id - 目标配置项标识（如 `"model"` 或 `"thought_level"`）
 * @returns 命中的配置项；不存在时为 undefined
 */
function findConfigOption(configOptions: unknown, id: string): AcpConfigOption | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return configOptions.find(
    (entry): entry is AcpConfigOption =>
      typeof entry === "object" && entry !== null && (entry as AcpConfigOption).id === id,
  );
}

/**
 * 将会话模型解析为 ACP `model` 配置项接受的值
 * @param model - 当前会话模型
 * @param configOptions - 服务端声明的可选配置
 * @returns 匹配的模型值；未在列表中找到时直接采用 `model.name` 或 `model.id`
 */
function resolveAcpModelValue(model: BridgeModelLike, configOptions: unknown): string {
  const candidates = [model.name, model.id].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  const option = findConfigOption(configOptions, "model");
  const entries = option?.options ?? [];
  for (const candidate of candidates) {
    const exact = entries.find((item) => item.value === candidate);
    if (typeof exact?.value === "string") return exact.value;
  }
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const insensitive = entries.find(
      (item) =>
        (typeof item.value === "string" && item.value.toLowerCase() === lower) ||
        (typeof item.name === "string" && item.name.toLowerCase() === lower),
    );
    if (typeof insensitive?.value === "string") return insensitive.value;
  }
  return candidates[0] ?? model.id;
}

/**
 * 将 Pi 思考等级映射到当前模型支持的 ACP `thought_level` 值
 * @param thinkingLevel - 会话思考等级
 * @param configOptions - 切换模型后服务端返回的最新配置项
 * @returns 可设置的思考等级；模型不提供 `thought_level` 或未指定等级时返回 undefined
 */
function resolveAcpThoughtLevel(thinkingLevel: string | undefined, configOptions: unknown): string | undefined {
  if (!thinkingLevel) return undefined;
  const option = findConfigOption(configOptions, "thought_level");
  const available = (option?.options ?? [])
    .map((item) => item.value)
    .filter((value): value is string => typeof value === "string");
  if (available.length === 0) return undefined;

  const orderByLevel: Record<string, readonly string[]> = {
    off: ["low", "medium"],
    minimal: ["low", "medium"],
    low: ["low", "medium"],
    medium: ["medium", "low", "high"],
    high: ["high", "medium", "xhigh"],
    xhigh: ["xhigh", "high", "medium"],
    max: ["max", "xhigh", "high"],
  };
  const candidates = orderByLevel[thinkingLevel.toLowerCase()] ?? [thinkingLevel.toLowerCase()];
  return candidates.find((candidate) => available.includes(candidate));
}

/**
 * 将 ACP `session/prompt` 返回的 usage 转换为宿主工具用量结构
 * @param raw - 服务端原始 usage 对象
 * @returns 宿主兼容的用量对象；原始对象缺失有效数字字段时返回 undefined
 */
function mapAcpUsage(raw: unknown): ExpansionUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const num = (key: string): number => {
    const value = u[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
  };
  const input = num("inputTokens");
  const output = num("outputTokens");
  const cacheRead = num("cachedReadTokens");
  const cacheWrite = num("cachedWriteTokens");
  const totalTokens = num("totalTokens") || input + output;
  const reasoning = typeof u.thoughtTokens === "number" && Number.isFinite(u.thoughtTokens) ? u.thoughtTokens : undefined;
  if (input === 0 && output === 0 && totalTokens === 0) return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(reasoning !== undefined ? { reasoning } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** 格式化 JSON-RPC 错误对象为单行诊断信息 */
function formatRpcError(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const record = error as Record<string, unknown>;
  const message = typeof record.message === "string" ? record.message : "ACP request failed";
  const data = record.data;
  if (typeof data === "string" && data.trim()) return `${message}: ${data.trim()}`;
  if (data && typeof data === "object" && typeof (data as Record<string, unknown>).details === "string") {
    return `${message}: ${(data as Record<string, unknown>).details}`;
  }
  return message;
}

/**
 * 面向单次 `ask_author` 执行生命周期的独立 Antigravity ACP 推演客户端
 * 首次调用时按需派生隔离进程，同表单内多次推演复用同一进程，退出时清理进程与目录
 */
export class AgyAcpExpansionClient {
  private readonly options: AgyAcpClientOptions;
  private child?: ChildProcess;
  private stagedHome?: string;
  private initPromise?: Promise<void>;
  private buffer = "";
  private stderrTail = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private activeSessionId?: string;
  private activeChunks: string[] = [];
  private disposed = false;

  constructor(options: AgyAcpClientOptions) {
    this.options = options;
  }

  /**
   * 执行一次隔离的推演请求
   * @param input - 会话历史、表单载荷与取消信号
   * @returns 模型输出的完整文本与用量统计
   * @throws Error 取消、超时、进程异常或服务端拒绝时抛出
   */
  async complete(input: AgyAcpPromptInput): Promise<AgyAcpPromptResult> {
    if (this.disposed || input.signal.aborted) {
      throw new Error(TEXTS.expansion.errors.aborted);
    }

    let aborted = false;
    let sessionId: string | undefined;
    let rejectOnAbort: ((err: Error) => void) | undefined;

    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = reject;
    });

    const onAbort = (): void => {
      aborted = true;
      if (sessionId) {
        this.notify("session/cancel", { sessionId });
      }
      // 中止后销毁子进程，避免残留的半状态会话流串入后续推演
      this.resetProcess(TEXTS.expansion.errors.aborted);
      rejectOnAbort?.(new Error(TEXTS.expansion.errors.aborted));
    };
    input.signal.addEventListener("abort", onAbort, { once: true });

    try {
      await Promise.race([this.ensureReady(), abortPromise]);
      if (aborted) throw new Error(TEXTS.expansion.errors.aborted);

      const controlTimeout = this.options.controlTimeoutMs ?? ACP_CONTROL_TIMEOUT_MS;
      const promptTimeout = this.options.promptTimeoutMs ?? ACP_PROMPT_TIMEOUT_MS;

      const created = (await Promise.race([
        this.request("session/new", { cwd: this.options.cwd, mcpServers: [] }, controlTimeout),
        abortPromise,
      ])) as Record<string, unknown>;

      if (typeof created?.sessionId !== "string" || created.sessionId.length === 0) {
        throw new Error("ACP session/new returned no sessionId");
      }
      sessionId = created.sessionId;
      let configOptions: unknown = created.configOptions;

      const modelValue = resolveAcpModelValue(this.options.model, configOptions);
      if (modelValue) {
        const modelSet = (await Promise.race([
          this.request("session/set_config_option", { sessionId, configId: "model", value: modelValue }, controlTimeout),
          abortPromise,
        ])) as Record<string, unknown> | undefined;
        if (modelSet?.configOptions !== undefined) configOptions = modelSet.configOptions;
      }

      const thoughtLevel = resolveAcpThoughtLevel(this.options.thinkingLevel, configOptions);
      if (thoughtLevel) {
        await Promise.race([
          this.request(
            "session/set_config_option",
            { sessionId, configId: "thought_level", value: thoughtLevel },
            controlTimeout,
          ),
          abortPromise,
        ]);
      }

      const promptBlocks: Record<string, unknown>[] = [];
      if (input.historyText.trim()) {
        promptBlocks.push({
          type: "resource",
          resource: {
            uri: "urn:pi-ask-author:session-history",
            mimeType: "text/plain",
            text: input.historyText,
          },
        });
      }
      promptBlocks.push({ type: "text", text: input.userMessage });

      this.activeSessionId = sessionId;
      this.activeChunks = [];

      const response = (await Promise.race([
        this.request("session/prompt", { sessionId, prompt: promptBlocks }, promptTimeout),
        abortPromise,
      ])) as Record<string, unknown> | undefined;

      const text = this.activeChunks.join("");
      this.activeSessionId = undefined;
      this.activeChunks = [];

      if (response?.stopReason === "cancelled") {
        throw new Error(TEXTS.expansion.errors.aborted);
      }

      const usage = mapAcpUsage(response?.usage);
      // 主动关闭已完成会话释放服务端状态，关闭失败不影响已拿到的有效回复
      void this.request("session/close", { sessionId }, controlTimeout).catch(() => {});
      return { text, usage };
    } catch (err) {
      this.activeSessionId = undefined;
      this.activeChunks = [];
      if (aborted || input.signal.aborted) {
        throw new Error(TEXTS.expansion.errors.aborted);
      }
      throw err;
    } finally {
      input.signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * 幂等释放子进程、待决请求与隔离目录
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resetProcess(TEXTS.expansion.errors.aborted);
  }

  /** 确保 `agy acp` 进程已启动并完成 `initialize` 握手 */
  private ensureReady(): Promise<void> {
    if (this.initPromise && this.child && !this.child.killed && this.child.exitCode === null) {
      return this.initPromise;
    }
    const promise = this.startProcess().catch((err) => {
      if (this.initPromise === promise) {
        this.resetProcess(err instanceof Error ? err.message : String(err));
      }
      throw err;
    });
    this.initPromise = promise;
    return promise;
  }

  /** 派生隔离的 `agy acp` 进程并完成初始化握手 */
  private async startProcess(): Promise<void> {
    const staged = stageIsolatedAgyHome({
      systemPrompt: this.options.systemPrompt,
      geminiHome: this.options.geminiHome,
      stagingRoot: this.options.stagingRoot,
    });
    this.stagedHome = staged;
    this.buffer = "";
    this.stderrTail = "";

    const binary = this.options.binary ?? process.env.AGY_BIN ?? "agy";
    const baseArgs = this.options.binaryArgs ?? ["acp"];
    const args = [...baseArgs, "--gemini-dir", staged, "--agent", EXPANSION_AGENT_NAME];

    const child = spawn(binary, args, {
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.handleStdout(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });
    child.stdin?.on("error", (err) => {
      if (this.child !== child) return;
      this.failProcess(`ACP stdin error: ${err.message}`);
    });
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.failProcess(`Failed to start ${binary}: ${err.message}`);
    });
    child.on("exit", (code, sig) => {
      if (this.child !== child) return;
      const detail = this.stderrTail.trim();
      const status = sig ? `signal ${sig}` : code !== null ? `code ${code}` : "exited";
      this.failProcess(detail ? `ACP process ${status}: ${detail}` : `ACP process ${status}`);
    });

    await this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      this.options.controlTimeoutMs ?? ACP_CONTROL_TIMEOUT_MS,
    );
  }

  /** 解析按行分帧的 JSON-RPC 输出 */
  private handleStdout(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleFrame(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  /** 分发单帧 JSON-RPC 消息（响应、通知与服务端防御性请求） */
  private handleFrame(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    // 服务端发来的反向请求（例如权限询问）：推演通道禁止任何副作用，一律拒绝
    if (typeof msg.method === "string" && msg.id !== undefined) {
      this.writeFrame({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not supported in expansion client: ${msg.method}` },
      });
      return;
    }

    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const slot = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (slot.timer) clearTimeout(slot.timer);
      if (msg.error !== undefined) {
        slot.reject(new Error(formatRpcError(msg.error)));
      } else {
        slot.resolve(msg.result);
      }
      return;
    }

    if (msg.method === "session/update") {
      const params = msg.params as Record<string, unknown> | undefined;
      if (!params || params.sessionId !== this.activeSessionId) return;
      const update = params.update as Record<string, unknown> | undefined;
      if (update?.sessionUpdate === "agent_message_chunk") {
        const content = update.content as Record<string, unknown> | undefined;
        if (content?.type === "text" && typeof content.text === "string") {
          this.activeChunks.push(content.text);
        }
      }
    }
  }

  /** 发送带超时的 JSON-RPC 请求 */
  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.resetProcess(`ACP ${method} timed out after ${Math.round(timeoutMs / 1000)}s`);
        reject(new Error(`ACP ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeFrame({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 发送单向 JSON-RPC 通知 */
  private notify(method: string, params: Record<string, unknown>): void {
    try {
      this.writeFrame({ jsonrpc: "2.0", method, params });
    } catch {
      // 进程已关闭时忽略取消通知写入失败
    }
  }

  /** 将 JSON 对象按换行分帧写入子进程标准输入 */
  private writeFrame(payload: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error("ACP process stdin unavailable");
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  /** 进程意外退出或通道出错时统一结算待决请求并清理现场 */
  private failProcess(reason: string): void {
    if (!this.child && this.pending.size === 0) return;
    this.resetProcess(reason);
  }

  /** 终止当前子进程、拒绝所有待决请求并移除隔离目录 */
  private resetProcess(reason: string): void {
    const child = this.child;
    const staged = this.stagedHome;
    this.child = undefined;
    this.stagedHome = undefined;
    this.initPromise = undefined;
    this.activeSessionId = undefined;
    this.activeChunks = [];
    this.buffer = "";

    for (const [id, slot] of this.pending) {
      this.pending.delete(id);
      if (slot.timer) clearTimeout(slot.timer);
      slot.reject(new Error(reason));
    }

    const removeStaged = (): void => {
      if (!staged) return;
      try {
        fs.rmSync(staged, { recursive: true, force: true });
      } catch {
        // 下次启动时由 sweepStaleAcpHomes 兜底清扫
      }
    };

    if (child) {
      terminateProcessTree(child, removeStaged);
    } else {
      removeStaged();
    }
  }
}

/** 判定 POSIX 进程组中是否仍有存活进程 */
function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 终止子进程及其进程组，待整个进程组彻底退出后再执行清理回调
 * 避免 `agy` 的语言服务子进程在关闭阶段晚于主进程写入并重建已被移除的隔离目录
 */
function terminateProcessTree(child: ChildProcess, onExited: () => void): void {
  const pid = child.pid;
  let cleaned = false;
  const finish = (): void => {
    if (cleaned) return;
    cleaned = true;
    onExited();
  };

  if (!pid || process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null) {
      finish();
      return;
    }
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
    const fallback = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 进程已结束
      }
      finish();
    }, 1_500);
    fallback.unref?.();
    return;
  }

  const sendGroup = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      // 进程组已结束
    }
  };
  sendGroup("SIGTERM");

  const start = Date.now();
  let forceSent = false;
  const poll = (): void => {
    if (!isProcessGroupAlive(pid)) {
      finish();
      return;
    }
    const elapsed = Date.now() - start;
    if (!forceSent && elapsed >= 1_500) {
      forceSent = true;
      sendGroup("SIGKILL");
    }
    if (elapsed >= 2_500) {
      finish();
      return;
    }
    const timer = setTimeout(poll, 50);
    timer.unref?.();
  };
  const first = setTimeout(poll, 50);
  first.unref?.();
}

/**
 * 基于当前扩展上下文构建 Antigravity ACP 推演客户端
 * @param ctx - 扩展工具上下文
 * @param systemPrompt - 拼接后的系统提示词
 * @returns 已绑定的 ACP 推演客户端
 */
export function createAntigravityExpansionClient(
  ctx: Pick<ExtensionToolContext, "cwd" | "model" | "thinkingLevel">,
  systemPrompt: string,
): AgyAcpExpansionClient {
  const model = ctx.model;
  if (!model) throw new Error(TEXTS.expansion.errors.noModel);
  return new AgyAcpExpansionClient({
    cwd: ctx.cwd || process.cwd(),
    model,
    thinkingLevel: ctx.thinkingLevel,
    systemPrompt,
  });
}
