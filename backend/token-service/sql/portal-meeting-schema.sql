-- =====================================================================
-- 门户库会议室四张表的【结构副本 · 只作灾备重建与列比对用】
--
-- 为什么本仓要留一份:
--   会议室三页直连门户库(SilanPortalTest)后, 本仓既是这四张表的读方, 也是
--   dbo.meeting_room_local 的写方(台账新增/修改), 但结构本身不归本仓。门户项目
--   一旦停维护、门户库需要整体重建、或要新搭一套联调库, 本仓若一份结构都没有,
--   表现就是会议室三页永久报「对象名无效」且无人能修。这份副本是那条退路的兜底。
--
-- 权威归属(不得反过来):
--   这四张表的建表与改列权威在 silan-public-page 的 sql/system/meeting/ 与 Bytebase
--   工单。本文件只是那份结构在某一时点的抄件, 不是变更单: 日常发布、增量改列一律
--   禁止拿本文件去动共享库, 本仓对门户库产出的语句只有查询与 meeting_room_local
--   的 INSERT / UPDATE 两种。表结构要变, 由门户侧发起工单并同时通知本仓。
--
-- 抄件来源与时点(逐字抽取其中的建表 / 加列 / 建索引语句, 剥去各脚本自身的工单头
-- 与 sp_addextendedproperty 列说明段; 列说明的完整版本见下列同名门户脚本):
--   ddl_meeting_room_create_table_20261120.sql
--   ddl_meeting_room_add_image_urls_20261123.sql
--   ddl_meeting_room_add_site_code_20261124.sql
--   ddl_meeting_booking_create_table_20261120.sql
--   ddl_meeting_booking_member_create_table_20261120.sql
--   ddl_meeting_booking_member_add_person_name_20261120.sql
--   ddl_meeting_room_local_create_table_20261123.sql
--
-- 本文件的消费方(改列前先核对这三处会不会跟着变):
--   backend/token-service/src/roomBookingStore.js   三条读 + 台账两条写的全部语句
--   backend/token-service/src/roomBookingLogic.js   按日展开所依赖的列形态
--   scripts/sync-ecology-rooms.mjs / -bookings.mjs  镜像列的写入方(列清单即本文件所列镜像列)
--
-- 执行性: 每条语句都带存在性判断, 可在已建库上重复执行; 全文零 GO, 单批次可跑完。
--   唯一例外是列说明之外的约束名重复——真要在同一库上重跑请先确认约束名未被占用。
-- =====================================================================

