# 热词纠错(术语表)单测: 词表解析 + final 文本替换
#
# 用法: python3 tests/test_hotwords.py   (在 backend/asr-service 目录下, 或任意目录)
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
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


# 生产词表必须真实可加载
ok("默认词表存在", os.path.exists(server.CFG.hotword_file), server.CFG.hotword_file)
rules = server._load_hotword_rules()
ok("裸词行(规范术语列表)被跳过, 只留纠错映射", 0 < len(rules) < 30, f"{len(rules)} 条")
ok("长词优先排序", all(len(rules[i][0].pattern) >= len(rules[i + 1][0].pattern) for i in range(len(rules) - 1)))

h = server.apply_hotwords
print("\n== 实际纠错效果 ==")
ok("co boss -> CoWoS", h("这个用 co boss 封装") == "这个用 CoWoS 封装", h("这个用 co boss 封装"))
ok("Co Boss(大小写不敏感) -> CoWoS", h("Co Boss 产能") == "CoWoS 产能", h("Co Boss 产能"))
ok("HBM 3E -> HBM3E", h("HBM 3E 明年量产") == "HBM3E 明年量产", h("HBM 3E 明年量产"))
ok("HBM3 E -> HBM3E", h("HBM3 E 送样") == "HBM3E 送样", h("HBM3 E 送样"))
ok("一句多处全部纠正", h("co boss 和 Co Bos 是一回事") == "CoWoS 和 CoWoS 是一回事", h("co boss 和 Co Bos 是一回事"))
ok("公艺 -> 工艺(真实会议错词)", h("光刻公艺的良率") == "光刻工艺的良率", h("光刻公艺的良率"))

print("\n== 防误伤 ==")
ok("英文词条带边界: DDR 不切 DRAM", h("DRAM 产能") == "DRAM 产能", h("DRAM 产能"))
ok("英文词条边界: 独立 DDR 不动(无纠错规则时保持原样)", h("DDR 内存") == "DDR 内存", h("DDR 内存"))
ok("正常句子原样透传", h("我们讨论了良率提升计划") == "我们讨论了良率提升计划")
ok("空串/空白安全", h("") == "" and h("   ") == "   ")

print("\n== 开关与降级 ==")
server._hotword_rules = None
server.CFG.hotword_enabled = False
ok("HOTWORD_ENABLED=false 时恒等变换", h("co boss") == "co boss")
server.CFG.hotword_enabled = True
bad = server.CFG.hotword_file
server.CFG.hotword_file = "/nonexistent_vocab.txt"
server._hotword_rules = None
ok("词表缺失时降级为恒等变换(不抛异常)", h("co boss") == "co boss")
server.CFG.hotword_file = bad
server._hotword_rules = None
ok("恢复后重新生效", h("co boss") == "CoWoS")

print(f"\n结果: {PASS} passed, {FAIL} failed")
sys.exit(1 if FAIL else 0)
