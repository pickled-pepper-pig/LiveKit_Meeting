// livikit_meeting Phase 0 - 链路A: 客户端 WebSocket 直推 PCM
//
// 关键设计(对应技术方案 §7.3 / 2.1):
//   保证 ASR 消费的正是经过浏览器 AEC/NS/AGC 处理、且与 LiveKit 发布一致的
//   Local Audio Track。我们直接对"要发布给 LiveKit 的同一路 MediaStreamTrack"
//   采集 PCM，避免复制原始未经过 AEC 的麦克风流。
//
// 链路:
//   getUserMedia(AEC/NS/AGC) -> localTrack
//        ├─> LiveKit publish (room.localParticipant.publishTrack)
//        └─> AudioContext(mediaStreamTrack) -> AudioWorklet -> Int16 PCM
//                 -> WebSocket -> audio-gateway

/**
 * 采集能力探测(入会前调用)。
 * 不支持的浏览器不会自己报错, 只会表现为"字幕永远出不来" —— 必须显式探测并明确告知。
 * @returns {{aecSupported:boolean, workletSupported:boolean, missing:string[]}}
 */
export function probeCaptureSupport() {
  const missing = [];
  // getSupportedConstraints: 判断浏览器是否"认得" echoCancellation 这个约束。
  // 注意它只表示能否理解该约束, 不代表本次采集一定消除了回声(质量与内核实现有关, 见 getSettings 上报)。
  let aecSupported = false;
  try {
    aecSupported = Boolean(navigator.mediaDevices?.getSupportedConstraints?.().echoCancellation);
  } catch {
    aecSupported = false;
  }
  if (!aecSupported) missing.push("回声消除(AEC)");
  // 非安全上下文下 mediaDevices 本身为 undefined, 这条由调用方原有的安全上下文检查负责
  if (!navigator.mediaDevices?.getUserMedia) missing.push("麦克风采集(getUserMedia)");
  // 链路A 依赖 AudioWorklet 抓 PCM; 缺失则字幕上行完全不可用(老版 Safari / IE 内核双核浏览器)
  const workletSupported =
    typeof AudioWorkletNode !== "undefined" &&
    typeof AudioContext !== "undefined" &&
    "audioWorklet" in AudioContext.prototype;
  if (!workletSupported) missing.push("音频采集(AudioWorklet)");
  return { aecSupported, workletSupported, missing };
}

