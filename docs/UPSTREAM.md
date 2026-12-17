# 上游来源与提取范围

Cindy: https://github.com/makecindy/cindy/tree/e6b1db50418402f8b20f13fdcd024703e77da1f2

固定提交：`e6b1db50418402f8b20f13fdcd024703e77da1f2`。许可证 Apache-2.0，保留根目录 LICENSE、NOTICE。

- native/agent-island.swift：原生 AppKit / SwiftUI 灵动岛辅助进程。保留上游绘制、交互和 JSON 管道协议；未复制角色图片和音效。
- src/vendor：复制 shared 下 Kimi / OpenCode Go / Claude / SuperGrok 解析器、订阅快照契约；从 provider-account-usage.ts 提取 DeepSeek / 智谱解析函数；从 codexWebUsage.ts 提取 Codex 响应解析；从 agentIsland.ts 提取芯片宽度计算。仅适配 import 和移除宿主依赖。
- Claude 查询协议复用 maker-host/claude-native-cli.ts 的 initialize + get_usage，不发模型消息。
- 固定官方端点复用 maker-host/provider-account-usage.ts、usage/codexWebUsage.ts、usage/xaiSubscriptionUsage.ts。

独立应用重写：账户存储、刷新调度、Electron 主程序、控制台和原生辅助进程宿主。

Cindy 自营余额、企业额度、设备共享额度依赖 Cindy 的登录、服务或远程设备，不属于独立查询来源；本应用不假装提供这些数据。普通 API 提供商没有余额接口时亦不推算剩余额度。

0002 账号发现遵循 Cindy `subscription-accounts/existingLogins.ts` 的默认目录、命名 profile、扫描上限与添加前复核思路；独立实现保存在 `src/discovery.ts`。支持 CODEX_HOME / CLAUDE_CONFIG_DIR；Claude 使用 CLI auth status，Antigravity 只报告本地 CLI 入口，额度在添加后验证。发现接口不返回访问令牌，前端只能提交宿主已发现的选择键。
