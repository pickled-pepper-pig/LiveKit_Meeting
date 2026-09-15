# 思澜智能会议（livikit_meeting）

基于 LiveKit 的**企业私有化智能会议系统**：音视频会议 + 实时 AI 转写 + 会中/历史问答 + AI 纪要 + 录制回放，全部组件跑在自己的服务器上，数据不出内网。

## 核心能力

**开会**
- 浏览器入会（无需安装），音视频、屏幕共享、聊天、举手
- 主持人管控：闭麦/开麦、结束全员会议（真销毁房间）；主持人刷新/重连不丢权限
- 入会用 LiveKit join token 验签，特权操作不信任自报身份

**AI 转写**
- 每人独立音频链路（浏览器 AEC 后 PCM 直推），逐人归属不串扰
- 双模型：`paraformer-zh-streaming` / `SenseVoiceSmall`，会中热切换不丢话尾
- 说话人声纹识别（diarize 聚类标签）、热词/专业术语自动纠错
- AEC 收敛窗口 + 远端回声门控：外放场景不再冒假字幕

**会议智能**
- 问答：会中与历史会议均可向 LLM 提问（流式回答），支持按发言人过滤，问答留档
- 滚动摘要：长会每 ~150 条自动压缩一轮，问答上下文不再断链
- AI 纪要：决策/待办自动抽取 + 去重，人工可增删改

**录制与回放**
- "每人一路"录制：全员可启停自己的那一路（混音 MP3 落 MinIO），试听/删除只认发起人
- 历史会议页：场次列表 + 转写 + 录音 + 问答记录，服务端真分页
- 会议回放：点一句转写跳到对应音频位置，播放中反向高亮
- 转写导出 txt（含说话人与时间轴）

**平台治理**
- 审计日志（操作者验签分级 + 保留期自动清理）
- Prometheus 指标（`/metrics`）、内部服务间共享密钥鉴权
- SQL Server 持久化全部会议数据（场次/转写/聊天/问答/纪要/审计/录音账本）

## 架构

```
 浏览器 ── WebRTC ──► LiveKit SFU（音视频交换）
   │                      │
   │ AudioWorklet 推 PCM   │ RoomComposite Egress（混音 MP3）
   ▼                      ▼
 audio-gateway ◄──── egress-ctl ───► MinIO（录音文件）
 （转写/会话/持久化）
   │        ▲
   │        └── asr-service（FunASR 双模型 + 声纹）
   ▼
 SQL Server（Meeting / Transcript / QA / 纪要 / 审计 / Recording）

 plain-frontend :18080（页面 + 同源反代）
   └─ token-service :18890（签发 join token · 权限代理 · LLM 问答/摘要）
```

| 服务 | 端口 | 职责 |
|---|---|---|
| plain-frontend | 18080 | 前端静态页 + 同源反代（唯一对外入口，生产经 Caddy） |
| token-service | 18890 | join token 签发/验签、业务权限层、LLM 问答与摘要、审计入口 |
| audio-gateway | 18882 | 双链路 PCM 接收、ASR 会话管理、会议数据持久化、`/metrics` |
| asr-service | 18891 | FunASR 流式识别、声纹聚类、热词纠错（WebSocket + HTTP 同端口） |
| egress-ctl | 18889 | 录制控制与状态机对账、MinIO presign、Recording 账本 |
| LiveKit / Egress / Redis / MinIO / PostgreSQL | — | 音视频底座（`infra/livekit/`，长期常驻） |
| SQL Server（Azure SQL Edge） | 18433 | 持久层（本地开发用 `mssql-dev`，生产指公司库 + `DB_TABLE_PREFIX`） |

## 快速开始

### 容器模式（部署，推荐）

```bash
cd infra/livekit && cp .env.example .env && docker compose up -d   # 音视频底座
cp infra/app/.env.example infra/app/.env                            # 至少改 ASR_MODEL_CACHE、S3_PUBLIC_ENDPOINT
docker compose -f infra/app/docker-compose.yml up -d --build        # 六个应用服务
docker compose -f infra/app/docker-compose.yml ps                   # 应全部 healthy（asr-service 首次加载模型较慢）
```

打开 `http://<服务器>:18080`（生产入口为 Caddy 的 HTTPS 端口），两个浏览器窗口用不同姓名进同一房间即可体验。

