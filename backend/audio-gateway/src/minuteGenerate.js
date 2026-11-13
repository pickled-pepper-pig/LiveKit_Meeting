// 散会后「纪要正文」生成的**触发器**(正文由 token-service 生成, 见其 /internal/generate-minute)
//
// 为什么触发器在 audio-gateway(与 rollingSummary.js 同因): "这场会刚刚结束"这件事只发生在
// 本进程里 —— endMeeting / 链路A 归零 / 运行期对账都在本地, 换成别的服务来触发就得另建
// 一个"哪些会已散"的视图, 而那个视图一旦要处理进程重启就再也写不对。
//
// 为什么生成动作在 token-service: 只有它持有 LLM 配置。gateway 维持"不碰 LLM"的现状,
// 出网面继续收在一处。
//
// 本模块只做三件事: 判断该不该生成、把同一篇的重复投递挡住、投递失败只记日志。
//
// "判断该不该生成"里有两个容易踩反的方向, 各对应一类线上事故:
//   - **判早了**(会没散就当散会): 房间里最后一个开转写的人一按静音, 链路A 就归零(旧客户端
//     静音真关 /ws/audio; 前端已改为保连不送帧, 归零只剩真离场/断网), 于是正文拿会前寒暄
//     定稿、会开到一半就 ready。故有 graceMs 宽限期复核。
//   - **判死了**(定稿后就再也不碰): 宽限期只能挡住"几十秒内又回来"的抖动, 挡不住静音九分钟
//     那种。而错着的正文比空着的正文更坏 —— 它看起来是好的, 没人会去点重新生成。所以定稿后
//     又落了足够多新转写时必须自己重生成(见 regenMinSegs), 这是真正的兜底。
//
// "抢占 / 生成 / 回写"都在 token-service, 它经 POST /minute/:code/gen-claim 原子抢占,
// 所以本模块的所有判定都只是"少投一次"的优化, 不承担正确性 —— 反过来说, 这里的任何
// 失败(库不可用、下游 500、超时)都只会让这篇晚一轮生成, 绝不会让它少生成。
//
// ⚠ 本模块全程永不抛出: 它挂在实时字幕与会话的收尾路径上, 一条持久化链路的故障
// 反过来打断会议, 是这个服务最不可接受的一种错。

/**
 * @param {object} opts
 * @param {{getMinuteGenStateByMeeting:Function,listMinutesPendingGen:Function,hasLinkATranscript?:Function,getMeeting?:Function}} opts.store
 * @param {string} opts.tokenServiceHttp token-service 基址; 留空 = 整个功能关闭
 * @param {string} [opts.internalToken]
 * @param {number} [opts.timeoutMs] 单次投递超时(下游是"抢完就开始跑 LLM"的长调用)
 * @param {number} [opts.scanLimit] 每轮兜底扫描最多取多少篇
 * @param {number} [opts.scanOlderThanSec] 只捞散会超过这么多秒的篇目(把刚散的让给即时触发)
 * @param {number} [opts.maxAttempts] GenAttempts 达到此值即熔断, 不再自动重试
 * @param {number} [opts.concurrency] 每轮扫描最多同时挂多少个在途投递
 * @param {string} [opts.ownerId] 本部署标识(GATEWAY_ID): 多部署共用一个库时的归属判定。
 *   触发与扫描只认"无主或归属本部署"的场 —— 异部署的场手里没有它的实时链路, 抢来只会在
 *   转写空窗里白烧 GenAttempts。留空 = 不判定(单部署原行为)。人工「重新生成」不经这里,
 *   不受影响。
 * @param {(room:string)=>boolean} [opts.isRoomActive] 「本进程此刻仍有该房间的链路A」的判据
 *   (网关传 roomALinks.has(room)), 只在宽限期结束时复核用。见 onMeetingEnded。
 * @param {number} [opts.graceMs] 「链路A 归零」这类**疑似**散会定稿前等多久。默认 60s;
 *   0 = 关掉宽限期(回到"归零立刻定稿"的原行为)。
 * @param {number} [opts.regenMinSegs] 正文已定稿之后, 该场又要新增多少条链路A 转写才允许自动
 *   重生成(即时触发与兜底扫描两条路共用同一个阈值)。默认 20; **0 = 关掉自动重生成**, 定稿后
 *   只能靠纪要详情页的人工「重新生成」。设得过小会让每场长会都自己多烧一轮 LLM(生成期间落库的
 *   迟到转写虽然不计入, 但会尾的正常迟到仍会累积)。
 */
