-- ============================================================================
-- livekit_meeting - Phase 1-D 转写持久化初始化脚本 (SQL Server / Azure SQL Edge)
-- 目标库: 公司 SQL Server (生产) / Azure SQL Edge (本地 arm64 开发)
--
-- 执行方式:
--   sqlcmd -S <host>,<port> -U <user> -P <pwd> -i init.sql
--   (或用 SSMS / Azure Data Studio 打开执行)
--
-- 说明:
--   1) 本脚本在**已存在的目标库 Framework_Silan** 下创建下列 10 张 Meet_ 前缀的表
--      (见各段编号), 与 gateway 侧 SqlServerTranscriptStore / MemoryTranscriptStore
--      字段一一对应。运行时以 sqlServerStore.js 里幂等执行的 DDL 为准,
--      本脚本用于手动初始化或 DBA 评审。
--   2) gateway 首次连接时也会自动幂等执行同构的建表逻辑,
--      本脚本用于手动预先初始化、交给 DBA 评审或临时查询。
--   3) 幂等: 表存在则跳过建表, 可重复执行; 库 Framework_Silan 已存在, 不在此创建。
--      ⚠ 只动 Meet_ 前缀的表, 绝不触碰该库内其它任何表。
--
-- 【表名前缀说明】本脚本建的表统一带 `Meet_` 前缀(如 dbo.Meet_Meeting),
--   面向**公司库 Framework_Silan**(服务器/生产库)使用。本地开发用的是本地库
--   livikit(表名**无前缀**, 由运行时环境变量 DB_TABLE_PREFIX="" 控制), 该场景下
--   gateway / egress-ctl 首次连接时会自动幂等建表, **无需**运行本脚本。
--   表名前缀由代码从环境变量 DB_TABLE_PREFIX 读取: 服务器为 "Meet_", 本地为 ""。
-- ============================================================================

USE [Framework_Silan];
GO

-- ----------------------------------------------------------------------------
-- 1. 会议 (Meeting)
--    一次入会会话 = 一行; 同名房间可复用 -> 一个 RoomName 允许多行(每场一条)
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_Meeting', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_Meeting (
        Id          BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_Meeting PRIMARY KEY,
        RoomName    NVARCHAR(128)         NOT NULL,                    -- LiveKit room 名
        Title       NVARCHAR(256)         NULL,                        -- 会议标题(后续业务层可填)
        Host        NVARCHAR(128)         NULL,                        -- 召集人(主持人, claimHost 先到先得; 旧数据 NULL=未记录)
        Status      NVARCHAR(16)          NOT NULL CONSTRAINT DF_Meeting_Status DEFAULT N'active', -- active/ended
        StartedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_StartedAt DEFAULT SYSUTCDATETIME(),
        EndedAt     DATETIME2(3)          NULL,
        CreatedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_CreatedAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_Meeting_Room_Started ON dbo.Meet_Meeting (RoomName, StartedAt);
    CREATE INDEX IX_Meeting_Status ON dbo.Meet_Meeting (Status, StartedAt);
END
GO

-- 历史库补召集人列(与 gateway 运行期 DDL 同一迁移, 谁先跑都一样幂等)
IF COL_LENGTH(N'dbo.Meet_Meeting', N'Host') IS NULL
    ALTER TABLE dbo.Meet_Meeting ADD Host NVARCHAR(128) NULL;
GO

-- 历史库存在 UQ_Meeting_RoomName UNIQUE(RoomName): 会让同名房间永远复用同一场会议,
-- 隔天复用房间名会把历次会议内容并入同一场(问答/总结混入历史内容), 必须删除。
IF EXISTS (SELECT 1 FROM sys.key_constraints WHERE name = N'UQ_Meeting_RoomName' AND parent_object_id = OBJECT_ID(N'dbo.Meet_Meeting'))
    ALTER TABLE dbo.Meet_Meeting DROP CONSTRAINT UQ_Meeting_RoomName;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Meeting_Room_Started' AND object_id = OBJECT_ID(N'dbo.Meet_Meeting'))
    CREATE INDEX IX_Meeting_Room_Started ON dbo.Meet_Meeting (RoomName, StartedAt);
GO

-- ----------------------------------------------------------------------------
-- 2. 参会者 (MeetingParticipant)
--    会议内出现过的采集端参与者; (MeetingId, Participant) 唯一
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_MeetingParticipant', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_MeetingParticipant (
        Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingParticipant PRIMARY KEY,
        MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MP_Meeting REFERENCES dbo.Meet_Meeting(Id),
        Participant   NVARCHAR(128)         NOT NULL,                  -- LiveKit identity (采集端)
        DisplayName   NVARCHAR(128)         NULL,                      -- 展示名(可空)
        JoinedAt      DATETIME2(3)          NOT NULL CONSTRAINT DF_MP_JoinedAt DEFAULT SYSUTCDATETIME(),
        LeftAt        DATETIME2(3)          NULL,
        CONSTRAINT UQ_MP_Meeting_Participant UNIQUE (MeetingId, Participant)
    );
    CREATE INDEX IX_MP_MeetingId ON dbo.Meet_MeetingParticipant (MeetingId);
END
GO

