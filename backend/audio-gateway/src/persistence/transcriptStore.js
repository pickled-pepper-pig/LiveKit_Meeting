// Track 1 - 转写持久化: TranscriptStore 内存实现
//
// 背景: 公司生产最终落到 SQL Server, 当前已实现 SqlServerTranscriptStore
//       (见 sqlServerStore.js, 通过 gateway .env 的 DB_* 配置切换)。
// 本文件定义内存实现(与 sql/schema.sql 三张表一一对应), 用于:
//   - 无 DB 的演示环境 (DB_ENABLED=false)
//   - 作为同构接口参考: 与 SqlServerTranscriptStore 保持相同方法签名。
//
// 数据模型(SQL Server 三张表):
//   Meeting            -> meetings   Map<room, meeting>
//   MeetingParticipant -> participants Map<`room:participant`, row>
//   TranscriptSegment  -> segments   Map<room, row[]>

// 会议"空闲宽限": 同名房间在该时间内重新入会视为同一场会议的延续
// (断开重连、刷新页面、关掉再开 AI 转写都会让链路A 连接短暂断开 -> 会议被标记 ended);
// 超过宽限再进同名房间 = 开新的一场, 问答/总结上下文不再混入上次会议内容。
const MEETING_IDLE_GRACE_MS = Number(process.env.MEETING_IDLE_GRACE_MS ?? 5 * 60 * 1000);

// 决策/待办正文与负责人的入库长度上限(与 SQL Server 列宽一致; 超长截断而不是让整次
// 写入失败 —— LLM 输出长度不可控, 单条超长不该连带丢掉本场其它纪要项)
const AI_TEXT_MAX = 1024;
const AI_OWNER_MAX = 128;

/**
 * 归一化纪要条目(内存/SQL Server 两个实现共用, 保证 DB_ENABLED 两侧行为一致):
 * 正文必须是非空字符串否则丢弃; owner 空串归一为 null; sourceStartMs 非有限数归一为 null;
 * todos 额外把 status 收敛为 open/done。
 */
export function normAiItems(items, { withStatus = false } = {}) {
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    const text = typeof it?.text === "string" ? it.text.trim() : "";
    if (!text) continue;
    const src = Number(it?.sourceStartMs);
    const row = {
      text: text.slice(0, AI_TEXT_MAX),
      owner: typeof it?.owner === "string" && it.owner.trim()
        ? it.owner.trim().slice(0, AI_OWNER_MAX)
        : null,
      sourceStartMs: Number.isFinite(src) ? Math.trunc(src) : null,
    };
    if (withStatus) row.status = it?.status === "done" ? "done" : "open";
    out.push(row);
  }
  return out;
}

class MemoryTranscriptStore {
  constructor() {
    this.current = new Map();         // room -> 当前这一场 meeting row
    this.meetingLog = [];             // 所有会议(同名房间多场), 供 /meetings 列举
    this.participants = new Map();    // `${meetingId}:${participant}` -> participant row
    this.segments = new Map();        // room -> segment row[]
    this.decisions = new Map();       // meetingId -> decision row[]  (Phase 4 AI 纪要)
    this.todos = new Map();           // meetingId -> todo row[]      (Phase 4 AI 纪要)
    this._id = 0;                     // 模拟 BIGINT IDENTITY
  }

  _nextId() {
    return ++this._id;
  }

  _now() {
    return new Date();
  }

  _insertMeeting(room) {
    const m = {
      id: this._nextId(),
      roomName: room,
      title: null,
      status: "active",
      startedAt: this._now(),
      endedAt: null,
      createdAt: this._now(),
    };
    this.current.set(room, m);
    this.meetingLog.push(m);
    return m;
  }

  /** 追加转写用: 归属当前这一场(已 ended 也归它, 会议结束后的迟到 final 不应新开一场) */
  _meetingForAppend(room) {
    return this.current.get(room) ?? this._insertMeeting(room);
  }

  /** 场次最后活动时间(最后一条转写落库时间; 无转写则用开始时间) */
  _lastActivity(m) {
    const rows = this.segments.get(m.roomName) ?? [];
    let last = new Date(m.startedAt).getTime();
    for (const r of rows) {
      if (r.meetingId !== m.id) continue;
      const t = new Date(r.createdAt).getTime();
      if (t > last) last = t;
    }
    return last;
  }

  /**
   * 参会者加入用: 最近一场最后活动在宽限内 -> 复用(同一场会议的延续, 含断开重连/
   * 刷新页面/关掉再开 AI 转写, 必要时把 ended 续回 active); 超过宽限 -> 新建一场。
   */
  _meetingForJoin(room) {
    const m = this.current.get(room);
    if (m && Date.now() - this._lastActivity(m) < MEETING_IDLE_GRACE_MS) {
      if (m.status !== "active") {
        m.status = "active";
        m.endedAt = null;
      }
      return m;
    }
    return this._insertMeeting(room);
  }

