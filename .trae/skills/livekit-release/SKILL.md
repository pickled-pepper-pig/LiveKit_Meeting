---
name: "livekit-release"
description: "确定并推进思澜智能会议(livekit_meeting)的版本号并发版。当用户要求发布/部署/上线到服务器、更新版本号、打 tag, 或说「发到服务器」「发布」「发版」时必须先读本 skill, 据提交历史定出正确的 semver 再执行。"
---

# livekit 发版流程

本项目的版本号**必须有依据、可追溯**，不允许随手取。每次发版都按下面的规则从提交历史
推导出下一个版本号，写进唯一来源文件，打 tag，再部署。

## 版本号的唯一来源

`frontend/version.json` 的 `version` 字段 —— **只此一处**，不要在别处再写版本号：

```json
{ "version": "2.2.0" }
```

- 前端页面右下角常显的 `v2.2.0` 就是它（[App.jsx](../../../frontend/src/App.jsx) 里
  `import { version as APP_VERSION } from "../version.json"`，vite 构建期内联）。
- `version.json` 的 `version` 与 git tag `v<version>` 必须一致。

> **为什么不用 `frontend/package.json` 的 version**：`infra/app/Dockerfile.app` 在
> **装依赖之前**就 `COPY frontend/package.json`，改它会让 `npm ci` 那层缓存失效 ——
> 于是**每次发版都要重新联网拉全部依赖**，而服务器容器内访问 npm registry 常超时
> （实测两次 `exit code: 146 / ETIMEDOUT`，发版直接失败）。
> `version.json` 落在 `COPY frontend/`（在 `npm ci` 之后）里，改它不触发重装依赖。

> 为什么不用 commit hash：hash 无法表达"这次改动有多大"，也不便对外沟通。
> 为什么不用后端各服务的 package.json：那四个恒为 `0.1.0`，不随发布变动，不参与发版。

## 版本号规则：Semantic Versioning + Conventional Commits

格式 `MAJOR.MINOR.PATCH`。**从上一个 tag 到 HEAD 之间的提交**决定升哪一位：

| 提交情况 | 升位 | 例 |
|---|---|---|
| 有破坏性变更（`BREAKING CHANGE:` 页脚，或类型后加 `!` 如 `feat!:`) | MAJOR | 2.2.0 → 3.0.0 |
| 无破坏性变更，但含至少一个 `feat` | MINOR | 2.2.0 → 2.3.0 |
| 只有 `fix` / `perf` / `refactor` / `docs` / `chore` / `test` / `style` 等 | PATCH | 2.2.0 → 2.2.1 |

升位后**低位归零**（MINOR 升位则 PATCH=0；MAJOR 升位则 MINOR=PATCH=0）。

### 什么才算 `feat`（MINOR）—— 判定标准，别凭感觉

只有**用户能感知到的新能力 / 新行为**才升 MINOR。判据一句话：
**"以前做不到、现在能做到"** 或 **"行为规则变了"**。

| 属于 `feat`（MINOR） | 不属于（PATCH） |
|---|---|
| 新增一个功能（全屏观看、共享抢占、导出纪要） | 把已有按钮**做得更醒目 / 加文字 / 换图标 / 调间距** |
| 新增一个接口 / 参数 / 配置项 | 改文案、改样式、改配色 |
| 已有功能的**行为规则**改变（如"同一时刻只允许一人共享"） | 修 bug（画面裁切、状态不同步、报错） |
| 新增一种视图 / 模式 / 布局 | 重构、注释、日志、依赖升级 |

> ⚠️ **最容易踩的误判：把 UI 微调写成 `feat`。**
> 本项目真实踩过：`feat(frontend): 全屏观看按钮改为常显带文字` 其实只是让已有按钮更醒目，
> 属 PATCH，却升成了 MINOR（2.4.0 → 2.5.0）。
> 判据：**如果这个功能本身之前就已经存在，改的只是它"长什么样"或"好不好找"，就是 PATCH。**

> ⚠️ **第二种误判：连续几次都升 MINOR，于是习惯性接着升。**
> 看到"最近几次都是 2.3.0 / 2.4.0 / 2.5.0"就默认这次也是 MINOR —— 这是把结果当规则。
> 每次都**从提交内容重新判**，该 PATCH 就 PATCH。PATCH 位长期为 0 本身不是问题，
> 但如果**连续多次都判成 MINOR**，回头检查一遍是不是把打磨/修复当成了新功能。

> 拿不准时：**宁小勿大**。先按 PATCH，只有当确实新增了用户能感知的能力时才升 MINOR。
> 版本号偏小只是不够"好看"；偏大则会让"这次升级有多大"对外失真。

### 提交前缀与升位要一致

前缀是升位的**依据**，别写错：UI 打磨用 `fix(...)` 或 `style(...)`，不要写 `feat(...)`。
若已经写成 `feat` 才发现是打磨，改前缀或按上表重新判位 —— 别让前缀牵着版本号走。

## 当前基线

- 基线版本：**2.2.0**（首次引入版本号时定的，见下"为什么是 2.2.0"）
- 对应 tag：`v2.2.0`

### 已发布版本（下次从这里往后推，别重写历史）

| tag | 升位 | 内容 | 前缀对不对 |
|---|---|---|---|
| v2.2.1 | PATCH | 版本号来源改 `frontend/version.json`（修上次发版失败） | ✓ |
| v2.2.2 | PATCH | 共享画面下沿被工具条压住 | ✓ |
| v2.2.3 | PATCH | 共享画面只露上半截（video 替换元素尺寸） | ✓ |
| v2.3.0 | MINOR | 新增全屏观看、焦点跟随最新共享者 | ✓ |
| v2.4.0 | MINOR | 行为规则变更：同一时刻只允许一人共享 | ✓ |
| v2.5.0 | ~~MINOR~~ | 全屏按钮改醒目+加文字 —— **实为 UI 打磨，应 PATCH** | ✗ 前缀误写 feat |
| v2.5.1 | PATCH | 共享画面文字发糊：脱离 SDK 默认编码参数 | ✓ |
| v2.6.0 | MINOR | 新增门户身份票兑换：消费 `?ticket=` + `/api/portal-identity` | ✓ |
| v2.7.0 | MINOR | 兑换端点新增来源白名单校验（行为规则变更） | ✓ |
| v2.8.0 | MINOR | 纪要管理平台化、附件直传签名、兑票会话 BFF | ✓ |
| v2.9.0 | MINOR | 录音分享链路、入会准入收紧与邀请凭证、MiSans 全站字体 | ✓ |
| v2.10.0 | MINOR | 兑换支持多入口号 `PORTAL_APP_KEYS`（换号缓冲）+ 修带票首屏匿名态 | ✓ |
| v2.11.0 | MINOR | 旧入会卡片/历史审计界面退役、邀请链接改由平台开会页承接（**行为规则变更**，虽前缀写 refactor）；全站页面外底统一为中性灰 + 嵌入态隐藏问答卡 | ✓ |
| v2.12.0 | MINOR | 查阅授权分只读/读写两级；散会收尾自动停掉残留录制；超长转写正文三级降级 + 散会后摘要补偿扫描；录音判权改认录音自己的场次 | ✓ |
| v2.12.1~4 | PATCH×4 | 查阅授权卡的视觉与文案打磨（手型 cursor、补诉求 pill、标题染主色、理由块圆角） | ✓（前缀写 fix，内容是打磨 —— 升位仍对） |
| v2.12.5 | PATCH | 授权卡重构为两栏决策式布局（左内容右操作、左缘状态色条） | ⚠ 前缀写 feat，但"布局重构"按判据表属 PATCH；**升位按 PATCH 走是对的** |
| v2.12.6~7 | PATCH×2 | 审批按钮改直述式（批为只读/批为读写/拒绝）；详情下发 `canEditContent`，只读授权者不再看到行内修改按钮 | ✓ |
| v2.13.0 | MINOR | 历史授权改为「我发出的授权」(decidedBy=me，可收回)、附件上传/删除收紧为编辑资格（**行为规则变更**） | ✓ |
| v2.13.1~5 | PATCH×5 | 撤销态在四处界面各自跟上（列表徽标/申请卡/台账保留）；查阅理由改选填 | ✓ |
| v2.14.0 | MINOR | 只读被授权人可申请升级为读写 | ✓ |
| v2.14.1 | PATCH | 「我发起的申请」卡上给一键升级入口 + 决策栏排版修正 | ⚠ 同上：能力在 v2.14.0 已给，这里只是加按钮，前缀 feat 偏大、升位 PATCH 对 |
| v2.14.2~3 | PATCH×2 | 审批按钮只留一颗蓝钮；升级读写后老只读单不再跟着显示「可修订」 | ✓ |
| v2.15.0 | MINOR | 超管治理口径（全库删除豁免、概览全员开放、超管不下场开会 —— **行为规则变更**）；操作列图标化、编号可复制 | ✓ |
| v2.16.0 | MINOR | 授权通过/撤销旁路写个人收件箱，供门户「消息中心」读取（新增端点） | ✓ |
| v2.17.0 | MINOR | `RECONCILE_ENABLED` 开关（多套 egress-ctl 共库时关对账）；邀请站内通知 + 收件箱删除端点；正文生成部署归属 `ServedBy` + **无转写不投递护栏** | ✓ |
| v2.18.0 | MINOR | 被批准只读/读写的会议在列表页也给「提问」入口；入会换票被拒时给中文原因；「音频资产」列统一时长口径 | ✓ |
| v2.19.0 | MINOR | 复制会议链接改走门户壳的「加入会议」frame 路由（**行为规则变更**） | ✓ |
| v2.20.0 | MINOR | 误触门户刷新后可从开会页「回到会议」；组织架构树支持部门搜索 + 进房预取缓存；目录剔除内置管理员/测试账号；录音默认降到 64kbps | ✓ |
| v2.20.1 | PATCH | 入会后自动检测麦克风是否真的在采集并逐级自救；播放轴零点恒取会议开始（两态不再换尺） | ✓ |
| v2.21.0 | MINOR | 主持人离会即自动散会 + 散会后一律拒绝再入（散会锁，新增 `/api/internal/participant-left` 与 `TOKEN_SERVICE_HTTP`）；「回到会议」横幅挂出前先探会况 | ✓ |
| v2.21.1 | PATCH | 主持人结束会议回到创建页后「回到会议」横幅不再残留（`/api/room-status` 与 `aloneInRoom` 只数人，剔掉 kind=EGRESS 的录制合成器；横幅的记忆改在 effect 里读，不再抢在旧页 cleanup 之前）；纪要管理库「出席人员」hover 名单样式全部失效（portal 弹层的选择器写成了后代式）；站内通知文案统一改说「消息中心」 | ✓ |
| v2.22.0 | MINOR | 问答取材与口径全面改说真话（单块压缩失败不再拖垮整问、按剩余墙钟反推块数、缺口如实声明且「看过的+明说没看的=全场」、跨纪要「观点总结某人」改取**最近**而非最早、发言人过滤收敛为单一定义且署名不再拿声纹簇冒充人名）；会中「更多」下拉退役（邀请他人提到顶栏，「结束全员会议」连同二次确认一起撤——v2.21.0 起主持人离会即自动散会，那条按钮已冗余；全屏只剩 F 键、快捷键说明弹窗删除，均经用户确认有意为之）；「双模型转写 · paraformer/SenseVoice 热切换」写死在每篇上而实测全库 2814 条只有一种模型、15 场无一切换，改为按段级 `AsrModel` 统计 | ✓（`feat` + `fix`；MINOR 的判据是**可见入口/行为退役**，与 v2.11.0「旧入会卡片退役」同一把尺） |
| v2.23.0 | MINOR | 纪要详情在门户里开成**独立标签**（新增 `core/portalTabs.js` 的 `__lmTab` postMessage 协议：open/close/title，400ms 等不到门户 ack 就回落到原 SPA 跳转，独立部署全量 no-op）；纪要列表主题行的状态角标不再零间距贴死（JSX 吃掉了相邻表达式之间的换行空白） | ✓（`feat` 是**新增用户可感知的行为** —— 门户里点详情不再顶掉列表标签；间距那条是 `fix`。混合批次按大的升位） |

