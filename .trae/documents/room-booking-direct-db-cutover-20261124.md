# livekit 会议室三页直连门户库（读写全部脱离 silan-public-page 代理）

## Context

预约日历 / 我的会议 / 会议室管理三页现在经 token-service 的 `/api/platform/room-bookings/*` 与 `/api/platform/room-resources` 代理到 silan-public-page 的 Java 接口（`/meeting/ecology-room*`、`/meeting/ecology-booking/*`），并用 `livekit-assert` 断言经 `/identity/exchange` 换一枚若依 JWT 作会话。

这套走法的实质收益只有一条：展示与写判据由 Java 侧唯一收口。但它把 livekit 的可用性绑在了 public-page 的部署节奏上——`room-images-todo-20261123.md` 待办 2、3 正卡在这里（public-page 测试栈未部署，`BOOKING_API_BASE_URL` 只能指向本机桩 `http://host.docker.internal:18590`）。

数据本身已经全在门户库 `SilanPortalTest` 的四张表里（`meeting_room` 镜像 + `meeting_room_local` 本侧生效值 + `meeting_booking` / `meeting_booking_member` 预约与参与人镜像），由本仓 `scripts/sync-ecology-*.mjs` 搬运。**目标：token-service 自己直连该库完成四条读与两条写，删除身份桥与全部 `BOOKING_*` 代理配置。** public-page 侧接口保留不动（它自己的统一资源面仍要用），只退役 `livekit-assert` 那一条验证器。

## 已定决策（用户拍板，不再讨论）

| 项 | 结论 |
| --- | --- |
| 范围 | **读与写全部直连**，不留混合形态（不做「只搬读侧」） |
| 前端契约 | **逐字不变**：三页与 `api.js` 零改动，除注释外不动前端代码 |
| 归户口径 | 用门户兑票载荷里**已有**的 `oaId`，不读 `sys_user` |
| 表所有权 | DDL 仍归 public-page 的 `sql/system/meeting/` 与 Bytebase 工单；本仓运行期不产出任何 DDL 变更，另在 `backend/token-service/sql/portal-meeting-schema.sql` 存一份结构副本，只用于门户库重建与列形态比对 |
| 退役方式 | 先加新链路、双读比对过关后再删代理代码与配置，不一步到位 |

## 关键前提（本轮实测取证）

1. **门户已下发泛微人员编号**：`silan-portal` 的 `PortalIdentityVo.java#L34` 有 `oaId (Long)`，`PortalTicketServiceImpl.java#L465` 在 `buildIdentity()` 里 `vo.setOaId(user.getOaId())`，零额外 DB 访问；提交 `34b30e2`（2026-10-19）经实测是 `origin/test` 与 `origin/prod` 的祖先。**因此归户不需要读门户的 `sys_user` 表**——这一点修正了先前的判断。
   唯一残余风险：该字段是兑票那一刻从 Redis `LoginUser` 快照取的，改动上线前建的门户会话里没有它。按 200 + 空数组处理（与现有契约一致），不报错。
2. **容器打不到 `192.168.65.161`（仅 macOS）**：`infra/app/db-relay.mjs#L4-L15` 记录 Docker Desktop 把 `192.168.65.0/24` 占作宿主机↔VM 网段，容器发往该段的包恒 `EHOSTUNREACH`；中继只拨**单个固定目标**、明确不做通用转发。现有两路：`db-relay|18434→.127:1433`、`portal-relay|18500→.86:9000`（`scripts/services.sh#L21-L31`）。故须新增第三路 `18435→192.168.65.161:1433`。
3. **token-service 今天零数据库依赖**：`backend/token-service/package.json` 只有 `livekit-server-sdk` + `undici`。本仓已有的 mssql 用法参照 `backend/audio-gateway/src/persistence/sqlServerStore.js`（`import sql from "mssql"`，`request.input` 全参数绑定，表名前缀由 env 注入）。
4. **两条读必须同源同编号**：日历按 `条目.deviceId === 清单.id` 成组（`RoomCalendarPage.jsx#L299/L316/L349-L365/L688/L902`），两侧必须同为**数字字符串**形态（`"1501"` 而非 `1501`），这是全链路最吃紧的一条约束。
5. **`capacity` 在两处的形态不同且不得统一**：房间清单侧是显示文本 `"30 人"`，台账行侧是纯数字串 `"30"`（`RoomFormModal.jsx#L48` 要 `Number(room.capacity)`；给它 `"30 人"` 会把容量存成 null）。

