"""新月湾候选地图的共享规格与地形函数。

游戏坐标：x 向东，y 向上，z 向南，单位米。Blender 内部用 (x, -z, y)。
生成文件只依赖 numpy；不联网，不引用外部素材。
"""
from __future__ import annotations

import math
import numpy as np

MAP_ID = "bay"
DISPLAY_NAME = "新月湾"
ENGLISH_NAME = "Crescent Bay"
ASSET_VERSION = "0.1.0"

# 范围取整，网格间距在 x、z 两向均为 53.571428571 m。
XMIN, XMAX = -12000.0, 12000.0
ZMIN, ZMAX = -15000.0, 15000.0
NX, NZ = 449, 561
SEA_LEVEL = 0.0
SHORE_BOTTOM = -46.0
BAY_CX, BAY_CZ = -300.0, 300.0
GAP_HALF_ANGLE = 0.56
R_MID = 6850.0
T_MIN, T_MAX = 620.0, 3720.0
T_RAMP = 1.0
HEIGHT_ENCODE_MAX = 2048.0

# 设计要点：月牙岛是主陆地，外海留住 B 舰队活动水域，湾内是避风港。
AIRBASE_CENTER = (-5150.0, -5200.0)
AIRBASE_TANGENT = (0.752, -0.659)       # 游戏 (x,z)，沿月牙内弧的切线方向
AIRBASE_PERP = (0.659, 0.752)           # 指向湾心的一侧
AIRBASE_HALF_LENGTH = 1420.0
AIRBASE_HALF_WIDTH = 740.0
RUNWAY_LENGTH = 1980.0
RUNWAY_WIDTH = 132.0

# 这些坐标在生成高度场后会被局部整平，目标高度取整平前该点的自然高度。
# 半径用米；mode=ellipse 带旋转，circle 为圆。
PAD_SPECS = [
    {"id": "pad_airbase", "mode": "airbase", "x": AIRBASE_CENTER[0], "z": AIRBASE_CENTER[1],
     "half_length": AIRBASE_HALF_LENGTH, "half_width": AIRBASE_HALF_WIDTH},
    {"id": "pad_townhall", "mode": "circle", "x": -6030.0, "z": 1750.0, "radius": 176.0},
    {"id": "pad_south_village", "mode": "ellipse", "x": -2810.0, "z": 5190.0, "rx": 500.0, "rz": 340.0, "angle": 0.47},
    {"id": "pad_north_village", "mode": "ellipse", "x": -1735.0, "z": -5075.0, "rx": 460.0, "rz": 300.0, "angle": -0.262},
    {"id": "pad_radar", "mode": "circle", "x": -7071.43, "z": 589.29, "radius": 145.0},
]

# 独立礁岛。前四个是主灯塔与海门礁，其余为外海岛链和湾内小礁。
ISLANDS = [
    {"id": "lighthouse_rock", "x": 7540.0, "z": 3650.0, "rx": 405.0, "rz": 340.0, "angle": -0.35, "peak": 69.0, "base": 16.0, "kind": "lighthouse"},
    {"id": "north_gate_rock", "x": 6070.0, "z": -2330.0, "rx": 180.0, "rz": 260.0, "angle": 0.35, "peak": 88.0, "base": 18.0, "kind": "rock"},
    {"id": "north_gate_spire", "x": 6550.0, "z": -1430.0, "rx": 105.0, "rz": 155.0, "angle": -0.25, "peak": 55.0, "base": 14.0, "kind": "rock"},
    {"id": "east_crown_island", "x": 10060.0, "z": -5050.0, "rx": 790.0, "rz": 510.0, "angle": -0.38, "peak": 318.0, "base": 42.0, "kind": "green"},
    {"id": "east_crown_spire", "x": 10820.0, "z": -3850.0, "rx": 300.0, "rz": 235.0, "angle": 0.22, "peak": 150.0, "base": 28.0, "kind": "rock"},
    {"id": "south_outer_island", "x": 9380.0, "z": 7560.0, "rx": 670.0, "rz": 470.0, "angle": 0.48, "peak": 252.0, "base": 35.0, "kind": "green"},
    {"id": "south_outer_reef", "x": 8280.0, "z": 8740.0, "rx": 300.0, "rz": 230.0, "angle": -0.28, "peak": 74.0, "base": 15.0, "kind": "rock"},
    {"id": "south_gate_rock", "x": 5730.0, "z": 3950.0, "rx": 120.0, "rz": 170.0, "angle": 0.2, "peak": 42.0, "base": 12.0, "kind": "rock"},
    {"id": "west_breakwater_islet", "x": -10680.0, "z": 7150.0, "rx": 430.0, "rz": 295.0, "angle": 0.70, "peak": 110.0, "base": 26.0, "kind": "rock"},
    {"id": "north_outer_island", "x": -8350.0, "z": -12100.0, "rx": 670.0, "rz": 420.0, "angle": -0.32, "peak": 285.0, "base": 38.0, "kind": "green"},
]


