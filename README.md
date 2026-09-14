# livikit_meeting

企业私有化智能会议系统（Web 优先）。基于《企业私有化智能会议系统技术方案 v1.0》。

**不修改 `funasr_meeting`**。ASR 能力通过 API/WebSocket 调用（Phase 1 起）。

---

## 当前项目状态

**Phase 0 POC：✅ COMPLETE（2026-08-31）**

Phase 0 的两个核心风险点均已完成实机验证：

1. 每个 Participant 可以稳定获取独立、连续、可正确归属、经过 Web AEC 处理的 PCM。
2. 客户端直推（链路 A）与 LiveKit Track Egress（链路 B）均已打通并完成 PCM 对照验证。

因此项目正式进入 **Phase 1：真实 ASR 接入与最终音频架构落地**。

### Phase 0 最终结论

| 风险点 | 结果 |
|---|---|
| 每个 Participant 获取独立 Track | ✅ |
| Track → Participant Identity 正确归属 | ✅ |
| PCM 连续稳定输出 | ✅ |
| 链路 A：浏览器 AEC → PCM → Gateway | ✅ |
| 链路 B：LiveKit → Track Egress → Gateway → PCM | ✅ |
| A/B 两路可同时工作 | ✅ |
| A/B PCM 对照 | ✅ |
| Web AEC 有效性验证 | ✅ |
| 44.1k / 48k → 16k 归一化 | ✅ |
| mute/unmute 联动 | ✅ |
| 跨设备实机验证 | ✅ |
| 服务 daemon 化 | ✅ |
| Windows 网络问题处理 | ✅ |

> **关键工程结论 1**：两条链路的媒体链路本身已被验证可行，真正剩下的不是"能不能拿到 PCM"，而是"最终生产架构选择 A、B 还是混合"。
> **关键工程结论 2**：LiveKit Track Egress **并不能解决** Web AEC 的头几秒收敛问题——B 取到的仍是发布后的 AEC 音轨。→ **AEC 双讲/门控应作为独立问题处理**，不能靠换链路 B 自然解决。

### Phase 1 路线图

```
Phase 0（✅ 完成，2026-08-31）
   ↓
Phase 1-A：真实 ASR 接入（✅ 完成）
   ↓
Phase 1-B：VAD / 双讲 / AEC 门控（✅ 完成）
   ↓
Phase 1-C：Speaker Transcript 完整链路（✅ 完成）
   ↓
Phase 1-D：转写持久化（✅ 完成，final 落 SQL Server，见 backend/audio-gateway/src/persistence/）
   ↓
Phase 1-E：录制 / MinIO / Egress（✅ 完成，RoomComposite 混音音频→MinIO，见 backend/egress-ctl）
   ↓
Phase 1-F：会议业务能力
   ├── 聊天 / 举手 / 屏幕共享 / 主持人管控 / 会议结束       ✅
   ├── AI 转写开关 + 模型热切 + 字幕 + 问答总结             ✅
   ├── 录制前端 UI（顶栏胶囊 + 录制面板，全员可启停、各自只看自己那一路） ✅
   ├── 历史会议页（各场次转写全员可看；录音会中只认发起人、已结束则放行+审计） ✅
   ├── 转写导出（txt）                                      ✅
   ├── 会议回放（转写↔音频时间轴联动）                      ✅
   ├── 特权接口验签 LiveKit join token（不再信自报 caller）      ✅
   └── 认证 / SSO / RBAC（当前 identity 自由填）               ⬜
   ↓
生产化
```

> **挂起项（2026-09-03）：真实规模化验证暂无条件**
> - **≥10 人真实会议压测**：这是唯一能覆盖「20 人以上稳定」「N 路并发下外部 API 延迟/限流」
>   「大规模字幕归属不串扰」「长时间稳定性」的手段；当前实测上限 = 真实 2 人 + stub 4 人（E2E）。
>   **前置条件**：`backend/audio-gateway/.env` 的 `ASR_MAX_SESSIONS=4` 须按参会人数调高
>   （每人一个 ASR session，未调高则超出者只收到「并发已满」、字幕不出）。
>   会后跑 `measure_latency.mjs` 出并发下的延迟分位数，对比单场基线（说完→出字 p50 0.47s / p90 0.66s）。
> - **外放 70% + NS + AGC 效果定案**：只需 2 台设备，不必等大会；可与上述会议合并成同一次实机会话
>   （`monitor_aec.mjs` 抓电平 + 对比耳机基线识别质量）。

> **ASR 部署决策（2026-09-03）**：**Phase 2 前继续用外部 API（SenseVoice @ slapi），Benchmark 后再定自建**。
> 实测结论（`backend/audio-gateway/tests/measure_latency.mjs` + `backend/asr-service/tests/bench_sensevoice_local.py`）：
> - 外网 API RTT **~30ms**，推理「说完→出字」p50 **0.65s / p90 1.10s** —— 部署位置**不是延迟瓶颈**。
> - 字幕真正痛点是**攒段策略**：段首→出字 p50 **14.57s**（`SvSession` 平均攒 16.5s 语音才切段）。
>   → **换本地模型这一秒都省不下来**，须单独调 `SV_SILENCE_DURATION`/`SV_MAX_BUFFER` 优化（与部署无关，留作独立项）。
> - 内网自建**代码零改动**（asr-service 走 OpenAI 兼容 `POST {base}/audio/transcriptions`，只换 `SENSEVOICE_BASE_URL`）。
> - 本机 M4 裸 PyTorch CPU 实测 SenseVoiceSmall **RTF 0.024~0.09（11~41x 实时，越长越划算）**，
>   模型已缓存（897MB）、常驻内存 ~2.8GB —— 按 RTF 估算，单核即足够跑当前 `ASR_MAX_SESSIONS=4` 的并发
>   （4 路×RTF0.03≈0.12 核），但**并发下的真实 RTF 与内存尚未实测**，Benchmark 时补测。
> - 内网自建的真正动机是**私有化合规（语音不出内网）**，非性能；目标机需按并发/热词/声纹(Phase 3)预算，本机 M4 Air 仅开发验证。
> - Benchmark 时**务必在外部 API 与候选内网模型间做同条件 A/B**，避免用外部 API 的性能代表内网实际表现。