-- ----------------------------------------------------------------------------
-- 3. 转写段 (TranscriptSegment)  -- 核心表
--    每一条 final 转写段 = 一行; partial 不落库(实时预览, 会被 final 覆盖)
--    字段与 gateway transcript 事件一一对应
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_TranscriptSegment', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_TranscriptSegment (
        Id                BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_TranscriptSegment PRIMARY KEY,
        MeetingId         BIGINT                NOT NULL CONSTRAINT FK_TS_Meeting REFERENCES dbo.Meet_Meeting(Id),
        -- 归属: Participant=采集端(哪台设备的麦克风), Speaker=真实说话人(P1-C 声纹覆盖后)
        Participant       NVARCHAR(128)         NOT NULL,
        Speaker           NVARCHAR(128)         NOT NULL,
        SpeakerOverridden BIT                   NOT NULL CONSTRAINT DF_TS_SpeakerOverridden DEFAULT 0, -- 1=已被声纹校正覆盖
        SpeakerLabel      NVARCHAR(128)         NULL,                  -- 声纹说话人标签(diarize 聚类, 仅展示/问答过滤, 可空)
        -- 链路与引擎
        Link              NVARCHAR(4)           NOT NULL CONSTRAINT DF_TS_Link DEFAULT N'A',           -- A/B
        EngineSessionId   NVARCHAR(64)          NULL,                                                  -- funasr session_id
        -- 内容与时间
        Text              NVARCHAR(MAX)         NOT NULL,               -- 转写文本(UTF-16, 中文无损)
        StartMs           BIGINT                NOT NULL,               -- 墙上绝对时间戳(毫秒); = 该人 ASR 会话起点 + 段内偏移
        EndMs             BIGINT                NOT NULL,               -- 同上; 跨人可比但无共同零点(换算见 frontend playback.js/export.js)
        AsrModel          NVARCHAR(64)          NULL,                   -- 如 funasr-paraformer-zh-streaming+offline
        LatencyMs         INT                   NULL,                   -- 送达 ASR 到出结果的延迟
        -- P1-C 声纹匹配信息(可空, 诊断用)
        SpkSimSelf        FLOAT                 NULL,
        SpkSimOther       FLOAT                 NULL,
        SpkSimOtherName   NVARCHAR(128)         NULL,
        -- 落库时间
        CreatedAt         DATETIME2(3)          NOT NULL CONSTRAINT DF_TS_CreatedAt DEFAULT SYSUTCDATETIME()
    );
    -- 按会议+时间查转写(复盘/导出)
    CREATE INDEX IX_TS_Meeting_EndMs ON dbo.Meet_TranscriptSegment (MeetingId, EndMs);
    -- 按说话人查(统计发言)
    CREATE INDEX IX_TS_Speaker ON dbo.Meet_TranscriptSegment (Speaker, CreatedAt);
END
GO

-- 声纹说话人标签(spk_mode=diarize 的聚类结果)。与 Speaker(采集端, 审计口径)刻意分列,
-- 见 sqlServerStore.js 同构迁移。
IF COL_LENGTH(N'dbo.Meet_TranscriptSegment', N'SpeakerLabel') IS NULL
    ALTER TABLE dbo.Meet_TranscriptSegment ADD SpeakerLabel NVARCHAR(128) NULL;
GO

-- ----------------------------------------------------------------------------
-- 4. 录制 (Recording)  -- Phase 1-E
--    每次录制(RoomComposite Egress -> MinIO 混音音频)一行; 大文件存 MinIO, 表存元数据
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_Recording', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_Recording (
        Id          BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_Recording PRIMARY KEY,
        RoomName    NVARCHAR(128)         NOT NULL,
        EgressId    NVARCHAR(64)          NULL,
        Status      NVARCHAR(16)          NOT NULL CONSTRAINT DF_Recording_Status DEFAULT N'starting', -- starting/recording/stopping/completed/failed/aborted
        FilePath    NVARCHAR(512)         NULL,                  -- MinIO 对象 key
        FileSize    BIGINT                NULL,
        DurationMs  BIGINT                NULL,
        Title       NVARCHAR(256)         NULL,
        Error       NVARCHAR(1024)        NULL,
        StartedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Recording_StartedAt DEFAULT SYSUTCDATETIME(),
        EndedAt     DATETIME2(3)          NULL
    );
    CREATE INDEX IX_Recording_Room ON dbo.Meet_Recording (RoomName, StartedAt);
    CREATE INDEX IX_Recording_Egress ON dbo.Meet_Recording (EgressId);
END
GO

-- Recording 的三个后补列(与 egress-ctl / gateway 运行期 DDL 同一迁移, 谁先跑都幂等):
--   MeetingId  录制所属场次(历史页按场次取录音); 无 FK, 跨服务解耦
--   UpdatedAt  对账用的"最后推进时刻", 陈旧判定靠它(SQL 端 DATEDIFF)
--   Operator   触发录音的人(会议级共享录音仅作展示/审计, 不再参与可见性过滤);
--              历史页行集要 SELECT 它, 列不存在是**编译期**
--              错误(整条语句失败), 所以这张表哪怕由别人先建, 本脚本也必须补齐
IF COL_LENGTH(N'dbo.Meet_Recording', N'MeetingId') IS NULL
    ALTER TABLE dbo.Meet_Recording ADD MeetingId BIGINT NULL;
