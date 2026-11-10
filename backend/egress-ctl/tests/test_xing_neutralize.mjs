// xingNeutralize 纯函数单测：合成 MP3，验证索引定位（含魔数被旧逻辑清零的态）、
// CBR→Info+无TOC 标准形态、VBR→实测 TOC 重建与幂等。本机直跑：cd backend/egress-ctl && node tests/test_xing_neutralize.mjs
import { locateTag, locateTagMagic, rebuildXingToc } from "../src/xingNeutralize.js";

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`FAIL  ${name}`); }
}

// MPEG-2 LayerIII 64kbps 24kHz 单声道：头4B + side info 9B = 13，Xing 恰在 13
// flags=0x07: frames + bytes + toc
const TAG_OFF = 13;
const FRAME_SIZE = 192;
function frameHeader(brIdx = 0x84) {
  const f = Buffer.alloc(FRAME_SIZE, 0);
  f[0] = 0xff; f[1] = 0xf3; f[2] = brIdx; f[3] = 0xc0;
  return f;
}
function putTag(f, magic = "Xing", off = TAG_OFF) {
  f.write(magic, off, "ascii");
  f.writeUInt32BE(0x0007, off + 4);
  f.writeUInt32BE(0xdeadbeef >>> 0, off + 8);  // 故意写错的帧数/字节数
  f.writeUInt32BE(0xdeadbeef >>> 0, off + 12);
  for (let i = 0; i < 100; i++) f[off + 16 + i] = (i * 7) % 256; // 故意写坏的 TOC
  return f;
}

// 1. 标准 Xing：定位
{
  const head = Buffer.concat([putTag(frameHeader()), Buffer.alloc(1024, 0x55)]);
  const loc = locateTag(head);
  check("Xing 定位在 13", loc && loc.magicOff === 13 && loc.magic === "Xing" && !loc.zeroed);
  check("locateTagMagic 别名可用", locateTagMagic(head)?.magicOff === 13);
}
// 2. 魔数被旧逻辑清零 → 仍能凭版本/声道固定偏移定位并标记 zeroed
{
  const head = Buffer.concat([putTag(frameHeader()), Buffer.alloc(1024, 0x55)]);
  head.writeUInt32BE(0, TAG_OFF);
  const loc = locateTag(head);
  check("清零后仍定位到 13 且 zeroed=true", loc && loc.magicOff === 13 && loc.zeroed === true);
}
// 3. CBR "Info" 变体也认
{
  const head = Buffer.concat([putTag(frameHeader(), "Info"), Buffer.alloc(512, 0)]);
  const loc = locateTag(head);
  check("Info 变体命中", loc && loc.magic === "Info" && loc.magicOff === 13);
}
// 4. 无索引裸帧 → null
{
  check("裸帧无索引", locateTag(Buffer.concat([frameHeader(), Buffer.alloc(64)])) === null);
}
// 5. ID3v2 头跳过
{
  const id3 = Buffer.alloc(30, 0);
  id3.write("ID3", 0, "ascii"); id3[3] = 3; id3[9] = 20;
  const junk = Buffer.alloc(37, 0x00);
  const head = Buffer.concat([id3, junk, putTag(frameHeader()), Buffer.alloc(64)]);
  check("ID3 跳过后命中", locateTag(head)?.magicOff === 30 + 37 + TAG_OFF);
}
// 6. flags 位组合的合法性：frames 位是硬要求；TOC 位可有可无（CBR 修复态=Info+0x3）
{
  const f1 = putTag(frameHeader());
  f1.writeUInt32BE(0x0001, TAG_OFF + 4); // 只有 frames
  const loc1 = locateTag(Buffer.concat([f1, Buffer.alloc(64)]));
  check("flags 只有 frames 位 → 合法且 hasToc=false", loc1 && loc1.hasToc === false);
  const f2 = putTag(frameHeader());
  f2.writeUInt32BE(0x0006, TAG_OFF + 4); // bytes+toc 但无 frames
  check("flags 缺 frames 位 → null", locateTag(Buffer.concat([f2, Buffer.alloc(64)])) === null);
}
// 7. 全零不炸
{
  check("全零不炸", locateTag(Buffer.alloc(4096)) === null);
}

// ---- 重建：构造 N 帧完整 CBR 文件，首帧带坏/清零索引 ----
function buildFile(nFrames, { zeroMagic = false, stereo = false } = {}) {
  const parts = [];
  for (let i = 0; i < nFrames; i++) {
    const f = Buffer.alloc(FRAME_SIZE, 0);
    f[0] = 0xff; f[1] = 0xf3; f[2] = 0x84;
    f[3] = stereo ? 0x00 : 0xc0; // 00=stereo, c0=mono
    parts.push(f);
  }
  putTag(parts[0], "Xing", stereo ? 21 : TAG_OFF);
  if (zeroMagic) parts[0].writeUInt32BE(0, stereo ? 21 : TAG_OFF);
  return Buffer.concat(parts);
}