| v2.23.1 | PATCH | 转写时间戳改按音频帧到达时刻锚定（旧算法把"进流音频比墙钟少"当成 0，实测 5.64s/小时线性提前，表现为"播放头 16:17 听到的是标注 16:09 那句"；重连后那 12 段端到端滞后从 7s 跳到 38s 同源）；入会合并把同一采集端折回名单已有行（实测 1 个采集端被记成"出席(2)"，门单是判权基准集合）；转写高亮补段内估算进度并三处写明是估算、工具条不再说"任意一句"；侧栏会议时长与起止并回一排 | ✓（三条都是 `fix`：修 bug + 文案/排版，段内底色属既有跟随播放的打磨，非新能力 → PATCH） |

| v2.24.0 | MINOR | 入会默认不开摄像头（`lm_join_cam` 口径由"只有显式关过才是关"翻成"只有显式开过才是开"，没显式开过就不申请视频设备）；新增自拍视图开关（`lm_self_view`，默认关 —— 自己那格不再渲染本地摄像头，避免镜头拍到正在显示本页的外接屏绕成无限镜像）；大画面里摄像头轨道改 `object-fit: cover` 铺满舞台（共享仍 `contain`，修"外接 21:9 屏时画面缩成中间一小块"） | ✓（`feat`×2 + `fix`×1；MINOR 的判据是**默认行为规则变了** + 新增配置项，不是 UI 打磨） |

| v2.24.1 | PATCH | 录音 `StartedAt` 改显式写**宿主机墙钟**（原来吃建表默认 `SYSUTCDATETIME()`，把这一列写到数据库服务器时钟上，而它要对齐的 mp3 第 0 秒与转写 `StartMs/EndMs` 都在本机的 `Date.now()` 口径上） | ✓ |

| v2.24.2 | PATCH | 场次 `Meeting.StartedAt` 同样改显式写本机墙钟 —— 它是前端播放轴的零点（`buildPlaybackAxis` 的 `originMs`），v2.24.1 只搬了录音轴，两钟一旦再失步，轴零点会算出 `rawFrom<0` 从而**把录音开头削掉同样几秒**。转写时间戳 / 文件第 0 秒 / 轴零点三者必须同源 | ✓ |

> ⚠ **v2.24.1/2 的由来 —— 排查"音文对不上"时先想到有两把钟。** 现网症状：播放头 2:27、听到的却是标注 2:03 那句话（会议 172，差约 24s）。
> 根因**不是** ASR 也不是播放换算，而是 **`.86` 宿主机的钟比数据库慢 10.7s**：`NTP enabled: no` + VMware Tools timesync 被禁，
> 开机 19 天自由漂移 ≈6.6ppm。转写/录音用宿主机钟，`Meeting/Recording.CreatedAt·StartedAt` 用 `SYSUTCDATETIME()`，两套口径一错层，
> "跟随播放"就整体平移。取证办法（都可复用）：① 查库里 `CreatedAt − 段尾 EndMs` 是否**恒定**（恒定 = 错钟，不是抖动；该差值与 ASR 延迟无关，
> 因为 CreatedAt 也走库钟）；② 把 egress 的 mp3 解成 50ms RMS 包络（阈值取固定 −45dB，别用分位数——全零帧会把阈值打到 −180dB），
> 对标注做**整体平移求 IoU**，最优平移量就是错位的秒数，不需要逐句 VAD 对齐；③ 三方对表 `mac ↔ .86 ↔ SQL`。
> 处置：`hwclock --hctosys` 步进 + `vmware-toolbox-cmd timesync enable`，再按上两版把三条轴收到同一把钟。
> 顺带纠正一处历史结论：v2.23.1 提交里那个"5.64s/小时、1567ppm 线性提前"的拟合，**量的是这两把钟的相对漂移**，不是真的丢样。

| v2.24.3 | PATCH | 收尾时刻 `EndedAt` 跟上 `StartedAt` 的口径（`endMeeting`/`startNewMeeting(force)`/`finalize`/`forceTerminate` 四处）—— v2.24.1/2 只搬了开始时刻，而 `endedAt − startedAt` 正是"会议时长"与播放轴总长的算法，两列分属两把钟时**时钟差会被算进时长**（10.9s 漂移下一场 3 分钟的会显示成 3 分 11 秒）。`UpdatedAt` 是纯审计列不参与相减，留库钟；`endMeetingById` 与启动对账写的是"最后活动时间"（取段 `CreatedAt`），语义本就不是收尾动作时刻，刻意不动 | ✓（`fix`，且是补 v2.24.1/2 自己的漏，PATCH 无疑） |
| v2.24.4 | PATCH | 取数遇到空体链路故障自动重试一次；代理出站一律不复用连接、浏览器断开时销毁上游流 | ✓（补录：本行 2026-11-04 发 v2.25.0 时补） |
| v2.25.0 | MINOR | 主持人权威落到持久台账（store 新增 `getRoomHost`、`/meeting/new-round` 带 `roomHost`、room-state 的 claimHost 加台账仲裁——续场且台账有主时拒绝顶替并修回 meta）；归零重连宽限拆出 `MEETING_REJOIN_GRACE_MS`（默认 300s，对齐 empty_timeout），`MEETING_IDLE_GRACE_MS`(10s) 保持只管 recordingFinalize/asrSessionManager 口径 | ✓（新增配置项 + 行为规则变更：主持人不再先到先得；`fix` 前缀但含新配置/新字段，按内容判 MINOR） |
| v2.26.0 | MINOR | 邀请链接不得替主持人开局：台账查无此房（从未开过场）时，邀请凭证只有邀请人本人的**验签身份**能进（行为规则变更——此前受邀人先点链接就能把房间开成自己的会、当上主持人）；自报邀请人姓名冒充一律 403（凭证 i 字段人人可解码，认自报等于零成本冒充）；回归用例同步改搭内部令牌铸身份，并把「样本已结束 + 本地 LiveKit 不在线 → 散会锁 fail-closed 落锁」的三处 200 正例降级为 SKIP | ✓（`feat`，行为规则变更，MINOR 无疑） |
| v2.26.1 | PATCH | 过期令牌信令 401（`invalid authorization token`）不再裸报英文：清死令牌并请出房间，文案指路"重新打开/索取邀请链接"（保活 iframe 里 SDK 拿超 TTL 的旧令牌自动重连，王婷凤 2026-11-04 两次实发）；「会议编号」栏拒收整条 URL（不匹配 SL- 前缀时裸房间号分支会把粘贴的链接原样当房间名，建出垃圾会议，同一场事故的另一半） | ✓（两条 `fix`；纯前端，走 v2.24.0 的 docker cp + commit 热更新路径，零重建，回滚位 `:rollback-20261104`） |
| v2.26.2 | PATCH | `clampNum` 未配的数值 env 被静默钳到 min（`Number("")===0` 不是 NaN，走到不了默认值）——现网 `INVITE_TTL_SEC` 从未配过，邀请凭证实际 TTL 一直是 **60 秒**而非默认 12h：主持人发微信、同事超一分钟才点开必 403，"链接时好时坏"这一长期悬案的真身（2026-11-04 审计实证 16:17:34 签→16:19:11 拒；重签 38 秒赶上→成）。修后现场实测 `ttl=43200s` | ✓（`fix`；后端 token-service 走完整镜像链（amd64 build→save/load→force-recreate，回滚位 `:rollback-20261104`），前端 dist 同步热更新使右下角显 v2.26.2；⚠ 本机 `NODE_BASE` 指向的 `docker.1ms.run/library/node:22-alpine` 缓存是 arm64，照 skill 用 `NODE_BASE=node:22-alpine` 覆盖成本地 amd64） |
| v2.26.3 | PATCH | 会中参会者可邀请：invite/invite-notify 的"参会成员"此前只认纪要门单（建档手填 + 散会后 merge），中途入会者散会前不在门单里、会中邀请必然 403（实发：王狄在会议室里被拒）。`getRoomAccess` 新增 `joined` 位（入会台账 MeetingParticipant 实时行），两个邀请端点以它兜底；全局 vis 口径不动。⚠ 另案：REGISTER 帧 displayName 恒 undefined，`MeetingParticipant.DisplayName` 被转写段的 ASR 说话人标签写成截断值（"魏楚洁→魏"），会后 merge 的门单对不上全名 | ✓（`fix`；gateway+token-service 双服务镜像链（回滚位 `:rollback-20261104b`），前端热更新至 2.26.3；现网实证：重建后审计出现 `invite.issue Actor=王狄 ttl=43200s`。⚠ 本机跑 test_join_admission 会因共享真库台账样本漂移而个别断言 flaky（`full 行仍带 roomName` 一条取的是现网最新受限会），判失败前先对样本） |
| v2.26.4 | PATCH | 开轮裁决补 LiveKit 人场证据：`/meeting/new-round` 的"房内活人"此前只数链路A（浏览器麦直传），没给麦克风权限/静音入会的人是隐形的 —— 实发（2026-11-04 16:48）：三人在线但 LinkA=0、安静 6 分钟后新参会者入会，进行中的场被劈成新轮，claimHost 对"新轮"按设计让路，入会者先到先得顶替主持人、离会即散场（meeting.end Actor=范丽君）。修：room-state 把 `listParticipants` 数出的活人数作 `peersLive` 传给探询（本就为 aloneInRoom 查过，零额外往返），gateway 取 `max(roomALinks, peersLive)`；本机 A/B 实证 `[dbg-meeting] probe inProgress reuse` 命中 | ✓（`fix`；gateway+token-service 双镜像链（回滚位 `:rollback-20261105`）+ 前端热更新至 2.26.4。⚠ 本机 test_host_permission 的 3 条录制链 FAIL 是 18900 端口被宿主机 python http.server 抢占、S3 拨到 HTML 页所致，与环境相关与代码无关，判失败前先 `lsof -iTCP:18900`） |
| v2.26.5 | PATCH | 聊天落库与运行期对账补 LiveKit 人场（v2.26.4 的同类残留路径）：转写关闭的纯聊天会里链路A恒为0，实测两条消息间隔超 10s 宽限即被劈成新场次（内容半截、问答/回看只看到尾巴）；对账"最后活动"不含聊天、跳过判据只有链路A，全员静音的在线会 10 分钟即被结场并误触发纪要生成。修：saveChat 转发附 `peersLive`（**刻意不剔除发信人**——能发消息的人本身就是会议活着的证据）、gateway /chat 取 max、对账候选 SQL 并集 MeetingChat、结场前问新内部端点 `/api/internal/room-presence`（有人或未知一律跳过本轮，宁漏勿误杀）。固化回归：test_concurrent_join(S5)/test_chat_continuity/test_idle_then_join(E1 静音375s复刻事故) | ✓（`fix`；gateway+token-service 双镜像链 + 前端热更新至 2.26.5。⚠ 当日两次发版撞名：本行回滚位是 `:rollback-20261105b`（v2.26.4 那行记录的 `:rollback-20261105` 已被本次覆盖为 v2.26.4 镜像，v2.26.3 回滚位在 `:rollback-20261104b`）；容器目录归 root，往 gateway 容器摆临时探针须走 `docker cp 到 /tmp + exec -u root mv` 两段式） |

> ⚠ **改"某一列的时钟口径"必须把与它相减的那一列一起改。** v2.24.1/2 连着发两版都只动了 `StartedAt`，
> 直到 v2.24.3 才补上 `EndedAt` —— 单看每版都自洽，合起来却把时长读数的口径改坏了。落这类改动前先把
> "**哪几处会拿这两列做差**"列出来（本次是 `meetingSpanSec` 与 `recWindowMs`），成对改完再发。
>
> 验证这类改动的手法（比"跑一遍看对不对"有区分度）：**把 `Date.now()` 伪装成比真实墙钟早 7 秒**，
> 走真实代码路径建行 + 收尾，再读回两列。同钟则 `endedAt − startedAt` 只剩真实耗时、`库钟 − startedAt ≈ 7s`；
> 仍吃库钟的那一列会直接把 7s 显在时长里。两把钟已校准的现网**不加这个偏移根本分不出谁是谁** ——
> 只在同步着的钟上跑一遍，改前改后都是"看起来对"。
> 两个坑：① 探针脚本必须放在**被 import 那个服务自己的目录下**，跨服务 import 会让 tedious 拿到另一份
> `mssql` 的 Type 实例，报 `parameter.type.validate is not a function`；② 容器内 `/tmp/probe.mjs` 里
> `import("mssql")` 解析不到包（ESM 按文件位置找），得放进 `/app/backend/<svc>/` 下再跑，用完 `rm`。

