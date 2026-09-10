-- ============================================================================
-- livikit_meeting - Track 1 转写持久化表结构 (SQL Server / T-SQL)
-- 目标库: 公司 SQL Server (Framework_Silan, 生产最终落库)
-- 说明: 本 DDL 与 gateway 侧 MemoryTranscriptStore 字段一一对应,
--       后续把内存实现替换为 SQL Server 实现时无需改表结构/调用方。
-- ⚠ 本脚本是**删表重建**: 只 DROP/重建 Meet_ 前缀的表, 绝不触碰该库内其它任何表。
--
-- 【表名前缀说明】本脚本建的表统一带 `Meet_` 前缀(如 dbo.Meet_Meeting),
--   面向**公司库 Framework_Silan**(服务器/生产库)使用。本地开发用的是本地库
--   livikit(表名**无前缀**, 由运行时环境变量 DB_TABLE_PREFIX="" 控制), 该场景下
--   gateway / egress-ctl 首次连接时会自动幂等建表, **无需**运行本脚本。
--   表名前缀由代码从环境变量 DB_TABLE_PREFIX 读取: 服务器为 "Meet_", 本地为 ""。
-- ============================================================================

USE [Framework_Silan];
GO

IF OBJECT_ID(N'dbo.Meet_MeetingTodo', N'U') IS NOT NULL DROP TABLE dbo.Meet_MeetingTodo;
IF OBJECT_ID(N'dbo.Meet_MeetingDecision', N'U') IS NOT NULL DROP TABLE dbo.Meet_MeetingDecision;
IF OBJECT_ID(N'dbo.Meet_TranscriptSegment', N'U') IS NOT NULL DROP TABLE dbo.Meet_TranscriptSegment;
IF OBJECT_ID(N'dbo.Meet_MeetingParticipant', N'U') IS NOT NULL DROP TABLE dbo.Meet_MeetingParticipant;
IF OBJECT_ID(N'dbo.Meet_Meeting', N'U') IS NOT NULL DROP TABLE dbo.Meet_Meeting;
GO

-- ----------------------------------------------------------------------------
-- 1. 会议 (Meeting)
--    一次入会会话 = 一行; 同名房间可复用 -> 一个 RoomName 允许多行(每场一条),
--    "当前这一场" = 该 RoomName 下 StartedAt 最新的行
-- ----------------------------------------------------------------------------
CREATE TABLE dbo.Meet_Meeting (
    Id          BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_Meeting PRIMARY KEY,
    RoomName    NVARCHAR(128)         NOT NULL,                    -- LiveKit room 名
    Title       NVARCHAR(256)         NULL,                        -- 会议标题(后续业务层可填)
    Status      NVARCHAR(16)          NOT NULL CONSTRAINT DF_Meeting_Status DEFAULT N'active', -- active/ended
    StartedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_StartedAt DEFAULT SYSUTCDATETIME(),
    EndedAt     DATETIME2(3)          NULL,
    CreatedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_CreatedAt DEFAULT SYSUTCDATETIME()
);
GO

CREATE INDEX IX_Meeting_Room_Started ON dbo.Meet_Meeting (RoomName, StartedAt);
GO

CREATE INDEX IX_Meeting_Status ON dbo.Meet_Meeting (Status, StartedAt);
GO

-- ----------------------------------------------------------------------------
-- 2. 参会者 (MeetingParticipant)
--    会议内出现过的采集端参与者; (MeetingId, Participant) 唯一
-- ----------------------------------------------------------------------------
CREATE TABLE dbo.Meet_MeetingParticipant (
    Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingParticipant PRIMARY KEY,
    MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MP_Meeting REFERENCES dbo.Meet_Meeting(Id),
    Participant   NVARCHAR(128)         NOT NULL,                  -- LiveKit identity (采集端)
    DisplayName   NVARCHAR(128)         NULL,                      -- 展示名(可空)
    JoinedAt      DATETIME2(3)          NOT NULL CONSTRAINT DF_MP_JoinedAt DEFAULT SYSUTCDATETIME(),
    LeftAt        DATETIME2(3)          NULL,
    CONSTRAINT UQ_MP_Meeting_Participant UNIQUE (MeetingId, Participant)
);
GO

CREATE INDEX IX_MP_MeetingId ON dbo.Meet_MeetingParticipant (MeetingId);
GO