GO
IF COL_LENGTH(N'dbo.Meet_Recording', N'UpdatedAt') IS NULL
    ALTER TABLE dbo.Meet_Recording ADD UpdatedAt DATETIME2(3) NULL;
GO
IF COL_LENGTH(N'dbo.Meet_Recording', N'Operator') IS NULL
    ALTER TABLE dbo.Meet_Recording ADD Operator NVARCHAR(128) NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Recording_Meeting' AND object_id = OBJECT_ID(N'dbo.Meet_Recording'))
    CREATE INDEX IX_Recording_Meeting ON dbo.Meet_Recording (MeetingId, StartedAt);
GO

-- ----------------------------------------------------------------------------
-- 5. 会议决策 (MeetingDecision)  -- Phase 4 AI 纪要
--    AI 从转写中提炼的"已达成的决定", 一条一行。
--    主写入口是 appendMeetingAi(追加式 + 按 TextKey 去重, 服务滚动摘要的重复抽取);
--    saveMeetingAi(覆盖式先删后插)只服务"用户点重新生成"这种一次性全量动作。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_MeetingDecision', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_MeetingDecision (
        Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingDecision PRIMARY KEY,
        MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MD_Meeting REFERENCES dbo.Meet_Meeting(Id),
        Text          NVARCHAR(1024)        NOT NULL,
        Owner         NVARCHAR(128)         NULL,                      -- 负责人(转写中未提及则 NULL)
        SourceStartMs BIGINT                NULL,                      -- 依据的转写段 StartMs(墙上毫秒), 可空
        CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_MD_CreatedAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_MD_MeetingId ON dbo.Meet_MeetingDecision (MeetingId);
END
GO

-- 追加式写入的去重键(规范化文本, 由 JS 侧 normAiKey 算好后存入库, 见 appendMeetingAi)。
-- 可空是刻意的: 人工新增的行没有键(不参与去重), 老行也没有 —— 回填会误合并历史重复行。
IF COL_LENGTH(N'dbo.Meet_MeetingDecision', N'TextKey') IS NULL
    ALTER TABLE dbo.Meet_MeetingDecision ADD TextKey NVARCHAR(200) NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_MD_Meeting_TextKey' AND object_id = OBJECT_ID(N'dbo.Meet_MeetingDecision'))
    CREATE INDEX IX_MD_Meeting_TextKey ON dbo.Meet_MeetingDecision (MeetingId, TextKey);
GO

-- ----------------------------------------------------------------------------
-- 6. 会议待办 (MeetingTodo)  -- Phase 4 AI 纪要
--    Status 供后续人工流转(open/done); 整场重新生成会覆盖并把它重置为 open,
--    滚动摘要走的追加式写入则绝不碰已有行。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_MeetingTodo', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_MeetingTodo (
        Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingTodo PRIMARY KEY,
        MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MT_Meeting REFERENCES dbo.Meet_Meeting(Id),
        Text          NVARCHAR(1024)        NOT NULL,
        Owner         NVARCHAR(128)         NULL,
        Status        NVARCHAR(16)          NOT NULL CONSTRAINT DF_MT_Status DEFAULT N'open', -- open/done
        SourceStartMs BIGINT                NULL,
        CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_MT_CreatedAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_MT_MeetingId ON dbo.Meet_MeetingTodo (MeetingId);
END
GO

IF COL_LENGTH(N'dbo.Meet_MeetingTodo', N'TextKey') IS NULL
    ALTER TABLE dbo.Meet_MeetingTodo ADD TextKey NVARCHAR(200) NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_MT_Meeting_TextKey' AND object_id = OBJECT_ID(N'dbo.Meet_MeetingTodo'))
    CREATE INDEX IX_MT_Meeting_TextKey ON dbo.Meet_MeetingTodo (MeetingId, TextKey);
GO

-- ----------------------------------------------------------------------------
-- 7. 审计日志 (AuditLog)  -- Phase 5
--    只写不改的流水。写入方是 token-service(只有它验签过 join token, 才有可信的
--    操作者身份), 经 gateway 的 POST /audit 转调落库 —— token-service 不直连数据库。
--    ActorKnown: Actor 是否来自验签通过的 identity。0 表示无从校验时记下的自报值
--    (如历史页删录音时房间已消失)。没有这一位, 可信身份和可伪造字符串会混在同一列。
--    列定义与 src/persistence/sqlServerStore.js 的 DDL 保持一致(运行时以那份为准)。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_AuditLog', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_AuditLog (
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
    CREATE INDEX IX_Audit_Created ON dbo.Meet_AuditLog (CreatedAt);
    CREATE INDEX IX_Audit_Room ON dbo.Meet_AuditLog (RoomName, CreatedAt);
    CREATE INDEX IX_Audit_Action ON dbo.Meet_AuditLog (Action, CreatedAt);
END
GO