-- ---------- dbo.meeting_room: 泛微会议室台账镜像(同步脚本每轮整行覆盖, 本服务只读) ----------
IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(N'dbo.meeting_room') AND type = N'U')
EXEC(N'CREATE TABLE dbo.meeting_room (
    room_id                  bigint IDENTITY(1,1) NOT NULL,  -- 会议室行编号（本表自增代理主键，同步不改写，对外一律使用 oa_room_id）
    oa_room_id               int            NOT NULL,        -- 泛微会议室编号（源表 SLECOLOGY.MEETINGROOM.ID 原值，同步写入与比对的唯一键）
    room_name                nvarchar(1000) NULL,            -- 会议室名称（源表 NAME 原文；实测楼栋与楼层信息也写在本列与 room_desc 的自由文本里，源表对应列为空）
    room_desc                nvarchar(1000) NULL,            -- 会议室说明（源表 ROOMDESC 原文，自由文本，实测多为人数的中文描述；空表示源侧未登记）
    manager_id               int            NULL,            -- 会议室管理员编号（源表 HRMID，关联 SLECOLOGY.HRMRESOURCE.ID；实测本列基本为空，负责人取 manager_ids）
    subcompany_id            int            NULL,            -- 归属分公司编号（源表 SUBCOMPANYID，关联 SLECOLOGY.HRMSUBCOMPANY.ID，实测 9 个取值；展示用名称见派生列 area_name）
    oa_status                nvarchar(64)   NULL,            -- 源表启用状态（源表 STATUS 原文，实测取值仅 ''1'' 与 ''2'' 两档；判为在用与停用的依据是本表数据侧观测——''2'' 档最后一条会议为 2026-08-07 且未来会议为零，泛微侧字典未确认）
    equipment                nvarchar(1000) NULL,            -- 设施设备（源表 EQUIPMENT 原文，逗号分隔的自由文本，如「投影仪,电视机显示屏,白板,WIFI」；空表示源侧未登记）
    dsp_order                decimal(4,1)   NULL,            -- 显示顺序（源表 DSPORDER，数值小者靠前；源侧精度为一位小数，同步按十进制一位小数搬运）
    images                   nvarchar(1000) NULL,            -- 会议室图片编号串（源表 IMAGES，逗号分隔的图片资源编号如「59880,59881」，不是 URL；空表示无图）
    manager_ids              nvarchar(1000) NULL,            -- 负责人编号串（源表 HRMIDS，逗号分隔的 SLECOLOGY.HRMRESOURCE.ID 串；空表示源侧未登记）
    room_type_id             int            NULL,            -- 会议室类型编号（源表 MRTYPE，关联 SLECOLOGY.MEETINGROOM_TYPE.ID，字典取值 1 对内 / 2 对外 / 501 活动室；源侧另有 0 表示未分类，字典表无对应行）
    screen_show_type         int            NULL,            -- 门屏显示类型（源表 SCREENSHOWTYPE，取值来源：泛微 e-cology 会议模块代码内枚举，本仓不解释不消费）
    arrange_seat             int            NULL,            -- 是否支持座席编排（源表 ARRANGESEAT，0 否 / 1 是，实测全为 0）
    before_show_meeting_time int            NULL,            -- 门屏提前显示会议的时间（源表 BEFORESHOWMEETINGTIME，单位分钟，0 表示未设置）
    show_qrcode_flag         int            NULL,            -- 是否在门屏显示二维码（源表 ISSHOWQRCODE，0 否 / 1 是）
    ewsemail                 nvarchar(200)  NULL,            -- Exchange 资源邮箱地址（源表 EWSEMAIL，泛微侧与 Exchange 会议室资源同步用，实测全为空即该同步未启用）
    room_attribute           int            NULL,            -- 会议室属性（源表 ROOMATTRIBUTE，取值来源：泛微 e-cology 会议模块代码内枚举，本仓不解释不消费）
    vrm_check                int            NULL,            -- 是否视频会议校验（源表 VRMCHECK，0 否 / 1 是，取值语义来源：泛微 e-cology 代码内枚举）
    slaver_rooms             nvarchar(500)  NULL,            -- 关联从属会议室编号串（源表 SLAVERROOMS，逗号分隔的泛微会议室编号，与本表 oa_room_id 同口径）
    city_id                  int            NULL,            -- 所在城市编号（源表 MYCITY，关联泛微侧城市字典；实测全为 0，即源侧未启用该列）
    building                 nvarchar(500)  NULL,            -- 所在楼栋（源表 MYBUILDING 原文，实测全为空，楼栋名实际写在 room_name）
    floor_name               nvarchar(500)  NULL,            -- 所在楼层（源表 MYFLOOR 原文，实测全为空，楼层实际写在 room_name）
    allow_min_num            int            NULL,            -- 可预约人数下限（源表 ALLOWMINNUM，单位人；是否生效看 min_num_check 开关，开关关闭时本列不参与约束）
    allow_max_num            int            NULL,            -- 可预约人数上限（源表 ALLOWMAXNUM，单位人；0 表示源侧未登记，是否生效看 max_num_check 开关）
    min_num_check            int            NULL,            -- 人数下限校验开关（源表 MINNUMCHK，0 不校验 / 1 校验）
    max_num_check            int            NULL,            -- 人数上限校验开关（源表 MAXNUMCHK，0 不校验 / 1 校验）
    min_num_check_type       int            NULL,            -- 人数下限校验方式（源表 MINNUMCHKTYPE，取值来源：泛微 e-cology 代码内枚举，本仓不解释不消费）
    max_num_check_type       int            NULL,            -- 人数上限校验方式（源表 MAXNUMCHKTYPE，取值来源：泛微 e-cology 代码内枚举，本仓不解释不消费）
    can_order_day            int            NULL,            -- 可提前预约天数（源表 CANORDERDAY，单位自然日，0 表示源侧未限制）
    max_order_day            int            NULL,            -- 单次最长预约天数（源表 MAXORDERDAY，单位自然日，0 表示源侧未限制）
    only_workday             int            NULL,            -- 是否仅限工作日预约（源表 ONLYWORKDAY，0 否 / 1 是）
    area_name                nvarchar(200)  NULL,            -- 归属分公司名称（派生列，同步时按 subcompany_id 解析 SLECOLOGY.HRMSUBCOMPANY.SUBCOMPANYNAME 落库，源表无此列；解析不到时留空）
    room_type_name           nvarchar(200)  NULL,            -- 会议室类型名称（派生列，同步时按 room_type_id 解析 SLECOLOGY.MEETINGROOM_TYPE.NAME 落库，源表无此列；编号为 0 或解析不到时留空）
    created_by               nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_room_created_by DEFAULT '''',       -- 创建者（记同步任务归属应用名，脚本链路无登录用户）
    created_by_id            nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_room_created_by_id DEFAULT '''',    -- 创建人工号（同步链路无登录用户，恒为空串）
    created_time             datetime       NOT NULL CONSTRAINT DF_meeting_room_created_time DEFAULT GETDATE(), -- 创建时间（同步脚本首次插入该行时的数据库时刻，UTC）
    updated_by               nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_room_updated_by DEFAULT '''',       -- 更新者（记同步任务归属应用名，脚本链路无登录用户）
    updated_by_id            nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_room_updated_by_id DEFAULT '''',    -- 更新人工号（同步链路无登录用户，恒为空串）
    updated_time             datetime       NULL,                                                      -- 更新时间（同步脚本本轮改写该行时刷新的数据库时刻，UTC；源侧无变化的行保持原值）
    remark                   nvarchar(500)  NULL,                                                      -- 备注（本表由同步脚本维护、无界面写入方，恒留空）
    del_flag                 char(1)        NOT NULL CONSTRAINT DF_meeting_room_del_flag DEFAULT ''0'',  -- 删除标志（''0'' 存在 / ''2'' 源表已撤销；源侧撤销的会议室由同步置标志保留，历史会议引用不悬空）
    CONSTRAINT pk_meeting_room PRIMARY KEY (room_id)
);');
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'uk_oa_room_id' AND object_id = OBJECT_ID(N'dbo.meeting_room'))
EXEC(N'CREATE UNIQUE INDEX uk_oa_room_id ON dbo.meeting_room (oa_room_id) WHERE del_flag = ''0'';');

