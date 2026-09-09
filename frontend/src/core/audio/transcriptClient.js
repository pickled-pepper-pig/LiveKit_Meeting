// livikit_meeting Phase 0 - Transcript 订阅
// 订阅 audio-gateway 的 transcript 事件(链路A/B通用), 驱动前端字幕面板。
export class TranscriptClient {
  /**
   * @param {(msg:object)=>void} onEvent transcript 事件
   * @param {(state:string, received:number)=>void} onStatus 订阅通道状态
   * @param {(msg:object)=>void} [onOther] 其他类型事件(如 asr_status: capacity_exceeded/session_failed)
   */
  /**
   * @param {object} [opts] { room }: 订阅时携带房间名, 网关据此只广播本房间字幕。
   *   不带则订阅全部房间(向后兼容), 但会串进别的会的发言 —— 本组件统一由调用方传入。
   */
  constructor(onEvent, onStatus, onOther, opts) {
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this.onOther = onOther || null;
    this.room = opts?.room || "";
    this._ws = null;
    this._running = false;
    this.received = 0;
    this._RECONNECT_DELAYS = [1000, 2000, 4000, 8000];
    this._attempt = 0;
  }

  static wsUrlFromLocation(room) {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const q = room ? `&room=${encodeURIComponent(room)}` : "";
    return `${proto}//${location.host}/ws/audio?subscribe=1${q}`;
  }

  start(url) {
    if (this._running) return;
    this._running = true;
    this._connect(url || TranscriptClient.wsUrlFromLocation(this.room));
  }

  _connect(u) {
    const ws = new WebSocket(u);
    this._ws = ws;
    ws.onopen = () => {
      this._attempt = 0;
      this.onStatus?.("connected", this.received);
    };
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === "transcript") {
          this.received++;
          this.onEvent(msg);
          this.onStatus?.("connected", this.received);
        } else if (this.onOther) {
          this.onOther(msg);
        }
      } catch {}
    };
    // 订阅断开后自动重连(服务重启/网络抖动都可能掐断连接, 否则字幕面板永久停摆)
    // 与链路A 上行同策略: 指数退避, 避免网关长时间不可达时每秒疯狂重连
    ws.onclose = () => {
      this._ws = null;
      this.onStatus?.("reconnecting", this.received);
      if (!this._running) return;
      const delay = this._RECONNECT_DELAYS[Math.min(this._attempt, this._RECONNECT_DELAYS.length - 1)];
      this._attempt++;
      setTimeout(() => {
        if (this._running) this._connect(u);
      }, delay);
    };
    ws.onerror = () => {
      try { ws.close(); } catch {}
    };
  }

  stop() {
    this._running = false;
    if (this._ws) this._ws.close();
    this._ws = null;
  }
}