服务器日常更新：本地 `git push` → 服务器 `git pull` → `docker compose -f infra/app/docker-compose.yml up -d --build <服务名>`。一键预检 + 全量：`scripts/deploy.sh`。

### 宿主机模式（本地开发）

```bash
cd backend/token-service && npm i      # 三个 Node 后端各装一次依赖
./scripts/start-all.sh                 # 后台拉起 token/asr/gateway/egress-ctl/frontend/llm-proxy
./scripts/status.sh                    # 查看状态与端口
./scripts/stop-all.sh                  # 全部停止
cd frontend && npm run dev             # 前端热更新模式 http://localhost:18173
```

> 容器模式与宿主机模式二选一（端口互斥）。改前端后，容器模式需重建 `plain-frontend` 镜像才生效。

## 配置要点

各服务从**自身目录 `.env` → 仓库根 `.env`** 顺序读取（根放跨服务共享项），对照各自的 `.env.example`。最常碰的：

| 变量 | 位置 | 说明 |
|---|---|---|
| `INTERNAL_TOKEN` | 根 `.env` | 内部服务共享密钥（留空=全开放，仅限本机开发） |
| `DB_*` / `DB_TABLE_PREFIX` | gateway `.env` | SQL Server 连接与表名前缀（`DB_ENABLED=true` 才持久化） |
| `ASR_MAX_SESSIONS` | gateway `.env` | ASR 并发上限 = 单房同时转写人数，超了会提示"并发已满" |
| `LLM_*` / `LLM_PROXY_URL` | token-service `.env` | 问答/摘要的大模型端点（容器环境需经 llm-proxy 出站） |
| `S3_PUBLIC_ENDPOINT` | egress-ctl `.env` | 会被签进试听 URL 交给浏览器解析——跨设备访问必须填对外可达地址 |
| `AUDIT_VIEW_TOKEN` | token-service `.env` | 审计查询只读口令（未配置则审计查询整体禁用） |

## 目录结构

```
livikit_meeting/
├── frontend/            # React 会议应用（LiveKit SDK + AudioWorklet 推流）
├── backend/
│   ├── token-service/   # :18890 令牌与权限 + LLM
│   ├── audio-gateway/   # :18882 音频网关 + 持久层
│   ├── asr-service/     # :18891 Python FunASR（双模型 + 声纹）
│   └── egress-ctl/      # :18889 录制控制
├── infra/livekit/       # 音视频底座 compose（LiveKit/Egress/MinIO/Redis/PG）
├── infra/app/           # 应用服务 compose（与底座刻意分离，防误删数据卷）
├── scripts/             # start-all / stop-all / status / deploy（服务清单单一来源）
├── shared/              # 跨服务共用（优雅退出等）
└── docs/                # 内部文档（gitignore，仅本地：服务器更新流程、方案设计等）
```

## 测试

各服务目录 `tests/` 下为独立可跑的端到端/集成脚本（不依赖测试框架）：

```bash
node backend/audio-gateway/tests/test_new_meeting_round.mjs   # 场次生命周期
node backend/egress-ctl/tests/test_recording_reconcile.mjs    # 录制状态机自愈
node frontend/tests/test_transcript_export.mjs                # 前端纯函数单测
```

真实媒体链路类测试会拉起独立子进程 + 合成音频，不碰生产库；标注"真实 SQL Server"的段落本地库不可达时自动 SKIP。

## 已知边界

- **认证体系**：入会 identity 目前自由填写（join token 只解决会内权限），SSO/RBAC 属后续阶段
- **录制知情权**：全员可各自开录且主持人不可阻止（内容不超出该成员本可实时听到的范围），入会提示/会议级录制开关待产品拍板
- **录制资源**：N 人会议最多并跑 N 路 egress（容器未设资源上限），需要时应加房间级并发上限
- **攒段延迟**：字幕"说完→出字"约 0.5s（p50），但安静段"段首→出字"仍有数秒，调优参数见 asr-service `.env` 的 `SV_*`/`AGG_*`

## 许可与依赖声明

内部项目。依赖 LiveKit、FunASR（Paraformer/SenseVoice）、MinIO 等开源组件，音视频能力不做二次分发。