-- ----------------------------------------------------------------------------
-- 8. 会议问答 (MeetingQa)
--    会中「问答」面板每生成一轮答案就落一行, 会后在历史会议页回看。
--    与 AuditLog 的分工: 审计记"有人发起了问答"(qa.ask, 含被兜底拒绝的), 按保留期清理;
--    本表只存真正产出答案的正文, 属于会议内容, 不跟随审计的保留期消失。
--    Answer 用 NVARCHAR(MAX): LLM 的总结常达数千字, 审计的 Detail(1024) 装不下。
--    列定义与 src/persistence/sqlServerStore.js 的 DDL 保持一致(运行时以那份为准)。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_MeetingQa', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_MeetingQa (
        Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingQa PRIMARY KEY,
        MeetingId     BIGINT                NOT NULL CONSTRAINT FK_QA_Meeting REFERENCES dbo.Meet_Meeting(Id),
        Actor         NVARCHAR(128)         NULL,                     -- 提问人(验签通过时为 join token 的 identity)
        ActorKnown    BIT                   NOT NULL CONSTRAINT DF_QA_ActorKnown DEFAULT 0,
        Question      NVARCHAR(1024)        NOT NULL,
        Answer        NVARCHAR(MAX)         NOT NULL,                 -- Markdown 原文
        SpeakerFilter NVARCHAR(128)         NULL,                     -- 「观点总结」指定的发言人; NULL=全场
        ContextSegs   INT                   NOT NULL CONSTRAINT DF_QA_ContextSegs DEFAULT 0, -- 当时喂给模型的转写段数
        CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_QA_CreatedAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_QA_Meeting_Created ON dbo.Meet_MeetingQa (MeetingId, CreatedAt);
END
GO

-- 问答覆盖范围: ContextSegs 只记"用了多少条", 没有分母等于没记 —— 120 条既可能是
-- "整场就 120 条", 也可能是"3 小时会议的最后 120 条", 两种答案的可信度完全不同。
--   TotalSegs:     提问时本场转写总条数(分母)
--   CoveredFromMs: 被纳入的首条转写时间(墙上时间戳, 口径同 TranscriptSegment.StartMs)
-- 均可空: 老行没有这两个值, 展示时按"未记录"处理而不是猜一个。
IF COL_LENGTH(N'dbo.Meet_MeetingQa', N'TotalSegs') IS NULL
    ALTER TABLE dbo.Meet_MeetingQa ADD TotalSegs INT NULL;
GO
IF COL_LENGTH(N'dbo.Meet_MeetingQa', N'CoveredFromMs') IS NULL
    ALTER TABLE dbo.Meet_MeetingQa ADD CoveredFromMs BIGINT NULL;
GO

-- ----------------------------------------------------------------------------
-- 9. 会议聊天 (MeetingChat)
--    会中「聊天」面板每条消息落一行(实时广播仍走 LiveKit DataChannel, 本表只是留档),
--    会后在历史会议页回看。与 MeetingQa 同理: 聊天正文是会议内容, 不并入 AuditLog。
--    与问答的差别: 没有场次时由 appendChat 自动建场次(转写默认关闭, 否则多数会议
--    的聊天无处可存)。
--    列定义与 src/persistence/sqlServerStore.js 的 DDL 保持一致(运行时以那份为准)。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_MeetingChat', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_MeetingChat (
        Id         BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingChat PRIMARY KEY,
        MeetingId  BIGINT                NOT NULL CONSTRAINT FK_MC_Meeting REFERENCES dbo.Meet_Meeting(Id),
        Actor      NVARCHAR(128)         NULL,                     -- 发言人(验签通过时为 join token 的 identity)
        ActorKnown BIT                   NOT NULL CONSTRAINT DF_MC_ActorKnown DEFAULT 0,
        Text       NVARCHAR(2000)        NOT NULL,                 -- 前端已截 2000 字符
        CreatedAt  DATETIME2(3)          NOT NULL CONSTRAINT DF_MC_CreatedAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_MC_Meeting_Created ON dbo.Meet_MeetingChat (MeetingId, CreatedAt);
END
GO

-- ----------------------------------------------------------------------------
-- 10. 会中滚动摘要 (MeetingRollingSummary)
--     一轮 = 转写游标从 FromSegId 推进到 ToSegId 期间新增的转写, 压缩成一段摘要。
--     按 SegId 区间而非时间窗存: 游标必须是**能事后自证**的 —— 取 MAX(ToSegId) 就是
--     当前进度, 不需要额外游标列, 也就结构上不可能出现"游标说摘到 500、摘要只覆盖到
--     480"的自相矛盾; 顺带天然幂等, 同一区间不会被摘第二次。
--     缺这张表的后果不是报错而是静默退化: 长会议的问答又只能基于最后几百条,
--     且事后看不出来。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_MeetingRollingSummary', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_MeetingRollingSummary (
        Id        BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MRS PRIMARY KEY,
        MeetingId BIGINT                NOT NULL CONSTRAINT FK_MRS_Meeting REFERENCES dbo.Meet_Meeting(Id),
        FromSegId BIGINT                NOT NULL,
        ToSegId   BIGINT                NOT NULL,
        SegCount  INT                   NOT NULL CONSTRAINT DF_MRS_SegCount DEFAULT 0,
        Summary   NVARCHAR(MAX)         NOT NULL,                 -- 给模型续读用, 截断会直接损害最终答案
        CreatedAt DATETIME2(3)          NOT NULL CONSTRAINT DF_MRS_CreatedAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_MRS_Meeting_ToSeg ON dbo.Meet_MeetingRollingSummary (MeetingId, ToSegId);
