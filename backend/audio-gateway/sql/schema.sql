-- ============================================================================
-- livikit_meeting - Track 1 转写持久化表结构 (SQL Server / T-SQL)
-- 目标库: 公司 SQL Server (生产最终落库); 当前阶段先用本地内存实现同构数据
-- 说明: 本 DDL 与 gateway 侧 MemoryTranscriptStore 字段一一对应,
--       后续把内存实现替换为 SQL Server 实现时无需改表结构/调用方。
-- ============================================================================

IF OBJECT_ID(N'dbo.TranscriptSegment', N'U') IS NOT NULL DROP TABLE dbo.TranscriptSegment;
IF OBJECT_ID(N'dbo.MeetingParticipant', N'U') IS NOT NULL DROP TABLE dbo.MeetingParticipant;
IF OBJECT_ID(N'dbo.Meeting', N'U') IS NOT NULL DROP TABLE dbo.Meeting;
GO

-- ----------------------------------------------------------------------------
-- 1. 会议 (Meeting)
--    一次入会会话 = 一行; 同名房间可复用 -> 一个 RoomName 允许多行(每场一条),
--    "当前这一场" = 该 RoomName 下 StartedAt 最新的行
-- ----------------------------------------------------------------------------
CREATE TABLE dbo.Meeting (
    Id          BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_Meeting PRIMARY KEY,
    RoomName    NVARCHAR(128)         NOT NULL,                    -- LiveKit room 名
    Title       NVARCHAR(256)         NULL,                        -- 会议标题(后续业务层可填)
    Status      NVARCHAR(16)          NOT NULL CONSTRAINT DF_Meeting_Status DEFAULT N'active', -- active/ended
    StartedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_StartedAt DEFAULT SYSUTCDATETIME(),
    EndedAt     DATETIME2(3)          NULL,
    CreatedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_CreatedAt DEFAULT SYSUTCDATETIME()
);
GO

CREATE INDEX IX_Meeting_Room_Started ON dbo.Meeting (RoomName, StartedAt);
GO

CREATE INDEX IX_Meeting_Status ON dbo.Meeting (Status, StartedAt);
GO

-- ----------------------------------------------------------------------------
-- 2. 参会者 (MeetingParticipant)
--    会议内出现过的采集端参与者; (MeetingId, Participant) 唯一
-- ----------------------------------------------------------------------------
CREATE TABLE dbo.MeetingParticipant (
    Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingParticipant PRIMARY KEY,
    MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MP_Meeting REFERENCES dbo.Meeting(Id),
    Participant   NVARCHAR(128)         NOT NULL,                  -- LiveKit identity (采集端)
    DisplayName   NVARCHAR(128)         NULL,                      -- 展示名(可空)
    JoinedAt      DATETIME2(3)          NOT NULL CONSTRAINT DF_MP_JoinedAt DEFAULT SYSUTCDATETIME(),
    LeftAt        DATETIME2(3)          NULL,
    CONSTRAINT UQ_MP_Meeting_Participant UNIQUE (MeetingId, Participant)
);
GO

CREATE INDEX IX_MP_MeetingId ON dbo.MeetingParticipant (MeetingId);
GO

-- ----------------------------------------------------------------------------
-- 3. 转写段 (TranscriptSegment)  -- 核心表
--    每一条 final 转写段 = 一行; partial 不落库(实时预览, 会被 final 覆盖)
--    字段与 gateway transcript 事件一一对应
-- ----------------------------------------------------------------------------
CREATE TABLE dbo.TranscriptSegment (
    Id                BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_TranscriptSegment PRIMARY KEY,
    MeetingId         BIGINT                NOT NULL CONSTRAINT FK_TS_Meeting REFERENCES dbo.Meeting(Id),
    -- 归属: Participant=采集端(哪台设备的麦克风), Speaker=真实说话人(P1-C 声纹覆盖后)
    Participant       NVARCHAR(128)         NOT NULL,
    Speaker           NVARCHAR(128)         NOT NULL,
    SpeakerOverridden BIT                   NOT NULL CONSTRAINT DF_TS_SpeakerOverridden DEFAULT 0, -- 1=已被声纹校正覆盖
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
CREATE INDEX IX_TS_Meeting_EndMs ON dbo.TranscriptSegment (MeetingId, EndMs);
-- 按说话人查(统计发言)
CREATE INDEX IX_TS_Speaker ON dbo.TranscriptSegment (Speaker, CreatedAt);
GO