## 前端契约冻结清单（新 handler 必须逐字复现）

| 端点 | 信封 | 字段与形态 |
| --- | --- | --- |
| `GET /room-bookings/rooms` | **裸数组** | `id`(字符串) `name` `groupName` `capacity`("N 人"/空串) `desc` `imageUrls`(逗号串)；只留 `active==='1'` |
| `GET /room-bookings/occupancy` | **裸数组** | `id`(数字) `deviceId`(字符串，与 rooms.id 同形) `deviceName` `location` `title` `date`(补零 `YYYY-MM-DD`) `startMin` `endMin`(左闭右开，1440 合法) `booker` `users[]` `remark` `cycle` `memberCount` `relation` `requestNo` `occurrenceId`(可缺，前端仅作 React key) |
| `GET /room-bookings/mine` | 同上 | `relation`/`joiners`/`requestNo`/`memberCount` 有值；`joiners` **不含预约人本人** |
| `GET /room-resources` | **`{total, rows}`** | 行内 `id` `name` `area` `roomType` `capacity`(纯数字串) `equipment` `description` `active` `imageUrls` `source` `localEdited`，后三者一律 `'1'`/`'0'`/`'2'` **字符串** |
| `POST` / `PUT /room-resources` | 结果信封 | 入参恰为九键 `RoomForm`（+ PUT 带 `oaRoomId`） |

状态码口径：`400` = 参数/业务拒绝且带一句可执行的中文原因（表单错误提示直接用它）；`401` + 含「门户」的句子 = **仅限没有门户会话**；`403` = 非管理员写；`502` = 基础设施失败；`200 + []` = `oaId` 未绑定（**不许**改成 401，否则 `IdentityGate` 之外会渲染成带重试的 Failed 卡）。

## 实施方案

### 阶段 0：门户身份带上 oaId

`backend/token-service/src/index.js`：`portalSessionPut` 的快照多存 `oaId`（`String(v ?? "").trim()`，与 `employeeId` 同一行段写法，见 `#L362-L380`），`/api/platform/me` 的 `portal` 透出**不加**该字段（对外契约只增不破，内部快照用即可）。

### 阶段 1：新增门户库数据访问层

新文件 `backend/token-service/src/roomBookingStore.js`（与 `audio-gateway/src/persistence/` 同层同风格）：

- 连接：`new sql.ConnectionPool(...)`，**不复用 `sql.connect()` 全局单例**——`sync-ecology-rooms.mjs#L107-L110` 已踩过：第二次 `sql.connect()` 会无视入参返回第一个池，症状是「门户池连到了 `.127` 上」。
- 配置键（全部 `(process.env.X ?? "").trim()`，缺 `HOST/USER/PASSWORD` 即让五个端点回 503 并点名缺哪个变量，照 `PORTAL_DIRECTORY_URL` 的 fail-closed 写法）：`PORTAL_DB_HOST` `PORTAL_DB_PORT` `PORTAL_DB_NAME`（默认 `SilanPortalTest`）`PORTAL_DB_USER` `PORTAL_DB_PASSWORD` `PORTAL_DB_CONNECT_TIMEOUT_MS` `PORTAL_DB_REQUEST_TIMEOUT_MS`。
- 该服务是**读多写少的展示链路**，故与 `sqlServerStore.js` 的「永不 reject、降级返回安全默认值」**刻意不同**：这里查询失败必须抛，由路由层映射成 502。理由是降级成空清单会被读成「今天没有会」，而 502 会让人去查链路。这一条差异须写在文件头注释里。
- 参数一律 `request.input` 绑定；表名/列名只取本文件字面量。
- 六个方法：`listRooms(includeInactive)`、`listBookings({from,to})`、`listBookingsForPerson({from,to,personId})`、`getLocalRoom(oaRoomId)` / `countMirrorRoom` / `countRoomByName` / `minLocalRoomId` / `insertLocal` / `updateLocal`。