> **热词/术语纠错（2026-09-03，Phase 3 首批）**：两层方案，共享 `resources/semiconductor_vocab.txt`
> （两节：裸词行=规范术语列表，`错误=正确`行=纠错映射）。
> - **ASR 侧文本纠错**：`asr-service` 在 final 出字后按纠错映射做确定性替换（paraformer/SenseVoice 两路共用），
>   不走模型级 hotword（本地 `paraformer-zh-streaming` 无该接口）、不用 LLM；`HOTWORD_ENABLED=false` 或词表缺失时恒等降级。
>   已验证：单测 15/15 + TTS 音频实时推流实测（错词→final 字幕被纠正）。
> - **问答/总结术语注入**：`token-service` 把规范术语+错词映射拼进 system prompt（仅问答时生效，不改写转写原文，
>   拿不准保留原文）。已验证：/api/qa 端到端，错词转写→回答全部命中规范写法（CoWoS/HBM3E/光刻/DRAM）。

> **会议回放浏览器验证（2026-09-03，Phase 1-F 收尾）**：Playwright 驱动真实前端（房间 `playback-660722`）
> 实测通过：历史页转写句全部可点（时间偏移标签正确）、点句 seek+自动播放、播放中反向高亮当前句、无页面 JS 错误。
> 注意：headless Chromium 下应用 AudioWorklet 上行 0 字节（fake 麦克风灌不进链路A），故转写音频由
> Node 直推 gateway（既有 e2e 路径）、浏览器负责录制与历史页断言；有头浏览器不受影响。


> **Phase 1-F 录制闭环说明**：
> - 录制权限：**启停全员可操作，试听/下载/删除只认发起人**（token-service 验签入会 join token
>   取 `sub` 作 operator 落库；自报的 `operator`/`caller` 一律丢弃，无令牌 401）。
>   设计是"每人一路"：同房间每人各自开录、互相看不到，同一个人同房间只能有一路进行中（409）。
>   启停**不判主持人**（录的是本人本就能实时听到的整场混音，开录不影响他人，故全员可操作）；
>   `/api/moderate` 判主持人是因为闭麦/结束会议**会影响他人** —— 两个口径不同是有意的。
>   真正的边界在**归属**而非入口：试听/删除只认发起人，越权 403，批量删除把越权 id 归入 `denied`。
>   主持人**刷新页面/断线重连后仍保持主持人**（重签时 `meta.host === 本人` 照样授予 admin）。
>   长会跨过 6h TTL 不掉线：媒体连接由 LiveKit 原生 `RefreshToken` 续期，特权 API 用的令牌副本
>   由前端按 `exp` 预续 + 401 自动重放（`core/api/joinToken.js`）。
> - 顶栏录制胶囊常驻：未录制时是入口按钮；录制中显示红点呼吸 + 计时；`stopping` 显示黄色"处理中"。
>   `stop` 只推进到 `stopping`，终态由 `egress_ended` webhook 异步写入 → 前端每 5s 轮询到终态。
> - 入会即拉一次录制列表，可恢复"他人已开启的录制"状态（刷新页面/晚入会同样可见）。
> - 历史会议页：**服务端真分页**的表格 + 右侧详情抽屉。行集是「会议场次」与「仅录音房间」的混排，
>   一次 `GET /api/meetings?page=&pageSize=&from=&to=&q=` 返回 `{total,page,pageSize,rows}`，
>   `rows[].recordings` 即该行的录音（点开抽屉直接用，不再拉全量 `/api/recordings`）；
>   该场转写另取 `/api/transcript-history?meetingId=`。
>   **孤儿（仅录音）判定在 SQL 侧完成**：前端只持有当页若干行，若在前端判定会把
>   "会议落在别的页"的录音全部误判成孤儿；时间范围只作分页边界，不是孤儿的判据。
> - **删除录音**：二次确认；先删 MinIO 对象再删库行（防孤儿文件），进行中录音 409 拒删。
>   房间内严格校验主持人（取自 join token）；会议进行中但请求无 token → 403；
>   房间已消失（历史页）则放行并写 `dbo.AuditLog`（该场景身份无从校验，`ActorKnown=0`）。
> - **presigned URL 按需签**：列表接口**不**返回 `downloadUrl`（`?withUrl=1` 才签，仅测试用）；
>   播放哪条才 `GET /api/recordings/:id/url` 签哪条，前端在行进入可视区时自动取（TTL 3600s）。
> - **presigned URL 跨设备**：签名 host 由 egress-ctl `.env` 的 `S3_PUBLIC_ENDPOINT` 决定，
>   默认 `http://localhost:18900` 只有本机能试听；局域网其他设备需改成宿主机 IP。
>   ⚠ 入口前面挂了 Caddy/nginx 反代时，必须填**带端口**的对外 HTTPS 地址
>   （如 `https://dify.silan.com:18443`），且反向代理要有把签名路径（如 `/egress/*`）
>   转给 MinIO(18900) 的路由 —— 否则浏览器连到入口应用/默认 443 取不到音频
>   （症状：试听报"音频加载失败"，而录音列表正常）。
>
> **转写导出说明**：历史页每场转写区可导出 **txt**（纯文本，含说话人与相对时间；本项目只用于会后看文字记录，
> 不做播放器/剪辑工具的字幕格式，故不提供 vtt/srt）。
> `TranscriptSegment.StartMs/EndMs` 存的是**墙上时间戳**（各参会者 ASR 会话起点 + 段内偏移），
> 导出时以「本场最早一条」为时间零点归一，重叠话轮收缩（前一条终点不越过后一条起点）。
> txt 带 BOM + CRLF（Windows 记事本中文不乱码）。
> 导出走 `?all=1` 取整场：默认 `HISTORY_MAX=500` 是为 LLM 问答上下文设的窗口，长会议直接导会被悄悄截掉开头。

