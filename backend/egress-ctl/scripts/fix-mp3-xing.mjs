// 存量录音 MP3 的 Xing/Info seek 索引回填（配合 src/xingNeutralize.js 的 finalize 挂钩）
//
// 背景：egress 写出的 MP3 带坏 Xing TOC，浏览器 seek �错位置（2026-11-09 排障，见模块头注释）。
// finalize 挂钩只管新录音，存量靠本脚本一次性清一遍 —— 逐对象幂等，跑多次无副作用。
//
// 用法（在 egress-ctl 容器内跑，env 与服务同源，S3 数据面天然可达）：
//   node /tmp/fix-mp3-xing.mjs            # 默认 dry-run：只探测、报清单，不写
//   node /tmp/fix-mp3-xing.mjs --apply    # 真正写回
//   node /tmp/fix-mp3-xing.mjs --apply --key "recordings/xxx/yyy.mp3"   # 只处理单个对象
//
// 读 S3_ENDPOINT / S3_ACCESS_KEY / S3_SECRET_KEY / S3_BUCKET / S3_REGION（与 .env 同名）。

import {
  S3Client, GetObjectCommand, ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { locateTagMagic, neutralizeXingTag } from "../src/xingNeutralize.js";

const apply = process.argv.includes("--apply");
const keyArgIdx = process.argv.indexOf("--key");
const onlyKey = keyArgIdx >= 0 ? process.argv[keyArgIdx + 1] : null;

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT ?? "http://localhost:18900",
  region: process.env.S3_REGION ?? "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY ?? "livikitmgmt",
    secretAccessKey: process.env.S3_SECRET_KEY ?? "livikitmgmt_secret",
  },
});
const bucket = process.env.S3_BUCKET ?? "egress";

async function headOf(key) {
  const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: "bytes=0-65535" }));
  return Buffer.from(await r.Body.transformToByteArray());
}

// 列出 bucket 里全部 recordings/ 前缀下的 .mp3
const keys = [];
let token;
do {
  const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: "recordings/", ContinuationToken: token }));
  for (const o of page.Contents ?? []) {
    if (o.Key?.endsWith(".mp3")) keys.push(o.Key);
  }
  token = page.IsTruncated ? page.NextContinuationToken : undefined;
} while (token);

const targets = onlyKey ? keys.filter((k) => k === onlyKey) : keys;
console.log(`共 ${keys.length} 个 mp3 对象${onlyKey ? `，命中过滤 ${targets.length} 个` : ""}；模式=${apply ? "APPLY" : "DRY-RUN"}`);

let bad = 0, clean = 0, failed = 0;
for (const key of targets) {
  try {
    const loc = locateTagMagic(await headOf(key));
    if (!loc) {
      clean++;
      console.log(`  clean   ${key}`);
      continue;
    }
    bad++;
    if (!apply) {
      console.log(`  WOULD   ${key}  (${loc.magic} @ ${loc.magicOff})`);
      continue;
    }
    const r = await neutralizeXingTag({ s3, bucket, key, log: console.log });
    console.log(`  fixed   ${key}  (${r.magic} @ ${r.magicOff}, ${r.bytes}B)`);
  } catch (e) {
    failed++;
    console.log(`  ERROR   ${key}: ${e.message}`);
  }
}
console.log(`完成：需要修 ${bad}，本就干净 ${clean}，失败 ${failed}${!apply && bad ? "（dry-run 未写，加 --apply 执行）" : ""}`);
process.exit(failed > 0 ? 1 : 0);