| v2.27.0 | MINOR | 查阅授权可直接发放（超管/主持人/名单内，`grantPermissionOf` 与审批权同源）+ 出席名单自助编辑（仅超管/主持人，工号优先比对，`attendeeEditPermissionOf`）；asr 帧级攒段；摘要节奏改按时长 | ✓（`feat`；**部署 2026-11-09 补齐，分两次**：tag/version 当日已就位但 .86 未上代码。第一轮只发了 token-service+plain-frontend，结果「发放授权」POST 依旧 404——v2.27.0 同时给 **gateway** 加了 `POST /access-grants` 路由与 573 行存储层，旧 gateway 原样 404 回传；教训：**token-service 的平台接口多是转发 gateway 的薄壳，改了 token-service 必须查 gateway 是否也有配套路由**，发版 stat 里 gateway/sqlServerStore 占大头时两个镜像都得发。第二轮补齐 gateway（回滚位 `:rollback-20261109` / `:rollback-20261109b`），现网 bundle `index-BIeNYSNG.js`=2.27.0、token/gateway 容器内新符号均命中。⚠ 服务器 `ADMIN_IDENTITIES` 未配，超管判定只认登录号 `admin`，名单/主持人路径照常）。同日第三轮（v2.27.0 伞下 hotfix，无新版本号）：**egress 写出的 MP3 自带坏 Xing TOC**（实测 10% 处偏差 +3320s、25% 处 -326s），浏览器顺序播不查它、seek 才查 → 「拖了就对不上转写」；修法 `xingNeutralize.js`（清零首帧魔数 4 字节，帧流一字节不动，幂等）挂进 `_finalizeFromInfo`，存量 42 个对象用 `backend/egress-ctl/scripts/fix-mp3-xing.mjs` 在 .86 回填完毕（dry-run 复扫 0 待修）。排障方法论：**别信文件头声明，逐帧走查对照真实帧位**——同样的手法下次直接抄 `python3` 帧解析（本会话有现成脚本）。 |

| v2.27.1 | PATCH | Xing 中性化正式发版（即上行的第三轮 hotfix 转正：`xingNeutralize.js` + finalize 挂钩 + `scripts/fix-mp3-xing.mjs` 回填脚本 + 单测；存量 42 个对象已在 .86 回填） | ✓（`fix`；egress-ctl 镜像当日上午已随 hotfix 部署、内容与本次提交一致无需重建，本次仅重建 plain-frontend 烧 2.27.1（回滚位 `:rollback-20261109c`），现网 bundle `index-DsgfxA06.js`=2.27.1） |

| v2.27.2 | PATCH | 播放联动消费逐场校准 SkewMs：`recWindowMs`/`buildPlaybackAxis` 把录音窗口起点统一平移 `-skewMs`（后端链路 v2.27.1 已带字段，前端单点改动全链路跟上）；未校准回落原行为。存量 4 场校准落库（+800/+300/-2600/-1000ms，各场不同），客诉场 +800ms 与 python 包络取证 +0.9s 互证 | ✓（`fix`；纯前端走 docker cp 热更新（回滚位 `:rollback-20261109e`），热换文件后 `unhealthy` 一闪自愈——skill 已有此条警告，再次证实；bundle `index-CEgHzWs-.js`=2.27.2，`skewMs` 属性访问可作 minify 后的验证指纹） |

| v2.27.3 | PATCH | 音文对齐终局三件套：① `xingNeutralize` 终版修法——8-bit TOC 对长文件天生 ±9s 起步（78min 每刻度≈18.4s），CBR 改写 LAME 标准 `Info`+flags=0x3（无 TOC）形态让浏览器退回线性估算+帧头重同步（精确到一帧），VBR 才按帧走查重建 TOC；② skew 校准升级仿射（`skewMs`+`skewRatePpm`，实测 78min 从 0ms 漂到 +2.4s 的速率差），前端 `recWindowMs`/`wallToFileSec` 消费；③ gateway 重启后转写续写复活已 ended 场次（`_meetingForAppend` 补 Status/EndedAt 复位，修「起止 6 分钟 vs 时长 50分54秒」的冻结矛盾）+ 纪要页首句高亮改句子区间求交 | ✓（三条 `fix`；gateway+egress-ctl+plain-frontend 三镜像链（回滚位 `:rollback-20261110`），本机 NODE_BASE 的 docker.1ms.run 缓存仍是 arm64，照例 `NODE_BASE=node:22-alpine` 覆盖；bundle 含 2.27.3、两容器源码指纹均命中。**发版实证泛化**：.86 存量 42 个 mp3 用终版修法全部重跑，100% 判 CBR、0 error 0 no-tag——修法与具体文件无关的承诺有了数据。会中部署实证了 ③：重启冻结 EndedAt 后，等下一条转写落库即自动复活 | 

| v2.28.0 | MINOR | 修改记录留痕扩到密级/出席/授权（MinuteRevision 新增 visibility/attendees/access_grant 三类：密级存枚举原文、出席记加入/移出/重新加入且同名补资料不留痕、授权记授予/调整/收回含剔除联动撤权；操作人 token-service→gateway 透传为 Actor）；**deleteMeetings 级联清单补 MinuteRevision**（漏了删场必因 FK 回滚）；前端修改记录页签改版（Segmented 三组带计数 + timeline 头像节点 + 新旧值行内直出不再藏 hover）；涉密按钮口径对齐后端 editPermissionOf（主持人 ∨ 管理员）；切进页签/保存后强制重取 | ✓（`feat`，新用户可感能力无疑；gateway+token-service+plain-frontend 三镜像链（回滚位 `:rollback-20261110b`），NODE_BASE 照例覆盖 amd64；真库回归 test_minute_revision_trace 24/24；容器镜像 ID 与本机构建逐一对上、源码指纹（visibility 留痕 SQL / operator 透传）命中、bundle `index-Bd1vJpYY.js` 含 2.28.0。坑：.86 上 compose 服务名是 `gateway` 不是 `audio-gateway`，`config --services` 先认一眼） |

| v2.28.1 | PATCH | 多人会议回归网（`test_multiplayer_invite_flow` 25 用例真入会真库，钉住实发四类怪象：会中续场/超宽限劈场/跨场聊天隔离/主持人顶替）钉出真缺口：**召集人落库改 claimHost 收尾统一幂等投递**——顶替被拒（权威值修回 meta）与主人重连（meta 已定）两条路径原先不投 `/meeting/host`，开新轮后本轮 `Meeting.Host` 永远 NULL、历史页"召集人"空列；幂等由 gateway `WHERE Host IS NULL` 承担 | ✓（`fix`；仅 token-service 镜像链（回滚位 `:rollback-20261111`）+ 前端 docker cp 热更新显 2.28.1（bundle `index-HpnRvQ2z.js`）；容器源码指纹 `payload.claimHost && meta.host && newMeetingId` 命中；gateway 未动不用发——`/meeting/host` 端点早已存在，本修只是把调用点挪出首次 claim 分支） |

| v2.29.0 | MINOR | **进了会的人一律计入出席**：出席此前只由链路A（浏览器麦直传）决定，而链路A 只在「转写开着且麦克风未静音」时才连，闭麦入会者整行不进 `MeetingParticipant`、散会 merge 出的门单跟着少人（实发 5 人显 3 人）——改以 room-state 的 `isJoin` 为入会事件源（每客户端必经、身份已验签），命中后幂等补一行台账（新内部端点 `POST /meeting/participant-upsert`，`ISNULL` 只补不降、重入清 `LeftAt`）并补 `DisplayName`；**详情页改整页滚**（页签吸顶 + 正文卡内滚 + 工具条吸顶/输入框钉底）；AI 回答一键复制；正文清洗器补块级隐式闭合 + `.doc h4` 小节蓝条（治「保存后小节样式丢失」） | ✓（`feat`×2 + `fix`×2；gateway+token-service+plain-frontend 三镜像链（回滚位 `:rollback-20261112`），`NODE_BASE=node:22-alpine` 覆盖 amd64。现网 bundle `index-DznV1QmK.js` 含 2.29.0、CSS `index-Bj-B2AdO.css` **与本地 dist 同 hash**、容器源码指纹 `participant-upsert`/`closeTop` 命中、新端点不带令牌返 **401**（旧镜像是 404）即路由已上；egress-ctl 只被 health 等待未重建（`Up 2 days`）；三容器近 1 分钟零 error）

| v2.30.0 | MINOR | **静音不再误判散会 + 录音自愈双保险**（治 2026-11-13 实发「转写 32 分钟、录音 1 分半」SL-20261113-1f083a24）：① 前端静音改 `pauseFeed` 保连不送帧（WS 保留、采集图 level-only、静默期 25s 心跳帧 `{type:"hb"}` 防代理/NAT 掐死半开连接——链路活性原本全靠音频帧本身证明，gateway 对未知 type 文本帧本就静默忽略故主体零改动；AI 转写总开关仍真断，它同时是录制开关）；② gateway 定稿宽限期 `MINUTE_GEN_GRACE_MS`（默认 60s，`Archived` 与 `GenStatus=ready` 合并判「定稿态」）+ 定稿后新增 `MINUTE_GEN_REGEN_MIN_SEGS`（默认 20 段）自动重生成、人工稿豁免；③ token-service room-state 的 `isJoin` 发现「转写开关仍开 + 无进行中录制」就 fire-and-forget 补开录制（幂等由 egress-ctl `reuseActive` 承担，只真新起一路才写审计）；④ 修改记录页签过滤 AI 自动留痕（按 Actor 判，数据不动） | ✓（`feat`×2 + `fix`×2 混批按大升位；gateway+token-service+plain-frontend 三镜像链（回滚位 `:rollback-20261113`，gateway 容器名是 `livikit-app-gateway-1` 不带 audio 前缀）；真机栈测试全绿：test_minute_generate 40、test_rolling_summary 64、test_recording_resume_rejoin 13（补录归属同场次/幂等复用/关转写不补开）；现网 bundle `index-CYYQXUNx.js` 含 2.30.0、容器指纹 token-service「离会重进补开」×4 / gateway `scheduleGrace`×2 命中、镜像 ID 与本机构建逐一相同、三容器零 error。**残留缺口**：最后一个开转写的人真离场超 12s 宽限录音照停（egress 终态），靠 ③ 在有人重进时补出第二段；离场期间转写者永不回来则补不开（无入会信号），第一版刻意不做对账侧补开） |
| v2.30.1 | PATCH | 复制会议链接改回能用：门户 2026-11 把 frame 路由改成 `/frame/<应用标识>/<入口标识>/<页面>` 并迁移了测试库 75 条 `portal_menu.path`，而会议应用拼邀请链接时硬编码的落点仍是旧格式 `/frame/meeting_summary_v1/…` → 受邀人点开是「模块 meeting_summary_v1 未配置嵌入地址」整面白屏；新版门户虽有兜底搬家，但那次 `replace` 只换路径，挂在旧地址上的 `?room=&invite=` 跟着丢（门户侧那处一并改了，**属 silan-portal 仓、未随本版发**） | ✓（`fix`，PATCH 无疑；**纯前端 docker cp 热更新、零重建**（回滚位 `:rollback-20261119` = `981616dcb4cc`），bundle `index-DjV8XM27.js` 含 2.30.1 与新路径、`room-bookings`/`RoomCalendar` 各 0 命中（预约三页那批未夹带，用 `git worktree` 从 tag 单独构建取净产物）；18180/10010/9444 三口同 hash、三容器 `Up 5 days` 未重建、换文件瞬间在跑的 `SL-20261119-40cd1f1c` 链路未断、网关 0 error。⚠ **正在开会的人那一屏仍跑旧包**，须其刷新后重新复制才拿到新链接） |
| v2.30.2 | PATCH | 邀请链接中文路径逐段 percent-encode：`PORTAL_JOIN_FRAME_PATH` 的 `/会议-发起/加入会议` 裸中文段在微信里被截断（微信识别 URL 碰非 ASCII 即断），受邀人点开只剩 `/frame/meeting/meeting_summary_v1` 落空白表单；改为逐段 `encodeURIComponent`（`/` 保持原义不发 %2F）链接全串 ASCII，门户 `normPath` 本就先解码再比对菜单路径，零改动等价兼容 | ✓（`fix`，PATCH 无疑；**纯前端 docker cp 热更新、零重建**（回滚位 `:rollback-20261119b` = `aad77a4af19a` 即 v2.30.1 的 local），净产物照 v2.30.1 用 `git worktree` 从 tag 构建、未夹带工作区预约三页（`RoomCalendar` 0 命中）；bundle `index-Dp_cHnkq.js`=2.30.2 与本地 dist **同 md5**（`82858d1f`）、编码指纹 `["会议-发起","加入会议"].map(encodeURIComponent)` 命中、容器 `Up 6 days` 未重启、unhealthy 一闪自愈、网关 0 error） |
| v2.31.0 | MINOR | 会议室预约三页（预约日历 / 我的会议 / 会议室管理）：读内部门户库里的泛微 e-cology 镜像表，经 token-service 新增的身份断言桥（`BOOKING_API_BASE_URL` + `BOOKING_ASSERT_SECRET` + 三个 `BOOKING_*` 调参项）取数，缺配置一律 503 中文说明；周/日/月三档共用一次取数、房名多选、月档 6×7 月历格按房间着色、悬停卡新增 `side:"right"` 落点；「我的会议」按 `sys_user.oa_id` 与镜像 `creater_id`/`person_id` 同套编号归户（刻意不按姓名兜底）；台账全员可读、新增/修改只认服务端 `isAdmin` 且写本侧自管的 `meeting_room_local`；同步脚本 `sync-ecology-{rooms,bookings}.mjs`（无 `--apply` 即预演）。另修「我参与的」：新增 `role=attend` = 名单内**且**非主持，让 chip 数与列表同源 | ✓（`feat` + `fix` 混批按大升位；MINOR 判据是**三个新页面/新视图 + 新端点 + 新配置项**，不是 UI 打磨。⚠ 本机三个 `:local` 镜像全是**当日 arm64** 的本地开发产物 —— 正是本 skill 第 1 条坑的活体，照 `DOCKER_DEFAULT_PLATFORM=linux/amd64 NODE_BASE=node:22-alpine` 重建后才 save/load，构建后逐个查 `.Architecture` 确认 amd64；`--force-recreate token-service gateway plain-frontend` 连带把 `egress-ctl` 纳入计划，但它 `:local` tag 与在跑镜像 ID 逐字相同故 compose 判 `Running` 未动，`asr-service` 刻意不在依赖链上（其 `:local` 有两个 ID 且都不等于在跑的 `2abe64436a39`，**别去点名它**）；回滚位 `:rollback-20261123`（token `cc037145…` / gateway `fc0207c0…` / frontend `981616dcb…`）。现网实证：bundle `index-pkN2EM_W.js` 含 `2.31.0`（裸串，带 `v` 搜不到）、9444 门户入口同 hash、三容器镜像 ID 与本机构建逐一相同、三条预约端点 503 中文提示、真库上 `host 21 + attend 8 = mine 29`（旧版 chip 写 8 点进去 29 行，现已对齐）、三容器零 error。**功能未开闸**，见下条） |