> **Phase 1 收尾：稳定性与自愈（2026-09-03）**：
> - **录制状态机对账（A1）**：终态不再只依赖 `egress_ended` webhook（fire-and-forget，丢一条 recording/stopping
>   就永久卡死 → 同房间开不了新录也删不掉的死锁）。egress-ctl 启动 5s 后补扫 + 每 60s 周期对账
>   （`RECONCILE_INTERVAL_MS`/`RECONCILE_GRACE_MS` 可配）：LiveKit 侧已终态 → 用其 fileResults 补收尾；
>   查无此 egress 且超时 → 判 failed；仍在跑 → 不动。另有 `POST /api/recording/force-fail`（人工终止）
>   与 `POST /api/recording/reconcile`（手动触发）。Recording 表补 `UpdatedAt` 列做陈旧判定（SQL 端 DATEDIFF，免时区坑）。
>   验证：`node backend/egress-ctl/tests/test_recording_reconcile.mjs`（24 项：真实重启丢 webhook、
>   卡死 409→对账补 completed→再开录 200、误杀防护、force-fail 逃生口）。
> - **ASR session 名额回收与自愈（A3）**：重连耗尽 give_up 的 session 即时从 manager 摘除释放
>   `ASR_MAX_SESSIONS` 名额（此前永久占位 → 后续参与者全部 capacity_exceeded）；closed 不再被"复用"；
>   音频帧发现 session 缺失时自动重建（5s 冷却）。验证：`node backend/audio-gateway/tests/test_asr_session_recovery.mjs`（16 项）。
> - **前端链路A 断线重连（A2）**：上行 WS 指数退避重连（1/2/4/8s 封顶 8s 无限重试，重连自动重发注册帧）；
>   字幕面板可见提示「上行断开重连中 / 多次失败字幕暂停」；订阅通道同策略退避；
>   capacity_exceeded/session_failed 只对当事本人提示。验证：`node frontend/tests/test_linka_reconnect.mjs`（8 项）。
> - **历史债清理（D）**：Track Egress 停止自动发起（见"链路B 状态"）；门控注释与实现对齐（已启用、
>   含"远端关转写则门控失效"的已知局限）；`/meetings` 增加 `participantCount`（口径=曾加入人数，含中途离开）、
>   时长口径=EndedAt−StartedAt 前端计算；Title 为预留列（恒 NULL、前端回退房间名，Phase 4 AI 纪要填充）；
>   Meeting 孤儿场次增加运行期对账（5min 一轮，跳过本进程活跃房间）。
> - **Endpointing 攒段调优（B）**：`SV_SILENCE_DURATION`/`SV_MAX_BUFFER`/`AGG_SILENCE_TIMEOUT`/`AGG_MAX_UTTERANCE`
>   改为环境变量可配。实测此前"段首→出字"p50 高达 14.57s，而"说完→出字"仅 0.65s —— 延迟几乎全在攒段而非模型。
>   **默认已固化为 0.8/15**（真实会议 41 条 vs 旧参数 92 条，`measure_latency.mjs`）：说完→出字 p50 0.65→**0.47s**、
>   p90 1.10→**0.66s**、max 1.85→**1.01s**；段首→出字 p50 14.4→6.9s。代价：短条(<8字) 3%→15%，
>   逐条人工核查多为自然句尾断句，可接受。复测脚本：`python3 backend/asr-service/tests/measure_endpointing.py`。
>   同场真实会议暴露并修复落库 bug：SvSession 段起始秒数 ×1000 出小数 → `sql.BigInt` 拒收、
>   final 全部无法落库（识别与字幕正常，仅持久化静默失败）；`participantAsrSession.js` 已 `Math.round()` 修复。
> - **Checklist 补齐 E2E（重启自愈/并发容量/门控降级）**：`node backend/audio-gateway/tests/test_gateway_reconnect_capacity.mjs`
>   （13 项，约 1.5min；真实 AudioCaptureLinkA + 独立 gateway 子进程 + echo 型 ASR stub，不碰生产库与外部 API）——
>   ① gateway SIGKILL 崩溃重启：前端自动重连注册 → gateway 重建 session → 转写恢复且归属不串扰；
>   ② 4 人并发 active=4、各自出字零串扰，第 5 人 capacity_exceeded 广播且不误伤存量；
>   ③ AEC 收敛窗口(15s)+远端说话 → 喂静音无假字幕，窗口结束自动放行，远端不被误伤。

> **识别模型热切换（会议内不中断）**：主持人切换 ASR 模型时，网关先把旧模型已积累的语音
> **冲刷成 final**（不足一个 chunk 的残余音频先送完，话尾不丢），等旧 session 销毁、其冲刷 final
> 全部广播完（SenseVoice 尾段 API 识别可能耗时数秒）之后，才发出 `model_switching` 分割线事件
> → 字幕流严格呈现「旧模型文本 / 分割线 / 新模型文本」，不出现分割线插在旧文本前面。
> 紧挨分割线上方的那几条旧模型话尾会加琥珀色标记 +「切换前话尾」，与常规旧句子区分。
> 分割线为纯前端展示条目，**不落库**（转写记录只存文本内容）。
> 同时修正容量判定：同 key 的旧 session 即将被替换时不占新增名额，否则全员热切会误报
> `capacity_exceeded` 导致切换失败。
> 验证：`node backend/audio-gateway/tests/test_model_switch_divider.mjs`（13 项：复用不发事件、
> 冲刷 final 早于分割线、事件字段完整、残余音频已送出、max=1 下切换不被容量挡住）。

> **Phase 1-D 说明**：`DB_ENABLED=true` 时 final 转写落 SQL Server（Meeting/MeetingParticipant/TranscriptSegment），
> 未配置回退内存实现；本地开发用 Azure SQL Edge（arm64 原生，compose 的 `mssql-dev`），生产改 `.env` 的 `DB_*` 即可切公司库。
>
> **Phase 1-E 说明**：录制控制 API 在 egress-ctl(:18889)：
> `POST /api/recording/start|stop`（手动触发，RoomCompositeEgress audioOnly→MP3 落 MinIO bucket=egress）、
> `GET /api/recordings[?room]`（轻量列表，不含签名 URL）、`GET /api/recordings/:id/url`（按需签）、
> `DELETE /api/recordings/:id`（删除记录 + MinIO 对象）。
> egress_ended webhook 自动收尾 Recording 表（路径/大小/时长/终态）。
> 自动化验证：`node backend/egress-ctl/tests/test_t1e_realmedia.mjs`（双 bot 入会→录制→下载→频谱校验双路混音 9/9 通过）。
> Phase 1-F 前端链路验证（走 token-service :18890 同源入口，覆盖权限/状态机/场次关联）：
> - `node backend/egress-ctl/tests/test_recording_api.mjs`（23 项：403/401/400/409、录制→stopping→completed、列表默认不签名/withUrl=1 才签/单条端点可下载、多场次转写不串场）
> - `node backend/egress-ctl/tests/test_recording_meeting_link.mjs`（7 项：Recording.MeetingId 回填与按场次过滤）
> - `node backend/egress-ctl/tests/test_recording_delete.mjs`（10 项：进行中 409、非主持人 403、会中无令牌 403、历史页放行、MinIO+DB 双清、重复删除 404）
> - `node backend/token-service/tests/test_end_meeting.mjs`（12 项：**主持人结束全员会议** —— 无令牌 401、冒名声明他人为主持人 403、非主持人 403 且不写标记、主持人 200 且 ended=true、双 bot 各自收到 `RoomMetadataChanged(ended)` 广播、结束后 `listRooms` 断言房间被 `deleteRoom` 真正销毁）
> - `node backend/token-service/tests/test_host_permission.mjs`（20 项：**join token 验签权限化** —— 无凭据/错误密钥自签/跨房令牌一律 401，非主持人带 admin 令牌伪造 `caller` 仍 403 且不改动房间状态，主持人**刷新重连后仍是主持人**（普通成员重连仍 403），结束后房间真消失）
> - `node backend/egress-ctl/tests/test_host_control.mjs`（19 项：闭麦/开麦双向、定向控制帧、404/400 边界、403/401 权限）
> - `node backend/egress-ctl/tests/test_ai_transcribe_reset.mjs`（10 项：**会议级开关不跨场泄漏** —— 单人开着转写直接离开(不点结束会议)后重开同名会议，AI 转写必须回到默认关；他人已开启时中途入会者须跟随、不得被新成员默认值冲掉；中途入会不漂移 `sessionStart`/`host`）
>
> **结束会议的两个入口**：工具栏「结束会议」= 本端离开（主持人离开时其余人等 15s 宽限期判定结束）；
> 「更多 → 结束全员会议」（仅主持人可见，二次确认）= `POST /api/moderate {end:true}` 写房间元数据，
> 全员（含主持人自己，实测确认）立即同步退回创建页；服务端随后延迟 5s `deleteRoom` 销毁房间
> （前端另有 `DisconnectReason.ROOM_DELETED` 兜底，避免有人错过退出提示）。
>
> **转写导出验证**：
> - `node frontend/tests/test_transcript_export.mjs`（26 项纯函数单测：时间原点归零、重叠收缩、脏数据过滤、时刻格式、BOM/CRLF、文件名清洗）
> - `node frontend/tests/test_transcript_export_e2e.mjs [meetingId]`（真实库数据端到端：条数一致、时间轴单调、txt 行数对齐；产物落 `/tmp/transcript-meeting<id>.txt` 供人工核验）
>   强制验证 `all=1` 绕开截断：`HISTORY_MAX=5 TOKEN_SERVICE_PORT=18895 node backend/token-service/src/index.js` 后
>   `API_BASE=http://localhost:18895 EXPECT_TRUNCATED=1 node frontend/tests/test_transcript_export_e2e.mjs`

