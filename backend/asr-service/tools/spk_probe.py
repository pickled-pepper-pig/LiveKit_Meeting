#!/usr/bin/env python3
# 声纹取证与阈值标定: 一段音频 -> 能不能用来标声纹 / 里有几个人 / 换人在哪 / 阈值该定多少
#
# 为什么需要它: 声纹第一档(SpkSimSelf)的阈值必须用真实录音标定, 而"真实录音"这个词本身
# 有坑 —— 拿到一段 8 通道全向麦混录(实测: 所有通道 0ms 对齐、静音底噪随通道序号距离相关、
# 相邻通道 r>0.75)就去跑声纹, 得到的相似度分布是单峰一片 0.3~0.6, 定不出任何阈值, 还会
# 把"多人同时说话"误读成"一直在换人"(实测那份样本会告警 40% 的段)。
# 所以本工具**先判样本形态, 再谈声纹**, 顺序不能反。
#
# 关键取舍: 声纹向量、音频裁剪、相似度轨迹全部复用 server.py 的函数, 不在这里另写一套。
# 否则工具算出的相似度与线上不同(裁剪窗口/归一化/历史窗口任一不一致), 标出来的阈值就是废的。
#
# 用法:
#   python3 tools/spk_probe.py <音频文件>... [选项]
#   python3 tools/spk_probe.py meeting.wav                        # wav 自动识别采样率/通道
#   tools/spk_probe.py  --pcm-rate 16000 uplink.pcm               # 裸 PCM(s16le)
#   tools/spk_probe.py --channel 0 a.wav b.wav                    # 只取第 0 通道
#   tools/spk_probe.py --channel all 8ch.wav                      # 每个通道当一路独立会话
#   tools/spk_probe.py --asr meeting.wav                          # 换人处附 ASR 文本, 便于人工核对
#   tools/spk_probe.py --json report.json a.wav b.wav             # 批量 + 机器可读汇总
#
# 依赖: numpy, funasr(与 asr-service 同一套环境, 模型走本地 modelscope 缓存);
#       可选 scipy(分层聚类, 缺则退化为贪心聚类)、soundfile(读 WAVEX/非标准 wav)。
import argparse
import json
import os
import struct
import sys
import time
import wave
from collections import Counter

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
SERVICE_DIR = os.path.abspath(os.path.join(HERE, ".."))
sys.path.insert(0, SERVICE_DIR)

SR_PROD = 16000
VAD_MODEL = "iic/speech_fsmn_vad_zh-cn-16k-common-pytorch"
ASR_MODEL = "iic/SenseVoiceSmall"

# 形态判定的经验门限(依据见各判据旁的实测注)
FORM_SOLO_RATIO = 0.15      # 单路独占语音占比: 独立音轨的会议里这个值通常 >30%
FORM_QUIET_CORR = 0.55      # 静音残余相关: >0.55 说明多通道听的是同一份房间噪声
FORM_DOM_MARGIN_DB = 6.0    # 最响通道主导差: 近场讲话应有 15~20dB, <6dB 是混录/强串音
FORM_SPEECH_BAND = 0.55     # 0.3~3kHz 能量占比: 语音必然 >0.6, 音乐/环境声不是这个形态


def log(msg):
    print(msg, flush=True)


def hr(title):
    log("\n" + "=" * 78)
    log(title)
    log("=" * 78)


# ================================ 输入加载 ================================

def load_audio(path, pcm_rate, pcm_channels):
    """-> (samples[n, ch] float32 归一化, sample_rate, 说明)"""
    ext = os.path.splitext(path)[1].lower()
    if ext in (".pcm", ".raw", ".s16", ".s16le", ".int16"):
        raw = np.fromfile(path, dtype="<i2")
        ch = max(1, pcm_channels)
        if raw.size % ch:
            raw = raw[: raw.size - raw.size % ch]
        return (raw.reshape(-1, ch).astype(np.float32) / 32768.0), pcm_rate, f"裸 PCM s16le {ch}ch"

    try:
        import soundfile as sf

        a, sr = sf.read(path, dtype="float32", always_2d=True)
        return a, sr, str(sf.info(path).format)
    except ImportError:
        pass
    except Exception as e:  # soundfile 读不了(极少见) -> 退 wave
        log(f"  soundfile 读取失败({e}), 尝试 wave")

    try:
        with wave.open(path, "rb") as w:
            sr = w.getframerate()
            ch = w.getnchannels()
            sw = w.getsampwidth()
            raw = w.readframes(w.getnframes())
        if sw != 2:
            raise SystemExit(f"{path}: 仅支持 16bit PCM(当前 {sw * 8}bit), 请用 soundfile 或先转码")
        a = np.frombuffer(raw, dtype="<i2")
        n = len(a) // ch
        return (a[: n * ch].reshape(n, ch).astype(np.float32) / 32768.0), sr, f"WAVE {ch}ch"
    except Exception as e:
        raise SystemExit(
            f"{path}: 读取失败({e})。WAVEX/多通道 wav 需要 soundfile: pip install soundfile"
        )


# ============================ 1. 形态取证 ============================
# 目的不是"这段音频好不好", 而是回答一个二值问题: 这一路(或这些路)能不能当成"一个人的音频"。
# 判不动就别往下算声纹 —— 拿混录标出来的阈值会让线上要么全程告警要么全程静默。

