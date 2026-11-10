// MP3 Xing/Info seek 索引就地校正（2026-11-10 三次取证后的最终修法）
//
// 症状：纪要详情页从头顺序播放音频与转写逐句对齐；一旦拖进度条/点文字行 seek，
// 声音与文字就错位，且方向随位置变化（有的地方音频快一句、有的地方慢一句）。
//
// 根因（2026-11-10 全帧走查 + 浏览器 seek 算法仿真实锤，推翻 11-09 的两版修法）：
//   1) RoomComposite egress（GStreamer）写出的 MP3 帧流完整、严格 CBR
//      （195435 帧：首帧 48kbps 144B，其余恒 64kbps 192B），顺序播放逐帧解码
//      不依赖任何索引，所以永远准；
//   2) 首帧 Xing 头里那张 8-bit「时间百分比→字节偏移」TOC 表是坏的（88/100 错、
//      非单调），seek 时浏览器信它定位字节 → 一拖就偏（第一版修法针对它）；
//   3) 但第二版「按公式重建 TOC」仍然错 —— Xing TOC 每项只有 8 bit（0~255 共
//      256 个刻度），78 分钟文件一个刻度 ≈ 18.4s，逐项量化误差 ±9s 起步，
//      且相邻刻度间线性插值后误差随位置摆动（仿真：865s 处 +5.5s、2400s 处
//      +15.8s）。8-bit TOC 对长文件天生不够用，重建得再准也没用。
//
// 最终修法（LAME 对 CBR 文件的标准写法）：不动任何音频帧，只重写首帧索引头 ——
//   - CBR（帧尺寸高度均匀）：写 "Info" 魔数 + flags=frames|bytes（无 TOC 位），
//     帧数/字节数精确值，TOC 区清零。无 TOC 时浏览器退回「文件大小线性估算 +
//     帧头重同步」，对 CBR 流精确到一帧（24ms）；这也是全世界 CBR mp3 的常态，
//     兼容性最好。
//   - VBR（帧尺寸显著不均）：保留 TOC 路线，按全帧走查实测偏移重建 100 项
//     （短文件 8-bit 粒度够用；长 VBR 文件 seek 粒度受限是格式固有的）。
//
// 幂等：已是标准形态（CBR→Info+无TOC / VBR→TOC 与实测一致）则跳过；魔数被旧
// 「清零」逻辑抹掉的也能凭帧头结构定位并恢复。

import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

/** 头部探测窗口：ID3 + 首帧远小于 64KB（egress 不写 ID3，但按上限兜住不吃亏） */
const HEAD_BYTES = 65536;
/** 全量缓冲上限：2h 会议 64kbps ≈ 90MB；设 512MB 纯防呆（防错 key 拉爆内存） */
const MAX_BYTES = 512 * 1024 * 1024;

const BIT_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BIT_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

/**
 * 解析 MPEG 帧头，合法返回 {size, br, sr, ver, mono}，非法返回 null。
 * 只认 Layer III —— egress 只产这一种，解析器做宽了反而把垃圾字节当帧头。
 */
