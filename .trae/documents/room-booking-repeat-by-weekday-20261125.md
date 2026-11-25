# 会议室登记：把「按天」换成「重复 + 勾选星期几」

## Context

「登记会议」弹窗（[RoomBookingFormModal.jsx](file:///Users/apple/Projects/silan/livekit_meeting/frontend/src/platform/components/RoomBookingFormModal.jsx)）的周期只有「无 / 按天」两档，而「按天」是**区间内每一天**都占（[expandRow](file:///Users/apple/Projects/silan/livekit_meeting/backend/token-service/src/roomBookingLogic.js#L356-L404) 逐日无差别铺开）。于是想订「每周一、三、五例会」的人只有两条烂路：把周末一起占下，或者按周几分好几次登记、日后分几次取消。

用户裁定做成两档：**「无」/「重复」+ 勾选星期几**，日期区间仍由已有的起始/截止日期给，落在哪几天 = 区间 ∩ 勾选的星期。全选 7 天即原来的「按天」，所以旧的那一档并进来、不另立第三档。

关键约束：`dbo.meeting_booking` 的 **DDL 不归本仓**（归 silan-public-page 的 Bytebase 工单，见 [roomBookingStore.js 文件头](file:///Users/apple/Projects/silan/livekit_meeting/backend/token-service/src/roomBookingStore.js#L10-L15)）。v2.35.0 加周期时因此没有另开 `cycle_type` 列，而是**借用 `repeat_type`，且只在 `oa_booking_id < 0` 的本侧负号行上生效**（判据焊死在 [isDailyRow](file:///Users/apple/Projects/silan/livekit_meeting/backend/token-service/src/roomBookingLogic.js#L325-L329)）。本次沿用同一招，把星期集合编进那一列，**零 DDL、零 SQL 文本改动**。

## 一、存储编码（`repeat_type`，仅本侧负号行）

| 值 | 含义 |
| --- | --- |
| `0` | 无（跨天即连续占用，与镜像行同语义）——不变 |
| `1` | 重复且**全选 7 天** = 原来的「按天」——不变，老行原样可读 |
| `128 \| mask` | 重复且只占勾选的星期；`mask` 的 bit0=周一 … bit6=周日（`1..126`） |

- 全选时**归一写成 `1`** 而不是 `255`，让新旧行在同一张表里形态一致。
- 读取端一律先过「仅负号行 / 待登记虚拟行」那道守卫（现 `isDailyRow` 的 `oaBookingId` 判据），泛微哪天搬来 `repeat_type ∈ [128,255]` 的镜像行也不会被误读。
- 同步脚本不会碰这些行：`scripts/sync-ecology-bookings.mjs` 的更新/插入按 `(oa_booking_id, oa_room_id)` 等值匹配泛微正编号，软下架那条带 `oa_booking_id > 0` 守卫（L447），故本侧负号行恒不命中。

## 二、后端 `backend/token-service`

### `src/roomBookingLogic.js`（纯函数，全部可单测）

- 常量补：`CYCLE_REPEAT = "repeat"`（保留 `CYCLE_DAILY = "daily"` 兼容旧前端包）、`REPEAT_MARKER = 128`、`WEEKDAY_MASK = 127`、`DOW_COUNT = 7`。
- 新增 `weekdayIndex(epochDays)` = `((n + 3) % 7 + 7) % 7`，`0 = 周一`；锚点写进注释（1970-01-01 是周四）。与前端已导出的 `WEEK_HEADS`（[roomBookingShared.jsx:46](file:///Users/apple/Projects/silan/livekit_meeting/frontend/src/platform/pages/roomBookingShared.jsx#L46)，本就是周一→日）**同序，不需要第二张表**。
- 把 `isDailyRow` 扩成 `recurrenceOf(row)` → `{ kind: "none" | "daily" | "weekly", weekdays: number[] }`，守卫照旧；`expandRow`（L374-377 那圈循环）在 `weekly` 时跳过未勾选的星期，日条目多带一个 `weekdays` 字段。
- `cycle` 文本仍只产 `"无" / "按天" / "按周"`：**全选沿用「按天」这个串**，这样前端那两处 `it.cycle === "按天"` 分支与真库回归里的断言不必跟着改措辞。
- `normalizeBookingForm`（L472）：
  - 认 `cycle ∈ {none, daily, repeat}`；`daily` ≡ `repeat` + 全选；`repeat` 且 `weekdays` 为空 → 抛「请勾选至少在星期几重复」（认错值不回落成「无」这条既有口径不变）。
  - `weekdays` 收数组、逐项取整、必须落在 0..6、去重；`cycle !== "repeat"` 时不参与。
  - 新增一条硬判据：**区间 ∩ 勾选星期 = 空集就拒单**（例如起始=截止=周日却只勾了工作日）。不挡的话会落一条永不可见的行——日历不画、「我的会议」没有，只能在库里删。
  - `repeatType` 由 `weekdays` 算出（全选→1，子集→`128|mask`）；`bookingRowForExpansion` 已经带 `repeatType`（L601），所以**冲突预检与日历读自动同源**，无需另改。
- **`planFreeDays` 的归并规则必须一起改**（L673-685）：现在是「相邻自然日才并段」，按周的勾选日天然不相邻 → 一次登记会被拆成 N 条单日行，取消退化成逐日取消。改成「两个空闲日之间不存在**被占的 own 日**就并段」：对 daily/none 与原规则等价（own 日覆盖整个区间，中间日若被占原规则也断），对 weekly 才正确。这条改动要靠现有 [9c] 那 4 条断言回归等值性。

### `src/roomBookingStore.js`

SQL 一条都不改（`@repeatType` 早就是参数）。只把 `SQL_INSERT_BOOKING` 上方那段解释周期取值的注释（L339-344）补上 `128|mask` 这一档与「仅负号行」守卫。

### `src/index.js`

- `dbBookingConflicts`（L4967）回包补 `weekdays`，给预检弹窗措辞用。
- `dbBookingAdd`（L5013）不改结构：默认 `segments` 仍是整段一条（L5019），weekly 天然只落一行；只有跳天登记才按 `freeSegments` 多段。
- 登记成功那句 toast 的「N 天内每天」按 `weekdays` 改写（前端 `runAdd` 拼，后端回包不变）。

## 三、前端 `frontend/src/platform`

### `components/RoomBookingFormModal.jsx`

- `CYCLE_OPTIONS` 改两档：`无` / `重复`；state 加 `weekdays`，**默认全选**（= 老「按天」，肌肉记忆不废）。
- 选「重复」时在周期栏下展开一行 7 枚星期 chip，直接复用已有样式 [`.chip` / `.chip.on`](file:///Users/apple/Projects/silan/livekit_meeting/frontend/src/platform/platform.css#L375-L377)（不新增 CSS、不引 antd `CheckableTag`）；行尾三枚快捷：`每天` / `工作日` / `清空`。
- 一行**即时预览**（这是这次可用性上最关键的一条，别省）：`共 12 天 · 首场 11-30 周一 · 至 12-26 周六`，勾了周末再补 `（含周末 4 天）`。默认全选会把周六周日一起占下，光看两个日期框是反应不过来的，这行字就是那个刹车。
- 截止日期：仍只在「重复」下必填、灰/亮与收口逻辑不变（`setBegin`/`setCycle` 那两处判据从 `daily` 改成 `repeat`），**不自动往外铺**，按用户给的区间算。
- 校验与红字落栏：`weekdays` 空 → 落 `cycle` 栏；区间内一天都没有 → 同样落 `cycle` 栏；`fieldOfError` 补认新增的那两句。
- 预检触发条件从 `cycle === "daily" && 跨天` 改成 `cycle === "repeat" && 跨天`（L284）。
- `buildBody` 带 `weekdays`；`api.js` 的 JSDoc（L564/L577）同步改成 `cycle: 'none' | 'repeat'` + `weekdays?: number[]`（0=周一）。

### `components/BookingConflictDialog.jsx`

L93 那句「每天 {slot}」按 `plan.weekdays` 改成「每周一、三、五 {slot}」/「每天 {slot}」。逐日表不用动——`plan.days` 本来就只装展开出来的 own 日，按周时自动只列勾选的那几天。

### `pages/roomBookingShared.jsx`

- L419-426 详情那行：`按周` 时印「按周 · 周一、周三、周五 · 区间内每个勾选的星期都占这一段，取消连同整段一起退」。
- L490-493 取消确认那句「它所属的那一整段**连续**日期」对按周不成立（段里夹着不重复的日子），改成按「区间内所有勾选的星期」表述。

## 四、测试

- `backend/token-service/tests/test_room_booking_logic.mjs`：新增一组「按星期重复」——`weekdayIndex` 锚点（2026-11-23=周一）、子集展开只落在勾选日、全选归一成 `repeat_type=1`、镜像行即使 `repeat_type=129` 也不认（守卫不松）、`weekdays` 空/越界拒绝、区间 ∩ 勾选 = 空集拒绝、老包 `cycle:"daily"` 仍等价全选、跨月按周跳天登记只拆两段（钉新的归并规则）。
  同时改 [9c] L396-399：那条拿 `cycle:"weekly"` 断言「认错值不回落」的用例换成 `"monthly"`，意图不变（`weekly` 现在是合法词，不能继续当反例）。
- `backend/token-service/tests/test_room_booking_db.mjs`：照第 8 组（L397-466）的写法补一组真库——按周登记**落 1 行**、occupancy 回读 `cycle === "按周"` 且 `weekdays` 齐、其中一天被占 + `skipOccupied` 后只落 2 段且每段名单齐全、取消一段不影响另一段。
- 跑法：`cd backend/token-service && node tests/test_room_booking_logic.mjs`；真库那条必须 `DB_HOST=127.0.0.1` 且 `portal-db-relay`(18435) 在跑（[project_rules.md §7](file:///Users/apple/Projects/silan/livekit_meeting/.trae/rules/project_rules.md)）。

## 五、本地验证（按用户要求，前端改动一律重建容器）

1. `cd backend/token-service && node tests/test_room_booking_logic.mjs`
2. `DB_HOST=127.0.0.1 node tests/test_room_booking_db.mjs`
3. `cd frontend && npm run build`
4. `docker compose -f infra/app/docker-compose.yml build token-service plain-frontend` → `up -d token-service plain-frontend`
5. `curl -s http://localhost:18080/ | grep -o 'index-[^"]*\.js'` 的 hash 与本机 `frontend/dist` 一致
6. 页面走四条：全选（=每天）登记 5 天 → 日历五格；只勾周一三五跨 4 周 → 日历只画 12 格、预览行说 12 天、详情卡写「按周 · 周一、周三、周五」；起始=截止=周日而只勾工作日 → 当场红字拒绝；勾满其中一天被占 → 预检弹窗按周措辞、点跳天后库里两段、取消一段另一段仍在。

## 六、上线顺序与风险

- **后端必须先发**：新前端发 `cycle:"repeat"`，老后端会判「预约周期只能是「无」或「按天」」。反向（老前端 + 新后端）安全，`daily` 仍被接受。
- `repeat_type` 是泛微镜像列的借用：本方案把新语义继续锁在负号行上，镜像行不受影响；但若将来有别的系统直接读 `meeting_booking` 并按泛微自己的重复语义解释这一列，会与本侧不一致——发版时把这条补进 [README 的「预约日历」段](file:///Users/apple/Projects/silan/livekit_meeting/README.md) 与 `.trae/skills/livekit-release/SKILL.md` 的会议室三页核对项（现在那里只记了 0/1 两档）。
- 本次不动 `backend/token-service/sql/portal-meeting-schema.sql`：那是门户结构的抄件，`repeat_type` 在本侧的自定义取值不是门户的事实，写进去会让人以为改列要跟门户工单。
- 版本号与 tag 等真正发版时按 `livekit-release` 从提交历史推导（当前页面显示 v2.36.0），本轮只做本地验证、不发布。
