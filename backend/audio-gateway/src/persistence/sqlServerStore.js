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
// 导出给 ASR 侧共用(asrSessionManager 拿它判"说话人注册表是否换场") —— 两处必须是
// 同一个口径, 否则会出现"库里还是同一场会议, 但说话人编号已重排"的割裂。
export const MEETING_IDLE_GRACE_MS = Number(process.env.MEETING_IDLE_GRACE_MS ?? 5 * 60 * 1000);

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
  // Recording 由 egress-ctl 维护(本服务只读), 只在它启动过之后才存在。历史页统一行集
  // (见 listHistoryRows) 要 JOIN 它, 而 SELECT 里的不存在对象是**编译期**错误 —— 整条语句
  // 直接失败, 不是返回空。故在此幂等补一份空表(与 sql/init.sql、egress-ctl 的 DDL 同结构同
  // 约束名, 谁先建都一样)。
  `IF OBJECT_ID(N'dbo.Recording', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.Recording (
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
     CREATE INDEX IX_Recording_Room  ON dbo.Recording (RoomName, StartedAt);
     CREATE INDEX IX_Recording_Egress ON dbo.Recording (EgressId);
   END`,
  // 历史页按 (RoomName, StartedAt) 反查录音归属, MeetingId 列由 egress-ctl 补,
  // 这里只补索引(列不存在时跳过, 避免 egress-ctl 尚未初始化时报错)。
  `IF COL_LENGTH(N'dbo.Recording', N'MeetingId') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Recording_Meeting' AND object_id = OBJECT_ID(N'dbo.Recording'))
     CREATE INDEX IX_Recording_Meeting ON dbo.Recording (MeetingId, StartedAt);`,
  // AuditLog (Phase 5 审计). 写入方是 token-service(它才有可信的操作者身份:
  // join token 验签后的 identity), 但 token-service 刻意不引入 mssql 依赖 ——
  // 经 POST /audit 走本服务落库, 与本服务已有的 gwFetch 出站方向一致。
  //
  // 表设计上最值得留一笔的是 ActorKnown: 身份有两种成色 —— 验签通过的 identity,
  // 与"无从校验时记下的自报值"(如历史页删录音时房间已消失)。两者都写进 Actor,
  // 但只有前者 ActorKnown=1。没有这一位, 审计日志会把可伪造的字符串和可信身份混在
  // 同一列里, 事后复盘时无法判断某条记录的身份到底能不能信 —— 那等于没有审计。
  `IF OBJECT_ID(N'dbo.AuditLog', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.AuditLog (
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
     CREATE INDEX IX_Audit_Created ON dbo.AuditLog (CreatedAt);
     CREATE INDEX IX_Audit_Room ON dbo.AuditLog (RoomName, CreatedAt);
     CREATE INDEX IX_Audit_Action ON dbo.AuditLog (Action, CreatedAt);
   END`,
];

// ---------------------------------------------------------------------------
// 历史会议页: 会议场次 + "仅录音"房间的混排行集(口径说明见 listHistoryRows)
// ---------------------------------------------------------------------------

// 孤儿: 既没有指向有效场次的 MeetingId, 同房间也没有任何场次的时间窗能罩住它。
// 与前端旧的 groupRecordingsByMeeting 同口径, 差别只是判定发生在 SQL 侧 —— 前端只持有
// 当页若干行, 靠它判定会把"会议不在当页"的录音全部误判成孤儿。
const ORPHAN_SQL = `(r.MeetingId IS NULL OR NOT EXISTS (SELECT 1 FROM dbo.Meeting m2 WHERE m2.Id = r.MeetingId))
             AND NOT EXISTS (
                  SELECT 1 FROM dbo.Meeting m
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
const BELONGS_SQL = `(
       (p.Kind = N'meeting' AND (
             r.MeetingId = p.MeetingId
          OR (r.MeetingId IS NULL AND r.RoomName = p.RoomName
              AND r.StartedAt >= DATEADD(second, -60, p.StartedAt)
              AND r.StartedAt <= DATEADD(second, 60, ISNULL(p.EndedAt, DATEADD(hour, 24, p.StartedAt))))))
    OR (p.Kind = N'orphan'  AND r.RoomName = p.RoomName AND ${ORPHAN_SQL}
        AND (@from IS NULL OR r.StartedAt >= @from)
        AND (@to   IS NULL OR r.StartedAt <= @to))
    )`;

// 表变量而非 #temp 表: 连接池会复用连接, 跨请求残留的 #rows 会让下一个请求一建表就报
// "有一个已存在的对象"。表变量的作用域就是这一次提交。
const LIST_HISTORY_SQL = `
DECLARE @rows TABLE (
  Kind      NVARCHAR(8)   NOT NULL,
  MeetingId BIGINT        NULL,
  RoomName  NVARCHAR(128) NOT NULL,
  Title     NVARCHAR(256) NULL,
  Status    NVARCHAR(16)  NOT NULL,
  StartedAt DATETIME2(3)  NOT NULL,
  EndedAt   DATETIME2(3)  NULL,
  RowKey    NVARCHAR(160) NOT NULL
);