| v2.31.1 | PATCH | 修会议室三页裸开即**白屏**：`IdentityGate({ me, children })` 只接 `me` 一个 prop，门槛态那一行却写了裸 `meError`（它是 `useBookingIdentity()` 返回对象的属性），而全站没有 ErrorBoundary → 身份确认已结束且无门户会话时整棵树被卸载，控制台报 `Uncaught ReferenceError: meError is not defined`。改为 `me.meError`，三页共用这一处组件、一处收口。v2.31.0 的发版自测没撞上，是因为当时带着门户身份进来、`me.ready` 为真直接进正文 | ✓（`fix`，修报错、非新能力 → PATCH。纯前端 `docker cp` 热更新、零重建（回滚位 `:rollback-20261124` = `dbe0309bc486`）；**净产物用 `git worktree` 从 tag 构建**——工作区另有 7 个未提交 WIP 文件（token-service、MeetingRoom、RoomAdminPage、routes 等），在本机工作区直接 build 会把它们一起发上去。实证：bundle `index-RgFyo3WR.js` 与本地 dist **同 md5**（`77f8b2ee`）、18180/10010/9444 三口同 hash、指纹由旧包的裸 `` :meError?` `` 变为 `:t.meError?`、含裸串 `2.31.1`、五容器 `Up` 天数未动、换文件瞬间 unhealthy 一闪即自愈。浏览器实证两条分支都过：匿名裸开 18180 显示「需要门户身份」卡（不再白屏），带门户票进来（`?ticket=`，`http://192.168.65.86:18180` 在服务器覆写的 `PORTAL_IDENTITY_ORIGINS` 里，curl 自测必须补 `-H 'Origin: …'` 否则 403）显示「会议室占用加载失败：…未配置…」失败卡且「重试」真再发一轮 503；控制台两档均零 error，版本号显 v2.31.1。**版本号在左侧边栏底部，不在右下角**（本 skill 与项目规则里写的是"右下角"，核对时看左下角）。⚠ 可复用的判据：**未声明的裸标识符打包器不敢改名（改名等于改语义），所以 ReferenceError 文案里的变量名就是源码里的原名**，拿它直接去现网 minify 包里逐字搜即可定位。**这三页仍受上条「未开闸」约束**：带门户身份进来仍回 503 未配置，本版只修白屏、不涉开闸） |

| v2.32.0 | MINOR | **会议室三页改由 token-service 直连内部门户库 `SilanPortalTest`，摘除经 silan-public-page 的代理与身份桥**：新增 `roomBookingStore.js`（逐字移植对侧两条 MyBatis XML 的 SQL 与合并形态）与 `roomBookingLogic.js`（按日展开、参与人归户、区间判定），五个端点（`room-bookings/{rooms,occupancy,mine}`、`room-resources` 读写）改为本地取数；`GET` 三条与 `POST/PUT` 台账的闸门不变（仍只要求门户身份、写侧另判 `isAdmin`）。配置项换血：删 `BOOKING_API_BASE_URL` / `BOOKING_ASSERT_SECRET` / 三个 `BOOKING_*` 调参项，新增 `PORTAL_DB_{HOST,PORT,NAME,USER,PASSWORD}`（缺任一项 fail-closed 503 并点名缺哪个，只影响这三页）。`sql/portal-meeting-schema.sql` 是四张镜像表的**结构副本**（建库/改列比对用，不是变更单）。对侧 `Ecology*` 接口与本仓的身份桥同时退役，两侧不再需要共享同一把密钥，也不再依赖对侧是否发版 | ✓（`feat`：新增配置项 + 取数链路架构变更，MINOR 无疑。**只发后端**——接口路径与出参键名逐字未改，现网前端包（`index-RgFyo3WR.js`，左下角 v2.31.1）无需重建；`package.json` 加 `mssql` 使 `npm ci` 层失效，构建需联网。部署链：本机 `DOCKER_DEFAULT_PLATFORM=linux/amd64 NODE_BASE=node:22-alpine docker compose build token-service`（构建后查 `.Architecture=amd64`）→ `docker save \| ssh docker load` → 服务器 `.env` 追加 `PORTAL_DB_*` → `docker compose up -d --force-recreate --no-deps token-service`（**`--no-deps` 是刻意加的**，否则按本 skill 坑 2 会连带重建 gateway/egress-ctl）。回滚位 `:rollback-20261125`（`dfd950a7a26e`）、配置备份 `/root/token-service.env.bak-20261125`。现网实证：容器内 `roomBookingStore.js` 在位、`printenv PORTAL_DB_PASSWORD` 未被 `#` 截断、门户 9444 入口带 `lm_portal` Cookie 三条读端点回真数据（`room-resources` `total:193`、occupancy 已逐日展开、`mine` 按 `oaId=52111` 收窄到本人），gateway/egress-ctl/asr 的 `Up` 天数未动。**工作区另有他人两处未提交 WIP 已排除在外**（`MeetingRoom.jsx` 入口号改 `meeting_summary`、`RoomFormModal`+`RoomAdminPage` 撤下类型/容量列）——本次按 hunk 过滤暂存（`git hash-object -w` + `git update-index --cacheinfo`），提交后这两个文件仍显示未提交，勿当作已发。⚠ 现网 `PORTAL_APP_KEYS=meeting_summary,meeting_summary_v1` 两号并存，入口号收敛不依赖本版） |

| v2.33.0 | MINOR | 把 v2.32.0 发版时按 hunk 排除在外、留在工作区的两笔在途改动补发出来（经用户确认「A+B 全发」）：**A**「入口号跟随门户收敛」——门户 2026-11-24 把这套系统(10010)上的 `meeting_summary_v1` 与遗留 `summary` 统一收敛回 `meeting_summary`，邀请链接的 frame 路径随之由 `/frame/meeting/meeting_summary_v1/…` 改为 `/frame/meeting/meeting_summary/…`（旧路径门户仍在兜，只是多一跳 replace），`index.js` 补两处入口号注释；**B**「会议室台账撤下类型与容量」——表格去掉两列（设施与说明同吃剩余宽度，避免只留一列吃余量横出大片空白）、表单去掉这两项但**保存时按打开时读到的原值随载荷回传**（后端整行覆写生效值，不回传会把库里原本登记的类型与容量抹成空）、状态筛选默认「启用」、搜索字段与页签描述同步 | ✓（`fix` + `feat` 混批按大升位；MINOR 的尺沿用 v2.11.0 / v2.22.0 的「**可见入口退役 / 默认行为变了**」，不是 UI 打磨 —— 台账少两列、表单少两项、进页面默认口径从「全部」变「启用」。**只发前端**：A 的 `index.js` 是纯注释、B 全在前端，接口路径与出参键名一字未动，`token-service` 无需重建镜像。前端走 `docker cp` + `docker commit` 热更新（与 v2.24.0 / v2.31.1 同一条路子；**必须先提交再 build**，否则工作区的他人 WIP 会被烘进净产物——本次 5 个文件已全部入 `261d5f1` + `9528c44`，工作树干净）。回滚位 `:rollback-20261125`（`238512f29814`）。实证：三口（18180 / 9444 / 10010）同 bundle `index-DmntsF0G.js`、含裸串 `2.33.0` 与 `/frame/meeting/meeting_summary`、`index.html` 指向新包、旧包 `index-RgFyo3WR.js` 已从容器内删除、五容器 `Up` 天数未动、`unhealthy` 一闪约 20 秒后自愈。⚠ 两处已知遗留：① `docker inspect` 的 `container.Image` 仍是 `dbe0309…` 而 `:local` 被 commit 换成本次新 ID —— 这是 `docker commit` 的正常形态（容器 `.Image` 只记录创建时那份），别误判成镜像漂移；② 「已本地覆盖」的 hover 说明仍写着「名称、类型、容量、设施、说明、状态与照片以本页登记值为准」，而表单已不再编辑类型与容量（值仍随原值回传，故表述不算错，但下轮碰这块时可收敛）） |

| v2.34.0 | MINOR | **「预约日历」能添加与取消会议**（此前这三页只能读泛微镜像，看着格子空着也订不进去）：`POST /api/platform/room-bookings/{add,cancel}` 两条写直接往 `dbo.meeting_booking(+_member)` 插**本侧自造的负数编号行**（编号 = `min(本表最小编号,0)-1`），与两条读同表，故刷新即见、零 DDL；`scripts/sync-ecology-bookings.mjs` 的两条下架语句加 `oa_booking_id > 0` 守卫放过本侧行；**不回写泛微**（使用者裁定），弹窗页脚把这一句写给人看；取消是软删、入口只对「负编号 + 登记人是本人」开放；登记的占用闸口与日历画的那一格同源 `buildOccurrences`，撞上回 409 点名是哪一场、哪个时段、谁登记的；表单**不收楼宇与楼层**（预约镜像表实测无该列，`meeting_room.building/floor_name` 实测 193 间只有 39/40 间有值——位置是房间台账属性、由所选房间唯一决定） | ✓（`feat`：新增接口 + 以前做不到的能力，MINOR 无疑；不是 UI 打磨。**双镜像链**：`DOCKER_DEFAULT_PLATFORM=linux/amd64 NODE_BASE=node:22-alpine docker compose build token-service plain-frontend`（本机依赖层全命中缓存，零联网）→ `docker save \| ssh docker load` → `cd infra/app && docker compose up -d --force-recreate --no-deps token-service plain-frontend`（`--no-deps` 是刻意的，实测 gateway `Up 43 hours` / egress-ctl `Up 2 weeks` 未动）。回滚位 `:rollback-20261125b` 指向发版前那两份 `:local`（token `6a75f354d484` / frontend `4d4dfddde0e5`；更早的 v2.32.0 那侧仍留成 `:rollback-20261125`）。**随版必须 rsync `scripts/sync-ecology-bookings.mjs`**——见下方那条更正。实证：本地容器 + 浏览器走通四条路径（带票进页面渲染出 28 间房与格子占用、点空格子预填登记成功且刷新后仍在、重复时段 409 且红字落在「结束时刻」栏并点名既有会议、详情弹窗「取消会议」二次确认后格子回到空白态且「我的会议」不再列出，预约编号实测 `-1`/`-2`）；现网 18180 与 9444 同 bundle `index-D0l03swW.js`（与本机 dist 同名）、含裸串 `2.34.0`、两容器 `.Image` 与本机构建 ID 逐字相同、容器内 `insertBooking`/`room_booking.create` 指纹命中、`POST .../add` 不带身份回 **401 而非 404**、真票兑换后 `room-resources` 回 `total:193`、token-service 零 error。库里两条测试行按设计留成 `del_flag='2'`（取消即软删，行不删））

