# livikit_meeting - ASR 服务 (从 jitsi/silan-asr-service 迁移)
#
# 双模型:
#   - paraformer-zh-streaming: 本地 funasr 流式推理 (partial + 静音超时 final + ct-punc 标点)
#   - SenseVoiceSmall:         走 SiLAN 网关 OpenAI 兼容 API (/audio/transcriptions),
#                              服务端累积整段(能量 VAD 静音切分)后识别, 只出 final
#
# 协议(与 audio-gateway/src/asr/asrAdapter.js 对应, JSON over 原生 WebSocket):
#   收 {action:"start_session", room, participant, speaker_name, asr_model}
#     -> {session_started:true, session_id}
#   收 {action:"audio_chunk", audio:base64(pcm_s16le_16k_mono)}
#     -> {text} partial(累积全文, 仅 paraformer)
#     -> {processing:true} SenseVoice 识别中信号
#     -> {segments:[{text,start,end}]} final(秒, 相对会话开始)
#   收 {action:"end_session"} -> {transcript, segments:[...]}

import asyncio
import base64
import io
import json
import logging
import os
import re
import signal
import threading
import time
import urllib.error
import urllib.request
import uuid
import wave
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from websockets.asyncio.server import serve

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
    port: int = int(os.getenv("ASR_SERVICE_PORT", "7891"))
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


CFG = Cfg()
SR = 16000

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

SV_SILENCE_THRESHOLD = 0.025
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
SV_MIN_SEGMENT_DURATION = 0.5
SV_MIN_TEXT_LENGTH = 4
SV_SPEECH_THRESHOLD = 0.010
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
    return None


# ======================= 本地模型 (paraformer 流式 + ct-punc) =======================

_model_lock = threading.Lock()
_streaming_model = None
_punc_model = None


def get_streaming_model():
    global _streaming_model
    with _model_lock:
        if _streaming_model is None:
            from funasr import AutoModel

            log.info(f"加载流式模型 paraformer-zh-streaming (device={CFG.device})…")
            _streaming_model = AutoModel(
                model="paraformer-zh-streaming",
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
                    model="ct-punc", disable_pbar=True, disable_update=True, device=CFG.device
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

    def feed(self, audio: np.ndarray):
        """返回 (partial 累积全文 或 None, final段 或 None)"""
        final = self._check_timeout_locked()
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
        return self._check_timeout_locked()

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
        return self._pop_final(time.time())


class SvSession:
    """SenseVoiceSmall: 能量 VAD 段批累积 -> 整段 API 识别"""

    def __init__(self):
        self.pcm = np.array([], dtype=np.float32)
        self.samples = 0
        self.seg_start_sample = 0
        self.last_speech_wall = time.time()

    def feed(self, audio: np.ndarray):
        """返回 (processing, (segment, start_sec, end_sec) 或 None)"""
        now = time.time()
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

    def tail(self):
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

sessions = {}          # sid -> {"ws", "kind", "st", "model", "label"}
sessions_lock = threading.Lock()


async def run_infer(ex, fn, *args):
    return await asyncio.get_running_loop().run_in_executor(ex, fn, *args)


async def send(ws, obj):
    try:
        await ws.send(json.dumps(obj, ensure_ascii=False))
    except Exception:
        pass


async def _timer_loop():
    """paraformer 静音超时句尾检测(会议场景说话停顿时模型不再返回文本, 需定时收尾)"""
    while True:
        await asyncio.sleep(0.5)
        for sid, sess in list(sessions.items()):
            if sess.get("kind") != "para":
                continue
            try:
                seg = await run_infer(_infer_ex, sess["st"].on_timer)
                if seg and seg.get("text"):
                    await send(sess["ws"], {"segments": [seg]})
                    log.info(f"[agg-final] {sid} {sess.get('label')}: '{seg['text'][:60]}'")
            except Exception as e:
                log.warning(f"timer check {sid} 失败: {e}")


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
                st = SvSession() if kind == "sv" else ParaSession()
                sess = {
                    "kind": kind,
                    "st": st,
                    "model": model,
                    "label": msg.get("speaker_name") or msg.get("participant") or "",
                    "ws": ws,
                }
                with sessions_lock:
                    sessions[sid] = sess
                log.info(
                    f"session {sid} start model={model} room={msg.get('room')} participant={msg.get('participant')}"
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
                            await send(ws, {"segments": [{"text": text, "start": s, "end": e}]})
                            log.info(f"[sv-final] {sid} {sess['label']}: '{text[:60]}'")

            elif action == "end_session":
                segments = []
                if sess:
                    if sess["kind"] == "para":
                        seg = await run_infer(_infer_ex, sess["st"].flush)
                        if seg and seg.get("text"):
                            segments.append(seg)
                    else:
                        t = sess["st"].tail()
                        if t:
                            segment, s, e = t
                            text = await run_infer(_sv_ex, sv_recognize_filter, segment)
                            if text:
                                segments.append({"text": text, "start": s, "end": e})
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
    for ex in (_infer_ex, _sv_ex):
        try:
            ex.shutdown(wait=False, cancel_futures=True)
        except TypeError:  # Python < 3.9 无 cancel_futures
            ex.shutdown(wait=False)

    log.info("已优雅退出")


async def main():
    async with serve(handle_conn, CFG.host, CFG.port, max_size=16 * 1024 * 1024) as server:
        log.info(
            f"ASR 服务监听 ws://{CFG.host}:{CFG.port} "
            f"(SenseVoice API={CFG.sv_base_url} model={CFG.sv_model} key={'ok' if CFG.sv_api_key else 'MISSING!'})"
        )

        # 信号处理必须在**预热之前**装好: 模型加载要几十秒, 这段窗口里收到 SIGTERM
        # 若没人接, 解释器会按默认行为当场终止 —— 预热中的进程等于被硬杀。
        # add_signal_handler 只在 Unix 事件循环上可用; 不支持时(如 Windows)保持原行为。
        loop = asyncio.get_running_loop()
        stopping = asyncio.Event()

        def _on_signal(sig_name):
            log.info(f"收到信号 {sig_name}")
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
            await stopping.wait()
        finally:
            for sig in installed:
                loop.remove_signal_handler(sig)
            await _shutdown(server, timer_task)


if __name__ == "__main__":
    asyncio.run(main())
