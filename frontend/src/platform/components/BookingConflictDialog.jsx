// 「重复」预约撞上占用时的逐日预检表（登记会议弹窗的第三步，不是第四个入口）
//
// 为什么要这一张：一条重复的预约撞上占用，可能是五天里的一天，也可能是一天都不是。
// 直接回一句 409 让人自己试，等于要他把 12 月 7 号到 11 号一天一天试过去；
// 而服务端替他跳过被占的日子又是替他做主 —— 他可能本来就是要那三天里被占的那一天，
// 只是想换个时刻。所以把逐日实情摊开给他看，跳不跳由他点。
//
// 数据全部来自服务端预检（api.checkRoomBookingConflicts），这里**不自己判哪天算撞上**：
// 判据在 roomBookingLogic.js 的 planFreeDays，与登记写侧、日历画格子用的是同一份，
// 前端再算一套的话，两份口径迟早会在某一天上分叉，而分叉的表现是"明明说空着却订不上"。
//
// 段落数（freeSegments.length）也一并显示：跳天登记一次会落成多条预约，
// 每条能单独取消 —— 不写这一句，人会以为自己订的是"一场五天的会"，
// 之后取消时发现还剩三条挂在日历上，那一下会被读成取消没生效。
// 表里那几行是**展开后的日子**，按周重复的预约本来就只列勾中的那几天（周六日不在表里是对的，
// 不是漏了），所以这里没有再按星期二次筛一遍的必要。
import React from "react";
import { Button, Modal, Table, Tag } from "antd";
import { weekdayLabel } from "../pages/roomBookingShared.jsx";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/**
 * 'YYYY-MM-DD' -> 「12-07 周一」；取不出日期就原样给（服务端给的都是定宽串，走到异常分支说明源头变了）。
 * 不用 dayjs 带格式解析: 那是 customParseFormat 插件的形态，本仓没注册插件，两参形式会被退化成
 * new Date(str) 按 UTC 解释 —— 星期几正好是那种"差八小时就差一天"的取值（同 RoomBookingFormModal
 * 里 ymdToDayjs 的判断），按字段构造本地日期才没有这一档。
 */
function dayLabel(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? "").trim());
  if (!m) return String(text ?? "");
  const wd = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay();
  return `${m[2]}-${m[3]} ${WEEKDAYS[wd]}`;
}

/**
 * @param {object} p
 * @param {object|null} p.plan 预检返回体；null / allFree 时本窗不出现（调用方判过才开）
 * @param {string} [p.topic] 会议名称，只为标题下那句话更具体，不参与任何判定
 * @param {() => void} p.onClose 「返回调整」与右上角 ×：不改动任何东西
 * @param {() => void} p.onConfirm 「只登记 N 个空闲日」：调用方带 skipOccupied 重发那份原表单
 */
export default function BookingConflictDialog({ plan, topic, onClose, onConfirm }) {
  const days = Array.isArray(plan?.days) ? plan.days : [];
  const freeDays = Number(plan?.freeDays ?? 0) || 0;
  const occupiedDays = Number(plan?.occupiedDays ?? 0) || 0;
  const segments = Array.isArray(plan?.freeSegments) ? plan.freeSegments : [];
  const slot = `${plan?.beginTime ?? "?"}–${plan?.endTime ?? "?"}`;
  // 「每天」还是「每周一、三、五」出自服务端回的那份勾选 —— 这句话是复述**他刚填的东西**，
  // 在这里说成"每天"，一个只勾了工作日的人就会以为自己在把周六日一起占下
  const every = weekdayLabel(plan?.weekdays) || "每天";

  const columns = [
    {
      title: "日期",
      dataIndex: "date",
      width: 118,
      render: (v) => <span style={{ whiteSpace: "nowrap" }}>{dayLabel(v)}</span>,
    },
    {
      title: "这一时段",
      dataIndex: "free",
      width: 86,
      // 颜色只给"订不上"用（红是本平台的告警语义），空闲不必刷绿 —— 一整列绿底
      // 会把人眼引到"哪些能订"上，而这张表存在的意义是告诉他"哪些不能、被谁占了"
      render: (free) => (free ? <span className="muted">空着</span> : <Tag color="red" style={{ margin: 0 }}>已占用</Tag>),
    },
    {
      title: "占用方（登记人 · 时段）",
      dataIndex: "hits",
      render: (hits, row) => (row.free
        ? <span className="muted">—</span>
        : (hits ?? []).map((h, i) => (
          <div key={i} style={{ lineHeight: 1.7 }}>
            「{h.title || "未命名会议"}」{h.booker || "登记人未同步"} · {h.beginTime}–{h.endTime}
          </div>
        ))),
    },
  ];

  return (
    <Modal
      // antd 把弹层渲染到 body 下，而 platform.css 的规则全部以 .plf 开头（同登记表单那只）
      className="plf"
      open={!!plan && !plan.allFree}
      title="这一时段的占用情况"
      width={620}
      onCancel={() => onClose?.()}
      footer={
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <Button onClick={() => onClose?.()}>返回调整</Button>
          <Button type="primary" disabled={!freeDays} onClick={() => onConfirm?.()}>
            {freeDays ? `只登记 ${freeDays} 个空闲日` : "一天也订不上"}
          </Button>
        </div>
      }
    >
      <div style={{ marginBottom: 10, lineHeight: 1.8 }}>
        您申请的是 <b>{dayLabel(plan?.beginDate)}</b> 到 <b>{dayLabel(plan?.endDate)}</b>、{every === "每天" ? "每天" : `每${every}`} {slot}，共 {days.length} 天。
        <br />
        其中 <b style={{ color: "var(--red)" }}>{occupiedDays}</b> 天该时段已有别人的预约；
        {freeDays
          ? <>其余 <b>{freeDays}</b> 天该时段空着，可以订上，将登记为 <b>{segments.length}</b> 条预约（每条可单独取消）。</>
          : "一天都订不上，请换个时段、改日期或另选会议室。"}
      </div>
      {topic ? <div className="muted" style={{ marginBottom: 8, fontSize: 12 }}>会议名称：{topic}</div> : null}
      <Table
        rowKey="date"
        size="small"
        columns={columns}
        dataSource={days}
        pagination={false}
        scroll={{ y: 264 }}
      />
      <div className="muted" style={{ marginTop: 10, fontSize: 12, lineHeight: 1.7 }}>
        点「只登记 N 个空闲日」只订上面标着「空着」的那些天，被占的日子不做任何改动；
        想改时刻或换房间，点「返回调整」回到表单，填过的东西都还在。
      </div>
    </Modal>
  );
}