SQL 来源＝**逐字移植** public-page 的两条 XML，不做改写：

- `silan-public-page/src/main/resources/mybatis/meeting/EcologyRoomMapper.xml` 的 `selectEcologyRoomList`（含镜像分支的六列 `CASE WHEN l.oa_room_id IS NULL` 整体覆盖、**区域恒取 `r.area_name`**、`del_flag='0'`、`oa_status='1'`→启用、人数 NULL 与 0 → 空串、`image_urls` 本侧自管列、`sort_bucket` 让本侧新增房排尾）与 UNION 的本地新增分支、以及五条写语句。
- `EcologyBookingMapper.xml` 的两条 select（含 `STRING_AGG` 参与人拼接与「参与人不含预约人」的 WHERE）。

Java 侧纯逻辑（`EcologyBookingServiceImpl.java`，618 行）移植到 `roomBookingLogic.js`——**纯函数、不碰 DB，以便无库单测**：区间校验（`YYYY-MM-DD` 严格形态、起止先后、`MAX_RANGE_DAYS=92`）、跨天按日裁剪（首日取到当日结束时刻、中间日整日、末日 00:00 起）、`MAX_OCCURRENCES_PER_ROW=400` 与 `QUERY_ROW_LIMIT=30000` 两条闸门的**超限行为逐字照抄源实现**（是丢弃并告警还是终止，按 Java 现实现，不自行改判），`HH:mm` 解析容错，`relation` 取「登记人/参与人/空串」三档。

台账写的 fail-closed 校验照 `EcologyRoomServiceImpl.java#L88-L197`：区域必填（仅新增）、启用标志只收 `'1'`/`'0'`（未给按 `'1'`）、容量 `0..999`、照片逗号串每段必须 `http(s)://` 绝对地址（不合规**抛**而非丢弃）、重名判定跨镜像+本侧、编号 `MIN(oa_room_id)-1` 服务端分配、审计列 `created_by`/`updated_by` 取门户会话（`nickName` 或 `userName`；`created_by_id` 取 `employeeId`）。并发新增撞 `uk_local_oa_room_id` → 回 `409` 与一句「两人同时新增，请刷新重试」，不静默重试。

### 阶段 2：路由改写与灰度开关

`handlePlatform` 的 `/api/platform/room-bookings/` 分支（`index.js#L6261-L6326`）改为调用 store + logic；`shapeBookingRoom` / `bookingRoomList` 的整形与「停用房间不下发」「被分页切短只告警不静默缺半边」两条保留。`shapeRoomForm` 保留（它的白名单与列宽截断正是前端契约的一部分）。

新增 `ROOM_BOOKING_SOURCE`（`proxy` | `db`，**缺省 `proxy`**）用于阶段 3 的双读比对；阶段 4 摘除。这不是长期开关，是切库闸门，交付前必须删掉——写进代码注释与自查项。

### 阶段 3：双读比对（切库闸门，不过不许进阶段 4）

三条读各跑一次两路并逐字段 diff，比对脚本放 `.tmp/`（不入库）：

- 房间清单：两侧行数（台账 193 / 在用 130）与每行的六个字段完全一致。
- 占用与我的会议：挑 4 个区间——本周、跨月、含一个跨天预约的区间、以及 92 天上边界；两侧条目数组按 `occurrenceId|deviceId|date` 排序后逐字段等值。
- 台账写：在 `meeting_room_local` 用一间**本侧新增的负编号房**做闭环（新增→读回逐列比对→改→停用→删除该行），只在测试库执行，不动任何存量行；写完把该行删干净，删除语句在比对脚本里显式写明。
- 门户账号覆盖度取证：`oaId` 为空的账号数与实际命中的预约行数（`index.js#L6246-L6250` 记的历史实测是 1828 个预约人编号里 451 个对得上，须重测当期值）。