def frame_rms(x, sr, frame_ms=10):
    F = max(1, int(sr * frame_ms / 1000))
    n = x.shape[0] // F * F
    if n == 0:
        return np.zeros((0, x.shape[1]), np.float32)
    return np.sqrt(np.mean(x[:n].reshape(-1, F, x.shape[1]) ** 2, axis=2))


def forensics(x, sr):
    """多通道形态取证 -> dict(判据 + 结论). 单通道返回 None(无从判起)。"""
    ch = x.shape[1]
    if ch < 2:
        return None

    E = frame_rms(x, sr)
    if E.shape[0] < 50:
        return {"verdict": "样本太短", "usable": False, "reason": "不足 0.5s"}
    noise = np.percentile(E, 10, axis=0)
    act = (E > noise[None, :] * 2.0).astype(np.uint8)
    voice = act.max(axis=1) > 0
    nact = act[voice].sum(axis=1)
    solo = float((nact == 1).mean()) if nact.size else 0.0
    all_on = float((nact == ch).mean()) if nact.size else 0.0
    voice_sec = float(voice.sum() * 0.01)

    # 静音残余相关: 安静时多通道听到的是同一份房间底噪吗
    nf = E.shape[0]
    k = max(1, int(nf * 0.05))
    quiet = np.argsort(E.max(axis=1))[:k]
    Q = x[: nf * int(sr * 0.01)].reshape(-1, int(sr * 0.01), ch)[quiet].reshape(-1, ch)
    Qs = (Q - Q.mean(axis=0)) / (Q.std(axis=0) + 1e-12)
    cq = np.corrcoef(Qs.T)
    offd = np.abs(cq[np.triu_indices(ch, 1)])
    quiet_r = float(np.median(offd))

    # 相邻通道相关(阵列的物理排布会在相邻通道上留下更高的相关性)
    adj = float(np.mean([abs(cq[i, i + 1]) for i in range(ch - 1)]))
    far = float(np.mean([abs(cq[i, j]) for i in range(ch) for j in range(i + 3, ch)])) if ch > 3 else 0.0

    # 每通道最响主导差(串音越轻, 该值越大)
    seg = x[: min(x.shape[0], 60 * sr)]
    Fs = max(1, int(sr * 0.1))
    m = seg.shape[0] // Fs * Fs
    if m >= Fs:
        Sg = np.sqrt(np.mean(seg[:m].reshape(-1, Fs, ch) ** 2, axis=1))
        dom = np.argmax(Sg, axis=1)
        marg = 20 * np.log10((Sg[np.arange(len(dom)), dom] + 1e-9) / (np.median(Sg, axis=1) + 1e-9))
        marg_med, marg_p90 = float(np.median(marg)), float(np.percentile(marg, 90))
    else:
        marg_med = marg_p90 = 0.0

    # 频带形态: 语音的能量必然集中在 0.3~3kHz
    w = np.hanning(x.shape[0])
    pw = np.abs(np.fft.rfft(x[: x.shape[0]] * w[:, None], axis=0)) ** 2
    fr = np.fft.rfftfreq(x.shape[0], 1 / sr)
    tot = pw.sum(axis=0) + 1e-12
    speech_band = float(np.mean(pw[(fr >= 300) & (fr < 3000)].sum(axis=0) / tot))
    lfe_like = int(sum(1 for c in range(ch) if pw[fr < 120].sum(axis=0)[c] / tot[c] > 0.8))
    noise_rms = [float(np.sqrt(np.mean(Q[:, c] ** 2))) for c in range(ch)]
    noise_spread = (max(noise_rms) - min(noise_rms)) / (np.mean(noise_rms) + 1e-12)

    # --- 结论 ---
    reasons, kind = [], "未知"
    if solo >= FORM_SOLO_RATIO and quiet_r < FORM_QUIET_CORR:
        kind = "各通道独立音轨(每人一路)"
        reasons.append(f"单路独占语音 {solo:.0%}(≥{FORM_SOLO_RATIO:.0%}) 且静音残余相关仅 {quiet_r:.2f}")
        usable, why = True, "每个通道是一个独立采集端, 符合第一档 SpkSimSelf 的前提"
    elif quiet_r >= FORM_QUIET_CORR or all_on >= 0.6:
        kind = "同一空间被多通道重复捕获(阵列/混录)"
        if quiet_r >= FORM_QUIET_CORR:
            reasons.append(f"安静时通道间相关中位 {quiet_r:.2f}(相邻 {adj:.2f} / 远端 {far:.2f}) —— 各通道听的是同一份房间噪声")
        if all_on >= 0.6:
            reasons.append(f"{all_on:.0%} 的语音帧所有通道同时活跃, 单路独占仅 {solo:.1%}")
        if marg_med < FORM_DOM_MARGIN_DB:
            reasons.append(f"最响通道主导差中位 {marg_med:.1f}dB(p90 {marg_p90:.1f}dB) —— 没有'近场说话人'可言")
        usable, why = False, "这一路里没有'单个人'可比对; 需要的是多说话人分离, 不是 SpkSimSelf"
    else:
        kind = "同房间多设备/强串音(介于两者之间)"
        reasons.append(f"单路独占 {solo:.1%}, 静音残余相关 {quiet_r:.2f}, 主导差 {marg_med:.1f}dB —— 两边判据都不强")
        usable, why = False, "串音/泄漏会污染声纹轨迹, 至少要人工听完再决定能不能用"

    if speech_band < FORM_SPEECH_BAND:
        reasons.append(f"0.3~3kHz 能量占比仅 {speech_band:.2f}, 不像语音(音乐/环境声?)")
        usable = False
        why += "; 且其频谱不像语音"
    if lfe_like:
        reasons.append(f"有 {lfe_like} 个通道能量集中在 <120Hz(疑似 LFE 低音通道) —— wav 头里的 7.1 通道掩码是转码器默认盖章, 不代表内容")

    return {
        "kind": kind, "usable": usable, "reason": why, "reasons": reasons,
        "channels": ch, "voice_sec": round(voice_sec, 1),
        "solo_ratio": round(solo, 3), "all_channels_active": round(all_on, 3),
        "quiet_corr_median": round(quiet_r, 3), "quiet_corr_adjacent": round(adj, 3),
        "quiet_corr_distant": round(far, 3),
        "dominant_margin_db_median": round(marg_med, 1), "dominant_margin_db_p90": round(marg_p90, 1),
        "speech_band_ratio": round(speech_band, 3), "lfe_like_channels": lfe_like,
        "noise_rms_min": min(noise_rms), "noise_rms_max": max(noise_rms),
        "noise_spread": round(noise_spread, 2),
    }


