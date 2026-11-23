# livekit 会议室预约三页（预约日历 / 我的会议 / 会议室管理）实施计划

## Context

`livekit_meeting` 侧栏「会议」组目前只有「发起 / 加入会议」一个叶子，管的是线上会议；黄姑山路与滨江的**实体会议室**没有预约入口，员工只能去泛微 OA 里填日程，与会议平台两不相关。

`silan-public-page` 已经把同一套业务做完了——高低温箱的预约日历、我的会议、会议室管理三页，读写全部落在泛微 OA 的 `Office_Conference`（资源台账）与 `Office_Calendar`（日程）上，2026-11 当月仍在持续写入（实测库内有 `CreatDate = 2026-11-19 08:07:09` 的设备预约）。而 `Office_Conference` **同一张表既登记试验设备也登记会议室**，两类只靠标题是否含「号箱」区分。所以本需求不是新建一套预约系统，而是把既有 OA 链路按「会议室」这一类别开一个消费端。

目标产出：livekit 平台侧栏「会议」组内平铺四个叶子，后三个是会议室的日历 / 我的预约 / 台账，数据与泛微 OA 双向同源。

## 已定决策（不再讨论）

| 项 | 结论 |
| --- | --- |
| 数据源 | 全部读写泛微 OA，**不建 livekit 自有预约表**，不做历史迁移 |
| 后端 | 复用 `silan-public-page` 的 Java 后端（OA 读写链路已在生产运行），不在 Node 重写 OA 逻辑 |
| 鉴权桥 | token-service 用共享密钥签身份断言 → Java 在 `platform/identity` 新增一个 `CredentialVerifier` 验签 → 映射 `sys_user` → 签发若依 JWT；不走 iframe 直嵌，不走前端直连 Java |
| 菜单形态 | 平铺四个同级叶子，不做可展开父节点 |
| 周期档位 | **三档：无 / 按天 / 按周**。「按月」不做——OA 的按月是「第 N 个星期 X」，与现有读侧「每月同日」展开不一致（见下文实测） |
| 交付分期 | **两期**：一期只读打通端到端，二期放开写入 |
| 日历视图 | **周视图为主 + 日视图**，不做月视图 |
| 可见性 | 预约日历 / 我的会议全员；会议室管理 `adminOnly` |

## 实测事实（全部来自 18434 db-relay 对 `Framework_Silan` 的真实查询，非记忆）

1. 启用资源 35 条：黄姑山 15、滨江 11、高低温箱 9；`Text6` 即一级分组，取值只有这三个词。会议室行的 `Text1` 是容量（人数原文）、`Text2` 是「有/无」投影、`Remark` 是自由描述或 `※`。
2. 会议室历史日程 25,769 条，`max(StartWeek) = 2023-08-21`，2024 年以后 **0 条**；未来窗口（2026-11-19 ~ 2027-02-17）内只有 2 条可展开行。⇒ 日历页打开默认是空白，属数据现实而非缺陷。
3. 周期分布：无 24821 / 按周 818 / 按天 104 / 按月 25 / 例外 1。
4. **两套日期编码与设备侧完全同构**：非重复行 `StartDate = 'yyyy-MM-dd HH:mm'`（24814 条），重复行 `StartDate = 'HH:mm'`（955 条 ≈ 104+818+25+例外），`StartWeek`/`EndWeek` 恒为区间端点的纯日期串——与 `ChamberBookingServiceImpl#applyDates` 写入的形态逐字一致。
5. **按周语义一致**：`Text2` = 星期中文、`Text3` = 间隔周数、`Text6`/`Text7` 取默认或 `&nbsp;`；`Text2` 与 `StartWeek` 的星期在 818 条中 717 条吻合（87.7%），我们新写入的行由 StartWeek 反推 Text2，必然 100% 吻合。现有读侧 `occurrenceUnit`（按周 = 7×interval 天）+ `advance`（从 StartWeek 按天推进，恒保持星期不变）与之等价。
6. **按月语义冲突**（弃用该档的依据）：25 条样本 `Text3` 几乎恒为 1，真正驱动的是 `Text6`∈{1,2,3,4} 与 `Text7`=星期几，即「每 Text3 个月的第 Text6 个星期 Text7」；读侧 `advance` 走 `plusMonths(StartWeek)` 是「每月同日」，两者会把同一条登记显示在不同日子。
7. 写不变量核对：`Type` / `State` / `PKeyID` / `DeptName` / `Flowcode` / `FinishUser` / `Text14`~`Text16` 在会议室行与设备行上**均全空**，不需要额外落列；`Text13`（地点快照）两类同规则 = `资源标题 + 【Text6】`（会议室实测「北楼201会议室【黄姑山】」），`buildPlaceSnapshot` 可直接复用。
8. 人员列：`Text10`（使用人 GUID 串）无空值，`Text11`（参与人）70.8% 为 `&nbsp;`，`Title`（会议主题）与 `Text8`（使用人姓名）无空值，`Remark`（描述）可为 `&nbsp;`。`CreateUserId` 有 4529 条非 36 位的历史脏值（不影响新写入，只影响按人过滤命中存量）。
9. 脏日期串：`StartWeek` 非 10 位定宽的 13 条、`EndWeek` 16 条（值如 `※`、`2016-010-1`、`&nbsp;`），会破坏「字典序即日期序」这一 SQL 前提。
10. 孤儿日程 2059 条（`Code` 关联不到任何资源），`INNER JOIN` 天然排除。
11. 权限：OA 账号 `wangdi` 对 `Office_Calendar` / `Office_Conference` 均有 INSERT/UPDATE/DELETE（`HAS_PERMS_BY_NAME` 全 1）。
12. livekit 门户会话（Cookie `lm_portal`）**只在带 `?ticket=` 落地时才建立**（`frontend/src/core/portalIdentity.js:54-61`），因此三页依赖"从门户进入"这一前提；独立直连的用户是匿名态。

