#!/usr/bin/env python3
"""说话人相似度(CAM++, 第一档)单测.

覆盖三类真正会出错的地方:

  1) 轨迹逻辑 —— 历史不足时**必须**不下发数值(拿首段自身当基线必然得到 1.0, 那是
     会把阈值标定带偏的假数据); 轨迹**只能装本人的段**(低于门槛的段一律不入库),
     且连续低分后要冻结基线。这一条是本功能唯一的失败模式所在: 轨迹一旦跟进了
     冒名者的向量, 相似度就会掉下去又爬回来, 换人永远检不出(实测这样只检出 32%)。
     另外必须能被清理。
  2) 降级 —— 模型缺失/推理抛异常/零向量都必须安静返回 None, 绝不能把异常冒到字幕链路。
  3) audio 字段泄漏 —— 它是 numpy 数组, 一旦跟着 send -> json.dumps 就会 TypeError,
     而 send() 把异常吞了, 表现为"这句字幕静默消失"而不是报错。这是本功能最坏的
     失败模式, 所以第 9 节不只检查"没有 audio", 还反过来断言 final **确实到达了**。

用法: python3 tests/test_speaker_similarity.py   (任意目录)
"""
import asyncio
import base64
import json
import logging
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import numpy as np  # noqa: E402
import server  # noqa: E402

PASS = FAIL = 0


