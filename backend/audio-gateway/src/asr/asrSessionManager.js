// ASR Session 管理 (backend/asr-service 原生 WebSocket)
//
// 以 `${room}:${participant}`(忽略 link, 避免 A/B 双路重复送音频) 为 key
// 维护每个 participant 的 ASR session, 并做:
//   1) 容量限制(ASR_MAX_SESSIONS), 超限发 asr_status: capacity_exceeded
//   2) partial/final/status 事件统一回调给 gateway(index.js) 广播
//   3) asrModel 透传: 首个 link A 连接的注册帧决定该 participant session 的模型
//   4) diarEpoch 透传: 该房间当前会议的场次代号, 交给 asr-service 作说话人注册表的键
//      (同一场会议内全员共用一个值; 换一场必须换值, 见 _epochForRoom)
//
// 说明: "one participant -> one active ASR session"。

import { randomUUID } from "node:crypto";

import { ParticipantAsrSession, END_FLUSH_MS } from "./participantAsrSession.js";
import { MEETING_IDLE_GRACE_MS } from "../persistence/sqlServerStore.js";

export class AsrSessionManager {
  constructor({ url, chunkSamples, maxSessions, onTranscript, onStatus, log }) {
    this.url = url;
    this.chunkSamples = chunkSamples;
    this.maxSessions = maxSessions;
    this.onTranscript = onTranscript; // (seg) => void
    this.onStatus = onStatus;         // (statusEvt) => void
    this.log = log || (() => {});
    this.sessions = new Map(); // `${room}:${participant}` -> ParticipantAsrSession
    this._rebuildAt = new Map(); // key -> 上次由音频帧触发重建的时刻(5s 冷却)
    this._lastModel = new Map(); // key -> 最近一次请求的模型(自动重建时沿用)
    this._lastSpkMode = new Map(); // key -> 最近一次请求的声纹模式(自动重建时沿用)
    this._touchedAt = new Map(); // key -> 该参与者最近一次 getOrCreate 的时刻(回收判据)
    this._capacityAt = new Map(); // key -> 上次广播 capacity_exceeded 的时刻(节流)
    // room -> { epoch, lastLive }  该房间当前会议的场次代号, 见 _epochForRoom
    this._roomEpoch = new Map();
  }

  key(room, participant) {
    return `${room}:${participant}`;
  }

  /**
   * 记录该参与者键最近一次被使用(建 session / 喂音频), 作为 sweep 的回收判据。
   * 喂音频每 ~600ms 一次, 故刻意做 30s 粒度的粗化: 判据只需区分"活跃/已离场",
   * 不需要毫秒精度, 但每帧写一次 Map 是没必要的开销。
   */
  _touch(key) {
    const now = Date.now();
    if (now - (this._touchedAt.get(key) ?? 0) < 30_000) return;
    this._touchedAt.set(key, now);
  }

  /**
   * 该房间当前会议的场次代号(送 asr-service 作说话人注册表的键)。
   *
   * 为什么需要它: asr-service 的注册表原先只按房间名归并, 而房间名是复用的、注册表
   * 又长到 6h 不清 —— 于是隔了一两个小时再开一场, 第一句话就命中上一场留下的质心,
   * 全员被判成"说话人1", 新建说话人的分支根本不触发(2026-09-04 实测事故)。
   *
   * 换场的判据: 该房间**最后一个 ASR session 销毁后**空窗超过 MEETING_IDLE_GRACE_MS
   * (即最后一个人离开/关掉 AI 转写, 且隔了这么久才有人再进来)。刻意复用持久层"同名
   * 房间多久内重新入会算同一场"的同一个常量: 空窗短于宽限时库里本来就还是同一场会议
   * (问答/总结上下文接着算), 此时重排说话人编号会让屏幕上已有的标签跳号, 比继承更有害。
   * 空窗的起点取"最后一个 session 销毁的时刻"(见 _markLive), 不是会议开始时刻 —— 用
   * 后者会把开过 10 分钟、刚结束 1 分钟的会议误判成"空场 11 分钟"而错误换场。
   */
  _epochForRoom(room) {
    const st = this._roomEpoch.get(room)
      ?? { epoch: randomUUID(), lastLive: Date.now() };
    this._roomEpoch.set(room, st);
    let live = false;
    for (const s of this.sessions.values()) {
      if (s.room === room) { live = true; break; }
    }
    if (!live) {
      const idleMs = Date.now() - st.lastLive;
      if (idleMs > MEETING_IDLE_GRACE_MS) {
        this.log(`[asr] ${room} 空场 ${Math.round(idleMs / 1000)}s > 宽限 -> 说话人注册表换场`
          + ` (旧 epoch=${st.epoch.slice(0, 8)}…)`);
        st.epoch = randomUUID();
        st.lastLive = Date.now();
      }
    }
    return st.epoch;
  }

