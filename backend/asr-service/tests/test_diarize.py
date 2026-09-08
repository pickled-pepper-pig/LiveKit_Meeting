#!/usr/bin/env python3
"""声纹识别第二档(spk_mode=diarize)单测: 房间级说话人归属 + 协议字段 + 生效门.

与 test_speaker_similarity.py(第一档: 单基线防冒名)的分工:
  第一档   "这还是设备主人吗"   -> _spk_traj  一个基线、低分即异常、低分丢弃
  第二档   "这是房间里的哪个人" -> _room_speakers 多质心、低分=新人、全部立册
语义相反, 所以两张表、两份测试。

用法: python3 tests/test_diarize.py
"""
import asyncio
import os
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

os.environ["SPK_ENABLED"] = "true"
os.environ.setdefault("SPK_SIM_THRESHOLD", "0.45")
import server  # noqa: E402

PASS = FAIL = 0


def ok(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {name}{f' — {extra}' if extra else ''}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}{f' — {extra}' if extra else ''}")


def unit(d):
    v = np.zeros(8, np.float32)
    v[d] = 1.0
    return v


def mix(d1, d2):
    v = np.zeros(8, np.float32)
    v[d1] = v[d2] = 1 / np.sqrt(2)
    return v


def reset():
    server._room_speakers.clear()
    server._spk_traj.clear()


# 注册表键是 (房间, 场次)。测试一律走 diarize_key 而不是手写房间名, 这样键的形状
# 只有一个来源; E1/E2 是给"会议"这一维加的门禁, 房间名相同的两场会议必须互不可见。
def k(room, epoch="e1"):
    return server.diarize_key(room, epoch)


# ============ [1] 归属的基本盘: 新建 / 同人归并 / 新人立新 ============
print("\n[1] 最近质心归属")
reset()
name, ov = server.diarize_assign(k("r1"), "Alice", unit(0))
ok("首段新建 说话人1", name == "Alice·说话人1" and ov is False, f"{name} ov={ov}")
name2, _ = server.diarize_assign(k("r1"), "Alice", unit(0))
ok("同一人再开口归回 说话人1(不另立)", name2 == "Alice·说话人1", name2)
name3, ov3 = server.diarize_assign(k("r1"), "Alice", unit(1))
ok("完全不同音色 -> 立新册 说话人2", name3 == "Alice·说话人2" and ov3 is False, name3)
name4, _ = server.diarize_assign(k("r1"), "Alice", unit(1))
ok("第三人后的第二人仍归 说话人2(标签稳定)", name4 == "Alice·说话人2", name4)
ok("注册表按房间隔离: 另一房间从 说话人1 重新编号",
   server.diarize_assign(k("r2"), "Bob", unit(0))[0] == "Bob·说话人1")

# ============ [1b] 跨会议泄漏回归(2026-09-04「全场都是说话人1」事故) ============
# 事故链: 房间名复用 + 注册表按房间名建键 + 6h 不清 -> 新一场第一句命中上一场质心,
# 直接被判成说话人1, "新建说话人"分支永不触发。下面三条分别钉死三个环节。
print("\n[1b] 跨会议隔离(同名房间换场次)")
reset()
server.diarize_assign(k("same", "M1"), "Alice", unit(0))
server.diarize_assign(k("same", "M1"), "Alice", unit(1))
n_new, ov_new = server.diarize_assign(k("same", "M2"), "Alice", unit(0))
ok("换场次后与上一场完全一致的第一句仍立为新册(编号从 1 重排, 不继承旧质心)",
   n_new == "Alice·说话人1" and ov_new is False, n_new)
ok("上一场的注册表随新场次第一句立即作废(不等 diar_ttl)",
   k("same", "M1") not in server._room_speakers, str(list(server._room_speakers)))
n_new2, _ = server.diarize_assign(k("same", "M2"), "Alice", unit(1))
ok("新场次内第二个人照样能立起来(旧质心没把他吞进说话人1)",
   n_new2 == "Alice·说话人2", n_new2)
# 同一场次内反复重建会话(断线重连/刷新页面/切模型)绝不能换册, 否则会议中途跳号
reset()
server.diarize_assign(k("rc", "M"), "Alice", unit(0))
server.diarize_assign(k("rc", "M"), "Alice", unit(1))
ok("同一场次内重复归属不换册(重连/切模型沿用同一 epoch)",
   server.diarize_assign(k("rc", "M"), "Alice", unit(1))[0] == "Alice·说话人2"
   and len(server._room_speakers[k("rc", "M")]["list"]) == 2)