### 阶段 4：删除代理链路与配置

删除清单（行号取自本轮实测）：

- `index.js`：`BOOKING_API_BASE_URL#L177`、`BOOKING_ASSERT_SECRET#L181`、`BOOKING_SESSION_TTL_SEC#L187`、`BOOKING_UPSTREAM_TIMEOUT_MS#L190`、`BOOKING_ROOM_LEDGER_PAGE_SIZE#L195`、`issueBookingAssertion#L4599`、`bookingSessionToken#L4614-L4674`、`bookingGet#L4676-L4734`、`bookingSend#L4736-L4788`、`bookingSessions#L4612`、`ROOM_BOOKING_SOURCE` 与双读分支。`MEETING_PUBLIC_URL` **保留**（邀请通知仍在用）。
- `backend/token-service/.env.example#L125-L150` 整段换成 `PORTAL_DB_*` 一组；`infra/app/docker-compose.yml#L124-L128` 那条「两个 BOOKING 变量刻意不进 environment」的注释随之作废并改写；`backend/token-service/package.json` 加 `mssql`（与 audio-gateway 同版本，避免两份驱动）。
- `scripts/services.sh` 新增 `portal-db-relay|18435|...|env DB_RELAY_TARGET=192.168.65.161:1433 DB_RELAY_PORT=18435 node db-relay.mjs`，随 `start-all` / `stop-all` / `status.sh` 一并纳管——照 `llm-proxy` 那次掉线事故的教训，不做裸前台进程。
- `infra/app/.env.example#L79-L96` 的 DB 段补一段门户库说明（含 macOS 必须走中继的同一原因）。
- 测试：`tests/test_room_booking_proxy.mjs` 改名 `test_room_booking_db.mjs`。按其自身分组裁决去留——第 1（未配置 503）、3a 的路径/pageSize/兑换/Origin/HMAC/Bearer/缓存、第 4 的重兑、**整组第 5（密钥漂移）**作废；第 2 的 401+门户文案、第 3 的全部**整形断言**、第 6 的白名单/trim/数字强转/默认值填充/闸门先于写/400+中文原因全部保留并改为对 DB 断言。第 3c 要**加强**：客户端硬塞 `me=admin&oaId=999` 时结果仍只含本人。测权限的断言一律带假 `x-internal-token` 压掉注入旁路（`.trae/rules/project_rules.md` 第 7 节）。
- `.github/workflows/backend-regression.yml#L105` 与 `#L119` 的 job 名与命令行随文件名同步。

### 阶段 5：文档与对侧退役

- livekit 侧须同步的表述：`README.md#L114/L181/L183/L187`（现写「只读镜像、本平台不建表也不写、写经门户后端」）、`frontend/src/platform/api.js#L471-L490` 头部与各 JSDoc、`frontend/src/platform/routes.jsx#L107-L109`、`frontend/src/platform/pages/RoomAdminPage.jsx#L12`、`.trae/skills/livekit-release/SKILL.md#L173/L190-L219`（发版清单里 `BOOKING_*` 的服务器 `.env` 核对项）、`.trae/documents/livekit-room-booking-three-pages-20261119.md` 与 `room-images-todo-20261123.md` 的待办 2、3。
- silan-public-page 侧（**单独一次提交，须在该仓按其 AGENTS.md 走**）：删 `LivekitAssertionVerifier.java` 与 `IdentityProperties.livekitAssertSecret`、删 `deploy/nacos/{test,prod}/silan-public-page.yml` 里的 `identity.livekit-assert-secret`、改 `docs/capabilities/external-identity-sso.md` 的 livekit 一节。**`/meeting/ecology-room*` 与 `/meeting/ecology-booking/*` 四个接口本身保留**（统一资源台账仍要用其读面），只在文档里去掉「livekit 消费」的表述。
- Nacos 属人工发布（`EXE-05`）：AI 只回写仓库基线，发布后逐环境 `GET /nacos/config` 回读比对。

