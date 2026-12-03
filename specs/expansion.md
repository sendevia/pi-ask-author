---
id: mod-expansion
type: module-design
status: draft
title: 实时推演协议
parent: ask-author-architecture
---

# 实时推演协议

`src/protocol/expansion.ts` 定义扩展与推演模型之间的请求与回复形态，`src/protocol/antigravity.ts` 为 `pi-antigravity-bridge` 会话提供隔离 MCP 与零工具的独立 ACP 推演通道。

## 责任

- 声明 `ExpansionRequest` 与 `ExpansionRunner`：执行器接收请求与 `AbortSignal`，返回清洗后的载荷。
- `buildExpansionUserMessage` 把表单当前进度组装成用户消息：问卷标题与描述、生效的 `guidance` 与 `insert`、剩余题数、`trigger`（刚确认的题目），以及每题的序号、属性、`showIf`、推演配置与已追加计数、显隐、`status`、可见选中项标签、题目批注与选项批注。模型据此接着现有进度续写，不重复既有决策。
- 推演请求的上下文由宿主会话提供：历史消息是作者真实的写作现场，表单载荷是此刻的真实进度，两者合起来才是模型看到的全部信息。
- `parseExpansionReply` 从回复文本优先提取代码围栏内的 JSON 对象，再按首尾大括号切片提取，随后交给 `sanitizeExpansionPayload` 过滤非法追加项。
- `expansionContext` 从当前题目快照派生清洗所需的上下文（已知题目 ID 与既有标签）。
- `AgyAcpExpansionClient` 面向 `api === "agy-bridge"` 模型：以 `--gemini-dir` 挂载空 `mcp_config.json` 与零工具 `agent.md`（对 Pi 默认系统提示词中会触发 Antigravity 429 限制的片段做等价清洗），将序列化会话历史作为 ACP `resource` 上下文块与表单进度一并送入独立 `agy acp` 进程；单次问卷复用同一子进程、每次推演使用独立 `session/new` 并在结束后 `session/close`，取消或销毁时终止进程组并清理隔离目录。

## 边界

- `expansion.ts` 不调用模型，只处理请求与回复的数据形态；`antigravity.ts` 只负责独立 `agy acp` 进程生命周期与 JSON-RPC 传输，模型分派在入口层装配。
- 不修改表单状态：写入走 `AskAuthorFormModel.pushExpansion`。
- 依赖 `protocol/sanitize` / `protocol/schema` / `domain/model` / `core/texts`，不依赖 `ui/component` 与视图模块。

## 决策

- 推演只在作者确认一道题目时触发，切页前发起，新增题目紧接被确认的题目。
- 回复一律按不可信内容处理：解析失败与过滤后为空都按失败处理，整批丢弃。