def print_forensics(f, channel=None):
    tag = "" if channel is None else f"通道 {channel} "
    log(f"\n--- 形态取证 {tag}---")
    for r in f["reasons"]:
        log(f"  · {r}")
    log(f"  数据: 语音 {f['voice_sec']}s | 单路独占 {f['solo_ratio']:.1%} | 全通道同活跃 "
        f"{f['all_channels_active']:.1%} | 静音相关 {f['quiet_corr_median']:.2f} | "
        f"主导差 {f['dominant_margin_db_median']}dB | 语音带 {f['speech_band_ratio']:.2f} | "
        f"底噪 {f['noise_rms_min']:.5f}~{f['noise_rms_max']:.5f}(离散度 {f['noise_spread']})")
    log(f"  判定: {f['kind']}")
    log(f"  可用于第一档标定: {'可以' if f['usable'] else '不可以'} —— {f['reason']}")


# ============================ 2. 声纹与聚类 ============================

def make_vad(AutoModel, max_seg_ms, device):
    """按 max_seg_ms 建 VAD。

    为什么必须在**构造期**传 max_single_segment_time 而不是 generate() 传参:
    funasr 的 generate() 只回填 max_end_silence_time 一个覆盖项, 其余 kwargs 不进
    vad_opts(fsmn_vad_streaming/model.py 的 forward 里只有 `kwargs.get("max_end_silence_time")`);
    而 max_single_segment_time 是 VADXOptions 构造时读的, 默认 **60000ms**。
    实测(2026-09-07, 4 分钟真实会议录音): generate 传 3000/8000/15000 三种值,
    切出来都是 26 段/最长 47.7s(纹丝不动); 改构造期传 3000 才变成 87 段/最长 3.0s。
    也就是说本工具此前以为段上限是 15s, 实际跑的是 60s —— 段粒度差数倍, 而段粒度直接
    决定声纹向量有多"糊", 之前据此标出的阈值与换人时刻都偏乐观, 不可再用。
    """
    return AutoModel(
        model=VAD_MODEL, disable_pbar=True, disable_update=True,
        device=device, max_single_segment_time=int(max_seg_ms),
    )


def vad_segments(vad, audio, sr, max_seg_ms=15000, end_silence_ms=800):
    """切段。用本地 fsmn-vad(与 asr-service 同一套模型缓存)。

    max_seg_ms 保留在签名里仅为兼容旧调用; 真正的单段上限由 make_vad 在构造期决定,
    这里**不能**再往 generate() 传(传了也不生效, 见 make_vad 注释)。

    end_silence_ms 默认 800 是为了对齐线上 SenseVoice 路径的 SV_SILENCE_DURATION=0.8:
    fsmn-vad 的默认尾静音很长(实测 1.2s 的间隔根本不切, 整段 13.6s 合成一段), 用它切
    出来的"段"比线上实际送识别的段粗得多, 声纹向量也就比线上更糊 —— 标出来的阈值偏乐观。

    仍要注意: fsmn-vad 切出来的段与**线上真实攒段并不等价**。线上 SenseVoice 用的不是
    fsmn-vad, 而是 server.SvSession 的能量 VAD(判静音看绝对能量 SV_SILENCE_THRESHOLD)。
    实测同一份 4 分钟录音: fsmn-vad 22 段/中位 5.3s, 线上 SvSession 29 段/中位 6.2s。
    要复现线上段粒度请用 SvSession 回放, 别用本函数(2026-09-07 踩坑: 用本函数的段长
    分布下过"段太粗是声纹失败根因"的错误结论, 真因是能量阈值)。
    """
    res = vad.generate(input=audio, fs=sr,
                       max_end_silence_time=end_silence_ms)
    row = res[0] if isinstance(res, (list, tuple)) and res else res
    raw = row.get("value") if isinstance(row, dict) else None
    if not raw:
        return []
    return [(int(s) / 1000.0, int(e) / 1000.0) for s, e in raw]


