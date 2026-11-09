# livekit_meeting - ASR 服务 (从 jitsi/silan-asr-service 迁移)
#
# 双模型:
#   - paraformer-zh-streaming: 本地 funasr 流式推理 (partial + 静音超时 final + ct-punc 标点)
#   - SenseVoiceSmall:         走 SiLAN 网关 OpenAI 兼容 API (/audio/transcriptions),
#                              服务端累积整段(能量 VAD 静音切分)后识别, 只出 final
#
# 协议(与 audio-gateway/src/asr/asrAdapter.js 对应, JSON over 原生 WebSocket):
#   收 {action:"start_session", room, participant, speaker_name, asr_model, spk_mode?,
#       diar_epoch?}
#     -> {session_started:true, session_id}
#     spk_mode:   "self"(默认, 兼容旧网关) | "diarize"(单采集端多人分离)
#     diar_epoch: 场次代号(网关给该房间当前会议生成的稳定值)。说话人注册表按
#                 (room, diar_epoch) 归并, 换一场会议就是新的一册; 缺字段时退化为按
#                 房间归并(旧网关行为, 会跨会议继承质心 —— 见 _room_speakers 注释)
#   收 {action:"audio_chunk", audio:base64(pcm_s16le_16k_mono)}
#     -> {text} partial(累积全文, 仅 paraformer)
#     -> {processing:true} SenseVoice 识别中信号
#     -> {segments:[{text,start,end,spk_sim_self?,spk_label?,spk_overlap?}]} final(秒, 相对会话开始)
#        spk_sim_self:  本段语音与该采集端既往声纹的 cosine。下发条件是
#                       「SPK_ENABLED=true 或本会话 spk_mode=diarize」且历史样本足够
#                       (与 get_spk_model 的加载条件一致; 历史不足时只缺这一个字段)
#        spk_label:     会议内说话人标签(如 "Alice·说话人2"), 仅 spk_mode=diarize 时下发
#                       (显式请求会越过 SPK_ENABLED 总闸 —— 用户的手动开关不该是死按钮);
#                       是进程内存里的临时聚类结果, 不建声纹库, 服务重启/场次变更后编号重排
#        spk_overlap:   true 表示该段声纹与多个已见说话人都相似(疑似多人同时说话),
#                       此时 spk_label 给的是最相似的那个, 前端应弱化展示
#        spk_sim_self 本身仍只是观测值; 改写归属仅发生在 diarize 模式的标签展示层
#     -> {spk_count:int}  仅 spk_mode=diarize: 本场目前已识别出的说话人数, 数量变化时才发
#        (0/1/2...)。刻意只报事实、不报推断 —— 曾实现过"可分性判定"(判不可分就停止发标签
#        + 前端告警), 被三份真实录音证伪, 误降级会把正确结果扣成没标签。见 spk_count 注释
#   收 {action:"end_session"} -> {transcript, segments:[...]}

import asyncio
import base64
import io
import json
import logging
import math
import os
import re
import signal
import threading
import time
import urllib.error
import urllib.request
import uuid
import wave
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from websockets.asyncio.server import serve
from websockets.http11 import Headers

logging.basicConfig(level=logging.INFO, format="%(asctime)s | %(levelname)s | asr | %(message)s")
log = logging.getLogger("asr-service")


def _load_dotenv():
    p = Path(__file__).parent / ".env"
    if not p.exists():
        return
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, _, v = line.partition("=")
        k, v = k.strip(), v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


_load_dotenv()


@dataclass
class Cfg:
    port: int = int(os.getenv("ASR_SERVICE_PORT", "18891"))
    host: str = os.getenv("ASR_SERVICE_HOST", "127.0.0.1")
    device: str = os.getenv("ASR_DEVICE", "cpu")
    sv_api_key: str = os.getenv("SENSEVOICE_API_KEY", os.getenv("LLM_API_KEY", ""))
    sv_base_url: str = os.getenv("SENSEVOICE_BASE_URL", "https://slapi.silan.com.cn/v1")
    sv_model: str = os.getenv("SENSEVOICE_MODEL", "SenseVoiceSmall")
    sv_timeout: int = int(os.getenv("SENSEVOICE_TIMEOUT", "30"))
    punc_enabled: bool = os.getenv("PUNC_ENABLED", "true") != "false"
    hotword_enabled: bool = os.getenv("HOTWORD_ENABLED", "true") != "false"
    hotword_file: str = os.getenv(
        "HOTWORD_FILE",
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "resources", "semiconductor_vocab.txt"),
    )
    # ---- 说话人相似度(CAM++, 第一档: 只观测不改写归属) ----
    # 默认关闭: 阈值尚未用真实录音标定, 且本档刻意不改 Speaker。关闭时整条链路
    # 行为与加这个功能之前逐字节相同(不加载模型、不占额外内存、final 不带新字段)。
    spk_enabled: bool = os.getenv("SPK_ENABLED", "false") == "true"
    # 短于该时长的语音段不出声纹: CAM++ 虽然 0.3s 也能返回向量(实测), 但那种向量
    # 主要是噪声, "相似度低"和"本人但只说了半个字"无法区分, 只会污染观测数据。
    spk_min_dur: float = float(os.getenv("SPK_MIN_DUR", "1.5"))
    # 每个 (房间, 参会者) 轨迹保留的最近段数上限(仅作内存封顶, 不再参与算相似度)。
    spk_traj_max: int = int(os.getenv("SPK_TRAJ_MAX", "20"))
    # 相似度门槛, 一值两用: ① 告警参考线 ② 轨迹写入门槛(低于它的段不进轨迹)。
    # 0.45 来自 AliMeeting Eval 人工标注的客观标定(同人不同时刻 vs 同会议异人
    # 27841 对实测): 等错误率 0.7% @ 0.45, 冒名放行 ≤1% 对应 0.45。
    # 注意那是贴耳耳机麦的结果, 线上是浏览器麦克风 + AEC + Opus, 真实误报只会更高,
    # 所以 0.45 只能当**下限**用, 上线前必须用自己链路的录音再校一次。
    spk_sim_threshold: float = float(os.getenv("SPK_SIM_THRESHOLD", "0.45"))
    # 连续多少段低于门槛就判定"这不再是本人"并冻结基线。必须是 2 而不是 1:
    # 单段低相似度在嘈杂会议里很常见(咳嗽、远处电视串进麦、半句话), 一段就冻结会
    # 把本人锁在门外。实测 2 段在 AliMeeting 上是 100% 检出 / 0 误报。
    spk_freeze_after: int = max(2, int(os.getenv("SPK_FREEZE_AFTER", "2")))
    # 冻结后连续多少段"像本人"才解冻(迟滞, 与上面那条对称)。不设这条, 一次很长的
    # 串音会把轨迹永久锁死 —— 真本人回来后每一段都被当成冒名, 再也进不来。
    # 为什么数段数而不是看墙上时间: ① 离线回放(verify_spk_alimeeting.py)按顺序喂段,
    # 时间门控永不触发, 量出来的数与线上行为不一致; ② 按时间解冻会让真本人在会议里
    # 连续几分钟都被当成冒名(告警刷屏), 而他重新开口只需要几段就能被认出来。
    spk_unfreeze_after: int = max(2, int(os.getenv("SPK_UNFREEZE_AFTER", "3")))
    # ---- 第二档: 单采集端多人分离(spk_mode="diarize") ----
    # 段相似度 >= 该值即归入已有说话人; 低于全部已知说话人则新建。取自 AliMeeting
    # 全量混录评测(8 场 x 3 段): 非重叠段归属均值 ~99%, 0.45 与第一档同一标定。
    diar_match_thr: float = float(os.getenv("DIAR_MATCH_THR", "0.45"))
    # 与两个已知说话人都相似到只差该值以内 -> 疑似两人同时说话(段向量是两人的混合),
    # 下发 spk_overlap=true 而不是硬判。依据: 裸跑评测里判错几乎全部落在重叠窗口,
    # 而重叠在真实会议里占 25%~57%, 硬判等于把这部分错误全部署出去。
    diar_ambiguous_margin: float = float(os.getenv("DIAR_AMBIGUOUS_MARGIN", "0.08"))
    # 每个房间最多跟踪多少个说话人(防御: 噪声段会不断制造新簇, 封顶止损)
    diar_max_speakers: int = int(os.getenv("DIAR_MAX_SPEAKERS", "8"))
    # 注册表闲置多久后回收。自打键里加了场次代号, 这一条就**只负责回收垃圾**:
    # 跨会议隔离由 epoch 保证(新一场永远取新键, 与旧键不可能相同), 不依赖这里的时长。
    # 原先是 21600(6h)且只按房间名建键 —— 那正是"隔一两小时再开一场仍继承上一场质心"
    # 事故的其中一半原因。现在收紧到 2h 只是少留点垃圾, 但仍要大于任何一次会议内的
    # 静默间隔, 否则开会中途没人说话一段时间就会把在册说话人清光、编号从 1 重排
    # (屏幕上已有的标签集体跳号)。
    diar_ttl: float = float(os.getenv("DIAR_TTL", "7200"))
    # ---- 自适应归属阈值(2026-09-15): 把阈值从全局常数变成随会话变化的估计 ----
    # 背景: 0.45/0.47 这类常数是在个别录音上标的, 换麦/换浏览器/换距离后分数分布会
    # 整体平移(实测同人 p50 从 0.335 到 0.96), 固定阈值必然顾此失彼 —— 定高了把本人
    # 拆成多个说话人, 定低了两个人并成一个(浏览器麦 + AEC 下"一直识别成说话人1")。
    # 第一层(设备级): 该采集端攒够可信 self 分数后, 归属阈值 = clamp(μ - k·σ, 下限, 上限)。
    #   好麦(self 分数高而稳)自动抬高 -> 路人不再"够像说话人1"就并入;
    #   差麦(self 分数整体低)自动压低 -> 本人不再被拆成多册。
    #   可信样本不足(< spk_adapt_min)时退回全局 DIAR_MATCH_THR, 与引入前行为相同。
    # 第二层(段级, 见 diarize_assign): 在册说话人 >= 3 时, 用"其余质心"对本段的分数
    #   分布做 z 归一, 阈值可被放宽到 mean + z_min·σ —— 免疫"这一句整体分数都低"
    #   (远讲/噪声)的情况; 分布本身没有区分度(std 过小)时不动。
    # 两层都只作用于**归属判决**; 第一档的冻结门控仍用 SPK_SIM_THRESHOLD, 不在此动。
    # 换声纹模型(SPK_MODEL_ID)后 μ/σ 会重攒, 头几段自动退回全局阈值, 无需重标自适应参数。
    # 双峰自适应(2026-09-16): 单峰 μ−kσ 的失效面是"多人共用同一采集端" —— 陌生人
    # self 分数(实测 0.5x)被过低阈值接纳进统计, 把 μ 拉低、阈值跌破全局线, 所有段
    # 并入首个说话人(线上「全场说话人1」事故)。该场景窗口内分数是清晰双峰(本人 0.8x
    # / 他人 0.5x), 在线 2-means 检出簇间分界后直接用它做归属阈值即天然切人; 未检出
    # (单人连续分布)退回 μ−kσ 原方案。检出条件刻意收紧(每簇 >= bimodal_min、簇均值差
    # >= bimodal_gap), 单人设备正常波动(σ≈0.03~0.06)到不了这个量级, 不会误触发。
    spk_adapt_self: bool = os.getenv("SPK_ADAPT_SELF", "true") == "true"
    spk_adapt_min: int = int(os.getenv("SPK_ADAPT_MIN", "8"))        # 可信 self 分数少于该数不启用第一层
    spk_adapt_max: int = int(os.getenv("SPK_ADAPT_MAX", "30"))       # 参与统计的最近可信 self 分数条数
    spk_adapt_k: float = float(os.getenv("SPK_ADAPT_K", "2.5"))      # 阈值 = μ - k·σ
    spk_adapt_floor: float = float(os.getenv("SPK_ADAPT_FLOOR", "0.35"))  # 安全钳位: 再差也不低于
    spk_adapt_ceil: float = float(os.getenv("SPK_ADAPT_CEIL", "0.60"))    # 安全钳位: 再好也不高于
    # 双峰分支(检出双峰时)的钳位放宽到 0.80: 实测分界在 0.73~0.78, 旧 0.60 上限会把它
    # 压回去, 等于没修。
    spk_adapt_bimodal_ceil: float = float(os.getenv("SPK_ADAPT_BIMODAL_CEIL", "0.80"))  # 双峰分支钳位上限
    spk_adapt_bimodal_min: int = int(os.getenv("SPK_ADAPT_BIMODAL_MIN", "5"))           # 每簇最少段数
    spk_adapt_bimodal_gap: float = float(os.getenv("SPK_ADAPT_BIMODAL_GAP", "0.10"))    # 簇均值最小间距
    diar_z_norm: bool = os.getenv("DIAR_Z_NORM", "true") == "true"   # 第二层总开关
    diar_z_min: float = float(os.getenv("DIAR_Z_MIN", "1.0"))        # best 须超出其余质心均值多少个 σ


CFG = Cfg()
SR = 16000

# 本服务认识的模型名(仅用于校验/告警, 见 start_session)。
# 注意这不是能力清单: 实际选哪条识别路径由 kind 判定决定 —— 只有 SenseVoiceSmall 走
# SvSession, 其余一律 ParaSession。所以新增模型时必须同时改 kind 判定, 光往这里加名字
# 只会得到一个"名字合法但仍跑 paraformer"的假象。
KNOWN_ASR_MODELS = frozenset({"SenseVoiceSmall", "paraformer-zh-streaming"})

