// 内部门户库（SilanPortalTest）里泛微 e-cology 会议室与预约镜像的数据访问层。
//
// 读: dbo.meeting_room + dbo.meeting_room_local（台账合并结果）、
//     dbo.meeting_booking + dbo.meeting_booking_member（预约与参与人镜像）。
// 写: dbo.meeting_room_local 全部列；dbo.meeting_booking(+_member) 只写本平台自己登记的行。
//     镜像列每轮被同步任务整行覆盖，把内容写进镜像列等于写一份活不过下一轮同步的数据 ——
//     预约侧之所以还能写这两张表，靠的是「本平台的行一律取负数预约编号」+「同步脚本的下架语句
//     豁免负数行」这一对前提，两条都写在 SQL_INSERT_BOOKING 的注释里，改任何一条前先读它。
//
// 【本表所有权与 DDL 边界】四张表的 DDL 归 silan-public-page 的 sql/system/meeting/ 与
// Bytebase 工单，本文件对门户库只产出查询与上述 INSERT / UPDATE，不产出任何 DDL。表结构变了必须由
// public-page 侧发起并同时通知本仓 —— 那侧的统一资源
// 台账视图与园区码补算任务、本仓的这些语句与两个同步脚本，共用的是同一份 schema。本仓另在
// sql/portal-meeting-schema.sql 存有一份结构副本，用途只有两个: 门户库整体重建或新搭联调库时
// 一次性建表、改列后比对列形态; 它不是变更单。
//
// 【判据的唯一实现】下面的 SQL 逐字移植自 silan-public-page 的
//   src/main/resources/mybatis/meeting/EcologyRoomMapper.xml
//   src/main/resources/mybatis/meeting/EcologyBookingMapper.xml
// 台账写侧的形态判定移植自该仓 project/meeting 下的 EcologyRoomServiceImpl.java。上面三个路径是
// **历史出处**——那三条接口、两份 XML 与对应实体已随该仓的代理链路一并摘除(2026-11-24)，因此
// 本文件与 roomBookingLogic.js 是这套判据在生态里的唯一存放处: 改这里就是改判据，不再有
// 「另一份要同步改」的对象，也就不会再出现两页面对同一间房给出两个答案那种分歧。
// 仍然成立的是上一段的 schema 共同消费方关系，改列要通知本仓这件事没变。
//
// 【移植时的三处非判据改动，逐条列在这里而不是藏在代码里】
//   1) `#{x}` 写成 `@x`: MyBatis 与 tedious 的参数占位写法不同，参数一律绑定、不做字符串拼接;
//   2) 标量查询补列名(`COUNT(1) AS n`、`ISNULL(MIN(...), 0) AS minid`): 对侧 resultType="int"
//      按值取单列，mssql 的 recordset 按列名取值，没有名字就拿不到那一个数;
//   3) countRoomByName 的「排除自身」条件写成 `(@excludeRoomId IS NULL OR ...)`，对侧用 <if>
//      决定生不生成那段条件 —— 两种写法对「排除/不排除」给出同一行集，这里选常量文本而不是
//      动态拼 SQL，少一处能按入参变化的查询文本(计划缓存也更稳)。
// 除这三处外，语句正文与那两个移植源在移植当时做过逐字等值比对（空白折叠后 12/13 条等值，剩下
// 1 条即上述第 3 处）。比对输入的 XML 现已不存在，那次比对的结论记在
// .trae/documents/room-booking-direct-db-cutover-20261124.md 的阶段 3。
//
// 【与 audio-gateway 的持久化层刻意相反的错误策略】sqlServerStore 那边「永不 reject、降级返回
// 安全默认值」是对的——持久化故障不该打断实时字幕。这里不行：查询失败必须抛，由路由层映射成 502。
// 理由是这一层的产物是「今天有哪些会、有哪几间房」，降级成空清单会被读成「今天没有会」，
// 用户据此把会议室放给别人；而 502 会让人去查链路。宁可报错，不可编造空态。
import sql from "mssql";

/** 台账写侧的业务拒绝(与读侧同一档: 路由层回 400 + 本条 message), 文案与 Java 端逐字一致 */
export class RoomLedgerParamError extends Error {
  constructor(message) {
    super(message);
    this.name = "RoomLedgerParamError";
    this.status = 400;
  }
}

/** 启用标志('1') / 停用标志('0'); 该两档取值的判据见 sql/portal-meeting-schema.sql 里 oa_status 那一列 */
const ACTIVE_ON = "1";
const ACTIVE_OFF = "0";

/** 照片直链的分隔符与允许的协议前缀: 本列直接进 <img> 的 src, 相对路径在本平台的页面里无根可依 */
const IMAGE_SEPARATOR = ",";
const IMAGE_URL_PREFIXES = ["http://", "https://"];

/** 容量封顶(单位人): 台账实测最大 200 人, 越界即视为把工号或日期填错了格子 */
const CAPACITY_MAX = 999;

/** 文本入参的收口宽度(房间那几项与移植源 EcologyRoomLocal 的 @Size 同源，该实体已随对侧实现摘除；
 *  topic / personName 出自预约登记表单，收得比镜像表的列宽更紧)。超长在 SQL 侧只会得到一句截断报错,
 *  在这里判能给得出中文原因 */
const WIDTHS = { roomName: 200, areaName: 100, roomTypeName: 100, equipment: 500, roomDesc: 500, imageUrls: 2000, remark: 500, topic: 200, personName: 200 };

const trim = (v) => String(v ?? "").trim();

/**
 * 台账清单: 泛微镜像行与本侧登记行合并后的展示结果。
 * 逐字移植自 EcologyRoomMapper.xml 的 selectEcologyRoomList（该 XML 已摘除，本处是唯一版本）。
 * 展示折算(空串而不是 NULL、人数没登记就是空而不是 0、状态两档折算)全在别名上做完,
 * 本层与调用方都不再加工 —— 同一句语句被别处复用时不必重算一遍。
 */
