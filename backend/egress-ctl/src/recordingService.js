// Phase 1-E - 会议录制服务 (混音音频 / 跟随会议级 AI 转写开关自动启停)
//
// 产品规则(2026-10 改): 录音不再是"每人一路、仅发起人可见"的私有操作, 而是**会议级共享资产**
//   —— 由主持人在会议里开/关 AI 实时转写驱动(token-service 的 /api/room-state 负责联动,
//   本服务只提供"起一路 / 停这一路"的能力), 整场混音同房间只有一路, 全员可见可试听。
//   Recording.Operator 因此退化为审计字段: "是谁的开关触发了这一路", 不再参与可见性/权限判定。
//
// 机制:
//   - POST /api/recording/start  -> RoomCompositeEgress(audioOnly, MP3 @ 64kbps) 落 MinIO,
//     同时在 SQL Server Recording 表登记(recording); body.reuseActive=1 时同房间已在跑的
//     那一路直接复用返回(自动启停要幂等), 缺省仍报 409
//     (码率见构造函数: egress 不给就是 128kbps, 纯人声用不到那么高, 64 让体积减半)
//   - POST /api/recording/stop   -> stopEgress; 真正的收尾等 egress_ended webhook
//   - egress_ended webhook       -> 写终态(completed/failed/aborted) + 文件路径/大小/时长
//   - reconcile()                -> 状态机对账: webhook 丢了也能自愈(见方法注释)
//   - POST /api/recording/force-fail -> 人工终止一条卡住的录制
//   - GET  /api/recordings[?room] -> 列表; GET /api/recordings/:id/url -> presigned 下载/试听
//
// 存储: egress 落盘走 egress 配置里的默认 storage(MinIO, 见 docker-compose.yml 的
//       configs.egress-config), 本服务只负责发起与记账;
//       presigned URL 用本服务可达的 endpoint(默认 http://localhost:18900)签发。
import {
  S3Client, HeadBucketCommand, CreateBucketCommand, GetObjectCommand, DeleteObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { neutralizeXingTag } from "./xingNeutralize.js";
import { calibrateSkew, MIN_SEGMENTS as MIN_CALIBRATION_SEGMENTS } from "./skewCalibrate.js";
import sql from "mssql";

const EGRESS_STATUS = {
  3: "completed",
  4: "failed",
  5: "aborted",
  6: "failed", // LIMIT_REACHED 按失败处理(可带部分文件)
};

// 未进入终态的录制(与 store.findActiveByRoom 的判定保持一致)
const LIVE_STATUSES = new Set(["starting", "recording", "stopping"]);
const isRecordingLive = (status) => LIVE_STATUSES.has(status);

function safeRoomName(room) {
  return String(room).replace(/[^\w\-.]/g, "_");
}

export class RecordingService {
  /**
   * @param {object} deps
   * @param {import('livekit-server-sdk').EgressClient} deps.egress - LiveKitAPI().egress
   * @param {import('./recordingStore.js').RecordingStore} deps.store
   * @param {object} deps.s3 - {endpoint, accessKey, secretKey, bucket, region, forcePathStyle, signEndpoint}
   * @param {(msg:string)=>void} deps.log
   * @param {string} [deps.tablePrefix] 表名前缀(默认空; 服务器为 Meet_, 与 store 一致)
   * @param {number} [deps.audioBitrate] 录音 MP3 码率 kbps(默认 64)
   */
  constructor({ egress, store, s3, log = console.log, reconcileGraceMs = 5 * 60_000, tablePrefix, audioBitrate }) {
    this.egress = egress;
    this.store = store;
    this.log = log;
    // 表名前缀: 与 RecordingStore 的 pfx 同口径(服务器 "Meet_", 本地 "")
    this.pfx = tablePrefix ?? "";
    // 卡死判定阈值: 非终态记录持续超过该时长仍未收尾, 对账时自动判定失败(解开死锁)
    this.reconcileGraceMs = Number(reconcileGraceMs) || 5 * 60_000;
    // 录音音频码率: 不传 encodingOptions 时 egress 吃的是它自己的默认 128kbps —— 那是给
    // "视频+音频通用"留的档, 对纯人声明显富余。64kbps 在会议试听/复盘场景听不出差别,
    // 体积正好减半(0.96 -> 0.48 MB/分钟)。只影响**新发起**的录制; 转写与声纹走的是另一路
    // TrackEgress 推给 gateway 的 PCM(见 index.mjs 头注释), 与此无关, 降它不动 ASR 精度。
    // 留出环境变量是为了现场觉得听感不对时能直接回调, 不必改代码重出镜像。
    // 上下限取自 LAME 对 MP3 的支持区间, 越界按边界收(配错也胜过静默回落到 128)。
    this.audioBitrate = Math.min(320, Math.max(32, Number(audioBitrate) || 64));
    this.s3cfg = {
      endpoint: s3.endpoint ?? "http://localhost:18900",
      signEndpoint: s3.signEndpoint ?? s3.endpoint ?? "http://localhost:18900",
      accessKey: s3.accessKey ?? "livikitmgmt",
      secretKey: s3.secretKey ?? "livikitmgmt_secret",
      bucket: s3.bucket ?? "egress",
      region: s3.region ?? "us-east-1",
      forcePathStyle: s3.forcePathStyle !== false,
      urlTtlSec: Number(s3.urlTtlSec ?? 3600),
    };
    this.s3 = new S3Client({
      endpoint: this.s3cfg.endpoint,
      region: this.s3cfg.region,
      forcePathStyle: this.s3cfg.forcePathStyle,
      credentials: { accessKeyId: this.s3cfg.accessKey, secretAccessKey: this.s3cfg.secretKey },
    });
    this._bucketReady = null;
    // egressId -> 请求时给定的对象 key(location 解析失败时兜底)
    this._expectedKey = new Map();
  }

  /** 幂等确保 bucket 存在 */
  async ensureBucket() {
    if (!this._bucketReady) {
      this._bucketReady = (async () => {
        try {
          await this.s3.send(new HeadBucketCommand({ Bucket: this.s3cfg.bucket }));
        } catch (err) {
          if (err.name === "NotFound" || err.$metadata?.httpStatusCode === 404) {
            await this.s3.send(new CreateBucketCommand({ Bucket: this.s3cfg.bucket }));
            this.log(`[recording] created minio bucket "${this.s3cfg.bucket}"`);
          } else {
            throw err;
          }
        }
        this.log(`[recording] minio bucket ok: ${this.s3cfg.bucket} @ ${this.s3cfg.endpoint}`);
      })().catch((err) => {
        this._bucketReady = null;
        throw err;
      });
    }
    return this._bucketReady;
  }

  /** 从 egress 返回的 location 推导对象 key (形如 http://minio:9000/egress/recordings/.. 或 s3://egress/..) */
  _keyFromLocation(location) {
    if (!location) return null;
    try {
      const u = new URL(location);
      // path 形如 /<bucket>/<key>
      const idx = u.pathname.indexOf(`/${this.s3cfg.bucket}/`);
      if (idx >= 0) return decodeURIComponent(u.pathname.slice(idx + this.s3cfg.bucket.length + 2));
      return decodeURIComponent(u.pathname.replace(/^\//, ""));
    } catch {
      return null;
    }
  }

  async presign(key) {
    const cmd = new GetObjectCommand({ Bucket: this.s3cfg.bucket, Key: key });
    // 用 signEndpoint 覆盖 endpoint 重签, 使 URL 对宿主机/浏览器可达
    const signer = new S3Client({
      endpoint: this.s3cfg.signEndpoint,
      region: this.s3cfg.region,
      forcePathStyle: this.s3cfg.forcePathStyle,
      credentials: { accessKeyId: this.s3cfg.accessKey, secretAccessKey: this.s3cfg.secretKey },
    });
    return getSignedUrl(signer, cmd, { expiresIn: this.s3cfg.urlTtlSec });
  }

  /**
   * 给「会议纪要附件」签一个浏览器直传的 PUT 地址(可选附带同 TTL 的 GET 下载地址)。
   *
   * 为什么签名动作落在本服务: MinIO 凭据只有本服务与 egress 配置持有, 对浏览器开放的
   * token-service 刻意不装 @aws-sdk、不持凭据 —— 出网面与凭据面都维持在单一进程。
   * 本方法只签名, 不碰对象: 文件是否真传上来由浏览器那趟 PUT 决定。
   *
   * 一律用 signEndpoint(= S3_PUBLIC_ENDPOINT)签, 与 presign() 同口径。用容器内 endpoint
   * 签出来的地址"签名有效但浏览器连不上", 症状极易被误判成权限问题(历史踩过)。
   *
   * contentType 只有在调用方明确给出时才写进签名: 多签一个头, 浏览器就必须一字不差地
   * 带上那个头, 否则 403 SignatureDoesNotMatch。前端直传常见做法是不设 Content-Type
   * (或固定 application/octet-stream), 这里默认不签它, 把自由度留给调用方。
   */
  async presignUpload({ key, expiresIn, contentType, withDownload = false, downloadName } = {}) {
    const cleanKey = String(key ?? "").trim();
    // key 是本服务唯一没有经数据库校验的入参(附件行记在 audio-gateway 库里)。
    // 相对路径/穿越段会签出一个能写到别处的地址, 这里直接拒掉, 不做规范化(规范化会
    // 把 "a/../../b" 变成 "b" 这种看起来无害、实则越界的写法, 不如一口拒绝)。
    if (!cleanKey || cleanKey.startsWith("/") || cleanKey.split("/").includes("..")) {
      throw Object.assign(new Error("非法的对象 key(必须是 bucket 内的相对路径)"), { httpStatus: 400 });
    }
    await this.ensureBucket();
    // 下限 60s: 再短的话"签完还没开始传就过期", 排查时看到的全是 403;
    // 上限 7d: 直传地址被转发出去后的可利用窗口, 与预签名的常识上限对齐。
    const ttl = Math.min(Math.max(Number(expiresIn) || 900, 60), 7 * 24 * 3600);
    const signer = new S3Client({
      endpoint: this.s3cfg.signEndpoint,
      region: this.s3cfg.region,
      forcePathStyle: this.s3cfg.forcePathStyle,
      credentials: { accessKeyId: this.s3cfg.accessKey, secretAccessKey: this.s3cfg.secretKey },
    });
    const putCmd = new PutObjectCommand({
      Bucket: this.s3cfg.bucket,
      Key: cleanKey,
      ...(contentType ? { ContentType: String(contentType).slice(0, 128) } : {}),
    });
    const out = {
      key: cleanKey,
      bucket: this.s3cfg.bucket,
      ttlSec: ttl,
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
      uploadUrl: await getSignedUrl(signer, putCmd, { expiresIn: ttl }),
    };
    if (withDownload) {
      // 强制附件下载(而不是在浏览器里就地打开), 文件名经安全化后放进 disposition。
      const named = String(downloadName ?? "").replace(/["\\\r\n]/g, "").trim();
      const getCmd = new GetObjectCommand({
        Bucket: this.s3cfg.bucket,
        Key: cleanKey,
        ResponseContentDisposition: named
          ? `attachment; filename="${named}"`
          : "attachment",
      });
      out.downloadUrl = await getSignedUrl(signer, getCmd, { expiresIn: ttl });
    }
    return out;
  }

  // ---------------- egress 生命周期 ----------------

  /**
   * 录制归属的会议场次: 查同库 audio-gateway 维护的 Meeting 表(该房间**进行中**的一场)。
   * 跨服务同库不同表, 只做只读查询; 查不到(表不存在/房间从未开过会)则留 NULL,
   * 前端按 room + 时间窗兜底匹配, 不阻塞录制本身。
   *
   * 必须限定 Status='active': 只按 StartedAt 取最近一场时, 上一场已 ended 但本场尚未
   * 注册链路A(录制早于转写开启)时, 录制会被归到已结束的上一场 —— 实测出现过相差 51
   * 分钟的错归(会议 08:32 结束, 09:23 的录音挂到那场), 历史页因此显示错场录音。
   * 宁可留 NULL 让前端按时间窗兜底, 也不能错归。
   */
  async _currentMeetingId(room) {
    try {
      const pool = await this.store._getPool();
      const r = await pool
        .request()
        .input("room", sql.NVarChar, room)
        .query(`
          IF OBJECT_ID(N'dbo.${this.pfx}Meeting', N'U') IS NULL SELECT CAST(NULL AS BIGINT) AS Id
          ELSE SELECT TOP 1 Id FROM dbo.${this.pfx}Meeting WHERE RoomName = @room AND Status = N'active' ORDER BY StartedAt DESC, Id DESC;`);
      const id = r.recordset[0]?.Id;
      return id != null ? Number(id) : null;
    } catch (err) {
      this.log(`[recording] meetingId 解析失败(忽略, 按 room 兜底): ${err.message}`);
      return null;
    }
  }

  /**
   * 发起录制。
   *
   * `reuseActive=true`(会议级自动录音用): 房间已有真正在跑的一路(starting/recording)时
   *   直接复用该行返回, 不再起第二路, 也不报 409。主持人反复开关 AI 转写会重复触发 start,
   *   幂等是必须的。已在 stopping 的那路**不算**在跑 —— 它正在收尾落盘, 此时重开转写
   *   必须起新一路, 否则表现为"转写在跑、录音静默没开"。
   * `reuseActive=false`(默认, 手工/测试路径): 保持原有的 409 语义 ——
   *   reconcile() 的自愈设计正是围绕"非终态行会挡住新录制"展开的(见其注释)。
   *
   * operator 只用于落库标注"是谁的开关触发了这路录音"(审计与界面展示), 不再参与归属校验:
   *   录制是整场混音、全员可见的会议级资产, 权限判定在 token-service(谁能启停)。
   */
  async start({ room, title, operator, reuseActive = false } = {}) {
    if (!room) throw Object.assign(new Error("missing room"), { httpStatus: 400 });
    await this.ensureBucket();
    const active = await this.store.findActiveByRoom(room);
    if (active) {
      const running = active.status !== "stopping" ? active : null;
      if (reuseActive && running) {
        this.log(`[recording] START 跳过 #${running.id} room=${room}: 已有进行中录制 (${running.status})`);
        return {
          id: running.id, room, meetingId: running.meetingId ?? null,
          egressId: running.egressId, filePath: running.filePath,
          status: running.status, reused: true,
        };
      }
      if (!reuseActive) {
        throw Object.assign(new Error(`该房间已有进行中录制 #${active.id} (${active.status})`), { httpStatus: 409 });
      }
      // reuseActive 且只有一路 stopping: 等它收尾, 另起新一路
    }
    // 对象 key 带上触发人: 同一秒内"上一路还在 stopping、新一路又起"时,
    // 仅靠时间戳会撞同一个 key(后启动的 egress 覆盖前一个的文件)。
    const owner = safeRoomName(operator ?? "auto");
    const key = `recordings/${safeRoomName(room)}/${new Date().toISOString().slice(0, 10)}-${Date.now()}-${owner}.mp3`;
    // RoomCompositeEgress: audioOnly + MP3 文件输出, 落盘走 egress 配置的默认 storage(MinIO)。
    // encodingOptions 只给 audioBitrate: 采样率等留默认(44.1k), egress 的 EncodingOptions 里
    // 根本没有声道数字段, "转单声道再省一半"这条路在这套 SDK 上不存在。
    const info = await this.egress.startRoomCompositeEgress(
      room,
      { fileType: 3 /* MP3 */, filepath: key },
      { audioOnly: true, encodingOptions: { audioBitrate: this.audioBitrate } }
    );
    this._expectedKey.set(info.egressId, key);
    const meetingId = await this._currentMeetingId(room);
    const id = await this.store.create({ room, meetingId, egressId: info.egressId, filePath: key, title, operator });
    this.log(`[recording] START #${id} room=${room} meeting=${meetingId ?? "-"} egress=${info.egressId} by=${operator ?? "-"} audio=${this.audioBitrate}kbps -> s3://${this.s3cfg.bucket}/${key}`);
    return { id, room, meetingId, egressId: info.egressId, filePath: key, status: "recording" };
  }

  /**
   * 停止该房间进行中的录制(整场混音只有一路, 故按房间定位, 不认发起人)。
   * 权限(是否允许停本场录音)由 token-service 判定, 本服务不再做归属校验。
   */
  async stop({ room, egressId } = {}) {
    let rec = null;
    if (egressId) rec = await this.store.findByEgressId(egressId);
    else if (room) rec = await this.store.findActiveByRoom(room);
    // 没有 active 记录时, 若该房间最新一条已是终态(egress_ended 先到), 也返回其状态而非 404
    if (!rec && room) {
      const recent = await this.store.list({ room, limit: 1 });
      if (recent[0]) rec = recent[0];
    }
    if (!rec) throw Object.assign(new Error("没有进行中的录制"), { httpStatus: 404 });
    // 已是终态: 直接返回真实状态, 不再重复 stop
    if (["completed", "failed", "aborted"].includes(rec.status)) {
      return { id: rec.id, status: rec.status, note: "录制已结束" };
    }
    if (rec.status === "stopping") return { id: rec.id, status: "stopping", note: "已在停止中, 等待 egress_ended" };
    await this.store.markStopping(rec.egressId);
    try {
      await this.egress.stopEgress(rec.egressId);
    } catch (err) {
      // egress 可能已经结束(race); 记录后仍返回 200, 终态以 webhook 为准
      this.log(`[recording] stopEgress ${rec.egressId} 警告: ${err.message}`);
    }
    this.log(`[recording] STOP #${rec.id} room=${rec.roomName} egress=${rec.egressId} (等待 egress_ended 收尾)`);
    return { id: rec.id, status: "stopping", note: "egress 停止指令已发出, 文件落盘后自动置为 completed" };
  }

  /**
   * 录制列表(轻量): 不签 presigned URL —— URL 只对"即将播放"的单条按需签
   * (GET /api/recordings/:id/url)。列表逐条签会让每次轮询/每次打开历史页
   * 都随 completed 条数线性做 S3 签名, 数据量一大就是明显的浪费。
   * @param {{ room?: string, meetingId?: number, withUrl?: boolean }} [opts]
   *   meetingId 透传给 store 做 SQL 层过滤(历史会议页按场次取录音)。
   *   withUrl=true 仅留给测试/特殊场景验证 presign 链路, 默认 false。
   */
  async list({ room, meetingId, withUrl = false } = {}) {
    const rows = await this.store.list({ room, meetingId });
    for (const r of rows) {
      if (withUrl && r.status === "completed" && r.filePath) {
        try {
          r.downloadUrl = await this.presign(r.filePath);
          r.downloadUrlTtlSec = this.s3cfg.urlTtlSec;
        } catch (err) {
          r.urlError = err.message;
        }
      }
    }
    return rows;
  }

  /** 单行元数据(不含签名地址): 供上游做归属判定用, 见 index.mjs 的 GET /api/recordings/:id。 */
  async get(id) {
    return (await this.store.getById(Number(id))) ?? null;
  }

  async getUrl(id) {
    const rec = await this.store.getById(Number(id));
    if (!rec) throw Object.assign(new Error("recording not found"), { httpStatus: 404 });
    if (rec.status !== "completed") {
      throw Object.assign(new Error(`录制状态为 ${rec.status}, 尚不可播放(completed 才有文件)`), { httpStatus: 409 });
    }
    if (!rec.filePath) throw Object.assign(new Error("该录制没有产出文件"), { httpStatus: 409 });
    const url = await this.presign(rec.filePath);
    return { id: rec.id, status: rec.status, filePath: rec.filePath, url, ttlSec: this.s3cfg.urlTtlSec };
  }

  /**
   * 删除一条录制: 先删 MinIO 对象再删库行。
   *
   * 顺序有意为之: MinIO 删除失败时保留库行(仍可直接重试), 避免出现"库里没了、
   * 对象还在 MinIO 白占空间且没人知道"的孤儿文件。对象已不存在视为成功(幂等)。
   * 进行中的录制不允许删(egress 还在跑, 删了 webhook 收尾会找不到行), 必须先停止。
   */
  async remove(id) {
    const rec = await this.store.getById(Number(id));
    if (!rec) throw Object.assign(new Error("recording not found"), { httpStatus: 404 });
    if (isRecordingLive(rec.status)) {
      throw Object.assign(
        new Error(`录制处于 ${rec.status}，请先停止录制再删除`),
        { httpStatus: 409 }
      );
    }
    if (rec.filePath) {
      try {
        await this.s3.send(new DeleteObjectCommand({ Bucket: this.s3cfg.bucket, Key: rec.filePath }));
      } catch (err) {
        if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) {
          // 对象本就不在, 继续删库行即可
        } else {
          this.log(`[recording] DELETE #${rec.id} MinIO 删除失败(保留库行可重试): ${err.message}`);
          throw Object.assign(new Error(`录音文件删除失败，已保留记录可重试: ${err.message}`), { httpStatus: 502 });
        }
      }
    }
    const deleted = await this.store.deleteById(rec.id);
    if (rec.egressId) this._expectedKey.delete(rec.egressId);
    this.log(`[recording] DELETE #${rec.id} room=${rec.roomName} key=${rec.filePath ?? "-"} deleted=${deleted}`);
    return { id: rec.id, deleted };
  }

  /**
   * 批量删除多条录音(历史页删整场会议时, 该场次名下的录音一起删)。
   *
   * 与 remove 共用同一条"先删 MinIO 对象再删库行"的顺序与幂等语义; 单条失败不中断
   * 整体(逐条 try/catch, 把失败记进 failed 列表返回, 由调用方决定是否告警)。
   * 进行中的录音(starting/recording/stopping)跳过并记进 skipped —— 批量删除会议场次
   * 时该类录音应由"结束会议"路径先收尾, 这里兜底不删, 避免删了 egress 还在写的文件。
   *
   * 没有 operator/归属判定: 录音是会议级共享资产, 不再"谁录的谁删"。会中禁止删除这条规则
   * 长在 token-service(会议是否仍在进行只有它查得到), 本服务只执行"删这一批 id"。
   *
   * @param {number[]} ids
   * @returns {Promise<{deleted:number, skipped:number[], failed:Array<{id:number, error:string}>}>}
   */
  async removeMany(ids) {
    const list = (Array.isArray(ids) ? ids : []).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0);
    const out = { deleted: 0, skipped: [], failed: [] };
    for (const id of list) {
      try {
        const rec = await this.store.getById(id);
        if (!rec) { out.skipped.push(id); continue; } // 库行已不存在, 视为已删
        if (isRecordingLive(rec.status)) { out.skipped.push(id); continue; } // 进行中, 交由结束会议收尾
        if (rec.filePath) {
          try {
            await this.s3.send(new DeleteObjectCommand({ Bucket: this.s3cfg.bucket, Key: rec.filePath }));
          } catch (err) {
            if (err?.name !== "NoSuchKey" && err?.$metadata?.httpStatusCode !== 404) throw err;
          }
        }
        if (await this.store.deleteById(rec.id)) {
          out.deleted++;
          if (rec.egressId) this._expectedKey.delete(rec.egressId);
          this.log(`[recording] BULK-DELETE #${rec.id} room=${rec.roomName} key=${rec.filePath ?? "-"}`);
        }
      } catch (err) {
        out.failed.push({ id, error: err?.message || String(err) });
      }
    }
    return out;
  }

  /**
   * 停掉某房间的**全部**进行中录制(结束会议销毁房间前调用)。
   *
   * 正常只有会议级自动录音那一路, 但仍要逐条停: 主持人关转写(推进到 stopping)后立刻
   * 再开转写会另起一路, 于是短时间内同房间可能并存两路; 只停 TOP 1 会让另一路被
   * deleteRoom 连带掐断, 文件未落盘 => 那段录音永久丢失(对账只能标 failed)。
   * @returns {Promise<{stopped:number}>}
   */
  async stopAllInRoom(room) {
    const rows = await this.store.listActiveByRoom(room);
    let stopped = 0;
    for (const rec of rows) {
      try {
        await this.stop({ egressId: rec.egressId });
        stopped++;
      } catch (err) {
        this.log(`[recording] stopAllInRoom 跳过 #${rec.id}: ${err.message}`);
      }
    }
    return { stopped, total: rows.length };
  }

  /**
   * 保留策略执行单元: 删除"终态且开始时间早于 retentionDays 天前"的录制(分批)。
   *
   * 删除路径刻意复用 removeMany —— 它与人工删除共用"先删 MinIO 对象再删库行、
   * 对象不存在视为成功"的幂等语义。两条删除路径若各写一份, 失败恢复行为会分叉
   * (策略删失败的能不能重试、人工删失败的会不会被策略再动), 那是最难查的一类不一致。
   *
   * 审计价值在于"这批日期前的录音在某日被策略删除"—— 由本方法的日志与入口的 purge 状态承担。
   *
   * @returns {Promise<{scanned:number, deleted:number, skipped:number, failed:number, lastError:string}>}
   */
  async purgeExpired(retentionDays, limit = 500) {
    const rows = await this.store.listExpired(retentionDays, limit);
    if (!rows.length) return { scanned: 0, deleted: 0, skipped: 0, failed: 0, lastError: "" };
    const r = await this.removeMany(rows.map((x) => x.id));
    return {
      scanned: rows.length,
      deleted: r.deleted,
      skipped: r.skipped.length,
      failed: r.failed.length,
      lastError: r.failed[0]?.error ?? "",
    };
  }

  /**
   * 从 EgressInfo 推导终态并写库(webhook 与对账共用同一条收尾路径)。
   * @returns {Promise<string|null>} 写入的终态; 未变更(已被别处收尾)时 null
   */
  async _finalizeFromInfo(rec, info) {
    const file = (info.fileResults && info.fileResults[0]) || null;
    // 有文件且未报错 => completed; 否则按 egress 终态映射(无文件却"完成"视为失败)
    let status;
    if (file && !info.error) status = "completed";
    else status = EGRESS_STATUS[info.status] && info.status !== 3 ? EGRESS_STATUS[info.status] : "failed";
    const key = this._keyFromLocation(file?.location) || this._expectedKey.get(info.egressId) || rec.filePath;
    const durationMs = file?.duration != null ? Number(file.duration) / 1_000_000 : null; // ns -> ms
    const fileSize = file?.size != null ? Number(file.size) : null;
    await this.store.finalize(info.egressId, {
      status,
      filePath: key,
      fileSize: Number.isFinite(fileSize) ? fileSize : null,
      durationMs: Number.isFinite(durationMs) ? Math.round(durationMs) : null,
      error: info.error || null,
    });
    this._expectedKey.delete(info.egressId);
    this.log(`[recording] ENDED #${rec.id} room=${rec.roomName} status=${status} key=${key} size=${fileSize} dur=${durationMs ? Math.round(durationMs / 1000) + "s" : "?"}`);
    // 修 seek 索引(见 xingNeutralize.js 头注释): egress 写出的 MP3 自带一张坏 Xing TOC,
    // 浏览器 seek 时信它就跳错位置 —— 转写联动"一拖就对不上"的元凶。收尾即就地重建正确
    // TOC(不重编码), 不阻塞 finalize, 失败只留日志(修复幂等, 重跑无害)。
    // 修完接着做逐场音文校准(顺读同一对象, 也给校准保证读到的是确定性字节)。
    if (status === "completed" && key && key.endsWith(".mp3")) {
      neutralizeXingTag({ s3: this.s3, bucket: this.s3cfg.bucket, key, log: this.log })
        .catch((e) => this.log(`[recording] xing-repair failed key=${key}: ${e.message}`))
        .finally(() => {
          this.calibrateSkew(rec, key).catch((e) =>
            this.log(`[recording] skew-calibrate failed key=${key}: ${e.message}`));
        });
    }
    return status;
  }

  /**
   * 逐场音文校准: 解码录音算 10Hz 能量包络, 与本场转写窗互相关, 求出残余的恒定
   * 偏差(SkewMs)落库。前端 recWindowMs 消费后, 播放轴/高亮/seek 全链路自动跟上。
   * 失败与"不可信"都不写库 —— 校准是锦上添花, 绝不能比不校准更差。
   */
  async calibrateSkew(rec, key) {
    if (!rec?.meetingId || !rec?.id) return;
    const windows = await this.store.transcriptWindows(rec.meetingId);
    if (windows.length < MIN_CALIBRATION_SEGMENTS) {
      this.log(`[recording] skew-calibrate skip #${rec.id}: 转写窗不足(${windows.length})`);
      return;
    }
    const obj = await this.s3.send(new GetObjectCommand({ Bucket: this.s3cfg.bucket, Key: key }));
    const buf = Buffer.from(await obj.Body.transformToByteArray());
    const r = await calibrateSkew({
      mp3Buffer: buf,
      windows,
      recStartMs: new Date(rec.startedAt).getTime(),
      log: this.log,
    });
    if (r.skewMs == null) {
      this.log(`[recording] skew-calibrate #${rec.id} 不可信不落库: ${r.reason}`);
      return;
    }
    await this.store.setSkew(rec.id, r.skewMs, r.skewRatePpm ?? 0);
    this.log(`[recording] skew-calibrate #${rec.id} room=${rec.roomName} skewMs=${r.skewMs} ratePpm=${r.skewRatePpm ?? 0} corr=${r.corr.toFixed(3)}`);
  }

  /** webhook egress_started / egress_ended 处理 */
  async handleEgressEvent(event, info) {
    if (!info?.egressId) return false;
    const rec = await this.store.findByEgressId(info.egressId);
    if (!rec) return false; // 非本服务发起的 egress(如链路B Track Egress)

    if (event === "egress_ended") {
      await this._finalizeFromInfo(rec, info);
      return true;
    }
    return false;
  }

  /**
   * 状态机对账: 把库里所有非终态记录与 LiveKit 的真实状态核对一遍。
   *
   * 为什么必须有: 终态此前**只**由 egress_ended webhook 写入。webhook 是 fire-and-forget,
   * 丢一次(egress-ctl 重启/livekit 重启/网络抖动/验签失败)记录就永久停在 recording|stopping;
   * 而 start() 见非终态行抛 409、remove() 见非终态行也抛 409 —— 该房间从此既开不了新录
   * 也删不掉记录, 且没有任何自愈路径。重启后 _expectedKey 丢失更是只能靠对账补回。
   *
   * 三种情形:
   *   1) LiveKit 已终态   -> 直接用其 fileResults 收尾(等价于补上丢失的 webhook)
   *   2) LiveKit 仍在跑   -> 不动(哪怕本地状态是 stopping: stopEgress 失败时保留 stopping
   *                          比误标 failed 更接近事实, 终态仍由 webhook/下一次对账写)
   *   3) LiveKit 查不到   -> 超过 reconcileGraceMs 判 failed; 未超则等下轮
   */
  async reconcile() {
    const rows = await this.store.listLive();
    if (!rows.length) return { checked: 0, finalized: 0, failed: 0 };
    let finalized = 0;
    let failed = 0;
    for (const rec of rows) {
      if (!rec.egressId) {
        // 发起后没写完库就崩了: 无 egressId 无从查证, 超时即判失败
        if (this._staleMs(rec) > this.reconcileGraceMs) {
          if (await this.store.forceTerminate(rec.id, { status: "failed", error: "对账判定失败: 记录无 egressId" })) failed++;
        }
        continue;
      }
      let info = null;
      try {
        const infos = await this.egress.listEgress({ egressId: rec.egressId });
        info = (infos || []).find((i) => i.egressId === rec.egressId) || null;
      } catch (err) {
        // egress 服务对"查无此 egress"抛 twirp unknown(实测), 与网络/服务异常区分开:
        // 前者是情形 3(已消失, 超时判失败), 后者只跳过本轮(不能因服务抖动误杀)
        if (/does not exist/i.test(err?.message || "")) info = null;
        else {
          this.log(`[reconcile] #${rec.id} listEgress 失败(跳过本轮): ${err.message}`);
          continue;
        }
      }
      const liveStatus = info ? EGRESS_STATUS[info.status] : undefined;
      if (info && liveStatus) {
        await this._finalizeFromInfo(rec, info);
        finalized++;
        this.log(`[reconcile] #${rec.id} 补收尾(webhook 丢失) egress=${rec.egressId} -> ${liveStatus}`);
        continue;
      }
      if (info) continue; // 情形 2: LiveKit 侧仍在跑, 保持现状
      // 情形 3
      const stale = this._staleMs(rec);
      if (stale > this.reconcileGraceMs) {
        if (await this.store.forceTerminate(rec.id, { status: "failed", error: `对账判定失败: egress ${rec.egressId} 在 LiveKit 侧已不存在(卡滞 ${Math.round(stale / 1000)}s)` })) {
          failed++;
          this.log(`[reconcile] #${rec.id} egress=${rec.egressId} 已消失且超时(${Math.round(stale / 1000)}s) => failed`);
        }
        this._expectedKey.delete(rec.egressId);
      }
    }
    return { checked: rows.length, finalized, failed };
  }

  /**
   * 距最后一次状态变更的毫秒数。
   * 优先用 store 在 SQL 端算好的 ageMs(UTC 对 UTC, 无时区歧义);
   * 回退路径仅在调用方未带该字段时兜底。
   */
  _staleMs(rec) {
    if (Number.isFinite(rec.ageMs)) return Math.max(0, rec.ageMs);
    const t = new Date(rec.updatedAt ?? rec.startedAt).getTime();
    if (!Number.isFinite(t)) return 0;
    return Math.max(0, Date.now() - t);
  }

  /**
   * 人工逃生口: 强制把一条非终态记录置为 aborted。
   * 对账只处理"LiveKit 侧确实结束/消失"的情形; 若 LiveKit 仍在跑但业务上要放弃这条录制
   * (如录错房间), 需要这条显式出口。会顺带尝试停掉 egress 释放资源。
   */
  async forceFail(id, { reason = "人工终止" } = {}) {
    const rec = await this.store.getById(Number(id));
    if (!rec) throw Object.assign(new Error("recording not found"), { httpStatus: 404 });
    if (!isRecordingLive(rec.status)) return { id: rec.id, status: rec.status, note: "已是终态, 无需处理" };
    if (rec.egressId) {
      try {
        await this.egress.stopEgress(rec.egressId);
      } catch (err) {
        this.log(`[recording] force-fail stopEgress ${rec.egressId} 警告(忽略): ${err.message}`);
      }
    }
    const changed = await this.store.forceTerminate(rec.id, { status: "aborted", error: `人工终止: ${reason}` });
    if (rec.egressId) this._expectedKey.delete(rec.egressId);
    this.log(`[recording] FORCE-FAIL #${rec.id} room=${rec.roomName} egress=${rec.egressId ?? "-"} changed=${changed}`);
    return { id: rec.id, status: "aborted", changed };
  }
}
