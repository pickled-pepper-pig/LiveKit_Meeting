// 前端版本检测: 发版后让旧页面在无感的安全时机加载新代码
//
// 为什么需要: 特权接口改为验签 join token 后, 跑旧 bundle 的标签页(没有 authedFetch,
// 不带 Authorization)调 /api/moderate、/api/recording/* 等会拿到 401。而这些接口本身
// 不能再放宽 —— 唯一的解是让旧页面换新代码。
//
// 版本源不改服务端: plain-frontend 已经是 index.html `no-cache` + assets `immutable`
// (见 infra/livekit/plain-frontend.cjs), 所以入口产物的 hash 名一变就等于发版。
// 当前页面的入口 script src 是基准, 拉到新的 index.html 里 hash 不同即为有新版。
//
// 注意: 决定"要不要刷新"的代码必须已经跑在页面里 —— 本模块只能让**从现在起**的发版
// 变得无感, 对上线瞬间已经在会中的旧标签页(里面没有这段代码)无能为力。
const POLL_MS = 3 * 60 * 1000;
const RETRY_MS = 60 * 1000; // 拉取失败后的快速重试

/** 从 index.html 文本里取入口产物名(如 assets/index-3f9a1c.js) */
export function entryAssetOf(html) {
  const m = /<script[^>]+src=["']?([^"'>]*?index-[A-Za-z0-9_-]+\.js)/.exec(String(html));
  return m ? m[1] : "";
}

/** 本页面自己的入口产物名(由当前已加载的 index.html 决定) */
export function currentEntryAsset() {
  if (typeof document === "undefined") return "";
  const s = document.querySelector('script[src*="index-"]');
  return s ? s.getAttribute("src") : "";
}

/**
 * 开始轮询。发现新版本回调一次并自动停止(已经提醒过就不必再刷)。
 * @param {(asset: string) => void} onUpdate
 * @returns {() => void} 停止轮询
 */
export function startUpdateCheck(onUpdate) {
  const baseline = currentEntryAsset();
  let stopped = false;
  let timer = null;

  async function tick() {
    if (stopped) return;
    try {
      // no-store 双保险: 服务端已对 index.html 发 no-cache, 这里再防一层启发式缓存
      const res = await fetch(`index.html?_v=${Date.now()}`, { cache: "no-store" });
      const asset = entryAssetOf(await res.text());
      // 基线取不到(异常部署/直接打开 dist 文件)时不做判断, 宁可不刷新
      if (!stopped && baseline && asset && asset !== baseline) {
        stopped = true;
        onUpdate(asset);
        return;
      }
    } catch {
      /* 网络抖动/隧道断开: 静默重试, 刷新失败不该影响会议 */
    }
    if (!stopped) timer = setTimeout(tick, POLL_MS);
  }

  // 回到前台时立刻查一次: 用户合盖几小时再打开, 不必等满一个轮询周期
  const onVisible = () => {
    if (document.visibilityState === "visible" && !stopped) {
      clearTimeout(timer);
      tick();
    }
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);

  timer = setTimeout(tick, RETRY_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  };
}
