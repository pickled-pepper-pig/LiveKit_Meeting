// 采集图"是否真的在产出"的自救阶梯(ensureLive / captureCtxState / lastLevelAt)
//
// 复现的本机症状: 入会前明明选了「麦克风开启」, 进房后却一路没声音, 直到用户自己去
// 点一下麦克风按钮才好 —— 因为那次点击顺带充当了浏览器要的用户手势。
// 根因是自动播放策略把新建的 AudioContext 压在 suspended: worklet 的 process() 根本不跑,
// 一条 PCM 都不发, 而状态位/日志看着一切正常。
//
// 本测试用可控的假 AudioContext 驱动 ensureLive() 的四级决策, 全程不碰真浏览器:
//   1. 图健康(ctx=running) -> 原样返回, 一次都不重建
//   2. ctx=suspended 且 resume 不成立(还没手势) -> 整套重建, 且旧 ctx 被 close
//   3. ctx=suspended 但 resume 能成(手势来了) -> 原地 resume, **不**再重建
//   4. ctx=closed(被系统打死) -> 重建
//   5. 从未起图(_running=false) -> 按 level-only 起图, 不建 WS、不推流
//   6. lastLevelAt: 收到 level 回调才推进; stop() 归零(否则上层会把死图读成活图)
//
// 用法: node tests/test_linka_capture_live.mjs   (frontend/ 下)

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? " — " + extra : ""}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
};
setTimeout(() => { console.log("WATCHDOG timeout"); process.exit(2); }, 20000);

// ---- 浏览器桩 ----
// resumeWorks 模拟"这一刻浏览器认不认这次 resume": false = 还没有用户手势(自动播放策略拦着),
// true = 手势已发生。这正是同一台机器"点一下就好"的全部差别。
let resumeWorks = false;
let built = 0;
const allCtxs = [];
globalThis.AudioContext = class FakeAudioContext {
  constructor() {
    built++;
    this.sampleRate = 48000;
    this.state = "suspended"; // 新建即被压在 suspended: 复现根因
    this.audioWorklet = { addModule: async () => {} };
    this.resumed = 0;
    this.closed = false;
    allCtxs.push(this);
  }
  async resume() {
    this.resumed++;
    if (resumeWorks) this.state = "running";
  }
  async close() { this.closed = true; this.state = "closed"; }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
};
globalThis.AudioWorkletNode = class FakeWorkletNode {
  constructor() { this.port = { postMessage() {}, onmessage: null }; }
  disconnect() {}
};
globalThis.MediaStream = class FakeMediaStream { constructor(tracks) { this.tracks = tracks; } };
if (!globalThis.location) globalThis.location = { protocol: "http:", host: "localhost", search: "" };

const trackStub = {
  kind: "audio",
  label: "fake-mic",
  addEventListener() {},
  removeEventListener() {},
  getSettings() { return { echoCancellation: true }; },
  stop() {},
};

const { AudioCaptureLinkA } = await import("../src/core/audio/audioCaptureLinkA.js");
const mkLink = () =>
  new AudioCaptureLinkA(trackStub, { room: "r1", participant: "P1", gatewayWsUrl: "ws://invalid" });

/** 喂一条 worklet 上报的电平帧(真机上约 10Hz 一条, 与有没有人说话无关) */
const feedLevel = (link) => link._node?.port.onmessage?.({ data: { type: "level", rms: 0.012, zeroWindows: 0 } });

try {
  // 1. 健康图: ensureLive 不该动它
  resumeWorks = true;
  const l1 = mkLink();
  await l1.startCapture();
  ok("起图后 ctx 处于 running", l1.captureCtxState === "running", `ctx=${l1.captureCtxState}`);
  const builtAfterStart = built;
  await l1.ensureLive();
  ok("图健康时 ensureLive 不重建", built === builtAfterStart && l1.captureCtxState === "running", `built=${built}`);

  // 2. suspended + 没有手势(resume 无效) -> 整套重建
  resumeWorks = false;
  l1._ctx.state = "suspended";
  const ctxBefore = l1._ctx;
  await l1.ensureLive();
  ok("resume 不成立时整套重建", built === builtAfterStart + 1 && l1._ctx !== ctxBefore, `built=${built}`);
  ok("重建时旧 ctx 被 close(不泄漏实例)", ctxBefore.closed === true);

  // 3. suspended + 手势到位(resume 成立) -> 原地 resume, 不必重建
  resumeWorks = true;
  const builtBeforeResume = built;
  l1._ctx.state = "suspended";
  await l1.ensureLive();
  ok("能 resume 时原地拉起且不重建", l1.captureCtxState === "running" && built === builtBeforeResume, `built=${built}`);

  // 4. 图被系统打死(closed) -> 重建
  const builtBeforeDead = built;
  const deadCtx = l1._ctx;
  deadCtx.closed = true;
  deadCtx.state = "closed";
  await l1.ensureLive();
  ok("ctx 死透时重建", built === builtBeforeDead + 1 && l1.captureCtxState === "running", `built=${built}`);

  // 5. 从未起图 -> ensureLive 按 level-only 起图, 且绝不碰 WS/推流
  const l2 = mkLink();
  const builtBeforeCold = built;
  await l2.ensureLive();
  ok(
    "未起图时 ensureLive 会起图且不推流",
    built === builtBeforeCold + 1 && l2.isRunning === true && l2.isTranscribing === false && l2._ws === null,
    `running=${l2.isRunning} transcribing=${l2.isTranscribing}`
  );

  // 6. lastLevelAt 只在收到电平回调时推进; stop() 归零
  ok("刚起图时从未收到电平", l2.lastLevelAt === 0);
  await new Promise((r) => setTimeout(r, 5));
  feedLevel(l2);
  ok("收到电平回调后 lastLevelAt 推进", l2.lastLevelAt > 0, String(l2.lastLevelAt));
  const seen = l2.lastLevelAt;
  l2.stop();
  ok("stop() 后 lastLevelAt 归零", l2.lastLevelAt === 0 && seen > 0, `before=${seen}`);

  console.log(`\n结果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
} catch (e) {
  console.error("测试异常:", e);
  process.exit(2);
}