## 一期：只读打通

### 1.1 Java 侧（`/Users/apple/Projects/silan/silan-public-page`）

**A. 身份桥**

- 新增 `src/main/java/com/silan/platform/identity/service/verifier/LivekitAssertionVerifier.java`：实现 `CredentialVerifier`（只有 `source()` 与 `verify(String)` 两个方法，返回 `sys_user.user_name` 口径的可信用户名，失败抛 `ServiceException`），`SOURCE = "livekit-assert"`。断言形态与 token-service 现有 `issueInvite` 同构：`base64url(JSON{u,e,n}) + "." + HMAC-SHA256`；校验顺序 = 拆分 → 定长短路 → `MessageDigest.isEqual` → 过期(`e`) → 取 `u`。**密钥留空即拒绝**（不兜默认值，命中该来源时给明确报错，不阻断应用启动）。
- `IdentityProperties` 增字段 `livekitAssertSecret`（键 `identity.livekit-assert-secret`，**落私有层** `<应用名>.yml`，不入 `common-external.yml`——同 `portal-app-key` 的"受众标识不入公共层"理由，见 `EXE-06`）。
- 注册零改动：`IdentityExchangeServiceImpl` 构造器注入 `List<CredentialVerifier>` 自动汇总来源，来源白名单不是配置项；幂等票据索引与 `identity.token-max-age` 时效由接入层通用继承。
- `issueToken` 当前把 `loginSource` 硬编码为 `Constants.LOGIN_SOURCE_PORTAL`。**沿用该值**：两者语义同为"外部系统身份换出"，而 `loginSource` 只驱动 `getRouters` 剪枝（本链路不调用），区分来源改由 exchange 的流水日志带 `source` 字段承担。

**B. 读侧类别泛化**

- `mybatis/meeting/MeetingOaMapper.xml` `selectMeetingList`：把 `conf.Title LIKE #{deviceTitleLike}` 换成按 `category` 的 `<choose>`（room → `NOT LIKE`，device → `LIKE`），通配串仍由服务层常量经 `#{}` 绑定；SELECT 增 `ISNULL(NULLIF(LTRIM(RTRIM(conf.Text6)),'&nbsp;'),'') AS areaGroup`；WHERE 增 `LEN(LTRIM(RTRIM(cal.StartWeek))) = 10 AND LEN(LTRIM(RTRIM(cal.EndWeek))) = 10` 形态守卫（实测第 9 条）。
- 同文件 L26-28 注释「会议室的占用由泛微 OA 会议模块自行管理」是已被本需求推翻的旧决策，须改写为两类同管并写明取词判据。
- `MeetingRowVo` 增 `areaGroup` 字段（对外契约只增不改，`COD-08`）。
- `MeetingQueryServiceImpl`：`listMeetings` / `listMine` 增 `category` 形参（取值复用 `IMeetingRoomService.CATEGORY_ROOM` / `CATEGORY_DEVICE`，**不另建第二套词**）；`toOccurrence` 按 category 分支——device 走 `ChamberDeviceTitle.of()` 原逻辑，room 取 `deviceName = trim(title)`、`location = areaGroup`；类别非法即抛，不兜默认（`COD-09`）。
- `MeetingController` `GET /meeting/mine`、`GET /meeting/occupancy` 增可选 `category` 参数，**缺省等价 device**，保证兰兰侧既有调用点零改动。
- `GET /meeting/rooms` 与 `/meeting/room/*` 台账面**一期零改动**（`category=room` 已实测可用，`ChamberDeviceTitle` 不会污染 room 行）。

