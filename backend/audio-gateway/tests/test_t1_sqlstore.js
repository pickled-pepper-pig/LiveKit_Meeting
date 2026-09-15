// Track 1 - 转写持久化验证: 直接验证 SqlServerTranscriptStore 真正落库到 SQL Server
//
// 用法:
//   node test_t1_sqlstore.js            # 默认连 localhost:18433 sa/YourStrong@Passw0rd livikit
//   DB_HOST=... DB_PORT=... DB_USER=... DB_PASSWORD=... node test_t1_sqlstore.js
//
// 验证点:
//   1) 自动建库建表(幂等)
//   2) appendSegment / markParticipant* / endMeeting / getMeeting / getSegments / listMeetings / stats
//   3) 关键: 用"第二个全新 store 实例"再次查询, 数据仍可见 => 证明真正落库(非内存)
import { SqlServerTranscriptStore } from "../src/persistence/sqlServerStore.js";

const cfg = {
  host: process.env.DB_HOST ?? "localhost",
  port: Number(process.env.DB_PORT ?? 18433),
  user: process.env.DB_USER ?? "sa",
  password: process.env.DB_PASSWORD ?? "YourStrong@Passw0rd",
  database: process.env.DB_NAME ?? "Framework_Silan",
  tablePrefix: process.env.DB_TABLE_PREFIX ?? "",
  encrypt: (process.env.DB_ENCRYPT ?? "false") === "true",
  trustServerCertificate: true,
};

const ROOM = `room-t1-sql-${Date.now()}`;
let passed = 0;
let failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) { passed++; console.log(`[PASS] ${name}${extra ? "  " + extra : ""}`); }
  else { failed++; console.log(`[FAIL] ${name}${extra ? "  " + extra : ""}`); }
};

const storeA = new SqlServerTranscriptStore(cfg);
const storeB = new SqlServerTranscriptStore(cfg); // 独立实例, 验证跨实例持久化

// 模拟 gateway broadcastTranscript 传进来的 final seg 形状(含 P1-C 声纹字段)
const seg1 = {
  room: ROOM, link: "A", participant: "Alice", participantName: "Alice",
  kind: "final", text: "大家好，我们开始今天的会议。",
  startMs: 100, endMs: 3200, asrModel: "funasr-paraformer-zh-streaming", latencyMs: 450,
  engineSessionId: "ses_1",
  spkSim: { self: 0.81, other: 0.31, otherName: "Far" },
};
const seg2 = {
  room: ROOM, link: "A", participant: "Alice", participantName: "Far", speakerOverride: true,
  kind: "final", text: "这条是声纹校正覆盖到 Far 的转写。",
  startMs: 4000, endMs: 7500, asrModel: "funasr-paraformer-zh-streaming", latencyMs: 520,
  engineSessionId: "ses_2",
  spkSim: { self: 0.42, other: 0.78, otherName: "Far" },
};

async function main() {
  // 1. 参会者加入(自动建库建表)
  await storeA.markParticipantJoined(ROOM, "Alice", "Alice");
  const st0 = await storeA.stats();
  check("stats 初始可用(store=mssql)", st0.store === "mssql" && st0.meetings >= 0, JSON.stringify(st0));

  // 2. 落两条 final
  const row1 = await storeA.appendSegment(seg1);
  const row2 = await storeA.appendSegment(seg2);
  check("appendSegment #1 返回自增 id", Number(row1.id) > 0, `id=${row1.id}`);
  check("appendSegment #2 返回自增 id(递增)", Number(row2.id) > Number(row1.id), `id=${row2.id}`);

  // 3. 查询
  const meeting = await storeA.getMeeting(ROOM);
  check("getMeeting 状态 active", meeting?.roomName === ROOM && meeting?.status === "active", `participants=${meeting?.participantCount}`);
  const segs = await storeA.getSegments(ROOM);
  check("getSegments 返回 2 条", segs.length === 2, `count=${segs.length}`);
  check("seg1 归属/文本正确", segs[0]?.speaker === "Alice" && segs[0]?.text === seg1.text);
  check("seg2 声纹覆盖标记", segs[1]?.speaker === "Far" && segs[1]?.speakerOverridden === true, `spkSimOther=${segs[1]?.spkSimOther}`);

  // 4. limit 查询
  const segs1 = await storeA.getSegments(ROOM, { limit: 1 });
  check("getSegments limit=1", segs1.length === 1, `count=${segs1.length}`);

  // 4.5 按发言人过滤取区间(/qa-context 与问答压缩兜底共用同一口径):
  //     Speaker / Participant / SpeakerLabel 三条件之一命中即算此人。
  //     seg2 是"采集端 Alice、声纹覆盖归属到 Far" —— 恰好同时验证两个口径列。
  const mid = Number(meeting.id ?? meeting.meetingId);
  const allOfAlice = await storeA.listSegmentsAfter(mid, 0, 100, "Alice");
  const allOfFar = await storeA.listSegmentsAfter(mid, 0, 100, "Far");
  const allOfNone = await storeA.listSegmentsAfter(mid, 0, 100, "Nobody-xyz");
  const cntFar = await storeA.countSegmentsAfter(mid, 0, "Far");
  check("listSegmentsAfter speaker=Alice 命中 2(含 Participant 匹配)", allOfAlice.length === 2, `count=${allOfAlice.length}`);
  check("listSegmentsAfter speaker=Far 命中 1(Speaker 覆盖列)", allOfFar.length === 1 && allOfFar[0].speaker === "Far", `count=${allOfFar.length}`);
  check("listSegmentsAfter 无匹配返回空", allOfNone.length === 0);
  check("countSegmentsAfter speaker=Far == 1", cntFar === 1, `cnt=${cntFar}`);

  // 5. 参会者离开 + 会议结束
  await storeA.markParticipantLeft(ROOM, "Alice");
  await storeA.endMeeting(ROOM);
  const meetingEnded = await storeA.getMeeting(ROOM);
  check("endMeeting 后状态 ended", meetingEnded?.status === "ended" && meetingEnded?.endedAt != null);

  // 6. 关键: 全新实例 storeB 重新连库, 数据仍在 => 真正落库
  const segsB = await storeB.getSegments(ROOM);
  const meetingB = await storeB.getMeeting(ROOM);
  const meetingsB = await storeB.listMeetings();
  const stB = await storeB.stats();
  check("【持久化】storeB(新实例)仍能查到 2 条转写", segsB.length === 2, `count=${segsB.length}`);
  check("【持久化】storeB 会议状态 ended", meetingB?.status === "ended");
  const my = meetingsB.find((x) => x.roomName === ROOM);
  check("【持久化】listMeetings 含本会议 segmentCount=2", my?.segmentCount === 2, `segmentCount=${my?.segmentCount}`);
  check("【持久化】stats 段总数>=2", stB.segments >= 2, JSON.stringify(stB));

  console.log(`\nRESULT: passed=${passed} failed=${failed} room=${ROOM}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("[fatal]", e); process.exit(2); });