const SQL_ROOM_LIST = `
        SELECT t.id                                  AS id,
               t.name                                AS name,
               t.area                                AS area,
               t.room_type                           AS roomType,
               t.capacity                            AS capacity,
               t.equipment                           AS equipment,
               t.description                         AS description,
               t.active                              AS active,
               t.image_urls                          AS imageUrls,
               t.source                              AS source,
               t.local_edited                        AS localEdited
        FROM (
              SELECT CAST(r.oa_room_id AS varchar(20))                AS id,
                     CASE WHEN l.oa_room_id IS NULL
                          THEN ISNULL(LTRIM(RTRIM(r.room_name)), '')
                          ELSE LTRIM(RTRIM(l.room_name)) END          AS name,
                     ISNULL(LTRIM(RTRIM(r.area_name)), '')            AS area,
                     CASE WHEN l.oa_room_id IS NULL
                          THEN ISNULL(LTRIM(RTRIM(r.room_type_name)), '')
                          ELSE LTRIM(RTRIM(l.room_type_name)) END     AS room_type,
                     CASE WHEN l.oa_room_id IS NULL
                          THEN CASE WHEN ISNULL(r.allow_max_num, 0) > 0
                                    THEN CAST(r.allow_max_num AS varchar(20)) ELSE '' END
                          ELSE CASE WHEN ISNULL(l.allow_max_num, 0) > 0
                                    THEN CAST(l.allow_max_num AS varchar(20)) ELSE '' END
                     END                                              AS capacity,
                     CASE WHEN l.oa_room_id IS NULL
                          THEN ISNULL(LTRIM(RTRIM(r.equipment)), '')
                          ELSE LTRIM(RTRIM(l.equipment)) END          AS equipment,
                     CASE WHEN l.oa_room_id IS NULL
                          THEN ISNULL(LTRIM(RTRIM(r.room_desc)), '')
                          ELSE LTRIM(RTRIM(l.room_desc)) END          AS description,
                     CASE WHEN l.oa_room_id IS NULL
                          THEN CASE WHEN LTRIM(RTRIM(ISNULL(r.oa_status, ''))) = '1'
                                    THEN '1' ELSE '0' END
                          ELSE CASE WHEN LTRIM(RTRIM(l.active_flag)) = '1'
                                    THEN '1' ELSE '0' END
                     END                                              AS active,
                     CASE WHEN l.oa_room_id IS NULL
                          THEN ISNULL(LTRIM(RTRIM(r.image_urls)), '')
                          ELSE LTRIM(RTRIM(l.image_urls)) END         AS image_urls,
                     '1'                                              AS source,
                     CASE WHEN l.oa_room_id IS NULL THEN '0' ELSE '1' END AS local_edited,
                     0                                                AS sort_bucket,
                     r.dsp_order                                      AS sort_order,
                     r.oa_room_id                                     AS sort_room_id
              FROM dbo.meeting_room AS r
              LEFT JOIN dbo.meeting_room_local AS l
                     ON l.oa_room_id = r.oa_room_id AND l.del_flag = '0'
              WHERE r.del_flag = '0'
              UNION ALL
              SELECT CAST(l.oa_room_id AS varchar(20))                AS id,
                     LTRIM(RTRIM(l.room_name))                        AS name,
                     ISNULL(LTRIM(RTRIM(l.area_name)), '')            AS area,
                     LTRIM(RTRIM(l.room_type_name))                   AS room_type,
                     CASE WHEN ISNULL(l.allow_max_num, 0) > 0
                          THEN CAST(l.allow_max_num AS varchar(20)) ELSE '' END AS capacity,
                     LTRIM(RTRIM(l.equipment))                        AS equipment,
                     LTRIM(RTRIM(l.room_desc))                        AS description,
                     CASE WHEN LTRIM(RTRIM(l.active_flag)) = '1'
                          THEN '1' ELSE '0' END                       AS active,
                     LTRIM(RTRIM(l.image_urls))                       AS image_urls,
                     '2'                                              AS source,
                     '1'                                              AS local_edited,
                     1                                                AS sort_bucket,
                     CAST(NULL AS decimal(4, 1))                      AS sort_order,
                     l.oa_room_id                                     AS sort_room_id
              FROM dbo.meeting_room_local AS l
              WHERE l.del_flag = '0'
                AND NOT EXISTS (SELECT 1 FROM dbo.meeting_room AS r
                                WHERE r.oa_room_id = l.oa_room_id AND r.del_flag = '0')
             ) AS t
        ORDER BY t.sort_bucket, t.sort_order, t.sort_room_id`;

/** 区间内的全部在用预约行(预约日历用); 逐字移植自 EcologyBookingMapper.xml 的两个片段（该 XML 已摘除，本处是唯一版本） */
const BOOKING_COLUMNS = `
               b.booking_id                                            AS bookingId,
               b.oa_booking_id                                         AS oaBookingId,
               b.oa_room_id                                            AS oaRoomId,
               ISNULL(LTRIM(RTRIM(r.room_name)), '')                   AS roomName,
               ISNULL(LTRIM(RTRIM(r.area_name)), '')                   AS areaName,
               ISNULL(LTRIM(RTRIM(b.topic)), '')                       AS topic,
               CONVERT(char(10), b.begin_date, 23)                     AS beginDate,
               CONVERT(char(10), b.end_date, 23)                       AS endDate,
               LTRIM(RTRIM(ISNULL(b.begin_time, '')))                  AS beginTime,
               LTRIM(RTRIM(ISNULL(b.end_time, '')))                    AS endTime,
               ISNULL(LTRIM(RTRIM(b.booker_name)), '')                 AS bookerName,
               ISNULL(b.repeat_type, 0)                                AS repeatType,
               b.member_count                                          AS memberCount`;

/**
 * 公共的取值来源与「在册 + 与区间有交集 + 未取消」收窄条件。
 * 区间判据写作 begin_date <= to 且 end_date >= from(交集), 不写 BETWEEN: 跨天预约按起始日筛
 * 会在区间只剩后段时整体消失。两个边界都显式 CONVERT(date, ...): 不写时驱动递来的是 nvarchar
 * 参数, 哪天改成拿日期列做字符串比较, 区间判据会静默退化成字典序。
 */
const BOOKING_SCOPE = `
        FROM dbo.meeting_booking AS b
                 LEFT JOIN dbo.meeting_room AS r
                           ON r.oa_room_id = b.oa_room_id AND r.del_flag = '0'
        WHERE b.del_flag = '0'
          AND b.begin_date <= CONVERT(date, @to)
          AND b.end_date >= CONVERT(date, @from)
          AND ISNULL(b.oa_cancel_flag, '0') <> '1'
          AND ISNULL(b.oa_status, 0) <> 4`;

/**
 * 只有「我的会议」才多取的三列(参与人名单 / 登记人编号 / 流程单号)。
 * 名单里刻意**排除预约人本人**, 否则详情页会在「登记人」与「与会人」两处各印一遍同一个人的名字。
 * creater_id 可空, 故排除条件写成「预约人编号为空时不排除」——直接写 mm.person_id <> b.creater_id
 * 会在编号为空时让整个谓词取 UNKNOWN, 那条预约的名单当场全空。
 * 姓名取不到时给占位文案而不是让它被 STRING_AGG 跳过: 该函数忽略 NULL, 静默跳过的表现是
 * 「名单比源侧登记人数少两个」, 谁也不知道少的是谁、为什么少。
 */
