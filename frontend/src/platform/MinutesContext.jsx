// 平台级共享状态: 字典(集团组织/会议类别) + 当前用户 + 数据范围
//
// 为什么要有这个 provider: 集团组织/类别字典和"我现在看哪家组织的数据"这件事被侧栏、
// 页头切换器、工作台两张分布图、管理库筛选器共用。各页自己 fetch 会出现两个后果 ——
// 一是进一次平台打 4~6 次重复请求, 二是各页对"当前范围"的理解可能不一致(切换器显示
// 全集团、列表却按某家组织过滤, 这类错位极难在验收时发现)。
//
// 数据范围(scope)是**服务端过滤参数**并按 localStorage 持久化, 与问答的 speaker
// 同一套口径思路: 前端只负责带上它, 不参与"这篇纪要算不算这个范围"的判断。
//
// 「我是谁 / 是不是管理员」同理必须来自服务端(GET /api/platform/me): isAdmin 由
// ADMIN_IDENTITIES + 验签身份推导, 前端一旦自己判"名字在不在名单里", 就等于在权限
// 链路上长出第二套口径 —— 而这套口径的输入(浏览器里的字符串)是任何人都能改的。
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { listCompanies, listCategories, expireDictCache, getMe } from "./api.js";
import { portalDisplayName, PORTAL_IDENTITY_EVENT, usePortalIdentity } from "../core/portalIdentity.js";

export const SCOPE_ALL = "all";
const SCOPE_KEY = "lm_scope";
const IDENTITY_KEY = "lm_identity";
const ANONYMOUS = "匿名";

const Ctx = createContext(null);

/**
 * 服务端身份的兜底形状。刻意 fail-closed: /me 拉不到时按"无身份 + 普通成员"处理,
 * 绝不因为"接口没返回 isAdmin"就默认管理员 —— 那会让侧栏把「集团概览」(全库口径)
 * 亮给一个身份没确认的人。宁可少给一个入口(他找管理员即可), 不能多给一层数据。
 */
const NO_ME = { identity: "", isAdmin: false, role: "member", portal: null };

/** 当前用户: 门户兑换到的身份 → 上次入会用的名字 → 匿名(与原型的硬编码 ME 告别) */
function readMe() {
  const fromPortal = portalDisplayName();
  if (fromPortal) return fromPortal;
  try {
    return localStorage.getItem(IDENTITY_KEY) || ANONYMOUS;
  } catch {
    return ANONYMOUS;
  }
}

function readScope() {
  try {
    return localStorage.getItem(SCOPE_KEY) || SCOPE_ALL;
  } catch {
    return SCOPE_ALL;
  }
}