END
GO

-- ============================================================================
-- 【平台表 11-18】会议纪要管理平台(原型 v1.0 落地)新增表
--
-- 共同口径(与 sqlServerStore.js 的 buildDDL 完全同构, 运行时以那份为准):
--   * 只增不改: 上面 10 张会议表的列一律不动, 平台维度全部挂在新表上。
--     存量会议没有 Meet_Minute 行时按「待归档」展示, **不做回填** —— 回填等于给
--     一场没人确认过集团组织/类别的会议编造归档属性, 之后所有统计口径都不可信。
--   * 字典用 Key(NVARCHAR) 而非自增 Id 外键: 集团组织/类别是业务语义标识, 门户组织数据
--     到位后要拿它直接对号。故本段不建 FK 到字典表(允许先插字典后建表, 也便于 DBA 评审)。
--   * 人名列(Recorder/Creator/Grantee/Requester)在身份体系接入前存自报 identity,
--     接入后用 MinuteAttendee.UserId 等列补挂权威账号; 文本列刻意保留, 否则历史授权
--     会随迁移蒸发。
--   * 权限(谁能读哪篇)的判定逻辑在应用层, 库里只存事实(名单/授权/密级标记)。
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 11. 集团组织字典 (Company)
--     一篇纪要只归属一家集团组织; 页头「数据范围」切换器按它收敛所有页面。
--     5 家初始值取自平台原型; 后续可增可停用(Status), 不改代码。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_Company', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_Company (
        Id          INT IDENTITY(1,1)   NOT NULL CONSTRAINT PK_Company PRIMARY KEY,
        CompanyKey  NVARCHAR(32)        NOT NULL CONSTRAINT UQ_Company_Key UNIQUE,
        Name        NVARCHAR(64)        NOT NULL,
        Color       NVARCHAR(16)        NULL,                    -- 前端标签前景色(设计令牌, 非业务数据)
        BgColor     NVARCHAR(16)        NULL,
        Description NVARCHAR(256)       NULL,
        CodeRoot    NVARCHAR(8)         NULL,                    -- 会议编号根段(士兰总部=SL; 空=取号时回落 SL)
        SortOrder   INT                 NOT NULL CONSTRAINT DF_Company_Sort DEFAULT 0,
        Status      NVARCHAR(16)        NOT NULL CONSTRAINT DF_Company_Status DEFAULT N'active', -- active/disabled
        CreatedAt   DATETIME2(3)        NOT NULL CONSTRAINT DF_Company_Created DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_Company_Status_Sort ON dbo.Meet_Company (Status, SortOrder);
END
GO

-- ----------------------------------------------------------------------------
-- 12. 会议类别字典 (MeetingCategory)
--     CodePrefix: 旧编号格式("JY-<类别>-<年月>-<序号>")的中段, 该格式已于 2026-10-15
--     废弃(现行编号 = <公司 CodeRoot>-<YYYYMMDD>-<随机8位>, 见 sqlServerStore 的
--     _newMinuteCode)。列保留只作历史参照, 不再参与取号。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_MeetingCategory', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_MeetingCategory (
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
    CREATE INDEX IX_Category_Status_Sort ON dbo.Meet_MeetingCategory (Status, SortOrder);
END
GO

-- ----------------------------------------------------------------------------
-- 13. 业务编号发号器 (CodeSeq) —— 旧 JY 档案格式的月度序号台账, 已废弃(现行走随机段,
--     不再读写本表)。表保留只作历史参照。
--     (年月, 前缀) 一行, 取号走 UPDATE ... OUTPUT 保证并发不重号。
--     为什么不用 MAX(Code)+1: 两场会同秒归档会算出同一个号, 而 Minute.Code 上有 UNIQUE
--     约束, 症状是「第二篇归档静默失败」—— 最难查的那类竞态。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_CodeSeq', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_CodeSeq (
        Period  NVARCHAR(6) NOT NULL,                    -- YYYYMM
        Prefix  NVARCHAR(8) NOT NULL,                    -- 类别 CodePrefix, 缺省 JY
        LastNo  INT         NOT NULL CONSTRAINT DF_CodeSeq_LastNo DEFAULT 0,
        CONSTRAINT PK_CodeSeq PRIMARY KEY (Period, Prefix)
    );
END
GO

