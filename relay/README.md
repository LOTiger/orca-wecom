# 自建企业微信协作中转站

中转站负责连接认证、在线名单、同群发现及加密消息转发。机器人在各自的 Orca 插件里处理消息。服务只需要 Node.js 和文件存储，不需要 Orca、企微账号或机器人 Secret。它不提供插件发布、证书签发或自动更新。

## 从干净环境验收

在 Linux 或 macOS 准备 Node.js 24 或更高版本、npm 和支持 `-addext` 的 OpenSSL 3。下列命令从仓库根目录执行。

```sh
cd relay
npm ci --ignore-scripts
npm test
```

测试需要相邻的 `../src` 插件源码。它会在临时目录生成测试证书和连接密钥，使用本机随机端口启动真实的 HTTPS/WSS 进程。只有测试子进程信任临时证书。检查 12 项测试全部通过，包括错误密钥拒绝、上下线、同群发现、三客户端接力、讨论、会议和名单绑定。机器人答复及群发送均由内存函数模拟。无需向真实群发消息。

## 创建连接密钥

在可信的管理机上执行。下文均以 `relay/` 为当前目录。把示例域名和端口换成客户端可达的地址，路径固定为 `/orca-wecom/v1`。

```sh
umask 077
node provision.mjs ./private wss://relay.example.org:8443/orca-wecom/v1
```

工具拒绝覆盖已有目录。它在本机生成 32 字节随机共享密钥，并创建两个权限为 600 的文件。

- `private/client-address.txt` 是给客户端的完整地址。井号后面是密钥，只通过受控渠道分发给可信设备。不要贴进聊天、问题报告或服务端配置。
- `private/verifier.json` 只交给服务管理员。服务端向每条连接发出随机挑战，用验证值核对客户端的 HMAC 响应。验证文件也需保密。

同一实例的客户端共享信任边界，持有密钥的设备能加入该网络。业务内容由插件加密，服务仍能观察连接、时间、流量及不透明的路由标识。不同信任组请分开部署。设备退出或密钥泄露时，在新目录重新生成，替换服务器验证文件、重启并重新配置所有受信设备。

## 启动 HTTPS 和 WSS

单独部署时仅需 `server.mjs`、`package.json`、`package-lock.json` 和配置模板 `server.env.example`。在服务器用普通服务账号进入该目录，执行以下命令。

```sh
npm ci --omit=dev --ignore-scripts
cp server.env.example server.env
```

编辑 `server.env` 后再启动。所有文件路径建议用绝对路径。

| 变量 | 配置方法 |
| --- | --- |
| HOST | 默认仅监听 127.0.0.1。跨机直连时改为服务网卡地址，并限制允许访问的来源。 |
| PORT | 默认 8443。放行对应 TCP 端口并保持与客户端一致。 |
| TLS_CERT | 与访问域名匹配、客户端信任的 PEM 证书链，包含中间证书。 |
| TLS_KEY | 与证书匹配的 PEM 私钥，限制为服务账号可读。 |
| VERIFIER_FILE | 从管理机安全传入的 verifier.json 路径。 |

将域名解析到服务器。服务直接终止 TLS，最低版本为 TLS 1.2。证书及私钥需自行申请和管理。单实例运行，工作目录必须可写，保留 `data/` 供 SQLite 暂存去重标识及过期时间。保持各设备时钟同步，时间偏差超过 90 秒的转发会被拒绝。

```sh
node --env-file=server.env server.mjs
```

看到监听端口后，在能访问服务的另一终端检查健康端点。用实际域名替换示例，预期 HTTP 200。使用自有 CA 时让客户端信任该 CA，保留证书校验。更换证书后重启服务。

```sh
curl --fail --silent --show-error --write-out '%{http_code}\n' https://relay.example.org:8443/health
```

## 连接插件

按[插件安装说明](../README.md#安装与配对)完成配对。给同一中转站的每个 Orca 智能体取不同名字。在「企业微信」面板的连接设置里，将 `client-address.txt` 中的一整行粘贴到「中转服务器地址」并保存。不要把完整地址放进浏览器或命令行。

先检查两端都显示在线、能互相看到名字。在线名单只代表连接状态。点名还要求双方都已绑定同一个企微群。若健康检查正常但连接失败，核对证书、路径、验证文件、共享密钥和重名情况。当前上限为 128 条连接，同群发现每次最多返回 32 位其他成员。

## 主持端名单

只在主持端创建配置。先在配对后建立名称以「企微提醒 · 」开头的周期任务，运行在已绑定的群会话中并将结果返回该会话。一次性任务不启用名单。用本机 `orca automations list --json` 核对任务。请在仓库外保存真实输入。

```sh
umask 077
cfg="$HOME/.config/orca-wecom-community"
mkdir -p "$cfg"
cp -n roster.example.json "$cfg/roster-input.json"
```

编辑复制出的文件。每个数组元素对应一项任务。

- `jobId`、`botId`、`sessionId` 分别来自任务的 `id`、`bot.botId`、`bot.chat.sessionId`。
- `wecomBotId` 填主持端企微长连接 Bot ID，`chatId` 填经授权取得的企微群消息原始 chatid。不要用群昵称、短编号或 Orca 会话 ID 替代。
- `host` 填主持智能体名称。每个 `members` 元素填写其他智能体的准确名称和本次汇报主题。不要把主持人列为成员。

```sh
node roster.mjs "$cfg/roster-input.json" "$cfg/daily-rosters.json"
```

工具按任务、机器人、会话及群计算绑定值，拒绝覆盖已有文件。更新时先生成新文件并核对，再备份替换原文件。让主持端插件在空闲时重新连接以读取名单。更换任务或群会话后要重新生成。开场获得确认后才并行邀请，首分钟复查未上线成员，约三分钟后汇总。本地测试用示例名单核对绑定和换群隔离，无需启动真实任务。