  /** 该房间此刻有活跃 ASR session -> 刷新空窗计时起点 */
  _markLive(room) {
    const st = this._roomEpoch.get(room);
    if (st) st.lastLive = Date.now();
  }

  /**
   * 强制换场: 该房间的说话人注册表立刻换新 epoch(见 _epochForRoom)。
   *
   * 由 gateway 的 POST /meeting/new-round 调用 —— 持久层"新一轮"由 token-service 在
   * 入会时判定(房间新建/上一场显式结束), 而这里靠"空窗 > 宽限"自行判定, 两个判据不
   * 等价: 上一场点「结束会议」后房间 5 秒内重建、或 empty_timeout 前后快速重开,
   * 空窗远小于宽限, 若不同步换场, 新会议第一句话就会命中上一场的质心(编号沿用旧册,
   * 与持久层的干净新场次割裂)。故持久层开新轮时显式轮换此处。
   *
   * 刻意不清 _roomEpoch 里其它房间的值, 也不动进行中的 session(其 epoch 已固化,
   * 本场内不跳号; 新开的 session 才拿新 epoch)。
   */
  rotateEpoch(room) {
    const st = this._roomEpoch.get(room) ?? { epoch: null, lastLive: Date.now() };
    st.epoch = randomUUID();
    st.lastLive = Date.now();
    this._roomEpoch.set(room, st);
    this.log(`[asr] ${room} 新一轮会议 -> 说话人注册表换场 (epoch=${st.epoch.slice(0, 8)}…)`);
    return st.epoch;
  }