-- ---------- dbo.meeting_room 的后加列: image_urls(本仓自管列, 同步列清单不含它) ----------
IF NOT EXISTS (SELECT 1 FROM sys.columns AS c INNER JOIN sys.tables AS t ON c.object_id = t.object_id WHERE t.name = N'meeting_room' AND c.name = N'image_urls')
EXEC(N'ALTER TABLE dbo.meeting_room ADD image_urls nvarchar(2000) NULL;  -- 会议室照片的本侧对象存储直链（多张逗号分隔，与 images 列同序）；本仓自管列，同步脚本的 COLS 不含它、逐轮同步不会覆盖');

-- ---------- dbo.meeting_room 的后加列: site_code(园区码, 本仓不消费, 由门户侧任务补算) ----------
IF NOT EXISTS (SELECT 1 FROM sys.columns AS c INNER JOIN sys.tables AS t ON c.object_id = t.object_id WHERE t.name = N'meeting_room' AND c.name = N'site_code')
EXEC(N'ALTER TABLE dbo.meeting_room ADD site_code nvarchar(50) NULL;  -- 园区码（滨江 / 黄姑山 / 其他，由应用侧按 room_name 前缀判定后写入；NULL 表示尚未判定，不等于「其他」；本仓自管列，同步脚本的 COLS 不含它、逐轮同步不会覆盖）');
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_meeting_site_code' AND object_id = OBJECT_ID(N'dbo.meeting_room'))
EXEC(N'CREATE INDEX idx_meeting_site_code ON dbo.meeting_room (site_code) WHERE del_flag = ''0'';');
EXEC(N'SELECT COUNT(1) AS total_rows,
             SUM(CASE WHEN site_code IS NULL THEN 1 ELSE 0 END) AS not_filled,
             SUM(CASE WHEN site_code = N''滨江'' THEN 1 ELSE 0 END) AS binjiang,
             SUM(CASE WHEN site_code = N''黄姑山'' THEN 1 ELSE 0 END) AS huanggushan,
             SUM(CASE WHEN site_code = N''其他'' THEN 1 ELSE 0 END) AS other_site
      FROM dbo.meeting_room
      WHERE del_flag = ''0'';');

-- ---------- dbo.meeting_booking: 泛微会议预约镜像(一条预约 × 一间房一行, 本服务只读) ----------
IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(N'dbo.meeting_booking') AND type = N'U')
EXEC(N'CREATE TABLE dbo.meeting_booking (
    booking_id        bigint IDENTITY(1,1) NOT NULL,  -- 预约行编号（本表自增代理主键，同步不改写，对外一律使用 oa_booking_id + oa_room_id）
    oa_booking_id     int            NOT NULL,        -- 泛微预约编号（源表 SLECOLOGY.MEETING.ID 原值；一条预约占用多间房时该值重复出现，与本表主键无关）
    oa_room_id        int            NOT NULL,        -- 被占用的会议室编号（源表 ADDRESS 按英文逗号拆分后的单个取值，关联本库 meeting_room.oa_room_id；未登记房间的预约不入本表）
    topic             nvarchar(1000) NULL,            -- 会议主题（源表 NAME 原文，页面用它作占用条标题）
    begin_date        date           NOT NULL,        -- 占用起始日期（源表 BEGINDATE 原文 yyyy-MM-dd 转日期；跨天预约的中间日由读取侧按本列与 end_date 的交集拆段）
    end_date          date           NOT NULL,        -- 占用截止日期（源表 ENDDATE 原文，实测恒不早于 begin_date；单日预约两列相同）
    begin_time        char(5)        NOT NULL,        -- 每日起始时刻（源表 BEGINTIME 归一为 HH:mm，实测该列恒 5 位；跨天预约只在首日生效，中间日按整日占用）
    end_time          char(5)        NOT NULL,        -- 每日结束时刻（源表 ENDTIME 归一为 HH:mm，源侧另有 25 行带秒即 8 位，同步截前 5 位；末日只取到本时刻）
    creater_id        int            NULL,            -- 预约人编号（源表 CREATER，关联 SLECOLOGY.HRMRESOURCE.ID；展示用姓名见派生列 booker_name）
    booker_name       nvarchar(200)  NULL,            -- 预约人姓名（派生列，同步时按 creater_id 解析 SLECOLOGY.HRMRESOURCE.LASTNAME 落库，源表无此列；实测窗口内 1827 人全部解析得到）
    member_count      int            NULL,            -- 与会人数（源表 TOTALMEMBER；源侧未统计时为 NULL，不当成 0 人）
    oa_status         int            NULL,            -- 源表预约状态（MEETINGSTATUS 原值，实测窗口内见 0/1/2/3/4/5/6 七档，2 占 91%；泛微侧字典未确认，仅 4 与取消行高度重合，各档语义按本表数据侧观测登记）
    oa_cancel_flag    char(1)        NOT NULL CONSTRAINT DF_meeting_booking_cancel DEFAULT ''0'',  -- 取消标志（源表 CANCEL 原文，NULL 归一为 ''0''；''1'' 表示该预约在泛微侧已取消，页面默认不画）
    repeat_type       int            NOT NULL CONSTRAINT DF_meeting_booking_repeat DEFAULT 0,      -- 循环方式（源表 REPEATTYPE 原值；本表只搬 0 的单日/跨天行，故实测恒为 0，保留该列是为了让源侧改动搬运范围时看得出是哪一类）
    request_id        int            NULL,            -- 关联流程编号（源表 REQUESTID，实测窗口内约半数预约走过审批流程、其余为 0 即直接登记）
    room_address_raw  nvarchar(1000) NULL,            -- 会议室编号串原文（源表 ADDRESS 原文，逗号分隔；本表按它拆行，留原文以便回溯是哪一条源预约）
    src_modify_time   nvarchar(20)   NULL,            -- 源侧最后改动时间（源表 MODIFYDATETIME 原文 yyyy-MM-dd HH:mm:ss，实测窗口内 1397 行为空即源侧未写过该列；原样搬运不转日期，空串与 NULL 都不解释）
    created_by        nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_booking_created_by DEFAULT '''',       -- 创建者（记同步任务归属应用名，脚本链路无登录用户）
    created_by_id     nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_booking_created_by_id DEFAULT '''',    -- 创建人工号（同步链路无登录用户，恒为空串）
    created_time      datetime       NOT NULL CONSTRAINT DF_meeting_booking_created_time DEFAULT GETDATE(), -- 创建时间（同步脚本首次插入该行时的数据库时刻，UTC）
    updated_by        nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_booking_updated_by DEFAULT '''',       -- 更新者（记同步任务归属应用名，脚本链路无登录用户）
    updated_by_id     nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_booking_updated_by_id DEFAULT '''',    -- 更新人工号（同步链路无登录用户，恒为空串）
    updated_time      datetime       NULL,                                                      -- 更新时间（同步脚本本轮改写该行时刷新的数据库时刻，UTC；源侧无变化的行保持原值）
    remark            nvarchar(500)  NULL,                                                      -- 备注（本表由同步脚本维护、无界面写入方，恒留空）
    del_flag          char(1)        NOT NULL CONSTRAINT DF_meeting_booking_del_flag DEFAULT ''0'',  -- 删除标志（''0'' 存在 / ''2'' 源表已撤销或已滚出搬运窗口；撤销行保留而不物理删，便于回溯某天日历为什么少一条）
    CONSTRAINT pk_meeting_booking PRIMARY KEY (booking_id)
);');
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'uk_oa_booking_room' AND object_id = OBJECT_ID(N'dbo.meeting_booking'))
EXEC(N'CREATE UNIQUE INDEX uk_oa_booking_room ON dbo.meeting_booking (oa_booking_id, oa_room_id);');
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_booking_date_span' AND object_id = OBJECT_ID(N'dbo.meeting_booking'))
EXEC(N'CREATE INDEX ix_booking_date_span ON dbo.meeting_booking (end_date, begin_date, oa_room_id);');
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_booking_room_date' AND object_id = OBJECT_ID(N'dbo.meeting_booking'))
EXEC(N'CREATE INDEX ix_booking_room_date ON dbo.meeting_booking (oa_room_id, begin_date);');