# ======================= 热词纠错(术语表, 两条识别路径共用) =======================
# 为什么不是模型级热词: 本地 paraformer-zh-streaming(funasr 1.3.30)没有模型级 hotword
# 接口(支持的是 seaco/contextual paraformer; jitsi 里 hasattr(model,'set_hotword')
# 在流式模型上恒为 False, 静默跳过了)。因此这里做词表驱动的**文本级**纠错: final
# 文本产生后把常见 ASR 错词确定性地替换为正确写法("co boss"->CoWoS)。
# 无 LLM、无新依赖、不改协议; 失败绝不影响识别主链路。
# 词表格式: 裸词行=规范术语(仅给 LLM 用词参考, 写法本就正确无词可纠, 此处跳过);
# "错误写法=正确写法"行=纠错映射(本节使用); # 注释; X=X 自映射行同样跳过。
_hotword_lock = threading.Lock()
_hotword_rules = None  # None=未加载; 否则 [(compiled_re, 正确写法)] 长词优先


def _load_hotword_rules():
    path = CFG.hotword_file
    if not path or not os.path.exists(path):
        log.warning(f"[hotword] 词表不存在, 术语纠错关闭: {path}")
        return []
    rules, seen = [], set()
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            wrong, right = (s.strip() for s in line.split("=", 1))
            if not wrong or not right or wrong == right or wrong in seen:
                continue
            seen.add(wrong)
            # 纯英文/数字词条加非字母数字边界, 防止短词嵌在长词里误伤(DRAM 含 DDR 类);
            # 含中文词条直接子串匹配(中文字符间无边界可言)
            if re.fullmatch(r"[A-Za-z0-9 .\-]+", wrong):
                pat = re.compile(
                    rf"(?<![A-Za-z0-9]){re.escape(wrong)}(?![A-Za-z0-9])", re.IGNORECASE
                )
            else:
                pat = re.compile(re.escape(wrong), re.IGNORECASE)
            rules.append((pat, right))
    # 长词优先: "HBM3 E" 要先于 "HBM 3E" 替换, 避免部分重叠时错切
    rules.sort(key=lambda t: len(t[0].pattern), reverse=True)
    log.info(f"[hotword] 已加载 {len(rules)} 条术语纠错规则 ({path})")
    return rules


def apply_hotwords(text: str) -> str:
    """对 final 文本套用术语纠错; HOTWORD_ENABLED=false 或词表缺失时为恒等变换"""
    if not CFG.hotword_enabled or not text:
        return text
    global _hotword_rules
    with _hotword_lock:
        if _hotword_rules is None:
            try:
                _hotword_rules = _load_hotword_rules()
            except Exception as e:
                log.warning(f"[hotword] 词表加载失败, 术语纠错关闭: {e}")
                _hotword_rules = []
        rules = _hotword_rules
    for pat, rep in rules:
        text = pat.sub(rep, text)
    return text


# ============================ SenseVoice API (SiLAN 网关) ============================

# 判静音的**绝对**能量门限(RMS)。之所以要能按设备调: 这个值是绝对量, 而各台机器的
# 输入增益差好几倍 —— 实测同一间会议室两份录音的语音帧能量 p50 分别是 0.0319 与 0.0674,
# 默认 0.025 在前一份上只高出 2.1dB, 语音/静音判定持续抖动, 攒段几乎只能靠 SV_MAX_BUFFER
# 硬切, 段内混入多人 -> 声纹/字幕同时变糊。
# 注意它是**绝对阈值、对增益零自适应**, 所以调它属于"按设备校准", 不是全局调优:
# 调太高会把轻语整段切碎, 太低则切不开。默认值保持历史行为不变。
SV_SILENCE_THRESHOLD = float(os.getenv("SV_SILENCE_THRESHOLD", "0.025"))
# ---- 攒段(Endpointing)参数: 字幕延迟的主要决定因素, 均可用环境变量调 ----
# 实测(2026-09-03, measure_latency.mjs): 外部 API "说完→出字" p50 仅 0.65s,
# 而 "段首→出字" p50 高达 14.57s —— 延迟几乎全部来自攒段, 调这两个参数比换模型有效。
#   SV_SILENCE_DURATION: 尾静音判句尾。调小出字更快, 但会把句子切碎(API 调用也更频繁);
#   SV_MAX_BUFFER:       连续说不打断时的强制切段上限(只影响长发言)。
# 默认 0.8/15 依据(真实会议 41 条 vs 旧参数 92 条, measure_latency.mjs):
#   说完→出字 p50 0.65->0.47s, p90 1.10->0.66s, max 1.85->1.01s; 段首→出字 p50 14.4->6.9s
#   代价: 短条(<8字) 3%->15%, 但逐条人工核查多为自然句尾断句, 可接受
SV_SILENCE_DURATION = float(os.getenv("SV_SILENCE_DURATION", "0.8"))
SV_MAX_BUFFER = float(os.getenv("SV_MAX_BUFFER", "15.0"))
SV_MIN_SEGMENT_DURATION = float(os.getenv("SV_MIN_SEGMENT_DURATION", "0.5"))
SV_MIN_TEXT_LENGTH = 4
SV_SPEECH_THRESHOLD = float(os.getenv("SV_SPEECH_THRESHOLD", "0.010"))

# ---- 帧级攒段(SV_FRAME_VAD): 把"判句尾"从整块 chunk 下推到帧 ----
# 为什么需要这一组: 上面的 SV_SILENCE_THRESHOLD 是**绝对**阈值, 而判定对象是**一整个
# 600ms chunk 的平均 RMS**(网关按 ASR_CHUNK_SAMPLES=9600 喂)。平均会把"半块停顿 +
# 半块旁音"抹成"有语音", 句间停顿常常根本检测不出来; 叠加上面注释里那个 2.1dB 的余量,
# 结果就是攒段大面积退化成 SV_MAX_BUFFER 的 15 秒硬切。实测某场 421 段里 **127 个相邻
# 段间隔恰好等于 15.0 秒**(占 30.2%), 且有段落文本被从词中间劈断("…他会告诉你怎么操"),
# 这是纪要页"点某一行跳到录音、声音却对不上"的直接成因 —— 一行的 StartMs 此时代表的是
# 时间窗边界, 不是那句话开始出口的时刻。改成帧级 + 噪声底自适应后, 句子边界才真正生效。
SV_FRAME_VAD = os.getenv("SV_FRAME_VAD", "1") == "1"
SV_FRAME_MS = int(os.getenv("SV_FRAME_MS", "30"))
# 阈值口径: 在"噪声底 -> 语音电平"这条区间内取两个位置(停说在下、起说在上), 两者都由最近
# SV_NOISE_WINDOW_SEC 的帧 RMS 分位现场估出, 因此轻语设备与响设备用同一套参数都能切开,
# 不必再逐台校准绝对阈值(上面那条"按设备校准"的历史负担就是它带来的)。
SV_NOISE_WINDOW_SEC = float(os.getenv("SV_NOISE_WINDOW_SEC", "30"))
SV_NOISE_PERCENTILE = float(os.getenv("SV_NOISE_PERCENTILE", "15"))   # 噪声底分位
SV_LOUD_PERCENTILE = float(os.getenv("SV_LOUD_PERCENTILE", "70"))     # 语音电平分位
SV_NOISE_MIN_SEC = float(os.getenv("SV_NOISE_MIN_SEC", "3"))   # 攒够这么久才敢用自适应值
SV_SILENCE_FLOOR = float(os.getenv("SV_SILENCE_FLOOR", "0.012"))
SV_DYNAMIC_MIN = float(os.getenv("SV_DYNAMIC_MIN", "3.0"))     # 语音/噪声不足 3 倍视为无动态, 退回绝对阈值
SV_SILENCE_POS = float(os.getenv("SV_SILENCE_POS", "0.35"))    # 停说阈值在区间内的位置
SV_SPEECH_POS = float(os.getenv("SV_SPEECH_POS", "0.55"))      # 起说阈值在区间内的位置
SV_SPEECH_CAP = float(os.getenv("SV_SPEECH_CAP", "0.9"))       # 起说阈值不得高于语音电平的 9 成
# 落刀点 = 句尾第一个静音帧再往后留这么多秒: 把句尾的气音/轻辅音留在本段里, 不然每一段
# 都会以"半个字"收尾(听起来像被抢话)。
SV_TAIL_MARGIN_SEC = float(os.getenv("SV_TAIL_MARGIN_SEC", "0.12"))
# 开口点往前多留这么多秒当段头: 帧级判定天然**晚于**真正的第一个音头(要等整帧能量越过起说线),
# 正好对齐到判定那一帧会把字头削掉, 听起来像每句都少半个字。
SV_SPEECH_LEAD_IN_SEC = float(os.getenv("SV_SPEECH_LEAD_IN_SEC", "0.3"))
# 未开口期间在缓冲区里最多保留最近这么多秒(pre-roll)。有了这圈余量, 就算起说判定被噪声/轻语
# 拖后好几秒, 丢掉的也只是"这圈之外"的部分, 不会像无界丢弃那样把整句话消掉。
SV_LEAD_RING_SEC = float(os.getenv("SV_LEAD_RING_SEC", "2.0"))
# 切出来的候选段短于这个值就**先不切**(继续攒到下一句一起出), 避免把"嗯/对"这类短应答
# 切成一堆独立段。刻意与 SV_MIN_SEGMENT_DURATION 同值: 低于它的段会被 sv_recognize_filter
# 整段丢掉 —— 攒段侧比识别侧宽松, 就等于把用户说过的话静默删掉。
SV_MIN_EMIT_DURATION = float(os.getenv("SV_MIN_EMIT_DURATION", "0.5"))
# 但静音也不能一直攒着不出: 超过这个时长还因为"太短"不切, 就照常切出去(内容优先,
# 代价只是这一段可能短于 SPK_MIN_DUR 而拿不到声纹)。不这么做的话, 一句 1 秒的应答后面
# 跟 10 秒静默会攒成 11 秒的段, 里面语音占比不到 0.3 -> 正好撞上 SV_MIN_SPEECH_RATIO
# 的丢弃线, 那句话就没了。
SV_MAX_TRAILING_SILENCE = float(os.getenv("SV_MAX_TRAILING_SILENCE", "2.0"))
SV_FRAME_SAMPLES = max(1, int(SR * SV_FRAME_MS / 1000))
# ---- 质量/幻觉过滤的"音量"两道门限: 可用环境变量调, 默认值即推荐值 ----
#   SV_MIN_SEGMENT_ENERGY: 整段 RMS 低于此值直接丢弃(视为噪声/远场轻语);
#   SV_MIN_SPEECH_RATIO:   帧能量 >= SV_SPEECH_THRESHOLD 的帧占比低于此值也丢弃。
# 输入增益低的设备(部分 macOS 外置麦克风、耳机线控麦)实测段 RMS 只有 0.009~0.02,
# 会被这里整段丢掉 -> 表现为"音频上行正常但字幕永远 0 条"(前端字幕面板会提示输入音量过小)。
# 调低能救回轻语, 代价是噪声/回声片段更容易被识别成假字幕, 故按机器/房间单独调而非全局放宽。
SV_MIN_SEGMENT_ENERGY = float(os.getenv("SV_MIN_SEGMENT_ENERGY", "0.020"))
SV_MIN_SPEECH_RATIO = float(os.getenv("SV_MIN_SPEECH_RATIO", "0.3"))
SV_HALLUCINATION_KEYWORDS = (
    "嗯对", "对不去", "就清楚", "就天", "知楚", "便宜",
    "屁弟", "出来", "嗯嗯", "在那个", "谢谢", "你好",
    "就是", "然后", "好的", "可以",
)
SV_EMOJI_RE = re.compile(r"[\U0001f600-\U0001f64f\U0001f300-\U0001f5ff\u2764\ufe0f\u2763\ufe0f❓]")
# ---- 标点剥离: 必须同时覆盖中英文 ----
# 这里原本只有中文标点, 于是 "Yeah." 的字符数是 5 而不是 4 —— 英文句点白送一个字符,
# 刚好越过 SV_MIN_TEXT_LENGTH=4, 导致 SenseVoice 在外放泄漏/噪声上吐出的英文应答词
# (实测 Yeah./Yes./Right.)全部落库成字幕。中文碎片能被拦住恰恰是因为中文标点会被剥掉
# ("嗯，好的。" -> "嗯好的" -> 3 字 -> 拦), 英文走的是另一条没设防的路。
SV_PUNCT_RE = re.compile(
    r"[，。？！、；：（）《》〈〉「」【】…．、．,\./!?;:'\"()\[\]{}<>~`@#$%^&*_+=|\\\-—–"
    r"\s\u200b\u00a0\U0001f000-\U0001ffff]"
)
# 英文碎片判定专用: 与上面不同, 这里**保留**词间空格, 否则无法分词
SV_WORD_STRIP_RE = re.compile(r"[.,!?;:'\"()\[\]{}<>~`@#$%^&*_+=|\\\-—–\u200b\U0001f000-\U0001ffff]")
# ---- 英文应答碎片黑名单 ----
# SenseVoiceSmall 是多语言模型(中英日韩粤), 收到非语音信号(外放泄漏、环境噪声)时倾向输出
# 训练语料里最高频的短应答(本机实测: Yeah. / Yes. / Right.)。
# 判据见 _is_en_filler_fragment: 整条 final 不含中文、且每个词都命中本表 -> 丢弃。
# 不做子串匹配, 所以 right 不会误伤 "alright", 也不会因为某个词含 no 就删掉正常英文整句。
# 可用 SV_EN_FILLERS(空格分隔)覆盖整表。
SV_EN_FILLERS = frozenset(
    filter(
        None,
        (
            os.getenv("SV_EN_FILLERS")
            # 应答词 / 语气词。刻意**不含**指示代词与助动词(this/is/have/was…):
            # 否则 "this is good" 这类正常短句会整条被判成碎片删掉
            or "yeah yeahs yeh ya ye yes yeses right ok okie okay okey roger "
            "hmm hmmm hm mm mmm mmmh um umm uh uhh er ah oh o ooh whoa huh eh heh "
            "well so hello hi hey goodbye bye thanks thank you ta cheers "
            "no nah nope sure alright fine good great nice"
        ).split(),
    )
)
# 纯英文碎片最多几个词(再长就当正常句子放行, 避免误伤真实英文发言)
SV_EN_FILLER_MAX_WORDS = int(os.getenv("SV_EN_FILLER_MAX_WORDS", "3"))
_CJK_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")


