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
// 决策/待办条目的入参归一化与 MemoryTranscriptStore 共用同一实现(见 transcriptStore.js)
import { normAiItems } from "./transcriptStore.js";

// 会议"空闲宽限": 同名房间在该时间内重新入会视为同一场会议的延续
// (断开重连、刷新页面、关掉再开 AI 转写都会让链路A 连接短暂断开 -> 会议被标记 ended);
// 超过宽限再进同名房间 = 开新的一场, 问答/总结上下文不再混入上次会议内容。
const MEETING_IDLE_GRACE_MS = Number(process.env.MEETING_IDLE_GRACE_MS ?? 5 * 60 * 1000);

// 幂等建表 DDL(无 GO; tedious 不支持 GO, 每个元素作为一个 batch 执行)
const DDL = [
  // 历史遗留: Meeting 曾有 UQ_Meeting_RoomName UNIQUE(RoomName) —— 一个房间永远只有一行,
  // 导致同名房间隔天复用会把历次会议内容全部并入同一场(问答/总结上下文混入历史内容)。
  // 现在一个房间允许多行(每场一条), 需先删除旧的唯一约束(它是约束不是普通索引, 必须走
  // ALTER TABLE DROP CONSTRAINT)。幂等。
  `IF EXISTS (SELECT 1 FROM sys.key_constraints WHERE name = N'UQ_Meeting_RoomName' AND parent_object_id = OBJECT_ID(N'dbo.Meeting'))
     ALTER TABLE dbo.Meeting DROP CONSTRAINT UQ_Meeting_RoomName;`,
  `IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UQ_Meeting_RoomName' AND object_id = OBJECT_ID(N'dbo.Meeting'))
     DROP INDEX UQ_Meeting_RoomName ON dbo.Meeting;`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Meeting_Room_Started' AND object_id = OBJECT_ID(N'dbo.Meeting'))
     CREATE INDEX IX_Meeting_Room_Started ON dbo.Meeting (RoomName, StartedAt);`,
  // Meeting
  `IF OBJECT_ID(N'dbo.Meeting', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.Meeting (
       Id          BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_Meeting PRIMARY KEY,
       RoomName    NVARCHAR(128)         NOT NULL,
       Title       NVARCHAR(256)         NULL,
       Status      NVARCHAR(16)          NOT NULL CONSTRAINT DF_Meeting_Status DEFAULT N'active',
       StartedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_StartedAt DEFAULT SYSUTCDATETIME(),
       EndedAt     DATETIME2(3)          NULL,
       CreatedAt   DATETIME2(3)          NOT NULL CONSTRAINT DF_Meeting_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_Meeting_Room_Started ON dbo.Meeting (RoomName, StartedAt);
     CREATE INDEX IX_Meeting_Status ON dbo.Meeting (Status, StartedAt);
   END`,
  // MeetingParticipant
  `IF OBJECT_ID(N'dbo.MeetingParticipant', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.MeetingParticipant (
       Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingParticipant PRIMARY KEY,
       MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MP_Meeting REFERENCES dbo.Meeting(Id),
       Participant   NVARCHAR(128)         NOT NULL,
       DisplayName   NVARCHAR(128)         NULL,
       JoinedAt      DATETIME2(3)          NOT NULL CONSTRAINT DF_MP_JoinedAt DEFAULT SYSUTCDATETIME(),
       LeftAt        DATETIME2(3)          NULL,
       CONSTRAINT UQ_MP_Meeting_Participant UNIQUE (MeetingId, Participant)
     );
     CREATE INDEX IX_MP_MeetingId ON dbo.MeetingParticipant (MeetingId);
   END`,
  // TranscriptSegment
  `IF OBJECT_ID(N'dbo.TranscriptSegment', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.TranscriptSegment (
       Id                BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_TranscriptSegment PRIMARY KEY,
       MeetingId         BIGINT                NOT NULL CONSTRAINT FK_TS_Meeting REFERENCES dbo.Meeting(Id),
       Participant       NVARCHAR(128)         NOT NULL,
       Speaker           NVARCHAR(128)         NOT NULL,
       SpeakerOverridden BIT                   NOT NULL CONSTRAINT DF_TS_SpeakerOverridden DEFAULT 0,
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
     CREATE INDEX IX_TS_Meeting_EndMs ON dbo.TranscriptSegment (MeetingId, EndMs);
     CREATE INDEX IX_TS_Speaker ON dbo.TranscriptSegment (Speaker, CreatedAt);
   END`,
  // MeetingDecision (Phase 4 AI 纪要)
  `IF OBJECT_ID(N'dbo.MeetingDecision', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.MeetingDecision (
       Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingDecision PRIMARY KEY,
       MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MD_Meeting REFERENCES dbo.Meeting(Id),
       Text          NVARCHAR(1024)        NOT NULL,
       Owner         NVARCHAR(128)         NULL,
       SourceStartMs BIGINT                NULL,
       CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_MD_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_MD_MeetingId ON dbo.MeetingDecision (MeetingId);
   END`,
  // MeetingTodo (Phase 4 AI 纪要)
  `IF OBJECT_ID(N'dbo.MeetingTodo', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.MeetingTodo (
       Id            BIGINT IDENTITY(1,1)  NOT NULL CONSTRAINT PK_MeetingTodo PRIMARY KEY,
       MeetingId     BIGINT                NOT NULL CONSTRAINT FK_MT_Meeting REFERENCES dbo.Meeting(Id),
       Text          NVARCHAR(1024)        NOT NULL,
       Owner         NVARCHAR(128)         NULL,
       Status        NVARCHAR(16)          NOT NULL CONSTRAINT DF_MT_Status DEFAULT N'open',
       SourceStartMs BIGINT                NULL,
       CreatedAt     DATETIME2(3)          NOT NULL CONSTRAINT DF_MT_CreatedAt DEFAULT SYSUTCDATETIME()
     );
     CREATE INDEX IX_MT_MeetingId ON dbo.MeetingTodo (MeetingId);
   END`,
];

export class SqlServerTranscriptStore {
  /**
   * @param {object} config
   * @param {string} [config.host] SQL Server 主机(默认 localhost)
   * @param {number} [config.port] 端口(默认 1433)
   * @param {string} [config.user] 登录名(默认 sa)
   * @param {string} [config.password] 密码
   * @param {string} [config.database] 库名(默认 livikit)
   * @param {boolean} [config.encrypt] 是否强制 TLS 加密(默认 false, 内网一般不加密)
   * @param {boolean} [config.trustServerCertificate] 是否信任服务器证书(默认 true)
   */
  constructor(config = {}) {
    this.cfg = {
      host: config.host ?? "localhost",
      port: Number(config.port ?? 1433),
      user: config.user ?? "sa",
      password: config.password ?? "",
      database: config.database ?? "livikit",
      encrypt: !!config.encrypt,
      trustServerCertificate: config.trustServerCertificate !== false,
    };
    this.pool = null;
    this._ready = null; // 初始化 promise(单飞)
    this._lastErr = null; // 去重日志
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
    // 2) 连目标库并幂等建表
    this.pool = await new sql.ConnectionPool(this._baseConfig(this.cfg.database)).connect();
    for (const stmt of DDL) {
      await this.pool.request().batch(stmt);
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
   */
  async _meetingForAppend(pool, room) {
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .query(`
        SELECT TOP 1 Id FROM dbo.Meeting
        WHERE RoomName = @room ORDER BY StartedAt DESC, Id DESC;`);
    if (r.recordset.length) return Number(r.recordset[0].Id);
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
   */
  async _meetingForJoin(pool, room) {
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .input("graceSec", sql.Int, Math.max(0, Math.round(MEETING_IDLE_GRACE_MS / 1000)))
      .query(`
        SELECT TOP 1 m.Id, m.Status,
               DATEADD(second, @graceSec, COALESCE(
                 (SELECT MAX(s.CreatedAt) FROM dbo.TranscriptSegment s WHERE s.MeetingId = m.Id),
                 m.StartedAt)) AS LiveUntil
        FROM dbo.Meeting m
        WHERE m.RoomName = @room ORDER BY m.StartedAt DESC, m.Id DESC;`);
    if (r.recordset.length) {
      const m = r.recordset[0];
      if (m.LiveUntil > new Date()) {
        if (m.Status !== "active") {
          await pool
            .request()
            .input("id", sql.BigInt, Number(m.Id))
            .query(`UPDATE dbo.Meeting SET Status = N'active', EndedAt = NULL WHERE Id = @id;`);
        }
        return Number(m.Id);
      }
      // 空闲过久: 关掉旧场次(若还挂着 active), 另起一场
      if (m.Status === "active") await this.endMeeting(room);
    }
    return this._insertMeeting(pool, room);
  }

  async _insertMeeting(pool, room) {
    const ins = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .query(`INSERT INTO dbo.Meeting (RoomName, Status) OUTPUT inserted.Id VALUES (@room, N'active');`);
    return Number(ins.recordset[0].Id);
  }

  /** 当前会议 = 该房间最近一场(进行中的, 或刚结束的那场) */
  async _currentMeetingId(pool, room) {
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .query(`
        SELECT TOP 1 Id FROM dbo.Meeting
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
          SELECT m.Id, m.RoomName, m.Title, m.Status, m.StartedAt, m.EndedAt, m.CreatedAt,
                 (SELECT COUNT(*) FROM dbo.MeetingParticipant mp WHERE mp.MeetingId = m.Id) AS ParticipantCount
          FROM dbo.Meeting m WHERE m.Id = @id;`);
      return r.recordset.length ? this._mapMeeting(r.recordset[0]) : null;
    }, null);
  }

  async _ensureParticipant(pool, meetingId, participant, displayName) {
    const r = await pool
      .request()
      .input("meetingId", sql.BigInt, meetingId)
      .input("participant", sql.NVarChar, participant)
      .query(`SELECT Id FROM dbo.MeetingParticipant WHERE MeetingId = @meetingId AND Participant = @participant;`);
    if (r.recordset.length) {
      await pool
        .request()
        .input("id", sql.BigInt, r.recordset[0].Id)
        .input("displayName", sql.NVarChar, displayName ?? null)
        .query(`UPDATE dbo.MeetingParticipant SET DisplayName = ISNULL(@displayName, DisplayName), LeftAt = NULL WHERE Id = @id;`);
      return;
    }
    await pool
      .request()
      .input("meetingId", sql.BigInt, meetingId)
      .input("participant", sql.NVarChar, participant)
      .input("displayName", sql.NVarChar, displayName ?? null)
      .query(`INSERT INTO dbo.MeetingParticipant (MeetingId, Participant, DisplayName) VALUES (@meetingId, @participant, @displayName);`);
  }

  _mapMeeting(row) {
    return {
      id: Number(row.Id),
      roomName: row.RoomName,
      title: row.Title,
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
  async appendSegment(seg) {
    const fallback = { id: -1, room: seg.room, speaker: seg.participantName ?? seg.participant, speakerOverridden: false };
    return this._run(async (pool) => {
      const meetingId = await this._meetingForAppend(pool, seg.room);
      await this._ensureParticipant(pool, meetingId, seg.participant, seg.participantName);
      const r = await pool
        .request()
        .input("meetingId", sql.BigInt, meetingId)
        .input("participant", sql.NVarChar, seg.participant)
        .input("speaker", sql.NVarChar, seg.participantName ?? seg.participant)
        .input("speakerOverridden", sql.Bit, seg.speakerOverride ? 1 : 0)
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
          INSERT INTO dbo.TranscriptSegment
            (MeetingId, Participant, Speaker, SpeakerOverridden, Link, EngineSessionId,
             Text, StartMs, EndMs, AsrModel, LatencyMs, SpkSimSelf, SpkSimOther, SpkSimOtherName)
          OUTPUT inserted.Id, inserted.CreatedAt
          VALUES
            (@meetingId, @participant, @speaker, @speakerOverridden, @link, @engineSessionId,
             @text, @startMs, @endMs, @asrModel, @latencyMs, @spkSimSelf, @spkSimOther, @spkSimOtherName);`);
      const row = r.recordset[0];
      return {
        id: Number(row.Id),
        createdAt: row.CreatedAt,
        room: seg.room,
        speaker: seg.participantName ?? seg.participant,
        speakerOverridden: !!seg.speakerOverride,
      };
    }, fallback);
  }

  /** 参会者加入(链路A REGISTER); 上一场已结束则开启新的一场 */
  async markParticipantJoined(room, participant, displayName) {
    return this._run(async (pool) => {
      const meetingId = await this._meetingForJoin(pool, room);
      await this._ensureParticipant(pool, meetingId, participant, displayName ?? null);
    }, undefined);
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
          UPDATE dbo.MeetingParticipant SET LeftAt = SYSUTCDATETIME()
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
          UPDATE dbo.Meeting SET Status = N'ended', EndedAt = SYSUTCDATETIME()
          WHERE RoomName = @room AND Status = N'active';`);
    }, undefined);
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
                (SELECT MAX(s.CreatedAt) FROM dbo.TranscriptSegment s WHERE s.MeetingId = m.Id),
                m.StartedAt)
        FROM dbo.Meeting m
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
          SELECT m.Id, m.RoomName FROM dbo.Meeting m
          WHERE m.Status = N'active'
            AND DATEADD(second, @idle, COALESCE(
                  (SELECT MAX(s.CreatedAt) FROM dbo.TranscriptSegment s WHERE s.MeetingId = m.Id),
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
                         (SELECT MAX(s.CreatedAt) FROM dbo.TranscriptSegment s WHERE s.MeetingId = m.Id),
                         m.StartedAt)
          FROM dbo.Meeting m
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
          SELECT TOP 1 m.Id, m.RoomName, m.Title, m.Status, m.StartedAt, m.EndedAt, m.CreatedAt,
                 (SELECT COUNT(*) FROM dbo.MeetingParticipant mp WHERE mp.MeetingId = m.Id) AS ParticipantCount
          FROM dbo.Meeting m WHERE m.RoomName = @room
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
   */
  async getSegments(room, { limit, meetingId } = {}) {
    return this._run(async (pool) => {
      const mid = meetingId != null ? Number(meetingId) : await this._currentMeetingId(pool, room);
      if (mid == null) return [];
      const tail = typeof limit === "number"
        ? ` OFFSET 0 ROWS FETCH NEXT ${Math.max(0, Math.floor(limit))} ROWS ONLY`
        : "";
      const r = await pool
        .request()
        .input("meetingId", sql.BigInt, mid)
        .query(`
          SELECT s.* FROM dbo.TranscriptSegment s
          WHERE s.MeetingId = @meetingId
          ORDER BY s.EndMs ASC${tail};`);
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
        SELECT TOP (@limit) m.Id, m.RoomName, m.Title, m.Status, m.StartedAt, m.EndedAt, m.CreatedAt,
               (SELECT COUNT(*) FROM dbo.TranscriptSegment s WHERE s.MeetingId = m.Id) AS SegmentCount,
               (SELECT COUNT(*) FROM dbo.MeetingParticipant mp WHERE mp.MeetingId = m.Id) AS ParticipantCount
        FROM dbo.Meeting m
        ORDER BY m.StartedAt DESC;`);
      return r.recordset.map((row) => ({ ...this._mapMeeting(row), segmentCount: Number(row.SegmentCount) }));
    }, []);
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
        .query(`SELECT 1 AS x FROM dbo.Meeting WHERE Id = @id;`);
      if (!exists.recordset.length) return { ...empty, error: `meeting ${mid} not found` };

      let titleUpdated = false;
      if (title) {
        const r = await pool
          .request()
          .input("id", sql.BigInt, mid)
          .input("title", sql.NVarChar, title)
          .query(`
            UPDATE dbo.Meeting SET Title = @title WHERE Id = @id AND Title IS NULL;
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
            .query(`DELETE FROM dbo.MeetingDecision WHERE MeetingId = @id;`);
          for (const d of decisions) {
            await new sql.Request(tx)
              .input("id", sql.BigInt, mid)
              .input("text", sql.NVarChar, d.text)
              .input("owner", sql.NVarChar, d.owner)
              .input("src", sql.BigInt, d.sourceStartMs)
              .query(`
                INSERT INTO dbo.MeetingDecision (MeetingId, Text, Owner, SourceStartMs)
                VALUES (@id, @text, @owner, @src);`);
            decisionCount++;
          }
        }
        let todoCount = 0;
        if (todos) {
          await new sql.Request(tx)
            .input("id", sql.BigInt, mid)
            .query(`DELETE FROM dbo.MeetingTodo WHERE MeetingId = @id;`);
          for (const t of todos) {
            await new sql.Request(tx)
              .input("id", sql.BigInt, mid)
              .input("text", sql.NVarChar, t.text)
              .input("owner", sql.NVarChar, t.owner)
              .input("status", sql.NVarChar, t.status)
              .input("src", sql.BigInt, t.sourceStartMs)
              .query(`
                INSERT INTO dbo.MeetingTodo (MeetingId, Text, Owner, Status, SourceStartMs)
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
        .query(`SELECT Id, RoomName, Title FROM dbo.Meeting WHERE Id = @id;`);
      if (!m.recordset.length) return null;
      const [ds, ts] = await Promise.all([
        pool.request().input("id", sql.BigInt, mid).query(`
          SELECT Id, Text, Owner, SourceStartMs, CreatedAt
          FROM dbo.MeetingDecision WHERE MeetingId = @id ORDER BY Id;`),
        pool.request().input("id", sql.BigInt, mid).query(`
          SELECT Id, Text, Owner, Status, SourceStartMs, CreatedAt
          FROM dbo.MeetingTodo WHERE MeetingId = @id ORDER BY Id;`),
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

  async stats() {
    return this._run(async (pool) => {
      const r = await pool.request().query(`
        SELECT
          (SELECT COUNT(*) FROM dbo.Meeting) AS meetings,
          (SELECT COUNT(*) FROM dbo.MeetingParticipant) AS participants,
          (SELECT COUNT(*) FROM dbo.TranscriptSegment) AS segments,
          (SELECT COUNT(*) FROM dbo.MeetingDecision) AS decisions,
          (SELECT COUNT(*) FROM dbo.MeetingTodo) AS todos;`);
      const row = r.recordset[0];
      return {
        store: "mssql",
        meetings: Number(row.meetings),
        participants: Number(row.participants),
        segments: Number(row.segments),
        decisions: Number(row.decisions),
        todos: Number(row.todos),
      };
    }, { store: "mssql", meetings: -1, participants: -1, segments: -1, decisions: -1, todos: -1, error: "db unavailable" });
  }
}
