#!/usr/bin/env python3
"""silan.png 白底转透明 + 裁剪空白边距.

用法: python3 tools/make_logo_transparent.py <输入png> [输出png(默认覆盖输入)]
原理: 按"离白色的距离"生成 alpha(白色->全透明, 蓝色->不透明, 抗锯齿边缘->半透明),
     再按 alpha 包围盒裁掉多余透明边。
"""
import sys

from PIL import Image

src = sys.argv[1]
dst = sys.argv[2] if len(sys.argv) > 2 else src

im = Image.open(src).convert("RGBA")
px = im.load()
w, h = im.size
for y in range(h):
    for x in range(w):
        r, g, b, a = px[x, y]
        # 离"纯白"越近越透明; 252 以上视为白, 180 以下(饱和色)完全保留
        near_white = max(r, g, b)
        alpha = max(0, min(255, int((252 - near_white) * 255 / 60)))
        px[x, y] = (r, g, b, min(a, alpha) if alpha else 0)

bbox = im.getbbox()
if bbox:
    im = im.crop(bbox)
im.save(dst)
print(f"OK {src} -> {dst} {im.size}")
