// livikit_meeting Phase 0 - Transcript 订阅
// 订阅 audio-gateway 的 transcript 事件(链路A/B通用), 驱动前端字幕面板。
export class TranscriptClient {
  constructor(onEvent, onStatus) {
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this._ws = null;
    this._running = false;
    this.received = 0;
  }

  static wsUrlFromLocation() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/ws/audio?subscribe=1`;
  }

  start(url) {
    if (this._running) return;
    this._running = true;
    this._connect(url || TranscriptClient.wsUrlFromLocation());
  }

  _connect(u) {
    const ws = new WebSocket(u);
    this._ws = ws;
    ws.onopen = () => this.onStatus?.("connected", this.received);
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === "transcript") {
          this.received++;
          this.onEvent(msg);
          this.onStatus?.("connected", this.received);
        }
      } catch {}
    };
    // 订阅断开后自动重连(服务重启/网络抖动都可能掐断连接, 否则字幕面板永久停摆)
    ws.onclose = () => {
      this._ws = null;
      this.onStatus?.("reconnecting", this.received);
      if (!this._running) return;
      setTimeout(() => {
        if (this._running) this._connect(u);
      }, 2000);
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
