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

**平台与治理** — 工作台 / 纪要管理库 / 纪要详情（正文·转写·问答·提问四页签）/ 发起·加入会议 / 集团概览 / 查阅授权；会议室台账、预约日历与「我的会议」（三者读写全部直连内部门户库里的泛微 e-cology 镜像表；台账写只落本侧自有表 `meeting_room_local`，会议登记写镜像表 `meeting_booking(+_member)` 内本侧自造的负数编号行，支持「无 / 按天」两种周期、按天可跳天登记，四张表的 DDL 不归本仓）；可见性三级（`full`·`meta`·`none`）+ 申请审批流 + 数据范围按公司收窄；审计日志、Prometheus `/metrics`、SQL Server 持久化全部业务数据。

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
| `PORTAL_DB_*` | token-service | 会议室三页直连内部门户库（`SilanPortalTest`）的连接参数：`HOST` / `USER` / `PASSWORD` 三项任一为空该组端点回 503 并点名缺哪一项。容器内 macOS 须填中继地址 `host.docker.internal:18435`（`scripts/services.sh` 的 `portal-db-relay`），服务器侧可直拨真实地址 |
| `MEETING_PUBLIC_URL` | token-service | 邀请通知里那条会议直链的对外前缀（按环境覆盖） |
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
- **会议室（三页读写全部直连门户库）** — 三条读与四条写（台账两条、会议两条）由 token-service 直连内部门户库完成，不经任何 Java 后端：房间台账读 `dbo.meeting_room` + `dbo.meeting_room_local`（实测 193 间、9 个归属区域，其中在用 130 间），预约占用读 `dbo.meeting_booking`（一条预约 × 一间房一行，实测窗口内在册 1.82 万行），参与人读 `dbo.meeting_booking_member`（同一条预约的与会名单按人拆行，实测 23880 行 / 2277 人 / 覆盖 12890 条预约）；台账写只落 `dbo.meeting_room_local` 一张本侧自有表，会议登记写 `dbo.meeting_booking` 与 `dbo.meeting_booking_member` 内**本侧自造的负数编号行**（见下方「会议的本侧登记」）。**四张表的 DDL 不归本仓**——建表与改列一律由 `silan-public-page` 的 `sql/system/meeting/` 与 Bytebase 工单发起，本平台不产出任何 DDL 变更（运行期对门户库只有查询、`meeting_room_local` 的写入、`meeting_booking(+_member)` 内负编号行的插入与软删四种语句）。这份结构在本仓另有一份**灾备副本** `backend/token-service/sql/portal-meeting-schema.sql`——逐字抄自上述门户脚本，含四张表的建表、后加列与索引，并在文件头列出本仓的三个消费方。它不是变更单，只在两种场合用：门户库整体重建或新搭一套联调库时一次性建表、门户侧改列后比对列形态。留这一份的理由是门户项目一旦停止维护，本仓不能连自己依赖的表长什么样都无从查证。表结构变更必须同时通知本仓：那侧的统一资源台账视图与园区码补算任务、本仓的这些语句与两个同步脚本共用同一份 schema，本侧改列而对方未跟，表现是「那边存得下、这边报「对象名无效 / 列名无效」」；缺表或缺列在本仓不是含糊的 502，而是点名「表结构与本服务所依赖的不一致、重试无效」的 503，SQL 原文随报文的 `detail` 下发但不展示给用户。**判据本身现在只有本仓这一份**——对侧那三条接口、两份 Mapper XML 与相关实体已随代理链路一并摘除，`roomBookingStore.js` 与 `roomBookingLogic.js` 即唯一存放处，改这里就是改判据。门户库整体不可达时只有这三页回 502/503，开会、纪要、录音、问答等其余能力不受影响（它们在另一个库、另一个进程），连接池的池级异步错误另有监听收住，不会以未捕获异常的形式带走整个 token-service。镜像由 `scripts/sync-ecology-rooms.mjs` 与 `scripts/sync-ecology-bookings.mjs` 人工执行同步（均不带 `--apply` 即只做预演，预演与落库共用同一段语句、差别只在收尾提交还是回滚；后者在同一事务内同时维护预约表与参与人表），房间内容的维护落点仍在泛微 e-cology 侧。房间清单与占用条目必须同源，日历按「条目 deviceId === 清单 id」成组，编号不同源就得到一张全空的表——两条语句的编号都折算成 `varchar` 后下发，这是全链路最吃紧的一条约束。预约镜像只搬泛微已落成单日/跨天的记录（泛微把循环预约的每次召开另落一条），往前只保留当天起两个自然月、过期行置软删标志。与会名单在源表是 CLOB 串（列 `HRMMEMBERS`），同步按人拆行并把每个编号换成姓名一起落库（姓名取自 `SLECOLOGY.HRMRESOURCE.LASTNAME`，与预约人姓名同一来源），「我的会议」条目的 `joiners` 即这份名单、其中不含登记人本人。
- **预约日历三档视图（周 / 日 / 月）** — 三档共用同一次取数与同一套筛选（房名单选下拉、只看有占用的房间），换档不发新请求，否则"周里的数与月里的数不是一份"就没法回答。周档 28 行 × 7 天在格子里摆会议条目；日档走时间轴；月档是 6×7 的**月历格**（与「我的会议」共用 `MonthCalendar` 那套格子，周一起始）—— 每格列当天各场会，一行 = 一间房的一场会，**条目底色按房间**（"这一整月哪几间房在反复出现"是月历独有的一问，没有别的列可依附，只能靠颜色；同色即同房，跨格追排期不必逐条读房名），**行首一枚数字徽标 = 这间房当天的第几场**（同一间房的条目按开始时刻编号，与格内显示顺序无关；同一个数字全表同一个色，色板 5 档、第 6 场起回环，那时以数字为准）；一天最多摊开 `MONTH_CELL_MAX` 条、其余点「+N 条」在格内就地展开（展开高度有上限：实测单日最多 85 条，全摊开会顶到天花板、让同一行的其余六格跟着变空），条目悬停出详情（自己的走 `detailLines` 且可点开弹窗、别人的走 `chipLines` 只悬停不给手型），点格子的日期数字切到那一天的日视图，**点格内空白处则唤起「登记会议」并预填那一天**（同一格两个手势各落一处，靠 `closest` 把日期数字、条目与「+N 条」各自原有的点击摘出去；全空的格子另写一句灰色「点这里登记会议」兜底，光靠手型变化没人看得见。跨月补白格与整日已过去的格子不给这个手势），顶部「房名」筛到只剩一间时顺手把那间一并预填，没筛或筛了多间时房间留空让人自己挑 —— 这一格答的是"这一天"、不是"这间房这一天"，替人猜一间会把会订到别的房上去）；**日视图逐格可点 —— 一格 = 半小时，落点同时给出房间、日期与那一刻**（空着的格子悬停染灰、给手型，点击即按那一格的起点开一小时；被占用条压住的格子不参与，免得点下去只换来一句"这一时段已被占用"。线仍画在轨道背景上、格子透明，只有可订的那天逐格出 DOM），点色块仍是看详情，整日已过去的那天同样不给这个手势；月档不参与「只看有占用的房间」筛选（空白格回答的正是"这天订不进去"），房名轴由顶部那个单选下拉承担，筛到一间房后的空态说的是"这间房这个月空"而不是"这个月没人订"。**预约日历左侧那一列（房名列）的悬停卡贴在「会议室」列的右侧**（`tip.show` 的第三参 `"row"`，落点类名 `at-row`）—— 一整列的卡都落在同一个 x 上，鼠标在同一行里挪动卡不再上下跳，列表末行的卡也不会被视口下缘裁掉，箭头从卡的左缘指向那一列；列右边放不下整张卡时卡片左移夹回视口，箭头仍留在左缘。**格子里的会议条目不走这一套**，仍按默认上下摆 —— 那里横向空间是画格子用的，贴列右会压住同格或同行的会议名，而会议名正是格子里唯一要看的东西。月档的数只在表上方那行汇总里（总条数 / 分布在几天 / 单日最多那天），与格子里的条目同一份来源，每格不另给合计。文案随区间是否含今天切换：标题说「本周占用 / 该周 / 今天 / 当日 / 本月 / 该月」，不落在今天时把那段的日期本身摆进标题；`‹ 跳转 ›` 中间那个按钮写的是当下那一档的说法（本周 / 今天 / 本月），因为它拨回的是"今天"、落点却是那一档的整段。顶部「区间内 N 条占用」只算**画出来的这批房**：占用接口按区间返回全公司房间，实测同一周全量 922 条、真落在本区域格子里的是 182 条，两个数并排出现就会被读成接口少给了。
- **会议室照片（只读展示，一次性搬运）** — 照片本体取不到泛微库：镜像表的 `images` 列只有 `IMAGEFILE` 的数字编号，`FILEREALPATH` 指向 OA 服务器磁盘、BLOB 经 openquery 链路拿不到正文（实测）。搬运经泛微会议室「使用情况」报表接口逐间取回 `img` 数组里的下载链接（该接口与链接都要登录态，仅作一次性搬运、不做自动刷新），图片本体压到长边 ≤1600 的 jpeg 后上传到对象存储（与门户头像同一实例、同一桶，取值见门户 `common-external.yml` 的 `oss` 段），对象键 `meeting-room/<泛微房间编号>/<张序>.jpg`，桶对匿名只读开放直链。直链落在门户库的本仓自管列 `dbo.meeting_room.image_urls`（逗号分隔、顺序与 `images` 一致；`scripts/sync-ecology-rooms.mjs` 的列清单不含它，逐轮同步不覆盖），读取链路是本服务直连该列、两条信封（日历清单与台账行）都原样透出逗号串（**不在服务层拆分**，避免一边数组一边字符串）→ 前端一处 `roomImgs()` 拆分。展示位两处：「预约日历」左列房名的悬停卡在卡顶放主图（尺寸在样式里写死，否则图片加载完成前高度为 0 会让卡片先按无图摆好、图回来后撑开压住标签）；「会议室管理」在会议室名后加「照片」列给缩略图、点开在**本页弹窗**看大图（跳新标签会把人从台账里甩出去，关回来找回刚才那间房的成本比照片本身还高），多张时在图角标张数、弹窗下方给一排小图切换当前那张描一圈（实测一间房最多三张，不做翻页控件）。实测在用 28 间里 27 间有图（无图的只有「滨江一楼前台后面接待室(二)」），「本侧没搬到货」与「泛微本就没图」在页面上同形，都是不渲染照片区，不写「该房无照片」。
- **「我的会议」的归户口径** — 当前登录人的泛微人员编号出自**门户兑票载荷**（`PortalIdentityVo.oaId`，源头是门户 `sys_user.oa_id` 那一列，由门户主应用的 OA 同步链路写入），本服务把它存进身份快照后据此归户；本平台不读 `sys_user`，也不接受请求传参指定编号——那条路由能指定他人编号的一刻，就从「看自己的会」变成了「看任意人的日程」。该编号与预约镜像的 `creater_id`、参与人镜像的 `person_id` 同一套编号；命中「预约人 ∪ 参与人」两支之一即算与本人相关，一律按编号比对、不按姓名（实测 16 个姓名下挂了 2~3 个不同编号，按姓名会把别人的预约归到他名下）。覆盖面受源侧登记制约：实测 66% 的预约登记了与会名单，其余 34% 只按预约人命中；未维护 `oa_id` 的门户账号「我的会议」恒为空列表（服务端不报错、也不回 401，页面空态写明两种成因）。三处入口（侧栏、路由、直达链接落点）由前端一处布尔开关 `ROOM_MINE_ENABLED` 统一控制。
- **会议详情（「我的会议」悬停即得，「预约日历」悬停加点击弹窗）** — 两张悬停卡的字段集都对齐泛微 e-cology「会议室使用情况」页的卡：会议名称 / 应到人数 / 召集人 / 开始时间 / 结束时间（字段名逐字对齐，为的是拿这块卡能直接对上 OA 里看到的）。差别在末尾：**自己的会**（出自「我的会议」那条按人收窄的取数）补一行本平台特有的「我的身份」；**别人的占用条**不给这一行 —— 那条链路按定义就不是自己的会，写了恒为空，首行改给「房名　日期 时段」（月历一格里横着几间房，光看会议名认不出是哪间）。「周期」那一行已从别人的卡上撤下（镜像链路恒为「无」，白占一行），备注只在有内容时出现。泛微卡上的「联系人」在本侧镜像没有对应列，宁缺不造。应到人数取 `member_count`，两条链路共用同一段 select 片段、都带这一列（实测周档 22 根别人的条全部取到数字）；源侧未统计时该列为 NULL，卡上显示「未登记」而不是省略整行或折算成 0。详情弹窗给全量：日期与星期、时段与时长、会议室、区域、登记人、与会人姓名、泛微预约编号与 OA 流程单号。拼装收口在 `roomBookingShared.jsx`：`detailLines` + `useDetailHoverTip` 出自绘的即时悬停卡（深色卡片、鼠标进入即出；不用原生 title，因其约一秒的驻留延迟在快速扫读时等于"没反应"。两页悬停内容逐字同源），`BookingDetail` 出弹窗（预约日历上自己的条目点击后弹）。**两页的可见判据相同**：一律以「我的会议」那条按人收窄的取数为准 —— 日历额外调一次那个接口，把结果按「预约编号 + 房间 + 归属日」建索引，一根占用条查得到才给详情弹窗与悬停详情（查不到即别人的会，连手型都不给，悬停只有全体链路上有的字段）；「我的会议」的条目本就出自那份取数，月格与清单行整条悬停即详情、不设点击。「我的会议」改悬停后条目不再可点，样式上同步撤下手型与聚焦态。日历仍按全体占用画图，这份数据只管"是不是我的"，否则日历会退化成只看自己那几间房。详情不提供按编号另取的接口：开了那条口，"只能看自己的会"就只剩前端自觉。
- **三个会议室页面只展示「士兰微」一个区域** — 预约日历、我的会议、会议室管理共同读 `roomBookingShared.jsx` 里的 `VISIBLE_AREA` 一处常量，判据是台账区域列的原文精确相等（实测 193 间分在 9 个区域，「士兰微」这一档 37 间在册、28 间在用，其余是厦门区 66、杭州区 29 等并列区域，按前缀或包含匹配会把厦门、成都一并圈进来）。既然只剩一个区域，**区域筛选下拉、「会议室管理」的区域列与区域统计一并撤下**，改为在计数行写明「只展示士兰微」。「我的会议」也按同一条收口，代价是名下有会但都在别的园区时该月会显示为空 —— 那种空单列一种文案说明"不是没订到，是本页有意不看那个园区"，与"整月没有预约""账号没绑人员编号"三种空分开讲。这是**展示范围**而不是数据可见性边界：接口仍按登录态返回全体区域，真要按园区收权限得连两条查询一起收，不能拿一个前端常量冒充。
- **会议室台账的本侧维护（仅管理员）** — 泛微登记错的容量能当场改对，泛微还没登记的房间也能先摆上台账与日历（这类房间拿到的是服务端递减分配的负数编号，泛微侧的预约不认它，不能被订走）。写只落同库的 `dbo.meeting_room_local` 一张本侧自有表（一行承载一间房的本侧生效值；该表在两个同步脚本的作用范围之外，写进去的值与行都活得过下一轮同步），镜像表 `dbo.meeting_room` 的 33 个镜像列每轮被 `scripts/sync-ecology-rooms.mjs` 整行覆盖，本服务对它不产出任何写入语句。读侧给出两份的合并结果并随行下发 `source`（`1` 泛微镜像 / `2` 本侧登记）与 `localEdited`（`1` 以本侧为准）。表单是**整表单覆写**，不是只提交改动的那一列，保存后这一间以本侧为准、泛微侧后续改那些列不再反映到本页 —— 页面在状态列标出「已本地覆盖 / 本侧新增」，不标就会把人引去泛微改、改完回来看见本页纹丝不动并判定接口坏了。归属区域是例外：有镜像行时一律取泛微，表单里那一栏对它是只读的。链路 `POST` / `PUT /api/platform/room-resources` → token-service `dbRoomSave` → `roomBookingStore` 的 `insertLocal` / `updateLocal`。**闸门只认服务端算出的 `isAdmin`**（`ADMIN_IDENTITIES` 名单或门户登录号字面 `admin`，判据见 `platformActor`；名单为空时谁都不能写），前端隐藏按钮只是体验；字段白名单与文本截断在 token-service 一处收口，名称必填、区域必填、容量区间、照片形态与重名判定收口在 `roomBookingStore.normalizeRoomLocal`，其拒绝原因（"台账里已有同名会议室…"）原样递到表单上。并发新增撞 `uk_local_oa_room_id` 回 409 与一句「两人同时新增，请刷新后重试」，不静默重试（重试要重新分配编号，而两人都以为建了自己那一间）。DDL 由 `silan-public-page` 侧走工单，**必须早于本服务发布**：读侧语句已引用本表，缺表会让台账清单整体报「对象名无效」。
- **会议的本侧登记（「预约日历」上的「添加会议」，全员可用）** — 登记与取消两条写（`POST /api/platform/room-bookings/add` / `/cancel`）写的正是那两条读的同两张表，故登记完刷新即见，不另起读链路。写镜像表是本仓唯一的刻意例外，靠三条前提成立：预约编号由服务端按「本表最小编号与 0 取小后再减一」分配、恒落在负数区（实测泛微真实单号最小已在 7.5e7 量级，仅取最小值减一会停在正数区，既撞约定又可能撞上一条本轮不在窗口内的真单号）；`scripts/sync-ecology-bookings.mjs` 的两条下架语句带 `oa_booking_id > 0` 守卫，否则每轮同步都会把本侧登记的会议静默置 `del_flag='2'`；本平台**不回写泛微 e-cology**（由使用者裁定），这场会在全公司台账里并不存在，弹窗页脚与日历上必须把这一句写给人看，否则会以为那间房已被锁住。三条中任一条被改掉，写入都会静默丢失。日历上两种出处并列呈现，**负数预约编号即本平台登记**，正数是泛微镜像行——取消入口只对负数行且登记人是本人时给（管理员同样不放开改他人会议），点正数行得到的是「在泛微里订的会请回泛微改期或取消」，因为改镜像行的删除标志会被下一轮同步按源侧状态覆盖回来，表现成「取消了它又自己回来」，比不给取消更糟。取消是软删，行留库里便于回溯某天日历为什么少一条。登记的六道校验依次是本人须绑定泛微人员编号、表单形态（含「时段不得已经过去」——这一条原先只有前端挡，实测服务端照收，而绕进去的行在「我的会议」里看得见却没有取消入口）、房间在册且启用、与会人逐个反查门户目录（查不到即整单拒绝，绝不静默把某人从名单里抹掉）、时段占用闸口、编号由服务端在本事务里取号；其中占用闸口与日历画的那一格同源于 `buildOccurrences`，避免「看着空、提交却报占用」的分歧，撞上即回 409 并点名是哪一场会、哪个时段、谁登记的。**周期两档**（表单上一枚「无 / 按天」分段控件，缺省「无」）：**无** 只订起始日期那一天（截止日期那栏随之置灰并由起始日期同值，服务端也这么收口）；**按天** 是从起始日到截止日**每一天都占同一时段**，这是订"下周一起每天上午"的人唯一能用的档位 —— 跨天的一条行若按「无」读，语义是**连续占用**（首日占到 24:00、中间整日、末日占到结束时刻），那是泛微镜像行的形态，一次会占下整几天。库里不加新列：周期存在泛微搬来的 `repeat_type` 上，但**只在本侧负号行上**解释为 0=无 / 1=按天（判据 `roomBookingLogic.isDailyRow` 同时看编号正负），镜像行永远按连续占用读，哪天源侧搬来一个 `repeat_type≠0` 的行也不会被本平台改写解释；那张表的 DDL 不归本仓，改列要走门户库侧的建表工单。撞占用时可以**跳天登记**：「按天」且跨天的区间先打一次 `POST /api/platform/room-bookings/conflicts`（只读预检，与登记写侧共用同一个 `resolveBookingPlan`，两处判据必须一字不差），页面据此弹一张逐日清单（哪几天空着、被占那天是哪一场占到几点、谁登记的），人点「只登记 N 个空闲日」才带 `skipOccupied` 重发，服务端把订得上的日子按连续日期**归并成段、一段一条行**（一次事务写多段，取号仍在段循环里、仍在那把锁下），于是那几天可各自单独取消；不点这个按钮时任一冲突即整单 409 —— 静默替人挑日子比报错更糟。时刻只接受 `00:00`–`23:59` 且结束晚于开始，不支持跨零点。表单不收楼宇与楼层：预约镜像表没有那一列，而位置是会议室自己的属性（归房间台账管），由所选房间唯一决定。**与会人员是一枚只读输入框、点击弹出独立的「选择与会人员」弹窗**（`core/ui/OrgPickerDialog.jsx`，与「修改出席名单」「查问授权」共用同一只壳），输入框里显示姓名顿号串、提交的是**工号**；不再把两列树内嵌进表单——那张表单本身已有七栏，内嵌形态下"已选"与两列列表要在同一块定高区域里互抢高度。本页给的是登记与取消两个动作，改期即「取消 + 重新登记」两步，表单本身不承载已有会议的字段。链路 `dbBookingAdd` / `dbBookingCancel` / `dbBookingConflicts` → `roomBookingStore` 的 `insertBooking`（按段循环：取号、插预约、插名单同事务）/ `cancelBooking`，判据在 `roomBookingLogic.normalizeBookingForm`、`planFreeDays` 与 `findOccupancyConflicts`。**取号那句必须留在事务里**（读 `MIN` 带 `UPDLOCK, HOLDLOCK` 且只看负号区）：取消是按预约编号定位的，而 `uk_oa_booking_room` 只覆盖(编号, 房间)，两发并发分到同一个号时不同房间根本不违例，实测就会落下两行同号的会，随后一次取消把两间房的会一起带走，而名单表那条 `uk_oa_booking_person` 会把后发那一发伪装成「两人同时登记」——它的会议行其实已经提交，用户照着提示再登一次就是重复订房。登记人与与会人姓名一律取自服务端（请求体里的 `createrId` / `bookerName` 不生效，冒名者落不进库），与会人传的是**工号**、由服务端反查泛微人员编号，上限 50 与选人器一致。两条写不设管理员闸门（订房是全员动作），审计动作为 `room_booking.create` / `room_booking.cancel`。
- **AI 跨纪要检索** — 后端与页面均已实现，入口暂未开放（一处布尔开关 `AI_SEARCH_ENABLED`）

## 许可与依赖

内部项目，不开源分发。依赖 LiveKit（server / client / egress）、FunASR（Paraformer / SenseVoice）与说话人分离模型、MinIO、SQL Server；对外不做二次分发。
