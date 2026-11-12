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

// 会议"刷新窗": 同名房间的链路A 连接在此时间内重新入会视为同一场会议的延续
// (只兜快速刷新页面 / 网络抖动/断线秒级重连); 超过刷新窗再进同名房间 = 开新的一场,
// 上一场的录音/转写/问答不再混入本次会议。默认 10s(理由见 sqlServerStore.js 同名常量)。
const MEETING_IDLE_GRACE_MS = Number(process.env.MEETING_IDLE_GRACE_MS ?? 10 * 1000);

// 「链路A 归零后重连」的直接证据窗口(lastEmptyAt) —— 与 SqlServerTranscriptStore 的
// MEETING_REJOIN_GRACE_MS 同口径(默认 300s, 对齐 LiveKit empty_timeout, 理由见那边)。
// 本文件只消费 lastEmptyAt 这一处; _lastActivity(LiveUntil) 仍归 IDLE 闸管。
const MEETING_REJOIN_GRACE_MS = Number(process.env.MEETING_REJOIN_GRACE_MS ?? 300 * 1000);

// 空壳收编窗(与 SqlServerTranscriptStore 的 MEETING_EMPTY_SHELL_ADOPT_MS 同口径, 理由见那边):
// 无内容的场次行在窗内被下次使用直接复用, 不再另建 —— 历史页"一场会议只留一行"。
const MEETING_EMPTY_SHELL_ADOPT_MS = Number(process.env.MEETING_EMPTY_SHELL_ADOPT_MS ?? 2 * 3600 * 1000);

/**
 * 「按人取材」在本文件内的**唯一**判定(三处: listSegmentsAfter / listRecentSegmentsAfter /
 * countSegmentsAfter)。与 SqlServerTranscriptStore 的 SPEAKER_MATCH_SQL 同一口径 —— 那边
 * 的注释解释了这三个条件各自接住什么(采集端注册名 / 完整声纹簇标签), 以及**为什么它筛不出
 * "某个自然人的全部发言"**(SpeakerLabel 是"采集端·说话人N"的聚类序号, 不是人名)。
 *
 * 收敛成一个函数而不是在三处各写一遍: 三处一旦漂移, 症状是"分母与材料来自两个集合"
 * —— 界面显示某人的 40 条, 底下只喂了 12 条, 端到端看不出来。
 * 内存版是 DB_ENABLED=false 的演示实现, 它必须与 SQL 版逐字同意, 否则换个开关就换一套归属。
 */
export function matchesSpeakerFilter(r, sp) {
  if (!sp) return true;
  return (r.speaker ?? r.participant) === sp || r.participant === sp || r.speakerLabel === sp;
}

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

/**
 * 纪要项的去重键: 规范化正文(去空白/标点、转小写)。
 *
 * 为什么要有这么一列: 滚动摘要是**周期性重复抽取**(每 20 分钟一轮), 同一个待办在
 * "讨论中"和"结论确认"两轮里都会被抽出来一次, 措辞还略有不同。不去重的话, 一场两小时
 * 的会议能攒出几十条近似重复的待办, 用户只会把整个面板当噪声忽略 —— 那比不做还糟。
 *
 * 刻意只做**完全等价**的规范化(标点/空白/大小写), 不做语义相似判定:
 * "下周三前给出报表" 与 "报表下周三给" 会被判成两条并都留下。宁可重复, 不可误合并 ——
 * 多出来的一条人工顺手删掉就行, 被误合并掉的那条是**静默的数据丢失**, 事后无从发现。
 */