def cosine_matrix(E):
    S = E @ E.T
    return S


def cluster_labels(E, k):
    """分层聚类(average linkage on cosine distance)。average 比 single 抗噪, 比 complete
    不容易把同一个人拆成两类 —— 因为单人声纹本身就有几十个点散布在 0.3~0.4 的距离上。"""
    n = len(E)
    if n < 2 or k < 2:
        return list(range(n)) if k > 1 else [0] * n
    try:
        from scipy.cluster.hierarchy import fcluster, linkage
        from scipy.spatial.distance import squareform

        D = 1.0 - cosine_matrix(E)
        np.fill_diagonal(D, 0.0)
        D = (D + D.T) / 2
        Z = linkage(squareform(np.clip(D, 0, 2), checks=False), method="average")
        return list(fcluster(Z, t=k, criterion="maxclust"))
    except ImportError:
        # 无 scipy 时的退化路径: 贪心阈值聚类(对顺序敏感、阈值写死, 结论精度低于分层聚类)
        labels, cents = [], []
        for i in range(n):
            best, bi = -2, -1
            for ci, c in enumerate(cents):
                d = float(np.dot(c, E[i]))
                if d > best:
                    best, bi = d, ci
            if best >= 0.5:
                labels.append(bi)
            else:
                cents.append(E[i].copy())
                labels.append(len(cents) - 1)
        return labels


def separability(E, labels):
    """组内(同人) vs 组间(换人) 的 cosine 分布 -> 有没有可分离隙。
    离隙 = p5(组内) - p95(组间): >0 才存在"切在哪都不误判"的阈值带。"""
    n = len(labels)
    S = cosine_matrix(E)
    intra, inter = [], []
    for i in range(n):
        for j in range(i + 1, n):
            (intra if labels[i] == labels[j] else inter).append(float(S[i, j]))
    intra, inter = np.array(intra), np.array(inter)
    if len(intra) < 3 or len(inter) < 3:
        return None
    t_in, t_ex = float(np.percentile(intra, 5)), float(np.percentile(inter, 95))
    mid = (t_in + t_ex) / 2
    return {
        "same_pairs": int(len(intra)), "diff_pairs": int(len(inter)),
        "same_mean": round(float(intra.mean()), 3), "same_p5": round(t_in, 3),
        "diff_mean": round(float(inter.mean()), 3), "diff_p95": round(t_ex, 3),
        "gap": round(t_in - t_ex, 3),
        "err_at_mid": round(float((np.mean(intra < mid) + np.mean(inter > mid)) / 2), 3),
        "intra_p1": round(float(np.percentile(intra, 1)), 3),
    }


def sweep_clusters(E, kmax, min_cluster=2):
    """扫描 k 找可分离性. min_cluster: 少于该段数的类不算"多一个人"的证据。
    实测教训: 单人样本按 k=2 切会得到 [3,1] 且离隙 +0.031(恰好>0), 若不设这个门槛就会
    把一段噪声/环境声当成第二个人 —— 孤立单段不构成证据, 必须至少两段互相印证。"""
    out = []
    for k in range(2, kmax + 1):
        lab = cluster_labels(E, k)
        uniq = set(lab)
        if len(uniq) < 2:
            continue
        sizes = Counter(lab)
        singleton = min(sizes.values()) < min_cluster
        sep = separability(E, lab)
        if sep:
            out.append({"k": len(uniq), "sep": sep, "sizes": sorted(sizes.values(), reverse=True),
                        "rejected_singleton": singleton})
    return out


# ==================== 3. 生产语义在线回放 + 换人时刻 ====================

def online_replay(server, key, embs, min_hist):
    """完全走 server.spk_similarity(与线上同一条轨迹更新逻辑), 得到线上会看到的相似度序列。
    这是本工具最重要的一节: 它回答"阈值定在这个值, 线上这一路会告警几次"。"""
    server._spk_traj.clear()
    sims = []
    for e in embs:
        sim, _ = server.spk_similarity(key, e)
        sims.append(sim)
    got = [s for s in sims if s is not None]
    return {
        "simulations": sims,
        "emitted": len(got),
        "skipped_history": len(sims) - len(got),
        "min": round(min(got), 3) if got else None,
        "p25": round(float(np.percentile(got, 25)), 3) if got else None,
        "median": round(float(np.median(got)), 3) if got else None,
        "p75": round(float(np.percentile(got, 75)), 3) if got else None,
        "max": round(max(got), 3) if got else None,
        "p1": round(float(np.percentile(got, 1)), 3) if got else None,
    }


