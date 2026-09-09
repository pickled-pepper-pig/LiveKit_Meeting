// Phase 1-E - 录制持久化: SQL Server Recording 表
//
// 记录每次录制(RoomComposite Egress -> MinIO)的生命周期:
//   starting -> recording -> stopping -> completed / failed / aborted
// 大音频文件存 MinIO, 表里只存对象 key 与元数据(与技术方案 §20 一致)。
//
// MeetingId: 录制归属的会议场次(audio-gateway 的 Meet_Meeting.Id, 同一个 Framework_Silan 库)。
//   有它才能把"某场会议"与其录音精确关联; 早期行为 NULL, 由前端按 room 兜底匹配。
import sql from "mssql";

const DDL = [
  `IF OBJECT_ID(N'dbo.Meet_Recording', N'U') IS NULL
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
   END`,
  // 幂等迁移: 老库补 MeetingId 列(不加外键 —— Meeting 由 audio-gateway 维护,
  // 两服务同库不同表, 避免跨服务的删除约束)
  `IF COL_LENGTH(N'dbo.Meet_Recording', N'MeetingId') IS NULL
     ALTER TABLE dbo.Meet_Recording ADD MeetingId BIGINT NULL;`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Recording_Meeting' AND object_id = OBJECT_ID(N'dbo.Meet_Recording'))
     CREATE INDEX IX_Recording_Meeting ON dbo.Meet_Recording (MeetingId, StartedAt);`,
  // 幂等迁移: 状态机对账需要"最后一次状态变更时间"。
  //   只用 StartedAt 判超时, 会把录制 1 小时后的正常 stopping 误判成卡死。
  // 注意 ALTER 与回填必须分两个 batch: 同一 batch 内引用新列会因编译期列不存在而报错。
  `IF COL_LENGTH(N'dbo.Meet_Recording', N'UpdatedAt') IS NULL
     ALTER TABLE dbo.Meet_Recording ADD UpdatedAt DATETIME2(3) NULL;`,
  `IF COL_LENGTH(N'dbo.Meet_Recording', N'UpdatedAt') IS NOT NULL
     UPDATE dbo.Meet_Recording SET UpdatedAt = StartedAt WHERE UpdatedAt IS NULL;`,
];


export class RecordingStore {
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
    this.pool = null;
    this._ready = null;
  }

  _poolConfig() {
    return {
      server: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      password: this.cfg.password,
      database: this.cfg.database,
      pool: { max: 3, min: 0, idleTimeoutMillis: 30000 },
      options: {
        encrypt: this.cfg.encrypt,
        trustServerCertificate: this.cfg.trustServerCertificate,
        enableArithAbort: true,
        connectTimeout: 10000,
        requestTimeout: 20000,
      },
    };
  }

  async _getPool() {
    if (!this._ready) {
      this._ready = (async () => {
        this.pool = await new sql.ConnectionPool(this._poolConfig()).connect();
        for (const stmt of DDL) await this.pool.request().batch(stmt);
        console.log(`[db] recording store ready mssql://${this.cfg.host}:${this.cfg.port}/${this.cfg.database}`);
        return this.pool;
      })().catch((err) => {
        this._ready = null;
        throw err;
      });
    }
    return this._ready;
  }

  /** 优雅关闭时释放连接池; 未连过则为空操作 */
  async close() {
    const p = this.pool;
    this.pool = null;
    this._ready = null;
    if (p) await p.close().catch(() => {});
  }

  _map(row) {
    return {
      id: Number(row.Id),
      roomName: row.RoomName,
      meetingId: row.MeetingId != null ? Number(row.MeetingId) : null,
      egressId: row.EgressId,
      status: row.Status,
      filePath: row.FilePath,
      fileSize: row.FileSize != null ? Number(row.FileSize) : null,
      durationMs: row.DurationMs != null ? Number(row.DurationMs) : null,
      title: row.Title,
      error: row.Error,
      startedAt: row.StartedAt,
      endedAt: row.EndedAt,
      updatedAt: row.UpdatedAt ?? null,
    };
  }

  /** 创建录制记录(发起 egress 成功后调用) */
  async create({ room, meetingId, egressId, filePath, title }) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .input("meetingId", sql.BigInt, meetingId ?? null)
      .input("egressId", sql.NVarChar, egressId)
      .input("filePath", sql.NVarChar, filePath)
      .input("title", sql.NVarChar, title ?? null)
      .query(`INSERT INTO dbo.Meet_Recording (RoomName, MeetingId, EgressId, FilePath, Title, Status, UpdatedAt)
              OUTPUT inserted.Id VALUES (@room, @meetingId, @egressId, @filePath, @title, N'recording', SYSUTCDATETIME());`);
    return Number(r.recordset[0].Id);
  }

  /** 主动 stop 已发出: 等待 egress_ended 收尾 */
  async markStopping(egressId) {
    const pool = await this._getPool();
    await pool
      .request()
      .input("egressId", sql.NVarChar, egressId)
      .query(`UPDATE dbo.Meet_Recording SET Status = N'stopping', UpdatedAt = SYSUTCDATETIME() WHERE EgressId = @egressId AND Status = N'recording';`);
  }

  /** egress_ended 收尾: 写文件路径/大小/时长/终态 */
  async finalize(egressId, { status, filePath, fileSize, durationMs, error }) {
    const pool = await this._getPool();
    await pool
      .request()
      .input("egressId", sql.NVarChar, egressId)
      .input("status", sql.NVarChar, status)
      .input("filePath", sql.NVarChar, filePath ?? null)
      .input("fileSize", sql.BigInt, fileSize ?? null)
      .input("durationMs", sql.BigInt, durationMs ?? null)
      .input("error", sql.NVarChar, error ? String(error).slice(0, 1000) : null)
      .query(`
        UPDATE dbo.Meet_Recording
        SET Status = @status,
            FilePath = ISNULL(@filePath, FilePath),
            FileSize = @fileSize,
            DurationMs = @durationMs,
            Error = @error,
            EndedAt = SYSUTCDATETIME(),
            UpdatedAt = SYSUTCDATETIME()
        WHERE EgressId = @egressId AND Status NOT IN (N'completed', N'failed', N'aborted');`);
  }

  /**
   * 按主键强制置终态(对账兜底用): 不依赖 EgressId 是否已知。
   * 与 finalize 一样带终态幂等保护, 不会覆盖已完成的记录。
   */
  async forceTerminate(id, { status, error }) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("id", sql.BigInt, Number(id))
      .input("status", sql.NVarChar, status)
      .input("error", sql.NVarChar, error ? String(error).slice(0, 1000) : null)
      .query(`
        UPDATE dbo.Meet_Recording
        SET Status = @status, Error = @error, EndedAt = SYSUTCDATETIME(), UpdatedAt = SYSUTCDATETIME()
        OUTPUT deleted.Id
        WHERE Id = @id AND Status NOT IN (N'completed', N'failed', N'aborted');`);
    return r.recordset.length > 0;
  }

  async findActiveByRoom(room) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .query(`SELECT TOP 1 * FROM dbo.Meet_Recording WHERE RoomName = @room AND Status IN (N'recording', N'stopping') ORDER BY Id DESC;`);
    return r.recordset.length ? this._map(r.recordset[0]) : null;
  }

  /** 所有未进终态的录制(状态机对账用; 状态集与 recordingService.LIVE_STATUSES 一致)
   *  AgeMs 在 SQL 端算: UpdatedAt 是 UTC, 驱动把 datetime2 按本地时区解析会偏差整个时区差 */
  async listLive() {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .query(`SELECT *, DATEDIFF_BIG(ms, ISNULL(UpdatedAt, StartedAt), SYSUTCDATETIME()) AS AgeMs
              FROM dbo.Meet_Recording WHERE Status IN (N'starting', N'recording', N'stopping') ORDER BY Id;`);
    return r.recordset.map((row) => ({ ...this._map(row), ageMs: Number(row.AgeMs) }));
  }

  async findByEgressId(egressId) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("egressId", sql.NVarChar, egressId)
      .query(`SELECT TOP 1 * FROM dbo.Meet_Recording WHERE EgressId = @egressId;`);
    return r.recordset.length ? this._map(r.recordset[0]) : null;
  }

  async getById(id) {
    const pool = await this._getPool();
    const r = await pool.request().input("id", sql.BigInt, id).query(`SELECT * FROM dbo.Meet_Recording WHERE Id = @id;`);
    return r.recordset.length ? this._map(r.recordset[0]) : null;
  }

  /** 返回是否真的删掉了一行(用 OUTPUT 取受影响行, 避免依赖 @@ROWCOUNT 的结果集行为) */
  async deleteById(id) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("id", sql.BigInt, Number(id))
      .query(`DELETE FROM dbo.Meet_Recording OUTPUT deleted.Id WHERE Id = @id;`);
    return r.recordset.length > 0;
  }

  /**
   * @param {{ room?: string, meetingId?: number, limit?: number }} [opts]
   *   meetingId: 只看某一场会议的录音(历史会议页精确关联用)。
   *   注意早期行 MeetingId 为 NULL, 只按 meetingId 查会漏掉它们;
   *   历史页应拉全量后按 "meetingId 命中 或 (meetingId 为空且 room 相同且时间落在场次内)" 归组。
   */
  async list({ room, meetingId, limit = 200 } = {}) {
    const pool = await this._getPool();
    const conds = [];
    const req = pool.request().input("limit", sql.Int, limit);
    if (room) {
      conds.push("RoomName = @room");
      req.input("room", sql.NVarChar, room);
    }
    if (meetingId != null) {
      conds.push("MeetingId = @meetingId");
      req.input("meetingId", sql.BigInt, Number(meetingId));
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const r = await req.query(`SELECT TOP (@limit) * FROM dbo.Meet_Recording ${where} ORDER BY StartedAt DESC;`);
    return r.recordset.map((row) => this._map(row));
  }
}