const MY_BOOKING_EXTRA = `
               (SELECT STRING_AGG(ISNULL(NULLIF(LTRIM(RTRIM(mm.person_name)), N''), N'（姓名未同步）'), N',')
                                WITHIN GROUP (ORDER BY mm.person_id)
                  FROM dbo.meeting_booking_member AS mm
                 WHERE mm.del_flag = '0'
                   AND mm.oa_booking_id = b.oa_booking_id
                   AND (b.creater_id IS NULL OR mm.person_id <> b.creater_id))  AS memberNames,
               b.creater_id                                          AS createrId,
               b.request_id                                          AS requestId`;

/** 上一条语句去掉 ORDER BY 的前半段: 按单间收窄时在 WHERE 与 ORDER BY 之间插入条件 */
const SQL_BOOKING_LIST_BASE = `SELECT TOP (@rowLimit)${BOOKING_COLUMNS}${BOOKING_SCOPE}`;

const SQL_BOOKING_LIST = `${SQL_BOOKING_LIST_BASE}
        ORDER BY b.begin_date, b.begin_time, b.oa_room_id`;

/** 与本人相关的在用预约行: 四条收窄与上一条同源, 只多一道按人收窄(预约人 ∪ 参与人两支) */
const SQL_MY_BOOKING_LIST = `SELECT TOP (@rowLimit)${BOOKING_COLUMNS},
        ${MY_BOOKING_EXTRA}${BOOKING_SCOPE}
          AND (b.creater_id = @personId
               OR EXISTS (SELECT 1
                          FROM dbo.meeting_booking_member AS mm
                          WHERE mm.del_flag = '0'
                            AND mm.person_id = @personId
                            AND mm.oa_booking_id = b.oa_booking_id))
        ORDER BY b.begin_date, b.begin_time, b.oa_room_id`;

/** 泛微镜像里是否存在这间在用房: 修改入口的前置判定 */
const SQL_COUNT_MIRROR_ROOM = `SELECT COUNT(1) AS n FROM dbo.meeting_room WHERE del_flag = '0' AND oa_room_id = @oaRoomId`;

/** 本侧登记行是否已存在(同泛微编号): 决定这次保存是覆盖已有登记行还是新建一行 */
const SQL_COUNT_LOCAL_ROOM = `SELECT COUNT(1) AS n FROM dbo.meeting_room_local WHERE del_flag = '0' AND oa_room_id = @oaRoomId`;

/** 台账内是否已有同名房间(镜像行与本侧登记行合并判重, 可排除自身): 房名是页面上认房间的第一依据 */
const SQL_COUNT_ROOM_BY_NAME = `
        SELECT COUNT(1) AS n
        FROM (
              SELECT r.oa_room_id AS room_id
              FROM dbo.meeting_room AS r
              WHERE r.del_flag = '0'
                AND LTRIM(RTRIM(ISNULL(r.room_name, ''))) = @roomName
                AND (@excludeRoomId IS NULL OR r.oa_room_id != @excludeRoomId)
              UNION ALL
              SELECT l.oa_room_id AS room_id
              FROM dbo.meeting_room_local AS l
              WHERE l.del_flag = '0'
                AND LTRIM(RTRIM(l.room_name)) = @roomName
                AND (@excludeRoomId IS NULL OR l.oa_room_id != @excludeRoomId)
             ) AS t`;

/** 本表已用的最小泛微编号: 服务端按它减一给本侧新增的房间分配负数编号(表空时取 0, 首个新增得 -1) */
const SQL_MIN_LOCAL_ROOM_ID = `SELECT ISNULL(MIN(oa_room_id), 0) AS minId FROM dbo.meeting_room_local`;

/** 新增本侧登记行: 自增主键不出现在列清单里; 空文本落空串而不是 NULL; 时间取数据库时间 */
const SQL_INSERT_LOCAL = `
        INSERT INTO dbo.meeting_room_local (
            oa_room_id, room_name, area_name, room_type_name, allow_max_num,
            equipment, room_desc, active_flag, image_urls, remark,
            created_by, created_by_id, created_time, updated_by, updated_by_id
        ) VALUES (
            @oaRoomId, @roomName, @areaName, @roomTypeName, @allowMaxNum,
            @equipment, @roomDesc, @activeFlag, @imageUrls, @remark,
            @createdBy, @createdById, GETDATE(), @updatedBy, @updatedById
        )`;

/**
 * 修改本侧登记行: 整表单覆写该间的生效值, 审计列无条件刷新。
 * 可清空的列(类型 / 设施 / 说明 / 照片 / 容量)不带判空——去掉一个房间的设施是正常动作,
 * 写成「非空才更新」会让清空永远不生效; 名称必填故不参与判空。
 */
const SQL_UPDATE_LOCAL = `
        UPDATE dbo.meeting_room_local
        SET room_name      = @roomName,
            area_name      = @areaName,
            room_type_name = @roomTypeName,
            allow_max_num  = @allowMaxNum,
            equipment      = @equipment,
            room_desc      = @roomDesc,
            active_flag    = @activeFlag,
            image_urls     = @imageUrls,
            remark         = @remark,
            updated_by     = @updatedBy,
            updated_by_id  = @updatedById,
            updated_time   = GETDATE()
        WHERE del_flag = '0' AND oa_room_id = @oaRoomId`;

/**
 * 本侧下一张预约编号的取值来源: 本表已用的最小**负**编号。
 *
 * 实测取值是 7.5e7 这种量级(e-cology 的单号不是从 1 起的小整数)，所以"取本表最小值减一"
 * 落在正数区、随时可能撞上一条尚未进入同步窗口的真实泛微单号 —— 本平台这条通路靠的是
 * "负数即本侧登记"这一约定，编号必须真负。分配规则收在 insertBooking 里，不在别处重述。
 *
 * 两个限定条件都是为了让这把锁尽量窄(它必须持有到事务提交，见 insertBooking):
 *   WHERE oa_booking_id < 0  只看负号区。与原式 `Math.min(0, MIN(全表))` 等价(无负号行时
 *     ISNULL 取 0，同样得到 -1)，但把加锁范围从整表收到几行上;
 *   WITH (UPDLOCK, HOLDLOCK)  分配序列号的常规做法 —— 读的同时把这段区间锁住，
 *     并发第二发必须等第一发提交后才读到 MIN，于是必然拿到更小的那个号。
 *     没有这把锁时两个并发请求会分到同一个号(2026-11-25 实测: 两间房同时登记，
 *     库里落下两行同号的会，随后一次取消把两间房的会一起带走)。
 */
