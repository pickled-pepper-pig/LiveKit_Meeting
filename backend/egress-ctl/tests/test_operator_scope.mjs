// 录音归属(operator)边界 —— 列表过滤 + 批量删除校验
//
// 为什么单独一个测试文件: 这两条链路此前**测试零命中**(全仓 tests/ 里 grep operator
// 找不到任何断言), 所以留下两个"改了没人知道"的回归:
//   1. GET /api/recordings 的处理器漏读 ?operator=, 下游 store 的 SQL 过滤能力完整但
//      没人传 -> 列表把同房间**他人**录音的元数据(发起时间/时长/发起人/对象 key)一并
//      下发。前端两处客户端二次过滤把这个泄漏在界面上完全掩盖了。
//   2. POST /api/recordings/bulk-delete 全程无归属校验(token-service 不注入身份、
//      egress-ctl 不校验), 任何人给个 id 就能删别人的录音 + MinIO 文件。
//
// 与 test_recording_delete.mjs 的分工: 那个跑真实 LiveKit + MinIO + SQL Server 的端到端
// 删除链路; 本文件刻意**不依赖任何外部服务**(store/S3 全部用内存 stub), 因此能进 CI,
// 也能精确断言"过滤条件到底有没有传下去"这类端到端测不出来的细节。
//
// 用法: node tests/test_operator_scope.mjs

import path from "node:path";
import { fileURLToPath } from "node:url";
import { RecordingService } from "../src/recordingService.js";

const here = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};

/** 可控的内存 store: 记录每次 list/getById/deleteById 的入参, 便于断言"有没有真的传下去" */
function fakeStore(rows = []) {
  const calls = { list: [], getById: [], deleteById: [] };
  const byId = new Map(rows.map((r) => [r.id, { ...r }]));
  return {
    calls,
    async list(opts = {}) {
      calls.list.push(opts);
      // 与 RecordingStore.list 同语义: operator 非空时只返回"本人 + 无归属旧行"
      return [...byId.values()]
        .filter((r) => !opts.operator || r.operator === null || r.operator === opts.operator)
        .map((r) => ({ ...r }));
    },
    async getById(id) {
      calls.getById.push(id);
      const r = byId.get(Number(id));
      return r ? { ...r } : null;
    },
    async deleteById(id) {
      calls.deleteById.push(Number(id));
      return byId.delete(Number(id));
    },
  };
}

/** S3 stub: 记录被删的 key, 不碰网络 */
function fakeS3() {
  const deleted = [];
  return {
    deleted,
    async send(cmd) {
      deleted.push(cmd?.input?.Key);
      return {};
    },
  };
}

const mkService = (rows) => {
  const store = fakeStore(rows);
  const s3 = fakeS3();
  const svc = new RecordingService({
    egress: { stopEgress: async () => {}, listEgress: async () => ({ items: [] }) },
    store,
    s3: { endpoint: "http://localhost:1", bucket: "egress" },
    log: () => {},
  });
  svc.s3 = s3; // 覆盖真实 S3Client, 避免测试打到 MinIO
  return { svc, store, s3 };
};

const ROWS = () => [
  { id: 1, roomName: "r1", meetingId: 10, egressId: "EG_1", status: "completed", filePath: "k/1.mp3", operator: "Alice" },
  { id: 2, roomName: "r1", meetingId: 10, egressId: "EG_2", status: "completed", filePath: "k/2.mp3", operator: "Bob" },
  { id: 3, roomName: "r1", meetingId: null, egressId: "EG_3", status: "completed", filePath: "k/3.mp3", operator: null },
  { id: 4, roomName: "r1", meetingId: 10, egressId: "EG_4", status: "recording", filePath: null, operator: "Alice" },
];

// ---------------------------------------------------------------- list 过滤
{
  console.log("\n[1] list 把 operator 透传给 store(SQL 侧过滤, 而非转发后再筛)");
  const { svc, store } = mkService(ROWS());

  await svc.list({ room: "r1", operator: "Alice" });
  ok("list 透传 operator 给 store", store.calls.list[0]?.operator === "Alice", JSON.stringify(store.calls.list[0]));

  const mine = await svc.list({ room: "r1", operator: "Alice" });
  ok("他人录音不下发", mine.every((r) => r.operator !== "Bob"), mine.map((r) => r.operator).join(","));
  ok("本人录音可见", mine.some((r) => r.id === 1));
  ok("无归属旧行仍可见(不能凭空隐藏老录音)", mine.some((r) => r.id === 3));

  const all = await svc.list({ room: "r1" });
  ok("operator 为空 = 不过滤(历史页/系统路径)", all.length === 4, `n=${all.length}`);
}