export class AudioCaptureLinkA {
  /**
   * @param {MediaStreamTrack} localAudioTrack 已处理、将发布的音轨
   * @param {object} opts { room, participant, gatewayWsUrl, onStatus }
   *   onStatus(state): "connected" | "reconnecting" | "down" —— 供 UI 提示字幕上行状态
   */
  constructor(localAudioTrack, opts) {
    this.track = localAudioTrack;
    this.room = opts.room;
    this.participant = opts.participant;
    this.gatewayWsUrl = opts.gatewayWsUrl;
    // 首页选择的识别模型: SenseVoiceSmall | paraformer-zh-streaming (透传给 gateway)
    this.asrModel = opts.asrModel || "SenseVoiceSmall";
    // 会议级"声纹识别"开关: true 时网关以 spk_mode=diarize 建 ASR 会话(单设备多人分离)
    this.spkVoiceprint = opts.spkVoiceprint === true;
    this.onStatus = opts.onStatus || (() => {});
    // 房间内其他参会者数量(不含自己)的实时取值回调: 随注册帧上报 gateway。
    // 用途: gateway 的"同名房间多久内重新入会算同一场"只看最后转写落库时间, 会议
    // 安静超宽限后刷新会被误切成新场次; 有活人是在场证明(见 gateway 的 peersAlive)。
    // gateway 的链路A 计数覆盖不到"没开转写的参会者", 故这里把 LiveKit 侧人数带过去。
    // 传回调而非数字: 断线重连时重新求值, 不会把入会那一刻的旧人数用到重连注册帧上。
    this.getPeers = typeof opts.getPeers === "function" ? opts.getPeers : null;
    // 采集实际生效设置回调(info|null): 供上层打日志/排障用
    this.onTrackSettings = opts.onTrackSettings || (() => {});
    // 输入电平回调(rms 0..1, 每 ~500ms 一次): 供 UI 判断"麦克风基本没信号/输入音过小"
    this.onInputLevel = opts.onInputLevel || (() => {});
    this._ws = null;
    this._ctx = null;
    this._node = null;
    // 两级生命周期(务必区分):
    //   _running      = 采集图(AudioContext + worklet)在跑, 会持续回调 onInputLevel
    //   _transcribing = 在推 PCM 给网关, 即 AI 转写真正生效
    // 入会即建采集图(转写关着也要有电平判定本端是否说话), 只有转写开启才建 WS 推流。
    this._running = false;
    this._transcribing = false;
    // 代际号: stop() 递增, 使启动进行中的 start() 在 await 回来后能察觉"已被停止", 不再复活链路
    this._gen = 0;
    // 推流会话代际: stopTranscribe() 递增。
    // 只作废进行中的 WS 连接, 不影响采集图 —— 用 _gen 会把常驻的采集图一起判死。
    this._wsGen = 0;
    // 进行中的采集图构建 promise: 并发重入时复用, 防止双 context/双 worklet 同时向同一条 WS 发帧
    this._starting = null;
    // 进行中的 WS 推流建立 promise: 并发重入时复用(见 start())
    this._startingWs = null;
    // 上一次采集设置快照: 内容未变则不重复日志/上报(频繁静音切换会刷屏)
    this._lastSettingsSig = null;
    this._seq = 0;
    // WS 断线重连: 指数退避 1s/2s/4s/8s, 之后保持 8s 无限重试。
    // 网关重启/网络抖动都会掐断 WS, 不重连则本端字幕从此静默死亡
    // (音频仍在采集, 但没人接收, 用户完全无感知)。
    this._RECONNECT_DELAYS = [1000, 2000, 4000, 8000];
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._headers = {
      link: "A",
      room: this.room,
      participant: this.participant,
      track: "client-aec", // 由浏览器 AEC 处理后的本地音轨
    };
    // 采样率可从 ?sr= 指定(默认 48000)，用于真机验证 48k/44.1k 归一化到 16k
    this._sr = parseInt(new URLSearchParams(location.search).get("sr"), 10) || 48000;
  }