const SQL_ALLOC_LOCAL_BOOKING_ID = `
        SELECT ISNULL(MIN(oa_booking_id), 0) AS minId
        FROM dbo.meeting_booking WITH (UPDLOCK, HOLDLOCK)
        WHERE oa_booking_id < 0`;

/** 门户库墙钟: 日期与时刻分开取，拼成与预约行同格式的 'YYYY-MM-DD HH:mm' 便于直接比大小 */
const SQL_PORTAL_NOW = `
        SELECT CONVERT(char(10), GETDATE(), 23)        AS d,
               SUBSTRING(CONVERT(varchar(8), GETDATE(), 14), 1, 5) AS t`;

/**
 * 这间会议室是否在册且启用(镜像行 + 本侧登记行合并判定)。
 * 两个来源的启停位都是 '1' = 启用(与 SQL_ROOM_LIST 的折算同一口径), 但列名不同:
 * 镜像走 oa_status、本侧走 active_flag, 少查一支就会出现"本侧新登记的房间选不出来"。
 */
const SQL_COUNT_ACTIVE_ROOM = `
        SELECT COUNT(1) AS n
        FROM (
              SELECT r.oa_room_id AS room_id
              FROM dbo.meeting_room AS r
              WHERE r.del_flag = '0' AND r.oa_status = '1' AND r.oa_room_id = @oaRoomId
              UNION ALL
              SELECT l.oa_room_id AS room_id
              FROM dbo.meeting_room_local AS l
              WHERE l.del_flag = '0' AND l.active_flag = '1' AND l.oa_room_id = @oaRoomId
             ) AS t`;

/**
 * 本平台登记的一条会议预约。
 *
 * 写的是泛微镜像表本身, 这是刻意的例外, 与文件头"只写 meeting_room_local"相对, 三条前提缺一不可:
 *   1) 编号一律取负数(见 SQL_MIN_LOCAL_BOOKING_ID), 与泛微真实单号永不相撞, 故同步脚本的
 *      比对与插入语句按 (oa_booking_id, oa_room_id) 连接时恒命中不了本地行;
 *   2) 同步脚本的下架语句已加 `oa_booking_id > 0` 守卫(scripts/sync-ecology-bookings.mjs),
 *      否则每轮同步都会把本平台登记的会议静默置 del_flag='2';
 *   3) 本平台不回写泛微, 这场会在 e-cology 里不存在 —— 页面上必须写明这一点, 让人知道
 *      在这里订房不等于在泛微订到了房。
 * 三条中任何一条被改掉, 本方法的写入都会静默丢失, 改动前先看那两处的注释。
 *
 * 不带入的列各有缘由: booking_id 是 IDENTITY; src_modify_time 是源侧修改时间的原文, 本地行没有源;
 * request_id 是泛微流程单号, 本平台不走流程。
 * 本表**没有**楼宇与楼层这一列(实测列集里无 location): 位置是会议室自己的属性，归房间台账那些列管，
 * 一场会订在哪间房由 oa_room_id 唯一决定，登记表单因此不收这两项、这里也就没有可写的地方。
 * room_address_raw 写房间编号原文而不是拼一段地址文案: 读侧回显的是"哪间房"，地址由房间台账给。
 * oa_status 取 2(泛微"已安排"档)而不是留空: 读侧收窄条件是 `ISNULL(oa_status,0) <> 4`,
 * 留空虽然也能过, 但库里会出现一批与镜像形态不同的行, 下次按状态做统计时它们会被算成另一类。
 *
 * repeat_type 是泛微搬来的列(镜像行实测恒 0)，本平台在**自己登记的负号行**上借它存周期，三档:
 *   0        = 无(单日，跨天即连续占用，与镜像行同一解释)
 *   1        = 每天(区间内每天各占同一时段，等价于下面那一档把 7 个星期全选)
 *   128|掩码 = 只占勾选的星期; 低 7 位 bit0=周一 … bit6=周日(取值 1..126)
 * 全选时**归一写成 1 而不是 255**，让新老行在同一张表里形态一致，页面上也就同叫「按天」。
 * **没有另加 cycle_type 列**是有意的 —— 这张表的 DDL 不归本仓(改列要走门户库那一侧的建表工单，本仓只在 sql/portal-meeting-schema.sql
 * 存一份结构副本)，而读侧的解释被 roomBookingLogic.js 的 recurrenceOf 焊死在"仅负号行生效"上,
 * 所以借用不会改写到任何泛微行的语义。反过来, 哪天泛微真搬来 repeat_type≠0 的行(哪怕是落在
 * 128..255 的泛微自己的重复编码), 那条判据不能放宽, 否则本平台会把源侧的另一套重复语义
 * 解释成"只占这几天"。
 */
const SQL_INSERT_BOOKING = `
        INSERT INTO dbo.meeting_booking (
            oa_booking_id, oa_room_id, topic, begin_date, end_date, begin_time, end_time,
            creater_id, booker_name, member_count, oa_status, oa_cancel_flag, repeat_type,
            room_address_raw, remark,
            created_by, created_by_id, created_time, updated_by, updated_by_id
        ) VALUES (
            @oaBookingId, @oaRoomId, @topic, CONVERT(date, @beginDate), CONVERT(date, @endDate),
            @beginTime, @endTime, @createrId, @bookerName, @memberCount, 2, '0', @repeatType,
            @oaRoomId, @remark,
            @createdBy, @createdById, GETDATE(), @updatedBy, @updatedById
        )`;

/** 与会人按人拆行(与泛微镜像同表同形态, 编号取门户 sys_user.oa_id 换算出的泛微人员编号) */
const SQL_INSERT_BOOKING_MEMBER = `
        INSERT INTO dbo.meeting_booking_member (
            oa_booking_id, person_id, person_name,
            created_by, created_by_id, created_time, updated_by, updated_by_id
        ) VALUES (
            @oaBookingId, @personId, @personName,
            @createdBy, @createdById, GETDATE(), @updatedBy, @updatedById
        )`;

