// 回归脚本共享: 直连内部服务(audio-gateway:18882 / egress-ctl:18889)时自动带上内部 token。
//
// 背景: Phase 5-A 起, 这两个端口的接口除 /health(/webhook) 外必须带
//       header `x-internal-token`。生产链路里 token 由 token-service / plain-frontend
//       注入, 浏览器不持有; 而回归脚本是"扮演内部调用方", 故需要自带。
//
// 用法(测试文件顶部一行):
//   import "../../tests/lib/internal-auth.mjs";        // 副作用: patch 全局 fetch
// 或需要显式控制时:
//   import { authHeaders, markInternalPort } from "../../tests/lib/internal-auth.mjs";
//
// token 来源: 优先 process.env.INTERNAL_TOKEN, 否则读仓库根 .env(与各服务一致)。
// 未配置时本模块完全透明(header 为空、不 patch), 保证不配 token 的开发者照常跑测试。
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根 livekit_meeting/ */
export const REPO_ROOT = path.resolve(HERE, "..", "..");

if (!process.env.INTERNAL_TOKEN) {
  const f = path.join(REPO_ROOT, ".env");
  if (existsSync(f)) {
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  }
}

export const INTERNAL_TOKEN = (process.env.INTERNAL_TOKEN ?? "").trim();
export const AUTH_HEADER = "x-internal-token";
export const AUTH_QUERY = "internal_token";

/**
 * 需要带 token 的端口: 两个内部服务 + token-service。
 *
 * 18890 也在列是因为它的 /api/token 自入会收紧起带准入判定, 而回归脚本扮演的正是
 * "既无门户 Cookie、也无邀请凭证"的那类调用方(随机房名 + 自报 identity)。让它们带上
 * 内部令牌走旁路, 才能继续测这条链路**本身**的行为(令牌授予、主持人仲裁), 而不是每份
 * 用例都得先造一套档案与门户会话。
 * ⚠ 代价: INTERNAL_TOKEN 未配置时本模块完全透明(不注入 header), 而准入旁路是 fail-closed
 * 的 —— 于是那批脚本会统一收到 403。看到 403 先查仓库根 .env 有没有 INTERNAL_TOKEN,
 * 不要去怀疑权限判定写错了。
 */
const internalPorts = new Set(["18882", "18889", "18890"]);
export function markInternalPort(port) {
  internalPorts.add(String(port));
}

/** 供手工 fetch 使用的 header(未配置 token 时返回空对象) */
export function authHeaders(extra = {}) {
  return INTERNAL_TOKEN ? { [AUTH_HEADER]: INTERNAL_TOKEN, ...extra } : { ...extra };
}

/** 供 WS 握手使用的 query 片段(未配置 token 时返回空串) */
export function authQuery(sep = "?") {
  return INTERNAL_TOKEN ? `${sep}${AUTH_QUERY}=${encodeURIComponent(INTERNAL_TOKEN)}` : "";
}

/** 给 URL 补上内部 token(WS 握手无法自定义 header, 只能用 query) */
export function withAuth(url) {
  if (!INTERNAL_TOKEN) return url;
  return url + authQuery(url.includes("?") ? "&" : "?");
}

function isInternal(url) {
  try {
    const u = new URL(url);
    return (u.hostname === "localhost" || u.hostname === "127.0.0.1") && internalPorts.has(u.port);
  } catch {
    return false;
  }
}

/**
 * 给 Node `ws` 的 WebSocket 打补丁: 握手时自动加 x-internal-token 请求头。
 * 用 header 而非 query, 是因为调用点常写成 `${GATEWAY}?subscribe=1`,
 * 提前把 token 拼进基础 URL 会产生 `?token=..?subscribe=1` 这样的坏 URL。
 * 用法: `const WebSocket = patchWebSocket(RawWebSocket)`。
 * (仅适用 Node ws; 浏览器 WebSocket 不支持自定义握手头, 那条链路靠代理注入。)
 */
export function patchWebSocket(WsClass) {
  if (!INTERNAL_TOKEN || !WsClass) return WsClass;
  class AuthWebSocket extends WsClass {
    constructor(url, a, b, ...rest) {
      // ws 支持 (url, options) 与 (url, protocols, options) 两种签名
      const isProtocols = typeof a === "string" || Array.isArray(a);
      const protocols = isProtocols ? a : undefined;
      const opts = isProtocols ? (b ?? {}) : (a ?? {});
      const headers = { ...(opts.headers ?? {}), [AUTH_HEADER]: INTERNAL_TOKEN };
      const merged = { ...opts, headers };
      super(url, ...(isProtocols ? [protocols, merged] : [merged]), ...rest);
    }
  }
  return AuthWebSocket;
}

/**
 * 一行接入: patch 全局 fetch(内部端口自动带 token) + 可选 patch WS 类。
 *   const WebSocket = useInternalAuth(RawWebSocket);
 */
export function useInternalAuth(WsClass) {
  globalThis.fetch = authFetch;
  return patchWebSocket(WsClass);
}

const rawFetch = globalThis.fetch;
/** 对内部端口自动注入 x-internal-token; 其余请求原样透传 */
export function authFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input?.url ?? "";
  if (!INTERNAL_TOKEN || !isInternal(url)) return rawFetch(input, init);
  const h = new Headers(init.headers ?? (typeof input !== "string" ? input.headers : undefined));
  if (!h.has(AUTH_HEADER)) h.set(AUTH_HEADER, INTERNAL_TOKEN);
  return rawFetch(input, { ...init, headers: h });
}

// 副作用导入即生效(测试文件只需 import 本模块, 无需改每一个 fetch 调用点)
globalThis.fetch = authFetch;