| v2.34.1 | PATCH | 修 v2.34.0 那条**静默的取号缺陷**：「取号 → 插预约 → 插名单」收进同一事务，读 `MIN` 那句带 `UPDLOCK, HOLDLOCK` 且只看负号区（与 `Math.min(0, MIN(全表))` 等价，只把锁范围从整表收到几行）。旧实现假定"并发由唯一索引兜底"，而 `uk_oa_booking_room` 是 (编号, 房间) —— **不同房间不违例**，实测两发并发落在同一个 `-3` 上（A=200/房24004、B=409/房24005 两行同时入库），随后一次取消把两间房的会一起带走；名单表那条 `uk_oa_booking_person(oa_booking_id, person_id)` 更把 B 伪装成「两人同时登记，请刷新后重试」，而它的会议行其实已经提交，人照提示再登一次就是重复订房。顺带把「时段不得已经过去」补到服务端（原先六道形态判据里唯独它落在浏览器，实测服务端直接收下三天前的预约 `200/-5`，而那行在「我的会议」里看得见却没有取消入口）——时钟取门户库 `GETDATE()` 而非进程钟，容器默认 UTC、这些日期是东八区墙钟，用进程钟会把"过去"判到八小时之后反而拦掉正当登记 | ✓（两条都是 `fix`、无新能力 → PATCH。真库回归新增第 7 组钉住本缺陷（并发两发编号不重号 + 取消其一不带走另一场），逻辑单测新增 5 条过去时段判据、`nowText` 由调用方注入使单测不随当天时间漂移。本地容器 + 现网各跑一次：过去 400、未来 200/`-14`(本地)、`-15`(现网)、取消 200。**双镜像链**同 v2.34.0，回滚位 `:rollback-20261125c`（token `61de54904c57` / frontend `c4a6fe16ff31`，即 v2.34.0 那两份）。现网实证：18180 与 9444 同 bundle `index-BOsjMR2T.js`、含裸串 `2.34.1`、容器指纹 `SQL_ALLOC_LOCAL_BOOKING_ID`×3 / `portalNowText`×1 / `nextLocalBookingId`×0、gateway `Up 43 hours` 与 egress-ctl `Up 2 weeks` 未动。⚠ `ssh` 上去记得 `cd /home/livekit-meeting/infra/app` 用绝对路径——本次第一次 recreate 因登录目录是 `/root` 而 `cd infra/app` 失败，容器实际没换，靠 `docker ps` 的 `Up 19 minutes` 才看出来） |
| v2.34.2 | PATCH | 「登记会议 / 修改出席名单 / 发授权」三处共用的组织架构选人块（`core/ui/OrgPicker.jsx`）在平台侧被压瘪：定高线原先套在**整块**上（`.plf .inv-picker { height: 360px }`），而块里那行已选 chips 是 `flex: none` 的内容项，于是选 2 人时两列列表还有 324px、选到 30 人时 chips 铺开 190px、列表被挤成 162px —— 部门树只剩两行、人员列表只剩一行，**人越多越难继续加人**（登记会议可留空也可选满 50 人，所以它最先暴露）。改法是把定高线只套在 `.inv-cols` 上（`flex: none; height: 320px`，320 = 原 360 总高减去 chips 那行与间距，观感不变），chips 另限 `max-height: 150px` 后自带内部滚动，两块各自独立伸缩；`.modal-body`（加载中 / 目录出错那一态）补同一条 `min-height` 免得首帧跳高 | ✓（`fix`，改的是既有控件的排版、无新能力 → PATCH。⚠ 中途曾把 `height` 改成 `min-height` 试了一版，实测两列被两千人目录铺成 6038px、弹窗 6653px —— **定高线只能收紧不能放宽**，`min-height` 只封下限、封不住上界，那版没提交。实证口径同前：本地 `npm run build` + `docker cp` 进容器后取 DOM `getBoundingClientRect`，左框 258 / 右框 225 / chips 150 封顶，全选 50 人两框不变；`.inv-picker` 走的是 `platform.css` 那一棵别名子树，三处调用点一次全修。本版纯前端，走 v2.24.0 那条热更新路子（rsync dist → `docker exec -u root` 删旧 → `docker cp` → `chown/chmod` → `docker commit` 固化，零重建），回滚位 `:rollback-20261125d`（`1d4e5eb23232`，即 v2.34.1 那一份）。现网实证：18180 产物 `index-BsHODrRb.js` / `index-NZ2HGqdT.css`、侧栏徽标 v2.34.2，四条 `.inv-picker` 规则逐字命中，换文件那一下健康检查短暂 `unhealthy` 后自愈，gateway `Up 43 hours` 与 egress-ctl `Up 2 weeks` 未动） |
| v2.35.0 | MINOR | **「登记会议」支持按天周期与跳天登记，选人器改独立弹窗**：表单加「无 / 按天」分段控件（缺省「无」与加这一栏之前同形），「无」下截止日期置灰并由起始日期同值（前端跟随 + 服务端 `normalizeBookingForm` 收口，两边必须收同一个值）；「按天」= 区间内**每天占同一时段**，周期借 `repeat_type` 存且只在本侧负号行上解释（判据当时叫 `isDailyRow`，现已扩成 `recurrenceOf` 并多出「按周」一档，见下条核对项）；新增只读预检 `POST /api/platform/room-bookings/conflicts`（与写侧共用同一个 `resolveBookingPlan`，两处判据一字不差），跨天区间先弹逐日清单（哪几天空着、被占那天哪一场占到几点、谁登记），人点「只登记 N 个空闲日」才带 `skipOccupied` 重发，订得上的日子按连续日期**归并成段、一段一条行**（一次事务写多段，取号仍在段循环与那把锁下），于是不点即整单 409、点了可各自单独取消；平台三处弹窗（登记会议 / 修改出席名单 / 查问授权）的与会人员一律改成**只读输入框 + 独立选人弹窗** `core/ui/OrgPickerDialog.jsx`（草稿态、点「确定」才回传），不再把两列树内嵌进本已有七八栏的表单里互抢高度 | ✓（`feat`：新增接口 + 新增参数 + 以前做不到的能力（一次登一周），MINOR 无疑，不是 UI 打磨——同批改的选人形态只是顺带把三处收口成一只壳。**双镜像链**：本机 `DOCKER_DEFAULT_PLATFORM=linux/amd64 NODE_BASE=node:22-alpine docker compose build token-service`（`.env` 里 `NODE_BASE=docker.1ms.run/…` 那份是 arm64 缓存，照例覆盖；构建后查 `.Architecture=amd64`）→ `docker save \| ssh docker load` → `cd /home/livekit-meeting/infra/app && docker compose up -d --force-recreate --no-deps token-service`；前端照 v2.24.0 那条 `docker cp` + `docker commit` 热更新（零重建，`unhealthy` 一闪约 30 秒自愈）。回滚位 `:rollback-20261125e`（token `da4264887537` / frontend `db79f06c9b37`，即 v2.34.2 / v2.34.1 那两份）。现网实证：18180 / 9444 / 10010 三口同 bundle `index-B0DehlcD.js`、含裸串 `2.35.0` 与 `room-bookings/conflicts`；容器内 `planFreeDays`×2 / `room-bookings/conflicts`×1 / `repeatType`×3 命中、`.Image` 与本机构建 ID 逐字相同（`a503382f4bea`）；`/conflicts` 不带身份回 **401 而非 404**；容器内直拨 `192.168.65.161:1433` 读到 `meeting_room` 193 行与 `repeat_type int DEFAULT ((0))`；浏览器真登记「按天」2027-03-08~10 → toast「3 天内每天 09:00–10:00」、月历三天各一根色块、详情显「周期 按天」、取消后三天同消（编号 `-31`，已复原）。gateway `Up 46 hours`、egress-ctl `Up 2 weeks`、asr `Up 4 weeks` 未动，三容器零 error。⚠ **本版另夹带一笔工作区遗留改动**（`RoomFormModal` 撤下台账表单页脚的覆盖说明与备注提示语，单独一个 `style` 提交）——它先于本次编码存在于工作区、已被烘进 dist，为避免"产物与提交不符"一并发出，需要时单独 revert） |
| v2.36.0 | MINOR | **「预约日历」月视图的格子空白处能直接点开「登记会议」**（此前月历一格只有两个手势：点日期数字切日视图、点自己的条子看详情；想登记得回页顶点那颗按钮再重挑日期）：手势靠 `e.target.closest(".rb-mday, .rb-mitem, .rb-more")` 分流，格内三处已有点击一律不被格子抢走（判据不用 `e.target === currentTarget` —— 那会把条子周围那圈 padding 也算成"别的元素"，实测格子内容宽只有 105px，越挤越点不中）；房间只在顶部「房名」筛到只剩一间时预填，没筛或筛多间留空（这一格答的是"这一天"、不是"这间房这一天"）；全空的格子另写一句灰色「点这里登记会议」兜底（手型变化在 42 个格子里没人看得见），有内容的格子不摆那句以免把最后一条挤没；跨月补白格与整日已过去的格子不给这个手势 | ✓（`feat`：以前点不到的格子现在点得到，MINOR 无疑。**纯前端发版、零重建**——本次不含任何后端改动，走 v2.24.0 那条 `docker cp` + `docker commit` 热更新（回滚位 `:rollback-20261125f` = `f8a54ec43ac0`，即 v2.35.0 那一份）。实证：18180 / 9444 / 10010 三口同 bundle `index-CZe27y46.js`、含裸串 `2.36.0` 与「点这里登记会议」；`token-service` 容器 `.Image` 仍是本版那份 `a503382f4bea` 未被牵动、gateway `Up 46 hours` / egress-ctl `Up 2 weeks` 未动、换文件后仍 `healthy`（本次没出现 unhealthy 一闪）；浏览器现网复验四条判据全过且**零写请求**（网络记录只有换票与三条读，两次弹窗都只点「取消」）。⚠ 现网实测 11 月只有 25–30 这六格开放该手势（1–24 按 `isWholeDayPast` 判为已过），复验取样必须取往后的日子，否则会得到"点了没反应"的假失败） |
| v2.37.0 | MINOR | **日视图轨道的空白处也能点开「登记会议」**（三档视图里只剩日档没有登记入口，而日档一行就是一间房的一整天，看着最像能点的格子，点上去却什么都没发生 —— 用户原话「日视图怎么点击没有任何反应？？」）：这一行的落点同时定得下**房间 + 日期 + 那一刻**，是三档里预填最全的入口，故表单额外收一个 `preset.beginMin`（当日 0 点起的分钟数）；时刻折回**所在半小时格子的起点**（人对着网格线点，给一个 09:37 等于没预填）、缺省开一小时，23:30 那种只剩 29 分钟的收在 23:59（本平台不支持跨零点，服务端同一判据）；色块与「当前时刻」线靠 `closest` 摘出手势，整日已过去的那天不给；指针用 `crosshair` 而非 `pointer`，因为落点决定时刻 | ✓（`feat`：点不到的格子现在点得到，MINOR 无疑。**纯前端、零重建**（回滚位 `:rollback-20261125g`），三口同 bundle `index-DpthA8Ae.js`、含裸串 `2.37.0`；`token-service` 的 `.Image` 逐字仍是 v2.35.0 那份 `a503382f4bea`、gateway `Up 47 hours` / egress-ctl `Up 2 weeks` 未动、四容器全程 `healthy`（本次换文件没出现 unhealthy 一闪）。本地浏览器实证三条判据全过：逐行跟随房名、日期跟随当天、时刻跟随落点（三组互证，含"向下取整而非四舍五入"的一条反例）；点色块只出详情不弹登记（并用**同一行同一 offsetY** 做了色块 vs 空白 A/B，排除"点歪了才没弹"）；翻到 11-24 后**同一个 offsetX** 不再弹窗，证明差异只来自日期闸门。全程零写请求、未产生任何预约数据。⚠ 日档这条手势的取证必须用 `elementFromPoint` 预命中再点：`browser_click` 对 1808px 宽的 `.rb-drow` 做 scrollIntoView 居中时会让落点漂移，本次就漂出过一次误开弹窗并误勾了三人（点取消关闭，未提交）） |
| v2.37.1 | PATCH | **日视图改成一格一格的可点格子**（用户看图提要求：「有每个单元格，鼠标 hover 的时候这个单元格会变成灰色，点击之后出现添加会议的弹窗」）：上一版按整条轨道换算鼠标坐标，功能上能订但说不清三件事 —— 看不出落在哪一格、看不出一格空不空、hover 是整条轨道一起亮。现在逐格出 DOM（一格 = 半小时、铺满轨道高、透明，网格线仍由轨道背景画），空格子悬停染灰 + 手型、点击按那格起点开一小时；被占用条压住的格子标 `.occ` 不参与（占用条只盖轨道上部几行 lane，底下的格子照样露着，不标就会出现"格子在一条会底下、点下去却说空着"）；整日已过去那天不出这些格子 | ✓（`fix`：把刚发的入口做得看得见点得准 + 收窄可点范围，无新能力 → PATCH，宁小勿大。**纯前端、零重建**（回滚位 `:rollback-20261125h`）；三口同 bundle `index-DNRuott2.js`、含裸串 `2.37.1` 与 `rb-dcell`；`token-service` 的 `.Image` 逐字仍是 `a503382f4bea`、gateway `Up 47 hours` / egress-ctl `Up 2 weeks` 未动、四容器全程 healthy。本地实证三条判据全过（悬停只染那一格：同行 48 格直方图 1 变灰 47 透明；点空格子房名/日期/时刻逐项跟随；长占用条底下的 `.occ` 不变灰不弹窗，用"同一派发法打同行空格能弹窗"做有效代理对照），控制台零报错。⚠ 逐格的代价实测 28 间 × 48 格 = 1344 个透明 div（其中 148 个 `.occ`），只在日档当天存在；与本文件早先"不为画线出 DOM"那条不冲突 —— 禁的是只为画线，这里每格都担着 hover 与点击两件真事。⚠ 另外 `browser_click` 的 hit-test 守卫会拒绝对 `.occ` 这类无 title、不进可访问性树的元素做偏移点击，取证这类"不该有反应"的格子得改用合成事件 + React props 双重取证） |
| v2.38.0 | MINOR | **「登记会议」的周期由「无 / 按天」改成「无 / 重复」，重复能勾具体星期几**（仍借 `repeat_type` 编码、零 DDL：`0=无` / `1=每天（全选归一写成 1 而非 255）` / `128 \| 星期掩码=按周`，判据锁在 `roomBookingLogic.recurrenceOf` 的「仅本侧负号行」守卫上，泛微镜像的正数行永不受影响）；新增两条拒单（一个星期都没勾、区间 ∩ 勾选为空集）、「时段已过去」改取区间内**最后一个勾选日**；`planFreeDays` 归并判据从「自然日相邻」改成「中间没有被占的 own 日」（否则一次按周登记被拆成 N 条单日行、取消退化成逐日点）；旧前端包送的 `cycle=daily` 继续接受（等价 repeat + 全选 —— 前端是静态包、后端是容器，两者不会在同一瞬间换掉）；表单把已选与会人从"藏在输入框那行顿号串里"改成框下一枚一枚摊开、带 × 就地摘人；另修日期面板月份与星期列头漏英文（dayjs 语言包未设） | ✓（`feat`×2 + `fix`×1：以前订不了「每周一三五例会」、新增 `weekdays` 参数与两条新拒单规则 → MINOR 无疑，不是 UI 打磨。**双镜像链，顺序是硬约束：先后端后前端** —— 新前端送 `cycle:"repeat"` 而老后端会判「预约周期只能是「无」或「按天」」当场拒单，反向组合则安全。本机 `DOCKER_DEFAULT_PLATFORM=linux/amd64 NODE_BASE=node:22-alpine docker compose build <服务>`（`.env` 里 `NODE_BASE=docker.1ms.run/…` 那份实测仍是 arm64 缓存，照例覆盖；`NPM_REGISTRY` 沿用 `.env` 的 npmmirror 不另给值 —— 本 skill 没有规定它取什么，`package.json` 未动故依赖层全命中缓存、零联网）→ 逐个查 `.Architecture=amd64` → `docker save \| ssh root@192.168.65.86 docker load` → `cd /home/livekit-meeting/infra/app && docker compose up -d --force-recreate --no-deps <服务>`（`--no-deps` 刻意加，实测 gateway `Up 2 days` / egress-ctl `Up 2 weeks` / asr `Up 5 weeks` 全程未动）。回滚位 `:rollback-20261125i`（token `a503382f4bea` / frontend `1d9a38e69ba3`）。本版**无新配置项、无 DDL、未改 compose 与 sync 脚本** → 不需要 rsync 任何文件（服务器 `scripts/sync-ecology-bookings.mjs` 那两条 `oa_booking_id > 0` 守卫实测仍在，命中 2 次）。发版前判空场：`/api/room-status?room=probe` 回 `{"active":false,"participants":0}`、gateway 最后一条日志停在 2026-11-24 05:22。现网实证：token `bfab2a88d429` / frontend `117ce6d6d166`，两容器 `.Image` 与本机构建 ID 逐字相同；容器指纹 `recurrenceOf`×5 / `REPEAT_MARKER`×3（**同一条命令打在旧镜像容器上是 0 / 0**，指纹有区分度）；18180 / 9444 / 10010 三口同 bundle `index-CQA4x1OW.js` + `index-C-gy0Tzt.css`、含裸串 `2.38.0`、旧包 `index-DNRuott2.js` 在容器 dist 里 0 命中；现网容器内这两个文件的 md5 与本机 `npm run build` 产物**逐字相同**（js `334e173e7c50248b3a30f1f602cc18c5` / css `f66454fed8a9751d48326ecbfb5c0b03`）；未登录七条闸门全 **401 而非 404**（rooms / occupancy / mine / room-resources / conflicts / add，另加经 18180 代理的 rooms）；token-service 日志共 6 行、`fatal\|warn\|error` 0 命中，发版当场已有 `[portal-identity] 兑换成功 user=admin key=meeting_summary` 真实流量走通。**本版未做**：现网没有真登记一场按周的会（写侧只验到闸门）、没有浏览器端交互实证。**⚠ 本机 18080 那套开发栈刻意没跟着 recreate**（用户正在页面上操作）—— 它跑的是发版前的本机 arm64 镜像 + 热补丁，新 UI 在（bundle `index-DmscZ--D.js`）但左下角版本徽标仍显 `2.37.1`，这不是"没发上去"，见项目规则 6；另：本机 `livekit-meeting/{token-service,plain-frontend}:local` 两个 tag 已被本次 amd64 构建挪走，下次本机 `up -d` 会拿到 amd64 那份走 Rosetta） |