/**
 * 取消本平台登记的一条会议: 软删, 行留在库里。
 * WHERE 里三道守卫一道都不能省 —— 编号为正即泛微镜像行(本平台不改泛微的预约)、
 * creater_id 不符即别人的会(管理员同样不放开, 与高低温箱的归属口径一致)、
 * del_flag 非 '0' 即已被取消(重复取消不该报成功)。
 * 受影响行数为 0 时调用方按"取消不了"处理, 不存在"先删了再判断该不该删"的窗口。
 * 同时把 oa_cancel_flag 置 '1': 读侧那两道收窄任一道还认它就还会画出来, 两个标志要一起落。
 */
const SQL_CANCEL_BOOKING = `
        UPDATE dbo.meeting_booking
        SET del_flag       = '2',
            oa_cancel_flag = '1',
            updated_by     = @updatedBy,
            updated_by_id  = @updatedById,
            updated_time   = GETDATE()
        WHERE del_flag = '0' AND oa_booking_id = @oaBookingId
          AND oa_booking_id < 0 AND creater_id = @createrId`;

/** 与会名单随行一并下架(读侧按 mm.del_flag='0' 取名单, 漏了这一步会让取消后的会仍挂着人名) */
const SQL_CANCEL_BOOKING_MEMBERS = `
        UPDATE dbo.meeting_booking_member
        SET del_flag       = '2',
            updated_by     = @updatedBy,
            updated_by_id  = @updatedById,
            updated_time   = GETDATE()
        WHERE del_flag = '0' AND oa_booking_id = @oaBookingId AND oa_booking_id < 0`;

/**
 * 工号反查泛微人员编号与姓名(门户 sys_user, 只读)。
 * 列名逐个绑定而不是拼 IN 串: 入参来自浏览器, 拼一次就等于给出一条能读全库的注入口。
 * status='0' AND del_flag='0' 把停用与删除账号挡在外面 —— 与"不静默丢人"的口径配套,
 * 查不到即整单拒绝, 而不是把这个人从名单里悄悄抹掉。
 */
const sqlResolvePersons = (n) => `
        SELECT LTRIM(RTRIM(employee_id)) AS employeeId,
               oa_id                     AS oaId,
               LTRIM(RTRIM(ISNULL(NULLIF(LTRIM(RTRIM(nick_name)), ''), user_name))) AS personName
        FROM dbo.sys_user
        WHERE del_flag = '0' AND status = '0'
          AND LTRIM(RTRIM(employee_id)) IN (${Array.from({ length: n }, (_, i) => `@e${i}`).join(", ")})`;

/**
 * 门户库连接配置。键名一律 PORTAL_DB_*，与会议库那组(DB_*)刻意分开:
 * 两个实例、两套凭据，混用一套键名迟早出现「门户池连到了会议库上」。
 *
 * ⚠ macOS 上 host/port 指向的是本机 db-relay 的中继端口，不是 192.168.65.161:1433 ——
 *   Docker Desktop 把 192.168.65.0/24 占作宿主机↔VM 网段，容器发往该段的包恒 EHOSTUNREACH。
 *   服务器侧容器可直接拨真实地址。两侧取值不同，属既有 DB_HOST 同款差异。
 */
export function portalDbConfig(env = process.env) {
  const v = (k) => trim(env[k]);
  return {
    host: v("PORTAL_DB_HOST"),
    port: Number(v("PORTAL_DB_PORT") || 1433),
    database: v("PORTAL_DB_NAME") || "SilanPortalTest",
    user: v("PORTAL_DB_USER"),
    password: v("PORTAL_DB_PASSWORD"),
    connectTimeout: Number(v("PORTAL_DB_CONNECT_TIMEOUT_MS") || 10000),
    requestTimeout: Number(v("PORTAL_DB_REQUEST_TIMEOUT_MS") || 20000),
  };
}

/** 必填项缺哪几个(按 HOST / PORT / NAME / USER / PASSWORD 的稳定顺序); 全齐返回空数组 */
export function missingPortalDbKeys(cfg = portalDbConfig()) {
  const out = [];
  if (!cfg.host) out.push("PORTAL_DB_HOST");
  if (!Number.isFinite(cfg.port) || cfg.port <= 0) out.push("PORTAL_DB_PORT");
  if (!cfg.database) out.push("PORTAL_DB_NAME");
  if (!cfg.user) out.push("PORTAL_DB_USER");
  if (!cfg.password) out.push("PORTAL_DB_PASSWORD");
  return out;
}

/** 台账写侧的入参: 归一 + 逐项判定形态, 抛 RoomLedgerParamError 表示业务拒绝 */
export function normalizeRoomLocal(raw, { requireArea }) {
  const out = {
    roomName: trim(raw?.roomName).slice(0, WIDTHS.roomName),
    areaName: trim(raw?.areaName).slice(0, WIDTHS.areaName),
    roomTypeName: trim(raw?.roomTypeName).slice(0, WIDTHS.roomTypeName),
    equipment: trim(raw?.equipment).slice(0, WIDTHS.equipment),
    roomDesc: trim(raw?.roomDesc).slice(0, WIDTHS.roomDesc),
    remark: trim(raw?.remark).slice(0, WIDTHS.remark),
    imageUrls: normalizeImageUrls(raw?.imageUrls),
  };
  if (!out.roomName) throw new RoomLedgerParamError("会议室名称不能为空");
  if (requireArea && !out.areaName) {
    throw new RoomLedgerParamError("归属区域不能为空，否则这间会议室不会出现在任何区域的台账与日历上");
  }
  const active = trim(raw?.activeFlag);
  if (!active) out.activeFlag = ACTIVE_ON;
  else if (active === ACTIVE_ON || active === ACTIVE_OFF) out.activeFlag = active;
  else throw new RoomLedgerParamError("启用标志只能填「1 启用」或「0 停用」");
  const capRaw = raw?.allowMaxNum;
  if (capRaw === null || capRaw === undefined || capRaw === "") out.allowMaxNum = 0;
  else {
    const n = Number(capRaw);
    if (!Number.isFinite(n)) throw new RoomLedgerParamError(`可容纳人数需为 0 到 ${CAPACITY_MAX} 之间的整数（0 表示未登记容量）`);
    const cap = Math.trunc(n);
    if (cap < 0 || cap > CAPACITY_MAX) {
      throw new RoomLedgerParamError(`可容纳人数需为 0 到 ${CAPACITY_MAX} 之间的整数（0 表示未登记容量）`);
    }
    out.allowMaxNum = cap;
  }
  return out;
}

/**
 * 归一照片直链: 按逗号拆分、逐项去空白、丢掉空段后以英文逗号重拼。
 * 不合规的链接抛错而不是丢弃——静默丢弃会让用户以为图已存上。
 */
