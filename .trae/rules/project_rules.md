# 项目环境与运维规则（本机开发踩坑记录）

## 1. LLM 出站必须经宿主机 CONNECT 代理（问答/摘要报 "fetch failed" 先看这里）

- 本环境容器直连 `slapi.silan.com.cn` 的 TLS 会被 SNI 级重置，因此 token-service 配置了
  `LLM_PROXY_URL=http://host.docker.internal:18899`，所有 LLM 出站经宿主机上的
  `infra/app/llm-proxy.mjs` 代为拨号。
- **该代理已纳入 `scripts/services.sh` 服务清单**（服务名 `llm-proxy`，端口 18899）：
  `scripts/start-all.sh` 会拉起、`stop-all.sh` 会收尾、`status.sh` 可见。
  不要再用裸 `node infra/app/llm-proxy.mjs` 起临时前台进程——它随终端会话结束被杀，
  会造成问答/滚动摘要全体 `fetch failed`，且症状误导到前端/接口层。
- 排查口诀：token-service 日志出现 `[llm:qa] 流式调用失败: fetch failed` 或
  `[summarize] 抽取失败: fetch failed` 时，先查 `scripts/status.sh` 里 `llm-proxy`
  是否在跑、`lsof -iTCP:18899 -sTCP:LISTEN`，再怀疑代码。
  容器直连该域名 `fetch failed` 但宿主机 curl 正常，即为代理掉线。

## 2. 前端改动的生效路径（plain-frontend 的 dist 烧在镜像里）

- `frontend/dist` 由 `infra/app/Dockerfile.app` 的多阶段构建在容器内生成，**不是挂载卷**。
  改完前端代码后，只跑 `scripts/build-frontend.sh`（只更新宿主机 dist）页面不会变。
- 完整生效步骤（三步缺一不可）：
  1. `docker compose -f infra/app/docker-compose.yml build plain-frontend`
  2. `docker compose -f infra/app/docker-compose.yml up -d plain-frontend`
  3. 验证：`curl -s http://localhost:18080/ | grep -o 'index-[^"]*\.js'`
     的 hash 应与最近一次本地 `npm run build` 产物一致。
- 本地快速语法验证可在仓库内跑 `cd frontend && npm run build`。

## 3. 会中/历史问答是同一套共享实现

- 输入卡/欢迎卡在 `frontend/src/meeting/QaShared.jsx`（`QaComposer`/`QaWelcome`），SSE 请求封装在 `frontend/src/core/api/qa.js`（`askQaStream`）。
  会中面板（MeetingRoom.jsx）与纪要详情页的问答页签（MinuteDetailPage.jsx 的 QaTab）共用。
  **改问答交互只改这一处**，不要在任一调用方内联复制一份。
- 发言人（speaker）是服务端过滤参数，不是提示词拼接；跨轮不沿用。

## 4. Docker / 容器

- Docker Hub 在本机不可达时，用 `--pull never` 以本地镜像启动。
- 容器重启后若连不上 `livekit-redis`，多为 DNS 缓存失效，重启该依赖容器即可。

## 5. 发版必须先读 skill: livekit-release

- 凡是要**发布/部署到服务器**、**改版本号**、**打 tag**，动手前必须先读
  `.trae/skills/livekit-release/SKILL.md`，按它从提交历史推出正确的 SemVer —— 版本号
  必须是推导出来的，不能随手取。
- 版本号唯一来源是 `frontend/version.json` 的 `"version"`（页面右下角常显 `vX.Y.Z`），
  **只改这一处**，并打同名的 `v<版本>` tag。刻意不放 `frontend/package.json`：那是 `npm ci`
  的缓存键，改它会让每次发版都重新联网拉全量依赖，服务器容器内 npm 常超时。

## 6. 改完前端"不生效"时先看右下角版本号

- 页面右下角常显 `vX.Y.Z`。改动上线后若现象未变，**第一件事是核对这个版本号**：
  没变就是浏览器跑了旧包（缓存/没强刷/服务没重建），不是代码问题。<!-- 本环境已多次
  在此绕圈：服务端确认在发新包、产物里也已是新逻辑，最后都是浏览器旧包。 -->

## 7. 在宿主机直跑 e2e 测试与服务的三个坑（不照做会得到假结论）