-- ----------------------------------------------------------------------------
-- 14. 纪要主体 (Minute)  -- 平台核心表, 与 Meet_Meeting 1:1
--     Meeting 记「一场会的客观事实」(房间/起止/转写), Minute 记「一篇档案的业务属性」
--     (分区/类别/正文/密级)。刻意分表而不往 Meeting 加列: 库里还有大量「只有录音没有
--     会议内容」的行, 加列会把它们全部变成半个纪要。
--     生命周期: 建会即建行(有 Code, GenStatus=pending) → 散会生成正文(Archived=1,
--     GenStatus=ready) → 人工修订(ContentSource=manual, ContentRev+1)。
--     「待归档」不是状态而是查询口径: CompanyKey/CategoryKey 任一为 NULL, 或压根没有
--     Minute 行(存量会议)。不在这里存成枚举, 是为了让补录前后的历史统计能各自自洽。
--     Visibility: normal=参会人全文/其他人仅目录(默认) | open=全员公开 | restricted=涉密,
--     非参会需申请授权。判定在应用层, 库里只存这个标记。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_Minute', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_Minute (
        Id            BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Minute PRIMARY KEY,
        MeetingId     BIGINT        NOT NULL CONSTRAINT FK_Minute_Meeting REFERENCES dbo.Meet_Meeting(Id),
        Code          NVARCHAR(32)  NOT NULL CONSTRAINT UQ_Minute_Code UNIQUE,
        CompanyKey    NVARCHAR(32)  NULL,                       -- NULL = 未确认集团组织(待归档)
        CategoryKey   NVARCHAR(32)  NULL,
        Dept          NVARCHAR(128) NULL,                       -- 主办部门(建档时快照)
        Location      NVARCHAR(128) NULL,                       -- 会议室/地点
        Recorder      NVARCHAR(128) NULL,                       -- 记录人
        Creator       NVARCHAR(128) NULL,                       -- 建档人(建会入口的身份)
        Background    NVARCHAR(1024) NULL,                      -- 议题背景(建会时填, 生成时喂给模型)
        Keywords      NVARCHAR(512)  NULL,                      -- JSON 数组文本
        Content       NVARCHAR(MAX)  NULL,                      -- 纪要正文(HTML)
        AiSummary     NVARCHAR(1024) NULL,                      -- 一句话摘要(列表/KPI 用)
        ContentSource NVARCHAR(16)  NOT NULL CONSTRAINT DF_Minute_ContentSource DEFAULT N'none', -- none/ai/manual
        ContentRev    INT           NOT NULL CONSTRAINT DF_Minute_ContentRev DEFAULT 0,          -- 人工修订次数
        GenStatus     NVARCHAR(16)  NOT NULL CONSTRAINT DF_Minute_GenStatus DEFAULT N'pending',  -- pending/running/ready/failed
        GenError      NVARCHAR(512) NULL,                       -- 失败原因(LLM 不可用时排障第一现场)
        GenAttempts   INT           NOT NULL CONSTRAINT DF_Minute_GenAttempts DEFAULT 0,         -- 重试计数, 防毒重试循环
        GeneratedAt   DATETIME2(3)  NULL,
        Visibility    NVARCHAR(16)  NOT NULL CONSTRAINT DF_Minute_Visibility DEFAULT N'normal',  -- normal/open/restricted
        Archived      BIT           NOT NULL CONSTRAINT DF_Minute_Archived DEFAULT 0,            -- 1 = 散会正文已入库
        UpdatedBy     NVARCHAR(128) NULL,
        UpdatedAt     DATETIME2(3)  NULL,
        CreatedAt     DATETIME2(3)  NOT NULL CONSTRAINT DF_Minute_Created DEFAULT SYSUTCDATETIME(),
        CONSTRAINT UQ_Minute_Meeting UNIQUE (MeetingId)
    );
    CREATE INDEX IX_Minute_Company_Created ON dbo.Meet_Minute (CompanyKey, CreatedAt);
    CREATE INDEX IX_Minute_Category ON dbo.Meet_Minute (CategoryKey);
    CREATE INDEX IX_Minute_GenStatus ON dbo.Meet_Minute (GenStatus, CreatedAt);
    CREATE INDEX IX_Minute_Archived ON dbo.Meet_Minute (Archived, CreatedAt);
END
GO

-- ----------------------------------------------------------------------------
-- 15. 参会名单 (MinuteAttendee)  -- 权限判定的基准集合: 「在名单内 = 正文全文可读」
--     不复用 Meet_MeetingParticipant: 那张表记的是**采集端**(哪台设备的麦克风进过会),
--     会出现 user-827 这类匿名值, 也不含没开麦的列席者。名单是业务事实: 建会表单填
--     (Source=manual), 实际入会者合并进来(Source=joined), 身份接入后回填 UserId。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_MinuteAttendee', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_MinuteAttendee (
        Id         BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_MinuteAttendee PRIMARY KEY,
        MinuteId   BIGINT        NOT NULL CONSTRAINT FK_MA_Minute REFERENCES dbo.Meet_Minute(Id),
        Name       NVARCHAR(128) NOT NULL,
        Role       NVARCHAR(16)  NOT NULL CONSTRAINT DF_MA_Role DEFAULT N'attendee', -- host/attendee
        Dept       NVARCHAR(128) NULL,
        CompanyKey NVARCHAR(32)  NULL,
        UserId     NVARCHAR(64)  NULL,                       -- 身份接入后回填门户账号
        Source     NVARCHAR(16)  NOT NULL CONSTRAINT DF_MA_Source DEFAULT N'manual', -- manual/joined
        CreatedAt  DATETIME2(3)  NOT NULL CONSTRAINT DF_MA_Created DEFAULT SYSUTCDATETIME(),
        CONSTRAINT UQ_MA_Minute_Name UNIQUE (MinuteId, Name)
    );
    CREATE INDEX IX_MA_MinuteId ON dbo.Meet_MinuteAttendee (MinuteId);
