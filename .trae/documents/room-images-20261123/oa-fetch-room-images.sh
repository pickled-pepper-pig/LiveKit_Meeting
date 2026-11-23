#!/bin/sh
# 在 OA 服务器（sltoaap.silanic.cn / 172.31.3.25）上执行：打包 30 个会议室图片 zip。
# 名单来源：门户库镜像表 dbo.meeting_room.images 经 IMAGEFILE 解析出的 FILEREALPATH（生成日期 2026-11-23）。
# 执行完后把 /tmp/room-images.tar.gz 传回开发机（scp 或任意内网方式），放回 livekit_meeting/.tmp/incoming/。
cd /oradata/weaver/ecology/filesystem || { echo "错误：该机器上没有 /oradata/weaver/ecology/filesystem，请核对 filesystem 根路径后再执行"; exit 1; }
tar -czf /tmp/room-images.tar.gz \
  201912/D/fc54a303-a057-4b91-9a29-03e251e67557.zip \
  202006/B/e8926e71-0251-4fe5-9600-0af8327022a5.zip \
  202006/E/ec4605d1-303d-418b-9d8b-1e80c6d03005.zip \
  202006/F/19eaeef7-e07e-4d2a-aaba-1cd1a3ce98e1.zip \
  202006/N/f00e5863-91a3-4229-af76-9d4095c5bf97.zip \
  202006/W/3b5d423d-0444-4b5f-b464-2cd79b38fbae.zip \
  202309/E/b627f349-d6b6-4328-bd58-7dc6c47831fa.zip \
  202309/U/d4ea5ffb-b21b-46b2-8587-eceb62c1266c.zip \
  202309/W/81210c7b-693f-41e0-a585-e6cdd0b757fd.zip \
  202503/H/9f4cd595-8b33-4e60-8a38-f8446c6daf94.zip \
  202503/L/298203e9-149f-454d-8b59-94db1714df85.zip \
  202503/M/eabc2171-f7a7-46fc-be0a-1aecad1afa9b.zip \
  202503/Q/359bbd9d-f6fc-43fe-8cba-9836a8c550fd.zip \
  202504/Q/0d51db73-3461-4b5b-ba01-44b02a6f6e14.zip \
  202505/D/36162faf-36d7-4e42-93e3-5935969168ad.zip \
  202505/D/a70e4887-85ea-4adb-9ae6-ddaca996c036.zip \
  202505/G/cb96d7e6-a1fb-48ac-8625-9448f737eecf.zip \
  202505/H/171548c5-9191-44f4-8fe4-36b8cc59d3fa.zip \
  202505/I/d241a19e-c4fe-41a4-9238-8630de1ca574.zip \
  202505/K/1494bcd2-e2fd-4764-88a9-934be8990419.zip \
  202505/P/aa6ba342-a957-4504-b256-0535eda5ed66.zip \
  202505/Q/1f5fa946-d36d-4f79-96fb-8e3878ba165e.zip \
  202505/U/eb040593-7b36-40b9-8196-ed686525567b.zip \
  202505/V/d3e1a1f0-8c75-496d-86f8-26b28038f32e.zip \
  202604/F/20ebb31f-6655-4bb4-8559-1792769543af.zip \
  202604/Q/7ca7a015-79b3-4315-8ab7-fda38d4b6127.zip \
  202606/B/7bf50af2-ee74-40ce-976b-b8ff19abd95c.zip \
  202606/I/b786a3a5-dfe8-4f12-ab67-95651352020f.zip \
  202606/M/1cdfe189-c5d5-4823-85c2-17cafdeeebbd.zip \
  202606/Z/f334dbe2-b2ed-4d52-bb0d-9cb5332f86bf.zip
echo "---- 打包结果 ----"
ls -l /tmp/room-images.tar.gz 2>/dev/null || { echo "打包失败，请把上方报错发回来"; exit 1; }
tar -tzf /tmp/room-images.tar.gz | wc -l
