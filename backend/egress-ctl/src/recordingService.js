// Phase 1-E - 会议录制服务 (混音音频 / 手动触发)
//
// 机制:
//   - POST /api/recording/start  -> RoomCompositeEgress(audioOnly, MP3) 落 MinIO,
//     同时在 SQL Server Recording 表登记(recording)
//   - POST /api/recording/stop   -> stopEgress; 真正的收尾等 egress_ended webhook
//   - egress_ended webhook       -> 写终态(completed/failed/aborted) + 文件路径/大小/时长
//   - GET  /api/recordings[?room] -> 列表; GET /api/recordings/:id/url -> presigned 下载/试听
//
// 存储: egress 落盘走 egress.yaml 里的默认 storage(MinIO), 本服务只负责发起与记账;
//       presigned URL 用本服务可达的 endpoint(默认 http://localhost:9000)签发。
import {
  S3Client, HeadBucketCommand, CreateBucketCommand, GetObjectCommand, DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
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
   */
  constructor({ egress, store, s3, log = console.log }) {
    this.egress = egress;
    this.store = store;
    this.log = log;
    this.s3cfg = {
      endpoint: s3.endpoint ?? "http://localhost:9000",
      signEndpoint: s3.signEndpoint ?? s3.endpoint ?? "http://localhost:9000",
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

  // ---------------- egress 生命周期 ----------------

  /**
   * 录制归属的会议场次: 查同库 audio-gateway 维护的 Meeting 表(该房间最近一场)。
   * 跨服务同库不同表, 只做只读查询; 查不到(表不存在/房间从未开过会)则留 NULL,
   * 前端按 room + 时间窗兜底匹配, 不阻塞录制本身。
   */
  async _currentMeetingId(room) {
    try {
      const pool = await this.store._getPool();
      const r = await pool
        .request()
        .input("room", sql.NVarChar, room)
        .query(`
          IF OBJECT_ID(N'dbo.Meeting', N'U') IS NULL SELECT CAST(NULL AS BIGINT) AS Id
          ELSE SELECT TOP 1 Id FROM dbo.Meeting WHERE RoomName = @room ORDER BY StartedAt DESC, Id DESC;`);
      const id = r.recordset[0]?.Id;
      return id != null ? Number(id) : null;
    } catch (err) {
      this.log(`[recording] meetingId 解析失败(忽略, 按 room 兜底): ${err.message}`);
      return null;
    }
  }

  async start({ room, title }) {
    if (!room) throw Object.assign(new Error("missing room"), { httpStatus: 400 });
    await this.ensureBucket();
    const active = await this.store.findActiveByRoom(room);
    if (active) {
      throw Object.assign(new Error(`room ${room} 已有进行中录制 #${active.id} (${active.status})`), { httpStatus: 409 });
    }
    const key = `recordings/${safeRoomName(room)}/${new Date().toISOString().slice(0, 10)}-${Date.now()}.mp3`;
    // RoomCompositeEgress: audioOnly + MP3 文件输出, 落盘走 egress.yaml 默认 storage(MinIO)
    const info = await this.egress.startRoomCompositeEgress(
      room,
      { fileType: 3 /* MP3 */, filepath: key },
      { audioOnly: true }
    );
    this._expectedKey.set(info.egressId, key);
    const meetingId = await this._currentMeetingId(room);
    const id = await this.store.create({ room, meetingId, egressId: info.egressId, filePath: key, title });
    this.log(`[recording] START #${id} room=${room} meeting=${meetingId ?? "-"} egress=${info.egressId} -> s3://${this.s3cfg.bucket}/${key}`);
    return { id, room, meetingId, egressId: info.egressId, filePath: key, status: "recording" };
  }

  async stop({ room, egressId }) {
    let rec = null;
    if (egressId) rec = await this.store.findByEgressId(egressId);
    else if (room) rec = await this.store.findActiveByRoom(room);
    // 没有 active 记录时, 若该房间最新一条已是终态(egress_ended 先到), 也返回其状态而非 404
    if (!rec && room) {
      const latest = (await this.store.list({ room, limit: 1 }))[0];
      if (latest) rec = latest;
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

  /** webhook egress_started / egress_ended 处理 */
  async handleEgressEvent(event, info) {
    if (!info?.egressId) return false;
    const rec = await this.store.findByEgressId(info.egressId);
    if (!rec) return false; // 非本服务发起的 egress(如链路B Track Egress)

    if (event === "egress_ended") {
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
      return true;
    }
    return false;
  }
}