# 旧网关不带 diar_epoch -> (房间, ""), 仍是一个房间一册(行为与本修复前一致)
reset()
legacy = server.diarize_key("lg", None)
server.diarize_assign(legacy, "A", unit(0))
ok("缺 diar_epoch 时退化为按房间归并(旧网关兼容)",
   legacy == ("lg", "")
   and server.diarize_assign(server.diarize_key("lg", ""), "A", unit(0))[0] == "A·说话人1")
ok("房间名缺失也不炸(空串仍可建键)", server.diarize_key(None, None) == ("", ""))

# ============ [2] 重叠: 混合向量不硬判 ============
print("\n[2] 重叠检测")
reset()
server.diarize_assign(k("ov"), "A", unit(0))
server.diarize_assign(k("ov"), "A", unit(1))
_, ov = server.diarize_assign(k("ov"), "A", mix(0, 1))
ok("与两人等距的混合段 -> overlap=True(判给谁都是掷硬币)", ov is True)
name, _ = server.diarize_assign(k("ov"), "A", unit(0))
ok("overlap 不污染归属: 纯段照常归回自己", name == "A·说话人1", name)

# 远端混合(一人明显占主导)不应误报重叠: cosine 0.707 vs 0 差距远超 0.08 余量
reset()
server.diarize_assign(k("ov2"), "A", unit(0))
server.diarize_assign(k("ov2"), "A", unit(3))
_, ov2 = server.diarize_assign(k("ov2"), "A", unit(0) * 0.99 + unit(3) * 0.14)
ok("单人主导+轻微混入 不报重叠(余量判据, 不是'见二人即报')", ov2 is False, f"ov={ov2}")

# ============ [3] 质心防污染: 与第一档同一教训 ============
print("\n[3] 质心门控")
reset()
base = unit(0)
server.diarize_assign(k("q"), "A", base)
for _ in range(5):
    server.diarize_assign(k("q"), "A", base)   # 5 段纯本人
# 贴线的边缘段(0.44<0.45)不得进质心; 0.45 及以上的才吸收
edge = base * 0.8 + unit(1) * np.sqrt(1 - 0.64)   # cos=0.8 -> 会归并, 用于对照
server.diarize_assign(k("q"), "A", edge)
reg = server._room_speakers[k("q")]["list"][0]
ok("匹配段被质心吸收(n 增长)", reg["n"] == 7, f"n={reg['n']}")
# 构造一个刚好低于门槛的向量: cos 与说话人1=0.44, 与说话人2(若存在)无关
below = unit(0) * 0.44 + unit(2) * np.sqrt(1 - 0.44 ** 2)
n_before = reg["n"]
nm, _ = server.diarize_assign(k("q"), "A", below)
ok("低于全部质心门槛的段另立新册, 已有质心 n 不变(不被稀释)",
   nm == "A·说话人2" and server._room_speakers[k("q")]["list"][0]["n"] == n_before,
   f"{nm} n0={server._room_speakers[k('q')]['list'][0]['n']}")

# ============ [4] 封顶防御 ============
print("\n[4] diar_max_speakers 封顶")
reset()
old = server.CFG.diar_max_speakers
server.CFG.diar_max_speakers = 3
names = [server.diarize_assign(k("cap"), "X", unit(i))[0] for i in range(6)]
ok("到顶后不再立新册", len([n for n in names if n]) == 6 and "X·说话人4" not in names, str(names))
reg = server._room_speakers[k("cap")]["list"]
ok("封顶后新段并入最接近的已有簇(总数不涨)", len(reg) == 3, f"{len(reg)}")
server.CFG.diar_max_speakers = old

# ============ [5] 生效门: 总闸关 + diarize 显式请求 ============
print("\n[5] 生效门与协议字段(attach_spk_self)")
_原嵌入 = server.compute_spk_embedding
_原模型 = server._spk_model

e_a, e_b = unit(0), unit(1)
# 用"音频首样本的值"区分该喂哪个假向量(0.1 -> e_a, 0.2 -> e_b): 假模型只被要求
# 认这一个标记, 与真实 CAM++ 的接口签名保持一致。
# 容差必须 >=1e-6: np.float32 存 0.1 实际是 0.10000000149, float() 读回差 1.5e-9;
# 卡 1e-9 会匹配不上 -> 假模型返回 None -> 走的是生产代码里的"模型不可用"降级
# 分支, 测试就会静默失去意义(第一次跑就踩了这个坑)。
_MARK = {0.1: e_a, 0.2: e_b}


def fake_embed(seg):
    for k, v in _MARK.items():
        if abs(float(seg[0]) - k) < 1e-6:
            return v
    return None


server.compute_spk_embedding = fake_embed

原_enabled = server.CFG.spk_enabled
server.CFG.spk_enabled = False
server._spk_requested = False
enough = np.full(int(2 * server.SR), 0.1, np.float32)
enough_b = np.full(int(2 * server.SR), 0.2, np.float32)
reset()