def _is_en_filler_fragment(text: str) -> bool:
    """整条 final 是纯英文应答/语气词碎片(如 'Yeah.' / 'yeah right') -> True"""
    if _CJK_RE.search(text):  # 含中日韩字符: 交给中文黑名单, 不在这里判
        return False
    norm = SV_WORD_STRIP_RE.sub("", text).strip().lower()
    words = norm.split()
    if not words or len(words) > SV_EN_FILLER_MAX_WORDS:
        return False
    return all(w in SV_EN_FILLERS for w in words)


def call_sensevoice_api(audio_np: np.ndarray):
    """float32 16k mono -> WAV -> POST {base}/audio/transcriptions -> text (OpenAI 兼容)"""
    if not CFG.sv_api_key:
        log.warning("[SenseVoice] API Key 未配置")
        return None
    audio_int16 = (audio_np * 32768).clip(-32768, 32767).astype(np.int16)
    wav_buf = io.BytesIO()
    with wave.open(wav_buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(audio_int16.tobytes())

    boundary = "----SVBoundary" + str(int(time.time() * 1000))
    body = b""
    body += f"--{boundary}\r\n".encode()
    body += b'Content-Disposition: form-data; name="file"; filename="audio.wav"\r\n'
    body += b"Content-Type: audio/wav\r\n\r\n"
    body += wav_buf.getvalue() + b"\r\n"
    body += f"--{boundary}\r\n".encode()
    body += b'Content-Disposition: form-data; name="model"\r\n\r\n'
    body += CFG.sv_model.encode() + b"\r\n"
    body += f"--{boundary}--\r\n".encode()

    url = f"{CFG.sv_base_url}/audio/transcriptions"
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Authorization": f"Bearer {CFG.sv_api_key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=CFG.sv_timeout) as resp:
            text = json.loads(resp.read().decode("utf-8")).get("text", "")
            log.info(f"[SenseVoice] API 结果: '{text[:80]}'")
            return text if text.strip() else None
    except urllib.error.HTTPError as e:
        log.error(f"[SenseVoice] API HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:300]}")
    except Exception as e:
        log.error(f"[SenseVoice] API 异常: {e}")
    # 走到这里就是这次转写**丢了一段**: 本函数返回 None 时调用方直接不发 final,
    # 用户侧表现是"说了话但没字幕", 且现场不留任何可见痕迹(日志会被翻不到)。
    # 这是本服务唯一会静默丢内容的路径, 必须有一个能告警的计数器盯着。
    metric_inc("livekit_asr_sv_api_errors_total",
               help_text="SenseVoice API calls that failed; each lost one transcript segment.")
    return None


# ======================= 本地模型 (paraformer 流式 + ct-punc) =======================

_model_lock = threading.Lock()
_streaming_model = None
_punc_model = None

# funasr 的简称 → ModelScope Hub id(抄自容器内 funasr/download/name_maps.py, 只列本服务用到的)
_MS_HUB_IDS = {
    "paraformer-zh-streaming": "iic/speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-online",
    "ct-punc": "iic/punc_ct-transformer_cn-en-common-vocab471067-large",
}


def model_kwargs(name: str) -> dict:
    """离线优先: 权重已在 MODELSCOPE_CACHE 里就钉死本地目录, 否则按 Hub id 联网加载。

    必须走 model_path 而不是把 model 换成路径, 两个原因:
    1) model 是 funasr 的注册表键 —— 声纹模型的注册名就是 Hub id 本身(见容器内
       funasr/models/eres2net/model.py 的 @tables.register("model_classes",
       "iic/speech_eres2netv2_sv_zh-cn_16k-common")), 改成目录会报 not registered;
    2) download_from_ms 的联网分支条件是 `not os.path.exists(model_or_path)
       and "model_path" not in kwargs` —— 显式给了 model_path 就能整段跳过
       snapshot_download, 一个网络包都不发。
    无外网的机器(内网 192.168.65.86)少这一步会一直重试连 www.modelscope.cn 直到超时,
    模型永远加载不出来(字幕全瞎)。目录不存在时行为与改动前完全一致。
    """
    hub_id = _MS_HUB_IDS.get(name, name)
    local = os.path.join(os.environ.get("MODELSCOPE_CACHE", "/models"), "models", hub_id)
    if os.path.isdir(local):
        log.info(f"模型 {name} 钉住本地权重目录: {local}")
        return {"model": name, "model_path": local}
    log.info(f"模型 {name} 本地缓存缺失({local}), 按 Hub id 联网加载")
    return {"model": name}


def get_streaming_model():
    global _streaming_model
    with _model_lock:
        if _streaming_model is None:
            from funasr import AutoModel

            log.info(f"加载流式模型 paraformer-zh-streaming (device={CFG.device})…")
            _streaming_model = AutoModel(
                **model_kwargs("paraformer-zh-streaming"),
                disable_pbar=True,
                disable_update=True,
                device=CFG.device,
            )
            log.info("paraformer-zh-streaming 加载完成")
    return _streaming_model


def get_punc_model():
    global _punc_model
    if not CFG.punc_enabled:
        return None
    with _model_lock:
        if _punc_model is None:
            try:
                from funasr import AutoModel

                log.info("加载标点模型 ct-punc…")
                _punc_model = AutoModel(
                    **model_kwargs("ct-punc"),
                    disable_pbar=True,
                    disable_update=True,
                    device=CFG.device,
                )
                log.info("ct-punc 加载完成")
            except Exception as e:
                log.warning(f"标点模型加载失败, final 文本不带标点: {e}")
    return _punc_model


def add_punctuation(text: str) -> str:
    m = get_punc_model()
    if not m or not text.strip():
        return text
    try:
        res = m.generate(input=text)
        if res:
            return res[0].get("text", text)
    except Exception as e:
        log.warning(f"标点恢复失败: {e}")
    return text


# =============== 说话人声纹 (embedding 模型可换, 见 SPK_MODEL_ID) ===============
# 为什么在 asr-service 算而不是 gateway: gateway 的依赖只有 mssql + ws, 绝不能为了
# 声纹把 torch/funasr 塞进去(镜像体积、启动时间、崩溃面全都翻一个量级)。相似度必须在
# 音频还在这里的时候算完, 只把一个小数随 final 下发。
#
# 第一档的边界: 只产出 SpkSimSelf(这段语音与"这个采集端既往声纹"的相似度),
# **不改写 Speaker、不建声纹库、不下发判定结论**。改归属要等阈值标定完(第二档)。
# 声纹模型可换(环境变量 SPK_MODEL_ID), 换/回滚只改 .env 重启, 不用动代码:
#   iic/speech_campplus_sv_zh-cn_16k-common   (默认, CAM++ 7.2M 参数)
#   iic/speech_eres2netv2_sv_zh-cn_16k-common (ERes2NetV2, 110M 参数)
# 两者同走 funasr sv 任务: 输出 spk_embedding 192 维, 下游提取/匹配/落库全兼容。
# 注意: 不同模型的分数分布不同, 换模型后 DIAR_MATCH_THR/SPK_SIM_THRESHOLD 作废,
# 必须用 tools/spk_probe.py 对着真实录音重新标定。
SPK_MODEL_ID = os.environ.get("SPK_MODEL_ID", "iic/speech_campplus_sv_zh-cn_16k-common")

_spk_model = None
# 有会话显式请求过 spk_mode=diarize(见 get_spk_model 的加载条件)
_spk_requested = False


def get_spk_model():
    """懒加载 CAM++; 失败返回 None 并由调用方降级为"不下发相似度"。

    与 get_punc_model 同样的取舍: 声纹是观测项, 加载失败不该拖垮字幕主链路,
    所以吞掉异常返回 None(对比 get_streaming_model —— 那个失败就是致命的, 直接抛)。

    加载条件有两个: SPK_ENABLED 总闸, 或至少有一个会话显式请求过 spk_mode=diarize。
    后者是刻意的: 前端"声纹识别"按钮是用户的显式操作, 不该因为部署忘配环境变量而
    变成死按钮; 反过来, 两者都没有时一个字节都不多算(默认行为与本功能加入前相同)。
    """
    global _spk_model
    if not (CFG.spk_enabled or _spk_requested):
        return None
    with _model_lock:
        if _spk_model is None:
            try:
                from funasr import AutoModel

                log.info(f"加载声纹模型 {SPK_MODEL_ID} (device={CFG.device})…")
                _spk_model = AutoModel(
                    **model_kwargs(SPK_MODEL_ID),
                    disable_pbar=True,
                    disable_update=True,
                    device=CFG.device,
                )
                log.info("声纹模型加载完成")
            except Exception as e:
                log.warning(f"声纹模型加载失败, 说话人相似度关闭: {e}")
                return None
    return _spk_model


def compute_spk_embedding(segment):
    """一段 PCM(float32, 归一化) -> 192 维单位声纹向量; 不可用时返回 None。

    实测(CPU): 模型加载 1.1s, 推理 ~16ms/2s 音频(RTF≈0.009), 0.3s 音频即可返回向量。
    归一化成单位向量后, 点积即等于 cosine, 调用方不必再各自算范数。
    """
    m = get_spk_model()
    if m is None:
        return None
    try:
        res = m.generate(input=np.asarray(segment, dtype=np.float32), fs=SR)
        row = res[0] if isinstance(res, (list, tuple)) and res else res
        if not isinstance(row, dict):
            return None
        # 不 import torch 判类型: funasr 各版本返回值里向量可能是张量也可能是 ndarray,
        # 用 duck typing 找"能转成一维数组的那个值", 顺带兼容键名变化。
        vec = row.get("spk_embedding")
        if vec is None:
            vec = next((v for v in row.values() if hasattr(v, "reshape") or hasattr(v, "detach")), None)
        if vec is None:
            return None
        if hasattr(vec, "detach"):
            vec = vec.detach().cpu().numpy()
        v = np.asarray(vec, dtype=np.float32).reshape(-1)
        n = float(np.linalg.norm(v))
        if v.size == 0 or not np.isfinite(n) or n == 0:
            return None
        return (v / n).astype(np.float32)
    except Exception as e:  # noqa: BLE001 - 观测项失败绝不能影响字幕
        log.warning(f"[spk] embedding 计算失败(忽略): {e}")
        return None


def spk_mid_slice(segment):
    """取语音段中间 SPK_MAX_AUDIO_SEC 秒用于出声纹(见 SPK_MAX_AUDIO_SEC 注释)。"""
    n = int(SPK_MAX_AUDIO_SEC * SR)
    if len(segment) <= n:
        return segment
    start = (len(segment) - n) // 2
    return segment[start : start + n]


# ---- 既往声纹轨迹 ----
# 按 (房间, 参会者) 而不是按 session: session 会因模型热切/重连/end_session 反复重建,
# per-session 质心会被反复清零, 导致每场会议前几句永远判不出东西。
#
# 刻意只用进程内存、不存 embedding 到库里: 第一档要的是"共设备换人时相似度会不会掉"
# 这组观测数据, 建声纹库属于第二档(涉及他人生物特征存储, 得先过权限与合规)。
# 代价: 服务重启后轨迹丢失, 每场会议头几段的 SpkSimSelf 为 NULL —— 可接受。
#
# 为什么是"冻结基线 + 门控写入", 而不是滑动窗口:
#   滑动窗口(只留最近 N 段)看着能跟上音色变化, 实则把要检出的东西吸收进了基线。
#   换人后冒名者的向量被写进窗口, 质心在十几段内被他完全占据, 相似度先掉到 0.18
#   再一路爬回 0.86(实测) —— 静态两两 cosine 99% 分得开, 在线换人却只检出 32%。
#   把窗口从 20 缩到 5 只是把"永远不掉"变成"只掉 3 段", 没修到根因:
#   根因不是历史太长, 而是冒名者的向量进了历史。
#   修法只有两条: 低于门槛的段一律不写入轨迹; 连续低到一定次数就冻结基线。
#   实测(AliMeeting Eval 近场人工标注): 换人检出 22% -> 100%, 本人全程误报 0.0% -> 0.0%。
SPK_MIN_HISTORY = int(os.getenv("SPK_MIN_HISTORY", "2"))    # 可比所需的最少历史段数
SPK_TRAJ_TTL = float(os.getenv("SPK_TRAJ_TTL", "21600"))    # 轨迹闲置多久后丢弃(默认 6h)
SPK_TRAJ_MAX_KEYS = int(os.getenv("SPK_TRAJ_MAX_KEYS", "2000"))  # 轨迹条数硬上限

# win 只装"通过门槛的可信段", 因此窗口本身就是冻结的基线, 不必另存质心字段。
# run/frozen 的含义见 Cfg 里 SPK_FREEZE_AFTER 与 SPK_UNFREEZE_AFTER 的注释。
_spk_traj = {}          # key -> {"win": deque(单位向量), "run": 迟滞计数, "frozen", "last"}
_spk_lock = threading.Lock()


def spk_key(room, participant):
    return (room or "", participant or "")


def _bimodal_boundary(arr):
    """一维在线 2-means 双峰检测 -> 返回两簇分界(簇均值中点), 未检出双峰返回 None。

    用多个初始化起点各收敛一轮, 取簇内平方和最小的结果(避免单起点陷入坏局部最优)。
    判据(全部满足才算"确实双峰", 见 Cfg 里 spk_adapt_bimodal_* 注释):
      * 每簇样本数 >= spk_adapt_bimodal_min(默认 5)  —— 段太少只是噪声, 不是第二人
      * 簇均值差 >= spk_adapt_bimodal_gap(默认 0.10) —— 两簇必须真的分开,
        单人设备正常波动(σ≈0.03~0.06)到不了这个量级
    """
    n = arr.size
    if n < CFG.spk_adapt_bimodal_min * 2:
        return None
    lo, hi = float(arr.min()), float(arr.max())
    if hi - lo < CFG.spk_adapt_bimodal_gap * 1.5:
        return None
    best = None  # (簇内平方和, 分界)
    for f_lo, f_hi in ((0.25, 0.75), (0.35, 0.80), (0.45, 0.90)):
        a, b = lo + (hi - lo) * f_lo, lo + (hi - lo) * f_hi
        ga = gb = None
        for _ in range(50):
            mid = (a + b) / 2
            ga = arr[arr <= mid]
            gb = arr[arr > mid]
            if ga.size == 0 or gb.size == 0:
                break
            na, nb = float(ga.mean()), float(gb.mean())
            if abs(na - a) < 1e-7 and abs(nb - b) < 1e-7:
                break
            a, b = na, nb
        if ga is None or gb is None or \
           ga.size < CFG.spk_adapt_bimodal_min or gb.size < CFG.spk_adapt_bimodal_min:
            continue
        if abs(float(ga.mean()) - float(gb.mean())) < CFG.spk_adapt_bimodal_gap:
            continue
        inertia = float(np.sum((ga - float(ga.mean())) ** 2) + np.sum((gb - float(gb.mean())) ** 2))
        if best is None or inertia < best[0]:
            best = (inertia, (float(ga.mean()) + float(gb.mean())) / 2)
    return best[1] if best else None


def _adapt_thr_from(scores, base):
    """双峰自适应归属阈值(见 Cfg 里 spk_adapt_* 注释块)。调用方须已持 _spk_lock。

    先对窗口内可信 self 分数做双峰检测(_bimodal_boundary):
      * 检出双峰(两簇各 >= bimodal_min、簇均值差 >= bimodal_gap) -> 用簇间分界做
        归属阈值, 钳位放宽到 SPK_ADAPT_BIMODAL_CEIL。这是"多人共用同一采集端"的
        形态(实测 0.5x 与 0.8x 两簇): 陌生人段不再"够像本人就并入", 而是另立新册
        —— 正是「全场都识别成说话人1」事故的切分修复。
      * 未检出(单人连续分布) -> 退回 μ − k·σ 与设备钳位(原方案, 行为不变)。
    总开关关闭或可信样本不足 -> 原样返回 base, 行为与自适应引入前逐字节相同。
    """
    if not CFG.spk_adapt_self or len(scores) < CFG.spk_adapt_min:
        return base
    arr = np.array(scores, dtype=np.float64)
    boundary = _bimodal_boundary(arr)
    if boundary is not None:
        return min(max(boundary, CFG.spk_adapt_floor), CFG.spk_adapt_bimodal_ceil)
    return min(max(float(arr.mean()) - CFG.spk_adapt_k * float(arr.std()),
                   CFG.spk_adapt_floor), CFG.spk_adapt_ceil)


def spk_similarity(key, emb):
    """返回 (与本人基线的 cosine, 比对时的可信历史段数); 历史不足时相似度为 None。

    与"最近若干段质心"最关键的区别: 比的是**本人基线**, 而一段能不能进基线由它像不
    像本人决定 —— 不像就不进。否则轨迹会被冒名者反向占领(见上方注释), 而那正是本
    功能唯一要检出的现象。

    历史不足的唯一含义是: 这条轨迹里还没有"本人"证据。门槛因此设在 SPK_MIN_HISTORY
    (默认 2)而不是 1 —— 拿首段自身当基线必然得到 cosine=1.0, 那是假数据, 会把阈值
    标定直接带偏。样本不足时这段仍然入窗(否则永远攒不够), 只是不下发数值。
    """
    thr = CFG.spk_sim_threshold
    now = time.time()
    with _spk_lock:
        traj = _spk_traj.get(key)
        if traj is None:
            traj = {"win": deque(maxlen=CFG.spk_traj_max), "run": 0, "frozen": False, "last": now,
                    # 被基线接纳的段各自的 self 分数(μ/σ 的原料, 供第一层自适应阈值;
                    # 只装接纳段: 低分段可能是别人, 让它们进统计等于让别人的分布定自己的阈值)
                    "scores": deque(maxlen=CFG.spk_adapt_max)}
            _spk_traj[key] = traj
        prev_n = len(traj["win"])
        # self 分数进统计的门槛: 全局线与该设备**当前**自适应阈值取高者(bootstrap)。
        # 只用全局线会漏: 好麦上路人 cos≈0.5 过了 0.45 被接纳, 它的分数混进统计会把
        # μ 拉低、σ 拉大 -> 阈值跌破全局线 -> 更多路人分混入 —— 污染螺旋, 与 win
        # 被冒名者占领是同一类病, 只是发生在统计量这一侧。接纳线随统计自我收紧,
        # 一段混入后也会被 maxlen 挤出去, 不会锁死。
        gate = max(thr, _adapt_thr_from(traj["scores"], thr))
        sim = None
        if prev_n:
            base = np.mean(list(traj["win"]), axis=0)
            sim = float(np.dot(base / max(float(np.linalg.norm(base)), 1e-9), emb))

        # run = 朝"该改变状态"方向**连续**的段数: 未冻结时数低分段(攒够就冻结), 冻结时
        # 数高分段(攒够就解冻)。方向一换必须归零而不是置 1 —— 置 1 会让冻结期的低分段
        # 给高分段留个 1 的底, 少一段就解冻(实测如此), 那等于把迟滞缩短了一段。
        if sim is None:
            run = 0
        elif traj["frozen"]:
            run = traj["run"] + 1 if sim >= thr else 0
        else:
            run = traj["run"] + 1 if sim < thr else 0

        if traj["frozen"]:
            # 冻结期基线一个字都不改, 所以只有迟滞计数能把它放出来: 连续够多段像本人
            # 才算真本人回来了。冒名者达不到门槛, 因此这条不会把设备交出去。
            traj["run"] = run
            if run >= CFG.spk_unfreeze_after:
                traj["frozen"] = False
                traj["run"] = 0
                traj["win"].append(emb)
                if sim is not None and sim >= gate:
                    traj["scores"].append(sim)
        elif prev_n < SPK_MIN_HISTORY or sim is None or sim >= thr:
            # 样本不足时无条件入窗: 门槛要保护的是"已经建立的本人基线", 此刻还没有
            # 基线可言。若在这里也讲门控, 一个质量差的种子段(咳嗽/串音)会让轨迹永远
            # 攒不到 SPK_MIN_HISTORY, 甚至冻死在一个噪声向量上 —— 而那会让该参会者的
            # SpkSimSelf 从此长期为 NULL, 比误报更难发现。
            traj["run"] = 0
            traj["win"].append(emb)
            if sim is not None and sim >= gate:
                traj["scores"].append(sim)
        else:
            # 低分段一律不入库: 它就是那个冒名者, 写进去等于让轨迹跟着换人
            if run >= CFG.spk_freeze_after:
                traj["frozen"] = True
                run = 0  # 换向即归零, 否则解冻会把冻结时的计数一起算上
            traj["run"] = run
        traj["last"] = now

        if prev_n < SPK_MIN_HISTORY:
            return None, prev_n
        return sim, prev_n


def spk_device_thr(key, default=None):
    """第一层: 该采集端的自适应归属阈值(推导见 Cfg 里 spk_adapt_* 的注释块)。

    统计量只取"被本人基线接纳、且不低于该设备当前自适应阈值"的 self 分数
    (接纳规则见 spk_similarity 里的 gate; 低于线的段可能是别人, 让它们进统计
    等于让别人的分布来定自己的阈值)。

    轨迹不存在 / 可信样本不足 / 总开关关闭 -> 原样返回全局 DIAR_MATCH_THR。
    """
    base = CFG.diar_match_thr if default is None else default
    with _spk_lock:
        traj = _spk_traj.get(key)
        if traj is None:
            return base
        return _adapt_thr_from(traj["scores"], base)


def spk_prune(now=None):
    """清掉长期不活跃 / 超量的轨迹与房间说话人注册表, 返回 (TTL 淘汰数, 超额淘汰数)。

    必须有人定期调: 房间名是复用的但参会者每场都换, 不淘汰就等于每个见过的
    (房间, 人) 组合都永久占一条轨迹, 只涨不跌。
    """
    now = now if now is not None else time.time()
    cutoff = now - SPK_TRAJ_TTL
    with _spk_lock:
        stale = [k for k, t in _spk_traj.items() if t["last"] < cutoff]
        for k in stale:
            _spk_traj.pop(k, None)
        evicted = 0
        over = len(_spk_traj) - SPK_TRAJ_MAX_KEYS
        if over > 0:
            # 按最后活跃时间升序淘汰最老的, 保证正在开的会议不会被误清
            for k, _ in sorted(_spk_traj.items(), key=lambda kv: kv[1]["last"])[:over]:
                _spk_traj.pop(k, None)
                evicted += 1
        for r in [r for r, v in _room_speakers.items() if v["last"] < now - CFG.diar_ttl]:
            _room_speakers.pop(r, None)
    return len(stale), evicted


# ---- 场次级说话人注册表(spk_mode="diarize": 单采集端多人分离) ----
# 与 _spk_traj 的本质区别: 那边回答"这还是设备主人吗"(一个基线、低分即异常),
# 这边回答"这是房间里的哪个人"(多质心、每人都是正当说话人)。冒名者在第一档是
# 要丢弃的污染, 在第二档是要立册的新说话人 —— 语义相反, 两张表刻意不共用。
#
# 在线增量最近质心, 而非离线聚类(AliMeeting 评测里的 scipy 层次聚类): 流式服务
# 没有"全部段在手"的时刻。评测证明了细粒度段 + 最近质心在数据上成立(非重叠段
# 归属 ~99%), 离线聚类的两个已知病也顺手避开:
#   1) 人数多判(24 段里 23 段): 重叠段自成一簇。这里用"匹配不到已有质心才新建"+
#      重叠余量告警压制, 而不是事后 sweep 选 k。
#   2) 质心被污染: 质心只吸收与自己相似度 >= 门槛的段, 与第一档的门控教训一致。
# 进程内存、不落库: 标签只在会议内有意义, 跨会议保持身份一致需要注册环节, 是另一档
# 合规决策(存他人生物特征)。重启/淘汰后编号重排, 前端文案不可承诺跨场稳定。
#
# 键是 (房间, 场次代号) 而不是光房间名 —— 这是 2026-09-04「全场都是说话人1」事故的
# 根因之一: 房间名会被复用, 而 diar_ttl 长到 6h、会议结束又不清理, 于是新会议第一句
# 就命中上一场留下的质心, 直接被判成"说话人1", 新建分支再也不会触发。场次代号由网关
# 生成(见 participantAsrSession 的 diarEpoch), 同一场会议内所有人共用同一个值, 换新
# 一场必然是新值, 因此注册表天然按会议隔离; diar_ttl 降级成"只回收崩溃残留"的兜底。
_room_speakers = {}     # (room, epoch) -> {"list": [{"name","sum","n","last"}], "last": ts}


def diarize_key(room, epoch):
    """场次级注册表键. epoch = 网关下发的场次代号(见 start_session 的 diar_epoch)。

    旧网关不带该字段 -> 退化成 (room, ""), 等价于本修复前"按房间"的旧行为。
    同一场会议内所有参会者共用同一个 epoch, 因此多个麦克风看到的同一个人拿到同一个
    编号; 换一场必然换 epoch, 上一场的质心再也不会被这一场命中。
    """
    return (room or "", str(epoch) if epoch not in (None, "") else "")


def diarize_assign(key, label, emb, thr=None):
    """段向量归属到该场次内的某个说话人; 返回 (展示标签, 是否疑似重叠)。

    key 是 diarize_key(room, epoch) 的返回值, 不是房间名 —— 传房间名就等于把历次
    会议并成一张表(见 _room_speakers 注释里的事故)。

    thr 是本段可用的归属阈值, 由调用方经第一层设备校准(spk_device_thr)给出;
    不传则用全局 DIAR_MATCH_THR。函数内部还可能做第二层放宽(z 归一, 见下)。

    两个已知失效面, 都选"承认不确定"而不是硬判:
      重叠: 两人同时说话的段向量是混合体, 与两个质心都不远不近。判给谁都是 50%
            错误率, 所以最相似的两名差距在余量内时下发 overlap 标记(评测中判错
            几乎全部集中在这里)。
      封顶: 噪声/电视串音会不断制造新簇, diar_max_speakers 到顶后不再新建,
            后来的陌生人并入最接近的已有簇(错并 < 标签爆炸)。

    overlap 段**只借用最近质心的标签展示, 不写进质心**。原先的缺陷是这里算出了
    overlap 却照常执行"归并并平均"([2026-09 实测: 默认参数下 83% 的段被判重叠,
    等于质心长期被混合向量灌满]): 混合向量既污染归属它的簇, 也让后来真正独白的
    同一人相似度被拉低。混合段本来就是"不知道是谁", 让它参与塑造"谁"的轮廓没有道理。

    这一条修好之后, 09-04 那份会议录音用**默认参数**就能出 3 人(第三人 @02:19.6,
    与真值吻合) —— 此前"必须把 SV_SILENCE_THRESHOLD 调到 0.040 才出 3 人"其实是在
    用切分参数掩盖质心污染。污染才是根因。
    """
    if thr is None:
        thr = CFG.diar_match_thr
    now = time.time()
    with _spk_lock:
        reg = _room_speakers.get(key)
        if reg is None:
            # 该房间的第一句(本场次): 顺手丢弃这个房间**其它场次**留下的注册表。
            # 一个房间名同一时刻只可能有一场会议在跑(epoch 只在网关判定空场后才换),
            # 所以别的 epoch 一定是历史遗留 —— 当场清掉比等 diar_ttl 干脆: 既让旧会议
            # 的质心立刻失效(本事故的直接症状), 也让内存里每个房间只保留当前一册。
            for stale in [k for k in _room_speakers if k[0] == key[0] and k != key]:
                _room_speakers.pop(stale, None)
            reg = {"list": [], "last": now}
            _room_speakers[key] = reg
        sims = []
        for sp in reg["list"]:
            c = np.asarray(sp["sum"], dtype=np.float64) / max(sp["n"], 1)
            nc = float(np.linalg.norm(c))
            sims.append(float(np.dot(c / max(nc, 1e-9), emb)) if nc > 0 else -1.0)
        order = sorted(range(len(sims)), key=lambda i: -sims[i])
        best = order[0] if order else None
        # 第二层: 在册 >= 3 时做 z 归一(推导见 Cfg 里 diar_z_* 的注释块)。用"其余质心"
        # 的分数分布当参照系: best 只要比"这个人在本段里对陌生人的 typical 分数"高出
        # z_min 个 σ, 就允许归入 —— 免疫远讲/噪声造成的整体分数下沉。
        # 刻意**只放宽不收紧**: 分数被整体抬高(好麦 + 相似音色)的情况交给第一层的
        # 设备校准去抬阈值, 两层各管一个失效方向, 不在此互相打架。
        # 其余质心几乎同分(std 过小)说明参照系没有区分度, 分布本身说了不算 -> 不动。
        if CFG.diar_z_norm and best is not None and len(sims) >= 3:
            others = np.delete(np.asarray(sims, dtype=np.float64), best)
            mean_o, std_o = float(others.mean()), float(others.std())
            if std_o >= 0.02:
                relaxed = mean_o + CFG.diar_z_min * std_o
                if relaxed < thr:
                    thr = relaxed
                    log.info(f"[spk-z] {label}: cohort={len(sims)} 阈值放宽至 {thr:.3f} "
                             f"(其余质心 mean={mean_o:.3f} std={std_o:.3f})")
        overlap = bool(
            len(order) >= 2 and sims[order[0]] >= thr and sims[order[1]] >= thr - CFG.diar_ambiguous_margin
        )
        # 归属与"是否写入质心"分开判: overlap 段可以借用标签, 但不配塑造质心
        write = not overlap
        if best is None and len(reg["list"]) < CFG.diar_max_speakers:
            idx = len(reg["list"])
            reg["list"].append({"name": f"{label}·说话人{idx + 1}",
                                "sum": np.asarray(emb, dtype=np.float64).copy(), "n": 1, "last": now})
        elif best is not None and sims[best] >= thr:
            idx = best
            if write:
                sp = reg["list"][best]
                sp["sum"] = sp["sum"] + np.asarray(emb, dtype=np.float64)
                sp["n"] += 1
                sp["last"] = now
        elif len(reg["list"]) < CFG.diar_max_speakers:
            # 谁都不像 -> 新说话人。这是分离功能的正路(第 2/3 个人开口), 与第一档
            # "低分段丢弃"相反是刻意的: 那边的低分是异常, 这边的低分是新人。
            idx = len(reg["list"])
            reg["list"].append({"name": f"{label}·说话人{idx + 1}",
                                "sum": np.asarray(emb, dtype=np.float64).copy(), "n": 1, "last": now})
        else:
            idx = best if best is not None else 0
        reg["last"] = now
        name = reg["list"][idx]["name"] if reg["list"] else None
        return name, overlap


def spk_count(key):
    """本场目前识别出的说话人数; 会话尚无音频时为 0。

    刻意**只报事实, 不做推断**。曾实现过一版"可分性判定"(用归属分数的离隙/质心间距
    推断"本场能不能分开人", 判不可分就停止发标签), 在三份真实录音上被证伪 —— 质心最小
    间距与"到底几个人"根本不成单调关系:
      * 09-04      确实 3 人,   最小间距 0.335
      * 09-07      两人分不开,  最小间距 0.236
      * AliMeeting 约 4~5 人,   最小间距 0.120  ← 人数最多的一份, 间距反而最小
    而当年那版判据在 AliMeeting 上误降级 15/35 段(正确的结果被扣掉标签 + 弹出假警告)。
    任何阈值都只能在"误降级正确答案"和"漏掉真故障"之间选, 所以这里退回到能确证的那件事:
    到底注册了几个人。数量停在 1 是观察结果, 不是结论 —— 由前端把两种可能都讲给用户,
    而不是替他断言。
    """
    with _spk_lock:
        reg = _room_speakers.get(key)
        return len(reg["list"]) if reg else 0


# ============================ 会话状态 ============================

# paraformer 流式参数 (与 jitsi 一致: 当前块 600ms, encoder 6s / decoder 2.4s 上下文)
CHUNK_SIZE = [0, 10, 5]
ENC_LOOK_BACK = 10
DEC_LOOK_BACK = 4
AGG_SILENCE_TIMEOUT = float(os.getenv("AGG_SILENCE_TIMEOUT", "3.0"))  # 静音判句尾(会议场景留停顿余量)
AGG_MAX_UTTERANCE = float(os.getenv("AGG_MAX_UTTERANCE", "60.0"))     # 单句最长强制切分


def extract_delta(prev_emitted: str, new_window: str) -> str:
    """从流式 ASR 新窗口中提取相对已发出全文的新增片段 (迁移自 jitsi aggregator)"""
    if not new_window:
        return ""
    if not prev_emitted:
        return new_window
    max_k = min(len(prev_emitted), len(new_window))
    for k in range(max_k, 0, -1):
        if prev_emitted.endswith(new_window[:k]):
            return new_window[k:]
    return new_window


class ParaSession:
    """paraformer-zh-streaming: 流式推理 + delta 累积 + 静音超时句尾 + 标点"""

    def __init__(self):
        self.cache = {}
        self.emitted = ""
        self.samples = 0            # 已接收样本数(时间轴基准)
        self.utter_start_sample = 0
        self.utter_start_wall = time.time()
        self.last_text_wall = time.time()
        # 本句的原始音频(SenseVoice 那条路径由 SvSession 自己攒段, paraformer 只留文本,
        # 所以算声纹要自己留)。只保留最近 SPK_MAX_AUDIO_SEC: 声纹要的是音色, 长句里
        # 多出来的部分全是冗余, 留满 60s 等于每路白占几 MB。
        self.spk_buf = []
        self.spk_samples = 0

    def _spk_push(self, audio: np.ndarray):
        self.spk_buf.append(audio)
        self.spk_samples += len(audio)
        limit = int(SPK_MAX_AUDIO_SEC * SR)
        while self.spk_samples > limit and self.spk_buf:
            self.spk_samples -= len(self.spk_buf.pop(0))

    def _spk_take(self):
        """取出并清空本句音频(算声纹用); 句尾必须清, 否则下一句会把上一句也算进去。"""
        if not self.spk_buf:
            return None
        buf = np.concatenate(self.spk_buf)
        self.spk_buf = []
        self.spk_samples = 0
        return buf

    def feed(self, audio: np.ndarray):
        """返回 (partial 累积全文 或 None, final段 或 None)"""
        final = self._check_timeout_locked()
        if final is not None:
            # 声纹音频必须在 push 本帧**之前**取: 此刻 buf 里正好是刚结束那句的音频
            final["audio"] = self._spk_take()
        self._spk_push(audio)
        m = get_streaming_model()
        res = m.generate(
            input=audio,
            cache=self.cache,
            is_final=False,
            chunk_size=CHUNK_SIZE,
            encoder_chunk_look_back=ENC_LOOK_BACK,
            decoder_chunk_look_back=DEC_LOOK_BACK,
            use_itn=True,
        )
        text = res[0].get("text", "") if res else ""
        self.samples += len(audio)
        partial = None
        if text:
            self.emitted += extract_delta(self.emitted, text)
            self.last_text_wall = time.time()
            partial = self.emitted
        return partial, final

    def _check_timeout_locked(self):
        now = time.time()
        if not self.emitted:
            return None
        silence = now - self.last_text_wall
        dur = now - self.utter_start_wall
        if silence >= AGG_SILENCE_TIMEOUT or dur >= AGG_MAX_UTTERANCE:
            return self._pop_final(now)
        return None

    def _pop_final(self, now: float):
        text = apply_hotwords(add_punctuation(self.emitted))
        seg = {
            "text": text,
            "start": self.utter_start_sample / SR,
            "end": self.samples / SR,
        }
        self.emitted = ""
        self.utter_start_sample = self.samples
        self.utter_start_wall = now
        self.last_text_wall = now
        return seg

    def on_timer(self):
        seg = self._check_timeout_locked()
        # 会议场景下 paraformer 的 final 绝大多数由这里产生(说话停顿后模型不再返文本,
        # 靠定时收尾), 所以这条路径同样要带音频, 否则声纹会漏掉最常见的情况。
        if seg is not None:
            seg["audio"] = self._spk_take()
        return seg

    def flush(self):
        """end_session: is_final 冲刷 + 收尾 final"""
        try:
            m = get_streaming_model()
            res = m.generate(
                input=np.zeros(1600, dtype=np.float32),
                cache=self.cache,
                is_final=True,
                chunk_size=CHUNK_SIZE,
                encoder_chunk_look_back=ENC_LOOK_BACK,
                decoder_chunk_look_back=DEC_LOOK_BACK,
                use_itn=True,
            )
            text = res[0].get("text", "") if res else ""
            if text:
                self.emitted += extract_delta(self.emitted, text)
        except Exception as e:
            log.warning(f"paraformer flush 失败: {e}")
        if not self.emitted:
            return None
        seg = self._pop_final(time.time())
        # end_session 收尾这句同样要带上音频(这条路径不走 feed, 没有 _check_timeout_locked)
        if seg is not None:
            seg["audio"] = self._spk_take()
        return seg


class SvSession:
    """SenseVoiceSmall: 能量 VAD 段批累积 -> 整段 API 识别

    攒段有两套判定, 由 SV_FRAME_VAD 切换(置 0 即回到历史行为, 供线上出问题时不改代码回退):

      * 关闭(历史行为): 能量按**整个 chunk(600ms)的平均 RMS** 判, 落刀点 = 当前 chunk 末尾,
        切完清空缓冲。
      * 打开(默认): 能量下推到 SV_FRAME_MS 的**帧**粒度, 停说阈值按最近若干秒的噪声底自适应,
        起说/停走双阈值迟滞; 落刀点 = 句尾静音的起始帧(+SV_TAIL_MARGIN_SEC 的气音余量),
        且切点之后**未消费的样本留在缓冲里给下一段**(而不是被丢掉或并进上一段)。

    不变式(两条路共用): self.pcm 恰好覆盖绝对样本区间 [self.seg_start_sample, self.samples)。
    self.samples 是累计送入量、只前进, 所以段内游标一律用绝对样本位置换算, 不要拿它当段内偏移。
    """

    def __init__(self):
        self.pcm = np.array([], dtype=np.float32)
        self.samples = 0
        self.seg_start_sample = 0
        self.last_speech_wall = time.time()
        # 以下仅帧级路径使用; SV_FRAME_VAD=0 时全部为空, 不改变历史行为也不占内存
        self.seg_has_speech = False          # 本段是否已经开过口(起始静音不缓存)
        self.speaking = False                # 双阈值迟滞的当前态
        self.silence_start = None            # 本轮"低于停说阈值"的第一帧的绝对位置
        self._carry = np.array([], dtype=np.float32)   # 不足一帧的余数样本
        self._carry_abs0 = 0                 # _carry[0] 的绝对样本位置
        self._noise = deque(maxlen=max(8, int(SV_NOISE_WINDOW_SEC * SR / SV_FRAME_SAMPLES)))

    def _frames(self, audio, start_abs):
        """把新到样本切成整帧, 返回 [(帧绝对起点, rms)]; 余数留到下一次。

        刻意维护 _carry 而不是对每块音频独立分帧: chunk 长度若不是帧长的整数倍, 逐块独立
        分帧会让帧网格来回错位, 判出的"静音起始点"就不是同一个时间点。
        """
        if self._carry.size:
            buf = np.concatenate([self._carry, audio])
            base = self._carry_abs0
        else:
            buf, base = audio, start_abs
        n = len(buf) // SV_FRAME_SAMPLES
        if n <= 0:
            self._carry, self._carry_abs0 = buf, base
            return []
        rms = np.sqrt(np.mean(buf[: n * SV_FRAME_SAMPLES].reshape(n, SV_FRAME_SAMPLES) ** 2, axis=1))
        self._carry = np.array(buf[n * SV_FRAME_SAMPLES:], copy=True)
        self._carry_abs0 = base + n * SV_FRAME_SAMPLES
        return [(base + k * SV_FRAME_SAMPLES, float(r)) for k, r in enumerate(rms)]

    def _thresholds(self):
        """返回 (停说阈值, 起说阈值), 都落在"噪声底 -> 语音电平"这条区间内取位。

        刻意**不是**"噪声底 × 倍数"那种形式。倍数式在连续说话的窗口里会失效: 那时低分位本身
        就是语音电平, 乘出来的阈值高于语音 -> 下一句永远越不过起说线, 而越不过起说线的音频会被
        当作"起始静音"丢弃(见 feed 里 seg_has_speech 那条分支), 症状是字幕整段整段地消失。
        改成在两个分位之间插值, 从构造上保证 起说阈值 < 语音电平 < 停说阈值之上的噪声不会误触发。

        实测两份会议室录音的语音帧 p50 分别是 0.0319 与 0.0674(相差 2.1 倍), 历史那个绝对阈值
        0.025 在前者上只剩 2.1dB 余量 —— 这正是它必须按设备校准的原因。插值口径下同一组参数
        对两份录音都落在各自区间的中段, 不再需要逐台调。
        """
        # 证据不足(还没攒够历史 / 窗口内几乎无动态)时, 一律退回**历史那一对照常工作的一对阈值**:
        # 起说用宽松的 SV_SPEECH_THRESHOLD, 停说用 SV_SILENCE_THRESHOLD。这里刻意不给
        # base*SV_SPEECH_HYST —— 那样算出的起说线可能**高于**实际语音电平(轻语设备、
        # 或整窗都是同一电平的连续发言), 于是永远触发不了开口, 而那一段音频会被当作
        # 起始静音丢弃, 症状是"字幕整段整段地消失"。宁可少切(顶多退化成 15s 硬切),
        # 也不能把用户说过的话丢掉 —— 少切可读, 丢字不可恢复。
        fallback = (max(SV_SILENCE_FLOOR, SV_SILENCE_THRESHOLD), SV_SPEECH_THRESHOLD)
        if len(self._noise) < max(8, int(SV_NOISE_MIN_SEC * SR / SV_FRAME_SAMPLES)):
            return fallback
        a = float(np.percentile(self._noise, SV_NOISE_PERCENTILE))            # 噪声底
        b = float(np.percentile(self._noise, SV_LOUD_PERCENTILE))             # 语音电平
        if b < a * SV_DYNAMIC_MIN:
            return fallback          # 分不清噪声与语音: 无自适应依据
        # 两阈值都取自 (a, b) 区间内: 停说在 35% 处、起说在 55% 处, 且起说再被 b*CAP 封顶,
        # 保证"真实语音一定越得过起说线"。因入口已有 b >= a*SV_DYNAMIC_MIN 这道门,
        # 0.55 分位点必然高于 0.35 分位点(最坏 a=b/3 时 base<=0.68b < 0.9b), 迟滞方向不会反。
        base = max(SV_SILENCE_FLOOR, a + (b - a) * SV_SILENCE_POS)
        hi = min(a + (b - a) * SV_SPEECH_POS, b * SV_SPEECH_CAP)
        return base, hi

    def _align_start(self, abs0):
        """把段起点(与 pcm 头)一起推进到绝对样本位置 abs0; 不回退, 越界自动夹住。"""
        drop = max(0, min(abs0 - self.seg_start_sample, self.pcm.size))
        if drop:
            self.pcm = self.pcm[drop:]
            self.seg_start_sample += drop

    def feed(self, audio: np.ndarray):
        """返回 (processing, (segment, start_sec, end_sec) 或 None)"""
        now = time.time()

        if not SV_FRAME_VAD:
            energy = float(np.sqrt(np.mean(audio**2))) if audio.size else 0.0
            is_silence = energy < SV_SILENCE_THRESHOLD
            has_speech = energy >= SV_SPEECH_THRESHOLD
            if self.pcm.size == 0:
                if not has_speech:
                    self.samples += len(audio)
                    return False, None   # 起始静音不缓存
                self.seg_start_sample = self.samples
                self.last_speech_wall = now
            self.pcm = np.concatenate([self.pcm, audio])
            self.samples += len(audio)
            if not is_silence:
                self.last_speech_wall = now
            buf_dur = len(self.pcm) / SR
            silence_elapsed = now - self.last_speech_wall
            should_emit = (
                is_silence and silence_elapsed >= SV_SILENCE_DURATION and buf_dur > 0.5
            ) or buf_dur >= SV_MAX_BUFFER
            if not should_emit:
                return (has_speech and buf_dur > 0.5), None
            segment = self.pcm
            self.pcm = np.array([], dtype=np.float32)
            return False, (segment, self.seg_start_sample / SR, self.samples / SR)

        frames = self._frames(audio, self.samples)
        self.pcm = np.concatenate([self.pcm, audio])
        self.samples += len(audio)

        base, hi = self._thresholds()
        # 句尾已被下一句语音"追认"的位置(见 else 分支的注释)。必须在帧循环里认, 不能等到
        # 循环结束后再看"当前静音累计了多久": 网关按 600ms 一块喂, 而达标线是 0.8s ——
        # 一段 0.8~0.9s 的停顿在停顿所在的那一块结束时只累计到 ~0.6s, 下一块开头的语音帧
        # 会先把 silence_start 清空, 于是这刀永远落不下去。历史上"攒段几乎只能靠 15s 硬切"
        # 的真正原因就在这里, 光把判定粒度降到帧级并不足以修好它。
        pending = None
        for abs0, r in frames:
            self._noise.append(r)
            if not self.speaking:
                if r >= hi:
                    self.speaking = True
                    self.silence_start = None
                    self.last_speech_wall = now
                    if not self.seg_has_speech:
                        self._align_start(max(self.seg_start_sample,
                                              abs0 - int(SV_SPEECH_LEAD_IN_SEC * SR)))
                        self.seg_has_speech = True
            elif r < base:
                if self.silence_start is None:
                    self.silence_start = abs0
            else:
                if self.silence_start is not None and pending is None \
                        and (abs0 - self.silence_start) / SR >= SV_SILENCE_DURATION:
                    pending = self.silence_start
                    # 刻意不把 speaking 置回 False: 一旦置回, 本块里后面的语音帧会走起说分支,
                    # 那里的 _align_start 会把段起点推到 pending 之后, 这一刀就白认了。
                self.silence_start = None
                self.last_speech_wall = now

        if pending is not None:
            # 追认到的句尾属于**上一段**, 而本段起点得从下一句重新算: 先把起点推到句尾之后,
            # 再按正常流程切出上一段(否则 _align_start 会把下一句的字头当起始静音裁掉)。
            start_of_next = pending
            cut = min(self.samples, start_of_next + int(SV_TAIL_MARGIN_SEC * SR))
            i = max(0, min(cut - self.seg_start_sample, self.pcm.size))
            s0 = self.seg_start_sample
            if i >= 1 and (cut - s0) / SR >= SV_MIN_EMIT_DURATION:
                segment = self.pcm[:i]
                self.pcm = np.array(self.pcm[i:], copy=True)
                self.seg_start_sample = s0 + i
                # 切点之后已经说过的那句仍在缓冲里, 状态保持"在说话", 不再重新等起说线
                self.seg_has_speech = True
                self.speaking = True
                self.silence_start = None
                self.last_speech_wall = now
                return False, (segment, s0 / SR, (s0 + i) / SR)
            # 太短不值得单独成段: 把下一句并进来(静音已被 pending 认定过, 这里继续攒)
            self.seg_has_speech = True
            self.speaking = True
            self.silence_start = None

        if not self.seg_has_speech:
            # 还没开口: 只保留最近 SV_LEAD_RING_SEC 当 pre-roll, **不是**整块丢弃。
            # 丢得多有害(丢字不可恢复), 留得多无害(段首那点静音在开口那一帧会被 _align_start
            # 裁到只剩 SV_SPEECH_LEAD_IN_SEC, 而从未开口的缓冲里也不会切出段来)。
            keep = int(SV_LEAD_RING_SEC * SR)
            if self.pcm.size > keep:
                self._align_start(self.samples - keep)
            return False, None

        cut = None
        if self.silence_start is not None:
            silence_run = (self.samples - self.silence_start) / SR
            if silence_run >= SV_SILENCE_DURATION:
                cand = min(self.samples, self.silence_start + int(SV_TAIL_MARGIN_SEC * SR))
                # 候选段太短就先不切, 等下一句并进来; 但静音已经攒太久则照常切出去(内容优先)
                if (cand - self.seg_start_sample) / SR >= SV_MIN_EMIT_DURATION \
                        or silence_run >= SV_MAX_TRAILING_SILENCE:
                    cut = cand

        buf_dur = (self.samples - self.seg_start_sample) / SR
        if cut is None:
            if buf_dur < SV_MAX_BUFFER:
                return (buf_dur > 0.5), None
            cut = self.samples   # 顶到上限的长发言: 切在当前位置(与历史行为一致)

        i = max(0, min(cut - self.seg_start_sample, self.pcm.size))
        if i < 1:
            return (buf_dur > 0.5), None
        segment = self.pcm[:i]
        # 切点之后的样本(那段句尾静音)留给下一段, 下一句开口那一帧再把它裁掉
        self.pcm = np.array(self.pcm[i:], copy=True)
        s0 = self.seg_start_sample
        self.seg_start_sample = s0 + i
        self.seg_has_speech = False
        self.speaking = False        # 句尾即停说态, 等下一次越过起说阈值
        self.silence_start = None
        self.last_speech_wall = now
        return False, (segment, s0 / SR, (s0 + i) / SR)

    def tail(self):
        if SV_FRAME_VAD and not self.seg_has_speech:
            return None   # 缓冲里只剩句尾静音, 送过去只会被 speech_ratio 判成噪声片段
        segment, s, e = self.pcm, self.seg_start_sample / SR, self.samples / SR
        self.pcm = np.array([], dtype=np.float32)
        if len(segment) < SR * 0.3:
            return None
        return (segment, s, e)


def sv_recognize_filter(segment):
    """帧级语音占比过滤 + API 识别 + 去 emoji + 幻觉过滤; 返回文本或 None"""
    if len(segment) < SR * SV_MIN_SEGMENT_DURATION:
        return None
    frame = int(SR * 0.03)
    n = len(segment) // frame
    if n > 0:
        frames = segment[: n * frame].reshape(n, frame)
        rms = np.sqrt(np.mean(frames**2, axis=1))
        speech_ratio = float(np.sum(rms >= SV_SPEECH_THRESHOLD) / n)
    else:
        speech_ratio = 0.0
    seg_rms = float(np.sqrt(np.mean(segment**2))) if segment.size else 0.0
    if seg_rms < SV_MIN_SEGMENT_ENERGY or speech_ratio < SV_MIN_SPEECH_RATIO:
        log.info(
            f"[SenseVoice] 低语音占比片段跳过 rms={seg_rms:.4f} ratio={speech_ratio:.2f} "
            f"(阈值 rms>={SV_MIN_SEGMENT_ENERGY} ratio>={SV_MIN_SPEECH_RATIO})"
        )
        return None
    text = call_sensevoice_api(segment)
    if not text:
        return None
    text = SV_EMOJI_RE.sub("", text).strip()
    clean = SV_PUNCT_RE.sub("", text).strip()
    if len(clean) < SV_MIN_TEXT_LENGTH:
        return None
    if len(clean) <= 5 and any(kw in clean for kw in SV_HALLUCINATION_KEYWORDS):
        log.info(f"[SenseVoice] 幻觉碎片过滤: '{clean}'")
        return None
    if _is_en_filler_fragment(text):
        log.info(f"[SenseVoice] 英文应答碎片过滤: '{text}'")
        return None
    return apply_hotwords(text)


# ============================ WebSocket 服务 ============================

# funasr 模型推理串行化(单线程保证顺序 + 模型线程安全); SenseVoice API 是 I/O 用独立池
_infer_ex = ThreadPoolExecutor(max_workers=1, thread_name_prefix="funasr")
_sv_ex = ThreadPoolExecutor(max_workers=4, thread_name_prefix="sv-api")
# 声纹必须再单独一个池, 两个都不能复用:
#   - _infer_ex 是 max_workers=1, 这个"单线程"是 paraformer 流式 cache 的顺序与线程安全
#     保证; 声纹塞进去等于跟 ASR 抢同一把串行锁, 单次只有 ~16ms 但每句都要一次,
#     会议高峰期会排在识别后面堆积, 直接体现为字幕延迟。
#   - _sv_ex 是 max_workers=4 且为 SenseVoice 的 HTTP I/O 而开; CAM++ 是 CPU 推理,
#     并发调用同一个模型实例不安全。
# CAM++ 与 paraformer 不共享任何 cache, 只需串行于自身。
_spk_ex = ThreadPoolExecutor(max_workers=1, thread_name_prefix="spk")

# 算声纹最多用语音段的这截(取中段): CAM++ 是"整段一个向量"的模型, 60s 长句子里
# 混着停顿、呼吸、甚至别人插话, 全喂进去得到的向量反而更糊。
SPK_MAX_AUDIO_SEC = float(os.getenv("SPK_MAX_AUDIO_SEC", "10.0"))

sessions = {}          # sid -> {"ws", "kind", "st", "model", "label", "spk_key"}
sessions_lock = threading.Lock()
# 进程启动时刻(模块导入即记录, 含模型预热), 供 /health 报 uptimeSec
_STARTED_AT = time.monotonic()
# 收到退出信号后置真: 让 /readyz 先转红, 编排系统停止把新会话派过来, 而 /health(存活)
# 保持 200 直到进程真的退完 —— 关闭中重启一个正在收尾的进程只会丢掉在途转写。
_SHUTTING_DOWN = False

# ---- Phase 5.4: Prometheus 指标 ----
#
# 手写而不是引入 prometheus_client: 本服务只有个位数指标, 而多一个依赖就多一条
# "CPU 版镜像里为什么有 Prometheus 客户端"的疑问; gateway / token-service 的 /metrics
# 也都是手写的, 三处共用同一套约定(值必须有限、counter 单调、标签只用固定枚举)。
#
# 标签**只允许代码里的固定枚举**: 房间名/参会者/模型名等外部输入一律先归一化再进标签,
# 否则时间序列随会议数无界增长(Prometheus 的高基数事故)。
_metrics_lock = threading.Lock()
_counters = {}       # (name, labels) -> float
_observations = {}   # (name, labels) -> [sum, count]
_helps = {}          # name -> HELP 文本(首次登记时带上, 渲染时统一输出)


def metric_inc(name, labels="", by=1, help_text=""):
    with _metrics_lock:
        if help_text and name not in _helps:
            _helps[name] = help_text
        key = (name, labels)
        cur = _counters.get(key, 0.0) + float(by)
        _counters[key] = cur if math.isfinite(cur) else 0.0


def metric_observe(name, seconds, labels=""):
    """时长观测 -> _sum / _count 两条 counter(不算分位数: 桶宽在没数据前先定都是猜)"""
    s = float(seconds)
    if not math.isfinite(s) or s < 0:
        return
    with _metrics_lock:
        acc = _observations.setdefault((name, labels), [0.0, 0])
        acc[0] += s
        acc[1] += 1


def _sample(name, labels, value):
    v = float(value)
    return "{0}{1} {2}".format(
        name, "{%s}" % labels if labels else "", v if math.isfinite(v) else 0.0
    )


def render_metrics(gauges):
    """gauges: [(name, help, value, labels)] —— 由探针现算(会话数等), 不长期持有。

    同名多标签(如 model_loaded 的三种模型)必须共享一份 HELP/TYPE: 重复声明会被
    promtool 判为格式错误, 部分严格抓取端会直接拒绝整份文本。
    """
    out = []
    emitted = set()

    def header(name, help_text, mtype):
        if name in emitted:
            return
        emitted.add(name)
        out.append(f"# HELP {name} {help_text}")
        out.append(f"# TYPE {name} {mtype}")

    for name, help_text, value, labels in gauges:
        header(name, help_text, "gauge")
        out.append(_sample(name, labels, value))
    with _metrics_lock:
        helps = dict(_helps)
        items = sorted(_counters.items())
        obs = sorted(_observations.items())
    for (name, labels), value in items:
        header(name, helps.get(name, "Cumulative count."), "counter")
        out.append(_sample(name, labels, value))
    for (name, labels), (total, count) in obs:
        for full, val in ((name + "_sum", total), (name + "_count", count)):
            header(full, f"{helps.get(name, 'Duration observations.')} ({'sum' if full.endswith('_sum') else 'count'}).", "counter")
            out.append(_sample(full, labels, val))
    return "\n".join(out) + "\n"


# 线程池 -> 指标里的池名。显式登记而不是读 ex._thread_name_prefix(私有属性, 随版本漂移):
# 池名是对运维有意义的固定枚举, 值得写死在这里。
_POOL_NAMES = {_infer_ex: "funasr", _sv_ex: "sv_api", _spk_ex: "spk"}

# final 段的模型标签: 与 sessions_total 同一套枚举(sensevoice / paraformer),
# 两条指标必须能直接相除(丢段率 = sv_api_errors / final{model="sensevoice"}),
# 标签口径不一致就等于算不出来。
FINAL_HELP = "Transcript segments produced (final), by engine kind."


def metric_final(sess):
    # 用 .get 而不是 sess["kind"]: 本函数在 attach_spk_self 里被调用, 而那里的 sess
    # 允许是"只有 spk_key 的精简 dict"(测试与部分调用路径就是这样)。指标是旁路观测,
    # 它一旦能抛 KeyError 就会把一段本该发出去的字幕连带丢掉 —— 观测永远不该影响被观测
    # 的东西。取不到 kind 就归 unknown, 顶多这一条标签不准, 不该整段没了。
    kind = sess.get("kind")
    metric_inc(
        "livekit_asr_final_segments_total",
        'model="sensevoice"' if kind == "sv" else 'model="paraformer"' if kind == "para" else 'model="unknown"',
        help_text=FINAL_HELP,
    )


async def run_infer(ex, fn, *args):
    # 计的是"排队 + 执行"的总时长(不是纯执行): 对 max_workers=1 的 funasr 池, 排队时间
    # 才是字幕延迟的直接来源 —— 单看执行耗时会显示一切正常, 而用户看到的是字幕慢半拍。
    pool = _POOL_NAMES.get(ex, "other")
    started = time.monotonic()
    try:
        return await asyncio.get_running_loop().run_in_executor(ex, fn, *args)
    finally:
        metric_observe("livekit_asr_infer_duration_seconds", time.monotonic() - started, f'pool="{pool}"')

async def send(ws, obj):
    try:
        await ws.send(json.dumps(obj, ensure_ascii=False))
    except Exception:
        pass


async def _timer_loop():
    """paraformer 静音超时句尾检测(会议场景说话停顿时模型不再返回文本, 需定时收尾)"""
    ticks = 0
    while True:
        await asyncio.sleep(0.5)
        ticks += 1
        # 轨迹/注册表清理: 总闸或 diarize 请求任一成立都要跑(注册表只在 diarize 下有内容,
        # 但 diarize 可以不走 SPK_ENABLED, 见 get_spk_model)
        if (CFG.spk_enabled or _spk_requested) and ticks % 120 == 0:  # 每分钟一次, 成本可忽略
            try:
                stale, evicted = spk_prune()
                if stale or evicted:
                    log.info(f"[spk] 轨迹清理: TTL 过期 {stale}, 超量淘汰 {evicted}")
            except Exception as e:  # noqa: BLE001
                log.warning(f"[spk] 轨迹清理失败(忽略): {e}")
        for sid, sess in list(sessions.items()):
            if sess.get("kind") != "para":
                continue
            try:
                seg = await run_infer(_infer_ex, sess["st"].on_timer)
                if seg and seg.get("text"):
                    # 必须过 attach_spk_self: 它会 pop 掉 audio(numpy 数组), 否则下面的
                    # send -> json.dumps 直接抛 TypeError, 这句 final 就丢了
                    await attach_spk_self(sess, seg)
                    await send(sess["ws"], {"segments": [seg]})
                    log.info(f"[agg-final] {sid} {sess.get('label')}: '{seg['text'][:60]}'")
            except Exception as e:
                log.warning(f"timer check {sid} 失败: {e}")


async def attach_spk_self(sess, seg):
    """给 final 段补声纹字段, 并剔除内部用的 audio 字段。

    audio 必须在任何分支下都被 pop 掉: 它是 numpy 数组, 一旦跟着 send() 走 json.dumps
    会直接抛 TypeError, 把这条 final 整个丢掉(字幕少一句)。所以放在函数第一行、
    在所有提前 return 之前。

    只算一次 embedding 同时喂两件事: self 相似度(第一档)与房间内归属(第二档)。
    CAM++ 实测 ~16ms/2s, 算两遍是白付一倍延迟, 而这两个数出自同一个向量才是自洽的。

    顺带在这里计一次 final: para 的 feed/on_timer/flush 与 sv 的切段/tail 共五条出点
    都必须经过本函数(它负责 pop 掉 audio, 漏过一次那条 final 就会在 json.dumps 处抛
    TypeError), 所以它是"这段真的产出了"的结构性必经点 —— 比在五处各自埋点更不容易漏。
    """
    audio = seg.pop("audio", None)
    metric_final(sess)
    if audio is None or not sess.get("spk_key"):
        return
    key = sess["spk_key"]
    want_diar = sess.get("spk_mode") == "diarize"
    # 生效条件与 get_spk_model 保持一致: 总闸开, 或本会话显式请求了 diarize
    if not (CFG.spk_enabled or want_diar):
        return
    if len(audio) < int(CFG.spk_min_dur * SR):
        # 太短不出向量: 不是"算不出", 而是算出来的数没有解释力 —— 分不清"换了人"
        # 和"本人只说了半句话", 放进观测数据里只会把阈值往错的方向带。两档共用这一个门槛。
        return
    try:
        emb = await run_infer(_spk_ex, compute_spk_embedding, spk_mid_slice(audio))
        if emb is None:
            return
        sim, n = spk_similarity(key, emb)
        if sim is not None:
            seg["spk_sim_self"] = round(sim, 4)
            # 每次 final 一条: 这批数值就是阈值标定的原始数据, 事后从库里查不如当场留下
            log.info(f"[spk-self] {sess.get('label')} sim={sim:.3f} n={n} '{seg.get('text', '')[:30]}'")
        if want_diar:
            # 注册表键用 sess["diar_key"] = (房间, 场次), 不是 spk_key: 后者按
            # (房间, 参会者) 归并本人基线, 是**跨会议延续**的(同一人下次开会还能被认成
            # 本人), 而说话人编号只在会议内有意义。两者混用会连带改掉第一档的行为。
            # 归属阈值先过第一层设备校准(该采集端自己的 self 分数分布), 函数内部
            # 还可能再过第二层 z 归一按段放宽; 两者都不满足条件时退回全局 DIAR_MATCH_THR。
            thr = spk_device_thr(key)
            name, overlap = diarize_assign(sess["diar_key"], sess.get("label") or "", emb, thr)
            if name:
                seg["spk_label"] = name
                if overlap:
                    seg["spk_overlap"] = True
                log.info(f"[spk-diar] {sess.get('label')} -> {name} thr={thr:.3f}"
                         f"{' (疑似重叠)' if overlap else ''} '{seg.get('text', '')[:30]}'")
            # 说话人数只在**变化**时下发(前端拿它做"目前识别出 N 人"的提示)。
            # 刻意不推断"能不能分开发言人" —— 见 spk_count 注释里那三条实测数据。
            n_spk = spk_count(sess["diar_key"])
            if n_spk != sess.get("spk_n"):
                sess["spk_n"] = n_spk
                await send(sess["ws"], {"spk_count": n_spk})
    except Exception as e:  # noqa: BLE001 - 观测项失败不能影响字幕下发
        log.warning(f"[spk] 相似度计算异常(忽略): {e}")


async def handle_conn(ws):
    sid = uuid.uuid4().hex[:12]
    sess = None
    log.info(f"session {sid} 已连接")
    try:
        async for raw in ws:
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            action = msg.get("action")

            if action == "start_session":
                model = msg.get("asr_model") or "paraformer-zh-streaming"
                kind = "sv" if model == "SenseVoiceSmall" else "para"
                # 非 SenseVoice 一律走 paraformer(见 kind 判定), 于是拼错的模型名会
                # **静默变成 paraformer** —— 用户选了别的模型却毫无察觉, 只在字幕里
                # 留下 model=xxx 与实测不符。这里必须出声, 否则这类问题只能靠翻日志比对
                # 才发现(2026-09-04 排查会议内切模型不生效时就是这么绕的)。
                # 空值不告警: 旧客户端不带 asr_model, 走的是文档化的默认模型。
                if model not in KNOWN_ASR_MODELS:
                    log.warning(
                        f"未知 asr_model={model!r}, 已降级为 paraformer-zh-streaming"
                        f"(可选: {sorted(KNOWN_ASR_MODELS)})"
                        f" room={msg.get('room')} participant={msg.get('participant')}"
                    )
                want_diar = msg.get("spk_mode") == "diarize"
                global _spk_requested
                if want_diar and not _spk_requested:
                    _spk_requested = True   # 见 get_spk_model: 显式请求可越过 SPK_ENABLED
                st = (SvSession() if kind == "sv" else ParaSession())
                sess = {
                    "kind": kind,
                    "st": st,
                    "model": model,
                    "label": msg.get("speaker_name") or msg.get("participant") or "",
                    "ws": ws,
                    # 声纹轨迹按 (房间, 参会者) 归并, 见 _spk_traj 注释
                    "spk_key": spk_key(msg.get("room"), msg.get("participant")),
                    # 说话人注册表按 (房间, 场次) 归并, 见 _room_speakers 注释。
                    # diar_epoch 由网关生成(同一场会议内全员相同, 换一场必不同);
                    # 缺字段时退化为 (房间, "") = 本修复前的按房间行为。
                    "diar_key": diarize_key(msg.get("room"), msg.get("diar_epoch")),
                    # 会话级声纹模式: 缺省 "self" 保证旧网关(不发该字段)行为不变
                    "spk_mode": "diarize" if want_diar else "self",
                }
                with sessions_lock:
                    sessions[sid] = sess
                # 标签用 kind 而不是原始 model 字符串: 后者来自网关(最终来自浏览器),
                # 拼错/新增取值都会让标签集合无界增长。真实模型名不一致的情况已有上面的
                # "未知 asr_model" 告警覆盖, 不必靠指标标签留证据。
                metric_inc(
                    "livekit_asr_sessions_total",
                    f'model="{"sensevoice" if kind == "sv" else "paraformer"}"',
                    help_text="ASR sessions started, by engine kind.",
                )
                log.info(
                    f"session {sid} start model={model} room={msg.get('room')}"
                    f" participant={msg.get('participant')} spk_mode={sess['spk_mode']}"
                    f" epoch={sess['diar_key'][1] or '(未提供)'}"
                )
                await send(ws, {"session_started": True, "session_id": sid})

            elif action == "audio_chunk":
                if not sess:
                    continue
                b64 = msg.get("audio")
                if not b64:
                    continue
                audio = np.frombuffer(base64.b64decode(b64), dtype=np.int16).astype(np.float32) / 32768.0

                if sess["kind"] == "para":
                    partial, final = await run_infer(_infer_ex, sess["st"].feed, audio)
                    if partial:
                        await send(ws, {"text": partial})
                    if final and final.get("text"):
                        await attach_spk_self(sess, final)
                        await send(ws, {"segments": [final]})
                        log.info(f"[para-final] {sid} {sess['label']}: '{final['text'][:60]}'")
                else:
                    processing, fin = await run_infer(_infer_ex, sess["st"].feed, audio)
                    if processing:
                        await send(ws, {"processing": True})
                    if fin:
                        segment, s, e = fin
                        text = await run_infer(_sv_ex, sv_recognize_filter, segment)
                        if text:
                            # 直接在要下发的 seg 上挂 audio 再算: attach 会 pop 掉 audio
                            # 并就地写 spk_sim_self, 不需要再搬一次字段
                            seg = {"text": text, "start": s, "end": e, "audio": segment}
                            await attach_spk_self(sess, seg)
                            await send(ws, {"segments": [seg]})
                            log.info(f"[sv-final] {sid} {sess['label']}: '{text[:60]}'")

            elif action == "end_session":
                segments = []
                if sess:
                    if sess["kind"] == "para":
                        seg = await run_infer(_infer_ex, sess["st"].flush)
                        if seg and seg.get("text"):
                            await attach_spk_self(sess, seg)
                            segments.append(seg)
                    else:
                        t = sess["st"].tail()
                        if t:
                            segment, s, e = t
                            text = await run_infer(_sv_ex, sv_recognize_filter, segment)
                            if text:
                                seg = {"text": text, "start": s, "end": e, "audio": segment}
                                await attach_spk_self(sess, seg)
                                segments.append(seg)
                await send(ws, {
                    "transcript": " ".join(s["text"] for s in segments),
                    "segments": segments,
                    "session_id": sid,
                })
                with sessions_lock:
                    sessions.pop(sid, None)
                sess = None
                log.info(f"session {sid} end_session 完成 segments={len(segments)}")

    except Exception as e:
        log.warning(f"session {sid} 连接异常: {e}")
    finally:
        with sessions_lock:
            sessions.pop(sid, None)
        log.info(f"session {sid} 已断开")


async def _shutdown(server, timer_task):
    """优雅关闭: 停监听 -> 给在途会话发 1001 关闭帧 -> 取消后台循环 -> 收线程池。

    为什么要显式做: 服务被 kill(docker stop / stop-all.sh / logrotate 后重启)时,
    若不关 ws, audio-gateway 侧只能等到自己那条 WS 超时才感知, 期间该参会者的
    新会话全部堆积; 线程池不 shutdown 则推理线程会悬挂拖慢退出。
    """
    log.info("收到退出信号, 开始优雅关闭…")
    server.close()
    try:
        await server.wait_closed()
    except Exception as e:  # noqa: BLE001 - 收尾失败不该阻止退出
        log.warning(f"server.wait_closed 异常(忽略): {e}")

    with sessions_lock:
        pending = list(sessions.items())
    for sid, sess in pending:
        ws = sess.get("ws")
        if ws is None:
            continue
        try:
            await ws.close(code=1001, reason="server shutting down")
        except Exception as e:  # noqa: BLE001
            log.warning(f"session {sid} 关闭异常(忽略): {e}")
    if pending:
        log.info(f"已关闭 {len(pending)} 个在途 ASR 会话")

    timer_task.cancel()
    # cancel_futures 只能丢弃**尚未开始**的排队任务。已经在线程里跑起来的推理/模型加载
    # 取消不掉, 且 ThreadPoolExecutor 的 worker 是非守护线程 —— 解释器退出前(atexit)
    # 仍会 join 它。所以最坏退出时间 = 一次推理/一次模型加载的耗时(实测预热期被 kill 约 10s),
    # 这是可接受的下界: 硬杀会连累 audio-gateway 那侧的会话无法正常收尾。
    for ex in (_infer_ex, _sv_ex, _spk_ex):
        try:
            ex.shutdown(wait=False, cancel_futures=True)
        except TypeError:  # Python < 3.9 无 cancel_futures
            ex.shutdown(wait=False)

    log.info("已优雅退出")


# ---------------------------------------------------------------------------
# 存活探针: 与 WebSocket 同端口挂一个 HTTP GET /health
#
# websockets 的 process_request 钩子在**握手之前**收到所有请求, 返回 Response 即直接
# 应答、不进入 WebSocket 流程; 返回 None 才继续握手。所以_plain HTTP 探针和 WS 连接
# 可以共用 18891 这一个端口, 不必为探针另开端口(也就无需改网关配置/防火墙)。
#
# 两个实测踩到的坑(websockets 15.0.1, 与旧版文档不同):
#   1. connection.respond() 是**同步**方法(内部走 protocol.reject), 不是协程。
#      `return await connection.respond(...)` 会 await 一个 Response 而抛异常,
#      被框架吞成 500 —— 探针永远不绿。
#   2. Response.headers 是 websockets.datastructures.Headers, 虽然实现了
#      MutableMapping, 但 respond() 已经塞过一个 content-type; 再 setitem 会撞上
#      重复键抛 MultipleValuesError。必须**整体替换**成新的 Headers。
# ---------------------------------------------------------------------------
def _proc_rss_bytes():
    """进程 RSS, 尽量不依赖 psutil(镜像里没有)。Linux 读 cgroup, 其次 /proc, 最后 rusage。

    为什么非要这个数: 本服务的内存下限是被实测钉住的(CPU 版三模型稳态 3.8~4.0G),
    容器上限一度写 4g 就必被 OOMKill。rss 爬向 limits 是 OOM 前唯一的可见前兆,
    比"字幕莫名停住 + docker inspect 里 OOMKilled=true"好定位得多。
    读不到就返回 0(而不是省略样本): 缺一个样本远好过让整份抓取失败。
    """
    try:
        for path in (
            "/sys/fs/cgroup/memory.current",              # cgroup v2
            "/sys/fs/cgroup/memory/memory.usage_in_bytes",  # cgroup v1
        ):
            if os.path.exists(path):
                with open(path, "r") as f:
                    v = int(f.read().strip())
                if v > 0:
                    return v
        with open("/proc/self/statm", "r") as f:
            return int(f.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")
    except Exception:
        pass
    # macOS(本机开发/离线评测)既没有 cgroup 也没有 /proc: 退回 rusage。
    # 它是**峰值** RSS 而非当前值, 对"内存有没有爬向 limits"这个用途偏保守(只会高估)。
    # 必须限定在非 Linux: ru_maxrss 在 Darwin 上是字节、在 Linux 上是 KB, 单位不一致;
    # Linux 走到这里说明前两条路都读不到, 宁缺毋滥, 也不能报一个单位错了的数。
    try:
        import resource
        if os.uname().sysname == "Darwin":
            return int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    except Exception:
        pass
    return 0


async def _http_response(connection, status, content_type, body: bytes):
    """同端口裸 HTTP 应答。两个实测坑(见原 /health 注释): respond 是同步方法; headers 必须整体替换。"""
    resp = connection.respond(status, "")
    resp.body = body
    resp.headers = Headers(
        [
            ("Content-Type", content_type),
            ("Content-Length", str(len(body))),
            ("Cache-Control", "no-store"),
        ]
    )
    return resp


async def health_probe(connection, request):
    if request.path not in ("/health", "/readyz", "/metrics"):
        return None  # 继续正常的 WebSocket 握手

    with sessions_lock:
        active = len(sessions)

    # ---- 就绪: 与存活分开答两个不同的问题 ----
    # 本服务**确实**有一个"还没准备好"的窗口(模型惰性加载), 这一点与 token-service 不同,
    # 所以语义分离在这里是有内容的、不是多写一个把同一件事说两遍的端点:
    #   /health 回答"进程还活着吗"   —— 永远 200(除非进程真死了), 编排系统据此**不**重启
    #   /readyz 回答"能接新会话吗"   —— 预热未完成或正在收尾时 503, 据此摘除流量
    # 两者合一的后果(此前就是这样): 冷启动那一分钟探针红 → restart → 又要加载一分钟 →
    # 又红, "模型加载中"被编排系统误判成"进程坏了"。
    if request.path == "/readyz":
        warming = _streaming_model is None or (_punc_model is None and CFG.punc_enabled)
        ready = (not _SHUTTING_DOWN) and (not warming)
        body = json.dumps(
            {
                "ready": ready,
                "shuttingDown": _SHUTTING_DOWN,
                "warming": warming,
                "sessions": active,
            }
        ).encode("utf-8")
        return await _http_response(
            connection, 200 if ready else 503, "application/json", body
        )

    # ---- Prometheus 指标: 只报本服务自己的事实 ----
    # 会话数/模型状态在 /health 也出现, 但那是"当前快照给运维看一眼"; 这里的 counter
    # 是给长期趋势与告警用的(rate 会话增速、推理耗时均值、SenseVoice 丢段率)。
    if request.path == "/metrics":
        gauges = [
            ("livekit_asr_up", "Always 1 when this service serves metrics.", 1, ""),
            ("livekit_asr_uptime_seconds", "Process uptime (includes model warm-up).",
             time.monotonic() - _STARTED_AT, ""),
            ("livekit_asr_sessions_active", "Live ASR sessions right now.", active, ""),
            ("livekit_asr_process_resident_bytes",
             "Process RSS (cgroup usage where available); watch it approach the container limit.",
             _proc_rss_bytes(), ""),
            ("livekit_asr_model_loaded", "1 once the model is resident (lazy-loaded on first use).",
             1 if _streaming_model is not None else 0, 'model="paraformer"'),
            ("livekit_asr_model_loaded", "1 once the model is resident (lazy-loaded on first use).",
             1 if _punc_model is not None else 0, 'model="ct_punc"'),
            ("livekit_asr_model_loaded", "1 once the model is resident (lazy-loaded on first use).",
             1 if _spk_model is not None else 0, 'model="campplus"'),
            ("livekit_asr_spk_enabled", "1 when the SPK_ENABLED master switch is on.",
             1 if CFG.spk_enabled else 0, ""),
            ("livekit_asr_sv_configured", "1 when a SenseVoice API key is configured.",
             1 if CFG.sv_api_key else 0, ""),
        ]
        return await _http_response(
            connection, 200,
            "text/plain; version=0.0.4; charset=utf-8",
            render_metrics(gauges).encode("utf-8"),
        )

    body = json.dumps(
        {
            "ok": True,
            "ready": not _SHUTTING_DOWN,
            "uptimeSec": round(time.monotonic() - _STARTED_AT),
            "sessions": active,
            # 模型是首次使用时惰性加载的, 预热未完成时这三项为 false 属正常,
            # 因此**不参与 ok 判定**。探针只回答"进程还活着吗",
            # 写 503 会让编排系统去重启一个其实没问题的进程。
            # "能不能接新会话"由 /readyz 回答(那里 warming 才计入 503)。
            "models": {
                "streaming": _streaming_model is not None,
                "punc": _punc_model is not None,
                "spk": _spk_model is not None,
            },
            "spkEnabled": CFG.spk_enabled,
        }
    ).encode("utf-8")
    return await _http_response(connection, 200, "application/json", body)


async def main():
    async with serve(
        handle_conn,
        CFG.host,
        CFG.port,
        max_size=16 * 1024 * 1024,
        process_request=health_probe,
    ) as server:
        log.info(
            f"ASR 服务监听 ws://{CFG.host}:{CFG.port} "
            f"(SenseVoice API={CFG.sv_base_url} model={CFG.sv_model} key={'ok' if CFG.sv_api_key else 'MISSING!'})"
        )
        log.info(
            f"声纹相似度: {'开(min_dur=' + str(CFG.spk_min_dur) + 's)' if CFG.spk_enabled else '关(SPK_ENABLED=true 开启)'}"
        )

        # 信号处理必须在**预热之前**装好: 模型加载要几十秒, 这段窗口里收到 SIGTERM
        # 若没人接, 解释器会按默认行为当场终止 —— 预热中的进程等于被硬杀。
        # add_signal_handler 只在 Unix 事件循环上可用; 不支持时(如 Windows)保持原行为。
        loop = asyncio.get_running_loop()
        stopping = asyncio.Event()

        def _on_signal(sig_name):
            global _SHUTTING_DOWN
            log.info(f"收到信号 {sig_name}")
            # 先转 red 再收尾: 编排系统据此摘流量, /health 保持 200 直到进程真退完
            _SHUTTING_DOWN = True
            stopping.set()

        installed = []
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, _on_signal, sig.name)
                installed.append(sig)
            except (NotImplementedError, RuntimeError, ValueError):
                pass

        timer_task = asyncio.ensure_future(_timer_loop())
        try:
            # 预热 paraformer + ct-punc, 避免首个 final 被模型加载卡住(曾致 end_session 超时)。
            # 已收到退出信号就不再继续预热 —— 但已提交给线程池的那次加载无法取消,
            # 解释器退出时仍会等它收尾, 所以最坏只多等一个模型的加载时间。
            for get_model in (get_streaming_model, get_punc_model):
                if stopping.is_set():
                    break
                try:
                    await run_infer(_infer_ex, get_model)
                except Exception as e:
                    log.error(f"模型预热失败(首 session 会重试): {e}")
            # CAM++ 预热(实测加载 1.1s, 很便宜)。放独立池, 不跟 paraformer 抢锁。
            if CFG.spk_enabled and not stopping.is_set():
                try:
                    await run_infer(_spk_ex, get_spk_model)
                except Exception as e:
                    log.error(f"声纹模型预热失败(首段会重试): {e}")
            await stopping.wait()
        finally:
            for sig in installed:
                loop.remove_signal_handler(sig)
            await _shutdown(server, timer_task)


if __name__ == "__main__":
    asyncio.run(main())