**Phase 1-A 首要事项**：把 Fake ASR 替换为对 `funasr_meeting` 的 API/WebSocket 调用，继续遵守"**不修改 `funasr_meeting`，由 `livikit_meeting` 通过 API/WebSocket 调用**"的原则。

### Phase 1 架构决策：不再是 A vs B，而是按用途分工

Phase 0 实验表明两条链路各有价值，最终架构按"用途"分工而非二选一：

- **链路 A（客户端直推）→ 实时 ASR**：延迟最低、已含浏览器 AEC、不依赖 Egress 节点、可直接控制 mute/capture。
- **录制 → RoomComposite Egress（混音音频）**：Phase 1-E 实际采用 RoomComposite（audioOnly MP3 → MinIO），不走 Track Egress；由 egress-ctl 的录制状态机 + webhook/对账收尾。
- **链路 B（Track Egress）→ 仅保留为 A/B 对照通道**：录制改道后已**默认停止自动发起**（`EGRESS_TRACK_AUTOSTART=true` 可重新打开，接收端 `/ws/egress` 保留）。

```
                    LiveKit
                       │
          ┌────────────┼─────────────────┐
          │            │                 │
      链路 A       链路 B(默认关)     RoomComposite Egress
   AEC后实时PCM    Track Egress         audioOnly MP3
          │            │                 │
          ▼            ▼                 ▼
      实时 ASR     (A/B 对照)         录制 → MinIO
          │
          ▼
     Speaker Transcript
```

> **AEC 双讲/门控策略作为独立问题在 Phase 1-B 处理**，不依赖 A/B 的分工方式。

---

## Phase 0 目标

只验证两个最高风险点，**不接真实 ASR**：

> 1. 能否从会议中的每个 Participant **稳定获取独立、连续、可正确归属、经过 AEC 处理的 PCM**？
> 2. **Track Egress(链路B)** 与 **客户端直推(链路A)** 两条路，PCM 是否一致？

两条链路的对照结果决定最终架构（LiveKit Egress 或客户端直推，或混合）。

### 两条音轨链路

```
                         ┌──────────────────────────────┐
 浏览器 getUserMedia       │        audio-gateway          │
 AEC/NS/AGC —─→ LiveKit ──┤  /ws/audio  (链路A 订阅+字幕)   │
                   │      │  /ws/egress (链路B TrackEgress)│
                   └──────┤  Fake ASR → Speaker Transcript│
ASR 必须吃 AEC 处理后的音轨                                  └──────────────────────────────┘
```

- **链路A**：浏览器对"发布给 LiveKit 的同一路 AEC 处理音轨"做 AudioWorklet → Int16 PCM → WebSocket 直推 `audio-gateway`。
- **链路B**：`egress-ctl`（Webhook 事件驱动）在参与者发布音频 track 时对其发起 LiveKit Track Egress，`audio-gateway /ws/egress` 接收 raw PCM（`pcm_s16le`，通常 48kHz）。
- **采样率解耦**：`audio-gateway` 内置 Audio Normalizer，把链路A(浏览器 48k/44.1k) 与链路B(Egress 48k) 统一归一到 **16kHz mono PCM s16le** 再进 VAD/ASR，不依赖上游采样率。

> **链路B 状态（如实拆分）**
> - **B1：Gateway Egress 接收端 `/ws/egress` + 事件驱动发起端 ✅**（gateway 层已验证，egress-ctl 可启动）
> - **B2：真实 LiveKit → Track Egress → Gateway → PCM ✅ 2026-08-31 验证通过**
>   - 触发链：track_published(webhook) → StartTrackEgress → egress 节点入会 → WebSocket 推 PCM → gateway `/ws/egress`
>   - 依据：gateway `/stats` 链路B active=2（Alice/Bob），bytes 持续增长（614KB→12.5MB），实时 PCM 到达
>   - 关键修复（B2 前置）：livekit.yaml 必须配 `redis`（egress 调度依赖 psrpc/redis 节点注册）；track.type 是枚举数字(0=AUDIO/1=VIDEO)
> - **当前状态：默认不再自动发起。** 录制改走 RoomComposite、实时字幕只吃链路A 后，Track Egress 的产物无人消费（Fake ASR 结果被丢弃），属每场每轨白起一个 egress 的历史遗留。`EGRESS_TRACK_AUTOSTART=true` 可重新打开做 A/B 对照；`/ws/egress` 接收端与发起逻辑保留。

---

## Phase 0 验证记录（2026-08-31 收尾）

> 以下为 Phase 0 期间的实际验证记录，均已 ✅ 完成，作为历史基线保留，不再属于待办。

### P0-1 ~ P0-4 验证记录

