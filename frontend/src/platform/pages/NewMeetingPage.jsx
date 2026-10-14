// 「发起会议」页(/new-meeting) —— 由原建档弹窗升格为独立路由
//
// 为什么建档要在入会**之前**: 归属法人公司、会议类别是归档与分区的输入;
// 出席名单不再手填 —— 由会中真实入会者自动合并(散会后落库), 提前建档只是让
// 散会后的 AI 纪要与合并名单有地方挂。
//
// 流程"建档 → 直接进会议室":
//   · POST /api/platform/minutes 不带 room —— 房间号=会议编号, 由 gateway 生成;
//     主持人也不提交, 服务端按验签身份写入。本页的主持人栏只是展示。
//   · 成功后跳 /meeting?room=<编号>&identity=<验签身份>。旧版要先停 /join 卡片确认
//     名字那一步已删: 这里的 identity 来自服务端验签(不是用户手敲), 不存在当年
//     "空身份入会错乱"的前提; 万一身份仍取不到, MeetingPage 自己会回退到 /join 兜底。
//   · 麦克风/摄像头沿用 localStorage 里的上次设置(MeetingPage 读同一份), 进房后可调。
import React, { useCallback, useState } from "react";
import { Checkbox, Input, Select } from "antd";
import { useNavigate } from "react-router-dom";
import { useMinutes } from "../MinutesContext.jsx";
import { createMinute } from "../api.js";
import { PLATFORM_PATHS } from "../routes.jsx";
import { POPUP_CLASS } from "../antdTheme.js";
import { toast } from "../toast.jsx";
import Icon from "../icons.jsx";
import silanLogo from "../../assets/silan.png";
// .fm/.field-err 等表单类与本页的 nm-* 卡同类, 都在 peripherals.css
import "./peripherals.css";

/** 必填项与它的中文名: 校验失败时要能指名道姓, 只说"请完善表单"等于没说 */
const REQUIRED = [
  ["title", "会议标题"],
  ["companyKey", "法人公司"],
  ["categoryKey", "会议类别"],
];

