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
// 决策/待办条目的入参归一化与去重键: 与 MemoryTranscriptStore 共用同一实现
// (见 transcriptStore.js)。去重键必须共用 —— 两实现的去重口径不一致的话,
// DB_ENABLED 一开一关就会看到两套不同的去重结果。
import { normAiItems, normAiKey } from "./transcriptStore.js";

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

// 空壳收编窗: 无任何内容(转写/聊天/录音)的场次行, 在创建后该时长内可被下一次使用
// 直接复用而非另建(见 _insertMeeting)。与刷新窗刻意不同量级 —— 刷新窗(10s)管
// "断开重连算不算同一场", 收编窗管"空壳行还要不要占一行"; 入会后过场十几分钟再开口
// 是常态, 空壳不该因此裂成两行, 故取小时级。跨出收编窗的旧空壳极少, 由历史页手动清理。
export const MEETING_EMPTY_SHELL_ADOPT_MS = Number(process.env.MEETING_EMPTY_SHELL_ADOPT_MS ?? 2 * 3600 * 1000);

// 幂等建表 DDL(无 GO; tedious 不支持 GO, 每个元素作为一个 batch 执行)。
// pfx = 表名前缀(服务器为 "Meet_", 本地为空字符串): 表名 = dbo.<前缀>base。
// 约束名/索引名(PK_/FK_/UQ_/DF_/IX_...)保持裸名不变 —— 它们是 schema/表级作用域,
// 本地/服务器两库独立不冲突, 无需随前缀变化。
function buildDDL(pfx) {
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
  // 历史页行集要 SELECT r.Operator 做"仅发起人可见"过滤, 而列不存在是编译期错误(整条语句失败)。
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
  Status    NVARCHAR(16)  NOT NULL,
  StartedAt DATETIME2(3)  NOT NULL,
  EndedAt   DATETIME2(3)  NULL,
  RowKey    NVARCHAR(160) NOT NULL
);

INSERT INTO @rows
  SELECT N'meeting', m.Id, m.RoomName, m.Title, m.Host, m.Status, m.StartedAt, m.EndedAt,
         N'm:' + CONVERT(NVARCHAR(32), m.Id)
  FROM dbo.${pfx}Meeting m
  WHERE (@from IS NULL OR m.StartedAt >= @from)
    AND (@to   IS NULL OR m.StartedAt <= @to)
    AND (@q    IS NULL OR m.RoomName LIKE @q OR m.Title LIKE @q)
  UNION ALL
  SELECT N'orphan', NULL, o.RoomName, NULL, NULL, N'orphan', o.FirstAt, NULL, N'room:' + o.RoomName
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
--    RecOperator: 录制发起人, 供历史页做"仅发起人可见"过滤(早期行 NULL 时前端保留展示)
SELECT p.RowKey, r.Id, r.RoomName, r.MeetingId, r.Status, r.FilePath, r.FileSize,
       r.DurationMs, r.Title, r.Error, r.Operator AS RecOperator,
       r.StartedAt AS RecStartedAt, r.EndedAt AS RecEndedAt