  _upsertParticipant(meetingId, participant, displayName) {
    const key = `${meetingId}:${participant}`;
    let p = this.participants.get(key);
    if (!p) {
      p = {
        id: this._nextId(),
        meetingId,
        participant,
        displayName: displayName ?? null,
        joinedAt: this._now(),
        leftAt: null,
      };
      this.participants.set(key, p);
    } else {
      if (displayName != null) p.displayName = displayName;
      if (p.leftAt != null) p.leftAt = null; // 重新加入
    }
    return p;
  }

  /**
   * 落一条 final 转写段 (partial 不会走到这里)
   * @param {object} seg gateway transcript 事件(final)
   * @returns {Promise<object>} 落库后的行(带 id/createdAt)
   */
  async appendSegment(seg) {
    const room = seg.room;
    const meeting = this._meetingForAppend(room);
    this._upsertParticipant(meeting.id, seg.participant);

    const row = {
      id: this._nextId(),
      meetingId: meeting.id,
      participant: seg.participant,
      speaker: seg.participantName ?? seg.participant,
      speakerOverridden: !!seg.speakerOverride,
      link: seg.link ?? "A",
      engineSessionId: seg.engineSessionId ?? null,
      text: seg.text,
      startMs: seg.startMs ?? 0,
      endMs: seg.endMs ?? 0,
      asrModel: seg.asrModel ?? null,
      latencyMs: seg.latencyMs ?? null,
      spkSimSelf: seg.spkSim?.self ?? null,
      spkSimOther: seg.spkSim?.other ?? null,
      spkSimOtherName: seg.spkSim?.otherName ?? null,
      createdAt: this._now(),
    };
    if (!this.segments.has(room)) this.segments.set(room, []);
    this.segments.get(room).push(row);
    return row;
  }

  /** 参会者加入(链路A REGISTER); 上一场已结束则开启新的一场 */
  async markParticipantJoined(room, participant, displayName) {
    const meeting = this._meetingForJoin(room);
    return this._upsertParticipant(meeting.id, participant, displayName);
  }

  /** 参会者离开(链路A 断开); 只影响当前这一场 */
  async markParticipantLeft(room, participant) {
    const m = this.current.get(room);
    if (!m) return;
    const p = this.participants.get(`${m.id}:${participant}`);
    if (p) p.leftAt = this._now();
  }

  /** 会议结束(房间内无活跃链路A 连接时); 只结束当前这一场 */
  async endMeeting(room) {
    const m = this.current.get(room);
    if (m && m.status === "active") {
      m.status = "ended";
      m.endedAt = this._now();
    }
  }

  async getMeeting(room) {
    return this.current.get(room) ?? null;
  }

  /** 按 MeetingId 取该场(用于历史会议页查看任意一场, 不局限于"最近一场") */
  async getMeetingById(meetingId) {
    return this.meetingLog.find((m) => m.id === Number(meetingId)) ?? null;
  }

  /**
   * 查询某一场会议的转写, 按 EndMs 升序。
   * 必须按 meetingId 过滤: 同名房间会被复用(每场一条 Meeting),
   * 只按 room 查会把历次会议内容全部带出来 -> 问答/总结混入往期内容。
   * @param {string} room
   * @param {{ limit?: number, meetingId?: number }} [opts]
   *   meetingId 指定场次(历史会议页查看任意一场); 不传则取该房间"最近一场"。
   */
  async getSegments(room, { limit, meetingId } = {}) {
    const mid =
      meetingId != null ? Number(meetingId) : this.current.get(room)?.id;
    if (mid == null) return [];
    const rows = (this.segments.get(room) ?? [])
      .filter((r) => r.meetingId === mid)
      .sort((a, b) => a.endMs - b.endMs);
    return typeof limit === "number" ? rows.slice(-limit) : rows;
  }