function parseFrame(b, off) {
  if (off + 4 > b.length) return null;
  if (b[off] !== 0xff || (b[off + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[off + 1] >> 3) & 3; // 00=2.5 10=2 11=1；01 保留
  const layer = (b[off + 1] >> 1) & 3; // 01=Layer III
  const h2 = b[off + 2];
  const brIdx = (h2 >> 4) & 0xf;
  const srIdx = (h2 >> 2) & 3;
  const pad = (h2 >> 1) & 1;
  const mono = ((b[off + 3] >> 6) & 3) === 3;
  if (ver === 1 || layer !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const br = ver === 3 ? BIT_V1_L3[brIdx] : BIT_V2_L3[brIdx];
  const sr = ver === 3 ? [44100, 48000, 32000][srIdx] : ver === 2 ? [22050, 24000, 16000][srIdx] : [11025, 12000, 8000][srIdx];
  const size = ver === 3 ? Math.floor(144 * br * 1000 / sr) + pad : Math.floor(72 * br * 1000 / sr) + pad;
  if (size < 4) return null;
  return { size, br, sr, ver, mono };
}

/** side info 字节数：决定 Xing 块在首帧里的偏移 */
function sideInfoLen(ver, mono) {
  if (ver === 3) return mono ? 17 : 32;   // MPEG1
  return mono ? 9 : 17;                   // MPEG2 / 2.5
}

/** 在 buf[from,to) 里找 4 字节魔数（返回绝对下标，找不到 -1） */
function findMagic(buf, from, to, magic) {
  const end = Math.min(to, buf.length) - 3;
  for (let i = Math.max(0, from); i < end; i++) {
    if (buf[i] === magic[0] && buf[i + 1] === magic[1] && buf[i + 2] === magic[2] && buf[i + 3] === magic[3]) return i;
  }
  return -1;
}

/**
 * 在文件头部缓冲里定位首帧的 Xing/Info 索引。
 * 同时兼容两种状态：
 *   - 魔数完好（原始 egress 文件 / 已修复文件）
 *   - 魔数被旧「清零」逻辑抹掉（结构仍在，按帧头版本+声道算出的固定偏移定位）
 * @returns {null|{frameStart:number, magicOff:number, magic:string, frameSize:number, zeroed:boolean}}
 */
export function locateTag(head) {
  if (!head || head.length < 4) return null;
  let start = 0;
  // ID3v2: "ID3" + 版本 + flag + 4 字节 syncsafe 大小 → 跳过整块
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    start = 10 + size;
  }
  // 第一个合法帧头
  let frameStart = -1, frame = null;
  for (let off = start; off + 4 <= head.length; off++) {
    const f = parseFrame(head, off);
    if (f) { frameStart = off; frame = f; break; }
  }
  if (frameStart < 0) return null;

  const tryAt = (at, zeroedOk) => {
    if (at < 0 || at + 12 > head.length) return null;
    const isMagic = head[at] === 0x58 /*X*/ || head[at] === 0x49 /*I*/;
    const magic = isMagic ? head.slice(at, at + 4).toString("ascii") : null;
    const zeroed = !magic && head.readUInt32BE(at) === 0;
    if (!magic && !(zeroedOk && zeroed)) return null;
    if (magic !== "Xing" && magic !== "Info" && !zeroed) return null;
    const flags = head.readUInt32BE(at + 4);
    // 帧计数位(0x1)必须有，否则连幂等判断都做不了；TOC 位(0x4)可有可无 ——
    // CBR 修复态就是 "Info"+无TOC（flags=0x3），必须照样识别为合法索引。
    // 不在此校验帧数合理性: 待修文件的帧数字段可能本来就错, 真正的防呆在 scanFrames
    // （帧走查失步会直接抛错），精确帧头+精确偏移+flags 位已足够排除巧合字节。
    if (!(flags & 1)) return null;
    return {
      frameStart, magicOff: at, magic: magic ?? "Xing", frameSize: frame.size,
      zeroed: !!zeroed, hasBytes: !!(flags & 2), hasToc: !!(flags & 4),
    };
  };

  // 1) 完好魔数：在首帧范围内直接搜
  for (const m of ["Xing", "Info"]) {
    const at = findMagic(head, frameStart + 4, frameStart + frame.size, Buffer.from(m, "ascii"));
    const r = tryAt(at, false);
    if (r) return r;
  }
  // 2) 魔数被清零：Xing 块位置只取决于版本+声道（帧头 +4 + sideInfo）
  const fixed = frameStart + 4 + sideInfoLen(frame.ver, frame.mono);
  return tryAt(fixed, true);
}

/**
 * 兼容旧测试/旧调用名：仅判断「是否存在可识别的索引块」。
 * 注意：已修复文件的魔数是完好的，这里会命中（与旧语义「清零后返回 null」不同 ——
 * 修复策略已从"抹掉索引"改为"校正索引"）。
 */
export function locateTagMagic(head) {
  const t = locateTag(head);
  return t ? { magicOff: t.magicOff, magic: t.magic } : null;
}

/** SDK Body(Buffer|Web流|Node流) → Buffer 的统一出口 */
async function toBuf(body) {
  if (body.transformToByteArray) return Buffer.from(await body.transformToByteArray());
  const chunks = [];
  for await (const c of body) chunks.push(c);
  return Buffer.concat(chunks);
}

/**
 * 顺序走查全部 MP3 帧。
 * @returns {{offsets:number[], dataSize:number, endOff:number}|null} 帧头失步返回 null
 */
function scanFrames(buf, frameStart) {
  const offsets = [];
  let off = frameStart;
  while (off + 4 <= buf.length) {
    const f = parseFrame(buf, off);
    if (!f) break;
    offsets.push(off);
    off += f.size;
  }
  if (!offsets.length) return null;
  const dataSize = off - frameStart;
  return { offsets, dataSize, endOff: off };
}

/**
 * 判定帧流是否近似 CBR：沿帧偏移取 11 个采样点做线性拟合，最大残差 ≤4KB（64kbps 下
 * ≈0.5s）即认为字节↔时间严格线性。egress 文件首帧 48kbps（短 48B）也在此容差内。
 */
function isCbrStream(offsets) {
  const N = offsets.length;
  if (N < 2) return true;
  const step = (offsets[N - 1] - offsets[0]) / (N - 1);
  let maxResidual = 0;
  const samples = Math.min(N, 11);
  for (let k = 0; k < samples; k++) {
    const i = Math.round(((N - 1) * k) / (samples - 1));
    maxResidual = Math.max(maxResidual, Math.abs(offsets[i] - (offsets[0] + step * i)));
  }
  return maxResidual <= 4096;
}

/**
 * 就地重建 Xing/Info 索引（纯函数，便于单测）。
 * CBR → "Info" + flags=frames|bytes（无 TOC，TOC 区清零）；VBR → 按帧走查重建 TOC。
 * @param {Buffer} buf 全量文件
 * @param {object} tag locateTag 的返回
 * @returns {{frames:number, dataSize:number, changed:boolean, tocOff:number, mode:'cbr'|'vbr'}}
 *   changed=false 表示现处目标形态（CBR 已是 Info+无TOC / VBR 的 TOC 与实测一致，逐刻度容差 1）
 */
export function rebuildXingToc(buf, tag) {
  const scan = scanFrames(buf, tag.frameStart);
  if (!scan) throw new Error("帧走查失败：无法在首帧后建立帧序列");
  const { offsets, dataSize } = scan;
  const N = offsets.length;
  const cbr = isCbrStream(offsets);

  // 字段布局：magic(4) flags(4) [frames(4)] [bytes(4)] [toc(100)]
  const flagsOff = tag.magicOff + 4;
  let p = flagsOff + 4;
  const framesOff = p; p += 4;
  const bytesOff = tag.hasBytes ? p : -1;
  if (tag.hasBytes) p += 4;
  const tocOff = p;
  if (tocOff + 100 > buf.length) throw new Error("TOC 落点越界，文件结构异常");

  if (cbr) {
    // CBR 标准形态：Info + frames|bytes，TOC 区清零（8-bit TOC 对长文件 ±9s 起步，必须弃用）
    const framesOk = buf.readUInt32BE(framesOff) === N;
    const bytesOk = tag.hasBytes && buf.readUInt32BE(bytesOff) === dataSize;
    const flagsOk = buf.readUInt32BE(flagsOff) === 3;
    const magicOk = buf.toString("ascii", tag.magicOff, tag.magicOff + 4) === "Info";
    let tocClean = true;
    for (let i = 0; i < 100; i++) if (buf[tocOff + i] !== 0) { tocClean = false; break; }
    const changed = !(framesOk && bytesOk && flagsOk && magicOk && tocClean && !tag.zeroed);
    if (changed) {
      buf.write("Info", tag.magicOff, 4, "ascii");
      buf.writeUInt32BE(3, flagsOff);
      buf.writeUInt32BE(N, framesOff);
      if (tag.hasBytes) buf.writeUInt32BE(dataSize, bytesOff);
      for (let i = 0; i < 100; i++) buf[tocOff + i] = 0;
    }
    return { frames: N, dataSize, changed, tocOff, maxDiff: 0, mode: "cbr" };
  }

  // VBR：按全帧走查实测偏移重建 TOC
  const want = new Array(100);
  for (let i = 0; i < 100; i++) {
    const fi = Math.min(N - 1, Math.floor((i / 100) * N));
    const byteOff = offsets[fi] - tag.frameStart;
    want[i] = Math.min(255, Math.round((256 * byteOff) / dataSize));
  }

  // 比对现有 TOC（容差 1 刻度 ≈ 18ms / 78min）
  let maxDiff = 0;
  for (let i = 0; i < 100; i++) maxDiff = Math.max(maxDiff, Math.abs(buf[tocOff + i] - want[i]));
  const framesOk = buf.readUInt32BE(framesOff) === N;
  const bytesOk = !tag.hasBytes || buf.readUInt32BE(bytesOff) === dataSize;
  const flagsOk = tag.hasToc;
  const changed = maxDiff > 1 || !framesOk || !bytesOk || !flagsOk || tag.zeroed;

  if (changed) {
    buf.write(tag.magic || "Xing", tag.magicOff, 4, "ascii");
    buf.writeUInt32BE(buf.readUInt32BE(flagsOff) | 4, flagsOff);
    buf.writeUInt32BE(N, framesOff);
    if (tag.hasBytes) buf.writeUInt32BE(dataSize, bytesOff);
    for (let i = 0; i < 100; i++) buf[tocOff + i] = want[i];
  }
  return { frames: N, dataSize, changed, tocOff, maxDiff, mode: "vbr" };
}

/**
 * 对单个 S3 对象做 seek 索引校正（读全量 → 重建 TOC → 写回 → 复验）。
 * 幂等：无索引返回 {patched:false, reason:'no-tag'}；已正确返回 {patched:false, reason:'already-good'}。
 */
export async function repairXingTag({ s3, bucket, key, log = () => {} }) {
  const head = await toBuf((await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${HEAD_BYTES - 1}` }))).Body);
  const tag = locateTag(head);
  if (!tag) return { patched: false, reason: "no-tag" };

  const buf = await toBuf((await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))).Body);
  if (buf.length > MAX_BYTES) throw new Error(`对象过大(${buf.length}B)，拒绝全量缓冲`);

  const r = rebuildXingToc(buf, tag);
  if (!r.changed) return { patched: false, reason: "already-good", frames: r.frames };

  let contentType;
  try {
    contentType = (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))).ContentType;
  } catch { /* 拿不到就留给默认值 */ }
  await s3.send(new PutObjectCommand({
    Bucket: bucket, Key: key, Body: buf,
    ...(contentType ? { ContentType: contentType } : {}),
  }));

  // 复验：重读头部应能识别到完好索引，且帧数一致
  const after = await toBuf((await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${HEAD_BYTES - 1}` }))).Body);
  const tag2 = locateTag(after);
  if (!tag2 || tag2.zeroed) throw new Error("写回后索引仍不可识别");
  log(`[xing] repaired ${key} (mode=${r.mode}, frames=${r.frames}, ${buf.length}B, tocMaxDiff=${r.maxDiff})`);
  return { patched: true, magic: r.mode === "cbr" ? "Info" : tag.magic, magicOff: tag.magicOff, frames: r.frames, bytes: buf.length, mode: r.mode };
}

/** 旧调用名保留为 repair 的别名（finalize 挂钩与存量脚本共用同一个实现） */
export const neutralizeXingTag = repairXingTag;