| v2.38.1 | PATCH | 已选与会人那排 chips 从「登记会议」表单里搬进「选择与会人员」弹窗内（三处共用 `OrgPickerDialog`，它原先用 `showPicked={false}` 把 OrgPicker 自带的名单行关掉、改在表单里另铺一排）：勾完人在点「确定」**之前**看不到选的是谁、选错得关掉重开，而登记表单本身八栏，那一排还会把备注与提交按钮顶下去。`platform.css` 的 `.inv-picker .inv-picked`（限高 150 自滚、不挤两列列表）本就是为这个位置写的，本次只是把它接上；表单侧留「已选 N 人 + 清空」，并删掉随之无人用的 `.plf .inv-picked.in-field` 规则。「修改出席名单」「查问授权」两处一并跟过去，三处形态一致 | ✓（`fix`：能力（选人/看人/摘人）本就存在，改的只是它显示在哪、好不好找 → PATCH，宁小勿大。**纯前端、零重建**热更新（`docker cp` dist + `docker commit`，回滚位 `:rollback-20261125j` = `117ce6d6d166` 即 v2.38.0 那份；**必须先提交再 build**，净产物 `index-OsKGcI9Q.js` / `index-C6HJKeZK.css`，CSS 与上一版本同名同 hash 属正常——本次只动 JS 里的 `version.json`）。实证：18180 / 9444 / 10010 三口同 bundle、含裸串 `2.38.1`、容器内 `index-CQA4x1OW.js` 0 命中（旧包已删）；`in-field` 0 命中而 `inv-picked` 1 命中即本次改动指纹；`docker ps` 的 `Up 41 minutes` 未重启、`.Image` 仍是 `117ce6d6d166`（`docker commit` 的正常形态，见 v2.33.0 ①）；换文件后 `unhealthy` 约 30 秒自愈。本地与现网各跑一次浏览器实证，判据三条全过：弹窗内 `.inv-picker` 子节点由 `.inv-cols` 变 `.inv-cols` + `.inv-picked`（顶边 480 ≥ 列表底边 472，50 枚 chip 带 ×）、登记表单作用域内 `.inv-chip` 为 0、侧栏徽标显 v2.38.1；两次都只点「取消」，全程零写请求、无新预约 |

> ⚠ **本版实证中撞到的两条本机环境坑（都不是产品缺陷，但都会把人带走偏）**：
> ① **`fetchPortalDirectory` 只取 `PORTAL_APP_KEYS[0]`，不像 `/api/portal-identity` 那样逐号重试**。
> 门户入口号收敛后，若把旧号 `meeting_summary_v1` 排在第一个，症状是「添加会议」弹窗里
> 「与会人员」整块显示「组织架构目录暂不可用」（`/api/platform/{companies,categories}` 恒 503），
> 而日历、兑换、登记主链路全部正常 —— 因为那一栏可留空。日志指纹：
> `[platform] 门户目录响应异常: HTTP 200 code=40103 msg=入口未注册或未启用：<旧号>`。
> 多号并存时**把门户当前认的那个号放第一位**。
> ② `scripts/start-all.sh` 起的宿主机中继是 `nohup` 后台进程，**在工具会话里会被回收**，
> 表现为过一会儿 `portal-relay`/`portal-db-relay`/`db-relay` 全没了、页面报 `fetch failed` 与 503
> （`status.sh` 显示 `[stopped] … pid 已退出`）。要么用常驻终端跑，要么每次实证前重新起一遍。
> 另记：审计经 gateway 落会议库，本机没起 `db-relay`(18434) 时每次写操作都带一行
> `[audit] 落库失败 action=… HTTP 503` —— 与业务写是否成功无关，别据此判定功能坏了。

> ⚠ **更正上一条 v2.34.0 之前写的「服务器仓库工作区必须是新的那一份」**：实测
> `.86:/home/livekit-meeting` **不是 git 检出**（`git log` 停在 v2.7.0 时代那一串提交），
> 历次发版全靠 rsync 与镜像投递，`scripts/` 下**原本连 `sync-ecology-{rooms,bookings}.mjs` 都没有**。
> 所以"带上新脚本"这件事只能落成**显式 rsync 那一个文件**（本版已把 bookings 脚本发过去，
> md5 与本机一致、两条 `oa_booking_id > 0` 守卫都在；rooms 脚本仍未发，本仓无同步需求时别顺手发）。
> 核对守卫用 `grep -c '\[oa_booking_id\] > 0'`（带方括号——裸写 `oa_booking_id > 0` 只会命中注释那一行）。