END
GO

-- ----------------------------------------------------------------------------
-- 16. 查阅申请 (AccessRequest)
--     批的是「谁能读」, 不是纪要内容审批流 —— 纪要本身仍是生成即归档。
--     审批人: 管理员统管; 该会的主持/参会人也能授权自己会议的内容(见应用层 canApprove)。
--     AccessLevel 是**申请人勾选的诉求**(read/write), 本身不产生权利; 生效级别写在
--     Meet_AccessGrant.AccessLevel 上(由审批人决定, 可以低于诉求)。默认 read。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_AccessRequest', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_AccessRequest (
        Id             BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AccessRequest PRIMARY KEY,
        MinuteId       BIGINT        NOT NULL CONSTRAINT FK_AR_Minute REFERENCES dbo.Meet_Minute(Id),
        Requester      NVARCHAR(128) NOT NULL,
        Reason         NVARCHAR(512) NOT NULL,
        AccessLevel    NVARCHAR(8)   NOT NULL CONSTRAINT DF_AR_AccessLevel DEFAULT N'read', -- read/write(申请诉求)
        Status         NVARCHAR(16)  NOT NULL CONSTRAINT DF_AR_Status DEFAULT N'pending', -- pending/approved/rejected/cancelled
        Approver       NVARCHAR(128) NULL,
        ApproveComment NVARCHAR(512) NULL,
        DecidedAt      DATETIME2(3)  NULL,
        CreatedAt      DATETIME2(3)  NOT NULL CONSTRAINT DF_AR_Created DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_AR_Minute_Status ON dbo.Meet_AccessRequest (MinuteId, Status);
    CREATE INDEX IX_AR_Requester ON dbo.Meet_AccessRequest (Requester, CreatedAt);
    CREATE INDEX IX_AR_Status_Created ON dbo.Meet_AccessRequest (Status, CreatedAt);
END
GO
IF COL_LENGTH(N'dbo.Meet_AccessRequest', N'AccessLevel') IS NULL
    ALTER TABLE dbo.Meet_AccessRequest ADD AccessLevel NVARCHAR(8) NOT NULL CONSTRAINT DF_AR_AccessLevel DEFAULT N'read';
GO

-- ----------------------------------------------------------------------------
-- 17. 已放行的查阅权 (AccessGrant)
--     批准后长期有效, 所以**撤销就是删行**: 软删(RevokedAt)要么配过滤唯一索引
--     (Azure SQL Edge 上不值得赌这一下兼容性), 要么放任同一 (MinuteId, Grantee) 多行,
--     让「现在有没有权」退化成一次聚合查询。授权/撤销的痕迹交给 Meet_AuditLog。
--     AccessLevel='write' 只放开**内容**(正文/背景/一句话摘要/关键词); 密级 visibility
--     与集团组织 companyKey 这类档案字段仍只认主持人/名单/记录人/管理员 —— 否则被授权人
--     能把别人锁着的纪要改成公开或搬进自己的分区, 那是提权而不是读写。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_AccessGrant', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_AccessGrant (
        Id              BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AccessGrant PRIMARY KEY,
        MinuteId        BIGINT        NOT NULL CONSTRAINT FK_AG_Minute REFERENCES dbo.Meet_Minute(Id),
        Grantee         NVARCHAR(128) NOT NULL,
        GrantedBy       NVARCHAR(128) NOT NULL,
        Reason          NVARCHAR(512) NULL,
        SourceRequestId BIGINT        NULL,
        AccessLevel     NVARCHAR(8)   NOT NULL CONSTRAINT DF_AG_AccessLevel DEFAULT N'read', -- read/write(生效权利)
        ExpiresAt       DATETIME2(3)  NULL,                  -- NULL = 长期有效
        CreatedAt       DATETIME2(3)  NOT NULL CONSTRAINT DF_AG_Created DEFAULT SYSUTCDATETIME(),
        CONSTRAINT UQ_AG_Minute_Grantee UNIQUE (MinuteId, Grantee)
    );
    CREATE INDEX IX_AG_Grantee_Created ON dbo.Meet_AccessGrant (Grantee, CreatedAt);
END
GO
IF COL_LENGTH(N'dbo.Meet_AccessGrant', N'AccessLevel') IS NULL
    ALTER TABLE dbo.Meet_AccessGrant ADD AccessLevel NVARCHAR(8) NOT NULL CONSTRAINT DF_AG_AccessLevel DEFAULT N'read';
GO

-- ----------------------------------------------------------------------------
-- 18. 纪要附件 (Attachment)
--     只存元数据, 文件本体在 MinIO(ObjectKey 口径同 Meet_Recording.FilePath)。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_Attachment', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_Attachment (
        Id          BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Attachment PRIMARY KEY,
        MinuteId    BIGINT        NOT NULL CONSTRAINT FK_ATT_Minute REFERENCES dbo.Meet_Minute(Id),
        FileName    NVARCHAR(256) NOT NULL,
        ObjectKey   NVARCHAR(512) NOT NULL,
        FileSize    BIGINT        NULL,
        ContentType NVARCHAR(128) NULL,
        Uploader    NVARCHAR(128) NULL,
        CreatedAt   DATETIME2(3)  NOT NULL CONSTRAINT DF_ATT_Created DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_ATT_Minute_Created ON dbo.Meet_Attachment (MinuteId, CreatedAt);