// ------------------------------------------------------- removeMany 归属校验
{
  console.log("\n[2] bulk-delete 逐条归属校验");
  const { svc, store, s3 } = mkService(ROWS());

  const r = await svc.removeMany([1, 2, 3, 4], "Alice");
  ok("本人录音删掉", store.calls.deleteById.includes(1), JSON.stringify(r));
  ok("他人录音进 denied 而非被删", r.denied.length === 1 && r.denied[0] === 2 && !store.calls.deleteById.includes(2));
  ok("他人的 MinIO 对象未被删", !s3.deleted.includes("k/2.mp3"), s3.deleted.join(","));
  ok("无归属旧行放行(否则老录音永久无人能动)", store.calls.deleteById.includes(3));
  ok("进行中录音 skipped(交由结束会议收尾)", r.skipped.includes(4) && !store.calls.deleteById.includes(4));
  ok("deleted 计数=本人+无归属", r.deleted === 2, JSON.stringify(r));

  // 不带 operator = 历史页无令牌 / 结束会议系统路径: 与单条删除同口径放行
  const { svc: svc2, store: store2 } = mkService(ROWS());
  const r2 = await svc2.removeMany([1, 2]);
  ok("operator 为空时不做归属拦截", r2.deleted === 2, JSON.stringify(r2));
  ok("返回结构含 denied(前端据此如实提示)", Array.isArray(r2.denied));

  // 全部越权 -> 一条都不能删
  const { svc: svc3, store: store3, s3: s33 } = mkService(ROWS());
  const r3 = await svc3.removeMany([2], "Mallory");
  ok("纯越权批量删除零删除", r3.deleted === 0 && r3.denied.length === 1 && store3.calls.deleteById.length === 0);
  ok("越权条目的 MinIO 对象未被删", s33.deleted.length === 0);

  // 入参清洗与非存在 id
  const { svc: svc4, store: store4 } = mkService(ROWS());
  const r4 = await svc4.removeMany([999, -1, 0, NaN, "x"], "Alice");
  ok("非存在 id 进 skipped", r4.skipped.length === 1 && r4.skipped[0] === 999, JSON.stringify(r4));
  ok("非法 id 被过滤(不进 getById)", store4.calls.getById.length === 1, JSON.stringify(store4.calls.getById));
  ok("清洗后无任何删除与失败", r4.deleted === 0 && r4.failed.length === 0);
}

// ---------------------------------------- HTTP 层: ?operator= / body.operator 真的被读
{
  console.log("\n[3] HTTP 路由层确实把 operator 交下去(回归护栏)");
  // 直接对 index.mjs 的处理器行为做断言代价太大(要起整个进程 + LiveKit + MinIO),
  // 这里用**源码契约**兜底: 这两处各漏过一次(列表漏读 query / 批量漏读 body), 而漏的
  // 症状是"权限静默失效", 端到端跑通也看不出来。改坏时这里立刻红。
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(path.join(here, "..", "src", "index.mjs"), "utf8");

  const listBlock = src.slice(
    src.indexOf('url.pathname === "/api/recordings"'),
    src.indexOf('url.pathname === "/api/recordings"') + 900
  );
  ok("GET /api/recordings 读取 ?operator", /searchParams\.get\("operator"\)/.test(listBlock));
  ok("GET /api/recordings 把 operator 传给 list()", /list\(\{[^}]*operator/.test(listBlock));

  const bulkBlock = src.slice(
    src.indexOf('"/api/recordings/bulk-delete"'),
    src.indexOf('"/api/recordings/bulk-delete"') + 700
  );
  ok("bulk-delete 从 body 解出 operator", /const\s*\{[^}]*operator[^}]*\}\s*=\s*await readJsonBody/.test(bulkBlock));
  ok("bulk-delete 把 operator 传给 removeMany", /removeMany\(\s*ids\s*,\s*operator/.test(bulkBlock));

  // token-service 侧: 批量删除必须注入验签身份(而不是原样转发前端请求体)
  const tsPath = path.join(here, "..", "..", "token-service", "src", "index.js");
  const ts = readFileSync(tsPath, "utf8");
  ok("token-service 为 bulk-delete 注入 operator", /isBulk[\s\S]{0,600}?forwardBody\s*=\s*bulkActor\s*\?\s*\{\s*\.\.\.rest\s*,\s*operator:/m.test(ts));
  ok("token-service 丢弃客户端自报 operator", /const\s*\{\s*operator:\s*_op,\s*caller:\s*_c,\s*\.\.\.rest\s*\}\s*=\s*payload/.test(ts));
  ok("bulk-delete 有审计留痕", /recording\.bulk_delete/.test(ts));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
