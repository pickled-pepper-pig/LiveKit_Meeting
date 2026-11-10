// Phase 1-E - 录制持久化: SQL Server Recording 表
//
// 记录每次录制(RoomComposite Egress -> MinIO)的生命周期:
//   starting -> recording -> stopping -> completed / failed / aborted
// 大音频文件存 MinIO, 表里只存对象 key 与元数据(与技术方案 §20 一致)。
//
// MeetingId: 录制归属的会议场次(audio-gateway 的 Meet_Meeting.Id, 同一个 Framework_Silan 库)。
//   有它才能把"某场会议"与其录音精确关联; 早期行为 NULL, 由前端按 room 兜底匹配。
import sql from "mssql";

/**
 * 墙钟毫秒 -> SQL Server 可直接 CAST 成 DATETIME2(3) 的 UTC 朴素串("YYYY-MM-DD HH:mm:ss.SSS")。
 * 与 SYSUTCDATETIME() 同口径(都是 UTC 分量), 但不经过驱动的时区序列化。见 create() 的说明。
 */
function utcNaive(ms) {
  return new Date(ms).toISOString().slice(0, 23).replace("T", " ");
}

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
  // 幂等迁移: 逐场音文校准(见 src/skewCalibrate.js 头注释)。语义: 转写标注 wallMs 的
  // 那句话实际落在文件第 f = ((wallMs-StartedAt)/1000 + SkewMs/1000)/(1-SkewRatePpm/1e6) 秒。
  // SkewMs=起点偏移, SkewRatePpm=线性漂移率(0=纯常量)。NULL = 未校准(前端回落现状)。
  `IF COL_LENGTH(N'dbo.${pfx}Recording', N'SkewMs') IS NULL
     ALTER TABLE dbo.${pfx}Recording ADD SkewMs INT NULL;`,
  `IF COL_LENGTH(N'dbo.${pfx}Recording', N'SkewRatePpm') IS NULL
     ALTER TABLE dbo.${pfx}Recording ADD SkewRatePpm INT NULL;`,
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
      skewMs: row.SkewMs != null ? Number(row.SkewMs) : null,
      skewRatePpm: row.SkewRatePpm != null ? Number(row.SkewRatePpm) : null,
      startedAt: row.StartedAt,
      endedAt: row.EndedAt,
      updatedAt: row.UpdatedAt ?? null,
    };
  }

  /**
   * 创建录制记录(发起 egress 成功后调用)
   *
   * StartedAt **必须显式传宿主机墙钟**, 不能吃建表默认的 SYSUTCDATETIME():
   * 那会把这一列写到**数据库服务器时钟**口径上, 而它下游要对齐的两样东西都在
   * 本机的时钟口径上 —— ① mp3 文件的第 0 秒(egress worker 在本机落盘)
   * ② 转写的 StartMs/EndMs(audio-gateway 在本机 Date.now())。
   * 两套钟一旦不同步, 纪要页的"跟随播放"就整体错位: 实测 .86 未开对时、开机 19 天
   * 自由漂移 10.9s(≈6.6ppm), 于是库里"落库 CreatedAt − 段尾 EndMs"恒为 ~11s,
   * 用户看到的是"播放头 2:27 却还在听 2:03 那句话"(2026-11-02 会议 172, 取 egress
   * 录音做语音包络拟合: 标注右移 9~13s 才与声音吻合)。
   * 同钟之后, 就算宿主机时间整体偏一天, 音频与文字也仍然锁在一起 —— 偏的只是读数。
   *
   * 串用 CAST 而不是 sql.DateTime: tedious 发 DateTime 参数按**本地**分量序列化、
   * 读 datetime2 按 UTC 解析, 一旦某台容器 TZ 不是 UTC 就会写出偏移 8 小时的行。
   */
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
      .input("startedUtc", sql.NVarChar, utcNaive(Date.now()))
      .query(`INSERT INTO dbo.${this._tbl('Recording')} (RoomName, MeetingId, EgressId, FilePath, Title, Operator, Status, StartedAt, UpdatedAt)
              OUTPUT inserted.Id VALUES (@room, @meetingId, @egressId, @filePath, @title, @operator, N'recording', CAST(@startedUtc AS DATETIME2(3)), SYSUTCDATETIME());`);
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

  /**
   * egress_ended 收尾: 写文件路径/大小/时长/终态
   *
   * EndedAt 与 StartedAt 成对相减(前端 recWindowMs 用它推该段在播放轴上的末尾),
   * 所以它必须和 StartedAt 同一把钟 —— 否则"时钟差"会被算进时长。
   * 只改**本进程显式收尾**的这两处; UpdatedAt 是审计列, 不参与相减, 留库钟。
   */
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
      .input("endedUtc", sql.NVarChar, utcNaive(Date.now()))
      .query(`
        UPDATE dbo.${this._tbl('Recording')}
        SET Status = @status,
            FilePath = ISNULL(@filePath, FilePath),
            FileSize = @fileSize,
            DurationMs = @durationMs,
            Error = @error,
            EndedAt = CAST(@endedUtc AS DATETIME2(3)),
            UpdatedAt = SYSUTCDATETIME()
        WHERE EgressId = @egressId AND Status NOT IN (N'completed', N'failed', N'aborted');`);
  }

  /**
   * 按主键强制置终态(对账兜底用): 不依赖 EgressId 是否已知。
   * 与 finalize 一样带终态幂等保护, 不会覆盖已完成的记录。EndedAt 同口径取本机墙钟。
   */
  async forceTerminate(id, { status, error }) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("id", sql.BigInt, Number(id))
      .input("status", sql.NVarChar, status)
      .input("error", sql.NVarChar, error ? String(error).slice(0, 1000) : null)
      .input("endedUtc", sql.NVarChar, utcNaive(Date.now()))
      .query(`
        UPDATE dbo.${this._tbl('Recording')}
        SET Status = @status, Error = @error, EndedAt = CAST(@endedUtc AS DATETIME2(3)), UpdatedAt = SYSUTCDATETIME()
        OUTPUT deleted.Id
        WHERE Id = @id AND Status NOT IN (N'completed', N'failed', N'aborted');`);
    return r.recordset.length > 0;
  }

  /**
   * 写入逐场音文校准值(语义见 skewCalibrate.js 头注释)。
   * skewMs/skewRatePpm 为 null 表示清掉校准。
   */
  async setSkew(id, skewMs, skewRatePpm = null) {
    const pool = await this._getPool();
    await pool
      .request()
      .input("id", sql.BigInt, Number(id))
      .input("skewMs", sql.Int, skewMs != null && Number.isFinite(skewMs) ? Math.round(skewMs) : null)
      .input("skewRatePpm", sql.Int, skewRatePpm != null && Number.isFinite(skewRatePpm) ? Math.round(skewRatePpm) : null)
      .query(`UPDATE dbo.${this._tbl('Recording')} SET SkewMs = @skewMs, SkewRatePpm = @skewRatePpm WHERE Id = @id;`);
  }

  /**
   * 某场会议的全部转写窗(墙钟毫秒, 逐场音文校准的输入)。
   * 与 Recording 同库不同前缀属同一套 Meet_*, 语音转写本来就只有本库这一份。
   */
  async transcriptWindows(meetingId) {
    const pool = await this._getPool();
    const r = await pool
      .request()
      .input("meetingId", sql.BigInt, Number(meetingId))
      .query(`SELECT StartMs, EndMs FROM dbo.${this._tbl('TranscriptSegment')} WHERE MeetingId = @meetingId;`);
    return r.recordset
      .map((row) => ({ startMs: Number(row.StartMs), endMs: Number(row.EndMs) }))
      .filter((w) => Number.isFinite(w.startMs) && Number.isFinite(w.endMs) && w.endMs > w.startMs);
  }

  /**
   * 某房间的进行中录制(整场混音只该有一路, 录制是房间级共享资产)。
   *
   * 不按 Operator 圈定: 旧模型是"每人一路的私有录制", 房间级查找会让 B 点"停止"停掉 A 那一路;
   * 现在录音由主持人的 AI 转写开关统一启停, 全房间只有这一路, 按发起人过滤反而会在
   * "主持人换人 / 重连换了身份"时找不到那一路, 导致录音永远停不下来。
   */
  async findActiveByRoom(room) {
    const pool = await this._getPool();
    const req = pool.request().input("room", sql.NVarChar, room);
    const r = await req.query(
      `SELECT TOP 1 * FROM dbo.${this._tbl('Recording')}
       WHERE RoomName = @room AND Status IN (N'recording', N'stopping') ORDER BY Id DESC;`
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
   * @param {{ room?: string, meetingId?: number, limit?: number }} [opts]
   *   meetingId: 只看某一场会议的录音(历史会议页精确关联用)。
   *   注意早期行 MeetingId 为 NULL, 只按 meetingId 查会漏掉它们;
   *   历史页应拉全量后按 "meetingId 命中 或 (meetingId 为空且 room 相同且时间落在场次内)" 归组。
   *
   *   没有 operator 过滤是刻意的: 录制跟随会议级 AI 转写开关自动启停, 是本场的**共享资产**,
   *   同房间每个人都可见可试听。旧模型("每人一路、仅发起人可见")需要按发起人圈定行,
   *   现在再按 Operator 过滤会让成员看不见主持人开的那一路。Operator 列只作审计留痕。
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
    const r = await req.query(`SELECT TOP (@limit) * FROM dbo.${this._tbl('Recording')} ${where} ORDER BY StartedAt DESC;`);
    return r.recordset.map((row) => this._map(row));
  }
}