export default function NewMeetingPage() {
  const navigate = useNavigate();
  const { companies, categories, dictLoading, identity, me } = useMinutes();

  // 服务端身份优先, 退回门户/上次入会名字; "匿名"不是人名, 不该被当成主持人
  const suggestedName = identity && identity !== "匿名" ? identity : me && me !== "匿名" ? me : "";

  const [form, setForm] = useState(() => ({
    title: "",
    // 法人公司刻意不预选: 它是纪要的归档分区, 默认落一家公司 = 替用户做了一个他没做
    // 过的归属决定(原来会顺着侧栏的范围切换器带上 scope)。这一栏必填且只有三个选项,
    // 多点一下的成本远低于一场会归错公司之后再迁档。
    companyKey: "",
    categoryKey: "",
    background: "",
    restricted: false,
    // 进会议室后是否**自动开启**语音转文字(字幕/转写/问答的数据源)。默认开: 绝大多数人
    // 建会就是为了拿纪要, 而进了会还得手动点一下开关是白多一步。取消勾选则进去时是关的
    // —— 与开关本身一样, 会中随时可改, 且改的是全房间共享的会议级状态。
    transcribe: true,
  }));
  const [errors, setErrors] = useState({});
  const [fatal, setFatal] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const set = (k, v) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => (e[k] ? { ...e, [k]: undefined } : e));
  };

  const back = () => {
    // 直接深链进本页(门户 iframe 首屏)时没有可回的历史, 退回工作台比"点了没反应"好
    if (window.history.length > 1) navigate(-1);
    else navigate(PLATFORM_PATHS.dashboard);
  };

  const submit = useCallback(async () => {
    if (submitting) return;
    const missing = {};
    for (const [k, label] of REQUIRED) {
      if (!String(form[k] ?? "").trim()) missing[k] = `请填写${label}`;
    }
    setErrors(missing);
    // 缺什么只逐栏标红 + 栏下写一句: 不再往右上角飘一条红 toast —— 它与栏下的
    // "请填写会议标题"是同一句话说两遍, 而且会把人的视线从表单上拽走。
    if (Object.keys(missing).length) return;
    // 主办部门/地点/参会名单已下线: 不采集、不落库(服务端建档入口同样会丢弃这三项)
    // trim 前统一 String() 兜底: 曾有线上半成品包把这里的值弄成非字符串直接炸提交的事故
    const body = {
      title: String(form.title ?? "").trim(),
      companyKey: form.companyKey,
      categoryKey: form.categoryKey,
      // 空串一律传 undefined: gateway 的建档是"补录"复用的, undefined=不改这一列,
      // ''/null=清空这一列。留空的次要字段不该把已有档案抹掉。
      background: String(form.background ?? "").trim() || undefined,
      visibility: form.restricted ? "restricted" : "normal",
    };
    setSubmitting(true);
    setFatal("");
    try {
      const r = await createMinute(body);
      if (!r?.room) throw Object.assign(new Error("建档成功但未取回会议编号，请重试"), { status: 0 });
      toast.success(`已建档 ${r.code || ""}，正在进入会议室…`);
      // replace: 建完档再按后退回到一张已提交过的空表单没有意义, 还容易二次建档
      const q = new URLSearchParams({ room: r.room });
      if (suggestedName) q.set("identity", suggestedName);
      // 「语音转文字」勾了才带参数: 不勾 = 不带 = 与历史默认(进房不开转写)完全一致,
      // 于是这条新链路对老的 /join 入口零影响。它是"建档→入会"这一跳的一次性意图,
      // MeetingPage 取用后会从地址栏摘掉(会中刷新或把链接转给别人, 都不该再替人开转写)。
      if (form.transcribe) q.set("transcribe", "1");
      navigate(`${PLATFORM_PATHS.meeting}?${q}`, { replace: true });
    } catch (e) {
      // 建档失败必须留在表单里: 用户填的标题/背景不能因为一次 502 就重敲一遍
      setSubmitting(false);
      setFatal(
        e.status === 401
          ? `${e.message}。请从门户进入后再发起会议。`
          : e.message || "建档失败，请稍后重试"
      );
    }
  }, [form, navigate, submitting, suggestedName]);

  // 文案取舍: 这屏是"填完就走"的表单, 只留在提交前必须看到的话。
  // 原来卡片顶那段"会议本体由自建会议系统承载、这里登记的是归属与类别…"的机制说明、
  // 按钮后那句"房间号即会议编号；麦克风/摄像头沿用上次设置"都已删 —— 它们讲的是系统
  // 内部怎么分工, 对"该填哪几栏"没有增量信息(口径说明归工作台)。
  // 视觉走的是入会页 .pj-card 那一套(玻璃卡 + 品牌头 + 渐变主按钮), 但底色是亮的,
  // 类名自成一组 nm-*, 定义在 peripherals.css。
  return (
    <form className="page nm-page" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div className="nm-card">
        <div className="nm-head">
          <img className="nm-logo" src={silanLogo} alt="SiLan" title="SiLan" />
          <div className="nm-heading">
            <h1>发起会议</h1>
            <p>登记归属与类别，建档后直接进入会议室</p>
          </div>
        </div>
        <div className="nm-sep" />

        {!suggestedName ? (
          <div className="nm-alert">
            <Icon name="warn" />
            未识别到身份，服务端会拒绝匿名建档 —— 请从门户进入，或先以真实身份入过一次会。
          </div>
        ) : null}

        <div className="fm">
          <div className="f full">
            <label>主持人</label>
            {/* 只读展示: 建档时服务端按验签身份强制写 Meeting.Host(先到先得), 手填无效 */}
            <Input value={suggestedName || "未识别"} readOnly tabIndex={-1} />
          </div>

          <div className="f full">
            <label>
              会议标题 <i className="nm-req">*</i>
            </label>
            <Input
              status={errors.title ? "error" : undefined}
              value={form.title}
              onChange={(e) => set("title", e.target.value)}
              placeholder="例如：沟槽深度异常复测结果确认"
            />
            {errors.title ? <span className="field-err">{errors.title}</span> : null}
          </div>

          <div className="f">
            <label>
              法人公司 <i className="nm-req">*</i>
            </label>
            <Select
              className="fm-ctl"
              status={errors.companyKey ? "error" : undefined}
              popupClassName={POPUP_CLASS}
              value={form.companyKey || undefined}
              placeholder={dictLoading ? "加载中…" : "请选择"}
              onChange={(v) => set("companyKey", v ?? "")}
              options={companies.map((c) => ({ value: c.key, label: c.name }))}
            />
            {errors.companyKey ? <span className="field-err">{errors.companyKey}</span> : null}
          </div>

          <div className="f">
            <label>
              会议类别 <i className="nm-req">*</i>
            </label>
            <Select
              className="fm-ctl"
              status={errors.categoryKey ? "error" : undefined}
              popupClassName={POPUP_CLASS}
              value={form.categoryKey || undefined}
              placeholder={dictLoading ? "加载中…" : "请选择"}
              onChange={(v) => set("categoryKey", v ?? "")}
              options={categories.map((c) => ({ value: c.key, label: c.name }))}
            />
            {errors.categoryKey ? <span className="field-err">{errors.categoryKey}</span> : null}
          </div>

          <div className="f full">
            <label>议题背景(可留空)</label>
            <Input.TextArea
              rows={2}
              value={form.background}
              onChange={(e) => set("background", e.target.value)}
              placeholder="本次要确认什么问题、需要谁的结论"
            />
          </div>

          <div className="f full nm-secure">
            <Checkbox checked={form.restricted} onChange={(e) => set("restricted", e.target.checked)}>
              涉密会议
            </Checkbox>
            <span className="nm-secure-hint">勾选后只有进过会议室的人看得到，查阅申请由管理员审批</span>
          </div>

          <div className="f full nm-secure">
            <Checkbox checked={form.transcribe} onChange={(e) => set("transcribe", e.target.checked)}>
              语音转文字
            </Checkbox>
            <span className="nm-secure-hint">进入会议室即自动开始转写与字幕，会中可随时关；纪要散会后照常生成</span>
          </div>
        </div>

        {fatal ? (
          <div className="nm-alert nm-alert-err">
            <Icon name="warn" />
            建档失败：{fatal}
          </div>
        ) : null}

        <div className="nm-actions">
          <button type="submit" className="nm-submit" disabled={submitting}>
            <Icon name="cam" />
            {submitting ? "建档中…" : "建档并进入会议室"}
          </button>
          <button type="button" className="nm-ghost" onClick={back} disabled={submitting}>
            取消
          </button>
        </div>
      </div>
    </form>
  );
}