-- ---------- dbo.meeting_booking_member: 预约参与人镜像(按人拆行, 本服务只读) ----------
IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(N'dbo.meeting_booking_member') AND type = N'U')
EXEC(N'CREATE TABLE dbo.meeting_booking_member (
    member_id         bigint IDENTITY(1,1) NOT NULL,  -- 参与人行编号（本表自增代理主键，同步不改写，对外一律使用 oa_booking_id + person_id）
    oa_booking_id     int            NOT NULL,        -- 泛微预约编号（源表 SLECOLOGY.MEETING.ID 原值，关联本库 meeting_booking.oa_booking_id；一条预约占多间房时镜像表有多个房行，本表仍只一行）
    person_id         int            NOT NULL,        -- 参与人编号（源表 MEETING.HRMMEMBERS 按英文逗号拆分后的单个取值，关联 SLECOLOGY.HRMRESOURCE.ID，与 meeting_booking.creater_id 同一编号体系；实测该串恒包含预约人本人，故预约人天然也是本表一行）
    created_by        nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_booking_member_created_by DEFAULT '''',       -- 创建者（记同步任务归属应用名，脚本链路无登录用户）
    created_by_id     nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_booking_member_created_by_id DEFAULT '''',    -- 创建人工号（同步链路无登录用户，恒为空串）
    created_time      datetime       NOT NULL CONSTRAINT DF_meeting_booking_member_created_time DEFAULT GETDATE(), -- 创建时间（同步脚本首次插入该行时的数据库时刻，UTC）
    updated_by        nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_booking_member_updated_by DEFAULT '''',       -- 更新者（记同步任务归属应用名，脚本链路无登录用户）
    updated_by_id     nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_booking_member_updated_by_id DEFAULT '''',    -- 更新人工号（同步链路无登录用户，恒为空串）
    updated_time      datetime       NULL,                                                      -- 更新时间（同步脚本本轮改写该行时刷新的数据库时刻，UTC；本表无业务比对列，正常轮次不刷新）
    remark            nvarchar(500)  NULL,                                                      -- 备注（本表由同步脚本维护、无界面写入方，恒留空）
    del_flag          char(1)        NOT NULL CONSTRAINT DF_meeting_booking_member_del_flag DEFAULT ''0'',  -- 删除标志（''0'' 存在 / ''2'' 该人已不在该预约的参与人串内或预约已滚出搬运窗口；撤销行保留而不物理删，便于回溯某人的会议列表为什么少一条）
    CONSTRAINT pk_meeting_booking_member PRIMARY KEY (member_id)
);');
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'uk_oa_booking_person' AND object_id = OBJECT_ID(N'dbo.meeting_booking_member'))
EXEC(N'CREATE UNIQUE INDEX uk_oa_booking_person ON dbo.meeting_booking_member (oa_booking_id, person_id);');
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_booking_member_person' AND object_id = OBJECT_ID(N'dbo.meeting_booking_member'))
EXEC(N'CREATE INDEX idx_booking_member_person ON dbo.meeting_booking_member (person_id, oa_booking_id);');

