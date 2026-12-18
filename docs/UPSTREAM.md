# 上游来源与修改范围

Cindy Status 采用 Apache-2.0 许可证。上游版权声明见项目根目录的 LICENSE 和 NOTICE。

## Cindy

代码来源为 [Cindy](https://github.com/makecindy/cindy/tree/e6b1db50418402f8b20f13fdcd024703e77da1f2)，固定提交为 `e6b1db50418402f8b20f13fdcd024703e77da1f2`。

- `native/agent-island.swift` 沿用 AppKit 和 SwiftUI 灵动岛组件，改为由应用进程直接管理窗口、布局和显示器变化。未包含上游角色图片和音效。
- `native/status/DirectLocal.swift` 和 `DirectReader.swift` 参考上游的本机登录发现、CLI 查询和供应商端点选择逻辑。
- `native/status/DirectQuota.swift` 使用 Swift 实现额度解析，参考上游 Claude、Codex、SuperGrok、Kimi、OpenCode Go、智谱和 DeepSeek 等服务的解析规则。
- `assets/logos.json` 保存供应商 SVG 图标，包括源自 Cindy 的品牌图形。`assets/services.json` 保存服务名称和官网链接。

## Antigravity

查询协议与隔离账号校验参考 [Cindy 官方 Antigravity 插件](https://github.com/makecindy/cindy-official-plugins/tree/d5431e113ac08fa36af167d566e6ad50febedebd/cindy-antigravity-acp)，固定提交为 `d5431e113ac08fa36af167d566e6ad50febedebd`，许可证为 Apache-2.0。详见 ANTIGRAVITY.md。

## Magpie

[Magpie](https://github.com/yetone/magpie) 是协作项目。启用 Magpie 模式时，应用通过本机网关读取已配置的账号及其额度，支持按需刷新。
