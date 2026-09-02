// Phase 1-E - 录制持久化: SQL Server Recording 表
//
// 记录每次录制(RoomComposite Egress -> MinIO)的生命周期:
//   starting -> recording -> stopping -> completed / failed / aborted
// 大音频文件存 MinIO, 表里只存对象 key 与元数据(与技术方案 §20 一致)。
import sql from "mssql";

const DDL = `IF OBJECT_ID(N'dbo.Recording', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.Recording (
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
  CREATE INDEX IX_Recording_Room ON dbo.Recording (RoomName, StartedAt);
  CREATE INDEX IX_Recording_Egress ON dbo.Recording (EgressId);
END`;

export class RecordingStore {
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
        await this.pool.request().batch(DDL);
        console.log(`[db] recording store ready mssql://${this.cfg.host}:${this.cfg.port}/${this.cfg.database}`);
        return this.pool;
      })().catch((err) => {
        this._ready = null;
        throw err;
      });
    }
    return this._ready;
  }

  _map(row) {
    return {
      id: Number(row.Id),
      roomName: row.RoomName,
      egressId: row.EgressId,
      status: row.Status,
      filePath: row.FilePath,
      fileSize: row.FileSize != null ? Number(row.FileSize) : null,
      durationMs: row.DurationMs != null ? Number(row.DurationMs) : null,
      title: row.Title,
      error: row.Error,
      startedAt: row.StartedAt,
      endedAt: row.EndedAt,
    };
  }

  /** 创建录制记录(发起 egress 成功后调用) */
  async create({ room, egressId, filePath, title }) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .input("egressId", sql.NVarChar, egressId)
      .input("filePath", sql.NVarChar, filePath)
      .input("title", sql.NVarChar, title ?? null)
      .query(`INSERT INTO dbo.Recording (RoomName, EgressId, FilePath, Title, Status)
              OUTPUT inserted.Id VALUES (@room, @egressId, @filePath, @title, N'recording');`);
    return Number(r.recordset[0].Id);
  }

  /** 主动 stop 已发出: 等待 egress_ended 收尾 */
  async markStopping(egressId) {
    const pool = await this._getPool();
    await pool
      .request()
      .input("egressId", sql.NVarChar, egressId)
      .query(`UPDATE dbo.Recording SET Status = N'stopping' WHERE EgressId = @egressId AND Status = N'recording';`);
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
        UPDATE dbo.Recording
        SET Status = @status,
            FilePath = ISNULL(@filePath, FilePath),
            FileSize = @fileSize,
            DurationMs = @durationMs,
            Error = @error,
            EndedAt = SYSUTCDATETIME()
        WHERE EgressId = @egressId AND Status NOT IN (N'completed', N'failed', N'aborted');`);
  }

  async findActiveByRoom(room) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .query(`SELECT TOP 1 * FROM dbo.Recording WHERE RoomName = @room AND Status IN (N'recording', N'stopping') ORDER BY Id DESC;`);
    return r.recordset.length ? this._map(r.recordset[0]) : null;
  }

  async findByEgressId(egressId) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("egressId", sql.NVarChar, egressId)
      .query(`SELECT TOP 1 * FROM dbo.Recording WHERE EgressId = @egressId;`);
    return r.recordset.length ? this._map(r.recordset[0]) : null;
  }

  async getById(id) {
    const pool = await this._getPool();
    const r = await pool.request().input("id", sql.BigInt, id).query(`SELECT * FROM dbo.Recording WHERE Id = @id;`);
    return r.recordset.length ? this._map(r.recordset[0]) : null;
  }

  async list({ room, limit = 50 } = {}) {
    const pool = await this._getPool();
    const where = room ? "WHERE RoomName = @room" : "";
    const req = pool.request().input("limit", sql.Int, limit);
    if (room) req.input("room", sql.NVarChar, room);
    const r = await req.query(`SELECT TOP (@limit) * FROM dbo.Recording ${where} ORDER BY StartedAt DESC;`);
    return r.recordset.map((row) => this._map(row));
  }
}