def ok(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {name}" + (f" — {extra}" if extra else ""))
    else:
        FAIL += 1
        print(f"  FAIL  {name}" + (f" — {extra}" if extra else ""))


def reset_traj():
    server._spk_traj.clear()


def unit(v):
    v = np.asarray(v, dtype=np.float32)
    return (v / np.linalg.norm(v)).astype(np.float32)


def loud_chunk(sec=3.0):
    """能量高于 SV_SPEECH_THRESHOLD 的"有人说话"音频"""
    return (np.ones(int(sec * server.SR)) * 20000).astype(np.int16)


def silent_chunk(sec=1.0):
    return np.zeros(int(sec * server.SR), dtype=np.int16)


def b64(int16_arr):
    return base64.b64encode(int16_arr.tobytes()).decode()


class FakeTensor:
    """模仿 funasr 返回的张量: 只需要 detach().cpu().numpy()"""

    def __init__(self, arr):
        self._a = np.asarray(arr, dtype=np.float32)

    def detach(self):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return self._a


class FakeModel:
    def __init__(self, payload=None, raises=None):
        self.payload, self.raises, self.got = payload, raises, []

    def generate(self, input=None, fs=None, **kw):
        self.got.append((input, fs))
        if self.raises:
            raise self.raises
        return self.payload


# ==================== 1. 默认配置 ====================
print("\n[1] 默认配置")
ok("默认 SPK_ENABLED=false(阈值未标定前不默认开)", server.CFG.spk_enabled is False)
ok("spk_min_dur 默认 1.5s", abs(server.CFG.spk_min_dur - 1.5) < 1e-9, str(server.CFG.spk_min_dur))
ok("SPK_MIN_HISTORY>=2(否则首段自身当基线得到假的 1.0)", server.SPK_MIN_HISTORY >= 2, str(server.SPK_MIN_HISTORY))
ok("默认阈值落在 AliMeeting 标定过的区间内",
   0.35 <= server.CFG.spk_sim_threshold <= 0.60, str(server.CFG.spk_sim_threshold))
ok("SPK_FREEZE_AFTER>=2(单段低分就冻结会把本人锁在门外)",
   server.CFG.spk_freeze_after >= 2, str(server.CFG.spk_freeze_after))
ok("SPK_UNFREEZE_AFTER>=2(一段像本人就解冻等于没有迟滞)",
   server.CFG.spk_unfreeze_after >= 2, str(server.CFG.spk_unfreeze_after))
ok("开关关闭时 get_spk_model 直接返回 None(不加载模型不占内存)", server.get_spk_model() is None)


# ==================== 2. 轨迹: 历史门槛 / 相似度 / 封顶 ====================
print("\n[2] 轨迹逻辑")
reset_traj()
k = server.spk_key("room1", "alice")
ok("spk_key 对 None 容错", server.spk_key(None, None) == ("", ""))
ok("房间+人 组合互不串", server.spk_key("r", "a") != server.spk_key("r", "b"))

sim, n = server.spk_similarity(k, unit([1, 0, 0, 0]))
ok("首段不下发数值(无任何本人证据)", sim is None, f"sim={sim}")
ok("首段报告历史 0 段", n == 0, f"n={n}")

sim, n = server.spk_similarity(k, unit([0.99, 0.14, 0, 0]))
ok("第二段历史仍不足 -> 不下发", sim is None, f"sim={sim}")
ok("第二段报告历史 1 段", n == 1, f"n={n}")

sim, n = server.spk_similarity(k, unit([0.99, 0.14, 0, 0]))
ok("第三段历史够了 -> 下发数值", isinstance(sim, float), f"sim={sim}")
ok("第三段报告历史 2 段", n == 2, f"n={n}")
ok("相似向量相似度接近 1", sim is not None and sim > 0.9, f"sim={sim}")

reset_traj()
kb = server.spk_key("room1", "bob")
for _ in range(server.SPK_MIN_HISTORY):
    server.spk_similarity(kb, unit([1, 0, 0, 0]))
sim, _ = server.spk_similarity(kb, unit([0, 1, 0, 0]))
ok("正交向量(换人)相似度接近 0", sim is not None and sim < 0.2, f"sim={sim}")

reset_traj()
kc = server.spk_key("room1", "carol")
for i in range(30):
    server.spk_similarity(kc, unit([1, i * 0.001, 0, 0]))
ok("窗口受 spk_traj_max 封顶", len(server._spk_traj[kc]["win"]) == server.CFG.spk_traj_max,
   f"{len(server._spk_traj[kc]['win'])}/{server.CFG.spk_traj_max}")
ok("轨迹存的是单位向量",
   all(abs(float(np.linalg.norm(v)) - 1) < 1e-5 for v in server._spk_traj[kc]["win"]))

# 本节是"冻结基线 + 门控写入"的理由: 20 段本人之后立刻换人, 相似度必须马上掉。
# 若是累加质心, 前 20 段的权重会把新段的差异稀释到掉不下来。
reset_traj()
kd = server.spk_key("room1", "dave")
for _ in range(20):
    server.spk_similarity(kd, unit([1, 0, 0, 0]))
sim, _ = server.spk_similarity(kd, unit([0, 1, 0, 0]))
ok("共设备换人能立刻掉下相似度", sim is not None and sim < 0.2, f"sim={sim}")

reset_traj()
ke = server.spk_key("room1", "erin")
sims = [server.spk_similarity(ke, unit([1, 0, 0, 0]))[0] for _ in range(4)]
ok("同人恒定输入时相似度稳定为 1", all(s is None or s > 0.999 for s in sims), str(sims))
reset_traj()


# ==================== 2b. 冒名者不得占领轨迹 ====================
# 这条是整套逻辑的核心回归: 旧实现按"最近 N 段"算质心, 冒名者彼此相似(实测同一人
# 的不同时刻 cosine 0.7 上下), 十几段内质心就被他完全占据 —— 相似度先掉到 0.18 再
# 一路爬回 0.86, 静态 99% 分得开而在线只检出 32%。修法是低分段根本不入库。
print("\n[2b] 冒名者不得占领轨迹(冻结基线)")
reset_traj()
kz = server.spk_key("room1", "zoe")
for _ in range(server.SPK_MIN_HISTORY + 3):
    server.spk_similarity(kz, unit([1, 0, 0, 0]))
imp = [unit([0, 1, i * 0.01, 0]) for i in range(15)]  # 冒名者内部彼此 ~0.999
after = [server.spk_similarity(kz, v)[0] for v in imp]
ok("冒名段连续输入 15 段, 相似度始终不超过门槛",
   all(s is not None and s < server.CFG.spk_sim_threshold for s in after),
   f"首 {after[0]:.2f} 末 {after[-1]:.2f}")
ok("冒名段一段都没进轨迹(不是只把窗口缩短)",
   len(server._spk_traj[kz]["win"]) == server.SPK_MIN_HISTORY + 3,
   f"{len(server._spk_traj[kz]['win'])}")
ok("本人段随后仍能正常下发高相似度",
   server.spk_similarity(kz, unit([1, 0, 0, 0]))[0] > 0.9,
   f"sim={server.spk_similarity(kz, unit([1, 0, 0, 0]))[0]:.2f}")

# 冻结: 单段低分不算数(会议里咳嗽/串音很常见), 连续 SPK_FREEZE_AFTER 段才算。
reset_traj()
kf = server.spk_key("room1", "freeze")
for _ in range(server.SPK_MIN_HISTORY + 2):
    server.spk_similarity(kf, unit([1, 0, 0, 0]))
for _ in range(server.CFG.spk_freeze_after - 1):
    server.spk_similarity(kf, unit([0, 1, 0, 0]))
ok(f"低分 {server.CFG.spk_freeze_after - 1} 段还不冻结(偶发噪声不该锁死本人)",
   server._spk_traj[kf]["frozen"] is False)
server.spk_similarity(kf, unit([0, 1, 0, 0]))
ok(f"连续 {server.CFG.spk_freeze_after} 段低分后冻结基线",
   server._spk_traj[kf]["frozen"] is True)
win_before = len(server._spk_traj[kf]["win"])
for _ in range(10):
    server.spk_similarity(kf, unit([0, 1, 0, 0]))
ok("冻结期基线不再变化(冒名者怎么刷都进不来)",
   len(server._spk_traj[kf]["win"]) == win_before, f"{len(server._spk_traj[kf]['win'])}")
ok("冻结期相似度依然低于门槛(不会爬回去)",
   all(server.spk_similarity(kf, unit([0, 1, 0, 0]))[0] < server.CFG.spk_sim_threshold
       for _ in range(5)))

# 解冻: 缺这条的话, 一次很长的串音会把轨迹永久锁死, 真本人回来再也进不来。
reset_traj()
ku = server.spk_key("room1", "unfreeze")
for _ in range(server.SPK_MIN_HISTORY + 2):
    server.spk_similarity(ku, unit([1, 0, 0, 0]))
for _ in range(server.CFG.spk_freeze_after):
    server.spk_similarity(ku, unit([0, 1, 0, 0]))
ok("前置条件: 已冻结", server._spk_traj[ku]["frozen"] is True)
win_unlock = len(server._spk_traj[ku]["win"])
for _ in range(server.CFG.spk_unfreeze_after - 1):
    server.spk_similarity(ku, unit([1, 0, 0, 0]))
ok(f"只有 {server.CFG.spk_unfreeze_after - 1} 段像本人时还不解冻(迟滞必须对称)",
   server._spk_traj[ku]["frozen"] is True)
server.spk_similarity(ku, unit([1, 0, 0, 0]))
ok(f"连续 {server.CFG.spk_unfreeze_after} 段像本人后解冻",
   server._spk_traj[ku]["frozen"] is False)
ok("解冻后本人段重新进入轨迹", len(server._spk_traj[ku]["win"]) == win_unlock + 1,
   f"{win_unlock} -> {len(server._spk_traj[ku]['win'])}")
ok("解冻后相似度回到本人水平",
   server.spk_similarity(ku, unit([1, 0, 0, 0]))[0] > 0.9)

# 迟滞不能被反向段"垫底": 冻结期夹一段冒名段后, 高分计数必须从 0 重数。
# 反向段若被置成 1 而不是 0, 下面这两段就会凑够解冻数(实测正是最初写错的样子)。
reset_traj()
kh = server.spk_key("room1", "hysteresis")
for _ in range(server.SPK_MIN_HISTORY + 2):
    server.spk_similarity(kh, unit([1, 0, 0, 0]))
for _ in range(server.CFG.spk_freeze_after):
    server.spk_similarity(kh, unit([0, 1, 0, 0]))
server.spk_similarity(kh, unit([0, 1, 0, 0]))  # 冻结期继续冒名
for _ in range(server.CFG.spk_unfreeze_after - 1):
    server.spk_similarity(kh, unit([1, 0, 0, 0]))
ok("冻结期夹一段冒名段后不会提前解冻(计数归零而非留底)",
   server._spk_traj[kh]["frozen"] is True)
reset_traj()

# 冷启动不能被门槛卡死: 种子段质量差也要能攒够样本, 否则该参会者会长期 NULL。
reset_traj()
kcold = server.spk_key("room1", "cold")
server.spk_similarity(kcold, unit([1, 0, 0, 0]))
s2, n2 = server.spk_similarity(kcold, unit([0, 1, 0, 0]))
ok("样本不足时低分种子段仍入窗(否则永远攒不够历史)",
   len(server._spk_traj[kcold]["win"]) == 2 and n2 == 1, f"n={n2}")
ok("样本不足时依然不下发数值", s2 is None)
reset_traj()


# ==================== 3. 轨迹清理 ====================
print("\n[3] 轨迹清理")
reset_traj()
now = time.time()
k_old, k_new = server.spk_key("old", "a"), server.spk_key("new", "b")
server.spk_similarity(k_old, unit([1, 0, 0, 0]))
server._spk_traj[k_old]["last"] = now - server.SPK_TRAJ_TTL - 10
server.spk_similarity(k_new, unit([1, 0, 0, 0]))
stale, evicted = server.spk_prune(now)
ok("过期轨迹被清掉", stale == 1 and k_old not in server._spk_traj)
ok("未过期轨迹保留", k_new in server._spk_traj)
ok("无需清理时返回 (0, 0)", server.spk_prune(now) == (0, 0))

reset_traj()
# now 刻意取在 max(时间戳) 与 TTL 过期线之间: 既不让任何一条被判成过期,
# 又能让下面这段"造出来的活跃时间"生效。
for i in range(server.SPK_TRAJ_MAX_KEYS + 5):
    kk = server.spk_key(f"r{i}", "p")
    server.spk_similarity(kk, unit([1, i * 1e-4, 0, 0]))
    server._spk_traj[kk]["last"] = now + i  # 下标越大越新
stale, evicted = server.spk_prune(now + 0.5)
ok("超量条数被淘汰", (stale, evicted) == (0, 5), f"(stale={stale}, evicted={evicted})")
ok("淘汰后不超上限", len(server._spk_traj) == server.SPK_TRAJ_MAX_KEYS, str(len(server._spk_traj)))
ok("最新活跃的轨迹不被误清(正在开的会议安全)",
   server.spk_key(f"r{server.SPK_TRAJ_MAX_KEYS + 4}", "p") in server._spk_traj)
reset_traj()


# ==================== 4. embedding 降级 ====================
print("\n[4] embedding 降级")
_原_get_model = server.get_spk_model

server.get_spk_model = lambda: None
ok("模型缺失 -> None", server.compute_spk_embedding(np.zeros(16000, np.float32)) is None)

server.get_spk_model = lambda: FakeModel(raises=RuntimeError("boom"))
ok("推理抛异常 -> None(不冒到字幕链路)", server.compute_spk_embedding(np.zeros(16000, np.float32)) is None)

fm = FakeModel(payload=[{"spk_embedding": FakeTensor([3, 4, 0, 0])}])
server.get_spk_model = lambda: fm
v = server.compute_spk_embedding(np.ones(100, np.float32))
ok("返回单位向量", v is not None and abs(float(np.linalg.norm(v)) - 1) < 1e-5)
ok("方向保持 (3,4)->(0.6,0.8)", v is not None and abs(v[0] - 0.6) < 1e-5 and abs(v[1] - 0.8) < 1e-5)
ok("按 SR 传 fs 且音频为 float32",
   bool(fm.got) and fm.got[0][1] == server.SR and fm.got[0][0].dtype == np.float32)

server.get_spk_model = lambda: FakeModel(payload=[{"embedding": FakeTensor([0, 0, 5])}])
ok("键名不叫 spk_embedding 也能兜到(兼容 funasr 版本差异)",
   server.compute_spk_embedding(np.zeros(100, np.float32)) is not None)

server.get_spk_model = lambda: FakeModel(payload=[{"spk_embedding": FakeTensor([0, 0, 0])}])
ok("零向量 -> None(否则会被当成正相似度污染数据)",
   server.compute_spk_embedding(np.zeros(100, np.float32)) is None)

server.get_spk_model = lambda: FakeModel(payload=[])
ok("空结果 -> None", server.compute_spk_embedding(np.zeros(100, np.float32)) is None)

server.get_spk_model = lambda: FakeModel(payload=[{}])
ok("结果里没有任何向量 -> None", server.compute_spk_embedding(np.zeros(100, np.float32)) is None)

server.get_spk_model = _原_get_model


# ==================== 5. 音频裁剪 ====================
print("\n[5] 音频裁剪")
short = np.ones(int(2 * server.SR), np.float32)
ok("短于上限原样返回", len(server.spk_mid_slice(short)) == len(short))
long = np.arange(int(30 * server.SR), dtype=np.float32)
mid = server.spk_mid_slice(long)
want = int(server.SPK_MAX_AUDIO_SEC * server.SR)
ok("长音频裁到上限", len(mid) == want, f"{len(mid)}/{want}")
ok("取的是中段(避开句首句尾的呼吸声)", mid[0] > 0, f"first={mid[0]}")


# ==================== 6. 短音频门槛 ====================
# 走生产入口 attach_spk_self 而不是单独的服务函数: 裁剪与 min_dur 判据只有一份实现,
# 测试若测一份"只有测试在用"的包装, 生产路径改坏了也照样全绿。
print("\n[6] 短音频门槛")


async def t6():
    reset_traj()
    _原_en, _原 = server.CFG.spk_enabled, server.compute_spk_embedding
    calls = []
    server.CFG.spk_enabled = True
    server.compute_spk_embedding = lambda seg: (calls.append(len(seg)) or unit([1, 0, 0, 0]))

    async def feed(seg_audio):
        seg = {"text": "t", "audio": seg_audio}
        await server.attach_spk_self({"spk_key": server.spk_key("r", "t6")}, seg)
        return seg

    try:
        short = await feed(np.ones(int((server.CFG.spk_min_dur - 0.5) * server.SR), np.float32))
        ok("低于 min_dur 直接跳过(不产出没解释力的数)",
           "spk_sim_self" not in short and not calls, f"calls={calls}")

        enough = np.ones(int((server.CFG.spk_min_dur + 0.5) * server.SR), np.float32)
        seg = await feed(enough)
        ok("达标段会调用 embedding", len(calls) == 1, f"calls={calls}")
        ok("历史不足仍不下发", "spk_sim_self" not in seg)

        for _ in range(3):  # 攒够历史 + 触发一次超长段
            await feed(np.ones(int(30 * server.SR), np.float32))
        ok("超长段送进模型前被裁到上限", max(calls) == want, f"{max(calls)} vs {want}")
    finally:
        server.CFG.spk_enabled = _原_en
        server.compute_spk_embedding = _原
        reset_traj()


asyncio.run(t6())


# ==================== 7. attach_spk_self ====================
print("\n[7] attach_spk_self")


async def t7():
    reset_traj()
    _原_en, _原 = server.CFG.spk_enabled, server.compute_spk_embedding
    server.compute_spk_embedding = lambda seg: unit([1, 0, 0, 0])
    try:
        server.CFG.spk_enabled = False
        seg = {"text": "x", "audio": np.zeros(16000, np.float32)}
        await server.attach_spk_self({"spk_key": server.spk_key("r", "a")}, seg)
        ok("开关关闭也剥掉 audio", "audio" not in seg)
        ok("开关关闭不写 spk_sim_self", "spk_sim_self" not in seg)
        ok("开关关闭报文可序列化", json.dumps(seg) != "")

        server.CFG.spk_enabled = True
        seg = {"text": "x", "audio": np.zeros(16000, np.float32)}
        await server.attach_spk_self({}, seg)
        ok("缺 spk_key 时剥掉 audio 且不抛", "audio" not in seg and "spk_sim_self" not in seg)

        seg = {"text": "x", "start": 0, "end": 1}
        await server.attach_spk_self({"spk_key": server.spk_key("r", "a")}, seg)
        ok("本句没攒到音频时静默跳过", "spk_sim_self" not in seg)

        k = server.spk_key("r", "ok")
        for _ in range(server.SPK_MIN_HISTORY):
            server.spk_similarity(k, unit([1, 0, 0, 0]))
        # 音频必须长过 spk_min_dur, 否则走的是"太短跳过"分支, 测不到正常下发
        speech = np.zeros(int(server.CFG.spk_min_dur * server.SR) + 1000, np.float32)
        seg = {"text": "你好", "start": 0, "end": 2, "audio": speech}
        await server.attach_spk_self({"spk_key": k, "label": "ok"}, seg)
        ok("历史足够时下发 spk_sim_self", isinstance(seg.get("spk_sim_self"), float), str(seg.get("spk_sim_self")))
        ok("下发前 audio 已剥掉", "audio" not in seg)
        ok("相似度落在合法区间",
           seg.get("spk_sim_self") is None or -1.001 <= seg["spk_sim_self"] <= 1.001)

        def boom(_):
            raise RuntimeError("模型炸了")

        server.compute_spk_embedding = boom
        seg = {"text": "x", "audio": speech}
        try:
            await server.attach_spk_self({"spk_key": server.spk_key("r", "boom")}, seg)
            survived = True
        except Exception:
            survived = False
        ok("embedding 抛异常不冒到调用方", survived)
        ok("异常时 audio 仍已剥掉", "audio" not in seg)
    finally:
        server.CFG.spk_enabled = _原_en
        server.compute_spk_embedding = _原
        reset_traj()


asyncio.run(t7())


# ==================== 8. paraformer 音频缓冲 ====================
print("\n[8] paraformer 音频缓冲")
_原_punc = server.add_punctuation
server.add_punctuation = lambda t: t
try:
    ok("新建会话无残留音频", server.ParaSession()._spk_take() is None)

    ps = server.ParaSession()
    for _ in range(20):  # 20 * 0.6s = 12s > 10s 上限
        ps._spk_push(np.ones(9600, np.float32))
    buf = ps._spk_take()
    ok("缓冲封顶在 SPK_MAX_AUDIO_SEC(不随会议时长线性涨)",
       buf is not None and len(buf) <= want + 9600, f"{0 if buf is None else len(buf)} 样本")
    ok("take 后缓冲清空(不会把上一句算进下一句)", ps._spk_take() is None)

    ps = server.ParaSession()
    ps._spk_push(np.ones(16000, np.float32))
    ps.emitted = "测试"
    ok("_pop_final 本身不带 audio(由调用方在句尾挂)", "audio" not in ps._pop_final(time.time()))

    ps = server.ParaSession()
    ps._spk_push(np.ones(16000, np.float32))
    ps.emitted = "测试"
    ps.last_text_wall = time.time() - 999
    seg = ps.on_timer()
    ok("on_timer 句尾带 audio(会议里最主要的 final 路径)",
       isinstance(seg.get("audio"), np.ndarray) if seg else False)
    ok("on_timer 取走后缓冲已清", ps._spk_take() is None)

    ps = server.ParaSession()
    ps._spk_push(np.ones(16000, np.float32))
    ps.emitted = "测试"
    ok("flush(end_session 收尾)也带 audio", isinstance((ps.flush() or {}).get("audio"), np.ndarray))

    ok("没说话时 on_timer 返回 None", server.ParaSession().on_timer() is None)
finally:
    server.add_punctuation = _原_punc


# ==================== 9. 全链路: final 必须真的送达 ====================
# send() 内部 try/except 会吞掉 json.dumps 的 TypeError, 所以"报文里没有 audio"
# 单独成立是没有意义的 —— 泄漏时表现是这条 final 静默消失。因此这里同时断言
# "含该文本的 segments 报文确实到了", 两个断言合起来才封住最坏失败模式。
print("\n[9] 全链路 final 送达 + 不泄漏 numpy")


class FakeWs:
    def __init__(self, msgs):
        self._q = list(msgs)
        self.sent = []

    async def send(self, payload):
        self.sent.append(payload)

    def __aiter__(self):
        return self

    async def __anext__(self):
        if not self._q:
            raise StopAsyncIteration
        return self._q.pop(0)


class FakeStreaming:
    def generate(self, input=None, is_final=False, **kw):
        return [{"text": "半导体"}]


class StrictSendError(Exception):
    pass


async def run_case(model, expect_text, chunks):
    reset_traj()
    for _ in range(server.SPK_MIN_HISTORY):  # 先攒够历史, 让相似度真的要下发
        server.spk_similarity(server.spk_key("r9", "p9"), unit([1, 0, 0, 0]))

    ws = FakeWs(
        [json.dumps({"action": "start_session", "room": "r9", "participant": "p9", "asr_model": model})]
        + [json.dumps({"action": "audio_chunk", "audio": c}) for c in chunks]
        + [json.dumps({"action": "end_session"})]
    )

    _原 = (
        server.send,
        server.get_streaming_model,
        server.sv_recognize_filter,
        server.compute_spk_embedding,
        server.add_punctuation,
        server.CFG.spk_enabled,
        server.AGG_SILENCE_TIMEOUT,
    )

    async def strict_send(ws_, obj):
        try:
            payload = json.dumps(obj, ensure_ascii=False)
        except Exception as e:  # noqa: BLE001
            raise StrictSendError(f"{type(e).__name__}: {e}") from None
        await ws_.send(payload)

    server.send = strict_send
    server.get_streaming_model = lambda: FakeStreaming()
    server.sv_recognize_filter = lambda seg: expect_text
    server.compute_spk_embedding = lambda seg: unit([1, 0, 0, 0])
    server.add_punctuation = lambda t: t
    server.CFG.spk_enabled = True
    server.AGG_SILENCE_TIMEOUT = 0.0  # 让 feed 里的静音判句尾立刻成立
    try:
        await server.handle_conn(ws)
    except StrictSendError as e:
        ok(f"{model}: 下发报文可序列化", False, str(e))
        return
    except Exception as e:  # noqa: BLE001
        ok(f"{model}: handle_conn 不抛", False, f"{type(e).__name__}: {e}")
        return
    finally:
        (
            server.send,
            server.get_streaming_model,
            server.sv_recognize_filter,
            server.compute_spk_embedding,
            server.add_punctuation,
            server.CFG.spk_enabled,
            server.AGG_SILENCE_TIMEOUT,
        ) = _原
        reset_traj()

    parsed = []
    for p in ws.sent:
        try:
            parsed.append(json.loads(p))
        except Exception:
            ok(f"{model}: 报文都是合法 JSON", False, p[:60])
            return
    ok(f"{model}: 报文都是合法 JSON", True)

    finals = [d for d in parsed if isinstance(d, dict) and d.get("segments")]
    texts = [s.get("text") for d in finals for s in d["segments"]]
    ok(f"{model}: final 确实送达(没因 audio 泄漏被静默丢弃)", expect_text in texts, f"texts={texts}")
    leaked = [s for d in finals for s in d["segments"] if "audio" in s]
    ok(f"{model}: segments 报文里没有 audio", not leaked, f"{len(leaked)} 条泄漏")
    sims = [s["spk_sim_self"] for d in finals for s in d["segments"] if "spk_sim_self" in s]
    ok(f"{model}: 历史足够时带上 spk_sim_self", bool(sims), f"sims={sims}")
    ok(f"{model}: spk_sim_self 是合法数值",
       all(isinstance(x, (int, float)) and -1.001 <= x <= 1.001 for x in sims), str(sims))


async def t9():
    loud, quiet = b64(loud_chunk()), b64(silent_chunk())
    # SenseVoice: 攒够语音后靠静音帧切段 -> 覆盖 audio_chunk 出 final 的路径
    await run_case("SenseVoiceSmall", "这是SenseVoice测试文本", [loud, loud, quiet])
    # paraformer: AGG_SILENCE_TIMEOUT=0 后 feed 内立刻判句尾 -> 覆盖 para 的 final 路径
    await run_case("paraformer-zh-streaming", "半导体", [b64(loud_chunk()), b64(loud_chunk())])


logging.getLogger("asr-service").setLevel(logging.ERROR)  # 单测里不刷正常业务日志
asyncio.run(t9())
logging.getLogger("asr-service").setLevel(logging.INFO)
reset_traj()

print(f"\n===== {PASS}/{PASS + FAIL} 通过 =====")
sys.exit(1 if FAIL else 0)