### 1.2 token-service 侧

`backend/token-service/src/index.js`：

- 配置：`BOOKING_API_BASE_URL`（RuoYi 后端根，含 `/prod-api`；容器内禁写 `localhost`，按 `host.docker.internal` 或 LAN 地址给）、`BOOKING_ASSERT_SECRET`、`BOOKING_ASSERT_TTL_SEC`（`clampNum`，缺省 900）。三个键一律 `(process.env.X ?? "").trim()`，前两个留空即让相关端点回 **503 并明说缺哪个变量**（照 `PORTAL_DIRECTORY_URL` 的 fail-closed 口径）。
- `issueBookingAssertion(userName)` / `verifyBookingAssertion`：照 `issueInvite`/`verifyInvite`（L841/L859）的 `base64url + createHmac('sha256') + timingSafeEqual` 形态，**密钥独立，不与 `INVITE_SECRET` 混用**。零新依赖（只用 `node:crypto`）。
- `bookingSessionToken(actor)`：`POST {base}/identity/exchange`，信封 `{source:'livekit-assert', credential}`；RuoYi 约定「HTTP 恒 200、成败看 `body.code`」（同 `/api/portal-identity` 那段）。内存 `Map<normIdent, {token, at}>` 缓存，上游 401 时作废并**只重兑一次**。缺 `actor` 门户身份（`userName` 为空）时不给 401 了事，回 401 + 中文文案「会议室预约需从门户登录，请从内部门户进入」。
- `ruoyiGet(path, params, actor)`：照 `fetchPortalDirectory`（L4503）形态——`AbortSignal.timeout(8000)`、`Authorization: Bearer`、`code !== 200` 把 `msg` 透成 `{error}`、网络异常映射 502。
- `handlePlatform`（L5865）内新增只读分支，参数名与错误文案按本仓中文口径：
  - `GET /api/platform/room-bookings/rooms` → `/meeting/rooms`
  - `GET /api/platform/room-bookings/occupancy?from&to` → `/meeting/occupancy?category=room`
  - `GET /api/platform/room-bookings/mine?from&to` → `/meeting/mine?category=room`
  - `GET /api/platform/room-resources` → `/meeting/room/list?category=room`（**必须显式带 `pageNum`/`pageSize`**：`TableSupport.getPageDomain()` 缺省 10 行，实测台账仅 26 行，代理层固定按 `pageSize=200` 取全后原样透出）
- 新路由逐条登记进 `ENDPOINT_OF`（L469），否则指标静默并入 `other`。

### 1.3 livekit 前端

