#!/usr/bin/env python3
# 用 AliMeeting 的人工标注做声纹**客观**验证: 阈值该定多少, 误报/漏报各是多少
#
# 为什么需要它: spk_probe.py 只能靠聚类自造标签(伪标签), 而伪标签本身可能就是聚类伪影
# —— 上一轮就是这么被一段单人样本骗出 0.82 的假阈值。AliMeeting 是真人真会议 + 人工
# TextGrid 分段, 且**每个参会者单独戴耳机麦**(近场单通道, 与桌面 8 麦阵列时间同步),
# 近场流正是我们链路 A"每人一路"的等价物, 标签是 ground truth 而非聚类结果。
#
# 数据布局(OpenSLR 119 / ModelScope modelscope/AliMeeting, Apache-2.0, 16kHz, 实测):
#   Eval_Ali_near/audio_dir/R8007_M8011_N_SPK8066.wav   近场: 每人一个整场文件(1863s 单通道)
#   Eval_Ali_near/textgrid_dir/…_N_SPK8066.TextGrid     近场标注: 每人一份, 单 tier 名为 c1
#   Eval_Ali_far/audio_dir/R8007_M8011_MS806.wav        远场: 同一会议的 8 通道阵列
#   Eval_Ali_far/textgrid_dir/R8007_M8011.TextGrid      远场标注: 整场一份, tier 名 N_SPK80xx
#   会议标识必须用 R+M 全段(R8007 下 M8010/M8011 是两场独立会议)。
#
# 一个必须先排掉的陷阱: 耳机麦会串入同室其他人的声音, 串进来的别人语音会把"这个人"的标签
# 污染成噪声 —— 而它恰好会伪装成"换人"。筛它**不能靠测近场能量**: 实测连续讲话段的有声帧
# 占比中位只有 0.64(全轨帧 RMS p10=0.0002 / p90=0.03, 动态范围太大), 能量门槛会先把正样本
# 滤掉一半。改用远场标注算重叠 —— "这一刻还有谁在说话"是标注写明的事实, 零假设。
#
# 两种验证回答两个不同问题(混起来会得出错误结论):
#   [A] 静态识别力: 同人不同时刻 vs 同会议异人 -> 阈值区间在哪(EER/误放率)
#   [B] 第一档在线回放: 本人全程一路流的**误报率**, 以及"设备被别人拿去用"的检出率
#       —— 这才是第一档能不能升级成第二档的依据。
#
# 用法:
#   python3 tools/verify_spk_alimeeting.py /path/to/Eval_Ali
#   python3 tools/verify_spk_alimeeting.py /path/Eval_Ali --per-speaker 30 --json out.json
import argparse
import json
import os
import re
import sys
from bisect import bisect_right
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..")))

# 会议标识必须用 R+M 全段: 同一个房间(R8007)在不同设备(M8010/M8011)下录过多场独立会议,
# 只取 R 段会把它们并成"一场", 制造出根本不存在的"同会议异人"负样本对。
NEAR_NAME_RE = re.compile(r"^(R\d+_M\d+)_N_SPK(\d+)\.wav$")
SR = 16000
MIN_SEC, MAX_SEC = 1.2, 10.0
EDGE_TRIM = 0.15       # 区间首尾各掐掉的秒数: 与相邻说话人交接最密的地方
MAX_OVERLAP = 0.1      # 允许"别人同时在说话"占本段的比例上限(串音防线, 依据见 overlap_ratio)
VOICED_MIN = 0.3       # 段内有声帧占比下限: 只兜"标注说有、音频里几乎没人"

TIER_RE = re.compile(r'^\s*name\s*=\s*"(.+)"', re.M)


def log(m):
    print(m, flush=True)


def hr(t):
    log("\n" + "=" * 78)
    log(t)
    log("=" * 78)


# ============================ 标注解析 ============================

def parse_textgrid(path):
    """长格式 Praat TextGrid -> {tier名: [(xmin, xmax, text)]}.
    只认长格式(AliMeeting 就是长格式, 实测文件头是 'Object class = "TextGrid"' + item []),
    不做短格式兼容: 少一条没人会走到的分支比"顺手写全"更值。"""
    txt = open(path, encoding="utf-8", errors="replace").read()
    out = {}
    # 按 item 切块, 块内再取 name 与 intervals 的 xmin/xmax/text
    blocks = re.split(r"item\s*\[\d+\]:", txt)[1:]
    for b in blocks:
        nm = TIER_RE.search(b)
        if not nm:
            continue
        tier = nm.group(1)
        segs = []
        # 逐个 interval 子块: 形如 intervals [k]: xmin=… xmax=… text="…"
        for ib in re.split(r"intervals\s*\[\d+\]:", b)[1:]:
            xs = re.search(r"xmin\s*=\s*([\d.]+)", ib)
            xe = re.search(r"xmax\s*=\s*([\d.]+)", ib)
            tx = re.search(r'text\s*=\s*"(.*?)"', ib, re.S)
            if xs and xe:
                segs.append((float(xs.group(1)), float(xe.group(1)),
                             (tx.group(1) if tx else "").strip()))
        out[tier] = segs
    return out