| 优先级 | 事项 | 状态 |
|---|---|---|
| **P0-1** | **AEC 对照实验**（外放 vs 麦克风，比较 A/B 两路 avgAmplitude/levelDb/VAD/误识别） | ✅ 已执行（30%/50% 真机外放已测；结论：Web AEC 可用但**头几秒收敛延迟必漏** → 详见下方「P0-1 实验报告」） |
| P0-2 | 44.1k / 48k 真机采样率验证 | ✅ 已验证：Alice48(48000) / Alice44(44100) 真机均归一化到 16k 出 transcript |
| P0-3 | mute/unmute 联动验证 | ✅ 已验证：静音 → LiveKit 远端静音 + 链路A 停推 + 链路B `muted=true`，字幕停；取消静音恢复 |
| P0-4 | 稳定性收尾 | ✅ 已验证：服务 daemon 化、dist 重建流程；Windows(192.0.37.227 非 169.254 / UDP 50000-50100 放行) 双端互联正常 |

### 架构决策过程（历史）

```
        ┌── B2 跑通？──→ Track Egress 是否稳定 ──→ 是 → 比较 A / B → AEC 实验 → 定 A/B/混合
        │                                        └── 否 → 以 A 为主
        └────────────────────────────────────────────────────────┘
```

> **决策结果（2026-08-31 已定）**：见顶部「Phase 1 架构决策」——A/B 按用途分工（A→实时 ASR，B→录制/服务端媒体），**不再二选一**。Phase 0 已完成，进入 Phase 1。

---

### P0-1 AEC 对照实验报告（真机，30% / 50% 外放）

> 实验环境：本机 Mac=`Alice`（链路A 采集 AEC 后音轨，外放），远端 Windows=`Far`（播放**人声**）。48k 采集 → gateway 归一化 16k。`tests/monitor_aec.mjs` 实时抓取 A/B 两路电平。

**基线（场景1，耳机）**：正常说话 峰值>10000、平均 -16~-26dB；停顿/底噪 峰值<3500、平均 -30~-35dB。→ 说话级判据：峰值>10000、平均≥-20dB。

**30% 外放误触发（前 ~15 秒，6+ 条说话级）**

| 时间 | 峰值 | 平均电平 |
|---|---|---|
| 16:13:25 | 10610 | -23.1dB |
| 16:13:31 | 10082 | -22.5dB |
| 16:13:32 | 14839 | -22.6dB |
| 16:13:33 | 10172 | -23.7dB |
| 16:13:35 | 32023 | -17.6dB |
| 16:13:37 | 16185 | -18.1dB |
| 16:13:44 | 11739 | -22.6dB |

→ 之后链路A 降到 -26~-33dB 不再误触发，**收敛 ≈ 15s**。

**50% 外放误触发（头 ~3 秒，削波级）**

| 时间 | 峰值 | 平均电平 |
|---|---|---|
| 16:21:06 | 32765（削波） | -15.4dB |
| 16:21:07 | 32765（削波） | -17.8dB |
| 16:21:07 | 11333 | -19.9dB |
| 16:21:08 | 32765（削波） | -13.4dB |
| 16:21:08 | 17325 | -19.3dB |

→ 之后急降到 -27~-30dB 不再误触发，**收敛 ≈ 3~5s**。

**30% vs 50% 对比**：音量越大初始泄漏越严重（30% 说话级 → 50% 削波级，满格>30000 由 1 条→3 条）；但 AEC 收敛也越快（50% ~3-5s vs 30% ~15s，大参考信号让回声路径估计更快）。

**实验结论**
1. 音量越大，初始泄漏越狠：50% 外放下 Web AEC 头几秒基本失效（削波级误触发）。
2. AEC 收敛速度与音量正相关；收敛后两档音量均压回底噪级（-27~-33dB），不再误触发。
3. **共性短板**：无论音量，远端先开口的**头几秒必漏**，右侧会冒假字幕。
4. **对 A/B 决策**：链路A 与链路B 承载同一路 AEC 后音轨（A=浏览器直推，B=LiveKit egress 取发布音频），此收敛延迟**两路同样继承**，选 B 不能规避；需在链路A/服务端加 **VAD 双讲检测 / 门控**（远端活跃时压低本地触发）弥补。

**已落地的降级方案（Phase 1-B 门控，非观察模式）**：`gateObserver.js` 在链路A 连接后 **15s 收敛窗口内**，若"本房间其他成员最近 5s 说过话"（holdover 覆盖实测外放滞后 4~7s），则本帧**以静音喂 ASR**（不丢帧，保持 session 连续）→ 头几秒不再冒假字幕。窗口结束自动放行（`test_gateway_reconnect_capacity.mjs` S3 已验证：窗口内 0 条 final、15.4s 放行、远端不被误伤）。

**70% 外放：待实机定案（唯一未闭环的 P0 项）**
- 已知：30% → 说话级泄漏 / 50% → 削波级；**门控与音量无关**（只看"收敛窗口 + 远端说过话"），故 70% 的头几秒已被门控兜住，与 50% 无本质差异。
- 但**不能仅凭推断判定 70% 通过**：50% 已实测到 `int16` 削波（峰值 32765），70% 削波更深可能污染**本端真实语音**（人声削波失真 → ASR 识别率下降），该风险门控解决不了。
- 定案步骤（需一台实机，约 10min）：Alice 外放 70% + Far 放人声 → 跑 `node backend/audio-gateway/tests/monitor_aec.mjs` 抓电平，
  同时确认①门控期内本端无假字幕 ②门控结束后**本端真实发言识别正常**（对比耳机基线峰值>10000）。
  若本端识别劣化 → 记入 Phase 6（Native AEC / 限定外放上限）；否则关闭该 P0 项。

---

## 目录

```
livikit_meeting/
├── infra/livekit/          # LiveKit Server + Egress + Redis + MinIO + PostgreSQL (docker compose)
├── infra/app/              # 六个应用服务的容器编排 (compose + 共用 Dockerfile + deploy.sh，见下方"4) 可选")
├── backend/
│   ├── token-service/      # 签发 LiveKit token (用户名+room), 端口 18890
│   ├── audio-gateway/      # 接收 A/B 两链路 PCM + Fake ASR + Speaker Transcript, 端口 18882
│   └── egress-ctl/         # 对房间内每路音轨发起 Track Egress -> gateway, 端口 18889
├── frontend/               # React + LiveKit 会议 UI (进房/音视频/字幕/AEC 采集), 端口 18173
├── scripts/                # 后台启动/停止/状态/build-frontend (daemon 化)
└── docs/
```

---

## 快速启动

### 1) 基础设施（LiveKit + Egress + 依赖）

```bash
cd infra/livekit
cp .env.example .env             # 必须先建：密钥与 node_ip 只从这里注入，缺必填项 compose 会直接报错
docker compose up -d livekit livekit-redis minio postgres
docker compose up -d egress        # 链路B需要; egress 通过 redis 发现 livekit
```