- **必须带 `DB_HOST=127.0.0.1`。** `backend/*/.env` 里的 `DB_HOST=host.docker.internal`
  是给**容器内**进程用的（SQL 中继监听在宿主机，容器靠该域名拨回来），宿主机进程解析不了它。
  漏掉的表现是测试跑到连库那一步抛异常，而 `finally` 里带 `process.exit` 的脚本会**把异常吞掉**
  ——只剩一行"结果: N passed"就退出，看着像通过。已在本机实发。
  中继端口 `18434`（真库 `192.168.65.127:1433`，即 `infra/app/db-relay.mjs` 里 `DB_RELAY_TARGET`
  的默认值——**不是**门户库 `.161`，门户库在另一台机上，本仓的 e2e 打不到它）：
  `scripts/status.sh` 里 `db-relay` 须在跑。
  正确姿势：`cd backend/egress-ctl && DB_HOST=127.0.0.1 node tests/test_xxx.mjs`。
- **测权限的断言要压掉内部令牌。** `tests/lib/internal-auth.mjs` 会给打到 18890 的**每个**请求
  注入真 `x-internal-token`，而 token-service 各把关函数的第一行就是该令牌的旁路
  （`internalBearerOk`）。于是"某人不能做某事"这类断言会**永远显示通过**——它测的是旁路，
  不是闸门。凡要证明真实浏览器视角下的权限判定，都得显式带上一个假的 `x-internal-token`
  把注入压掉（两份 recording 测试里的 `NO_BYPASS` 常量即为此）。
- **宿主直跑 token-service 必须覆盖 `PORTAL_EXCHANGE_URL` / `PORTAL_DIRECTORY_URL`。** 这两条在
  `backend/token-service/.env` 里同样是 `host.docker.internal:...` 写法（那是给容器读的），宿主机
  进程解析不了。漏掉的表现是兑票恒 502「门户不可达: fetch failed」、前端静默停在匿名态，会议室三页
  于是回 401「会议室预约需要门户身份」——症状长得像权限闸门出问题，实际只是地址不通。宿主直跑要么指
  `http://127.0.0.1:18500`（`portal-relay` 须在跑），要么直拨 `http://192.168.65.86:9000`。
  反向亦然：同一份 `.env` 里的 `PORTAL_DB_HOST=192.168.65.161` 只有宿主机能用，回到 docker 模式必须
  改成 `host.docker.internal` + `PORTAL_DB_PORT=18435` 并跑起 `portal-db-relay`，否则会议室三页 502
  （本机实发：一次改成宿主值、一次忘了改回来，两边各踩一回）。

## 8. 本机局域网 IP 漂移（远端入会报 invalid authorization token / 媒体不通先查这里）

- 本机在公司网 /22 大段走 DHCP，IP 会变（2026-11-04 由 192.0.36.195 漂到 192.0.38.73）。
  配置里写死 IP 的位置有三处，漂移后必须一起更新，否则跨设备入会必挂：
  1. `infra/livekit/.env` 的 `NODE_IP` —— LiveKit 对客户端上报的 ICE 地址，错了的症状是
     「信令通、媒体不通、入会转圈」；
  2. `infra/app/.env` 的 `LIVEKIT_INSECURE_URL` —— 直连客户端拿到的 serverUrl；
  3. `backend/token-service/src/index.js` 的 `LIVEKIT_INSECURE_URL` 代码兜底默认值。
- IP 错了的两种报法：地址无人接 → `could not establish signal connection`（网络层失败）；
  地址被网内**其他设备/别人的测试栈**占用 → 对方 LiveKit 用它自己的密钥验签失败，报
  `could not establish signal connection: invalid authorization token`。这与密钥不一致
  （见 `scripts/deploy.sh` 预检）是两条独立成因，症状相同。
- 改完 `NODE_IP` 后必须**重建**（非 restart）容器才生效：`docker compose -f
  infra/livekit/docker-compose.yml up -d livekit`，用启动日志里的 `nodeIP` 字段核对。
- 复现取证清单（再遇到直接找 wangtingfeng 要）：浏览器地址栏 host、DevTools 报错瞬间
  正在连的 ws 地址（Network → WS）、报错时间点。三样凑齐即可判定连到了哪台 LiveKit。