def scan(corpus, max_meetings):
    """-> (meetings, far_tg_dir) 其中 meetings = {meeting_key: [(spk, wav, near_textgrid)]}

    近场标注是**每人一个 TextGrid**(实测 R8007_M8011_N_SPK8066.TextGrid, 单 tier 名为
    c1), 不是一场会议一个 —— 与远场(整场一个多 tier 文件)不同。所以说话人身份直接来自
    文件名, 不需要按 tier 名匹配; 少一层映射就少一类错。
    远场标注目录单独返回: 它是"这一刻还有谁在说话"的唯一来源(串音过滤要用)。"""
    near_wav = os.path.join(corpus, "Eval_Ali_near", "audio_dir")
    near_tg = os.path.join(corpus, "Eval_Ali_near", "textgrid_dir")
    far_tg = os.path.join(corpus, "Eval_Ali_far", "textgrid_dir")
    if not os.path.isdir(near_wav):
        raise SystemExit(f"找不到近场目录: {near_wav}\n(应传 Eval_Ali 目录, 内含 Eval_Ali_near/)")
    meetings = defaultdict(list)
    for f in sorted(os.listdir(near_wav)):
        m = NEAR_NAME_RE.match(f)
        if not m:
            continue
        tg = os.path.join(near_tg, f[:-len(".wav")] + ".TextGrid")
        if not os.path.exists(tg):
            continue
        meetings[m.group(1)].append((m.group(2), os.path.join(near_wav, f), tg))
    out = {k: v for k, v in meetings.items() if len(v) >= 2}
    if max_meetings:
        out = dict(sorted(out.items())[:max_meetings])
    return out, far_tg


# ============================ 取干净语音段 ============================

def load_mono(path, sr=16000):
    import soundfile as sf

    a, r = sf.read(path, dtype="float32")
    if a.ndim > 1:
        a = a[:, 0]
    if r != sr:
        n = int(len(a) * sr / r)
        a = np.interp(np.arange(n), np.arange(len(a)), a).astype(np.float32)
    return a


def track_noise_floor(a, frame=160):
    """整条近场轨的噪声底(帧 RMS 的 10 分位), 作为"这段到底有没有人在说话"的绝对参照.
    必须用全轨而不是段内分位数: 段内 p10 落在语音自身的动态范围内, 拿它当底会把大量
    真实语音帧判成静音(实测连续讲话段的有声帧占比因此只有 0.6~0.85)。"""
    F = len(a) // frame * frame
    if F < frame * 10:
        return 0.0
    env = np.sqrt(np.mean(a[:F].reshape(-1, frame) ** 2, axis=1))
    return float(np.percentile(env, 10))


def load_other_intervals(far_tg, self_spk, pad=0.1):
    """远场多说话人标注 -> 除自己外所有人的合并区间(两侧各放宽 pad 秒).

    为什么用远场标注算重叠, 而不是在近场音频上测能量判"纯不纯": 近场轨动态范围极大,
    能量判据区分不了"本人在轻声说"和"没人在说", 实测会把正常语音段滤掉一半以上。
    而"这一刻还有谁在说话"是标注里写明的事实 —— 用它筛串音是零假设的。
    (远场各 tier 形如 N_SPK8066, 与近场同一批人、同一时间轴)"""
    tiers = parse_textgrid(far_tg)
    iv = []
    for name, segs in tiers.items():
        if self_spk in name:
            continue
        iv.extend((s - pad, e + pad) for s, e, _ in segs if e > s)
    if not iv:
        return []
    iv.sort()
    merged = [list(iv[0])]
    for s, e in iv[1:]:
        if s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return [(s, e) for s, e in merged]