export function MinutesProvider({ children }) {
  // 顺手把 URL 上可能残留的门户票消费掉(兑换完即从地址栏抹掉): 兼容层只在根路径
  // 改写地址, 门户若哪天直接链到 /library?ticket=…, 没有人接就会把票一直留在地址栏里
  // —— 票自 2026-10-01 起是 12h 可复用的, 出现在截图/浏览器历史/复制的链接里就不再是
  // "60 秒后自动作废"的小事。兑换成功会广播事件, 下面的监听据此把 me 从"匿名"刷成真名。
  // 与 /join、/meeting 里的调用不冲突(模块级闸门只兑一次)。
  usePortalIdentity();

  const [companies, setCompanies] = useState([]);
  const [categories, setCategories] = useState([]);
  const [dictLoading, setDictLoading] = useState(true);
  const [dictError, setDictError] = useState("");
  // 本地能猜到的身份(门户快照 / 上次入会名字) —— 只作服务端身份缺席时的展示兜底
  const [localMe, setLocalMe] = useState(readMe);
  // 服务端算好的"我是谁": identity 为空串就是真·匿名(无门户 Cookie、无入会令牌)
  const [meInfo, setMeInfo] = useState(NO_ME);
  const [meLoading, setMeLoading] = useState(true);
  const [meError, setMeError] = useState("");
  const [scope, setScopeState] = useState(readScope);

  const loadDict = useCallback(async () => {
    setDictLoading(true);
    setDictError("");
    try {
      const [cs, ks] = await Promise.all([listCompanies(), listCategories()]);
      setCompanies(cs);
      setCategories(ks);
    } catch (e) {
      // 字典拉不到不该把整页打死: 页面仍能渲染数据, 只是集团组织/类别标签退化成裸 key
      setDictError(e.message || "字典加载失败");
    } finally {
      setDictLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDict();
  }, [loadDict]);

  const loadMe = useCallback(async () => {
    setMeLoading(true);
    setMeError("");
    try {
      const d = await getMe();
      setMeInfo({
        identity: String(d?.identity ?? ""),
        // 只认字面量 true: 后端若因序列化/降级把 isAdmin 漏掉或给成 "true" 字符串,
        // 结果都是"不是管理员"(fail-closed), 而不是意外放开「集团概览」。
        isAdmin: d?.isAdmin === true,
        role: d?.role === "admin" ? "admin" : "member",
        portal: d?.portal ?? null,
      });
    } catch (e) {
      // 失败时**保留上一次的 meInfo**: /me 是在门户兑换成功后会被再拉一次, 那一刻网络抖
      // 一下就把已确认的管理员身份抹成 member, 症状是"我的菜单自己少了", 更难排查。
      // 首次就失败则停留在 NO_ME(fail-closed)。
      setMeError(e.message || "身份获取失败");
    } finally {
      setMeLoading(false);
    }
  }, []);

  useEffect(() => {
    loadMe();
  }, [loadMe]);

  // 门户票是在 /join 上异步兑换的, 平台可能在兑换完成之后才挂载 → 收事件补一次。
  // 这里必须连 /api/platform/me 一起重取: 兑换前服务端根本不认识这个人(isAdmin 恒 false),
  // 兑换后才有身份可匹配管理员名单 —— 只刷本地展示名会让侧栏显隐停在旧结论上。
  useEffect(() => {
    const onId = () => {
      setLocalMe(readMe());
      loadMe();
    };
    window.addEventListener(PORTAL_IDENTITY_EVENT, onId);
    return () => window.removeEventListener(PORTAL_IDENTITY_EVENT, onId);
  }, [loadMe]);

  const setScope = useCallback((key) => {
    const next = key || SCOPE_ALL;
    setScopeState(next);
    try {
      localStorage.setItem(SCOPE_KEY, next);
    } catch {
      /* 隐私模式: 本次会话内仍然生效, 只是不跨刷新 */
    }
  }, []);

  // 存过的集团组织 key 可能已被后端下线(字典里没有): 不清掉就会一直拿一个查不到数据的范围
  useEffect(() => {
    if (dictLoading || !companies.length) return;
    if (scope !== SCOPE_ALL && !companies.some((c) => c.key === scope)) setScope(SCOPE_ALL);
  }, [dictLoading, companies, scope, setScope]);

  const value = useMemo(() => {
    const companyMap = new Map(companies.map((c) => [c.key, c]));
    const categoryMap = new Map(categories.map((c) => [c.key, c]));
    // 字典未就位时不能让标签渲染成 undefined: 名字退回 key、颜色退回中性灰, 页面照样可读
    const fallback = { key: "", name: "", color: "#8d97a8", bg: "#f1f3f7" };
    const companyOf = (key) => companyMap.get(key) || { ...fallback, key, name: key || "未归属" };
    const categoryOf = (key) => categoryMap.get(key) || { ...fallback, key, name: key || "未分类" };
    const current = scope === SCOPE_ALL ? { key: SCOPE_ALL, name: "全集团", color: "#1650e6", bg: "#edf2ff" } : companyOf(scope);
    return {
      // 给人看的名字: 优先服务端验签身份, 退回门户/上次入会名字, 最后才是"匿名"。
      // 服务端身份要排在最前: 自报的 localStorage 值想写什么写什么, 拿它当"我是谁"
      // 去解释权限结果会出现"界面说我是张三、服务端按匿名裁决"的对不上。
      me: meInfo.identity || localMe,
      identity: meInfo.identity,
      isAdmin: meInfo.isAdmin,
      role: meInfo.role,
      portal: meInfo.portal,
      meLoading,
      meError,
      reloadMe: loadMe,
      scope,
      setScope,
      isAllScope: scope === SCOPE_ALL,
      scopeName: current.name,
      scopeColor: current.color,
      scopeBg: current.bg,
      companies,
      categories,
      companyOf,
      categoryOf,
      dictLoading,
      dictError,
      // 管理员改了字典配置后让页面能强制重取(expireDictCache 清的是 api.js 的进程内缓存)
      reloadDict: () => {
        expireDictCache();
        loadDict();
      },
    };
  }, [
    meInfo, localMe, meLoading, meError, loadMe,
    scope, setScope, companies, categories, dictLoading, dictError, loadDict,
  ]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** 平台页面取共享状态; 在 PlatformShell 之外调用会拿到 null(比如 /meeting 就不在) */
export function useMinutes() {
  return useContext(Ctx);
}
