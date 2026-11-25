// 会议纪要管理平台 —— 全部后端调用集中在这一处
//
// 口径与 core/api/recording.js 一致: 前端只与**同源**的 token-service 通信(/api/* 由
// vite dev proxy 与 plain-frontend 两处统一转发到 18890, 见 infra/livekit/plain-frontend.cjs),
// 由它再转发到 gateway / egress-ctl。平台侧新接口统一挂在 /api/platform/* 下 —— 必须落在
// backend/token-service, 落到 audio-gateway 前端是够不着的(它只对 /ws/audio、/health 可达)。
// 好处是运维在反代与审计里能一眼区分"开会流量"和"平台流量"。
//
// 为什么不复用 recording.js 里的 req(): 它是模块私有的(未导出), 且超时/错误文案是
// 按录制接口调的。两处真正共用的是 authedFetch —— 平台页面通常没有 join token(不在会中),
// 那时它等价于裸 fetch, 一旦从"发起会议"跳进平台就自动带上令牌, 服务端据此认出操作者。
import { authedFetch } from "../core/api/joinToken.js";
import { postQaStream } from "../core/api/qa.js";

const BASE = "/api/platform";

async function req(path, { method = "GET", body, timeout = 20000 } = {}) {
  const r = await authedFetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data?.error || data?.message || `HTTP ${r.status}`);
    err.status = r.status;
    // 结构化载荷: 有些拒绝不只是"一句话", 还带着调用方要用上的字段(如 409 已散场时的
    // endedAt)。只透出 status + message 的话, 调用方要么去 parse 文案、要么放弃区分。
    err.payload = data;
    throw err;
  }
  return data;
}

