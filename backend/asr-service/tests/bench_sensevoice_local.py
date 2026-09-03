#!/usr/bin/env python3
"""本机 SenseVoiceSmall 推理耗时实测(决策用, 非生产链路)

用模型自带 example 音频, 分别测 CPU / MPS 两个 device 的 RTF,
并打印峰值 RSS。用来判断"内网自建 SenseVoice"在本机是否可行。

用法: python3 backend/asr-service/tests/bench_sensevoice_local.py [--device cpu]
"""
import os
import sys
import time
import argparse

import numpy as np

ap = argparse.ArgumentParser()
ap.add_argument("--device", default="cpu")
ap.add_argument("--reps", type=int, default=3)
args = ap.parse_args()

os.environ.setdefault("MODELSCOPE_CACHE", os.path.expanduser("~/.cache/modelscope"))

import resource  # 取 RSS, 免装 psutil


def rss_mb():
    # ru_maxrss 在 macOS 是字节, Linux 是 KB
    v = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return v / 1024 / 1024 if sys.platform == "darwin" else v / 1024


from funasr import AutoModel  # noqa: E402

model_dir = os.path.expanduser("~/.cache/modelscope/hub/models/iic/SenseVoiceSmall")
if not os.path.isdir(model_dir):
    print(f"模型未缓存: {model_dir}")
    sys.exit(2)

t0 = time.time()
# 注: 日志里的 "Loading remote code failed: model" 来自模型目录 config.yaml
# (model: model.SenseVoiceCMVN, 而目录内没有 model.py), 与是否传 remote_code 参数无关;
# funasr 随即用内置 SenseVoice 实现加载(<All keys matched successfully>), 结果有效。
# 另: 生产链路(SvSession)走外部 HTTP API 而非本地 AutoModel, 本脚本仅用于测算
#     "若内网自建 SenseVoice, 本机推理要花多少算力", 不代表现网链路。
model = AutoModel(model=model_dir, trust_remote_code=True, device=args.device, disable_update=True)
load_s = time.time() - t0
print(f"device={args.device}  模型加载 {load_s:.1f}s  常驻内存 {rss_mb():.0f}MB")

# 造不同时长的测试音频: 用 example 的真实语音做拼接(纯音无法评估 ASR)
example = os.path.join(model_dir, "example", "zh.mp3")
if not os.path.exists(example):
    for cand in ("zh.mp3", "en.mp3", "ja.mp3"):
        p = os.path.join(model_dir, "example", cand)
        if os.path.exists(p):
            example = p
            break
if not os.path.exists(example):
    print("找不到 example 音频, 跳过吞吐测试")
    sys.exit(0)

import torchaudio  # noqa: E402
wav, sr = torchaudio.load(example)
wav = wav.mean(dim=0).numpy()
if sr != 16000:
    n = int(len(wav) * 16000 / sr)
    wav = np.interp(np.linspace(0, len(wav) - 1, n), np.arange(len(wav)), wav).astype(np.float32)
    sr = 16000
base_dur = len(wav) / sr
print(f"样本: {example}  原始时长 {base_dur:.1f}s\n")

rows = []
for mult in (1, 3, 6):
    audio = np.tile(wav, mult)
    dur = len(audio) / sr
    times = []
    for _ in range(args.reps):
        t = time.time()
        res = model.generate(input=audio, language="zh", use_itn=True, cache={}, disable_pbar=True, batch_size=1)
        times.append(time.time() - t)
    best = min(times)
    text = (res[0]["text"] if res else "")[:24].replace("\n", " ")
    rows.append((dur, best, dur / best, rss_mb(), text))

print(f"{'音频时长':>9} {'推理耗时':>9} {'RTF':>7} {'倍速':>7} {'内存':>8}  识别结果(截断)")
for dur, cost, speedup, mem, text in rows:
    print(f"{dur:8.1f}s {cost:8.2f}s {1/speedup:7.3f} {speedup:6.1f}x {mem:7.0f}MB  {text}")

print(f"\n判据: RTF<1 才能实时; 多路并发按 路数×音频时长 估 CPU 余量。")