-- ---------- dbo.meeting_booking_member 的后加列: person_name(同步时把编号换成姓名一起落库) ----------
IF NOT EXISTS (SELECT 1 FROM sys.columns AS c INNER JOIN sys.tables AS t ON c.object_id = t.object_id WHERE t.name = N'meeting_booking_member' AND c.name = N'person_name')
EXEC(N'ALTER TABLE dbo.meeting_booking_member ADD person_name nvarchar(200) NULL;  -- 参与人姓名（同步脚本按 SLECOLOGY.HRMRESOURCE.ID = person_id 取 LASTNAME 落库，与 meeting_booking.booker_name 同一取词来源；源侧该编号查无人员时留 NULL，读取侧折算为占位文案而不是静默少一人）');

-- ---------- dbo.meeting_room_local: 本侧自管台账(本仓唯一有权写入的表; uk_local_oa_room_id 是并发新增回 409 的判据来源) ----------
IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(N'dbo.meeting_room_local') AND type = N'U')
EXEC(N'CREATE TABLE dbo.meeting_room_local (
    room_local_id   bigint IDENTITY(1,1) NOT NULL,  -- 本侧登记行编号（本表自增代理主键，不对外下发，对外一律使用 oa_room_id）
    oa_room_id      int            NOT NULL,        -- 泛微会议室编号（有镜像行时等于 meeting_room.oa_room_id；本侧新增的房间由服务端按本表最小值减一分配负数编号，与泛微侧正数编号天然不冲突）
    room_name       nvarchar(1000) NOT NULL CONSTRAINT DF_meeting_room_local_room_name DEFAULT '''',       -- 会议室名称（本侧生效值，整表单覆写镜像列；空串只出现在数据未填的异常态，页面按空串显示「（无名）」）
    area_name       nvarchar(200)  NOT NULL CONSTRAINT DF_meeting_room_local_area_name DEFAULT '''',      -- 归属区域（仅本侧新增的房间取本列值；有镜像行时一律以 meeting_room.area_name 为准，本列不参与展示——区域由泛微台账维护，本页按区域收口，不该被本地改掉）
    room_type_name  nvarchar(200)  NOT NULL CONSTRAINT DF_meeting_room_local_room_type_name DEFAULT '''', -- 会议室类型名称（本侧生效值，整表单覆写派生列 room_type_name；空串表示未分类）
    allow_max_num   int            NOT NULL CONSTRAINT DF_meeting_room_local_allow_max_num DEFAULT 0,     -- 可容纳人数（单位人，本侧生效值，整表单覆写镜像列；0 表示未登记容量，与镜像列同口径，禁止当成「坐得下 0 人」展示）
    equipment       nvarchar(1000) NOT NULL CONSTRAINT DF_meeting_room_local_equipment DEFAULT '''',      -- 设施设备（本侧生效值，逗号分隔的自由文本如「投影仪,白板」，整表单覆写镜像列）
    room_desc       nvarchar(1000) NOT NULL CONSTRAINT DF_meeting_room_local_room_desc DEFAULT '''',      -- 会议室说明（本侧生效值，自由文本，整表单覆写镜像列 room_desc）
    active_flag     char(1)        NOT NULL CONSTRAINT DF_meeting_room_local_active_flag DEFAULT ''1'',   -- 启用标志（''1'' 启用 / ''0'' 停用，本侧生效值，与下发给页面的 active 同形；取值语义与泛微侧 oa_status 的 ''1''/''2'' 无等值关系，且与字典 sys_normal_disable 相反，禁止套字典）
    image_urls      nvarchar(2000) NOT NULL CONSTRAINT DF_meeting_room_local_image_urls DEFAULT '''',     -- 实景照片直链（本侧生效值，多张以英文逗号分隔，整表单覆写镜像表的自管列 image_urls；空串表示本侧不给照片）
    created_by      nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_room_local_created_by DEFAULT '''',     -- 创建者（用户昵称）
    created_by_id   nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_room_local_created_by_id DEFAULT '''',  -- 创建人工号（sys_user.employee_id，空串表示系统 / 未记录）
    created_time    datetime       NOT NULL CONSTRAINT DF_meeting_room_local_created_time DEFAULT GETDATE(), -- 创建时间（本行首次登记时的数据库时刻，UTC）
    updated_by      nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_room_local_updated_by DEFAULT '''',     -- 更新者（用户昵称）
    updated_by_id   nvarchar(64)   NOT NULL CONSTRAINT DF_meeting_room_local_updated_by_id DEFAULT '''',  -- 更新人工号（sys_user.employee_id，空串表示系统 / 未记录）
    updated_time    datetime       NULL,                                                                -- 更新时间（本行最近一次改写时的数据库时刻，UTC）
    remark          nvarchar(500)  NULL,                                                                -- 备注
    del_flag        char(1)        NOT NULL CONSTRAINT DF_meeting_room_local_del_flag DEFAULT ''0'',     -- 删除标志（''0'' 存在 / ''2'' 删除；本侧登记行一律软删除，镜像表同名行不受影响）
    CONSTRAINT pk_meeting_room_local PRIMARY KEY (room_local_id)
);');
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'uk_local_oa_room_id' AND object_id = OBJECT_ID(N'dbo.meeting_room_local'))
EXEC(N'CREATE UNIQUE INDEX uk_local_oa_room_id ON dbo.meeting_room_local (oa_room_id) WHERE del_flag = ''0'';');