> 首次启动会拉镜像。egress 需 minio 就绪。
> 仓库内的 `livekit.yaml` 与 `docker-compose.yml` 不含任何真实密钥；egress 的配置由 compose 的
> `configs.content` 现场渲染（它没有字段级 env 覆盖），因此不再有 `egress.yaml` 需要维护。

### 2) 后端（daemon 化，后台常驻，不占用终端）

```bash
# 首次：给每个后端装依赖
cd backend/token-service && npm i
cd backend/audio-gateway && npm i
cd backend/egress-ctl && npm i

# 以后：一键启动/停止/查看（后台 nohup + PID + logs/）
./scripts/start-all.sh          # 启动 token/asr-service/gateway/egress-ctl/plain-frontend/wss-proxy
./scripts/status.sh             # 查看运行状态与端口
./scripts/stop-all.sh           # 停止全部（发 SIGTERM，各服务优雅退出）
./scripts/start-all.sh gateway  # 也可只启单个/几个
./scripts/stop-all.sh gateway   # 也可只停单个/几个（服务名写错会报错退出，不会退化成停全部）
# 服务清单唯一来源是 scripts/services.sh；pid 丢失但端口有人监听时，
# start-all.sh 会反查端口并把确认属于本服务的进程认领回 .run/（绝不 kill 现有进程）
```

> 链路B 需在 livekit.yaml 的 `webhook.urls` 配置 `http://host.docker.internal:18889/webhook`。
> 日志在 `logs/<name>.log`；启动前超过 `LOG_MAX_BYTES`（默认 10MB）会轮转为 `.1`…（留 5 份），
> 常驻不重启的部署改用 `scripts/logrotate.livikit.conf`。

### 3) 前端

```bash
# 开发模式（热更新）
cd frontend && npm i && npm run dev        # http://localhost:18173

# 或构建产物（dist），由 plain-frontend(:18080) 托管，免 CA 跨设备时走 SSH 隧道访问
./scripts/build-frontend.sh                # 改完前端代码后执行即可，无需重启服务
```

发版后**已在会中的页面也会自己换新代码**：前端轮询 `index.html` 比对入口产物 hash
（`core/updateCheck.js`，服务端缓存策略已是 `index.html: no-cache` + `assets: immutable`）。
创建页等空闲状态直接自动刷新；会议中只显示一条提示 + 「立即更新」，绝不打断正在进行的会议。

打开多个浏览器窗口（或隐身窗口），用不同姓名（Alice/Bob）加入同一会议室。

### 4) 可选：把上面 2)+3) 的六个进程整体跑在容器里

与宿主机进程模式**二选一**（同一组端口不能两边同时占）。以下是容器化的关键取舍与踩过的坑：

```bash
cd infra/livekit && docker compose up -d           # 基础设施栈照旧
./scripts/stop-all.sh                              # 先停掉宿主机那六个进程
cp infra/app/.env.example infra/app/.env           # ⚠ 至少改 ASR_MODEL_CACHE 与 S3_PUBLIC_ENDPOINT
docker compose -f infra/app/docker-compose.yml up -d --build
docker compose -f infra/app/docker-compose.yml ps  # 除 asr-service 外应几秒内 healthy
```

- **应用栈与基础设施栈刻意不合并**：`infra/app/` 是天天重启的自己代码，`infra/livekit/` 是长期常驻的第三方组件，合一份会让 `compose down` 顺手删掉数据库卷所在的容器。
- **两栈之间一律 `host.docker.internal`**（`extra_hosts` 显式写死——Docker Desktop 内置值在 Linux 不存在）：实测它既能打到宿主机进程、也能打到容器发布到宿主机的端口，任一栈退回宿主机进程都不用改配置。
- **机密不复制**：compose 的 `env_file` 直接指向各服务既有的 `.env`，`infra/app/.env` 只放部署侧可调项。
- **`ASR_MODEL_CACHE` 不指过去 = 在容器里重下 3.8G 权重，期间字幕一条不出。**
- **`ASR_MEM_LIMIT` 默认 5g**：CPU 版三个模型加载完稳态就占 3.8~4.0G（cgroup anon 4.03G，是权重常驻不是泄漏），写过 4g 必被 OOMKill，配 `restart` 就是「加载一分钟→被杀→重载」死循环，现象只有字幕永远出不来。
- **两个 LiveKit 地址必须分开**：`LIVEKIT_WS_API_URL`（ws://，token-service 内调）与 `LIVEKIT_API_HTTP`（http://，egress-ctl + 信令代理），合并的后果分别是「房间状态接口超时」与「录制起不来」。
- **`EGRESS_GATEWAY_WS` 必须是宿主机地址**：这个 URL 由 **egress 容器**去连（LiveKit 发起的 egress），写成 `gateway:18882` 会跨栈解析不到服务名，录制卡在 starting 直到超时；同理 `livekit.yaml` 的 `webhook.urls` 恒为 `host.docker.internal:18889`。
- **两个 MinIO 地址方向相反**：`S3_ENDPOINT` 是容器自己连 MinIO 用的（只有容器能解析 `host.docker.internal`）；`S3_PUBLIC_ENDPOINT` 会被签进 presigned URL 交给**浏览器**解析——那里解析不了 `host.docker.internal`（实测宿主机 fetch 直接 ENOTFOUND），故默认 `http://localhost:18900`，跨设备改宿主机 IP。两者共用一变量的后果是「录音列表正常，点播放必失败」。
- **`wss-proxy` 默认不启动，需 `--profile wss`**（它依赖 mkcert 生成的本机证书，证书在 gitignore 里；缺证书时该进程读不到 key 就退出，配 `restart` 即无限重启刷日志）。
- **ASR 镜像依赖与宿主机逐版对齐**（`requirements-docker.txt` 从运行中的宿主机进程实测抓取：funasr 1.3.30 / modelscope 1.37.1 / numpy 1.26.4 / torch 2.8.0 / websockets 15.0.1），不钉版的后果是首建漂到 funasr 1.4.14 + transformers 5.x，识别行为与宿主机不一致而无人察觉。torch 单独 `requirements-torch.txt` 且放通用 requirements 之前，否则改一行普通依赖会击穿 100MB 的 torch 层。
- **服务器一键部署：`scripts/deploy.sh`**（`--check` 只预检不动容器；`--no-build` 按当前镜像收敛）。预检占一半篇幅——本系统的失败模式几乎都是「容器全 healthy 但链路不通」（密钥不一致→入会失败；`NODE_IP` 没填→信令通而 RTC 不通），docker 健康检查只看端口通不通，一条都抓不到。`.env` 只在缺失时从 example 生成、**绝不覆盖**（覆盖一次就把服务器上填好的 `NODE_IP` / `S3_PUBLIC_ENDPOINT` 冲掉）。
- 看日志：`docker compose -f infra/app/docker-compose.yml logs -f gateway`。

