// 平台页面的取数 hook: 加载中 / 失败 / 成功 三态 + 手动重试
//
// 为什么自带一个而不是引 react-query: 平台要拉的接口就五六类, 而这里需要的行为只有
// "重新按 scope 取一遍"。引数据库会让 bundle 和心智负担都翻倍(bundle 是烧进镜像的)。
//
// 注意 deps 由调用方显式给: loader 每次渲染都是新函数, 把它放进依赖会导致无限重取,
// 所以本 hook 刻意只认 deps(等价于 useEffect 的依赖数组语义)。
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 是否"链路层瞬时故障" —— 只有一种情况值得自动重来一次。
 *
 * 两个取数封装(platform/api.js、core/api/recording.js)口径一致: 响应体里有 error 字段就用它,
 * 否则退化成 `HTTP <status>`。所以"文案恰好等于 HTTP <status>"就意味着**响应体是空的或不是 JSON**,
 * 即这一层根本没人判定过业务 —— 现网抓到过的正是这种: 代理与上游之间一条被流式响应(SSE)用过的
 * 池化连接错位, 下一个无辜请求收到零 body 的 400(见 infra/livekit/plain-frontend.cjs 的 NO_REUSE)。
 * 它的特征是"一次性的、重试就好"，而界面上一片红的「问答记录加载失败：HTTP 400」就是这么来的。
 *
 * 反过来, 服务端明确写了 error 文案的(缺参数、无权限)是确定性判定, 重试必然得到同一个答案;
 * 401/403 是身份问题, 再发一次也不会自己好起来。两者都不重试。
 */
function isTransientLinkError(e) {
  const st = Number(e?.status);
  if (!st || st === 401 || st === 403) return false;
  return e?.message === `HTTP ${st}`;
}

/**
 * @param {() => Promise<any>} loader 取数函数(通常是 () => api.xxx({scope}))
 * @param {any[]} deps 重新取数的依赖(如 [scope])
 * @returns {{loading:boolean, error:string, data:any, reload:() => void}}
 */
export function useResource(loader, deps = []) {
  const [state, setState] = useState({ loading: true, error: "", data: null });
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader; // 总指向最新闭包, 但不作为依赖参与判定

  useEffect(() => {
    const my = ++seq.current;
    let alive = true;
    // 保留上一次的 data 只翻 loading: 切范围时整页闪成空态比"旧数据 + 转圈"更难读
    setState((s) => ({ ...s, loading: true, error: "" }));
    const once = () => Promise.resolve().then(() => loaderRef.current());
    // 成功与"重试后成功/失败"共用这一段: 每一处都重新核对 my/alive, 慢回来的那次要能盖住。
    // retried 是**硬上界** —— 链路错位一次即愈, 若第二次还是同样的空体错误, 那就不是瞬时故障,
    // 再往下只会变成对着后端的无限自旋。
    const settle = (p, retried = false) =>
      p
        .then((data) => {
          if (alive && my === seq.current) setState({ loading: false, error: "", data });
        })
        .catch(async (e) => {
          if (alive && my === seq.current && !retried && isTransientLinkError(e)) {
            await new Promise((r) => setTimeout(r, 400));
            if (!alive || my !== seq.current) return;
            console.warn(`[useResource] 链路瞬时故障(${e.message})，自动重试一次`);
            return settle(once(), true);
          }
          // 只有最新一次请求的失败才落到 UI 上, 否则慢请求会把已成功的结果盖成错误
          if (alive && my === seq.current) setState({ loading: false, error: e?.message || "加载失败", data: null });
        });
    settle(once());
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

export default useResource;
