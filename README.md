# Meeting — 网页会议系统（阶段 2 Demo）

基于 **mediasoup (SFU)** 的多人音视频会议 Demo。目标是跑通 WebRTC 全流程，
吃透 mediasoup 的 Worker / Router / Transport / Producer / Consumer 模型——这是后续
多 Worker、跨节点级联、数百人房间的地基。

**阶段 2 在阶段 1（多人音视频）基础上新增：**

- **Simulcast**：摄像头一路上行编三档（~150k / 500k / 1500k），SFU 按订阅者带宽转发合适层
- **屏幕共享**：`getDisplayMedia` 独立 producer，渲染为整行大瓦片，`contentHint='detail'` 优化文字清晰度
- **活跃发言者检测**：Router 的 `AudioLevelObserver` 检测最响音频源，前端给对应画面加绿色高亮边框
- **文字聊天**：走信令通道广播，消息用 `textContent` 渲染防 XSS，服务端限长 500 字

## 架构

```
浏览器 (mediasoup-client)                服务端 (Node.js)
┌─────────────────────┐   WebSocket    ┌──────────────────────┐
│  Device             │◄──── /ws ─────►│  信令 (index.js)      │
│  sendTransport ─────┼── 媒体(UDP) ──►│  mediasoup Worker     │
│  recvTransport ◄────┼── 媒体(UDP) ───┤    └─ Router          │
└─────────────────────┘                │        ├─ Producers   │
                                        │        └─ Consumers   │
                                        └──────────────────────┘
```

- **1 个 Worker + 1 个 Router**：所有人在同一个房间 `demo` 里。
- **信令走 WebSocket**（可靠有序），**媒体走 mediasoup 的 WebRtcTransport**（UDP/TCP）。
- 每个 peer 有两条 Transport：`send`（上行，发布自己的音视频）和 `recv`（下行，消费别人的）。

### 媒体流转全流程

1. 客户端连接 WS → 服务端回 `welcome`（peerId + Router 能力 + 房间现有成员）
2. 客户端用 Router 能力 `load` 一个 Device
3. `getUserMedia` 采集摄像头 + 麦克风
4. 创建 send / recv 两条 WebRtcTransport，完成 DTLS 握手（`connectTransport`）
5. `getProducers` 拉取房间已有的流，逐个 `consume`
6. `produce` 发布本地音视频 → 服务端向其他人广播 `newProducer`
7. 其他人收到 `newProducer` → `consume` → `resumeConsumer` 开始收流

## 目录结构

```
meeting/
├── server/                        # Node.js 信令 + mediasoup（纯 JS，无构建步骤）
│   ├── src/
│   │   ├── config.js      # 端口、Worker、Router codec、Transport 配置
│   │   ├── mediasoup.js   # 启动 Worker/Router，创建 WebRtcTransport
│   │   ├── room.js        # Room / Peer 内存模型（transports/producers/consumers）
│   │   └── index.js       # HTTP 静态服务 + WebSocket 信令入口（核心）
│   └── vendor/
│       └── mediasoup-worker.exe   # 预编译 worker 二进制（手动下载）
└── client/                        # Vite + TypeScript + mediasoup-client
    ├── index.html         # UI（昵称、加入、摄像头/麦克风开关、视频网格）
    ├── vite.config.ts     # 把 /ws 代理到服务端 :3000
    └── src/
        ├── signaling.ts   # WS 客户端：请求/响应 Promise 化 + 通知回调
        └── main.ts        # Device、Transport、produce/consume、瓦片渲染
```

## 运行

需要 **两个终端**。

### 1. 启动服务端（信令 + mediasoup）

```bash
cd server
npm install      # 已装可跳过
npm run dev      # node --watch，改动自动重启
```

> 🔐 信令鉴权用 HS256 JWT 签名。本地 demo 不设 `JWT_SECRET` 会用内置的不安全
> 默认密钥并打印告警；**生产必须**设置：`JWT_SECRET=<强随机串> npm start`
> （可选 `JWT_TTL_SEC` 调 token 有效期，默认 12 小时）。

看到以下输出即正常：

```
[mediasoup] worker pid=xxxxx router=xxxxxxxx ready
[http] listening on http://localhost:3000
[ws]   signaling on ws://localhost:3000/ws
```

### 2. 启动客户端（Vite 开发服务器）

```bash
cd client
npm install      # 已装可跳过
npm run dev      # 默认 http://localhost:5173
```

打开 Vite 打印的地址。Vite 已配置把 `/ws` 代理到服务端 :3000，客户端用同源 `ws://`
即可，无需处理跨域。

### 局域网 / 多设备测试（HTTPS + WSS）

浏览器只在 **localhost** 或 **HTTPS** 下开放 `getUserMedia`。用局域网 IP（如
`http://192.168.x.x`）访问时摄像头/麦克风会被拒，需启用 TLS。

1. 复制环境变量模板并生成自签证书（`.env.example` 内含 mkcert / openssl 两种方式）：
   ```bash
   cp .env.example .env
   # 用 openssl 为例：
   mkdir -p certs
   openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
     -keyout certs/key.pem -out certs/cert.pem \
     -subj "/CN=localhost" \
     -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
   ```
