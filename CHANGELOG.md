# Changelog

## Unreleased

### Added

- 新增 host-bound `retry_checkpoint` 工具：仅在用户明确要求重试时发起宿主确认，只有用户在界面明确批准才解除当前 agent 的熔断；工具本身不读取 `acp_status`、不执行压缩，也不接受模型传入的“已批准”字段。

### Fixed

- `topic` 与 `note` 的最小/最大字符数配置现在会校验 `minNoteChars <= maxNoteChars`，不再允许不可能满足的组合。
- 修正测试中熔断状态与宿主绑定执行参数的模拟方式，并补充上下界、显式预览、自复位拒绝与宿主审批覆盖。

### Security

- 熔断不再由 `checkpoint({ retry: true })` 自复位；`retry` 不是 `checkpoint` 的输入字段，模型必须停下汇报，由宿主用户明确批准后才能再次尝试。

## 0.1.0 — 2026-12-28（实验性公开预览）

首次公开版本。dsh-checkpoint-wrapper 是 DSH 的可选配套插件，**依赖已安装并启用的
`billion-context` 插件**（提供 `acp_status` 与 `compress` 工具）。

### Added

- `checkpoint({ topic, note, openObjectives? })` 工具：模型只写自然语言摘要，包装器读取
  可压缩范围、校验摘要、调用官方 `compress` 并在压缩后复核。
- 安全控制：默认 `execute:false` 仅预览；范围过期最多重规划一次；同参数失败不原样重试；
  连续失败熔断。
- 主动工作流：工具描述与隐藏 `systemPrompt.context` 提醒在阶段节点完成后调用 `checkpoint`，
  不新增可见聊天消息。
- MIT 许可证、安装/验证文档与 `docs/verification.md`。

### 已知边界

- 0.1.0 为实验性版本；真实执行需要 DSH 宿主及 `billion-context`。
- 它不是后台自动压缩器，不修改 `billion-context`，也不替代原始记录或备份。
