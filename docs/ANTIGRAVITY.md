# Antigravity 额度

来源：Cindy 官方插件 `cindy-antigravity-acp`，固定提交 [`d5431e113ac08fa36af167d566e6ad50febedebd`](https://github.com/makecindy/cindy-official-plugins/tree/d5431e113ac08fa36af167d566e6ad50febedebd/cindy-antigravity-acp)，Apache-2.0，Copyright 2026 XD Inc.。

## 直接连接

1. 安装官方 Antigravity CLI，在终端运行 `agy` 并完成登录。
2. 在「额度概览」中打开账号管理，选择已发现的本机账号，或手动添加 Antigravity。应用会在 PATH、`~/.agy/bin` 和常见安装目录查找 `agy`。若未找到，可指定 CLI 的绝对路径。
3. 使用默认登录时，将账号目录留空。如使用隔离账号，请选择已有的、已通过验证的账号根目录，目录下应包含 `.gemini/antigravity-cli`。带有 `cindy-isolation-unverified` 标记的目录不会用于查询。

## 查询与解析

`DirectLocal.swift` 使用以下命令查询额度，超时为 12 秒。

```sh
agy --settings '{"useG1Credits":false}' --output-format json --print /usage
```

`DirectQuota.swift` 只接受成功且 `num_turns` 为零的 `usage` 响应。应用根据模型组和周期显示剩余百分比与重置时间，跳过禁用项和无效数据，最多保留 24 个窗口。查询失败时，在当前会话中保留已有结果并标记为缓存。

## Magpie 模式

开启 Magpie 模式后，账号由 Magpie 管理。Cindy Status 读取本机网关的额度，并对标记为按需读取的供应商发起刷新。同一供应商两次按需刷新至少间隔 5 分钟。