> ⚠ **详情页这套布局的坑记下来，别再往回改**：「限高」与「吸顶」是两件事，必须两条途径并存。
> 只靠 `.pin`（滚到吸顶线才定高）会在**大视口 + 短内容**下彻底失效——整页压根滚不动，卡片按内容高
> 缩在半路（实发：952px 视口 / 283px 空提问屏 / 输入框停在屏幕中间，而 683px 视口一切正常，
> 于是"我这边是好的"来回绕了三圈）。修法是 JS 另量「卡片未滚动时距视口顶的距离」写成
> `--detail-fill-h` 做 `min-height` 兜底（该值不随 scrollTop 变，故不会"撑满→多出跑道→再撑满"）。
> 另外两条 CSS 铁律：① `min-height:100%` 遇到 `flex` 算出来的父高（`basis:auto`）**不解析**，
> 长期空转，要靠 flex 链撑；② 撑满用的 `card-bd-fill`/`pane-fill`/`ask-log` 三条**不能挂 `.pin`**，
> 只有 sticky 才需要那个前提。
>
> **验证口径**：这类布局只能拿 DOM 数值说话，别读截图小字（本次两次把原型稿/旧包的文案读错，
> 白绕一圈）。一行足够定位：`.view.clientHeight` / 卡片 `class` 有无 `pin` / `--detail-view-h`
> / 卡片 rect.top·bottom / 输入区 rect.bottom 与卡片 bottom 的差（期望 17px = 16 内边距 + 1 边框）。

> **会议室三页的发版核对项（直连门户库之后）**：这三页由 token-service 直连内部门户库
> `SilanPortalTest`，不再经 silan-public-page 的 Java 接口，也不再需要两侧的共享密钥。
> 服务器侧 `.86:/home/livekit-meeting/backend/token-service/.env` 必须配齐 `PORTAL_DB_HOST` /
> `PORTAL_DB_USER` / `PORTAL_DB_PASSWORD` 三项（缺任一项 = 那七个端点回 503 并点名缺哪个变量，
> 这三页整体不可用，但**不影响其余任何功能**，也不会让进程起不来）。
> 容器内填的是中继还是真地址取决于那台机的网段：macOS 开发机的容器打不到 `192.168.65.0/24`，
> 须 `PORTAL_DB_HOST=host.docker.internal` + `PORTAL_DB_PORT=18435` 并确认
> `scripts/status.sh` 里 `portal-db-relay` 在跑（它随 `start-all.sh` 起，别用裸前台进程顶——
> 与 `llm-proxy` 那次掉线事故同一条教训）；服务器侧容器可直接拨 `192.168.65.161:1433`。
> 改 `backend/token-service/.env`（compose 的 env_file 就是这一份）里的 `PORTAL_DB_*` **必须
> `docker compose up -d token-service` 重建**该容器才生效（env_file 在容器创建时读入，
> `docker restart` 不重读）。
> 「预约日历」上的添加会议与取消那两条写直接往 `meeting_booking(+_member)` 插负数编号行，
> 发这版时**要连同 `scripts/sync-ecology-bookings.mjs` 一起带上去**——那脚本的两条下架语句靠
> `oa_booking_id > 0` 守卫放过本侧行，服务器上还是旧脚本 + 有人跑了同步，本平台登记的会议就会被
> 静默置 `del_flag='2'`（日历上会自己消失，且没有任何报错）。该脚本是人工执行的，不带 cron，
> 所以发版当场不产生效果，但**服务器上那一份必须是新的**——那台机不是 git 检出，只能显式 rsync
> 那一个文件过去，落位判据见上面 v2.34.0 下面的更正块。
> **预约周期借用 `repeat_type` 这一列，判据不许放宽**：库里不加新列，本侧负数编号的行按
> `0 = 无`（只订起始日那一天）/ `1 = 每天`（区间内每天占同一时段）/ `128 | 星期掩码 = 按周`
> （低 7 位 bit0=周一 … bit6=周日，只在勾选的那几个星期占同一时段）解释；勾选**全选时归一写成 `1`**
> 而不是 255，让新老行同形。**泛微镜像的正数行永远按
> 「连续占用」读**，与本列取什么值无关。这条收窄判据是 `roomBookingLogic.recurrenceOf`（v2.35.0 时叫
> `isDailyRow`，同时看 `repeat_type` 与 `oa_booking_id` 的正负），去掉它 = 本平台擅自改写别人家数据的解释，泛微哪天
> 搬来一个 `repeat_type≠0` 的行（哪怕正好落在 128..255、在它自己的语义里是另一套重复编码），日历上那几天的占用就会凭空变形。2026-11-25 现网实测：全库
> `ISNULL(repeat_type,0)<>0` 的 8 行**全是本侧自测遗留行**（都已 `del_flag='2'`），镜像行仍恒为 0，
> 所以这条借用目前不与任何真数据争列。
> 四张镜像表的建表与改列不归本仓：DDL 由 silan-public-page 侧走 Bytebase 工单，那边改列时必须
> 同时通知本仓改 `roomBookingStore.js`，否则表现是这三页集体 503 并点名「表结构与本服务所依赖的
> 不一致」（缺表 / 改列都归这一档，SQL 原文在报文的 `detail` 里）。本仓在
> `backend/token-service/sql/portal-meeting-schema.sql` 存有一份结构副本，用途是门户库整体重建或
> 新搭联调库时一次性建表、以及改列后比对列形态——它不是变更单，平时不要拿它去动共享库。

> **最新已发布 = v2.38.1（2026-11-25）**，下次从它往后推。
>
> ⚠ **v2.24.0 是纯前端发版，`.86` 上没有走"rsync dist + up -d"** —— plain-frontend 镜像里
> `dist` 是 `COPY --from=web-build` 烧进去的，compose **没有给它挂任何 volume**（`docker inspect -f
> '{{json .Mounts}}'` 实测为 `[]`），所以照上面第 6 步 rsync dist 再 `up -d` 只会得到"代码上了、
> 页面没变"的静默无效发布。本次走的是 §0 硬约束 1 里那条小改动路子：本机 `npm run build` →
> `rsync frontend/dist/ .86:/tmp/…` → `docker exec -u root … rm -rf /app/frontend/dist/{assets,fonts}`
> （**必须 `-u root`**：容器以 `node`(1000) 运行而 dist 属 root，普通 exec 会全部
> `Permission denied`）→ `docker cp /tmp/…/. …:/app/frontend/dist/` → `chown -R root:root &&
> chmod -R a+rX` → `docker commit … livekit-meeting/plain-frontend:local` 固化。
> 好处是零重建（容器不重启、不连带重建 token-service/gateway，`Up` 天数不动）；
> 代价是换文件那零点几秒首页探针会失败一次（`docker ps` 短暂显示 unhealthy，随后自愈，
> 别据此回滚）。发布前先留 `docker tag <旧ID> …:rollback-<日期>`，本次为 `rollback-20261102`。
>
> v2.12~v2.21 这一段是 2026-10-21 用 `git log <前一 tag>..<tag>` 逐段**反推补录**的 —— 这张表当时
> 停在 v2.11.0，于是照着表推的人会把基线当成 v2.18.0，而实际最新 tag 已经是 v2.19.0（那一版是
> 按表外流程发的）。教训：**每次发版当场补一行**，别攒着；动手前先 `git describe --tags --abbrev=0`
> 而不是信这张表。
>
> ⚠ 上表里三处 `⚠` 都是同一个方向的错：**把 UI 打磨写成 `feat`**（见上面那张判定表）。它们没有
> 造成升位错误（发版时按内容判成了 PATCH），但前缀与升位不一致会让下次反推的人多看两遍才放心 ——
> 写 commit 时前缀就该按判据表挑 `fix/style/perf`，别指望发版时再纠。

> v2.5.0 升多了，但按硬性约束**不重写已推版本**，保留。它的教训已写进上面的判定标准。

### 为什么基线是 2.2.0（历史依据，勿擅自改动）

引入版本号时，仓库**没有任何 tag，提交信息里也没有版本号**，`package.json` 统一是 `0.1.0`
（从未对外发布过，不能作为基线）。故按项目实际演进定基线：

- 2026-09-02 首个提交自述「企业智能会议系统 POC 初始版本（Phase 0 + Phase 1-A~1-E 已验证
  链路）」—— 这是 **1.0.0**：核心链路跑通、具备可用形态。
- 此后 Phase 1 收尾（稳定性与自愈）等实质演进 —— 累积为 **1.x**。
- 上线生产（`dify.silan.com:18443`）跑真实会议，会议+转写+问答+纪要+录制全部闭环、
  并加入 ASR 说话人归属自适应等能力 —— 视为 **2.x**。
- 取 **2.2.0** 作为"引入版本号这一刻"的基线，与用户确认过。

## 执行步骤

1. **看上一个发版点**
   ```bash
   git fetch --tags
   git describe --tags --abbrev=0        # 上一个 tag，如 v2.2.0
   git log --oneline <tag>..HEAD         # 本次要发布的提交
   ```
   若没有任何 tag（首次），基线即上表的 `2.2.0`。

2. **按上表判定升位**，从提交前缀统计：
   ```bash
   git log --pretty=%s <tag>..HEAD | sed -E 's/^([a-z]+)(\(.*\))?!?:.*/\1/' | sort | uniq -c
   # 破坏性变更另查：git log --pretty=%B <tag>..HEAD | grep -E 'BREAKING CHANGE'
   ```
   注意两点：
   - 看的是**提交的语义**，不是文件改了多少行；
   - 前缀只是线索，**要按"什么才算 feat"那张表逐条复核** —— 前缀写成 `feat` 但实际是
     UI 打磨/修复的，按 PATCH 算（本项目已经这样误升过一次，见 v2.5.0）。

3. **写入唯一来源**：改 `frontend/version.json` 的 `version` 为新版本号。

4. **提交**（版本号单独一个 commit，便于回溯）：
   ```bash
   git add frontend/version.json
   git commit -m "chore(release): v2.3.0"
   ```

5. **打 tag 并推送**（tag 名必须与 version 完全一致，带 `v` 前缀）：
   ```bash
   git tag v2.3.0
   git push gitlab86 main v2.3.0   # 代码与标签一起推
   ```

   > 推的是 **`gitlab86` = `git@192.168.65.86:silan/livekit-meeting.git`**（就是现网那台，
   > 服务器据此可查发布点）。老远端 `gitlab`(`git@192.0.23.81:slian/livekit-meeting.git`)
   > 自 2026-10 迁移后**已不可达**，别再照它写；`origin` 是 GitHub 备份，服务器拉不到。
   > 推之前 `git remote -v` 认一眼当前地址，别照抄本文档的历史命令。

