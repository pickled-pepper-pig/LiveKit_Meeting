// 按需获取录音的 presigned 试听/下载链接
//
// 列表接口不返回 downloadUrl(避免每次轮询/打开历史页都随条数线性做 S3 签名),
// 每条录音"真正要播"时才单独 GET /api/recordings/:id/url 签一条(TTL 3600s):
//   - 用 IntersectionObserver 等行进入可视区(提前 200px)才取, 长列表只签看得见的几条;
//   - 只取一次(url 存本行 state, 轮询刷新列表不影响已取到的行);
//   - 播放失败(签名过期)时 reload() 重取一条新的。
import { useCallback, useEffect, useRef, useState } from "react";
import { getRecordingUrl } from "../core/api/recording.js";

export default function useSignedAudioUrl({ id, playable }) {
  const ref = useRef(null); // 挂到所在行元素上, 进可视区再取链接
  const [url, setUrl] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const requestedRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await getRecordingUrl(id);
      setUrl(d.url);
      setError(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [id]);

  // audio 元素加载失败(多为签名过期): 不自动重取以免循环, 标记错误让 UI 出「重新获取」
  const markFailed = useCallback(() => {
    setError("音频加载失败（链接可能已过期）");
  }, []);

  useEffect(() => {
    if (!playable || requestedRef.current) return undefined;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      requestedRef.current = true;
      load();
      return undefined;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((en) => en.isIntersecting)) {
          requestedRef.current = true;
          io.disconnect();
          load();
        }
      },
      { rootMargin: "200px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [playable, load]);

  return { ref, url, error, loading, reload: load, markFailed };
}
