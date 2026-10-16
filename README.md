<div align="center">
  <img src="frontend/src/assets/silan.png" alt="士兰" width="104" />

  # 士兰智能会议 · livekit_meeting

  **基于 LiveKit 的企业私有化智能会议与纪要平台**
  音视频会议 · 实时 AI 转写 · 会中/历史问答 · AI 纪要 · 分段录制回放 —— 组件全跑在自己的服务器上，数据不出内网。

  [![version](https://img.shields.io/badge/version-v2.8.0-2a6bff?style=flat-square)](frontend/version.json)
  ![React 19](https://img.shields.io/badge/React-19-61dafb?style=flat-square&logo=react&logoColor=black)
  ![Node 22](https://img.shields.io/badge/Node-22-339933?style=flat-square&logo=nodedotjs&logoColor=white)
  ![Python 3.12](https://img.shields.io/badge/Python-3.12-3776ab?style=flat-square&logo=python&logoColor=white)
  ![LiveKit](https://img.shields.io/badge/LiveKit-SFU%20%2B%20Egress-0a0e27?style=flat-square)
  [![CI](https://img.shields.io/badge/CI-GitHub_Actions-888?style=flat-square&logo=githubactions&logoColor=white&link=https://github.com/pickled-pepper-pig/LiveKit_Meeting/actions)](https://github.com/pickled-pepper-pig/LiveKit_Meeting/actions)
</div>

---

## 核心能力

**开会** — 浏览器直接入会（音视频/共享/聊天/举手）；主持人闭麦与结束全员会议，刷新或断线重连不丢主持权；入会凭门户 SSO 身份或主持人邀请凭证签发 join token，特权操作只认验签结果。

**AI 转写** — 每人一条独立链路（浏览器 AEC 后 PCM 直推），逐人归属不串扰；`paraformer-zh-streaming` / `SenseVoiceSmall` 双模型会中热切换不丢话尾；声纹聚类 + 半导体热词纠错；远端回声门控让外放场景不再冒假字幕。

**会议智能** — 会中与纪要详情均可流式提问（按发言人过滤走服务端参数）；长会每约 150 句滚动摘要，问答上下文不断链；纪要自动抽取决策/待办并去重，人工可改，抽取失败带熔断不无限重投。

**录制与回放** — 混音 MP3 跟随会议级转写开关自动启停，落 MinIO；**一场可以有多段**（中途关转写再开各自成段、互不覆盖），详情页播放轴按**会议真实时间**排布，没录到的时段显示为空洞而非把几段压平；句 ↔ 音频双向跳转；转写导出 txt。

**平台与治理** — 工作台 / 纪要管理库 / 纪要详情（正文·转写·问答·提问四页签）/ 发起·加入会议 / 集团概览 / 查阅授权；可见性三级（`full`·`meta`·`none`）+ 申请审批流 + 数据范围按公司收窄；审计日志、Prometheus `/metrics`、SQL Server 持久化全部业务数据。

> 交互原型在仓库根 `会议纪要管理平台_原型_v2.html`，浏览器直接打开即可点。

## 架构

```mermaid
flowchart LR
  BR["浏览器<br/>React + AudioWorklet"]
  FE["plain-frontend :18080<br/>静态页 + 同源反代"]
  TS["token-service :18890<br/>准入签发 · 权限代理 · LLM"]
  GW["audio-gateway :18882<br/>PCM 接收 · 会话 · 持久化"]
  ASR["asr-service :18891<br/>FunASR 双模型 + 声纹"]
  EC["egress-ctl :18889<br/>录制状态机 · presign"]
  LK["LiveKit SFU :18880"]
  EG["Egress Worker"]
  S3[("MinIO")]
  DB[("SQL Server")]

  BR -- "WebRTC" --> LK
  BR -- "/ws/audio PCM" --> GW
  BR -- "/api/*" --> FE
  FE --> TS
  TS -- 内网 --> GW
  TS -- 内网 --> EC
  GW <--> ASR
  LK --> EG
  EG -- "混音推流" --> S3
  EC -- "控制" --> EG
  EC --> S3
  GW --> DB
  EC --> DB
```

| 层 | 端口 | 说明 |
|---|---|---|
| 应用栈（5 个容器） | 18080 · 18890 · 18882 · 18891 · 18889 | 见上图，compose 在 `infra/app/` |
| 音视频底座 | 18880/18881 · UDP 50000-60000 · 18888 · 18380 · 18900/18901 · 18433 | LiveKit / Egress / Redis / MinIO / `mssql-dev`（`infra/livekit/`，长期常驻） |
| 宿主机中继 | 18899 · 18434 · 18500 | `llm-proxy` / `db-relay` / `portal-relay`，见[运维](#运维) |
| 开发前端 | 18173（`wss-proxy` 18443） | vite 热更新；有 mkcert 证书时为 HTTPS |

底座与应用栈刻意分成两个 compose：重建应用容器绝不可能连带删掉数据卷。PostgreSQL(18432) 是底座预留位，当前业务代码未使用。

## 快速开始

### 容器（部署，推荐）

```bash
cd infra/livekit && cp .env.example .env && docker compose up -d && cd ../..
cp infra/app/.env.example infra/app/.env       # 确认 NODE_IP、ASR_MODEL_CACHE、S3_PUBLIC_ENDPOINT
docker compose -f infra/app/docker-compose.yml up -d --build
docker compose -f infra/app/docker-compose.yml ps          # 应全部 healthy(asr 首次加载模型较慢)
```

打开 `http://<服务器>:18080`，两个窗口用不同姓名进同一房间即可体验。表结构由 gateway 首次连库幂等创建。
`plain-frontend` 默认只绑 `127.0.0.1`（`FRONTEND_PUBLISH_HOST` 可覆盖），生产由 Caddy 终结 HTTPS。

日常更新：`scripts/deploy.sh --check` 只做预检（**第一次上服务器先跑这个**），`scripts/deploy.sh` 预检 + 起底座 + 构建应用栈 + 验收。预检占该脚本大半篇幅，因为本系统的失败模式几乎都是"容器全 healthy 但链路不通"，docker 健康检查一条抓不到。

### 宿主机（本地开发）

```bash
for d in token-service audio-gateway egress-ctl; do (cd backend/$d && npm i); done
scripts/start-all.sh            # 拉起全部服务(含三个宿主机中继); 可只起单个: start-all.sh gateway
scripts/status.sh               # 端口 + 容器健康 + 中继进程
scripts/stop-all.sh             # 全部停止
cd frontend && npm run dev      # 热更新 http://localhost:18173
```

容器模式与宿主机模式二选一（端口互斥）。**改完前端，容器模式必须 `build plain-frontend` + `up -d` 才生效** —— `dist` 是构建时烧进镜像的，`scripts/build-frontend.sh` 只更新宿主机那份。

### 前置要求

Node 22（与容器 `node:22-alpine`、CI 三处对齐）· Python 3.12 容器 / 3.9 宿主机 · Docker Compose v2 · ASR 模型权重（首次从 ModelScope 拉，GB 级）· 可达的 LLM API · 可选 `mkcert`（让局域网 IP 也处于安全上下文，否则浏览器拒绝 `getUserMedia`）。

## 配置要点

各服务按 **自身目录 `.env` → 仓库根 `.env`** 顺序读取，完整清单对照各自 `.env.example`。最常碰的：

| 变量 | 位置 | 说明 |
|---|---|---|
| `INTERNAL_TOKEN` | 根 | 内部服务共享密钥；留空 = 全开放，**仅限本机开发** |
| `DB_*` / `DB_ENABLED` / `DB_TABLE_PREFIX` | gateway | 连接与表前缀；`false` 时退化为内存 store |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_PROXY_URL` | token-service | 模型端点；容器直连被 SNI 重置时经 `llm-proxy` 出站 |
| `PORTAL_*` / `INVITE_*` / `ADMIN_IDENTITIES` / `AUDIT_VIEW_TOKEN` | token-service | SSO 兑票、邀请凭证密钥与 TTL、管理员白名单（两条来路都空则恒非管理员）、审计只读口令 |
| `ASR_MAX_SESSIONS` | gateway | ASR 并发上限 = 单房同时转写人数 |
| `S3_PUBLIC_ENDPOINT` | egress-ctl | 会签进试听 URL 交给浏览器解析，跨设备必须填对外可达地址 |

## 权限与准入模型

失败模式全是"静默变宽或变窄"，不报错，所以单列一节并配了 CI 回归。

- **身份只从两个可信来源推导**（[`platformActor`](backend/token-service/src/index.js)）：门户 SSO 快照（含工号与角色）优先，其次 join token 验签结果。请求体 / query 里自报的 `identity`、`operator`、`viewer` **一律不参与鉴权**。
- **入会**（`POST /api/token`）按优先级短路：`internal`（内部令牌）→ `renew`（握着本房间有效令牌，刷新/重连不查台账）→ `invite`（主持人邀请凭证验签，HMAC 自签、房间级、TTL 12h、可复用）→ `member`（该场 `vis=full`：主持人 / 参会名单内 / 有未过期授权 / 该场设 `open` / 管理员）→ `new`（台账里**从没出现过**这个房间名，放行但要求可信身份）。
- 「查无档案」≠「可以进」：散会前常常还没有纪要行，此时按 `new` 放行等于任何登录用户知道房间名就能闯进正在开的会。
- **房间名（入会门票）不再随列表/详情下发**，只能经 `POST /api/platform/minutes/<编号>/join-ticket` 兑换，且只有 `vis=full` 的人换得出票；换不出时涉密与"查无此档"同形，不确认存在。
- 录音读取判据与入会同源但更窄：**不放行 `invite`** —— 邀请是"来开会"的授权，不等于"事后可反复取这场的音频"。

## 测试与 CI

测试是独立可跑的 Node / Python 脚本，不引入框架，文件头注释即用法。两条 workflow 专挑"改错了不会报错"的链路：

| Workflow | 锁住什么 |
|---|---|
| `backend-regression` | 内部服务边界与 WS DoS · 纪要 append/覆盖语义 · SSO 兑票认人 · 录音会议级共享的跨层契约 · 长跑状态回收与容量节流 |
| `voiceprint-regression` | 声纹基线冻结与 audio 泄漏 · 场次隔离与质心 · 观测值三段透传 · 开关下发与 epoch 换场 |

```bash
# 前四条 = CI 集合的抽样, 无需库/LiveKit/模型
node tests/test_internal_auth.mjs
node backend/audio-gateway/tests/test_meeting_ai.mjs
node backend/token-service/tests/test_portal_identity.mjs
node backend/egress-ctl/tests/test_recording_sharing.mjs
# 以下两条暂未纳入 workflow
node backend/egress-ctl/tests/test_recording_multi_segment.mjs      # 一场多段 + 与前端播放轴对账
node frontend/tests/test_transcript_playback.mjs                    # 前端纯函数(轴换算/分段归属)
```

> 宿主机直跑端到端脚本**必须带 `DB_HOST=127.0.0.1`**（`backend/*/.env` 里的 `host.docker.internal` 是给容器用的），漏掉时连库那段抛异常会被 `finally` 里的 `process.exit` 吞掉，只剩一行"结果: N passed"——**看着像通过**。细节见 `.trae/rules/project_rules.md`。

## 运维

```bash
scripts/start-all.sh [服务名]      scripts/stop-all.sh [服务名]      scripts/status.sh
scripts/build-frontend.sh                     # 只出宿主机 dist(不改变容器!)
scripts/backfill-employee-ids.mjs             # 按门户名录回填工号(权限按工号而非姓名判)
```

**踩坑口诀**

| 症状 | 先看这里 |
|---|---|
| 问答/摘要全体 `fetch failed` | `llm-proxy`(:18899) 掉线；别用裸 `node` 起临时前台进程 |
| 过一会儿所有查询报连不上库 | `db-relay`(:18434) 掉线（公司库网段与 Docker Desktop 冲突） |
| 从门户进来永远是匿名 | `portal-relay`(:18500) 掉线，同一手法代拨 |
| 改完前端页面没变 | 先核对**右下角版本号** `vX.Y.Z`：没变是浏览器旧包，变了才是镜像没重建 |
| 容器重启后连不上 redis | 多为 DNS 缓存失效，重启 `livekit-redis` |

三个中继都在 `scripts/services.sh` 清单里，`start-all` 拉起、`stop-all` 收尾、`status` 可见。

## 发版

- 版本号唯一来源 [`frontend/version.json`](frontend/version.json)，页面右下角常显 `vX.Y.Z`；**只改这一处**并打同名 tag。刻意不放 `package.json` —— 那是 `npm ci` 缓存键，改它会让每次发版重拉全量依赖。
- SemVer 必须由提交历史推导（功能走次版本、修复走修订号），发布前先读 [`.trae/skills/livekit-release/SKILL.md`](.trae/skills/livekit-release/SKILL.md)。

## 已知边界

- **认证体系** — 门户 SSO 已是权限判定的唯一可信来源，但平台无独立账号体系，更细的 RBAC 仍依赖门户侧
- **录制知情权** — 录音只由主持人的转写开关启停，顶栏红点与计时对全员常显，入会时的口头/弹窗提示待产品拍板
- **录制资源** — 一场正常并跑 1 路 egress（关→开会产生第 2 路），容器未设资源上限，需要时应补房间级并发上限
- **字幕延迟** — "说完→出字"约 0.5s（p50），安静段"段首→出字"仍有数秒，调优见 asr-service `.env` 的 `SV_*` / `AGG_*`
- **AI 跨纪要检索** — 后端与页面均已实现，入口暂未开放（一处布尔开关 `AI_SEARCH_ENABLED`）

## 许可与依赖

内部项目，不开源分发。依赖 LiveKit（server / client / egress）、FunASR（Paraformer / SenseVoice）与说话人分离模型、MinIO、SQL Server；对外不做二次分发。