- `frontend/src/platform/routes.jsx` 五处同步：`import` 三个新页、`PLATFORM_PATHS` 增 `roomCalendar:'/room-calendar'`、`roomMine:'/room-mine'`、`roomAdmin:'/room-admin'`（**独立顶层段**，`resolvePageMeta` 用 `startsWith + find`，挂到 `/new-meeting/` 下会抢父页标题与 `light` 布局）、`NAV`「会议」组内追加三叶子（图标复用现成 `cal` / `people` / `dom`，不新增）、`PAGE_TITLE` 三条（均不带 `light`）、`<Route>` 三条。会议室管理叶子加 `adminOnly: true`。
- `api.js` 增只读函数，命名照 `list*` / `get*` 惯例：`listRoomResources()`、`getRoomOccupancy({from,to})`、`listMyRoomBookings({from,to})`；时间出参一律走既有 `fmtDay`/`fmtMDHM`，纯 `YYYY-MM-DD` 串原样输出不解析。
- 新文件 `pages/RoomCalendarPage.jsx`、`pages/RoomMinePage.jsx`、`pages/RoomAdminPage.jsx` + 一个 `pages/roombooking.css`（三条页面私有规则统一挂 `.plf .rb-*` 之下，前缀 `rb-` 未占用；不往 `platform.css` 加页面规则）。
- **周视图**：列 = 周一…周日（`dayjs` 未装 `isoWeek`，周一起始由手算 `getDay()` 偏移，不引入插件）、行 = 会议室（按 `areaGroup` 分组，黄姑山 / 滨江）、格内堆叠当日条（`HH:mm` 前缀 + 主题），今天之前的整列置灰。
- **日视图**：行 = 会议室，列 = 时间轴半小时栅格，绝对定位色块（借鉴 `pages/detail.css` 的 `.p-rail` 定位范式，这是本仓唯一现成的"时间轴占一段"先例）、当前时刻线分钟心跳、过去时段置灰。antd 只提供 `Segmented`（视图切换）与 `DatePicker`（日期导航），栅格自绘——与本仓「交互件用 antd、信息展示件自绘」的划界一致。
- **我的会议**：状态口径树（全部 / 即将开始 / 进行中 / 已结束）+ 按人过滤的预约列表；`vis` 类判定一律看服务端下发字段，前端不重算。
- **会议室管理**：`.tw > table.tbl` 台账表（名称 / 区域 / 容量 / 电话 / 描述 / 状态），筛选卡 `.toolbar > .flt-item`；一期只读，操作列留位不接。
- 三页共同约定：根 `<div className="page page-fit">`、主卡 `.card.fit` + `.card-bd.fit-body`、取数 `useResource(loader, [显式 deps])`、三态用 `components/PageState.jsx` 的 `Loading`/`Failed`（**必须带重试**）/`TableSkeleton`、弹层一律带 `POPUP_CLASS`、确认走 `ConfirmModal`、提示走 `toast`；`me.portal === null` 时渲染统一引导态而不是空表。
- 生效路径三步缺一不可：`docker compose -f infra/app/docker-compose.yml build plain-frontend` → `up -d plain-frontend` → `curl -s http://localhost:18080/ | grep -o 'index-[^"]*\.js'` 核对 hash；现象未变先核对右下角 `vX.Y.Z`。一期**不改** `frontend/version.json`（发版时才改，且须先读 `.trae/skills/livekit-release/SKILL.md`）。

### 1.4 一期验证

1. `mvn compile`（Java 侧）。
2. 身份桥手工验签链：本地用共享密钥签一枚断言 → `POST /identity/exchange` → 断言 `code=200` 且回 JWT；再用过期断言与错误密钥各验一次，断言被拒。注意该端点带按 IP 限流（60s / 10 次）。
3. `cd backend/token-service && node tests/test_room_booking_proxy.mjs`（新增）：起假 RuoYi，断言未配置→503、无门户身份→401、正常→转发载荷只含白名单参数；测权限的断言必须显式带假 `x-internal-token` 压掉注入旁路（`.trae/rules/project_rules.md` 第 7 节），否则 `internalBearerOk` 会让断言永久假绿。同时在 `.github/workflows/backend-regression.yml` 加 job。
4. 取数验证不依赖写库：**把日历日期导航回 2023-07-17 那一周**，核对「PIM周会」「车规器件产品周会」等按周行的逐周展开与 Text2 星期是否吻合；再导航到今天，确认空白态与文案。
5. `cd frontend && npm run build` 语法验证 → 重建 plain-frontend → 浏览器实测三页（周/日切换、日期导航、置灰、台账筛选、非管理员看不到会议室管理）。

## 二期：放开写入

1. **Java 写侧泛化**：引入一个类别档位对象（承载：标题匹配模式、周期词表、字段中文文案、周期附属位策略），`ChamberBookingServiceImpl` 新增带该档位的重载，**原 `addBooking(ChamberBookingBo)` 等公开签名一律不动、内部委托设备档**（`COD-08` 只增不改），其余 1600 行逻辑与全部 OA 写不变量（13 列乐观并发守卫、`CreateUserId` 归属守卫、`Text10/11/13` 必写、`'&nbsp;'` 占位、`StartWeek`/`EndWeek` 双编码、**不加 `@Transactional`**）原样继承。
2. `requireCycle` 会议室档放行 `weekly` → 「按周」；`applyDates` 增按周分支：`StartWeek = 区间起`、`EndWeek = 区间止`、`StartDate/EndDate` 只写 `HH:mm`、`Text2` 由 StartWeek 反推中文星期、`Text3` = 间隔；`deviceBookingScope` 加 `<choose>` 走 LIKE / NOT LIKE，各语句增 `titleMatch` 参数。
3. 新增 `MeetingBookingController`（`/meeting/booking`，POST / PUT / DELETE /`{key}` / GET `/conflicts` / GET `/{key}`），`@Log` 文案写"会议室预约"，不加接口级权限校验（`COD-13`）；改期与取消在 SQL WHERE 内置归属守卫，只允许操作本人登记的记录。
4. **`Text12` 的明确偏差**：会议室历史 25,769 条该列恒写「发送会议要求」，我们写 `&nbsp;`（与设备侧同构）。理由：该列语义是"已向与会人发出会议邀请"，本应用不发邀请，写它等于在库里留下没发生过的事实。此判断须写进 XML 注释。
5. token-service 增写分支 + `audit({action:'booking.create'|'booking.update'|'booking.cancel'})`；台账 CRUD/启停代理（`category` 由代理层锁定 `room`，不接受前端传入，防越界改设备台账）。
6. 前端登记表单 Modal：会议主题（必填，≤500）、使用人（复用 `core/ui/OrgPicker.jsx`，默认本人）、参与人（可选）、周期三档 + 日期区间 + 时刻区间、提交前 `/conflicts` 预览；改期/取消走 `ConfirmModal`，成功后 `res.reload()`。台账页接新增/修改/启停/删除（删除为物理删，Java 侧已有引用计数前置拒绝）。
7. 二期 OA 写验证只用**本应用自建的记录**做闭环（建档 → 查库逐列比对 → 改期 → 取消），不动任何存量行。

