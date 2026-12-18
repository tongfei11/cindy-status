# Cindy Status

一款用于 macOS 的 AI 额度监控工具。在屏幕顶部查看多个账号的剩余额度，在控制台查看各周期的重置时间、账户余额和刷新状态。

[下载最新版本](https://github.com/tongfei11/cindy-status/releases/latest) · [版本记录](https://github.com/tongfei11/cindy-status/releases) · [反馈问题](https://github.com/tongfei11/cindy-status/issues)

## 安装

0.2.0 提供适用于 **Apple Silicon Mac** 的 DMG 安装包，最低系统要求为 macOS 14。

1. 从 [GitHub Releases](https://github.com/tongfei11/cindy-status/releases/latest) 下载文件名以 `macOS-arm64.dmg` 结尾的附件。
2. 打开 DMG，将 `Cindy Status.app` 拖到 `Applications` 文件夹，然后推出磁盘映像。
3. 启动应用，选择下方任一方式接入账号。

发布包使用本地临时签名，未经 Apple 公证。若 macOS 提示无法验证开发者，请先核对下载来源和发布页提供的 SHA-256 校验值。

## 接入账号

### 直接连接服务商

新安装默认使用直连模式。在「额度概览」中点击「添加账号」或「管理账号」，选择已登录的本机账号，或点击「手动添加」配置凭据。此模式无需安装 Magpie。

| 服务 | 接入方式 |
| --- | --- |
| Codex | 本机登录文件或访问令牌，可指定 Account ID |
| Claude Code、Antigravity | 已登录的 Claude Code CLI 或 Antigravity CLI |
| Cursor、Kiro | 本机 Cursor 或 Kiro CLI 登录凭证，也可使用访问令牌 |
| SuperGrok | Grok CLI OAuth 访问令牌 |
| Kimi Code | API Key 或 OAuth 访问令牌 |
| OpenCode Go、智谱 Coding Plan、Z.ai Coding Plan | 对应服务的 API Key |
| DeepSeek | 官方 API Key，查询账户余额 |

### 从 Magpie 同步

在 [Magpie](https://github.com/yetone/magpie) 中添加账号并启动本机网关，然后打开「全局配置 → Magpie 模式」。Cindy Status 从 `127.0.0.1:3425` 同步已有账号，仅显示有额度或余额数据的账号。

此模式下请在 Magpie 中管理账号。关闭后，Cindy Status 会恢复原有的手动配置。

## 查看额度

- **顶部灵动岛**最多显示 5 个账号。支持双周期的服务按「5 小时 / 每周」展示剩余百分比。空间不足时优先显示剩余额度最低的账号。
- **多账号**使用彩色数字角标区分同一平台的账号。点击「隐藏」可从灵动岛移除该账号，控制台继续显示其额度。
- **显示器与刷新**可在「全局配置」中调整。默认避开刘海屏，自动检查间隔可选 1、3、5 或 10 分钟。
- **菜单栏**可重新打开控制台、刷新额度或退出应用。关闭控制台窗口后，监控仍在后台运行。

## 设备接入

在 Mac 上查看额度无需开启桥接。如果希望在设备上查看用量、继续 Codex 会话或用语音提交任务，请先安装兼容的设备端应用。以下步骤以运行 GPT Buddy 的 Cardputer Zero 为例，设备端应用尚未公开发布。没有设备端应用时，可先在 Mac 上[检查桥接服务](docs/DEVICE.md#本机验证)。

| 功能 | 在 Cindy Status 中操作 | 在设备上验证 |
| --- | --- | --- |
| [设备桥接](docs/DEVICE.md#设备桥接) | 启用 HTTPS 桥接，生成配对码 | 输入电脑地址和配对码，核对证书后确认 |
| [Codex 会话](docs/DEVICE.md#codex-会话) | 刷新项目，选择「查看会话」 | 按 `Tab` 切到会话，选择项目和会话 |
| [语音 ASR](docs/DEVICE.md#语音-asr) | 保存百炼设置，向指定设备同步 | 在项目列表按 `R`，进入会话后按住空格说话 |

**配对后，设备可以访问项目会话并发起任务。** 仅向可信设备同步语音配置，设备会收到百炼 API Key。

[查看完整接入指南、按键说明与故障排查](docs/DEVICE.md) · [开发者接口](docs/DEVICE.md#设备端接口)

## 数据与权限

Swift 版将偏好设置保存在 macOS 用户偏好中，桥接数据位于 `~/Library/Application Support/Cindy Status Swift/bridge/`。手动输入的密钥和访问令牌存入 macOS 钥匙串。直接连接模式向相应服务查询额度，Magpie 模式从本机网关读取数据。

设备桥接默认关闭。设备丢失或停用时，请在「设备桥接」中撤销配对。如果设备曾同步语音配置，还应在百炼控制台停用已下发的密钥。

## 从 Electron 版升级

首次启动 Swift 版时，应用会读取旧版的账号、额度来源、显示偏好和设备配对信息。旧版配置保留在 `~/Library/Application Support/Cindy Status/`。请先退出旧版，避免两个版本同时显示灵动岛或占用同一个桥接端口。

本机已登录的账号可继续使用。旧版手动输入的密钥不会自动导入，请在「管理账号」中重新填写。如使用百炼语音识别，请在「语音 ASR」中重新保存 API Key，并向需要使用的设备逐一同步。

## 从源码构建

在 macOS 上安装 Node.js 22.12 或更高版本、npm 和 Xcode Command Line Tools，然后运行：

```sh
git clone https://github.com/tongfei11/cindy-status.git
cd cindy-status
npm ci
npm start
```

运行 `npm run build:swift` 可单独构建 `dist/Cindy Status Swift.app`。Node.js 用于构建脚本和图标生成，运行应用无需安装 Node.js 或 Electron。使用 `npm run test:swift` 检查原生模块。构建架构取决于本机环境。

旧版 Electron 实现可通过 `npm run start:electron` 运行，使用 `npm run typecheck` 和 `npm test` 检查。

## 上游项目与协作项目

- **代码上游** · [Cindy](https://github.com/makecindy/cindy) 提供了额度解析逻辑和 macOS 原生灵动岛组件。
- **协作项目** · [Magpie](https://github.com/yetone/magpie) 负责账号管理，Cindy Status 通过其本机网关读取账号、额度和余额信息。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。上游代码来源及修改范围详见 [来源说明](docs/UPSTREAM.md)、[Antigravity 接入说明](docs/ANTIGRAVITY.md) 和 [NOTICE](NOTICE)。