  getOrCreate({ room, participant, asrModel, spkVoiceprint }) {
    const key = this.key(room, participant);
    this._touch(key);
    // 两个控制帧各只带自己那一维(set_model 不带开关、set_voiceprint 不带模型),
    // 未提供的一维沿用最近值 —— 否则"开声纹后再切模型"会把声纹静默关掉, 反之亦然
    const model = asrModel || this._lastModel.get(key) || "SenseVoiceSmall";
    const spkMode = spkVoiceprint === undefined
      ? (this._lastSpkMode.get(key) || "self")
      : (spkVoiceprint ? "diarize" : "self");
    this._lastModel.set(key, model);
    this._lastSpkMode.set(key, spkMode);
    const existing = this.sessions.get(key);
    // closed/closing 的 session 不可复用:
    //   - closing: 客户端断开后 15s 内重连(如刷新页面)必须新建, 否则音频被永久丢弃
    //   - closed:  重连耗尽 give_up 后 WS 已死; 若仍"复用"它, feed 静默丢弃、
    //              字幕永久死亡且不再重连 —— 必须重建
    if (existing && existing.state !== "closed" && existing.state !== "closing") {
      // 模型与声纹模式都未变 -> 复用现有 session
      if (existing.asrModel === model && existing.spkMode === spkMode) return existing;
      // 会议内切换了识别模型或声纹开关(两者共用重建路径):
      //   1) 送完不足一个 chunk 的残余音频 -> end_session 冲刷时一并识别, 旧配置文本不丢
      //   2) end() 触发 asr-service end_session: 旧会话已积累话段立即出 final(带旧 asrModel)
      //   3) 分割线事件必须等旧 session 销毁(其冲刷 final 全部广播完,
      //      SenseVoice 尾段 API 识别可能耗时数秒)后再发 -> 前端先见旧文本、再见分割线
      this.log(`[asr] config changed for ${key}: model ${existing.asrModel} -> ${model},`
        + ` spkMode ${existing.spkMode} -> ${spkMode}, restarting session`);
      existing.flushResidual();
      const switchingModel = existing.asrModel !== model;
      existing.onFlushed = (s) => {
        this.onStatus?.(switchingModel
          ? {
            type: "asr_status",
            status: "model_switching",
            room,
            participant,
            fromModel: s.asrModel,
            toModel: model,
          }
          : {
            type: "asr_status",
            status: spkMode === "diarize" ? "voiceprint_on" : "voiceprint_off",
            room,
            participant,
          });
      };
      existing.end();
    }

    // 同 key 的旧 session(closing/closed)即将被新 session 替换: 不占新增名额。
    // (模型热切全员重建时, 若按 map.size 判定会误报 capacity_exceeded 导致切换失败)
    const sizeIfReplaced = this.sessions.size - (this.sessions.has(key) ? 1 : 0);
    if (sizeIfReplaced >= this.maxSessions) {
      // 满员时先回收已死的占位行, 避免死占用。
      // 原先只回收 closed, 漏了 closing: closing 态会持续 END_FLUSH_MS(15s, SenseVoice
      // 尾段 API 识别可能就要十几秒), 于是"全员同时切模型/切声纹"时这 15s 里每个人都
      // 被自己那个正在收尾的旧 session 挡住 -> 集体 capacity_exceeded, 切换失败。
      // closing 的 session 已经 end() 过、不会再收音频, 摘掉 map 引用不丢任何数据
      // (其 finalize 结果仍会照常广播, 只是不再占名额)。
      for (const [k, s] of this.sessions) {
        if (s.state === "closed" || s.state === "closing") this.sessions.delete(k);
      }
      const nowSize = this.sessions.size - (this.sessions.has(key) ? 1 : 0);
      if (nowSize < this.maxSessions) {
        this.log(`[asr] ${key} 满员回收后获得名额 (now=${this.sessions.size}/${this.maxSessions})`);
      } else {
        // 节流: 容量满是一个"持续状态"而非"一次事件", 而本方法会被后续每个音频帧
        // (feed 的自愈重建, 5s 冷却)反复触达 —— 不节流就是每人每 5s 一条
        // capacity_exceeded 广播, 全员满员时订阅通道每秒十几条重复告警, 既刷日志
        // 又让前端的"并发已满"提示反复闪。30s 一条足够让用户知道"还是没排上"。
        const lastCap = this._capacityAt.get(key) ?? 0;
        if (Date.now() - lastCap >= 30_000) {
          this._capacityAt.set(key, Date.now());
          const evt = { type: "asr_status", status: "capacity_exceeded", room, participant, capacity: this.maxSessions };
          this.log(`[asr] capacity_exceeded (max=${this.maxSessions}) for ${key}`);
          this.onStatus?.(evt);
        }
        return null;
      }
    }
    this._capacityAt.delete(key);

    const session = new ParticipantAsrSession({
      room,
      participant,
      url: this.url,
      chunkSamples: this.chunkSamples,
      asrModel: model,
      spkMode,
      // 场次代号在此刻定下并固化进 session: 之后重建(断线重连/刷新页面)若重新取值,
      // 会把一场开到一半的会议切成两册 -> 同一人在会议中途换了编号。
      diarEpoch: this._epochForRoom(room),
      onEvent: (evt) => {
        if (evt.type === "transcript") this.onTranscript?.(evt);
        else this.onStatus?.(evt);
      },
      onClosed: (s) => {
        // 从 map 摘除释放容量名额(仅限 map 里仍是这个 session 时, 防误删重建后的新 session)
        if (this.sessions.get(key) === s) {
          this.sessions.delete(key);
          this.log(`[asr] session removed from manager ${key} (capacity released)`);
        }
        // 空窗计时起点: 每次有 session 销毁都刷新, 于是"空场多久"量的是最后一个 session
        // 销毁至今, 而不是会议开始至今(见 _epochForRoom)
        this._markLive(room);
      },
      log: this.log,
    });
    this.sessions.set(key, session);
    this._markLive(room);
    session.start();
    return session;
  }

  feed(room, participant, pcm16kS16le) {
    const key = this.key(room, participant);
    this._touch(key);
    let s = this.sessions.get(key);
    if (!s || s.state === "closed") {
      // session 没了(启动时 asr-service 不可达 / 重连耗尽 give_up 被摘除):
      // 旧行为是静默丢音频, 字幕永久死亡。这里由后续音频帧自动重建,
      // 5s 冷却防 asr-service 长时间宕机时逐帧打日志/刷 capacity 事件。
      const last = this._rebuildAt.get(key) ?? 0;
      if (Date.now() - last < 5000) return;
      this._rebuildAt.set(key, Date.now());
      this.log(`[asr] ${key} session 缺失(state=${s?.state ?? "none"}), 由音频帧触发重建`);
      s = this.getOrCreate({
        room, participant,
        asrModel: this._lastModel.get(key),
        spkVoiceprint: this._lastSpkMode.get(key) === "diarize",
      });
      if (!s) return;
    }
    s.feedPcm(pcm16kS16le);
  }