def overlap_ratio(s, e, merged, lo_hint=None):
    """[s,e] 与"别人在说话"的合并区间重叠了多少比例."""
    if not merged:
        return 0.0
    i = bisect_right(merged, (s, float("inf"))) - 1
    tot = 0.0
    while i < len(merged) and merged[i][0] < e:
        a, b = merged[i]
        if b > s:
            tot += min(e, b) - max(s, a)
        i += 1
    return max(0.0, min(1.0, tot / (e - s))) if e > s else 1.0


def voiced_ratio(seg, nf, frame=160):
    F = len(seg) // frame * frame
    if F < frame:
        return 0.0
    env = np.sqrt(np.mean(seg[:F].reshape(-1, frame) ** 2, axis=1))
    return float(np.mean(env > max(nf * 5.0, 1e-4)))


def speaker_segments(a, intervals, others, nf, max_overlap=MAX_OVERLAP, cap=40):
    """某人的一段近场流 -> 若干可用于出声纹的干净片段(按时序).
    保留条件: 时长够 + 别人几乎没插话(重叠 ≤ max_overlap) + 确实有人在说话.
    先判重叠再判能量: 重叠是标注事实(便宜且确定), 能量只用来兜住"标注说有、音频里没人"。
    """
    out = []
    for (s, e, text) in intervals:
        if text == "" or e - s < MIN_SEC:
            continue
        if e - s > MAX_SEC:
            # 长区间均匀切块: 一个向量代表 20s 语音会把音色平均掉(与线上取中段的口径也不符)
            n = int((e - s) // MAX_SEC) + 1
            step = (e - s) / n
            out.extend(speaker_segments(a, [(s + k * step, s + (k + 1) * step, text)
                                           for k in range(n)], others, nf, max_overlap, cap))
            continue
        if overlap_ratio(s, e, others) > max_overlap:
            continue
        i0 = max(0, int((s + EDGE_TRIM) * SR))
        i1 = min(int((e - EDGE_TRIM) * SR), len(a))
        seg = a[i0:i1]
        if len(seg) < int(MIN_SEC * SR) or voiced_ratio(seg, nf) < VOICED_MIN:
            continue
        out.append((round(s, 2), round(e, 2), seg, text[:50]))
        if len(out) >= cap:
            break
    return out


# ============================ 统计 ============================

def pick(rows, target_fpr):
    """阈值扫表(rows=[(阈值, 冒名放行率, 本人误拒率)])里, 满足"冒名放行率 ≤ target"的
    **最低**阈值。
    方向别搞反: 阈值越高越严格 → 放行率越低, 所以满足约束的是一整段高阈值区; 取最高的
    那个会得到"放行率 0% 但本人几乎全被拒"的无用工作点。取最低 = 在满足约束的前提下最宽松。
    """
    ok = [r for r in rows if r[1] <= target_fpr]
    return min(ok, key=lambda r: r[0]) if ok else None


# ================================ 主流程 ================================

def main():
    ap = argparse.ArgumentParser(description="AliMeeting 人工标注驱动的声纹阈值客观验证")
    ap.add_argument("corpus", help="Eval_Ali 目录(内含 Eval_Ali_near/)")
    ap.add_argument("--per-speaker", type=int, default=40, help="每人最多取多少段(默认 40)")
    ap.add_argument("--meetings", type=int, default=0, help="限制会议数(0=全部)")
    ap.add_argument("--max-overlap", type=float, default=MAX_OVERLAP,
                    help="段内允许他人同时说话的比例上限, 串音过滤(默认 0.1)")
    ap.add_argument("--thresholds", default="0.5,0.45,0.4,0.35", help="误报/检出评估的阈值列表")
    ap.add_argument("--json", dest="json_out")
    args = ap.parse_args()

    os.environ["SPK_ENABLED"] = "true"
    import server

    server.CFG.spk_enabled = True
    hr(f"AliMeeting 近场验证  (线上参数: min_dur={server.CFG.spk_min_dur} "
       f"min_hist={server.SPK_MIN_HISTORY} thr={server.CFG.spk_sim_threshold} "
       f"freeze={server.CFG.spk_freeze_after}/{server.CFG.spk_unfreeze_after})")

    meetings, far_tg_dir = scan(args.corpus, args.meetings)
    if not meetings:
        raise SystemExit("没解析到会议(需要 ≥2 个近场说话人 + TextGrid)")
    log(f"会议 {len(meetings)} 场:")
    for k, v in sorted(meetings.items()):
        log(f"  {k}: {len(v)} 人有近场录音")

    log("\n按 TextGrid 区间切个人语音并出声纹…")
    embs = {}          # (meeting, spk) -> [(t0, vec, text)]

    def work(mk):
        """一场会议 -> [(spk, 干净片段)].
        并发 2: 近场 wav 是整场会议(实测 1863s ≈ 119MB float32), 并发高了纯吃内存。"""
        meet, people = mk
        far = os.path.join(far_tg_dir, f"{meet}.TextGrid")
        res = []
        for spk, wav, tgpath in sorted(people):
            audio = load_mono(wav)
            iv = next(iter(parse_textgrid(tgpath).values()), [])
            # 每场会议的"别人区间"合并一次即够(同一份用于该场所有人, 只是排除对象不同)
            others = load_other_intervals(far, spk) if os.path.exists(far) else []
            res.append((spk, speaker_segments(audio, iv, others,
                                              track_noise_floor(audio),
                                              args.max_overlap, args.per_speaker)))
        return meet, res

    loaded = {}
    with ThreadPoolExecutor(max_workers=2) as ex:
        for meet, res in ex.map(work, sorted(meetings.items())):
            loaded[meet] = res

    total = 0
    for meet, res in sorted(loaded.items()):
        for spk, segs in res:
            vecs = embed_all(segs, server)
            embs[(meet, spk)] = vecs
            total += len(vecs)
            log(f"  {meet} SPK{spk}: {len(segs)} 段 -> {len(vecs)} 个向量")
    log(f"共 {total} 个声纹向量")
    if total < 40:
        raise SystemExit("样本太少, 无法验证")

    thrs = [float(x) for x in args.thresholds.split(",")]

    # ---------- [A] 静态识别力 ----------
    hr("[A] 静态识别力: 同人不同时刻 vs 同会议不同人")
    pos, neg = [], []
    for meet in loaded:
        spks = [s for (m, s), v in embs.items() if m == meet and len(v) >= 3]
        for s in spks:
            V = [v for _, v, _ in embs[(meet, s)]]
            pos += [float(V[i] @ V[j]) for i in range(len(V)) for j in range(i + 1, len(V))]
        for i, a in enumerate(spks):
            for b in spks[i + 1:]:
                A = [v for _, v, _ in embs[(meet, a)]]
                B = [v for _, v, _ in embs[(meet, b)]]
                neg += [float(x @ y) for x in A for y in B]
    pos, neg = np.array(pos), np.array(neg)
    log(f"正样本 同人不同时刻: {len(pos)} 对  均值 {pos.mean():.3f} p5 {np.percentile(pos,5):.3f} min {pos.min():.3f}")
    log(f"负样本 同会议不同人: {len(neg)} 对  均值 {neg.mean():.3f} p95 {np.percentile(neg,95):.3f} max {neg.max():.3f}")
    gap = float(np.percentile(pos, 5) - np.percentile(neg, 95))
    log(f"离隙(正p5 − 负p95) = {gap:+.3f}  {'← 存在可分离带' if gap > 0 else '← 分布重叠, 无法定阈值'}")
    rows = []
    for t in np.arange(0.10, 0.93, 0.05):
        rows.append((float(t), float(np.mean(neg >= t)), float(np.mean(pos < t))))
    log(f"  {'阈值':>6} {'冒名放行率':>10} {'本人误拒率':>10}")
    for t, fpr, fnr in rows:
        log(f"  {t:>6.2f} {fpr:>10.1%} {fnr:>10.1%}")
    eer = min(rows, key=lambda r: abs(r[1] - r[2]))
    log(f"EER ≈ {eer[1]:.1%} @ 阈值 {eer[0]:.2f}")
    for tgt in (0.01, 0.05):
        r = pick(rows, tgt)
        if r:
            log(f"  要冒名放行 ≤{tgt:.0%}: 最低可用阈值 {r[0]:.2f}(此时本人误拒 {r[2]:.1%})")
    strict = pick(rows, 0.01)

    # ---------- [B] 第一档在线回放 ----------
    hr("[B] 第一档在线回放(线上同一套 spk_similarity)")
    log("B1. 本人全程一路流: 相似度骤降 = 误报(第一档的噪声地板)")
    log(f"  {'会议':<14} {'SPK':<7} {'段数':>4} " + " ".join(f"{'告警@'+str(t):>10}" for t in thrs))
    own_series = defaultdict(list)
    for (meet, spk), vecs in sorted(embs.items()):
        if len(vecs) < 8:
            continue
        server._spk_traj.clear()
        k = server.spk_key(meet, spk)
        sims = [s for s, _ in (server.spk_similarity(k, v) for _, v, _ in vecs)]
        got = np.array([s for s in sims if s is not None])
        if got.size < 6:
            continue
        own_series[meet].append(got)
        log(f"  {meet:<14} {spk:<7} {got.size:>4} " +
            " ".join(f"{float(np.mean(got < t)) * 100:>9.0f}%" for t in thrs))
    log("")
    for t in thrs:
        vals = [float(np.mean(g < t)) for g in sum(own_series.values(), [])]
        if vals:
            log(f"  阈值 {t}: 本人流误报率 均值 {np.mean(vals):.1%} 最差 {np.max(vals):.1%}")

    log("\nB2. 设备被别人拿去用: 本人前半段 + 同会议另一人后半段 -> 后半段低分比例 = 检出率")
    log(f"  {'会议':<14} {'本人':<7} {'冒名者':<7} {'段数':>4} " + " ".join(f"{'检出@'+str(t):>10}" for t in thrs))
    det_series = defaultdict(list)
    for meet, info in sorted(loaded.items()):
        spks = [s for (m, s), v in embs.items() if m == meet and len(v) >= 8]
        for a in spks:
            for b in [x for x in spks if x != a]:
                A = [v for _, v, _ in embs[(meet, a)]]
                B = [v for _, v, _ in embs[(meet, b)]]
                half = min(len(A), 20)
                tail_n = min(len(B), 20)
                seq = A[:half] + B[:tail_n]
                server._spk_traj.clear()
                k = server.spk_key(meet + "-mix", a)
                sims = [s for s, _ in (server.spk_similarity(k, v) for v in seq)]
                tail = np.array([s for s in sims[half:] if s is not None])
                if tail.size < 5:
                    continue
                det_series[tuple()].append(tail)
                log(f"  {meet:<14} {a:<7} {b:<7} {tail.size:>4} " +
                    " ".join(f"{float(np.mean(tail < t)) * 100:>9.0f}%" for t in thrs))
    log("")
    for t in thrs:
        vals = [float(np.mean(g < t)) for g in det_series[tuple()]]
        if vals:
            log(f"  阈值 {t}: 换人检出率 均值 {np.mean(vals):.1%} 最差 {np.min(vals):.1%}")

    hr("结论")
    log(f"静态可分性: 离隙 {gap:+.3f}; EER {eer[1]:.1%}@{eer[0]:.2f}")
    if strict:
        log(f"若要求冒名放行 ≤1%: 阈值 {strict[0]:.2f}, 代价是本人误拒 {strict[2]:.1%}")
    for t in thrs:
        fa = [float(np.mean(g < t)) for g in sum(own_series.values(), [])]
        de = [float(np.mean(g < t)) for g in det_series[tuple()]]
        if fa and de:
            log(f"阈值 {t}: 第一档误报 {np.mean(fa):.1%} ↔ 换人检出 {np.mean(de):.1%}")
    log("\n判读标准: 第一档只记录观测值不改归属, 所以只看误报率能不能接受;")
    log("          若某阈值下本人误报 >10%, 说明这个相似度根本不该进数据库 —— 该升级做分离, 不是调阈值。")

    if args.json_out:
        json.dump({
            "static": {"gap": gap, "eer_threshold": eer[0], "eer": eer[1],
                       "pos_pairs": int(len(pos)), "neg_pairs": int(len(neg))},
            "online": {str(t): {
                "false_alarm_mean": float(np.mean([float(np.mean(g < t)) for g in sum(own_series.values(), [])])),
                "false_alarm_max": float(np.max([float(np.mean(g < t)) for g in sum(own_series.values(), [])])),
                "detect_mean": float(np.mean([float(np.mean(g < t)) for g in det_series[tuple()]])),
                "detect_min": float(np.min([float(np.mean(g < t)) for g in det_series[tuple()]])),
            } for t in thrs if own_series and det_series},
        }, open(args.json_out, "w"), ensure_ascii=False, indent=1)
        log(f"\n已写 {args.json_out}")
    server._spk_ex.shutdown(wait=False)


def embed_all(segs, server):
    """串行算声纹。CAM++ 同一个模型实例并发推理不安全(与线上把它放进单线程 _spk_ex 是
    同一个理由), 所以这里刻意不开线程 —— 宁可慢, 不冒"向量悄悄错掉"的风险。"""
    out = []
    for (s, e, seg, text) in segs:
        v = server.compute_spk_embedding(np.ascontiguousarray(seg, dtype=np.float32))
        if v is not None:
            out.append((s, v, text))
    return out


if __name__ == "__main__":
    main()
