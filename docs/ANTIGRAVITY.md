# Antigravity 额度

来源：Cindy 官方插件 `cindy-antigravity-acp`，固定提交 [`d5431e113ac08fa36af167d566e6ad50febedebd`](https://github.com/makecindy/cindy-official-plugins/tree/d5431e113ac08fa36af167d566e6ad50febedebd/cindy-antigravity-acp)，Apache-2.0，Copyright 2026 XD Inc.。

提取文件：`agy-usage.js`、`resolve-agy.js`、`agy-account-dir.js`，分别保存在 `src/vendor/antigravity-*.cjs`。保留上游查询和严格解析逻辑；只修改相对模块名，给 CLI 解析器增加已校验的 `executablePath` 覆盖。`src/antigravity.ts` 提供统一窗口结构和不含原始响应的中文错误。

## 查询和登录

- 使用本机官方 Antigravity CLI `agy` 已有登录。先由用户在终端运行 `agy` 并完成登录；App 不触发浏览器、不修改登录、不读取/输出 Token。
- 查询命令是 `agy --settings '{"useG1Credits":false}' --output-format json --print /usage`。stdin 关闭，未登录时不会打开浏览器。只接收成功的 `/usage` 命令且 `num_turns === 0`，不发起模型推理，也不允许动用付费 AI credits。
- CLI 自动发现沿用上游逻辑：PATH、`~/.agy/bin`、Homebrew、npm/Node 等安装位置。可配置 `executablePath` 为可执行文件绝对路径；也会遵守原 Cindy Antigravity 插件的自定义路径配置。
- `credentialPath` 指向**已有且通过隔离验证的 Cindy Antigravity 账号目录**，其中包含 `.gemini/antigravity-cli` 登录存储。它不是 JSON Token 文件。不自动创建目录、不取消 `cindy-isolation-unverified` 标记，不绕过未验证账号的保护。留空使用默认 agy 登录。
- 当前上游不提供独立 Token 或 project ID 查询协议。配置 `token` 或 `project` 会明确提示不支持，避免把未知 Token 发给不可靠端点。
- 这里探测的是官方 CLI 的既有登录，不承诺读取 Antigravity IDE 自身的登录或从 Keychain 提取 OAuth。

## 数据和失败

返回各模型组、各周期的真实剩余百分比（0–100）和服务端重置时间（毫秒）。不从 Token 量估算额度。禁用的 bucket、未知百分比、超长/带控制字符的 label 会被跳过；最多 24 个窗口。

上游保留 12 秒超时、128 KiB stdout 上限、认证失败终止、退出清理；读取失败时向宿主报告“不可用”，由宿主保留旧快照并标记过期。错误不透传 stdout/stderr 或凭据。
