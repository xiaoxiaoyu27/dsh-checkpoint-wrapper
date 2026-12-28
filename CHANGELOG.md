# Changelog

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