// 8. CBR 重建：写标准 Info 形态（帧数/字节数正确、flags=3、TOC 清零）
{
  const buf = buildFile(10, { zeroMagic: true });
  const tag = locateTag(buf);
  check("清零态文件被定位", tag && tag.zeroed);
  const r = rebuildXingToc(buf, tag);
  check("mode=cbr", r.mode === "cbr");
  check("帧数写为 10", r.frames === 10, `frames=${r.frames}`);
  check("数据字节写为 1920", r.dataSize === 1920);
  check("魔数写为 Info", buf.slice(TAG_OFF, TAG_OFF + 4).toString("ascii") === "Info");
  check("flags=0x3（无 TOC 位）", buf.readUInt32BE(TAG_OFF + 4) === 3);
  check("帧数字段=10", buf.readUInt32BE(TAG_OFF + 8) === 10);
  check("字节数字段=1920", buf.readUInt32BE(TAG_OFF + 12) === 1920);
  const toc = Array.from(buf.slice(TAG_OFF + 16, TAG_OFF + 116));
  check("TOC 区清零", toc.every((v) => v === 0));
  // 定位与修复后帧内容不变：帧序列仍可走查（首帧 192B，第 2 帧应从 192 起且是合法帧头）
  let off = FRAME_SIZE, ok = true;
  for (let i = 1; i < 10 && ok; i++, off += FRAME_SIZE) {
    if (buf[off] !== 0xff || buf[off + 1] !== 0xf3) ok = false;
  }
  check("音频帧未被破坏", ok);
}
// 9. 幂等：修复后再定位/再重建 changed=false
{
  const buf = buildFile(10);
  const r1 = rebuildXingToc(buf, locateTag(buf));
  check("首次 changed=true", r1.changed === true);
  const tag2 = locateTag(buf);
  check("修复态可被定位且 hasToc=false", tag2 && tag2.hasToc === false);
  const r2 = rebuildXingToc(buf, tag2);
  check("二次 changed=false（幂等）", r2.changed === false);
}
// 10. 立体声 sideInfo=17 → 块在 4+17=21（与实测 egress 立体声文件 magic@21 同构）
{
  const buf = buildFile(10, { stereo: true });
  const tag = locateTag(buf);
  check("立体声块定位在 21", tag && tag.magicOff === 21, `off=${tag?.magicOff}`);
  const r = rebuildXingToc(buf, tag);
  check("立体声重建帧数=10", r.frames === 10);
  check("立体声同样走 CBR 形态", r.mode === "cbr" && buf.readUInt32BE(21 + 4) === 3);
}
// 11. VBR：前半 64kbps 后半 128kbps 的分段码率流 → 保留 TOC 路线，按帧走查重建
{
  const half = 100;
  const parts = [];
  for (let i = 0; i < half * 2; i++) {
    const size = i < half ? 192 : 384; // 64k / 128k
    const brIdx = i < half ? 0x84 : 0xc4; // MPEG2 L3: 64k=idx8, 128k=idx12
    const f = Buffer.alloc(size, 0);
    f[0] = 0xff; f[1] = 0xf3; f[2] = brIdx; f[3] = 0xc0;
    parts.push(f);
  }
  const head0 = parts[0];
  head0.write("Xing", TAG_OFF, "ascii");
  head0.writeUInt32BE(0x0007, TAG_OFF + 4);
  head0.writeUInt32BE(1, TAG_OFF + 8);
  head0.writeUInt32BE(1, TAG_OFF + 12);
  head0.writeUInt32BE(0, TAG_OFF + 16); // TOC 清零（坏）
  const buf = Buffer.concat(parts);
  const r = rebuildXingToc(buf, locateTag(buf));
  check("VBR 走 TOC 路线", r.mode === "vbr");
  check("VBR 帧数=200", r.frames === 200);
  const toc = Array.from(buf.slice(TAG_OFF + 16, TAG_OFF + 116));
  const mono = toc.every((v, i) => i === 0 || v >= toc[i - 1]);
  check("VBR TOC 单调不减", mono);
  check("VBR TOC 末项≥250", toc[99] >= 250, `toc99=${toc[99]}`);
  // 抽查 30%/70% 两个刻度: TOC 指向的字节应与帧走查实测偏移一致（±1 刻度 = ±dataSize/256）
  const dataSize = 100 * 192 + 100 * 384;
  const trueByteAt = (f) => {
    const idx = Math.floor(f * 200);
    return idx < half ? idx * 192 : 19200 + (idx - half) * 384;
  };
  let tocAccurate = true;
  for (const f of [0.3, 0.7]) {
    const iStep = Math.floor(f * 100);
    const interp = (toc[iStep] + (toc[iStep + 1] - toc[iStep]) * (f * 100 - iStep)) / 256;
    if (Math.abs(interp * dataSize - trueByteAt(f)) > dataSize / 256) tocAccurate = false;
  }
  check("VBR TOC 与实测帧偏移一致", tocAccurate);
  const r2 = rebuildXingToc(buf, locateTag(buf));
  check("VBR 幂等", r2.changed === false);
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