## 配套动作（COM-01，须显式执行）

| 项 | 动作 |
| --- | --- |
| Nacos | `deploy/nacos/{test,prod}/silan-public-page.yml` 私有层回写 `identity.livekit-assert-secret`；**AI 只回写仓库基线，平台侧发布由人工**（`EXE-05` / `BE-19`），发布后逐环境 `GET /nacos/config` 回读比对 |
| livekit 环境变量 | `backend/token-service/.env.example`、`infra/app/.env.example`、`infra/app/docker-compose.yml` 的 `token-service.environment` 三处同步新增键，并重建 token-service 容器 |
| PostIn 登记 | 二期新增写接口按项目惯例经 `/postin/api/push` 登记（一期只读接口不属"写接口"，不登记） |
| RuoYi 菜单 / 权限字符 SQL | **无需产出**：三页不在 RuoYi 前端，无 `v-hasPermi` 消费方，服务端接口按 `COD-13` 只校验登录态。此判断须在收尾时写明，避免自查第 13 项误判 |
| 文档同步（DOC-01） | 须改：`docs/capabilities/external-identity-sso.md`（新增 source 一节，写明"只加一个验证器类与一段配置，映射与签发链路不变"的实例）、meeting 能力篇（"本模块只展示设备预约"的表述已不成立）、会议室能力篇补 livekit 侧消费端；`silan-public-page/README.md` 能力索引相应条目同步 |

## 风险与前提

1. **必须从门户进入**：无 `lm_portal` 会话的人（直连 livekit 域名）三页只能看引导态，写侧更完全不可用。这是身份桥的固有前提。
2. **OA 身份解析**：`resolveCurrentOaUser()` 按 Account → RealName → Nacos 兜底三段匹配，命中失败时「我的会议」静默返回空列表（存量口径，不改）。门户管理员账号在 OA 无对应记录时走兜底，会看到兜底那个人的日程。
3. **台账筛选落在前端**：`/meeting/room/list` 只按 category 过滤，实测总量 26 行，一期一次取全后前端按名称/区域/状态筛选。这与本仓「筛选/分页必须在服务端」的约定相悖，属数据量前提下的有意例外，须在代码注释里写明总量判据；日后该表变大应改为服务端筛选。
4. **停用资源的历史预约**：读侧刻意不 join `Active`（停用不该让历史消失），但写侧 `deviceBookingScope` 要求 `conf.Active='1'`，两者口径不同是既有存量事实。会议室管理页停用某间房后，该房历史预约仍可见、但改期/取消会被拒。二期须把这个报错文案做准确（提示"该会议室已停用"），不改判据。
5. 共享密钥轮换：一期先按"单密钥、改值需人工双侧同步"实现，不做 keyId 双活。

## 完成前自查（收尾报告须逐项给出）

分支实测（`git branch --show-current` 两仓）、`mvn compile`、`node tests/test_room_booking_proxy.mjs`、`sh scripts/check-changes-before-commit --staged`（Java 侧）、`cd frontend && npm run build`、文档一致性脚本（macOS 下需 `pwsh`，不可用时按第 24 项"命中只提醒开发者、不阻断提交"处理并写明）、以及 DOC-01 / COM-01 / EXE-11 三段声明与已加载规范清单。**不执行任何 `git commit` / `git push`**（提交与推送由开发者发起）。