## 验证

1. `cd backend/token-service && node --check src/roomBookingStore.js && node --check src/roomBookingLogic.js`。
2. `node tests/test_room_booking_db.mjs`——**必须带 `DB_HOST=127.0.0.1`**（`.trae/rules` 第 7 节），且 `scripts/status.sh` 里 `portal-db-relay` 在跑；该脚本的 `finally` 不做 `process.exit`，避免连库异常被吞成假绿。
3. 逻辑纯函数单测：给 6 组手写预约行（单日、跨天、跨月、结束时刻 24:00、零时长、脏 `HH:mm`）断言展开条目与 Java 实现口径一致。
4. 阶段 3 的双读 diff 全空（三页 × 4 区间）+ 台账写闭环逐列一致。
5. `cd frontend && npm run build` 语法验证（前端应零改动，产物 hash 仅随注释变化）；随后三步生效：`docker compose -f infra/app/docker-compose.yml build plain-frontend` → `up -d plain-frontend` → `curl -s http://localhost:18080/ | grep -o 'index-[^"]*\.js'` 核对 hash。
6. 浏览器实测三页（周/日视图、日期导航、过去列置灰、台账筛选、照片列、非管理员写台账被 403）；现象未变先核对版本徽标（左下角 `vX.Y.Z`）。
7. 发版：先读 `.trae/skills/livekit-release/SKILL.md`，按提交历史推导 SemVer——新增配置项与新数据源属行为变更 → **MINOR**；版本号只改 `frontend/version.json`，打同名 tag，推 `gitlab86`。

## 风险与前提

1. **livekit 成为门户库 schema 的第二个写方**：`meeting_room_local` 的写判据从此有两份实现（public-page 那份仍在）。收敛办法是把「比对逐字段等值」做成阶段 3 的强制闸门，并在两份实现的类/文件头互相指认对方位置；DDL 变更由 public-page 侧发起时必须同时通知本仓——这条要写进 livekit README 的依赖表。
2. **`oaId` 未绑定的账号「我的会议」为空**：这是既有口径（门户工作台卡片同此），不报错。但按 HR 建档外无写入方（`silan-portal` 全仓无 `update ... set oa_id`），覆盖率取决于 HR 建档，须按阶段 3 重测当期值再定文案。
3. **macOS 与 Linux 的可达性不同**：中继只在 Mac 上必需（Docker Desktop 占段）；服务器侧容器可直接拨 `.161`，`PORTAL_DB_HOST` 两侧取值不同，属既有 `DB_HOST` 同款差异，须在 `.env.example` 写清。
4. **92 天与 30000 行闸门搬进本仓后必须自己守住**：代理时代码不校验是**故意的**，直连后不校验等于把脏参数放到两万行表上做字典序比较。
5. 本方案不改任何同步脚本、不改 DDL、不动泛微 OA 侧。

## 完成前自查（收尾逐项给出）

`git branch --show-current` 与 `git config --get remote.origin.url`（两仓分别实测）、`node --check` ×2、`DB_HOST=127.0.0.1 node tests/test_room_booking_db.mjs` 的 passed/failed 数、纯函数单测 6 组、双读 diff 结论（须报「命中 0 处」的具体字段数）、`cd frontend && npm run build`、`.tmp/` 比对脚本已删除、`ROOM_BOOKING_SOURCE` 已摘除（grep 命中数 0）、全仓 `BOOKING_API_BASE_URL|BOOKING_ASSERT_SECRET|livekit-assert` 在 livekit 侧命中数 0、以及 DOC-01 / COM-01 / EXE-11 三段声明。**不执行任何 `git commit` / `git push`**（提交与推送由开发者发起）。