INSERT INTO @rows
  SELECT N'meeting', m.Id, m.RoomName, m.Title, m.Status, m.StartedAt, m.EndedAt,
         N'm:' + CONVERT(NVARCHAR(32), m.Id)
  FROM dbo.Meeting m
  WHERE (@from IS NULL OR m.StartedAt >= @from)
    AND (@to   IS NULL OR m.StartedAt <= @to)
    AND (@q    IS NULL OR m.RoomName LIKE @q OR m.Title LIKE @q)
  UNION ALL
  SELECT N'orphan', NULL, o.RoomName, NULL, N'orphan', o.FirstAt, NULL, N'room:' + o.RoomName
  FROM (SELECT r.RoomName, MIN(r.StartedAt) AS FirstAt
          FROM dbo.Recording r
          WHERE ${ORPHAN_SQL}
            AND (@from IS NULL OR r.StartedAt >= @from)
            AND (@to   IS NULL OR r.StartedAt <= @to)
            AND (@q    IS NULL OR r.RoomName LIKE @q)
          GROUP BY r.RoomName) o;

-- 1) 筛选后的总行数(分页器用)
SELECT COUNT(*) AS Total FROM @rows;

-- 2) 当页行 + 派生计数
SELECT r.Kind, r.MeetingId, r.RoomName, r.Title, r.Status, r.StartedAt, r.EndedAt, r.RowKey,
       (SELECT COUNT(*) FROM dbo.TranscriptSegment s WHERE s.MeetingId = r.MeetingId)        AS SegmentCount,
       CASE WHEN r.Kind = N'orphan' THEN NULL
            ELSE (SELECT COUNT(*) FROM dbo.MeetingParticipant mp WHERE mp.MeetingId = r.MeetingId) END AS ParticipantCount
FROM @rows r
ORDER BY r.StartedAt DESC OFFSET @off ROWS FETCH NEXT @size ROWS ONLY;

-- 3) 当页各行名下的录音(点开抽屉即可用, 历史页无需再拉全量录音)
SELECT p.RowKey, r.Id, r.RoomName, r.MeetingId, r.Status, r.FilePath, r.FileSize,
       r.DurationMs, r.Title, r.Error, r.StartedAt AS RecStartedAt, r.EndedAt AS RecEndedAt
FROM (SELECT * FROM @rows ORDER BY StartedAt DESC OFFSET @off ROWS FETCH NEXT @size ROWS ONLY) p
JOIN dbo.Recording r ON ${BELONGS_SQL}
ORDER BY p.StartedAt DESC, r.StartedAt ASC;`;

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
      const rs = (await req.query(LIST_HISTORY_SQL)).recordsets;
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
          status: row.Status,
          startedAt: row.StartedAt,
          endedAt: row.EndedAt,
          segmentCount: Number(row.SegmentCount),
          participantCount: row.ParticipantCount != null ? Number(row.ParticipantCount) : null,
          recCount: list.length,
          recordings: list,
        };
      });
      return { total: Number(totalRs[0]?.Total ?? 0), rows };
    }, { total: 0, rows: [] });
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
        .query(`INSERT INTO dbo.AuditLog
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
          FROM dbo.AuditLog a
          WHERE (@action    IS NULL OR a.Action = @action)
            AND (@room      IS NULL OR a.RoomName = @room)
            AND (@actor     IS NULL OR a.Actor LIKE @actorLike)
            AND (@from      IS NULL OR a.CreatedAt >= @from)
            AND (@to        IS NULL OR a.CreatedAt <= @to)
            AND (@knownOnly = 0     OR a.ActorKnown = 1);

        SELECT a.Id, a.Actor, a.ActorKnown, a.Action, a.RoomName, a.Target,
               a.Detail, a.Result, a.Ip, a.UserAgent, a.CreatedAt
          FROM dbo.AuditLog a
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
          DECLARE @before bigint = (SELECT COUNT_BIG(*) FROM dbo.AuditLog);
          DECLARE @n int = 1, @rounds int = 0;
          WHILE @n > 0 AND @rounds < 200 BEGIN
            DELETE TOP (@batch) FROM dbo.AuditLog WITH (ROWLOCK)
              WHERE CreatedAt < @cutoff;
            SET @n = @@ROWCOUNT;
            SET @rounds = @rounds + 1;
          END
          -- 不用 GREATEST(): 那是 SQL Server 2022+ 才有的函数, 本仓库要跑 Azure SQL Edge
          -- 与更老的 SQL Server; CASE 全版本可用。夹 0 是因为清理期间若有并发写入,
          -- 差分可能为负, 而它会被喂给单调递增的 Prometheus counter。
          SELECT CASE WHEN @before >= (SELECT COUNT_BIG(*) FROM dbo.AuditLog)
                      THEN @before - (SELECT COUNT_BIG(*) FROM dbo.AuditLog) ELSE 0 END AS Deleted,
                 (SELECT COUNT_BIG(*) FROM dbo.AuditLog) AS Remaining;`);
      const row = r.recordset?.[0];
      return { deleted: Number(row?.Deleted ?? 0), remaining: Number(row?.Remaining ?? 0) };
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
          (SELECT COUNT(*) FROM dbo.MeetingTodo) AS todos,
          (SELECT COUNT(*) FROM dbo.AuditLog) AS audit;`);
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
