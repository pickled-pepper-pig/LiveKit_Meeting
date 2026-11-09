#!/usr/bin/env python3
"""SvSession 攒段的不变式测试(不依赖模型、不依赖真实时间, 喂合成信号即可)。

为什么需要它: 帧级落刀改的是"切点两侧的样本归谁"。这类改动出错的症状都不是崩溃,
而是静默的两种坏结果 —— 段与段**重叠**(同一句话在相邻两行各出现一次, 字幕看起来在复读)
或**空洞**(切点之后的样本被丢掉, 表现为纪要里莫名少了一句)。两种都不会报错,
只能靠不变式断言拦住。

跑法: cd backend/asr-service && python tests/test_sv_frame_vad.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import numpy as np  # noqa: E402
import server  # noqa: E402

SR = server.SR
CHUNK = 9600                     # 与网关 ASR_CHUNK_SAMPLES 同口径(600ms @16k)
FAILS = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def synth(script, speech_rms, noise_rms=0.0006):
    """按 [(kind, 秒)] 生成信号, 返回 (样本数组, 语音区间[(起秒,止秒)])。

    帧内电平刻意抖动(±35%), 免得测试只覆盖"帧内恒定能量"这种现实里不存在的干净信号 ——
    电平抖动会不会让迟滞失效、把一句中间喘气的停顿当成句尾, 只有抖动信号才测得出来。
    """
    out, regions, t = [], [], 0.0
    for kind, sec in script:
        n = int(round(sec * SR))
        if kind == "speech":
            rng = np.random.default_rng(int(t * 1000) + n)
            env = speech_rms * (1.0 + 0.35 * rng.standard_normal(n // 300 + 1))
            env = np.clip(np.repeat(env, 300)[:n], speech_rms * 0.35, speech_rms * 3)
            seg = env * np.sin(2 * np.pi * 220 * np.arange(n) / SR)
            regions.append((t, t + sec))
        else:
            seg = np.full(n, noise_rms) * np.sign(np.sin(2 * np.pi * 900 * np.arange(n) / SR))
        out.append(seg.astype(np.float32))
        t += sec
    return np.concatenate(out), regions


def run(script, speech_rms, frame_vad=True):
    """喂给 SvSession, 返回 [(start_sec, end_sec, 段内样本数)]。"""
    old = server.SV_FRAME_VAD
    server.SV_FRAME_VAD = frame_vad
    try:
        st, audio, _ = server.SvSession(), synth(script, speech_rms)[0], None
        got = []
        for i in range(0, len(audio), CHUNK):
            block = audio[i: i + CHUNK]
            if len(block) < CHUNK:                      # 补齐成整块, 避免尾块改变帧网格判定
                block = np.concatenate([block, np.zeros(CHUNK - len(block), dtype=np.float32)])
            _, fin = st.feed(block)
            if fin:
                seg, s, e = fin
                got.append((s, e, len(seg)))
        t = st.tail()
        if t:
            got.append((t[1], t[2], len(t[0])))
        return got
    finally:
        server.SV_FRAME_VAD = old


def union_covers(got, lo, hi, tol):
    """段区间并集是否覆盖 [lo,hi]。

    只对**待覆盖的语音区间**收缩 tol, 段区间原样用: 两侧都收缩会在相邻段之间凭空造出
    2*tol 的接缝, 把"首尾正好相接"的段误判成丢内容(第一版就栽在这里)。
    """
    iv = sorted((s, e) for s, e, _ in got if e > s)
    target = (lo + tol, hi - tol)
    if target[1] <= target[0]:
        return True
    cur = target[0]
    for a, b in iv:
        if a <= cur + 1e-6:
            cur = max(cur, b)
        if cur >= target[1]:
            return True
    return cur >= target[1]


def invariants(name, got, regions, tol_end=0.45):
    cap = server.SV_MAX_BUFFER
    print(f"[{name}] 段 {len(got)}: " + " ".join(f"{s:.2f}-{e:.2f}" for s, e, _ in got)
          + " | 语音真值: " + " ".join(f"{a:.2f}-{b:.2f}" for a, b in regions))
    for k, (s, e, n) in enumerate(got):
        check(abs((e - s) - n / SR) < 1e-6,
              f"[{name}] 第{k}段时长与样本数不一致: end-start={e - s:.4f}s 但样本 {n / SR:.4f}s")
        check(e > s, f"[{name}] 第{k}段 end<=start ({s}, {e})")
        if k + 1 < len(got):
            check(got[k + 1][0] >= e - 0.001,
                  f"[{name}] 第{k}段与第{k + 1}段重叠({e:.3f} > {got[k + 1][0]:.3f}) = 同一句会播两遍")
    # 内容不丢: 每段真值语音都要被覆盖
    for a, b in regions:
        check(union_covers(got, a, b, 0.1),
              f"[{name}] 语音区间 {a:.2f}-{b:.2f}s 未被任何段覆盖 = 那句话被丢了")
    # 边界要落在句尾(被 15s 上限硬切的除外)
    ends = [b for _, b in regions]
    forced = 0
    for s, e, _ in got[:-1]:
        if e - s >= cap - 0.7:
            forced += 1
            continue
        if not any(abs(e - b) <= tol_end for b in ends):
            check(any(abs(e - b) <= tol_end for b in ends),
                  f"[{name}] 段尾 {e:.2f}s 不在任何句尾 {['%.1f' % b for b in ends]} 附近 = 把句子劈断了")
    return forced


def main():
    # ---- 场景 1: 常规多句(句长 1.5~8s, 停顿 0.3~1.2s), 安静设备 ----
    s1 = [("silence", 1.0), ("speech", 3.0), ("silence", 0.9), ("speech", 1.6),
          ("silence", 0.45), ("speech", 5.0), ("silence", 1.2), ("speech", 2.4),
          ("silence", 0.6), ("speech", 7.5), ("silence", 1.0)]
    _, r1 = synth(s1, 0.032)
    g1 = run(s1, 0.032)
    invariants("场景1/安静设备", g1, r1)

    # ---- 场景 2: 同一场景换响设备(语音电平 0.067, 历史注释里的第二份实测值) ----
    g2 = run(s1, 0.067)
    invariants("场景2/响设备", g2, r1)

    # ---- 场景 3: 短应答 + 长静默(必须出字, 且不能因为攒着不出而把后面判成低占比) ----
    s3 = [("silence", 0.5), ("speech", 0.7), ("silence", 10.0), ("speech", 2.5),
          ("silence", 0.8), ("speech", 1.0)]
    _, r3 = synth(s3, 0.04)
    g3 = run(s3, 0.04)
    invariants("场景3/短应答+长静默", g3, r3)

    # ---- 场景 4: 连续长发言(必须仍被 15s 上限兜住, 且兜底切点两侧不丢样本) ----
    s4 = [("silence", 0.4), ("speech", 38.0), ("silence", 1.0), ("speech", 2.0)]
    _, r4 = synth(s4, 0.05)
    g4 = run(s4, 0.05)
    invariants("场景4/连续长发言", g4, r4)
    check(any(e - s >= server.SV_MAX_BUFFER - 0.5 for s, e, _ in g4),
          "场景4: 连续 38s 发言没有被 SV_MAX_BUFFER 兜住 = 长发言会无限攒段, 字幕永不落地")

    # ---- 场景 5: 句内 0.35s 短停顿(喘气), 不得被当成句尾切碎 ----
    s5 = [("silence", 0.5), ("speech", 3.0), ("silence", 0.35), ("speech", 3.0),
          ("silence", 1.1), ("speech", 2.0)]
    _, r5 = synth(s5, 0.04)
    g5 = run(s5, 0.04)
    invariants("场景5/句内喘气", g5, r5, tol_end=1.0)
    merged = [x for x in g5 if x[1] - x[0] > 5.8]
    check(len(merged) >= 1,
          f"场景5: 句内 0.35s 喘气把一句切成了两半(段: {['%.2f-%.2f' % (s, e) for s, e, _ in g5]})")

    # ---- 场景 6: 帧级路径必须真的在句尾落刀(否则只是把历史行为换了个名字) ----
    # 场景1 的四个句间停顿是 0.9 / 0.45 / 1.2 / 0.6 秒, 达标线 SV_SILENCE_DURATION=0.8s,
    # 所以**只有两个**该落刀 —— 落 2 刀是对的, 落 0 刀(只剩 15s 硬切)才是 A 方案没生效。
    ends1 = [b for _, b in r1]
    tol = 0.5
    on_ends = sum(1 for _, e, _ in g1[:-1] if any(abs(e - b) <= tol for b in ends1))
    cap1 = sum(1 for s, e, _ in g1 if e - s >= server.SV_MAX_BUFFER - 0.7)
    check(cap1 == 0 and on_ends >= 2,
          f"场景6: 四个停顿里两个达标(0.9s/1.2s), 应落刀 >=2 次; 实得 段尾落刀 {on_ends} 次, "
          f"15s 上限硬切 {cap1} 次, 段 = {['%.2f-%.2f' % (s, e) for s, e, _ in g1]}")

    # ---- 新旧对比(只打印, 不作断言): 帧级路径应当更少、更贴近句尾 ----
    for label, sc, rms in [("场景1", s1, 0.032), ("场景4", s4, 0.05)]:
        old = run(sc, rms, frame_vad=False)
        new = run(sc, rms, frame_vad=True)
        cap = server.SV_MAX_BUFFER
        f_old = sum(1 for s, e, _ in old if e - s >= cap - 0.7)
        f_new = sum(1 for s, e, _ in new if e - s >= cap - 0.7)
        print(f"[对比] {label}: 旧路径 {len(old)} 段/硬切 {f_old} | "
              f"新路径 {len(new)} 段/硬切 {f_new} | "
              f"新路径段长 {['%.1fs' % (e - s) for s, e, _ in new]}")

    if FAILS:
        print(f"\n失败 {len(FAILS)} 项:")
        for m in FAILS:
            print("  -", m)
        return 1
    print("\n全部不变式通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
