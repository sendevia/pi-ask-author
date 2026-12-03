---
id: ask-author-architecture
type: architecture-design
status: draft
title: pi-ask-author 架构
parent: ask-author-goal
---

# pi-ask-author 架构

## 形态

单个 npm 包、单个 Pi 扩展。`src/index.ts` 是唯一入口，导出扩展工厂 `askAuthorExtension`，注册 `ask_author` 工具与 `/ask-author` 命令。构建时 `tsc` 产出类型声明，`esbuild` 打包 `dist/index.js`，`terser` 压缩；`@earendil-works/pi-coding-agent`、`@earendil-works/pi-tui` 与 `typebox` 保持外部引用，运行期不携带其他第三方代码。

## 分层与目录结构

源码在 `src/` 下按职责归入五个分类目录，唯一入口为 `src/index.ts`：

- **入口**（`src/index.ts`）：只做守卫与分支编排，并装配推演执行器；不持有语义状态，不参与排版。
- **交互与视图**（`src/ui/`）：`component.ts` 持有键盘状态机、整屏帧缓存、在途推演的取消与 `dispose`；`rows.ts`、`question.ts`、`editor.ts`、`summary.ts` 四个视图模块只负责排版。
- **小说高亮**（`src/novel/`）：`syntax.ts` 与 `markdown.ts` 把小说台词与心理旁白转换为携带语义哨兵的行内代码，配合定制 Markdown 主题着色。
- **领域与结果**（`src/domain/`）：`model.ts` 是问卷语义状态的唯一持有者——归一化、显隐快照、作答状态、推演插入与撤回、答卷编译与封套文本；`result.ts` 与 `card.ts` 负责工具结果构造与会话回放卡片渲染。
- **协议与边界**（`src/protocol/`）：`schema.ts` 声明入参，`sanitize.ts` 收敛不可信入参，`prompts.ts` 提供面向模型的英文协议文案，`expansion.ts` 组装推演请求并解析回复，`antigravity.ts` 为 `pi-antigravity-bridge` 模型提供隔离 MCP 与零工具的独立 ACP 推演通道。
- **基础资产与工具**（`src/core/`）：`layout.ts`（几何、图标、上限）、`format.ts`（视口与文本工具）、`i18n.ts` 与 `texts.ts`（语言资源装载与合并）、`theme.ts`（主题类型）。

## 模块依赖

```mermaid
graph TD
  entry["入口 src/index.ts"]
  interaction["交互 src/ui/component.ts"]
  views["视图 src/ui/rows / question / editor / summary"]
  novel["小说高亮 src/novel/syntax / markdown"]
  expansion["推演 src/protocol/expansion / antigravity"]
  model["表单模型 src/domain/model.ts"]
  results["结果与卡片 src/domain/result / card"]
  contract["参数与协议 src/protocol/schema / sanitize / prompts"]
  assets["资产与工具 src/core/layout / format / i18n / texts / theme"]

  entry --> interaction
  entry --> expansion
  entry --> model
  entry --> results
  entry --> contract
  entry --> assets
  interaction --> views
  interaction --> expansion
  interaction --> model
  views --> novel
  views --> model
  novel --> model
  expansion --> model
  expansion --> contract
  results --> model
  results --> contract
  model --> contract
  contract --> assets
  model --> assets
  views --> assets
  novel --> assets
  results --> assets
  interaction --> assets
```

依赖只从上层指向下层：视图不导入 `ui/component.ts`，`domain/result.ts` 与 `domain/card.ts` 不导入 `index.ts`，`core/layout.ts` 与 `core/theme.ts` 不导入插件内任何模块。

## 横向不变式

- 语义状态的修改只发生在键盘事件路径与模型方法内；`render` 及其调用的排版函数只读取状态。
- 语义状态每次变化推进 `revision`；组件据此清空整屏帧缓存、Tab 栏缓存与各视图缓存。焦点切换只失效整屏帧缓存，已解析的预览内容保留复用。
- 不可信输入经过两道处理：`prepareArguments` 的清洗收敛为白名单结构，`AskAuthorFormModel` 构建期再做归一化与默认值补全。
- 作者可见文案、图标字形、几何数值、题目与选项上限只在各自的单一出处声明，业务层读取使用。
- 渲染宽度一律经 `pi-tui` 的 `visibleWidth` / `truncateToWidth` / `wrapTextWithAnsi` 计算，不用字符串长度代替。
- 推演失败、回复不可解析或追加内容的条件非法时整批丢弃，已填写的作答保持不变。
- 组件的 `dispose` 幂等，结束路径释放计时器、`AbortSignal` 监听器与缓存容器。
- 非法状态就地抛出或返回结构化错误结果，捕获异常后静默继续属于禁止行为。

## 关键决策

- **推演在工具内部完成**：`ctx.ui.custom` 在作答期间独占终端界面，模型拿不到作者作答途中的控制权，后续题目只能在同一次工具调用内由扩展直接调用当前会话模型生成。推演请求与主对话同源：会话投影（压缩感知的消息序列）作历史，生效的系统提示词拼接推演协议，在途的 `ask_author` 调用以占位结果补齐。普通模型走 `ctx.modelRegistry.complete`；当会话模型由 `pi-antigravity-bridge`（`api === "agy-bridge"`）提供时，推演经独立的零工具、空 MCP 的 `agy acp` 子进程执行，与主对话的串行驱动队列隔离，退出时销毁进程组并清理隔离目录。推演调用的用量累加后挂在工具结果的 `usage` 字段回传宿主。
- **工具声明 `exposure: "model-only"`**：问卷是模型向作者提问的通道，嵌套调用会破坏独占界面；同时标注只读与封闭世界，供权限扩展判断。
- **交互式界面的串行执行**：`executionMode: "sequential"`，多个表单不会同时挂载。
- **不引入第三方依赖**：宿主的排版原语与 `typebox` 已覆盖需要，减少安装体积与版本冲突面。
- **小说语法借哨兵转换**：`novel/markdown.ts` 把台词与心理旁白转换为携带语义哨兵的行内代码，由定制 Markdown 主题完成着色，复用宿主 `Markdown` 解析器。
- **英文协议与本地化界面分离**：面向模型的描述、封套与推演提示词恒为英文并集中在 `protocol/prompts.ts`；作者界面文案取自 `lang/*.json`，规范语言为 `en_US`。
