#!/usr/bin/env python3
"""攒段(Endpointing)参数 A/B 实测: 真实流式链路下的"说完→出字"体感延迟

原理: 用真实语音(zh.mp3) + 已知时长静音间隔拼一条音频, 以【实时速度】喂给
asr-service 的 SenseVoiceSmall 路径(与生产链路同一段代码: SvSession 攒段 -> API),
记录每个 final 到达的墙钟时刻, 与拼接时已知的"该段话说完"时刻相减 = 字幕滞后。

每个配置拉起一个独立 asr-service 子进程(环境变量覆盖攒段参数), 保证互不污染。

用法: python3 backend/asr-service/tests/measure_endpointing.py
可选: --configs 1.5:30,0.8:15  (格式 SV_SILENCE_DURATION:SV_MAX_BUFFER)
      --port 18899
"""
import argparse
import asyncio
import base64
import json
import os
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

SR = 16000
HERE = Path(__file__).parent
SERVER = HERE.parent / "server.py"

ap = argparse.ArgumentParser()
ap.add_argument("--configs", default="1.5:30,0.8:15")
ap.add_argument("--port", type=int, default=18899)
args = ap.parse_args()

# ---- 素材: SenseVoice 自带中文例句(真实语音, 纯音会被幻觉过滤) ----
example = os.path.expanduser("~/.cache/modelscope/hub/models/iic/SenseVoiceSmall/example/zh.mp3")
if not os.path.exists(example):
    print(f"找不到素材: {example}")
    sys.exit(2)
with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
    tmp = tf.name
subprocess.run(
    ["ffmpeg", "-v", "error", "-y", "-i", example, "-ar", str(SR), "-ac", "1", tmp],
    check=True,
)
import wave as wv

with wv.open(tmp) as f:
    speech = np.frombuffer(f.readframes(f.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
os.unlink(tmp)

# ---- 拼接: 说 ~5.6s -> 停 2.5s -> 说 -> 停 -> 说 -> 停 4s(尾段落定) ----
GAP = 2.5
TAIL = 4.0
sil = np.zeros(int(SR * GAP), dtype=np.float32)
tail = np.zeros(int(SR * TAIL), dtype=np.float32)
audio = np.concatenate([speech, sil, speech, sil, speech, tail])
speech_end = [len(speech) / SR, 2 * len(speech) / SR + GAP, 3 * len(speech) / SR + 2 * GAP]
print(f"素材时长 {len(speech)/SR:.1f}s  总时长 {len(audio)/SR:.1f}s  三个句尾@ {['%.1fs' % t for t in speech_end]}\n")


def port_open(port):
    with socket.socket() as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) == 0


async def run_config(sv_silence, sv_max, port):
    env = {
        **os.environ,
        "ASR_SERVICE_PORT": str(port),
        "SV_SILENCE_DURATION": str(sv_silence),
        "SV_MAX_BUFFER": str(sv_max),
        "PUNC_ENABLED": "false",  # sv 路径不需要标点模型, 加速子进程预热
    }
    logf = open(f"/tmp/asr_ab_{sv_silence}_{sv_max}.log", "w")
    proc = subprocess.Popen(
        [sys.executable, str(SERVER)], cwd=str(SERVER.parent), env=env, stdout=logf, stderr=subprocess.STDOUT
    )
    try:
        for _ in range(100):
            if port_open(port):
                break
            await asyncio.sleep(0.2)
        else:
            raise RuntimeError("asr-service 子进程未起来, 看 /tmp/asr_ab_*.log")

        import websockets

        async with websockets.connect(f"ws://127.0.0.1:{port}", max_size=16 * 1024 * 1024) as ws:
            await ws.send(json.dumps({"action": "start_session", "room": "ab-test",
                                      "participant": "p1", "speaker_name": "AB", "asr_model": "SenseVoiceSmall"}))
            await asyncio.wait_for(ws.recv(), 10)  # session_started

            finals = []  # (arrival_monotonic, text, start, end)

            async def reader():
                while True:
                    try:
                        raw = await asyncio.wait_for(ws.recv(), 0.5)
                    except asyncio.TimeoutError:
                        continue
                    m = json.loads(raw)
                    for seg in m.get("segments", []):
                        finals.append((time.monotonic(), seg.get("text", ""),
                                       seg.get("start", 0), seg.get("end", 0)))

            rt = asyncio.create_task(reader())
            t0 = time.monotonic()
            frame = int(SR * 0.1)
            for i in range(0, len(audio), frame):
                chunk = (audio[i : i + frame] * 32768).clip(-32768, 32767).astype(np.int16)
                await ws.send(json.dumps({"action": "audio_chunk",
                                          "audio": base64.b64encode(chunk.tobytes()).decode()}))
                # 实时限速: 不提前把音频灌完, 否则测不出真实体感延迟
                ahead = t0 + (i + frame) / SR - time.monotonic()
                if ahead > 0:
                    await asyncio.sleep(ahead)
            await asyncio.sleep(3)  # 等尾段 final
            await ws.send(json.dumps({"action": "end_session"}))
            await asyncio.sleep(1)
            rt.cancel()

        # 归因: final 段的 end(含尾静音)落在哪个句尾区间
        rows = []
        for arr, text, s, e in finals:
            j = sum(1 for t in speech_end if t < e) - 1
            if 0 <= j < len(speech_end):
                rows.append((e - s, arr - (t0 + speech_end[j]), text))
        return rows
    finally:
        proc.terminate()
        proc.wait(timeout=5)
        logf.close()
        await asyncio.sleep(1)


async def main():
    summary = []
    for spec in args.configs.split(","):
        sil_cfg, maxb = (float(x) for x in spec.split(":"))
        print(f"== 配置 SV_SILENCE_DURATION={sil_cfg} SV_MAX_BUFFER={maxb} ==")
        rows = await run_config(sil_cfg, maxb, args.port)
        for dur, lat, text in rows:
            print(f"   段长{dur:5.1f}s  说完→出字 {lat:5.2f}s  '{text[:30]}'")
        if not rows:
            print("   (无 final, 检查 /tmp/asr_ab_*.log 与 API Key)")
            continue
        lats = sorted(r[1] for r in rows)
        summary.append({
            "SV_SILENCE_DURATION": sil_cfg,
            "SV_MAX_BUFFER": maxb,
            "finals": len(rows),
            "说完→出字 p50": round(statistics.median(lats), 2),
            "说完→出字 max": round(max(lats), 2),
            "段长均值(s)": round(statistics.mean(r[0] for r in rows), 1),
        })
        print()

    print("\n===== A/B 汇总 =====")
    if summary:
        cols = summary[0].keys()
        print(" | ".join(f"{c:>20}" for c in cols))
        for r in summary:
            print(" | ".join(f"{str(r[c]):>20}" for c in cols))
        print("\n判据: p50 越小越好; 段长均值骤降说明句子被切碎(转写可读性变差), 需要权衡。")


asyncio.run(main())