6. **部署到服务器**（现网在 **`192.168.65.86:/home/livekit-meeting`**，2026-10-09 从 192.0.3.56
   整体迁来；命令细节与这几条硬约束（含镜像名旧拼写、必须 `--force-recreate`）见
   `docs/服务器更新流程.md` §0）：
   ```bash
   # .86 无外网、无 git：不能 git pull、不能 --build。
   # 正确姿势 = 本机/能联网的机器构建 → docker save | ssh load → 在 .86 上 recreate。
   rsync -a frontend/dist root@192.168.65.86:/home/livekit-meeting/frontend/   # 或整份改动文件
   ssh root@192.168.65.86 'cd /home/livekit-meeting/infra/app && docker compose up -d plain-frontend'
   #                          ^ 必须 cd 进 compose 目录：v2.27.1 从仓库根 -f 执行不加载 .env
   ```

   > ⚠ **发后端/token-service 时代码改动"上去了但没生效"的三个静默坑（v2.10.0 一次全中）：**
   >
   > 1. **本机是 arm64，`.86` 是 x86_64。** 构建必须
   >    `DOCKER_DEFAULT_PLATFORM=linux/amd64 docker compose build <服务>`；
   >    默认构建出的 arm64 镜像 load 上去会 `exec format error`。
   >    ⚠ **只设这个变量还不够 —— 2026-10-22 实测**：`infra/app/.env` 的 `NODE_BASE` 若指向
   >    某个本机只缓存了 **arm64** 变体的 tag（当时是 `docker.1ms.run/library/node:22-alpine`），
   >    buildkit 会去镜像站补拉 amd64 的那份，而镜像站慢到 90 秒只挪 1MB（56MB 那层），
   >    看着像卡死；此时若有人不带 `DOCKER_DEFAULT_PLATFORM` 手搓过一次 build，本机
   >    `plain-frontend:local` 就被换成 arm64 且**没有任何报错**。
   >    两个动作缺一不可：① 构建前 `docker image inspect <NODE_BASE 那个 tag> -f '{{.Architecture}}'`
   >    认一眼本机缓存的是不是 amd64（本机 `node:22-alpine` 与 `docker.m.daocloud.io/library/node:22-alpine`
   >    是同一个 amd64 镜像，可直接 `NODE_BASE=node:22-alpine` 覆盖走本地缓存、零网络）；
   >    ② 构建后对**每个**镜像再查一次 `.Architecture` 再 save —— 顺序反了就是把 arm64 推上去。
   > 2. **同 tag 换镜像，`up -d` 不会重建容器。** 镜像内容变了但 tag 还是 `:local`
   >    → compose 认为无需变动 → 容器里跑的仍是旧代码，且一切"健康"。
   >    **发布必须写 `docker compose up -d --force-recreate <服务>`。**
   >    ⚠ 但**它不止重建你点名的那个服务** —— 2026-10-22 只发 plain-frontend，日志里
   >    `livikit-app-token-service-1` 也被 `Recreated`：`--force-recreate` 会连带重建该服务
   >    `depends_on` 的依赖。所以"我只动前端、后端不碰"这句承诺并不成立。
   >    两个动作：① 发之前知道依赖链上谁会被一起重建（据此判空场，别只盯着自己那个服务）；
   >    ② 发之后 `docker inspect <那些容器> --format '{{.Image}}'` 认一眼镜像 ID 仍是上一版
   >    那个 —— ID 没变就是"原地重建、代码没退"，可接受；变了才是事故。
   > 3. **服务器上 compose 里的镜像名可能还是旧拼写 `livikit-meeting/*`**（改名提交 `2394af6`
   >    当年没同步到 `.86`）。本机 load 的是 `livekit-meeting/*` → 服务器按旧名找镜像，
   >    找到的是迁移时那份老镜像 → 又是静默跑旧代码。
   >    要么 load 后补 `docker tag livekit-meeting/X:local livikit-meeting/X:local`，
   >    要么 rsync 服务器上的 `infra/app/docker-compose.yml`（后者顺带修好其它漂移）。
   >    2026-10-21 核对：`.86` 上六个 `image:` **已是新拼写**（历次 rsync 带过去的），当下不必
   >    再补别名 tag —— 但这没有"永久修好"可言，**每次发版仍要 `grep "image:" docker-compose.yml`
   >    认一眼**再决定；本次若改了 compose（加环境变量等），必须记得 rsync 它，否则代码发了、
   >    配置没发，功能会静默关闭。
   >
   >    ⚠ **`asr-service` 曾是这条的活体例外 —— 2026-10-21 已修**。当时服务器上 compose 写的是
   >    `livekit-meeting/asr-service:local`（新拼写），但 `.86` 上**根本没有这个 tag**，只有
   >    `livikit-meeting/asr-service:local`（旧拼写，12 天前构建）—— 在跑的容器用的正是旧那份，
   >    所以一直"正常"。后果：任何让 asr-service 重建的操作（**连不带服务名的 `docker compose
   >    up -d` 都会踩**）都会去要新拼写的镜像 → 无外网 → 拉取失败 / ASR 直接起不来。
   >    现已补出 `livekit-meeting/asr-service:local`（构建办法见下节），**漂移消除**，旧那份留成
   >    `livekit-meeting/asr-service:rollback-20261021`。但这次核对还翻出**第二层漂移**：那份旧镜像
   >    比仓库落后 51 分钟，缺 `2394af6` 给 `server.py` 加的离线钉权重（`model_kwargs`）—— 现网只是
   >    靠"联网失败回落本地缓存"活着，属于运气。**教训：镜像名对了不等于代码是新的**，发 asr 前先
   >    `docker inspect --format '{{.Created}}' <镜像>` 对一眼镜像构建时间和仓库最后一次 asr 提交。
   >    同日逐个核对：`token-service`/`plain-frontend`/`egress-ctl`/`audio-gateway` 四个**新拼写
   >    镜像都在**，不受影响；`wss-proxy` 两种拼写都没有镜像，但它挂在 `profiles: ["wss"]` 下
   >    默认不启动（证书是 gitignore 的本机产物），**属正常，别当成上面这类漂移去"修"**。
   >    核对命令：`for s in …; do docker images livekit-meeting/$s:local; docker images livikit-meeting/$s:local; done`
   >    —— 只看 compose 的 `image:` 是看不出错来的，得看镜像到底在不在。
   >
   > 因此**验证不许看容器 `healthy`**（旧镜像也 healthy）。硬核对二选一：
   > ```bash
   > # a) 直接查运行中容器里的源码有没有本次的新符号
   > ssh root@192.168.65.86 'docker exec livikit-app-token-service-1 grep -c PORTAL_APP_KEYS /app/backend/token-service/src/index.js'
   > # b) 比对镜像 ID：docker inspect <容器> --format '{{.Image}}' 与 load 输出的 sha256
   > ```
   >
   > 注意服务器上的**容器名/compose 项目名也还是旧拼写** `livikit-app-*`
   > （`livikit-app-token-service-1`、`livikit-app-plain-frontend-1`），别按 `lm-*` 猜。

7. **验证版本号真的生效**（必做，别只看容器 healthy）：
   ```bash
   # 产物里应能找到新版本号字符串（入口 = 门户 nginx 的 9444）
   # ⚠ 别在 grep 的模式里带 `v`：version.json 里存的是裸 "2.3.0"，页面上那个 "v" 是模板拼出来的，
   #   bundle 里搜不到 `v2\.3\.0` —— 照它搜会得到"没发上去"的假结论（2026-10-21 实测：
   #   `v2.21.0` 命中 0 次、`2.21.0` 命中 1 次）。
   curl -sk https://192.168.65.86:9444/assets/$(curl -sk https://192.168.65.86:9444/ \
     | grep -oE 'index-[^"]*\.js' | head -1) | grep -o '2\.3\.0'
   ```
   或直接看页面右下角的 `v2.3.0`。

   > ⚠ **验证命令必须打到服务器，别用本机 `localhost:18080`。**
   > 开发机上通常也跑着一套同名栈（`infra/app/docker-compose.yml` + `scripts/start-all.sh`），
   > 它的 18080 与服务器互不相干。用本机端口判"服务器发上去没有"，会得到完全相反的结论
   > （实测踩过：本机查到 `active:false` 以为会议散了，其实那是本机的 LiveKit）。
   > 正确写法：`ssh root@192.168.65.86 'curl -s http://localhost:18180/ ...'`
   > （plain-frontend 在 .86 上发布到宿主 **18180**；容器内仍是 18080）。
   > 更硬的核对是**比对产物 hash**：服务器上的 `index-*.js` 应与本地 `npm run build` 的一致。

8. **发版前确认没有在跑的会议**（重启 plain-frontend 的代价）：
   `plain-frontend` 同时代理 `/ws` → gateway，重启会掐断**链路A 的转写 WS**，正在说的话会丢
   几秒且补不回来。媒体通话本身不受影响（WebRTC 直连 LiveKit）。
   - 影响量级：客户端有退避重连 `[1s, 2s, 4s, 8s]`，且重连时带完整注册帧，**会自动恢复**；
   - 判"有没有人在开会"要用**服务器**的 `GET /api/room-status?room=xxx`（它查的是真实 SFU），
     并看网关 `[gate]` 日志最后一条的时间距现在多久 —— 别说"应该散了吧"。
   - 构建可以先做（`docker compose build` 不动运行中的容器），只把最后那一下 `up -d` 留到空档。
   - v2.21.1 起 `/api/room-status` **只数人**（剔掉 `kind=EGRESS` 的录制合成器），所以"主持人走了、
     录制还在收尾"那十几秒它会返回 `active:false` —— 判空场更准，但别拿它当"录制已落盘"。

### asr-service 镜像怎么补（本机 arm64 建不动，得到 .86 上做 overlay 增量构建）

`Dockerfile.asr` 的依赖层含 torch CPU 轮子（184MB）。在本机（arm64）用
`DOCKER_DEFAULT_PLATFORM=linux/amd64` 全量构建时，**pip 在 QEMU 模拟下解压/校验那个轮子十分钟
都跑不完**（同一文件 `curl` 只要 19 秒）—— 这条路不成立，别反复重试。

asr 的改动通常只有 `server.py`（依赖常年不变），所以直接在 `.86` 上**基于现网镜像做 overlay**，
依赖层 100% 复用、零网络：

```dockerfile
# /tmp/asr-overlay/Dockerfile
FROM livikit-meeting/asr-service:local   # 现网在跑的那份（旧拼写也无妨，只是构建输入）
USER root
COPY server.py /app/backend/asr-service/server.py
USER app
```

```bash
rsync -a backend/asr-service/server.py root@192.168.65.86:/tmp/asr-overlay/
ssh root@192.168.65.86 'cd /tmp/asr-overlay && docker build -t livekit-meeting/asr-service:local .'
# 构建前先把旧镜像留成回滚位：docker tag <旧ID> livekit-meeting/asr-service:rollback-<日期>
# 之后照例：确认空场 → cd infra/app && docker compose up -d --force-recreate asr-service
```

overlay 的**代价**是只补上被 COPY 的文件，不会带上依赖层该有的变化。所以：构建后要核对新镜像的
`pip freeze` 与旧镜像逐行一致；**一旦 `requirements-torch.txt` / `requirements-docker.txt` 真的变了，
就必须找一台能联网的 amd64 机器全量构建**，不能再 overlay。

> **ASR 的验证不许停在"模型加载完成"** —— 真正的证据是推一路真音、拿到带标点的 final。本机就能做
> （`.86` 的 18891 只绑 `127.0.0.1`，走隧道）：
>
> ```bash
> say -v Tingting -o /tmp/sv_test_raw.aiff "一段中文…" \
>   && ffmpeg -y -i /tmp/sv_test_raw.aiff -ar 16000 -ac 1 -sample_fmt s16 -f wav /tmp/sv_test.wav
> ssh -N -L 28891:127.0.0.1:18891 root@192.168.65.86 &    # ⚠ 别用 18891：本机开发栈常占这个端口
> cd backend/audio-gateway && node tests/smoke_asr_real.mjs  # 读 /tmp/sv_test.wav
> ```
>
> 两个实测坑：① `smoke_*.mjs` 里端点是**硬编码** `ws://localhost:18891`，换端口得临时改脚本且别提交；
> ② `end_session` 的 flush 含标点恢复推理，16.5 秒音频实测要 **10~15 秒**才回，脚本里 `sleep(8000)`
> 会误判成"无 final"（服务端其实正常出了 `[agg-final]`）。
> 旁证核对：`curl -s http://127.0.0.1:18891/metrics | grep ^livekit_asr_` 应为**新**指标名（旧版是
> `livikit_asr_*`），且 `docker logs` 里三个模型都写着「钉住本地权重目录: /models/…」、零 modelscope 联网尝试。

## 硬性约束

- **不猜版本号**：永远从上表规则 + 提交历史推出来；推不出来就先看 `git describe --tags`。
- **只改一处**：`frontend/version.json`。别在 App.jsx、README、后端 package.json 里各写一份。
- **tag 与 version 一致**，且都推 **`gitlab86`**（现网那台的 git 仓库；老远端 `gitlab` 已不可达，
  `origin` 是 GitHub 备份，服务器拉不到）。
- 版本号 commit 用 `chore(release):` 前缀 —— 它本身不该触发升位（否则每次发版又推高一位）。
- 部署验证通过后**立刻**往上面「已发布版本」表补一行（tag + 升位 + 一句话内容 + 前缀复核），
  别攒到下次再补：那张表落后时，下一次定版就会拿错基线（v2.20.0 那次就撞过）。
- 已经推出去的版本号**不重写**，发错了就再发一个更高版本。
- **`asr-service` 不在版本体系内**：它没有 `version.json`，右下角也看不见它，所以"发 asr"属**无版本号
  的补部署** —— 不动 version、不打 tag，回滚点用服务器上的 `:rollback-<日期>` 镜像 tag 承担
  （2026-10-21 补齐 asr 漂移时就是这样）。别为了"看起来有版本"去动 `version.json`，那会让对外版本号
  和实际发布内容不符。
