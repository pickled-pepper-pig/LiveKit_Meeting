// 平台页面的取数 hook: 加载中 / 失败 / 成功 三态 + 手动重试
//
// 为什么自带一个而不是引 react-query: 平台要拉的接口就五六类, 而这里需要的行为只有
// "重新按 scope 取一遍"。引数据库会让 bundle 和心智负担都翻倍(bundle 是烧进镜像的)。
//
// 注意 deps 由调用方显式给: loader 每次渲染都是新函数, 把它放进依赖会导致无限重取,
// 所以本 hook 刻意只认 deps(等价于 useEffect 的依赖数组语义)。
import { useCallback, useEffect, useRef, useState } from "react";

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
    Promise.resolve()
      .then(() => loaderRef.current())
      .then((data) => {
        if (alive && my === seq.current) setState({ loading: false, error: "", data });
      })
      .catch((e) => {
        // 只有最新一次请求的失败才落到 UI 上, 否则慢请求会把已成功的结果盖成错误
        if (alive && my === seq.current) setState({ loading: false, error: e?.message || "加载失败", data: null });
      });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

export default useResource;
