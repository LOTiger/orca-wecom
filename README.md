# oh-my-wecom-bot

把 Orca 智能体接入企业微信。私聊机器人，或在群里 @ 它，就能让它总结文件、看图答疑、设置定时提醒。你也可以在 Orca 里切换机器人，搜索并打开最近的私聊和群聊。

<sub>本插件由社区独立开发，与腾讯或企业微信官方无隶属、合作或背书关系。</sub>

## 界面预览

| 切换机器人与查找会话 | 管理连接与跨设备协作 |
| --- | --- |
| ![最近会话、搜索框和在线机器人列表](docs/screenshots/conversations.png) | ![机器人配对状态及跨设备协作设置](docs/screenshots/settings.png) |

<sub>截图使用示例数据。私聊和群聊可直接连接企业微信，只有跨设备协作需要自建中转站。</sub>

## 功能与部署范围

- 群聊会话被回收时，插件核对请求及原群绑定后再发送最终答复。主人私聊的后台事项可独立跟踪 24 小时。跟踪依赖 macOS 的 SQLite 工具，以只读方式查询本机 Orca 当前主人会话的记录。Orca 存储格式变化可能影响该功能。
- 基础收发直接连接企业微信，无需自建中转站。跨设备发现、同群点名、讨论和日会可使用仓库内的 [自建 WSS 中转站](relay/README.md)。服务端可单独部署，不需要 Orca 或企业微信凭据。
- 主持端从 `~/.config/orca-wecom-community/daily-rosters.json` 读取日会名单，按定时任务、机器人、会话及群绑定。可用 [主持端配置工具](relay/README.md#主持端名单) 生成。开场确认后并行邀请，首分钟复查迟到成员，约三分钟后汇总。只参会的设备无需绑定。未绑定的任务仍可能按开场中明确的点名转交，引用块内的点名会被忽略。
- `acceptance/loopback.mjs` 模拟企业微信连接，仅用于本机验收。可选工单模块通过本机套接字通信，两者都不能用作跨设备中转站。

## 安装与配对

适用于 macOS 和 Orca 1.4.248 及以上版本。当前实现使用 `/opt/homebrew/bin/orca`，请先确认该命令可用。运行所需的企业微信 SDK 已打包在 `src/sdk.mjs` 中。

1. 在企业微信中创建使用长连接的智能机器人，取得 Bot ID 和 Secret。
2. 在仓库根目录执行 `orca plugin install .`，检查 Orca 显示的权限并按提示完成安装。
3. 在 Orca 的「企业微信机器人」面板打开「连接设置」→「添加机器人」，选择本机智能体，填写 Bot ID 和 Secret，点击「保存并开始配对」。在企业微信私聊机器人完成主人配对。
4. 在私聊中发送「三分钟后提醒我喝水」验证连接。提醒需要电脑保持唤醒、Orca 运行且机器人在线。

## 数据和权限

插件以受信任的 worker 运行。接入的消息会交给所选智能体，它可以使用自己的工具、文件和账户权限。建议为群聊配置权限受限的独立智能体。

主人私聊使用 Home，其他私聊按成员、群聊按群分别建立会话。不同会话仍可能共享智能体记忆和文件。群回复、群提醒和回传的文件对群成员可见。启用跨设备协作时，参与的机器人可能收到当前问题和引用内容。

连接凭据由 Orca 的密钥存储管理。为读取本机会话中的只读上下文，插件会在 macOS 上读取 `~/Library/Application Support/orca/orca-runtime.json` 中的本地连接信息，并通过本机 Unix socket 调用只读的 `agentSession.history`。社区版使用 Orca 公开的异步提问方式转发答案，不调用变更问题答案的私有 RPC。Orca 原生问题卡仍需在 Orca 窗口中回答。生成图片仅从 `~/.codex/generated_images` 读取符合当前会话的 PNG。会话由 Orca 管理，附件暂存在 `~/Library/Caches/orca-wecom/`。请勿将真实配置、聊天记录或运行日志提交到仓库。

## 可选集成

- 插件 ID 为 `lotiger-wecom`。安装后需要重新配对。请避免多个实例同时连接同一个机器人。
- 成员可在面板手动命名。`src/directory.mjs` 默认不查询外部通讯录。
- 跨设备协作需要另行部署兼容的中转服务，并在面板配置连接地址。连接密钥由部署者自行生成。仓库不含签名发布服务或更新公钥。升级请使用 Orca 的插件目录或本地面板。社区版不包含独立自更新器。
- 外部工单集成默认关闭。仅在明确授权后，为 Orca 进程配置 `ORCA_WECOM_TICKETING_REPO` 并使用名为 `工单助手` 的智能体。该功能依赖本机已登录的 工单 CLI 和 Homebrew 路径下的 Node.js。工单状态可能回传到发起会话。

## 开发与验证

使用支持 WebSocket 和 Zstandard 的 Node.js 24+ 和 Orca CLI。以下命令在仓库根目录运行。测试使用模拟消息，回环验收只连接本机。请保持 `SES_READONLY_SAMPLES` 和 `ORCA_WECOM_TICKETING_REPO` 未设置。

```sh
npm ci --ignore-scripts
orca plugin types .
npm run check
npm test
npm run test:loopback
```

入口为 `src/worker.mjs`，面板为 `src/panel.tsx`。开发依赖 ws 用于回环验收。打包的第三方代码保留其原有版权及许可声明。

## 版本与维护

本仓库接收经过检查的通用快照。主分支可能包含尚未发布的功能。正式发布后才会为对应的快照添加版本标签。请先在独立分支提交建议，避免直接修改同步分支。主分支出现独立改动时，同步会暂停，等待维护者核对。

运行 `npm run verify` 可依次检查插件、模拟企业微信回传、验证本机 WSS 中转和名单配置。先在仓库根目录和 `relay/` 分别执行 `npm ci --ignore-scripts`，再在根目录执行 `orca plugin types .`。中转测试需要 OpenSSL 3。测试不会连接真实企业微信群。