function normalizeImageUrls(text) {
  const raw = trim(text);
  if (!raw) return "";
  const kept = [];
  for (const part of raw.split(IMAGE_SEPARATOR)) {
    const url = trim(part);
    if (!url) continue;
    const lower = url.toLowerCase();
    if (!IMAGE_URL_PREFIXES.some((p) => lower.startsWith(p))) {
      throw new RoomLedgerParamError(`照片链接必须是以 http:// 或 https:// 开头的完整地址：${url}`);
    }
    kept.push(url);
  }
  return kept.join(IMAGE_SEPARATOR).slice(0, WIDTHS.imageUrls);
}

/**
 * 会议室台账 / 预约镜像的数据访问层。
 *
 * 连接刻意用 new sql.ConnectionPool 而不是 sql.connect(): 后者是 mssql 的全局单例，
 * 第二次调用会无视入参直接返回第一个池(scripts/sync-ecology-rooms.mjs 已踩过这个坑，
 * 症状是「门户池连到了会议库服务器上」)。本服务与会议库并存，必须各持各的池。
 */
export class RoomBookingStore {
  /**
   * @param {ReturnType<typeof portalDbConfig>} cfg portalDbConfig() 的产物
   * @param {{info?:Function,warn?:Function,error?:Function}} [log]
   */
  constructor(cfg, log = {}) {
    this.cfg = cfg;
    this.log = { info: () => {}, warn: () => {}, error: () => {}, ...log };
    this.pool = null;
    this._connecting = null;
  }

  /** 懒建池: 失败重置 promise, 下次调用重试(不在构造期连库, 免得漏配时进程起不来) */
  async _req() {
    if (!this.pool) {
      if (!this._connecting) {
        this._connecting = new sql.ConnectionPool({
          server: this.cfg.host,
          port: this.cfg.port,
          database: this.cfg.database,
          user: this.cfg.user,
          password: this.cfg.password,
          pool: { max: 5, min: 0, idleTimeoutMillis: 30_000 },
          options: {
            encrypt: false,
            trustServerCertificate: true,
            enableArithAbort: true,
            connectTimeout: this.cfg.connectTimeout,
            requestTimeout: this.cfg.requestTimeout,
          },
        }).connect().then((p) => {
          // 必须给池挂一个 error 监听, 否则门户库出事会连本服务一起带走:
          // mssql 11 在池级错误上是 `this.emit('error', err)`(node_modules/mssql/lib/
          // base/connection-pool.js 的 acquire、tedious/connection-pool.js 的 connection
          // error 分支)，EventEmitter 在无监听者时会在 emit 处**同步抛出**，而那个抛出点在
          // tedious 的 socket 回调里、不在任何 promise 链上，请求层的 catch 与 index.js 的
          // 错误边界都包不住它 —— 结果是进程未捕获异常退出。本进程同时承载会议签发、主持人
          // 权限与录制控制，一次门户库抽风不该把所有正在开的会一起打掉，故这里只记不抛。
          // 查询路径自身的失败仍按文件头的口径抛出(由路由映射 502)，本监听只管池级异步事件。
          p.on("error", (err) => {
            this.log.error("[room-booking] 门户库连接池异步错误(不影响本进程其他接口): {}",
              String(err?.message ?? err ?? "").slice(0, 300));
          });
          this.pool = p;
          this._connecting = null;
          this.log.info("[room-booking] 门户库连接池就绪: {}:{} / {}", this.cfg.host, this.cfg.port, this.cfg.database);
          return p;
        }).catch((e) => {
          this._connecting = null;
          throw e;
        });
      }
      await this._connecting;
    }
    return this.pool.request();
  }

  /**
   * 门户库的墙钟('YYYY-MM-DD HH:mm')，给"不得登记已过去的时段"这条判据用。
   *
   * 取库钟而不是进程钟: 容器默认 UTC、而预约行的 begin_date/begin_time 是东八区墙钟，
   * 用 `new Date()` 的本地分量会把"已经过去"判到八小时之后，反过来拦掉正当的预约。
   * 门户库同时也是这些日期的落库地，两件事在同一把钟上判才不会有这种口径差。
   */
  async portalNowText() {
    const [row] = (await (await this._req()).query(SQL_PORTAL_NOW)).recordset ?? [];
    if (!row?.d || !row?.t) throw new Error("门户库当前时间取不到，无法判定预约时段是否已经过去");
    return `${row.d} ${row.t}`;
  }

  /**
   * 在门户池上开一个事务(登记用)。
   * 走 _req() 是为了复用它的懒建池与池级 error 监听，那个丢弃的 Request 对象不发出任何语句。
   * @returns {Promise<import("mssql").Transaction>}
   */
  async _tx() {
    await this._req();
    const tx = new sql.Transaction(this.pool);
    await tx.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
    return tx;
  }

  /** 进程退出时收尾: 连接池不关会让优雅停机多等一个 idleTimeout */
  async close() {
    if (!this.pool) return;
    const p = this.pool;
    this.pool = null;
    await p.close().catch(() => {});
  }

  /** 台账清单(镜像 + 本侧登记合并的展示结果)，含停用项 */
  async listRooms() {
    const rows = (await (await this._req()).query(SQL_ROOM_LIST)).recordset;
    this.log.info("泛微会议室台账查询完成: 数据源:门户库, 表:meeting_room + meeting_room_local, 返回:{} 间",
      rows?.length ?? 0);
    return rows ?? [];
  }

  /**
   * 区间内全部预约行(预约日历)。
   * @param {{from:string,to:string,roomId?:string|null,rowLimit:number}} p roomId 空白即不限会议室
   */
  async listBookingRows({ from, to, roomId = "", rowLimit }) {
    const req = await this._req();
    req.input("from", sql.NVarChar(10), from);
    req.input("to", sql.NVarChar(10), to);
    req.input("rowLimit", sql.Int, rowLimit);
    // 按单间收窄的条件只在 roomId 非空时出现，且取值一律走 @roomId 绑定: 房间编号即使被写成
    // 任何东西，也只是个查不中的参数值，永远不会成为查询文本的一部分。
    const sqlText = roomId
      ? `${SQL_BOOKING_LIST_BASE}
          AND CAST(b.oa_room_id AS varchar(20)) = @roomId
        ORDER BY b.begin_date, b.begin_time, b.oa_room_id`
      : SQL_BOOKING_LIST;
    if (roomId) req.input("roomId", sql.NVarChar(20), roomId);
    const rows = (await req.query(sqlText)).recordset;
    return rows ?? [];
  }