  static wsUrlFromLocation() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/ws/audio`;
  }

  /** 采集图(AudioContext+worklet)是否在跑 —— 电平回调是否可用 */
  get isRunning() {
    return this._running;
  }

  /** 是否在向网关推 PCM —— AI 转写是否真正生效 */
  get isTranscribing() {
    return this._transcribing;
  }

  /**
   * 只启动采集图(不建 WS、不推 PCM): 入会即调用。
   * 转写关闭时采集图也必须常驻, 否则 UI 拿不到输入电平,
   * 本端"正在说话"的描边就只能在转写开启时才可能亮。
   * 并发保护同 start(): _starting 复用, 防双 context/双 worklet。
   */
  async startCapture() {
    if (this._running) return;
    if (this._starting) return this._starting;
    const gen = this._gen;
    const starting = (async () => {
      try {
        await this._startWorklet(); // 建图即 level-only 模式
      } catch (e) {
        // 采集图构建失败(如 worklet 脚本 404 / CSP 拦截)时必须整套回收:
        // 半死的 context 既不产电平也关不掉
        this.stop();
        throw e;
      }
      if (gen !== this._gen) return;
      this._running = true;
      console.log("[linkA] capture started (level-only)");
    })();
    this._starting = starting;
    try {
      await starting;
    } finally {
      // 只清自己: 期间可能发生 stop()+start(), 不能把新一轮的 _starting 抹掉
      if (this._starting === starting) this._starting = null;
    }
    if (gen !== this._gen) throw new Error("capture stopped during start");
  }

  /**
   * 启动推流(AI 转写生效): 确保采集图在跑 + 建 WS + worklet 切到推流模式。
   * 采集图部分复用 startCapture 的并发保护; WS 部分由 _startingWs 去重 ——
   * 调用点有 4 处(入会、转写开关、静音切换、远程解除静音), 两次 start() 之间隔着 await,
   * 不去重会建出两条 WS, 第二条还会把第一条 close 掉(_connect 的清理逻辑),
   * 结果第一条的 Promise 永久挂起、_transcribing 却已被置位。
   */
  async start() {
    await this.startCapture();
    if (this._transcribing) return;
    if (this._startingWs) return this._startingWs;
    const wsGen = this._wsGen;
    const starting = (async () => {
      await this._connect(true);
      if (wsGen !== this._wsGen) return; // 连接期间被 stopTranscribe(): _connect 已 reject, 此路防御
      this._transcribing = true;
      // 先连上 WS 再放行 PCM: 反过来会让前几帧在有连接前被 _sendFrame 丢弃
      this._node?.port.postMessage({ type: "mode", levelOnly: false });
      console.log("[linkA] transcribe streaming started");
    })();
    this._startingWs = starting;
    try {
      await starting;
    } finally {
      // 只清自己: 期间可能发生 stopTranscribe()+start(), 不能抹掉新一轮的 Promise
      if (this._startingWs === starting) this._startingWs = null;
    }
  }

  /**
   * 关闭转写: 只停 WS 推流, **保留采集图**(本端说话描边仍需电平)。
   * _wsGen++ 作废进行中的 start()(其 await _connect 会被 _pendingConnectFail 唤醒 reject)。
   */
  stopTranscribe() {
    this._wsGen++;
    this._transcribing = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._reconnectAttempt = 0;
    this._node?.port.postMessage({ type: "mode", levelOnly: true });
    if (this._ws) {
      // 主动关闭: 摘掉 onclose, 否则会把 stopTranscribe 当成意外断线去重连
      this._ws.onclose = null;
      this._ws.close();
    }
    this._ws = null;
    // 唤醒仍在等首帧连接的 start()(onclose 已被摘掉, 不会再触发 reject)
    const wake = this._pendingConnectFail;
    this._pendingConnectFail = null;
    if (wake) wake();
    this.onStatus("connected"); // 非推流态: 不再提示断线
  }

  /**
   * 会议内切换识别模型: 在已建立的 WS 上发控制帧(不断开连接, 网关侧重建 ASR session)。
   * 未连接时只更新模型, 下次注册生效。
   */
  async setAsrModel(model) {
    this.asrModel = model || "SenseVoiceSmall";
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify({ type: "set_model", asrModel: this.asrModel }));
    }
  }

  /**
   * 会议内开关声纹识别: 同 setAsrModel, 走控制帧让网关重建 ASR session。
   * 未连接时只更新字段, 下次注册帧生效(所以状态同步必须无条件调用, 不看连接态)。
   */
  async setVoiceprint(enabled) {
    this.spkVoiceprint = enabled === true;
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify({ type: "set_voiceprint", enabled: this.spkVoiceprint }));
    }
  }

  /**
   * @param {boolean} first 首次连接(start 内): 失败走 reject;
   *   重连路径: 失败等下次退避重试, 不抛出。
   */
  _connect(first = false) {
    return new Promise((resolve, reject) => {
      // 关闭可能残留的旧连接, 避免孤儿 WS 让 gateway active 计数虚高
      if (this._ws) {
        try {
          this._ws.onclose = null;
          this._ws.close();
        } catch {}
      }
      const ws = new WebSocket(this.gatewayWsUrl);
      this._ws = ws; // 立即持有, stop() 也能关闭 CONNECTING 中的连接
      let settled = false;
      const fail = (msg) => {
        if (settled) return;
        settled = true;
        this._pendingConnectFail = null;
        reject(new Error(msg));
      };
      // stop() 会摘掉 onclose 再 close(防误判为意外断线去重连), 那样本 Promise 将永久挂起,
      // 连带 await 它的 start()/replaceTrack 卡死 —— 这里留一个唤醒钩子给 stop()
      if (first) this._pendingConnectFail = () => fail("capture stopped before connect");
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        // 首帧: JSON 注册(重连后 gateway 侧会重建 ASR session)
        ws.send(JSON.stringify({
          link: this._headers.link,
          room: this._headers.room,
          participant: this._headers.participant,
          track: this._headers.track,
          sampleRate: this._sr,
          channels: 1,
          asrModel: this.asrModel,
          spkVoiceprint: this.spkVoiceprint,
          // 房内其他参会者数(实时求值, 未知则省略字段): 供 gateway 判"会议正在进行中"
          ...(this.getPeers ? { peers: this.getPeers() } : null),
        }));
        settled = true;
        this._pendingConnectFail = null;
        this._reconnectAttempt = 0;
        this.onStatus("connected");
        resolve();
      };
      ws.onerror = () => {
        if (first) fail("ws linkA error");
        // 重连路径: 紧随其后会触发 onclose, 统一在那里调度下次重试
      };
      ws.onclose = () => {
        if (this._ws === ws) this._ws = null;
        if (first) fail("ws linkA closed");
        this._scheduleReconnect();
      };
    });
  }

  /** 推流期间连接意外断开 -> 退避重连; stopTranscribe()/stop() 后不再重连 */
  _scheduleReconnect() {
    if (!this._transcribing || this._reconnectTimer) return;
    const delay = this._RECONNECT_DELAYS[Math.min(this._reconnectAttempt, this._RECONNECT_DELAYS.length - 1)];
    this._reconnectAttempt++;
    // 前几次重试只提示"重连中"; 连续多轮仍不回来升级成 down, 让用户明确知道字幕已中断
    this.onStatus(this._reconnectAttempt > this._RECONNECT_DELAYS.length ? "down" : "reconnecting");
    console.warn(`[linkA] WS closed, reconnect in ${delay}ms (attempt ${this._reconnectAttempt})`);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._transcribing) return;
      this._connect(false).catch(() => {}); // 失败会在 onclose 里再次调度
    }, delay);
  }

  /**
   * 创建采集用 AudioContext。
   * 指定 sampleRate 只是"偏好": 个别内核/设备不接受 48000(会抛 NotSupportedError),
   * 不做兜底则整条字幕链路静默失败(用户只看到"字幕一直没出来")。
   * 退回不指定采样率即用设备原生值 —— 网关按每帧 header 里的 sampleRate 归一化
   * (normalizer.js), 44.1k 等任意值都能正确重采样到 16k, 因此降级是安全的。
   * 同步修正 this._sr: 重连时的注册帧要上报真实采集值(首帧注册先于此处, 值可能仍为请求值,
   * 但网关每帧都会用 header 里的真实采样率覆盖, 故只影响一行注册日志的显示)。
   */
  _createContext() {
    this._ctxFallback = false; // 每次(重)建都重新判定, 否则 replaceTrack 后报告带旧值
    // AudioContext 压根不存在(老内核/IE 内核双核浏览器)时直接抛明确错误:
    // 若交给下面的 catch, 会先打出"48000Hz 不可用"的误导日志, 再抛一个 ReferenceError
    if (typeof AudioContext === "undefined") {
      throw new Error("当前浏览器不支持 Web Audio (AudioContext), 无法采集语音");
    }
    try {
      return new AudioContext({ sampleRate: this._sr });
    } catch (e) {
      // 能走到这说明确实是"这个采样率不被接受"; 其余失败(如实例数达上限)由下面的裸构造再抛
      this._ctxFallback = true;
      console.warn(
        `[linkA] AudioContext(${this._sr}Hz) 不可用, 回退设备原生采样率: ${e?.message ?? e}`
      );
      const ctx = new AudioContext();
      this._sr = ctx.sampleRate;
      return ctx;
    }
  }

  /**
   * 记录本次采集"实际生效"的音频处理设置。
   * getUserMedia 的约束只是请求, 各内核满足方式不同; getSettings() 返回的才是这台
   * 设备本次真正生效的值。外放出现假字幕时, 它是唯一能立刻区分
   * "这台设备根本没做回声消除" 与 "我们网关的门控在压回声" 的证据。
   */
  _logTrackSettings() {
    let s = null;
    let ua = "?";
    try {
      s = this.track?.getSettings?.() ?? null;
      // UA 也放在 try 内: 非浏览器环境(冒烟测试/SSR)下 navigator 可能不存在,
      // 而本方法处于 start() 的 await 链上, 抛错会连带打断采集
      ua = navigator.userAgent ?? "?";
    } catch (e) {
      console.warn(`[linkA] getSettings 读取失败: ${e?.message ?? e}`);
    }
    // sampleRate 不在 getSettings 的规范字段集内(各内核私有), 以 AudioContext 实际值为准
    const info = {
      browser: ua,
      echoCancellation: s?.echoCancellation ?? null,
      noiseSuppression: s?.noiseSuppression ?? null,
      autoGainControl: s?.autoGainControl ?? null,
      channelCount: s?.channelCount ?? null,
      sampleRate: this._ctx?.sampleRate ?? null,
      ctxFallback: Boolean(this._ctxFallback),
      // 非 running 意味着 worklet 不会产出任何 PCM(字幕必然不出), 排障时必看
      ctxState: this._ctx?.state ?? null,
      // 实际用到的输入设备。AEC/NS/AGC 在 Safari 上 getSettings 不回报(NS/AGC 干脆不支持),
      // 于是"同样的音频换个浏览器就小 30 倍"这类问题只能靠比对输入源定位。
      // 注意: label **不在** getSettings 的字段集里(实测恒为 undefined), 设备名只能取 track.label;
      // deviceId 是按 origin 加盐哈希的, 同一浏览器可自比, 跨浏览器对同一麦克风值不同, 不可对照。
      deviceId: s?.deviceId ?? null,
      deviceLabel: this.track?.label ?? null,
    };
    // 频繁静音/切设备会反复走到这里; 内容没变就不再刷日志、不再发请求
    const sig = JSON.stringify(info);
    if (sig === this._lastSettingsSig) return;
    this._lastSettingsSig = sig;
    console.log(
      `[linkA] 采集实际生效: AEC=${info.echoCancellation} NS=${info.noiseSuppression} ` +
        `AGC=${info.autoGainControl} ch=${info.channelCount} ctx=${info.sampleRate}Hz ` +
        `state=${info.ctxState} ` +
        `input=${info.deviceLabel ?? "?"}(${String(info.deviceId ?? "?").slice(0, 8)})` +
        `${info.ctxFallback ? "（已回退设备原生采样率）" : ""}`
    );
    this.onTrackSettings(info);
  }

  async _startWorklet() {
    // 复用与 LiveKit 相同的已处理音轨
    const stream = new MediaStream([this.track]);
    const ctx = this._createContext();
    // 立刻持有: 否则 addModule 之后任何一步抛错, stop() 都拿不到它 -> context 泄漏
    // (Chrome 每页上限 6 个, 泄漏满后此后每次入会都建不出 context)
    this._ctx = ctx;
    await ctx.audioWorklet.addModule(
      new URL("./pcm-capture-processor.js", import.meta.url)
    );
    // 自动播放策略下新建的 context 会是 suspended, 此时 worklet 的 process() 根本不执行:
    // 一条 PCM 都不会发, 而日志看着一切正常 —— 必须显式拉起并报告状态
    if (ctx.state !== "running") {
      await ctx.resume().catch(() => {});
    }
    const src = ctx.createMediaStreamSource(stream);
    this._node = new AudioWorkletNode(ctx, "pcm-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      // 注意: 处理器无输出通道, 不能同时设置 outputChannelCount
      // (规范要求 outputChannelCount 长度必须等于 numberOfOutputs)
    });
    src.connect(this._node);

    this._node.port.onmessage = (evt) => {
      const d = evt.data;
      if (!d) return;
      if (d.type === "pcm") {
        this._sendFrame(new Int16Array(d.data), d.sampleRate);
      } else if (d.type === "level") {
        // 直接透传(约 2Hz): 是否节流、如何展示由上层决定
        this.onInputLevel(d.rms);
        // #region debug-point silent-mic-firstlevel
        // 首窗电平: 判定「轨道是否静音/AEC 未就绪」(H2/H3)。只上报一次, 不刷屏。
        if (this._dbgFirstLevel === undefined) {
          this._dbgFirstLevel = d.rms;
          try {
            fetch("http://127.0.0.1:7777/event", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                session: "silent-mic-recording",
                hypothesis: "H2",
                event: "linkA_first_level",
                rms: d.rms,
                t: Date.now(),
              }),
            }).catch(() => {});
          } catch {}
        }
        // #endregion
      }
    };
    // #region debug-point silent-mic-init
    try {
      const s = this.track?.getSettings?.() ?? {};
      fetch("http://127.0.0.1:7777/event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session: "silent-mic-recording",
          hypothesis: "H2",
          event: "linkA_start_worklet",
          muted: !!this.track?.muted,
          readyState: this.track?.readyState,
          trackLabel: this.track?.label ?? null,
          deviceId: s.deviceId ?? null,
          echoCancellation: s.echoCancellation ?? null,
          ctxState: this._ctx?.state ?? null,
          ctxSampleRate: this._ctx?.sampleRate ?? null,
          reqSampleRate: this._sr ?? null,
          t: Date.now(),
        }),
      }).catch(() => {});
    } catch {}
    // #endregion
    this._logTrackSettings();
  }

  /**
   * 更换底层音轨(设备切换 / 降噪开关变化)。
   * 先拆旧采集图, 再用新轨道重建; 重建后必须**按原模式**恢复:
   * 原本只在 level-only(转写关着)时若误调 start(), 会静默地把 PCM 推给网关 ——
   * 用户看到的仍是"转写关闭", 但网关已经在为该房间建 ASR session。
   * @param {MediaStreamTrack} newTrack
   */
  async replaceTrack(newTrack) {
    // 启动进行中先等它结束(成败都无所谓): 直接 stop 会让进行中的 startCapture 作废,
    // 而 wasRunning 此刻还是 false -> 不会重启, 结果停在"用户以为在采集"的死状态
    if (this._starting) await this._starting.catch(() => {});
    if (this._startingWs) await this._startingWs.catch(() => {});
    const wasRunning = this._running;
    const wasTranscribing = this._transcribing;
    this.stop();
    this.track = newTrack;
    if (!wasRunning) return; // 未在采集: 只更新轨道引用, 待后续 startCapture() 以新轨道启动
    await this.startCapture();
    if (wasTranscribing) await this.start();
  }

  _sendFrame(int16, sampleRate) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
    const header = JSON.stringify({
      link: "A",
      room: this.room,
      participant: this.participant,
      track: this._headers.track,
      sampleRate,
      channels: 1,
      bytesPerSample: 2,
      seq: ++this._seq,
    });
    // 固定 256 字节 header(JSON 左对齐, 尾部 0 填充) + int16 PCM, 与网关解析一致
    const HEADER_SIZE = 256;
    const headerBuf = new ArrayBuffer(HEADER_SIZE);
    const view = new Uint8Array(headerBuf);
    const enc = new TextEncoder().encode(header);
    view.set(enc.subarray(0, HEADER_SIZE - 1), 0); // 最多 HEADER_SIZE-1 字节, 末位保留 0
    const msg = new ArrayBuffer(HEADER_SIZE + int16.byteLength);
    const msgView = new Uint8Array(msg);
    msgView.set(new Uint8Array(headerBuf), 0);
    msgView.set(new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength), HEADER_SIZE);
    this._ws.send(msg);
    this._lastSend = Date.now();
  }

  /** 彻底停止: 关 WS + 拆采集图(离会/会议结束), 之后不再有电平回调 */
  stop() {
    this._running = false;
    this._transcribing = false;
    this._gen++;    // 作废进行中的 startCapture()(await 回来后比对代际自行退出)
    this._wsGen++;  // 作废进行中的 start()(其 _connect 由下面唤醒并 reject)
    this._lastSettingsSig = null; // 下次采集重新报告一次, 不受上次快照抑制
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._reconnectAttempt = 0;
    if (this._node) {
      try {
        this._node.port.postMessage("flush");
        this._node.disconnect();
      } catch {}
    }
    if (this._ctx) this._ctx.close().catch(() => {});
    if (this._ws) {
      // 主动关闭: 摘掉 onclose, 否则会把 stop 当成意外断线去重连
      this._ws.onclose = null;
      this._ws.close();
    }
    // 唤醒仍在等首帧连接的 start()(onclose 已被摘掉, 不会再触发 reject)
    const wake = this._pendingConnectFail;
    this._pendingConnectFail = null;
    if (wake) wake();
    this._node = null;
    this._ctx = null;
    this._ws = null;
    this.onStatus("connected"); // 非采集态: 不再提示断线
  }
}