export function createMinuteGenerate({
  store,
  tokenServiceHttp = "",
  internalToken = "",
  timeoutMs = 120_000,
  scanLimit = 20,
  scanOlderThanSec = 60,
  maxAttempts = 3,
  concurrency = 2,
  ownerId = "",
  isRoomActive = () => false,
  graceMs = 60_000,
  regenMinSegs = 20,
}) {
  // 内存模式(DB_ENABLED=false)下 store 根本没有 Minute 那套方法: 那本就没有纪要台账
  // 可生成, 直接整档关闭, 而不是让每次散会都撞一次 "store.xxx is not a function"。
  const enabled =
    !!tokenServiceHttp
    && typeof store?.getMinuteGenStateByMeeting === "function"
    && typeof store?.listMinutesPendingGen === "function";

  // 在途的档案号(code)。两条来源(散会即时 / 周期扫描)必然撞在一起, 这是刻意的第二道闸:
  // 下游的 claim 保证的是"不会双重**落库**", 但抢输的那一路仍然已经把 token-service 的
  // 一个并发槽、一条到 LLM 的长连接占上了几十秒 —— 挡在发起端才是真的省。
  const inflight = new Set();
  // 已排定"宽限期结束后再定稿"的房间 -> { timer, meetingId }。同一次归零只排一单;
  // 归零反复发生(有人陆续离开/回来再离开)时后一次重新计时, 所以定时器总数上限就是房间数。
  const pending = new Map();
  const stats = {
    fired: 0, ok: 0, failed: 0, busy: 0, skipped: 0, capped: 0,
    scans: 0, deferred: 0, resumed: 0, regen: 0,
    lastAt: 0, lastScanAt: 0, lastCode: "", lastError: "",
  };
  // 上一轮告警过的"被熔断篇目"集合。同一批每轮都会重现, 只在集合变化时再喊一次:
  // 每 5 分钟重复一条同样的 warn, 结局是它被当成噪音忽略, 而它说的正是"这些正文永远不会自动生成了"。
  let lastCappedSig = "";

  const reasonTag = (reason) => `[minute-gen]${reason ? `(${reason})` : ""}`;

  function warnCapped(codes, reason) {
    if (!codes.length) return;
    stats.capped += codes.length;
    const sig = codes.slice().sort().join(",");
    if (sig === lastCappedSig) return;
    lastCappedSig = sig;
    console.warn(
      `${reasonTag(reason)} ⚠ ${codes.length} 篇 GenAttempts>=${maxAttempts} 已停止自动重试` +
        `(再投就是无限烧 LLM: 每次投递都会让下游 claim 一次并真的跑一轮生成) —— ` +
        `需在纪要详情页人工点「重新生成」: ${codes.slice(0, 10).join(", ")}${codes.length > 10 ? " …" : ""}`
    );
  }

  async function postGenerate({ code, meetingId, room }) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${tokenServiceHttp}/internal/generate-minute`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          ...(internalToken ? { "x-internal-token": internalToken } : {}),
        },
        body: JSON.stringify({ code, meetingId, room }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { status: res.status });
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 投递一次"请生成这篇正文"。永不 reject, 返回值只表示"这次有没有真的发出去"。
   * @param {{code:string,meetingId?:number,room?:string,reason?:string}} e
   * @returns {Promise<boolean>} false = 未投递(功能关闭 / 缺 code / 同篇在途)或投递失败
   */
  function fireGenerate({ code, meetingId = null, room = "", reason = "manual" }) {
    if (!enabled || !code) return Promise.resolve(false);
    if (inflight.has(code)) {
      stats.busy += 1;
      console.log(`${reasonTag(reason)} code=${code} 已有投递在途, 本次不重复发起`);
      return Promise.resolve(false);
    }
    // add 必须与调用者之间没有任何 await: 扫描那一路靠"inflight 当场增长"来算剩余并发额度
    inflight.add(code);
    stats.fired += 1;
    stats.lastAt = Date.now();
    stats.lastCode = code;
    return (async () => {
      try {
        const data = await postGenerate({ code, meetingId, room });
        stats.ok += 1;
        stats.lastError = "";
        // claimed:false = 下游抢占时发现已有任务在跑, 主动让路。这不是失败, 但值得留一行:
        // 它说明两条触发路径撞上了, 排查"为什么没生成"时是最关键的那条证据。
        console.log(
          `${reasonTag(reason)} code=${code} meetingId=${meetingId} room=${room} 投递完成` +
            (data?.claimed === false ? `(下游让路: 该篇已有任务在生成, status=${data?.currentStatus ?? "?"})` : "")
        );
        return true;
      } catch (e) {
        stats.failed += 1;
        stats.lastError = e.message;
        // 只带 code/reason 这类标识, 不带响应体: 下游的错误信息可能夹带会议正文片段,
        // 而日志会离开本容器(同 rollingSummary.js 的口径)。
        console.error(
          `${reasonTag(reason)} code=${code} meetingId=${meetingId} room=${room} 投递失败` +
            `(GenStatus 不变, 交给下一轮兜底扫描): ${e.message}`
        );
        return false;
      } finally {
        inflight.delete(code);
      }
    })();
  }

  /**
   * 判定某一场该不该生成, 该则投递。永不 reject。
   *
   * 跳过原因必须逐条打进日志: 线上"某篇没生成"的第一手排查全靠这几行, 若只留一句
   * "skipped", 就得分清是没建档、已归档、别人在生成、还是已熔断 —— 只能靠猜。
   * @param {number} meetingId
   * @param {string} room
   * @param {string} reason
   */
  async function triggerForMeeting(meetingId, room, reason = "end") {
    if (!enabled) return false;
    try {
      const st = await store.getMinuteGenStateByMeeting(meetingId);
      if (!st) {
        console.error(`${reasonTag(reason)} #${meetingId} 查生成状态失败(库不可用), 交给兜底扫描`);
        return false;
      }
      // 没有 Minute 行的场次**不触发**: 那是"未建档", 不是"待生成"。历史库里绝大多数场次属于
      // 这一类, 把它们当待生成就会在每次散会时向下游投递一个不存在的档案号(下游只能 404),
      // 而真正的症状是日志里全是假失败, 没人看得出哪些是本来就没事的。
      if (!st.exists) return skip(`#${meetingId} room=${room} 未建档(无 Minute 行)`, reason);
      // 归属判定先于熔断: 异部署的场连"喊一声已熔断"都不必, 那不是本部署的噪音。
      // servedBy 为 NULL(旧行/未盖戳)时放行 —— 与兜底扫描的取数口径一致。
      if (ownerId && st.servedBy && st.servedBy !== ownerId) {
        return skip(`#${meetingId} code=${st.code} 非本部署的场(ServedBy=${st.servedBy}), 不投递`, reason);
      }
      if (st.genStatus === "running") return skip(`#${meetingId} code=${st.code} GenStatus=running 已有任务在生成`, reason);
      // "已有正文"不等于"这篇已经完稿"。定稿之后该场又有**实质**新增转写时, 这篇正文就是过期的,
      // 必须自己追上来 —— 这是本模块唯一的兜底: 任何把会判早了的时序(最后一个开转写的人静音、
      // 进程重启、宽限期后仍没等到人回来)都会让正文停在"只有会前寒暄"的状态, 而界面上看不出少了东西。
      // 实例 SL-20261113-1f083a24: 08:56 唯一采集端静音→链路A 归零→当成散会→用 7 段素材定稿,
      // 其后 276/283 段(97%)从未进过正文。
      // ⚠ Archived 在这套台账里**不是**一个独立的用户动作: 它只由 finishMinuteGen 在生成成功时
      // 置 1, 与 GenStatus=ready 同义(见列注释"1 = 散会正文已生成入库")。所以这两者必须一起
      // 进下面的重生判定 —— 若"已归档"照旧无条件 skip, 那重生分支永远走不到, 改了等于没改。
      // 水位线取 GeneratedAt(**生成完成**时刻), 所以生成过程中陆续落库的迟到转写不会被算成
      // "新增"(它们本就已在正文里); 重生成功后水位前移、条件自清, 不会打转。
      // 代价要写清楚: 重生成同样走下游 claim, 每次都会让 GenAttempts+1, 因此它一样受
      // maxAttempts 熔断约束 —— 烧穿后只剩纪要详情页的人工「重新生成」(那条不经这里)。
      const finalized = st.archived || st.genStatus === "ready";
      if (finalized) {
        const newSegs = Number(st.newSegs ?? 0);
        if (regenMinSegs <= 0) return skip(`#${meetingId} code=${st.code} 已有正文(自动重生成已关闭 MINUTE_GEN_REGEN_MIN_SEGS=0)`, reason);
        // 人工稿不参与自动重生成(与兜底扫描 SQL 同一个口径): finishMinuteGen 刻意不覆盖
        // ContentSource='manual', 投下去只是白烧一次 LLM 并白加一次 GenAttempts, 正文原样不动。
        if (st.contentSource === "manual") {
          return skip(`#${meetingId} code=${st.code} 已有正文且为人工稿(ContentSource=manual, 自动重生也盖不动), 不投`, reason);
        }
        if (newSegs < regenMinSegs) {
          return skip(`#${meetingId} code=${st.code} 已有正文(定稿后新增 ${newSegs} 段 < ${regenMinSegs}, 不重生)`, reason);
        }
      }
      // 熔断对即时触发同样生效: 一场会会被反复"结束"(显式关场 + 链路A 归零 + 开新轮 + 对账),
      // 少这一道, 一篇注定失败的正文每次散会都能再领一轮 LLM。
      if (st.attempts >= maxAttempts) {
        warnCapped([st.code], reason);
        return false;
      }
      // "无转写不投递"护栏: 链路A一段都没有时, 下游取材必失败但 claim 已烧掉一次
      // GenAttempts —— 而转写 final 的落库天然滞后于说话, 晚几十秒再投毫无损失。跳过后
      // 交给兜底扫描: 它的取数 SQL 里有同一个 EXISTS, 转写一落地就会被捞起。
      // 探针返回 null(库不可用)或方法不存在(内存 store)时不拦 —— 本模块不承担正确性,
      // 拦错一篇比多烧一次尝试更糟。
      const hasT = await store.hasLinkATranscript?.(meetingId);
      if (hasT === false) {
        return skip(`#${meetingId} code=${st.code} 链路A转写为空(等落库, 交给兜底扫描), 不投递`, reason);
      }
      // reason 带上 regen 标记: "这篇已经 ready 的正文为什么又被打了一次"是排查中最需要一眼
      // 分得开的两类日志, 没有标记就只能去翻 GenAttempts 的历史。
      if (finalized) stats.regen += 1;
      return await fireGenerate({ code: st.code, meetingId, room, reason: finalized ? `${reason}+regen` : reason });
    } catch (e) {
      console.error(`${reasonTag(reason)} #${meetingId} 判定失败(忽略): ${e.message}`);
      return false;
    }
  }

  function skip(msg, reason) {
    stats.skipped += 1;
    console.log(`${reasonTag(reason)} 跳过 ${msg}`);
    return false;
  }

  /**
   * 排一单"等过宽限期再定稿"。同房间重复归零(人员陆续离开、走了又回来)只保留最后一单。
   *
   * 为什么必须有宽限期: 链路A 归零**不等于**散会 —— 它是"当前开着转写且没静音的那几个人
   * 都断了"的意思, 于是刷新页面、网络抖动、以及历史上最要命的一种"**房间里最后那个开转写的
   * 人按了静音**"(旧客户端静音会真关链路A 的 /ws/audio; 新前端已改为保连不送帧)都会让它
   * 归零。在那一刻就定稿, 症状是
   * 正文用会前寒暄定稿、会开到一半就"ready"了, 而后面整半场讨论再也进不去(定稿态原本永不重生)。
   * 与 recordingFinalize.onMeetingEnded 同一个形状、同一个理由, 差别只是这里宽限更长:
   * 录音切成两段还能接受, 正文定错稿用户基本发现不了。
   *
   * 让路的代价是零: 真正的散会必然再走一次归零、再排一单; 兜底扫描也仍在按 olderThanSec 补。
   * @param {string} room
   * @param {number} meetingId 已在排单前解析好的场次 id(避免宽限期结束时再反查会查成新的一场)
   * @param {string} reason
   */
  function scheduleGrace(room, meetingId, reason) {
    clearTimeout(pending.get(room));
    const t = setTimeout(() => {
      pending.delete(room);
      void (async () => {
        if (isRoomActive(room)) {
          stats.resumed += 1;
          return skip(`#${meetingId} room=${room} 宽限期内链路A 又有人(会议仍在进行), 让路给下一次归零`, `${reason}~grace`);
        }
        // 场次被"续用"也算会还在开: 重连时 store 会把这一场的 Status 改回 active
        // (见 _meetingForJoin 的 MEETING_REJOIN_GRACE_MS 分支), 此刻定稿等于给一场
        // 正在说的会出终稿。只认**同一场**回到 active —— 若反查出的是新的一轮(开新轮),
        // 那这一场确实结束了, 照投(新轮那条路径自己会以 new-round 触发上一场)。
        const cur = await store.getMeeting?.(room);
        if (cur && Number(cur.id) === Number(meetingId) && cur.status === "active") {
          stats.resumed += 1;
          return skip(`#${meetingId} room=${room} 该场已被续用(Status 回到 active), 让路`, `${reason}~grace`);
        }
        await triggerForMeeting(meetingId, room, `${reason}~grace`);
      })().catch((e) => console.error(`${reasonTag(reason)} 宽限期后判定异常 room=${room}: ${e.message}`));
    }, graceMs);
    t.unref?.();
    pending.set(room, t);
  }

  /**
   * 会议刚被标记结束时挂在调用点上的入口: 整段 fire-and-forget。
   *
   * 为什么不 await: 调用方是 /meeting/end 的响应路径与 WS close 回调, 在这里多等一次
   * 数据库往返, 就是把"生成纪要"这件事的代价摊到用户点「结束会议」的那一下上 —— 而晚
   * 几百毫秒投递, 对生成结果毫无影响。
   * @param {string} room
   * @param {number|null} [meetingId] 已知则直接判定; endMeeting 不回 id, 未知时按 room 反查
   * @param {string} [reason] 打进日志的来源标记, 用于区分"散会即时"与"兜底扫描"
   * @param {{grace?:boolean}} [opt] grace=true: 先等 graceMs 复核"会是不是真散了"再定稿。
   *   只给**推断出来的**散会(链路A 归零)用。显式关场(http-end)、开新轮(new-round)、运行期对账
   *   (stale-reconcile)不该等: 前两者的判据本身就是确定的结束动作, 而 new-round 触发时房间里
   *   一定有人(新开的那一轮), 等宽限期等于让 isRoomActive 永远把这一单让掉。
   */
  function onMeetingEnded(room, meetingId = null, reason = "end", { grace = false } = {}) {
    if (!enabled) return;
    void (async () => {
      try {
        let mid = Number(meetingId);
        if (!Number.isInteger(mid) || mid <= 0) {
          // 反查"该房间最近一场": endMeeting 只改状态不新建行, 此刻它正是刚结束的那一场
          mid = (await store.getMeeting?.(room))?.id ?? null;
        }
        if (!mid) return skip(`room=${room} 查不到场次`, reason);
        // 场次 id 必须在排单**前**解析: 宽限期结束时再按 room 反查, 拿到的会是重连后
        // 新开的那一轮, 于是这一单的投递对象根本不是刚被"误判散会"的那一场。
        if (grace && graceMs > 0) return scheduleGrace(room, mid, reason);
        await triggerForMeeting(mid, room, reason);
      } catch (e) {
        console.error(`${reasonTag(reason)} 散会触发失败 room=${room}: ${e.message}`);
      }
    })();
  }

  /**
   * 兜底扫描: 把"会已散、正文还没落地"的篇目补投一次。
   *
   * 为什么必须有: 即时触发本质是"散会时发一个 HTTP 调用"级别的尽力而为, token-service
   * 正在重启、网络抖一下、pod 被驱逐, 那一篇就永远是空白, 而且界面上没有任何地方显示"少了"。
   * @param {string} [trigger] 本轮来源(boot / timer / manual)
   * @param {{deferMeetings?:Set<number>|null}} [opt] deferMeetings: 本轮刚补摘过摘要的场次,
   *   它们的正文**推迟一轮**再投。理由见调用点(scanBoth): 摘要本身是正文生成的素材之一,
   *   同一场既欠摘要又待出稿时, 先把摘要补齐再出稿才不浪费那一次 LLM 调用。
   */
  async function scanOnce(trigger = "timer", { deferMeetings = null } = {}) {
    if (!enabled) return;
    stats.scans += 1;
    stats.lastScanAt = Date.now();
    const reason = `scan:${trigger}`;
    try {
      const rows = await store.listMinutesPendingGen({
        limit: scanLimit,
        olderThanSec: scanOlderThanSec,
        owner: ownerId || null,
        regenMinSegs,
      });
      if (!rows) {
        console.error(`${reasonTag(reason)} 扫描失败: 数据库不可用, 下轮重试`);
        return;
      }
      const capped = [];
      // 额度 = 并发上限减去**当前全部**在途(含散会即时那一路刚投出去的), 否则两条路径各限
      // 各的 2, 实际峰值就是 4。LLM 在本环境是稀缺资源(llm-proxy 单点在宿主机), 一次打十几个
      // 并发长请求会把同一条出网链路上的会中问答一起拖死 —— 那才是这个功能最贵的失败方式。
      let slots = Math.max(0, concurrency) - inflight.size;
      let fired = 0, busyNow = 0, deferredNow = 0, yieldNow = 0, regenNow = 0;
      for (const r of rows) {
        if (r.attempts >= maxAttempts) {
          capped.push(r.code);
          continue;
        }
        if (inflight.has(r.code)) {
          busyNow += 1;
          stats.busy += 1;
          continue;
        }
        // 排在取额度**之前**: 让路不该占掉一个投递名额, 否则一篇刚补完摘要的会能把
        // 整轮的额度全"预占"了却一个都没投出去。
        if (deferMeetings?.has(Number(r.meetingId))) {
          yieldNow += 1;
          stats.deferred += 1;
          continue;
        }
        if (slots <= 0) {
          // 留到下一轮: 这些篇本来就还没到期要给人看, 慢 5 分钟无害
          deferredNow += 1;
          stats.deferred += 1;
          continue;
        }
        slots -= 1;
        fired += 1;
        // 直接 fireGenerate 而不再绕 triggerForMeeting: 后者要先读一次库才能决定投不投,
        // 于是 inflight 是在本循环**之后**才长出来的 —— slots 会按"已投 2"记账而实际一个都没在途,
        // 下一轮于是再投同样最老的两篇(被去重挡回), 排在后面的篇目永远轮不到。
        // 这里也不需要重复那些判定: listMinutesPendingGen 的 WHERE 就是同一套条件
        // (会已散 + pending/failed, 或 ready 但定稿后新增转写已过时 + Archived=0 + 归属),
        // 而 olderThanSec 已经把刚散会的那一分钟让给即时触发, 两条路径在时间上本就错开。
        const isRegen = r.genStatus === "ready";
        if (isRegen) { stats.regen += 1; regenNow += 1; }
        void fireGenerate({
          code: r.code, meetingId: r.meetingId, room: r.room,
          reason: isRegen ? `${reason}+regen` : reason,
        });
      }
      warnCapped(capped, reason);
      if (rows.length) {
        // 计数一律用本轮的局部值: 打累计值会让人以为"这一轮挡住了 300 篇", 而排障要问的
        // 恰好是"这一轮为什么没投出去"。
        console.log(
          `${reasonTag(reason)} 待生成 ${rows.length} 篇: 投递 ${fired}(其中重生成 ${regenNow})、同篇在途 ${busyNow}、` +
            `留到下轮 ${deferredNow}、让摘要先行 ${yieldNow}、熔断 ${capped.length}(并发上限 ${concurrency}、尝试上限 ${maxAttempts} 次)`
        );
      }
    } catch (e) {
      console.error(`${reasonTag(reason)} 扫描异常(忽略): ${e.message}`);
    }
  }

  return {
    enabled,
    ownerId,
    fireGenerate,
    triggerForMeeting,
    onMeetingEnded,
    scanOnce,
    stats,
    inflight,
    pending,
    timeoutMs,
    scanLimit,
    scanOlderThanSec,
    maxAttempts,
    concurrency,
    graceMs,
    regenMinSegs,
  };
}
