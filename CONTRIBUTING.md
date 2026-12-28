# 参与贡献

提交问题或代码前，请先阅读 [README.md](README.md) 与 [docs/verification.md](docs/verification.md)。

- 请写明插件版本、DSH 版本、`billion-context` 版本与是否设置 `execute:true`。
- 复现时使用临时/示例会话与合成内容；**不要粘贴真实记忆、凭据或未脱敏摘要**。
- 改动后运行：

  ```powershell
  npm test
  npm run lint
  ```

- 不要提交 `.dsh/`、`node_modules/`、`*.tgz`、日志或真实项目路径。
- 安全漏洞请按 [SECURITY.md](SECURITY.md) 私下联系，不要先开公开 Issue。

参与贡献即表示你同意按仓库的 [MIT License](LICENSE) 授权你的贡献。
