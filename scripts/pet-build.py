#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""与鱼形象素材构建脚本（不进运行时、不加 npm 依赖）。

用法：python scripts/pet-build.py
输入（母版，仓库内保留，改图后重新运行本脚本即可）：
  docs/pet/<皮肤>/avatar_{idle,talk,happy}.webp   1024x1024
  docs/pet/<皮肤>/portrait_{idle,talk,happy}.webp 1024x1536
输出（运行时）：
  public/pet/<皮肤>/{idle,talk,happy}.webp  256x256    桌宠三态
  public/pet/<皮肤>/avatar.webp             512x512    头像 / 设置页预览
  public/pet/<皮肤>/portrait.webp           1024x1536  半身立绘（懒加载）

母版由 AI 图像生成后人工挑选、统一缩放到规格尺寸得到；本脚本只做缩放与压缩。
"""
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "docs" / "pet"
OUT = ROOT / "public" / "pet"

SKINS = ["yuyu", "whale", "frog", "tuanzi"]
STATES = ["idle", "talk", "happy"]
PET_SIZE = (256, 256)
PREVIEW_SIZE = (512, 512)


def load(path):
    return Image.open(path).convert("RGB")


def fit(im, size):
    """等比缩放后居中裁切到目标尺寸，避免拉伸变形。"""
    tw, th = size
    scale = max(tw / im.width, th / im.height)
    nw, nh = round(im.width * scale), round(im.height * scale)
    im = im.resize((nw, nh), Image.LANCZOS)
    left = (nw - tw) // 2
    top = (nh - th) // 2
    return im.crop((left, top, left + tw, top + th))


def save(im, path, quality):
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path, "WEBP", quality=quality, method=6)
    return path.stat().st_size


def main():
    total_runtime = 0
    for skin in SKINS:
        src_dir = SRC / skin
        out_dir = OUT / skin
        for state in STATES:
            raw = src_dir / f"avatar_{state}.webp"
            if not raw.exists():
                raise SystemExit(f"缺少母版：{raw}")
            im = load(raw)
            n = save(fit(im, PET_SIZE), out_dir / f"{state}.webp", 80)
            total_runtime += n
            print(f"{skin:7s} {state:5s} 256x256  {n / 1024:6.1f} KB")
            if state == "idle":
                n = save(fit(im, PREVIEW_SIZE), out_dir / "avatar.webp", 82)
                print(f"{skin:7s} avatar 512x512 {n / 1024:6.1f} KB")
        raw = src_dir / "portrait_idle.webp"
        if not raw.exists():
            raise SystemExit(f"缺少母版：{raw}")
        n = save(load(raw), out_dir / "portrait.webp", 85)
        print(f"{skin:7s} portrait 1024x1536 {n / 1024:6.1f} KB")
    print(f"全部皮肤桌宠三态合计：{total_runtime / 1024:.1f} KB（运行时只加载当前皮肤）")


if __name__ == "__main__":
    main()