/** 只拼非空参数: 后端把"缺参数"和"参数为空串"当作不同语义(未筛选 vs 清空筛选) */
function qs(params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

// ---------------- 字典(集团组织 / 会议类别) ----------------
//
// 刻意做一层内存缓存: 侧栏的范围切换器、工作台的两张分布图、管理库的筛选器都要用
// 同一份字典, 各页各拉一次会让"进平台"变成 4~6 次重复请求。字典改动频率是"季度级",
// 所以进程内缓存 + 手动失效(expireDictCache)足够, 不引入 TTL 定时器那种看不见的失效。
let dictCache = null; // { companies, categories }
const DICT_TTL_MS = 10 * 60 * 1000; // 长会话(门户里开着不关)也不至于永远拿旧字典
let dictAt = 0;

/**
 * 清掉字典缓存(管理员改了集团组织/类别配置、或字典拉取失败后重试时调用)。
 * 参数保留是为了调用方语义清晰("我想让组织字典重新生效"), 但失效粒度是整份 ——
 * 两个字典接口总是一起 Promise.all 拉、且都很轻, 拆成两半缓存只会多一份不一致状态。
 */
export function expireDictCache(_key) {
  dictCache = null;
  dictAt = 0;
}

async function ensureDict() {
  if (dictCache && Date.now() - dictAt < DICT_TTL_MS) return dictCache;
  const [companies, categories] = await Promise.all([
    req(`${BASE}/companies`).then((d) => d.companies ?? []),
    req(`${BASE}/categories`).then((d) => d.categories ?? []),
  ]);
  dictCache = { companies, categories };
  dictAt = Date.now();
  return dictCache;
}

/** 集团组织分区字典 @returns {Promise<Array<{key,name,color,bg,desc}>>} */
export async function listCompanies() {
  return (await ensureDict()).companies;
}

/** 会议类别字典 @returns {Promise<Array<{key,name,color,bg}>>} */
export async function listCategories() {
  return (await ensureDict()).categories;
}

// ---------------- 工作台 / 概览统计 ----------------

/**
 * 工作台/概览的聚合统计。字段名即前端契约(见 DashboardPage 的用点), 缺字段会渲染成
 * 0 或空图 —— 所以后端**不要**省略值为 0 的字段, 也不要改名。
 *
 * @param {{scope?: string}} [query] scope: 'all' | 集团组织 key —— 与列表接口同一口径,
 *   由各页卡头内嵌的「数据范围」切换器带下来(原型只在概览/管理库/AI 检索三页放它);
 *   缺省等价 'all'。
 * @returns {Promise<{
 *   mine: { hostTotal:number, hostWeek:number, attendedWeek:number, attendedTotal:number,
 *           visibleTotal:number, visibleFull:number },
 *   requests: { minePending:number, mineTotal:number, pendingApproval:number },
 *   grantStats: { pending:number, approved:number, rejected:number, total:number },
 *   byCompany: Array<{key:string,name:string,color:string,count:number}>,
 *   byCategory: Array<{key:string,name:string,color:string,count:number}>,
 *   trend: Array<{month:string,count:number}>
 * }>
 *   mine.*  全部按"我"(当前身份)口径; byCompany/byCategory/trend 按当前 scope 的全库口径,
 *   两者刻意不混算 —— 工作台上下两段讲的是两件事。
 *   attendedTotal  参会名单内的篇数(原型 vrow「参会名单内 → 全文」的数)
 *   mineTotal      我发起的查阅申请总数(含已处理)。管理库原先那枚「我申请的 N」chip 用它,
 *                  现已撤掉(申请归 查阅授权 页), 字段留着给以后要数申请的入口用。
 *   grantStats     查阅申请的**全库**状态计数(集团概览「查阅授权」卡), 不随身份收敛 ——
 *                  gateway 的 /access-request-stats 不带 viewer 谓词, 只回四个数字。
 */
export function getPlatformStats(query = {}) {
  return req(`${BASE}/stats${qs({ scope: query.scope })}`);
}

// ---------------- 纪要 ----------------

/**
 * 纪要列表(服务端筛选 + 分页 + 逐行权限)。
 *
 * 权限一律以返回的 vis/contentMasked 为准: 后端已经算好"你能不能读正文", 前端只照渲染。
 * 前端再推一遍规则就会出现两套口径(历史会议页已经在这个坑里返工过一次)。
 *
 * @param {{page?:number,pageSize?:number,scope?:string,company?:string,cat?:string,q?:string,
 *   role?: 'host'|'attend'|'mine'|'', vis?: 'full'|'meta', from?: string, to?: string, sort?: string,
 *   code?: string, meetingId?: number}} [query]
 *   role: 'host'=我主持的, 'attend'=我参与的(名单内且非主持, 卡头那一档), 'mine'=名单内(主持或列席,
 *   即 /stats 里 attendedTotal 的口径, 列表页不再摆这一档); 后端的"我"取自验签身份, 不由前端自报。
 * @returns {Promise<{total:number,page:number,pageSize:number,rows:Array}>}
 *   rows 每行的字段名(工作台已在用, 改动需同步 DashboardPage):
 *     code            纪要编号(路由 /minutes/:code 用它)
 *     title           标题
 *     startedAt       会议开始时间(ISO 或 'YYYY-MM-DD HH:mm', 前端只截到天)
 *     durationMin     会议时长(分钟)
 *     companyKey      归属集团组织(对应 listCompanies 的 key)
 *     categoryKey     会议类别(对应 listCategories 的 key)
 *     hostName        主持人
 *     attendeeCount   出席人数
 *     attendees       [{name, role:'host'|'attendee'}] —— 管理库「出席人员」列要显示头像与
 *                   悬停名单。meta 行不给(null): 出席名单同样是目录之外的信息。
 *     myRole          'host' | 'attendee' | ''(我与会的关系, 服务端算)
 *     isHost          这行是我主持的(服务端 personMatch 双路判定; 管理库据此画删除按钮)
 *     transcriptCount 转写句数
 *     audioSec        录音在会议墙钟内的**净覆盖**时长(秒; 并行段去重、墙钟截断), 无则为 0
 *     recCount        录音段数(会中反复开关「语音转文字」会留下多段), 无录音给 0。
 *                   与 audioSec 同一条归属谓词(见后端 minuteRecordingScopeSql), 段数**只能**
 *                   问这个字段 —— 用比值反推在多次开关时必然推出错的结论(见 AudioCell)。
 *                   注意 audioSec=0 并不蕴含 recCount=0: 尾巴段整体落在会议墙钟之外时
 *                   净覆盖为 0 而资产仍在, 此时前端用 recSumSec 兜底展示时长。
 *     recSumSec       名下 completed 录音的资产总时长(秒, 各段直加不求交墙钟); 只在
 *                   audioSec=0 而确有录音时作为「音频资产」格的降级主数字,
 *                   保证该列整列单位统一为时长而不是换写成"几段"。
 *     qaCount         该场问答条数
 *     summary         AI 摘要(vis=meta 时前端不渲染)
 *     keywords        string[](vis=meta 时前端不渲染)
 *     vis             'full' | 'meta'
 *     contentMasked   正文/录音是否上锁
 */
export function listMinutes(query = {}) {
  return req(
    `${BASE}/minutes${qs({
      page: query.page,
      pageSize: query.pageSize,
      scope: query.scope,
      company: query.company,
      cat: query.cat,
      q: query.q,
      role: query.role,
      vis: query.vis,
      from: query.from,
      to: query.to,
      sort: query.sort,
      code: query.code,
      meetingId: query.meetingId,
    })}`,
  );
}

/** 单篇纪要详情 @returns {Promise<{minute:object, vis:string, contentMasked:boolean, canEditContent:boolean}>}
 *  canEditContent: 行内「修改」入口的开关, 服务端按与 PUT 写侧同源的准入算好下发(只读授权=false)。 */
export const getMinute = (code) => req(`${BASE}/minutes/${encodeURIComponent(code)}`);

/** 人工修订纪要(标题/正文/类别/集团组织等)。正文改动只留一条修订提示, 不构成审批流。 */
export const updateMinute = (code, patch) =>
  req(`${BASE}/minutes/${encodeURIComponent(code)}`, { method: "PUT", body: patch });

/** 让 AI 按当前转写重出纪要(覆盖正文, 保留人工修订历史) */
export const regenerateMinute = (code) =>
  req(`${BASE}/minutes/${encodeURIComponent(code)}/regenerate`, { method: "POST", timeout: 60000 });

/**
 * 编辑出席名单(只增删)。准入比"修订正文"更窄: 只有超管与该场主持人(服务端算好
 * canEditAttendees 下发, 前端不重算)。
 *
 * @param {string|number} code 档案号
 * @param {{add?:Array<{name:string,employeeId:string,dept?:string,userId?:string}>,
 *          removeIds?:number[], restoreIds?:number[]}} patch
 *        **增量**而不是全量覆盖: 这张表没有版本列, 全量等于"后保存的人整片抹掉先保存的"
 *        且无人能察觉。removeIds/restoreIds 是门单行的主键 Id(不是姓名 —— 同名同事会被钉错人)。
 * @returns 更新后的 {attendees, attendeeCount, excludedAttendees, added, removed, restored, ...}
 *
 * 剔除是 Source='excluded' 而非物理删行: 被剔除的人下次自动合并入会名单时**不会被捞回来**,
 * 且能在「已剔除」里恢复。副作用是该人在这篇上的显式查阅授权同时被撤销。
 */
export const updateMinuteAttendees = (code, patch) =>
  req(`${BASE}/minutes/${encodeURIComponent(code)}/attendees`, { method: "POST", body: patch, timeout: 20000 });

/** 手工建库(导入外部会议平台的纪要) */
export const createMinute = (body) => req(`${BASE}/minutes`, { method: "POST", body });

/**
 * 「加入会议」输编号 → 服务端换出入会凭据 `{room, invite, expiresIn}`。
 *
 * 为什么不让前端直接读详情的 roomName: 房间名就是那间会议室的地址, 而列表/详情对
 * 无权限的人只该给目录(vis=meta)。此前前端"拿编号查详情→读 roomName→跳 /join"这条链,
 * 把每个能看到目录的人都变成了能走进会议室的人。改由服务端兑换后, 它顺手做了两件事:
 * 只有对该场 vis=full 的人才换得出票, 且换出的票自带邀请凭证(见 /api/token 的准入判定)。
 * 403 的 error 文案由服务端给(涉密与"查无此档"同形, 普通未授权才提示去要链接)。
 */
export const fetchJoinTicket = (code) =>
  req(`${BASE}/minutes/${encodeURIComponent(code)}/join-ticket`, { method: "POST", body: {} });

// ---------------- 查阅授权 ----------------

/**
 * @param {{status?: 'pending'|'approved'|'rejected'|'', scope?: string, mine?: boolean,
 *   page?: number, pageSize?: number}} [query]
 * @returns {Promise<{total:number,page:number,pageSize:number,rows:Array}>}
 *   rows: [{ id, code, minuteTitle, applicant, applicantCompany, reason, status,
 *            createdAt, decidedBy, decidedAt, canDecide }]
 */
export function listAccessRequests(query = {}) {
  return req(
    `${BASE}/access-requests${qs({
      status: query.status,
      scope: query.scope,
      mine: query.mine ? "1" : undefined,
      granted: query.granted ? "1" : undefined,
      page: query.page,
      pageSize: query.pageSize,
    })}`,
  );
}

/**
 * 发起查阅申请。body = { code, reason, level? } —— level: 'read'|'write' 只是**诉求**,
 * 实际给到什么权由审批人决定, 详情接口的 grantAccessLevel 才是生效级别。
 */
export const createAccessRequest = (body) =>
  req(`${BASE}/access-requests`, { method: "POST", body });

/** 审批一条申请: body = { decision: 'approved'|'rejected', comment?, level? }
 *  level 仅在 approved 时生效('read'|'write'), 是审批人最终给的级别。 */
export const decideAccessRequest = (id, body) =>
  req(`${BASE}/access-requests/${encodeURIComponent(id)}/decision`, { method: "POST", body });

/**
 * 撤回自己发起且仍在等待中的查阅申请(原型 `data-act="withdraw"`)。
 * 只能撤回自己的 pending 申请 —— 服务端按验签身份判定, 已经批过的不能撤
 * (批过就已留下授权记录, 撤销放行是 revokeAccessGrant 那一条路, 两件事不混)。
 */
export const withdrawAccessRequest = (id) =>
  req(`${BASE}/access-requests/${encodeURIComponent(id)}/withdraw`, { method: "POST" });

/**
 * 撤销已放行的查阅授权 body = { code, grantee }
 * 只有**发放人本人 / 该场主持人 / 超管**撤得动(与列表里的 revocableByMe 同源)。
 * 撤不动时服务端回 403 并带上原因, 不是"点了没反应"。
 */
export const revokeAccessGrant = (body) =>
  req(`${BASE}/access-grants/revoke`, { method: "POST", body });

/**
 * 直接发放查阅授权(不经申请单)。body = { code, grantees:[{name,employeeId}], accessLevel }
 *
 * 谁能发: 超管 / 该场主持人 / 该场出席名单内的人 —— 与「查阅申请」的审批权同一批人。
 * grantees 只认**工号**: 服务端按工号反查门户目录取真实显示名后落库, 前端传什么名字都不算数
 * (所以只能从组织架构控件里选人, 手打一个姓名是授不出去的)。
 * accessLevel: 'read' | 'write', 缺省按 'read' —— 漏传只会少给权利。
 */
export const grantMinuteAccess = (body) =>
  req(`${BASE}/access-grants`, { method: "POST", body });

/**
 * 这篇当前放行的查阅授权名单(纪要详情右栏「查阅授权」卡)。
 * @returns {Promise<{grants:Array<{grantee:string,accessLevel:'read'|'write',
 *   effective:boolean,expiresAt:string|null,grantedBy:string,createdAt:string,
 *   revocableByMe:boolean}>}>}
 *   revocableByMe = 「我能不能收回这一行」(发放人本人 / 该场主持人 / 超管), 由服务端算好
 *   下发 —— 别在前端拿 grantedBy 比自己的名字, 主持人那一侧是按工号判的。
 */
export const listAccessGrants = (code) =>
  req(`${BASE}/access-grants${qs({ code })}`);

// ---------------- AI 跨纪要检索 ----------------

/**
 * 检索召回集(服务端已按当前身份收敛可见性: 锁着的正文不会从摘要里泄漏出来)。
 * @returns {Promise<{hits:Array<{code,title,companyKey,categoryKey,startedAt,snippet,score}>}>}
 */
export function searchMinutes(query = {}) {
  return req(`${BASE}/search${qs({ q: query.q, scope: query.scope, cat: query.cat, limit: query.limit })}`);
}

/**
 * 跨纪要问答(流式)。解析逻辑复用 core/api/qa.js 的 postQaStream —— 协议同源, 不复用
 * 就会出现"改一处忘改另一处"的双份实现。
 * @param {{question:string, scope?:string, codes?:string[], speaker?:string}} body
 *   codes 非空时只针对指定几篇提问(检索页的"聚焦某篇")。
 *   scope 走 URL 而不是 body: 服务端读的是 `url.searchParams`(与 /minutes、/search
 *   共用一个 platformQs), 而 postQaStream 是固定 POST 且不带查询串。曾把 scope 留在
 *   body 里, 结果是"检索范围"这个开关对问答静默无效 —— 这里显式搬进 query, 并从
 *   body 摘掉, 免得留下一个看着像生效其实被忽略的字段。
 * @param {{onDelta?:(d:string)=>void, onCoverage?:(c:object)=>void}} [handlers]
 */
export function askPlatformQaStream(body, handlers) {
  const { scope, ...rest } = body ?? {};
  return postQaStream(`${BASE}/qa${qs({ scope })}`, rest, handlers);
}

/**
 * 我最近的问答留档(跨纪要, 只回当前验签身份本人提过的问题)。
 *
 * 工作台那张「我最近的问答留档」卡用它: 问答是**按场次**落在 MeetingQa 里的
 * (Actor = 提问人), 而这一句要的是"我这个人问过什么", 只能服务端按 Actor 聚合 ——
 * 前端手上有的是纪要列表, 拿不到逐场的问答, 硬凑就会变成"发 N 个请求只为拼 4 行"。
 *
 * @param {{limit?: number}} [query]
 * @returns {Promise<{items: Array<{question:string, answer:string, askedAt:string,
 *   refs: Array<{code:string|null, title:string|null, companyKey:string|null}>}>}>
 *   refs 是该条问答实际召回的纪要(跨纪要提问会命中多篇; 会中单场问答就一篇)。
 *   工作台的「引用 N 篇」与点击跳转都取 refs[0]。
 */
export function listMyQa(query = {}) {
  return req(`${BASE}/qa-history${qs({ limit: query.limit })}`);
}

// ---------------- 附件 ----------------

/** 某篇纪要的附件清单 @returns {Promise<{attachments:Array}>} */
export const listAttachments = (code) => req(`${BASE}/minutes/${encodeURIComponent(code)}/attachments`);

/** 纪要内容修订历史(「修改记录」页签): 背景/正文/关键词/附件的 from→to */
export const getMinuteRevisions = (code) => req(`${BASE}/minutes/${encodeURIComponent(code)}/revisions`);

/**
 * 删附件。`code` 必传: 附件归属只能按「档案号 → 清单」定位, 而那是 gateway 唯一的查询能力
 * (它没有 id→归属 的反查)。后端一度用进程内 Map 记这个映射, 于是"重启后按 id 删除必坏"——
 * 跨重启不可靠的进程内状态不该出现在鉴权链路上, 所以宁可让调用方多传一个参数。
 * 清单接口的每一行都自带 code, 调用处直接从行上取即可。
 */
export const deleteAttachment = (id, code) =>
  req(`${BASE}/attachments/${encodeURIComponent(id)}${qs({ code })}`, { method: "DELETE" });

/** 附件下载: 后端现签一个短时效的 MinIO 地址(同 deleteAttachment 需要 code) */
export const attachmentDownloadUrl = (id, code) =>
  req(`${BASE}/attachments/${encodeURIComponent(id)}/download-url${qs({ code })}`);

/**
 * 取附件直传的预签名地址。**这一步后端已经把 Attachment 元数据登记掉了**, 前端只需
 * 拿着 uploadUrl 自己 PUT 一次, 不必也没有"上传完成"回调 —— 前端契约里只有一个动作,
 * 若在签名这步不登记, 客户端 PUT 完没人再告诉服务端, 清单就永远少这一条。
 * 代价是"签了名但没 PUT"会留下一条 0 字节的死行: 它在清单里可见、可删, 比"文件传上去了
 * 但清单里没有"的静默丢文件好处理。
 * 走签名直传而不是经服务端中转, 是因为纪要附件里常有几十 MB 的试验报告, 中转会把
 * token-service 的内存和超时都拖爆。
 * @returns {Promise<{uploadUrl:string, method:'PUT', expiresAt:string, attachmentKey:string,
 *   id:number, code:string, fileName:string, maxBytes:number}>}
 */
export const requestAttachmentUploadUrl = ({ code, fileName, size, contentType }) =>
  req(`${BASE}/attachments/upload-url`, {
    method: "POST",
    body: { code, fileName, size, contentType },
    timeout: 30000,
  });

// ---------------- 当前身份 ----------------

/**
 * 我是谁 / 是不是管理员。侧栏要按角色显隐「集团概览」(普通成员看不到全集团数据),
 * 而 isAdmin 只在服务端由 ADMIN_IDENTITIES + 验签身份推导, 前端不自己判。
 * 任何 query 传进来服务端都会忽略(否则等于把"我是管理员"交给浏览器说了算)。
 * @returns {Promise<{identity:string,isAdmin:boolean,role:'admin'|'member',portal:object|null}>}
 */
export const getMe = () => req(`${BASE}/me`);

// ---------------- 展示格式化 ----------------

/** 秒 -> m:ss(录音时长胶囊用, 与原型 fmtDur 同口径) */
export function fmtDur(sec) {
  const m = Math.floor((sec || 0) / 60);
  const s = Math.floor((sec || 0) % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * 时间格式化的**唯一**口径: 先 Date.parse 再取本地字段。
 *
 * 为什么不能像早期版本那样直接对字符串 slice(5,16): 服务端下发的是 UTC 时刻
 * (`2026-09-28T07:17:45.551Z`), 按字面截出来的 07:17 在东八区是**错 8 小时**的墙上时间。
 * 而旧的「历史会议」页走的是 core/api/recording.js 的 fmtDateTime(解析 + 本地字段),
 * 于是同一场会在这两个页面会显示成两个时间 —— 这类"哪页是对的"的疑问比晚一天更糟。
 *
 * `YYYY-MM-DD`(不带时刻)**必须原样输出**: new Date("2026-09-28") 按 UTC 零点解释,
 * 再取本地日期会掉回 09-27。没有时刻就没有时区可换算, 不去解析它。
 */
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad2 = (n) => String(n).padStart(2, "0");

function localParts(iso) {
  const s = String(iso ?? "").trim();
  if (!s || s === "null" || s === "0000-00-00T00:00:00.000Z") return null;
  if (DATE_ONLY.test(s)) return null;
  const t = new Date(s);
  if (Number.isNaN(t.getTime())) return null;
  return { y: t.getFullYear(), mo: pad2(t.getMonth() + 1), d: pad2(t.getDate()), h: pad2(t.getHours()), mi: pad2(t.getMinutes()) };
}

/** ISO/YYYY-MM-DD[ HH:mm] -> 本地 YYYY-MM-DD(列表与卡片只显示到时/天时用) */
export function fmtDay(iso) {
  const s = String(iso ?? "").trim();
  const only = DATE_ONLY.exec(s);
  if (only) return s;
  const p = localParts(s);
  return p ? `${p.y}-${p.mo}-${p.d}` : s.slice(0, 10) || "—";
}

/** 原型的 `m.date.slice(5,16)` 口径 -> 本地 MM-DD HH:mm(列表时间列、卡片副行) */
export function fmtMDHM(iso) {
  const p = localParts(iso);
  if (p) return `${p.mo}-${p.d} ${p.h}:${p.mi}`;
  const s = String(iso ?? "").trim();
  const only = DATE_ONLY.exec(s);
  return only ? `${only[2]}-${only[3]}` : s.slice(5, 16) || "—";
}

/** 同上只到「月-日」(授权动态那种只需要知道是哪天) */
export function fmtMD(iso) {
  const p = localParts(iso);
  if (p) return `${p.mo}-${p.d}`;
  const s = String(iso ?? "").trim();
  const only = DATE_ONLY.exec(s);
  return only ? `${only[2]}-${only[3]}` : s.slice(5, 10) || "—";
}

/** 同上但保留年份: 详情页抬头/附件时间这类"要能确认是哪一年"的场合(原型 `m.date` 全量) */
export function fmtYMDHM(iso) {
  const p = localParts(iso);
  if (p) return `${p.y}-${p.mo}-${p.d} ${p.h}:${p.mi}`;
  return String(iso ?? "").trim().replace("T", " ").slice(0, 16) || "—";
}

/** 月份 '2026-09' -> '9月'(趋势图横轴; 这是**期间标签**不是时刻, 不做时区换算) */
export const fmtMonth = (m) => `${Number(String(m).slice(5, 7)) || ""}月`;

/**
 * 一日内的分钟数 -> HH:mm(预约日历的时段端点)。
 *
 * 为什么不复用 fmtMDHM 那套: 那几位的输入是**时刻串**，要走 UTC→本地的换算；而这里的分钟数
 * 是服务端从 OA 的 'HH:mm' 直接算出的**当日偏移量**，本身不含时区信息 —— 再换一次就会把
 * 「14:00 的会」显示成「22:00」，且这个错在东八区之外的机器上幅度还不一样。
 * 1440 是合法的结束值(左闭右开的开那一端)，故不做取模。
 */
export function fmtMinute(min) {
  const m = Math.trunc(Number(min));
  if (!Number.isFinite(m) || m < 0) return "—";
  return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

// ---------------- 会议室(token-service 直连内部门户库) ----------------
//
// 这些页面的数据**不在本仓的库里**，且分属两份台账：
//   · 会议室台账与房间清单(下面 listRoomResources / listMeetingRooms): 读内部门户库里从泛微 e-cology
//     同步过来的会议室镜像表，一间房一行，区域 / 类型 / 容纳人数 / 设施各有独立列。
//     维护动作(下面 createRoomResource / updateRoomResource，仅管理员)写的是**同一座库里的另一张表**
//     meeting_room_local，不写镜像列、也不写回泛微: 镜像列每轮被同步任务整行覆盖，写进去活不过下一轮。
//     读侧把两份合并成页面看到的这一行，故保存过的房间以本侧为准(行上带 source / localEdited 可辨)。
//     台账要连停用项一起看，日历清单只留在用项，故同一条语句按两种信封分别整形。
//   · 预约占用(listRoomOccupancy): 读同一座库里的 e-cology 预约镜像表，一条预约 × 一间房一行。
//     房间清单与占用条目必须同源: 页面按 `条目.deviceId === 清单.id` 成组，两侧来自两套编号时
//     得到的是一张全空的表。
//   · 我的预约(listMyRoomBookings): 读同一张 e-cology 预约镜像与它的参与人镜像
//     meeting_booking_member，只多一道按人收窄(归户用门户账号上的泛微人员编号，服务端自己取)。
//   · 会议的登记与取消(addRoomBooking / cancelRoomBooking): 写的正是上面那两条读的那两张表，
//     故登记完刷新即见，不必另起一条读链路。本侧按「本表最小编号减一」分配**负数**预约编号占位，
//     泛微侧不产生任何改动 —— 这一间房在全公司台账里并没有因此锁住，页面上必须把这一句写给人看；
//     取消同样只认负数编号的行：正数是镜像行，改它的删除标志会被下一轮同步按源侧状态整行覆盖回来，
//     表现成「取消了它又自己回来」，比不给取消更糟。
// 六类都由 token-service 直连那座门户库完成(判据见其 roomBookingStore.js / roomBookingLogic.js)，
// 浏览器侧不直连任何数据库，也不经任何 Java 后端中转。
//
// 字段名逐个对齐服务端 JSON 属性名：出参键由 roomBookingStore 的语句别名与 index.js /
// roomBookingLogic.js 的整形函数定形（当初与之对应的三个 Java VO 类随对侧实现一并摘除，键名原样保留）。
// 其中 deviceName / deviceId 两个键是设备与会议室共用同一份出参形态留下的历史名字，会议室语境下
// 它们分别是"房间名"和"房间编号" —— 改名属前后端契约变更，此处按原名对齐并在注释里说明，
// 不在前端偷偷起第三个名字(那会让排查时在两套称呼之间来回猜)。

/**
 * 会议室清单(在用房间，页面按 groupName 成组)。
 *
 * 服务端已把 e-cology 镜像整形成 MeetingRoomVo 的字段: groupName 取镜像的区域列
 * (实测 6 个取值如「杭州区」「厦门区」，未登记时为空串，页面按空串归到「其他」)，
 * capacity 是带单位的人数文本如「30 人」，未登记时为空串；desc 是台账的说明列原文。
 * 第二行必须两列都看: 实测 130 间在用房里只有 21 间登记了数字容量，另有 113 间把
 * 「人数上限7人」这类信息写在说明里 —— 只认 capacity 会让九成房间的第二行空着。
 * id 是会议室编号的**字符串**形态，必须与 listRoomOccupancy 的 deviceId 同形，页面才归得对组。
 * imageUrls 是逗号分隔的照片直链文本（本仓自管列的搬运结果，无照片时为空串）；台账那条链路
 * (listRoomResources)下发的是同名同形的字段，拆分统一走 roomBookingShared.jsx 的 roomImgs()。
 * @returns {Promise<Array<{id:string,name:string,groupName:string,capacity:string,desc:string,imageUrls:string}>>}
 */
export const listMeetingRooms = () => req(`${BASE}/room-bookings/rooms`);

/**
 * 区间内的全部会议室预约(按日展开后的条目)。
 * @param {{from:string,to:string}} query 均为 YYYY-MM-DD；跨度上限 92 天由服务端判，超限回 400
 * @returns {Promise<Array<{
 *   id:number, deviceId:string, deviceName:string, location:string, title:string,
 *   date:string, startMin:number, endMin:number, booker:string,
 *   users:string[], joiners:string[], remark:string, cycle:string, weekdays:number[],
 *   memberCount:number|null, relation:string, requestNo:string
 * }>>}
 *   deviceName=房间名、location=房间所属区域；date 是**归属日**而非时刻，原样输出不做时区换算；
 *   startMin/endMin 是自当日 00:00 的分钟偏移(左闭右开)，出参没有状态字段 —— 「未开始/进行中/已结束」
 *   由条目时间与当前时刻现算，服务端算会把长时间开着的页面的状态冻在加载那一刻。
 *   这一条是全体占用，服务端不知道"我"是谁，故 relation 恒为空串、joiners 恒为空集合
 *   (与会名单只对「我的会议」那条链路聚合取回，日历一次问两万行不该为它跑两万次聚合)。
 *   users / remark 两个键镜像里没有对应列，恒为空。
 *   cycle 是周期原文「无 / 按天 / 按周」: 泛微镜像行恒为「无」(它把每次召开落成独立记录，
 *   镜像里没有"一串")；只有本平台登记的负号行会带出「按天 / 按周」。
 *   weekdays 是与「按周」同批发下来的勾选星期下标(0=周一…6=周日，与 WEEK_HEADS 同序)，
 *   「无」与「按天」的条目给空数组 —— 详情卡那句「按周 · 周一、周三、周五」全靠它，别在前端另推一遍。
 */
export function listRoomOccupancy(query = {}) {
  return req(`${BASE}/room-bookings/occupancy${qs({ from: query.from, to: query.to })}`);
}

/**
 * 区间内**我的**会议室预约(读 e-cology 预约镜像与参与人镜像)。
 * 条目在 listRoomOccupancy 那组字段之外还多填几个键，它们只在这条链路有值:
 *   · relation —— 本人与这场会的关系，「登记人」/「参与人」两个取值，判据是登记人编号等不等于本人；
 *   · joiners —— 与会人姓名清单，**不含登记人本人**(泛微的名单本来恒包含登记人，
 *     不排除会在详情页把同一个人印两遍)。源侧没登记这份名单时为空集合，
 *     实测约三分之一的预约如此 —— 空集合是"没登记"，不是"没人参加"，页面据此分开说；
 *   · requestNo —— 泛微侧的审批流程单号，空串表示这条预约是直接登记、未走流程(源侧 0 与空同义)；
 *   · memberCount —— 泛微侧登记的与会人数，与 joiners 的人数不等是常态(前者含登记人、
 *     后者要本库查得到姓名)，两个数并排给出才说得出"登记 30 人、查得到 27 人"。
 * "我的"由服务端按当前门户账号的泛微人员编号(sys_user.oa_id)判定，命中「预约人 ∪ 参与人」两支之一；
 * 前端不传身份、也不拿姓名再筛一遍 —— 两套口径同时生效时，表现是"列表里有但我筛掉了"。
 * 账号未绑定该编号时服务端按「名下无预约」回空数组(实测在册账号里有 24 个尚未维护)，
 * 那是只读链路的既定口径，前端据此显示空态即可，不要把它当成错误。
 * 详情只由这里已经拿到的条目渲染，不再按编号发第二次请求 —— 开了那条口子，
 * "只能看自己的会"就只剩前端自觉了。
 * 「预约日历」也调本接口，但**只用它判一根占用条是不是我的**（按 预约编号 + 房间 + 归属日 建索引，
 * 实测同一周内两边 7 条全对上）：对上号的才给点击弹窗与悬停详情，页面画法仍走
 * listRoomOccupancy 的全体数据。
 */
export function listMyRoomBookings(query = {}) {
  return req(`${BASE}/room-bookings/mine${qs({ from: query.from, to: query.to })}`);
}

/**
 * 登记一场会议(全员可用，登记人由服务端从门户会话取，表单里不带、也带不上)。
 *
 * roomId 传房间清单里的 `id`(那是**字符串**形态的编号，如 "1501")：服务端自己 Number() 它，
 * 前端不必先转 —— 转一次就多一处"空串变 0"的形态，而 0 会被服务端当成"没选房间"拒掉。
 * cycle 是周期，`'none'`(无，缺省) 或 `'repeat'`(重复)。**只有 'repeat' 时 endDate 与 weekdays 才参与**：
 * 无周期下服务端把截止日期收口成起始日期(页面上那一栏此时是灰的)；'repeat' 是"区间内**只占勾选的那几个
 * 星期**、各占 beginTime~endTime 那一段"，weekdays 就是那份勾选(下标 0=周一…6=周日，与 WEEK_HEADS 同序，
 * 去重升序、不能为空、区间内一个勾选日都没有时服务端拒单)。
 * 全选 7 个即老的那一档「按天」—— 服务端仍收旧前端包的 `'daily'`(等价于 repeat + 全选)，新代码不要再送它。
 * 两个时刻都是 HH:mm 且必须在当日之内 —— 本平台不支持跨零点，服务端拒 "24:00" 也拒 end<begin。
 * joiners 是**工号**数组(可为空)，服务端逐个反查门户目录换成泛微人员编号，查不到人就整单拒绝而不是
 * 把那个人悄悄抹掉；上限 50 与选人器一致。
 * skipOccupied 只在人已经看过预检弹窗、点过「只登记订得上的那几天」之后传 true：服务端会把订不上的
 * 日子摘出去、剩下的空闲日归并成段逐段落库(归并判据是"两段之间没被别人的占用切断就并成一段"，
 * 不是"日历上相邻"，所以按周勾选出的那些不相邻的日子仍落成**一条**预约、一次取消整段退)。
 * 不传或 false 时任一冲突即整单拒绝 —— 静默挑日子是替人做主。
 *
 * 失败信封是 `{ error: "一句可直接展示的中文原因" }`：400 是表单与业务判定，409 是该时段已被占用、
 * 两人同时登记、或取消的时机已过(那句 409 已经点名撞上的是哪一场会、哪个时段、谁登记的，原样展示，
 * 不要去 parse 它另造说法)；502/503 是门户库与同步链路的问题，改表单解决不了。
 * @param {{roomId:string|number, topic:string, cycle?:'none'|'repeat', weekdays?:number[],
 *          beginDate:string, endDate?:string,
 *          beginTime:string, endTime:string, joiners:string[], remark:string, skipOccupied?:boolean}} form
 * @returns {Promise<{bookingId:number, bookingIds:number[], registeredDays:number, skippedDays:number}>}
 *          bookingId 是本次登记用到的**第一个**负数预约编号(跳天登记时还有 bookingIds 全量)
 */
export function addRoomBooking(form) {
  return req(`${BASE}/room-bookings/add`, { method: "POST", body: form });
}

/**
 * 登记前的占用预检(只读，不落库)。
 *
 * 入参与 addRoomBooking 同形(服务端走的是同一个 resolveBookingPlan，两处的判据必须一字不差)，
 * 区别只在响应：200 且带逐日清单，不做"撞上即 409"。
 * @param {object} form 同 addRoomBooking，skipOccupied 无意义、不用传
 * @returns {Promise<{cycle:string, weekdays:number[], beginDate:string, endDate:string, beginTime:string, endTime:string,
 *   totalDays:number, freeDays:number, occupiedDays:number, allFree:boolean,
 *   freeSegments:Array<{beginDate:string,endDate:string}>,
 *   days:Array<{date:string, free:boolean,
 *                hits:Array<{title:string, booker:string, beginTime:string, endTime:string}>}>}>}
 */
export function checkRoomBookingConflicts(form) {
  return req(`${BASE}/room-bookings/conflicts`, { method: "POST", body: form });
}

/**
 * 取消一场由本人通过本平台登记的会议(软删，行留库；日历与「我的会议」随之不再画它)。
 *
 * bookingId 取条目的 `id`，必须是负数 —— 正数是泛微镜像行，服务端直接回 400 让人回泛微改期或取消。
 * 归属同样由服务端判(登记人编号 = 本人)，前端那个"只能取消自己登记的"入口只是不让人白点一次。
 * roomName 只进审计日志，说清是哪间房，不参与任何判定。
 * @param {{bookingId:number, roomName?:string}} payload
 * @returns {Promise<object>} 成功时为空对象
 */
export function cancelRoomBooking(payload) {
  return req(`${BASE}/room-bookings/cancel`, { method: "POST", body: payload });
}

/**
 * 会议室台账(在用房间的全量清单，含停用项)。
 * @returns {Promise<{total:number, rows:Array<{
 *   id:string, name:string, area:string, roomType:string, capacity:string,
 *   equipment:string, description:string, active:string, imageUrls:string,
 *   source:string, localEdited:string
 * }>}>}
 *   id 是泛微会议室编号的数字串(不是本仓主键)，页面只当不透明标识用作行 key 与筛选比对；
 *   本侧新增的房间拿到的是后端递减分配的负数编号，同样是数字串，页面不需要区分。
 *   capacity 是纯数字串(单位人)，源侧未登记人数上限时为空串 —— 空串是「没登记」，
 *   不是「坐得下 0 人」，页面据此渲染「未填」而不是「0 人」。
 *   area 是泛微侧的分公司名，roomType 实测只有「对内」「对外」两档加空(源侧未分类)。
 *   active 是 '1'/'0' 两个字符串而不是布尔 —— 由后端从泛微状态列折算而来，
 *   与后台字典(sys_normal_disable)的字面语义相反，所以这里禁止套字典、只做字符串比较。
 *   imageUrls 与 listMeetingRooms 同名同形（逗号分隔的照片直链文本，无照片为空串）。
 *   source 是 '1' 泛微镜像 / '2' 本侧登记；localEdited 是 '1' 该间的值已被本页保存过(以本侧为准)
 *   / '0' 完全跟随泛微。两者都是字符串，判法与 active 同一口径。
 */
export function listRoomResources() {
  return req(`${BASE}/room-resources`);
}

/**
 * 台账表单的字段集 —— 与后端 meeting_room_local 一行的可写列逐字同名，两处不同名保存即静默丢字段。
 * @typedef {{
 *   roomName: string, areaName: string, roomTypeName: string, allowMaxNum: number|null,
 *   equipment: string, roomDesc: string, activeFlag: '1'|'0', imageUrls: string, remark: string
 * }} RoomForm
 */

/**
 * 新增一间会议室(仅平台管理员；非管理员由后端拒 403，前端的入口隐藏只是体验)。
 * 写的是本侧自管表，泛微侧不产生任何改动 —— 台账页因此能在泛微还没登记这间房时就把它摆上日历。
 * @param {RoomForm} form
 * @returns {Promise<object>} 后端的结果信封(成功时为空对象)
 */
export function createRoomResource(form) {
  return req(`${BASE}/room-resources`, { method: "POST", body: form });
}

/**
 * 修改一间会议室(仅平台管理员)。整表单覆写该间的本侧生效值，故未改动的字段也要按原值一并提交 ——
 * 后端不逐列拼装，一次保存后这一间的展示值全部以本侧为准。
 * @param {string} id 台账行的 id(泛微会议室编号的数字串，原样回传)
 * @param {RoomForm} form
 * @returns {Promise<object>}
 */
export function updateRoomResource(id, form) {
  return req(`${BASE}/room-resources`, { method: "PUT", body: { ...form, oaRoomId: id } });
}
