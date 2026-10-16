// 一场会议多段录音(主持人反复开关「语音转文字」)的后端行为验证
//
// 用法: node backend/egress-ctl/tests/test_recording_multi_segment.mjs
//
// 证什么: 服务层语义 —— 关一次再开必须另起新一行、转写没关时重复触发必须复用、
//         多行必须各自落盘互不覆盖, 并且这些行喂给前端播放轴后两端理解一致。
// 不证什么: 真实 egress 推流/MinIO 落盘/网络(那要 LiveKit + worker + bucket, 且每次跑
//         都在公司开发库留测试行)。表结构层面的"允许多行"另有实据: dbo.Meet_Recording
//         除 PK_Recording 外没有任何 UNIQUE 索引, create() 是无条件 INSERT。
//
// 假 store 的每条查询语义都逐字对照 recordingStore.js 的真实 SQL(见各方法上的注释);
// 时钟用 store.skew 手工推进, 以便一段录音在轴上真正占满它声明的时长。
import { RecordingService } from "../src/recordingService.js";
import { buildPlaybackAxis, wallOffsetSec } from "../../../frontend/src/core/transcript/playback.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
const silence = () => {};
const TERMINAL = new Set(["completed", "failed", "aborted"]);
/** 轴上的秒数允许几毫秒的时钟抖动(两次 start 之间的 await 就是毫秒级), 语义断言不追到毫秒 */
const near = (a, b, eps = 0.05) => Math.abs(a - b) < eps;

class FakeStore {
  constructor() {
    this.rows = []; this.seq = 0; this.meetingSql = "";
    this.activeMeetingId = 77;   // 该房间进行中的场次
    this.skew = 0;               // 手工推进的时钟偏移(ms)
  }
  _map(r) { return r ? { ...r } : null; }
  // 真 SQL: WHERE RoomName=@room AND Status IN (N'recording', N'stopping') ORDER BY Id DESC
  async findActiveByRoom(room) {
    const hit = this.rows.filter((r) => r.roomName === room && ["recording", "stopping"].includes(r.status))
      .sort((a, b) => b.id - a.id)[0];
    return this._map(hit);
  }
  // 真 SQL: 同上但含 starting, ORDER BY Id
  async listActiveByRoom(room) {
    return this.rows.filter((r) => r.roomName === room && ["starting", "recording", "stopping"].includes(r.status))
      .sort((a, b) => a.id - b.id).map((r) => this._map(r));
  }
  async findByEgressId(egressId) { return this._map(this.rows.find((r) => r.egressId === egressId)); }
  async getById(id) { return this._map(this.rows.find((r) => r.id === Number(id))); }
  // 真 SQL: 无条件 INSERT(表上没有 UNIQUE 约束) -> 同房间/同场次攒多少行都不拦
  async create({ room, meetingId, egressId, filePath, title, operator }) {
    const id = ++this.seq;
    this.rows.push({
      id, roomName: room, meetingId: meetingId ?? null, egressId, filePath, title, operator,
      status: "recording", startedAt: Date.now() + this.skew, endedAt: null,
      durationMs: null, fileSize: null, error: null,
    });
    return id;
  }
  async markStopping(egressId) {
    const r = this.rows.find((x) => x.egressId === egressId);
    if (r && !TERMINAL.has(r.status)) r.status = "stopping";
  }
  async finalize(egressId, patch) {
    const r = this.rows.find((x) => x.egressId === egressId);
    if (!r || TERMINAL.has(r.status)) return false;
    Object.assign(r, patch, { endedAt: Date.now() + this.skew });
    return true;
  }
  // 真 SQL: TOP(@limit) + ORDER BY StartedAt DESC
  async list({ room, meetingId, limit = 200 } = {}) {
    return this.rows
      .filter((r) => (!room || r.roomName === room) && (meetingId == null || r.meetingId === Number(meetingId)))
      .sort((a, b) => b.startedAt - a.startedAt).slice(0, limit).map((r) => this._map(r));
  }
  // _currentMeetingId 用: 真 SQL 只取该房间 Status='active' 的最近一场, 取不到则 NULL
  async _getPool() {
    const self = this;
    return { request: () => ({
      input() { return this; },
      async query(sqlText) {
        self.meetingSql = sqlText;
        return { recordset: [{ Id: self.activeMeetingId }] };
      },
    }) };
  }
}

class FakeEgress {
  constructor() { this.n = 0; this.stopped = []; }
  async startRoomCompositeEgress() { this.n += 1; return { egressId: `EG-${this.n}` }; }
  async stopEgress(egressId) { this.stopped.push(egressId); }
}

const store = new FakeStore();
const egress = new FakeEgress();
const svc = new RecordingService({ egress, store, s3: { bucket: "egress" }, log: silence, tablePrefix: "Meet_" });
svc.ensureBucket = async () => {};   // 不打真 MinIO

const ROOM = "room-multi-test";
const start = async () => {
  // 真实链路上两次 start 之间必然隔着 egress 启动耗时; 这里让墙上时钟至少推进 1ms,
  // 否则对象 key 里的 Date.now() 会相同 —— 那是测试的时钟假象, 不是被测代码的缺陷。
  await new Promise((r) => setTimeout(r, 2));
  return svc.start({ room: ROOM, title: "会中自动录音", operator: "host-001", reuseActive: true });
};
/** 模拟 egress_ended webhook: 带这一路真实落盘的时长(秒) */
const ended = (egressId, sec) => svc.handleEgressEvent("egress_ended", {
  egressId, status: 3,
  fileResults: [{ location: `s3://egress/recordings/${egressId}.mp3`, duration: sec * 1e9, size: 1_000_000 }],
});