export function normAiKey(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[.,;:!?、。，；：！？"'“”‘’()（）\[\]【】《》~·\-—_]/g, "")
    .slice(0, 200);
}

class MemoryTranscriptStore {
  constructor() {
    this.current = new Map();         // room -> 当前这一场 meeting row
    this.meetingLog = [];             // 所有会议(同名房间多场), 供 /meetings 列举
    this.participants = new Map();    // `${meetingId}:${participant}` -> participant row
    this.segments = new Map();        // room -> segment row[]
    this.decisions = new Map();       // meetingId -> decision row[]  (Phase 4 AI 纪要)
    this.todos = new Map();           // meetingId -> todo row[]      (Phase 4 AI 纪要)
    this.qa = new Map();              // meetingId -> qa row[]        (会议问答留档)
    this.chat = new Map();            // meetingId -> chat row[]      (会议聊天留档)
    this.rolling = new Map();         // meetingId -> 滚动摘要轮次 row[] (见 MeetingRollingSummary)
    this._id = 0;                     // 模拟 BIGINT IDENTITY
  }

  _nextId() {
    return ++this._id;
  }

  _now() {
    return new Date();
  }

  /**
   * 该场次是否"空壳": 没有任何转写、没有聊天。与 SqlServerTranscriptStore 的收编判据同构。
   * 录音判据只在 SQL 版有(内存模式拿不到 Recording 表), 内存模式本就无录音链路。
   * 参会者/Host 刻意不算内容: 入会事实跟着复用行走, 不因收编丢召集人。
   */
  _isEmptyShell(m) {
    if ((this.segments.get(m.roomName) ?? []).some((r) => r.meetingId === m.id)) return false;
    if ((this.chat.get(m.id) ?? []).length) return false;
    return true;
  }

  _insertMeeting(room, { adoptShell = true } = {}) {
    // 空壳收编(历史页"一场会议只留一行"的兜底): 该房间最近一场若是收编窗内创建、
    // 且没有任何内容的空壳(入会后没转写没聊天就离开留下的), 直接续活复用, 不另建一行。
    // 有内容的旧场永不收编 —— 跨场隔离不受影响。理由详见 SQL 版 _insertMeeting 注释。
    if (adoptShell) {
      const cur = this.current.get(room);
      if (
        cur &&
        this._isEmptyShell(cur) &&
        this._now().getTime() - new Date(cur.startedAt).getTime() <= MEETING_EMPTY_SHELL_ADOPT_MS
      ) {
        if (cur.status !== "active") {
          cur.status = "active";
          cur.endedAt = null;
        }
        return cur;
      }
    }
    const m = {
      id: this._nextId(),
      roomName: room,
      title: null,
      host: null,
      status: "active",
      startedAt: this._now(),
      endedAt: null,
      createdAt: this._now(),
    };
    this.current.set(room, m);
    this.meetingLog.push(m);
    return m;
  }

  /**
   * 追加转写用: 归属当前这一场(已 ended 也归它, 会议结束后的迟到 final 不应新开一场)。
   *
   * forceNew(方案一空壳防护): REGISTER 因"无活动证据"未建场后, 首条真实音频落库时才
   * 建场。最近一场仍"活着"(最后活动 + 宽限 > now) -> 复用(期间可能已被聊天/新 REGISTER
   * 续上, 不再重复建壳); 已死 -> 关掉旧场并新开, 避免把首条音频挂到一场已结束的旧会上。
   */
  async _meetingForAppend(room, { forceNew = false } = {}) {
    const m = this.current.get(room);
    if (!m) return this._insertMeeting(room);
    if (!forceNew) return m;
    if (Date.now() - this._lastActivity(m) < MEETING_IDLE_GRACE_MS) return m;
    await this.endMeeting(room);
    return this._insertMeeting(room);
  }

  /** 场次最后活动时间(最后一条转写/聊天落库时间; 都没有则用开始时间) */
  _lastActivity(m) {
    const rows = this.segments.get(m.roomName) ?? [];
    let last = new Date(m.startedAt).getTime();
    for (const r of rows) {
      if (r.meetingId !== m.id) continue;
      const t = new Date(r.createdAt).getTime();
      if (t > last) last = t;
    }
    for (const r of this.chat.get(m.id) ?? []) {
      const t = new Date(r.createdAt).getTime();
      if (t > last) last = t;
    }
    return last;
  }

  /**
   * 参会者加入用: 最近一场最后活动在宽限内 -> 复用(同一场会议的延续, 含断开重连/
   * 刷新页面/关掉再开 AI 转写, 必要时把 ended 续回 active); 超过宽限 -> 新建一场。
   *
   * opts 携带两个"会议此刻正在进行中"的**直接证据**, 任一成立即复用(不看宽限):
   *   peersAlive  —— 该房间除自己外的活人(链路A 计数 / 前端注册帧带的 LiveKit 人数)。
   *                  有人在, 而"最后一条转写落库时间"可能因长时间无人发言停在宽限外 ——
   *                  此时按宽限新开一场会把开了一半的会劈成两行(症状: 安静 6 分钟后
   *                  刷新, 问答"忘记"了前半段)。
   *   lastEmptyAt —— 该房间链路A 连接最近一次归零的时刻。单人会议没有 peers, 但"上一
   *                  条链路几秒前才断"本身就是重连而非重开的证据(宽限的语义正是给这种
   *                  短暂断开留的; 用断开间隔而不是最后转写时间来量它, 才量得准)。
   * 宽限期只是"会议还活着吗"的间接估计, 有直接证据时一律以直接证据为准。
   */
  _meetingForJoin(room, { peersAlive = 0, lastEmptyAt = null, createIfIdleExpired = true } = {}) {
    const inProgress =
      peersAlive > 0 ||
      (Number.isFinite(Number(lastEmptyAt)) &&
        Date.now() - Number(lastEmptyAt) <= MEETING_REJOIN_GRACE_MS);
    const m = this.current.get(room);
    if (m && (inProgress || Date.now() - this._lastActivity(m) < MEETING_IDLE_GRACE_MS)) {
      if (m.status !== "active") {
        m.status = "active";
        m.endedAt = null;
      }
      return m;
    }
    // 方案一(空壳防护): 链路A REGISTER 是被动注册, 无活动证据时不建场,
    // 等首条真实音频(appendSegment forceNew)/聊天(createIfIdleExpired=true)再建。
    if (!createIfIdleExpired && m) return null;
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
  async appendSegment(seg, { forceNew = false } = {}) {
    const room = seg.room;
    const meeting = await this._meetingForAppend(room, { forceNew });
    this._upsertParticipant(meeting.id, seg.participant);

    const row = {
      id: this._nextId(),
      meetingId: meeting.id,
      participant: seg.participant,
      speaker: seg.participantName ?? seg.participant,
      speakerOverridden: !!seg.speakerOverride,
      speakerLabel: seg.speakerLabel ?? null,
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

  /**
   * 参会者加入(链路A REGISTER); 上一场已结束则开启新的一场
   * @param {object} [opts] { peersAlive?, lastEmptyAt? } —— "会议正在进行中"的直接证据,
   *   透传给 _meetingForJoin(理由见那边注释)。
   * @returns {Promise<number|null>} 归属的场次 Id; null = 无活动证据未建场
   *   (方案一空壳防护), 等首条真实音频(appendSegment forceNew)/聊天再建。
   */
  async markParticipantJoined(room, participant, displayName, opts = {}) {
    // 方案一: 链路A REGISTER 是被动注册, 无活动证据时不建场(createIfIdleExpired=false),
    // 场次推迟到首条真实音频(appendSegment forceNew)/聊天(appendChat)再建 —— 否则 gateway
    // 重启丢失内存证据后, 每个已散场的房间都会在重连时堆出一排零时长空壳。
    const meeting = this._meetingForJoin(room, { ...opts, createIfIdleExpired: false });
    if (!meeting) return null;
    this._upsertParticipant(meeting.id, participant, displayName);
    return meeting.id;
  }

  /** 出席台账幂等 upsert(与 SqlServerStore 同构): 进会即出席, 见其方法注释 */
  async upsertParticipant(meetingId, participant, displayName) {
    this._upsertParticipant(meetingId, participant, displayName);
  }

  /**
   * 新一轮会议的开轮/续场裁决(供 gateway POST /meeting/new-round 调用)。
   *
   * 为什么把裁决放在 store: "是否同一场"的判据(最后活动 + 宽限 + 进行中的直接证据)
   * 只有这里全部拿得到。token-service 只能看房间元数据, 而元数据有两种失真 —— 残留
   * ("没点结束直接离开"时 meta.host 永远留在房里)与丢失(LiveKit 重启/并发写竞态抹掉)。
   * 在它那边判新轮, 要么漏判(残留骗过去 => 问答继续读上一场), 要么误判(丢失唬过去
   * => 进行中的会议被拦腰切场)。
   *
   * force=true (meta.ended, 用户明确点过「结束会议」): 无条件结束旧场次并开新轮。
   *   刻意不做幂等复用: 任何"有内容可言"的场次都不该被复用(用户要结束的正是它)。
   *   代价是结束房间 5s 删除延迟窗口内的并发入会可能多开出几行空场次 —— 空行无内容、
   *   读路径只看最近一场, 无正确性影响, 不值得为它引入"空场次指纹"之类的复杂判据。
   * force=false (probe, "房内只剩自己的入会"): 委托 _meetingForJoin 用**同一套判据**
   *   决定续场还是开轮, 于是:
   *     - 单人会议安静超宽限后重开(元数据残留骗人) -> 按时间戳开新轮, 修掉问答残留;
   *     - 单人会议安静宽限内刷新(重连) -> 复用同一场, 不劈场。
   *
   * @param {object} [opts] { force?, peersAlive?, lastEmptyAt? } —— 后两个是 gateway
   *   的本地"会议进行中"证据, 只在 probe 下参与判断(见 _meetingForJoin)。
   * @returns {Promise<{meetingId:number, openedNew:boolean}>} openedNew 告诉调用方
   *   "确实开了新轮" —— token-service 据此决定要不要清 meta.ended/host 并重置
   *   sessionStart; 判成续场时元数据原样保留, 免得把重连当重开。
   */
  async startNewMeeting(room, { force = false, peersAlive = 0, lastEmptyAt = null } = {}) {
    if (!force) {
      const before = this.current.get(room)?.id;
      // 返回"该房间最新一场"(_meetingForJoin 复用或新建的场次): 与转写落库
      // (_meetingForAppend 取最新一场)同口径。入会探询建的空场次可能在链路A REGISTER 时
      // 被宽限判"空闲过久"另开新场 —— 由前端兜底(MeetingRoom loadHistory)吸收。
      const m = this._meetingForJoin(room, { peersAlive, lastEmptyAt });
      return { meetingId: m.id, openedNew: m.id !== before };
    }
    await this.endMeeting(room);
    // force 必须真开新行(adoptShell=false, 同 SQL 版): token-service 按 openedNew=true
    // 才清 meta.ended/host —— 收编会让 meta.ended 残留, 之后每次入会都走 force。
    return { meetingId: this._insertMeeting(room, { adoptShell: false }).id, openedNew: true };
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
   *   limit = 取**最近** N 条, 与 SQL 实现的 `TOP (n) ORDER BY EndMs DESC` 同口径。
   *   非有限数(NaN/undefined)一律视为"不限制", 与 SQL 版对齐 —— 原先写成
   *   `rows.slice(-limit)`: limit=0 时 slice(-0) 等价 slice(0) 返回**全部**, limit=NaN
   *   时同样返回全部, 与"最多 0 条/不限制"的字面意思都不符。
   */
  async getSegments(room, { limit, meetingId } = {}) {
    const mid =
      meetingId != null ? Number(meetingId) : this.current.get(room)?.id;
    if (mid == null) return [];
    const rows = (this.segments.get(room) ?? [])
      .filter((r) => r.meetingId === mid)
      .sort((a, b) => a.endMs - b.endMs);
    if (typeof limit !== "number" || !Number.isFinite(limit)) return rows;
    const n = Math.max(0, Math.floor(limit));
    return rows.slice(Math.max(0, rows.length - n));
  }

  async listMeetings() {
    return this.meetingLog
      .map((m) => ({
        ...m,
        segmentCount: (this.segments.get(m.roomName) ?? []).filter((r) => r.meetingId === m.id).length,
        qaCount: (this.qa.get(m.id) ?? []).length,
        chatCount: (this.chat.get(m.id) ?? []).length,
        // participants 的键是 `${meetingId}:${participant}`, 与 SQL 版的
        // (SELECT COUNT(*) FROM MeetingParticipant WHERE MeetingId=...) 同口径。
        // 缺这个字段会让内存模式下的历史页"参与人数"恒为空 —— 而 DB_ENABLED 一开
        // 就有值, 这种"换个开关字段就消失"的差异正是双实现最该消除的。
        participantCount: [...this.participants.keys()].filter((k) => k.startsWith(`${m.id}:`)).length,
      }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * 删除一场或多场会议 —— 与 SqlServerTranscriptStore.deleteMeetings 同构(**含主持人闸门**)。
   * 内存模式录音始终在 SQL(本实现拿不到 Recording 表), 故 recordingIds 恒空,
   * 由调用方按 DB 模式走 egress-ctl 删 MinIO 文件; 其余场次名下数据本级联清空。
   *
   * 闸门在这里也必须立住: 内存实现是 DB_ENABLED=false 时的默认实现, 少写这行就等于
   * "本地/演示环境任何人都能删任何场" —— 权限不能只在 SQL 那条路上生效。
   * 场次记录只有姓名列(没有 HostEmployeeId), 所以这里只能按姓名比, 与 SqlServer 版的
   * "工号优先"是同一条规则在缺工号时的回落分支。
   *
   * @param {number[]} meetingIds
   * @param {{viewer?: string, employeeId?: string}} [opts] 可信删除人; 缺省 = 一行都不删
   * @returns {Promise<{ok:boolean, deleted:number, recordingIds:number[], notFound:number[], forbidden:number[]}>}
   */
  async deleteMeetings(meetingIds, opts = {}) {
    const ids = (Array.isArray(meetingIds) ? meetingIds : [])
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n > 0);
    const viewer = String(opts.viewer ?? "").trim();
    const notFound = [];
    const forbidden = [];
    let deleted = 0;
    for (const id of ids) {
      const m = this.meetingLog.find((x) => x.id === id);
      if (!m) { notFound.push(id); continue; }
      if (!viewer || String(m.host ?? "").trim() !== viewer) { forbidden.push(id); continue; }
      // 子数据桶按 meetingId 键存, 逐个清(segments 按 room 存, 需按 meetingId 过滤删)
      this.decisions.delete(id);
      this.todos.delete(id);
      this.qa.delete(id);
      this.chat.delete(id);
      this.rolling.delete(id);
      for (const [room, rows] of this.segments) {
        this.segments.set(room, rows.filter((r) => r.meetingId !== id));
      }
      for (const [key, p] of this.participants) {
        if (key.startsWith(`${id}:`)) this.participants.delete(key);
      }
      this.current.delete(m.roomName); // 若删的是当前场次, 让下一个 append/join 重开
      const idx = this.meetingLog.findIndex((x) => x.id === id);
      if (idx >= 0) this.meetingLog.splice(idx, 1);
      deleted++;
    }
    return { ok: true, deleted, recordingIds: [], notFound, forbidden };
  }

  /**
   * 与 SqlServerTranscriptStore.listHistoryRows 同构, 但只能覆盖"会议场次"这一半:
   * 录音行(dbo.Meet_Recording)始终在 SQL 里, 内存模式下拿不到, 因此不产出"仅录音"行、
   * rows[].recordings 恒为空。DB_ENABLED=false 只是无 DB 的演示环境, 不做双份实现。
   */
  async listHistoryRows({ page = 1, pageSize = 10, from = null, to = null, q = null, viewer = null } = {}) {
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
        host: m.host ?? null,
        // 同 SQL 侧的 IsHost(见 buildListHistorySql), 但内存模式没有工号那一半,
        // 只能按姓名比 —— 与 deleteMeetings 在这边的口径保持一致(那边也只比姓名)。
        isHost: !!viewer && m.host === viewer,
        status: m.status,
        startedAt: m.startedAt,
        endedAt: m.endedAt ?? null,
        segmentCount: m.segmentCount,
        qaCount: m.qaCount ?? 0,
        chatCount: m.chatCount ?? 0,
        participantCount: m.participantCount ?? null,
        recCount: 0,
        recordings: [],
      }));
    return { total: rows.length, rows: rows.slice((cur - 1) * size, cur * size) };
  }

  /**
   * 记录召集人 —— 与 SqlServerTranscriptStore.setMeetingHost 同构:
   * 只在 Host 尚为 null 时写入(先到先得, 不可覆盖)。
   * @returns {Promise<boolean>} 本次是否真正写入
   */
  async setMeetingHost(meetingId, host) {
    const mid = Number(meetingId);
    const h = String(host ?? "").trim().slice(0, 128);
    if (!Number.isFinite(mid) || mid <= 0 || !h) return false;
    const m = this.meetingLog.find((x) => x.id === mid);
    if (!m || m.host != null) return false;
    m.host = h;
    return true;
  }

  /**
   * 查某房间最近一场**已落主**的召集人 —— 与 SqlServerTranscriptStore.getRoomHost 同构。
   * 跳过 host 为 null 的行往前找: 开轮即建新行, 新行 claimHost 前恒为 null,
   * 只看最新一场会把"暂无主"误判成"无主"。
   * @returns {Promise<{host: string, hostEmployeeId: string|null} | null>}
   */
  async getRoomHost(room) {
    const key = String(room ?? "").trim().slice(0, 128);
    if (!key) return null;
    const row = this.meetingLog
      .filter((x) => x.roomName === key && x.host != null)
      .sort((a, b) => b.id - a.id)[0];
    return row ? { host: String(row.host), hostEmployeeId: null } : null;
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

  /**
   * 追加纪要项(决议/待办) —— 与 SqlServerTranscriptStore.appendMeetingAi 同构。
   *
   * 与 saveMeetingAi 的区别是全部的意义所在: 那个是**覆盖式重写**(先删后插), 服务于
   * "用户点重新生成"这种一次性、全量的动作; 滚动摘要是**周期性重复抽取**(每 20 分钟一轮),
   * 若沿用覆盖式, 一场两小时的会议会把用户刚勾掉的待办 Status 清回 open 十几次 ——
   * 那等于告诉用户"别在这个界面上做任何操作"。
   *
   * 因此本方法只有三个约束: 只新增、按 TextKey 去重、永不改动或删除已有行。
   * 人工编辑(勾选/删除/改措辞)因此天然安全 —— 不需要"保留人工编辑"的特殊逻辑,
   * 因为这里根本没有会碰到已有行的代码路径。
   */
  async appendMeetingAi(meetingId, payload = {}) {
    const mid = Number(meetingId);
    const res = { ok: false, meetingId: mid, decisionsAdded: 0, todosAdded: 0, decisionsSkipped: 0, todosSkipped: 0 };
    if (!this.meetingLog.some((x) => x.id === mid)) return { ...res, error: `meeting ${mid} not found` };

    const append = (items, bucket, withStatus) => {
      const rows = this[bucket].get(mid) ?? [];
      // 已存在的键: 库里的 + 本批内先出现的。本批内也要去重 —— 模型一轮里就可能
      // 把同一条待办抄两遍, 只跟库比会一次插进两条。
      const seen = new Set(rows.map((r) => r.textKey).filter(Boolean));
      let added = 0, skipped = 0;
      for (const it of normAiItems(items, { withStatus })) {
        const key = normAiKey(it.text);
        if (key && seen.has(key)) { skipped++; continue; }
        rows.push({ id: this._nextId(), meetingId: mid, ...it, textKey: key || null, createdAt: this._now() });
        if (key) seen.add(key);
        added++;
      }
      this[bucket].set(mid, rows);
      return { added, skipped };
    };

    const d = payload.decisions != null ? append(payload.decisions, "decisions", false) : { added: 0, skipped: 0 };
    const t = payload.todos != null ? append(payload.todos, "todos", true) : { added: 0, skipped: 0 };
    return {
      ok: true, meetingId: mid,
      decisionsAdded: d.added, decisionsSkipped: d.skipped,
      todosAdded: t.added, todosSkipped: t.skipped,
    };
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
   * 落一轮问答 —— 与 SqlServerTranscriptStore.appendQa 同构。
   *
   * 与 saveAudit 的取舍刻意相反(那边内存模式只打日志不留存): 审计是只写不改的无上限
   * 流水, 存进无上限 Map 只会随长跑吃内存; 问答是**会议内容的一部分**, 与转写同级 ——
   * 转写在内存模式下落 Map, 问答就该下落点相同。否则 DB_ENABLED=false 的演示环境里
   * 历史页的问答 Tab 会恒定显示"没有记录", 那不是"没数据", 是实现漏了一半。
   * 生命周期与其余内存数据一致: 进程重启即清。
   */
  async appendQa(e = {}) {
    const room = e.room ? String(e.room).slice(0, 128) : null;
    const question = typeof e.question === "string" ? e.question.trim() : "";
    const answer = typeof e.answer === "string" ? e.answer : "";
    const bad = { ok: false, id: -1 };
    if (!question || !answer) return { ...bad, error: "question and answer are required" };

    let mid = Number.isFinite(Number(e.meetingId)) && Number(e.meetingId) > 0
      ? Number(e.meetingId)
      : null;
    if (mid != null) {
      if (!this.meetingLog.some((x) => x.id === mid)) return { ...bad, error: `meeting ${mid} not found` };
    } else {
      if (!room) return { ...bad, error: "room or meetingId is required" };
      // 该房间最近一场(与 SQL 侧 _currentMeetingId 同口径); 没有场次就报错, 不凭空造
      const latest = [...this.meetingLog].reverse().find((x) => x.roomName === room);
      if (!latest) return { ...bad, error: `no meeting row for room ${room}` };
      mid = latest.id;
    }

    const row = {
      id: this._nextId(),
      meetingId: mid,
      actor: e.actor ? String(e.actor).slice(0, 128) : null,
      actorKnown: !!e.actorKnown,
      question: question.slice(0, 1024),
      answer,
      speakerFilter: e.speakerFilter ? String(e.speakerFilter).slice(0, 128) : null,
      contextSegs: Math.max(0, Math.trunc(Number(e.contextSegs) || 0)),
      // 覆盖范围(见 SQL 侧同名两列注释): 只有分母才能说明"这个答案覆盖了全场吗"
      totalSegs: Number.isFinite(Number(e.totalSegs)) ? Math.max(0, Math.trunc(Number(e.totalSegs))) : null,
      coveredFromMs: Number.isFinite(Number(e.coveredFromMs)) ? Math.trunc(Number(e.coveredFromMs)) : null,
      createdAt: this._now(),
    };
    if (!this.qa.has(mid)) this.qa.set(mid, []);
    this.qa.get(mid).push(row);
    return { ok: true, id: row.id, meetingId: mid, createdAt: row.createdAt };
  }

  /** 某一场的问答记录; 场次不存在返回 null(与 getMeetingAi 一致) */
  async listQa(meetingId, opts = {}) {
    const mid = Number(meetingId);
    const m = this.meetingLog.find((x) => x.id === mid);
    if (!m) return null;
    // 与 SqlServerStore.listQa 同构的可见性: 带 viewer → 只返回本人提问(匿名行谁都不给),
    // 不带 → 全场(仅服务端内部消费)。内存版没有工号体系, 只按姓名精确比对。
    const viewer = String(opts.viewer ?? "").trim();
    const items = (this.qa.get(mid) ?? [])
      .filter((r) => !viewer || String(r.actor ?? "").trim() === viewer)
      .map((r) => ({ ...r }));
    return {
      meetingId: mid,
      roomName: m.roomName,
      items,
    };
  }

  /**
   * 某个房间**全部场次**的问答(与 SqlServerTranscriptStore.listQaByRoom 同构):
   * 同名房间每开一场是一行新 Meeting, 会中/历史抽屉的「问答」只看当场, 而"这半个
   * 月在这个房间问过什么"要跨场次聚合。房间从未开过返回 items 空数组(不是 null ——
   * "没问过"是正常答案, "库挂了"才是错误, 两者不该共用一个信号)。
   */
  async listQaByRoom(room, opts = {}) {
    // 与 SqlServerStore.listQaByRoom 同构的可见性: 带 viewer → 只返回本人(防 room 口径绕过)
    const viewer = String(opts.viewer ?? "").trim();
    const ms = this.meetingLog.filter((x) => x.roomName === room);
    const items = [];
    for (const m of ms) {
      for (const r of this.qa.get(m.id) ?? []) {
        if (viewer && String(r.actor ?? "").trim() !== viewer) continue;
        items.push({ ...r, meetingId: m.id, meetingStartedAt: m.startedAt });
      }
    }
    // meetingLog 按时间序追加、场内 qa 按落库序, 拼起来天然升序; 保险再排一次
    items.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    return { roomName: room, items };
  }

  /**
   * 落一条聊天消息 —— 与 SqlServerTranscriptStore.appendChat 同构。
   * 场次定位与 appendQa 相反: 走 _meetingForJoin **自动建场次**(宽限内复用最近一场,
   * 否则新开一场)。聊天留存的理由与 SQL 侧注释一致。
   * @param {object} [joinOpts] { peersAlive?, lastEmptyAt? } 透传给 _meetingForJoin ——
   *   只开聊天不开转写的会议里, "聊天静默超宽限后再聊一句"同样会被劈成两场, 需要
   *   同款"会议进行中"证据(gateway 从自己的链路计数取, 见 index.js 的 POST /chat)。
   */
  async appendChat(e = {}, joinOpts = {}) {
    const room = e.room ? String(e.room).slice(0, 128) : null;
    const text = typeof e.text === "string" ? e.text.trim() : "";
    const bad = { ok: false, id: -1 };
    if (!room || !text) return { ...bad, error: "room and text are required" };

    const meeting = this._meetingForJoin(room, joinOpts);
    const row = {
      id: this._nextId(),
      meetingId: meeting.id,
      actor: e.actor ? String(e.actor).slice(0, 128) : null,
      actorKnown: !!e.actorKnown,
      text: text.slice(0, 2000),
      createdAt: this._now(),
    };
    if (!this.chat.has(meeting.id)) this.chat.set(meeting.id, []);
    this.chat.get(meeting.id).push(row);
    return { ok: true, id: row.id, meetingId: meeting.id, createdAt: row.createdAt };
  }

  /** 某一场的聊天消息; 场次不存在返回 null(与 listQa 一致) */
  async listChat(meetingId) {
    const mid = Number(meetingId);
    const m = this.meetingLog.find((x) => x.id === mid);
    if (!m) return null;
    return {
      meetingId: mid,
      roomName: m.roomName,
      items: (this.chat.get(mid) ?? []).map((r) => ({ ...r })),
    };
  }

  /**
   * 与 SqlServerTranscriptStore.listSegmentsAfter 同构: 某场 afterSegId 之后的转写
   * (链路A, 按 Id 升序)。区间用 Id 而非 EndMs 的理由见 SQL 侧注释。
   */
  async listSegmentsAfter(meetingId, afterSegId = 0, limit = 2000, speaker = "") {
    const mid = Number(meetingId);
    const after = Number(afterSegId) || 0;
    const lim = Math.max(1, Math.min(5000, Math.trunc(limit) || 2000));
    const sp = typeof speaker === "string" ? speaker.trim() : "";
    const rows = [];
    for (const list of this.segments.values()) {
      for (const r of list) {
        if (r.meetingId !== mid || String(r.link ?? "A") !== "A" || r.id <= after) continue;
        if (!matchesSpeakerFilter(r, sp)) continue;
        rows.push({
          id: r.id,
          speaker: r.speaker ?? r.participant ?? "",
          speakerLabel: r.speakerLabel ?? null,
          text: r.text ?? "",
          startMs: Number(r.startMs) || 0,
          endMs: Number(r.endMs) || 0,
        });
      }
    }
    rows.sort((a, b) => a.id - b.id);
    return rows.slice(0, lim);
  }

  /**
   * 与 SqlServerTranscriptStore.listRecentSegmentsAfter 同构: 某场 afterSegId 之后的
   * **最近** limit 条(按 Id 升序返回)。两个取法的分工见 SQL 侧注释 —— 包括"问答的时长窗口
   * 由调用方在返回结果上筛"这一条: 返回行必须带 startMs, 否则内存模式下窗口算不出来。
   */
  async listRecentSegmentsAfter(meetingId, afterSegId = 0, limit = 400, speaker = "") {
    const mid = Number(meetingId);
    const after = Number(afterSegId) || 0;
    const lim = Math.max(1, Math.min(2000, Math.trunc(limit) || 400));
    const sp = typeof speaker === "string" ? speaker.trim() : "";
    const rows = [];
    for (const list of this.segments.values()) {
      for (const r of list) {
        if (r.meetingId !== mid || String(r.link ?? "A") !== "A" || r.id <= after) continue;
        if (!matchesSpeakerFilter(r, sp)) continue;
        rows.push({
          id: r.id,
          speaker: r.speaker ?? r.participant ?? "",
          speakerLabel: r.speakerLabel ?? null,
          text: r.text ?? "",
          startMs: Number(r.startMs) || 0,
          endMs: Number(r.endMs) || 0,
        });
      }
    }
    rows.sort((a, b) => a.id - b.id);
    return rows.slice(-lim);
  }

  /**
   * 与 SqlServerTranscriptStore.firstSegmentMs 同构: 某场最早一条转写(链路A)的时间。
   */
  async firstSegmentMs(meetingId) {
    const mid = Number(meetingId);
    let min = null;
    for (const list of this.segments.values()) {
      for (const r of list) {
        if (r.meetingId !== mid || String(r.link ?? "A") !== "A") continue;
        const t = Number(r.startMs) || 0;
        if (min == null || t < min) min = t;
      }
    }
    return min;
  }

  /**
   * 与 SqlServerTranscriptStore.countSegmentsAfter 同构: 某场在 afterSegId 之后还有
   * 多少条转写(链路A)。判定口径必须一致 —— 触发滚动摘要用的是同一个数字, 两边算法
   * 不同的话 DB_ENABLED 一开一关会得到完全不同的摘要频率。
   */
  async countSegmentsAfter(meetingId, afterSegId = 0, speaker = "") {
    const mid = Number(meetingId);
    const after = Number(afterSegId) || 0;
    const sp = typeof speaker === "string" ? speaker.trim() : "";
    let n = 0;
    for (const rows of this.segments.values()) {
      for (const r of rows) {
        if (r.meetingId !== mid || String(r.link ?? "A") !== "A" || r.id <= after) continue;
        if (!matchesSpeakerFilter(r, sp)) continue;
        n++;
      }
    }
    return n;
  }

  /**
   * 与 SqlServerTranscriptStore.listMeetingsPendingSummary 同构: 已结束但滚动摘要还欠着
   * 一批转写的场次(补偿扫描用)。
   *
   * 四条护栏逐条照搬(见 SQL 侧注释的理由) —— **两份实现的判据必须完全一致**, 否则
   * DB_ENABLED 一开一关会出现"本地永远不补、线上疯狂补"这类无法复现的差异。
   * 内存模式重启即清空, 游标与轮次也一起没了, 所以这个扫描在本地基本是空转; 保留它是为了
   * 让两条路径共用同一个调用方, 而不是给内存模式单开一条"反正不跑"的分支。
   *
   * @returns {Promise<Array<{meetingId,room,coveredToSegId,pending}>|null>}
   */
  async listMeetingsPendingSummary({ limit = 10, olderThanSec = 300, minLag = 50, withinDays = 7 } = {}) {
    const nowMs = this._now().getTime();
    const olderThan = nowMs - Math.max(0, Number(olderThanSec) || 0) * 1000;
    const withinFrom = nowMs - Math.max(1, Number(withinDays) || 7) * 86_400_000;
    const floor = Math.max(1, Math.trunc(Number(minLag) || 50));
    const out = [];
    for (const m of this.meetingLog) {
      if (m.status !== "ended") continue;
      const endedMs = m.endedAt ? new Date(m.endedAt).getTime() : NaN;
      if (!Number.isFinite(endedMs) || endedMs > olderThan || endedMs < withinFrom) continue;
      const coveredTo = (this.rolling.get(m.id) ?? []).reduce((mx, r) => Math.max(mx, r.toSegId), 0);
      let pending = 0;
      for (const rows of this.segments.values()) {
        for (const r of rows) {
          if (r.meetingId === m.id && String(r.link ?? "A") === "A" && r.id > coveredTo) pending++;
        }
      }
      if (pending >= floor) out.push({ meetingId: m.id, room: m.roomName, coveredToSegId: coveredTo, pending });
    }
    // 与 SQL 侧同一个排序: 欠得最狠的先补(它也是问答失忆最严重的那场)
    out.sort((a, b) => b.pending - a.pending);
    return out.slice(0, Math.max(1, Math.trunc(Number(limit) || 10)));
  }

  /**
   * 人工维护单条纪要 —— 与 SqlServerTranscriptStore.updateMeetingAiItem 同构。
   * 刻意只给"改状态"和"删一条"两个窄口(理由见 SQL 侧注释), 不做整表重写。
   */
  async updateMeetingAiItem(meetingId, kind, itemId, op, status) {
    const mid = Number(meetingId);
    const bad = { ok: false, affected: 0 };
    const bucket = kind === "todos" ? "todos" : kind === "decisions" ? "decisions" : null;
    if (!bucket) return { ...bad, error: "kind must be decisions or todos" };
    if (op !== "status" && op !== "delete") return { ...bad, error: "op must be status or delete" };
    if (op === "status") {
      if (kind !== "todos") return { ...bad, error: "only todos have a status" };
      if (status !== "open" && status !== "done") return { ...bad, error: "status must be open or done" };
    }
    const id = Number(itemId);
    if (!Number.isFinite(id) || id <= 0) return { ...bad, error: "itemId is required" };

    const rows = this[bucket].get(mid) ?? [];
    const i = rows.findIndex((r) => r.id === id);
    if (i < 0) return { ok: true, affected: 0 };
    if (op === "delete") rows.splice(i, 1);
    else rows[i] = { ...rows[i], status };
    return { ok: true, affected: 1 };
  }

  /**
   * 落一轮会中滚动摘要 —— 与 SqlServerTranscriptStore.appendRollingSummary 同构。
   *
   * 按 SegId 区间存(理由见 SQL 侧建表注释)。内存模式下这个表示法同样成立:
   * 游标 = 已有轮次的最大 toSegId, 不需要额外状态, 因此"下一轮从哪继续"这个问题
   * 在两种实现里的答案是一样的。
   */
  async appendRollingSummary(e = {}) {
    const mid = Number(e.meetingId);
    const bad = { ok: false, id: -1 };
    if (!Number.isFinite(mid) || mid <= 0) return { ...bad, error: "meetingId is required" };
    if (!this.meetingLog.some((x) => x.id === mid)) return { ...bad, error: `meeting ${mid} not found` };
    const summary = typeof e.summary === "string" ? e.summary.trim() : "";
    if (!summary) return { ...bad, error: "summary is required" };
    const toSegId = Math.trunc(Number(e.toSegId));
    if (!Number.isFinite(toSegId)) return { ...bad, error: "toSegId is required" };

    const rows = this.rolling.get(mid) ?? [];
    const row = {
      id: this._nextId(),
      meetingId: mid,
      fromSegId: Number.isFinite(Number(e.fromSegId)) ? Math.trunc(Number(e.fromSegId)) : 0,
      toSegId,
      segCount: Math.max(0, Math.trunc(Number(e.segCount) || 0)),
      summary,
      createdAt: this._now(),
    };
    rows.push(row);
    this.rolling.set(mid, rows);
    return { ok: true, id: row.id, meetingId: mid, createdAt: row.createdAt };
  }

  /**
   * 某一场的滚动摘要(按区间升序) + 已摘要进度。
   * @returns {Promise<{meetingId,roomName,coveredToSegId,items}|null>} 场次不存在返回 null
   */
  async getRollingSummary(meetingId) {
    const mid = Number(meetingId);
    const m = this.meetingLog.find((x) => x.id === mid);
    if (!m) return null;
    const items = (this.rolling.get(mid) ?? []).map((r) => ({ ...r }));
    return {
      meetingId: mid,
      roomName: m.roomName,
      // 与 SQL 侧同口径: 取最大 toSegId 而不是最后一条的 —— Map 的插入顺序在并发
      // (两轮抽取同时在飞)下不保证等于区间顺序。
      coveredToSegId: items.reduce((mx, r) => Math.max(mx, r.toSegId), 0),
      items,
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