2. 在 `.env` 里填 `TLS_CERT=certs/cert.pem`、`TLS_KEY=certs/key.pem`。
3. 服务端和客户端读同一组变量启动（TLS_CERT/TLS_KEY 存在即自动切到 https/wss）：
   ```bash
   # 服务端
   cd server && export TLS_CERT=../certs/cert.pem TLS_KEY=../certs/key.pem && npm start
   # 客户端 dev
   cd client && export TLS_CERT=../certs/cert.pem TLS_KEY=../certs/key.pem && npm run dev
   ```
   自签证书浏览器会提示"不安全"，点继续即可；用 mkcert 则无警告。客户端会根据页面
   协议自动选择 `wss://`，无需改代码。

### 3. 测试多人通话

- 在浏览器打开 **两个及以上标签页**
- 每个标签页点「加入会议」，允许摄像头/麦克风权限
- 应能互相看到画面、听到声音；「关闭摄像头 / 麦克风」实时生效

> ⚠️ 同机多标签页可直接用 localhost 验证。跨设备/局域网测试见上面的
> 「局域网 / 多设备测试（HTTPS + WSS）」小节。

## 信令协议（阶段 1）

WebSocket 上的 JSON。两种消息形态：

- **请求**：`{ id, action, data, token }` → 服务端回 `{ id, response:true, data|error }`
- **通知**：`{ action, data }`（服务端主动推送，无 id）

> **鉴权**：`joinRoom` 是唯一免 token 的请求，成功后返回一枚 HS256 JWT
> （claims：`sub`=peerId、`roomId`、`role`=host/guest、`iat`/`exp`）。客户端把它
> 挂到之后每条请求的 `token` 字段，服务端校验签名 + 过期 + peer/room 一致，
> 不通过则回 `unauthorized`。主持人易位时给新主持人补发 `role:host` 的新 token。
> 这是为阶段 3「Redis 房间路由、信令水平扩展」铺路的无状态校验。

| action | 方向 | 说明 |
|--------|------|------|
| `joinRoom` | C→S | 创建/加入房间，返回 welcome（peerId + hostId + Router 能力 + 成员 + JWT `token`） |
| `getRouterRtpCapabilities` | C→S | 获取 Router 能力（与 welcome 冗余，保留对称） |
| `createWebRtcTransport` | C→S | 创建收/发 Transport，返回 ICE/DTLS 参数 |
| `connectTransport` | C→S | DTLS 握手 |
| `produce` | C→S | 发布本地音/视频轨，返回 producerId |
| `consume` | C→S | 订阅某 producer（服务端创建 paused 的 consumer） |
| `resumeConsumer` | C→S | 恢复消费（先建后恢复，避免丢首帧） |
| `getProducers` | C→S | 拉取房间内其他人已有的 producer 列表（含 mediaType） |
| `setDisplayName` | C→S | 设置昵称 |
| `closeProducer` | C→S | 关闭指定 producer（停止屏幕共享用） |
| `chatMessage` | C→S | 发送聊天消息（服务端广播给其他人） |
| `raiseHand` | C→S | 举手 / 放手，服务端广播 `handChanged` |
| `muteAll` | C→S | 仅主持人：请求全体静音，广播 `mutedByHost` |
| `peerJoined` / `peerLeft` / `peerUpdated` | S→C | 成员进出/更新 |
| `hostChanged` | S→C | 主持人易位（给新主持人附带刷新后的 `token`） |
| `newProducer` | S→C | 有新流可消费（含 mediaType：cam/mic/screen） |
| `producerClosed` | S→C | 某路流结束（如停止屏幕共享），拆除对应瓦片 |
| `activeSpeaker` | S→C | 当前最响的说话者 peerId（null 表示静默） |
| `chatMessage` | S→C | 收到他人聊天消息 |
| `consumerClosed` | S→C | 源流关闭，拆除对应 consumer |

## 关于 mediasoup worker 二进制

`server/vendor/mediasoup-worker.exe` 是手动下载的 win32-x64 预编译二进制。
[server/src/config.js](server/src/config.js) 在启动时把 `MEDIASOUP_WORKER_BIN` 指向它，
因此 mediasoup **既不下载也不本地编译**，安装和运行都不依赖网络 / C++ 工具链。

换平台（Linux/macOS）时需换对应平台的二进制，或在能联网的环境让 npm 自动下载。

## 已知边界

- 多房间 + 会议号 + JWT 鉴权已支持；**会议密码**尚未实现（留待后续）
- JWT 校验目前只在同一条 WS 连接内使用（尚无跨节点场景）；无 token 刷新/吊销
- 无 TURN，仅 localhost 回环，跨公网连不通
- 单 Worker、单 Router（多 Worker + PipeTransport 留到阶段 3）
- Simulcast 已开启，但**未按窗口大小动态选层**——consumer 默认订阅最高层
- 活跃发言者只做**高亮提示**，未做「只订阅活跃流」的大规模筛选
- 屏幕共享每人同时一路
- 无录制

## 下一步（阶段 3）

- 多 Worker 进程池 + PipeTransport 跨 Worker 互通
- ✅ 多房间 + 会议号 + JWT 鉴权（**会议密码**待补）
- Redis 房间路由，信令水平扩展
- 按订阅者窗口大小动态 `setPreferredLayers` 选层
- 数百人房间：只订阅「活跃发言者 + 主屏」少数几路视频