-- ----------------------------------------------------------------------------
-- 3. 转写段 (TranscriptSegment)  -- 核心表
--    每一条 final 转写段 = 一行; partial 不落库(实时预览, 会被 final 覆盖)
--    字段与 gateway transcript 事件一一对应
-- ----------------------------------------------------------------------------
CREATE TABLE dbo.Meet_TranscriptSegment (
    Id                BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_TranscriptSegment PRIMARY KEY,
    MeetingId         BIGINT                NOT NULL CONSTRAINT FK_TS_Meeting REFERENCES dbo.Meet_Meeting(Id),
    -- 归属: Participant=采集端(哪台设备的麦克风), Speaker=真实说话人(P1-C 声纹覆盖后)
    Participant       NVARCHAR(128)         NOT NULL,
    Speaker           NVARCHAR(128)         NOT NULL,
    SpeakerOverridden BIT                   NOT NULL CONSTRAINT DF_TS_SpeakerOverridden DEFAULT 0, -- 1=已被声纹校正覆盖
    -- 声纹说话人标签(spk_mode=diarize 聚类结果, 如 "Alice·说话人2"); 与 Speaker(采集端)分列:
    -- 标签是进程内存聚类, 重启/换场次可能重排, 仅供问答/展示按"说话人N"过滤, 可空
    SpeakerLabel      NVARCHAR(128)         NULL,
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
    CreatedAt         DATETIME2(3)          NOT NULL CONSTRAINT DF_TS_CreatedAt DEFAULT SYSUTCDATETIME(),
);
GO

-- 按会议+时间查转写(复盘/导出)
CREATE INDEX IX_TS_Meeting_EndMs ON dbo.Meet_TranscriptSegment (MeetingId, EndMs);
-- 按说话人查(统计发言)
CREATE INDEX IX_TS_Speaker ON dbo.Meet_TranscriptSegment (Speaker, CreatedAt);
GO

-- ----------------------------------------------------------------------------
-- 4. 会议决策 (MeetingDecision)  -- Phase 4 AI 纪要
--    AI 从转写中提炼的"已达成的决定", 一条一行(结构化, 不再只存在于总结文本里)。
--    SourceStartMs: 依据的转写段 StartMs(墙上毫秒), 用于点决策跳回录音/转写原文;
--                   模型可能给多条依据, 这里只存最早的一条(可空)。
--    写入口: 见 persistence/*.js 的 saveMeetingAi —— 覆盖式重写(先删后插),
--            所以同一场重复生成纪要不会产生重复行。
-- ----------------------------------------------------------------------------
CREATE TABLE dbo.Meet_MeetingDecision (
    Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingDecision PRIMARY KEY,
    MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MD_Meeting REFERENCES dbo.Meet_Meeting(Id),
    Text          NVARCHAR(1024)        NOT NULL,
    Owner         NVARCHAR(128)         NULL,                      -- 负责人(转写中未提及则 NULL)
    SourceStartMs BIGINT                NULL,
    CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_MD_CreatedAt DEFAULT SYSUTCDATETIME()
);
GO

CREATE INDEX IX_MD_MeetingId ON dbo.Meet_MeetingDecision (MeetingId);
GO

-- ----------------------------------------------------------------------------
-- 5. 会议待办 (MeetingTodo)  -- Phase 4 AI 纪要
--    AI 从转写中提炼的"待跟进任务"。Status 供后续人工流转(默认 open);
--    覆盖式重写只发生在 saveMeetingAi(整场重生成), 人工改过的状态会被重置 ——
--    因此前端在已有人工维护状态时应提示确认再重新生成。
-- ----------------------------------------------------------------------------
CREATE TABLE dbo.Meet_MeetingTodo (
    Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingTodo PRIMARY KEY,
    MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MT_Meeting REFERENCES dbo.Meet_Meeting(Id),
    Text          NVARCHAR(1024)        NOT NULL,
    Owner         NVARCHAR(128)         NULL,
    Status        NVARCHAR(16)          NOT NULL CONSTRAINT DF_MT_Status DEFAULT N'open', -- open/done
    SourceStartMs BIGINT                NULL,
    CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_MT_CreatedAt DEFAULT SYSUTCDATETIME()
);
GO

CREATE INDEX IX_MT_MeetingId ON dbo.Meet_MeetingTodo (MeetingId);
GO
