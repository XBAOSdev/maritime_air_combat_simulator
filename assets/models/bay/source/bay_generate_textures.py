"""生成新月湾的全部原创 PBR 贴图，并把共享高度场固化到构建目录。

只用 NumPy、SciPy 与 Pillow。全部纹理由确定性随机数和程序绘制生成，没有下载素材。
运行：python bay_generate_textures.py <项目根目录>
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy.ndimage import gaussian_filter, zoom

from bay_common import (
    ASSET_VERSION, BAY_CX, BAY_CZ, DISPLAY_NAME, ENGLISH_NAME, HEIGHT_ENCODE_MAX, ISLANDS,
    NX, NZ, PAD_SPECS, SEA_LEVEL, XMAX, XMIN, ZMAX, ZMIN, build_grid, grid_axes, raw_fields,
)

ROOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parents[5]
ASSET_DIR = ROOT / "assets" / "models" / "bay"
TEX_DIR = ASSET_DIR / "textures"
BUILD_DIR = ROOT / ".workbuddy" / "bay_build"
TEX_DIR.mkdir(parents=True, exist_ok=True)
BUILD_DIR.mkdir(parents=True, exist_ok=True)


def norm(a):
    a = a.astype(np.float32)
    return (a - a.mean()) / (a.std() + 1e-8)


def rgb_png(name, arr, quality_png=True):
    a = np.uint8(np.clip(arr, 0.0, 255.0) + 0.5)
    im = Image.fromarray(a, "RGB" if a.ndim == 3 else "L")
    path = TEX_DIR / name
    im.save(path, optimize=True)
    return path


def tile_noise(n, sigma, seed, wrap=True):
    rng = np.random.default_rng(seed)
    a = gaussian_filter(rng.standard_normal((n, n)).astype(np.float32), sigma=sigma, mode="wrap" if wrap else "reflect")
    return norm(a)


def save_tile(name, color_arr):
    return rgb_png(name, color_arr)


def make_terracotta(n=512):
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    ry = 32.0
    rx = 32.0
    row = np.floor(yy / ry)
    yloc = (yy % ry) / ry
    xor = (xx + (row % 2) * rx * 0.5) % n
    col = np.floor(xor / rx)
    xloc = (xor % rx) / rx
    rng = np.random.default_rng(111)
    tile_var = rng.normal(0.0, 1.0, (int(n / ry), int(n / rx)))
    tv = tile_var[row.astype(int) % tile_var.shape[0], col.astype(int) % tile_var.shape[1]]
    curve = 0.72 + 0.34 * np.clip(np.cos((xloc - 0.5) * np.pi), 0.0, 1.0) ** 0.7
    lip = 0.78 + 0.22 * smoothstep(0.02, 0.3, yloc) * (1.0 - 0.22 * smoothstep(0.78, 1.0, yloc))
    edge_x = 1.0 - 0.34 * np.exp(-((np.minimum(xloc, 1 - xloc)) / 0.06) ** 2)
    groove = 1.0 - 0.45 * np.exp(-(((yloc - 0.08) / 0.075) ** 2))
    pat = curve * lip * edge_x * groove * (0.94 + 0.08 * tv)
    pat *= 1.0 + 0.035 * tile_noise(n, 0.8, 112) + 0.025 * tile_noise(n, 8, 113)
    base = np.array([178.0, 91.0, 61.0], np.float32)
    hi = np.array([226.0, 143.0, 94.0], np.float32)
    colr = base[None, None, :] * (0.55 + 0.45 * pat[..., None]) + hi[None, None, :] * (0.12 * curve[..., None])
    return save_tile("roof_terracotta.png", colr)


def smoothstep(edge0, edge1, x):
    t = np.clip((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def make_slate(n=512):
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    rh, rw = 28.0, 38.0
    row = np.floor(yy / rh)
    yloc = (yy % rh) / rh
    xor = (xx + (row % 2) * rw * 0.5) % n
    col = np.floor(xor / rw)
    xloc = (xor % rw) / rw
    rng = np.random.default_rng(211)
    tv = rng.normal(0.0, 1.0, (int(n / rh), int(n / rw)))
    v = tv[row.astype(int) % tv.shape[0], col.astype(int) % tv.shape[1]]
    bevel = 0.82 + 0.18 * smoothstep(0.02, 0.12, yloc)
    lip = 0.76 + 0.24 * (1 - np.exp(-((1 - yloc) / 0.1) ** 2))
    edge = 1.0 - 0.35 * np.exp(-((np.minimum(xloc, 1 - xloc)) / 0.055) ** 2)
    pat = bevel * lip * edge * (0.94 + 0.10 * v)
    pat *= 1.0 + 0.06 * tile_noise(n, 0.6, 212) + 0.08 * tile_noise(n, 12, 213)
    base = np.array([75.0, 94.0, 112.0], np.float32)
    hi = np.array([142.0, 160.0, 172.0], np.float32)
    return save_tile("roof_slate.png", base[None, None, :] * pat[..., None] + hi[None, None, :] * (0.16 * lip[..., None]))


def make_plaster(name, base, seed, streak=0.05):
    n = 512
    g = tile_noise(n, 0.55, seed)
    m = tile_noise(n, 5.0, seed + 1)
    b = tile_noise(n, 24.0, seed + 2)
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    # 竖直雨痕用平滑低频列噪声，周期边界。
    rng = np.random.default_rng(seed + 3)
    cols = gaussian_filter(rng.standard_normal(n).astype(np.float32), 9.0, mode="wrap")
    streak_f = cols[(xx.astype(int) + (yy * 0.015).astype(int)) % n]
    pat = 1.0 + 0.046 * g + 0.035 * m + 0.036 * b + streak * streak_f * (0.4 + 0.06 * m)
    # 墙根返潮与老化暖斑
    warm = np.clip(0.15 * tile_noise(n, 32.0, seed + 4), -0.2, 0.2)
    arr = np.array(base, np.float32)[None, None, :] * pat[..., None]
    arr[..., 0] *= 1 + warm
    arr[..., 2] *= 1 - warm * 0.6
    return rgb_png(name, arr)


def make_masonry(n=512):
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    rh, rw = 64.0, 112.0
    row = np.floor(yy / rh)
    yloc = (yy % rh) / rh
    xor = (xx + (row % 2) * rw * 0.47) % n
    col = np.floor(xor / rw)
    xloc = (xor % rw) / rw
    rng = np.random.default_rng(311)
    cols = np.array([138, 132, 119, 148, 127], np.float32)
    tile_col = rng.choice(len(cols), (int(n / rh), int(n / rw)))
    idx = tile_col[row.astype(int) % tile_col.shape[0], col.astype(int) % tile_col.shape[1]]
    val = cols[idx]
    mortar_y = np.exp(-((np.minimum(yloc, 1 - yloc)) / 0.045) ** 2)
    mortar_x = np.exp(-((np.minimum(xloc, 1 - xloc)) / 0.028) ** 2)
    mortar = np.clip(np.maximum(mortar_y, mortar_x), 0, 1)
    grain = tile_noise(n, 0.7, 312) * 4.0 + tile_noise(n, 8, 313) * 4.5 + tile_noise(n, 20, 314) * 3
    arr = np.stack([val + grain - 5, val * 0.94 + grain - 3, val * 0.84 + grain - 2], axis=-1)
    arr = arr * (1 - mortar[..., None] * 0.52) + np.array([66.0, 65.0, 61.0]) * mortar[..., None] * 0.52
    return rgb_png("stone_masonry.png", arr)


def make_concrete(name="concrete_weathered.png", n=512, base=(153, 158, 153), seed=401, joints=True):
    g = tile_noise(n, 0.65, seed) * 0.05 + tile_noise(n, 6, seed + 1) * 0.065 + tile_noise(n, 38, seed + 2) * 0.07
    rng = np.random.default_rng(seed + 3)
    spots = (rng.random((n, n)) > 0.9982).astype(np.float32)
    stains = gaussian_filter(spots, 1.4, mode="wrap") * 8.0
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    seam = 0
    if joints:
        seam = (np.exp(-((yy % 256.0) / 1.5) ** 2) + np.exp(-((xx % 256.0) / 1.5) ** 2))
        seam = np.clip(seam, 0, 1)
    pat = 1.0 + g - 0.24 * seam
    arr = np.array(base, np.float32)[None, None, :] * pat[..., None] + stains[..., None] * np.array([0.07, 0.075, 0.06])
    return rgb_png(name, arr)


def make_asphalt():
    n = 512
    g = tile_noise(n, 0.4, 501) * 11 + tile_noise(n, 1.7, 502) * 8 + tile_noise(n, 9, 503) * 5
    base = np.array([52, 58, 61], np.float32)
    arr = base[None, None, :] + g[..., None] + np.stack([g * 0.1, g * 0.25, g * 0.32], axis=-1)
    return rgb_png("asphalt.png", arr)


def make_wood():
    n = 512
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    row = np.floor(yy / 42.0)
    yloc = (yy % 42.0) / 42.0
    grain = tile_noise(n, (1.0, 9.0), 601) * 9 + tile_noise(n, (0.6, 2.2), 602) * 5
    # 上面两行使用非等方 sigma 时 gaussian_filter 对 tuple 生效。
    rng = np.random.default_rng(603)
    rowv = rng.normal(0, 6, int(n / 42.0 + 1))
    v = rowv[row.astype(int) % len(rowv)]
    gap = np.exp(-((np.minimum(yloc, 1 - yloc)) / 0.055) ** 2)
    pat = 1.0 - 0.56 * gap
    arr = np.array([137, 104, 73], np.float32)[None, None, :] * pat[..., None] + (grain + v)[..., None] * np.array([1.0, 0.78, 0.56])
    # 木纹采用横向拉伸的噪声；上面的规则各向同性噪声仍提供细微纹理。
    return rgb_png("wood_planks.png", arr)


def make_paint(name, base, seed, metal=0.0, seams=True, wear=1.0, n=512):
    g = tile_noise(n, 0.6, seed) * 0.022 + tile_noise(n, 5.0, seed + 1) * 0.045 + tile_noise(n, 23.0, seed + 2) * 0.045
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    pat = 1.0 + wear * g
    if seams:
        dist = np.minimum(np.minimum(yy % 256.0, 256.0 - yy % 256.0), np.minimum(xx % 256.0, 256.0 - xx % 256.0))
        seam = np.exp(-(dist / 1.5) ** 2)
        pat -= 0.15 * seam
        # 铆钉：缝两侧等距小亮斑。
        rivets = (((xx % 32.0 - 16.0) ** 2 + (yy % 64.0 - 32.0) ** 2) < 3.2) | (((xx % 64.0 - 32.0) ** 2 + (yy % 32.0 - 16.0) ** 2) < 3.2)
        near = np.exp(-(dist / 11.0) ** 2)
        pat += rivets * near * 0.085
    arr = np.array(base, np.float32)[None, None, :] * pat[..., None]
    # 少量细碎掉漆与流挂，保持可平铺。
    rng = np.random.default_rng(seed + 9)
    chip_seed = (rng.random((n, n)) > 0.9989).astype(np.float32)
    chips = np.clip(gaussian_filter(chip_seed, 0.9, mode="wrap") * (18.0 + 20.0 * metal), 0, 1)
    if metal > 0:
        arr = arr * (1 - chips[..., None] * 0.38) + np.array([149.0, 136.0, 118.0]) * chips[..., None] * 0.38
    return rgb_png(name, arr)


def make_hazard():
    n = 256
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    band = ((xx + yy) % 64.0) < 32.0
    noise = tile_noise(n, 0.7, 711) * 0.04 + tile_noise(n, 8, 712) * 0.06
    arr = np.where(band[..., None], np.array([237.0, 184.0, 46.0]), np.array([40.0, 43.0, 44.0]))
    arr = arr * (1.0 + noise[..., None])
    return rgb_png("hazard_stripes.png", arr)


def make_container(name, base, seed):
    n = 256
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    rib = 0.76 + 0.24 * np.cos((xx % 16.0 - 8.0) / 8.0 * np.pi)
    end = 0.70 + 0.30 * smoothstep(0.0, 0.055, np.minimum(xx, n - 1 - xx))
    frame_y = 0.74 + 0.26 * smoothstep(0.0, 0.065, np.minimum(yy, n - 1 - yy))
    noise = tile_noise(n, 0.7, seed) * 0.035 + tile_noise(n, 11, seed + 1) * 0.065
    pat = rib * end * frame_y * (1.0 + noise)
    # 箱面轻标记：浅色窄条与小矩形，不使用任何真实商标。
    stripe = (((yy > 45) & (yy < 51)) | ((yy > 60) & (yy < 65))) & (xx > 56) & (xx < 170)
    stripe |= ((yy > 88) & (yy < 100)) & (xx > 62) & (xx < 104)
    arr = np.array(base, np.float32)[None, None, :] * pat[..., None] * 0.95
    arr = np.where(stripe[..., None], arr * 0.68 + np.array([211.0, 208.0, 185.0]) * 0.32, arr)
    return rgb_png(name, arr)


def make_water_proxy(n=1024):
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    rng = np.random.default_rng(888)
    # 预览代理只用于让渲染有可信水色；它是可平铺的抽象波纹，绝不会导出到 GLB。
    waves = (np.sin(xx / 23.0 + 2.3 * np.sin(yy / 61.0)) * 0.5 + np.sin(yy / 17.0 + xx / 83.0) * 0.3
             + np.sin((xx + yy) / 9.0) * 0.10)
    blot = gaussian_filter(rng.standard_normal((n, n)).astype(np.float32), 11.0, mode="wrap")
    blot = norm(blot)
    arr = np.stack([9 + 1.6 * waves + 0.9 * blot, 38 + 4.5 * waves + 2.5 * blot, 55 + 6.5 * waves + 3.3 * blot], axis=-1)
    out = BUILD_DIR / "water_proxy_albedo.png"
    Image.fromarray(np.uint8(np.clip(arr, 0, 255))).save(out, optimize=True)
    return out


def make_coastal_basalt():
    """原创海蚀岩岸纹理：块状节理、玄武岩暗色与盐霜浅纹。"""
    n = 512
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    rng = np.random.default_rng(909)
    cracks = np.zeros((n, n), np.float32)
    # 近似六边形的节理：斜向正弦裂面叠加噪声轻微扭曲。
    warp = tile_noise(n, 11.0, 910) * 0.06
    a = np.abs(np.sin((xx + warp * 130.0) / 34.0 + 0.55 * np.sin(yy / 61.0)))
    b = np.abs(np.sin((yy * 0.89 + 0.43 * xx + warp * 80.0) / 38.0))
    c = np.abs(np.sin((yy * 0.89 - 0.43 * xx - warp * 70.0) / 41.0))
    cracks = np.exp(-np.minimum(np.minimum(a, b), c) * 13.0)
    strata = 0.5 + 0.5 * np.sin(yy / 32.0 + 1.8 * tile_noise(n, 9.0, 911) + 0.25 * np.sin(xx / 43.0))
    grain = tile_noise(n, 0.6, 912) * 0.10 + tile_noise(n, 4.5, 913) * 0.14 + tile_noise(n, 19.0, 914) * 0.15
    # 竖向的潮湿黑带与浅盐线交替，增加近岸悬崖层次。
    pat = 0.64 + 0.24 * strata + grain - 0.34 * cracks
    pat = np.clip(pat, 0.16, 1.28)
    dark = np.array([71.0, 74.0, 73.0], np.float32)
    light = np.array([148.0, 137.0, 117.0], np.float32)
    col = dark[None, None, :] * (1 - np.clip(strata[..., None] * 0.55, 0, 1)) + light[None, None, :] * np.clip(strata[..., None] * 0.55, 0, 1)
    col = col * pat[..., None]
    salt = smoothstep(0.72, 0.96, np.sin((yy + 15 * tile_noise(n, 14, 915)) / 59.0) * 0.5 + 0.5) * 0.11
    col = col * (1 - salt[..., None]) + np.array([202.0, 191.0, 161.0]) * salt[..., None]
    return rgb_png("coastal_basalt.png", col)


def make_terrain_albedo(xs, zs, H, F, pads, out_name="terrain_albedo.png"):
    """把高度场渲染为原创宏观 PBR 底色，北在上（数组 j=0 即 z=ZMIN）。"""
    W, HT = 1600, 2000
    # 高度网格的 j=0 本来就是 z=ZMIN（北），写入 PNG 的第一行也应当是它。
    Hn = H.astype(np.float32)
    Fn = F.astype(np.float32)
    Xn, Zn = np.meshgrid(xs.astype(np.float32), zs.astype(np.float32))
    # 原生分辨率上的 s 与类别，后双三次放大。
    _, _, _, _, sg = raw_fields(Xn, Zn)
    from scipy.ndimage import zoom as ndzoom
    def up(a, order=3):
        z = ndzoom(a, (HT / NZ, W / NX), order=order, mode="nearest", prefilter=True)
        return z[:HT, :W].astype(np.float32)
    h = np.maximum(0.0, up(Hn))
    f = up(Fn, 1)
    s = np.clip(up(sg, 1), 0.0, 1.0)
    land = f >= 0.0
    # 坡度使用最终高度场的一阶差分，单位 m/m。
    gy, gx = np.gradient(h, (30000.0 / HT), (24000.0 / W))
    slope = np.sqrt(gx * gx + gy * gy)
    # 多尺度原创噪声。
    rng = np.random.default_rng(1201)
    def fbm(sigmas, weights, seed):
        r = np.random.default_rng(seed)
        out = np.zeros((HT, W), np.float32)
        for sig, w in zip(sigmas, weights):
            a = gaussian_filter(r.standard_normal((HT, W)).astype(np.float32), sig, mode="reflect")
            out += w * norm(a)
        return out
    n_big = fbm([18, 8], [0.7, 0.3], 1202)
    n_mid = fbm([5, 2.2], [0.65, 0.35], 1203)
    n_fine = fbm([0.8, 1.8], [0.65, 0.35], 1204)
    n_hue = norm(gaussian_filter(rng.standard_normal((HT, W)).astype(np.float32), 13, mode="reflect"))
    # 主岛：按生态带混合草甸、森林、裸岩与石灰岩峰脊。
    meadow = np.array([105, 129, 78], np.float32)
    grass2 = np.array([61, 107, 77], np.float32)
    forest = np.array([25, 64, 48], np.float32)
    forest2 = np.array([48, 90, 62], np.float32)
    dry = np.array([149, 139, 94], np.float32)
    rock_a = np.array([116, 105, 93], np.float32)
    rock_b = np.array([69, 73, 78], np.float32)
    limestone = np.array([184, 179, 162], np.float32)
    sand = np.array([224, 195, 139], np.float32)
    wet_sand = np.array([158, 134, 101], np.float32)
    # 低地大片草甸，带黄绿与青绿斑块。
    a = np.clip(0.5 + 0.30 * n_big + 0.16 * n_mid + 0.07 * n_fine, 0, 1)
    col = meadow[None, None, :] * (1 - a[..., None]) + grass2[None, None, :] * a[..., None]
    drym = smoothstep(0.15, 0.8, n_hue * 0.5 + n_big * 0.35 + 0.2) * 0.33
    col = col * (1 - drym[..., None]) + dry[None, None, :] * drym[..., None]
    # 林带：中低海拔且坡度适中。
    woodline = smoothstep(85, 190, h + 34 * n_mid) * (1 - smoothstep(430, 650, h + 60 * n_hue))
    col = col * (1 - woodline[..., None]) + (forest[None, None, :] * (1 - (0.5 + 0.5 * a)[..., None]) + forest2[None, None, :] * (0.5 + 0.5 * a)[..., None]) * woodline[..., None]
    # 裸岩由坡度、高度和噪声共同控制。
    rock_w = np.clip(smoothstep(0.37, 0.94, slope + 0.11 * n_mid) + smoothstep(470, 780, h + 45 * n_hue) * 0.76, 0, 1)
    rock_w *= 0.70 + 0.30 * smoothstep(0.12, 0.62, 0.42 + 0.30 * n_big + 0.22 * n_mid + 0.15)
    strata = 0.5 + 0.5 * np.sin(h * 0.062 + 2.1 * n_big + 0.8 * n_hue)
    rockcol = rock_a[None, None, :] * (1 - strata[..., None] * 0.52) + rock_b[None, None, :] * strata[..., None] * 0.52
    rockcol = rockcol * (0.88 + 0.14 * n_mid[..., None] + 0.08 * n_fine[..., None])
    col = col * (1 - rock_w[..., None]) + rockcol * rock_w[..., None]
    # 高处浅色石灰岩带，和深色湿岩形成对比。
    pale = smoothstep(650, 880, h + 58 * n_big + 24 * n_mid) * (0.50 + 0.32 * smoothstep(-0.15, 0.7, n_mid))
    palecol = limestone[None, None, :] * (0.82 + 0.11 * strata[..., None] + 0.055 * n_fine[..., None])
    col = col * (1 - pale[..., None] * 0.72) + palecol * pale[..., None] * 0.72
    # 沙滩：只在内湾主岛低坡，保留柔和湿沙过渡。
    beach = (s < 0.047) & (h < 115)
    sandy = smoothstep(0.047, 0.020, s + 0.004 * n_mid) * (1 - smoothstep(55, 120, h))
    wets = 1 - smoothstep(10, 26, h)
    sandcol = sand[None, None, :] * (0.90 + 0.07 * n_mid[..., None] + 0.045 * n_fine[..., None])
    sandcol = sandcol * (1 - wets[..., None] * 0.60) + wet_sand[None, None, :] * wets[..., None] * 0.60
    col = col * (1 - sandy[..., None]) + sandcol * sandy[..., None]
    # 非主岛：独立处理礁岛配色。小岩石岛是灰褐玄武岩，大岛为绿丘。
    dxg = Xn - BAY_CX
    dzg = Zn - BAY_CZ
    rr = np.sqrt(dxg * dxg + dzg * dzg)
    on_main = f == np.maximum(f, -1e9)  # placeholder；下面按地理范围判断非主岛。
    main_region = (rr > 4200) & (rr < 9200) & (np.abs(dzg) > -1) & (rr > 0)
    # 用主岛解析场直接得到精确归属。
    _, _, _, _, _, _, fmain = __import__("bay_common").base_land_fields(Xn, Zn)
    is_main = up(fmain, 1) >= 0
    nonmain = land & (~is_main)
    if np.any(nonmain):
        # 非主岛高度归一后按绿色或岩石配色。
        XXt, ZZt = np.meshgrid(np.linspace(XMIN, XMAX, W, dtype=np.float32), np.linspace(ZMIN, ZMAX, HT, dtype=np.float32))
        for it in ISLANDS:
            dx = XXt - it["x"]
            dz = ZZt - it["z"]
            ca, sa = np.cos(it.get("angle", 0.0)), np.sin(it.get("angle", 0.0))
            aa = dx * ca + dz * sa
            bb = -dx * sa + dz * ca
            d = np.sqrt((aa / it["rx"]) ** 2 + (bb / it["rz"]) ** 2)
            take = (d < 1.0) & nonmain
            if not np.any(take):
                continue
            ht = np.clip(h / max(it["peak"], 1.0), 0, 1)
            if it["kind"] == "green":
                c0 = np.array([67, 112, 78], np.float32)
                c1 = np.array([128, 136, 88], np.float32)
                c2 = np.array([166, 165, 147], np.float32)
                cc = c0[None, None, :] * (1 - ht[..., None]) + c1[None, None, :] * ht[..., None]
                cc = cc * (0.84 + 0.11 * n_big[..., None] + 0.06 * n_mid[..., None])
                rw = np.clip(smoothstep(0.64, 1.0, slope + 0.11 * n_mid) + smoothstep(0.60, 0.9, ht) * 0.60, 0, 1)
                cc = cc * (1 - rw[..., None]) + c2[None, None, :] * (0.75 + 0.14 * n_mid[..., None]) * rw[..., None]
                col[take] = cc[take]
            else:
                baseRock = np.array([103, 97, 86], np.float32) if it["kind"] == "lighthouse" else np.array([88, 91, 92], np.float32)
                alt = np.array([156, 146, 127], np.float32)
                cc = baseRock[None, None, :] * (0.68 + 0.30 * strata[..., None] + 0.12 * n_mid[..., None])
                cc = cc * (1 - (0.24 * ht[..., None])) + alt[None, None, :] * (0.24 * ht[..., None]) * (0.7 + 0.2 * n_mid[..., None])
                # 岩岛顶部的盐生苔斑
                moss = smoothstep(0.55, 0.95, ht) * smoothstep(-0.1, 0.6, n_mid) * 0.22
                cc = cc * (1 - moss[..., None]) + np.array([116, 127, 92], np.float32)[None, None, :] * moss[..., None]
                col[take] = cc[take]
    # 海岸湿边与浅色盐霜：只压暗到水线，不烘焙方向光。
    edge = 1 - smoothstep(0.0, 20.0, f)
    col = col * (1 - 0.21 * edge[..., None])
    # 细节对比微调，保持自然饱和度，避免荧光绿。
    col = col * (1 + 0.045 * n_fine[..., None])
    col = np.where(land[..., None], col, np.array([12, 47, 63], np.float32)[None, None, :])
    rgb_png(out_name, col)
    # 写一个低分辨率审查用纹理小样，不进成品包。
    Image.fromarray(np.uint8(np.clip(col, 0, 255))).resize((800, 1000), Image.Resampling.LANCZOS).save(BUILD_DIR / "terrain_albedo_review.png")
    return W, HT, float(slope.max()), float(slope.mean())


def main():
    xs, zs, H, F, pads = build_grid()
    np.savez_compressed(BUILD_DIR / "bay_heightfield.npz", x=xs, z=zs, h=H.astype(np.float32), f=F.astype(np.float32))
    (BUILD_DIR / "pads.json").write_text(json.dumps(pads, ensure_ascii=False, indent=2), encoding="utf-8")
    make_terracotta()
    make_slate()
    make_plaster("plaster_cream.png", (224, 207, 174), 1301, 0.040)
    make_plaster("plaster_peach.png", (207, 154, 119), 1311, 0.045)
    make_plaster("plaster_mint.png", (160, 191, 174), 1321, 0.040)
    make_masonry()
    make_concrete()
    make_concrete("concrete_light.png", base=(180, 182, 168), seed=421, joints=True)
    make_asphalt()
    make_wood()
    make_paint("metal_offwhite.png", (212, 215, 208), 1401, metal=0.15, wear=0.75)
    make_paint("metal_steel.png", (119, 131, 139), 1411, metal=0.75, wear=1.0)
    make_paint("paint_olive.png", (97, 111, 86), 1421, metal=0.6, wear=1.25, seams=False)
    make_paint("paint_navy.png", (62, 83, 101), 1431, metal=0.6, wear=1.2, seams=False)
    make_paint("paint_orange.png", (205, 93, 47), 1441, metal=0.3, wear=1.0)
    make_hazard()
    make_container("container_teal.png", (42, 128, 135), 1501)
    make_container("container_rust.png", (172, 79, 52), 1511)
    make_container("container_ochre.png", (202, 151, 53), 1521)
    make_container("container_navy.png", (48, 82, 119), 1531)
    make_water_proxy()
    make_coastal_basalt()
    W, HT, smax, smean = make_terrain_albedo(xs, zs, H, F, pads)
    texs = sorted([p for p in TEX_DIR.glob("*.png")])
    print(json.dumps({"terrain_tex": [W, HT], "max_slope": smax, "mean_slope": smean,
                      "texture_count": len(texs), "texture_bytes": sum(p.stat().st_size for p in texs)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
