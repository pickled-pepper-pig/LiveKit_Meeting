// xingNeutralize 纯函数单测：合成 MP3 头部字节，验证魔数定位与中性化幂等。
// 本机直跑：cd backend/egress-ctl && node tests/test_xing_neutralize.mjs
import { locateTagMagic } from "../src/xingNeutralize.js";

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`FAIL  ${name}`); }
}

// MPEG-2 LayerIII 64kbps 24kHz 单声道帧：头部4B + side info 9B = 13，Xing 恰在 13
// （与实测的 egress 文件同构：帧头 4B + side info，魔数紧随其后，TOC 帧计数齐全）
function buildFrame(withTag, magic = "Xing") {
  const size = 192;
  const f = Buffer.alloc(size, 0);
  f[0] = 0xff;
  f[1] = 0xf3;                          // sync=111, ver=10(MPEG-2), layer=01(III), no CRC
  f[2] = 0x84;                          // 64kbps, 24kHz, no padding
  f[3] = 0xc0;                          // mode bits
  if (withTag) {
    f.write(magic, 13, "ascii");
    f.writeUInt32BE(0x0007, 13 + 4);    // flags: frames+bytes(+toc)
    f.writeUInt32BE(195435, 13 + 8);    // frames
    f.writeUInt32BE(37523472, 13 + 12); // bytes
  }
  return f;
}

// 1. 标准坏 Xing：定位在 13
{
  const head = Buffer.concat([buildFrame(true), Buffer.alloc(1024, 0x55)]);
  const loc = locateTagMagic(head);
  check("Xing 定位在 13", loc && loc.magicOff === 13 && loc.magic === "Xing");
}
// 2. 中性化后(魔数清零) → 找不到索引
{
  const head = Buffer.concat([buildFrame(true), Buffer.alloc(1024, 0x55)]);
  head.writeUInt32BE(0, 13);
  check("清零后不再命中", locateTagMagic(head) === null);
}
// 3. CBR "Info" 变体也认
{
  const head = Buffer.concat([buildFrame(true, "Info"), Buffer.alloc(512, 0)]);
  const loc = locateTagMagic(head);
  check("Info 变体命中", loc && loc.magic === "Info" && loc.magicOff === 13);
}
// 4. 无索引的裸帧 → null
{
  check("裸帧无索引", locateTagMagic(Buffer.concat([buildFrame(false), Buffer.alloc(64)])) === null);
}
// 5. ID3v2 头跳过：ID3(10B头+20B体) + 垃圾 + 帧带 Xing
{
  const id3 = Buffer.alloc(30, 0);
  id3.write("ID3", 0, "ascii"); id3[3] = 3; id3[9] = 20; // syncsafe size=20
  const junk = Buffer.alloc(37, 0x00); // 不构成帧头的填充
  const head = Buffer.concat([id3, junk, buildFrame(true), Buffer.alloc(64)]);
  const loc = locateTagMagic(head);
  check("ID3 跳过后命中", loc && loc.magicOff === 30 + 37 + 13);
}
// 6. flags 无 frames 位 → 不当索引(不误伤)
{
  const f = buildFrame(true);
  f.writeUInt32BE(0x0000, 13 + 4); // flags=0
  check("flags 缺帧计数 → null", locateTagMagic(Buffer.concat([f, Buffer.alloc(64)])) === null);
}
// 7. 垃圾字节 → null（不抛异常）
{
  check("全零不炸", locateTagMagic(Buffer.alloc(4096)) === null);
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