def smoothstep(edge0, edge1, value):
    """标量或 ndarray 的平滑阶跃。"""
    t = np.clip((value - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def wrap_angle(delta):
    return np.arctan2(np.sin(delta), np.cos(delta))


def grid_axes():
    xs = np.linspace(XMIN, XMAX, NX, dtype=np.float64)
    zs = np.linspace(ZMIN, ZMAX, NZ, dtype=np.float64)
    return xs, zs


def base_land_fields(x, z):
    """返回主月牙岛的径向坐标、归一化横断位置、厚度与带符号陆地场。"""
    dx = x - BAY_CX
    dz = z - BAY_CZ
    r = np.sqrt(dx * dx + dz * dz)
    theta = np.arctan2(dz, dx)
    phi = np.abs(theta)
    rmid = (R_MID + 260.0 * np.sin(3.0 * theta + 0.55) + 150.0 * np.sin(6.0 * theta - 0.70)
            + 72.0 * np.sin(11.0 * theta + 1.10))
    ang_t = np.clip((phi - GAP_HALF_ANGLE) / T_RAMP, 0.0, 1.0)
    st = ang_t * ang_t * (3.0 - 2.0 * ang_t)
    thick = T_MIN + (T_MAX - T_MIN) * st
    inside_angle = phi >= GAP_HALF_ANGLE
    f_radial = 0.5 * thick - np.abs(r - rmid)
    # 角度开口之外给出连续负场，供 marching-contour 使用。
    f_open = -(GAP_HALF_ANGLE - phi) * np.maximum(rmid, 1.0) - 2.0
    field = np.where(inside_angle, f_radial, f_open)
    s = np.clip((r - (rmid - 0.5 * thick)) / thick, 0.0, 1.0)
    return r, theta, phi, s, thick, rmid, field


def natural_main_height(x, z, r=None, theta=None, s=None):
    """未整平前的主岛高度。边界 s=0/1 仍高于海面，由竖直岸壁接到海底。"""
    if r is None:
        dx = x - BAY_CX
        dz = z - BAY_CZ
        r = np.sqrt(dx * dx + dz * dz)
        theta = np.arctan2(dz, dx)
    if s is None:
        _, theta, _, s, _, _, _ = base_land_fields(x, z)
    theta_u = np.where(theta >= 0.0, theta, theta + 2.0 * np.pi)
    town = smoothstep(2.52, 2.68, theta_u) * (1.0 - smoothstep(3.34, 3.50, theta_u))
    # 西岸小镇背后要留出足够宽的缓坡与台地，山体退到镇区上方再抬起。
    toe = 1.0 - town * (1.0 - smoothstep(0.10, 0.62, s))
    terrace = 10.0 + 55.0 * s + 95.0 * s * s
    # 非对称山系：指北针看，西侧主峰最厚，西南与北段各有次峰，湾口两岬低矮。
    peaks = [(-1.52, 0.33, 500.0), (-2.55, 0.24, 205.0), (-3.00, 0.45, 640.0),
             (2.92, 0.25, 245.0), (2.42, 0.36, 555.0), (1.42, 0.44, 415.0), (0.93, 0.22, 155.0)]
    amp = 250.0 + 0.0 * theta
    for centre, width, height in peaks:
        d = wrap_angle(theta - centre)
        amp = amp + height * np.exp(-(d / width) ** 2)
    # 多条褶脊，让高空阴影不是一块平滑的椭圆山包。
    rugged = (0.78 + 0.15 * np.sin(11.0 * theta + 9.0 * s + 0.4) * np.cos(17.0 * s - 3.0 * theta)
              + 0.085 * np.sin(24.0 * theta - 19.0 * s + 0.8)
              + 0.05 * np.sin(x / 310.0 + z / 460.0) * np.sin(x / 510.0 - z / 280.0))
    profile = np.sin(np.pi * np.clip(s, 0.0, 1.0)) ** 1.18
    return np.maximum(9.0, terrace + amp * profile * rugged * toe)


def island_fields(x, z):
    """返回所有礁岛的高度叠加与最大带符号场。场为正代表岛内。"""
    h = np.zeros(np.broadcast(x, z).shape, dtype=np.float64)
    fmax = np.full_like(h, -1e9)
    for it in ISLANDS:
        dx = x - it["x"]
        dz = z - it["z"]
        ca, sa = math.cos(it.get("angle", 0.0)), math.sin(it.get("angle", 0.0))
        a = dx * ca + dz * sa
        b = -dx * sa + dz * ca
        d = np.sqrt((a / it["rx"]) ** 2 + (b / it["rz"]) ** 2)
        f = (1.0 - d) * min(it["rx"], it["rz"])
        fmax = np.maximum(fmax, f)
        inside = d < 1.0
        shape = np.clip(1.0 - d * d, 0.0, 1.0)
        if it["kind"] == "green":
            rough = 1.0 + 0.16 * np.sin(a / 147.0 + 0.3) * np.sin(b / 193.0 - 0.5) + 0.09 * np.sin(a / 67.0 + b / 101.0)
            hi = it["base"] + (it["peak"] - it["base"]) * shape ** 1.05 * np.clip(rough, 0.6, 1.25)
        else:
            rough = 1.0 + 0.13 * np.sin(a / 43.0 + b / 77.0) + 0.07 * np.sin(a / 21.0 - b / 29.0)
            hi = it["base"] + (it["peak"] - it["base"]) * shape ** (0.68 if it["kind"] == "rock" else 0.92) * rough
        h = np.where(inside & (hi > h), hi, h)
    return h, fmax


def raw_fields(x, z):
    safe_x = np.asarray(x, dtype=np.float64)
    safe_z = np.asarray(z, dtype=np.float64)
    r, theta, phi, s, thick, rmid, f_main = base_land_fields(safe_x, safe_z)
    h_main = natural_main_height(safe_x, safe_z, r=r, theta=theta, s=s)
    hi, fi = island_fields(safe_x, safe_z)
    inside_main = f_main >= 0.0
    H = np.where(inside_main, h_main, 0.0)
    H = np.maximum(H, hi)
    F = np.maximum(f_main, fi)
    return H, F, r, theta, s


def _apply_pads(H, pads):
    """对每个 pad 取整平前中心自然高度，做圆或旋转椭圆的平滑整平。"""
    out = H.copy()
    for pad in pads:
        x0, z0 = pad["x"], pad["z"]
        # 在单点上求自然整平后的高度（按顺序继承已有整平结果）。
        ix = int(np.clip(round((x0 - XMIN) / (XMAX - XMIN) * (NX - 1)), 0, NX - 1))
        iz = int(np.clip(round((z0 - ZMIN) / (ZMAX - ZMIN) * (NZ - 1)), 0, NZ - 1))
        target = float(H[iz, ix])
        if target <= SEA_LEVEL + 1.0:
            raise ValueError(f"pad {pad['id']} 不在陆地上: target={target}")
        X, Z = np.meshgrid(np.linspace(XMIN, XMAX, NX), np.linspace(ZMIN, ZMAX, NZ))
        if pad["mode"] == "airbase":
            # 旋转的圆角矩形台地，沿跑道方向长，朝湾心一侧宽。
            dx, dz = X - x0, Z - z0
            tx, tz = AIRBASE_TANGENT
            px, pz = AIRBASE_PERP
            u = dx * tx + dz * tz
            v = dx * px + dz * pz
            q = (np.abs(u / pad["half_length"]) ** 4 + np.abs(v / pad["half_width"]) ** 4) ** 0.25
            core, outer = 0.88, 1.34
            w = 1.0 - smoothstep(core, outer, q)
            # 台地以外保留山体过渡，台地内部精确等于基准高度。
            out = out * (1.0 - w) + target * w
        else:
            dx, dz = X - x0, Z - z0
            if pad["mode"] == "circle":
                q = np.sqrt(dx * dx + dz * dz) / pad["radius"]
            else:
                ca, sa = math.cos(pad.get("angle", 0.0)), math.sin(pad.get("angle", 0.0))
                a = dx * ca + dz * sa
                b = -dx * sa + dz * ca
                q = np.sqrt((a / pad["rx"]) ** 2 + (b / pad["rz"]) ** 2)
            w = 1.0 - smoothstep(0.72, 1.32, q)
            out = out * (1.0 - w) + target * w
        pad["surfaceY"] = round(target, 3)
    return out


def build_grid(pads=None, use_pads=True):
    """返回 (xs,zs,H,F) H[z,x] 为最终地表顶高，海上为 0。"""
    xs, zs = grid_axes()
    X, Z = np.meshgrid(xs, zs)
    H, F, _, _, _ = raw_fields(X, Z)
    meta_pads = []
    if use_pads:
        chosen = pads if pads is not None else [dict(p) for p in PAD_SPECS]
        H = _apply_pads(H, chosen)
        meta_pads = chosen
        # 整平后海陆边界不移动；内部保持为正。
        H = np.where(F >= 0.0, np.maximum(H, 9.0), 0.0)
    return xs, zs, H, F, meta_pads


def sample_grid(arr, x, z):
    """双线性采样网格，x/z 可为标量或数组，网格外按最近边界值。"""
    fx = np.clip((np.asarray(x) - XMIN) / (XMAX - XMIN) * (NX - 1), 0.0, NX - 1.0)
    fz = np.clip((np.asarray(z) - ZMIN) / (ZMAX - ZMIN) * (NZ - 1), 0.0, NZ - 1.0)
    ix = np.minimum(fx.astype(int), NX - 2)
    iz = np.minimum(fz.astype(int), NZ - 2)
    tx = fx - ix
    tz = fz - iz
    a = arr[iz, ix] * (1 - tx) + arr[iz, ix + 1] * tx
    b = arr[iz + 1, ix] * (1 - tx) + arr[iz + 1, ix + 1] * tx
    return a * (1 - tz) + b * tz


if __name__ == "__main__":
    xs, zs, H, F, pads = build_grid()
    print("grid", H.shape, "spacing", xs[1] - xs[0], zs[1] - zs[0])
    print("land nodes", int((H > 0).sum()), "max height", float(H.max()), "at", np.unravel_index(np.argmax(H), H.shape))
    for p in pads:
        print("pad", p["id"], p["surfaceY"])
    for x, z in [AIRBASE_CENTER, (-6115.0, 605.0), (-2810.0, 5190.0), (-1920.0, -4630.0), (-7350.0, -950.0),
                 (6400.0, 2300.0), (7540.0, 3650.0)]:
        print("sample", x, z, float(sample_grid(H, x, z)), "inland", bool(sample_grid(H, x, z) > 0))
