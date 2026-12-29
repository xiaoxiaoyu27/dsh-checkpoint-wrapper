# dsh-checkpoint-wrapper

> **实验性插件（0.1.0，社区预览）**
>
> **依赖：DSH 宿主 + 已安装并启用的 `billion-context` 插件**（提供 `acp_status` 与 `compress` 工具）。
> 本插件**不依赖** `dsh-memory-guard`；二者可独立使用，也可以作为同一套工具一起安装。

给 DeepSeek Harness（DSH）中的 `billion-context` 压缩协议加一层轻量包装：**模型只写自然语言 checkpoint，范围、协议格式、调用与复核由包装器负责。**

## 解决的问题

模型直接调用 `compress` 时，需要同时猜可压缩消息范围并写精确的 `mNNN–mNNN` 首行；范围过期、格式错误或只写空话时容易反复失败。本插件注册一个 `checkpoint` 工具，让模型只表达“这一小段完成了什么、验证了什么、下一步做什么”。

## 工作方式

`checkpoint({ topic, note, openObjectives? })`

1. 用 DSH 的 `ctx.tools.execute` 嵌套调用 `acp_status` 的**默认视图**，解析 `Compressible ranges`；不自行猜测消息范围。
2. 本地校验自然语言摘要（长度、结果/验证/下一步线索，拒绝范围首行、机器标记、占位符等），不合格内容不会调用 `compress`。
3. 选达到 `minTokens` 的最大合法范围，生成官方 `compress` 可接受的 `content`。
4. 达到阈值且 `execute=true` 时调用官方 `compress`，随后重新读取状态确认范围消失。
5. 后端范围变化时最多重规划一次；同一参数不重试。连续失败达到阈值熔断，只有宿主用户通过 `retry_checkpoint` 明确批准，或成功的 `update_stage` 开启新阶段后才恢复。

包装器不修改 `billion-context`，不绕过官方 `compress` 的校验/拦截，不产生可见聊天消息。

## 安装与配置

本仓库是独立 DSH companion 插件（bundle），要求 Node.js 22 或更高。安装前请确认目标 profile 中已安装并启用 `billion-context`，且 `acp_status` / `compress` 可被 DSH 工具调用。当前实机验收在 Windows 桌面 DSH 完成，其他平台尚未完整实测。

在目标 profile 中把本目录安装为本地 bundle，然后由插件管理器启用。插件默认 `execute: false`，只做安全预览；没有 `billion-context` 时不能执行真实压缩。

在**当前 profile 的覆盖配置**中加入（不要改发行包）：

```yaml
- id: dsh-checkpoint-wrapper
  name: dsh-checkpoint-wrapper
  config:
    enabled: true
    execute: true      # 真正执行官方 compress；false 时只预览
    minTokens: 5000
```

工作区的 `.dsh` 是项目记忆目录，不是这里的 profile 配置。配置对象沿用插件默认值，只覆盖给出的字段。

## 主动工作流

启用后插件提供两层引导：

- `checkpoint` 工具描述约定：每完成一个可验收的小节点，先用 `update_stage` 更新阶段/白板，再主动调用 `checkpoint` 一次，不必等用户提醒。
- 动态 `systemPrompt.context` 静默提醒（`required:false`）重复这一点，不增加可见聊天消息。
- 熔断后提供 `retry_checkpoint` 工具：模型不能靠自己改参数或传 `retry` 重新发起；只有用户明确要求重试时，才由该工具向宿主用户显示批准/拒绝确认。

建议调用时机：一个实现/验证小节点结束、准备汇报或开启下一节点之前；只在此前确有已消费内容、且可能有足够可压缩量时。没有可压范围或低于阈值会返回 `noop`，不是失败，继续正常工作。

模型只写：

```json
{
  "topic": "完成某小节点",
  "note": "结果/决定与改动文件；验证方式与结果；未验证项；下一步。",
  "openObjectives": "仍需继续的用户目标（没有则省略）"
}
```

不要写 `mNNN–mNNN` 首行、块编号、ACP 标记，也不要自己调用 `acp_status`/`compress` 来绕过本工具。

## 返回状态

- `preview`：dry-run 或 `execute=false`，只展示将要发送的协议内容，不压缩。
- `noop`：没有可压范围或未到最小收益阈值；不重试。
- `executed`：官方 `compress` 成功且复核范围已消失。
- `invalid`：本地校验拒绝，**没有调用 `compress`**；修正摘要后再试，不要原样重复。
- `blocked`：连续失败熔断，停止压缩并向用户如实汇报。
- `unverified`：调用结果不确定，先查状态，不要立即重压。

`dryRun: true` 可随时强制预览。`checkpoint` 不接受 `retry` 参数，失败后修改参数或重复调用不会解除熔断。熔断后模型应停下并向用户如实汇报；只有用户明确要求重试时，模型才调用 `retry_checkpoint({})`。该工具通过宿主 `userQuestions.ask` 让用户选择“批准重试”或“保持熔断”，只有用户明确批准才解除**当前 agent** 的熔断，下一次 `checkpoint` 仍会重新校验输入并读取实时状态；不读取状态、不调用压缩。拒绝、无宿主确认能力或确认异常都保持熔断。

## 本地验证

```powershell
npm test
npm run lint
```

测试覆盖自然语言校验与长度上下界、范围解析/选择、默认预览不触达后端、执行后复核、后端变化单次重规划、同参数禁重试、连续失败熔断、熔断不会被自报 `retry` 解除、宿主用户批准/拒绝重试、成功阶段重置、默认 `acp_status` 视图与工作流上下文注册。

## 已验证的边界

真实验收记录见 `docs/verification.md`。真实执行依赖 DSH 内已启用 `billion-context` 并使 `acp_status`/`compress` 可嵌套调用。默认安装不自动执行压缩；只有 profile 显式 `execute: true` 才写入。包装器只优化“模型如何安全地发起协议调用”，不负责压缩内容质量；摘要质量仍由模型的自包含描述决定。

## 许可证

本项目采用 MIT License，详见 [LICENSE](LICENSE)。© 2026 xiaoxiaoyu27