  async listMeetings() {
    return this.meetingLog
      .map((m) => ({
        ...m,
        segmentCount: (this.segments.get(m.roomName) ?? []).filter((r) => r.meetingId === m.id).length,
      }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * 与 SqlServerTranscriptStore.listHistoryRows 同构, 但只能覆盖"会议场次"这一半:
   * 录音行(dbo.Recording)始终在 SQL 里, 内存模式下拿不到, 因此不产出"仅录音"行、
   * rows[].recordings 恒为空。DB_ENABLED=false 只是无 DB 的演示环境, 不做双份实现。
   */
  async listHistoryRows({ page = 1, pageSize = 10, from = null, to = null, q = null } = {}) {
    const size = Math.min(200, Math.max(1, Math.floor(pageSize) || 10));
    const cur = Math.max(1, Math.floor(page) || 1);
    const kw = q ? q.replace(/^%|%$/g, "").toLowerCase() : null;
    const hit = (s) => !kw || String(s ?? "").toLowerCase().includes(kw);
    const all = await this.listMeetings();
    const rows = all
      .filter((m) => {
        const t = m.startedAt ? new Date(m.startedAt).getTime() : NaN;
        if ((from != null || to != null) && Number.isFinite(t)) {
          if (from != null && t < from) return false;
          if (to != null && t > to) return false;
        }
        return hit(m.roomName) || hit(m.title);
      })
      .map((m) => ({
        key: `m:${m.id}`,
        kind: "meeting",
        meetingId: m.id,
        roomName: m.roomName,
        title: m.title ?? null,
        status: m.status,
        startedAt: m.startedAt,
        endedAt: m.endedAt ?? null,
        segmentCount: m.segmentCount,
        participantCount: m.participantCount ?? null,
        recCount: 0,
        recordings: [],
      }));
    return { total: rows.length, rows: rows.slice((cur - 1) * size, cur * size) };
  }

  /**
   * 写入某一场的 AI 纪要(决策/待办/标题) —— 与 SqlServerTranscriptStore.saveMeetingAi 同构。
   * 覆盖式重写(整表替换该场), title 只在当前为 NULL 时写入。
   */
  async saveMeetingAi(meetingId, payload = {}) {
    const mid = Number(meetingId);
    const m = this.meetingLog.find((x) => x.id === mid);
    const res = { ok: false, meetingId: mid, titleUpdated: false, decisions: 0, todos: 0 };
    if (!m) return { ...res, error: `meeting ${mid} not found` };

    let titleUpdated = false;
    const title = typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim().slice(0, 256)
      : null;
    if (title && m.title == null) {
      m.title = title;
      titleUpdated = true;
    }

    let decisionCount = 0;
    if (payload.decisions != null) {
      const rows = normAiItems(payload.decisions).map((d) => ({
        id: this._nextId(),
        meetingId: mid,
        ...d,
        createdAt: this._now(),
      }));
      this.decisions.set(mid, rows);
      decisionCount = rows.length;
    }
    let todoCount = 0;
    if (payload.todos != null) {
      const rows = normAiItems(payload.todos, { withStatus: true }).map((t) => ({
        id: this._nextId(),
        meetingId: mid,
        ...t,
        createdAt: this._now(),
      }));
      this.todos.set(mid, rows);
      todoCount = rows.length;
    }
    return { ok: true, meetingId: mid, titleUpdated, decisions: decisionCount, todos: todoCount };
  }

  /** 读取某一场的 AI 纪要; 场次不存在返回 null(与 getMeetingById 一致) */
  async getMeetingAi(meetingId) {
    const mid = Number(meetingId);
    const m = this.meetingLog.find((x) => x.id === mid);
    if (!m) return null;
    return {
      meetingId: mid,
      roomName: m.roomName,
      title: m.title ?? null,
      decisions: (this.decisions.get(mid) ?? []).map((r) => ({ ...r })),
      todos: (this.todos.get(mid) ?? []).map((r) => ({ ...r })),
    };
  }

  /**
   * 与 SqlServerTranscriptStore.saveAudit 同构, 但内存模式无库可写: 只打一行结构化
   * 日志留痕, 不存进内存(审计是只写不改的流水, 放进无上限的 Map 只会在长跑中吃掉内存,
   * 而进程一重启它就没了 —— 那不是审计, 是假装审计)。
   * 返回值语义与 SQL 版一致: "已留痕, 调用方无需再自己兜底打日志"。
   */
  async saveAudit(e = {}) {
    const f = (v, max = 128) => String(v ?? "-").replace(/[\r\n\t]+/g, " ").slice(0, max);
    console.log(
      `[audit] action=${f(e.action, 48)} result=${f(e.result ?? "ok", 16)} ` +
        `actor=${f(e.actor)}${e.actorKnown ? "" : "(unverified)"} room=${f(e.room)} ` +
        `target=${f(e.target)} detail=${f(e.detail, 1024)}`
    );
    return true;
  }

  /**
   * 与 SqlServerTranscriptStore.listAuditLogs 同构, 但内存模式**根本没有审计存储**
   * (见 saveAudit 注释: 只写不改的流水放进无上限 Map 会吃内存, 重启即丢)。
   *
   * 这里刻意返回 total:-1 + error 而不是 { total: 0, rows: [] }:
   * 空结果会让界面显示"没有任何操作记录", 那是**假的安全感** —— 实际是"这里查不到"。
   * 调用方必须把 error 显式呈现给用户。
   */
  async listAuditLogs() {
    return { total: -1, rows: [], error: "当前为内存模式(DB_ENABLED=false), 审计未落库、无法查询" };
  }

  /** 内存模式无库可清: 空操作(返回契约与 SQL 版一致, 调用方无需分情况处理) */
  async purgeAuditOlderThan() {
    return { deleted: 0, remaining: 0 };
  }

  async stats() {
    let totalSegments = 0;
    for (const arr of this.segments.values()) totalSegments += arr.length;
    let decisions = 0;
    for (const arr of this.decisions.values()) decisions += arr.length;
    let todos = 0;
    for (const arr of this.todos.values()) todos += arr.length;
    return {
      store: "memory",
      meetings: this.meetingLog.length,
      participants: this.participants.size,
      segments: totalSegments,
      decisions,
      todos,
    };
  }
}

export { MemoryTranscriptStore };