def sess_of(room, epoch, label, mode="diarize"):
    """按生产的字段形状造一个会话字典(start_session 里那一份的最小子集)。"""
    return {
        "spk_key": server.spk_key(room, label),
        "diar_key": server.diarize_key(room, epoch),
        "spk_mode": mode,
        "label": label,
    }


async def t_gate():
    # 总闸关 + mode=self -> 什么都不算(与本功能加入前逐字节相同)
    sess = sess_of("g", "M", "A", mode="self")
    seg = {"text": "x", "audio": enough}
    await server.attach_spk_self(sess, seg)
    return seg


seg = asyncio.run(t_gate())
ok("总闸关 + self 模式: 不算不加字段", "spk_label" not in seg and "spk_sim_self" not in seg)
ok("audio 无论哪个分支都被 pop(否则 json.dumps 崩)", "audio" not in seg)


async def t_diar_only():
    # 总闸关但会话请求 diarize -> 标签照出(用户的显式操作不是死按钮)
    sess = sess_of("g2", "M", "A")
    seg1 = {"text": "一", "audio": enough}
    await server.attach_spk_self(sess, seg1)
    seg2 = {"text": "二", "audio": enough_b}
    await server.attach_spk_self(sess, seg2)
    return seg1, seg2


s1, s2 = asyncio.run(t_diar_only())
ok("SPK_ENABLED=false 但 spk_mode=diarize: 标签仍下发(显式请求越过总闸)",
   s1.get("spk_label") == "A·说话人1" and s2.get("spk_label") == "A·说话人2",
   f"{s1.get('spk_label')} / {s2.get('spk_label')}")

server.CFG.spk_enabled = True


async def t_both():
    sess = sess_of("g3", "M", "A")
    out = []
    for v in (enough, enough, enough_b):     # SPK_MIN_HISTORY=2: 第三段起有 sim 数值
        seg = {"text": "t", "audio": v}
        await server.attach_spk_self(sess, seg)
        out.append(seg)
    return out


o = asyncio.run(t_both())
ok("一次 embedding 同时喂 self 与归属(第三段两者都有)",
   "spk_sim_self" in o[2] and o[2].get("spk_label") == "A·说话人2",
   f"sim={o[2].get('spk_sim_self')} label={o[2].get('spk_label')}")
ok("历史不足时只缺 self、不缺归属(冷启动归属先行)", "spk_sim_self" not in o[0])


# 走 attach_spk_self 的跨会议回归: 上一场用**同一个房间、同一个参会者、同一个说话人
# 名字**攒下的质心, 绝不能被这一场沿用。这是事故的最小复现 —— 出事的正是"同一个人
# 在自己的房间里开了第二场会"。
reset()
async def t_across_meeting():
    first = sess_of("g5", "M1", "A")
    for _ in range(3):
        await server.attach_spk_self(first, {"text": "上一场", "audio": enough})
    seg = {"text": "这一场", "audio": enough}
    await server.attach_spk_self(sess_of("g5", "M2", "A"), seg)
    return seg


cross = asyncio.run(t_across_meeting())
ok("同一房间同一参会者换场次: 归属重新从说话人1 起册(旧质心未被沿用)",
   cross.get("spk_label") == "A·说话人1", f"{cross.get('spk_label')}")
ok("旧场次的注册表已被清除", k("g5", "M1") not in server._room_speakers,
   str(list(server._room_speakers)))

# 短段(低于 spk_min_dur)不产生任何字段
async def t_short():
    sess = sess_of("g4", "M", "A")
    seg = {"text": "短", "audio": np.ones(int(0.5 * server.SR), np.float32)}
    await server.attach_spk_self(sess, seg)
    return seg


sg = asyncio.run(t_short())
ok("短于 SPK_MIN_DUR 的段不加字段(与第一档同一判据)", "spk_label" not in sg and "audio" not in sg)

server.compute_spk_embedding = _原嵌入
server._spk_model = _原模型
server.CFG.spk_enabled = 原_enabled

# ============ [6] 清理循环覆盖注册表 ============
print("\n[6] spk_prune 覆盖 _room_speakers")
reset()
server.diarize_assign(k("old"), "A", unit(0))
server._room_speakers[k("old")]["last"] = time.time() - server.CFG.diar_ttl - 10
server.spk_prune(now=time.time())
ok("TTL 到期的场次注册表被清", k("old") not in server._room_speakers)
# diar_ttl 只是兜底回收: 它必须大于会议内可能出现的静默间隔, 否则中途清册会让编号跳号
ok("diar_ttl 不小于 1h(防止开会中途静默一会儿就把在册说话人清光)",
   server.CFG.diar_ttl >= 3600, f"{server.CFG.diar_ttl}s")