// 时间线: 0–30s 录第 1 段 -> 主持人关转写 20s -> 50–95s 录第 2 段 -> 立刻再开第 3 段 95–115s
console.log("\n== 第 1 段: 开启语音转文字触发录制 ==");
const s1 = await start();
ok("落第 1 行", s1.id === 1 && s1.status === "recording");
ok("归属到进行中的场次", s1.meetingId === 77);
ok("归属 SQL 只认 active 场次(错归上一场是实测踩过的坑)", /Status\s*=\s*N'active'/.test(store.meetingSql));

const s1b = await start();
ok("转写没关时重复触发不另起一行(幂等复用)", s1b.id === 1 && s1b.reused === true, `id=${s1b.id} reused=${s1b.reused}`);
ok("库里仍只有 1 行", (await store.list({ room: ROOM })).length === 1);

console.log("\n== 关 20 秒再开: 第 2 段 ==");
store.skew = 30_000;                       // 录满 30s 后主持人关掉转写
await svc.stop({ room: ROOM });
store.skew = 50_000;                       // 空了 20s(轴上必须是洞)又打开
const s2 = await start();
ok("前一路已 stopping -> 另起第 2 行", s2.id === 2 && s2.reused === undefined, `id=${s2.id} reused=${s2.reused}`);
ok("两行同属一场会议", s2.meetingId === 77);
ok("两行对象 key 不同(否则新一路会覆盖前一路的文件)",
  new Set((await store.list({ room: ROOM })).map((r) => r.filePath)).size === 2);

await ended("EG-1", 30);
store.skew = 95_000;
await svc.stop({ room: ROOM });

console.log("\n== 收尾后再开第 3 段(前一路已完成, 新起一行) ==");
const s3 = await start();
ok("全终态后再开仍是新行", s3.id === 3, `id=${s3.id}`);
await ended("EG-2", 45);
store.skew = 115_000;
await svc.stop({ room: ROOM });
await ended("EG-3", 20);

console.log("\n== 三段落定后的清单 ==");
const rows = await svc.list({ room: ROOM });
ok("三行都在(一场多行, 互不覆盖)", rows.length === 3, `rows=${rows.length}`);
ok("三行都 completed", rows.every((r) => r.status === "completed"));
ok("各存各的时长(按 StartedAt DESC: 第 3/2/1 段)",
  rows.map((r) => r.durationMs).join() === "20000,45000,30000", rows.map((r) => r.durationMs).join("/"));
ok("按 meetingId 查询命中 3 行(详情页 recordings[] 的来源)",
  (await svc.list({ meetingId: 77 })).length === 3);
ok("全部终态后 findActiveByRoom 不再返回行", await store.findActiveByRoom(ROOM) === null);

console.log("\n== 与前端播放轴对账(同一份数据, 两端理解必须一致) ==");
const axisRows = (await svc.list({ meetingId: 77 }))
  .filter((r) => r.status === "completed" && r.filePath)      // 与 core/api/recording.js isPlayable 同判据
  .map((r) => ({ id: r.id, startedAt: r.startedAt, durationMs: r.durationMs }));
const origin = Math.min(...axisRows.map((r) => r.startedAt));
const axis = buildPlaybackAxis(axisRows, { originMs: origin, totalSec: 115 });
ok("轴上三段 = 后端三行", axis.spans.length === 3);
ok("轴按开始时间正序", axis.spans.map((s) => s.rec.id).join() === "1,2,3");
ok("第 1 段 0→30", near(axis.spans[0].fromSec, 0) && near(axis.spans[0].toSec, 30));
ok("第 2 段 50→95(不贴着第 1 段尾巴画)", near(axis.spans[1].fromSec, 50) && near(axis.spans[1].toSec, 95),
  `${axis.spans[1].fromSec.toFixed(2)}→${axis.spans[1].toSec.toFixed(2)}`);
ok("关转写的 20s 记成第 2 段前的空洞", near(axis.spans[1].gapBeforeSec, 20), `gap=${axis.spans[1].gapBeforeSec.toFixed(2)}`);
ok("累计有声 95s = 30+45+20(不等于墙钟 115s)", near(axis.coveredSec, 95), `covered=${axis.coveredSec.toFixed(2)}`);
ok("整轴 115s 里空 20s", near(axis.totalSec, 115) && near(axis.gapSec, 20), `gap=${axis.gapSec.toFixed(2)}`);
const inSecond = wallOffsetSec(axisRows.find((r) => r.id === 2).startedAt + 10_000, origin);
ok("第 2 段内 10s 的一句话换算到轴上落在第 2 段",
  Math.abs(inSecond - 60) < 1 && axis.spans[1].fromSec <= inSecond && inSecond < axis.spans[1].toSec,
  `sec=${inSecond}`);
ok("空洞正中(第 40 秒)没有任何段覆盖",
  !axis.spans.some((s) => 40 >= s.fromSec && 40 < s.toSec));

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