  /** 与本人相关的预约行(我的会议); personId 必须是整数(判据见 parsePersonId) */
  async listMyBookingRows({ from, to, personId, rowLimit }) {
    const req = await this._req();
    req.input("from", sql.NVarChar(10), from);
    req.input("to", sql.NVarChar(10), to);
    req.input("rowLimit", sql.Int, rowLimit);
    req.input("personId", sql.Int, personId);
    const rows = (await req.query(SQL_MY_BOOKING_LIST)).recordset;
    return rows ?? [];
  }

  /** 本侧登记行是否存在(同泛微编号) */
  async countLocalRoom(oaRoomId) {
    const req = await this._req();
    req.input("oaRoomId", sql.Int, oaRoomId);
    return Number((await req.query(SQL_COUNT_LOCAL_ROOM)).recordset[0]?.n ?? 0);
  }

  /** 泛微镜像行是否存在 */
  async countMirrorRoom(oaRoomId) {
    const req = await this._req();
    req.input("oaRoomId", sql.Int, oaRoomId);
    return Number((await req.query(SQL_COUNT_MIRROR_ROOM)).recordset[0]?.n ?? 0);
  }

  /** 台账内同名房间数(排除 excludeRoomId 自身；新增场景传 null) */
  async countRoomByName(roomName, excludeRoomId = null) {
    const req = await this._req();
    req.input("roomName", sql.NVarChar(200), roomName);
    req.input("excludeRoomId", sql.Int, excludeRoomId === null || excludeRoomId === undefined ? null : excludeRoomId);
    return Number((await req.query(SQL_COUNT_ROOM_BY_NAME)).recordset[0]?.n ?? 0);
  }

  /** 本表已用的最小泛微编号(分配新负数编号用); 表空返回 0 */
  async minLocalRoomId() {
    const r = (await (await this._req()).query(SQL_MIN_LOCAL_ROOM_ID)).recordset[0];
    const n = Number(r?.minId ?? 0);
    return Number.isFinite(n) ? n : 0;
  }

  /** 取一行本侧登记(闭环自检用: 写后读回逐列比对) */
  async getLocalRoom(oaRoomId) {
    const req = await this._req();
    req.input("oaRoomId", sql.Int, oaRoomId);
    const rows = (await req.query(`
        SELECT room_local_id AS roomLocalId, oa_room_id AS oaRoomId, room_name AS roomName,
               area_name AS areaName, room_type_name AS roomTypeName, allow_max_num AS allowMaxNum,
               equipment, room_desc AS roomDesc, active_flag AS activeFlag, image_urls AS imageUrls,
               created_by AS createdBy, created_by_id AS createdById, updated_by AS updatedBy,
               updated_by_id AS updatedById, remark, del_flag AS delFlag
        FROM dbo.meeting_room_local
        WHERE del_flag = '0' AND oa_room_id = @oaRoomId`)).recordset;
    return rows?.[0] ?? null;
  }

  /** 新增本侧登记行 */
  async insertLocal(row, audit) {
    const req = await this._req();
    req.input("oaRoomId", sql.Int, row.oaRoomId);
    for (const k of ["roomName", "areaName", "roomTypeName", "equipment", "roomDesc", "imageUrls", "remark", "activeFlag"]) {
      req.input(k, sql.NVarChar(WIDTHS[k] ?? 100), row[k] ?? "");
    }
    req.input("allowMaxNum", sql.Int, row.allowMaxNum ?? 0);
    req.input("createdBy", sql.NVarChar(64), audit.updatedBy);
    req.input("createdById", sql.NVarChar(64), audit.updatedById);
    req.input("updatedBy", sql.NVarChar(64), audit.updatedBy);
    req.input("updatedById", sql.NVarChar(64), audit.updatedById);
    await req.query(SQL_INSERT_LOCAL);
  }

  /** 修改本侧登记行; 返回受影响行数(0 = 登记行已被他人删除) */
  async updateLocal(row, audit) {
    const req = await this._req();
    req.input("oaRoomId", sql.Int, row.oaRoomId);
    for (const k of ["roomName", "areaName", "roomTypeName", "equipment", "roomDesc", "imageUrls", "remark", "activeFlag"]) {
      req.input(k, sql.NVarChar(WIDTHS[k] ?? 100), row[k] ?? "");
    }
    req.input("allowMaxNum", sql.Int, row.allowMaxNum ?? 0);
    req.input("updatedBy", sql.NVarChar(64), audit.updatedBy);
    req.input("updatedById", sql.NVarChar(64), audit.updatedById);
    const res = await req.query(SQL_UPDATE_LOCAL);
    return Number(res.recordset?.[0]?.rows ?? res.rowsAffected?.[0] ?? 0);
  }

  /** 这间会议室是否在册且启用(0 = 不存在或已停用, 不接受在这样的房间上登记会议) */
  async countActiveRoom(oaRoomId) {
    const req = await this._req();
    req.input("oaRoomId", sql.Int, oaRoomId);
    return Number((await req.query(SQL_COUNT_ACTIVE_ROOM)).recordset[0]?.n ?? 0);
  }

