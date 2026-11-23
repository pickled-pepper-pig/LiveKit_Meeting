// Track 1 - 转写持久化: SqlServerTranscriptStore (SQL Server / Azure SQL Edge)
//
// 与 persistence/transcriptStore.js 的 MemoryTranscriptStore 同构接口,
// index.js 只需根据 DB_ENABLED 切换 new 的类, 调用方/表结构无需变动。
//
// 设计要点:
//   1) 首次连接自动幂等建库/建表(需 sa 或具备 CREATE DATABASE 权限);
//      也可先用 sql/init.sql 手动初始化。
//   2) 所有公开方法永不 reject: DB 不可用时 log 后返回安全默认值,
//      保证实时字幕链路不受持久化故障影响(调用方 fire-and-forget 安全)。
//   3) 与 sql/schema.sql / sql/init.sql 的 T-SQL 表结构一一对应。
import sql from "mssql";
import { randomBytes } from "node:crypto";
// 决策/待办条目的入参归一化与去重键: 与 MemoryTranscriptStore 共用同一实现
// (见 transcriptStore.js)。去重键必须共用 —— 两实现的去重口径不一致的话,
// DB_ENABLED 一开一关就会看到两套不同的去重结果。
import { normAiItems, normAiKey } from "./transcriptStore.js";

/**
 * 墙钟毫秒 -> SQL Server 可直接 CAST 成 DATETIME2(3) 的 UTC 朴素串("YYYY-MM-DD HH:mm:ss.SSS")。
 * 与 SYSUTCDATETIME() 同口径(都是 UTC 分量), 但不经过驱动的时区序列化。
 * 用途见 _newMeetingShell 里对 StartedAt 的说明。
 */
function utcNaive(ms) {
  return new Date(ms).toISOString().slice(0, 23).replace("T", " ");
}

// 会议"刷新窗": 同名房间的链路A 连接在此时间内重新入会视为同一场会议的延续
// (只兜快速刷新页面 / 网络抖动/断线秒级重连 —— 这本来就是"宽限"这个词的语义);
// 超过刷新窗再进同名房间 = 开新的一场, 上一场的录音/转写/问答不再混入本次会议。
//
// ⚠ 默认 10s 而非历史 5min: 5min 会把"上一场刚结束(房间已空), 几分钟后重开同名房间"
// 误判成同一场, 导致新会议里带着上一场的录音/转写(实测 09:24 与 09:38 两场被并成一场)。
// 房间空(链路A 归零)已由 endMeeting 明确标记结束, 10s 只给"刷新页面"这类秒级中断留口子。
// 代价: 单人刷新页面超过 10s 会被误判成新会议 —— 这是防串场与保刷新的取舍, 已按产品拍板。
//
// 导出给 ASR 侧共用(asrSessionManager 拿它判"说话人注册表是否换场") —— 两处必须是
// 同一个口径, 否则会出现"库里还是同一场会议, 但说话人编号已重排"的割裂。
export const MEETING_IDLE_GRACE_MS = Number(process.env.MEETING_IDLE_GRACE_MS ?? 10 * 1000);

// 「链路A 归零后重连」的直接证据窗口(lastEmptyAt): 与 LiveKit empty_timeout(300s,
// 见 infra/livekit/livekit.yaml)对齐。归零后房间在 SFU 里还活着的这段窗口内, 再进
// 同名房间落的是**同一个 LiveKit 房间**, 网关侧不该把它切成新场次 —— 切场的实际症状:
// 主持人被后来者 claimHost 顶替、转写/问答/录音被劈成两行。与上面的 IDLE 刻意分成两个旋钮:
//   - IDLE(10s): 转写/聊天活动宽限(LiveUntil) —— 防串场的闸, 保持 10s 不动;
//   - REJOIN(300s): 归零重连宽限 —— 显式「结束会议」走 meta.ended -> force 无条件开新轮,
//     不受此窗影响; 能落进合并的都在 LiveKit 房间存活窗口内, 本就是同一场。
// recordingFinalize(散会停录)与 asrSessionManager(声纹换场)仍读 IDLE(秒级反应, 录音尽快
// 可听): 代价是"最后一人断开超 12s 再回"会把本场录音切成多段(同一场次行内多段录音是既有
// 能力), 但场次行不再被劈开 —— 场次完整比录音不分段重要。
export const MEETING_REJOIN_GRACE_MS = Number(process.env.MEETING_REJOIN_GRACE_MS ?? 300 * 1000);

// 空壳收编窗: 无任何内容(转写/聊天/录音)的场次行, 在创建后该时长内可被下一次使用
// 直接复用而非另建(见 _insertMeeting)。与刷新窗刻意不同量级 —— 刷新窗(10s)管
// "断开重连算不算同一场", 收编窗管"空壳行还要不要占一行"; 入会后过场十几分钟再开口
// 是常态, 空壳不该因此裂成两行, 故取小时级。跨出收编窗的旧空壳极少, 由历史页手动清理。
export const MEETING_EMPTY_SHELL_ADOPT_MS = Number(process.env.MEETING_EMPTY_SHELL_ADOPT_MS ?? 2 * 3600 * 1000);

// 幂等建表 DDL(无 GO; tedious 不支持 GO, 每个元素作为一个 batch 执行)。
// pfx = 表名前缀(服务器为 "Meet_", 本地为空字符串): 表名 = dbo.<前缀>base。
// 约束名/索引名(PK_/FK_/UQ_/DF_/IX_...)保持裸名不变 —— 它们是 schema/表级作用域,
// 本地/服务器两库独立不冲突, 无需随前缀变化。
// 导出给测试与 DBA 评审用(见 scripts/dump-ddl.mjs): 交给 sqlcmd 的 init.sql 与运行时
// 逐条执行的这份必须逐字同构, 靠人肉比对两份 SQL 迟早对不上。
export function buildDDL(pfx) {
  return [
  // 历史遗留: Meeting 曾有 UQ_Meeting_RoomName UNIQUE(RoomName) —— 一个房间永远只有一行,
  // 导致同名房间隔天复用会把历次会议内容全部并入同一场(问答/总结上下文混入历史内容)。
  // 现在一个房间允许多行(每场一条), 需先删除旧的唯一约束(它是约束不是普通索引, 必须走
  // ALTER TABLE DROP CONSTRAINT)。幂等。
  `IF EXISTS (SELECT 1 FROM sys.key_constraints WHERE name = N'UQ_Meeting_RoomName' AND parent_object_id = OBJECT_ID(N'dbo.${pfx}Meeting'))
     ALTER TABLE dbo.${pfx}Meeting DROP CONSTRAINT UQ_Meeting_RoomName;`,
  `IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UQ_Meeting_RoomName' AND object_id = OBJECT_ID(N'dbo.${pfx}Meeting'))
     DROP INDEX UQ_Meeting_RoomName ON dbo.${pfx}Meeting;`,
  // 注意: 这条必须在建表(下一元素)之后跑才安全 —— 全新库上 Meet_Meeting 尚不存在时,
  // IF NOT EXISTS 恒为 true 会执行 CREATE INDEX ON 不存在的表, 报 "Cannot find the object"
  // 并中断整段 DDL(表名迁移到 Meet_ 前缀后, 新库无旧表, 此路径真实发生过)。
  // 故补表存在保护: 表没建出来时跳过, 建表语句里已自带 IX_Meeting_Room_Started。
  `IF OBJECT_ID(N'dbo.${pfx}Meeting', N'U') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Meeting_Room_Started' AND object_id = OBJECT_ID(N'dbo.${pfx}Meeting'))
     CREATE INDEX IX_Meeting_Room_Started ON dbo.${pfx}Meeting (RoomName, StartedAt);`,
  // Meeting
  `IF OBJECT_ID(N'dbo.${pfx}Meeting', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}Meeting (
       Id          BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_Meeting PRIMARY KEY,
       RoomName    NVARCHAR(128)         NOT NULL,
       Title       NVARCHAR(256)         NULL,
       Host        NVARCHAR(128)         NULL,
       Status      NVARCHAR(16)          NOT NULL CONSTRAINT DF_Meeting_Status DEFAULT N'active',
       StartedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_StartedAt DEFAULT SYSUTCDATETIME(),
       EndedAt     DATETIME2(3)          NULL,
       CreatedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_Meeting_Room_Started ON dbo.${pfx}Meeting (RoomName, StartedAt);
     CREATE INDEX IX_Meeting_Status ON dbo.${pfx}Meeting (Status, StartedAt);
   END`,
  // 召集人(主持人): "谁召开了这场会"此前只活在 LiveKit 房间元数据 meta.host 里,
  // 房间销毁即消失, 历史页无从回看。claimHost 先到先得的裁决结果在本服务落库
  // (见 setMeetingHost), 旧场次无此信息, 展示为"未记录"而不是猜一个。
  `IF COL_LENGTH(N'dbo.${pfx}Meeting', N'Host') IS NULL
     ALTER TABLE dbo.${pfx}Meeting ADD Host NVARCHAR(128) NULL;`,
  // 主持人工号(门户 employee_id): 人名不是唯一标识(门户库里重名是常态), 权限判定与
  // 数据归并要以工号为权威键。旧行留 NULL, 由 scripts/backfill-employee-ids.mjs 按
  // 姓名反查门户 sys_user 回填; 回填不到的(离职查无/重名歧义)继续按姓名匹配(见 personMatch)。
  `IF COL_LENGTH(N'dbo.${pfx}Meeting', N'HostEmployeeId') IS NULL
     ALTER TABLE dbo.${pfx}Meeting ADD HostEmployeeId NVARCHAR(64) NULL;`,
  // ServedBy —— 这场会的实时音频(链路A)归哪个部署的 gateway 服务。建场与首个链路A注册时
  // 盖上本部署标识(GATEWAY_ID), 纪要正文生成的触发/扫描只认"自己的场":
  // 多部署共用同一库时, 谁都能扫到"已散会待生成"的行, 但手里没有该场实时链路的部署
  // 抢先认领, 只会在转写尚未落库的空窗里白烧 GenAttempts(烧穿熔断后正文永远出不来,
  // 实例: 2026-10-20 SL-20261020-73812eec, 本机扫描把服务端在建的场抢生成 3 次全烧成 failed)。
  // NULL = 旧行或未配置标识的部署建的场, 任何部署都可认领(保持原行为); 只在 NULL 时补写,
  // 不覆盖 —— 后到的注册(如同场异部署的列席者)不许抢走归属。
  `IF COL_LENGTH(N'dbo.${pfx}Meeting', N'ServedBy') IS NULL
     ALTER TABLE dbo.${pfx}Meeting ADD ServedBy NVARCHAR(64) NULL;`,
  // MeetingParticipant
  `IF OBJECT_ID(N'dbo.${pfx}MeetingParticipant', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MeetingParticipant (
       Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingParticipant PRIMARY KEY,
       MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MP_Meeting REFERENCES dbo.${pfx}Meeting(Id),
       Participant   NVARCHAR(128)         NOT NULL,
       DisplayName   NVARCHAR(128)         NULL,
       JoinedAt      DATETIME2(3)          NOT NULL CONSTRAINT DF_MP_JoinedAt DEFAULT SYSUTCDATETIME(),
       LeftAt        DATETIME2(3)          NULL,
       CONSTRAINT UQ_MP_Meeting_Participant UNIQUE (MeetingId, Participant)
     );
     CREATE INDEX IX_MP_MeetingId ON dbo.${pfx}MeetingParticipant (MeetingId);
   END`,
  // TranscriptSegment
  `IF OBJECT_ID(N'dbo.${pfx}TranscriptSegment', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}TranscriptSegment (
       Id                BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_TranscriptSegment PRIMARY KEY,
       MeetingId         BIGINT                NOT NULL CONSTRAINT FK_TS_Meeting REFERENCES dbo.${pfx}Meeting(Id),
       Participant       NVARCHAR(128)         NOT NULL,
       Speaker           NVARCHAR(128)         NOT NULL,
       SpeakerOverridden BIT                   NOT NULL CONSTRAINT DF_TS_SpeakerOverridden DEFAULT 0,
       SpeakerLabel      NVARCHAR(128)         NULL,
       Link              NVARCHAR(4)           NOT NULL CONSTRAINT DF_TS_Link DEFAULT N'A',
       EngineSessionId   NVARCHAR(64)          NULL,
       Text              NVARCHAR(MAX)         NOT NULL,
       StartMs           BIGINT                NOT NULL,
       EndMs             BIGINT                NOT NULL,
       AsrModel          NVARCHAR(64)          NULL,
       LatencyMs         INT                   NULL,
       SpkSimSelf        FLOAT                 NULL,
       SpkSimOther       FLOAT                 NULL,
       SpkSimOtherName   NVARCHAR(128)         NULL,
       CreatedAt         DATETIME2(3)          NOT NULL CONSTRAINT DF_TS_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_TS_Meeting_EndMs ON dbo.${pfx}TranscriptSegment (MeetingId, EndMs);
     CREATE INDEX IX_TS_Speaker ON dbo.${pfx}TranscriptSegment (Speaker, CreatedAt);
   END`,
  // 声纹说话人标签(spk_mode=diarize 的聚类结果, 如 "Alice·说话人2")。
  // 与 Speaker(采集端, 审计口径)刻意分列: 标签是进程内存聚类结果, 重启/换场次可能重排,
  // 落进审计列会造出无法复现的"说话人"记录。本列仅供问答/展示按"说话人N"过滤, 可空。
  `IF COL_LENGTH(N'dbo.${pfx}TranscriptSegment', N'SpeakerLabel') IS NULL
     ALTER TABLE dbo.${pfx}TranscriptSegment ADD SpeakerLabel NVARCHAR(128) NULL;`,
  // MeetingDecision (Phase 4 AI 纪要)
  `IF OBJECT_ID(N'dbo.${pfx}MeetingDecision', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MeetingDecision (
       Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingDecision PRIMARY KEY,
       MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MD_Meeting REFERENCES dbo.${pfx}Meeting(Id),
       Text          NVARCHAR(1024)        NOT NULL,
       Owner         NVARCHAR(128)         NULL,
       SourceStartMs BIGINT                NULL,
       CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_MD_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_MD_MeetingId ON dbo.${pfx}MeetingDecision (MeetingId);
   END`,
  // MeetingTodo (Phase 4 AI 纪要)
  `IF OBJECT_ID(N'dbo.${pfx}MeetingTodo', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MeetingTodo (
       Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingTodo PRIMARY KEY,
       MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MT_Meeting REFERENCES dbo.${pfx}Meeting(Id),
       Text          NVARCHAR(1024)        NOT NULL,
       Owner         NVARCHAR(128)         NULL,
       Status        NVARCHAR(16)          NOT NULL CONSTRAINT DF_MT_Status DEFAULT N'open',
       SourceStartMs BIGINT                NULL,
       CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_MT_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_MT_MeetingId ON dbo.${pfx}MeetingTodo (MeetingId);
   END`,
  // Recording 由 egress-ctl 维护(本服务只读), 只在它启动过之后才存在。历史页统一行集
  // (见 listHistoryRows) 要 JOIN 它, 而 SELECT 里的不存在对象是**编译期**错误 —— 整条语句
  // 直接失败, 不是返回空。故在此幂等补一份空表(与 sql/init.sql、egress-ctl 的 DDL 同结构同
  // 约束名, 谁先建都一样)。
  `IF OBJECT_ID(N'dbo.${pfx}Recording', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}Recording (
       Id          BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_Recording PRIMARY KEY,
       RoomName    NVARCHAR(128)         NOT NULL,
       EgressId    NVARCHAR(64)          NULL,
       Status      NVARCHAR(16)          NOT NULL CONSTRAINT DF_Recording_Status DEFAULT N'starting',
       FilePath    NVARCHAR(512)         NULL,
       FileSize    BIGINT                NULL,
       DurationMs  BIGINT                NULL,
       Title       NVARCHAR(256)         NULL,
       Error       NVARCHAR(1024)        NULL,
       StartedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Recording_StartedAt DEFAULT SYSUTCDATETIME(),
       EndedAt     DATETIME2(3)          NULL
     );
     CREATE INDEX IX_Recording_Room  ON dbo.${pfx}Recording (RoomName, StartedAt);
     CREATE INDEX IX_Recording_Egress ON dbo.${pfx}Recording (EgressId);
   END`,
  // 历史页按 (RoomName, StartedAt) 反查录音归属, MeetingId 列由 egress-ctl 补,
  // 这里只补索引(列不存在时跳过, 避免 egress-ctl 尚未初始化时报错)。
  `IF COL_LENGTH(N'dbo.${pfx}Recording', N'MeetingId') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Recording_Meeting' AND object_id = OBJECT_ID(N'dbo.${pfx}Recording'))
     CREATE INDEX IX_Recording_Meeting ON dbo.${pfx}Recording (MeetingId, StartedAt);`,
  // 历史页行集仍 SELECT r.Operator(触发录音的人, 只作展示/审计, 不再参与可见性判定),
  // 而列不存在是编译期错误(整条语句失败)。
  // 该列由 egress-ctl 建, 但表可能是本服务先建的(见上方幂等建表), 故这里同样幂等补列。
  `IF COL_LENGTH(N'dbo.${pfx}Recording', N'Operator') IS NULL
     ALTER TABLE dbo.${pfx}Recording ADD Operator NVARCHAR(128) NULL;`,
  // AuditLog (Phase 5 审计). 写入方是 token-service(它才有可信的操作者身份:
  // join token 验签后的 identity), 但 token-service 刻意不引入 mssql 依赖 ——
  // 经 POST /audit 走本服务落库, 与本服务已有的 gwFetch 出站方向一致。
  //
  // 表设计上最值得留一笔的是 ActorKnown: 身份有两种成色 —— 验签通过的 identity,
  // 与"无从校验时记下的自报值"(如历史页删录音时房间已消失)。两者都写进 Actor,
  // 但只有前者 ActorKnown=1。没有这一位, 审计日志会把可伪造的字符串和可信身份混在
  // 同一列里, 事后复盘时无法判断某条记录的身份到底能不能信 —— 那等于没有审计。
  `IF OBJECT_ID(N'dbo.${pfx}AuditLog', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}AuditLog (
       Id         BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_AuditLog PRIMARY KEY,
       Actor      NVARCHAR(128)         NULL,
       ActorKnown BIT                   NOT NULL CONSTRAINT DF_Audit_ActorKnown DEFAULT 0,
       Action     NVARCHAR(48)          NOT NULL,
       RoomName   NVARCHAR(128)         NULL,
       Target     NVARCHAR(128)         NULL,
       Detail     NVARCHAR(1024)        NULL,
       Result     NVARCHAR(16)          NOT NULL CONSTRAINT DF_Audit_Result DEFAULT N'ok',
       Ip         NVARCHAR(64)          NULL,
       UserAgent  NVARCHAR(256)         NULL,
       CreatedAt  DATETIME2(3)          NOT NULL CONSTRAINT DF_Audit_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_Audit_Created ON dbo.${pfx}AuditLog (CreatedAt);
     CREATE INDEX IX_Audit_Room ON dbo.${pfx}AuditLog (RoomName, CreatedAt);
     CREATE INDEX IX_Audit_Action ON dbo.${pfx}AuditLog (Action, CreatedAt);
   END`,
  // MeetingQa (会议问答留档)
  //   为什么问答要单独一张表而不塞进 AuditLog: 审计的 Detail 列是 1024 的"摘要",
  //   装不下一段几千字的 Markdown 答案; 而且审计按保留期清理(默认 365 天),
  //   问答是会议内容的一部分, 二者生命周期不同 —— 共用一张表等于让会议内容跟着
  //   审计的保留期一起消失。
  //   两张表职责重叠的只有"谁问的": 审计答"这个动作发生了"(含失败/被拒),
  //   本表只存真正生成了答案的那一轮问答正文。
  //   ActorKnown 与 AuditLog 同义: 身份来自 join token 验签才置 1, 否则记自报值。
  //   SpeakerFilter: 点某个发言人做"观点总结"时非空, 否则事后无法区分
  //   "问了全场"和"只问了 Alice"—— 两者的问题文本可能一模一样。
  `IF OBJECT_ID(N'dbo.${pfx}MeetingQa', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MeetingQa (
       Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingQa PRIMARY KEY,
       MeetingId     BIGINT                NOT NULL CONSTRAINT FK_QA_Meeting REFERENCES dbo.${pfx}Meeting(Id),
       Actor         NVARCHAR(128)         NULL,
       ActorKnown    BIT                   NOT NULL CONSTRAINT DF_QA_ActorKnown DEFAULT 0,
       Question      NVARCHAR(1024)        NOT NULL,
       Answer        NVARCHAR(MAX)         NOT NULL,
       SpeakerFilter NVARCHAR(128)         NULL,
       ContextSegs   INT                   NOT NULL CONSTRAINT DF_QA_ContextSegs DEFAULT 0,
       CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_QA_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_QA_Meeting_Created ON dbo.${pfx}MeetingQa (MeetingId, CreatedAt);
   END`,
  // 问答覆盖范围(见 docs §11 4.4): 长会议的一轮问答可能只基于最后若干条转写, 事后翻
  // 记录的人必须能看出"这个答案不是全场的"。ContextSegs 只记"用了多少条", 没有分母就
  // 等于没记 —— 120 条既可能是"整场就 120 条", 也可能是"3 小时会议的最后 120 条",
  // 这两种答案的可信度完全不同。
  //   TotalSegs:    提问时本场转写总条数(分母)
  //   CoveredFromMs: 被纳入的首条转写时间(墙上时间戳, 口径同 TranscriptSegment.StartMs)
  // 均可空: 老行没有这两个值, 展示时按"未记录"处理而不是猜一个。
  `IF COL_LENGTH(N'dbo.${pfx}MeetingQa', N'TotalSegs') IS NULL
     ALTER TABLE dbo.${pfx}MeetingQa ADD TotalSegs INT NULL;`,
  `IF COL_LENGTH(N'dbo.${pfx}MeetingQa', N'CoveredFromMs') IS NULL
     ALTER TABLE dbo.${pfx}MeetingQa ADD CoveredFromMs BIGINT NULL;`,
  // MeetingDecision/MeetingTodo 的去重键(见 appendMeetingAi)。
  // 为什么在库里存一列规范化文本而不是查询时算: 去重条件是每轮追加都要做的
  // (NOT EXISTS 比对), 而"规范化"含去空白/去标点/转小写 —— 这些在 T-SQL 里写既难写又
  // 难与 JS 侧逐字符对齐。规范化只在 JS 侧做一次(normAiKey), 库里只存结果并建索引,
  // 两个实现(内存/SQL)共用同一个函数, 不会出现两种去重口径。
  // 可空: 人工新增的行没有键(不参与去重), 老行也没有 —— 回填会把历史重复行误合并。
  `IF COL_LENGTH(N'dbo.${pfx}MeetingDecision', N'TextKey') IS NULL
     ALTER TABLE dbo.${pfx}MeetingDecision ADD TextKey NVARCHAR(200) NULL;`,
  `IF COL_LENGTH(N'dbo.${pfx}MeetingTodo', N'TextKey') IS NULL
     ALTER TABLE dbo.${pfx}MeetingTodo ADD TextKey NVARCHAR(200) NULL;`,
  // 同上: 追加式写入要按 (MeetingId, TextKey) 查存在, 没有索引就是每轮全表扫。
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_MD_Meeting_TextKey' AND object_id = OBJECT_ID(N'dbo.${pfx}MeetingDecision'))
     CREATE INDEX IX_MD_Meeting_TextKey ON dbo.${pfx}MeetingDecision (MeetingId, TextKey);`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_MT_Meeting_TextKey' AND object_id = OBJECT_ID(N'dbo.${pfx}MeetingTodo'))
     CREATE INDEX IX_MT_Meeting_TextKey ON dbo.${pfx}MeetingTodo (MeetingId, TextKey);`,
  // MeetingChat (会议聊天留档)
  //   会中「聊天」面板的消息此前只走 LiveKit DataChannel 广播, 不落任何存储 ——
  //   刷新页面/晚入会即缺失, 会后历史页也翻不到。与 MeetingQa 同理, 聊天正文是会议
  //   内容的一部分, 不并入 AuditLog(Detail 只有 1024 且按保留期清理)。
  //   Text 用 2000 定长: 前端本就截 2000 字符, 定长列超长会显式截断而非静默丢内容。
  //   ActorKnown 与 AuditLog/MeetingQa 同义: join token 验签通过才置 1。
  `IF OBJECT_ID(N'dbo.${pfx}MeetingChat', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MeetingChat (
       Id         BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingChat PRIMARY KEY,
       MeetingId  BIGINT                NOT NULL CONSTRAINT FK_MC_Meeting REFERENCES dbo.${pfx}Meeting(Id),
       Actor      NVARCHAR(128)         NULL,
       ActorKnown BIT                   NOT NULL CONSTRAINT DF_MC_ActorKnown DEFAULT 0,
       Text       NVARCHAR(2000)        NOT NULL,
       CreatedAt  DATETIME2(3)          NOT NULL CONSTRAINT DF_MC_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_MC_Meeting_Created ON dbo.${pfx}MeetingChat (MeetingId, CreatedAt);
   END`,
  // MeetingRollingSummary (会中滚动摘要, 见 docs §11 4.4 的 C 档)
  //   一轮 = 转写游标从 FromSegId 推进到 ToSegId 期间新增的转写, 压缩成一段摘要文本。
  //   为什么按 SegId 区间而不是时间窗存: 游标必须是**能事后自证**的。按时间窗记录,
  //   重启后无法回答"这段转写到底被摘过没有"(边界抖动就会重复摘或漏摘); 而 TranscriptSegment
  //   的 Id 单调递增且唯一, 取 MAX(ToSegId) 就是当前进度, 不需要额外的游标列, 也就不存在
  //   "游标与摘要内容不一致"这种状态。顺带天然幂等 —— 同一区间不会被摘第二次。
  //   Summary 用 MAX 而非定长: 摘要是给模型续读用的, 截断会直接损害最终答案。
  `IF OBJECT_ID(N'dbo.${pfx}MeetingRollingSummary', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MeetingRollingSummary (
       Id        BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MRS PRIMARY KEY,
       MeetingId BIGINT                NOT NULL CONSTRAINT FK_MRS_Meeting REFERENCES dbo.${pfx}Meeting(Id),
       FromSegId BIGINT                NOT NULL,
       ToSegId   BIGINT                NOT NULL,
       SegCount  INT                   NOT NULL CONSTRAINT DF_MRS_SegCount DEFAULT 0,
       Summary   NVARCHAR(MAX)         NOT NULL,
       CreatedAt DATETIME2(3)          NOT NULL CONSTRAINT DF_MRS_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_MRS_Meeting_ToSeg ON dbo.${pfx}MeetingRollingSummary (MeetingId, ToSegId);
  END`,

  // ===========================================================================
  // 以下为「会议纪要管理平台」新增表(设计见 docs/技术方案.md 平台章节)。
  // 共同口径:
  //   * 只增不改 —— 上面 10 张会议表的列一律不动, 平台维度全部挂在新表上,
  //     存量会议没有 Meet_Minute 行时按「待归档」展示, 不做回填(回填会造出假数据)。
  //   * 字典用 Key(NVARCHAR) 而不是 Id 外键: 公司/类别是业务语义标识, 门户组织数据
  //     到位后要拿它直接对号, 经不起一次「自增 Id 迁移」。不建 FK 也便于先插字典后建表。
  //   * 人名列(Recorder/Creator/Grantee/Requester)在身份体系接入前存的是自报 identity,
  //     接入后由 UserId 列补挂权威账号 —— 文本列保留, 否则历史授权会随迁移蒸发。
  // ===========================================================================

  // Company (集团组织字典) —— 一篇纪要只归属一家集团组织, 页头「数据范围」按它收敛
  `IF OBJECT_ID(N'dbo.${pfx}Company', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}Company (
       Id          INT IDENTITY(1,1)   NOT NULL CONSTRAINT PK_Company PRIMARY KEY,
       CompanyKey  NVARCHAR(32)        NOT NULL CONSTRAINT UQ_Company_Key UNIQUE,
       Name        NVARCHAR(64)        NOT NULL,
       Color       NVARCHAR(16)        NULL,
       BgColor     NVARCHAR(16)        NULL,
       Description NVARCHAR(256)       NULL,
       SortOrder   INT                 NOT NULL CONSTRAINT DF_Company_Sort DEFAULT 0,
       Status      NVARCHAR(16)        NOT NULL CONSTRAINT DF_Company_Status DEFAULT N'active', -- active/disabled
       CreatedAt   DATETIME2(3)        NOT NULL CONSTRAINT DF_Company_Created DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_Company_Status_Sort ON dbo.${pfx}Company (Status, SortOrder);
   END`,
  // CodeRoot: 会议编号的业务编号根段(如 SL-20261015-874d95e1 的 SL)。字号是"这家公司对外
  // 怎么自称"的口径, 只能人工配, 不从公司名猜。没配的取号时回落 SL(见 MINUTE_CODE_ROOT_FALLBACK)。
  `IF COL_LENGTH(N'dbo.${pfx}Company', N'CodeRoot') IS NULL
     ALTER TABLE dbo.${pfx}Company ADD CodeRoot NVARCHAR(8) NULL;`,
  `UPDATE dbo.${pfx}Company SET CodeRoot = N'SL'
   WHERE CompanyKey = N'silan_hq' AND (CodeRoot IS NULL OR LTRIM(RTRIM(CodeRoot)) = N'');`,
  // MeetingCategory (会议类别字典, 与公司正交)
  //   CodePrefix: 历史编号格式("JY-<类别>-<年月>-<序号>")的中间段, 该格式已于 2026-10-15
  //   废弃(见 MINUTE_CODE_ROOT_FALLBACK 注释)。列与既有配置刻意保留: 删列会把口径历史抹掉,
  //   而留着不影响任何现行逻辑。
  `IF OBJECT_ID(N'dbo.${pfx}MeetingCategory', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MeetingCategory (
       Id          INT IDENTITY(1,1)   NOT NULL CONSTRAINT PK_MeetingCategory PRIMARY KEY,
       CategoryKey NVARCHAR(32)        NOT NULL CONSTRAINT UQ_Category_Key UNIQUE,
       Name        NVARCHAR(64)        NOT NULL,
       CodePrefix  NVARCHAR(8)         NULL,
       Color       NVARCHAR(16)        NULL,
       BgColor     NVARCHAR(16)        NULL,
       SortOrder   INT                 NOT NULL CONSTRAINT DF_Category_Sort DEFAULT 0,
       Status      NVARCHAR(16)        NOT NULL CONSTRAINT DF_Category_Status DEFAULT N'active',
       CreatedAt   DATETIME2(3)        NOT NULL CONSTRAINT DF_Category_Created DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_Category_Status_Sort ON dbo.${pfx}MeetingCategory (Status, SortOrder);
   END`,
  // CodeSeq (业务编号发号器) —— 旧 "JY-<类别>-<年月>-<序号>" 格式的月度序号台账。
  // 该格式已于 2026-10-15 废弃(新号见 MINUTE_CODE_ROOT_FALLBACK), 表保留只作历史参照, 不再读写。
  //   为什么不用 MAX(Code)+1: 两个会议同秒散会就会撞出同一个号, 而 Code 上是 UNIQUE 约束,
  //   症状是「第二篇归档静默失败」—— 正是最难查的那类竞态。
  `IF OBJECT_ID(N'dbo.${pfx}CodeSeq', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}CodeSeq (
       Period  NVARCHAR(6) NOT NULL,                                             -- YYYYMM
       Prefix  NVARCHAR(8) NOT NULL,                                             -- 类别 CodePrefix, 缺省 JY
       LastNo  INT         NOT NULL CONSTRAINT DF_CodeSeq_LastNo DEFAULT 0,
       CONSTRAINT PK_CodeSeq PRIMARY KEY (Period, Prefix)
     );
   END`,
  // Minute (纪要主体) —— 与 Meeting 1:1。Meeting 是「一场会」的客观记录(房间/时间/转写),
  //   Minute 是「一篇档案」的业务属性(公司/类别/正文/密级)。刻意分表而不往 Meeting 上加列:
  //   历史库里还有大量只有录音没有纪要概念的行, 加列会把它们全部变成「半个纪要」。
  `IF OBJECT_ID(N'dbo.${pfx}Minute', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}Minute (
       Id            BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Minute PRIMARY KEY,
       MeetingId     BIGINT        NOT NULL CONSTRAINT FK_Minute_Meeting REFERENCES dbo.${pfx}Meeting(Id),
       Code          NVARCHAR(32)  NOT NULL CONSTRAINT UQ_Minute_Code UNIQUE,      -- SL-20261015-874d95e1
       CompanyKey    NVARCHAR(32)  NULL,                                            -- NULL = 未确认集团组织(待归档)
       CategoryKey   NVARCHAR(32)  NULL,
       Dept          NVARCHAR(128) NULL,                                            -- 主办部门(建档时快照)
       Location      NVARCHAR(128) NULL,                                            -- 会议室/地点
       Recorder      NVARCHAR(128) NULL,                                            -- 记录人
       Creator       NVARCHAR(128) NULL,                                            -- 建档人(建会入口的身份)
       Background    NVARCHAR(1024) NULL,                                           -- 议题背景(建会时填, LLM 兜底)
       Keywords      NVARCHAR(512)  NULL,                                           -- JSON 数组文本
       Content       NVARCHAR(MAX)  NULL,                                           -- 纪要正文(HTML, 散会 AI 生成后可人工修订)
       AiSummary     NVARCHAR(1024) NULL,                                           -- 一句话摘要(列表/KPI 用)
       ContentSource NVARCHAR(16)  NOT NULL CONSTRAINT DF_Minute_ContentSource DEFAULT N'none', -- none/ai/manual
       ContentRev    INT           NOT NULL CONSTRAINT DF_Minute_ContentRev DEFAULT 0,           -- 人工修订次数
       GenStatus     NVARCHAR(16)  NOT NULL CONSTRAINT DF_Minute_GenStatus DEFAULT N'pending',   -- pending/running/ready/failed
       GenError      NVARCHAR(512) NULL,
       GenAttempts   INT           NOT NULL CONSTRAINT DF_Minute_GenAttempts DEFAULT 0,
       GeneratedAt   DATETIME2(3)  NULL,
       Visibility    NVARCHAR(16)  NOT NULL CONSTRAINT DF_Minute_Visibility DEFAULT N'normal',   -- normal/open/restricted
       Archived      BIT           NOT NULL CONSTRAINT DF_Minute_Archived DEFAULT 0,             -- 1 = 散会正文已生成入库
       UpdatedBy     NVARCHAR(128) NULL,
       UpdatedAt     DATETIME2(3)  NULL,
       CreatedAt     DATETIME2(3)  NOT NULL CONSTRAINT DF_Minute_Created DEFAULT SYSUTCDATETIME(),
       CONSTRAINT UQ_Minute_Meeting UNIQUE (MeetingId)
     );
     CREATE INDEX IX_Minute_Company_Created ON dbo.${pfx}Minute (CompanyKey, CreatedAt);
     CREATE INDEX IX_Minute_Category ON dbo.${pfx}Minute (CategoryKey);
     CREATE INDEX IX_Minute_GenStatus ON dbo.${pfx}Minute (GenStatus, CreatedAt);
     CREATE INDEX IX_Minute_Archived ON dbo.${pfx}Minute (Archived, CreatedAt);
   END`,
  // MinuteAttendee (参会名单) —— 权限判定的基准集合: 「在名单内 = 正文全文可读」。
  //   不复用 MeetingParticipant: 那张表记的是**采集端**(哪个设备的麦克风进过会, 口径见
  //   docs §2), 会出现 user-827 这种匿名值, 也不含没开麦的列席者。名单是业务事实,
  //   由建会表单填 + 实际入会者合并(Source 区分), 身份接入后用 UserId 挂权威账号。
  `IF OBJECT_ID(N'dbo.${pfx}MinuteAttendee', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MinuteAttendee (
       Id         BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_MinuteAttendee PRIMARY KEY,
       MinuteId   BIGINT        NOT NULL CONSTRAINT FK_MA_Minute REFERENCES dbo.${pfx}Minute(Id),
       Name       NVARCHAR(128) NOT NULL,
       Role       NVARCHAR(16)  NOT NULL CONSTRAINT DF_MA_Role DEFAULT N'attendee', -- host/attendee
       Dept       NVARCHAR(128) NULL,
       CompanyKey NVARCHAR(32)  NULL,
       UserId     NVARCHAR(64)  NULL,                                               -- 身份接入后回填门户账号
       Source     NVARCHAR(16)  NOT NULL CONSTRAINT DF_MA_Source DEFAULT N'manual', -- manual/joined
       CreatedAt  DATETIME2(3)  NOT NULL CONSTRAINT DF_MA_Created DEFAULT SYSUTCDATETIME(),
       CONSTRAINT UQ_MA_Minute_Name UNIQUE (MinuteId, Name)
     );
     CREATE INDEX IX_MA_MinuteId ON dbo.${pfx}MinuteAttendee (MinuteId);
   END`,
  // 出席人员工号(门户 employee_id): 与 Meeting.HostEmployeeId 同一理由 —— 人名可重,
  // 工号才是唯一键。名单里的行有两个来源: 建档手填 + 实际入会合并, 两者当下都不带工号
  // (入会只有自报姓名), 故工号一律靠 scripts/backfill-employee-ids.mjs 按姓名反查回填。
  // UserId(=门户 userName)刻意不复用: userName 本身会重名(实测 1991 用户里 28 个重名),
  // 挂不上"唯一"这个语义。
  `IF COL_LENGTH(N'dbo.${pfx}MinuteAttendee', N'EmployeeId') IS NULL
     ALTER TABLE dbo.${pfx}MinuteAttendee ADD EmployeeId NVARCHAR(64) NULL;`,
  // AccessRequest (跨公司/非参会 查阅申请) —— 批的是「谁能读」, 不是纪要内容审批流。
  // AccessLevel = **申请时勾选的级别**(read/write), 只是申请人的一句话, 不产生任何权利;
  //   真正生效的是 AccessGrant.AccessLevel(审批人点哪颗按钮决定的, 可以比申请的低)。
  //   默认 read: 存量行与被拒的申请都必须是"没有写权"这个最保守读数。
  `IF OBJECT_ID(N'dbo.${pfx}AccessRequest', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}AccessRequest (
       Id             BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AccessRequest PRIMARY KEY,
       MinuteId       BIGINT        NOT NULL CONSTRAINT FK_AR_Minute REFERENCES dbo.${pfx}Minute(Id),
       Requester      NVARCHAR(128) NOT NULL,
       Reason         NVARCHAR(512) NOT NULL,
       AccessLevel    NVARCHAR(8)   NOT NULL CONSTRAINT DF_AR_AccessLevel DEFAULT N'read',   -- read/write(申请诉求)
       Status         NVARCHAR(16)  NOT NULL CONSTRAINT DF_AR_Status DEFAULT N'pending', -- pending/approved/rejected/cancelled
       Approver       NVARCHAR(128) NULL,
       ApproveComment NVARCHAR(512) NULL,
       DecidedAt      DATETIME2(3)  NULL,
       CreatedAt      DATETIME2(3)  NOT NULL CONSTRAINT DF_AR_Created DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_AR_Minute_Status ON dbo.${pfx}AccessRequest (MinuteId, Status);
     CREATE INDEX IX_AR_Requester ON dbo.${pfx}AccessRequest (Requester, CreatedAt);
     CREATE INDEX IX_AR_Status_Created ON dbo.${pfx}AccessRequest (Status, CreatedAt);
   END`,
  `IF COL_LENGTH(N'dbo.${pfx}AccessRequest', N'AccessLevel') IS NULL
     ALTER TABLE dbo.${pfx}AccessRequest ADD AccessLevel NVARCHAR(8) NOT NULL CONSTRAINT DF_AR_AccessLevel DEFAULT N'read';`,
  // AccessGrant (已放行的查阅权) —— 批准后长期有效, 所以撤销就是删行:
  //   两个来路共用这张表: 申请单批出来的(decideAccessRequest)与别人直接发的
  //   (grantAccessDirect), 权利形态完全一样, 区别只在 SourceRequestId 是否为 NULL。
  //   GrantedBy 因此不只是留痕: 它是「谁能收回这一行」的判据之一(发放人本人), 改它
  //   等于改收回权归属 —— 别在别的 upsert 里顺手把它覆盖掉。
  //   软删(RevokedAt)要么配合「过滤唯一索引」(Azure SQL Edge 上不值得赌这一下兼容性),
  //   要么放任同一 (MinuteId, Grantee) 多行让「当前有没有权」变成一次聚合查询。
  //   授权/撤销的动作痕迹交给 AuditLog, 这张表只表达「现在谁能读」。
  // AccessLevel='write' 是**内容级**写权(正文/背景/一句话摘要/关键词), 不含档案字段:
  //   visibility(密级) 与 companyKey(集团组织分区) 仍只认主持人/名单/记录人/管理员。
  //   外来被授权人若能改这两格, 就等于把别人锁着的纪要改成公开或搬到自己的分区 —— 那是
  //   提权而不是读写。判据在 token-service 的写侧闸门, 与这里的取值同名同义。
  `IF OBJECT_ID(N'dbo.${pfx}AccessGrant', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}AccessGrant (
       Id              BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AccessGrant PRIMARY KEY,
       MinuteId        BIGINT        NOT NULL CONSTRAINT FK_AG_Minute REFERENCES dbo.${pfx}Minute(Id),
       Grantee         NVARCHAR(128) NOT NULL,
       GrantedBy       NVARCHAR(128) NOT NULL,
       Reason          NVARCHAR(512) NULL,
       SourceRequestId BIGINT        NULL,
       AccessLevel     NVARCHAR(8)   NOT NULL CONSTRAINT DF_AG_AccessLevel DEFAULT N'read',   -- read/write(生效权利)
       ExpiresAt       DATETIME2(3)  NULL,                                          -- NULL = 长期有效
       CreatedAt       DATETIME2(3)  NOT NULL CONSTRAINT DF_AG_Created DEFAULT SYSUTCDATETIME(),
       CONSTRAINT UQ_AG_Minute_Grantee UNIQUE (MinuteId, Grantee)
     );
     CREATE INDEX IX_AG_Grantee_Created ON dbo.${pfx}AccessGrant (Grantee, CreatedAt);
   END`,
  `IF COL_LENGTH(N'dbo.${pfx}AccessGrant', N'AccessLevel') IS NULL
     ALTER TABLE dbo.${pfx}AccessGrant ADD AccessLevel NVARCHAR(8) NOT NULL CONSTRAINT DF_AG_AccessLevel DEFAULT N'read';`,
  // Notification (面向个人的事件通知) —— 门户「消息中心」的数据源。
  //   起因是「被撤销授权」无处可查: AccessGrant 撤销即删行(上面的取舍), 申请人侧
  //   再没有任何行能表达"你曾有的授权被收回了"。与其为每种事件各造一张状态列,
  //   不如立一张通用的收件箱: 业务动作(审批/撤销, 以后还有别的)在**动作成功之后**
  //   旁路写一行, 失败不影响主流程 —— 通知是锦上添花, 不是业务的一部分。
  //   Recipient 存名字(与 Requester/Grantee 同口径), RecipientEmployeeId 承接
  //   "只有工号"的场景; 两列任一命中即视为收件人(与 personMatch 同语义)。
  //   Title/Code 是发生时刻的快照, 纪要改名/重建不改历史通知的读法。
  `IF OBJECT_ID(N'dbo.${pfx}Notification', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}Notification (
       Id                  BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Notification PRIMARY KEY,
       Recipient           NVARCHAR(128) NOT NULL,
       RecipientEmployeeId NVARCHAR(64)  NULL,
       Type                NVARCHAR(32)  NOT NULL,                       -- access_approved / access_revoked(此后新事件追加取值)
       MinuteId            BIGINT        NULL,
       Code                NVARCHAR(64)  NULL,                           -- 纪要 code 快照
       Title               NVARCHAR(256) NULL,                           -- 会议/纪要标题快照
       Actor               NVARCHAR(128) NULL,                           -- 做出动作的人(审批人/撤销人)
       Detail              NVARCHAR(500) NULL,
       CreatedAt           DATETIME2(3)  NOT NULL CONSTRAINT DF_Notif_Created DEFAULT SYSUTCDATETIME(),
       SeenAt              DATETIME2(3)  NULL                            -- NULL = 未读; 已读回执打在这列
     );
     CREATE INDEX IX_Notif_Recipient ON dbo.${pfx}Notification (Recipient, CreatedAt);
   END`,
  // Attachment (纪要附件元数据) —— 文件本体在 MinIO, 表里只有对象键(口径同 Recording)
  `IF OBJECT_ID(N'dbo.${pfx}Attachment', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}Attachment (
       Id          BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Attachment PRIMARY KEY,
       MinuteId    BIGINT        NOT NULL CONSTRAINT FK_ATT_Minute REFERENCES dbo.${pfx}Minute(Id),
       FileName    NVARCHAR(256) NOT NULL,
       ObjectKey   NVARCHAR(512) NOT NULL,
       FileSize    BIGINT        NULL,
       ContentType NVARCHAR(128) NULL,
       Uploader    NVARCHAR(128) NULL,
       CreatedAt   DATETIME2(3)  NOT NULL CONSTRAINT DF_ATT_Created DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_ATT_Minute_Created ON dbo.${pfx}Attachment (MinuteId, CreatedAt);
   END`,
  // MinuteQa (AI 跨纪要检索的问答留档) —— 与 MeetingQa 的区别是「不挂在任何一场会上」:
  //   全库检索的问题没有 MeetingId 可填, 硬塞 MeetingQa 要么改它的 NOT NULL + FK(动存量表,
  //   已否), 要么编一个不存在的 MeetingId 污染联表。单开一张轻表, 顺带天然成为检索审计源。
  `IF OBJECT_ID(N'dbo.${pfx}MinuteQa', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MinuteQa (
       Id         BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_MinuteQa PRIMARY KEY,
       Actor      NVARCHAR(128) NULL,
       ActorKnown BIT           NOT NULL CONSTRAINT DF_MQ_ActorKnown DEFAULT 0,
       Question   NVARCHAR(1024) NOT NULL,
       Answer     NVARCHAR(MAX)  NOT NULL,
       HitCodes   NVARCHAR(1024) NULL,                                              -- 命中纪要的 Code, 逗号分隔
       HitCount   INT            NOT NULL CONSTRAINT DF_MQ_HitCount DEFAULT 0,
       CreatedAt  DATETIME2(3)   NOT NULL CONSTRAINT DF_MQ_Created DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_MQ_Created ON dbo.${pfx}MinuteQa (CreatedAt);
   END`,
  // 纪要内容修订留痕: 背景/正文/关键词/附件每次"谁、何时、从什么改成什么"。
  // 不进 Meet_AuditLog(Detail 仅 1024 装不下 from→to, 且生命周期不同 —— 内容修订与
  // 会议同源, 不随审计 365 天清理)。OldValue/NewValue 入库前由调用方截断。
  `IF OBJECT_ID(N'dbo.${pfx}MinuteRevision', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}MinuteRevision (
       Id        BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_MinuteRevision PRIMARY KEY,
       MinuteId  BIGINT       NOT NULL CONSTRAINT FK_MRev_Minute REFERENCES dbo.${pfx}Minute(Id),
       Field     NVARCHAR(32) NOT NULL,                     -- background|content|keywords|attachment|visibility|attendees|access_grant
       [Action]  NVARCHAR(16) NOT NULL,                     -- update|add|remove|restore
       OldValue  NVARCHAR(MAX) NULL,
       NewValue  NVARCHAR(MAX) NULL,
       Actor     NVARCHAR(128) NULL,
       CreatedAt DATETIME2(3)  NOT NULL CONSTRAINT DF_MRev_Created DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_MRev_Minute_Created ON dbo.${pfx}MinuteRevision (MinuteId, CreatedAt DESC);
   END`,
  // 「谁读过这篇纪要」是平台的管理诉求, 按 Code 查(Target 存 Code)。
  // AuditLog 现在只有 CreatedAt/RoomName/Action 三个索引, 缺 Target 会让这个查询全表扫。
  `IF OBJECT_ID(N'dbo.${pfx}AuditLog', N'U') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Audit_Target' AND object_id = OBJECT_ID(N'dbo.${pfx}AuditLog'))
     CREATE INDEX IX_Audit_Target ON dbo.${pfx}AuditLog (Target, CreatedAt);`,
  // 执行本段 DDL 时必然已建好, 故无需 OBJECT_ID 保护; 与建表同批(无 GO, 逐条 batch)。
  ...seedDdl(pfx),
];
}

// ---------------------------------------------------------------------------
// 字典种子数据: 只在表为空时插(幂等)。管理员后续可在界面上增删, 改了不会被覆盖。
// 集团组织 5 家 + 会议类别 8 类取自平台原型 v1.0; CodePrefix 用于业务编号中段。
// ---------------------------------------------------------------------------
function seedDdl(pfx) {
  const companies = [
    ["silan_hq", "士兰总部", "#1650e6", "#edf2ff", "集团总部 · 战略、销售、财务与集团职能", 1],
    ["silan_ic", "士兰集成", "#0d8f96", "#e5f6f7", "8 英寸产线 · 芯片制造、工艺与质量", 2],
    ["silan_jx", "士兰集昕", "#0f9d58", "#e8f6ee", "12 英寸产线 · IGBT 与功率器件制造", 3],
    ["xiamen_jk", "厦门集科", "#e07800", "#fdf1e0", "厦门子公司 · 交付保障与供应链协同", 4],
    ["chengdu_jj", "成都集佳", "#6a3fd1", "#f1ecfd", "成都子公司 · 封测基地与人力试点", 5],
  ];
  const categories = [
    ["weekly", "周例会", "WL", "#1650e6", "#edf2ff", 1],
    ["review", "评审会", "RV", "#6a3fd1", "#f1ecfd", 2],
    ["decision", "决策会", "DC", "#d9363e", "#fdecec", 3],
    ["tech", "技术攻关", "TK", "#0d8f96", "#e5f6f7", 4],
    ["project", "项目推进", "PJ", "#e07800", "#fdf1e0", 5],
    ["training", "培训分享", "TR", "#0f9d58", "#e8f6ee", 6],
    ["customer", "客户会议", "SV", "#c2410c", "#fdeee6", 7],
    ["brainstorm", "头脑风暴", "BS", "#b45309", "#fdf3e2", 8],
  ];
  const rows = (items, cols) =>
    items
      .map(
        (c, i) =>
          `  ${i ? "UNION ALL " : ""}SELECT ${cols.map((col, j) => `N'${c[j]}' AS ${col}`).join(", ")}, ${c[cols.length]} AS SortOrder`
      )
      .join("\n");
  return [
    `IF NOT EXISTS (SELECT 1 FROM dbo.${pfx}Company)
     INSERT INTO dbo.${pfx}Company (CompanyKey, Name, Color, BgColor, Description, SortOrder)
     SELECT CompanyKey, Name, Color, BgColor, Description, SortOrder FROM (
${rows(companies, ["CompanyKey", "Name", "Color", "BgColor", "Description"])}
     ) s;`,
    `IF NOT EXISTS (SELECT 1 FROM dbo.${pfx}MeetingCategory)
     INSERT INTO dbo.${pfx}MeetingCategory (CategoryKey, Name, CodePrefix, Color, BgColor, SortOrder)
     SELECT CategoryKey, Name, CodePrefix, Color, BgColor, SortOrder FROM (
${rows(categories, ["CategoryKey", "Name", "CodePrefix", "Color", "BgColor"])}
     ) s;`,
  ];
}

// ---------------------------------------------------------------------------
// 历史会议页: 会议场次 + "仅录音"房间的混排行集(口径说明见 listHistoryRows)
// ---------------------------------------------------------------------------

// 孤儿: 既没有指向有效场次的 MeetingId, 同房间也没有任何场次的时间窗能罩住它。
// 与前端旧的 groupRecordingsByMeeting 同口径, 差别只是判定发生在 SQL 侧 —— 前端只持有
// 当页若干行, 靠它判定会把"会议不在当页"的录音全部误判成孤儿。
// 表名需随前缀变(见 buildDDL), 故做成函数而非模块级常量。
const buildOrphanSql = (pfx) => `(r.MeetingId IS NULL OR NOT EXISTS (SELECT 1 FROM dbo.${pfx}Meeting m2 WHERE m2.Id = r.MeetingId))
             AND NOT EXISTS (
                  SELECT 1 FROM dbo.${pfx}Meeting m
                  WHERE m.RoomName = r.RoomName
                    AND r.StartedAt >= DATEADD(second, -60, m.StartedAt)
                    AND r.StartedAt <= DATEADD(second, 60, ISNULL(m.EndedAt, DATEADD(hour, 24, m.StartedAt))))`;

// 一条录音"属于"某一行:
//   meeting 行 -> MeetingId 精确命中; 早期行 MeetingId 为 NULL 时退回"同房间 + 开始时间
//                落在场次时间窗内"(前后各容差 60s; EndedAt 缺失说明场次仍 active, 放宽
//                24h —— 录制收尾通常略晚于场次结束时间)。场次行本身按场次时间入选, 它
//                名下的录音不再按时间二次过滤 —— 录音属于那场会议, 与查询窗口无关。
//   orphan 行  -> 必须再次套孤儿条件, 不能只按 RoomName: 被复用的房间可能同时有
//                "落在某场次窗口内"的录音和孤儿录音, 只按房间名会把前者也算进仅录音行。
//                并且要跟着 @from/@to 收敛: 仅录音行是"从这段时间的录音反推出来的伪场次"
//                (行上显示的时间也取自范围内的录音), 若录音不按同一窗口过滤, 表里的
//                录音段数会把范围外的也算进来, 与行的入选依据对不上。
// p = 行, r = 录音。
const buildBelongsSql = (pfx) => `(
       (p.Kind = N'meeting' AND (
             r.MeetingId = p.MeetingId
          OR (r.MeetingId IS NULL AND r.RoomName = p.RoomName
              AND r.StartedAt >= DATEADD(second, -60, p.StartedAt)
              AND r.StartedAt <= DATEADD(second, 60, ISNULL(p.EndedAt, DATEADD(hour, 24, p.StartedAt))))))
    OR (p.Kind = N'orphan'  AND r.RoomName = p.RoomName AND ${buildOrphanSql(pfx)}
        AND (@from IS NULL OR r.StartedAt >= @from)
        AND (@to   IS NULL OR r.StartedAt <= @to))
    )`;

// 表变量而非 #temp 表: 连接池会复用连接, 跨请求残留的 #rows 会让下一个请求一建表就报
// "有一个已存在的对象"。表变量的作用域就是这一次提交。
const buildListHistorySql = (pfx) => `
DECLARE @rows TABLE (
  Kind      NVARCHAR(8)   NOT NULL,
  MeetingId BIGINT        NULL,
  RoomName  NVARCHAR(128) NOT NULL,
  Title     NVARCHAR(256) NULL,
  Host      NVARCHAR(128) NULL,
  HostEmp   NVARCHAR(64)  NULL,
  Status    NVARCHAR(16)  NOT NULL,
  StartedAt DATETIME2(3)  NOT NULL,
  EndedAt   DATETIME2(3)  NULL,
  RowKey    NVARCHAR(160) NOT NULL
);

INSERT INTO @rows
  SELECT N'meeting', m.Id, m.RoomName, m.Title, m.Host, m.HostEmployeeId, m.Status, m.StartedAt, m.EndedAt,
         N'm:' + CONVERT(NVARCHAR(32), m.Id)
  FROM dbo.${pfx}Meeting m
  WHERE (@from IS NULL OR m.StartedAt >= @from)
    AND (@to   IS NULL OR m.StartedAt <= @to)
    AND (@q    IS NULL OR m.RoomName LIKE @q OR m.Title LIKE @q)
  UNION ALL
  SELECT N'orphan', NULL, o.RoomName, NULL, NULL, NULL, N'orphan', o.FirstAt, NULL, N'room:' + o.RoomName
  FROM (SELECT r.RoomName, MIN(r.StartedAt) AS FirstAt
          FROM dbo.${pfx}Recording r
          WHERE ${buildOrphanSql(pfx)}
            AND (@from IS NULL OR r.StartedAt >= @from)
            AND (@to   IS NULL OR r.StartedAt <= @to)
            AND (@q    IS NULL OR r.RoomName LIKE @q)
          GROUP BY r.RoomName) o;

      -- 1) 筛选后的总行数(分页器用)
SELECT COUNT(*) AS Total FROM @rows;

      -- 2) 当页行 + 派生计数
SELECT r.Kind, r.MeetingId, r.RoomName, r.Title, r.Host, r.Status, r.StartedAt, r.EndedAt, r.RowKey,
       -- 「这一行是不是我主持的」: 历史页据此决定要不要画多选删除框。它是**权限提示**而非
       -- 闸门(闸门在 deleteMeetings 的 SQL 里), 但必须与网关里那几条同源: 前端自己拿
       -- r.host 去等值比对姓名, 会出现"该有按钮的没有(重名/工号匹配)、点了才被告知无权"
       -- 两种情况, 都比少一个框糟。见 buildMinuteScopeSql 的 IsHost(同一个写法)。
       CASE WHEN r.Kind = N'orphan' THEN 0
            ELSE (CASE WHEN ${personMatch("r.Host", "r.HostEmp")} THEN 1 ELSE 0 END) END AS IsHost,
       (SELECT COUNT(*) FROM dbo.${pfx}TranscriptSegment s WHERE s.MeetingId = r.MeetingId)        AS SegmentCount,
       -- 问答条数只用于抽屉 Tab 上"有没有东西可看"的计数。它同样必须在 SQL 侧算:
       -- 与 SegmentCount 同一条语句、同一批行, 才不会出现在别的页就把计数漏掉的问题。
       CASE WHEN r.Kind = N'orphan' THEN NULL
            ELSE (SELECT COUNT(*) FROM dbo.${pfx}MeetingQa      q WHERE q.MeetingId  = r.MeetingId) END AS QaCount,
       CASE WHEN r.Kind = N'orphan' THEN NULL
            ELSE (SELECT COUNT(*) FROM dbo.${pfx}MeetingChat    c WHERE c.MeetingId  = r.MeetingId) END AS ChatCount,
       CASE WHEN r.Kind = N'orphan' THEN NULL
            ELSE (SELECT COUNT(*) FROM dbo.${pfx}MeetingParticipant mp WHERE mp.MeetingId = r.MeetingId) END AS ParticipantCount
FROM @rows r
ORDER BY r.StartedAt DESC OFFSET @off ROWS FETCH NEXT @size ROWS ONLY;

-- 3) 当页各行名下的录音(点开抽屉即可用, 历史页无需再拉全量录音)
--    RecOperator: 触发录音的那个人(本场录音全员可见, 该列只作展示与审计)
SELECT p.RowKey, r.Id, r.RoomName, r.MeetingId, r.Status, r.FilePath, r.FileSize,
       r.DurationMs, r.Title, r.Error, r.Operator AS RecOperator, r.SkewMs, r.SkewRatePpm,
       r.StartedAt AS RecStartedAt, r.EndedAt AS RecEndedAt
FROM (SELECT * FROM @rows ORDER BY StartedAt DESC OFFSET @off ROWS FETCH NEXT @size ROWS ONLY) p
JOIN dbo.${pfx}Recording r ON ${buildBelongsSql(pfx)}
ORDER BY p.StartedAt DESC, r.StartedAt ASC;`;

// ---------------------------------------------------------------------------
// 「会议纪要管理平台」: 纪要行集 + 可见性裁决(共用片段, 口径说明见 listMinuteRows)
// ---------------------------------------------------------------------------

// 业务编号 = <集团组织根段>-<会议日期YYYYMMDD>-<随机8位>, 例: SL-20261015-874d95e1。
//   根段取自 Company.CodeRoot(士兰总部=SL, 每家组织可配自己的字号); 没配回落 SL。
//   日期段与随机段沿用 9 月那批历史纪要的口径(SL-<日期>-<hex8>), 2026-10-15 用户拍板
//   回到该格式 —— 曾短暂改成 "JY-<类别>-<年月>-<月度序号>" 的档案号(依赖 CodeSeq 台账与
//   类别 CodePrefix), 已废弃; 表与列都留着, 不再参与取号。
const MINUTE_CODE_ROOT_FALLBACK = "SL";

/**
 * 每行一个 vis ∈ full|meta|none 的判定。列表/详情/检索必须共用这一份表达式:
 * 两边各写一遍, 迟早出现"列表说你能看、点进去说你不能看", 或更糟的反向漏洞
 * (列表把涉密的滤掉了, 详情却能凭 id 直连取到正文 —— 那列表那层过滤等于白做)。
 * 依赖别名 m = Meeting、mn = Minute, 以及 @viewer / @viewerEmployeeId / @isAdmin 三个参数。
 *
 * 主持人取的是 Meeting.Host 而不是 Minute 上的某列:  Minute 表刻意不冗余主持人
 * (一场会只有一个主持人, 两处存就会有两个真值), 见 buildDDL 的平台表段注释。
 *
 * 判定顺序即优先级, 不要重排:
 *   1) 管理员全量可读(含涉密) —— 平台是它的主库, 没有"管理员看不见"的档位;
 *   2) 我在这场会里(主持 / 名单内) -> 正文/录音都可读;
 *   3) 显式公开(宣贯、培训类);
 *   4) 逐篇授权且未过期;
 *   5) 涉密且以上都不满足 -> none(整行不返回, 连"存在这么一篇"都不暴露);
 *   6) 其余 -> meta(只给目录: 标题/时间/归属/人数, 正文与摘要一律不下发)。
 */
/**
 * "这行的这个人就是 viewer" 的判定片段(主持人行、名单行共用一份, 口径只允许有一处)。
 *
 * 为什么不是纯姓名匹配: 门户库的 user_name 有重名(实测 1991 人里 28 个), nick_name
 * 目前无重复但没有任何机制保证将来无重复 —— 纯姓名等于把"两个同名的不同人"当成同一个
 * 权限主体。工号(employee_id)才是唯一键, 但它在两处都可能缺席:
 *   - 行侧: 存量数据还没回填工号 / 回填时查无此人或重名歧义(脚本只回填唯一命中);
 *   - 人侧: 从 join token 进来的身份只有名字, 没有门户验签。
 * 所以规则是**两边都有工号才按工号判, 任一边缺席就回落姓名** —— 回落是维持现状,
 * 不回落才会把"现在看得见自己会的人"锁在门外(那才是最容易被当成事故的一种改动)。
 * 依赖 @viewer / @viewerEmployeeId 两个参数, 调用方必须都绑(缺绑 = SQL 报错而非静默放宽)。
 */
const personMatch = (nameCol, empCol, v = "@viewer", ve = "@viewerEmployeeId") =>
  `((${empCol} IS NOT NULL AND ${ve} IS NOT NULL AND ${empCol} = ${ve})
    OR ((${empCol} IS NULL OR ${ve} IS NULL) AND ${nameCol} = ${v}))`;

/**
 * 门单行"还算不算数"的唯一口径: 被人工剔除(Source='excluded')的行不再授予任何权利、
 * 也不再出现在任何名单读数里。
 *
 * 为什么必须收成一个函数而不是各处手写 N'excluded': 这条判据要同时落在 6 个地方
 * (授权 minuteVisExpr、读数 AttendeeCount、role=mine/attend、列表当页名单、申请单可见范围与
 * 随单名单、审批权 Can)。任何一处漏掉, 症状都不是"报错"而是"主持人删了人, 那人却还
 * 读得到正文 / 还能自批自己的查阅申请" —— 这类静默的权限残留最难被发现。收成一处,
 * 漏没漏在 grep 里一眼可见。
 *
 * 行不物理删是刻意的: 保留行才带着姓名/工号/部门, "恢复"只需改回 manual, 不必重新查人。
 */
const attendeeActive = (a) => `${a}.Source <> N'excluded'`;

/** 门单行 -> 对外 DTO。详情读取与名单写入共用一份, 避免两处字段漂移。 */
const toAttendeeDto = (a) => ({
  id: Number(a.Id),
  name: a.Name,
  role: a.Role,
  dept: a.Dept ?? null,
  companyKey: a.CompanyKey ?? null,
  userId: a.UserId ?? null,
  // 工号(唯一键): 建档主持人行随验签身份写入, 其余行靠 scripts/backfill 按姓名回填
  employeeId: a.EmployeeId ?? null,
  source: a.Source,
});

const minuteVisExpr = (pfx) => `CASE
    WHEN @isAdmin = 1 THEN N'full'
    WHEN @viewer IS NOT NULL
         AND (${personMatch("m.Host", "m.HostEmployeeId")}
              OR EXISTS (SELECT 1 FROM dbo.${pfx}MinuteAttendee va
                          WHERE va.MinuteId = mn.Id AND ${personMatch("va.Name", "va.EmployeeId")}
                            AND ${attendeeActive("va")})) THEN N'full'
    WHEN mn.Visibility = N'open' THEN N'full'
    WHEN @viewer IS NOT NULL
         AND EXISTS (SELECT 1 FROM dbo.${pfx}AccessGrant vg
                      WHERE vg.MinuteId = mn.Id AND vg.Grantee = @viewer
                        AND (vg.ExpiresAt IS NULL OR vg.ExpiresAt > SYSUTCDATETIME())) THEN N'full'
    WHEN mn.Visibility = N'restricted' THEN N'none'
    ELSE N'meta'
  END`;

// 集合型筛选参数(公司范围 / 指定纪要集)的落地方式: 表变量 + 逐参数 VALUES。
// 不用 STRING_SPLIT: 它要求库兼容级别 >= 130, 而本仓库还要跑老版本 SQL Server;
// 一旦不满足是运行期报错(整条列表查询 503), 而不是退化 —— 赌不起。
// 也不拼 IN 字面量: 公司 Key 来自调用方, 拼进 SQL 就是注入面。
// 空集合 = 不加这条筛选, 所以 VALUES 只在有值时才拼(0 个值时 VALUES 语法不成立)。
const minuteScopeDecl = (scopeN, idsN) => `
DECLARE @scope TABLE (CompanyKey NVARCHAR(32) NOT NULL PRIMARY KEY);
${scopeN ? `INSERT INTO @scope (CompanyKey) VALUES ${Array.from({ length: scopeN }, (_, i) => `(@cs${i})`).join(", ")};` : ""}
DECLARE @ids TABLE (Id BIGINT NOT NULL PRIMARY KEY);
${idsN ? `INSERT INTO @ids (Id) VALUES ${Array.from({ length: idsN }, (_, i) => `(@mid${i})`).join(", ")};` : ""}`;

// 调用方传来的集合参数形态很杂(数组 / 逗号串 / null), 统一在这里收口 + 限量。
// 限量必须有: 每个值要占一个参数与表变量一行, 而调用方是上游服务, 一个手滑传 10 万个
// id 就会把这条查询变成 DOS(症状是整个网关的连接池被一次列表请求钉死)。
const toKeyList = (v, max) =>
  Array.from(
    new Set(
      (Array.isArray(v) ? v : String(v ?? "").split(","))
        .map((s) => String(s).trim().slice(0, 32))
        .filter(Boolean)
    )
  ).slice(0, max);
const toIdList = (v, max) =>
  Array.from(
    new Set(
      (Array.isArray(v) ? v : String(v ?? "").split(","))
        .map((s) => Number(String(s).trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  ).slice(0, max);

/** 归一字符串入参: 去空白 + 截到列宽内, 空串一律成 null(交给 SQL 的 "IS NULL 即不筛") */
const clip = (v, max) => {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
};

/**
 * 关键词通配符转义(与 listAuditLogs 里的 like() 同一口径)。
 * 用户搜 "100%" 不该变成前缀匹配, 搜 "_" 不该匹配任意字符。
 */
const kwLike = (v) => {
  const s = String(v ?? "").trim().slice(0, 128);
  return s ? `%${s.replace(/[[\]%]/g, (c) => `[${c}]`)}%` : null;
};

/**
 * 平台「纪要管理库」的基础行集: Meeting **LEFT JOIN** Minute。
 *
 * 为什么是 LEFT JOIN: 存量会议(平台上线前开的、或只录音没归档的)没有 Minute 行,
 * 但它们同样是"开过的一场会", 平台必须看得见并按「待归档」处理。用 INNER JOIN
 * 会让这些会凭空消失, 症状是"历史页有、平台没有", 用户第一反应是平台丢数据。
 * 反过来行上的 Code 为 null 是可接受的(前端显示"未编号")。
 *
 * 孤儿录音行(只有 Recording 没有 Meeting 的伪场次)刻意**不进**这个行集:
 * 平台管的是"会议档案", 一场没有场次的录音还没有"会"这个事实可归档,
 * 混进来会让 total 与历史页对不上, 而且它没有 MeetingId, Minute 的 FK 也挂不上去。
 * (见 buildOrphanSql —— 那是历史页的口径, 不是平台的口径)
 *
 * 行集落在表变量而不是 #temp: 与 buildListHistorySql 同一条理由 —— 连接池复用连接,
 * 跨请求残留的 #rows 会让下一次一建表就报"已存在对象"。
 *
 * 权限判定(none 的行不外泄)放在**这里**而不是 JS 里做, 有两个原因:
 *   1) 分页与 total 必须在过滤之后算, 否则"第 2 页有 3 行被权限吃掉"会让分页器
 *      显示出不存在的页, 且每页行数忽多忽少;
 *   2) 详情走的是同一份 minuteVisExpr, 两边共用片段才能保证"列表能点 = 详情能给"。
 * @rows 刻意不含 Content: 列表接口一律轻量(见 listMinuteRows), 正文字段从源头就不进结果集。
 */
const buildMinuteScopeSql = (pfx) => `
DECLARE @rows TABLE (
  MeetingId     BIGINT         NOT NULL,
  MinuteId      BIGINT         NULL,
  RoomName      NVARCHAR(128)  NOT NULL,
  Title         NVARCHAR(256)  NULL,
  Host          NVARCHAR(128)  NULL,
  Status        NVARCHAR(16)   NOT NULL,
  StartedAt     DATETIME2(3)   NOT NULL,
  EndedAt       DATETIME2(3)   NULL,
  Code          NVARCHAR(32)   NULL,
  CompanyKey    NVARCHAR(32)   NULL,
  CategoryKey   NVARCHAR(32)   NULL,
  Dept          NVARCHAR(128)  NULL,
  Location      NVARCHAR(128)  NULL,
  Recorder      NVARCHAR(128)  NULL,
  Creator       NVARCHAR(128)  NULL,
  Background    NVARCHAR(1024) NULL,
  AiSummary     NVARCHAR(1024) NULL,
  Keywords      NVARCHAR(512)  NULL,
  Visibility    NVARCHAR(16)   NULL,
  ContentSource NVARCHAR(16)   NULL,
  GenStatus     NVARCHAR(16)   NULL,
  Archived      BIT            NULL,
  ContentRev    INT            NULL,
  GeneratedAt   DATETIME2(3)   NULL,
  UpdatedAt     DATETIME2(3)   NULL,
  Vis           NVARCHAR(8)    NOT NULL,
  -- 「这一行是不是我主持的」: 列表页据此决定要不要画「删除」按钮。它是权限提示而非闸门
  -- (闸门在 deleteMeetings 的 SQL 里, 用同一条 personMatch 复判), 但必须同源 —— 前端自己
  -- 拿姓名去等值比对会出现"按钮该有没有、或点了才被告知无权", 两种都比少一个按钮糟。
  IsHost        BIT            NOT NULL
);

INSERT INTO @rows
  SELECT m.Id, mn.Id, m.RoomName, m.Title, m.Host, m.Status, m.StartedAt, m.EndedAt,
         mn.Code, mn.CompanyKey, mn.CategoryKey, mn.Dept, mn.Location, mn.Recorder, mn.Creator,
         mn.Background, mn.AiSummary, mn.Keywords, mn.Visibility, mn.ContentSource, mn.GenStatus,
         mn.Archived, mn.ContentRev, mn.GeneratedAt, mn.UpdatedAt,
         ${minuteVisExpr(pfx)},
         CASE WHEN ${personMatch("m.Host", "m.HostEmployeeId")} THEN 1 ELSE 0 END
  FROM dbo.${pfx}Meeting m
  LEFT JOIN dbo.${pfx}Minute mn ON mn.MeetingId = m.Id
  WHERE (@from IS NULL OR m.StartedAt >= @from)
    AND (@to   IS NULL OR m.StartedAt <= @to)
    AND (@companyKey  IS NULL OR mn.CompanyKey = @companyKey)
    AND (@categoryKey IS NULL OR mn.CategoryKey = @categoryKey)
    AND (@host        IS NULL OR m.Host = @host)
    AND (@visibility  IS NULL OR mn.Visibility = @visibility)
    AND (NOT EXISTS (SELECT 1 FROM @scope) OR mn.CompanyKey IN (SELECT CompanyKey FROM @scope))
    AND (NOT EXISTS (SELECT 1 FROM @ids) OR mn.Id IN (SELECT Id FROM @ids))
    -- role 的四个分支必须先挡掉"没在按 role 筛"这种情况。写成 @role <> N'host' 是不行的:
    -- @role 为 NULL 时该比较结果是 UNKNOWN, AND 上去会把**所有**行筛掉, 症状是
    -- "不带 role 参数反而一行都查不出来", 且只在调用方传 null 时复现。
    AND (ISNULL(@role, N'') <> N'host'    OR ${personMatch("m.Host", "m.HostEmployeeId")})
    AND (ISNULL(@role, N'') <> N'mine'    OR ${personMatch("m.Host", "m.HostEmployeeId")}
         OR EXISTS (SELECT 1 FROM dbo.${pfx}MinuteAttendee ra WHERE ra.MinuteId = mn.Id AND ${personMatch("ra.Name", "ra.EmployeeId")}
                    AND ${attendeeActive("ra")}))
    -- 「我参与的」= 名单内**并且**不是主持人。主持人本来就是自己那场名单里的一行, 所以
    -- role=mine 必然把 role=host 全含进去 —— chip 标着"我参与的 8"(attendedTotal-hostTotal),
    -- 点进去却是 8+21=29 行, 数字与列表说的不是同一件事。这一档把主持的那批切掉,
    -- 让两档互斥、相加正好等于 mine。NOT 用 CASE 兜一层: personMatch 在 @viewer 缺席时是
    -- UNKNOWN, 直接 NOT(...) 会连"列席"的行一起筛掉(症状是这一档永远为空)。
    AND (ISNULL(@role, N'') <> N'attend'
         OR (CASE WHEN ${personMatch("m.Host", "m.HostEmployeeId")} THEN 1 ELSE 0 END) = 0
             AND EXISTS (SELECT 1 FROM dbo.${pfx}MinuteAttendee aa WHERE aa.MinuteId = mn.Id AND ${personMatch("aa.Name", "aa.EmployeeId")}
                         AND ${attendeeActive("aa")}))
    -- 「待归档」在本文件里只有这一个定义: 没有档案行 / 正文还没生成入库 / 集团组织或类别没确认。
    -- role=pending(列表筛选) 与 @onlyPending(外部按此筛选) 必须逐字共用同一条谓词, 且
    -- platformStats 里的 PendingArchived 也必须同义 —— 之前 role 分支少了 Archived=0,
    -- 于是 KPI 说"待归档 36"、点进去列表只有 35 行,
    -- 用户第一时间就会发现数字对不上(概览与列表同源的全部意义就在这)。
    AND (ISNULL(@role, N'') <> N'pending'
         OR mn.Id IS NULL OR mn.Archived = 0 OR mn.CompanyKey IS NULL OR mn.CategoryKey IS NULL)
    AND (@onlyPending = 0
         OR mn.Id IS NULL OR mn.Archived = 0 OR mn.CompanyKey IS NULL OR mn.CategoryKey IS NULL)
    -- 关键词命中范围包含**转写正文**(EXISTS 子查询): 标题没写但会上说过的内容也能被搜到,
    -- 这是平台相对 OA 文件夹的核心卖点。命中条件全部走 @kw 参数化 LIKE, 不做字符串拼接。
    AND (@kw IS NULL
         OR m.Title LIKE @kw
         OR m.RoomName LIKE @kw
         OR mn.Background LIKE @kw
         OR mn.AiSummary LIKE @kw
         OR mn.Keywords LIKE @kw
         OR mn.Content LIKE @kw
         OR EXISTS (SELECT 1 FROM dbo.${pfx}TranscriptSegment s
                     WHERE s.MeetingId = m.Id AND s.Text LIKE @kw));`;

// 列表/统计/详情共用的派生计数(转写条数 / 说话人数 / 问答数 / 录音秒数 / 录音段数 / 名单人数)。
// 全部用相关子查询在 SQL 侧算: 与 listHistoryRows 同一条理由 —— 整表捞进 JS 再统计
// 会把"不在当页的行"漏掉, 而派生计数恰好是分页列表上那些角标。
//
// 归属行别名(a: 列表是表变量 @rows 的 r, 详情是 Meeting 的 m)与两个键表达式由调用方
// 传入 —— 表变量里没有 "Id" 这一列(它的主键叫 MeetingId), 硬写 a.Id 会让列表那条 SQL
// 直接编译失败 "Invalid column name 'Id'"。
// 名单列(midExpr)单独给: 列表上"未建档的行"没有 MinuteId, 名单人数必须按 r.MinuteId
// (NULL -> 0)算, 详情则按 mn.Id 算。两边写成一份表达式, 才不会各错一半。
//
// 一场纪要"名下的录音"—— audioSec(净秒数)与 recCount(段数)共用的**唯一一份**归属谓词。
// 做成片段而不是两处各抄一遍子查询, 是因为这两个数会在同一个单元格里并存
// (「分 3 段录制 · 覆盖会议 62%」): 口径一旦漂开, 症状就是"时长 0 却有 3 段"或
// "3 段但累计 90 分钟"这种前端无法自证的矛盾行 —— 它只能挑一个信, 而挑哪个都错。
// 归属条件抄的是 buildBelongsSql 的 meeting 分支(MeetingId 精确命中,
// 或早期录音 MeetingId 为 NULL 时退回"同房间 + 落在场次时间窗 ±60s"): 只按 MeetingId
// 算会让 egress-ctl 补列之前那批录音恒为 0 秒, 表现为"明明有录音, 时长显示 0"。
// Status 只认 completed(段数也沿用这一条, 不额外放宽到 running): 进行中的那一路既没有
// 落定的 DurationMs 也没有可播文件, 计入段数会得到一个点开对不上文件数的 N。
const minuteRecordingScopeSql = (pfx, a, mtgExpr) => `
         FROM dbo.${pfx}Recording x
         WHERE x.Status = N'completed'
           AND (x.MeetingId = ${mtgExpr}
                OR (x.MeetingId IS NULL AND x.RoomName = ${a}.RoomName
                    AND x.StartedAt >= DATEADD(second, -60, ${a}.StartedAt)
                    AND x.StartedAt <= DATEADD(second, 60,
                          ISNULL(${a}.EndedAt, DATEADD(hour, 24, ${a}.StartedAt)))))`;

const minuteDerivedCols = (pfx, a, midExpr, mtgExpr = `${a}.Id`) => {
  const rec = minuteRecordingScopeSql(pfx, a, mtgExpr);
  return `
       (SELECT COUNT(*) FROM dbo.${pfx}TranscriptSegment s
         WHERE s.MeetingId = ${mtgExpr})                                    AS TranscriptCount,
       (SELECT COUNT(DISTINCT s.Speaker) FROM dbo.${pfx}TranscriptSegment s
         WHERE s.MeetingId = ${mtgExpr})                                    AS SpeakerCount,
       (SELECT COUNT(*) FROM dbo.${pfx}MeetingQa q
         WHERE q.MeetingId = ${mtgExpr})                                    AS QaCount,
       -- AudioSec = 名下 completed 录音与会议墙钟相交部分的**并集净时长**(秒):
      -- 1) 并行去重 —— 同一时刻多路录制只计一次。过去是 SUM(DurationMs) 直加,
--    2026-10-20 SL-20261020-73812eec 那场 47 分钟的会因卡滞 egress 未被叫停
--    双轨录了 39 分钟, 列表显示 86:16(> 墙钟), 才改成本口径。
      -- 2) 墙钟截断 —— 段区间先与 [StartedAt, EndedAt(进行中 +24h 兜底)] 求交再取
--    并集, 散会后又拖了一段才停的录制尾巴不计入, 保证本列 <= 「时长」列。
--    (RecCount 不截断: 段数是资产件数, 详情页逐段清单要与它对得上。)
      -- 区间终点取 StartedAt+DurationMs(资产口径)而非 EndedAt: 后者会把 egress 启停
      -- 开销也计进去。毫秒求和、最后再 /1000, 避免逐段截断的累计误差。
      -- 扫描线法: 各段按 (StartedAt,Id) 排序, 第 i 段的净贡献 = e - max(s, 前序段最大
-- 结束点)。MAX(... 1 PRECEDING) 窗口给出前序段最大结束点(首行窗口为空 -> NULL,
      -- 落回自身 s, 即整段计入); 完全被前序段覆盖的段贡献 0。
      (SELECT ISNULL(SUM(DATEDIFF(millisecond, u.cs, u.e)) / 1000, 0)
         FROM (SELECT CASE WHEN t.s > t.pe THEN t.s ELSE t.pe END AS cs, t.e
                 FROM (SELECT w.s, w.e,
                              ISNULL(MAX(w.e) OVER (ORDER BY w.s, w.id
                                       ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
                                     w.s) AS pe
                         FROM (SELECT CASE WHEN v.e0 > ISNULL(${a}.EndedAt, DATEADD(hour, 24, ${a}.StartedAt))
                                           THEN ISNULL(${a}.EndedAt, DATEADD(hour, 24, ${a}.StartedAt))
                                           ELSE v.e0 END AS e,
                                      v.id,
                                      CASE WHEN v.s0 < ${a}.StartedAt
                                           THEN ${a}.StartedAt ELSE v.s0 END AS s
                                FROM (SELECT x.StartedAt AS s0, x.Id AS id,
                                             ISNULL(DATEADD(second, x.DurationMs / 1000,
                                                   DATEADD(millisecond, x.DurationMs % 1000, x.StartedAt)),
                                                   ISNULL(x.EndedAt, x.StartedAt)) AS e0
                                       ${rec}) v) w) t) u
        WHERE u.e > u.cs)                                                   AS AudioSec,
       -- 名下 completed 录音的**资产总时长**(秒, 各段 DurationMs 直加, 不与墙钟求交):
       -- 服务列表页那个"净秒数为 0 但确有录音"的降级格(散会瞬间才落盘的尾巴段),
       -- 让它还能报出时长而不是换一种单位。刻意与 AudioSec 并存而不是替换它 ——
       -- 覆盖率口径(不超墙钟、并行去重)才是列表主数字, 这里只兜底。
       (SELECT ISNULL(SUM(x.DurationMs), 0) / 1000${rec})                   AS RecSumSec,
       (SELECT COUNT(*)${rec})                                              AS RecCount,
       (SELECT COUNT(*) FROM dbo.${pfx}MinuteAttendee ta
         WHERE ta.MinuteId = ${midExpr} AND ${attendeeActive("ta")})         AS AttendeeCount`;
};

// 单篇纪要的定位条件: 允许用 Code、Minute.Id 或 Meeting.Id 三种钥匙。
// 放宽到三种不是偷懒: 平台列表上既有 code 也有 meetingId(未编号的存量行只有后者),
// 若详情只认 code, "点一行还没建档的会议"就只能报错, 而它明明是列表里的一行。
// @keyN/@keyS 恰有一个为 NULL, NULL 参与 = 比较结果是 UNKNOWN -> 该分支自动失效。
// a = 表/别名前缀(如 "mn."), 单表 UPDATE/DELETE 传空串。
const minuteKeyWhere = (a = "") =>
  `(${a}Code = @keyS OR (@keyN IS NOT NULL AND (${a}Id = @keyN OR ${a}MeetingId = @keyN)))`;

/** 把调用方传来的 code/数字 id 归一成 minuteKeyWhere 需要的两个参数值 */
function minuteKeyParams(codeOrId) {
  const s = String(codeOrId ?? "").trim();
  const n = /^\d+$/.test(s) ? Number(s) : null;
  return { keyS: n == null ? s.slice(0, 32) : null, keyN: n };
}

/**
 * 查阅权限级别的唯一归一处: 只有 'write' 是"能改内容", 其余一切取值(空、乱码、
 * 未来有人新加的第三种写法)都落到 'read'。
 *
 * 刻意不做"未知值报错": 这一列在两侧含义不同 —— AccessRequest 上的是**申请人的一句话**,
 * 判错了最多少给一次改写机会; AccessGrant 上的是**生效权利**, 那里任何模糊都必须往小了读。
 * 一个函数两处共用, 才不会申请侧宽松、授权侧严格地各写一半。
 */
export function accessLevelOf(v) {
  return String(v ?? "").trim().toLowerCase() === "write" ? "write" : "read";
}

// Keywords 列是 NVARCHAR(512) 的 JSON 文本。写入前先按"20 个 × 40 字"收紧,
// 是为了让落库的永远是**合法 JSON**: 若图省事直接 .slice(0,512) 截字符串, 截出来的
// 是半截 JSON, 读侧 parse 失败只能按 [] 处理 —— 关键词会在列表/检索里静默消失。
function keywordsToJson(v) {
  if (v == null) return null;
  const arr = (Array.isArray(v) ? v : String(v).split(/[,，、\s]+/))
    .map((x) => String(x).trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 20);
  let out = JSON.stringify(arr);
  while (out.length > 512 && arr.length > 1) {
    arr.pop();
    out = JSON.stringify(arr);
  }
  return out.length > 512 ? null : out;
}

// JSON 数组文本 -> 数组。脏值一律按 [] 处理, 但必须叫一次: 静默吞掉 parse 异常会让
// "关键词怎么又空了"变成一个查不下去的问题(常见成因是历史遗留的非 JSON 手工值)。
let kwParseWarned = false;
function keywordsFromArray(text) {
  if (!text) return [];
  try {
    const v = JSON.parse(String(text));
    return Array.isArray(v) ? v.map((x) => String(x)) : [];
  } catch {
    if (!kwParseWarned) {
      kwParseWarned = true;
      console.error(`[db] Keywords 列不是合法 JSON, 已按空数组处理(只报一次): ${String(text).slice(0, 80)}`);
    }
    return [];
  }
}

// 排序白名单。值直接拼进 ORDER BY 是安全的: 取值只来自这张表的键, 外部输入当键用、
// 永不进 SQL 文本。写成 CASE WHEN @sort=... 的通用做法在这里没有收益 —— @rows 是表变量,
// 本来就没有索引可用, CASE 反而让每行多算几个分支。
const MINUTE_SORTS = Object.freeze({
  date_desc: "r.StartedAt DESC",
  date_asc: "r.StartedAt ASC",
  updated_desc: "r.UpdatedAt DESC, r.StartedAt DESC",
  updated_asc: "r.UpdatedAt ASC, r.StartedAt DESC",
  code_desc: "r.Code DESC, r.StartedAt DESC",
  code_asc: "r.Code ASC, r.StartedAt DESC",
  title_asc: "r.Title ASC, r.StartedAt DESC",
  title_desc: "r.Title DESC, r.StartedAt DESC",
});

const MINUTE_VIS_VALUES = Object.freeze(["normal", "open", "restricted"]);

// 不是人名的"参会者": 接入身份体系之前, LiveKit identity 的常见形态是 user-827 /
// guest-xxxx / 一串纯数字。让它们进参会名单, 权限判定就会把一个匿名采集端当成参会人
// 并给到 vis=full(见 minuteVisExpr 的第 2 条) —— 等于给匿名设备发正文阅读权。
// 宁可名单少一个人(人工补上即可), 也不能多一个假人(没人会去删)。
const ANON_PARTICIPANT_RE = /^(user-\d+|guest[-\w.]*|anon[-\w.]*|\d+)$/i;
const isAnonymousName = (v) => ANON_PARTICIPANT_RE.test(String(v ?? "").trim());

/**
 * 入会合并时"这个采集端该以什么名字进名单"。
 *
 * 取值口径: **采集端标识(Participant)优先**, 显示名(DisplayName)只作兜底; 两个候选里
 * 若有一个已经在名单上, 就选它 —— 同一个人不该因为两种写法而多出第二行。
 *
 * 为什么必须折叠: 名单是权限判定的基准集合, 而工号缺席时 personMatch 按姓名判(见上);
 * 多出来的一行不是无害的重复 —— 它让"出席(N)"读数虚高, 而 scripts/backfill-employee-ids.mjs
 * 对着一行假名字永远回填不上工号(该列缺席又反向把权限判定压在姓名上)。
 * 实测 2026-10-22 会议 170(SL-20261022-9da44e81): MeetingParticipant 只有 1 行
 * {Participant:'过申', DisplayName:'过'}, 门单已有手填 '过申'(host, 工号 SL101234),
 * 合并却按 DisplayName 新增了 '过' 一行 -> 一个人被数成两个人(用户报的现象是"另一路没转写")。
 *
 * 为什么现在改成标识优先(2026-11-06 取证, 推翻此前"ASR 说话人标签写坏"的归因):
 * DisplayName **不是本系统维护的列**。网关注册时这一列恒传 NULL(见 index.js 里
 * markParticipantJoined 的第三参), 唯一的写入是 appendSegment 拿 participantName 覆盖;
 * 而今天没有任何生产者会让 participantName 与 participant 不同(只有 participantAsrSession
 * 与 fake_asr 写它, 两处都取会话的采集端标识; 存储层留的 speakerOverride 通道尚未接上)。
 * 于是"Participant 是全名、DisplayName 是首字"这种组合本系统写不出来: 每条 final 都会把
 * 这列刷回全名, 而 #247 该行的值偏偏是截断的 —— 说明写它的最后一次发生在该场末条转写
 * (08:33:44)**之后**, 出自库外(Meet_* 建在公司门户库 Framework_Silan 里, 同库另有门户自己的
 * 会议/员工表, 而截断值恰为"姓名首字", 与前端头像缩写同一形状)。
 * 脏值共 7 行: #247(魏楚洁→魏、王婷凤→王、王狄→王)、#170/#49(过申→过)、#26/#24(GS→G)。
 *
 * 反过来讲更关键: 这列的语义是"这条转写被算作谁说的"(speakerOverride 一旦接上, 它可以合法地
 * 不等于入会者), 而本表的主键语义是"**哪个采集端进过这间房**"。拿前者当名单姓名, 等于把
 * 归属口径与在场口径混成一列 —— Participant 才是后者, 它由本系统鉴权签发, 且转写落库的归属
 * 也与它对齐。名单跟着在场口径走, 才立得住。
 *
 * @param {{displayName?:string|null, participant?:string|null, rosterNames?:Iterable<string>}} p
 * @returns {string|null} 要写进名单的姓名; null = 两个候选都不是人名(匿名采集端), 不进名单
 */
export function pickAttendeeName({ displayName, participant, rosterNames } = {}) {
  const cands = [clip(participant, 128), clip(displayName, 128)].filter((v) => v && !isAnonymousName(v));
  if (!cands.length) return null;
  const roster = rosterNames instanceof Set ? rosterNames : new Set(rosterNames ?? []);
  return cands.find((v) => roster.has(v)) ?? cands[0];
}

// 剥 HTML 标签后按关键词截一段上下文。两步都是必须的:
//   * 先 replace 标签再截断: 直接对 HTML 定长切会切出 `<span class="hl` 这种半截标签,
//     喂给模型是噪音, 拼回页面则直接打断 DOM(摘要卡片显示成乱码即此)。
//   * 折叠空白: 纪要 HTML 里换行与缩进很多, 不折叠的话 160 字符里可能只有 20 个字。
function snippetAround(html, kw, width = 160) {
  const text = String(html ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;|&gt;/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  const needle = String(kw ?? "").trim().toLowerCase();
  const i = needle ? text.toLowerCase().indexOf(needle) : -1;
  if (i < 0) return text.slice(0, width);
  const from = Math.max(0, i - Math.floor(width / 2));
  const to = Math.min(text.length, from + width);
  return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
}

/**
 * 「按人取材」的**唯一**过滤口径(三处查询共用: listSegmentsAfter / listRecentSegmentsAfter /
 * countSegmentsAfter)。写成常量而不是在三条 SQL 里各抄一遍, 是因为这三处一旦漂移, 症状是
 * "分母与材料来自两个集合" —— 界面显示"某人的 40 条", 底下只喂了 12 条, 端到端看不出来。
 *
 * 三个条件各自接住一种真实来路(缺一个就会有一类提问直接空):
 *   Speaker / Participant = 传入值  → 传入的是**采集端注册名**(会议里 "/" 选的人、
 *     纪要页的发言人)。注意它的语义是"这一路麦克风采到的发言": 单设备围坐多人时,
 *     别人的话也在这条结果里(实测一场会议里 "GS" 一路被声纹分出 7 个簇)。
 *   SpeakerLabel = 传入值           → 传入的是**完整声纹簇标签**(形如 "GS·说话人3",
 *     会议内 "/" 候选列表就列这个值)。它是 asr-service 会话内在线聚类的序号,
 *     **不是人名**, 也没有"簇 → 姓名"的映射; 前缀恰好等于 Speaker。
 *
 * 所以这个条件**筛不出"某个自然人的全部发言"** —— 那需要 1:N 声纹比对(字段
 * SpkSimOtherName 已预留, 目前全库为空)。上层提示词/界面据此只能说"这一路的发言",
 * 不许说"本人"(见 token-service/src/aiExtract.js 的 formatLine 与发言人声明)。
 * 内存版同一口径见 transcriptStore.js 的 matchesSpeakerFilter。
 */
export const SPEAKER_MATCH_SQL =
  "(@spk IS NULL OR Speaker = @spk OR Participant = @spk OR SpeakerLabel = @spk)";

export class SqlServerTranscriptStore {
  /**
   * @param {object} config
   * @param {string} [config.host] SQL Server 主机(默认 localhost)
   * @param {number} [config.port] 端口(默认 18433)
   * @param {string} [config.user] 登录名(默认 sa)
   * @param {string} [config.password] 密码
   * @param {string} [config.database] 库名(默认 Framework_Silan)
   * @param {string} [config.tablePrefix] 表名前缀(默认空; 服务器为 Meet_)
   * @param {boolean} [config.encrypt] 是否强制 TLS 加密(默认 false, 内网一般不加密)
   * @param {boolean} [config.trustServerCertificate] 是否信任服务器证书(默认 true)
   * @param {string} [config.servedBy] 本部署标识(GATEWAY_ID): 建场/首个链路A注册时盖进
   *   Meeting.ServedBy, 供纪要正文生成的归属判定。留空 = 不盖戳(单部署, 原行为)。
   */
  constructor(config = {}) {
    this.cfg = {
      host: config.host ?? "localhost",
      port: Number(config.port ?? 18433),
      user: config.user ?? "sa",
      password: config.password ?? "",
      database: config.database ?? "Framework_Silan",
      encrypt: !!config.encrypt,
      trustServerCertificate: config.trustServerCertificate !== false,
    };
    this.servedBy = (config.servedBy ?? "").trim() || null;
    this.pfx = config.tablePrefix ?? ""; // 表名前缀: 服务器 "Meet_", 本地 ""(表名 = dbo.<前缀>base)
    this.pool = null;
    this._ready = null; // 初始化 promise(单飞)
    this._lastErr = null; // 去重日志
  }

  /** 表名模板: 带前缀的完整表名(base 名, 如 "Meeting" -> "Meet_Meeting" / "Meeting") */
  _tbl(name) {
    return this.pfx + name;
  }

  _baseConfig(database) {
    return {
      server: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      password: this.cfg.password,
      database,
      pool: { max: 5, min: 0, idleTimeoutMillis: 30000 },
      options: {
        encrypt: this.cfg.encrypt,
        trustServerCertificate: this.cfg.trustServerCertificate,
        enableArithAbort: true,
        connectTimeout: 10000,
        requestTimeout: 20000,
      },
    };
  }

  /** 懒初始化: 建库(如需) + 建表(幂等), 失败则下次调用重试 */
  _ensureReady() {
    if (!this._ready) {
      this._ready = this._init().catch((err) => {
        this._ready = null; // 失败重置, 下次调用重试
        throw err;
      });
    }
    return this._ready;
  }

  async _init() {
    // 1) 连 master 建库(仅当库不存在)
    const master = await new sql.ConnectionPool(this._baseConfig("master")).connect();
    try {
      const r = await master
        .request()
        .input("db", sql.NVarChar, this.cfg.database)
        .query("SELECT 1 AS x FROM sys.databases WHERE name = @db");
      if (!r.recordset.length) {
        const safe = this.cfg.database.replace(/[^\w]/g, "");
        await master.request().batch(`CREATE DATABASE [${safe}];`);
        console.log(`[db] created database [${safe}]`);
      }
    } finally {
      await master.close().catch(() => {});
    }
    // 2) 连目标库并幂等建表。
    //    DDL 阶段必须自己兜住连接池: this.pool 一旦赋值, 抛错后 _ensureReady 会把
    //    _ready 重置成 null, 下次调用再 new 一个新池 —— 旧池那 5 条连接只能等
    //    idleTimeoutMillis 自己回收, 而 close() 只关最新那个池。偏偏"DDL 失败"正是
    //    应用账号缺 ALTER TABLE 权限这类配置问题的常态, 每次重试都泄漏一池连接,
    //    反复失败下去会把服务端连接数打满(症状: 整个持久层静默降级 + 数据库连接告急)。
    this.pool = await new sql.ConnectionPool(this._baseConfig(this.cfg.database)).connect();
    try {
      for (const stmt of buildDDL(this.pfx)) {
        await this.pool.request().batch(stmt);
      }
    } catch (err) {
      const leaked = this.pool;
      this.pool = null;
      await leaked.close().catch(() => {});
      throw err;
    }
    console.log(`[db] ready mssql://${this.cfg.host}:${this.cfg.port}/${this.cfg.database}`);
  }

  /** 优雅关闭时释放连接池; 未连过则为空操作 */
  async close() {
    const p = this.pool;
    this.pool = null;
    if (p) await p.close().catch(() => {});
  }

  /** 统一错误兜底: 永不 reject */
  async _run(fn, fallback) {
    try {
      await this._ensureReady();
      return await fn(this.pool);
    } catch (err) {
      const msg = err?.message || String(err);
      if (this._lastErr !== msg) {
        console.error(`[db] ERROR ${msg}`);
        this._lastErr = msg;
      }
      return fallback;
    }
  }

  // ---------------- 内部 SQL 辅助 ----------------

  /**
   * 追加转写用: 归属到该房间"最近一场"(不分状态)。
   * 会议结束后仍可能有迟到 final 推过来, 应落到刚结束的那场, 而不是新开一场。
   *
   * forceNew: 链路A REGISTER 因"无活动证据"未建场(方案一空壳防护)后, 首条真实音频
   * 落库时才建场。若期间已被聊天/新 REGISTER 续上(最近一场活期未过)仍归它,
   * 避免再开一个重复空壳。
   */
  async _meetingForAppend(pool, room, { forceNew = false } = {}) {
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .query(`
        SELECT TOP 1 Id, Status FROM dbo.${this._tbl('Meeting')}
        WHERE RoomName = @room ORDER BY StartedAt DESC, Id DESC;`);
    if (!r.recordset.length) return this._insertMeeting(pool, room);
    const m = r.recordset[0];
    if (!forceNew) {
      // 会中场次已 ended 却仍有转写写入 = "会议还在进行"的直接证据(典型: gateway 重启,
      // 启动对账把 active 收成 ended(EndedAt=最后一条转写时刻), 客户端自动重连后续写)。
      // 不复活的话 EndedAt/Status 冻结在重启那刻, 页面"起止"与"时长"互相矛盾
      // (实测: 起止 6 分钟 vs 时长 51 分钟)。与 _meetingForJoin 的复活语义对齐。
      if (m.Status !== "active") {
        await pool
          .request()
          .input("id", sql.BigInt, Number(m.Id))
          .query(`UPDATE dbo.${this._tbl('Meeting')} SET Status = N'active', EndedAt = NULL WHERE Id = @id;`);
      }
      return Number(m.Id);
    }
    const live = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .input("graceSec", sql.Int, Math.max(0, Math.round(MEETING_IDLE_GRACE_MS / 1000)))
      .query(`
        SELECT TOP 1 m.Id,
               DATEADD(second, @graceSec, COALESCE(
                 (SELECT MAX(t) FROM (
                    SELECT s.CreatedAt AS t FROM dbo.${this._tbl('TranscriptSegment')} s WHERE s.MeetingId = m.Id
                    UNION ALL
                    SELECT c.CreatedAt AS t FROM dbo.${this._tbl('MeetingChat')} c WHERE c.MeetingId = m.Id
                 ) a),
                 m.StartedAt)) AS LiveUntil
        FROM dbo.${this._tbl('Meeting')} m
        WHERE m.RoomName = @room ORDER BY m.StartedAt DESC, m.Id DESC;`);
    if (live.recordset.length && live.recordset[0].LiveUntil > new Date()) {
      return Number(live.recordset[0].Id);
    }
    if (m.Status === "active") await this.endMeeting(room);
    return this._insertMeeting(pool, room);
  }

  /**
   * 参会者加入用. 判定"是否还是同一场会议"看该房间最近一场的**最后活动时间**
   * (最后一条转写落库时间, 无转写则用开始时间), 而不是看 status:
   *   - 最后活动在宽限内 -> 复用(同一场会议的延续; 含断开重连、刷新页面、
   *     关掉再开 AI 转写这类让链路A 短暂断开的情况, 必要时把 ended 续回 active)
   *   - 空闲超过宽限     -> 关闭旧场次并新建一场(同名房间开新会)
   * 用 status 判定会出错: 会议结束后残留的 active 行(进程重启导致 endMeeting 未执行)
   * 会被无限"续"下去; 用 EndedAt 判定同样不可靠。
   * (旧实现按房间名永远复用同一行 + RoomName 上有 UNIQUE 约束, 同名房间隔天复用
   *  把历次会议内容并进同一场 -> 问答/总结混入历史内容)
   *
   * peersAlive(除自己外的活人)与 lastEmptyAt(该房间链路A 最近一次归零的时刻)是
   * "会议正在进行中"的**直接证据**, 任一成立即复用当前场次、不看宽限:
   *   - 有人在房里推流, 但"最后一条转写落库时间"会因长时间无人发言而停在宽限之外 ——
   *     此时按宽限新开一场, 会把一场开到一半的会议劈成两行(症状: 安静 6 分钟后刷新,
   *     问答"忘记"前半段)。
   *   - 单人会议没有 peers, 但"上一条链路几秒前才断"本身就是重连而非重开的证据。
   * 宽限期只是"会议还活着吗"的间接估计, 有直接证据时一律以直接证据为准。
   */
  async _meetingForJoin(pool, room, { peersAlive = 0, lastEmptyAt = null, source = "?", createIfIdleExpired = true } = {}) {
    const inProgress =
      peersAlive > 0 ||
      (Number.isFinite(Number(lastEmptyAt)) &&
        Date.now() - Number(lastEmptyAt) <= MEETING_REJOIN_GRACE_MS);
    if (inProgress) {
      const cur = await this._currentMeetingId(pool, room);
      if (cur != null) {
        await pool
          .request()
          .input("id", sql.BigInt, cur)
          .query(`UPDATE dbo.${this._tbl('Meeting')} SET Status = N'active', EndedAt = NULL WHERE Id = @id;`);
        // #dbg 空壳排查: 记录 REGISTER/探询每次对场次的裁决, 定位"空场次由谁创建"
        console.log(`[dbg-meeting] ${source} inProgress reuse cur=${cur} room=${room}`);
        return cur;
      }
      console.log(`[dbg-meeting] ${source} inProgress but no cur -> insert room=${room}`);
      return this._insertMeeting(pool, room);
    }
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .input("graceSec", sql.Int, Math.max(0, Math.round(MEETING_IDLE_GRACE_MS / 1000)))
      .query(`
        SELECT TOP 1 m.Id, m.Status, m.StartedAt,
               DATEADD(second, @graceSec, COALESCE(
                 (SELECT MAX(t) FROM (
                    SELECT s.CreatedAt AS t FROM dbo.${this._tbl('TranscriptSegment')} s WHERE s.MeetingId = m.Id
                    UNION ALL
                    SELECT c.CreatedAt AS t FROM dbo.${this._tbl('MeetingChat')} c WHERE c.MeetingId = m.Id
                 ) a),
                 m.StartedAt)) AS LiveUntil
        FROM dbo.${this._tbl('Meeting')} m
        WHERE m.RoomName = @room ORDER BY m.StartedAt DESC, m.Id DESC;`);
    if (r.recordset.length) {
      const m = r.recordset[0];
      if (m.LiveUntil > new Date()) {
        if (m.Status !== "active") {
          await pool
            .request()
            .input("id", sql.BigInt, Number(m.Id))
            .query(`UPDATE dbo.${this._tbl('Meeting')} SET Status = N'active', EndedAt = NULL WHERE Id = @id;`);
        }
        // #dbg 空壳排查: LiveUntil 仍在宽限内 -> 复用(应为探询/REGISTER 已建的空壳)
        console.log(
          `[dbg-meeting] ${source} liveUntil reuse id=${m.Id} status=${m.Status}` +
            ` started=${String(m.StartedAt)} liveUntil=${String(m.LiveUntil)} now=${new Date().toISOString()} room=${room}`
        );
        return Number(m.Id);
      }
      // 空闲过久: 默认关掉旧场次(若还挂着 active), 另起一场。
      // 方案一(空壳防护): 链路A REGISTER 是**被动注册**, 没有任何活动证据(无 peers、
      // 无近宽限归零、无在途音频)时不建场 —— gateway 重启后重连/静默探询会不断给
      // "已散场的房间"堆出空场次(同名同时间). 场次推迟到首条真实音频
      // (_meetingForAppend forceNew)或聊天(appendChat 走 createIfIdleExpired=true)再建。
      if (createIfIdleExpired) {
        if (m.Status === "active") await this.endMeeting(room);
        // #dbg 空壳排查: 最近一场已空闲过宽限 -> 另起新场
        console.log(
          `[dbg-meeting] ${source} liveUntil expired -> new insert id=${m.Id} status=${m.Status}` +
            ` started=${String(m.StartedAt)} liveUntil=${String(m.LiveUntil)} now=${new Date().toISOString()} room=${room}`
        );
        return this._insertMeeting(pool, room);
      }
      // #dbg 空壳排查: 无活动证据 -> 不建场(方案一), 等首条真实音频/聊天再建
      console.log(
        `[dbg-meeting] ${source} liveUntil expired no-create (方案一) id=${m.Id} status=${m.Status}` +
          ` started=${String(m.StartedAt)} liveUntil=${String(m.LiveUntil)} now=${new Date().toISOString()} room=${room}`
      );
      return null;
    } else {
      // #dbg 空壳排查: 库中无该房间任何场次 -> 直接建(首次入会必须建, 否则历史无行可挂)
      console.log(`[dbg-meeting] ${source} no existing meeting -> insert room=${room}`);
      return this._insertMeeting(pool, room);
    }
  }

  async _insertMeeting(pool, room, { adoptShell = true } = {}) {
    // 空壳收编(历史页"一场会议只留一行"的兜底): probe 探询/参会注册建的场次可能永远
    // 没有内容(入会后没转写没聊天就离开), 留下 0 内容行; 下次再用同名房间若直接另建,
    // 一次会议就堆出多行(历史页一排同时间的行, 用户视角=数据错乱)。
    // 该房间"最近一场"若创建时间在收编窗内(默认 2h, 覆盖"入会后过场再开口")且
    // **没有任何内容**(无转写、无聊天、无归属录音), 它就不配单独占一行 —— 直接续活
    // 复用, 新内容落进同一行。参会者行保留(入会事实), Host 保留(claimHost 先到先得
    // 的裁决不因收编重置, 清了反而丢召集人)。有内容的旧场永不收编 —— 跨场隔离不受影响。
    if (adoptShell) {
      const shell = await pool
        .request()
        .input("room", sql.NVarChar, room)
        .input("winSec", sql.Int, Math.max(0, Math.round(MEETING_EMPTY_SHELL_ADOPT_MS / 1000)))
        .query(`
          SELECT TOP 1 m.Id FROM dbo.${this._tbl('Meeting')} m
          WHERE m.RoomName = @room
            AND m.StartedAt > DATEADD(second, -@winSec, SYSUTCDATETIME())
            AND NOT EXISTS (SELECT 1 FROM dbo.${this._tbl('TranscriptSegment')} s WHERE s.MeetingId = m.Id)
            AND NOT EXISTS (SELECT 1 FROM dbo.${this._tbl('MeetingChat')} c WHERE c.MeetingId = m.Id)
          ORDER BY m.StartedAt DESC, m.Id DESC;`);
      if (shell.recordset.length) {
        const shellId = Number(shell.recordset[0].Id);
        // 录音归属也算内容。Recording.MeetingId 列由 egress-ctl 后补, 列不存在时
        // 引用该列是**编译期**错误(整条语句失败), 必须先 COL_LENGTH 探列再查。
        let hasRecording = false;
        const col = await pool
          .request()
          .query(`SELECT COL_LENGTH(N'dbo.${this._tbl('Recording')}', N'MeetingId') AS has;`);
        if (col.recordset[0]?.has) {
          const rec = await pool
            .request()
            .input("mid", sql.BigInt, shellId)
            .query(`SELECT TOP 1 1 AS x FROM dbo.${this._tbl('Recording')} WHERE MeetingId = @mid;`);
          hasRecording = rec.recordset.length > 0;
        }
        if (!hasRecording) {
          await pool
            .request()
            .input("id", sql.BigInt, shellId)
            .query(`UPDATE dbo.${this._tbl('Meeting')} SET Status = N'active', EndedAt = NULL WHERE Id = @id;`);
          console.log(`[dbg-meeting] ADOPT empty shell id=${shellId} room=${room} (无转写/聊天/录音 -> 复用不新建)`);
          return shellId;
        }
      }
    }
    // StartedAt 显式写**本机墙钟**而不是吃建表默认的 SYSUTCDATETIME():
    // 这一列是前端播放轴的零点(buildPlaybackAxis 的 originMs), 而轴上另外两样东西
    // 都在本机时钟口径上 —— 转写的 StartMs/EndMs 是本进程 Date.now() 锚出来的,
    // 录音文件的第 0 秒是 egress worker 在本机落盘的时刻。三者同源后, 宿主机与
    // 数据库服务器即便时钟不一致, 音文也仍然锁在一起(否则 2026-11-02 那种
    // 漂移 10.9s 的现网会把"跟随播放"整体错位, 并把录音开头削掉同样几秒)。
    const ins = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .input("servedBy", sql.NVarChar(64), this.servedBy)
      .input("startedUtc", sql.NVarChar, utcNaive(Date.now()))
      .query(`INSERT INTO dbo.${this._tbl('Meeting')} (RoomName, Status, ServedBy, StartedAt) OUTPUT inserted.Id VALUES (@room, N'active', @servedBy, CAST(@startedUtc AS DATETIME2(3)));`);
    const id = Number(ins.recordset[0].Id);
    // #dbg 空壳排查: 任何新建场次都留一条, 与 _meetingForJoin 的 decision 日志配对定位来源
    console.log(`[dbg-meeting] INSERT meeting id=${id} room=${room} at=${new Date().toISOString()}`);
    return id;
  }

  /** 当前会议 = 该房间最近一场(进行中的, 或刚结束的那场) */
  async _currentMeetingId(pool, room) {
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .query(`
        SELECT TOP 1 Id FROM dbo.${this._tbl('Meeting')}
        WHERE RoomName = @room ORDER BY StartedAt DESC, Id DESC;`);
    return r.recordset.length ? Number(r.recordset[0].Id) : null;
  }

  /** 按 MeetingId 取该场(用于历史会议页查看任意一场, 不局限于"最近一场") */
  async getMeetingById(meetingId) {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("id", sql.BigInt, Number(meetingId))
        .query(`
          SELECT m.Id, m.RoomName, m.Title, m.Host, m.Status, m.StartedAt, m.EndedAt, m.CreatedAt,
                 (SELECT COUNT(*) FROM dbo.${this._tbl('MeetingParticipant')} mp WHERE mp.MeetingId = m.Id) AS ParticipantCount
          FROM dbo.${this._tbl('Meeting')} m WHERE m.Id = @id;`);
      return r.recordset.length ? this._mapMeeting(r.recordset[0]) : null;
    }, null);
  }

  async _ensureParticipant(pool, meetingId, participant, displayName) {
    const r = await pool
      .request()
      .input("meetingId", sql.BigInt, meetingId)
      .input("participant", sql.NVarChar, participant)
      .query(`SELECT Id FROM dbo.${this._tbl('MeetingParticipant')} WHERE MeetingId = @meetingId AND Participant = @participant;`);
    if (r.recordset.length) {
      await pool
        .request()
        .input("id", sql.BigInt, r.recordset[0].Id)
        .input("displayName", sql.NVarChar, displayName ?? null)
        .query(`UPDATE dbo.${this._tbl('MeetingParticipant')} SET DisplayName = ISNULL(@displayName, DisplayName), LeftAt = NULL WHERE Id = @id;`);
      return;
    }
    await pool
      .request()
      .input("meetingId", sql.BigInt, meetingId)
      .input("participant", sql.NVarChar, participant)
      .input("displayName", sql.NVarChar, displayName ?? null)
      .query(`INSERT INTO dbo.${this._tbl('MeetingParticipant')} (MeetingId, Participant, DisplayName) VALUES (@meetingId, @participant, @displayName);`);
  }

  _mapMeeting(row) {
    return {
      id: Number(row.Id),
      roomName: row.RoomName,
      title: row.Title,
      // 召集人。刻意在此统一带出(而非只在 listHistoryRows 里映射): 内存实现靠
      // `{...m}` 天然带 host, SQL 实现若漏掉, DB_ENABLED 一开一关就会让
      // /api/meetings 的 host 字段时有时无 —— 消费方得按配置分情况写, 正是要避免的。
      // 调用方 SELECT 未列出 Host 列时取到 undefined -> 归一成 null(未知, 不是"没有主持人")。
      host: row.Host ?? null,
      status: row.Status,
      startedAt: row.StartedAt,
      endedAt: row.EndedAt,
      createdAt: row.CreatedAt,
      participantCount: row.ParticipantCount != null ? Number(row.ParticipantCount) : undefined,
    };
  }

  _mapSegment(row) {
    return {
      id: Number(row.Id),
      meetingId: Number(row.MeetingId),
      participant: row.Participant,
      speaker: row.Speaker,
      speakerOverridden: !!row.SpeakerOverridden,
      speakerLabel: row.SpeakerLabel ?? null,
      link: row.Link,
      engineSessionId: row.EngineSessionId,
      text: row.Text,
      startMs: Number(row.StartMs),
      endMs: Number(row.EndMs),
      asrModel: row.AsrModel,
      latencyMs: row.LatencyMs != null ? Number(row.LatencyMs) : null,
      spkSimSelf: row.SpkSimSelf != null ? Number(row.SpkSimSelf) : null,
      spkSimOther: row.SpkSimOther != null ? Number(row.SpkSimOther) : null,
      spkSimOtherName: row.SpkSimOtherName,
      createdAt: row.CreatedAt,
    };
  }

  // ---------------- 公开接口 (与 MemoryTranscriptStore 同构) ----------------

  /** 落一条 final 转写段 (partial 不会走到这里) */
  async appendSegment(seg, { forceNew = false } = {}) {
    // meetingId 一并回传: 会中滚动摘要要在每条转写落库后判断"该不该起新一轮",
    // 它需要场次身份。让调用方再查一次 getMeeting(room) 反而会拿错 —— 那个查的是
    // "该房间当前场次", 与本条转写实际落到的场次在换场的一瞬间会不一致。
    // forceNew: REGISTER 无证据未建场(方案一)后, 首条真实音频落库时建场(见 _meetingForAppend)。
    const fallback = { id: -1, meetingId: null, room: seg.room, speaker: seg.participantName ?? seg.participant, speakerOverridden: false };
    return this._run(async (pool) => {
      const meetingId = await this._meetingForAppend(pool, seg.room, { forceNew });
      await this._ensureParticipant(pool, meetingId, seg.participant, seg.participantName);
      const r = await pool
        .request()
        .input("meetingId", sql.BigInt, meetingId)
        .input("participant", sql.NVarChar, seg.participant)
        .input("speaker", sql.NVarChar, seg.participantName ?? seg.participant)
        .input("speakerOverridden", sql.Bit, seg.speakerOverride ? 1 : 0)
        .input("speakerLabel", sql.NVarChar, seg.speakerLabel ?? null)
        .input("link", sql.NVarChar, seg.link ?? "A")
        .input("engineSessionId", sql.NVarChar, seg.engineSessionId ?? null)
        .input("text", sql.NVarChar, String(seg.text ?? ""))
        .input("startMs", sql.BigInt, seg.startMs ?? 0)
        .input("endMs", sql.BigInt, seg.endMs ?? 0)
        .input("asrModel", sql.NVarChar, seg.asrModel ?? null)
        .input("latencyMs", sql.Int, seg.latencyMs ?? null)
        .input("spkSimSelf", sql.Float, seg.spkSim?.self ?? null)
        .input("spkSimOther", sql.Float, seg.spkSim?.other ?? null)
        .input("spkSimOtherName", sql.NVarChar, seg.spkSim?.otherName ?? null)
        .query(`
          INSERT INTO dbo.${this._tbl('TranscriptSegment')}
            (MeetingId, Participant, Speaker, SpeakerOverridden, SpeakerLabel, Link, EngineSessionId,
             Text, StartMs, EndMs, AsrModel, LatencyMs, SpkSimSelf, SpkSimOther, SpkSimOtherName)
          OUTPUT inserted.Id, inserted.CreatedAt
          VALUES
            (@meetingId, @participant, @speaker, @speakerOverridden, @speakerLabel, @link, @engineSessionId,
             @text, @startMs, @endMs, @asrModel, @latencyMs, @spkSimSelf, @spkSimOther, @spkSimOtherName);`);
      const row = r.recordset[0];
      return {
        id: Number(row.Id),
        meetingId,
        createdAt: row.CreatedAt,
        room: seg.room,
        speaker: seg.participantName ?? seg.participant,
        speakerOverridden: !!seg.speakerOverride,
      };
    }, fallback);
  }

  /**
   * 参会者加入(链路A REGISTER); 上一场已结束则开启新的一场
   * @param {object} [opts] { peersAlive?, lastEmptyAt? } —— "会议正在进行中"的直接证据,
   *   透传给 _meetingForJoin(理由见那边注释)。
   * @returns {Promise<number|null>} 归属的场次 Id; null = 无活动证据未建场
   *   (方案一空壳防护), 等首条真实音频(appendSegment forceNew)/聊天再建。
   */
  async markParticipantJoined(room, participant, displayName, opts = {}) {
    return this._run(async (pool) => {
      const meetingId = await this._meetingForJoin(pool, room, {
        ...opts,
        source: "register",
        createIfIdleExpired: false,
      });
      if (meetingId == null) return null;
      await this._ensureParticipant(pool, meetingId, participant, displayName ?? null);
      // 部署归属戳(仅 NULL 时补写): REGISTER 走的正是承载该场音频的这条 WS 连接,
      // 收到它的部署就是音频归属方。收编的空壳/建档先建的行在这里补上归属;
      // 已有归属的不覆盖(后到的注册不许抢走)。
      if (this.servedBy) {
        await pool
          .request()
          .input("id", sql.BigInt, meetingId)
          .input("servedBy", sql.NVarChar(64), this.servedBy)
          .query(`UPDATE dbo.${this._tbl('Meeting')} SET ServedBy = @servedBy WHERE Id = @id AND ServedBy IS NULL;`);
      }
      return meetingId;
    }, null);
  }

  /** 参会者离开(链路A 断开); 只影响当前这一场 */
  async markParticipantLeft(room, participant) {
    return this._run(async (pool) => {
      const meetingId = await this._currentMeetingId(pool, room);
      if (meetingId == null) return;
      await pool
        .request()
        .input("meetingId", sql.BigInt, meetingId)
        .input("participant", sql.NVarChar, participant)
        .query(`
          UPDATE dbo.${this._tbl('MeetingParticipant')} SET LeftAt = SYSUTCDATETIME()
          WHERE MeetingId = @meetingId AND Participant = @participant AND LeftAt IS NULL;`);
    }, undefined);
  }

  /**
   * 出席台账幂等 upsert(供 gateway /meeting/participant-upsert 转调)。
   *
   * 出席口径 = "进了会的人", 不是"开了转写的人": 链路A REGISTER 只在麦克风上行时
   * 发出, 闭麦/不开转写的人在台账里整行缺失(2026-11-11 实发: 5 人入会只记 3 人)。
   * token-service 在 room-state 的 isJoin(带 seed/claimHost, 每个客户端入会必经且已
   * 验签)上转调本方法, 按场次直接落行。幂等由 UNIQUE(MeetingId, Participant) +
   * _ensureParticipant 的 ISNULL 更新承担: 重入只清 LeftAt、DisplayName 只补不降。
   */
  async upsertParticipant(meetingId, participant, displayName) {
    await this._run(async (pool) => {
      await this._ensureParticipant(pool, meetingId, participant, displayName ?? null);
    });
  }

  /**
   * 会议结束(房间内无活跃链路A 连接时); 只结束该房间的场次。
   *
   * EndedAt 与 StartedAt 成对相减就是前端侧栏那个"会议时长", 也是播放轴总长的候选
   * 之一(meetingSpanSec 三来源取最大) —— 两者必须同一把钟, 否则宿主钟与库钟之差会
   * 被算进时长。StartedAt 见 _insertMeeting, 同口径取本机墙钟。
   */
  async endMeeting(room) {
    return this._run(async (pool) => {
      await pool
        .request()
        .input("room", sql.NVarChar, room)
        .input("endedUtc", sql.NVarChar, utcNaive(Date.now()))
        .query(`
          UPDATE dbo.${this._tbl('Meeting')} SET Status = N'ended', EndedAt = CAST(@endedUtc AS DATETIME2(3))
          WHERE RoomName = @room AND Status = N'active';`);
    }, undefined);
  }

  /**
   * 新一轮会议的开轮/续场裁决(供 gateway POST /meeting/new-round 调用) ——
   * 与内存版 startNewMeeting 同构, 语义、理由与返回值契约完全一致(见那边的注释)。
   *
   * probe 分支直接复用 _meetingForJoin: 判据只有一份实现, 不存在"两处判定不一致"的
   * 可能 —— 这正是把裁决权收进 store 的全部意义(token-service 元数据会残留也会丢失,
   * 它单独判新轮要么漏要么误)。
   *
   * @param {object} [opts] { force?, peersAlive?, lastEmptyAt? }
   * @returns {Promise<{meetingId:number, openedNew:boolean}|null>} 库不可用时 null
   */
  async startNewMeeting(room, { force = false, peersAlive = 0, lastEmptyAt = null } = {}) {
    return this._run(async (pool) => {
      if (!force) {
        const before = await this._currentMeetingId(pool, room);
        // 返回"该房间最新一场"(_meetingForJoin 复用或新建的场次, 即 _currentMeetingId):
        // 转写落库用的 _meetingForAppend 也是取"最新一场", 两者口径一致。入会探询建的空
        // 场次可能在链路A REGISTER 时被宽限判"空闲过久"而另开新场 —— 这是 10s 宽限
        // (MEETING_IDLE_GRACE_MS)的既有取舍, 由前端兜底(见 MeetingRoom loadHistory:
        // meetingId 命中空场次时回退用 ?room= 取最新一场)吸收, 后端无需另建场次。
        const meetingId = await this._meetingForJoin(pool, room, { peersAlive, lastEmptyAt, source: "probe" });
        return { meetingId, openedNew: before == null || meetingId !== before };
      }
      await pool
        .request()
        .input("room", sql.NVarChar, room)
        .input("endedUtc", sql.NVarChar, utcNaive(Date.now()))
        .query(`
          UPDATE dbo.${this._tbl('Meeting')} SET Status = N'ended', EndedAt = CAST(@endedUtc AS DATETIME2(3))
          WHERE RoomName = @room AND Status = N'active';`);
      // force 必须真开新行(adoptShell=false): token-service 按 openedNew=true 才清
      // meta.ended/host 并重置 sessionStart —— 收编会让 openedNew=false, meta.ended
      // 残留导致之后每次入会都走 force, 语义坏掉。
      return { meetingId: await this._insertMeeting(pool, room, { adoptShell: false }), openedNew: true };
    }, null);
  }

  /**
   * 启动对账: gateway 进程重启后, 库里残留的 active 场次其连接必然已断
   * (endMeeting 没机会执行), 若不处理, 同名房间再次入会会被"续"到很久以前那一场,
   * 导致本次问答/总结混入往期内容。
   * EndedAt 取"该场次最后一条转写的落库时间"(而非 now): 宽限判断据此判断真实空闲时长
   * —— 会议进行中重启 gateway(最后活动就在刚才)会被续回同一场; 几天前的残留场次则关闭。
   */
  async reconcileOrphanMeetings() {
    return this._run(async (pool) => {
      const r = await pool.request().query(`
        UPDATE m
          SET m.Status = N'ended',
              m.EndedAt = COALESCE(
                (SELECT MAX(s.CreatedAt) FROM dbo.${this._tbl('TranscriptSegment')} s WHERE s.MeetingId = m.Id),
                m.StartedAt)
        FROM dbo.${this._tbl('Meeting')} m
        WHERE m.Status = N'active';
        SELECT @@ROWCOUNT AS Affected;`);
      return Number(r.recordset[0]?.Affected ?? 0);
    }, 0);
  }

  /**
   * 运行期对账候选: active 且"最后活动"(最后一条转写落库时间, 无转写则 StartedAt)
   * 空闲超过 idleSec 的场次 Id/RoomName。
   * 调用方(index.js)必须再排除本进程仍在服务的房间后逐条结束 —— 纯录音不开转写的
   * 长会议没有转写落库, 只看空闲会误杀, 活跃判定只能由持有 WS 的网关进程提供。
   */
  async findStaleActiveMeetings(idleSec) {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("idle", sql.Int, Math.max(60, Math.floor(idleSec)))
        .query(`
          SELECT m.Id, m.RoomName FROM dbo.${this._tbl('Meeting')} m
          WHERE m.Status = N'active'
            AND DATEADD(second, @idle, COALESCE(
                  (SELECT MAX(t) FROM (
                     SELECT s.CreatedAt AS t FROM dbo.${this._tbl('TranscriptSegment')} s WHERE s.MeetingId = m.Id
                     UNION ALL
                     SELECT c.CreatedAt AS t FROM dbo.${this._tbl('MeetingChat')} c WHERE c.MeetingId = m.Id
                  ) a),
                  m.StartedAt)) < SYSUTCDATETIME();`);
      return r.recordset.map((row) => ({ id: Number(row.Id), roomName: row.RoomName }));
    }, []);
  }

  /**
   * 结束指定场次(运行期对账 sweep 用): 收尾"没人正常散会"的那一场。
   *
   * 与 endMeeting 不同: EndedAt 这里取的是**最后活动时间**(该场最后一条转写的落库时刻,
   * 无转写则回落到开始时刻), 而不是收尾动作发生的墙钟 —— 语义要的是"会到什么时候为止"。
   * 因此它与 StartedAt(本机墙钟)不同源, 时长读数里会带进宿主机与库两钟之差(现网校准后
   * 约 0.5s)。这条只是兜底路径上的近似, 刻意不为此把 bigint epoch-ms 换算进 T-SQL。
   */
  async endMeetingById(id) {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("id", sql.BigInt, Number(id))
        .query(`
          UPDATE m SET m.Status = N'ended',
                       m.EndedAt = COALESCE(
                         (SELECT MAX(s.CreatedAt) FROM dbo.${this._tbl('TranscriptSegment')} s WHERE s.MeetingId = m.Id),
                         m.StartedAt)
          FROM dbo.${this._tbl('Meeting')} m
          WHERE m.Id = @id AND m.Status = N'active';
          SELECT @@ROWCOUNT AS Affected;`);
      return Number(r.recordset[0]?.Affected ?? 0) > 0;
    }, false);
  }

  /** 当前会议(该房间最近一场); 同名房间历史多场时只取最新的一场 */
  async getMeeting(room) {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("room", sql.NVarChar, room)
        .query(`
          SELECT TOP 1 m.Id, m.RoomName, m.Title, m.Host, m.Status, m.StartedAt, m.EndedAt, m.CreatedAt,
                 (SELECT COUNT(*) FROM dbo.${this._tbl('MeetingParticipant')} mp WHERE mp.MeetingId = m.Id) AS ParticipantCount
          FROM dbo.${this._tbl('Meeting')} m WHERE m.RoomName = @room
          ORDER BY m.StartedAt DESC, m.Id DESC;`);
      return r.recordset.length ? this._mapMeeting(r.recordset[0]) : null;
    }, null);
  }

  /**
   * 查询某一场会议的转写, 按 EndMs 升序。
   * 必须按 MeetingId 过滤: 同名房间会被复用(每场一行 Meeting), 只按 RoomName 查
   * 会把历次会议内容全部带出来 -> 问答/总结混入往期内容。
   * @param {string} room
   * @param {{ limit?: number, meetingId?: number }} [opts]
   *   meetingId 指定场次(历史会议页查看任意一场); 不传则取该房间"最近一场"。
   *   limit = 取**最近** N 条(先按 EndMs 倒序取 N, 再回正为升序), 与内存实现的
   *   `slice(-limit)` 同口径。原先 SQL 版写成 `ORDER BY EndMs ASC OFFSET 0 FETCH N`
   *   = 最早 N 条, 与内存实现**语义相反**: 长会议一旦用上 limit, 问答看到的是开头
   *   而不是刚说的话(症状是"问它刚才决定了什么, 它答开场寒暄")。单测只断言条数,
   *   恰好掩盖了这个差异。
   *   limit 一律参数化: 拼进 SQL 时 limit=NaN 会写出 `FETCH NEXT NaN` 这种语法错误,
   *   而 _run 把异常吞成"返回空数组" —— 与"这场会真的没有转写"完全无法区分。
   */
  async getSegments(room, { limit, meetingId } = {}) {
    return this._run(async (pool) => {
      const mid = meetingId != null ? Number(meetingId) : await this._currentMeetingId(pool, room);
      if (mid == null) return [];
      const lim = typeof limit === "number" && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : null;
      if (lim == null) {
        const r = await pool
          .request()
          .input("meetingId", sql.BigInt, mid)
          .query(`
            SELECT s.* FROM dbo.${this._tbl('TranscriptSegment')} s
            WHERE s.MeetingId = @meetingId
            ORDER BY s.EndMs ASC;`);
        return r.recordset.map((row) => this._mapSegment(row));
      }
      const r = await pool
        .request()
        .input("meetingId", sql.BigInt, mid)
        .input("limit", sql.Int, lim)
        .query(`
          SELECT * FROM (
            SELECT TOP (@limit) s.* FROM dbo.${this._tbl('TranscriptSegment')} s
            WHERE s.MeetingId = @meetingId
            ORDER BY s.EndMs DESC
          ) t ORDER BY t.EndMs ASC;`);
      return r.recordset.map((row) => this._mapSegment(row));
    }, []);
  }

  /**
   * 会议场次列表(倒序)。
   * @param {{ limit?: number }} [opts] 上限保护: 历史页首屏用, 场次随时间无限增长。
   * 口径说明: Title 为预留列(Phase 4 AI 纪要前无人工填题入口, 恒 NULL, 前端回退房间名);
   * 时长 = EndedAt - StartedAt(前端计算, 不落 DurationMs 列);
   * ParticipantCount 统计曾加入过的人数(含中途离开, 来自 MeetingParticipant)。
   */
  async listMeetings({ limit = 200 } = {}) {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("limit", sql.Int, Math.max(1, Math.floor(limit)))
        .query(`
        SELECT TOP (@limit) m.Id, m.RoomName, m.Title, m.Host, m.Status, m.StartedAt, m.EndedAt, m.CreatedAt,
               (SELECT COUNT(*) FROM dbo.${this._tbl('TranscriptSegment')} s WHERE s.MeetingId = m.Id) AS SegmentCount,
               (SELECT COUNT(*) FROM dbo.${this._tbl('MeetingQa')} q WHERE q.MeetingId = m.Id) AS QaCount,
               (SELECT COUNT(*) FROM dbo.${this._tbl('MeetingChat')} c WHERE c.MeetingId = m.Id) AS ChatCount,
               (SELECT COUNT(*) FROM dbo.${this._tbl('MeetingParticipant')} mp WHERE mp.MeetingId = m.Id) AS ParticipantCount
        FROM dbo.${this._tbl('Meeting')} m
        ORDER BY m.StartedAt DESC;`);
      return r.recordset.map((row) => ({
        ...this._mapMeeting(row),
        segmentCount: Number(row.SegmentCount),
        // 与内存实现同构都带 qaCount: 两个实现在字段上不一致, 消费方就得按 DB_ENABLED 分情况写
        qaCount: Number(row.QaCount),
        chatCount: Number(row.ChatCount),
      }));
    }, []);
  }

  /**
   * 历史会议页的混排行集(会议场次 + "仅录音"房间), 服务端排序 + 分页。
   *
   * 为什么由本 store 出这个查询: 历史表一行可能是场次(Meeting)也可能是"只录制没开
   * 转写"的房间(Recording 里没有对应场次)。两类行来自两张表, 只有在同一个库里用一条
   * 语句 UNION 起来, 排序和 OFFSET 才有意义 —— 两边各自分页时页边界对不上。
   *
   * 孤儿判定也在这里(SQL 侧), 不再由前端拿全量 meetings 去比对:
   *   前端只持有当页 10 行, 若靠它判定, 不在当页的会议其录音会被全部误判成孤儿。
   * 口径与旧的 groupRecordingsByMeeting 一致:
   *   MeetingId 命中某场次, 或 MeetingId 为 NULL 且同房间有场次时间窗罩住(前后各容差
   *   60s; EndedAt 缺失时放宽 24h), 都不中才算孤儿。
   *
   * @param {{page?: number, pageSize?: number, from?: number|null, to?: number|null, q?: string|null}} opts
   *   from/to: 本地日边界的毫秒时间戳; q: 房间名/标题模糊词(调用方负责加 %)
   * @returns {Promise<{total: number, rows: Array}>}
   */
  async listHistoryRows({ page = 1, pageSize = 10, from = null, to = null, q = null, viewer = null, viewerEmployeeId = null } = {}) {
    return this._run(async (pool) => {
      const size = Math.min(200, Math.max(1, Math.floor(pageSize)));
      const off = Math.max(0, (Math.floor(page) || 1) - 1) * size;
      const req = pool
        .request()
        .input("off", sql.Int, off)
        .input("size", sql.Int, size)
        .input("from", sql.DateTime2, from == null ? null : new Date(from))
        .input("to", sql.DateTime2, to == null ? null : new Date(to))
        .input("q", sql.NVarChar, q)
        // IsHost 用的 personMatch 依赖这两个参数; 它自己也说了"缺绑 = SQL 报错而非静默放宽"。
        // 调用方没给身份时两者为 NULL, personMatch 整体 UNKNOWN -> CASE 走 ELSE 0, 即
        // "谁都不是主持人"、一行都不给删除框。这正是要的方向: 身份缺席时宁可不画按钮。
        .input("viewer", sql.NVarChar(128), clip(viewer, 128))
        .input("viewerEmployeeId", sql.NVarChar(64), clip(viewerEmployeeId, 64));
      const rs = (await req.query(buildListHistorySql(this.pfx))).recordsets;
      const [totalRs, rowRs, recRs] = [rs[0], rs[1], rs[2]];

      // 当页录音按行归组: 一次查询带回, 历史页无需再拉全量 /api/recordings
      const recs = new Map();
      for (const r of recRs) {
        const k = String(r.RowKey);
        if (!recs.has(k)) recs.set(k, []);
        recs.get(k).push({
          id: Number(r.Id),
          roomName: r.RoomName,
          meetingId: r.MeetingId != null ? Number(r.MeetingId) : null,
          status: r.Status,
          filePath: r.FilePath,
          fileSize: r.FileSize != null ? Number(r.FileSize) : null,
          durationMs: r.DurationMs != null ? Number(r.DurationMs) : null,
          title: r.Title,
          error: r.Error,
          // 逐场音文校准(egress-ctl finalize 时互相关实测, 见 skewCalibrate.js);
          // 前端 recWindowMs/buildPlaybackAxis 按它平移录音窗口, 缺列/NULL 回落未校准
          skewMs: r.SkewMs != null ? Number(r.SkewMs) : null,
          skewRatePpm: r.SkewRatePpm != null ? Number(r.SkewRatePpm) : null,
          // 录制发起人: 历史页据此只显示本人发起的录音(旧数据 NULL 时保留展示)
          operator: r.RecOperator ?? null,
          startedAt: r.RecStartedAt,
          endedAt: r.RecEndedAt,
        });
      }

      const rows = rowRs.map((row) => {
        const key = String(row.RowKey);
        const list = recs.get(key) ?? [];
        return {
          key,
          kind: row.Kind,
          meetingId: row.MeetingId != null ? Number(row.MeetingId) : null,
          roomName: row.RoomName,
          title: row.Title,
          host: row.Host ?? null,
          // 服务端算好的"这一行是我主持的"(见 buildListHistorySql 的 IsHost);
          // 历史页据此决定要不要画多选删除框, 与 /api/meetings/delete 的闸门同源。
          isHost: !!row.IsHost,
          status: row.Status,
          startedAt: row.StartedAt,
          endedAt: row.EndedAt,
          segmentCount: Number(row.SegmentCount),
          qaCount: row.QaCount != null ? Number(row.QaCount) : null,
          chatCount: row.ChatCount != null ? Number(row.ChatCount) : null,
          participantCount: row.ParticipantCount != null ? Number(row.ParticipantCount) : null,
          recCount: list.length,
          recordings: list,
        };
      });
      return { total: Number(totalRs[0]?.Total ?? 0), rows };
    }, { total: 0, rows: [] });
  }

  /**
   * 记录一场会议的召集人(主持人)。由 token-service 在 claimHost **首次**成功时调用;
   * WHERE Host IS NULL 在 SQL 层保证幂等且不可覆盖 —— 后续成员入会、主持人刷新重连
   * 再发 claimHost 都不会改动本字段(先到先得的裁决结果以第一次为准)。
   * @param {string} [hostEmployeeId] 主持人工号(门户验签身份才带; claimHost 只有自报姓名时传空)。
   *   一并受 "WHERE Host IS NULL" 的先到先得约束 —— 与 Host 同名同值写入, 不会出现
   *   "名字是 A 工号是 B" 的错配。空值不覆盖已有工号(ISNULL 保旧)。
   * @returns {Promise<boolean>} 本次是否真正写入(false = 已有记录 / 参数无效 / 库不可用)
   */
  async setMeetingHost(meetingId, host, hostEmployeeId) {
    const mid = Number(meetingId);
    const h = String(host ?? "").trim().slice(0, 128);
    if (!Number.isFinite(mid) || mid <= 0 || !h) return false;
    const emp = String(hostEmployeeId ?? "").trim().slice(0, 64) || null;
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("meetingId", sql.BigInt, mid)
        .input("host", sql.NVarChar(128), h)
        .input("emp", sql.NVarChar(64), emp)
        // Host IS NULL 是"第一次裁决"的闸门; 若第一次没带工号(claimHost)、第二次补上(建档验签),
        // 用 HostEmployeeId IS NULL 让工号也能被后到的权威值填上, 但绝不改已定的 Host 人名。
        .query(`
          UPDATE dbo.${this._tbl('Meeting')}
             SET Host = @host, HostEmployeeId = @emp
           WHERE Id = @meetingId AND Host IS NULL;
          -- 已定主持人但缺工号时, 只补工号、不动人名(先到先得的人名裁决不可翻)
          UPDATE dbo.${this._tbl('Meeting')}
             SET HostEmployeeId = @emp
           WHERE Id = @meetingId AND Host = @host AND HostEmployeeId IS NULL AND @emp IS NOT NULL;`);
      return (r.rowsAffected[0] ?? 0) > 0 || (r.rowsAffected[1] ?? 0) > 0;
    }, false);
  }

  /**
   * 房间主持人权威(跨场次): 该房间**最新一条已记录主持人**的 Meeting 行的 Host。
   *
   * 为什么不能直接取"最新一场"的 Host: 开轮(probe/force)即建新行, 新行在有人
   * claimHost 之前 Host 恒为 NULL —— 只看最新一场会把"台账里明明有主"的房间判成
   * 无主, 冒认防护就失效了。所以这里跳过 NULL 行往前找。消费者是 token-service
   * 的 /api/room-state(经 /meeting/new-round 响应带回): 台账里记录过主持人而
   * 声明者不是他, 就拒绝其 claimHost 并把权威值修回房间元数据 —— 主持人身份
   * 从此落在持久台账上, 不再依赖随房间销毁而丢失的易失元数据。
   *
   * @returns {Promise<{host:string, hostEmployeeId:string|null}|null>} null = 该房间从未记录过主持人
   */
  async getRoomHost(room) {
    const key = clip(room, 128);
    if (!key) return null;
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("room", sql.NVarChar(128), key)
        .query(`
          SELECT TOP (1) Host, HostEmployeeId
          FROM dbo.${this._tbl('Meeting')}
          WHERE RoomName = @room AND Host IS NOT NULL
          ORDER BY Id DESC;`);
      const row = r.recordset[0];
      return row
        ? { host: String(row.Host), hostEmployeeId: row.HostEmployeeId ?? null }
        : null;
    }, null);
  }

  /**
   * 删除一场或多场会议(历史页批量删除) —— 级联清掉该场次名下全部数据。
   *
   * 删除顺序有讲究: 各子表都有 FK REFERENCES Meeting(Id), 必须先删子表再删主表,
   * 否则 FK 冲突直接报错。Recording 由 egress-ctl 维护(无 FK 到 Meeting, 只有 MeetingId
   * 列做归属), 本服务只删自己名下的表; 录音行 + MinIO 文件由调用方(token-service)转
   * egress-ctl 处理 —— 故这里先把受影响录音的 id 原样返回, 供调用方接力。
   *
   * 级联清单(按 FK 依赖): MeetingParticipant / TranscriptSegment / MeetingDecision /
   * MeetingTodo / MeetingQa / MeetingChat / MeetingRollingSummary, 最后删 Meeting 行。
   *
   * 整个级联在一个事务内: 原先是 5 次以上独立往返、无事务, 中途任一张表被别的会话
   * 长锁阻塞到 requestTimeout 就会留下"子数据删了一半、主行还在"的中间态 —— 而重试
   * 时 notFound/recordingIds 的返回值会变, 调用方(token-service 拿 recordingIds 去
   * egress-ctl 删 MinIO)可能漏删或删两遍。删除是不可逆操作, 更不能半途而废。
   * 读查询(录音 id / 存在性)一并放进事务, 保证"报给调用方的 recordingIds"与"实际删掉
   * 的场次"是同一个快照 —— 否则并发下会报出属于另一场会议的录音 id。
   *
   * @returns {Promise<{ok:boolean, deleted:number, recordingIds:number[], notFound:number[], forbidden:number[]}|null>}
   *   recordingIds: 这些场次名下的录音 id(供 egress-ctl 删 MinIO 文件);
   *   notFound: 库里不存在的场次 id; forbidden: 存在但**删除人无权删**的场次 id(一行没删)。
   *   库不可用时返回 null。
   *
   * **该场主持人或管理员能删** —— 主持归属复用与 vis / role=host 同一条 personMatch 片段
   * (工号两边都有就按工号, 任一边缺席回落姓名), 不在这里另写一套"姓名相等就算主持人";
   * 管理员(opts.isAdmin, 由 token-service 从验签身份推导)绕开归属直接放行 —— 产品口径
   * (2026-10-20): 全库删除权汇聚到总管一处。
   * 判定必须写在 SQL 里、并与删除落在**同一个事务**: 先查一遍再删一遍会留出竞态窗口,
   * 而这条语句删的是不可恢复的物理行。删除人由 token-service 从验签身份传来 ——
   * 本服务不自己认身份, 但也绝不因为"没给身份"就退化成全删: 两个参数都缺时 personMatch
   * 整体为 UNKNOWN, CASE 落 ELSE 0, 于是匿名调用删不掉任何东西(fail-closed)。
   *
   * @param {number[]} meetingIds
   * @param {{viewer?: string, employeeId?: string, isAdmin?: boolean}} [opts] 可信删除人
   */
  async deleteMeetings(meetingIds, opts = {}) {
    const ids = (Array.isArray(meetingIds) ? meetingIds : [])
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!ids.length) return { ok: true, deleted: 0, recordingIds: [], notFound: [], forbidden: [] };
    const viewer = String(opts.viewer ?? "").trim().slice(0, 128) || null;
    const employeeId = String(opts.employeeId ?? "").trim().slice(0, 64) || null;
    // 超级管理员(登录号 admin, 由 token-service 验签推导)不依赖主持人归属 —— 产品口径
    // (2026-10-20): 全库的删除与审批汇聚到总管一处。普通调用方必须继续走 personMatch。
    const isAdmin = opts.isAdmin === true;
    return this._run(async (pool) => {
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        // 1) 存在性 + 主持人归属。@hv/@hve 两个都缺时 personMatch 整体为 UNKNOWN,
        //    CASE 落到 ELSE 0 —— 也就是"匿名调用删不掉任何东西", 这正是我们要的默认。
        //    isAdmin=1 时无条件放行(管理员删除是审计里点名的能力, 不是旁路漏洞)。
        const exists = new Set();
        const owned = new Set();
        const er = await new sql.Request(tx)
          .input("hv", sql.NVarChar(128), viewer)
          .input("hve", sql.NVarChar(64), employeeId)
          .input("isAdmin", sql.Bit, isAdmin ? 1 : 0)
          .query(`
            SELECT m.Id, CASE WHEN @isAdmin = 1 OR ${personMatch("m.Host", "m.HostEmployeeId", "@hv", "@hve")} THEN 1 ELSE 0 END AS Mine
              FROM dbo.${this._tbl('Meeting')} m WHERE m.Id IN (${ids.join(",")});`);
        for (const r of er.recordset) {
          exists.add(Number(r.Id));
          if (Number(r.Mine) === 1) owned.add(Number(r.Id));
        }
        const allow = ids.filter((n) => owned.has(n));
        const notFound = ids.filter((n) => !exists.has(n));
        const forbidden = ids.filter((n) => exists.has(n) && !owned.has(n));
        if (!allow.length) {
          await tx.commit(); // 什么都没改, commit 只为干净收尾
          return { ok: true, deleted: 0, recordingIds: [], notFound, forbidden };
        }
        const inList = allow.join(",");
        // 2) 受影响录音 id(供 egress-ctl 删 MinIO 文件)。表可能不存在(egress-ctl 未初始化),
        //    此时 Recording 查询编译期会失败 —— 用 OBJECT_ID 保护, 没有录音表就当 0 条。
        const recIds = [];
        const recTableExists = await new sql.Request(tx)
          .query(`SELECT CASE WHEN OBJECT_ID(N'dbo.${this._tbl('Recording')}', N'U') IS NULL THEN 0 ELSE 1 END AS X;`);
        if (recTableExists.recordset[0]?.X === 1) {
          const qr = await new sql.Request(tx)
            .query(`
              SELECT Id FROM dbo.${this._tbl('Recording')}
              WHERE MeetingId IN (${inList}) AND MeetingId IS NOT NULL;`);
          for (const r of qr.recordset) recIds.push(Number(r.Id));
        }
        // 3) 级联删除: 先子表后主表(依赖 FK 顺序)。IN 列表已由 ids 过滤成纯数字, 无注入面。
        for (const tbl of ["MeetingParticipant", "TranscriptSegment", "MeetingDecision", "MeetingTodo", "MeetingQa", "MeetingChat", "MeetingRollingSummary"]) {
          await new sql.Request(tx)
            .query(`DELETE FROM dbo.${this._tbl(tbl)} WHERE MeetingId IN (${inList});`);
        }
        // 3b) 平台侧子表(会议纪要管理平台): Minute 挂在 Meeting 上, 另外五张挂在 Minute 上。
        // 必须**先删孙、再删子、最后删主** —— 漏掉任何一张, FK 会让整个事务回滚, 症状是
        // "历史页删不掉已经归档过的那几场", 而报错只有一句"与 FK_AG_Minute 发生冲突",
        // 看不出是级联清单少了一行。(这组表是后加的, 上面的清单写得比它早。)
        const minuteIdsSql = `SELECT Id FROM dbo.${this._tbl('Minute')} WHERE MeetingId IN (${inList})`;
        for (const tbl of ["AccessGrant", "AccessRequest", "Attachment", "MinuteAttendee", "MinuteRevision"]) {
          await new sql.Request(tx)
            .query(`DELETE FROM dbo.${this._tbl(tbl)} WHERE MinuteId IN (${minuteIdsSql});`);
        }
        await new sql.Request(tx)
          .query(`DELETE FROM dbo.${this._tbl('Minute')} WHERE MeetingId IN (${inList});`);
        const dr = await new sql.Request(tx)
          .query(`DELETE FROM dbo.${this._tbl('Meeting')} OUTPUT deleted.Id WHERE Id IN (${inList});`);
        await tx.commit();
        const deleted = dr.recordset.length;
        return { ok: true, deleted, recordingIds: recIds, notFound, forbidden };
      } catch (e) {
        await tx.rollback().catch(() => {});
        throw e;
      }
    }, null);
  }

  /**
   * 写入某一场的 AI 纪要(决策/待办/标题) —— Phase 4。
   *
   * 覆盖式重写: 先按 MeetingId 删旧再插新, 同一场重复生成不会产生重复行。
   * 注意这会把 MeetingTodo.Status 一并重置为 open(表默认值), 人工维护过的流转状态
   * 会被清掉 —— 调用方(前端"重新生成纪要")应提示确认。
   *
   * 语义: 传入对应字段才动该字段; decisions/todos 传空数组 = 明确清空, 不传 = 不动。
   * title 只在当前为 NULL 时写入(人工改过的标题不被 AI 覆盖)。
   *
   * @param {number} meetingId
   * @param {{ title?: string, decisions?: Array, todos?: Array }} payload
   * @returns {Promise<{ok:boolean, meetingId:number, titleUpdated:boolean,
   *                    decisions:number, todos:number}>}
   */
  async saveMeetingAi(meetingId, payload = {}) {
    const mid = Number(meetingId);
    const decisions = payload.decisions != null ? normAiItems(payload.decisions) : null;
    const todos = payload.todos != null ? normAiItems(payload.todos, { withStatus: true }) : null;
    const title = typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim().slice(0, 256)
      : null;
    const empty = { ok: false, meetingId: mid, titleUpdated: false, decisions: 0, todos: 0 };

    return this._run(async (pool) => {
      // 场次必须存在: 两张子表都有 FK, 且不存在时写入只会留下孤儿错误日志
      const exists = await pool
        .request()
        .input("id", sql.BigInt, mid)
        .query(`SELECT 1 AS x FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
      if (!exists.recordset.length) return { ...empty, error: `meeting ${mid} not found` };

      let titleUpdated = false;
      if (title) {
        const r = await pool
          .request()
          .input("id", sql.BigInt, mid)
          .input("title", sql.NVarChar, title)
          .query(`
            UPDATE dbo.${this._tbl('Meeting')} SET Title = @title WHERE Id = @id AND Title IS NULL;
            SELECT @@ROWCOUNT AS Affected;`);
        titleUpdated = Number(r.recordset[0]?.Affected ?? 0) > 0;
      }

      // 整场纪要在一个事务内替换: 中途失败(如某条文本超长被驱动拒绝)不能留下
      // "旧的已删、新的只写了一半"的状态
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        let decisionCount = 0;
        if (decisions) {
          await new sql.Request(tx)
            .input("id", sql.BigInt, mid)
            .query(`DELETE FROM dbo.${this._tbl('MeetingDecision')} WHERE MeetingId = @id;`);
          for (const d of decisions) {
            await new sql.Request(tx)
              .input("id", sql.BigInt, mid)
              .input("text", sql.NVarChar, d.text)
              .input("owner", sql.NVarChar, d.owner)
              .input("src", sql.BigInt, d.sourceStartMs)
              .query(`
                INSERT INTO dbo.${this._tbl('MeetingDecision')} (MeetingId, Text, Owner, SourceStartMs)
                VALUES (@id, @text, @owner, @src);`);
            decisionCount++;
          }
        }
        let todoCount = 0;
        if (todos) {
          await new sql.Request(tx)
            .input("id", sql.BigInt, mid)
            .query(`DELETE FROM dbo.${this._tbl('MeetingTodo')} WHERE MeetingId = @id;`);
          for (const t of todos) {
            await new sql.Request(tx)
              .input("id", sql.BigInt, mid)
              .input("text", sql.NVarChar, t.text)
              .input("owner", sql.NVarChar, t.owner)
              .input("status", sql.NVarChar, t.status)
              .input("src", sql.BigInt, t.sourceStartMs)
              .query(`
                INSERT INTO dbo.${this._tbl('MeetingTodo')} (MeetingId, Text, Owner, Status, SourceStartMs)
                VALUES (@id, @text, @owner, @status, @src);`);
            todoCount++;
          }
        }
        await tx.commit();
        return { ok: true, meetingId: mid, titleUpdated, decisions: decisionCount, todos: todoCount };
      } catch (e) {
        await tx.rollback().catch(() => {});
        throw e;
      }
    }, empty);
  }

  /**
   * 追加纪要项(决议/待办) —— 与 MemoryTranscriptStore.appendMeetingAi 同构。
   *
   * 为什么不能复用上面的 saveMeetingAi: 它是覆盖式重写(先 DELETE 再 INSERT), 服务的是
   * "用户点重新生成"这种一次性全量动作; 而滚动摘要是每隔 ROLLING_SUMMARY_EVERY_MIN
   * 一轮的**重复抽取**, 两者相撞的后果是用户刚勾掉的待办 Status 被清回 open —— 每二十分钟清一次。
   *
   * 三条约束: 只新增、按 TextKey 去重、绝不 UPDATE/DELETE 已有行。人工编辑因此天然安全,
   * 不需要任何"保留人工修改"的特殊分支 —— 这里根本没有会碰到已有行的代码路径。
   *
   * 去重放在 SQL 侧(NOT EXISTS)而不是先查回内存比对: 并发场景下(会议结束时最后一次
   * 抽取与用户手动的"重新生成"撞上)先查后写有 TOCTOU, 而 NOT EXISTS 在语句内完成判定。
   * 本批内部的重复由 JS 侧的 Set 先收敛一遍, 否则同批两行都会通过 NOT EXISTS。
   *
   * @returns {Promise<{ok, meetingId, decisionsAdded, decisionsSkipped, todosAdded, todosSkipped}>}
   */
  async appendMeetingAi(meetingId, payload = {}) {
    const mid = Number(meetingId);
    const empty = {
      ok: false, meetingId: mid,
      decisionsAdded: 0, decisionsSkipped: 0, todosAdded: 0, todosSkipped: 0,
    };

    return this._run(async (pool) => {
      const exists = await pool.request().input("id", sql.BigInt, mid)
        .query(`SELECT 1 AS x FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
      if (!exists.recordset.length) return { ...empty, error: `meeting ${mid} not found` };

      // 一轮追加在一个事务内: 半途失败会留下"决议进了一半"的中间态, 而调用方无从得知
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        const write = async (items, withStatus) => {
          if (items == null) return { added: 0, skipped: 0 };
          const rows = normAiItems(items, { withStatus });
          const seen = new Set();
          let added = 0, skipped = 0;
          for (const it of rows) {
            const key = normAiKey(it.text) || null;
            // 键为空(规范化后什么都不剩)的条目不参与去重: 宁可多一条也无法判定重复
            if (key && seen.has(key)) { skipped++; continue; }
            const r = await new sql.Request(tx)
              .input("id", sql.BigInt, mid)
              .input("text", sql.NVarChar, it.text)
              .input("owner", sql.NVarChar, it.owner)
              .input("src", sql.BigInt, it.sourceStartMs)
              .input("key", sql.NVarChar(200), key)
              .input("status", sql.NVarChar(16), withStatus ? it.status : "open")
              .query(withStatus ? `
                INSERT INTO dbo.${this._tbl('MeetingTodo')} (MeetingId, Text, Owner, Status, SourceStartMs, TextKey)
                SELECT @id, @text, @owner, @status, @src, @key
                WHERE @key IS NULL
                   OR NOT EXISTS (SELECT 1 FROM dbo.${this._tbl('MeetingTodo')}
                                  WHERE MeetingId = @id AND TextKey = @key);
                SELECT @@ROWCOUNT AS Affected;` : `
                INSERT INTO dbo.${this._tbl('MeetingDecision')} (MeetingId, Text, Owner, SourceStartMs, TextKey)
                SELECT @id, @text, @owner, @src, @key
                WHERE @key IS NULL
                   OR NOT EXISTS (SELECT 1 FROM dbo.${this._tbl('MeetingDecision')}
                                  WHERE MeetingId = @id AND TextKey = @key);
                SELECT @@ROWCOUNT AS Affected;`);
            if (Number(r.recordset[0]?.Affected ?? 0) > 0) { added++; if (key) seen.add(key); }
            else skipped++;
          }
          return { added, skipped };
        };
        const d = await write(payload.decisions, false);
        const t = await write(payload.todos, true);
        await tx.commit();
        return {
          ok: true, meetingId: mid,
          decisionsAdded: d.added, decisionsSkipped: d.skipped,
          todosAdded: t.added, todosSkipped: t.skipped,
        };
      } catch (e) {
        await tx.rollback().catch(() => {});
        throw e;
      }
    }, empty);
  }

  /**
   * 某场在 afterSegId **之后**的转写(链路A, 按 Id 升序), 上限 limit 条。
   * 滚动摘要用它取"上一轮摘要之后新增的原文"。
   *
   * 为什么按 Id 而不是 EndMs 划区间: EndMs 是墙上时间戳, 多人并发说话会重复、乱序,
   * 用它划界要么漏摘要么重摘同一条; Id 单调且唯一, 划出来的区间正好无缝衔接。
   *
   * 刻意不提供 StartMs 下界: 摘要是连续推进的, 给取数加时间下界会把旧内容永久跳过。
   */
  async listSegmentsAfter(meetingId, afterSegId = 0, limit = 2000, speaker = "") {
    const sp = typeof speaker === "string" ? speaker.trim() : "";
    return this._run(async (pool) => {
      const r = await pool.request()
        .input("id", sql.BigInt, Number(meetingId))
        .input("after", sql.BigInt, Number(afterSegId) || 0)
        .input("lim", sql.Int, Math.max(1, Math.min(5000, Math.trunc(limit) || 2000)))
        .input("spk", sql.NVarChar, sp || null)
        .query(`
          SELECT TOP (@lim) Id, Speaker, SpeakerLabel, Participant, Text, StartMs, EndMs
          FROM dbo.${this._tbl('TranscriptSegment')}
          WHERE MeetingId = @id AND Link = N'A' AND Id > @after
            AND ${SPEAKER_MATCH_SQL}
          ORDER BY Id;`);
      return r.recordset.map((x) => ({
        id: Number(x.Id),
        speaker: x.Speaker ?? x.Participant ?? "",
        speakerLabel: x.SpeakerLabel ?? null,
        text: x.Text ?? "",
        startMs: Number(x.StartMs) || 0,
        endMs: Number(x.EndMs) || 0,
      }));
    }, []);
  }

  /**
   * 某场在 afterSegId **之后**的**最近** limit 条转写(链路A, 返回时按 Id 升序)。
   * 问答上下文用它取"摘要还没覆盖到的尾巴": 摘要是 20 分钟一轮, 尾巴必然不足一轮,
   * 但一场两小时、摘要失败过几轮的会议, 未覆盖部分可能有上千条 —— 那时不能整段拉回。
   *
   * 与 listSegmentsAfter 的区别不是"方向反一下"这种写法差异, 而是**取哪一端**:
   * 那个要的是区间起点往后(抽取必须从头按序看), 这个要的是末尾(问答只看最近原文)。
   * 用 listSegmentsAfter 取 limit 条再截尾, 会把中间那段白读回来。
   *
   * @param {string} [speaker] 只取该"发言人"的条目 —— 注意口径是**采集端一路**(同一台设备旁
   *   别人的话也算在内), 传入完整声纹簇标签时才是"这一路的第 N 个簇"; 见 SPEAKER_MATCH_SQL。
   *   「观点总结 · Alice」用它把窗口预算
   *   全花在 Alice 的发言上 —— 否则先按全场取满 400 条再在前端过滤, Alice 说的不到
   *   一成时, 真正进上下文的只有最后几十句她自己的话, 而覆盖范围仍然按全场算, 数字是假的。
   *
   * 问答的"最近 N 分钟"时长窗口**不在这里筛**, 由调用方(/qa-context)在返回结果上筛: 那条
   * SQL 已经是"按 Id 倒序取最近 limit 条", 窗口是它的子集, 先截断再筛与先筛再截断取到同一批;
   * 而窗口的锚点(本场末条时间)恰好就在这批里, 就地就能算出来, 不必为它单加一次 MAX(StartMs)
   * 查询。段长会变、条数不能当时间用这一点, 见 /qa-context 的 tailSec 注释。
   */
  async listRecentSegmentsAfter(meetingId, afterSegId = 0, limit = 400, speaker = "") {
    const sp = typeof speaker === "string" ? speaker.trim() : "";
    return this._run(async (pool) => {
      const r = await pool.request()
        .input("id", sql.BigInt, Number(meetingId))
        .input("after", sql.BigInt, Number(afterSegId) || 0)
        .input("lim", sql.Int, Math.max(1, Math.min(2000, Math.trunc(limit) || 400)))
        .input("spk", sql.NVarChar, sp || null)
        .query(`
          SELECT TOP (@lim) Id, Speaker, SpeakerLabel, Participant, Text, StartMs, EndMs
          FROM dbo.${this._tbl('TranscriptSegment')}
          WHERE MeetingId = @id AND Link = N'A' AND Id > @after
            AND ${SPEAKER_MATCH_SQL}
          ORDER BY Id DESC;`);
      return r.recordset
        .map((x) => ({
          id: Number(x.Id),
          speaker: x.Speaker ?? x.Participant ?? "",
          speakerLabel: x.SpeakerLabel ?? null,
          text: x.Text ?? "",
          startMs: Number(x.StartMs) || 0,
          endMs: Number(x.EndMs) || 0,
        }))
        .reverse();
    }, []);
  }

  /**
   * 某场在 afterSegId **之后**还有多少条转写(链路A), 可按发言人过滤。
   * 滚动摘要用它判断"距上次摘要又攒了多少条"; 问答用它给「观点总结」算分母。
   *
   * 为什么不能拿 TranscriptionSegment.Id 的差值算: Id 是跨会议共享的 IDENTITY,
   * 一个房间开新场时 Id 会跳过别的会议的号段, 差值会远大于本场真实条数 —— 那样
   * 会在会议刚开始就误触发摘要。必须实数计数。
   */
  async countSegmentsAfter(meetingId, afterSegId = 0, speaker = "") {
    const sp = typeof speaker === "string" ? speaker.trim() : "";
    return this._run(async (pool) => {
      const r = await pool.request()
        .input("id", sql.BigInt, Number(meetingId))
        .input("after", sql.BigInt, Number(afterSegId) || 0)
        .input("spk", sql.NVarChar, sp || null)
        .query(`
          SELECT COUNT(*) AS Cnt FROM dbo.${this._tbl('TranscriptSegment')}
          WHERE MeetingId = @id AND Link = N'A' AND Id > @after
            AND ${SPEAKER_MATCH_SQL};`);
      return Number(r.recordset[0]?.Cnt ?? 0);
    }, 0);
  }

  /**
   * 已结束、但滚动摘要还欠着一批转写的场次(补偿扫描用)。
   *
   * 为什么需要它: maybeFire 只挂在"新转写落库"这个动作上, 会一散落库就停了 —— 最后那轮
   * 摘要要是失败(LLM 抖、网关 429、进程正好重启), 再没人回头看第二眼, 游标就永远停在那儿,
   * 而问答只会**安静地**退化成"只看最近 400 条"。这里给那条死路补一个周期性入口。
   *
   * 判据不新增任何状态: 游标本来就是 MeetingRollingSummary 的 MAX(ToSegId)(见上面
   * appendRollingSummary 的注释), 欠账 = "游标之后的链路A 条数", 一条 SELECT 算得出 ——
   * 于是也就不存在"补偿队列与游标不一致"这种新故障面。
   *
   * 四条护栏都是在省钱: withinDays 只碰最近几天的会(没有它, 进程一启动就为库里几百场
   * 陈年会议挨个打 LLM, 与启动对账刻意不触发摘要同一立场); minLag 让"只差几条尾巴"的会
   * 不值得一次调用; olderThanSec 把刚散会的让给 flushMeeting; Status=ended 是与实时
   * maybeFire 的**分界线** —— 两条路径按它划界, 永远不会抢同一场、也就不会插出重叠轮次。
   *
   * @returns {Promise<Array<{meetingId:number,room:string,coveredToSegId:number,pending:number}>|null>}
   *   按欠账从多到少排(欠得最狠的那场也是问答失忆最严重的那场); 库不可用时回 null
   */
  async listMeetingsPendingSummary({ limit = 10, olderThanSec = 300, minLag = 50, withinDays = 7 } = {}) {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("limit", sql.Int, Math.min(100, Math.max(1, Math.trunc(Number(limit) || 10))))
        .input("olderSec", sql.Int, Math.max(0, Math.trunc(Number(olderThanSec) || 0)))
        .input("minLag", sql.Int, Math.max(1, Math.trunc(Number(minLag) || 50)))
        .input("withinDays", sql.Int, Math.max(1, Math.trunc(Number(withinDays) || 7)))
        .query(`
          SELECT TOP (@limit) m.Id AS MeetingId, m.RoomName,
                 ISNULL(c.CoveredTo, 0) AS CoveredTo, COUNT(s.Id) AS Pending
            FROM dbo.${this._tbl('Meeting')} m
            LEFT JOIN (SELECT MeetingId, MAX(ToSegId) AS CoveredTo
                         FROM dbo.${this._tbl('MeetingRollingSummary')}
                        GROUP BY MeetingId) c ON c.MeetingId = m.Id
            LEFT JOIN dbo.${this._tbl('TranscriptSegment')} s
                   ON s.MeetingId = m.Id AND s.Link = N'A' AND s.Id > ISNULL(c.CoveredTo, 0)
           WHERE m.Status = N'ended'
             AND m.EndedAt IS NOT NULL
             AND m.EndedAt <  DATEADD(second, -@olderSec, SYSUTCDATETIME())
             AND m.EndedAt >  DATEADD(day,    -@withinDays, SYSUTCDATETIME())
           GROUP BY m.Id, m.RoomName, ISNULL(c.CoveredTo, 0)
          HAVING COUNT(s.Id) >= @minLag
           ORDER BY COUNT(s.Id) DESC;`);
      return r.recordset.map((x) => ({
        meetingId: Number(x.MeetingId),
        room: String(x.RoomName ?? ""),
        coveredToSegId: Number(x.CoveredTo),
        pending: Number(x.Pending),
      }));
    }, null);
  }

  /**
   * 某场最早一条转写(链路A)的墙上时间; 无转写返回 null。
   * 问答的"覆盖范围"要写"本次答案自何时起", 而滚动摘要恒从第 0 条起连续推进,
   * 所以摘要覆盖区间的左端点 == 全场首条时间。有这个数就不必给摘要表另存时间列。
   */
  async firstSegmentMs(meetingId) {
    return this._run(async (pool) => {
      const r = await pool.request()
        .input("id", sql.BigInt, Number(meetingId))
        .query(`
          SELECT MIN(StartMs) AS FirstMs FROM dbo.${this._tbl('TranscriptSegment')}
          WHERE MeetingId = @id AND Link = N'A';`);
      const v = r.recordset[0]?.FirstMs;
      return v == null ? null : Number(v);
    }, null);
  }

  /**
   * 落一轮会中滚动摘要 —— 与 MemoryTranscriptStore.appendRollingSummary 同构。
   * 游标即本表内容(取 MAX(ToSegId)), 因此不需要额外状态列, 也就不会出现
   * "游标说摘到 500 条、摘要内容却只覆盖到 480 条"这种自相矛盾。
   */
  async appendRollingSummary(e = {}) {
    const mid = Number(e.meetingId);
    const bad = { ok: false, id: -1 };
    if (!Number.isFinite(mid) || mid <= 0) return { ...bad, error: "meetingId is required" };
    const summary = typeof e.summary === "string" ? e.summary.trim() : "";
    if (!summary) return { ...bad, error: "summary is required" };
    const toSegId = Number(e.toSegId);
    if (!Number.isFinite(toSegId)) return { ...bad, error: "toSegId is required" };

    return this._run(async (pool) => {
      const exists = await pool.request().input("id", sql.BigInt, mid)
        .query(`SELECT 1 AS x FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
      if (!exists.recordset.length) return { ...bad, error: `meeting ${mid} not found` };

      const r = await pool.request()
        .input("id", sql.BigInt, mid)
        .input("from", sql.BigInt, Number.isFinite(Number(e.fromSegId)) ? Math.trunc(Number(e.fromSegId)) : 0)
        .input("to", sql.BigInt, Math.trunc(toSegId))
        .input("cnt", sql.Int, Math.max(0, Math.trunc(Number(e.segCount) || 0)))
        .input("summary", sql.NVarChar, summary)
        .query(`
          INSERT INTO dbo.${this._tbl('MeetingRollingSummary')} (MeetingId, FromSegId, ToSegId, SegCount, Summary)
          OUTPUT inserted.Id, inserted.CreatedAt
          VALUES (@id, @from, @to, @cnt, @summary);`);
      const row = r.recordset[0];
      return { ok: true, id: Number(row.Id), meetingId: mid, createdAt: row.CreatedAt };
    }, bad);
  }

  /**
   * 某一场的滚动摘要(按 ToSegId 升序) + 已摘要进度。
   * coveredToSegId 取 MAX 而非"最后一条": 两轮抽取同时在飞时, 插入顺序不等于区间顺序。
   * @returns {Promise<{meetingId,roomName,coveredToSegId,items}|null>} 场次不存在返回 null
   */
  async getRollingSummary(meetingId) {
    const mid = Number(meetingId);
    return this._run(async (pool) => {
      const m = await pool.request().input("id", sql.BigInt, mid)
        .query(`SELECT Id, RoomName FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
      if (!m.recordset.length) return null;
      const r = await pool.request().input("id", sql.BigInt, mid).query(`
        SELECT Id, FromSegId, ToSegId, SegCount, Summary, CreatedAt
        FROM dbo.${this._tbl('MeetingRollingSummary')} WHERE MeetingId = @id ORDER BY ToSegId;`);
      const items = r.recordset.map((x) => ({
        id: Number(x.Id),
        fromSegId: Number(x.FromSegId),
        toSegId: Number(x.ToSegId),
        segCount: Number(x.SegCount),
        summary: x.Summary,
        createdAt: x.CreatedAt,
      }));
      return {
        meetingId: mid,
        roomName: m.recordset[0].RoomName,
        coveredToSegId: items.reduce((mx, x) => Math.max(mx, x.toSegId), 0),
        items,
      };
    }, null);
  }

  /**
   * 人工维护单条纪要: 勾选完成/恢复(仅 todos)或删除。
   *
   * 为什么需要显式的两条窄口而不是放开 saveMeetingAi: 滚动摘要是周期性写入, 任何
   * "整表重写"的入口都会与它互相覆盖(见 appendMeetingAi 注释)。把人工编辑收窄成
   * "改一条的状态"和"删一条", 两边就永远不会撞到同一批行上。
   *
   * @param {'decisions'|'todos'} kind
   * @param {'status'|'delete'} op
   * @returns {Promise<{ok:boolean, affected:number}>} affected=0 表示该条不属于这一场
   *   (或已被删) —— 前端据此提示刷新, 而不是假装成功。
   */
  async updateMeetingAiItem(meetingId, kind, itemId, op, status) {
    const mid = Number(meetingId);
    const bad = { ok: false, affected: 0 };
    const table = kind === "todos" ? "MeetingTodo" : kind === "decisions" ? "MeetingDecision" : null;
    if (!table) return { ...bad, error: "kind must be decisions or todos" };
    if (op !== "status" && op !== "delete") return { ...bad, error: "op must be status or delete" };
    // 待办状态只允许两个值: 库里 Status 是 NVARCHAR(16) 而非 CHECK 约束, 放开写法
    // 会让界面按 status==='done' 判勾选时出现"既不是 open 也不是 done"的死条目。
    if (op === "status") {
      if (kind !== "todos") return { ...bad, error: "only todos have a status" };
      if (status !== "open" && status !== "done") return { ...bad, error: "status must be open or done" };
    }
    const id = Number(itemId);
    if (!Number.isFinite(id) || id <= 0) return { ...bad, error: "itemId is required" };

    return this._run(async (pool) => {
      const r = op === "delete"
        ? await pool.request().input("id", sql.BigInt, id).input("mid", sql.BigInt, mid)
          .query(`DELETE FROM dbo.${this._tbl(table)} WHERE Id = @id AND MeetingId = @mid; SELECT @@ROWCOUNT AS Affected;`)
        : await pool.request().input("id", sql.BigInt, id).input("mid", sql.BigInt, mid)
          .input("st", sql.NVarChar(16), status)
          .query(`UPDATE dbo.${this._tbl('MeetingTodo')} SET Status = @st WHERE Id = @id AND MeetingId = @mid; SELECT @@ROWCOUNT AS Affected;`);
      return { ok: true, affected: Number(r.recordset[0]?.Affected ?? 0) };
    }, bad);
  }

  /**
   * 读取某一场的 AI 纪要(决策/待办 + 标题)。
   * @returns {Promise<{meetingId:number, title:string|null, decisions:Array, todos:Array}|null>}
   *   场次不存在返回 null(与 getMeetingById 一致); DB 不可用返回 null。
   */
  async getMeetingAi(meetingId) {
    const mid = Number(meetingId);
    return this._run(async (pool) => {
      const m = await pool
        .request()
        .input("id", sql.BigInt, mid)
        .query(`SELECT Id, RoomName, Title FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
      if (!m.recordset.length) return null;
      const [ds, ts] = await Promise.all([
        pool.request().input("id", sql.BigInt, mid).query(`
          SELECT Id, Text, Owner, SourceStartMs, CreatedAt
          FROM dbo.${this._tbl('MeetingDecision')} WHERE MeetingId = @id ORDER BY Id;`),
        pool.request().input("id", sql.BigInt, mid).query(`
          SELECT Id, Text, Owner, Status, SourceStartMs, CreatedAt
          FROM dbo.${this._tbl('MeetingTodo')} WHERE MeetingId = @id ORDER BY Id;`),
      ]);
      return {
        meetingId: mid,
        roomName: m.recordset[0].RoomName,
        title: m.recordset[0].Title ?? null,
        decisions: ds.recordset.map((r) => ({
          id: Number(r.Id),
          text: r.Text,
          owner: r.Owner ?? null,
          sourceStartMs: r.SourceStartMs != null ? Number(r.SourceStartMs) : null,
          createdAt: r.CreatedAt,
        })),
        todos: ts.recordset.map((r) => ({
          id: Number(r.Id),
          text: r.Text,
          owner: r.Owner ?? null,
          status: r.Status,
          sourceStartMs: r.SourceStartMs != null ? Number(r.SourceStartMs) : null,
          createdAt: r.CreatedAt,
        })),
      };
    }, null);
  }

  /**
   * 落一轮问答(问题 + LLM 答案)。返回契约与 saveMeetingAi 一致: 用 { ok, error }
   * 表达结果而不是 reject —— 问答留档是旁路, 调用方(token-service)据此打日志,
   * 绝不能因为留档失败而让一个已经生成的答案回不到用户手上。
   *
   * 场次定位: 显式给了 meetingId 就用它(校验存在), 否则取该房间最近一场。
   * 刻意**不**复用 _meetingForAppend —— 它会在没有场次时新建一行 Meeting,
   * 而"有人提了个问"不足以证明开过一场会议, 凭空造出的场次会污染历史页;
   * 况且没有场次也就没处可挂(FK 要求), 直接报错更诚实。
   */
  async appendQa(e = {}) {
    const room = e.room ? String(e.room).slice(0, 128) : null;
    const question = typeof e.question === "string" ? e.question.trim() : "";
    const answer = typeof e.answer === "string" ? e.answer : "";
    const bad = { ok: false, id: -1 };
    if (!question || !answer) return { ...bad, error: "question and answer are required" };

    return this._run(async (pool) => {
      let meetingId = Number.isFinite(Number(e.meetingId)) && Number(e.meetingId) > 0
        ? Number(e.meetingId)
        : null;
      if (meetingId != null) {
        const hit = await pool
          .request()
          .input("id", sql.BigInt, meetingId)
          .query(`SELECT 1 AS x FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
        if (!hit.recordset.length) return { ...bad, error: `meeting ${meetingId} not found` };
      } else {
        if (!room) return { ...bad, error: "room or meetingId is required" };
        meetingId = await this._currentMeetingId(pool, room);
        if (meetingId == null) return { ...bad, error: `no meeting row for room ${room}` };
      }

      const r = await pool
        .request()
        .input("meetingId", sql.BigInt, meetingId)
        .input("actor", sql.NVarChar(128), e.actor ? String(e.actor).slice(0, 128) : null)
        .input("actorKnown", sql.Bit, e.actorKnown ? 1 : 0)
        // Question 列宽 1024: 超长交给驱动会抛"字符串将被截断"而让整次写入失败,
        // 不如自己截 —— 留档少几个字, 胜过这条问答完全没留下。
        .input("question", sql.NVarChar(1024), question.slice(0, 1024))
        .input("answer", sql.NVarChar, answer)
        .input("speakerFilter", sql.NVarChar(128), e.speakerFilter ? String(e.speakerFilter).slice(0, 128) : null)
        .input("contextSegs", sql.Int, Math.max(0, Math.trunc(Number(e.contextSegs) || 0)))
        // 覆盖范围两列(见建表注释): 没传就是 NULL(未记录), 展示层按"不知道"处理
        .input("totalSegs", sql.Int,
          Number.isFinite(Number(e.totalSegs)) ? Math.max(0, Math.trunc(Number(e.totalSegs))) : null)
        .input("coveredFromMs", sql.BigInt,
          Number.isFinite(Number(e.coveredFromMs)) ? Math.trunc(Number(e.coveredFromMs)) : null)
        .query(`
          INSERT INTO dbo.${this._tbl('MeetingQa')}
            (MeetingId, Actor, ActorKnown, Question, Answer, SpeakerFilter, ContextSegs,
             TotalSegs, CoveredFromMs)
          OUTPUT inserted.Id, inserted.CreatedAt
          VALUES
            (@meetingId, @actor, @actorKnown, @question, @answer, @speakerFilter, @contextSegs,
             @totalSegs, @coveredFromMs);`);
      const row = r.recordset[0];
      return { ok: true, id: Number(row.Id), meetingId, createdAt: row.CreatedAt };
    }, bad);
  }

  /**
   * 某一场的问答记录, 按发生顺序返回。
   *
   * 可见性(2026-10-15 起收紧, 与工作台「我的问答留档」同一口径):
   *   - 传 opts.viewer(由 token-service 从验签身份转来, 浏览器不可伪造): 只返回本人
   *     提问的行(Actor 按姓名精确匹配, 与 qaHistory 同款 —— 该表没有工号列);
   *     **匿名提问的行谁都不返回**(Actor 为空串, 匹配不上任何人)。
   *   - 不传 viewer: 返回全场 —— 仅限服务端内部消费(如 AI 提问的上下文注入要知道
   *     "这场会已经问过什么", 按人过滤会让模型误接已被同事问过的问题)。
   *     因此浏览器可达的路由必须带 actor, 见 token-service /api/qa-history。
   * @returns {Promise<{meetingId:number, roomName:string, items:Array}|null>}
   *   场次不存在返回 null(与 getMeetingAi 一致); DB 不可用返回 null。
   */
  async listQa(meetingId, opts = {}) {
    const mid = Number(meetingId);
    const viewer = String(opts.viewer ?? "").trim();
    return this._run(async (pool) => {
      const m = await pool
        .request()
        .input("id", sql.BigInt, mid)
        .query(`SELECT Id, RoomName FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
      if (!m.recordset.length) return null;
      // 只按姓名精确匹配(与工作台 qaHistory 同一口径): MeetingQa 没有工号列(提问落库时
      // 只存了验签名字), 不能套 personMatch —— 引用不存在的列会整条 SQL 报错。
      const qs = await pool
        .request()
        .input("id", sql.BigInt, mid)
        .input("qv", sql.NVarChar(128), viewer || null)
        .query(`
          SELECT q.Id, q.Actor, q.ActorKnown, q.Question, q.Answer, q.SpeakerFilter,
                 q.ContextSegs, q.TotalSegs, q.CoveredFromMs, q.CreatedAt
          FROM dbo.${this._tbl('MeetingQa')} q
          WHERE q.MeetingId = @id
            ${viewer ? "AND q.Actor = @qv" : ""}
          ORDER BY q.Id;`);
      return {
        meetingId: mid,
        roomName: m.recordset[0].RoomName,
        items: qs.recordset.map((r) => ({
          id: Number(r.Id),
          actor: r.Actor ?? null,
          actorKnown: !!r.ActorKnown,
          question: r.Question,
          answer: r.Answer,
          speakerFilter: r.SpeakerFilter ?? null,
          contextSegs: Number(r.ContextSegs) || 0,
          // 覆盖范围: 老行为 NULL, 原样透出(不折算成 0 —— 0 意味着"覆盖 0 条",
          // 而 NULL 意味着"当时没记", 两者对读记录的人是完全不同的信息)
          totalSegs: r.TotalSegs != null ? Number(r.TotalSegs) : null,
          coveredFromMs: r.CoveredFromMs != null ? Number(r.CoveredFromMs) : null,
          createdAt: r.CreatedAt,
        })),
      };
    }, null);
  }

  /**
   * 某个房间**全部场次**的问答(与 MemoryTranscriptStore.listQaByRoom 同构)。
   * 同名房间每开一场是一行新 Meeting, 抽屉的「问答」只看当场, 而"这个房间最近问过
   * 什么"要 JOIN 回 Meeting 按 RoomName 聚合。按时间升序, 上限 500 条(给"更早的
   * 还在后面"留预期, 与 HISTORY_MAX 同一套截断语义)。
   * 房间从未开过 → items 空数组(不是 null: "没问过"是正常答案, 库挂了才走 _run 的 null)。
   */
  async listQaByRoom(room, opts = {}) {
    // 与 listQa 同一可见性口径: 带 viewer → 只返回本人(防 ?room= 绕过 meetingId 的按人过滤)
    const viewer = String(opts.viewer ?? "").trim();
    return this._run(async (pool) => {
      const qs = await pool
        .request()
        .input("room", sql.NVarChar(128), String(room))
        .input("qv", sql.NVarChar(128), viewer || null)
        .query(`
          SELECT TOP (500)
                 q.Id, q.MeetingId, m.StartedAt AS MeetingStartedAt,
                 q.Actor, q.ActorKnown, q.Question, q.Answer, q.SpeakerFilter,
                 q.ContextSegs, q.TotalSegs, q.CoveredFromMs, q.CreatedAt
          FROM dbo.${this._tbl('MeetingQa')} q
          JOIN dbo.${this._tbl('Meeting')} m ON m.Id = q.MeetingId
          WHERE m.RoomName = @room
            ${viewer ? "AND q.Actor = @qv" : ""}
          ORDER BY q.CreatedAt DESC;`);
      // SQL 侧取最近的 500 条(DESC), 返回前翻回升序与 listQa 的"按发生顺序"一致
      const items = qs.recordset.map((r) => ({
        id: Number(r.Id),
        meetingId: Number(r.MeetingId),
        meetingStartedAt: r.MeetingStartedAt,
        actor: r.Actor ?? null,
        actorKnown: !!r.ActorKnown,
        question: r.Question,
        answer: r.Answer,
        speakerFilter: r.SpeakerFilter ?? null,
        contextSegs: Number(r.ContextSegs) || 0,
        totalSegs: r.TotalSegs != null ? Number(r.TotalSegs) : null,
        coveredFromMs: r.CoveredFromMs != null ? Number(r.CoveredFromMs) : null,
        createdAt: r.CreatedAt,
      })).reverse();
      return { roomName: String(room), items };
    }, null);
  }

  /**
   * 落一条聊天消息(会议聊天留档)。返回契约与 appendQa 一致: { ok, error } 而不是
   * reject —— 落库是旁路, 绝不能因为存档失败影响会中聊天本身。
   *
   * 场次定位与 appendQa 刻意不同: 聊天**自动建场次**(走 _meetingForJoin, 与参会者
   * 加入同一口径 —— 宽限内复用最近一场, 否则新开一场)。理由: AI 转写默认关闭,
   * 若沿用"没有场次就报错", 绝大多数会议将永远存不下聊天; 而"有人在房间里发消息"
   * 本身就足以证明一场会议正在进行。
   * @param {object} [joinOpts] { peersAlive?, lastEmptyAt? } 透传给 _meetingForJoin
   *   (理由见内存版同名方法)。
   */
  async appendChat(e = {}, joinOpts = {}) {
    const room = e.room ? String(e.room).slice(0, 128) : null;
    const text = typeof e.text === "string" ? e.text.trim() : "";
    const bad = { ok: false, id: -1 };
    if (!room || !text) return { ...bad, error: "room and text are required" };

    return this._run(async (pool) => {
      const meetingId = await this._meetingForJoin(pool, room, joinOpts);
      const r = await pool
        .request()
        .input("meetingId", sql.BigInt, meetingId)
        .input("actor", sql.NVarChar(128), e.actor ? String(e.actor).slice(0, 128) : null)
        .input("actorKnown", sql.Bit, e.actorKnown ? 1 : 0)
        // 与 Text 列宽一致: 超长交给驱动会抛"字符串将被截断"而让整次写入失败
        .input("text", sql.NVarChar(2000), text.slice(0, 2000))
        .query(`
          INSERT INTO dbo.${this._tbl('MeetingChat')} (MeetingId, Actor, ActorKnown, Text)
          OUTPUT inserted.Id, inserted.CreatedAt
          VALUES (@meetingId, @actor, @actorKnown, @text);`);
      const row = r.recordset[0];
      return { ok: true, id: Number(row.Id), meetingId, createdAt: row.CreatedAt };
    }, bad);
  }

  /**
   * 某一场的聊天消息(历史会议页回看), 按发生顺序返回。
   * @returns {Promise<{meetingId:number, roomName:string, items:Array}|null>}
   *   场次不存在返回 null(与 listQa 一致); DB 不可用返回 null。
   */
  async listChat(meetingId) {
    const mid = Number(meetingId);
    return this._run(async (pool) => {
      const m = await pool
        .request()
        .input("id", sql.BigInt, mid)
        .query(`SELECT Id, RoomName FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
      if (!m.recordset.length) return null;
      const cs = await pool
        .request()
        .input("id", sql.BigInt, mid)
        .query(`
          SELECT Id, Actor, ActorKnown, Text, CreatedAt
          FROM dbo.${this._tbl('MeetingChat')} WHERE MeetingId = @id ORDER BY Id;`);
      return {
        meetingId: mid,
        roomName: m.recordset[0].RoomName,
        items: cs.recordset.map((r) => ({
          id: Number(r.Id),
          actor: r.Actor ?? null,
          actorKnown: !!r.ActorKnown,
          text: r.Text,
          createdAt: r.CreatedAt,
        })),
      };
    }, null);
  }

  /**
   * 写一条审计日志。返回是否真正落库 —— 调用方(token-service)据此决定是否退回本地
   * 日志留痕。审计是旁路: 写失败绝不能反过来影响业务请求, 故仍走 _run 的永不 reject。
   * 截断长度与 DDL 列宽一致; 超长若交给驱动会直接抛"字符串将被截断"。
   */
  async saveAudit(e = {}) {
    return this._run(async (pool) => {
      await pool
        .request()
        .input("actor", sql.NVarChar(128), e.actor ?? null)
        .input("actorKnown", sql.Bit, e.actorKnown ? 1 : 0)
        .input("action", sql.NVarChar(48), String(e.action ?? "unknown").slice(0, 48))
        .input("room", sql.NVarChar(128), e.room ? String(e.room).slice(0, 128) : null)
        .input("target", sql.NVarChar(128), e.target ? String(e.target).slice(0, 128) : null)
        .input("detail", sql.NVarChar(1024), e.detail ? String(e.detail).slice(0, 1024) : null)
        .input("result", sql.NVarChar(16), String(e.result ?? "ok").slice(0, 16))
        .input("ip", sql.NVarChar(64), e.ip ? String(e.ip).slice(0, 64) : null)
        .input("ua", sql.NVarChar(256), e.userAgent ? String(e.userAgent).slice(0, 256) : null)
        .query(`INSERT INTO dbo.${this._tbl('AuditLog')}
                  (Actor, ActorKnown, Action, RoomName, Target, Detail, Result, Ip, UserAgent)
                VALUES (@actor, @actorKnown, @action, @room, @target, @detail, @result, @ip, @ua);`);
      return true;
    }, false);
  }

  /**
   * 审计日志分页查询(历史页/审计页用)。筛选与计数全在 SQL 侧, 与 listHistoryRows 同一口径:
   * 前端只持有当页若干行, 靠它做筛选会把"命中行落在别的页"漏掉。
   *
   * @param {{page?:number,pageSize?:number,action?:string|null,actor?:string|null,
   *          room?:string|null,from?:number|null,to?:number|null,knownOnly?:boolean}} [opts]
   *   from/to: epoch 毫秒(按 UTC 存, DATETIME2 直接比较); knownOnly: 只看身份经 join token 验签的记录
   * @returns {Promise<{total:number,rows:Array}>}
   */
  async listAuditLogs({
    page = 1, pageSize = 50, action = null, actor = null,
    room = null, from = null, to = null, knownOnly = false,
  } = {}) {
    return this._run(async (pool) => {
      const size = Math.min(200, Math.max(1, Math.floor(pageSize) || 50));
      const off = Math.max(0, (Math.floor(page) || 1) - 1) * size;
      const like = (v) => (v ? `%${String(v).replace(/[%_[\]^]/g, (c) => `[${c}]`)}%` : null);
      const req = pool
        .request()
        .input("off", sql.Int, off)
        .input("size", sql.Int, size)
        .input("action", sql.NVarChar(48), action ? String(action).slice(0, 48) : null)
        .input("actor", sql.NVarChar(128), actor ? String(actor).slice(0, 128) : null)
        .input("room", sql.NVarChar(128), room ? String(room).slice(0, 128) : null)
        .input("actorLike", sql.NVarChar(136), like(actor))
        .input("from", sql.DateTime2, from == null ? null : new Date(from))
        .input("to", sql.DateTime2, to == null ? null : new Date(to))
        .input("knownOnly", sql.Bit, knownOnly ? 1 : 0);
      // 两条 SELECT 同批提交: 共享同一份 WHERE, 不会出现"计数与当页口径不一致"。
      const rs = (await req.query(`
        SELECT COUNT(*) AS Total
          FROM dbo.${this._tbl('AuditLog')} a
          WHERE (@action    IS NULL OR a.Action = @action)
            AND (@room      IS NULL OR a.RoomName = @room)
            AND (@actor     IS NULL OR a.Actor LIKE @actorLike)
            AND (@from      IS NULL OR a.CreatedAt >= @from)
            AND (@to        IS NULL OR a.CreatedAt <= @to)
            AND (@knownOnly = 0     OR a.ActorKnown = 1);

        SELECT a.Id, a.Actor, a.ActorKnown, a.Action, a.RoomName, a.Target,
               a.Detail, a.Result, a.Ip, a.UserAgent, a.CreatedAt
          FROM dbo.${this._tbl('AuditLog')} a
          WHERE (@action    IS NULL OR a.Action = @action)
            AND (@room      IS NULL OR a.RoomName = @room)
            AND (@actor     IS NULL OR a.Actor LIKE @actorLike)
            AND (@from      IS NULL OR a.CreatedAt >= @from)
            AND (@to        IS NULL OR a.CreatedAt <= @to)
            AND (@knownOnly = 0     OR a.ActorKnown = 1)
          ORDER BY a.CreatedAt DESC, a.Id DESC
          OFFSET @off ROWS FETCH NEXT @size ROWS ONLY;`)).recordsets;
      const total = Number(rs[0]?.[0]?.Total ?? 0);
      const rows = (rs[1] ?? []).map((r) => ({
        id: Number(r.Id),
        actor: r.Actor,
        actorKnown: !!r.ActorKnown,
        action: r.Action,
        room: r.RoomName,
        target: r.Target,
        detail: r.Detail,
        result: r.Result,
        ip: r.Ip,
        userAgent: r.UserAgent,
        createdAt: r.CreatedAt,
      }));
      return { total, rows };
    }, { total: -1, rows: [], error: "db unavailable" });
  }

  /**
   * 保留策略: 删除 cutoff 之前的审计行。
   *
   * 为什么必须有: 审计表只写不删, 一年后它就是库里最大的表, 而里面 99% 是再没人看的
   * 流水。更糟的是审计内容含操作者身份与 IP —— 无保留期限本身就是一项合规问题。
   *
   * 分批 DELETE TOP 而不是一条 DELETE WHERE: 一次删掉百万行会撑大事务日志并长时间持锁,
   * 而这张表正在被业务请求写入(saveAudit), 锁住它等于拖慢用户的删除/录制操作。
   * 上限 200 轮 => 单轮最多约 100 万行, 再多留给下一轮(6h 后再见), 避免一次清理
   * 把进程钉死在这里。
   *
   * 返回值语义: 用**清理前后 COUNT 的差分**测删除量, 而不是累加 @@ROWCOUNT。
   * 差分还顺带排除了并发写入的干扰 —— @@ROWCOUNT 会把清理期间新写入的行数也算进来,
   * 而调用方拿这个数去喂 Prometheus counter, 虚高的计数比没有计数更糟。
   *
   * @param {number} days 保留天数(<=0 视为禁用, 不删)
   * @param {number} [batchSize] 每批行数
   * @returns {Promise<{deleted:number, remaining:number}|null>} 库不可用时 null
   */
  async purgeAuditOlderThan(days, batchSize = 5000) {
    if (!(Number(days) > 0)) return { deleted: 0, remaining: 0 };
    const cutoff = new Date(Date.now() - Number(days) * 86400_000);
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("cutoff", sql.DateTime2, cutoff)
        .input("batch", sql.Int, Math.max(100, Math.floor(batchSize)))
        .query(`
          SET NOCOUNT ON;
          DECLARE @before bigint = (SELECT COUNT_BIG(*) FROM dbo.${this._tbl('AuditLog')});
          DECLARE @n int = 1, @rounds int = 0;
          WHILE @n > 0 AND @rounds < 200 BEGIN
            DELETE TOP (@batch) FROM dbo.${this._tbl('AuditLog')} WITH (ROWLOCK)
              WHERE CreatedAt < @cutoff;
            SET @n = @@ROWCOUNT;
            SET @rounds = @rounds + 1;
          END
          -- 不用 GREATEST(): 那是 SQL Server 2022+ 才有的函数, 本仓库要跑 Azure SQL Edge
          -- 与更老的 SQL Server; CASE 全版本可用。夹 0 是因为清理期间若有并发写入,
          -- 差分可能为负, 而它会被喂给单调递增的 Prometheus counter。
          SELECT CASE WHEN @before >= (SELECT COUNT_BIG(*) FROM dbo.${this._tbl('AuditLog')})
                      THEN @before - (SELECT COUNT_BIG(*) FROM dbo.${this._tbl('AuditLog')}) ELSE 0 END AS Deleted,
                 (SELECT COUNT_BIG(*) FROM dbo.${this._tbl('AuditLog')}) AS Remaining;`);
      const row = r.recordset?.[0];
      return { deleted: Number(row?.Deleted ?? 0), remaining: Number(row?.Remaining ?? 0) };
    }, null);
  }

  // =========================================================================
  // 「会议纪要管理平台」: 建档 / 检索 / 授权 / 附件 / 统计
  // -------------------------------------------------------------------------
  // 平台的业务维度全挂在 Minute / MinuteAttendee / AccessRequest / AccessGrant /
  // Attachment / MinuteQa 等新表上(见 buildDDL 末尾的平台表段), Meeting 及其 10 张
  // 子表一律不动。与实时字幕链路共用同一个连接池与同一套"公开方法永不 reject"纪律:
  // 平台查询再慢再挂也不能拖累转写落库那条链路, 所以每个方法都由 _run 兜住,
  // 返回 null 表示"查不了", 由 HTTP 层翻成 503(而不是 200 + 空集 —— 那是假象)。
  // 参数级失败(缺参/找不到那一篇)则返回 { error, httpStatus }, 让 HTTP 层能如实
  // 区分 400/403/404/409 与 503, 而不是把所有失败压成一种。
  // =========================================================================

  /**
   * 发一个业务编号(建档时一次性, 之后永不回收/重排)。格式见 MINUTE_CODE_ROOT_FALLBACK 注释:
   * <公司根段>-<会议日期YYYYMMDD>-<随机8位hex>。
   *
   * 日期取**会议开始时间**而不是服务器当天: 周一早上补录上周五的会, 按"今天"取号会让档案号
   * 与会议时间对不上 —— 档案号是可能印在公文上的东西, 事后没法改。同时在 SQL 侧换算成北京
   * 时间(CONVERT 前 +480 分钟): StartedAt 存的是 UTC, 不做这步的话 0~8 点开的晚会记成前一天。
   *
   * 随机段替代了旧的 CodeSeq 月度序号台账: hex8 的日号段空间(42 亿)下, 建档前先查重
   * (UQ_Minute_Code 兜底)已足够; 序号台账反而有"改期会议串号"的口径问题。
   * @returns {Promise<string>} 形如 SL-20261015-874d95e1; 取不到时抛错(由 _run 兜成 null)
   */
  async _newMinuteCode(pool, meetingId, companyKey) {
    const meta = await pool
      .request()
      .input("mid", sql.BigInt, meetingId)
      .input("ck", sql.NVarChar(32), clip(companyKey, 32) || null)
      .input("fallback", sql.NVarChar(8), MINUTE_CODE_ROOT_FALLBACK)
      .query(`
        SELECT CONVERT(CHAR(8), DATEADD(MINUTE, 480, m.StartedAt), 112) AS DayKey,
               -- 归属集团组织取的是**建档入参**(CompanyKey 挂在 Minute 上, 取号时纪要还不存在)。
               -- 空串/查无此公司 => JOIN 无行, 与 NULL 同等回落 SL, 不该堵死建档入口。
               -- 大写 + 截 8 是列宽: 同一公司别配出 sl/SL 两段号。
               UPPER(ISNULL(NULLIF(LTRIM(RTRIM(c.CodeRoot)), N''), @fallback)) AS Root
        FROM dbo.${this._tbl('Meeting')} m
        LEFT JOIN dbo.${this._tbl('Company')} c ON c.CompanyKey = @ck
        WHERE m.Id = @mid;`);
    const row = meta.recordset[0];
    if (!row?.DayKey) throw new Error(`取号失败: 场次 ${meetingId} 不存在`);
    const prefix = `${String(row.Root).slice(0, 8)}-${row.DayKey}-`;
    for (let i = 0; i < 5; i++) {
      const code = (prefix + randomBytes(4).toString("hex")).slice(0, 32);
      const dup = await pool
        .request()
        .input("c", sql.NVarChar(32), code)
        .query(`SELECT 1 AS X FROM dbo.${this._tbl('Minute')} WHERE Code = @c;`);
      if (!dup.recordset.length) return code;
    }
    throw new Error(`取号失败: ${prefix}xxxxxx 连续 5 次撞号`);
  }

  /**
   * 建档 / 补录(平台"新建会议纪要"与"给存量会议补档案"共用一个入口)。
   *
   * 场次定位: 给了 meetingId 就用它; 只给 room 且该房间没有可复用的场次时, **复用文件内
   * 既有的建场逻辑**(_insertMeeting, 含空壳收编)而不是另写一条 INSERT INTO Meeting ——
   * 换场判定/空壳收编的口径只应有一份, 抄一遍就会出现"平台建的场次实时链路不认"的割裂。
   *
   * 已有 Minute 行走 UPDATE 且 Code 不变: 补录是"把缺的台账补齐", 不是重新建档。
   * 重取号会让已发出的档案号作废, 而档案号可能被引用在公文/邮件里。
   *
   * @param {object} e {meetingId?, room?, title?, host?, hostEmployeeId?, companyKey?, categoryKey?, dept?,
   *                    location?, recorder?, creator?, background?, visibility?,
   *                    attendees?:[{name,role?,dept?,companyKey?,employeeId?}]}
   * @returns {Promise<{ok,id,code,meetingId,created,room?}|{error,httpStatus}|null>} null = 库不可用
   */
  async createOrUpdateMinute(e = {}) {
    const meetingIdIn = Number.isFinite(Number(e.meetingId)) && Number(e.meetingId) > 0 ? Number(e.meetingId) : null;
    // 发起会议建档不再传 room: 这里先分配一次性临时房名建场, 取到会议编号后把
    // RoomName 改写为编号(见下方 UPDATE) —— 此后转写/录音/入会链接的 room 全等于编号。
    let room = clip(e.room, 128);
    let tempRoom = "";
    if (meetingIdIn == null && !room) {
      tempRoom = `tmp-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      room = tempRoom;
    }
    if (meetingIdIn == null && !room) return { error: "meetingId or room is required", httpStatus: 400 };
    const host = clip(e.host, 128);
    // 主持人工号: 建档入口由 token-service 从门户验签快照带来(客户端自报的一律不带,
    // 见其 /api/platform/minutes 的覆盖写)。只影响 HostEmployeeId 一列, 缺席 = null。
    const hostEmployeeId = clip(e.hostEmployeeId, 64);
    const title = clip(e.title, 256);
    const out = await this._run(async (pool) => {
      let meetingId = meetingIdIn;
      if (meetingId != null) {
        const hit = await pool
          .request()
          .input("id", sql.BigInt, meetingId)
          .query(`SELECT 1 AS x FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
        if (!hit.recordset.length) return { error: `meeting ${meetingId} not found`, httpStatus: 404 };
      } else {
        meetingId = await this._insertMeeting(pool, room);
      }
      if (title) {
        // 覆盖而不是"仅空时写": 建档表单上的标题就是人工给的权威题目, 补录时应当能改回来。
        // (AI 侧的 saveMeetingAi 才需要"只在 NULL 时写", 它是自动生成的、不该压掉人工值)
        await pool
          .request()
          .input("id", sql.BigInt, meetingId)
          .input("title", sql.NVarChar(256), title)
          .query(`UPDATE dbo.${this._tbl('Meeting')} SET Title = @title WHERE Id = @id;`);
      }
      const exist = await pool
        .request()
        .input("mid", sql.BigInt, meetingId)
        .query(`SELECT Id, Code FROM dbo.${this._tbl('Minute')} WHERE MeetingId = @mid;`);
      const atts = this._normalizeAttendees(e, host, hostEmployeeId);

      if (exist.recordset.length) {
        const minuteId = Number(exist.recordset[0].Id);
        const req = pool.request().input("id", sql.BigInt, minuteId);
        const sets = [];
        const add = (col, name, type, val) => {
          if (val === undefined) return;
          sets.push(`${col} = @${name}`);
          req.input(name, type, val);
        };
        add("CompanyKey", "ck", sql.NVarChar(32), e.companyKey === undefined ? undefined : clip(e.companyKey, 32));
        add("CategoryKey", "catk", sql.NVarChar(32), e.categoryKey === undefined ? undefined : clip(e.categoryKey, 32));
        add("Dept", "dept", sql.NVarChar(128), e.dept === undefined ? undefined : clip(e.dept, 128));
        add("Location", "loc", sql.NVarChar(128), e.location === undefined ? undefined : clip(e.location, 128));
        add("Recorder", "rec", sql.NVarChar(128), e.recorder === undefined ? undefined : clip(e.recorder, 128));
        add("Creator", "cre", sql.NVarChar(128), e.creator === undefined ? undefined : clip(e.creator, 128));
        add("Background", "bg", sql.NVarChar(1024), e.background === undefined ? undefined : clip(e.background, 1024));
        if (MINUTE_VIS_VALUES.includes(e.visibility)) {
          sets.push("Visibility = @vis");
          req.input("vis", sql.NVarChar(16), e.visibility);
        }
        // 一列都没给也要放行: 只带 attendees 的补录是常见动作(先建空档案再补名单)。
        if (sets.length) {
          await req.query(`UPDATE dbo.${this._tbl('Minute')} SET ${sets.join(", ")} WHERE Id = @id;`);
        }
        if (atts.length) await this._upsertAttendees(pool, minuteId, atts, { curated: true });
        return { ok: true, id: minuteId, code: exist.recordset[0].Code, meetingId, created: false };
      }

      const code = await this._newMinuteCode(pool, meetingId, e.companyKey);
      const ins = await pool
        .request()
        .input("mid", sql.BigInt, meetingId)
        .input("code", sql.NVarChar(32), code)
        .input("ck", sql.NVarChar(32), clip(e.companyKey, 32))
        .input("catk", sql.NVarChar(32), clip(e.categoryKey, 32))
        .input("dept", sql.NVarChar(128), clip(e.dept, 128))
        .input("loc", sql.NVarChar(128), clip(e.location, 128))
        .input("rec", sql.NVarChar(128), clip(e.recorder, 128))
        .input("cre", sql.NVarChar(128), clip(e.creator, 128))
        .input("bg", sql.NVarChar(1024), clip(e.background, 1024))
        .input("vis", sql.NVarChar(16), MINUTE_VIS_VALUES.includes(e.visibility) ? e.visibility : "normal")
        .query(`
          INSERT INTO dbo.${this._tbl('Minute')}
            (MeetingId, Code, CompanyKey, CategoryKey, Dept, Location, Recorder, Creator, Background, Visibility)
          OUTPUT inserted.Id, inserted.Code
          VALUES (@mid, @code, @ck, @catk, @dept, @loc, @rec, @cre, @bg, @vis);`);
      const row = ins.recordset[0];
      // 自动建档的场: 把临时房名正式改写成会议编号。此刻还不会有人在该临时房里
      // (建房与改名是同一次建档请求内完成的, 入会发生在拿到编号之后), 改名无断流风险。
      if (tempRoom) {
        await pool
          .request()
          .input("id", sql.BigInt, meetingId)
          .input("code", sql.NVarChar(128), row.Code)
          .query(`UPDATE dbo.${this._tbl('Meeting')} SET RoomName = @code WHERE Id = @id;`);
      }
      if (atts.length) await this._upsertAttendees(pool, Number(row.Id), atts, { curated: true });
      return { ok: true, id: Number(row.Id), code: row.Code, meetingId, created: true, room: row.Code };
    }, null);
    // 召集人落库复用 setMeetingHost(它是 Meeting.Host 的唯一写入口, "先到先得"的幂等写在
    // 那条 SQL 的 WHERE Host IS NULL 里), 不在上面另写一条 UPDATE: 两处写同一列迟早打架。
    // 代价要说清楚: 建档时传的主持人**只在该场还没有主持人时生效**, 已被 claimHost 占掉的
    // 会改不动 —— 沿用既有裁决口径。真需要"档案上纠正主持人"时, 得先给 Minute 加一列覆盖值。
    if (out?.ok && host) await this.setMeetingHost(out.meetingId, host, hostEmployeeId);
    return out;
  }

  /** 建档入参里的名单 -> 统一形状(去匿名值、去同名、补齐 role/source) */
  _normalizeAttendees(e = {}, host = null, hostEmployeeId = null) {
    const list = Array.isArray(e.attendees) ? e.attendees : [];
    const seen = new Set();
    const out = [];
    for (const a of list) {
      const name = clip(typeof a === "string" ? a : a?.name, 128);
      if (!name || isAnonymousName(name) || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        // Role 只有两档: 名单里最多一个 host, 其余一律 attendee(枚举里没有"记录人"
        // 这种角色 —— 记录人是 Minute.Recorder 一个字段, 不是权限身份)
        role: typeof a === "object" && a?.role === "host" ? "host" : "attendee",
        dept: clip(typeof a === "object" ? a?.dept : null, 128),
        companyKey: clip(typeof a === "object" ? a?.companyKey : null, 32),
        // 工号: 入参给了就带(未来名单若接入验签), 没给留 null 等回填脚本按姓名补。
        // 例外: 主持人本人以普通条目出现在名单里(前端把主持人也勾进出席)时不会走下面
        // 的 unshift 分支, 这里就地接上建档带来的验签工号, 否则 HostEmployeeId 有值、
        // 名单行却是 NULL, 工号权限判定会在"名单"这条路上退化成姓名匹配。
        employeeId: clip(typeof a === "object" ? a?.employeeId : null, 64) || (name === host ? hostEmployeeId : null),
        userId: null,
        source: "manual",
      });
    }
    // 主持人一并进名单: 详情页的"出席"要把他排第一, 而 Role 的 host 值只有这一条来路。
    // 已在提交名单里就不重复加(同名两行是脏数据, 且 UQ_MA_Minute_Name 会直接报错)。
    if (host && !seen.has(host)) {
      out.unshift({ name: host, role: "host", dept: null, companyKey: null, employeeId: hostEmployeeId, userId: null, source: "manual" });
    }
    return out;
  }

  /**
   * 名单落库(建档/补录 与 "实际入会者合并" 共用)。
   *
   * 只有 INSERT + UPDATE, **没有任何 DELETE**: 名单是"谁在场"的并集, 两个来源的强度不同 ——
   * Source='joined' 是机器记下的入会事实, 'manual' 是人工台账。人工补录一次就把实际入过会
   * 的人抹掉, 等于让补录动作反向毁掉权限判定的客观依据(症状: 当事人突然读不到自己参加的会)。
   * @param {Array<{name,role,dept,companyKey,userId,source}>} list
   * @param {{curated?:boolean}} [opts] curated=true(人工提交)才更新 Role/Dept/CompanyKey;
   *   false(来自实际入会)只补 UserId —— 机器不该覆盖"人是来干什么的"这个人工判断。
   * @returns {Promise<number>} 新增条数
   */
  async _upsertAttendees(pool, minuteId, list, { curated = false } = {}) {
    if (!list.length) return 0;
    const req = pool.request().input("mid", sql.BigInt, minuteId);
    list.forEach((a, i) => {
      req
        .input(`n${i}`, sql.NVarChar(128), a.name)
        .input(`r${i}`, sql.NVarChar(16), a.role)
        .input(`d${i}`, sql.NVarChar(128), a.dept ?? null)
        .input(`c${i}`, sql.NVarChar(32), a.companyKey ?? null)
        .input(`u${i}`, sql.NVarChar(64), a.userId ? String(a.userId).slice(0, 64) : null)
        .input(`e${i}`, sql.NVarChar(64), clip(a.employeeId, 64))
        .input(`s${i}`, sql.NVarChar(16), a.source);
    });
    const values = list.map((_, i) => `(@n${i}, @r${i}, @d${i}, @c${i}, @u${i}, @e${i}, @s${i})`).join(",\n       ");
    const rs = (await req.query(`
      SET NOCOUNT ON;
      DECLARE @in TABLE (Name NVARCHAR(128) NOT NULL PRIMARY KEY, Role NVARCHAR(16) NOT NULL,
                         Dept NVARCHAR(128) NULL, CompanyKey NVARCHAR(32) NULL,
                         UserId NVARCHAR(64) NULL, EmployeeId NVARCHAR(64) NULL, Source NVARCHAR(16) NOT NULL);
      INSERT INTO @in (Name, Role, Dept, CompanyKey, UserId, EmployeeId, Source) VALUES
       ${values};
      -- 新增数必须在 INSERT 之前算, 否则这句永远数出 0。
      DECLARE @added INT = (SELECT COUNT(*) FROM dbo.${this._tbl('MinuteAttendee')} a
                             WHERE a.MinuteId = @mid
                               AND NOT EXISTS (SELECT 1 FROM @in i WHERE i.Name = a.Name)
                               AND 1 = 0);
      SELECT @added = COUNT(*) FROM @in i
        WHERE NOT EXISTS (SELECT 1 FROM dbo.${this._tbl('MinuteAttendee')} a
                           WHERE a.MinuteId = @mid AND a.Name = i.Name);
      ${
        curated
          ? `UPDATE a SET a.Role = i.Role, a.Dept = ISNULL(i.Dept, a.Dept),
                           a.CompanyKey = ISNULL(i.CompanyKey, a.CompanyKey),
                           a.UserId = ISNULL(a.UserId, i.UserId),
                           a.EmployeeId = ISNULL(a.EmployeeId, i.EmployeeId)
              FROM dbo.${this._tbl('MinuteAttendee')} a JOIN @in i ON i.Name = a.Name
             WHERE a.MinuteId = @mid;`
          : `UPDATE a SET a.UserId = ISNULL(a.UserId, i.UserId),
                           a.EmployeeId = ISNULL(a.EmployeeId, i.EmployeeId)
              FROM dbo.${this._tbl('MinuteAttendee')} a JOIN @in i ON i.Name = a.Name
             WHERE a.MinuteId = @mid;`
      }
      INSERT INTO dbo.${this._tbl('MinuteAttendee')} (MinuteId, Name, Role, Dept, CompanyKey, UserId, EmployeeId, Source)
      SELECT @mid, i.Name, i.Role, i.Dept, i.CompanyKey, i.UserId, i.EmployeeId, i.Source
        FROM @in i
       WHERE NOT EXISTS (SELECT 1 FROM dbo.${this._tbl('MinuteAttendee')} a
                          WHERE a.MinuteId = @mid AND a.Name = i.Name);
      SELECT @added AS Added;`)).recordsets;
    const last = rs[rs.length - 1]?.[0];
    return Number(last?.Added ?? 0);
  }

  /**
   * 平台行集的入参装配(列表/统计/检索共用一份)。
   *
   * 为什么必须共用: 概览页显示"15 篇"而列表只有 12 行, 用户的第一反应就是平台在骗人。
   * 两处各写一遍 WHERE 迟早对不上, 所以把筛选参数与表变量装配集中在这里。
   * @returns {{req: object, decl: string}}
   */
  _minuteScopeRequest(pool, opts = {}) {
    const scope = toKeyList(opts.companyScope, 32);
    const ids = toIdList(opts.minuteIds, 500);
    const req = pool
      .request()
      .input("viewer", sql.NVarChar(128), clip(opts.viewer, 128))
      .input("viewerEmployeeId", sql.NVarChar(64), clip(opts.viewerEmployeeId, 64))
      .input("isAdmin", sql.Int, opts.isAdmin ? 1 : 0)
      .input("role", sql.NVarChar(8), ["host", "mine", "attend", "pending"].includes(opts.role) ? opts.role : null)
      .input("onlyPending", sql.Int, opts.onlyPending ? 1 : 0)
      .input("from", sql.DateTime2, opts.from == null ? null : new Date(Number(opts.from)))
      .input("to", sql.DateTime2, opts.to == null ? null : new Date(Number(opts.to)))
      .input("kw", sql.NVarChar(140), kwLike(opts.kw))
      .input("companyKey", sql.NVarChar(32), clip(opts.companyKey, 32))
      .input("categoryKey", sql.NVarChar(32), clip(opts.categoryKey, 32))
      .input("host", sql.NVarChar(128), clip(opts.host, 128))
      .input("visibility", sql.NVarChar(16), MINUTE_VIS_VALUES.includes(opts.visibility) ? opts.visibility : null);
    scope.forEach((k, i) => req.input(`cs${i}`, sql.NVarChar(32), k));
    ids.forEach((n, i) => req.input(`mid${i}`, sql.BigInt, n));
    return { req, decl: minuteScopeDecl(scope.length, ids.length) };
  }

  /**
   * 平台「纪要管理库」列表(服务端筛选 + 排序 + 分页 + 权限裁决)。
   *
   * 三条硬口径:
   *   1) 行集 = Meeting LEFT JOIN Minute(存量会议没有 Minute 行也必须出现, code 回 null);
   *   2) 绝不返回 Content 正文列 —— 沿用本服务"列表接口刻意轻量"的既有约定
   *      (见 listHistoryRows 不返回转写全文)。一条 LIKE 命中正文不等于把正文给你;
   *   3) vis=meta 的行把 aiSummary/keywords/background/attendees 一并置 null: 只给目录,
   *      不下发任何"内容线索"(摘要是正文的压缩, 给了摘要等于给了正文; 谁参加了那场
   *      会同样是目录之外的信息, 涉密场合的名单往往比摘要更敏感)。
   * @param {object} [opts] {page,pageSize,from,to,kw,companyKey,categoryKey,host,visibility,
   *                         role,sort,viewer,isAdmin,companyScope,onlyPending,minuteIds}
   * @returns {Promise<{total,page,pageSize,items}|null>} null = 库不可用(HTTP 503)
   */
  async listMinuteRows(opts = {}) {
    return this._run(async (pool) => {
      const size = Math.min(200, Math.max(1, Math.trunc(Number(opts.pageSize) || 20)));
      const page = Math.max(1, Math.trunc(Number(opts.page) || 1));
      const order = MINUTE_SORTS[opts.sort] || MINUTE_SORTS.date_desc;
      // 分页尾巴只写一份: 下面的 2) 与 3) 必须取到**同一批行**。抄两遍 ORDER BY/OFFSET
      // 迟早有一处漏掉 MeetingId tiebreaker, 症状是"出席名单挂到了另一页的行上"。
      // MeetingId 兜底做 tiebreaker: 同一秒开的两场会(测试/批量导入真实存在)若排序键
      // 相同, OFFSET 分页会让同一条记录出现在两页、又在另一页消失。
      const pageSql = `
        ORDER BY ${order}, r.MeetingId DESC
        OFFSET @off ROWS FETCH NEXT @size ROWS ONLY`;
      const { req, decl } = this._minuteScopeRequest(pool, opts);
      const rs = (await req
        .input("off", sql.Int, (page - 1) * size)
        .input("size", sql.Int, size)
        .query(`
          ${decl}
          ${buildMinuteScopeSql(this.pfx)}
          -- 1) 筛选(含权限过滤)后的总行数: 分页器要的是"能看到几行", 不是"库里几行"
          SELECT COUNT(*) AS Total FROM @rows WHERE Vis <> N'none';
          -- 2) 当页行 + 派生计数
          SELECT r.MeetingId, r.MinuteId, r.RoomName, r.Title, r.Host, r.Status, r.StartedAt, r.EndedAt,
                 r.Code, r.CompanyKey, r.CategoryKey, r.Dept, r.Location, r.Recorder, r.Creator,
                 CASE WHEN r.Vis = N'meta' THEN NULL ELSE r.Background END  AS Background,
                 CASE WHEN r.Vis = N'meta' THEN NULL ELSE r.AiSummary END   AS AiSummary,
                 CASE WHEN r.Vis = N'meta' THEN NULL ELSE r.Keywords END    AS Keywords,
                 r.Visibility, r.ContentSource, r.GenStatus, r.Archived, r.ContentRev,
                 r.GeneratedAt, r.UpdatedAt, r.Vis, r.IsHost,
                 ${minuteDerivedCols(this.pfx, "r", "r.MinuteId", "r.MeetingId")}
          FROM @rows r
          WHERE r.Vis <> N'none'
          ${pageSql};
          -- 3) 当页各篇的出席名单(管理库要显示头像与悬停名单, 光有 AttendeeCount 不够)。
          --    不用 FOR JSON / STRING_AGG 把名单压成行上的一个字段: 这两个算子在本仓库
          --    要同时跑的 Azure SQL Edge 与公司生产库上没有任何先例, 一旦哪台不认是
          --    **整条列表 503**, 而不是"名单少了"。多回一个结果集、在 JS 里按 MinuteId
          --    归堆, 代价只是这一次批量读(当页 ≤200 篇, 与 2) 同源同批)。
          --    host 排在前: 前端第一颗头像就是主持人, 排序放 SQL 里做, 免得每个调用方
          --    各自 sort 一遍长出两套"谁排第一"。
          SELECT a.MinuteId, a.Name, a.Role, a.EmployeeId
            FROM dbo.${this.pfx}MinuteAttendee a
            JOIN (SELECT r.MinuteId FROM @rows r WHERE r.Vis <> N'none' ${pageSql}) p
              ON p.MinuteId = a.MinuteId
            -- 被人工剔除的人不再出现在悬浮名单里(与 AttendeeCount 同口径, 两处必须一致)
            WHERE ${attendeeActive("a")}
            ORDER BY a.MinuteId, CASE a.Role WHEN N'host' THEN 0 ELSE 1 END, a.Name;`)).recordsets;
      const names = new Map();
      // 本批恰好 3 个结果集: [0]总数 [1]当页行 [2]当页名单(按 MinuteId 归堆)
      for (const a of rs[2] ?? []) {
        const k = Number(a.MinuteId);
        if (!names.has(k)) names.set(k, []);
        names.get(k).push({ name: a.Name, role: a.Role, employeeId: a.EmployeeId ?? null });
      }
      const items = (rs[1] ?? []).map((row) => this._mapMinuteListRow(row, names.get(Number(row.MinuteId))));
      return { total: Number(rs[0]?.[0]?.Total ?? 0), page, pageSize: size, items };
    }, null);
  }

  /**
   * 列表行 -> 对外形状(时间列原样给 Date, JSON 序列化即 ISO UTC, 与 _mapMeeting 同做法)
   * @param {Array<{name,role}>} [attendees] 当页名单结果集里该篇的那一串(listMinuteRows 3))
   */
  _mapMinuteListRow(row, attendees) {
    const full = row.Vis === "full";
    return {
      meetingId: Number(row.MeetingId),
      minuteId: row.MinuteId != null ? Number(row.MinuteId) : null,
      code: row.Code ?? null,
      // 会议主题只用 Title(人工在建档表单手写的权威值)。**不再回退房间名**:
      // RoomName 是给链路/LiveKit 用的技术标识(j6nf96414u 这种随机串), 当标题展示既看不懂
      // 也检索不到, 且已确认后续不再维护 —— 没填主题就是"未命名", 由前端给出占位。
      title: row.Title ?? null,
      roomName: row.RoomName,
      host: row.Host ?? null,
      status: row.Status,
      startedAt: row.StartedAt,
      endedAt: row.EndedAt ?? null,
      companyKey: row.CompanyKey ?? null,
      categoryKey: row.CategoryKey ?? null,
      dept: row.Dept ?? null,
      location: row.Location ?? null,
      recorder: row.Recorder ?? null,
      creator: row.Creator ?? null,
      background: full ? row.Background ?? null : null,
      aiSummary: full ? row.AiSummary ?? null : null,
      // null = 无权读(与 [] "读了, 确实没关键词"区分开); 前端据此不渲染摘要行
      keywords: full ? keywordsFromArray(row.Keywords) : null,
      visibility: row.Visibility ?? null,
      contentSource: row.ContentSource ?? null,
      genStatus: row.GenStatus ?? null,
      archived: !!row.Archived,
      contentRev: Number(row.ContentRev ?? 0),
      generatedAt: row.GeneratedAt ?? null,
      updatedAt: row.UpdatedAt ?? null,
      transcriptCount: Number(row.TranscriptCount ?? 0),
      speakerCount: Number(row.SpeakerCount ?? 0),
      qaCount: Number(row.QaCount ?? 0),
      audioSec: Number(row.AudioSec ?? 0),
      // 录音段数: 与 audioSec 同一条归属谓词(见 minuteRecordingScopeSql), 所以"0 秒 0 段"
      // 永远同时成立。前端列表页据此说"分 N 段录制", 不再靠 audioSec 反推段数。
      recCount: Number(row.RecCount ?? 0),
      // completed 录音的资产总时长(不与墙钟求交): audioSec=0 而确有录音时(尾巴段落盘在
      // 散会之后)前端用它把格子仍报成"时长", 保证这一列整列同一个单位。见 minuteDerivedCols。
      recSumSec: Number(row.RecSumSec ?? 0),
      attendeeCount: Number(row.AttendeeCount ?? 0),
      // 与 keywords 同一条区分: null = 无权读(meta), [] = 读了, 确实没名单
      // (未建档的"待归档"行没有 MinuteId, 自然也没有名单)
      attendees: full ? attendees ?? [] : null,
      vis: row.Vis,
      // 服务端算好的"这行是我主持的"(见 buildMinuteScopeSql 的 IsHost), 列表页据此画删除按钮
      isHost: !!row.IsHost,
    };
  }

  /**
   * 「这间会议室谁能进」的裁决 —— 入会签发令牌前的唯一判据来源。
   *
   * 为什么必须新写一个端点、不能复用详情接口: 详情的钥匙是 Code / Minute.Id / Meeting.Id,
   * 而入会时刻浏览器手里只有**房间名**(邀请链接 ?room=)。用房间名去列表里筛再挑一行, 既
   * 要把列表的行集按 room 开放(那是另一条泄露面), 又要处理"同名房间有多场"的取值问题。
   *
   * 三条刻意的设计:
   *   1) vis 复用 minuteVisExpr —— 与列表/详情**同一份**判定。另写一遍迟早出现
   *      "纪要库说你能看正文、入会说你不能进"(或反向: 能进不能看, 或更糟的能看不该进)。
   *   2) 默认取该房间**最新一场**(ORDER BY Id DESC), 因为入会进的就是最新那场;
   *      传入 meetingId 时改为按那一场取 —— 删录音是按具体某条录音的场次判归属的,
   *      同名房间复用后再按房间判, 等于让这一场的主持人删得掉上一场(别人主持)的录音。
   *   3) 那间房从未开过(查不到 Meeting 行)时回 found=false 而非 404: 这是"主持人正在开
   *      一场新会"的正常形态 —— 令牌必须在 Meeting 行存在之前就能签出来(签到 LiveKit
   *      connect 之前, gateway 一个字节都还没收到)。是否放行由调用方按"可信身份"决定。
   *
   * ⚠ 第四条(2026-10-19 补): 可选 `atMs` = **某条录音的起录时刻**(毫秒)。它是为"读/删一条
   *   MeetingId 为 NULL 的孤儿录音"而存在的。这类行按上面第 2 条退化成"取房间最新一场",
   *   于是出现已实测到的事故: 主持人在自己那场散会后 26 秒又进了同一个房间(转写开关自动
   *   起录, 但那一刻还没有任何 Meeting 行 -> 录音的 MeetingId 只能留空; 一分钟后的新场次
   *   Host 是空的), 结果她**自己那场**的第二段录音被算到那个空场次头上 -> vis=meta -> 403
   *   "你没有收听本场录音的权限", 而同页的正文读得好好的(正文按 Minute Code 走, 归的是 132)。
   *   也就是说: **页面上把这条录音画进哪一场的时间轴, 判权就必须认那一场**。所以带 atMs 时
   *   的选行顺序是"时间窗罩得住这条录音的场次优先, 其中本人 vis=full 的再优先"; 一条都罩不
   *   住才退回最新一场(维持原口径, 绝不因为查不到归属而放行)。时间窗与
   *   minuteRecordingScopeSql / getMinuteDetail 取 recordings 用的是同一条谓词(±60s)。
   *   入会路径不传 atMs, 选行行为逐字不变(那条路若也按 vis 优先挑行, 就会拿旧场次的权利
   *   签进正在进行的新场次 —— 那是提权, 不是降级)。
   *
   * @returns {Promise<{found:false}|{found:true,room,meetingId,code,minuteExists,host,
   *                    status,active,vis,isHost,joined,fullBy,grantLevel}>} null = 库不可用
   */
  async getRoomAccess(room, { viewer = null, viewerEmployeeId = null, isAdmin = false, meetingId = null, atMs = null } = {}) {
    const key = clip(room, 128);
    if (!key && meetingId == null) return { error: "room is required", httpStatus: 400 };
    const mid = Number(meetingId);
    // atMs 越界(new Date 得个 Invalid Date)一律当"没带"处理: 那等于退回按房间最新一场判,
    // 是**收紧**方向; 若原样丢给驱动则是一次抛错 -> 503 -> 读路径反而降级放行。
    const at = Number(atMs) > 0 ? new Date(Number(atMs)) : null;
    const atParam = at && Number.isFinite(at.getTime()) ? at : null;
    const vis = minuteVisExpr(this.pfx);
    // "这条录音落在这一场的时间窗内": 场次开始-60s ~ (结束 ?? 开始+24h)+60s。
    // 未结束的场次按 +24h 兜底, 与 minuteDerivedCols 那条谓词同口径。
    const win = `(m.StartedAt <= DATEADD(second, 60, @atMs)
                    AND ISNULL(m.EndedAt, DATEADD(hour, 24, m.StartedAt)) >= DATEADD(second, -60, @atMs))`;
    return this._run(async (pool) => {
      const req = pool
        .request()
        .input("room", sql.NVarChar(128), key)
        .input("viewer", sql.NVarChar(128), clip(viewer, 128))
        .input("viewerEmployeeId", sql.NVarChar(64), clip(viewerEmployeeId, 64))
        .input("isAdmin", sql.Int, isAdmin ? 1 : 0)
        // 钥匙可以是房间名(入会那一刻只有它), 也可以是具体场次 id(删录音时上游已经按 id
        // 反查过归属)。给 id 时按 id 取那一行 —— 房间名会被复用, 同名房间的**上一场**可能
        // 是另一个主持人, 只按房间判就等于让本场主持人能删掉别人那场的录音。
        .input("meetingId", sql.BigInt, Number.isFinite(mid) && mid > 0 ? mid : null)
        // 库里的时间是 UTC 字面量(SYSUTCDATETIME 写入), 驱动默认 useUTC 把 Date 的 UTC
        // 字段原样送出, 两侧口径一致 —— 与本文件其它 DateTime2 入参同一写法。
        .input("atMs", sql.DateTime2(3), atParam);
      const rs = await req
        .query(`
          SELECT TOP (1)
                 m.Id AS MeetingId, m.RoomName, m.Host, m.Status,
                 mn.Id AS MinuteId, mn.Code, mn.Visibility,
                 ${vis} AS Vis,
                 CASE WHEN ${personMatch("m.Host", "m.HostEmployeeId")} THEN 1 ELSE 0 END AS IsHost,
                 -- "这个人实际进过这间房" —— 入会台账实时写入, 与门单(MinuteAttendee,
                 -- 建档手填 + 会后合并)是两个口径。会中邀请放行以它为准: 中途进会的人
                 -- 散会前不在门单里, 只认门单会让"参会者邀请同事"必然 403(2026-11-04 实发)。
                 -- 只按 Participant(入会身份全名)对上; DisplayName 这列不由本系统维护
                 -- (网关写入时恒传 NULL, 现存脏值是库外写进来的截断姓名, 见 pickAttendeeName),
                 -- 不作判据。
                 CASE WHEN @viewer IS NOT NULL AND EXISTS (
                   SELECT 1 FROM dbo.${this._tbl('MeetingParticipant')} mp
                   WHERE mp.MeetingId = m.Id AND mp.Participant = @viewer
                 ) THEN 1 ELSE 0 END AS Joined,
                 -- "vis=full 是**按哪一条**成立的": 分支顺序与 minuteVisExpr 逐字一致, 所以
                 -- 它恒是那条 CASE 的解释, 不会各说各话。
                 -- 为什么必须单独透出这一列: 只读授权与本场成员在 vis 上是同一个 'full',
                 -- 但权利完全不同 —— 删录音这种不可恢复的动作只该认后者。判据只在 token-service
                 -- 的 mayDeleteRoomMedia 用得上, 但**不能**放到那边用 JS 比姓名: 主持人/名单的
                 -- 工号优先比对只存在于 SQL(personMatch), 那边比出来的会不一致。
                 CASE WHEN @isAdmin = 1 THEN N'admin'
                      WHEN ${personMatch("m.Host", "m.HostEmployeeId")} THEN N'host'
                      WHEN EXISTS (SELECT 1 FROM dbo.${this._tbl('MinuteAttendee')} va
                                   WHERE va.MinuteId = mn.Id AND ${personMatch("va.Name", "va.EmployeeId")}
                                     AND ${attendeeActive("va")}) THEN N'attendee'
                      WHEN mn.Visibility = N'open' THEN N'open'
                      WHEN @viewer IS NOT NULL AND EXISTS (
                                   SELECT 1 FROM dbo.${this._tbl('AccessGrant')} vg
                                   WHERE vg.MinuteId = mn.Id AND vg.Grantee = @viewer
                                     AND (vg.ExpiresAt IS NULL OR vg.ExpiresAt > SYSUTCDATETIME())) THEN N'grant'
                      ELSE N'none' END AS FullBy,
                 -- 只有 FullBy='grant' 时才被读到(见 GrantLevel 的用法), 但恒返回,
                 -- 免得上游要为"什么时候该看它"再造一套条件。
                 (SELECT TOP (1) ag.AccessLevel
                    FROM dbo.${this._tbl('AccessGrant')} ag
                   WHERE ag.MinuteId = mn.Id AND ag.Grantee = @viewer
                     AND (ag.ExpiresAt IS NULL OR ag.ExpiresAt > SYSUTCDATETIME())
                   ORDER BY ag.Id DESC) AS GrantLevel
          FROM dbo.${this._tbl('Meeting')} m
          LEFT JOIN dbo.${this._tbl('Minute')} mn ON mn.MeetingId = m.Id
          WHERE m.Id = @meetingId OR (@meetingId IS NULL AND m.RoomName = @room)
          ORDER BY
            -- 以下两个键都在 @atMs 缺席时恒为 0(= 逐字保持"取最新一场"的老行为)
            CASE WHEN @atMs IS NOT NULL AND NOT ${win} THEN 1 ELSE 0 END,
            CASE WHEN @atMs IS NOT NULL AND ${win} AND (${vis}) <> N'full' THEN 1 ELSE 0 END,
            m.Id DESC;`);
      const row = rs.recordset[0];
      if (!row) return { found: false };
      return {
        found: true,
        room: String(row.RoomName),
        meetingId: Number(row.MeetingId),
        code: row.Code ?? null,
        minuteExists: row.MinuteId != null,
        host: row.Host ?? null,
        status: row.Status ?? null,
        active: row.Status === "active",
        // 未建档的房间按 minuteVisExpr 会落到 ELSE='meta'; 这里原样透出, 由调用方结合
        // minuteExists/found 判断(见上面的设计说明 3)。
        vis: row.Vis,
        // 「这人是不是这一场的主持人」: 与 vis / role=host / deleteMeetings 同一条
        // personMatch, 所以不会出现"列表里算他主持、删除时说他无权"的错位。
        // 放这里而不是让调用方拿 host 去 JS 里比姓名: 工号那半边的匹配语义只存在于 SQL。
        isHost: !!row.IsHost,
        // 「这人实际进过这一场」(入会台账, 实时): 供会中邀请判权兜底, 见 Joined 处注释。
        joined: row.Joined === 1,
        // 'admin' | 'host' | 'attendee' | 'open' | 'grant' | 'none' —— vis 为何是 full,
        // 见 SELECT 里 FullBy 处的注释。vis<>'full' 时恒为 'none'。
        fullBy: String(row.FullBy ?? "none"),
        // 仅当 fullBy='grant' 时被上游读取: 这个人从授权行上拿到的生效级别。
        grantLevel: row.GrantLevel == null ? null : accessLevelOf(row.GrantLevel),
      };
    });
  }

  /**
   * 单篇纪要全量(详情抽屉用)。
   *
   * 支持 Code / Minute.Id / Meeting.Id 三种钥匙(见 minuteKeyWhere), 且**允许那一场还没有
   * Minute 行** —— 列表上"待归档"的行只有 meetingId, 若详情 404 就打不开补录表单。
   * 此时 minuteExists=false, 业务列全 null, 但 Meeting 侧的 room/title/起止/计数照常给。
   *
   * vis=meta 时正文四件套(content/background/keywords/aiSummary)置 null 并给
   * contentMasked=true, 让前端渲染「申请查阅」占位; 决策/待办一并置空(它们是正文的
   * 逐条摘录), 录音只给元信息、FilePath 置 null(否则拿到路径就等于绕过正文上锁)。
   * @returns {Promise<object|null|{error,httpStatus}>} null = 库不可用
   */
  async getMinuteDetail(codeOrId, { viewer = null, viewerEmployeeId = null, isAdmin = false } = {}) {
    const { keyS, keyN } = minuteKeyParams(codeOrId);
    if (!keyS && keyN == null) return { error: "code or id is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const core = await pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .input("viewer", sql.NVarChar(128), clip(viewer, 128))
        .input("viewerEmployeeId", sql.NVarChar(64), clip(viewerEmployeeId, 64))
        .input("isAdmin", sql.Int, isAdmin ? 1 : 0)
        .query(`
          SELECT TOP (1)
                 m.Id AS MeetingId, m.RoomName, m.Title, m.Host, m.HostEmployeeId, m.Status,
                 m.StartedAt, m.EndedAt, m.CreatedAt AS MeetingCreatedAt,
                 mn.Id AS MinuteId, mn.Code, mn.CompanyKey, mn.CategoryKey, mn.Dept, mn.Location,
                 mn.Recorder, mn.Creator, mn.Background, mn.Keywords, mn.Content, mn.AiSummary,
                 mn.ContentSource, mn.ContentRev, mn.GenStatus, mn.GenError, mn.GenAttempts,
                 mn.GeneratedAt, mn.Visibility, mn.Archived, mn.UpdatedBy, mn.UpdatedAt, mn.CreatedAt,
                 cp.Name AS CompanyName, ct.Name AS CategoryName,
                 -- 这个 viewer 从 AccessGrant 拿到的**生效级别**(read/write), 没有授权行则 NULL。
                 -- 只在写侧闸门用(token-service 据此决定放开不放开内容字段), 不参与 vis:
                 -- vis 是"能不能读", 有 write 授权的人必然也有 read, 那条 WHEN 已经给他 full。
                 -- 与 minuteVisExpr 第 4 支同一个匹配口径(Grantee 纯姓名等值、看 ExpiresAt),
                 -- 绝不在此放宽成 personMatch —— 否则会出现"按工号给了写权、按姓名判读权"两套人。
                 (SELECT TOP (1) ag.AccessLevel
                    FROM dbo.${this._tbl('AccessGrant')} ag
                   WHERE ag.MinuteId = mn.Id AND ag.Grantee = @viewer
                     AND (ag.ExpiresAt IS NULL OR ag.ExpiresAt > SYSUTCDATETIME())
                   ORDER BY ag.Id DESC) AS GrantLevel,
                 ${minuteDerivedCols(this.pfx, "m", "mn.Id")},
                 ${minuteVisExpr(this.pfx)} AS Vis
          FROM dbo.${this._tbl('Meeting')} m
          LEFT JOIN dbo.${this._tbl('Minute')} mn ON mn.MeetingId = m.Id
          LEFT JOIN dbo.${this._tbl('Company')} cp ON cp.CompanyKey = mn.CompanyKey
          LEFT JOIN dbo.${this._tbl('MeetingCategory')} ct ON ct.CategoryKey = mn.CategoryKey
          WHERE (mn.Code = @keyS OR (@keyN IS NOT NULL AND (m.Id = @keyN OR mn.Id = @keyN)))
          ORDER BY mn.Id;`);
      const row = core.recordset[0];
      if (!row) return { error: `minute ${codeOrId} not found`, httpStatus: 404 };
      const vis = row.Vis;
      const masked = vis !== "full";
      const minuteId = row.MinuteId != null ? Number(row.MinuteId) : null;
      const meetingId = Number(row.MeetingId);

      // 子表一次批量取回(6 个结果集)。刻意不分 6 次往返: 一次详情要打开 6 次连接
      // 会把 max=5 的连接池占满, 而同一批次里 6 个 SELECT 共享一个快照 —— 分 6 次查
      // 会看到"名单 3 人但 attendeeCount 4"这种跨请求拼出来的不一致。
      const rs = (await pool
        .request()
        .input("mid", sql.BigInt, meetingId)
        // 未建档时 minuteId 为 NULL, 而 MinuteAttendee.MinuteId 是 NOT NULL: 传 0 让
        // 这四个子查询稳定返回空集(传 NULL 的话 = 比较恒为 UNKNOWN, 同样是空, 但
        // 参数类型上"可能为空"会让后面的维护者以为漏了条件)
        .input("minuteId", sql.BigInt, minuteId ?? 0)
        .input("viewer", sql.NVarChar(128), clip(viewer, 128))
        .input("room", sql.NVarChar(128), row.RoomName)
        .input("ws", sql.DateTime2, new Date(new Date(row.StartedAt).getTime() - 60_000))
        .input("we", sql.DateTime2, new Date(new Date(row.EndedAt ?? row.StartedAt).getTime() + 24 * 3600_000 + 60_000))
        .query(`
          SELECT Id, Name, Role, Dept, CompanyKey, UserId, EmployeeId, Source
            FROM dbo.${this._tbl('MinuteAttendee')} WHERE MinuteId = @minuteId
            ORDER BY CASE WHEN Role = N'host' THEN 0 ELSE 1 END, Id;
          SELECT Id, Text, Owner, SourceStartMs, CreatedAt
            FROM dbo.${this._tbl('MeetingDecision')} WHERE MeetingId = @mid ORDER BY Id;
          SELECT Id, Text, Owner, Status, SourceStartMs, CreatedAt
            FROM dbo.${this._tbl('MeetingTodo')} WHERE MeetingId = @mid ORDER BY Id;
          SELECT Id, FileName, ObjectKey, FileSize, ContentType, Uploader, CreatedAt
            FROM dbo.${this._tbl('Attachment')} WHERE MinuteId = @minuteId ORDER BY Id;
          -- 录音归属条件与 minuteDerivedCols 里的 audioSec **完全一致**(精确 MeetingId,
          -- 或早期 MeetingId 为 NULL 时按同房间 + 场次时间窗 ±60s 反推):
          -- 两处口径不同的话就会出现"时长显示 1 小时, 点开却一个文件都没有"。
          SELECT Id, RoomName, Status, FilePath, FileSize, DurationMs, Operator, SkewMs, SkewRatePpm, StartedAt, EndedAt
            FROM dbo.${this._tbl('Recording')}
            WHERE Status = N'completed'
              AND (MeetingId = @mid
                   OR (MeetingId IS NULL AND RoomName = @room AND StartedAt BETWEEN @ws AND @we))
            ORDER BY StartedAt;
          -- viewer 为 NULL 时该条件恒为 UNKNOWN -> 不返回别人的申请
          SELECT TOP (1) Id, Requester, Reason, AccessLevel, Status, Approver, ApproveComment, DecidedAt, CreatedAt
            FROM dbo.${this._tbl('AccessRequest')}
            WHERE MinuteId = @minuteId AND Requester = @viewer ORDER BY Id DESC;`)).recordsets;

      return {
        meetingId,
        minuteId,
        minuteExists: minuteId != null,
        code: row.Code ?? null,
        roomName: row.RoomName,
        title: row.Title ?? null,
        host: row.Host ?? null,
        // 主持人工号(门户 employee_id, 验签写入或脚本回填; 回填不到 = null 只能按姓名对)
        hostEmployeeId: row.HostEmployeeId ?? null,
        status: row.Status,
        startedAt: row.StartedAt,
        endedAt: row.EndedAt ?? null,
        meetingCreatedAt: row.MeetingCreatedAt,
        companyKey: row.CompanyKey ?? null,
        companyName: row.CompanyName ?? null,
        categoryKey: row.CategoryKey ?? null,
        categoryName: row.CategoryName ?? null,
        dept: row.Dept ?? null,
        location: row.Location ?? null,
        recorder: row.Recorder ?? null,
        creator: row.Creator ?? null,
        background: masked ? null : row.Background ?? null,
        content: masked ? null : row.Content ?? null,
        aiSummary: masked ? null : row.AiSummary ?? null,
        keywords: masked ? null : keywordsFromArray(row.Keywords),
        contentSource: row.ContentSource ?? null,
        contentRev: Number(row.ContentRev ?? 0),
        genStatus: row.GenStatus ?? null,
        genError: row.GenError ?? null,
        genAttempts: Number(row.GenAttempts ?? 0),
        generatedAt: row.GeneratedAt ?? null,
        visibility: row.Visibility ?? null,
        archived: minuteId == null ? false : !!row.Archived,
        updatedBy: row.UpdatedBy ?? null,
        updatedAt: row.UpdatedAt ?? null,
        createdAt: row.CreatedAt ?? null,
        vis,
        contentMasked: masked,
        // 从 AccessGrant 拿到的生效级别('read'|'write'), 无授权行 = null。
        // 主持人/名单内的人本来就有编辑资格, 不经过这一列(见 token-service 的写侧闸门),
        // 所以它只对"被授权进来的外人"有意义 —— 不要拿它当"能不能改"的唯一判据。
        grantAccessLevel: row.GrantLevel == null ? null : accessLevelOf(row.GrantLevel),
        transcriptCount: Number(row.TranscriptCount ?? 0),
        speakerCount: Number(row.SpeakerCount ?? 0),
        qaCount: Number(row.QaCount ?? 0),
        audioSec: Number(row.AudioSec ?? 0),
        // 详情刻意不透出派生列 RecCount(尽管 minuteDerivedCols 会把它带进结果集): 下面
        // recordings[] 就是逐段清单, 段数 = 它的长度。同一份响应里并放两个段数(一个 COUNT、
        // 一个数组)迟早会对不上, 而对不上时没人知道该信哪个 —— 详情有真清单就只给真清单,
        // 计数列只服务拿不到清单的列表页。
        attendeeCount: Number(row.AttendeeCount ?? 0),
        // 全量一次查回、在内存里分两栏(rs[0] 那条 SQL 刻意不带 Source 过滤):
        // 分两次查会出现"某人同时在两个列表里"的瞬时不一致, 而名单是权限判定的输入,
        // 这种不一致在审计里根本查不出来。attendeeCount 走 minuteDerivedCols(已排除
        // excluded), 与下面 attendees 同口径, 两者恒等。
        attendees: (rs[0] ?? []).filter((a) => a.Source !== "excluded").map(toAttendeeDto),
        // 被人工剔除的行: 只服务编辑态的"恢复"入口。前端按 canEditAttendees 决定渲不渲染
        // —— 对没有编辑权的人广播"谁被从名单里除掉了", 本身就是一种泄露。
        excludedAttendees: (rs[0] ?? []).filter((a) => a.Source === "excluded").map(toAttendeeDto),
        // 决策/待办是正文的逐条摘录 -> meta 时一并置空(不是"截一小段", 是整段不给)
        decisions: masked ? [] : (rs[1] ?? []).map((d) => ({
          id: Number(d.Id),
          text: d.Text,
          owner: d.Owner ?? null,
          sourceStartMs: d.SourceStartMs != null ? Number(d.SourceStartMs) : null,
          createdAt: d.CreatedAt,
        })),
        todos: masked ? [] : (rs[2] ?? []).map((t) => ({
          id: Number(t.Id),
          text: t.Text,
          owner: t.Owner ?? null,
          status: t.Status,
          sourceStartMs: t.SourceStartMs != null ? Number(t.SourceStartMs) : null,
          createdAt: t.CreatedAt,
        })),
        attachments: (rs[3] ?? []).map((f) => ({
          id: Number(f.Id),
          fileName: f.FileName,
          objectKey: f.ObjectKey,
          fileSize: f.FileSize != null ? Number(f.FileSize) : null,
          contentType: f.ContentType ?? null,
          uploader: f.Uploader ?? null,
          createdAt: f.CreatedAt,
        })),
        recordings: (rs[4] ?? []).map((r) => ({
          id: Number(r.Id),
          roomName: r.RoomName,
          status: r.Status,
          // meta 时保留这一行(让"有几段录音、上着锁"这件事可见)但不给取文件的路径,
          // 否则拿到 FilePath 就等于绕过正文上锁直接下音频。
          filePath: masked ? null : r.FilePath ?? null,
          fileSize: r.FileSize != null ? Number(r.FileSize) : null,
          durationMs: r.DurationMs != null ? Number(r.DurationMs) : null,
          // 逐场音文校准, 与列表接口同字段(见 buildListHistorySql 的 SkewMs/SkewRatePpm)
          skewMs: r.SkewMs != null ? Number(r.SkewMs) : null,
          skewRatePpm: r.SkewRatePpm != null ? Number(r.SkewRatePpm) : null,
          operator: r.Operator ?? null,
          startedAt: r.StartedAt,
          endedAt: r.EndedAt ?? null,
        })),
        myRequest: (rs[5] ?? [])[0]
          ? {
              id: Number(rs[5][0].Id),
              requester: rs[5][0].Requester,
              reason: rs[5][0].Reason,
              // 申请时勾选的诉求; **实际拿到什么权**看同响应里的 grantAccessLevel
              accessLevel: accessLevelOf(rs[5][0].AccessLevel),
              status: rs[5][0].Status,
              approver: rs[5][0].Approver ?? null,
              approveComment: rs[5][0].ApproveComment ?? null,
              decidedAt: rs[5][0].DecidedAt ?? null,
              createdAt: rs[5][0].CreatedAt,
            }
          : null,
      };
    }, null);
  }

  /**
   * 人工修订纪要正文与业务字段。
   *
   * 只有显式传了的列才进 SET(undefined = 不改, 传 null = 清空) —— 必须用 undefined
   * 区分"没带这个字段"与"要把它清掉", 否则一个只改密级的请求会把正文抹成 NULL。
   *
   * 传了 content 时 ContentRev+1 且 ContentSource 打上 manual: 这是"人工已接管"的标记,
   * finishMinuteGen 靠它决定要不要覆盖正文。没有这个标记, 一次误触发的重新生成就会把
   * 记录人半小时的修改冲掉, 而且事后没有任何痕迹能说明"这篇曾经被人改过"。
   * @returns {Promise<{ok,code,contentRev}|{error,httpStatus}|null>} null = 库不可用
   */
  async updateMinuteContent(code, e = {}) {
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    const touchContent = e.content !== undefined;
    return this._run(async (pool) => {
      const req = pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .input("by", sql.NVarChar(128), clip(e.updatedBy, 128));
      // 列名全部是本函数写死的字面量, 值一律走参数 —— 动态 SET 不等于动态 SQL。
      // UpdatedAt/UpdatedBy 恒写: 人工动过一次台账也该留下时间与操作人, 否则
      // sort=updated_desc 会永远排不到刚补录过的那篇。
      const sets = ["UpdatedBy = @by", "UpdatedAt = SYSUTCDATETIME()"];
      const add = (col, name, type, val) => {
        sets.push(`${col} = @${name}`);
        req.input(name, type, val);
      };
      if (touchContent) add("Content", "content", sql.NVarChar, String(e.content ?? ""));
      if (e.aiSummary !== undefined) add("AiSummary", "ai", sql.NVarChar(1024), clip(e.aiSummary, 1024));
      if (e.keywords !== undefined) add("Keywords", "kw", sql.NVarChar(512), keywordsToJson(e.keywords));
      if (e.background !== undefined) add("Background", "bg", sql.NVarChar(1024), clip(e.background, 1024));
      if (e.companyKey !== undefined) add("CompanyKey", "ck", sql.NVarChar(32), clip(e.companyKey, 32));
      if (e.categoryKey !== undefined) add("CategoryKey", "catk", sql.NVarChar(32), clip(e.categoryKey, 32));
      if (e.dept !== undefined) add("Dept", "dept", sql.NVarChar(128), clip(e.dept, 128));
      if (e.location !== undefined) add("Location", "loc", sql.NVarChar(128), clip(e.location, 128));
      if (e.recorder !== undefined) add("Recorder", "rec", sql.NVarChar(128), clip(e.recorder, 128));
      if (MINUTE_VIS_VALUES.includes(e.visibility)) add("Visibility", "vis", sql.NVarChar(16), e.visibility);
      if (touchContent) {
        // source 只认 manual/ai(默认 manual): 留个口子给"AI 重生成后由上游写回",
        // 但绝不让它取任意值 —— ContentSource 是覆盖保护的唯一开关, 写坏了正文就会被盖掉。
        req.input("src", sql.NVarChar(16), e.source === "ai" ? "ai" : "manual");
        sets.push("ContentSource = @src", "ContentRev = ContentRev + 1");
      }
      const r = await req.query(`
        DECLARE @rev TABLE (
          Id BIGINT, Code NVARCHAR(32), ContentRev INT,
          OldBg NVARCHAR(1024), NewBg NVARCHAR(1024),
          OldCt NVARCHAR(MAX),  NewCt NVARCHAR(MAX),
          OldKw NVARCHAR(512),  NewKw NVARCHAR(512),
          OldVis NVARCHAR(16),  NewVis NVARCHAR(16));
        UPDATE dbo.${this._tbl('Minute')}
           SET ${sets.join(",\n             ")}
         OUTPUT inserted.Id,
                inserted.Code, inserted.ContentRev,
                deleted.Background, inserted.Background,
                deleted.Content,    inserted.Content,
                deleted.Keywords,   inserted.Keywords,
                deleted.Visibility, inserted.Visibility
         INTO @rev
         WHERE ${minuteKeyWhere()};
        -- 修订留痕: 与 UPDATE 同 batch(行锁内原子拿到旧值, 无 TOCTOU), 只记真变化了的字段。
        -- 超长截断: 正文可达数 MB, 留痕表存整份旧稿没有意义, 5 万字符足够辨认"当时写了什么"。
        INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
        SELECT Id, N'background', N'update',
               CASE WHEN LEN(OldBg) > 50000 THEN LEFT(OldBg, 50000) + N'…(超长截断)' ELSE OldBg END,
               CASE WHEN LEN(NewBg) > 50000 THEN LEFT(NewBg, 50000) + N'…(超长截断)' ELSE NewBg END,
               NULLIF(@by, N'')
          FROM @rev WHERE Id IS NOT NULL AND ISNULL(OldBg, N'') <> ISNULL(NewBg, N'');
        INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
        SELECT Id, N'content', N'update',
               CASE WHEN LEN(OldCt) > 50000 THEN LEFT(OldCt, 50000) + N'…(超长截断)' ELSE OldCt END,
               CASE WHEN LEN(NewCt) > 50000 THEN LEFT(NewCt, 50000) + N'…(超长截断)' ELSE NewCt END,
               NULLIF(@by, N'')
          FROM @rev WHERE Id IS NOT NULL AND ISNULL(OldCt, N'') <> ISNULL(NewCt, N'');
        INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
        SELECT Id, N'keywords', N'update',
               CASE WHEN LEN(OldKw) > 50000 THEN LEFT(OldKw, 50000) + N'…(超长截断)' ELSE OldKw END,
               CASE WHEN LEN(NewKw) > 50000 THEN LEFT(NewKw, 50000) + N'…(超长截断)' ELSE NewKw END,
               NULLIF(@by, N'')
          FROM @rev WHERE Id IS NOT NULL AND ISNULL(OldKw, N'') <> ISNULL(NewKw, N'');
        -- 密级变更留痕: 值存 normal/open/restricted 枚举原文(与 Keywords 存 JSON 同理 --
        -- 留痕表只存原始事实, 中文标签由前端按展示语境翻译), 前端按新旧值推出"设为/取消涉密"。
        INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
        SELECT Id, N'visibility', N'update', OldVis, NewVis, NULLIF(@by, N'')
          FROM @rev WHERE Id IS NOT NULL AND ISNULL(OldVis, N'') <> ISNULL(NewVis, N'');
        SELECT Code, ContentRev FROM @rev;`);
      const row = r.recordset?.[0];
      if (!row) return { error: `minute ${code} not found`, httpStatus: 404 };
      return { ok: true, code: row.Code, contentRev: Number(row.ContentRev) };
    }, null);
  }

  /**
   * 抢占"生成这篇正文"的权利。
   *
   * 这是防「两个人同时点重新生成、两个 LLM 任务互相覆盖」的**唯一**屏障, 必须单语句原子:
   * WHERE 的判定与 GenStatus 的改写发生在同一条 UPDATE 里(行锁内完成)。写成
   * "先 SELECT GenStatus 再 UPDATE" 就是 TOCTOU —— 两个会话都读到 pending、都以为抢到了,
   * 症状是后一个任务悄悄盖掉前一个刚写回的正文, 而两边都报告成功。
   *
   * 抢占失败(已被别人 running)不报错, 回 claimed:false + 对方正在跑的状态: 调用方是
   * "重复点击"或"兜底扫描与即时触发撞车", 这两种都该安静地让路, 而不是给用户一个红叉。
   *
   * 那个 30 分钟的 stale 例外是给崩溃留的出口: 生成进程被 OOM 杀掉时没人会来回写
   * failed, 于是 GenStatus 永远停在 running, 这篇既进不了 listMinutesPendingGen
   * (它只看 pending/failed)、用户点重新生成又永远抢不到 —— 一篇纪要被永久锁死,
   * 且症状是"按钮点了没反应", 极难定位。running 的行必然带 UpdatedAt(就是本语句写的),
   * 所以拿它当"上次抢占时刻"是安全的。
   * @returns {Promise<{claimed,code,meetingId,attempts,currentStatus}|null|{error,httpStatus}>}
   */
  async claimMinuteGen(idOrCode) {
    const { keyS, keyN } = minuteKeyParams(idOrCode);
    if (!keyS && keyN == null) return { error: "code or id is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .query(`
          SET NOCOUNT ON;
          DECLARE @got TABLE (Id BIGINT, MeetingId BIGINT, Attempts INT);
          UPDATE dbo.${this._tbl('Minute')}
             SET GenStatus = N'running', GenAttempts = GenAttempts + 1,
                 UpdatedAt = SYSUTCDATETIME()
           OUTPUT inserted.Id, inserted.MeetingId, inserted.GenAttempts INTO @got
           WHERE ${minuteKeyWhere()}
             AND (GenStatus <> N'running'
                  OR UpdatedAt < DATEADD(minute, -30, SYSUTCDATETIME()));
          IF EXISTS (SELECT 1 FROM @got)
            SELECT CAST(1 AS BIT) AS Claimed, g.MeetingId, g.Attempts, m.Code,
                   m.GenStatus AS CurrentStatus
              FROM @got g JOIN dbo.${this._tbl('Minute')} m ON m.Id = g.Id;
          ELSE
            SELECT TOP (1) CAST(0 AS BIT) AS Claimed, m.MeetingId, m.GenAttempts AS Attempts,
                   m.Code, m.GenStatus AS CurrentStatus
              FROM dbo.${this._tbl('Minute')} m
             WHERE ${minuteKeyWhere()};`);
      const row = r.recordset?.[0];
      if (!row) return { error: `minute ${idOrCode} not found`, httpStatus: 404 };
      return {
        claimed: !!row.Claimed,
        code: row.Code ?? null,
        meetingId: row.MeetingId != null ? Number(row.MeetingId) : null,
        attempts: Number(row.Attempts ?? 0),
        currentStatus: row.CurrentStatus ?? null,
      };
    }, null);
  }

  /**
   * 回写生成结果(成功/失败)。
   *
   * 一整段是**单条 UPDATE**, 这不是风格问题: T-SQL 里同一语句的所有右值取到的都是
   * 更新前的旧值, 所以下面四处 `ContentSource <> N'manual'` 判的是同一个时刻的状态。
   * 若拆成"先 UPDATE ContentSource 再 UPDATE Content", 第二句看到的就是已被第一句改掉
   * 的值, manual 保护当场失效。
   *
   * manual 的正文不能被一次误触发的重生覆盖, 这是产品拍板过的口径; 同时 ContentSource
   * 也**保持 manual 不改成 ai** —— 否则保护标记被自己擦掉, 下一次重生就会真的盖掉人工稿。
   * 这种"生成成功但仍沿用人工稿"的情况必须留痕, 否则排查时会以为回写没跑到, 所以
   * 把提示写进 GenError(而不是新加一列)。
   * @returns {Promise<{ok,code,genStatus,applied}|{error,httpStatus}|null>}
   */
  async finishMinuteGen(code, r = {}) {
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    const ok = r.ok !== false;
    return this._run(async (pool) => {
      const res = await pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .input("ok", sql.Int, ok ? 1 : 0)
        .input("content", sql.NVarChar, ok ? String(r.content ?? "") : null)
        .input("ai", sql.NVarChar(1024), ok ? clip(r.aiSummary, 1024) : null)
        .input("kw", sql.NVarChar(512), ok ? keywordsToJson(r.keywords) : null)
        // 失败原因截 500(列宽 512): 超长交给驱动会抛"字符串将被截断"而让整次回写失败,
        // 那等于把"为什么失败"这个唯一有用的信息一起丢掉, 而且失败会一直重试不成功。
        .input("err", sql.NVarChar(500), ok ? null : String(r.error ?? "生成失败(未提供原因)").slice(0, 500))
        // 成功时的"留痕"(不是错误): 超长转写的降级稿用它记下缺口, 详情页据此提示可重新生成。
        // 排在人工稿保护之后 —— 那种情况下落不下去的根本不是这次的稿子, 报"覆盖不全"是错的。
        .input("note", sql.NVarChar(500), ok ? clip(r.note, 500) : null)
        .query(`
          DECLARE @rev TABLE (
            Id BIGINT, Code NVARCHAR(32), GenStatus NVARCHAR(16), ContentSource NVARCHAR(16),
            OldCt NVARCHAR(MAX), NewCt NVARCHAR(MAX), OldKw NVARCHAR(512), NewKw NVARCHAR(512));
          UPDATE dbo.${this._tbl('Minute')}
             SET GenStatus   = CASE WHEN @ok = 1 THEN N'ready' ELSE N'failed' END,
                 Archived    = CASE WHEN @ok = 1 THEN 1 ELSE Archived END,
                 GeneratedAt = CASE WHEN @ok = 1 THEN SYSUTCDATETIME() ELSE GeneratedAt END,
                 ContentSource = CASE WHEN @ok = 1 AND ContentSource <> N'manual' THEN N'ai' ELSE ContentSource END,
                 Content       = CASE WHEN @ok = 1 AND ContentSource <> N'manual' THEN @content ELSE Content END,
                 AiSummary     = CASE WHEN @ok = 1 AND ContentSource <> N'manual' THEN @ai     ELSE AiSummary END,
                 Keywords      = CASE WHEN @ok = 1 AND ContentSource <> N'manual' THEN @kw     ELSE Keywords END,
                 GenError      = CASE WHEN @ok = 0 THEN @err
                                      WHEN ContentSource = N'manual' THEN N'kept-manual-content(人工稿未覆盖)'
                                      WHEN @note IS NOT NULL THEN @note
                                      ELSE NULL END
           OUTPUT inserted.Id, inserted.Code, inserted.GenStatus, inserted.ContentSource,
                  deleted.Content, inserted.Content, deleted.Keywords, inserted.Keywords
             INTO @rev
           WHERE ${minuteKeyWhere()};
          -- AI 回写同样留痕(Actor=AI 自动生成): 人工稿保护命中(deleted.ContentSource='manual')
          -- 或失败(@ok=0)时新旧值相等, WHERE 条件天然过滤, 不会落行。
          INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
          SELECT Id, N'content', N'update',
                 CASE WHEN LEN(OldCt) > 50000 THEN LEFT(OldCt, 50000) + N'…(超长截断)' ELSE OldCt END,
                 CASE WHEN LEN(NewCt) > 50000 THEN LEFT(NewCt, 50000) + N'…(超长截断)' ELSE NewCt END,
                 N'AI 自动生成'
            FROM @rev WHERE Id IS NOT NULL AND ISNULL(OldCt, N'') <> ISNULL(NewCt, N'');
          INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
          SELECT Id, N'keywords', N'update', OldKw, NewKw, N'AI 自动生成'
            FROM @rev WHERE Id IS NOT NULL AND ISNULL(OldKw, N'') <> ISNULL(NewKw, N'');
          SELECT Code, GenStatus, ContentSource FROM @rev;`);
      const row = res.recordset?.[0];
      if (!row) return { error: `minute ${code} not found`, httpStatus: 404 };
      return {
        ok: true,
        code: row.Code,
        genStatus: row.GenStatus,
        contentSource: row.ContentSource,
        // applied=false 明确告诉调用方"回写成功了但正文没落进去"(人工稿保护),
        // 让上游能在日志里区分这两种"成功", 而不是事后靠肉眼看页面对不对
        applied: row.ContentSource !== "manual",
      };
    }, null);
  }

  /**
   * 按 MeetingId 查该场 Minute 行的生成状态 —— 散会即时触发器(index.js 的 minuteGenerate)的判定口。
   *
   * 为什么不复用 getMinuteDetail: 那把钥匙同时认 Minute.Id 与 Meeting.Id(详情抽屉要能打开
   * "待归档"的行), 而两张表各自 IDENTITY 计号 —— 传 meetingId 有可能命中**别人**的 Minute 行,
   * 于是给一场根本不该生成的会打 LLM。这里只按 MeetingId 精确匹配(UQ_Minute_Meeting 保证 1:1)。
   *
   * 为什么不复用 listMinutesPendingGen: 它把 running 与 Archived=1 的行都滤掉了, 而 ready 的行
   * 只在"定稿后又落了足量新增转写"时才放行(见其 regenMinSegs)。调用方要能说出"这一场为什么
   * 没触发", 那些行正是被它挡掉的那批。日志里区分不开, 线上排障就只能靠猜。
   *
   * `newSegs` = 该场在 **GeneratedAt(正文生成完成时刻)** 之后又落库的链路A 转写条数, 是
   * "已定稿的正文是否已经过期"的唯一判据(见 minuteGenerate 的 regenMinSegs)。水位线取完成
   * 时刻而不是开始时刻很要紧: 生成要跑几十秒到几分钟, 期间陆续落库的迟到转写**已经**在这篇
   * 正文的素材里了, 按开始时刻算会把它们全看成新增, 于是每场长会都会自己触发一次重生成打转。
   * 未定稿(GeneratedAt IS NULL)时该列为 0 —— 没有正文可过期。
   * @returns {Promise<{exists:false}|{exists:true,code:string,genStatus:string,archived:boolean,attempts:number,generatedAt:Date|null,contentSource:string|null,newSegs:number}|null>} null = 库不可用
   */
  async getMinuteGenStateByMeeting(meetingId) {
    const mid = Number(meetingId);
    if (!Number.isFinite(mid) || mid <= 0) return { exists: false };
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("mid", sql.BigInt, mid)
        .query(`
          SELECT TOP (1) mn.Code, mn.GenStatus, mn.Archived, mn.GenAttempts, m.ServedBy, mn.GeneratedAt, mn.ContentSource,
                 CASE WHEN mn.GeneratedAt IS NULL THEN 0 ELSE (
                   SELECT COUNT(*) FROM dbo.${this._tbl('TranscriptSegment')} ts
                    WHERE ts.MeetingId = mn.MeetingId AND ts.Link = N'A' AND ts.CreatedAt > mn.GeneratedAt
                 ) END AS NewSegs
            FROM dbo.${this._tbl('Minute')} mn
            JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
            WHERE mn.MeetingId = @mid;`);
      const row = r.recordset[0];
      if (!row) return { exists: false };
      return {
        exists: true,
        code: row.Code,
        genStatus: row.GenStatus,
        archived: !!row.Archived,
        attempts: Number(row.GenAttempts ?? 0),
        servedBy: row.ServedBy ?? null,
        generatedAt: row.GeneratedAt ?? null,
        contentSource: row.ContentSource ?? null,
        newSegs: Number(row.NewSegs ?? 0),
      };
    }, null);
  }

  /**
   * 该场是否已有**链路A**的转写落库(EXISTS 探测, 不取内容)。
   *
   * 这是"无转写不投递"护栏的探针: 正文生成的第一道取材就是链路A转写(token-service 的
   * fetchTranscriptForGen 拉 /transcript 后按 link==='A' 过滤, 一段都没有就直接判失败),
   * 而转写 final 的落库天然滞后于说话 —— 在散会瞬间/转写空窗里抢跑, 下游 claim 已原子地
   * 烧掉一次 GenAttempts, 三次烧穿后这篇正文在自动路径上就永远出不来了
   * (实例: 2026-10-20 SL-20261020-73812eec, 三次尝试全烧在第一条转写落库之前)。
   *
   * @returns {Promise<boolean|null>} true=有; false=一段都没有(该拦); null=库不可用(别拦, 放行)
   */
  async hasLinkATranscript(meetingId) {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("mid", sql.BigInt, meetingId)
        .query(`
          SELECT TOP (1) 1 AS x
            FROM dbo.${this._tbl('TranscriptSegment')}
            WHERE MeetingId = @mid AND Link = N'A';`);
      return r.recordset.length > 0;
    }, null);
  }

  /**
   * 兜底扫描: 会已散、正文还没生成(或生成失败)的篇目, 交给重试循环去补。
   *
   * olderThanSec 是"刚散会的交给即时触发, 别抢": 散会瞬间 endMeeting 与即时生成任务
   * 本来就会跑, 兜底若同秒去抢会把同一篇排队两次(两次 LLM 调用、两份钱、互相覆盖)。
   *
   * owner 是本部署标识(GATEWAY_ID): 多部署共用一个库时, 只捞"无主(旧数据)或归属本部署"
   * 的场 —— 归属别家的场手里没有它的实时链路, 抢来只会在转写空窗里白烧 GenAttempts。
   * owner 为空(未配置) = 不过滤, 保持原行为。
   *
   * 无转写不捞(整条 EXISTS): 链路A一段都没有的场, 投下去下游取材必失败但 claim 已烧掉
   * 一次 GenAttempts —— 正是"无转写不投递"护栏在扫描侧的落点。转写 final 落库天然滞后
   * (迟到的 final 在散会后还会陆续进来), 留在库外等下轮, 转写一落地自然被捞起。
   *
   * 第二个 OR 分支是"**已定稿但正文已过期**"的重生通道(regenMinSegs): 一篇 ready 的正文,
   * 如果定稿之后该场又落了 regenMinSegs 条以上的链路A 转写, 说明这场会当时被**判早了**(典型是
   * 最后一个开转写的人按了静音 → 链路A 归零 → 拿会前寒暄定稿), 而正文错着比正文空着更坏 ——
   * 它看起来是好的, 没人会去点重新生成。水位线同样取 GeneratedAt(生成**完成**时刻), 所以生成
   * 过程中迟到的转写不会被算成新增; 重生成功后水位前移、条件自清, 不会每 5 分钟打一次转。
   * regenMinSegs<=0 时该分支整体关闭(只保留人工「重新生成」)。
   *
   * ⚠ Archived=0 只约束第一个分支: Archived 不是用户动作, 它由 finishMinuteGen 与 GenStatus=ready
   * 同时写入, 所以"已定稿"的行必然 Archived=1 —— 把它留在顶层会把整条重生通道焊死。
   *
   * @param {number} [opt.regenMinSegs] 重生命题的段数阈值; <=0 = 不捞已定稿的行
   * @returns {Promise<Array<{code,meetingId,room,attempts,genStatus}>|null>}
   */
  async listMinutesPendingGen({ limit = 20, olderThanSec = 60, owner = null, regenMinSegs = 0 } = {}) {
    const regen = Math.max(0, Math.trunc(Number(regenMinSegs) || 0));
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("limit", sql.Int, Math.min(200, Math.max(1, Math.trunc(Number(limit) || 20))))
        .input("olderSec", sql.Int, Math.max(0, Math.trunc(Number(olderThanSec) || 0)))
        .input("owner", sql.NVarChar(64), owner || null)
        .input("regenSegs", sql.Int, regen)
        .query(`
          SELECT TOP (@limit) mn.Code, mn.MeetingId, m.RoomName, mn.GenAttempts, mn.GenStatus
            FROM dbo.${this._tbl('Minute')} mn
            JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
            WHERE m.Status = N'ended'
              AND mn.GenStatus <> N'running'
              AND (
                    (mn.Archived = 0 AND mn.GenStatus IN (N'pending', N'failed'))
                 OR (   @regenSegs > 0
                    AND mn.GenStatus = N'ready'
                    AND mn.GeneratedAt IS NOT NULL
                    -- 人工稿不参与自动重生成: finishMinuteGen 刻意不覆盖 ContentSource='manual'
                    -- 的正文, 投下去只会白烧一次 LLM、白加一次 GenAttempts, 然后原样留着人工稿。
                    -- (纪要详情页的人工「重新生成」不经这条 SQL, 想重生成的人照样能点)
                    AND ISNULL(mn.ContentSource, N'') <> N'manual'
                    AND (SELECT COUNT(*) FROM dbo.${this._tbl('TranscriptSegment')} tn
                          WHERE tn.MeetingId = m.Id AND tn.Link = N'A' AND tn.CreatedAt > mn.GeneratedAt) >= @regenSegs
                   )
                  )
              AND m.EndedAt < DATEADD(second, -@olderSec, SYSUTCDATETIME())
              AND EXISTS (SELECT 1 FROM dbo.${this._tbl('TranscriptSegment')} ts
                           WHERE ts.MeetingId = m.Id AND ts.Link = N'A')
              AND (@owner IS NULL OR m.ServedBy IS NULL OR m.ServedBy = @owner)
            ORDER BY m.EndedAt ASC;`);
      return r.recordset.map((x) => ({
        code: x.Code,
        meetingId: Number(x.MeetingId),
        room: x.RoomName,
        attempts: Number(x.GenAttempts ?? 0),
        genStatus: x.GenStatus,
      }));
    }, null);
  }

  /**
   * 把该场实际入会过的采集端合并进参会名单(Source='joined')。
   *
   * 为什么必须做: 名单是权限判定的基准集合(见 minuteVisExpr 第 2 条), 只靠建档时手填
   * 会有两个后果 —— 补录时漏掉的人从此读不到自己参加的会(他得先申请授权, 白折腾一圈),
   * 而"谁真的在场"这件事机器本来就有记录, 没道理让人凭记忆抄一遍。
   *
   * 刻意**跳过匿名值**(user-827 / guest-xxx / 纯数字): 那是采集端标识不是人名, 进了名单
   * 就等于把一个匿名设备登记成参会人并授予正文阅读权。宁可名单少一人, 不能多一个假人。
   *
   * 另一个方向也一样要紧: 采集端自报的显示名与名单上已有的姓名不一致时, 优先折回既有行
   * (见 pickAttendeeName) —— 同一个人记两行同样是"名单错了", 而且它会虚增"出席(N)"。
   * 折叠的条数随结果一并回传(`folded`), 不静默。
   * @returns {Promise<{ok,code,added,folded,skipped,merged}|{error,httpStatus}|null>}
   */
  async mergeMinuteAttendeesFromParticipants(code) {
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const m = await pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .query(`
          -- 刻意不写成 "mn.Id AS MinuteId": 下面两处都用 minute.Id, 别名叫成别的名字会让
          -- Number(undefined) = NaN 一路传成 NULL, 于是"取入会记录"的子查询一行也匹配不上、
          -- 而 INSERT 又因 MinuteId NOT NULL 报错 —— 最难发现的一种静默失效。
          SELECT mn.Id, mn.Code
            FROM dbo.${this._tbl('Minute')} mn
            WHERE ${minuteKeyWhere("mn.")};`);
      const minute = m.recordset[0];
      if (!minute) return { error: `minute ${code} not found`, httpStatus: 404 };
      const ps = await pool
        .request()
        .input("mid", sql.BigInt, Number(minute.Id))
        .query(`
          SELECT p.Participant, p.DisplayName
            FROM dbo.${this._tbl('MeetingParticipant')} p
            WHERE p.MeetingId = (SELECT mn.MeetingId FROM dbo.${this._tbl('Minute')} mn WHERE mn.Id = @mid)
            ORDER BY p.Id;`);
      // 名单上已有的姓名: 用来把"同一个采集端的不同写法"折回既有行, 见 pickAttendeeName。
      // **这里绝不能再加 Source<>'excluded' 过滤** —— 被人工剔除的人的名字必须继续留在这个集合里:
      // 剔除只改 Source、行还在, 名字不在集合中 -> pickAttendeeName 认定"名单里没此人" -> 走
      // INSERT -> 撞 UQ_MA_Minute_Name -> 本端点 500; 而调用方(token-service 生成正文的收尾)
      // 对 merge 失败只 console.warn 不回滚, 症状会退化成"每次生成完名单都没并上、新入会者全体
      // 没有阅读权", 日志里只剩一行 warn。"不复活"靠的是下游所有读数/授权判据都过 attendeeActive,
      // 不是靠在这里把人藏起来。
      const as = await pool
        .request()
        .input("mid2", sql.BigInt, Number(minute.Id))
        .query(`SELECT Name FROM dbo.${this._tbl('MinuteAttendee')} WHERE MinuteId = @mid2`);
      const rosterNames = new Set(as.recordset.map((r) => String(r.Name ?? "").trim()).filter(Boolean));
      // 采集端标识优先, 退回显示名; 同名多次入会只留一条(@in 的 Name 是主键, 天然去重)
      const byName = new Map();
      let skipped = 0;
      let folded = 0;
      for (const p of ps.recordset) {
        const dn = clip(p.DisplayName, 128);
        const name = pickAttendeeName({ displayName: p.DisplayName, participant: p.Participant, rosterNames });
        if (!name) {
          skipped += 1;
          continue;
        }
        // 显示名与本行的最终写法不一致: 要么折回名单里的既有姓名, 要么因为它是库外写进来的
        // 截断值而被标识顶掉(见 pickAttendeeName)。两种都是"同一个人的另一种记法没多出一行"。
        if (dn && name !== dn) folded += 1;
        if (!byName.has(name)) byName.set(name, clip(p.Participant, 64));
      }
      const list = Array.from(byName, ([name, userId]) => ({
        name,
        role: "attendee",
        dept: null,
        companyKey: null,
        userId,
        source: "joined",
      }));
      const added = await this._upsertAttendees(pool, Number(minute.Id), list, { curated: false });
      if (folded) {
        // 折叠不报错, 但必须留痕: 它改的是"谁在场"这个事实的记法, 静默做掉就等于宣称
        // 名单本来就对(实测的 过/过申 那一次正是无声发生的, 直到有人对着"出席(2)"发问)
        console.log(`[attendee-merge] ${minute.Code} 折叠 ${folded} 条重名采集端(显示名与名单已有姓名不同, 未新增行)`);
      }
      return { ok: true, code: minute.Code, added, folded, skipped, merged: list.length };
    }, null);
  }

  /**
   * 编辑出席名单: 加入 / 剔除 / 恢复(增量, 超管与主持人可用, 闸门在 token-service)。
   *
   * 为什么收**增量**而不是"期望全量名单": MinuteAttendee 没有任何版本列/时间戳能支撑
   * 乐观锁, 全量覆盖等于"后保存者整片抹掉前者的改动且系统无法察觉"。增量以行主键为单位,
   * 两个人同时加不同的人互不覆盖、同一个人被删两次第二次影响 0 行 —— 这是无版本列的表上
   * 唯一能得到的合流语义。diff 由前端算(只有它知道基线), 服务端逐条落库、绝不重算。
   *
   * 为什么剔除是 `Source='excluded'` 而不是 DELETE: 见 attendeeActive 的注释。行留着才带着
   * 姓名/工号/部门, "恢复"只是一条 UPDATE, 不必再去门户查一遍人。
   *
   * 剔除按 Id 而不是按姓名: 唯一约束是 (MinuteId, Name), 表结构本身只能表达"同名一人",
   * 按姓名剔除会把 A 的钉子钉到 B 上(重名同事是真实存在的场景)。
   *
   * @param {string|number} code 纪要 code 或 Id
   * @param {{add?:Array,removeIds?:number[],restoreIds?:number[]}} p
   * @returns {Promise<object|null>} {ok, added, removed, restored, skippedAdd, hostProtected,
   *                                  revokedGrants, attendees, attendeeCount}
   */
  async setMinuteAttendees(code, { add = [], removeIds = [], restoreIds = [], operator = null } = {}) {
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    const toIds = (v) => (Array.isArray(v) ? v.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0) : []);
    const rms = Array.from(new Set(toIds(removeIds)));
    const rss = Array.from(new Set(toIds(restoreIds)));
    // 加入行必须带工号 —— 名单是阅读权的基准集合, 没有工号的行会把权限判定压回"按姓名匹配",
    // 正是 #247 那次塌行的成因。手输外部人名是刻意不支持的(由 token-service 对着门户目录复验)。
    const adds = [];
    const bad = [];
    for (const raw of Array.isArray(add) ? add.slice(0, 200) : []) {
      const name = clip(raw?.name, 128);
      const employeeId = clip(raw?.employeeId, 64);
      if (!name || !employeeId) { bad.push({ name: name ?? null, reason: "name 与 employeeId 均为必填" }); continue; }
      adds.push({
        name,
        employeeId,
        dept: clip(raw?.dept, 128),
        companyKey: clip(raw?.companyKey, 32),
        userId: clip(raw?.userId, 64),
      });
    }
    if (bad.length) return { error: "add[] 存在缺工号的行(只能从组织架构选人)", httpStatus: 400, invalid: bad };

    return this._run(async (pool) => {
      const m = await pool.request().input("keyS", sql.NVarChar(32), keyS).input("keyN", sql.BigInt, keyN)
        .query(`SELECT mn.Id, mn.Code FROM dbo.${this._tbl('Minute')} mn WHERE ${minuteKeyWhere("mn.")};`);
      const minute = m.recordset[0];
      if (!minute) return { error: `minute ${code} not found`, httpStatus: 404 };
      const mid = Number(minute.Id);

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        // 1) 剔除。`Role <> N'host'` 是服务端硬挡: 主持人行是"主办人永远读得到自己那场"
        //    的最后一道保障, 不能只靠前端不给 × 号。OUTPUT 的 deleted.Source 是**改之前**的值,
        //    用它区分"这次真被剔除"与"本来就是剔除态"(后者不该重复撤权、也不该计一次删除)。
        let removed = [];
        let hostProtected = 0;
        if (rms.length) {
          const rr = await new sql.Request(tx)
            .input("mid", sql.BigInt, mid)
            .query(`
              UPDATE dbo.${this._tbl('MinuteAttendee')}
                 SET Source = N'excluded'
                OUTPUT deleted.Id, deleted.Name, deleted.EmployeeId, deleted.Source AS WasSource
                WHERE MinuteId = @mid AND Id IN (${rms.join(",")}) AND Role <> N'host';`);
          // 受保护的行数只能数"确实是本篇主持人行"的那些。用「请求数 - 实改行数」当它是错的:
          // 一个早被删掉的 Id、或别人那场里的 Id 也会被算成"主持人行受保护", 然后原样写进
          // 审计 detail —— 审计里出现一句没发生过的"主持人被保护", 比不记更糟。
          const asked = await new sql.Request(tx)
            .input("mid", sql.BigInt, mid)
            .query(`SELECT Id, Role FROM dbo.${this._tbl('MinuteAttendee')}
                     WHERE MinuteId = @mid AND Id IN (${rms.join(",")}) AND Role = N'host';`);
          hostProtected = asked.recordset?.length ?? 0;
          removed = rr.recordset.filter((x) => x.WasSource !== "excluded");
          // 剔除留痕: 每个真被剔除的人一行, OldValue=姓名(NewValue 留空表达"从有到无")。
          for (const p of removed) {
            await new sql.Request(tx)
              .input("mid", sql.BigInt, mid)
              .input("nm", sql.NVarChar(128), clip(p.Name, 128))
              .input("op", sql.NVarChar(128), clip(operator, 128))
              .query(`INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
                      VALUES (@mid, N'attendees', N'remove', @nm, NULL, NULLIF(@op, N''));`);
          }
        }

        // 2) 剔除即收回"通过显式授权拿到的那条路": 只改门单会留下"嘴上移除、实际还看得见"。
        //    撤权 = 物理删行(见 revokeAccessGrant 的注释: 这张表只表达"现在谁能读")。
        //    通知**留到 commit 之后**再写 —— 它失败不该把整个名单编辑回滚掉。
        const revokedGrants = [];
        for (const p of removed) {
          const who = clip(p.Name, 128);
          if (!who) continue;
          const g = await new sql.Request(tx)
            .input("mid", sql.BigInt, mid)
            .input("who", sql.NVarChar(128), who)
            .query(`
              DELETE g OUTPUT deleted.Id, deleted.Grantee
                FROM dbo.${this._tbl('AccessGrant')} g
               WHERE g.MinuteId = @mid AND g.Grantee = @who;`);
          if ((g.recordset?.length ?? 0) > 0) {
            revokedGrants.push({ name: who, count: g.recordset.length });
            // 剔除联动撤权也是授权变更, 同样留痕 —— 否则修改记录里只见"移出名单",
            // 看不出"他那份显式授权也跟着没了", 权限审计就断在这一环。
            await new sql.Request(tx)
              .input("mid", sql.BigInt, mid)
              .input("who", sql.NVarChar(128), who)
              .input("op", sql.NVarChar(128), clip(operator, 128))
              .query(`INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
                      VALUES (@mid, N'access_grant', N'remove', @who, NULL, NULLIF(@op, N''));`);
          }
        }

        // 3) 恢复: excluded -> manual。只认本次点名且确实是剔除态的行。
        let restored = 0;
        if (rss.length) {
          const r2 = await new sql.Request(tx)
            .input("mid", sql.BigInt, mid)
            .query(`
              UPDATE dbo.${this._tbl('MinuteAttendee')}
                 SET Source = N'manual'
                OUTPUT deleted.Name
                WHERE MinuteId = @mid AND Id IN (${rss.join(",")}) AND Source = N'excluded';`);
          restored = r2.recordset?.length ?? 0;
          // 恢复留痕: 与"移出名单"对偶, NewValue=姓名(Action=restore, 前端译作"重新加入")。
          for (const p of r2.recordset ?? []) {
            await new sql.Request(tx)
              .input("mid", sql.BigInt, mid)
              .input("nm", sql.NVarChar(128), clip(p.Name, 128))
              .input("op", sql.NVarChar(128), clip(operator, 128))
              .query(`INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
                      VALUES (@mid, N'attendees', N'restore', NULL, @nm, NULLIF(@op, N''));`);
          }
        }

        // 4) 加入。三种落点分开写, 因为它们的语义完全不同:
        //    同名活跃行 -> 只补 NULL 字段(已在名单里, 不改 Source/Role, 免得把 host 行改成 attendee);
        //    同名剔除行 -> 回到 manual 并以本次选择刷新工号/部门("重新选入"就是人工决定的新事实);
        //    无同名行   -> INSERT manual/attendee。
        //    不复用 _upsertAttendees: 它两支都不碰 Source(那是它作为"机器并入"的正确行为),
        //    而 curated=true 那支会无条件覆盖 Role, 正好毁掉上面第一条的保护。
        //    剔除先于加入执行: 同一次保存里对同一个人既删又加, 净结果是"留在名单、但显式授权
        //    已被撤"。前端按基线算 diff 不会产生这种输入, 不为此加特例。
        let added = 0;
        if (adds.length) {
          const req = new sql.Request(tx)
            .input("mid", sql.BigInt, mid)
            .input("op", sql.NVarChar(128), clip(operator, 128));
          adds.forEach((a, i) => {
            req
              .input(`n${i}`, sql.NVarChar(128), a.name)
              .input(`e${i}`, sql.NVarChar(64), a.employeeId)
              .input(`d${i}`, sql.NVarChar(128), a.dept)
              .input(`c${i}`, sql.NVarChar(32), a.companyKey)
              .input(`u${i}`, sql.NVarChar(64), a.userId);
          });
          const values = adds.map((_, i) => `(@n${i}, @e${i}, @d${i}, @c${i}, @u${i})`).join(",\n       ");
          const rs2 = (await req.query(`
            SET NOCOUNT ON;
            DECLARE @in TABLE (Name NVARCHAR(128) NOT NULL PRIMARY KEY, EmployeeId NVARCHAR(64) NULL,
                               Dept NVARCHAR(128) NULL, CompanyKey NVARCHAR(32) NULL, UserId NVARCHAR(64) NULL);
            DECLARE @revAdd TABLE (Name NVARCHAR(128), Kind NVARCHAR(8));
            INSERT INTO @in (Name, EmployeeId, Dept, CompanyKey, UserId) VALUES
             ${values};
            -- 计数必须在写之前取: UPDATE 之后再也分不出"新增一行"与"命中已有行"。
            DECLARE @added INT = (SELECT COUNT(*) FROM @in i
                                   WHERE NOT EXISTS (SELECT 1 FROM dbo.${this._tbl('MinuteAttendee')} a
                                                      WHERE a.MinuteId = @mid AND a.Name = i.Name));
            UPDATE a SET a.Source = N'manual',
                         a.EmployeeId = ISNULL(i.EmployeeId, a.EmployeeId),
                         a.Dept = ISNULL(i.Dept, a.Dept),
                         a.CompanyKey = ISNULL(i.CompanyKey, a.CompanyKey),
                         a.UserId = ISNULL(i.UserId, a.UserId)
              OUTPUT inserted.Name, N'restore' INTO @revAdd (Name, Kind)
              FROM dbo.${this._tbl('MinuteAttendee')} a JOIN @in i ON i.Name = a.Name
             WHERE a.MinuteId = @mid AND a.Source = N'excluded';
            UPDATE a SET a.EmployeeId = ISNULL(a.EmployeeId, i.EmployeeId),
                         a.Dept = ISNULL(a.Dept, i.Dept),
                         a.CompanyKey = ISNULL(a.CompanyKey, i.CompanyKey),
                         a.UserId = ISNULL(a.UserId, i.UserId)
              FROM dbo.${this._tbl('MinuteAttendee')} a JOIN @in i ON i.Name = a.Name
             WHERE a.MinuteId = @mid AND a.Source <> N'excluded';
            INSERT INTO dbo.${this._tbl('MinuteAttendee')}
                  (MinuteId, Name, Role, Dept, CompanyKey, UserId, EmployeeId, Source)
            OUTPUT inserted.Name, N'add' INTO @revAdd (Name, Kind)
            SELECT @mid, i.Name, N'attendee', i.Dept, i.CompanyKey, i.UserId, i.EmployeeId, N'manual'
              FROM @in i
             WHERE NOT EXISTS (SELECT 1 FROM dbo.${this._tbl('MinuteAttendee')} a
                                WHERE a.MinuteId = @mid AND a.Name = i.Name);
            -- 出席变更留痕: 只记真改了名单成员资格的两支(真新增/重新选入);
            -- 同名活跃行只补字段的那支不记 —— 名单里"他本来就在", 不算变更。
            INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
            SELECT @mid, N'attendees', Kind, NULL, Name, NULLIF(@op, N'') FROM @revAdd;
            SELECT @added AS Added;`)).recordsets;
          added = Number(rs2[rs2.length - 1]?.[0]?.Added ?? 0);
        }

        // 5) 回读全量, 与 getMinuteDetail 同一套 DTO / 同一口径(活跃行才是 attendees)
        const back = await new sql.Request(tx)
          .input("mid", sql.BigInt, mid)
          .query(`
            SELECT Id, Name, Role, Dept, CompanyKey, UserId, EmployeeId, Source
              FROM dbo.${this._tbl('MinuteAttendee')} WHERE MinuteId = @mid
             ORDER BY CASE WHEN Role = N'host' THEN 0 ELSE 1 END, Id;`);
        const all = (back.recordset ?? []).map(toAttendeeDto);
        await tx.commit();

        // 提交后再补通知: 撤销删的是授权行, 这条收件是被撤销人知道自己被撤的唯一入口。
        for (const g of revokedGrants) {
          try {
            await pool.request()
              .input("mid", sql.BigInt, mid)
              .input("recipient", sql.NVarChar(128), g.name)
              .query(`
                INSERT INTO dbo.${this._tbl('Notification')}
                      (Recipient, Type, MinuteId, Code, Title)
                SELECT @recipient, N'access_revoked', @mid, mn.Code, m.Title
                  FROM dbo.${this._tbl('Minute')} mn
                  JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
                 WHERE mn.Id = @mid;`);
          } catch (e) {
            console.warn(`[notification] 名单剔除的撤权通知写入失败(${minute.Code} / ${g.name}): ${e.message}`);
          }
        }

        return {
          ok: true,
          code: minute.Code,
          added,
          removed: removed.length,
          restored,
          hostProtected,
          revokedGrants,
          attendeeCount: all.filter((a) => a.source !== "excluded").length,
          attendees: all.filter((a) => a.source !== "excluded"),
          excludedAttendees: all.filter((a) => a.source === "excluded"),
        };
      } catch (e) {
        await tx.rollback().catch(() => {});
        throw e;
      }
    }, null);
  }

  /**
   * 查阅申请的**全库**状态计数(集团概览的「查阅授权」数据卡用)。
   * 刻意不带任何 viewer/isAdmin 谓词: 概览要的是"所有人的数据", 而按人收敛后的行集数不出这个数。
   * 只回四个聚合数字、不回任何单子明细 —— 明细仍要走向个人收敛的 listAccessRequests,
   * 谁也别想靠反复调这个接口把别人的申请单一条条拼出来。
   * @returns {Promise<{pending:number,approved:number,rejected:number,total:number}|null>}
   */
  async accessRequestStats() {
    return this._run(async (pool) => {
      const r = await pool.request().query(`
        SET NOCOUNT ON;
        SELECT SUM(CASE WHEN Status = N'pending' THEN 1 ELSE 0 END)                       AS Pending,
               SUM(CASE WHEN Status = N'approved' THEN 1 ELSE 0 END)                      AS Approved,
               SUM(CASE WHEN Status IN (N'rejected', N'cancelled') THEN 1 ELSE 0 END)     AS Rejected,
               COUNT(*)                                                                   AS Total
          FROM dbo.${this._tbl('AccessRequest')};`);
      const row = r.recordset?.[0] ?? {};
      return {
        pending: Number(row.Pending ?? 0),
        approved: Number(row.Approved ?? 0),
        rejected: Number(row.Rejected ?? 0),
        total: Number(row.Total ?? 0),
      };
    }, null);
  }

  /**
   * 查阅申请列表(审批页)。
   *
   * 权限在这里判的是"**能不能批**", 不是"能不能读这篇":
   *   管理员 / 该会主持人 / 该场名单内的人 可以出现在列表里, 外加"自己提的申请"
   *   (申请人要能看到自己申请到哪一步了, 否则只会退化成反复提交)。
   * 非管理员拿到别人的待批单也无害 —— decideAccessRequest 里还会再判一次。
   * 但反过来不能漏: 只在这里过滤而 decide 不判, 就等于"列表看不到 = 没有这道门",
   * 任何人直接 POST /access-requests/123/decide 就能给自己授权。
   * @param {string} [requester] 再收窄到"某人提的申请"。可见范围谓词照旧叠加在上面,
   *   所以这不是越权读别人的台账: 调用方本来就看得见的行才会被数进来。它存在的理由只有一个
   *   —— /stats 的 mineTotal 要的是"我提过几笔(含已处理)", 让调用方拉一页回来自己筛会把
   *   超过扫描窗口的历史申请漏掉, 而 total 必须是准数(KPI 与点进去的列表对不上是最先
   *   被发现的那类错)。
   * @returns {Promise<{total,page,pageSize,items}|null>}
   */
  async listAccessRequests({ status, viewer, viewerEmployeeId, isAdmin, requester, page = 1, pageSize = 20 } = {}) {
    return this._run(async (pool) => {
      const size = Math.min(200, Math.max(1, Math.trunc(Number(pageSize) || 20)));
      const cur = Math.max(1, Math.trunc(Number(page) || 1));
      // 待批优先: 审批页的第一用途是"还有什么没处理", 而不是按时间平铺。
      // 已处理的历史沉在下面, 靠 status 筛选器去看。
      const pageSql = `
        ORDER BY CASE WHEN r.Status = N'pending' THEN 0 ELSE 1 END, r.CreatedAt DESC, r.Id DESC
        OFFSET @off ROWS FETCH NEXT @size ROWS ONLY`;
      const rs = (await pool
        .request()
        .input("off", sql.Int, (cur - 1) * size)
        .input("size", sql.Int, size)
        .input("viewer", sql.NVarChar(128), clip(viewer, 128))
        .input("viewerEmployeeId", sql.NVarChar(64), clip(viewerEmployeeId, 64))
        .input("isAdmin", sql.Int, isAdmin ? 1 : 0)
        .input("status", sql.NVarChar(16), ["pending", "approved", "rejected", "cancelled"].includes(status) ? status : null)
        .input("requester", sql.NVarChar(128), clip(requester, 128))
        .query(`
          SET NOCOUNT ON;
          DECLARE @rows TABLE (
            Id BIGINT NOT NULL, MinuteId BIGINT NOT NULL, Code NVARCHAR(32) NULL,
            Title NVARCHAR(256) NULL, RoomName NVARCHAR(128) NOT NULL, Host NVARCHAR(128) NULL,
            CompanyKey NVARCHAR(32) NULL, StartedAt DATETIME2(3) NOT NULL,
            Requester NVARCHAR(128) NOT NULL, Reason NVARCHAR(512) NOT NULL,
            AccessLevel NVARCHAR(8) NOT NULL,
            Status NVARCHAR(16) NOT NULL, Approver NVARCHAR(128) NULL,
            ApproveComment NVARCHAR(512) NULL, DecidedAt DATETIME2(3) NULL, CreatedAt DATETIME2(3) NOT NULL
          );
          INSERT INTO @rows
            SELECT ar.Id, ar.MinuteId, mn.Code, m.Title, m.RoomName, m.Host, mn.CompanyKey, m.StartedAt,
                   ar.Requester, ar.Reason, ar.AccessLevel, ar.Status, ar.Approver, ar.ApproveComment, ar.DecidedAt, ar.CreatedAt
            FROM dbo.${this._tbl('AccessRequest')} ar
            JOIN dbo.${this._tbl('Minute')} mn ON mn.Id = ar.MinuteId
            JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
            WHERE (@status IS NULL OR ar.Status = @status)
              -- requester 是"再收窄一格"的过滤器, 与下面的可见范围是 AND 关系:
              -- 它只能在"本来就能看见"的行集里再挑, 不能反过来当通行证用。
              AND (@requester IS NULL OR ar.Requester = @requester)
              AND (@isAdmin = 1
                   OR ar.Requester = @viewer
                   OR ${personMatch("m.Host", "m.HostEmployeeId")}
                   OR EXISTS (SELECT 1 FROM dbo.${this._tbl('MinuteAttendee')} a
                               WHERE a.MinuteId = mn.Id AND ${personMatch("a.Name", "a.EmployeeId")}
                                 AND ${attendeeActive("a")}));
          SELECT COUNT(*) AS Total FROM @rows;
          -- 两处都必须给表变量起别名 r: pageSql 里引用的是 r.Status / r.CreatedAt / r.Id,
          -- 写成 FROM @rows 会让整批编译失败("The multi-part identifier r.Id could not be
          -- bound"), 症状是审批页永远查不出任何申请。
          --
          -- GrantedLevel 是「这个人**现在**对这篇是几级」, 不是「这次申请批成了几级」:
          -- 按 (MinuteId, Grantee=申请人) 关联而不是 SourceRequestId —— 一个人重复申请过
          -- 两次时, upsert 只留一行且 SourceRequestId 指向最新那次, 按它关联会让**第一次**
          -- 那张已批准的旧单显示成"授权已撤销", 而这人其实读得好好的。
          -- 审批页要回答的是"我给出去的权利还在不在", 当前生效级别才是对的读数。
          SELECT r.Id, r.MinuteId, r.Code, r.Title, r.RoomName, r.Host, r.CompanyKey, r.StartedAt,
                 r.Requester, r.Reason, r.AccessLevel, r.Status, r.Approver, r.ApproveComment, r.DecidedAt, r.CreatedAt,
                 ag.AccessLevel AS GrantedLevel
            FROM @rows r
            LEFT JOIN dbo.${this._tbl('AccessGrant')} ag
                   ON ag.MinuteId = r.MinuteId AND ag.Grantee = r.Requester
                  AND (ag.ExpiresAt IS NULL OR ag.ExpiresAt > SYSUTCDATETIME())
            ${pageSql};
          -- 名单随当页申请一起带回: 审批人要判断的是"这人该不该看到这篇",
          -- 而最有用的依据就是"谁在那场会上"(逐个 MinuteId 再查一次会打成 N 次往返)。
          SELECT a.MinuteId, a.Name, a.Role
            FROM dbo.${this._tbl('MinuteAttendee')} a
            JOIN (SELECT r.MinuteId FROM @rows r ${pageSql}) p ON p.MinuteId = a.MinuteId
            -- 审批人看到的"谁在那场会上"同样不该包含被剔除者: 拿它比姓名判 canDecide 的
            -- 那条路径(token-service)会因此把已被剔除的人当成"名单里的人"。
            WHERE ${attendeeActive("a")}
            ORDER BY a.MinuteId, a.Id;`)).recordsets;
      const names = new Map();
      // 本批恰好 3 个结果集(SET NOCOUNT ON 之后只有 SELECT 产生): [0]总数 [1]当页行 [2]名单。
      // 按下标取用很脆, 加一条 SELECT 就得同步改这里 —— 所以逐条标注。
      for (const a of rs[2] ?? []) {
        const k = Number(a.MinuteId);
        if (!names.has(k)) names.set(k, []);
        names.get(k).push(a.Name);
      }
      const items = (rs[1] ?? []).map((r) => ({
        id: Number(r.Id),
        minuteId: Number(r.MinuteId),
        code: r.Code ?? null,
        title: r.Title ?? null,
        roomName: r.RoomName,
        host: r.Host ?? null,
        companyKey: r.CompanyKey ?? null,
        startedAt: r.StartedAt,
        requester: r.Requester,
        reason: r.Reason,
        // 申请诉求的级别 vs 当前生效级别(null = 未批准 / 授权已撤销)
        accessLevel: accessLevelOf(r.AccessLevel),
        grantedLevel: r.GrantedLevel == null ? null : accessLevelOf(r.GrantedLevel),
        status: r.Status,
        approver: r.Approver ?? null,
        approveComment: r.ApproveComment ?? null,
        decidedAt: r.DecidedAt ?? null,
        createdAt: r.CreatedAt,
        attendees: names.get(Number(r.MinuteId)) ?? [],
      }));
      return { total: Number(rs[0]?.[0]?.Total ?? 0), page: cur, pageSize: size, items };
    }, null);
  }

  /**
   * 提一笔查阅申请。
   *
   * 幂等靠"同一 Requester 对同一篇只留一条 pending": 没有这道保护, 用户连点五次申请
   * 审批页就出现五条一样的待批单, 批一条、余下四条永远挂着(且每条都可能被重复批准,
   * 生成四条一样的 AccessGrant)。已出结果的申请允许再提(情况会变), 不拦。
   *
   * `level`('read'|'write') 只是**诉求**, 不产生任何权利; 权利由审批人决定并落在
   *   AccessGrant.AccessLevel 上(见 decideAccessRequest 的 grantLevel)。
   * 复用那条 pending 时把诉求改写成最新一次的: 先点了只读、发现要改稿又改点读写,
   *   若这里不改写, 审批人看到的仍是"只读", 申请人却以为自己申请到了读写 ——
   *   两边都对不上, 而这一步不碰任何权利, 改写它是安全的。
   * @returns {Promise<{ok,id,minuteId,code,status,level,reused}|{error,httpStatus}|null>}
   */
  async createAccessRequest({ code, requester, reason, level } = {}) {
    const req = clip(requester, 128);
    // 理由选填: 空白归一成空串 —— Reason 列 NOT NULL(建表在先, 不为选填做 schema 迁移),
    // 空串即可满足; 卡片渲染对空理由已有 fallback。
    const why = clip(reason, 500) || "";
    const lvl = accessLevelOf(level);
    if (!req) return { error: "requester is required", httpStatus: 400 };
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const m = await pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .query(`SELECT TOP (1) Id, Code FROM dbo.${this._tbl('Minute')} WHERE ${minuteKeyWhere()} ORDER BY Id;`);
      const minute = m.recordset[0];
      if (!minute) return { error: `minute ${code} not found`, httpStatus: 404 };
      const dup = await pool
        .request()
        .input("mid", sql.BigInt, Number(minute.Id))
        .input("req", sql.NVarChar(128), req)
        .query(`
          SELECT TOP (1) Id, Status, AccessLevel, CreatedAt FROM dbo.${this._tbl('AccessRequest')}
            WHERE MinuteId = @mid AND Requester = @req AND Status = N'pending' ORDER BY Id DESC;`);
      if (dup.recordset.length) {
        const held = dup.recordset[0];
        const cur = accessLevelOf(held.AccessLevel);
        if (cur !== lvl) {
          await pool
            .request()
            .input("id", sql.BigInt, Number(held.Id))
            .input("lvl", sql.NVarChar(8), lvl)
            .query(`UPDATE dbo.${this._tbl('AccessRequest')} SET AccessLevel = @lvl WHERE Id = @id AND Status = N'pending';`);
        }
        return {
          ok: true, reused: true,
          id: Number(held.Id),
          minuteId: Number(minute.Id), code: minute.Code,
          status: held.Status,
          level: lvl,
          createdAt: held.CreatedAt,
        };
      }
      const ins = await pool
        .request()
        .input("mid", sql.BigInt, Number(minute.Id))
        .input("req", sql.NVarChar(128), req)
        .input("why", sql.NVarChar(500), why)
        .input("lvl", sql.NVarChar(8), lvl)
        .query(`
          INSERT INTO dbo.${this._tbl('AccessRequest')} (MinuteId, Requester, Reason, AccessLevel)
          OUTPUT inserted.Id, inserted.CreatedAt
          VALUES (@mid, @req, @why, @lvl);`);
      return {
        ok: true, reused: false,
        id: Number(ins.recordset[0].Id),
        minuteId: Number(minute.Id), code: minute.Code,
        status: "pending",
        level: lvl,
        createdAt: ins.recordset[0].CreatedAt,
      };
    }, null);
  }

  /**
   * 审批一笔申请。
   *
   * 审批权在这里**再判一次**(不能只靠列表过滤 —— 列表是"给你看的视图", 不是访问控制):
   * 管理员 / 该会主持人 / 该场名单内的人可批, 否则 403。
   *
   * 批准走一个事务: AccessRequest 置 approved 与 AccessGrant upsert 必须同生同死。
   * 分开提交时, 中间任何一步失败都会留下"申请显示已批准但没有任何授权"的状态 ——
   * 申请人刷新页面发现还是读不到, 而审批页显示"已处理"不会再去看它。
   *
   * UPDATE 带 `Status = N'pending'` 条件: 两个审批人同时点(一个批一个拒)时只有先到的
   * 那个生效, 后到的拿到 409 而不是把自己的结论盖上去。
   *
   * `grantLevel`('read'|'write') 是**审批人最终给的级别**, 与申请单上的诉求可以不一致
   * (只给读、不给改是常态)。缺省按 'read' —— 漏传只会少给权利, 绝不会多给。
   * 落库时 UPDATE 分支同样重写这一列: 一个人先拿到只读、后来被批成读写, 若只在新建时
   * 写级别, 那条老授权行会永远停在 read, 症状是"批过读写却仍改不了"。
   * @returns {Promise<{ok,id,status,grantee,granted,accessLevel}|{error,httpStatus}|null>}
   */
  async decideAccessRequest({
    id, approver, approverEmployeeId, decision, comment, grantee, isAdmin = false, grantLevel,
  } = {}) {
    const rid = Number(id);
    const by = clip(approver, 128);
    const dec = String(decision ?? "").trim().toLowerCase();
    const approve = dec === "approve" || dec === "approved";
    const reject = dec === "reject" || dec === "rejected";
    const lvl = accessLevelOf(grantLevel);
    if (!Number.isInteger(rid) || rid <= 0) return { error: "id is required", httpStatus: 400 };
    if (!by) return { error: "approver is required", httpStatus: 400 };
    if (!approve && !reject) return { error: "decision must be approve or reject", httpStatus: 400 };
    return this._run(async (pool) => {
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        const cur = await new sql.Request(tx)
          .input("id", sql.BigInt, rid)
          .input("approver", sql.NVarChar(128), by)
          .input("approverEmployeeId", sql.NVarChar(64), clip(approverEmployeeId, 64))
          .input("isAdmin", sql.Int, isAdmin ? 1 : 0)
          .query(`
            SELECT TOP (1) ar.Id, ar.MinuteId, ar.Requester, ar.Status, mn.Code, m.Host, m.Title,
                   CASE WHEN @isAdmin = 1 OR ${personMatch("m.Host", "m.HostEmployeeId", "@approver", "@approverEmployeeId")}
                             OR EXISTS (SELECT 1 FROM dbo.${this._tbl('MinuteAttendee')} a
                                         WHERE a.MinuteId = mn.Id AND ${personMatch("a.Name", "a.EmployeeId", "@approver", "@approverEmployeeId")}
                                           -- 不加这条, 被主持人剔除的人仍能自批自己的查阅申请
                                           -- (= 删人的动作反过来给了他一条提权路径)
                                           AND ${attendeeActive("a")}
                                        )
                        THEN 1 ELSE 0 END AS Can
              FROM dbo.${this._tbl('AccessRequest')} ar
              JOIN dbo.${this._tbl('Minute')} mn ON mn.Id = ar.MinuteId
              JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
              WHERE ar.Id = @id;`);
        const row = cur.recordset[0];
        if (!row) { await tx.rollback(); return { error: `access request ${rid} not found`, httpStatus: 404 }; }
        if (!Number(row.Can)) {
          await tx.rollback();
          return { error: "not authorized to decide this request", httpStatus: 403 };
        }
        if (row.Status !== "pending") {
          await tx.rollback();
          // 409 而不是 200: 幂等地"再批一次"听起来无害, 但第二个审批人必须知道自己那一下
          // 没生效, 否则会以为自己的结论落库了(两个审批人隔着电话给出相反结论即此)。
          await tx.rollback().catch(() => {});
          return { error: `request already ${row.Status}`, httpStatus: 409, status: row.Status };
        }
        const upd = await new sql.Request(tx)
          .input("id", sql.BigInt, rid)
          .input("approver", sql.NVarChar(128), by)
          .input("comment", sql.NVarChar(500), clip(comment, 500))
          .input("status", sql.NVarChar(16), approve ? "approved" : "rejected")
          .query(`
            UPDATE dbo.${this._tbl('AccessRequest')}
               SET Status = @status, Approver = @approver, ApproveComment = @comment,
                   DecidedAt = SYSUTCDATETIME()
             OUTPUT inserted.Status
             WHERE Id = @id AND Status = N'pending';`);
        if (!upd.recordset.length) {
          await tx.rollback();
          return { error: "request already decided", httpStatus: 409 };
        }
        let granted = false;
        const who = clip(grantee, 128) ?? row.Requester;
        if (approve && who) {
          // 先 UPDATE 再 INSERT, 不用 MERGE: MERGE 在这个引擎上有过一堆优化器问题,
          // 而 UQ_AG_Minute_Grantee 保证同一 (MinuteId,Grantee) 只有一行, 两条语句足够。
          // 两条语句的 OUTPUT 都必须汇进同一个 @x 再一次性 SELECT: 直接看 recordset 拿到的
          // 只是**第一个**结果集(UPDATE 没匹配到时是空集), 于是明明插入了授权行却报
          // granted:false —— 调用方据此以为授权失败, 而权限其实已经放开了。
          const g = await new sql.Request(tx)
            .input("mid", sql.BigInt, Number(row.MinuteId))
            .input("who", sql.NVarChar(128), who)
            .input("by", sql.NVarChar(128), by)
            .input("reason", sql.NVarChar(500), clip(comment, 500) ?? `审批通过申请 #${rid}`)
            .input("reqId", sql.BigInt, rid)
            .input("lvl", sql.NVarChar(8), lvl)
            .query(`
              SET NOCOUNT ON;
              DECLARE @x TABLE (N INT);
              UPDATE dbo.${this._tbl('AccessGrant')}
                 SET GrantedBy = @by, Reason = @reason, SourceRequestId = @reqId,
                     AccessLevel = @lvl, ExpiresAt = NULL
               OUTPUT 1 INTO @x
               WHERE MinuteId = @mid AND Grantee = @who;
              IF NOT EXISTS (SELECT 1 FROM @x)
                INSERT INTO dbo.${this._tbl('AccessGrant')} (MinuteId, Grantee, GrantedBy, Reason, SourceRequestId, AccessLevel)
                OUTPUT 1 INTO @x
                VALUES (@mid, @who, @by, @reason, @reqId, @lvl);
              SELECT CASE WHEN EXISTS (SELECT 1 FROM @x) THEN 1 ELSE 0 END AS Granted;`);
          granted = Number(g.recordset?.[0]?.Granted ?? 0) > 0;
        }
        await tx.commit();
        // 通知是**旁路**(见 ensureSchema 的 Notification 表注释): 业务事务已落定,
        // 写失败只留日志, 不重试不回滚 —— 主流程的成功不该被通知的抖动拖住。
        if (approve && who) {
          try {
            await new sql.Request(pool)
              .input("mid", sql.BigInt, Number(row.MinuteId))
              .input("recipient", sql.NVarChar(128), who)
              .input("actor", sql.NVarChar(128), by)
              .input("detail", sql.NVarChar(500), `审批通过，授予${lvl === "write" ? "可修订" : "查阅"}权限`)
              .query(`
                INSERT INTO dbo.${this._tbl('Notification')}
                      (Recipient, Type, MinuteId, Code, Title, Actor, Detail)
                SELECT @recipient, N'access_approved', @mid, mn.Code, m.Title, @actor, @detail
                  FROM dbo.${this._tbl('Minute')} mn
                  JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
                 WHERE mn.Id = @mid;`);
          } catch (e) {
            console.warn(`[notification] 授权通过通知写入失败(申请 #${rid}): ${e.message}`);
          }
        }
        return {
          ok: true, id: rid, status: approve ? "approved" : "rejected",
          grantee: approve ? who : null, granted,
          accessLevel: approve && granted ? lvl : null,
        };
      } catch (e) {
        await tx.rollback().catch(() => {});
        throw e;
      }
    }, null);
  }

  /**
   * 撤回一笔自己发起、还在等待中的查阅申请 = 删行。
   *
   * 为什么物理删除, 而不是置一个 'withdrawn' 状态: AccessRequest 的既有取值集合是
   * pending/approved/rejected/cancelled(见建表注释), 而列表接口不带 status 时回的是
   * **全部**行 —— 多一个状态就是给"待我授权 / 我发起的"两个视图凭空多出一类没人能解释
   * 的行(它和 cancelled 有什么区别? 谁也没读过)。撤回在业务上的意思是"这张单子没发生
   * 过", 不是"这张单子有了一个撤回结论"; 动作痕迹交给 AuditLog(由调用方写) —— 与
   * revokeAccessGrant 删授权行是同一条取舍。
   *
   * 状态码与相邻的 decide **刻意不同**, 各自服务各自要传达的事实:
   *   * 不存在 / 不是本人提的 -> 404: 单号是自增的, 对"不是你的"回 403 等于告诉探测者
   *     "这条存在且不属于你", 而列表接口对这种行的既有可见性是**看不见**(见
   *     listAccessRequests 的范围谓词)。两个接口说同一件事, 否则这里就成了一条用来枚举
   *     别人申请单的侧信道。
   *   * 已经批过/驳回 -> 409(同 decide): 申请人必须知道"撤不掉是因为它已被处理",
   *     界面据此去刷新列表而不是提示"无权操作"; 已经生效的单子要撤是
   *     revokeAccessGrant 那条路(撤销放行 ≠ 撤回申请), 两件事不混进同一个码。
   *
   * DELETE 自己再带一次 Requester + Status 条件: 上面那次 SELECT 与这次 DELETE 之间
   * 可能有审批人正好批掉了它, 不能把已经生效的申请单连带抹掉(那是授权的唯一凭证)。
   * @returns {Promise<{ok,id,withdrawn,minuteId,code}|{error,httpStatus}|null>}
   */
  async withdrawAccessRequest({ id, actor } = {}) {
    const rid = Number(id);
    const who = clip(actor, 128);
    if (!Number.isInteger(rid) || rid <= 0) return { error: "id is required", httpStatus: 400 };
    // 身份缺失时不能退化成"按 id 删": 这一条的权限判定全部长在"是不是本人提的"上
    if (!who) return { error: "actor is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const cur = await pool
        .request()
        .input("id", sql.BigInt, rid)
        .input("who", sql.NVarChar(128), who)
        .query(`
          SELECT TOP (1) ar.Requester, ar.Status, ar.MinuteId, mn.Code
            FROM dbo.${this._tbl('AccessRequest')} ar
            JOIN dbo.${this._tbl('Minute')} mn ON mn.Id = ar.MinuteId
           WHERE ar.Id = @id;`);
      const row = cur.recordset[0];
      if (!row || row.Requester !== who) {
        return { error: `access request ${rid} not found`, httpStatus: 404 };
      }
      if (row.Status !== "pending") {
        return { error: `request already ${row.Status}`, httpStatus: 409, status: row.Status };
      }
      const del = await pool
        .request()
        .input("id", sql.BigInt, rid)
        .input("who", sql.NVarChar(128), who)
        .query(`
          DELETE FROM dbo.${this._tbl('AccessRequest')}
            OUTPUT deleted.MinuteId
            WHERE Id = @id AND Requester = @who AND Status = N'pending';`);
      if (!del.recordset?.length) {
        // 走到这里说明上一条 SELECT 之后状态被并发改掉了(有人抢先批/驳)
        return { error: "request already decided", httpStatus: 409 };
      }
      return {
        ok: true, id: rid, withdrawn: true,
        minuteId: Number(row.MinuteId), code: row.Code ?? null,
      };
    }, null);
  }

  /**
   * **直接发放**查阅权(不经申请单)。与 decideAccessRequest 的差别只有"没有那张单子",
   * 落库的权利形态完全一样, 所以 upsert、级别归一、旁路通知三处都照抄那条的写法。
   *
   * 谁能发: 超管 ∨ 该场主持人 ∨ 该场**活跃**出席名单内的人 —— 与审批权(decide 的 Can)
   * 同一批人。沿用它是为了不留"能批别人申请的人却不能直接发"这种解释不通的缝隙; 而把
   * "名单内的人"算进来是产品口径: 参会者把同事拉进来看这段讨论, 不该必须绕主持人一次。
   * 判据必须是**活跃**名单(attendeeActive): 被主持人剔除的人若还在这一支里, 删人这个动作
   * 就漏了一条自留权的路(与 decide 里那条注释同一个坑)。
   *
   * `grantees` 只取姓名: 真正落库的是 Grantee 列, 而读侧 minuteVisExpr 的授权那一支是
   * **纯姓名等值**(`vg.Grantee = @viewer`, 不认工号 —— 那里放宽过一次, 见 getMinuteDetail
   * 的 GrantLevel 注释)。所以写进去的必须与 @viewer 同口径, 即门户显示名 nickName。
   * 工号的核验在 token-service 做(按工号反查目录, 姓名以目录为准), 本层不再判重名。
   *
   * 有效期一律 NULL: 产品口径是"直接授权与审批授权一样长期有效, 收回是人工动作",
   * 所以这张表的撤销仍是物理删行(见 buildDDL 的表注释)。
   *
   * @returns {Promise<{ok,code,title,accessLevel,grantees,granted:number}|{error,httpStatus}|null>}
   */
  async grantAccessDirect({
    code, grantees, operator, operatorEmployeeId, isAdmin = false, accessLevel, reason,
  } = {}) {
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    const by = clip(operator, 128);
    if (!by) return { error: "operator is required", httpStatus: 400 };
    const lvl = accessLevelOf(accessLevel);
    // 去重: 同一批里选了两次同一个人, 第二次会走 UPDATE 分支把第一次的 Reason 改掉,
    // 而调用方拿到 granted=2 与实际只有一行不符。
    const list = Array.from(new Set(
      (Array.isArray(grantees) ? grantees : [])
        .map((g) => clip(typeof g === "string" ? g : g?.name, 128))
        .filter(Boolean),
    ));
    if (!list.length) return { error: "grantees is required", httpStatus: 400 };
    // 上限与选人控件一致。每行一次 upsert + 一次通知, 没有这个数就会让一次点击变成
    // 一个长事务(而它整个持有期间都占着这条 Minute 上的锁)。
    if (list.length > 50) return { error: "一次最多授权 50 人", httpStatus: 400 };
    const why = clip(reason, 500) ?? "直接发放查阅权";
    return this._run(async (pool) => {
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        const gate = await new sql.Request(tx)
          .input("keyS", sql.NVarChar(32), keyS)
          .input("keyN", sql.BigInt, keyN)
          .input("viewer", sql.NVarChar(128), by)
          .input("viewerEmployeeId", sql.NVarChar(64), clip(operatorEmployeeId, 64))
          .input("isAdmin", sql.Int, isAdmin ? 1 : 0)
          .query(`
            SELECT TOP (1) mn.Id AS MinuteId, mn.Code, m.Title,
                   CASE WHEN @isAdmin = 1
                             OR ${personMatch("m.Host", "m.HostEmployeeId", "@viewer", "@viewerEmployeeId")}
                             OR EXISTS (SELECT 1 FROM dbo.${this._tbl('MinuteAttendee')} a
                                         WHERE a.MinuteId = mn.Id
                                           AND ${personMatch("a.Name", "a.EmployeeId", "@viewer", "@viewerEmployeeId")}
                                           AND ${attendeeActive("a")})
                        THEN 1 ELSE 0 END AS Can
              FROM dbo.${this._tbl('Minute')} mn
              JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
             WHERE ${minuteKeyWhere("mn.")};`);
        const row = gate.recordset[0];
        // 未建档的场次在这里就是"不存在": 直接授权的对象必须是一篇纪要(Grantee 挂在
        // MinuteId 上), 没有纪要行就没有可读的东西, 不必为它编一个"先建档"的错误分支。
        if (!row) { await tx.rollback(); return { error: `minute ${clip(code, 64)} not found`, httpStatus: 404 }; }
        if (!Number(row.Can)) {
          await tx.rollback();
          return { error: "not authorized to grant access to this minute", httpStatus: 403 };
        }
        const mid = Number(row.MinuteId);
        for (const who of list) {
          // 形态与 decideAccessRequest 的 upsert 逐字一致(先 UPDATE 再 INSERT、不用 MERGE、
          // OUTPUT 汇进 @x 后统一 SELECT), 那里的注释解释了为什么必须汇成一个结果集。
          // 唯一差别: UPDATE 分支**不改** SourceRequestId —— 一行授权先由申请单开出、
          // 后来被直接提级/降级时, 那张单子仍是它最初的出处, 抹掉它等于销毁审计线索。
          const g = await new sql.Request(tx)
            .input("mid", sql.BigInt, mid)
            .input("who", sql.NVarChar(128), who)
            .input("by", sql.NVarChar(128), by)
            .input("reason", sql.NVarChar(500), why)
            .input("lvl", sql.NVarChar(8), lvl)
            .query(`
              SET NOCOUNT ON;
              DECLARE @x TABLE (N INT);
              DECLARE @upd TABLE (G NVARCHAR(128));
              UPDATE dbo.${this._tbl('AccessGrant')}
                 SET GrantedBy = @by, Reason = @reason, AccessLevel = @lvl, ExpiresAt = NULL
               OUTPUT deleted.Grantee INTO @upd
               WHERE MinuteId = @mid AND Grantee = @who;
              DECLARE @act NVARCHAR(16) = N'update';
              IF NOT EXISTS (SELECT 1 FROM @upd)
                BEGIN
                  INSERT INTO dbo.${this._tbl('AccessGrant')} (MinuteId, Grantee, GrantedBy, Reason, SourceRequestId, AccessLevel)
                  OUTPUT 1 INTO @x
                  VALUES (@mid, @who, @by, @reason, NULL, @lvl);
                  SET @act = N'add';
                END
              -- 授权留痕(与 upsert 同事务, 要么都成要么都不算): add=新开授权,
              -- update=重发/提降级。可修订标记拼进值里, 留痕表没有级别列, 姓名本身要说清"给了什么"。
              INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
              VALUES (@mid, N'access_grant', @act, NULL,
                      CASE WHEN @lvl = N'write' THEN @who + N'（可修订）' ELSE @who END, NULLIF(@by, N''));
              SELECT CASE WHEN EXISTS (SELECT 1 FROM @x) OR EXISTS (SELECT 1 FROM @upd)
                          THEN 1 ELSE 0 END AS Granted;`);
          if (!Number(g.recordset?.[0]?.Granted ?? 0)) {
            await tx.rollback();
            return { error: `授权给「${who}」未落库`, httpStatus: 500 };
          }
        }
        await tx.commit();
        // 旁路通知(见 ensureSchema 的 Notification 表注释): 事务已落定, 写失败只留日志。
        // 被授权的人不看收件箱其实也能立刻读到正文, 但"我是被谁开的权限"必须有个地方可查
        // —— 授权页只列当前生效的行, 撤过再发一次就看不出历史了。
        for (const who of list) {
          try {
            await pool.request()
              .input("mid", sql.BigInt, mid)
              .input("recipient", sql.NVarChar(128), who)
              .input("actor", sql.NVarChar(128), by)
              .input("detail", sql.NVarChar(500), `直接授权，授予${lvl === "write" ? "可修订" : "查阅"}权限`)
              .query(`
                INSERT INTO dbo.${this._tbl('Notification')}
                      (Recipient, Type, MinuteId, Code, Title, Actor, Detail)
                SELECT @recipient, N'access_granted', @mid, mn.Code, m.Title, @actor, @detail
                  FROM dbo.${this._tbl('Minute')} mn
                  JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
                 WHERE mn.Id = @mid;`);
          } catch (e) {
            console.warn(`[notification] 直接授权通知写入失败(${who}): ${e.message}`);
          }
        }
        return {
          ok: true, code: row.Code, title: row.Title ?? null,
          accessLevel: lvl, grantees: list, granted: list.length,
        };
      } catch (e) {
        await tx.rollback().catch(() => {});
        throw e;
      }
    }, null);
  }

  /**
   * 撤销一笔授权 = 删行。
   *
   * 为什么是物理删除而不是 RevokedAt 软删: AccessGrant 只表达"现在谁能读"
   * (见 buildDDL 的表注释) —— 软删要么配一个 Azure SQL Edge 上不值得赌兼容性的
   * 过滤唯一索引, 要么放任同一 (MinuteId,Grantee) 多行, 让"当前有没有权"变成一次聚合查询。
   * 撤销动作的痕迹交给 AuditLog(由调用方写), 这张表不承担历史。
   *
   * 谁能撤: **发放人本人 ∨ 该场主持人 ∨ 超管**。
   * 这一判据刻意不交给 token-service 的 editPermissionOf —— 那个函数还放行 creator、
   * recorder 与"名单里任意一个人", 用在"撤别人发的授权"上就成了: 任何参会者都能把同事
   * 手里的查阅权收走(而他自己的那份可能正是别人发的)。收回一份授权只有两种正当来路:
   * 是**我给的**(发放人), 或者我对这场有**处置权**(主持人/超管)。
   * 名单里的普通参会者能发不能撤别人的, 是这个口径的必然结果 —— 他要收回别人发的那份,
   * 找主持人或超管, 界面把这条写在按钮的 tooltip 里。
   *
   * deleted:false 仍是 200(幂等): 对已经不存在的授权再点一次撤销不是错误。
   * 但"这一行还在而你撤不动"必须回 403 而不是 200+deleted:false —— 后者会让界面显示
   * "已收回"而权利照旧, 那是权限体系里最坏的一类失败。
   *
   * @returns {Promise<{ok,deleted,grant}|{error,httpStatus}|null>}
   */
  async revokeAccessGrant({ code, grantee, operator, operatorEmployeeId, isAdmin = false } = {}) {
    const who = clip(grantee, 128);
    if (!who) return { error: "grantee is required", httpStatus: 400 };
    const by = clip(operator, 128);
    if (!by) return { error: "operator is required", httpStatus: 400 };
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const req = () => pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .input("who", sql.NVarChar(128), who)
        .input("by", sql.NVarChar(128), by)
        .input("viewerEmployeeId", sql.NVarChar(64), clip(operatorEmployeeId, 64))
        .input("isAdmin", sql.Int, isAdmin ? 1 : 0);
      // 先探一次: 撤不动与没得撤是两件事, 必须分开答(见函数头的取舍)。
      // Grantee 无唯一约束之外的身份(UQ 保证一场一人一行), 所以取 TOP (1) 足够。
      const cur = await req()
        .query(`
          SELECT TOP (1) g.Id, g.GrantedBy,
                 CASE WHEN @isAdmin = 1 OR g.GrantedBy = @by
                           OR ${personMatch("m.Host", "m.HostEmployeeId", "@by", "@viewerEmployeeId")}
                      THEN 1 ELSE 0 END AS Can
            FROM dbo.${this._tbl('AccessGrant')} g
            JOIN dbo.${this._tbl('Minute')} mn ON mn.Id = g.MinuteId
            JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
           WHERE g.Grantee = @who AND ${minuteKeyWhere("mn.")};`);
      const hit = cur.recordset?.[0];
      if (hit && !Number(hit.Can)) {
        return {
          error: `该授权由「${hit.GrantedBy ?? "他人"}」发放，只有发放人本人、该场主持人或管理员可收回`,
          httpStatus: 403,
        };
      }
      const r = await req()
        .query(`
          DELETE g
            OUTPUT deleted.Id, deleted.MinuteId, deleted.Grantee, deleted.GrantedBy, deleted.Reason
            FROM dbo.${this._tbl('AccessGrant')} g
            JOIN dbo.${this._tbl('Minute')} mn ON mn.Id = g.MinuteId
            JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
           WHERE g.Grantee = @who AND ${minuteKeyWhere("mn.")}
             -- 闸门在 DELETE 的 WHERE 里**再判一次**: 上面那次 SELECT 与这条语句之间,
             -- 主持人可能刚被改、授权行可能刚被重发(GrantedBy 变了)。两行分开写看着清晰,
             -- 但它不是一个原子判断, 权限的收口必须在真正删行的那一步。
             AND (@isAdmin = 1 OR g.GrantedBy = @by
                  OR ${personMatch("m.Host", "m.HostEmployeeId", "@by", "@viewerEmployeeId")});`);
      const gone = r.recordset?.[0];
      // 撤销留痕(口径同 grantAccessDirect; 与撤权 DELETE 不在同一事务, 但通知本就按
      // "尽力而为"写 —— 留痕失败只留日志, 不让一次成功的撤销回滚成 500)。
      for (const g of r.recordset ?? []) {
        try {
          await pool.request()
            .input("mid", sql.BigInt, Number(g.MinuteId))
            .input("who", sql.NVarChar(128), g.Grantee)
            .input("by", sql.NVarChar(128), by)
            .query(`INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
                    VALUES (@mid, N'access_grant', N'remove', @who, NULL, NULLIF(@by, N''));`);
        } catch (e) {
          console.warn(`[revision] 撤权留痕写入失败(${g.Grantee}): ${e.message}`);
        }
      }
      // 旁路通知(见 ensureSchema 的 Notification 表注释): 撤销删的是授权行, 删完必须
      // 立刻按 OUTPUT 的行补一条"被撤销"收件 —— 这是被撤销人能收到通知的唯一数据源。
      for (const g of r.recordset ?? []) {
        try {
          await pool.request()
            .input("mid", sql.BigInt, Number(g.MinuteId))
            .input("recipient", sql.NVarChar(128), g.Grantee)
            .input("actor", sql.NVarChar(128), clip(operator, 128))
            .query(`
              INSERT INTO dbo.${this._tbl('Notification')}
                    (Recipient, Type, MinuteId, Code, Title, Actor)
              SELECT @recipient, N'access_revoked', @mid, mn.Code, m.Title, @actor
                FROM dbo.${this._tbl('Minute')} mn
                JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
               WHERE mn.Id = @mid;`);
        } catch (e) {
          console.warn(`[notification] 撤销通知写入失败(grant #${g.Id}): ${e.message}`);
        }
      }
      return {
        ok: true,
        deleted: (r.recordset?.length ?? 0) > 0,
        grant: gone ? { id: Number(gone.Id), minuteId: Number(gone.MinuteId), grantee: gone.Grantee } : null,
      };
    }, null);
  }

  /**
   * 收件箱:某人的最近通知(新的在前, 默认 20 条封顶)。
   * unseen 按返回行现算 —— 徽标要的是"最近可看的未读数", 不是全库精确值。
   * 收件人判定与 Requester/Grantee 同口径(工号优先、名字兜底, 见 personMatch)。
   */
  async listNotifications({ viewer, viewerEmployeeId, limit = 20 } = {}) {
    const who = clip(viewer, 128);
    const emp = clip(viewerEmployeeId, 64);
    if (!who && !emp) return { items: [], unseen: 0 };
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("who", sql.NVarChar(128), who ?? "")
        .input("emp", sql.NVarChar(64), emp ?? "")
        .input("limit", sql.Int, Math.min(50, Math.max(1, Number(limit) || 20)))
        .query(`
          SELECT TOP (@limit) n.Id, n.Type, n.MinuteId, n.Code, n.Title, n.Actor, n.Detail,
                 n.CreatedAt, n.SeenAt
            FROM dbo.${this._tbl('Notification')} n
           WHERE ${personMatch("n.Recipient", "n.RecipientEmployeeId", "@who", "@emp")}
           ORDER BY n.Id DESC;`);
      const items = r.recordset.map((n) => ({
        id: Number(n.Id),
        type: n.Type,
        minuteId: n.MinuteId != null ? Number(n.MinuteId) : null,
        code: n.Code ?? null,
        title: n.Title ?? null,
        actor: n.Actor ?? null,
        detail: n.Detail ?? null,
        createdAt: n.CreatedAt ? n.CreatedAt.toISOString() : null,
        seenAt: n.SeenAt ? n.SeenAt.toISOString() : null,
      }));
      return { items, unseen: items.filter((x) => !x.seenAt).length };
    }, null);
  }

  /**
   * 批量写入个人通知（会议邀请等新事件的统一入口；授权通过/撤销两处是就地 INSERT..SELECT
   * 的历史实现，语义相同：动作成功后的旁路写，失败由调用方 warn 掉不影响主流程）。
   * rows: [{recipient, recipientEmployeeId, type, code, title, actor, detail}]
   */
  async createNotifications(rows) {
    const list = (Array.isArray(rows) ? rows : []).filter(Boolean).slice(0, 100);
    if (!list.length) return { ok: true, inserted: 0 };
    return this._run(async (pool) => {
      const req = pool.request();
      const values = list
        .map((row, i) => {
          // 列宽与 ensureSchema 的 Notification DDL 一致, 超长截断而不是让整批失败
          req.input(`r${i}`, sql.NVarChar(128), clip(row.recipient, 128) || "");
          req.input(`e${i}`, sql.NVarChar(64), clip(row.recipientEmployeeId, 64) || null);
          req.input(`t${i}`, sql.NVarChar(32), clip(row.type, 32) || "");
          req.input(`c${i}`, sql.NVarChar(64), clip(row.code, 64) || null);
          req.input(`ti${i}`, sql.NVarChar(256), clip(row.title, 256) || null);
          req.input(`a${i}`, sql.NVarChar(128), clip(row.actor, 128) || null);
          req.input(`d${i}`, sql.NVarChar(500), clip(row.detail, 500) || null);
          return `(@r${i}, @e${i}, @t${i}, @c${i}, @ti${i}, @a${i}, @d${i})`;
        })
        .join(", ");
      const r = await req.query(`
        INSERT INTO dbo.${this._tbl('Notification')}
              (Recipient, RecipientEmployeeId, Type, Code, Title, Actor, Detail)
         VALUES ${values};`);
      return { ok: true, inserted: r.rowsAffected?.[0] ?? 0 };
    }, null);
  }

  /** 已读回执:把某人**全部**未读通知打上时间戳(消息中心面板打开即调, 逐条点太苛) */
  async seenNotifications({ viewer, viewerEmployeeId } = {}) {
    const who = clip(viewer, 128);
    const emp = clip(viewerEmployeeId, 64);
    if (!who && !emp) return { ok: true, seen: 0 };
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("who", sql.NVarChar(128), who ?? "")
        .input("emp", sql.NVarChar(64), emp ?? "")
        .query(`
          UPDATE dbo.${this._tbl('Notification')}
             SET SeenAt = SYSUTCDATETIME()
           OUTPUT inserted.Id
           WHERE SeenAt IS NULL
             AND ${personMatch("Recipient", "RecipientEmployeeId", "@who", "@emp")};`);
      return { ok: true, seen: r.recordset?.length ?? 0 };
    }, null);
  }

  /**
   * 删除收件箱里的单条通知(消息中心的删除钮)。与 list/seen 同一口径: 只认收件人本人,
   * id 是别人的或本来就不存在都算 deleted=false —— 收件箱是个人地盘, 删别人的不行,
   * 幂等重放(连点两次删除)也不该报错。
   */
  async deleteNotification({ id, viewer, viewerEmployeeId } = {}) {
    const nid = Number(id);
    if (!Number.isInteger(nid) || nid <= 0) return { ok: true, deleted: false };
    const who = clip(viewer, 128);
    const emp = clip(viewerEmployeeId, 64);
    if (!who && !emp) return { ok: true, deleted: false };
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("id", sql.BigInt, nid)
        .input("who", sql.NVarChar(128), who ?? "")
        .input("emp", sql.NVarChar(64), emp ?? "")
        .query(`
          DELETE FROM dbo.${this._tbl('Notification')}
           OUTPUT deleted.Id
           WHERE Id = @id
             AND ${personMatch("Recipient", "RecipientEmployeeId", "@who", "@emp")};`);
      return { ok: true, deleted: (r.recordset?.length ?? 0) > 0 };
    }, null);
  }

  /**
   * 已放行的查阅权列表(授权管理页/排障用)。
   *
   * `revocableByMe` 与 revokeAccessGrant 的闸门**同源**(发放人本人 ∨ 该场主持人 ∨ 超管),
   * 写在 SQL 里而不是让前端拿 grantedBy 去比自己的名字: 前端只有 viewer, 主持人那一侧的
   * 工号优先比对只存在于 SQL(personMatch)。两处不同源的话, 就会出现"按钮显示能撤、
   * 点了吃 403", 而更坏的是反过来 —— 界面说不行, 接口其实行。
   * viewer 不传时恒为 false: 这一列只回答"你点这一下会不会生效", 没有身份就没有"你的"。
   */
  async listAccessGrants({ code, grantee, viewer = null, viewerEmployeeId = null, isAdmin = false } = {}) {
    const { keyS, keyN } = minuteKeyParams(code);
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .input("who", sql.NVarChar(128), clip(grantee, 128))
        .input("viewer", sql.NVarChar(128), clip(viewer, 128))
        .input("viewerEmployeeId", sql.NVarChar(64), clip(viewerEmployeeId, 64))
        .input("isAdmin", sql.Int, isAdmin ? 1 : 0)
        .query(`
          SELECT g.Id, g.MinuteId, mn.Code, m.Title, m.RoomName, g.Grantee, g.GrantedBy,
                 g.Reason, g.SourceRequestId, g.AccessLevel, g.ExpiresAt, g.CreatedAt,
                 CASE WHEN g.ExpiresAt IS NULL OR g.ExpiresAt > SYSUTCDATETIME() THEN 1 ELSE 0 END AS Effective,
                 CASE WHEN @viewer IS NULL THEN 0
                      WHEN @isAdmin = 1 OR g.GrantedBy = @viewer
                           OR ${personMatch("m.Host", "m.HostEmployeeId")}
                      THEN 1 ELSE 0 END AS RevocableByMe
            FROM dbo.${this._tbl('AccessGrant')} g
            JOIN dbo.${this._tbl('Minute')} mn ON mn.Id = g.MinuteId
            JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
            WHERE (@keyS IS NULL AND @keyN IS NULL OR ${minuteKeyWhere("mn.")})
              AND (@who IS NULL OR g.Grantee = @who)
            ORDER BY g.CreatedAt DESC;`);
      return {
        grants: r.recordset.map((g) => ({
          id: Number(g.Id),
          minuteId: Number(g.MinuteId),
          code: g.Code,
          title: g.Title ?? null,
          grantee: g.Grantee,
          grantedBy: g.GrantedBy,
          reason: g.Reason ?? null,
          sourceRequestId: g.SourceRequestId != null ? Number(g.SourceRequestId) : null,
          accessLevel: accessLevelOf(g.AccessLevel),
          expiresAt: g.ExpiresAt ?? null,
          // 过期行不会被删(撤销是人工动作), 所以要单独报"现在还不生效",
          // 否则授权页显示"已授权"而当事人读不到 —— 那是最容易查不下去的一种不一致。
          effective: !!Number(g.Effective),
          // 「我能不能收回这一行」—— 见函数头: 与 revoke 的闸门同源, 由服务端算好下发
          revocableByMe: !!Number(g.RevocableByMe),
          createdAt: g.CreatedAt,
        })),
      };
    }, null);
  }

  /**
   * 登记一个附件。
   *
   * 这里只落**元数据**: 文件本体在 MinIO, 上传与删除由调用方经 egress-ctl 做
   * (口径同 Recording.FilePath —— 本服务不是唯一持有对象存储凭据的进程)。
   * @returns {Promise<{ok,id,code,objectKey}|{error,httpStatus}|null>}
   */
  async addAttachment({ code, fileName, objectKey, size, contentType, uploader } = {}) {
    const fn = clip(fileName, 256);
    const key = clip(objectKey, 512);
    if (!fn || !key) return { error: "fileName and objectKey are required", httpStatus: 400 };
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const m = await pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .query(`SELECT TOP (1) Id, Code FROM dbo.${this._tbl('Minute')} WHERE ${minuteKeyWhere()} ORDER BY Id;`);
      const minute = m.recordset[0];
      if (!minute) return { error: `minute ${code} not found`, httpStatus: 404 };
      const r = await pool
        .request()
        .input("mid", sql.BigInt, Number(minute.Id))
        .input("fn", sql.NVarChar(256), fn)
        .input("key", sql.NVarChar(512), key)
        .input("size", sql.BigInt, Number.isFinite(Number(size)) && Number(size) >= 0 ? Math.trunc(Number(size)) : null)
        .input("ct", sql.NVarChar(128), clip(contentType, 128))
        .input("up", sql.NVarChar(128), clip(uploader, 128))
        .query(`
          DECLARE @att TABLE (Id BIGINT, CreatedAt DATETIME2(3));
          INSERT INTO dbo.${this._tbl('Attachment')} (MinuteId, FileName, ObjectKey, FileSize, ContentType, Uploader)
          OUTPUT inserted.Id, inserted.CreatedAt INTO @att
          VALUES (@mid, @fn, @key, @size, @ct, @up);
          -- 附件登记留痕(与登记同 batch, 失败一起回滚)
          INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
          VALUES (@mid, N'attachment', N'add', NULL, @fn, NULLIF(@up, N''));
          SELECT Id, CreatedAt FROM @att;`);
      return {
        ok: true,
        id: Number(r.recordset[0].Id),
        code: minute.Code,
        objectKey: key,
        fileName: fn,
        createdAt: r.recordset[0].CreatedAt,
      };
    }, null);
  }

  async listAttachments(code) {
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .query(`
          SELECT t.Id, t.MinuteId, mn.Code, t.FileName, t.ObjectKey, t.FileSize,
                 t.ContentType, t.Uploader, t.CreatedAt
            FROM dbo.${this._tbl('Attachment')} t
            JOIN dbo.${this._tbl('Minute')} mn ON mn.Id = t.MinuteId
            WHERE ${minuteKeyWhere("mn.")}
            ORDER BY t.Id;`);
      return {
        attachments: r.recordset.map((f) => ({
          id: Number(f.Id),
          minuteId: Number(f.MinuteId),
          code: f.Code,
          fileName: f.FileName,
          objectKey: f.ObjectKey,
          fileSize: f.FileSize != null ? Number(f.FileSize) : null,
          contentType: f.ContentType ?? null,
          uploader: f.Uploader ?? null,
          createdAt: f.CreatedAt,
        })),
      };
    }, null);
  }

  /**
   * 删附件元数据行(对象本体由调用方经 egress-ctl 删)。
   * 先删行再删对象的顺序由调用方负责: 反过来会让"对象删了、行还在"变成一条点不开的坏链接。
   */
  async deleteAttachment(id, by = null) {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) return { error: "id is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("id", sql.BigInt, n)
        .input("by", sql.NVarChar(128), clip(by, 128))
        .query(`
          DECLARE @gone TABLE (MinuteId BIGINT, ObjectKey NVARCHAR(512), FileName NVARCHAR(256));
          DELETE FROM dbo.${this._tbl('Attachment')}
          OUTPUT deleted.MinuteId, deleted.ObjectKey, deleted.FileName INTO @gone
          WHERE Id = @id;
          -- 删除留痕: 行删了才知道删了谁(FileName 从 @gone 来), Actor 缺 NULL 由路由层兜底
          INSERT INTO dbo.${this._tbl('MinuteRevision')} (MinuteId, Field, [Action], OldValue, NewValue, Actor)
          SELECT MinuteId, N'attachment', N'remove', FileName, NULL, NULLIF(@by, N'') FROM @gone;
          SELECT MinuteId, ObjectKey, FileName FROM @gone;`);
      const gone = r.recordset?.[0];
      return {
        ok: true,
        deleted: !!gone,
        // objectKey 原样回传: 调用方拿它去 MinIO 删本体, 删了行就再没地方查这个键了
        objectKey: gone?.ObjectKey ?? null,
        fileName: gone?.FileName ?? null,
      };
    }, null);
  }

  /**
   * 纪要内容修订历史(「修改记录」页签)。
   * 与详情同权由路由层把关; 这里只按 Code 倒序吐最近 200 条 —— 单场的修订频率
   * 远到不了 200, 限行数是防"正文被人脚本级连改"时把页面拉爆。
   */
  async listMinuteRevisions(code) {
    const { keyS, keyN } = minuteKeyParams(code);
    if (!keyS && keyN == null) return { error: "code is required", httpStatus: 400 };
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("keyS", sql.NVarChar(32), keyS)
        .input("keyN", sql.BigInt, keyN)
        .query(`
          SELECT TOP (200) r.Id, r.Field, r.[Action], r.OldValue, r.NewValue, r.Actor, r.CreatedAt
            FROM dbo.${this._tbl('MinuteRevision')} r
            JOIN dbo.${this._tbl('Minute')} mn ON mn.Id = r.MinuteId
            WHERE ${minuteKeyWhere("mn.")}
            ORDER BY r.Id DESC;`);
      return {
        revisions: r.recordset.map((x) => ({
          id: Number(x.Id),
          field: x.Field,
          action: x.Action,
          oldValue: x.OldValue ?? null,
          newValue: x.NewValue ?? null,
          actor: x.Actor ?? null,
          createdAt: x.CreatedAt,
        })),
      };
    }, null);
  }

  /**
   * 跨纪要检索(问答「全库提问」的取上下文入口)。
   *
   * 筛选与权限**完全复用 listMinuteRows**, 不另写一份 SQL: 检索是问答的取材口,
   * 口径若与列表分家, 就会出现"列表上锁的正文, 从问答这里被 snippet 直接吐出来"。
   * 因此 snippet 只对 vis=full 的行生成; meta 行仍出现在结果里(标题/时间是目录信息),
   * 但 aiSummary/snippet 一律为空。
   * @returns {Promise<Array<{code,title,startedAt,aiSummary,snippet}>|null|{error,httpStatus}>}
   */
  async searchMinutesForQa({ q, viewer, viewerEmployeeId, isAdmin, companyScope, limit = 8 } = {}) {
    const kw = clip(q, 128);
    if (!kw) return { error: "q is required", httpStatus: 400 };
    const size = Math.min(20, Math.max(1, Math.trunc(Number(limit) || 8)));
    const found = await this.listMinuteRows({
      kw, viewer, viewerEmployeeId, isAdmin, companyScope, page: 1, pageSize: size, sort: "date_desc",
    });
    if (!found) return null;
    const items = found.items;
    if (!items.length) return [];
    const readable = items.filter((it) => it.vis === "full");
    if (!readable.length) {
      return items.map((it) => ({
        code: it.code, title: it.title, startedAt: it.startedAt, aiSummary: null, snippet: null,
      }));
    }
    const ids = toIdList(readable.map((it) => it.meetingId), 20);
    // 写成普通 await 而不是"箭头体里一个表达式": 上一版把 _run 的兜底参数挤到了逗号
    // 表达式里(括号数差一个), 于是 rs 恒为 null 且 _run 从不抛错、日志里一个 ERROR 都没有
    // —— 症状是"检索永远不给 snippet", 查不出任何名堂。多行写法则漏括号会直接编译不过。
    const rs = await this._run(async (pool) => {
      const q = await pool
        .request()
        .input("kw", sql.NVarChar(140), kwLike(kw))
        .query(`
          -- 正文命中优先, 转写兜底: 两批各自一次查完再在 JS 里配对,
          -- 逐篇一次往返会让一次问答多打 8 次库。
          SELECT mn.MeetingId, mn.Content
            FROM dbo.${this._tbl('Minute')} mn WHERE mn.MeetingId IN (${ids.join(",")});
          SELECT TOP (40) s.MeetingId, s.Text
            FROM dbo.${this._tbl('TranscriptSegment')} s
            WHERE s.MeetingId IN (${ids.join(",")}) AND s.Text LIKE @kw
            ORDER BY s.Id DESC;`);
      return q.recordsets;
    }, null);
    const contentBy = new Map((rs?.[0] ?? []).map((c) => [Number(c.MeetingId), c.Content]));
    const segBy = new Map();
    for (const s of rs?.[1] ?? []) {
      const k = Number(s.MeetingId);
      if (!segBy.has(k)) segBy.set(k, s.Text); // TOP 取的是最近 40 条, 首场命中即用它
    }
    return items.map((it) => {
      const canRead = it.vis === "full";
      let snippet = null;
      if (canRead) {
        // 正文优先(命中处居中截取, 没命中则给开头 160 字当导语);
        // 正文为空才退回转写片段 —— 一场只录了音没生成正文的会, 也有内容可摘要给 LLM。
        const html = contentBy.get(it.meetingId);
        snippet = (html ? snippetAround(html, kw) : null)
          ?? (segBy.get(it.meetingId) ? snippetAround(segBy.get(it.meetingId), kw) : null);
      }
      return {
        code: it.code,
        title: it.title,
        startedAt: it.startedAt,
        aiSummary: canRead ? it.aiSummary : null,
        snippet,
      };
    });
  }

  /**
   * 落一轮"跨纪要问答"(不挂在任何一场会上)。
   * 与 appendQa 的区别见 buildDDL 的 MinuteQa 注释: 全库检索的问题没有 MeetingId 可填。
   */
  async appendMinuteQa(e = {}) {
    const question = clip(e.question, 1024);
    const answer = typeof e.answer === "string" ? e.answer : "";
    const bad = { ok: false, id: -1 };
    if (!question || !answer) return { ...bad, error: "question and answer are required", httpStatus: 400 };
    return this._run(async (pool) => {
      const codes = (Array.isArray(e.hitCodes) ? e.hitCodes : String(e.hitCodes ?? "").split(","))
        .map((s) => String(s).trim()).filter(Boolean);
      const r = await pool
        .request()
        .input("actor", sql.NVarChar(128), clip(e.actor, 128))
        .input("actorKnown", sql.Bit, e.actorKnown ? 1 : 0)
        .input("question", sql.NVarChar(1024), question)
        .input("answer", sql.NVarChar, answer)
        .input("hitCodes", sql.NVarChar(1024), codes.join(",").slice(0, 1024) || null)
        .input("hitCount", sql.Int, Math.min(9999, codes.length))
        .query(`
          INSERT INTO dbo.${this._tbl('MinuteQa')} (Actor, ActorKnown, Question, Answer, HitCodes, HitCount)
          OUTPUT inserted.Id, inserted.CreatedAt
          VALUES (@actor, @actorKnown, @question, @answer, @hitCodes, @hitCount);`);
      return { ok: true, id: Number(r.recordset[0].Id), hitCount: codes.length, createdAt: r.recordset[0].CreatedAt };
    }, bad);
  }

  async listMinuteQa({ limit = 50 } = {}) {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("limit", sql.Int, Math.min(500, Math.max(1, Math.trunc(Number(limit) || 50))))
        .query(`
          SELECT TOP (@limit) Id, Actor, ActorKnown, Question, Answer, HitCodes, HitCount, CreatedAt
            FROM dbo.${this._tbl('MinuteQa')} ORDER BY CreatedAt DESC, Id DESC;`);
      return {
        items: r.recordset.map((x) => ({
          id: Number(x.Id),
          actor: x.Actor ?? null,
          actorKnown: !!x.ActorKnown,
          question: x.Question,
          answer: x.Answer,
          hitCodes: x.HitCodes ? String(x.HitCodes).split(",").filter(Boolean) : [],
          hitCount: Number(x.HitCount ?? 0),
          createdAt: x.CreatedAt,
        })),
      };
    }, null);
  }

  /**
   * 「我提过哪些问题」—— 平台工作台那张卡的数据源, 按 Actor(= 验签后的提问人身份)聚合。
   *
   * 两张表必须一起读: 会中提问落 MeetingQa(挂在场次上), 平台「AI 跨纪要检索」的提问落
   * MinuteQa(只存命中的档案号)。只读其中一张的症状是"刚在检索页问过, 这里却是空的"。
   * 两处的 Actor 都由 token-service 在验签之后写入(它才有可信身份, 见其 saveQa 注释),
   * 与这里的 viewer 同一口径 —— 按 Actor 过滤天然等价于"只回本人提过的", 不需要额外权限层。
   *
   * refs 的权限判定复用**同一份** minuteVisExpr(而非另写一套): 问答是过去某一时刻按当时
   * 权限召回的, 而密级与授权会变。今天判 none 的那篇, 即便当时能读, 现在也不该从这条
   * 留档里露出"存在这么一篇"。
   *   vis=full -> 给 code/title/companyKey(前端据此渲染可点链接)
   *   vis=meta -> 保留这一"篇"的计数, 但 code/title 置 null(点了没反应的链接比没有更糟)
   *   vis=none -> 整条 ref 丢掉
   * @returns {Promise<{items:Array}|{error,httpStatus}|null>} null = 库不可用
   */
  async qaHistory({ actor, employeeId, isAdmin = false, limit = 4 } = {}) {
    const who = clip(actor, 128);
    if (!who) return { error: "actor is required", httpStatus: 400 };
    const n = Math.min(20, Math.max(1, Math.trunc(Number(limit) || 4)));
    return this._run(async (pool) => {
      // 两路各取最近 n 条再在 JS 里合并取前 n: 想要"全局前 n", SQL 侧就得 UNION 后排序,
      // 而两张表的列形不同(一场次一档案号), 硬凑一份共用 SELECT 会把两边的注释都架空。
      // n ≤ 20, 多读的那几条不值一次往返的复杂度。
      const reqQa = () => pool
        .request()
        .input("viewer", sql.NVarChar(128), who)
        .input("viewerEmployeeId", sql.NVarChar(64), clip(employeeId, 64))
        .input("isAdmin", sql.Int, isAdmin ? 1 : 0)
        .input("limit", sql.Int, n);
      const inMeeting = await reqQa().query(`
        SELECT TOP (@limit) q.Id, q.Question, q.Answer, q.CreatedAt,
               mn.Code, mn.CompanyKey, m.Title, m.RoomName,
               ${minuteVisExpr(this.pfx)} AS Vis
          FROM dbo.${this._tbl('MeetingQa')} q
          JOIN dbo.${this._tbl('Meeting')} m ON m.Id = q.MeetingId
          LEFT JOIN dbo.${this._tbl('Minute')} mn ON mn.MeetingId = m.Id
          -- Actor 可空(匿名提问不落身份), NULL = @viewer 是 UNKNOWN -> 自然被挡掉,
          -- 于是"没有身份的行"永远进不了任何人的个人留档。
         WHERE q.Actor = @viewer
         ORDER BY q.CreatedAt DESC, q.Id DESC;`);
      const inMinute = await reqQa().query(`
        SELECT TOP (@limit) Id, Question, Answer, CreatedAt, HitCodes
          FROM dbo.${this._tbl('MinuteQa')}
         WHERE Actor = @viewer
         ORDER BY CreatedAt DESC, Id DESC;`);
      const rows = [
        ...inMeeting.recordset.map((x) => ({
          id: Number(x.Id), at: x.CreatedAt, question: x.Question, answer: x.Answer,
          // 会中提问只涉及当场那一篇; 未建档的场次没有 Minute 行, refs 就是空数组
          refs: x.Code ? [{ code: x.Code, title: x.Title ?? null, companyKey: x.CompanyKey ?? null, vis: x.Vis }] : [],
        })),
        ...inMinute.recordset.map((x) => ({
          id: Number(x.Id), at: x.CreatedAt, question: x.Question, answer: x.Answer,
          codes: (x.HitCodes ? String(x.HitCodes).split(",") : []).map((s) => s.trim()).filter(Boolean),
        })),
      ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime() || b.id - a.id).slice(0, n);

      // 档案号 -> 目录信息(含 vis)。一次性查完: 逐篇一次往返会把"最近 4 条"打成十几次查询
      const codes = toKeyList(rows.flatMap((r) => r.codes ?? []), 200);
      let byCode = new Map();
      if (codes.length) {
        const reqC = pool.request().input("viewer", sql.NVarChar(128), who)
          .input("viewerEmployeeId", sql.NVarChar(64), clip(employeeId, 64))
          .input("isAdmin", sql.Int, isAdmin ? 1 : 0);
        codes.forEach((c, i) => reqC.input(`c${i}`, sql.NVarChar(32), c));
        const rc = await reqC.query(`
          DECLARE @codes TABLE (Code NVARCHAR(32) NOT NULL PRIMARY KEY);
          INSERT INTO @codes (Code) VALUES ${codes.map((_, i) => `(@c${i})`).join(", ")};
          SELECT mn.Code, mn.CompanyKey, m.Title, m.RoomName,
                 ${minuteVisExpr(this.pfx)} AS Vis
            FROM dbo.${this._tbl('Minute')} mn
            JOIN dbo.${this._tbl('Meeting')} m ON m.Id = mn.MeetingId
           WHERE mn.Code IN (SELECT Code FROM @codes);`);
        byCode = new Map(rc.recordset.map((x) => [x.Code, x]));
      }
      return {
        items: rows.map((r) => {
          // 会中来源的 ref 已在上面备好; 跨纪要来源的要把手上的档案号换成目录信息
          const raw = r.refs ?? (r.codes ?? []).map((c) => byCode.get(c)).filter(Boolean).map((x) => ({
            code: x.Code, title: x.Title ?? null, companyKey: x.CompanyKey ?? null, vis: x.Vis,
          }));
          return {
            question: r.question,
            answer: r.answer,
            askedAt: r.at,
            refs: raw
              .filter((x) => x.vis !== "none")
              .map((x) => (x.vis === "full"
                ? { code: x.code, title: x.title, companyKey: x.companyKey }
                : { code: null, title: null, companyKey: x.companyKey })),
          };
        }),
      };
    }, null);
  }

  /**
   * 概览页聚合(总量/本周新增/待归档/平均时长/集团组织分布/类别分布/近 6 个月趋势)。
   *
   * 筛选与权限**复用 listMinuteRows 的同一份行集 SQL**(buildMinuteScopeSql):
   * 概览显示 15 篇而列表只有 12 行, 用户看到的就是"平台在骗人", 这类口径分裂
   * 比一个慢查询严重得多。
   *
   * 趋势的分月连续性由 JS 补齐: SQL 只返回有数据的月份, 缺月补 0 是展示口径
   * (画折线必须有 6 个等距点), 而不是数据口径 —— 让 SQL 去造连续月份要引入
   * 数字表/递归 CTE, 只为了补几个 0 不值得。
   * @returns {Promise<object|null>} null = 库不可用
   */
  async platformStats(opts = {}) {
    return this._run(async (pool) => {
      const now = new Date();
      // 本周起点 = 本周一 00:00 UTC。用"距今几天"的偏移自己算, 而不是 DATEPART(weekday,...):
      // 后者随 @@DATEFIRST/登录语言变(英文语言周日是一周第一天), 同一份数据换个连接串
      // 就会算出差一天的周起点 —— 而"本周新增"是要给人对着列表数着核对的。
      const dow = (now.getUTCDay() + 6) % 7;
      const weekStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - dow));
      const trendFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
      const { req, decl } = this._minuteScopeRequest(pool, opts);
      const rs = (await req
        .input("weekStart", sql.DateTime2, weekStart)
        .input("trendFrom", sql.DateTime2, trendFrom)
        .query(`
          ${decl}
          ${buildMinuteScopeSql(this.pfx)}
          SELECT COUNT(*) AS Total,
                 SUM(CASE WHEN r.StartedAt >= @weekStart THEN 1 ELSE 0 END) AS WeekNew,
                 -- 「待归档」的唯一口径, 与 buildMinuteScopeSql 里 role=pending / @onlyPending
                 -- 那两条谓词逐字同义: 没有档案行 / 正文还没生成入库 / 集团组织或类别没确认。
                 -- 三处少写任一项, 概览卡片与点进去的列表就会差一行, 而这是用户最先发现的那种错。
                 SUM(CASE WHEN r.MinuteId IS NULL OR r.Archived = 0
                           OR r.CompanyKey IS NULL OR r.CategoryKey IS NULL THEN 1 ELSE 0 END) AS PendingArchived,
                 SUM(CASE WHEN r.MinuteId IS NULL THEN 1 ELSE 0 END) AS Uncoded,
                 -- 平均时长用场次墙钟时长而不是录音秒数: 没开录制的会也有真实时长,
                 -- 用 audioSec 求平均会把它们算进分母里的 0, 概览那个数就随录音开关漂移。
                 AVG(CASE WHEN r.EndedAt IS NOT NULL
                          THEN CAST(DATEDIFF(second, r.StartedAt, r.EndedAt) AS BIGINT) END) AS AvgDurationSec
            FROM @rows r WHERE r.Vis <> N'none';
          SELECT ISNULL(r.CompanyKey, N'') AS CompanyKey, MAX(c.Name) AS Name, COUNT(*) AS Cnt
            FROM @rows r LEFT JOIN dbo.${this._tbl('Company')} c ON c.CompanyKey = r.CompanyKey
            WHERE r.Vis <> N'none'
            GROUP BY ISNULL(r.CompanyKey, N'') ORDER BY Cnt DESC;
          SELECT ISNULL(r.CategoryKey, N'') AS CategoryKey, MAX(k.Name) AS Name, COUNT(*) AS Cnt
            FROM @rows r LEFT JOIN dbo.${this._tbl('MeetingCategory')} k ON k.CategoryKey = r.CategoryKey
            WHERE r.Vis <> N'none'
            GROUP BY ISNULL(r.CategoryKey, N'') ORDER BY Cnt DESC;
          SELECT CONVERT(CHAR(6), r.StartedAt, 112) AS Period, COUNT(*) AS Cnt
            FROM @rows r
            WHERE r.Vis <> N'none' AND r.StartedAt >= @trendFrom
            GROUP BY CONVERT(CHAR(6), r.StartedAt, 112) ORDER BY Period;`)).recordsets;
      const kpi = rs[0]?.[0] ?? {};
      const byPeriod = new Map((rs[3] ?? []).map((x) => [String(x.Period), Number(x.Cnt)]));
      const trend = [];
      for (let i = 5; i >= 0; i--) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
        const period = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        trend.push({ period, count: byPeriod.get(period) ?? 0 });
      }
      return {
        total: Number(kpi.Total ?? 0),
        weekNew: Number(kpi.WeekNew ?? 0),
        pendingArchived: Number(kpi.PendingArchived ?? 0),
        uncoded: Number(kpi.Uncoded ?? 0),
        avgDurationSec: Number.isFinite(Number(kpi.AvgDurationSec)) ? Math.round(Number(kpi.AvgDurationSec)) : 0,
        byCompany: (rs[1] ?? []).map((x) => ({
          companyKey: x.CompanyKey || null,
          name: x.Name || "未确认集团组织",
          count: Number(x.Cnt),
        })),
        byCategory: (rs[2] ?? []).map((x) => ({
          categoryKey: x.CategoryKey || null,
          name: x.Name || "未分类",
          count: Number(x.Cnt),
        })),
        trend,
      };
    }, null);
  }

  /** 集团组织字典(只给启用中的, 按 SortOrder) */
  async listCompanies() {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .query(`
          SELECT CompanyKey, Name, Color, BgColor, Description, SortOrder
            FROM dbo.${this._tbl('Company')} WHERE Status = N'active'
            ORDER BY SortOrder, Id;`);
      return {
        companies: r.recordset.map((c) => ({
          companyKey: c.CompanyKey,
          name: c.Name,
          color: c.Color ?? null,
          bgColor: c.BgColor ?? null,
          description: c.Description ?? null,
          sortOrder: Number(c.SortOrder ?? 0),
        })),
      };
    }, null);
  }

  /** 会议类别字典。CodePrefix 一并带出: 建档表单上要按它预览档案号的中段 */
  async listCategories() {
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .query(`
          SELECT CategoryKey, Name, CodePrefix, Color, BgColor, SortOrder
            FROM dbo.${this._tbl('MeetingCategory')} WHERE Status = N'active'
            ORDER BY SortOrder, Id;`);
      return {
        categories: r.recordset.map((c) => ({
          categoryKey: c.CategoryKey,
          name: c.Name,
          codePrefix: c.CodePrefix ?? null,
          color: c.Color ?? null,
          bgColor: c.BgColor ?? null,
          sortOrder: Number(c.SortOrder ?? 0),
        })),
      };
    }, null);
  }

  async stats() {
    return this._run(async (pool) => {
      const r = await pool.request().query(`
        SELECT
          (SELECT COUNT(*) FROM dbo.${this._tbl('Meeting')}) AS meetings,
          (SELECT COUNT(*) FROM dbo.${this._tbl('MeetingParticipant')}) AS participants,
          (SELECT COUNT(*) FROM dbo.${this._tbl('TranscriptSegment')}) AS segments,
          (SELECT COUNT(*) FROM dbo.${this._tbl('MeetingDecision')}) AS decisions,
          (SELECT COUNT(*) FROM dbo.${this._tbl('MeetingTodo')}) AS todos,
          (SELECT COUNT(*) FROM dbo.${this._tbl('AuditLog')}) AS audit;`);
      const row = r.recordset[0];
      return {
        store: "mssql",
        meetings: Number(row.meetings),
        participants: Number(row.participants),
        segments: Number(row.segments),
        decisions: Number(row.decisions),
        todos: Number(row.todos),
        audit: Number(row.audit),
      };
    }, { store: "mssql", meetings: -1, participants: -1, segments: -1, decisions: -1, todos: -1, audit: -1, error: "db unavailable" });
  }
}
