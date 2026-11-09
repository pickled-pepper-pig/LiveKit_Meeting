# 纪要「出席人」支持编辑（超管 + 主持人）

## Context

纪要详情页右侧「会议信息 → 出席 (N)」目前是**只读**的，而且不是"暂时没做"——平台层主动把它掐掉了：`POST /api/platform/minutes` 显式 `delete payload.attendees`（[token-service/src/index.js:6080](file:///Users/apple/Projects/silan/livekit_meeting/backend/token-service/src/index.js#L6060-L6106)），`PUT` 的字段白名单也不含它。名单只能靠两个来源：建档时的手填 + 散会后由入会台账自动并入。

这带来两类没法自助修复的事故：

1. **该在的人不在**。门单是阅读权的基准集合（[minuteVisExpr](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L772-L785) 只认门单与显式授权，**不认入会台账**），名单漏一个人，他就读不到自己参加的会。刚修掉的 DisplayName 截断事故（#247）正是这一类：王狄与王婷凤塌成同一个"王"。
2. **不该在的人在场**。设备共用、测试账号、代开会，都会让台账把一个实际没参与议题的人并进门单，从而给了他正文阅读权。现在没人能撤。

目标：超管与该场主持人能在详情页增删出席人，删即收回阅读权，且人工剔除不被后续的自动合并无声推翻。

## 已确认口径

| 项 | 决定 |
|---|---|
| 能力范围 | 只增删出席人；主持人行固定为会议主持人且不可删；不开放改 Role/Dept/CompanyKey |
| 加人来源 | 只能从门户组织架构选（天然带工号）；不允许手输外部人名 |
| 删除语义 | 收回阅读权 + 同时撤销该人在这篇上的显式授权 |
| 与自动合并冲突 | **人工剔除优先（钉住）**：merge 不得把被剔除者捞回来；提供"恢复"入口 |
| 展示 | 出席区仍是头像条，但数据补齐工号/部门；点开弹窗复用会中「邀请他人参会」那套左部门树 + 右姓名/工号列表 |

## 核心设计：`Source` 加第三态 `excluded`

`Source` 现在只有 `manual` / `joined`。新增 `excluded` 表示"人工剔除"，**保留行而不物理删**——行存在本身就是钉子，天然带着姓名/工号/部门，恢复只需改回 `manual`，不需要新表、不需要乐观锁。

三态转换（键 = `(MinuteId, Name)` 唯一约束 `UQ_MA_Minute_Name`）：

- `∅ → manual`（选人加入）、`∅ → joined`（merge，语义不变）
- `manual | joined → excluded`（删除；服务端 `WHERE Role <> N'host'` 硬挡主持人行）
- `excluded → manual`（恢复，或把同一人重新选进来）
- 禁止 `manual ↔ joined` 互转：`Source` 现在同时承担"来源事实"和"是否被剔除"，改它会丢掉事实
- 重新选入落 `manual` 而非 `joined`：写 `joined` 等于伪造台账依据
- **删除/恢复按行主键 `Id`，不按姓名**：表结构只能表达同名一人，按姓名删会把 A 的钉子钉到 B 上。同名命中 excluded 行走"恢复"并覆写工号

## 影响面：6 个必改位点 + 3 个刻意不改

漏掉任何一处"必改"，后果分别是「已剔除的人还在名单上」或「删了权限还在」。**只加 `AND Source <> N'excluded'` 这一处条件，不改判定逻辑本身。**

必改（[audio-gateway/src/persistence/sqlServerStore.js](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js)）：

1. `minuteVisExpr` 的 `EXISTS(MinuteAttendee va ...)` [#L776-L777](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L772-L785) — 否则删了人他还看得见正文。**这条就是"收回阅读权"的全部实现**。
2. `minuteDerivedCols` 的 `AttendeeCount` [#L1006-L1007](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L1004-L1007)（已核实无 Source 过滤）— 否则「出席 (N)」读数虚高；列表页与详情同源（`getMinuteDetail`、`listMinuteRows` 都读它）。
3. `role=mine` 的收敛条件 [#L911](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L911) — 否则被剔除者仍能在"与我有关"里看到这场，泄露归属。
4. `listMinuteRows` 当页名单子查询 [#L3382-L3386](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L3382-L3386) — 否则列表头像/悬浮名单仍显示被删者。
5. `listAccessRequests` 的可见范围与随单名单 [#L4221-L4222](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L4221-L4245)、[#L4243-L4245](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L4243-L4245) — 后者的姓名集合被 token-service 的 `canDecide` 直接拿去比姓名。
6. **`decideAccessRequest` 的 `Can`** [#L4400-L4403](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L4398-L4410)（已核实无 Source 过滤）— **最容易漏、后果最重**：不修的话，被剔除的人仍能自己批准自己的查阅申请，等于"删了反而给了他一条提权路径"。

刻意不改：

- `mergeMinuteAttendeesFromParticipants` 里 `SELECT Name FROM MinuteAttendee` 那行 [#L4101](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L4098-L4113) — **必须让 excluded 的姓名继续进 `rosterNames`**，理由见「最大风险」。
- `getRoomAccess` 的 `Joined` [#L3524-L3527](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L3521-L3527) — 那是"他确实进过这间房"的事实，与授权无关，不该被剔除影响。
- `createOrUpdateMinute` 建档路径（走 `curated=true`）— 建档显式写某人时复活 excluded 是正确语义。

`getMinuteDetail` [#L3636-L3638](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L3636-L3640) 刻意**读全量**，返回体拆成 `attendees`（非 excluded）+ `excludedAttendees`，保证 `attendeeCount === attendees.length` 恒成立。`excludedAttendees` 只随详情返回、且前端只在 `canEditAttendees` 为真时渲染——避免对外广播"某人被从名单里除去"这件事。

## 服务端方法

`setMinuteAttendees(code, { add, removeIds, restoreIds, actor, actorEmployeeId, isAdmin })`
→ `{ ok, code, added, removed, restored, revokedGrants[], attendees, attendeeCount }`

**收增量，不收全量覆盖**：`MinuteAttendee` 没有任何版本列，全量覆盖 = 后保存者整片抹掉前者的改动且系统无法察觉。增量以行主键为单位，两人加不同的人互不覆盖、删同一人第二次影响 0 行——这是无乐观锁表上唯一能得到的合流语义。diff 在前端算（只有它知道基线），服务端逐条落库、绝不重算。

单事务内（照 `decideAccessRequest` 的 `new sql.Transaction(pool)` 写法 [§L4390](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L4390)）：

1. `UPDATE ... SET Source = N'excluded' WHERE MinuteId=@mid AND Id IN (...) AND Role <> N'host'`，`OUTPUT deleted.Name, deleted.EmployeeId`
2. 对每个被剔除者撤销显式授权：**复用既有形态** [`revokeAccessGrant` §L4586-L4606](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L4582-L4610) —— 注意 `Meet_AccessGrant` **没有 RevokedAt 列**，撤销就是物理 `DELETE g` + `OUTPUT` 补一条 `access_revoked` 收件箱通知（这是被撤销人收到通知的唯一数据源，不能省）
3. `restoreIds` → `excluded → manual`
4. `add` → 命中同名 excluded 行走 UPDATE（覆写 EmployeeId/Dept/UserId，**不碰 Role**）；否则 INSERT `manual`/`attendee`

**服务端必须独立复验 `add`**：按 `employeeId` 反查门户目录核验姓名。名单是授权基准集合，不核验等于允许"自报一个人名就给他发阅读权"——这比原来的 bug 更糟。

加入 `_upsertAttendees` 吗？不复用：它的 `curated=true` 分支 [#L3278-L3283](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L3272-L3288) 会**无条件覆盖 Role**，而本方法必须保住 host 行的 Role；且它两支都没有按主键定点改 Source 的能力。

审计：`audit(req, { action: "minute.attendees.update", target: code, detail: "+王狄(SL107797) -李四#3 恢复:赵六 撤权1人" })`（复用 [gateway index.js 的 audit 封装](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/index.js#L539)）。

## 端点与闸门

- **gateway 内部**：`PUT /minute/:code/attendees`。白名单数组 [#L1610](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/index.js#L1601-L1620) 要加 `attendees`；确认已被 `PLATFORM_PATH_RE` [#L646](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/index.js#L646) 覆盖（漏了是 `DB_ENABLED=false` 下的 TypeError 带崩网关，不是 503）。
- **token-service 公开**：`POST /api/platform/minutes/:code/attendees`。不用 PUT/DELETE：与 [§L6528-L6531](file:///Users/apple/Projects/silan/livekit_meeting/backend/token-service/src/index.js#L6528-L6531) 同一条理由——带 body 的 PUT 会被部分代理静默丢掉。正则分支放在 `minuteMatch`（:6109）之后、`regenMatch`（:6216）旁。
- **新闸门 `attendeeEditPermissionOf(detail, actor)`**（紧挨 `editPermissionOf` 放，**不与它共用**）：① `actor.isAdmin` 直通 → ② 无 viewer 即 false → ③ 主持人按**工号优先**（两侧都有工号才比工号，任一侧缺席才回落姓名，与 `personMatch` [#L768-L770](file:///Users/apple/Projects/silan/livekit_meeting/backend/audio-gateway/src/persistence/sqlServerStore.js#L768-L770) 同语义）→ ④ 否则 403。

  为什么不复用 `editPermissionOf`（[:6767-L6777](file:///Users/apple/Projects/silan/livekit_meeting/backend/token-service/src/index.js#L6767-L6777)）：它额外放行 creator / recorder / **任意出席者本人**。名单是权限基准集合，让出席者改名单 = 让他给别人发授权，是明确的提权面。现有那个函数还只用 `detail.host === viewer` 纯姓名等值，改名即失位。
- 判定顺序：`needActor()` → 取详情 → `vis==='none'` 404 → **闸门在前** → `vis!=='full'` 403（防盲改，同 [:6161-L6167](file:///Users/apple/Projects/silan/livekit_meeting/backend/token-service/src/index.js#L6161-L6167)）→ 转白名单 `{add, removeIds, restoreIds, actor, actorEmployeeId, isAdmin}`，**丢弃 body 里一切同名字段**（照 :6074-6080 的做法）。
- capability：在 [:6146-L6152](file:///Users/apple/Projects/silan/livekit_meeting/backend/token-service/src/index.js#L6146-L6152) 与 `canEditContent` 并列返回 `canEditAttendees`。前端不自己判权限。

## 前端

**抽 `frontend/src/platform/components/OrgPicker.jsx`**，不给 InviteDialog 加 `mode`：后者的 tabs / `inviteNotify` / `room,showState,invite` 都与选人无关，加模式会把 280 行变成条件树，而且两边弹窗容器本就不同（`.modal` vs antd `Modal className="plf"`）。

- 搬 [InviteDialog.jsx](file:///Users/apple/Projects/silan/livekit_meeting/frontend/src/meeting/InviteDialog.jsx) 的 `collectDeptIds`/`findDept`(:14-29)、`DeptNode`(:31-50)、`visibleUsers`/`deptTree`(:93-118)、左树 + 右列表 + 全选(:194-244)；props `{depts, users, picked, onChange, excludeKeys, max}`。InviteDialog 改为引用它，**只留一份实现**。
- 数据源不变：`fetchOrgDirectory`（[core/api/joinToken.js:147](file:///Users/apple/Projects/silan/livekit_meeting/frontend/src/core/api/joinToken.js#L143-L168)，模块级缓存），无服务端搜索、过滤在客户端。
- **样式是唯一真障碍**：`.inv-*` 全在 [index.css](file:///Users/apple/Projects/silan/livekit_meeting/frontend/src/index.css) 走深色令牌 `--fg/--muted/--border/--accent`，而 `platform.css` 的 `.plf` 没重定义这四个 → 直接搬进平台页是白底配近白字。在 platform.css 末尾补一组 `.plf .inv-*` 覆写，改用 `--t1/--t2/--t3/--line/--panel-2/--pri`，覆盖 `.inv-modal/.inv-tabs button(.on)/.inv-close/.inv-scroll/.inv-col-title/.inv-search/.inv-dept-row(.on,:hover)/.inv-caret/.inv-dept-name/.inv-user-row(:hover,.on)/.inv-user-dept/.inv-all/.inv-chip/.inv-picked/.inv-picked-hint/.inv-tip(.inv-err)`。
- 出席区 [#L960-L971](file:///Users/apple/Projects/silan/livekit_meeting/frontend/src/platform/pages/MinuteDetailPage.jsx#L960-L971)：pill 上补工号/部门（详情已返回 `employeeId`/`dept`/`source`，前端一直没渲染），标题右侧挂"编辑"（仅 `canEditAttendees`）。
- 编辑弹窗自上而下三块：**当前出席**（host 行无 × 且 title 写明"主持人固定为会议发起人"）、**已剔除（N）**（带"恢复" + 一行说明"不会被入会台账加回"）、**OrgPicker**。保存走 `toast.success` + `res.reload()`（照 [`saveMeta` §L2324-L2343](file:///Users/apple/Projects/silan/livekit_meeting/frontend/src/platform/pages/MinuteDetailPage.jsx#L2324-L2343)），403 走 [`handleWriteError` §L2248](file:///Users/apple/Projects/silan/livekit_meeting/frontend/src/platform/pages/MinuteDetailPage.jsx#L2248-L2255)。
- 删除二次确认（`ConfirmModal` `danger`，**必须 `className="plf"`**）文案要素：姓名 + 工号｜"他将立刻读不到《标题》正文，退回到仅目录"｜"对该人的单独查阅授权一并撤销"｜"下次合并入会名单不会加回，可在「已剔除」中恢复"｜若 `source === 'joined'` 追加一句"入会台账仍记录他到场，只是不再据此授权"（这是事实，藏起来反而会让人以为删干净了）。

## 验证

新增 `backend/audio-gateway/tests/test_attendee_exclude.mjs`：

- 免库源码断言：上述 6 个必改位点**各一条** `Source <> N'excluded'` 的存在性断言。这类断言丑，但漏改一处是权限事故，值得钉死。
- 连库断言（`cd backend/audio-gateway && DB_HOST=127.0.0.1 node tests/test_attendee_exclude.mjs`，中继 18434 需在跑）：
  - (a) 建档 → 塞 MeetingParticipant → merge → 剔除 → **再 merge**：断言 `ok === true`（不 500）且该姓名仍**恰好 1 行、`Source='excluded'`**、`added === 0`
  - (c)(d) 同一份数据上 `getMinuteDetail`：剔除前 `vis === 'full'` → 剔除后 `!== 'full'` → 恢复后 `=== 'full'`
  - `attendeeCount === attendees.length` 且 `attendees` 内无 `source==='excluded'`
  - 剔除后他自批自己的查阅申请 → 403

新增 `backend/token-service/tests/test_attendee_edit_authz.mjs`：

- (b) 出席者本人、creator、recorder 调该端点 → 403。**headers 必须显式带一个假的 `x-internal-token`** 压掉 `tests/lib/internal-auth.mjs` 注入的真令牌（照 `test_recording_sharing_e2e.mjs:88` 的 `NO_BYPASS`），否则各闸门第一行旁路会让断言永远"通过"——它测的是旁路，不是闸门。
- 自报 `?isAdmin=1` 不生效；`hostEmployeeId` 匹配而姓名不匹配 → 200（证明工号优先真的在工作）。
- 伪造 add：传一个门户里查无此工号的 `employeeId` → 拒绝。

端到端（本机）：`scripts/status.sh` 确认 `db-relay` 在跑 → 改完前端必须 `docker compose -f infra/app/docker-compose.yml build plain-frontend && up -d plain-frontend`（dist 烧在镜像里，只跑 `build-frontend.sh` 页面不变）→ `curl -s http://localhost:18080/ | grep -o 'index-[^"]*\.js'` 比 hash → 强刷核对右下角 `vX.Y.Z`。用 #247 或 #317 实测：加人、删人、恢复、以出席者身份被拒。测试造的会议跑完调 `deleteMeetings` 清掉，别留在纪要管理库列表里。

## 最大风险点

**为了让 merge 不复活 excluded，顺手给 `:4101` 那条 `SELECT Name FROM MinuteAttendee` 加 `Source <> 'excluded'`**。加了之后 merge 认定"名单里没此人"→ 走 INSERT → 撞 `UQ_MA_Minute_Name` → 端点 500；而 [token-service:5531](file:///Users/apple/Projects/silan/livekit_meeting/backend/token-service/src/index.js#L5529-L5534) 对 merge 失败只 `console.warn`、不回滚正文，于是症状退化成"每次生成完名单都没合并、新入会者全体没有阅读权"，日志里仅一行 warn。这正是项目规则第 1 条那种"症状误导到别处"的故障。

提前锁住：上面连库用例 (a) 的复合断言——`merge 返回 ok === true` **且** 该姓名仍 1 行且 `Source='excluded'`。它同时封住"复活"与"撞索引 500"两个方向，任何把 excluded 挡在 `rosterNames` 之外的实现都会当场红。

## 范围外

- 改 Role / Dept / CompanyKey；手输外部人名（已确认不做）
- `meet_` 台账 `DisplayName` 那个库外写入方仍未定位，本次只是让门单不再依赖它（读侧加固已在上一轮完成）
- 服务器（`ServedBy='portal'`）生效需另走发版：动手前必须先读 `.trae/skills/livekit-release/SKILL.md` 从提交历史推 SemVer，版本号只改 `frontend/version.json`
- 本计划不含任何 git commit / push