FROM (SELECT * FROM @rows ORDER BY StartedAt DESC OFFSET @off ROWS FETCH NEXT @size ROWS ONLY) p
JOIN dbo.${pfx}Recording r ON ${buildBelongsSql(pfx)}
ORDER BY p.StartedAt DESC, r.StartedAt ASC;`;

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
    if (!forceNew) return Number(m.Id);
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
        Date.now() - Number(lastEmptyAt) <= MEETING_IDLE_GRACE_MS);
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
    const ins = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .query(`INSERT INTO dbo.${this._tbl('Meeting')} (RoomName, Status) OUTPUT inserted.Id VALUES (@room, N'active');`);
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

  /** 会议结束(房间内无活跃链路A 连接时); 只结束该房间的场次 */
  async endMeeting(room) {
    return this._run(async (pool) => {
      await pool
        .request()
        .input("room", sql.NVarChar, room)
        .query(`
          UPDATE dbo.${this._tbl('Meeting')} SET Status = N'ended', EndedAt = SYSUTCDATETIME()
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
        .query(`
          UPDATE dbo.${this._tbl('Meeting')} SET Status = N'ended', EndedAt = SYSUTCDATETIME()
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
                  (SELECT MAX(s.CreatedAt) FROM dbo.${this._tbl('TranscriptSegment')} s WHERE s.MeetingId = m.Id),
                  m.StartedAt)) < SYSUTCDATETIME();`);
      return r.recordset.map((row) => ({ id: Number(row.Id), roomName: row.RoomName }));
    }, []);
  }

  /** 结束指定场次(运行期对账用; EndedAt 取最后活动时间, 与启动对账同口径) */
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
  async listHistoryRows({ page = 1, pageSize = 10, from = null, to = null, q = null } = {}) {
    return this._run(async (pool) => {
      const size = Math.min(200, Math.max(1, Math.floor(pageSize)));
      const off = Math.max(0, (Math.floor(page) || 1) - 1) * size;
      const req = pool
        .request()
        .input("off", sql.Int, off)
        .input("size", sql.Int, size)
        .input("from", sql.DateTime2, from == null ? null : new Date(from))
        .input("to", sql.DateTime2, to == null ? null : new Date(to))
        .input("q", sql.NVarChar, q);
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
   * @returns {Promise<boolean>} 本次是否真正写入(false = 已有记录 / 参数无效 / 库不可用)
   */
  async setMeetingHost(meetingId, host) {
    const mid = Number(meetingId);
    const h = String(host ?? "").trim().slice(0, 128);
    if (!Number.isFinite(mid) || mid <= 0 || !h) return false;
    return this._run(async (pool) => {
      const r = await pool
        .request()
        .input("meetingId", sql.BigInt, mid)
        .input("host", sql.NVarChar(128), h)
        .query(`UPDATE dbo.${this._tbl('Meeting')} SET Host = @host WHERE Id = @meetingId AND Host IS NULL;`);
      return (r.rowsAffected[0] ?? 0) > 0;
    }, false);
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
   * @param {number[]} meetingIds
   * @returns {Promise<{ok:boolean, deleted:number, recordingIds:number[], notFound:number[]}|null>}
   *   recordingIds: 这些场次名下的录音 id(供 egress-ctl 删 MinIO 文件);
   *   notFound: 库里不存在的场次 id(调用方据此报"部分失败")。库不可用时返回 null。
   */
  async deleteMeetings(meetingIds) {
    const ids = (Array.isArray(meetingIds) ? meetingIds : [])
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!ids.length) return { ok: true, deleted: 0, recordingIds: [], notFound: [] };
    return this._run(async (pool) => {
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        // 1) 受影响录音 id(供 egress-ctl 删 MinIO 文件)。表可能不存在(egress-ctl 未初始化),
        //    此时 Recording 查询编译期会失败 —— 用 OBJECT_ID 保护, 没有录音表就当 0 条。
        const recIds = [];
        const recTableExists = await new sql.Request(tx)
          .query(`SELECT CASE WHEN OBJECT_ID(N'dbo.${this._tbl('Recording')}', N'U') IS NULL THEN 0 ELSE 1 END AS X;`);
        if (recTableExists.recordset[0]?.X === 1) {
          const qr = await new sql.Request(tx)
            .query(`
              SELECT Id FROM dbo.${this._tbl('Recording')}
              WHERE MeetingId IN (${ids.join(",")}) AND MeetingId IS NOT NULL;`);
          for (const r of qr.recordset) recIds.push(Number(r.Id));
        }
        // 2) 确认存在哪些场次(用于 notFound 报告; 不存在的场次不报错)
        const exists = new Set();
        const er = await new sql.Request(tx)
          .query(`SELECT Id FROM dbo.${this._tbl('Meeting')} WHERE Id IN (${ids.join(",")});`);
        for (const r of er.recordset) exists.add(Number(r.Id));
        // 3) 级联删除: 先子表后主表(依赖 FK 顺序)。IN 列表已由 ids 过滤成纯数字, 无注入面。
        for (const tbl of ["MeetingParticipant", "TranscriptSegment", "MeetingDecision", "MeetingTodo", "MeetingQa", "MeetingChat", "MeetingRollingSummary"]) {
          await new sql.Request(tx)
            .query(`DELETE FROM dbo.${this._tbl(tbl)} WHERE MeetingId IN (${ids.join(",")});`);
        }
        const dr = await new sql.Request(tx)
          .query(`DELETE FROM dbo.${this._tbl('Meeting')} OUTPUT deleted.Id WHERE Id IN (${ids.join(",")});`);
        await tx.commit();
        const deleted = dr.recordset.length;
        return {
          ok: true,
          deleted,
          recordingIds: recIds,
          notFound: ids.filter((n) => !exists.has(n)),
        };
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
   * "用户点重新生成"这种一次性全量动作; 而滚动摘要是每 150 条一轮的**重复抽取**, 两者
   * 相撞的后果是用户刚勾掉的待办 Status 被清回 open —— 每十分钟清一次。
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
            AND (@spk IS NULL OR Speaker = @spk OR Participant = @spk OR SpeakerLabel = @spk)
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
   * 问答上下文用它取"摘要还没覆盖到的尾巴": 摘要是 150 条一轮, 尾巴必然不足一轮,
   * 但一场两小时、摘要失败过几轮的会议, 未覆盖部分可能有上千条 —— 那时不能整段拉回。
   *
   * 与 listSegmentsAfter 的区别不是"方向反一下"这种写法差异, 而是**取哪一端**:
   * 那个要的是区间起点往后(抽取必须从头按序看), 这个要的是末尾(问答只看最近原文)。
   * 用 listSegmentsAfter 取 limit 条再截尾, 会把中间那段白读回来。
   *
   * @param {string} [speaker] 只取该发言人的条目。「观点总结 · Alice」用它把窗口预算
   *   全花在 Alice 的发言上 —— 否则先按全场取满 400 条再在前端过滤, Alice 说的不到
   *   一成时, 真正进上下文的只有最后几十句她自己的话, 而覆盖范围仍然按全场算, 数字是假的。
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
            AND (@spk IS NULL OR Speaker = @spk OR Participant = @spk OR SpeakerLabel = @spk)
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
            AND (@spk IS NULL OR Speaker = @spk OR Participant = @spk OR SpeakerLabel = @spk);`);
      return Number(r.recordset[0]?.Cnt ?? 0);
    }, 0);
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
   * 某一场的问答记录(历史会议页回看), 按发生顺序返回。
   * @returns {Promise<{meetingId:number, roomName:string, items:Array}|null>}
   *   场次不存在返回 null(与 getMeetingAi 一致); DB 不可用返回 null。
   */
  async listQa(meetingId) {
    const mid = Number(meetingId);
    return this._run(async (pool) => {
      const m = await pool
        .request()
        .input("id", sql.BigInt, mid)
        .query(`SELECT Id, RoomName FROM dbo.${this._tbl('Meeting')} WHERE Id = @id;`);
      if (!m.recordset.length) return null;
      const qs = await pool
        .request()
        .input("id", sql.BigInt, mid)
        .query(`
          SELECT Id, Actor, ActorKnown, Question, Answer, SpeakerFilter, ContextSegs,
                 TotalSegs, CoveredFromMs, CreatedAt
          FROM dbo.${this._tbl('MeetingQa')} WHERE MeetingId = @id ORDER BY Id;`);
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
  async listQaByRoom(room) {
    return this._run(async (pool) => {
      const qs = await pool
        .request()
        .input("room", sql.NVarChar(128), String(room))
        .query(`
          SELECT TOP (500)
                 q.Id, q.MeetingId, m.StartedAt AS MeetingStartedAt,
                 q.Actor, q.ActorKnown, q.Question, q.Answer, q.SpeakerFilter,
                 q.ContextSegs, q.TotalSegs, q.CoveredFromMs, q.CreatedAt
          FROM dbo.${this._tbl('MeetingQa')} q
          JOIN dbo.${this._tbl('Meeting')} m ON m.Id = q.MeetingId
          WHERE m.RoomName = @room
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