def boundary_candidates(embs, segs, thr, window=3):
    """找"从这一刻起换人了": 对每个切分点 p, 比较 [p-半窗, p) 质心 与 [p, p+半窗) 质心的
    cosine, 低于阈值即一次疑似换手, 时刻取 segs[p] 的起点。
    为什么不拿"中间段 vs 两侧": 换进来的那个人与右侧同属一人, 要求"两侧都低"永远不成立
    (实测 5 段甲甲乙乙甲在真实换人处 0 命中)。切分点法直接度量两侧是不是两拨人。
    半窗自适应: 段数少时缩到 1, 否则短会话根本无从比较(单侧证据弱, 靠阈值+人工核对兜底)。"""
    n = len(embs)
    if n < 4:
        return [], 0
    half = max(1, min(window, (n - 2) // 2))

    def cs(idxs):
        c = embs[idxs].mean(axis=0)
        return c / max(float(np.linalg.norm(c)), 1e-9)

    out = []
    for p in range(half, n - half + 1):
        l, r = cs(range(p - half, p)), cs(range(p, p + half))
        s = float(np.dot(l, r))
        if s < thr:
            out.append({"at": round(segs[p][0], 2), "end": round(segs[p][1], 2),
                        "sim": round(s, 3), "prev_at": round(segs[p - 1][0], 2), "half": half})
    merged = []
    for h in out:
        if merged and h["at"] - merged[-1]["at"] <= 3.0:
            merged[-1]["count"] += 1
            merged[-1]["end"] = h["end"]
            if h["sim"] < merged[-1]["sim"]:
                merged[-1]["sim"] = h["sim"]
        else:
            merged.append({**h, "count": 1})
    return merged, half


def threshold_advice(sep, online, spk_count, provable=0, min_gap=0.05):
    """建议阈值区间. 逻辑: 上限由"同人被误判换人"的代价定(sim 低于同人最小值就会误报),
    下限由"换人没被发现"定(sim 高于组间 p95 就漏)。两者不交叉才有可用区间。

    provable < 2 时必须拒绝出阈值: 没有"第二个人"的样本, 组间分布是聚类的伪影而非事实
    (实测单人样本被 k=2 切开会得到 +0.031 的假离隙, 据此定出 0.82 的阈值, 线上必然全员误报)。
    min_gap: 真离隙也要有宽度要求 —— 0.03 这种缝隙在几十对上才成立, 换一批样本就没了。"""
    got = [v for v in online["simulations"] if v is not None]
    if not got:
        return {"verdict": "样本不足", "detail": "有效语音段太少(<3 段有历史可比), 无法给出任何建议"}
    if sep is None or provable < 2:
        floor_ref = online["min"]
        return {
            "verdict": "不可标定(无跨人证据)",
            "detail": (f"这份样本证不出第二个人, 没有'换人'样本就无法确定阈值下限; "
                       f"它只提供一个上限参考: 同人相似度最低 {floor_ref}, "
                       f"线上阈值必须明显低于它, 否则本人会被判成换人"),
            "same_speaker_min": floor_ref,
            "false_alarm_rate_at_0p5": round(float(np.mean(np.array(got) < 0.5)), 3),
        }
    if sep["gap"] > 0:
        floor, ceil = sep["diff_p95"], sep["same_p5"]
        # 偏上限取值: 第一档只做观测, 误报的代价是"噪声告警", 漏报的代价是"该功能没起作用",
        # 前者可容忍、后者会让功能形同不存在 —— 但两者都不该发生, 所以取中点偏上限 60%。
        rec = floor + (ceil - floor) * 0.6
        v = "可标定" if sep["gap"] >= min_gap else f"勉强(离隙 {sep['gap']} < {min_gap}, 换一个样本很可能就没了)"
        return {
            "verdict": v,
            "threshold_band": [round(floor, 3), round(ceil, 3)],
            "recommended": round(rec, 3),
            "speaker_count_evidence": spk_count,
            "detail": (f"组间 p95={floor} 与组内 p5={ceil} 之间有 {sep['gap']} 的空隙, "
                       f"阈值取区间内偏上位置 {round(rec, 3)}(误报/漏报都趋零)"),
        }
    # 不可分: 给"这份样本能证明的最低误报率", 而不是硬编一个阈值
    best = None
    for t in np.arange(0.10, 0.91, 0.02):
        fa = float(np.mean(np.array(got) < t))
        miss = float(np.mean(np.array(got) >= t))
        score = abs(fa - miss)
        if best is None or score > best[0]:
            best = (score, float(t), fa, miss)
    return {
        "verdict": "不可标定(分布重叠)",
        "detail": (f"组内 p5={sep['same_p5']} 低于组间 p95={sep['diff_p95']}(离隙 {sep['gap']}), "
                   f"阈值切在任何位置都会同时产生大量误报与漏报; 中点处错误率 {sep['err_at_mid']:.0%}"),
        "same_p5": sep["same_p5"], "diff_p95": sep["diff_p95"], "gap": sep["gap"],
        "best_effort_threshold": round(best[1], 2),
        "false_alarm_rate_at_best": round(best[2], 3),
        "miss_rate_at_best": round(best[3], 3),
    }


def asr_texts(asr, audio, sr, segs, idxs):
    """给疑似换人的段补 ASR 文本, 供人工判断"这里是不是真的换了个人"。
    标定期这一步比任何统计量都直接 —— 相似度只是代理指标。"""
    import re

    texts = {}
    if asr is None:
        return texts
    for i in idxs:
        s, e = segs[i]
        seg = audio[int(s * sr): int(e * sr)]
        if seg.size < int(0.3 * sr):
            continue
        try:
            r = asr.generate(input=seg, fs=sr)
            row = r[0] if isinstance(r, (list, tuple)) and r else r
            t = str(row.get("text", "")) if isinstance(row, dict) else str(row)
            texts[i] = re.sub(r"<\|[^|]*\|>", "", t).strip()[:60]
        except Exception as ex:
            texts[i] = f"<识别失败: {ex}>"
    return texts


# ================================ 驱动 ================================

def analyze(path, args, server, vad, asr):
    x, sr, how = load_audio(path, args.pcm_rate, args.pcm_channels)
    hr(f"{os.path.basename(path)}  ({x.shape[0] / sr:.1f}s, {sr}Hz, {x.shape[1]}ch, {how})")

    rep = {"file": path, "duration_s": round(x.shape[0] / sr, 1), "sample_rate": sr,
           "channels": int(x.shape[1]), "channels_out": []}

    f = forensics(x, sr)
    if f:
        print_forensics(f)
        rep["forensics"] = f
    else:
        log("\n--- 形态取证 ---\n  单通道输入, 无通道间证据可用; "
            "'这一路是不是只有一个人'只能靠下面的聚类与在线回放判断")

    chans = (list(range(x.shape[1])) if args.channel == "all"
             else [min(int(args.channel), x.shape[1] - 1)])
    if f and not f["usable"] and args.channel == "all":
        log(f"\n  形态判定为不可用, 但 --channel all 已显式要求逐通道分析 -> 继续(结论请谨慎采信)")

    for c in chans:
        audio = np.ascontiguousarray(x[:, c], dtype=np.float32)
        r = analyze_one_track(audio, sr, c, server, vad, asr, args)
        rep["channels_out"].append(r)
    return rep


def analyze_one_track(audio, sr, c, server, vad, asr, args):
    log(f"\n--- 通道 {c} ---")
    t0 = time.time()
    segs = vad_segments(vad, audio, sr, args.max_seg_ms, args.end_silence_ms)
    if not segs:
        log("  VAD 未检出语音段")
        return {"channel": c, "error": "no speech"}

    durs = [e - s for s, e in segs]
    min_dur = args.min_dur if args.min_dur is not None else server.CFG.spk_min_dur
    keep = [(s, e) for (s, e) in segs if e - s >= min_dur]
    log(f"  VAD {len(segs)} 段(语音 {sum(durs):.0f}s, 最长 {max(durs):.1f}s); "
        f"≥{min_dur}s 的可比段 {len(keep)}")
    if max(durs) > 15:
        log(f"  ⚠ 有 {sum(1 for d in durs if d > 15)} 段超过 15s: 一段里很可能含多个人/多次换手, "
            f"CAM++ 的'整段一个向量'会把他们平均掉(线上还会被 SPK_MAX_AUDIO_SEC 只取中段)")
    if not keep:
        return {"channel": c, "error": "no segment over min_dur"}

    # 与线上完全一致: 先裁剪再算向量
    embs = []
    for (s, e) in keep:
        v = server.compute_spk_embedding(server.spk_mid_slice(audio[int(s * sr): int(e * sr)]))
        if v is not None:
            embs.append(v)
    if len(embs) < 3:
        log(f"  可用向量仅 {len(embs)} 个, 不足以分析")
        return {"channel": c, "error": "too few embeddings"}
    E = np.stack(embs)
    log(f"  声纹向量 {E.shape[0]} 个(维数 {E.shape[1]}, 复用 server.compute_spk_embedding; "
        f"{time.time() - t0:.1f}s)")

    S = cosine_matrix(E)
    off = S[~np.eye(len(E), dtype=bool)]
    log(f"  段间 cosine: 均值 {off.mean():.3f} p5 {np.percentile(off, 5):.3f} "
        f"中位 {np.median(off):.3f} p95 {np.percentile(off, 95):.3f} 极差 "
        f"[{off.min():.3f}, {off.max():.3f}]")

    # ---- 人数 ----
    kmax = max(2, min(args.kmax, len(E) // 2))
    sweep = sweep_clusters(E, kmax, min_cluster=args.min_cluster)
    log(f"\n  聚类扫描(分层 average linkage, cosine 距离; 少于 {args.min_cluster} 段的类不算多一人):")
    log(f"    {'k':>3} {'组内p5':>8} {'组间p95':>8} {'离隙':>8} {'中点错误率':>10}  类分布")
    for row in sweep:
        s = row["sep"]
        mark = "  ← 有孤立单段, 不算证据" if row["rejected_singleton"] else ""
        log(f"    {row['k']:>3} {s['same_p5']:>8} {s['diff_p95']:>8} {s['gap']:>8} "
            f"{s['err_at_mid']:>10.0%}  {row['sizes'][:8]}{mark}")
    seps = [r for r in sweep if r["sep"]["gap"] > 0 and not r["rejected_singleton"]]
    provable = max((r["k"] for r in seps), default=0)
    best_k = max(seps, key=lambda r: r["sep"]["gap"])["k"] if seps else (
        max(sweep, key=lambda r: r["sep"]["gap"])["k"] if sweep else 1)
    labels = cluster_labels(E, best_k)
    sep = separability(E, labels)
    cnt = Counter(labels)
    if provable:
        verdict = f"声纹可证实至少 {provable} 人(离隙>0 且各类≥{args.min_cluster} 段的最大 k)"
    elif sweep and any(r["sep"]["gap"] > 0 for r in sweep):
        verdict = (f"仅有弱证据: 能切出类但存在孤立单段(噪声/环境声?), 不足以下"
                   f"'多个人'的结论(类分布 {sorted(cnt.values(), reverse=True)[:8]})")
    elif best_k > 1:
        verdict = (f"聚类给出 {best_k} 类, 但组内/组间分布重叠(离隙 {sep['gap'] if sep else '—'}), "
                   f"声纹**无法证实**这么多人 —— 更可能是一段里混着多人 + 强串音")
    else:
        verdict = "无法区分出多个人"
    log(f"  人数: {verdict}")

    # ---- 在线回放(线上真实行为) ----
    online = online_replay(server, server.spk_key("probe", f"ch{c}"), E, server.SPK_MIN_HISTORY)
    got = [v for v in online["simulations"] if v is not None]
    log(f"\n  在线回放(server.spk_similarity, 基线门槛 {server.CFG.spk_sim_threshold} "
        f"冻结/解冻 {server.CFG.spk_freeze_after}/{server.CFG.spk_unfreeze_after}, "
        f"前 {online['skipped_history']} 段无历史不下发):")
    if got:
        log(f"    下发 {online['emitted']} 个值: min {online['min']} p25 {online['p25']} "
            f"中位 {online['median']} p75 {online['p75']} max {online['max']}")
        for t in (0.55, 0.5, 0.45, 0.4):
            n = sum(1 for v in got if v < t)
            log(f"    阈值 {t}: 会告警 {n}/{len(got)} = {n / len(got):.0%}")

    # ---- 建议阈值 ----
    advice = threshold_advice(sep, online, provable or best_k, provable=provable)
    log(f"\n  建议阈值: {advice['verdict']}")
    log(f"    {advice['detail']}")
    if "false_alarm_rate_at_0p5" in advice:
        log(f"    参考: 阈值 0.5 时这份样本的告警率 {advice['false_alarm_rate_at_0p5']:.0%}")

    # ---- 换人时刻 ----
    thr = advice.get("recommended") or advice.get("best_effort_threshold") or 0.45
    bounds, half = boundary_candidates(E, keep, thr, window=args.window)
    idx_of = {round(s, 2): i for i, (s, e) in enumerate(keep)}
    if asr is not None and bounds:
        want = set()
        for b in bounds[: args.max_print]:
            i = idx_of.get(b["at"])
            if i is not None:
                want |= {i, max(0, i - 1)}
        texts = asr_texts(asr, audio, sr, keep, sorted(want))
        for b in bounds[: args.max_print]:
            i = idx_of.get(b["at"])
            if i in texts:
                b["text"] = texts[i]
            if i is not None and (i - 1) in texts:
                b["prev_text"] = texts[i - 1]
    log(f"\n  疑似换人时刻(切分点法: 前窗质心 vs 后窗质心, 阈值 {thr}, 半窗 {half} 段): {len(bounds)} 处")
    for b in bounds[: args.max_print]:
        line = (f"    从 {b['at']:>7.1f}s 起 (上一段 {b['prev_at']:.1f}s) 两侧质心 "
                f"cos={b['sim']:.2f}" + (f", 合并 {b['count']} 个切分点" if b["count"] > 1 else ""))
        log(line)
        if b.get("prev_text") or b.get("text"):
            log(f"      换人前: 「{b.get('prev_text', '—')}」")
            log(f"      换人后: 「{b.get('text', '—')}」")
    if len(bounds) > args.max_print:
        log(f"    … 另有 {len(bounds) - args.max_print} 处")
    if asr is None and bounds:
        log("    (加 --asr 可为这些时刻附上识别文本, 人工核对是否真的换了人)")

    return {
        "channel": c, "segments": len(segs), "usable_segments": len(E),
        "speech_sec": round(sum(durs), 1), "max_segment_s": round(max(durs), 1),
        "cos_mean": round(float(off.mean()), 3), "cos_p5": round(float(np.percentile(off, 5)), 3),
        "cos_p95": round(float(np.percentile(off, 95)), 3),
        "speaker_count_provable": provable, "cluster_best_k": best_k,
        "cluster_sizes": sorted(cnt.values(), reverse=True),
        "separability": sep, "cluster_sweep": sweep,
        "online": {k: v for k, v in online.items() if k != "simulations"},
        "alarm_rate": {str(t): round(sum(1 for v in got if v < t) / max(len(got), 1), 3)
                       for t in (0.55, 0.5, 0.45, 0.4)},
        "threshold": advice,
        "boundaries": bounds[: args.max_print],
    }


def summarize(reps):
    hr("汇总")
    log(f"{'文件':<30} {'形态':<10} {'通道':>4} {'人数':>6} {'离隙':>7} {'告警@0.5':>9} {'建议阈值':>9} 结论")
    for r in reps:
        f = r.get("forensics") or {}
        kind = ("独立音轨" if f.get("kind", "").startswith("各通道") else
                ("混录/阵列" if f else "单通道"))
        for ch in r.get("channels_out", []):
            name = f"{os.path.basename(r['file'])[:26]}" + (f"#{ch['channel']}" if len(r.get("channels_out", [])) > 1 else "")
            if ch.get("error"):
                log(f"{name:<30} {kind:<10} {ch['channel']:>4} {'—':>6} {'—':>7} {'—':>9} {'—':>9} {ch['error']}")
                continue
            sep = ch.get("separability") or {}
            adv = ch.get("threshold") or {}
            fa = ch.get("alarm_rate", {}).get("0.5")
            prov = ch.get("speaker_count_provable") or 0
            npeople = f"≥{prov}" if prov >= 2 else f"≤{ch.get('cluster_best_k') or 1}"
            rec = adv.get("recommended") or adv.get("best_effort_threshold") or "—"
            note = "可直接采用" if adv.get("verdict") == "可标定" else adv.get("verdict", "—")
            if f and f.get("usable") is False:
                note = "形态不适合第一档"
            log(f"{name:<30} {kind:<10} {ch['channel']:>4} {npeople:>6} "
                f"{str(sep.get('gap', '—')):>7} "
                f"{(f'{fa:.0%}' if fa is not None else '—'):>9} "
                f"{str(rec):>9} {note}")
    log("\n怎么用这份汇总:")
    log("  · 先看『形态』列: 混录/阵列的样本直接排除, 拿它们的数字定阈值必然错")
    log("  · 『人数』带 ≥ 才是声纹能证实的; 带 ≤ 表示这份样本里没有第二个人的证据")
    log("  · 阈值只能从『结论=可直接采用』的样本取; 单人样本只提供同人相似度下限(误报参考)")
    log("  · 多人样本要人工听『疑似换人时刻』(加 --asr 看文本)确认可分离性不是聚类伪影")
    log("  · 一份样本不足以定阈值: 至少 3~5 场不同会议、每场至少 2 人, 取各场推荐阈值的交集")


def main():
    ap = argparse.ArgumentParser(
        description="声纹取证与阈值标定(输入 wav / 裸 PCM)",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("files", nargs="+", help="wav 或裸 PCM(s16le) 文件; 给多个则末尾输出汇总")
    ap.add_argument("--channel", default="0", help="取哪个通道, 或 all=每通道当独立会话(默认 0)")
    ap.add_argument("--pcm-rate", type=int, default=SR_PROD, help="裸 PCM 采样率(默认 16000)")
    ap.add_argument("--pcm-channels", type=int, default=1, help="裸 PCM 通道数(默认 1)")
    ap.add_argument("--min-dur", type=float, default=None,
                    help="参与分析的最短语音段(秒), 默认取线上 SPK_MIN_DUR")
    ap.add_argument("--max-seg-ms", type=int, default=15000,
                    help="VAD 单段上限(毫秒), 默认 15000。仅在构造期生效(见 make_vad); "
                         "线上攒段是 SvSession 能量 VAD, 段粒度与此不同")
    ap.add_argument("--end-silence-ms", type=int, default=800,
                    help="VAD 尾静音判句尾(毫秒), 默认 800 对齐线上 SV_SILENCE_DURATION")
    ap.add_argument("--kmax", type=int, default=6, help="聚类扫描的最大类数(默认 6)")
    ap.add_argument("--min-cluster", type=int, default=2,
                    help="算作'多一个人'证据的类内最少段数(默认 2: 孤立单段多是噪声)")
    ap.add_argument("--window", type=int, default=3, help="换人检测的窗口段数(默认 3)")
    ap.add_argument("--max-print", type=int, default=15, help="最多打印多少处疑似换人")
    ap.add_argument("--asr", action="store_true", help="给疑似换人段补 ASR 文本便于人工核对")
    ap.add_argument("--json", dest="json_out", help="把完整结果写入 json 文件")
    args = ap.parse_args()

    os.environ["SPK_ENABLED"] = "true"  # 工具的存在就是为了算声纹
    import server

    if not hasattr(server, "spk_similarity"):
        raise SystemExit("server.py 里没有 spk_similarity —— 本工具依赖 asr-service 的声纹实现")
    server.CFG.spk_enabled = True
    log(f"复用 asr-service: SPK_MIN_DUR={server.CFG.spk_min_dur} "
        f"SPK_MAX_AUDIO_SEC={server.SPK_MAX_AUDIO_SEC} SPK_TRAJ_MAX={server.CFG.spk_traj_max} "
        f"SPK_MIN_HISTORY={server.SPK_MIN_HISTORY}, device={server.CFG.device}")

    from funasr import AutoModel

    log("加载本地 VAD…")
    vad = make_vad(AutoModel, args.max_seg_ms, server.CFG.device)
    asr = None
    if args.asr:
        log("加载本地 ASR(供换人处人工核对)…")
        asr = AutoModel(model=ASR_MODEL, disable_pbar=True, disable_update=True, device=server.CFG.device)

    reps = []
    for p in args.files:
        if not os.path.exists(p):
            log(f"跳过(文件不存在): {p}")
            continue
        reps.append(analyze(p, args, server, vad, asr))

    if len(reps) > 1:
        summarize(reps)
    if args.json_out:
        with open(args.json_out, "w", encoding="utf-8") as fh:
            json.dump(reps, fh, ensure_ascii=False, indent=1)
        log(f"\n已写 {args.json_out}")
    server._spk_ex.shutdown(wait=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
