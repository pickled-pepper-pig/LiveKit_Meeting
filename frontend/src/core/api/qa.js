// 会议问答客户端(经 token-service /api/qa 代理 LLM)
//
// 会中面板(MeetingRoom)与纪要详情页(MinuteDetailPage)共用: 两处此前各自维护一份
// OpenAI SSE 解析(约 60 行逐字节相同的代码), 而 coverage 扩展字段的语义刚经历过
// 变更 —— 双份解析意味着每次协议改动都要记得改两处。
//
// 上下文组装完全在服务端(gateway /qa-context: 滚动摘要 + 最近原文 + 分块压缩),
// 这里只发问题本身, 从不上传转写(见 docs §11 4.4)。
//
// 平台侧的「AI 跨纪要检索」(/api/platform/qa)是另一条业务线, 但流式协议与这里
// 逐字节相同, 故它 import postQaStream 复用解析, 而不是另抄一份(见 platform/api.js)。
import { authedFetch } from "./joinToken.js";

/**
 * 向指定路径 POST 一个流式请求并消费应答。
 *
 * 之所以把"发请求 + 解析 SSE"抽出来: 会中/历史问答(/api/qa)与平台跨纪要问答
 * (/api/platform/qa)走的是同一套 OpenAI 风格 SSE 协议。此前平台那边准备另写一份
 * 解析, 就会重演本文件头部记的那次教训 —— 协议一改要记得改两处。
 *
 * @param {string} path 同源相对路径(经 authedFetch 附 Authorization)
 * @param {object} req 请求体(会自动补 stream:true)
 * @param {(delta:string)=>void} [handlers.onDelta]
 * @param {(extra:object)=>void} [handlers.onCoverage] 收尾 chunk 的扩展字段
 */
export async function postQaStream(path, req, { onDelta, onCoverage } = {}) {
  const res = await authedFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // 必须走 authedFetch: 服务端把 qa.ask 记进审计时, 操作者身份只从
    // Authorization: Bearer <join token> 验签取得, 裸 fetch 会让 Actor 恒为 NULL。
    // 而问答是"把整场会议内容送出系统边界"的动作, 审计唯一要回答的就是谁干的。
    body: JSON.stringify({ ...req, stream: true }),
  });
  const ctype = res.headers?.get?.("content-type") || "";

  // 非流式/错误路径(stream:false 的 chat.completion JSON, 或 HTTP 错误对象): 一次性整段
  if (!res.ok || !ctype.includes("text/event-stream") || !res.body) {
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      return {
        text: data?.choices?.[0]?.message?.content ?? data?.answer ?? "",
        coverage: data?.coverage ?? null,
        errored: false,
      };
    }
    const err = data?.error;
    const msg = typeof err === "string" ? err : (err?.message ?? `请求失败(HTTP ${res.status})`);
    return { text: msg, coverage: null, errored: true };
  }

  // ---- 流式: 标准 OpenAI SSE(chat.completion.chunk + [DONE]) ----
  // 内容增量在 choices[0].delta.content; 收尾 chunk 的 finish_reason:"stop",
  // coverage 扩展字段挂在同层; 流开始后服务端出错发 { error } 事件。
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let answer = "";
  let coverage = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of raw.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let ev;
        try { ev = JSON.parse(data); } catch { continue; }
        if (ev?.error) throw new Error(ev.error.message || "流式应答失败");
        const delta = ev?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta) {
          answer += delta;
          onDelta?.(delta);
        }
        if (ev?.coverage) {
          coverage = ev.coverage;
          onCoverage?.(coverage);
        }
      }
    }
  }
  return { text: answer, coverage, errored: false };
}

/**
 * 提一个问题并消费流式应答。
 *
 * @param {object} req { meetingId? | room?, question, speaker?, persist? } —— 场次
 *   二者至少给一个; 有权威场次 id 时优先 meetingId(同名房间复用时按 room 可能命中错误的场次)。
 *   persist=false 时服务端只答不落 MeetingQa(历史抽屉的会话态提问, 关抽屉即弃);
 *   不传默认落库, 会中问答不要传这个字段。
 * @param {object} [handlers]
 * @param {(delta:string)=>void} [handlers.onDelta] 答案内容增量(仅流式路径)
 * @param {(coverage:object)=>void} [handlers.onCoverage] 覆盖范围扩展字段(收尾 chunk)
 * @returns {Promise<{text:string, coverage:object|null, errored:boolean}>}
 *   errored=true 表示 text 是服务端错误文案(HTTP 非 2xx / 非流式错误体), 不是答案;
 *   传输层异常与流内 error 事件一律抛出, 由调用方展示"网络错误"。
 */
export function askQaStream(req, handlers) {
  return postQaStream("/api/qa", req, handlers);
}
