-- ============================================================================
-- livikit_meeting - Phase 1-D 转写持久化初始化脚本 (SQL Server / Azure SQL Edge)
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
        Status      NVARCHAR(16)          NOT NULL CONSTRAINT DF_Meeting_Status DEFAULT N'active', -- active/ended
        StartedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_StartedAt DEFAULT SYSUTCDATETIME(),
        EndedAt     DATETIME2(3)          NULL,
        CreatedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_CreatedAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_Meeting_Room_Started ON dbo.Meet_Meeting (RoomName, StartedAt);
    CREATE INDEX IX_Meeting_Status ON dbo.Meet_Meeting (Status, StartedAt);
END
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

-- ----------------------------------------------------------------------------
-- 5. 会议决策 (MeetingDecision)  -- Phase 4 AI 纪要
--    AI 从转写中提炼的"已达成的决定", 一条一行; 由 gateway 的 saveMeetingAi
--    覆盖式重写(先删后插), 见 src/persistence/sqlServerStore.js。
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

-- ----------------------------------------------------------------------------
-- 6. 会议待办 (MeetingTodo)  -- Phase 4 AI 纪要
--    Status 供后续人工流转(open/done); 整场重新生成会覆盖并把它重置为 open。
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
