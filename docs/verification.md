# 验收记录

日期：2026-12-27（Asia/Shanghai）  
环境：Windows、DSH Web 桌面 profile、billion-context 0.1.219、插件 `dsh-checkpoint-wrapper@0.1.0`。

## 真实宿主证据

- 已安装到实际 desktop profile（同一个受测工作区的 DSH 环境），插件管理器返回 `application: applied`。
- 初次 dry-run 暴露问题：嵌套 `acp_status({ scope: "uncompressed" })` 返回 `UNCOMPRESSED` 诊断视图，没有 `Compressible ranges`，包装器误判为无需压缩。已改为默认无参数视图，并重新加载插件。
- 第二次 dry-run：未调用 `compress`，预览范围 `m16139–m16208`。
- 正式调用 `checkpoint`（profile 显式 `execute: true`）：
  - 返回 `已执行官方 compress 并复核：该范围已不再出现在 Compressible ranges 中。`
  - 范围 `m16139–m16208`（93 条消息，约 60,000 tokens）。
  - 后端回执：`Compressed m16139–m16208 → 1 block(s), ~59782 tokens saved.`
  - 摘要块 `b834` 的标题为“实现压缩包装器 MVP 并通过 18 项自动测试”（摘要为本轮真实自然语言 note）。
- 验证了模型只需自然语言 note、范围由包装器实时读取，且真实写入通过官方 `compress` 后端。

## 自动验证

- `npm test`：20/20 通过；`npm run lint`：通过（包含新增 index 适配器默认视图与主动工作流上下文测试）。
- 单元覆盖：可压范围解析与阈值选择、自然语言摘要校验、dry-run 不触达后端、execute 调用一次并复核、后端失败范围变更时最多重规划一次、同参数不重试、连续失败熔断、阶段更新后重置、默认 `acp_status` 视图与工作流上下文注册。

## 边界

- 本次真实压缩只验证一条已消费范围与一次成功路径；真实宿主上的失败/熔断由自动测试覆盖，未在桌面刻意制造故障。
- 主动工作流已重载生效：实际宿主上下文中出现 `dsh-checkpoint-wrapper · 日常工作流` 静默提示，`checkpoint` 工具描述同步更新；未接入定时器、自动后台压缩或 native 系统强制钩子。
- 尚未将 M4 其余功能开工；等待用户验收本节点。