  /**
   * 分配本侧预约编号并落一条会议预约与其与会名单; 返回用到的那个负编号。
   *
   * 三件事必须在同一个事务里，这是被实测教出来的: 上一版把"读 MIN"与"插行"分开在事务外，
   * 并且假定并发会由唯一索引兜底 —— 而 uk_oa_booking_room 是 (oa_booking_id, oa_room_id)，
   * 两个并发请求分到同一个 -N 时，**不同房间根本不违例**，库里就落下两行同号的会。
   * 同号的代价在后面那两条取消语句上: SQL_CANCEL_BOOKING 按 oa_booking_id + creater_id 定位，
   * 一个人在两间房登记的会会被一次取消一起带走; SQL_CANCEL_BOOKING_MEMBERS 连 creater_id 都不判，
   * 还会连带清掉另一场的与会名单。(2026-11-25 复现: A→200/-3(房 24004) 与 B→409(房 24005)
   * 两行同号同时落库，随后一次取消把两间房的会一起置成 del_flag='2'。)
   *
   * 另一层代价是名单表那条 uk_oa_booking_person(oa_booking_id, person_id): 同号时 B 的会议行
   * 已经提交、只有名单行违例，于是用户看到一句「两人同时登记这场会议」，日历上却已经有他那场 ——
   * 照提示再登一次就是重复订房。预约与名单不同事务才会出现这种半条，故两条写一并收进本事务。
   *
   * 锁的口径见 SQL_ALLOC_LOCAL_BOOKING_ID: 只在负号区加 UPDLOCK/HOLDLOCK，
   * 事务本身用 READ_COMMITTED(名单与预约的插入不需要额外范围锁)。
   * 这是人工在页面上点出来的低频写，同一时刻抢这把锁的最多几个人，为一个号挂住一条连接的
   * 成本与台账读侧刻意不走事务的取舍不在同一量级上 —— 读侧那 12 条语句一个都不在这个分支里。
   *
   * 一次登记可以落一到多段: 跳天登记会把订不上的日子摘出去，剩下的空闲日归并成连续日期段、
   * 一段一条行(口径见 planFreeDays)。多段必须同在一把事务里 —— 否则登记到第二段时进程挂掉，
   * 人看到的就是一场会只订上了前三天、后两天凭空不存在。取号因此写在循环**里面**重取:
   * 上一段刚插进去的那个负号已被 UPDLOCK/HOLDLOCK 锁住并计入 MIN，下一发必然拿到更小的号。
   *
   * @param {Record<string, unknown>} row 除起止日期外的公共字段(编号由本方法分配，行里没有 oaBookingId)
   * @param {Array<{beginDate:string,endDate:string}>} segments 要落的连续日期段(至少一段)
   * @param {Array<{personId:number,personName:string}>} members 与会人(已按工号反查过编号)，逐段各复制一份
   * @returns {Promise<number[]>} 本次登记用到的负编号，顺序与 segments 一致
   */
  async insertBooking(row, segments, members, audit) {
    const tx = await this._tx();
    const ids = [];
    try {
      for (const seg of segments) {
        // 1) 取号: 这把锁要一直持有到本事务提交，所以取号与插入之间不给并发第二发插队的位置
        const alloc = new sql.Request(tx);
        const min = Number((await alloc.query(SQL_ALLOC_LOCAL_BOOKING_ID)).recordset?.[0]?.minId ?? 0);
        const oaBookingId = (Number.isFinite(min) ? Math.min(0, min) : 0) - 1;

        // 2) 预约行
        const req = new sql.Request(tx);
        req.input("oaBookingId", sql.Int, oaBookingId);
        req.input("oaRoomId", sql.Int, row.oaRoomId);
        req.input("topic", sql.NVarChar(WIDTHS.topic), row.topic);
        req.input("beginDate", sql.NVarChar(10), seg.beginDate);
        req.input("endDate", sql.NVarChar(10), seg.endDate);
        req.input("beginTime", sql.Char(5), row.beginTime);
        req.input("endTime", sql.Char(5), row.endTime);
        req.input("createrId", sql.Int, row.createrId);
        req.input("bookerName", sql.NVarChar(200), row.bookerName);
        req.input("memberCount", sql.Int, row.memberCount);
        req.input("repeatType", sql.Int, row.repeatType ?? 0);
        req.input("remark", sql.NVarChar(500), row.remark);
        req.input("createdBy", sql.NVarChar(64), audit.updatedBy);
        req.input("createdById", sql.NVarChar(64), audit.updatedById);
        req.input("updatedBy", sql.NVarChar(64), audit.updatedBy);
        req.input("updatedById", sql.NVarChar(64), audit.updatedById);
        await req.query(SQL_INSERT_BOOKING);

        // 3) 名单行(空名单这里什么都不做)
        for (const m of members) {
          const mr = new sql.Request(tx);
          mr.input("oaBookingId", sql.Int, oaBookingId);
          mr.input("personId", sql.Int, m.personId);
          mr.input("personName", sql.NVarChar(200), m.personName);
          mr.input("createdBy", sql.NVarChar(64), audit.updatedBy);
          mr.input("createdById", sql.NVarChar(64), audit.updatedById);
          mr.input("updatedBy", sql.NVarChar(64), audit.updatedBy);
          mr.input("updatedById", sql.NVarChar(64), audit.updatedById);
          await mr.query(SQL_INSERT_BOOKING_MEMBER);
        }

        ids.push(oaBookingId);
      }

      await tx.commit();
      return ids;
    } catch (e) {
      // 回滚失败不覆盖原始错误: 号没落上、行也没落上，调用方按 e 分类就够了
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  /**
   * 取消本人登记的一条会议; 返回受影响行数(0 = 不是本人登记的 / 不是本平台登记的 / 已取消)
   */
  async cancelBooking(oaBookingId, createrId, audit) {
    const req = await this._req();
    req.input("oaBookingId", sql.Int, oaBookingId);
    req.input("createrId", sql.Int, createrId);
    req.input("updatedBy", sql.NVarChar(64), audit.updatedBy);
    req.input("updatedById", sql.NVarChar(64), audit.updatedById);
    const res = await req.query(SQL_CANCEL_BOOKING);
    const n = Number(res.recordset?.[0]?.rows ?? res.rowsAffected?.[0] ?? 0);
    if (n > 0) {
      const mr = await this._req();
      mr.input("oaBookingId", sql.Int, oaBookingId);
      mr.input("updatedBy", sql.NVarChar(64), audit.updatedBy);
      mr.input("updatedById", sql.NVarChar(64), audit.updatedById);
      await mr.query(SQL_CANCEL_BOOKING_MEMBERS);
    }
    return n;
  }

  /**
   * 工号 -> { 泛微人员编号, 姓名 }。
   * @param {string[]} employeeIds 已去重去空的工号清单(上限由调用方把住)
   * @returns {Map<string,{oaId:string,personName:string}>} 查不到的工号不会出现在结果里, 由调用方判"查无此人"
   */
  async resolvePersons(employeeIds) {
    const ids = (employeeIds ?? []).map((v) => String(v ?? "").trim()).filter(Boolean);
    const out = new Map();
    if (!ids.length) return out;
    const req = await this._req();
    ids.forEach((v, i) => req.input(`e${i}`, sql.NVarChar(64), v));
    for (const r of (await req.query(sqlResolvePersons(ids.length))).recordset) {
      if (!r?.employeeId) continue;
      // oa_id 为空的行照样留在结果里: 调用方要分得开"查无此人"与"有账号但未绑定泛微编号"，
      // 在这里滤掉就等于把后一种人说成前一种人，找错人问的事比报错本身更耗时间。
      out.set(String(r.employeeId).trim(), {
        oaId: String(r.oaId ?? "").trim(),
        personName: String(r.personName ?? "").trim(),
      });
    }
    return out;
  }
}