---

## 验证清单（Phase 0，全部 ✅）

| 项目 | 怎么验证 |
|---|---|
| 每人独立 Track | 会议 UI 显示多路远端音视频；gateway `/stats` 出现对应 participant |
| Track→Participant Identity | gateway transcript 中的 participantName 与入会姓名一致 |
| Track 持续 PCM 输出 | gateway `/stats` 中 A/B 链路 bytes 持续增长 |
| mute/unmute | ✅ 已验证：前端点静音 → 链路A 停推不再出 transcript、链路B 收到 `{muted:true}`；取消静音恢复 |
| 耳机采集 | ✅ 已验证：耳机基线电平正常（说话 峰值>10000/-16~-26dB；停顿 <3500/-30~-35dB），无回声（P0-1） |
| 外放 50/70% | 30%/50% ✅ 已验证（头几秒误触发，收敛后压回底噪，P0-1）；头几秒已由 Phase 1-B 门控消除（E2E S3 验证）。**70% 待实机定案**，步骤见 P0-1 报告末（削波可能劣化本端识别，门控解决不了） |
| reconnect 后 Track 映射 | ✅ 已验证：gateway SIGKILL 崩溃重启 → 前端退避重连自动重发注册帧 → gateway 重建 ASR session → 转写恢复且 participant 归属正确（`test_gateway_reconnect_capacity.mjs` S1） |
| 小并发字幕互不串扰 | ✅ 已验证：4 人并发 active=4、各自出字零串扰（文本标记与 participant 一致）；第 5 人 capacity_exceeded 广播且不误伤已有四人（同上 S2） |
| AEC 对照 | ✅ 已验证：A/B 两路电平一致（同一路 AEC 后音轨）；AEC 存在收敛延迟短板（P0-1） |
| 采样率解耦 | ✅ 已验证：链路A 48k(Alice48) 与 44.1k(Alice44) 真机均产出 transcript（gateway 归一化到 16k） |

> transcript 面板只显示 Fake ASR 的输出（占位文本 + 电平）。真实识别在 Phase 1 接入。
> 已用自动化测试验证：链路A/B 各推独立 participant 的模拟 PCM → 各自产出 transcript；44.1k 输入亦通过归一化。

---

## API/端点速查

| 服务 | 端点 | 说明 |
|---|---|---|
| token-service | `POST /api/token` | body `{room,identity}` → `{token,serverUrl}` |
| token-service | `GET :18890/health` | 存活(附带 `auth`/`internalAuth`/`llm`/`auditView` 四项配置开关) |
| asr-service | `GET :18891/health` | 存活(与 WebSocket **同端口**, `process_request` 在握手前拦截; 附 `sessions` 与各模型加载状态) |
| audio-gateway | `GET /health` | 存活 |
| audio-gateway | `POST /audit` | **审计落库**(内部 token); token-service 在业务动作后旁路投递, 写 `dbo.AuditLog` |
| audio-gateway | `GET /audit-logs` | **审计查询**(内部 token, 只由 token-service 调): `?page=&pageSize=&action=&actor=&room=&from=&to=&knownOnly=`; 内存模式/库不可用 → 503 + `error` |
| audio-gateway | `POST /audit-purge` | **立即执行一轮保留策略清理**(内部 token), 返回 `{ok,retentionDays,lastDeleted}`; 平时无需调用(启动 + 每 6h 自动) |
| audio-gateway | `GET /metrics` | **Prometheus 文本格式**(内部 token), 约 20 个指标: 进程 / 两链路 bytes·packets·active / 参与者与房间 / ASR 会话与容量 / 持久化计数 / 保留策略。含会议规模数据故放在鉴权之后 |
| audio-gateway | `GET /stats` | 两链路 bytes/packets/active(`/metrics` 的 JSON 前身, 保留给排障) |
| audio-gateway | `WS /ws/audio?subscribe=1` | 订阅 transcript 事件 |
| audio-gateway | `WS /ws/audio` | 链路A 客户端直推 PCM |
| audio-gateway | `WS /ws/egress?room&participant&track` | 链路B Egress 接收端 |
| audio-gateway | `GET /transcript?room=` | 该房间"最近一场" final 转写(Phase 1-D 落库) |
| audio-gateway | `GET /transcript?meetingId=` | **指定历史场次**的 final 转写(历史会议页) |
| audio-gateway | `GET /meetings` | 会议列表(含 segmentCount); **无参数时返回旧形态 `{meetings:[…]}`**, 带 `page` 时改为分页行集(见下一行) |
| audio-gateway | `GET /meetings?page=&pageSize=&from=&to=&q=` | **历史页统一行集**(会议场次 + 仅录音房间混排, 孤儿判定/排序/筛选/计数全在 SQL 侧) → `{total,page,pageSize,rows:[{key,kind,meetingId,roomName,title,status,startedAt,endedAt,segmentCount,participantCount,recCount,recordings:[…]}]}`; `from`/`to` 为 epoch 毫秒, `pageSize` 上限 200 |
| token-service | `POST /api/recording/start` | **开始录制**(全员可操作, 需本房 join token) body `{room,title?}` + `Authorization: Bearer <join token>` → 注入验签 operator 后转发 egress-ctl; 同发起人同房间已有进行中 → 409 |
| token-service | `POST /api/recording/stop` | **停止录制**(只认发起人) body `{room}` + Bearer |
| token-service | `GET /api/recordings[?room=&meetingId=]` | 录制列表(轻量: 不含签名 URL; `&withUrl=1` 才逐条签); 带本房 join token → **只返回自己发起的那一路**, 无令牌返回全量(历史页) |
| token-service | `GET /api/recordings/:id/url` | **按需签**单条 presigned 试听/下载 URL(TTL 3600s); 带 token 时非发起人 403 |
| token-service | `DELETE /api/recordings/:id?room=` | **删除录音**(房间内只认发起人本人; 房间已消失则放行+审计) |
| token-service | `POST /api/recordings/bulk-delete` | **批量删除录音** body `{ids:[…]}`: 带 `Bearer <join token>` 时按验签身份注入 operator、由 egress-ctl **逐条**判归属 → `{deleted,skipped,denied,failed}`(越权 id 进 `denied`, 不整批失败); **不带 token 时不注入身份 → 归属校验退化为放行**(历史页删已结束会议的录音, 审计记 `actorKnown=0`)。自报 `operator` 一律丢弃 |
| token-service | `GET /api/meetings[?page=&pageSize=&from=&to=&q=]` | 历史会议列表(仅透传 query 给 gateway `/meetings`, 参数含义见上一行) |
| token-service | `POST /api/meetings/delete` | **历史会议多选删除** body `{meetingIds:[…]}`: 转 gateway 级联删会议数据 + 转 egress-ctl 删关联录音(整场连数据一起删); 历史页无 join token 时走"房间已消失则放行+审计"分支 |
| token-service | `GET /api/transcript-history?room=｜?meetingId=[&all=1]` | 转写历史(默认截最近 `HISTORY_MAX=500` 条; `all=1` 取整场, 导出用) |
| token-service | `GET /api/audit-logs` | **审计日志查询(需 `X-Audit-Token: $AUDIT_VIEW_TOKEN`)**: 参数透传给 gateway `/audit-logs`。未配置口令 → 一律 401(fail-closed); 内存模式/库不可用 → 503(**≠ 没有记录**)。前端入口: 创建页「🧾 查看审计日志」 |
| egress-ctl | `GET :18889/health` | 存活 |
| egress-ctl | `POST :18889/api/recording/start` | 开始录制 body `{room,title?}` (Phase 1-E) |
| egress-ctl | `POST :18889/api/recording/stop` | 停止录制 body `{room}` 或 `{egressId}` |
| egress-ctl | `GET :18889/api/recordings[?room=&meetingId=]` | 录制列表(默认不签 URL; `&withUrl=1` 才带 presigned) |
| egress-ctl | `GET :18889/api/recordings/:id/url` | 单条录制 presigned URL |
| egress-ctl | `DELETE :18889/api/recordings/:id` | 删除录制(MinIO 对象 + 库行); 权限由 token-service 校验 |

