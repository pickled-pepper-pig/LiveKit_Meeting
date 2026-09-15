// Phase 1-E - 录制持久化: SQL Server Recording 表
//
// 记录每次录制(RoomComposite Egress -> MinIO)的生命周期:
//   starting -> recording -> stopping -> completed / failed / aborted
// 大音频文件存 MinIO, 表里只存对象 key 与元数据(与技术方案 §20 一致)。
//
// MeetingId: 录制归属的会议场次(audio-gateway 的 Meet_Meeting.Id, 同一个 Framework_Silan 库)。
//   有它才能把"某场会议"与其录音精确关联; 早期行为 NULL, 由前端按 room 兜底匹配。
import sql from "mssql";

// 幂等建表 DDL(无 GO; tedious 不支持 GO, 每个元素作为一个 batch 执行)。
// pfx = 表名前缀(服务器为 "Meet_", 本地为空字符串): 表名 = dbo.<前缀>base。
// 约束名/索引名(PK_/DF_/IX_...)保持裸名不变 —— 它们是 schema/表级作用域,
// 本地/服务器两库独立不冲突, 无需随前缀变化。
function buildDDL(pfx) {
  return [
  `IF OBJECT_ID(N'dbo.${pfx}Recording', N'U') IS NULL
   BEGIN
     CREATE TABLE dbo.${pfx}Recording (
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
     CREATE INDEX IX_Recording_Room ON dbo.${pfx}Recording (RoomName, StartedAt);
     CREATE INDEX IX_Recording_Egress ON dbo.${pfx}Recording (EgressId);
   END`,
  // 幂等迁移: 老库补 MeetingId 列(不加外键 —— Meeting 由 audio-gateway 维护,
  // 两服务同库不同表, 避免跨服务的删除约束)
  `IF COL_LENGTH(N'dbo.${pfx}Recording', N'MeetingId') IS NULL
     ALTER TABLE dbo.${pfx}Recording ADD MeetingId BIGINT NULL;`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Recording_Meeting' AND object_id = OBJECT_ID(N'dbo.${pfx}Recording'))
     CREATE INDEX IX_Recording_Meeting ON dbo.${pfx}Recording (MeetingId, StartedAt);`,
  // 幂等迁移: 状态机对账需要"最后一次状态变更时间"。
  //   只用 StartedAt 判超时, 会把录制 1 小时后的正常 stopping 误判成卡死。
  // 注意 ALTER 与回填必须分两个 batch: 同一 batch 内引用新列会因编译期列不存在而报错。
  `IF COL_LENGTH(N'dbo.${pfx}Recording', N'UpdatedAt') IS NULL
     ALTER TABLE dbo.${pfx}Recording ADD UpdatedAt DATETIME2(3) NULL;`,
  `IF COL_LENGTH(N'dbo.${pfx}Recording', N'UpdatedAt') IS NOT NULL
     UPDATE dbo.${pfx}Recording SET UpdatedAt = StartedAt WHERE UpdatedAt IS NULL;`,
  // 幂等迁移: 记录"谁发起的录制"(token-service 验签 join token 后的操作者身份)。
  //   旧数据该列为 NULL, 历史页/面板标注时回退"未知录制人"。
  `IF COL_LENGTH(N'dbo.${pfx}Recording', N'Operator') IS NULL
     ALTER TABLE dbo.${pfx}Recording ADD Operator NVARCHAR(128) NULL;`,
 ];
}


export class RecordingStore {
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
    this._ready = null;
  }

  /** 表名模板: 带前缀的完整表名(base 名, 如 "Recording" -> "Meet_Recording" / "Recording") */
  _tbl(name) {
    return this.pfx + name;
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
        for (const stmt of buildDDL(this.pfx)) await this.pool.request().batch(stmt);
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
      // 录制发起人(token-service 验签 join token 后的 identity; 旧数据 NULL)
      operator: row.Operator ?? null,
      startedAt: row.StartedAt,
      endedAt: row.EndedAt,
      updatedAt: row.UpdatedAt ?? null,
    };
  }

  /** 创建录制记录(发起 egress 成功后调用) */
  async create({ room, meetingId, egressId, filePath, title, operator }) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .input("meetingId", sql.BigInt, meetingId ?? null)
      .input("egressId", sql.NVarChar, egressId)
      .input("filePath", sql.NVarChar, filePath)
      .input("title", sql.NVarChar, title ?? null)
      .input("operator", sql.NVarChar, operator ?? null)
      .query(`INSERT INTO dbo.${this._tbl('Recording')} (RoomName, MeetingId, EgressId, FilePath, Title, Operator, Status, UpdatedAt)
              OUTPUT inserted.Id VALUES (@room, @meetingId, @egressId, @filePath, @title, @operator, N'recording', SYSUTCDATETIME());`);
    return Number(r.recordset[0].Id);
  }

  /** 主动 stop 已发出: 等待 egress_ended 收尾 */
  async markStopping(egressId) {
    const pool = await this._getPool();
    await pool
      .request()
      .input("egressId", sql.NVarChar, egressId)
      .query(`UPDATE dbo.${this._tbl('Recording')} SET Status = N'stopping', UpdatedAt = SYSUTCDATETIME() WHERE EgressId = @egressId AND Status = N'recording';`);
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
        UPDATE dbo.${this._tbl('Recording')}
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
        UPDATE dbo.${this._tbl('Recording')}
        SET Status = @status, Error = @error, EndedAt = SYSUTCDATETIME(), UpdatedAt = SYSUTCDATETIME()
        OUTPUT deleted.Id
        WHERE Id = @id AND Status NOT IN (N'completed', N'failed', N'aborted');`);
    return r.recordset.length > 0;
  }

  /**
   * 某房间(可选限定发起人)的进行中录制。
   *
   * operator 传入时按发起人严格匹配 —— 录制是"每人一路"的私有操作,
   * 房间级共享会让 B 点"停止"停掉 A 发起的录制。
   * 严格匹配不含 Operator IS NULL 的旧行: 旧数据无归属, 若算进任何人的"进行中",
   * 会出现"面板显示在录、但点停止报 404"的僵局。
   * operator 省略时退回房间级查找(结束会议等系统路径要停掉该房间所有录制)。
   */
  async findActiveByRoom(room, operator = null) {
    const pool = await this._getPool();
    const req = pool.request().input("room", sql.NVarChar, room);
    let where = "RoomName = @room AND Status IN (N'recording', N'stopping')";
    if (operator) {
      where += " AND Operator = @operator";
      req.input("operator", sql.NVarChar, operator);
    }
    const r = await req.query(
      `SELECT TOP 1 * FROM dbo.${this._tbl('Recording')} WHERE ${where} ORDER BY Id DESC;`
    );
    return r.recordset.length ? this._map(r.recordset[0]) : null;
  }

  /** 某房间全部进行中录制(结束会议时逐条收尾用) */
  async listActiveByRoom(room) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("room", sql.NVarChar, room)
      .query(`SELECT * FROM dbo.${this._tbl('Recording')} WHERE RoomName = @room AND Status IN (N'starting', N'recording', N'stopping') ORDER BY Id;`);
    return r.recordset.map((row) => this._map(row));
  }

  /** 所有未进终态的录制(状态机对账用; 状态集与 recordingService.LIVE_STATUSES 一致)
   *  AgeMs 在 SQL 端算: UpdatedAt 是 UTC, 驱动把 datetime2 按本地时区解析会偏差整个时区差 */
  async listLive() {
    const pool = await this._getPool();
    const r = await pool
      .request()
      // DATEDIFF(millisecond) 返回值是 int, 毫秒差超过 ~24.8 天会溢出(2,147,483,647 ms)。
      // 公司库 SQL Server 不支持 Azure SQL Edge 的 DATEDIFF_BIG, 故用 DATEDIFF(second)
      // 在 SQL 端算秒差, 再在 JS 端乘 1000 还原毫秒 —— 对账宽限仅 5 分钟, 秒级精度足够。
      .query(`SELECT *, DATEDIFF(second, ISNULL(UpdatedAt, StartedAt), SYSUTCDATETIME()) AS AgeSec
              FROM dbo.${this._tbl('Recording')} WHERE Status IN (N'starting', N'recording', N'stopping') ORDER BY Id;`);
    return r.recordset.map((row) => ({ ...this._map(row), ageMs: Number(row.AgeSec) * 1000 }));
  }

  async findByEgressId(egressId) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("egressId", sql.NVarChar, egressId)
      .query(`SELECT TOP 1 * FROM dbo.${this._tbl('Recording')} WHERE EgressId = @egressId;`);
    return r.recordset.length ? this._map(r.recordset[0]) : null;
  }

  async getById(id) {
    const pool = await this._getPool();
    const r = await pool.request().input("id", sql.BigInt, id).query(`SELECT * FROM dbo.${this._tbl('Recording')} WHERE Id = @id;`);
    return r.recordset.length ? this._map(r.recordset[0]) : null;
  }

  /** 返回是否真的删掉了一行(用 OUTPUT 取受影响行, 避免依赖 @@ROWCOUNT 的结果集行为) */
  async deleteById(id) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("id", sql.BigInt, Number(id))
      .query(`DELETE FROM dbo.${this._tbl('Recording')} OUTPUT deleted.Id WHERE Id = @id;`);
    return r.recordset.length > 0;
  }

  /**
   * 保留策略用: 终态且 StartedAt 早于 N 天前的录制(按时间最旧优先, 分批限量)。
   *
   * 只圈终态(completed/failed/aborted): 进行中的录制归"状态机"世界(对账/收尾),
   * 不归保留期世界 —— 对一条还在写的文件执行删除是最不该发生的事故。
   * 用 StartedAt 而非 EndedAt: 与 list 的展示排序同口径(用户在历史页按开始时间找
   * 录音), "被清理的正好是列表里最老的"才对得上直觉; 且 EndedAt 可能为 NULL。
   */
  async listExpired(retentionDays, limit = 500) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("days", sql.Int, Math.max(1, Math.trunc(retentionDays) || 1))
      .input("lim", sql.Int, Math.max(1, Math.min(1000, Math.trunc(limit) || 500)))
      .query(`
        SELECT TOP (@lim) * FROM dbo.${this._tbl('Recording')}
        WHERE Status IN (N'completed', N'failed', N'aborted')
          AND StartedAt < DATEADD(day, -@days, SYSUTCDATETIME())
        ORDER BY StartedAt;`);
    return r.recordset.map((row) => this._map(row));
  }

  /**
   * @param {{ room?: string, meetingId?: number, operator?: string, limit?: number }} [opts]
   *   meetingId: 只看某一场会议的录音(历史会议页精确关联用)。
   *   注意早期行 MeetingId 为 NULL, 只按 meetingId 查会漏掉它们;
   *   历史页应拉全量后按 "meetingId 命中 或 (meetingId 为空且 room 相同且时间落在场次内)" 归组。
   *   operator: 只返回该发起人的录制(录制是每人一路的私有内容)。这里在 SQL 侧过滤而非
   *     转发后再筛, 是因为别人的 recording 行本身(开始时间/时长/发起人)就属于不该下发的信息。
   *     保留 Operator IS NULL 的旧行: 该列上线前的数据无归属, 凭空隐藏会让老录音查不到。
   */
  async list({ room, meetingId, operator, limit = 200 } = {}) {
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
    if (operator) {
      conds.push("(Operator IS NULL OR Operator = @operator)");
      req.input("operator", sql.NVarChar, operator);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const r = await req.query(`SELECT TOP (@limit) * FROM dbo.${this._tbl('Recording')} ${where} ORDER BY StartedAt DESC;`);
    return r.recordset.map((row) => this._map(row));
  }
}
