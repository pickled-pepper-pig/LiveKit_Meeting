// 一次性: 对本地 MinIO 全部存量录音执行 Info/CBR 索引修复
import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { repairXingTag } from "./src/xingNeutralize.js";

const s3 = new S3Client({
  endpoint: "http://localhost:18900",
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId: "livikitmgmt", secretAccessKey: "livikitmgmt_secret" },
});
const bucket = "egress";
const list = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: "recordings/" }));
const keys = (list.Contents || []).filter((o) => o.Key.endsWith(".mp3")).map((o) => o.Key);
console.log("对象数:", keys.length);
for (const key of keys) {
  const r = await repairXingTag({ s3, bucket, key, log: console.log });
  console.log(key.split("/").pop(), JSON.stringify(r));
}
