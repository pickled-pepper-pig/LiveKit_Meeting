// MP3 Xing/Info seek 索引中性化（2026-11-09 排障结论的落地，详见 tests/test_xing_neutralize.mjs）
//
// 症状：纪要详情页从头播音频与转写逐句对齐；一旦拖进度条/点文字行 seek，声音与文字
// 永久错位（差数分钟到几十分钟）。
//
// 根因：RoomComposite egress（GStreamer）写出的 MP3 帧流本身完整且 CBR 恒定
//（实测 195435 帧逐帧走查零 resync、码率恒 64kbps），但文件头部带了一个 **TOC 与真实
// 字节布局完全对不上** 的 Xing 索引（10% 处误差 +3320s、25% 处 -326s，且非单调）。
// 浏览器顺序播放不查这张表，seek 时却信它换算字节偏移 —— 一拖就落到错误位置并从那里
// 继续顺序播。若无索引，Chrome 退回「平均码率线性估算」，同文件实测误差仅 ±0.02s。
//
// 修法：不动任何音频帧 —— 只把首帧内的 4 字节魔数（"Xing"/"Info"）清零。解码器找不到
// 索引声明，自然回退线性 seek；帧仍是合法 MPEG 帧，时长/解码完全不变。
// 头部还有 LAME 声明块等也无妨：魔数没了，整张 TOC 就成了无人引用的填充字节。

import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

/** 头部探测窗口：ID3 + 首帧远小于 64KB（egress 不写 ID3，但按上限兜住不吃亏） */
const HEAD_BYTES = 65536;
/** 全量缓冲上限：2h 会议 64kbps ≈ 90MB；设 512MB 纯防呆（防错 key 拉爆内存） */
const MAX_BYTES = 512 * 1024 * 1024;

const BIT_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BIT_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

/**
 * 解析 MPEG 帧头，合法返回帧总字节数（含头部），非法返回 null。
 * 只认 Layer III —— egress 只产这一种，解析器做宽了反而把垃圾字节当帧头。
 */
function frameSizeOf(b, off) {
  if (off + 4 > b.length) return null;
  if (b[off] !== 0xff || (b[off + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[off + 1] >> 3) & 3; // 00=2.5 10=2 11=1；01 保留
  const layer = (b[off + 1] >> 1) & 3; // 01=Layer III
  const h2 = b[off + 2];
  const brIdx = (h2 >> 4) & 0xf;
  const srIdx = (h2 >> 2) & 3;
  const pad = (h2 >> 1) & 1;
  if (ver === 1 || layer !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const br = ver === 3 ? BIT_V1_L3[brIdx] : BIT_V2_L3[brIdx];
  const sr = ver === 3 ? [44100, 48000, 32000][srIdx] : ver === 2 ? [22050, 24000, 16000][srIdx] : [11025, 12000, 8000][srIdx];
  // size 里 sr 理论约得掉，但 h2 的位分布必须再验一次(防把垃圾当帧头)：sr 非法已由 srIdx===3 拦
  const size = ver === 3 ? Math.floor(144 * br * 1000 / sr) + pad : Math.floor(72 * br * 1000 / sr) + pad;
  return size >= 4 ? size : null;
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
 * @returns {{magicOff:number, magic:string}|null} null = 没有索引（已中性化或本就没有）
 */
export function locateTagMagic(head) {
  if (!head || head.length < 4) return null;
  let start = 0;
  // ID3v2: "ID3" + 版本 + flag + 4 字节 syncsafe 大小 → 跳过整块再找第一个音频帧
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    start = 10 + size;
  }
  // 第一个合法帧头
  let frameStart = -1, frameSize = 0;
  for (let off = start; off + 4 <= head.length; off++) {
    const s = frameSizeOf(head, off);
    if (s != null) { frameStart = off; frameSize = s; break; }
  }
  if (frameStart < 0) return null;
  // 魔数必落在首帧内部（Xing 约定写在 side info 之后）。带 4 字节 flags 与帧/字节计数的
  // 合理性校验：只认结构完整的索引，避免把恰好出现的 "Info" 文本当索引进去误伤。
  for (const magic of ["Xing", "Info"]) {
    const at = findMagic(head, frameStart + 4, frameStart + frameSize, Buffer.from(magic, "ascii"));
    if (at < 0) continue;
    if (at + 12 > head.length) return null;
    const flags = head.readUInt32BE(at + 4);
    if (!(flags & 1)) return null; // 连帧计数位都没有 → 不当索引处理
    const frames = head.readUInt32BE(at + 8);
    if (frames <= 0 || frames > 50_000_000) return null;
    return { magicOff: at, magic };
  }
  return null;
}

/** SDK Body(Buffer|Web流|Node流) → Buffer 的统一出口 */
async function toBuf(body) {
  if (body.transformToByteArray) return Buffer.from(await body.transformToByteArray());
  const chunks = [];
  for await (const c of body) chunks.push(c);
  return Buffer.concat(chunks);
}

/**
 * 对单个 S3 对象做中性化（读全量 → 清零魔数 → 原样写回 → 复验）。
 * 幂等：无索引直接返回 {patched:false}。抛错由调用方决定是否吞掉。
 */
export async function neutralizeXingTag({ s3, bucket, key, log = () => {} }) {
  const head = await toBuf((await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${HEAD_BYTES - 1}` }))).Body);
  const loc = locateTagMagic(head);
  if (!loc) return { patched: false, reason: "no-tag" };

  const buf = await toBuf((await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))).Body);
  if (buf.length > MAX_BYTES) throw new Error(`对象过大(${buf.length}B)，拒绝全量缓冲`);
  buf.writeUInt32BE(0, loc.magicOff); // 头部窗口与全量同偏移

  let contentType;
  try {
    contentType = (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))).ContentType;
  } catch { /* 拿不到就留给默认值 */ }
  await s3.send(new PutObjectCommand({
    Bucket: bucket, Key: key, Body: buf,
    ...(contentType ? { ContentType: contentType } : {}),
  }));

  // 复验：重读头部，魔数必须已不可见
  const after = await toBuf((await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${HEAD_BYTES - 1}` }))).Body);
  if (locateTagMagic(after)) throw new Error("写回后仍检测到索引魔数");
  log(`[xing] neutralized ${key} (${loc.magic} @ ${loc.magicOff}, ${buf.length}B)`);
  return { patched: true, magic: loc.magic, magicOff: loc.magicOff, bytes: buf.length };
}