> ⚠️ egress-ctl(:18889) 与 audio-gateway(:18882) 已启用**内部共享密钥鉴权**（Phase 5-A）：
> 除 `/health`（及 egress-ctl 的 `/webhook`，走 LiveKit JWT 验签）外，上表所有直连接口
> 都必须带 `x-internal-token: $INTERNAL_TOKEN`（WS 握手用 `?internal_token=`）。
> token 配置在仓库根 `.env`，由 token-service / plain-frontend / vite dev proxy 在服务端注入，
> 浏览器不持有；**未配置 `INTERNAL_TOKEN` 时退回全开放**（仅本机开发，启动日志会告警）。
> 密钥不替代网络隔离：生产仍须确保 18882/18889 不对客户端可达。真权限(SSO+RBAC)属 Phase 5 后续。
> "仅主持人"这类业务权限仍由 token-service 代理层校验。

> 审计日志查询(`GET /api/audit-logs`)用**独立的只读口令 `AUDIT_VIEW_TOKEN`**(放 token-service `.env` 或仓库根 `.env`)，
> 而不是 join token 身份白名单——因为 `/api/token` 本身无鉴权，任何人都能给任意 identity 签一枚合法令牌，
> 拿它当凭证等于没有门槛。**未配置该口令时查询功能整体禁用(一律 401)**。
> 已知局限: 共享口令无逐人认证、无法撤销单人，逐人审计要等 Phase 5-B 的 SSO。
> 保留策略在 gateway `.env`: `AUDIT_RETENTION_DAYS`(默认 365, `0`=永久需显式声明) +
> `AUDIT_PURGE_INTERVAL_MS`(默认 6h)。清理启动时做一次 + 每周期一轮, 分页 `DELETE TOP (5000)`
> 而非一条 `DELETE WHERE`(一次删百万行会撑大事务日志并长时间持锁, 而这张表正在被写);
> 删除量用清理前后 COUNT 差分测而非累加 `@@ROWCOUNT`(会把清理期间并发写入的行也算进来)。
> 另有 `POST /audit-purge` 供改配置后立即执行一轮。

> 前端录制统一走 token-service(:18890) 同源入口：启停由 token-service **验签入会 join token**
> （只验签取 operator，**不判主持人**，理由见上方"Phase 1-F 录制闭环说明"）后转发 egress-ctl(:18889)；
> 列表带 token 只返回自己那一路，无令牌返回全量。
> `Recording.MeetingId` 记录录制所属场次(audio-gateway 的 Meeting.Id)；早期行为 NULL，
> 历史页按 `room + 时间窗` 兜底匹配。
> presigned URL 的 host 由 egress-ctl `.env` 的 `S3_PUBLIC_ENDPOINT` 决定，
> 局域网其他设备要试听需把它改成宿主机 IP(localhost 只有本机能访问)。

---

## 环境变量

参见 `.env.example`。Phase 0 用 devkey/devsecret；生产环境替换为强密钥并关闭 CORS 宽松设置。

两个跨服务共享配置放**仓库根 `.env`**（各 node 服务先读自身目录再读仓库根）：`INTERNAL_TOKEN`（:18882/:18889 内部共享密钥，留空=全开放，仅本机开发）、`ALLOWED_ORIGINS`（:18890 的 CORS 白名单，逗号分隔，留空=不限制）。生成密钥：`node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`。

---

## 已知边界（如实记录）

- **链路B 现状**：B1（`/ws/egress` 接收端 + Webhook 事件驱动发起端）已就绪；**B2（真实 LiveKit → Track Egress → Gateway → PCM）已于 2026-08-31 在 seminar-aec 多人房间验证通过**（见上方"链路B 状态"）。前置坑：livekit server 必须配置与 egress 共享的 redis，否则 StartTrackEgress 会因找不到 egress 节点而超时。
- **Track Egress → WebSocket → PCM** 是官方支持的 [Track egress](https://docs.livekit.io/transport/media/ingress-egress/egress/track.md)，但需在目标 LiveKit/Egress 版本上确认行为。
- 链路A 与测试端统一使用**固定 256 字节 header**（JSON 左对齐、尾部 0 填充）+ PCM，网关按此解析，不再截断（曾因 32 字节 header 丢失每帧 sampleRate/seq）。
- Fake ASR 只做媒体链路打通，不做识别。VAD 为能量阈值（Phase 1 换 FunASR/Silero）。
- **录制知情权未实现**：录制启停是全员可操作（见"Phase 1-F 录制闭环说明"），因此**普通成员私自开录时主持人无从阻止**，也没有入会提示"本场可被录制"或会议级录制开关。这是产品待办，不是权限校验漏洞（录音内容不超出该成员本来就能实时听到的范围）。
- **录制并发无资源上限**：全员可录意味着 N 人会议最多同时跑 N 路 RoomComposite Egress（每路独立 ffmpeg 进程），而 egress 容器当前**未设 CPU/内存限制**。要收口应加"房间级并发上限"，而不是把启停收成仅主持人——后者是功能回退且安全收益极小。