  endParticipant(room, participant) {
    const key = this.key(room, participant);
    const s = this.sessions.get(key);
    if (!s) { this.log(`[asr] endParticipant: no session for ${key}`); return; }
    this.log(`[asr] endParticipant ${key} state=${s.state}`);
    s.end();
    // 等 end_session finalize 结果推完、session 真正销毁后再清理(map 删除), 避免与新 session 连接并发
    setTimeout(() => {
      if (this.sessions.get(key) === s && s.state === "closed") this.sessions.delete(key);
      else if (this.sessions.get(key) === s) this.log(`[asr] endParticipant cleanup skipped ${key} state=${s.state}`);
    }, END_FLUSH_MS + 1000);
  }

  stats() {
    return {
      enabled: true,
      capacity: this.maxSessions,
      active: this.sessions.size,
      sessions: [...this.sessions.values()].map((s) => s.stats()),
    };
  }

  /**
   * 回收离场参与者留下的侧表条目与陈旧房间 epoch。
   *
   * 原由: `_lastModel` / `_lastSpkMode` / `_rebuildAt` / `_roomEpoch` 只在 closeAll
   * 里清, endParticipant 不碰。单个条目只有几十字节, 但网关常年不重启、房间名又复用,
   * 于是按"历史 (room, participant) 组合数"无界增长 —— 长跑后是确定的内存泄漏。
   *
   * 只清"超过 maxIdleMs 未被 _touch 过"的键: 音频每 ~600ms 喂一次, 会持续刷新时间戳,
   * 因此进行中的会议永不会被误清; 而条目被清后若该参与者再来, 重建时 `_lastModel`
   * 取不到值会退回默认模型 —— 这只影响"离开很久后回来且没重新发注册帧"的路径,
   * 现实中重连必然重发注册帧(带最新 asrModel/spkVoiceprint), 故代价可忽略。
   *
   * _roomEpoch 不能无条件清: 它决定说话人注册表的换场, 清掉会立刻换新 epoch。
   * 但它的 lastLive 在 session 销毁后就不再刷新, 空场超阈值时 _epochForRoom 反正会
   * 生成新 epoch —— 于是"陈旧条目"的实际语义与"空场已久"等价, 清掉不改变行为,
   * 只是让这些键不至于永远占位。
   *
   * @param {number} maxIdleMs
   * @returns {number} 清除的键数(侧表 + epoch 合计)
   */
  sweep(maxIdleMs = 30 * 60_000) {
    const now = Date.now();
    // 本进程仍在服务的房间: 其 epoch 绝不能清。lastLive 只在 session 建立/销毁时刷新
    // (见 _markLive), 一场开 1 小时的会议其 lastLive 就停在 1 小时前 —— 若按"陈旧"处理,
    // 清掉后下一次 _epochForRoom 会当场生成新 epoch, 于是说话人注册表在**会议中途**换场,
    // 全员编号跳号(与 2026-09-04「全场都是说话人1」同一类事故)。侧表同理: 活跃 key 不清。
    const liveRooms = new Set();
    for (const s of this.sessions.values()) liveRooms.add(s.room);
    let removed = 0;
    for (const [key, at] of this._touchedAt) {
      if (now - at <= maxIdleMs) continue;
      // 仍持有活跃 session 的键绝不清(理论上 _touch 与 session 同生命周期, 这是兜底)。
      // 刻意"先看还在不在, 再决定删不删": 反过来(先删 touched 再 return)会让这个键的
      // 空闲计时被重置, 下一轮 sweep 又从零开始计, 于是它永远清不掉。
      if (this.sessions.has(key)) continue;
      this._touchedAt.delete(key);
      this._lastModel.delete(key);
      this._lastSpkMode.delete(key);
      this._rebuildAt.delete(key);
      this._capacityAt.delete(key);
      removed += 1;
    }
    for (const [room, st] of this._roomEpoch) {
      if (liveRooms.has(room)) continue;
      if (now - st.lastLive > maxIdleMs) {
        this._roomEpoch.delete(room);
        removed += 1;
      }
    }
    return removed;
  }

  closeAll() {
    for (const s of this.sessions.values()) s.end();
    this.sessions.clear();
    this._rebuildAt.clear();
    this._lastModel.clear();
    this._lastSpkMode.clear();
    this._touchedAt.clear();
    // 进程退出: 注册表随 asr-service 一起消失, 不留"上一场"的场次代号
    this._roomEpoch.clear();
  }
}