# ============ [7] overlap 段只借标签, 不写质心 ============
# 这是第二档真正有效的根因修复: 混合段一旦被写进质心, 簇轮廓被灌满, 后面谁来都"像",
# 人数就数不出来。离线复验 09-04 那份 251s 会议录音: 修之前默认参数只出 2 人, 修之后
# 默认参数直接出 3 人(第三人 @02:19.6, 与真值吻合)。
# 反过来说, 此前"必须把 SV_SILENCE_THRESHOLD 调到 0.040 才出 3 人"是在用切分参数掩盖
# 质心污染 —— 污染才是根因, 阈值不是(见 .env.example 里的阈值扫描结论)。
print("\n[7] overlap 段不污染质心")
reset()
server.diarize_assign(k("wo"), "A", unit(0))
server.diarize_assign(k("wo"), "A", unit(1))
n_before = [sp["n"] for sp in server._room_speakers[k("wo")]["list"]]
name, ov = server.diarize_assign(k("wo"), "A", mix(0, 1))
reg = server._room_speakers[k("wo")]
ok("overlap 段仍拿到借用标签(前端要显示'最像谁'+问号)", name is not None and ov is True, f"{name} ov={ov}")
ok("overlap 段不写入任何质心(各簇 n 都不涨)",
   [sp["n"] for sp in reg["list"]] == n_before, f"{n_before} -> {[sp['n'] for sp in reg['list']]}")
ok("overlap 段不额外立册(人数不因混合段虚增)", server.spk_count(k("wo")) == 2,
   str(server.spk_count(k("wo"))))
server.diarize_assign(k("wo"), "A", unit(0))
ok("overlap 之后纯段照常归并且 n 增长(不写质心没有连带伤害)",
   server._room_speakers[k("wo")]["list"][0]["n"] == n_before[0] + 1,
   str([sp["n"] for sp in server._room_speakers[k("wo")]["list"]]))

# ============ [8] spk_count: 只报事实, 不做推断 ============
# 曾经实现过一版"可分性判定"(判不可分就停止发标签 + 前端告警), 被三份真实录音证伪 ——
# 质心最小间距与人数不成单调关系:
#   09-04      确实 3 人,   最小间距 0.335
#   09-07      两人分不开,  最小间距 0.236
#   AliMeeting 约 4~5 人,   最小间距 0.120  ← 人数最多的那份间距反而最小
# 那版判据还在 AliMeeting 上误降级 15/35 段(正确结果被扣掉标签 + 弹假警告)。任何阈值都
# 只能在"误降级正确答案"和"漏掉真故障"之间选, 所以只上报注册数, 结论交给用户看事实。
print("\n[8] spk_count 只报事实")
reset()
ok("从没说过话 -> 0(不能凭空假设有一个人在说)", server.spk_count(k("cnt0")) == 0)
server.diarize_assign(k("cnt"), "A", unit(0))
ok("首段之后为 1", server.spk_count(k("cnt")) == 1)
server.diarize_assign(k("cnt"), "A", unit(0))
ok("同一人复言不改变人数", server.spk_count(k("cnt")) == 1)
server.diarize_assign(k("cnt"), "A", unit(1))
ok("第二个人出现 -> 2", server.spk_count(k("cnt")) == 2)
# 端到端: 4 个正交音色轮流发言 —— 正是用户要的场景("多人轮流说话、音频不怎么重叠")
reset()
for emb in (unit(0), unit(0), unit(1), unit(0), unit(2), unit(1), unit(3), unit(0), unit(1)):
    server.diarize_assign(k("cnt4"), "A", emb)
ok("轮流发言的 4 个音色端到端数出 4 人", server.spk_count(k("cnt4")) == 4,
   str(server.spk_count(k("cnt4"))))
reset()


def orth(d):
    """比 unit 更宽的正交基: 要喂的数量超过 8 个(封顶用例), 不能只借 8 维"""
    v = np.zeros(64, np.float32)
    v[d] = 1.0
    return v


for i in range(server.CFG.diar_max_speakers + 5):
    server.diarize_assign(k("cap"), "A", orth(i))
ok("人数封顶在 diar_max_speakers(封顶是防御, 不是数不完就罢工)",
   server.spk_count(k("cap")) == server.CFG.diar_max_speakers,
   f"{server.spk_count(k('cap'))} / {server.CFG.diar_max_speakers}")
ok("封顶后仍照常输出标签", server.diarize_assign(k("cap"), "A", orth(0))[0] is not None)

reset()
print(f"\n===== {PASS}/{PASS + FAIL} 通过 =====")
sys.exit(1 if FAIL else 0)