END
GO

-- ----------------------------------------------------------------------------
-- 19. 跨纪要检索问答留档 (MinuteQa)
--     与 Meet_MeetingQa 的区别是「不挂在任何一场会上」: 全库检索的问题没有 MeetingId 可填,
--     硬塞 MeetingQa 要么改它的 NOT NULL + FK(动存量表, 已否), 要么编一个不存在的
--     MeetingId 污染联表。单开一张轻表, 顺带成为「谁在查什么」的检索审计源。
-- ----------------------------------------------------------------------------
IF OBJECT_ID(N'dbo.Meet_MinuteQa', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Meet_MinuteQa (
        Id         BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_MinuteQa PRIMARY KEY,
        Actor      NVARCHAR(128) NULL,
        ActorKnown BIT           NOT NULL CONSTRAINT DF_MQ_ActorKnown DEFAULT 0,
        Question   NVARCHAR(1024) NOT NULL,
        Answer     NVARCHAR(MAX)  NOT NULL,                  -- Markdown 原文
        HitCodes   NVARCHAR(1024) NULL,                      -- 命中纪要的 Code, 逗号分隔
        HitCount   INT            NOT NULL CONSTRAINT DF_MQ_HitCount DEFAULT 0,
        CreatedAt  DATETIME2(3)   NOT NULL CONSTRAINT DF_MQ_Created DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_MQ_Created ON dbo.Meet_MinuteQa (CreatedAt);
END
GO

-- 「谁读过这篇纪要」按 Code 查(Target 列存 Code)。AuditLog 原本只有 CreatedAt/RoomName/
-- Action 三个索引, 缺 Target 会让这个查询全表扫 365 天的审计流水。
IF OBJECT_ID(N'dbo.Meet_AuditLog', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Audit_Target' AND object_id = OBJECT_ID(N'dbo.Meet_AuditLog'))
    CREATE INDEX IX_Audit_Target ON dbo.Meet_AuditLog (Target, CreatedAt);
GO

-- ----------------------------------------------------------------------------
-- 20. 字典初始数据(只在空表时插; 管理员改过的内容不会被本脚本覆盖)
-- ----------------------------------------------------------------------------
IF NOT EXISTS (SELECT 1 FROM dbo.Meet_Company)
INSERT INTO dbo.Meet_Company (CompanyKey, Name, Color, BgColor, Description, SortOrder)
SELECT CompanyKey, Name, Color, BgColor, Description, SortOrder FROM (
    SELECT N'silan_hq'   AS CompanyKey, N'士兰总部'  AS Name, N'#1650e6' AS Color, N'#edf2ff' AS BgColor, N'集团总部 · 战略、销售、财务与集团职能'   AS Description, 1 AS SortOrder UNION ALL
    SELECT N'silan_ic',   N'士兰集成',  N'#0d8f96', N'#e5f6f7', N'8 英寸产线 · 芯片制造、工艺与质量',   2 UNION ALL
    SELECT N'silan_jx',   N'士兰集昕',  N'#0f9d58', N'#e8f6ee', N'12 英寸产线 · IGBT 与功率器件制造',   3 UNION ALL
    SELECT N'xiamen_jk',  N'厦门集科',  N'#e07800', N'#fdf1e0', N'厦门子公司 · 交付保障与供应链协同',   4 UNION ALL
    SELECT N'chengdu_jj', N'成都集佳',  N'#6a3fd1', N'#f1ecfd', N'成都子公司 · 封测基地与人力试点',     5
) s;
GO

IF NOT EXISTS (SELECT 1 FROM dbo.Meet_MeetingCategory)
INSERT INTO dbo.Meet_MeetingCategory (CategoryKey, Name, CodePrefix, Color, BgColor, SortOrder)
SELECT CategoryKey, Name, CodePrefix, Color, BgColor, SortOrder FROM (
    SELECT N'weekly'     AS CategoryKey, N'周例会'   AS Name, N'WL' AS CodePrefix, N'#1650e6' AS Color, N'#edf2ff' AS BgColor, 1 AS SortOrder UNION ALL
    SELECT N'review',     N'评审会',   N'RV', N'#6a3fd1', N'#f1ecfd', 2 UNION ALL
    SELECT N'decision',   N'决策会',   N'DC', N'#d9363e', N'#fdecec', 3 UNION ALL
    SELECT N'tech',       N'技术攻关', N'TK', N'#0d8f96', N'#e5f6f7', 4 UNION ALL
    SELECT N'project',    N'项目推进', N'PJ', N'#e07800', N'#fdf1e0', 5 UNION ALL
    SELECT N'training',   N'培训分享', N'TR', N'#0f9d58', N'#e8f6ee', 6 UNION ALL
    SELECT N'customer',   N'客户会议', N'SV', N'#c2410c', N'#fdeee6', 7 UNION ALL
    SELECT N'brainstorm', N'头脑风暴', N'BS', N'#b45309', N'#fdf3e2', 8
) s;
GO
