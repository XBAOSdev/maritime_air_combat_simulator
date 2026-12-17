"""新月湾 Blender 建模主脚本（Blender 5.3.1，后台运行）。

运行：
  blender --background --factory-startup --python bay_build_blend.py -- <项目根> [--quick]

脚本生成完整可编辑场景、GLB/glTF、拆分 glTF、独立近防炮模型、heightmap 与
manifest。所有纹理与模型原创，素材库全部不启用。Blender 内部坐标为
(游戏 x, -游戏 z, 游戏 y)，默认 glTF 导出后回到游戏坐标系。
"""
from __future__ import annotations

import contextlib
import json
import math
import os
import random
import sys
import time
import traceback
from pathlib import Path

import bpy
import bmesh
import numpy as np
from mathutils import Matrix, Quaternion, Vector

SOURCE_DIR = Path(__file__).resolve().parent
if str(SOURCE_DIR) not in sys.path:
    sys.path.insert(0, str(SOURCE_DIR))
import bay_common as bc

ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
ROOT = Path(ARGS[0]).resolve() if ARGS else SOURCE_DIR.parents[3]
QUICK = "--quick" in ARGS
ASSET_DIR = ROOT / "assets" / "models" / "bay"
TEX_DIR = ASSET_DIR / "textures"
PREV_DIR = ASSET_DIR / "previews"
GLTF_DIR = ASSET_DIR / "gltf"
BUILD_DIR = ROOT / ".workbuddy" / "bay_build"
for d in (ASSET_DIR, PREV_DIR, GLTF_DIR, BUILD_DIR):
    d.mkdir(parents=True, exist_ok=True)

npz = np.load(BUILD_DIR / "bay_heightfield.npz")
GX = npz["x"].astype(np.float64)
GZ = npz["z"].astype(np.float64)
HGRID = npz["h"].astype(np.float64)
FGRID = npz["f"].astype(np.float64)
PADS = json.loads((BUILD_DIR / "pads.json").read_text(encoding="utf-8"))
PAD_BY_ID = {p["id"]: p for p in PADS}


def ground(x, z):
    return float(bc.sample_grid(HGRID, x, z))


def P(x, y, z):
    """游戏坐标 (x, 向上 y, z) → Blender 坐标。"""
    return Vector((float(x), -float(z), float(y)))


def xf_trs(location=(0, 0, 0), rz=0.0, scale=(1, 1, 1)):
    """Blender 位置与绕 Z 轴旋转（该角度在导出后等同 Three 的 rotation.y）。"""
    return (Matrix.Translation(Vector(location)) @ Matrix.Rotation(rz, 4, "Z")
            @ Matrix.Diagonal(Vector((scale[0], scale[1], scale[2], 1.0))))


# ---------------------------------------------------------------------------
# 材质：全部 Principled BSDF，纹理自 textures 目录读取并随 GLB 打包。
# ---------------------------------------------------------------------------

TEX_FILES = {
    "MAT_Terrain": ("terrain_albedo.png", 0.91, 0.0),
    "MAT_ShoreRock": ("concrete_weathered.png", 0.93, 0.0),
    "MAT_PlasterCream": ("plaster_cream.png", 0.84, 0.0),
    "MAT_PlasterPeach": ("plaster_peach.png", 0.84, 0.0),
    "MAT_PlasterMint": ("plaster_mint.png", 0.84, 0.0),
    "MAT_Stone": ("stone_masonry.png", 0.90, 0.0),
    "MAT_RoofTerracotta": ("roof_terracotta.png", 0.72, 0.0),
    "MAT_RoofSlate": ("roof_slate.png", 0.64, 0.0),
    "MAT_Concrete": ("concrete_weathered.png", 0.86, 0.0),
    "MAT_ConcreteLight": ("concrete_light.png", 0.82, 0.0),
    "MAT_Asphalt": ("asphalt.png", 0.89, 0.0),
    "MAT_Wood": ("wood_planks.png", 0.80, 0.0),
    "MAT_MetalWhite": ("metal_offwhite.png", 0.46, 0.24),
    "MAT_Steel": ("metal_steel.png", 0.42, 0.68),
    "MAT_Olive": ("paint_olive.png", 0.58, 0.32),
    "MAT_Navy": ("paint_navy.png", 0.55, 0.34),
    "MAT_PaintOrange": ("paint_orange.png", 0.52, 0.28),
    "MAT_Hazard": ("hazard_stripes.png", 0.62, 0.12),
    "MAT_ContainerTeal": ("container_teal.png", 0.58, 0.20),
    "MAT_ContainerRust": ("container_rust.png", 0.62, 0.18),
    "MAT_ContainerOchre": ("container_ochre.png", 0.58, 0.18),
    "MAT_ContainerNavy": ("container_navy.png", 0.58, 0.20),
}

PLAIN_MATS = {
    "MAT_GlassDark": ((0.032, 0.105, 0.15, 1), 0.16, 0.25, None, 0),
    "MAT_RailWhite": ((0.80, 0.80, 0.74, 1), 0.58, 0.0, None, 0),
    "MAT_MarkingWhite": ((0.89, 0.86, 0.74, 1), 0.68, 0.0, None, 0),
    "MAT_MarkingYellow": ((0.92, 0.64, 0.10, 1), 0.62, 0.0, None, 0),
    "MAT_RubberDark": ((0.025, 0.031, 0.034, 1), 0.74, 0.0, None, 0),
    "MAT_FoliageDark": ((0.030, 0.12, 0.075, 1), 0.92, 0.0, None, 0),
    "MAT_FoliageMid": ((0.065, 0.205, 0.12, 1), 0.90, 0.0, None, 0),
    "MAT_FoliageLight": ((0.14, 0.29, 0.15, 1), 0.88, 0.0, None, 0),
    "MAT_Trunk": ((0.16, 0.105, 0.064, 1), 0.88, 0.0, None, 0),
    "MAT_LampWarm": ((1.0, 0.72, 0.31, 1), 0.24, 0.0, (1.0, 0.55, 0.18, 1), 4.0),
    "MAT_BeaconRed": ((0.9, 0.10, 0.045, 1), 0.28, 0.0, (1.0, 0.045, 0.025, 1), 3.2),
    "MAT_BeaconGreen": ((0.06, 0.75, 0.35, 1), 0.28, 0.0, (0.04, 0.9, 0.35, 1), 2.8),
    "MAT_SolarBlue": ((0.025, 0.075, 0.16, 1), 0.20, 0.52, None, 0),
    "MAT_AwningTeal": ((0.055, 0.32, 0.34, 1), 0.78, 0.0, None, 0),
    "MAT_AwningRed": ((0.62, 0.16, 0.085, 1), 0.78, 0.0, None, 0),
    "MAT_Rust": ((0.31, 0.145, 0.08, 1), 0.80, 0.18, None, 0),
    "MAT_Copper": ((0.075, 0.37, 0.31, 1), 0.54, 0.40, None, 0),
    "MAT_RedPaint": ((0.58, 0.13, 0.075, 1), 0.52, 0.12, None, 0),
    "MAT_LighthouseLens": ((1.0, 0.88, 0.48, 1), 0.16, 0.0, (1.0, 0.66, 0.24, 1), 5.0),
    "MAT_TyreBlack": ((0.016, 0.019, 0.021, 1), 0.72, 0.0, None, 0),
}

TILE = {
    "MAT_Terrain": 1.0, "MAT_ShoreRock": 88.0, "MAT_Stone": 7.0, "MAT_RoofTerracotta": 7.0,
    "MAT_RoofSlate": 7.0, "MAT_Concrete": 12.0, "MAT_ConcreteLight": 10.0, "MAT_Asphalt": 14.0,
    "MAT_Wood": 5.0, "MAT_MetalWhite": 10.0, "MAT_Steel": 6.0, "MAT_Olive": 4.0, "MAT_Navy": 4.0,
    "MAT_PaintOrange": 6.0, "MAT_Hazard": 4.0, "MAT_PlasterCream": 5.0, "MAT_PlasterPeach": 5.0,
    "MAT_PlasterMint": 5.0, "MAT_ContainerTeal": 13.0, "MAT_ContainerRust": 13.0,
    "MAT_ContainerOchre": 13.0, "MAT_ContainerNavy": 13.0,
}

MATS = {}


def build_materials():
    for name, (fname, rough, metal) in TEX_FILES.items():
        mat = bpy.data.materials.new(name)
        mat.use_nodes = True
        mat.use_backface_culling = False
        bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
        bsdf.inputs["Roughness"].default_value = rough
        bsdf.inputs["Metallic"].default_value = metal
        if name == "MAT_ShoreRock":
            mat.node_tree.nodes.remove(mat.node_tree.nodes.get("Image Texture")) if mat.node_tree.nodes.get("Image Texture") else None
        tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
        img = bpy.data.images.load(str(TEX_DIR / fname), check_existing=True)
        img.colorspace_settings.name = "sRGB"
        tex.image = img
        tex.interpolation = "Linear"
        tex.extension = "REPEAT"
        mat.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
        MATS[name] = mat
    for name, (color, rough, metal, emit, estr) in PLAIN_MATS.items():
        mat = bpy.data.materials.new(name)
        mat.use_nodes = True
        mat.use_backface_culling = False
        bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
        bsdf.inputs["Base Color"].default_value = color
        bsdf.inputs["Roughness"].default_value = rough
        bsdf.inputs["Metallic"].default_value = metal
        if emit:
            bsdf.inputs["Emission Color"].default_value = emit
            bsdf.inputs["Emission Strength"].default_value = estr
        MATS[name] = mat
    # 近岸岩壁使用专用原创玄武岩纹理，而不是混凝土；生成一张灰度岩纹并加暖色。
    # 直接在已有纹理之外程序生成，避免运行时依赖。
    rock_path = TEX_DIR / "coastal_basalt.png"
    if rock_path.exists():
        mat = bpy.data.materials.new("MAT_CoastalBasalt")
        mat.use_nodes = True
        mat.use_backface_culling = False
        bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
        bsdf.inputs["Roughness"].default_value = 0.93
        tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
        img = bpy.data.images.load(str(rock_path), check_existing=True)
        img.colorspace_settings.name = "sRGB"
        tex.image = img
        tex.extension = "REPEAT"
        mat.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
        MATS["MAT_CoastalBasalt"] = mat
    MATS["MAT_ShoreRock"] = MATS.get("MAT_CoastalBasalt", MATS["MAT_ShoreRock"])


# ---------------------------------------------------------------------------
# 轻量合并网格构造器。所有静态重复件按区域合并，避免每个窗框一次 draw call。
# ---------------------------------------------------------------------------


class MeshBuilder:
    def __init__(self, name):
        self.name = name
        self.verts = []
        self.faces = []
        self.face_mat = []
        self.face_uv = []
        self.face_smooth = []
        self.mats = []
        self.mat_lookup = {}
        self.xf = Matrix.Identity(4)
        self.counts = {}

    def use(self, mat):
        if mat not in self.mat_lookup:
            self.mat_lookup[mat] = len(self.mats)
            self.mats.append(mat)
        return self.mat_lookup[mat]

    @contextlib.contextmanager
    def transform(self, matrix):
        prev = self.xf.copy()
        self.xf = prev @ matrix
        try:
            yield self
        finally:
            self.xf = prev

    def raw(self, verts, faces, mat, uvs=None, smooth=False, count_key=None):
        mi = self.use(mat)
        off = len(self.verts)
        m = self.xf
        self.verts.extend(tuple(m @ Vector(v)) for v in verts)
        sm = smooth if isinstance(smooth, (list, tuple)) else [smooth] * len(faces)
        for i, f in enumerate(faces):
            n = len(f)
            self.faces.append(tuple(off + k for k in f))
            self.face_mat.append(mi)
            self.face_smooth.append(bool(sm[i]))
            if uvs is None:
                self.face_uv.append([(0.0, 0.0)] * n)
            else:
                self.face_uv.append([(float(uv[0]), float(uv[1])) for uv in uvs[i]])
        self.counts[count_key or self.name] = self.counts.get(count_key or self.name, 0) + 1

    def box(self, center, size, mat, rz=0.0, tile=None, count_key=None):
        cx, cy, cz = center
        if isinstance(size, (int, float)):
            sx = sy = sz = float(size)
        else:
            sx, sy, sz = size
        hx, hy, hz = sx / 2.0, sy / 2.0, sz / 2.0
        local = [Vector((x, y, z)) for z in (-hz, hz) for y in (-hy, hy) for x in (-hx, hx)]
        # 索引 bit0=x+，bit1=y+，bit2=z+
        order = [(0, 2, 3, 1), (4, 5, 7, 6), (0, 1, 5, 4), (1, 3, 7, 5), (3, 2, 6, 7), (2, 0, 4, 6)]
        rot = Matrix.Rotation(rz, 4, "Z") if rz else Matrix.Identity(4)
        rot3 = rot.to_3x3()
        verts = [(rot3 @ v) + Vector((cx, cy, cz)) for v in local]
        tile = float(tile or TILE.get(mat, 4.0))
        uvs = []
        for face in order:
            fu = []
            for idx in face:
                v = local[idx]
                if face in (order[0], order[1]):
                    fu.append((v.x / tile, v.y / tile))
                elif face in (order[2], order[4]):
                    fu.append((v.x / tile, v.z / tile))
                else:
                    fu.append((v.y / tile, v.z / tile))
            uvs.append(fu)
        self.raw(verts, order, mat, uvs, smooth=False, count_key=count_key)

    def cyl(self, p0, p1, r0, r1, mat, sides=12, caps=True, smooth=True, tile=None, count_key=None):
        a = Vector(p0)
        b = Vector(p1)
        d = b - a
        length = d.length
        if length < 1e-5:
            return
        q = Vector((0, 0, 1)).rotation_difference(d.normalized())
        tile = float(tile or TILE.get(mat, 4.0))
        verts = []
        for rr in (r0, r1):
            for i in range(sides):
                ang = 2.0 * math.pi * i / sides
                verts.append(a + q @ Vector((rr * math.cos(ang), rr * math.sin(ang), 0.0)))
        for i in range(sides):
            ang = 2.0 * math.pi * i / sides
            verts.append(a + q @ Vector((r0 * math.cos(ang), r0 * math.sin(ang), 0.0)))
        # 上面的起点实际应为 a；用单独局部坐标重建更清晰。
        verts = []
        for zz, rr in ((0.0, r0), (length, r1)):
            for i in range(sides):
                ang = 2.0 * math.pi * i / sides
                verts.append(a + q @ Vector((rr * math.cos(ang), rr * math.sin(ang), zz)))
        faces, uvs, sm = [], [], []
        circ = 2.0 * math.pi * (0.5 * (r0 + r1)) / tile
        for i in range(sides):
            j = (i + 1) % sides
            faces.append((i, j, sides + j, sides + i))
            u0, u1 = i / sides * circ, (i + 1) / sides * circ
            uvs.append([(u0, 0.0), (u1, 0.0), (u1, length / tile), (u0, length / tile)])
            sm.append(smooth)
        if caps:
            if r0 > 1e-6:
                faces.append(tuple(reversed(range(sides))))
                uvs.append([(math.cos(2 * math.pi * i / sides) * r0 / tile, math.sin(2 * math.pi * i / sides) * r0 / tile) for i in reversed(range(sides))])
                sm.append(False)
            if r1 > 1e-6:
                faces.append(tuple(range(sides, sides * 2)))
                uvs.append([(math.cos(2 * math.pi * i / sides) * r1 / tile, math.sin(2 * math.pi * i / sides) * r1 / tile) for i in range(sides)])
                sm.append(False)
        self.raw(verts, faces, mat, uvs, smooth=sm, count_key=count_key)

    def cyl_z(self, x, y, z0, z1, r0, r1, mat, sides=12, **kw):
        self.cyl((x, y, z0), (x, y, z1), r0, r1, mat, sides=sides, **kw)

    def sphere(self, center, radii, mat, segs=14, rings=8, tile=None, count_key=None):
        cx, cy, cz = center
        rx, ry, rz = radii if isinstance(radii, (tuple, list)) else (radii, radii, radii)
        tile = float(tile or TILE.get(mat, 4.0))
        verts = [Vector((cx, cy, cz + rz))]
        for k in range(1, rings):
            th = math.pi * k / rings
            for j in range(segs):
                ph = 2 * math.pi * j / segs
                verts.append(Vector((cx + rx * math.sin(th) * math.cos(ph), cy + ry * math.sin(th) * math.sin(ph), cz + rz * math.cos(th))))
        verts.append(Vector((cx, cy, cz - rz)))
        bottom = len(verts) - 1
        faces, uvs = [], []
        for j in range(segs):
            j2 = (j + 1) % segs
            faces.append((0, 1 + j, 1 + j2))
            uvs.append([(j / segs, 1.0), (j / segs, 1.0 - 1.0 / rings), ((j + 1) / segs, 1.0 - 1.0 / rings)])
        for k in range(rings - 2):
            for j in range(segs):
                j2 = (j + 1) % segs
                a = 1 + k * segs + j
                b = 1 + (k + 1) * segs + j
                c = 1 + (k + 1) * segs + j2
                d = 1 + k * segs + j2
                faces.append((a, b, c, d))
                v0, v1 = 1.0 - k / rings, 1.0 - (k + 1) / rings
                u0, u1 = j / segs, (j + 1) / segs
                uvs.append([(u0, v0), (u0, v1), (u1, v1), (u1, v0)])
        last = 1 + (rings - 2) * segs
        for j in range(segs):
            j2 = (j + 1) % segs
            faces.append((bottom, last + j2, last + j))
            uvs.append([(j / segs, 0.0), ((j + 1) / segs, 1.0 / rings), (j / segs, 1.0 / rings)])
        # 自定义球体 UV 沿经纬度比例拉伸到纹理空间。
        uvs = [[(u * 2.0 * math.pi * max(rx, ry) / tile, v * math.pi * float(max(rz, 0.01)) / tile) for u, v in f] for f in uvs]
        self.raw(verts, faces, mat, uvs, smooth=True, count_key=count_key)

    def finish(self, collection):
        mesh = bpy.data.meshes.new(self.name + "_mesh")
        mesh.from_pydata(self.verts, [], self.faces)
        mesh.update(calc_edges=True)
        for mat in self.mats:
            mesh.materials.append(MATS[mat])
        if len(self.face_mat) == len(mesh.polygons):
            mesh.polygons.foreach_set("material_index", self.face_mat)
            mesh.polygons.foreach_set("use_smooth", self.face_smooth)
        uv = mesh.uv_layers.new(name="UVMap")
        for pi, poly in enumerate(mesh.polygons):
            fu = self.face_uv[pi]
            for k in range(poly.loop_total):
                uv.data[poly.loop_start + k].uv = fu[k]
        obj = bpy.data.objects.new(self.name, mesh)
        collection.objects.link(obj)
        print(f"BUILT {self.name}: verts={len(mesh.vertices)} tris~={sum(max(0,len(p.vertices)-2) for p in mesh.polygons)} mats={len(self.mats)}")
        return obj


def new_collection(name):
    c = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(c)
    return c


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.name = "新月湾_CrescentBay"
    sc.unit_settings.system = "METRIC"
    sc.unit_settings.scale_length = 1.0
    sc.render.engine = "BLENDER_EEVEE"
    return sc


print("=== 新月湾构建开始 ===", time.strftime("%H:%M:%S"))
reset_scene()
build_materials()
COL = {k: new_collection(k) for k in [
    "00_地形与岸线", "10_机场基地", "20_月港镇", "30_港口与码头", "40_灯塔与雷达", "45_风电场与小地标",
    "50_植被与田野", "60_近防炮_独立件", "70_近海浮标", "80_相机与灯光", "90_LOD_远景简化", "99_预览水面_不导出",
]}

# ---------------------------------------------------------------------------
# 主体地形：陆地按高度场等值线裁剪，顶面边界直接抬到正高度，另建竖直岸壁。
# 不存在任何铺在海平面 y=0 的大面积陆地几何。
# ---------------------------------------------------------------------------

TERRAIN_STATS = {}


def build_terrain():
    inside = FGRID >= 0.0
    verts = []
    vuv = []
    faces = []
    node_id = {}
    cross_id = {}
    boundary_flag = {}

    def node(i, j):
        key = (i, j)
        if key not in node_id:
            node_id[key] = len(verts)
            verts.append((float(GX[i]), float(-GZ[j]), float(HGRID[j, i])))
            vuv.append(((GX[i] - bc.XMIN) / (bc.XMAX - bc.XMIN), (bc.ZMAX - GZ[j]) / (bc.ZMAX - bc.ZMIN)))
        return node_id[key]

    def crossing(a, b):
        ia, ja = a
        ib, jb = b
        if ja == jb:
            i0 = min(ia, ib)
            key = ("h", i0, ja)
        else:
            j0 = min(ja, jb)
            key = ("v", ia, j0)
        if key not in cross_id:
            xi = (1 - 0.5) * GX[ia] + 0.5 * GX[ib]
            zj = (1 - 0.5) * GZ[ja] + 0.5 * GZ[jb]
            fa, fb = FGRID[ja, ia], FGRID[jb, ib]
            t = float(fa / (fa - fb)) if abs(fa - fb) > 1e-12 else 0.5
            xi = GX[ia] + (GX[ib] - GX[ia]) * t
            zj = GZ[ja] + (GZ[jb] - GZ[ja]) * t
            # 岸壁上沿取陆地一侧的真实顶高，不能向“海面节点 0”线性插值，
            # 否则同一条海岸会因交点位置不同在 10~150m 间跳动，形成锯齿轮廓。
            hh = float(HGRID[ja, ia] if fa >= 0.0 else HGRID[jb, ib])
            hh = max(6.0, hh)
            vid = len(verts)
            cross_id[key] = vid
            boundary_flag[vid] = True
            verts.append((float(xi), float(-zj), float(hh)))
            vuv.append(((xi - bc.XMIN) / (bc.XMAX - bc.XMIN), (bc.ZMAX - zj) / (bc.ZMAX - bc.ZMIN)))
        return cross_id[key]

    boundary_edges = set()
    corners = [(0, 0), (0, 1), (1, 1), (1, 0)]  # 俯视逆时针：左上、左下、右下、右上
    for j in range(bc.NZ - 1):
        for i in range(bc.NX - 1):
            pts = [(i + ci, j + cj) for ci, cj in corners]
            ins = [bool(inside[jj, ii]) for ii, jj in pts]
            cnt = sum(ins)
            if cnt == 0:
                continue
            polys = []
            if cnt == 4:
                polys.append([node(ii, jj) for ii, jj in pts])
            elif cnt == 2 and ins[0] == ins[2]:
                for k in range(4):
                    if ins[k]:
                        kp, kn = (k - 1) % 4, (k + 1) % 4
                        polys.append([node(*pts[k]), crossing(pts[k], pts[kn]), crossing(pts[kp], pts[k])])
            else:
                poly = []
                for k in range(4):
                    kp, kn = (k - 1) % 4, (k + 1) % 4
                    if ins[k]:
                        # 通用情况下，只有进入“不在内部”的边时才插入交点，由遍历顺序自动保持逆时针。
                        pass
                for k in range(4):
                    nk = (k + 1) % 4
                    if ins[k]:
                        poly.append(node(*pts[k]))
                    if ins[k] != ins[nk]:
                        poly.append(crossing(pts[k], pts[nk]))
                if len(poly) >= 3:
                    polys.append(poly)
            for poly in polys:
                for k in range(1, len(poly) - 1):
                    faces.append((poly[0], poly[k], poly[k + 1]))
                for k in range(len(poly)):
                    a, b = poly[k], poly[(k + 1) % len(poly)]
                    if boundary_flag.get(a) and boundary_flag.get(b):
                        boundary_edges.add((a, b))
    mesh = bpy.data.meshes.new("GEO_Terrain_Land_mesh")
    mesh.from_pydata(verts, [], faces)
    mesh.update(calc_edges=True)
    mesh.materials.append(MATS["MAT_Terrain"])
    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    uvl = mesh.uv_layers.new(name="UVMap")
    for poly in mesh.polygons:
        for li in range(poly.loop_total):
            vi = mesh.loops[poly.loop_start + li].vertex_index
            uvl.data[poly.loop_start + li].uv = vuv[vi]
    obj = bpy.data.objects.new("GEO_Terrain_Land", mesh)
    COL["00_地形与岸线"].objects.link(obj)
    # 竖直岸壁：与顶面共享同一条等值线边界，向下延伸到海面以下。
    bverts = []
    bmap = {}
    for vid in sorted(boundary_flag):
        x, y, z = verts[vid]
        bmap[vid] = len(bverts)
        bverts.append((x, y, z))
        bverts.append((x, y, bc.SHORE_BOTTOM))
    bfaces = []
    buvs = []
    for a, b in sorted(boundary_edges):
        ia, ib = bmap[a], bmap[b]
        bfaces.append((ia, ia + 1, ib + 1, ib))
        # 纹理按横向坐标和高程铺贴，竖向岩层明显。
        qa = ((verts[a][0] + verts[a][1] * 0.31) / 190.0, verts[a][2] / 190.0)
        qb = ((verts[b][0] + verts[b][1] * 0.31) / 190.0, verts[b][2] / 190.0)
        buvs.append([qa, (qa[0], bc.SHORE_BOTTOM / 190.0), (qb[0], bc.SHORE_BOTTOM / 190.0), qb])
    wm = bpy.data.meshes.new("GEO_Terrain_SeaCliff_mesh")
    wm.from_pydata(bverts, [], bfaces)
    wm.update(calc_edges=True)
    wm.materials.append(MATS["MAT_ShoreRock"])
    wm.polygons.foreach_set("use_smooth", [True] * len(wm.polygons))
    wuv = wm.uv_layers.new(name="UVMap")
    for pi, poly in enumerate(wm.polygons):
        for li in range(poly.loop_total):
            wuv.data[poly.loop_start + li].uv = buvs[pi][li]
    wobj = bpy.data.objects.new("GEO_Terrain_SeaCliff", wm)
    COL["00_地形与岸线"].objects.link(wobj)
    TERRAIN_STATS.update({"land_vertices_top": len(verts), "land_triangles": len(faces), "cliff_vertices": len(bverts),
                          "cliff_quads": len(bfaces), "cliff_triangles": 2 * len(bfaces), "boundary_vertices": len(boundary_flag),
                          "boundary_directed_edges": len(boundary_edges)})
    print("TERRAIN", json.dumps(TERRAIN_STATS))
    return obj, wobj


TERRAIN_OBJ, CLIFF_OBJ = build_terrain()


# ---------------------------------------------------------------------------
# 可复用的建筑构件：双坡屋顶、带窗框和石基座的房屋。
# ---------------------------------------------------------------------------


def add_gable_roof(mb, base_z, width, depth, rise, roof_mat, gable_mat, overhang=1.0, tile=None):
    we = width / 2.0 + overhang
    de = depth / 2.0 + overhang
    ze = base_z - 0.15
    zr = base_z + rise
    A, B = Vector((-we, -de, ze)), Vector((we, -de, ze))
    C, D = Vector((we, 0, zr)), Vector((-we, 0, zr))
    E, F = Vector((we, de, ze)), Vector((-we, de, ze))
    tile = float(tile or TILE.get(roof_mat, 7.0))
    slope = math.sqrt(de * de + rise * rise)
    # 前后两坡各自带屋檐，屋面纹理沿屋脊与坡向平铺。
    mb.raw([A, B, C, D], [(0, 1, 2, 3)], roof_mat,
           uvs=[[(0, 0), (2 * we / tile, 0), (2 * we / tile, slope / tile), (0, slope / tile)]], smooth=False, count_key="gable_roof")
    mb.raw([E, F, D, C], [(0, 1, 2, 3)], roof_mat,
           uvs=[[(0, 0), (2 * we / tile, 0), (2 * we / tile, slope / tile), (0, slope / tile)]], smooth=False, count_key="gable_roof")
    # 山墙三角面，法线朝外，用墙体材料。
    mb.raw([B, E, C], [(0, 1, 2)], gable_mat, smooth=False, count_key="gable_end")
    mb.raw([A, D, F], [(0, 1, 2)], gable_mat, smooth=False, count_key="gable_end")
    # 屋脊压条，从正面看有一条真实凸起。
    mb.box((0, 0, zr + 0.15), (2 * we + 0.2, 1.0, 0.55), roof_mat, tile=tile, count_key="roof_ridge")


def house_ground_range(gx, gz, rz, width, depth, extra=0.0):
    """返回朝向 rz 的矩形占地四角的地表高度最小/最大值（游戏坐标）。"""
    R = Matrix.Rotation(rz, 4, "Z")
    hs = []
    for lx in (-width / 2 - extra, width / 2 + extra):
        for ly in (-depth / 2 - extra, depth / 2 + extra):
            dv = R @ Vector((lx, ly, 0))
            hs.append(ground(gx + dv.x, gz - dv.y))
    return min(hs), max(hs)


def add_house(mb, gx, gz, rz, width, depth, floors, wall_mat, roof_mat, rng, *,
              floor_h=4.3, roof_rise=None, style="town", trim_mat="MAT_RailWhite", ground_y=None):
    """在局部坐标建一栋带石基、窗框、门、檐口、烟囱与山墙的房屋，并入 mb。"""
    gy_center = ground(gx, gz) if ground_y is None else ground_y
    mn, mx = house_ground_range(gx, gz, rz, width, depth, 0.8)
    floor_z = mx - gy_center + 0.55
    base_bottom = min(mn, gy_center) - gy_center - 2.5
    T = xf_trs((gx, -gz, gy_center), rz)
    h = floors * floor_h
    rise = roof_rise if roof_rise is not None else max(2.8, min(width, depth) * 0.23)
    with mb.transform(T):
        # 石砌基座扎到四角最低地表以下，不悬空。
        fh = floor_z - base_bottom
        mb.box((0, 0, base_bottom + fh / 2), (width + 1.0, depth + 1.0, fh), "MAT_Stone", tile=7.0, count_key="house_foundation")
        mb.box((0, 0, floor_z + h / 2), (width, depth, h), wall_mat, tile=TILE.get(wall_mat, 5.0), count_key="house_wall")
        # 勒脚与檐口线脚。
        mb.box((0, 0, floor_z + 0.45), (width + 0.5, depth + 0.5, 0.9), "MAT_Stone", tile=6.0, count_key="house_plinth")
        mb.box((0, 0, floor_z + h - 0.3), (width + 0.55, depth + 0.55, 0.65), trim_mat, tile=5.0, count_key="house_cornice")
        add_gable_roof(mb, floor_z + h, width, depth, rise, roof_mat, wall_mat, overhang=1.1)
        # 窗框与玻璃为真实凸出的几何。
        yfront = -depth / 2.0
        cols = max(2, int(round(width / 6.8)))
        for f in range(floors):
            zc = floor_z + (f + 0.57) * floor_h
            for k in range(cols):
                wx = (k - (cols - 1) / 2.0) * (width / (cols + 0.55))
                ww = 2.35 if style == "town" else 1.8
                wh = 2.95 if style == "town" else 2.25
                if f == 0 and k == cols // 2:
                    continue
                mb.box((wx, yfront - 0.10, zc), (ww + 0.58, 0.22, wh + 0.58), trim_mat, tile=5.0, count_key="window_frame")
                mb.box((wx, yfront - 0.24, zc), (ww, 0.16, wh), "MAT_GlassDark", count_key="window_glass")
                # 中梃，近景不糊成单块黑板。
                mb.box((wx, yfront - 0.34, zc), (0.17, 0.12, wh), trim_mat, count_key="window_mullion")
                mb.box((wx, yfront - 0.34, zc + 0.1), (ww, 0.12, 0.16), trim_mat, count_key="window_mullion")
            if floors >= 2:
                for side in (-1, 1):
                    for k in range(2):
                        wy = (k - 0.5) * depth * 0.46
                        xx = side * (width / 2.0 + 0.10)
                        mb.box((xx, wy, zc), (0.22, 2.55, 2.9), trim_mat, tile=5.0, count_key="window_frame")
                        mb.box((side * (width / 2.0 + 0.24), wy, zc), (0.16, 1.95, 2.3), "MAT_GlassDark", count_key="window_glass")
        # 正门、上部雨棚或店招。
        door_z = floor_z + 1.95
        mb.box((0, yfront - 0.19, door_z), (3.5, 0.35, 3.9), trim_mat, tile=4.0, count_key="door_frame")
        mb.box((0, yfront - 0.41, door_z - 0.1), (2.5, 0.22, 3.45), "MAT_Wood", tile=4.0, count_key="door")
        mb.box((2.35, yfront - 0.17, floor_z + 1.6), (2.0, 0.18, 2.95), "MAT_GlassDark", count_key="window_glass")
        if style == "town" and rng.random() < 0.72:
            aw = rng.choice(["MAT_AwningTeal", "MAT_AwningRed", "MAT_RoofSlate"])
            mb.box((0, yfront - 0.95, floor_z + floor_h * 0.88), (width * 0.68, 2.05, 0.32), aw, rz=0.0, count_key="awning")
            mb.box((0, yfront - 0.38, floor_z + floor_h * 0.91), (width * 0.60, 0.4, 0.8), "MAT_Wood", count_key="shop_sign_band")
        # 部分楼层带阳台与栏杆。
        if style == "town" and floors >= 2 and rng.random() < 0.42:
            bz = floor_z + floor_h * (1.0) + 0.4
            mb.box((0, yfront - 0.85, bz), (width * 0.54, 1.8, 0.36), trim_mat, tile=4.0, count_key="balcony_slab")
            mb.box((0, yfront - 1.72, bz + 1.15), (width * 0.54, 0.18, 0.18), "MAT_Steel", tile=4.0, count_key="balcony_rail")
            for bx in (-width * 0.265, -width * 0.14, 0, width * 0.14, width * 0.265):
                mb.box((bx, yfront - 1.72, bz + 0.64), (0.16, 0.16, 1.1), "MAT_Steel", tile=4.0, count_key="balcony_post")
        # 烟囱放在屋脊背侧，不挡正立面视线。
        if rng.random() < 0.78:
            cx = rng.choice([-width * 0.27, width * 0.27, width * 0.12, -width * 0.12])
            cy = depth * 0.18
            ctop = floor_z + h + rise + 1.7
            cbot = floor_z + h + 0.2
            mb.box((cx, cy, cbot + (ctop - cbot) / 2), (2.15, 2.0, ctop - cbot), wall_mat, tile=5.0, count_key="chimney")
            mb.box((cx, cy, ctop + 0.2), (2.6, 2.45, 0.45), "MAT_Stone", tile=4.0, count_key="chimney_cap")
            mb.box((cx, cy, ctop + 0.55), (1.45, 1.3, 0.6), "MAT_RubberDark", count_key="chimney_flue")
    return {"floorY": mx + 0.55, "topY": mx + 0.55 + h + rise}


# ---------------------------------------------------------------------------
# A 阵营：月弧航空基地。所有局部构件先沿跑道切线转正。
# ---------------------------------------------------------------------------

BASE_RZ = math.atan2(-bc.AIRBASE_TANGENT[1], bc.AIRBASE_TANGENT[0])  # 局部 X 对准跑道切线
BASE_T = xf_trs((bc.AIRBASE_CENTER[0], -bc.AIRBASE_CENTER[1], PAD_BY_ID["pad_airbase"]["surfaceY"]), BASE_RZ)
BASE_REPORT = {}


def build_airbase_pavement():
    mb = MeshBuilder("GEO_Airbase_Pavement")
    L, W = bc.RUNWAY_LENGTH, bc.RUNWAY_WIDTH
    with mb.transform(BASE_T):
        mb.box((0, 0, 0.25), (L, W, 0.50), "MAT_Asphalt", tile=18.0, count_key="runway")
        for s in (-1, 1):
            mb.box((0, s * (W / 2 + 4.5), 0.16), (L + 60, 9.0, 0.32), "MAT_ConcreteLight", tile=12.0, count_key="runway_shoulder")
        # 两处加宽的调头坪，端部轮廓更像真实军用机场。
        for s in (-1, 1):
            mb.box((s * (L / 2 - 62), 0, 0.2), (54, W + 52, 0.40), "MAT_Asphalt", tile=18.0, count_key="runway_turnpad")
        # 大机坪、连接滑行道与四条机堡前坪。
        mb.box((-100, -185, 0.29), (1020, 222, 0.58), "MAT_ConcreteLight", tile=14.0, count_key="apron")
        mb.box((0, -69, 0.30), (58, 44, 0.60), "MAT_Asphalt", tile=14.0, count_key="taxiway")
        for hx in (-420, -210, 0, 210):
            mb.box((hx, -335, 0.30), (48, 110, 0.60), "MAT_ConcreteLight", tile=12.0, count_key="hangar_taxi_spur")
        # 塔台、油料区的小型混凝土场坪。
        mb.box((335, -365, 0.28), (112, 102, 0.56), "MAT_ConcreteLight", tile=12.0, count_key="tower_pad")
        for tx in (515, 568, 621):
            mb.cyl_z(tx, 105, 0.0, 0.65, 27.5, 27.5, "MAT_Concrete", sides=22, count_key="tank_pad")
        mb.box((500, 50, 0.24), (225, 170, 0.48), "MAT_Concrete", tile=12.0, count_key="fuel_area_slab")
        mb.box((535, -120, 0.24), (230, 130, 0.48), "MAT_ConcreteLight", tile=12.0, count_key="support_pad")
        # 草坪隔离带灯沟两条细灰石带，增加机场尺度参照。
        for s in (-1, 1):
            mb.box((0, s * 222, 0.08), (L * 0.68, 5.0, 0.24), "MAT_Concrete", tile=8.0, count_key="drainage_strip")
    obj = mb.finish(COL["10_机场基地"])
    BASE_REPORT["pavement_counts"] = mb.counts
    return obj


def build_airbase_markings():
    mb = MeshBuilder("GEO_Airbase_Markings")
    L, W = bc.RUNWAY_LENGTH, bc.RUNWAY_WIDTH
    with mb.transform(BASE_T):
        z = 0.58
        # 中线虚线
        x = -L / 2 + 120
        while x < L / 2 - 120:
            mb.box((x, 0, z), (30, 3.4, 0.12), "MAT_MarkingWhite", count_key="centerline_dash")
            x += 66.0
        # 边线
        for s in (-1, 1):
            mb.box((0, s * (W / 2 - 4.2), z), (L - 100, 2.0, 0.1), "MAT_MarkingWhite", count_key="edge_line")
        # 两端入口斑马条
        for s in (-1, 1):
            ex = s * (L / 2 - 48)
            for k in range(8):
                yy = (k - 3.5) * 14.3
                mb.box((ex, yy, z), (52, 7.2, 0.12), "MAT_MarkingWhite", count_key="threshold_bar")
            # 瞄准点双块
            for sy in (-1, 1):
                mb.box((s * (L / 2 - 390), sy * 27, z), (92, 15, 0.12), "MAT_MarkingWhite", count_key="aiming_point")
            # 触地带
            for dd in (530, 665, 800):
                if dd > L / 2 - 110:
                    continue
                for sy in (-1, 1):
                    for dy in (13, 28):
                        mb.box((s * (L / 2 - dd), sy * dy, z), (34, 5.0, 0.10), "MAT_MarkingWhite", count_key="touchdown_mark")
        # 滑行道黄色引导线和机坪停机位线。
        mb.box((0, -115, z), (4.0, 120, 0.1), "MAT_MarkingYellow", count_key="taxi_line")
        mb.box((-100, -185, z), (930, 3.2, 0.1), "MAT_MarkingYellow", count_key="apron_guide")
        for hx in (-420, -210, 0, 210):
            mb.box((hx, -330, z), (3.6, 125, 0.1), "MAT_MarkingYellow", count_key="hangar_lead_line")
        # 机坪停机位白色 T 形标记。
        for px in (-500, -365, -115, 20, 165, 275):
            mb.box((px, -245, z), (4, 24, 0.1), "MAT_MarkingWhite", count_key="apron_stand")
            mb.box((px, -233, z), (24, 3.0, 0.1), "MAT_MarkingWhite", count_key="apron_stand")
        # 大号 18 / 36 跑道号，用七段式方笔划（从进近方向阅读）。
        def seg7(cx, signage, chars):
            # 每个字符由七个矩形组成，s 决定观察方向；沿 x 镜像不改变数字含义，只影响顺序。
            width, height, thick, gap = 13.0, 32.0, 4.3, 4.0
            segs = {"1": ["ur", "lr"], "3": ["ur", "lr", "mr", "tr", "br"], "6": ["ur", "lr", "mr", "tr", "br", "ll"], "8": ["ur", "lr", "mr", "tr", "br", "ll"]}
            for ci, ch in enumerate(chars):
                if signage < 0:
                    ci = len(chars) - 1 - ci
                ox = cx + (ci - (len(chars) - 1) / 2.0) * (width + gap)
                for sgm in segs[ch]:
                    if sgm == "ur":
                        mb.box((ox + (width - thick) / 2, -height / 2 + thick / 2, z), (thick, width, 0.12), "MAT_MarkingWhite")
                    elif sgm == "lr":
                        mb.box((ox + (width - thick) / 2, height / 2 - thick / 2, z), (thick, width, 0.12), "MAT_MarkingWhite")
                    elif sgm == "ll":
                        mb.box((ox - (width - thick) / 2, height / 2 - thick / 2, z), (thick, width, 0.12), "MAT_MarkingWhite")
                    elif sgm == "mr":
                        mb.box((ox, 0, z), (thick, width, 0.12), "MAT_MarkingWhite")
                    elif sgm == "tr":
                        mb.box((ox, -height / 2 + thick / 2, z), (width, thick, 0.12), "MAT_MarkingWhite")
                    elif sgm == "br":
                        mb.box((ox, height / 2 - thick / 2, z), (width, thick, 0.12), "MAT_MarkingWhite")
        # 用 18 和 36 的七段编码。底部两横对称，3/6/8 仍可辨；36 中 3、6 组合成独立标识。
        seg7(-L / 2 + 145, 1, "18")
        seg7(L / 2 - 145, -1, "36")
    obj = mb.finish(COL["10_机场基地"])
    BASE_REPORT["marking_counts"] = mb.counts
    return obj


def add_barrel_hangar(mb, cx, cy, width, depth, wall_h, arch_h, roof_mat="MAT_MetalWhite", wall_mat="MAT_ConcreteLight"):
    """拱顶机堡：下墙、半椭圆薄壳、端部山墙、深色滑升门、门框与加劲肋。"""
    D = depth
    W = width
    yf, yb = cy - D / 2.0, cy + D / 2.0
    # 下部墙体围合，前墙只保留门洞两侧。
    mb.box((cx, cy, wall_h / 2), (W, D, wall_h), wall_mat, tile=11.0, count_key="hangar_wall")
    # 大门的深色金属帘板凸出前立面。
    mb.box((cx, yf - 0.55, wall_h * 0.53), (W * 0.67, 1.1, wall_h * 0.86), "MAT_Navy", tile=8.0, count_key="hangar_door")
    # 门框与薄壳肋条用钢构件，颜色有层次。
    for sx in (-1, 1):
        mb.box((cx + sx * W * 0.35, yf - 1.05, wall_h * 0.52), (3.0, 2.2, wall_h * 1.0), "MAT_Steel", tile=6.0, count_key="hangar_door_jamb")
    mb.box((cx, yf - 1.05, wall_h * 0.965), (W * 0.74, 2.2, 2.6), "MAT_Steel", tile=6.0, count_key="hangar_door_header")
    for k in range(1, 8):
        mb.box((cx, yf - 1.22, wall_h * 0.14 + k * wall_h * 0.099), (W * 0.66, 0.35, 0.55), "MAT_Steel", tile=6.0, count_key="hangar_door_slat")
    # 半椭圆拱顶，径向朝外。
    nseg = 16
    rings = []
    for k in range(nseg + 1):
        th = math.pi * k / nseg
        x = cx + (W / 2.0) * math.cos(th)
        z = wall_h + arch_h * math.sin(th)
        rings.append((x, z))
    verts = []
    for yy in (yf, yb):
        for x, z in rings:
            verts.append((x, yy, z))
    faces, uvs = [], []
    tile = 10.0
    slopeacc = [0.0]
    for k in range(nseg):
        xa, za = rings[k]
        xb, zb = rings[k + 1]
        ds = math.hypot(xb - xa, zb - za)
        slopeacc.append(slopeacc[-1] + ds)
    for k in range(nseg):
        a, b = k, k + 1
        c, d = (nseg + 1) + k + 1, (nseg + 1) + k
        faces.append((a, nseg + 1 + k, c, b))
        u0, u1 = slopeacc[k] / tile, slopeacc[k + 1] / tile
        uvs.append([(u0, 0), (u0, D / tile), (u1, D / tile), (u1, 0)])
    mb.raw(verts, faces, roof_mat, uvs, smooth=True, count_key="hangar_arch_roof")
    # 前后弧形山墙封板，略退进壳内。扇形三角，法线朝外。
    for side, yy, rev in (("front", yf + 0.08, False), ("back", yb - 0.08, True)):
        cv = [(cx, yy, wall_h)]
        cuv = [(0.0, 0.0)]
        for k in range(nseg + 1):
            x, z = rings[k]
            cv.append((x, yy, z))
            cuv.append(((x - cx) / tile, (z - wall_h) / tile))
        cf, cu = [], []
        for k in range(nseg):
            tri = (0, k + 1, k + 2) if rev else (0, k + 2, k + 1)
            cf.append(tri)
            cu.append([cuv[i] for i in tri])
        mb.raw(cv, cf, wall_mat, cu, smooth=False, count_key="hangar_gable")
    # 外壳四道钢拱肋，凸于屋面 0.45m，强调拱形轮廓。
    for yy in (yf + 2.0, cy - D * 0.22, cy + D * 0.22, yb - 2.0):
        for k in range(0, nseg, 1):
            x0, z0 = rings[k]
            x1, z1 = rings[k + 1]
            mb.cyl((cx + (x0 - cx) * 1.008, yy, z0 + 0.2), (cx + (x1 - cx) * 1.008, yy, z1 + 0.2), 0.55, 0.55, "MAT_Steel", sides=5, caps=False, smooth=True, tile=6.0, count_key="hangar_arch_rib")
    # 侧墙混凝土立柱。
    for ux in (-W * 0.36, -W * 0.12, W * 0.12, W * 0.36):
        for sx in (-1, 1):
            xx = cx + sx * (W / 2 + 0.35)
            mb.box((xx, cy, wall_h * 0.5), (1.8, 3.4, wall_h), "MAT_Stone", tile=5.0, count_key="hangar_pilaster")


def build_airbase_hangars():
    mb = MeshBuilder("GEO_Airbase_Hangars")
    with mb.transform(BASE_T):
        for idx, hx in enumerate((-420, -210, 0, 210), 1):
            add_barrel_hangar(mb, hx, -350, 168, 84, 30, 43)
    obj = mb.finish(COL["10_机场基地"])
    BASE_REPORT["hangar_counts"] = mb.counts
    return obj


def build_airbase_tower():
    mb = MeshBuilder("GEO_Airbase_ControlTower")
    cx, cy = 335.0, -368.0
    with mb.transform(BASE_T):
        # 塔台基座、斜收分段与悬挑观测廊。
        mb.box((cx, cy, 9.2), (58, 48, 19.0), "MAT_Concrete", tile=10.0, count_key="tower_base")
        mb.box((cx, cy - 24.2, 7.0), (20, 1.8, 12.0), "MAT_Navy", tile=8.0, count_key="tower_entrance")
        mb.box((cx, cy - 25.2, 13.6), (26, 1.8, 1.3), "MAT_Steel", tile=6.0, count_key="tower_canopy")
        mb.cyl((cx, cy, 19.0), (cx, cy, 80.0), 14.8, 9.6, "MAT_ConcreteLight", sides=12, count_key="tower_shaft")
        for k in range(6):
            zz = 30 + k * 7.0
            # 外侧检修环带与细窗，像真实塔台的层间构造。
            rr = 14.8 + (9.6 - 14.8) * ((zz - 19) / 61.0)
            mb.cyl_z(cx, cy, zz, zz + 0.55, rr + 0.22, rr + 0.22, "MAT_ConcreteLight", sides=12, caps=False, count_key="tower_band")
        for k in range(4):
            zz = 38.0 + k * 10.5
            rr = 14.3 + (9.6 - 14.8) * ((zz - 19) / 61.0) - 0.05
            for aa in (-2.4, -1.9, -1.25, -0.7, 0.45, 1.25):
                wx = cx + rr * math.cos(aa)
                wy = cy + rr * math.sin(aa)
                mb.cyl((wx, wy, zz - 1.7), (wx, wy, zz + 1.7), 0.7, 0.7, "MAT_GlassDark", sides=6, count_key="tower_slit")
        zgal = 80.0
        mb.cyl_z(cx, cy, zgal, zgal + 3.4, 17.0, 17.0, "MAT_Steel", sides=16, count_key="tower_gallery_floor")
        mb.cyl_z(cx, cy, zgal + 3.4, zgal + 18.0, 12.6, 13.8, "MAT_GlassDark", sides=16, caps=False, count_key="tower_glass_cab")
        for k in range(16):
            aa = 2.0 * math.pi * k / 16.0
            x0, y0 = cx + 13.4 * math.cos(aa), cy + 13.4 * math.sin(aa)
            x1, y1 = cx + 14.5 * math.cos(aa), cy + 14.5 * math.sin(aa)
            mb.cyl((x0, y0, zgal + 3.4), (x1, y1, zgal + 18.0), 0.42, 0.42, "MAT_Steel", sides=5, count_key="tower_mullion")
        mb.cyl_z(cx, cy, zgal + 18.0, zgal + 21.2, 16.3, 16.3, "MAT_Steel", sides=16, count_key="tower_roof_rim")
        mb.cyl_z(cx, cy, zgal + 21.2, zgal + 23.0, 16.7, 2.0, "MAT_Navy", sides=16, count_key="tower_roof_cone")
        # 屋顶旋转监视雷达与天线阵列。
        mb.cyl_z(cx, cy, zgal + 23.0, zgal + 29.0, 1.2, 1.0, "MAT_Steel", sides=8, count_key="tower_radar_mast")
        mb.box((cx, cy, zgal + 27.0), (20.5, 2.8, 3.8), "MAT_MetalWhite", rz=0.42, tile=6.0, count_key="tower_surveillance_radar")
        mb.box((cx, cy, zgal + 29.1), (10.0, 1.3, 0.6), "MAT_Steel", rz=0.42, count_key="tower_radar_lip")
        mb.cyl_z(cx, cy, zgal + 23.2, zgal + 43.0, 0.55, 0.22, "MAT_Steel", sides=6, count_key="tower_whip")
        for hh in (31, 36, 41):
            mb.box((cx, cy, zgal + hh * 0.9), (2.8 + (hh - 31) * 0.16, 0.24, 0.24), "MAT_Steel", count_key="tower_whip_cross")
        mb.sphere((cx, cy, zgal + 23.7), 2.05, "MAT_BeaconRed", segs=10, rings=6, count_key="tower_beacon")
        # 小碟形通信天线。
        for aa in (0.4, 2.4, 4.25):
            px, py = cx + 10.5 * math.cos(aa), cy + 10.5 * math.sin(aa)
            mb.cyl((px, py, zgal + 22.0), (px * 1.0 + math.cos(aa) * 3.2, py + math.sin(aa) * 3.2, zgal + 29.0), 3.2, 3.2, "MAT_MetalWhite", sides=12, count_key="tower_dish")
    obj = mb.finish(COL["10_机场基地"])
    BASE_REPORT["tower_counts"] = mb.counts
    BASE_REPORT["controlTower"] = {"x": (BASE_T @ Vector((cx, cy, 0))).x, "z": -(BASE_T @ Vector((cx, cy, 0))).y,
                                    "baseY": PAD_BY_ID["pad_airbase"]["surfaceY"], "topY": PAD_BY_ID["pad_airbase"]["surfaceY"] + 127.0}
    return obj


def add_flat_block(mb, cx, cy, width, depth, height, wall_mat, roof_mat, trim_mat="MAT_Steel", floors=1, tile_wall=10.0, count_key="flat_block"):
    """现代平屋顶保障楼：石基、墙身、挑檐、窗带、屋顶设备。"""
    mb.box((cx, cy, -1.2), (width + 1.8, depth + 1.8, 3.2), "MAT_Concrete", tile=9.0, count_key=count_key + "_foundation")
    mb.box((cx, cy, height / 2.0), (width, depth, height), wall_mat, tile=tile_wall, count_key=count_key)
    mb.box((cx, cy, height + 0.45), (width + 2.6, depth + 2.6, 1.3), roof_mat, tile=10.0, count_key=count_key + "_roof_slab")
    mb.box((cx, cy, height - 0.3), (width + 0.55, depth + 0.55, 0.9), trim_mat, tile=5.0, count_key=count_key + "_cornice")
    for f in range(floors):
        zc = (f + 0.58) * height / floors
        cols = max(3, int(width / 14.0))
        for k in range(cols):
            wx = cx + (k - (cols - 1) / 2.0) * (width * 0.82 / cols)
            ww = width * 0.82 / cols * 0.68
            mb.box((wx, cy - depth / 2.0 - 0.22, zc), (ww, 0.42, height / floors * 0.42), "MAT_GlassDark", count_key=count_key + "_ribbon_window")
        for sx in (-1, 1):
            mb.box((cx + sx * (width / 2.0 + 0.22), cy, zc), (0.42, depth * 0.27, height / floors * 0.4), "MAT_GlassDark", count_key=count_key + "_side_window")
    # 入口雨棚和台阶。
    mb.box((cx, cy - depth / 2.0 - 1.6, 4.2), (width * 0.26, 3.9, 0.55), trim_mat, tile=6.0, count_key=count_key + "_canopy")
    mb.box((cx, cy - depth / 2.0 - 2.0, 0.3), (width * 0.28 + 4, 5.0, 0.6), "MAT_Concrete", tile=6.0, count_key=count_key + "_steps")
    # 屋顶通风/空调设备，让平顶不是一块光板。
    for j in range(3):
        bx = cx + (j - 1) * width * 0.26
        mb.box((bx, cy + depth * 0.14, height + 2.4), (width * 0.12, depth * 0.28, 2.7), "MAT_Steel", tile=5.0, count_key=count_key + "_rooftop_unit")


def build_airbase_support():
    mb = MeshBuilder("GEO_Airbase_SupportFacilities")
    with mb.transform(BASE_T):
        # 指挥/飞行准备楼、宿舍与器材库。
        add_flat_block(mb, 520, -112, 148, 58, 24, "MAT_ConcreteLight", "MAT_Concrete", "MAT_Steel", floors=3, count_key="base_ops_building")
        add_flat_block(mb, -574, 186, 148, 54, 17, "MAT_PlasterCream", "MAT_RoofTerracotta", "MAT_Stone", floors=2, tile_wall=6.0, count_key="base_barracks")
        add_flat_block(mb, -398, 192, 132, 50, 15, "MAT_PlasterMint", "MAT_RoofSlate", "MAT_Steel", floors=2, tile_wall=6.0, count_key="base_equipment_store")
        add_flat_block(mb, 495, 188, 162, 70, 20, "MAT_Concrete", "MAT_Concrete", "MAT_Steel", floors=2, count_key="base_fire_station")
        # 三个燃料储罐、环形梯带与输油总管。
        for k, tx in enumerate((505, 559, 613)):
            mb.cyl_z(tx, 105, 0.5, 42.0, 23.5, 23.5, "MAT_MetalWhite", sides=28, caps=False, count_key="fuel_tank_shell")
            mb.sphere((tx, 105, 41.8), (23.5, 23.5, 9.2), "MAT_MetalWhite", segs=24, rings=7, tile=8.0, count_key="fuel_tank_dome")
            for zz in (5.0, 21.0, 37.0):
                mb.cyl_z(tx, 105, zz, zz + 1.25, 24.1, 24.1, "MAT_Steel", sides=24, caps=False, count_key="fuel_tank_band")
            mb.box((tx - 17.0, 85.5, 21.0), (1.6, 1.8, 39.0), "MAT_Steel", tile=4.0, count_key="fuel_tank_ladder")
            mb.cyl_z(tx, 105, 48.5, 50.0, 2.8, 2.8, "MAT_Steel", sides=10, count_key="fuel_tank_vent")
        mb.cyl((505, 105, 8.5), (613, 105, 8.5), 1.35, 1.35, "MAT_Steel", sides=10, count_key="fuel_header")
        mb.cyl((559, 105, 8.5), (546, 55.5, 8.5), 1.2, 1.2, "MAT_Steel", sides=10, count_key="fuel_header")
        # 外围警戒围栏：低矮石基与钢栅栏柱合并，不单独成百对象。
        for k in range(28):
            xx = -700 + k * 50
            for yy in (-610, 280):
                mb.box((xx, yy, 1.35), (1.2, 1.2, 2.7), "MAT_Steel", count_key="airbase_fence_post")
        # 风向袋杆与高杆灯。
        for lx, ly in [(-310, -95), (150, -300), (280, 80), (-530, 100), (680, -220)]:
            mb.cyl_z(lx, ly, 0.0, 30.0, 0.62, 0.32, "MAT_Steel", sides=8, count_key="airbase_light_pole")
            mb.box((lx, ly, 30.4), (5.6, 1.8, 0.8), "MAT_MetalWhite", rz=0.35, count_key="airbase_floodlight")
            mb.box((lx, ly, 28.9), (3.2, 0.8, 0.8), "MAT_LampWarm", count_key="airbase_light_lens")
        # 风向袋：短锥袋悬在细杆侧。
        mb.cyl_z(-650, -80, 0.0, 17.0, 0.28, 0.18, "MAT_Steel", sides=6, count_key="windsock_pole")
        mb.cyl((-650, -80, 16.0), (-639, -78, 15.4), 1.5, 0.55, "MAT_PaintOrange", sides=10, caps=False, count_key="windsock")
    obj = mb.finish(COL["10_机场基地"])
    BASE_REPORT["support_counts"] = mb.counts
    return obj


for _fn in (build_airbase_pavement, build_airbase_markings, build_airbase_hangars, build_airbase_tower, build_airbase_support):
    _fn()


# ---------------------------------------------------------------------------
# 月港镇、道路与聚落。
# ---------------------------------------------------------------------------

TOWN_REPORT = {}
RNG = random.Random(20261217)


def polar_town(theta_u, s, offset_fraction=0.0):
    """沿主岛横断面的弧坐标 → 游戏 x,z。theta_u 用 [2.6, π+0.32] 展开。"""
    theta = theta_u if theta_u <= math.pi else theta_u - 2 * math.pi
    # 调用标量场求该角度的 Rmid、T。
    th_arr = np.array([theta], dtype=np.float64)
    _, _, _, _, thick, rmid, _ = bc.base_land_fields(bc.BAY_CX + np.array([0.0]), bc.BAY_CZ + np.array([0.0]))
    # base_land_fields 在输入 (0,0) 处不用于角度；直接复制其标量公式保持一致。
    rmid_v = (bc.R_MID + 260.0 * math.sin(3 * theta + 0.55) + 150.0 * math.sin(6 * theta - 0.70) + 72.0 * math.sin(11 * theta + 1.10))
    phi = abs(theta)
    at = min(1.0, max(0.0, (phi - bc.GAP_HALF_ANGLE) / bc.T_RAMP))
    st = at * at * (3 - 2 * at)
    thick_v = bc.T_MIN + (bc.T_MAX - bc.T_MIN) * st
    rr = rmid_v - thick_v / 2.0 + s * thick_v
    return (bc.BAY_CX + rr * math.cos(theta), bc.BAY_CZ + rr * math.sin(theta))


def add_ribbon(mb, pts_game, width, mat="MAT_Asphalt", tile=12.0, lift=0.42, count_key="road_ribbon"):
    """将贴地道路带构造为四边形条带；两侧分别取真实地面高程。"""
    n = len(pts_game)
    verts, faces, uvs = [], [], []
    dist = 0.0
    prev = None
    for i, (gx, gz) in enumerate(pts_game):
        gx0, gz0 = pts_game[max(0, i - 1)]
        gx1, gz1 = pts_game[min(n - 1, i + 1)]
        tx, tz = gx1 - gx0, gz1 - gz0
        ln = math.hypot(tx, tz) or 1.0
        tx, tz = tx / ln, tz / ln
        nx, nz = -tz, tx
        lx, lz = gx + nx * width / 2.0, gz + nz * width / 2.0
        rx, rz = gx - nx * width / 2.0, gz - nz * width / 2.0
        ly = max(ground(lx, lz), bc.SEA_LEVEL + 1.0) + lift
        ry = max(ground(rx, rz), bc.SEA_LEVEL + 1.0) + lift
        cy = max(ground(gx, gz), bc.SEA_LEVEL + 1.0) + lift
        if prev is not None:
            dist += math.hypot(gx - prev[0], gz - prev[1])
        prev = (gx, gz)
        # 三列顶点，中间略拱，减少大三角形骑在起伏上的穿地。
        verts.extend([(lx, -lz, ly), (gx, -gz, cy + 0.09), (rx, -rz, ry)])
    for i in range(n - 1):
        a = i * 3
        b = (i + 1) * 3
        for k in range(2):
            v0, v1 = a + k, a + k + 1
            v2, v3 = b + k + 1, b + k
            faces.append((v0, v1, v2, v3))
            u0 = (i / (n - 1)) * (dist / tile)
            u1 = ((i + 1) / (n - 1)) * (dist / tile)
            vv0, vv1 = width * k / 2.0 / tile, width * (k + 1) / 2.0 / tile
            uvs.append([(u0, vv0), (u0, vv1), (u1, vv1), (u1, vv0)])
    mb.raw(verts, faces, mat, uvs, smooth=False, count_key=count_key)


def near_quay(gx, gz, margin=0.0):
    return (-5370.0 - margin < gx < -4260.0 + margin) and (-500.0 - margin < gz < 1570.0 + margin)


CONNECTOR_ANGLES = (2.665, 2.800, 3.115, 3.235, 3.395)
ROAD_S = (0.057, 0.084, 0.112, 0.143)


def build_town_roads():
    mb = MeshBuilder("GEO_Town_Roads")
    for idx, s in enumerate(ROAD_S):
        pts = []
        n = 170
        for i in range(n + 1):
            th = 2.585 + (3.462 - 2.585) * i / n
            wob = 0.0015 * math.sin(i * 0.24 + idx)
            pts.append(polar_town(th, s + wob))
        # 弯路在两端稍微收窄，路面颜色比城墙更深。
        add_ribbon(mb, pts, 11.5 - idx * 0.45, "MAT_Asphalt", tile=11.0, lift=0.55 + idx * 0.02, count_key="town_contour_road")
    # 径向连接路，把四层沿湾街道串成可步行的连续路网。
    for th in CONNECTOR_ANGLES:
        pts = []
        for i in range(95):
            s = 0.040 + (0.158 - 0.040) * i / 94.0
            th_i = th + 0.012 * math.sin((s - 0.04) * 36.0)
            pts.append(polar_town(th_i, s))
        add_ribbon(mb, pts, 9.5, "MAT_Asphalt", tile=10.0, lift=0.61, count_key="town_connector_road")
    # 通往市政广场的上山路和广场环路。
    hall = PAD_BY_ID["pad_townhall"]
    th_h = math.atan2(hall["x"] - bc.BAY_CX, hall["x"] - bc.BAY_CX)  # 占位，下面用完整坐标计算
    theta_h = math.atan2(hall["z"] - bc.BAY_CZ, hall["x"] - bc.BAY_CX)
    theta_u_h = theta_h if theta_h >= 0 else theta_h + 2 * math.pi
    pts = []
    for i in range(100):
        t = i / 99.0
        s = 0.140 + t * 0.168
        th = theta_u_h + 0.035 * math.sin(t * math.pi * 2.2) * (1 - t)
        gx, gz = polar_town(th, s)
        # 接近广场时向广场中心收束。
        gx = gx * (1 - t * t * 0.0 + 0.0) + (hall["x"] - gx) * t ** 4
        gz = gz + (hall["z"] - gz) * t ** 4
        pts.append((gx, gz))
    add_ribbon(mb, pts, 11.0, "MAT_Asphalt", tile=11.0, lift=0.68, count_key="town_hill_road")
    # 广场外环与城镇联系：平面高度取整平台面。
    ring = []
    for i in range(49):
        a = 2 * math.pi * i / 48.0
        ring.append((hall["x"] + 149.0 * math.cos(a), hall["z"] + 149.0 * math.sin(a)))
    add_ribbon(mb, ring, 11.5, "MAT_ConcreteLight", tile=10.0, lift=0.85, count_key="town_ring_road")
    obj = mb.finish(COL["20_月港镇"])
    TOWN_REPORT["road_counts"] = mb.counts
    TOWN_REPORT["road_s"] = list(ROAD_S)
    TOWN_REPORT["road_connectors_theta_u"] = list(CONNECTOR_ANGLES)
    TOWN_REPORT["hill_road_end"] = pts[-1]
    return obj


def build_town_houses():
    mb = MeshBuilder("GEO_Yuegang_Town_Buildings")
    hall = PAD_BY_ID["pad_townhall"]
    count = 0
    placed = []
    rows = [
        {"s": 0.0455, "spacing": 89.0, "style": "town", "floors": (3, 4), "range": (2.60, 3.455)},
        {"s": 0.0705, "spacing": 91.0, "style": "town", "floors": (3, 4), "range": (2.60, 3.455)},
        {"s": 0.0975, "spacing": 96.0, "style": "town", "floors": (2, 3), "range": (2.61, 3.45)},
        {"s": 0.1270, "spacing": 100.0, "style": "town", "floors": (2, 3), "range": (2.63, 3.44)},
    ]
    for ri, row in enumerate(rows):
        th = row["range"][0]
        while th < row["range"][1]:
            s = row["s"] + RNG.uniform(-0.0015, 0.0015)
            gx, gz = polar_town(th, s)
            # 滨水一期街道让位给集装箱码头：紧靠海岸一排留出较大的港区作业带。
            if ri == 0 and 2.77 < th < 3.44:
                th += row["spacing"] / 5450.0 * RNG.uniform(0.9, 1.22)
                continue
            # 留出径向道路、上山路、会馆广场和码头地块。
            road_clear = any(abs(th - ca) * 5550.0 < 37.0 for ca in CONNECTOR_ANGLES)
            hill_clear = abs(th - 2.894) * 5450.0 < 32.0 and s > 0.13
            if road_clear or hill_clear or near_quay(gx, gz, 37.0) or math.hypot(gx - hall["x"], gz - hall["z"]) < 232.0:
                th += row["spacing"] / 5450.0 * RNG.uniform(0.9, 1.24)
                continue
            # 在上层街留两处小广场和几段低密度空隙，避免兵营式排满。
            gap_gate = (ri == 3 and not (2.70 < th < 2.86 or 3.14 < th < 3.36))
            if gap_gate:
                th += row["spacing"] / 5450.0 * RNG.uniform(1.0, 1.3)
                continue
            width = RNG.uniform(29.0, 43.0)
            depth = RNG.uniform(19.0, 26.0)
            floors = RNG.randint(*row["floors"])
            theta_h = th if th <= math.pi else th - 2 * math.pi
            # 正立面朝湾心；稍带随机扭转让街道不是一条机械直线。
            fx, fz = -math.cos(theta_h), -math.sin(theta_h)
            twist = RNG.uniform(-0.08, 0.08)
            ca, sa = math.cos(twist), math.sin(twist)
            fx, fz = fx * ca - fz * sa, fx * sa + fz * ca
            rz = math.atan2(fx, fz)
            wall = RNG.choices(["MAT_PlasterCream", "MAT_PlasterPeach", "MAT_PlasterMint", "MAT_Stone"],
                               weights=[0.35, 0.26, 0.20, 0.19] if ri < 2 else [0.38, 0.25, 0.24, 0.13])[0]
            roof = "MAT_RoofTerracotta" if RNG.random() < (0.73 - ri * 0.06) else "MAT_RoofSlate"
            add_house(mb, gx, gz, rz, width, depth, floors, wall, roof, RNG, style="town",
                      roof_rise=RNG.uniform(4.3, 6.6), trim_mat="MAT_RailWhite" if wall != "MAT_Stone" else "MAT_ConcreteLight")
            placed.append({"kind": "townhouse", "x": round(gx, 2), "z": round(gz, 2), "theta_u": round(th, 4), "s": round(s, 4),
                           "width": round(width, 2), "depth": round(depth, 2), "floors": floors, "wall": wall, "roof": roof})
            count += 1
            th += row["spacing"] / 5450.0 * RNG.uniform(0.91, 1.23)
    obj = mb.finish(COL["20_月港镇"])
    TOWN_REPORT["houses"] = placed
    TOWN_REPORT["house_count"] = count
    TOWN_REPORT["house_counts"] = mb.counts
    return obj


TOWN_ROADS_OBJ = build_town_roads()
TOWN_HOUSES_OBJ = build_town_houses()


# ---------------------------------------------------------------------------
# 月港集装箱码头：高桩混凝土平台、仓库、堆场、岸桥与系泊设施。
# ---------------------------------------------------------------------------

QUAY_XMIN, QUAY_XMAX = -5350.0, -4320.0
QUAY_ZMIN, QUAY_ZMAX = -400.0, 1500.0
QUAY_TOP = 15.5
QUAY_BOTTOM = -22.0
HARBOR_REPORT = {"quay": {"x": [QUAY_XMIN, QUAY_XMAX], "z": [QUAY_ZMIN, QUAY_ZMAX], "topY": QUAY_TOP, "bottomY": QUAY_BOTTOM}}


def add_port_shed(mb, gx, gz, rz, width, depth, h, rise, wall, roof, rng, count_key="port_warehouse"):
    with mb.transform(xf_trs((gx, -gz, QUAY_TOP), rz)):
        mb.box((0, 0, 1.0), (width + 1.2, depth + 1.2, 2.0), "MAT_Stone", tile=7.0, count_key=count_key + "_plinth")
        mb.box((0, 0, 1.8 + h / 2), (width, depth, h), wall, tile=TILE.get(wall, 6.0), count_key=count_key + "_wall")
        mb.box((0, 0, 1.8 + h - 0.35), (width + 0.55, depth + 0.55, 0.75), "MAT_ConcreteLight", tile=5.0, count_key=count_key + "_band")
        add_gable_roof(mb, 1.8 + h, width, depth, rise, roof, wall, overhang=1.2)
        yfront = -depth / 2.0
        # 三个大尺度装卸门，深色门板、钢门楣、警示条。
        for k in (-1, 0, 1):
            dx = k * width * 0.30
            mb.box((dx, yfront - 0.3, 1.8 + h * 0.37), (width * 0.215, 0.5, h * 0.70), "MAT_Wood", tile=4.5, count_key=count_key + "_loading_door")
            mb.box((dx, yfront - 0.6, 1.8 + h * 0.72 + 0.8), (width * 0.24, 1.2, 1.35), "MAT_Steel", tile=4.0, count_key=count_key + "_lintel")
            for sx in (-1, 1):
                mb.box((dx + sx * width * 0.112, yfront - 0.6, 1.8 + h * 0.37), (1.1, 1.1, h * 0.72), "MAT_Steel", tile=4.0, count_key=count_key + "_jamb")
        # 高窗与背侧装卸口。
        for k in range(8):
            wx = (k - 3.5) * width * 0.112
            mb.box((wx, yfront - 0.12, 1.8 + h * 0.87), (width * 0.058, 0.24, 2.2), "MAT_GlassDark", count_key=count_key + "_clerestory")
        for k in (-1, 0, 1):
            mb.box((k * width * 0.3, depth / 2 + 0.25, 1.8 + h * 0.4), (width * 0.14, 0.4, h * 0.56), "MAT_Navy", tile=8.0, count_key=count_key + "_rear_shutter")
        # 屋面通风帽与落水管，增加天际线节奏。
        for k in (-1, 1):
            vx = k * width * 0.28
            mb.box((vx, 0, 1.8 + h + rise + 1.2), (6.5, 5.0, 3.2), "MAT_Steel", tile=4.0, count_key=count_key + "_ridge_vent")
            mb.box((vx, 0, 1.8 + h + rise + 3.0), (8.0, 6.0, 0.55), "MAT_Steel", tile=4.0, count_key=count_key + "_ridge_vent_cap")
        for sx in (-1, 1):
            for sy in (-1, 1):
                mb.box((sx * (width / 2 + 0.25), sy * (depth / 2 + 0.2), 1.8 + h / 2), (0.38, 0.38, h), "MAT_Steel", count_key=count_key + "_downpipe")


def build_quay():
    mb = MeshBuilder("GEO_Harbor_Quay")
    cx, cy = (QUAY_XMIN + QUAY_XMAX) / 2, -(QUAY_ZMIN + QUAY_ZMAX) / 2
    sx, sy = QUAY_XMAX - QUAY_XMIN, QUAY_ZMAX - QUAY_ZMIN
    mb.box((cx, cy, (QUAY_TOP + QUAY_BOTTOM) / 2), (sx, sy, QUAY_TOP - QUAY_BOTTOM), "MAT_Concrete", tile=16.0, count_key="quay_main_deck")
    # 顶面行车道铺装分区与路缘。
    mb.box((cx + 18, cy, QUAY_TOP + 0.14), (sx - 20, sy - 20, 0.30), "MAT_ConcreteLight", tile=11.0, count_key="quay_wearing_surface")
    mb.box((QUAY_XMAX - 4.5, cy, QUAY_TOP + 0.32), (5.5, sy - 6, 0.58), "MAT_Hazard", tile=4.0, count_key="quay_edge_hazard")
    mb.box((QUAY_XMIN + 8, cy, QUAY_TOP + 0.45), (7.0, sy - 30, 0.55), "MAT_Stone", tile=6.0, count_key="quay_kerb")
    # 东侧系泊护舷与系缆桩。
    for k in range(19):
        zz = QUAY_ZMIN + 50 + k * 99.0
        mb.box((QUAY_XMAX + 1.8, -zz, 4.0), (4.2, 12.0, 14.0), "MAT_RubberDark", count_key="quay_rubber_fender")
        mb.cyl_z(QUAY_XMAX - 9.0, -zz, QUAY_TOP + 0.3, QUAY_TOP + 3.7, 1.45, 1.15, "MAT_Steel", sides=10, count_key="quay_bollard")
        mb.cyl_z(QUAY_XMAX - 9.0, -zz, QUAY_TOP + 3.7, QUAY_TOP + 4.25, 2.05, 2.05, "MAT_Steel", sides=10, count_key="quay_bollard_cap")
        # 橙色反光柱
        mb.cyl_z(QUAY_XMAX - 19.0, -zz + 28.0, QUAY_TOP + 0.3, QUAY_TOP + 3.8, 0.62, 0.5, "MAT_PaintOrange", sides=8, count_key="quay_safety_post")
    # 东岸两条岸桥轨道，沿 z 贯通。
    for rx in (-4540.0, -4390.0):
        mb.box((rx, cy, QUAY_TOP + 0.67), (2.25, sy - 24, 0.72), "MAT_Steel", tile=6.0, count_key="crane_rail")
        for k in range(38):
            zz = QUAY_ZMIN + 40 + k * 50.0
            mb.box((rx, -zz, QUAY_TOP + 0.44), (6.8, 2.2, 0.35), "MAT_RubberDark", count_key="crane_rail_tie")
    # 堆场车道黄色虚线与岸边斑马禁停区标记。
    for k in range(25):
        zz = QUAY_ZMIN + 55 + k * 75.0
        mb.box((-4600.0, -zz, QUAY_TOP + 0.34), (2.4, 32.0, 0.10), "MAT_MarkingYellow", count_key="quay_lane_dash")
    obj = mb.finish(COL["30_港口与码头"])
    HARBOR_REPORT["quay_counts"] = mb.counts
    return obj


def build_warehouses():
    mb = MeshBuilder("GEO_Harbor_Warehouses")
    variants = [
        ("MAT_PlasterCream", "MAT_RoofTerracotta"), ("MAT_Stone", "MAT_RoofSlate"), ("MAT_PlasterPeach", "MAT_RoofSlate"),
        ("MAT_PlasterMint", "MAT_RoofTerracotta"), ("MAT_PlasterCream", "MAT_RoofSlate"), ("MAT_Stone", "MAT_RoofTerracotta"),
        ("MAT_PlasterPeach", "MAT_RoofTerracotta"),
    ]
    zcenters = [-232, 40, 312, 584, 856, 1128, 1370]
    widths = [180, 168, 180, 168, 180, 168, 135]
    for i, (zc, w) in enumerate(zip(zcenters, widths)):
        wall, roof = variants[i]
        add_port_shed(mb, -5160.0, zc, math.pi / 2, w, 104.0 + (i % 2) * 8, 23.0 + (i % 3) * 3.0, 6.5 + (i % 2) * 1.5,
                      wall, roof, RNG, count_key="port_warehouse")
    obj = mb.finish(COL["30_港口与码头"])
    HARBOR_REPORT["warehouse_count"] = len(zcenters)
    HARBOR_REPORT["warehouses"] = [{"x": -5160.0, "z": z, "widthAlongZ": w, "depthAlongX": 104 + (i % 2) * 8} for i, (z, w) in enumerate(zip(zcenters, widths))]
    HARBOR_REPORT["warehouse_counts"] = mb.counts
    return obj


def build_container_yard():
    rng = random.Random(424242)
    mb = MeshBuilder("GEO_Harbor_ContainerYard")
    mats = ["MAT_ContainerTeal", "MAT_ContainerRust", "MAT_ContainerOchre", "MAT_ContainerNavy", "MAT_ContainerTeal", "MAT_ContainerRust"]
    cols = [-4905.0, -4857.0, -4809.0, -4761.0, -4713.0]
    stack_count = 0
    container_count = 0
    max_layers = 4
    for ci, x in enumerate(cols):
        z = -338.0 + ci * 17.0
        while z < 1405.0:
            # 约八分之一的空位形成场内通道。
            if rng.random() < 0.13:
                z += 35.0
                continue
            layers = rng.choices([1, 2, 3, 4], weights=[0.18, 0.32, 0.32, 0.18])[0]
            mat = rng.choice(mats)
            length = rng.choice([24.0, 26.0])
            for l in range(layers):
                zoff = rng.uniform(-0.45, 0.45)
                top = QUAY_TOP + 0.36 + l * 6.55
                mb.box((x + zoff, -z, top + 3.1), (7.0, length, 6.1), mat, tile=13.0, count_key="container")
                container_count += 1
            # 少数堆顶加锁杆或空箱盖板细节。
            stack_count += 1
            z += 34.5
    # 零星空箱放在仓库侧通道边，增强港口作业感。
    for i, (x, z, m) in enumerate([(-4995, 185, "MAT_ContainerOchre"), (-4995, 222, "MAT_ContainerTeal"), (-5001, 460, "MAT_ContainerRust")]):
        mb.box((x, -z, QUAY_TOP + 3.46), (7.0, 24, 6.1), m, tile=13.0, count_key="container")
        container_count += 1
    obj = mb.finish(COL["30_港口与码头"])
    HARBOR_REPORT["container_stacks"] = stack_count
    HARBOR_REPORT["container_units"] = container_count
    HARBOR_REPORT["max_stack_layers"] = max_layers
    HARBOR_REPORT["container_counts"] = mb.counts
    return obj


def add_sts_crane(mb, zgame, variant=0):
    """一台岸桥：门架、双主梁、A 字架、拉索、小车、吊具与悬吊集装箱。"""
    T = QUAY_TOP + 0.95
    by = -zgame
    mat = ["MAT_PaintOrange", "MAT_PaintOrange", "MAT_MetalWhite", "MAT_PaintOrange", "MAT_PaintOrange"][variant % 5]
    accent = "MAT_MetalWhite" if variant in (1, 4) else "MAT_PaintOrange"
    # 四条箱形门腿，前后各二，脚踩轨道。
    rail_land, rail_sea = -4540.0, -4390.0
    for lx in (rail_land, rail_sea):
        for sy in (-1, 1):
            mb.box((lx, by + sy * 18.0, T + 42.0), (6.0, 5.8, 84.0), mat, tile=6.0, count_key="crane_leg")
            mb.box((lx, by + sy * 18.0, T + 2.0), (8.8, 8.0, 4.2), "MAT_Steel", tile=6.0, count_key="crane_bogie")
            for bx in (-2.9, 2.9):
                mb.cyl((lx + bx, by + sy * 18.0 - 4.6, T + 2.0), (lx + bx, by + sy * 18.0 + 4.6, T + 2.0), 1.65, 1.65, "MAT_TyreBlack", sides=10, count_key="crane_wheel")
        # 横向门梁。
        mb.box(((rail_land + rail_sea) / 2, by + 0, T + 48.0), (rail_sea - rail_land + 12, 30.0, 4.2), mat, tile=6.0, count_key="crane_sill_transom")
        mb.box(((rail_land + rail_sea) / 2, by, T + 17.0), (rail_sea - rail_land + 8, 12.0, 4.0), mat, tile=6.0, count_key="crane_portal_tie")
    # 两侧纵梁和斜撑。
    for sy in (-1, 1):
        yy = by + sy * 18.0
        mb.box(((rail_land + rail_sea) / 2, yy, T + 62.0), (rail_sea - rail_land + 6, 4.8, 4.6), mat, tile=6.0, count_key="crane_side_girder")
        mb.cyl((rail_land, yy, T + 22.0), (rail_sea, yy, T + 59.0), 1.15, 1.15, mat, sides=7, count_key="crane_diag_brace")
        mb.cyl((rail_sea, yy, T + 22.0), (rail_land, yy, T + 59.0), 1.15, 1.15, mat, sides=7, count_key="crane_diag_brace")
    # 两条长主梁从陆侧尾端伸向水面以上 300m，前后各一。
    back_x, tip_x = -4670.0, -4080.0
    for sy in (-1, 1):
        yy = by + sy * 18.0
        mb.box(((back_x + tip_x) / 2, yy, T + 86.0), (tip_x - back_x, 5.8, 5.6), mat, tile=7.0, count_key="crane_boom_girder")
        mb.box((back_x + 32, yy, T + 80.3), (64.0, 6.8, 6.8), "MAT_Steel", tile=6.0, count_key="crane_machinery_house")
        # 下弦杆与竖腹杆组成的吊臂桁架感。
        mb.box(((back_x + tip_x) / 2, yy, T + 112.0), (tip_x - back_x - 50, 3.4, 3.2), accent, tile=6.0, count_key="crane_top_chord")
        for k in range(13):
            xx = back_x + 28 + k * 42.0
            mb.cyl((xx, yy, T + 86.0), (xx, yy, T + 111.0), 0.75, 0.75, mat, sides=5, count_key="crane_truss_vertical")
            if k < 12:
                mb.cyl((xx, yy, T + 111.0), (xx + 42, yy, T + 86.0), 0.62, 0.62, accent, sides=5, count_key="crane_truss_diagonal")
    # 两主梁间横梁。
    for k in range(15):
        xx = back_x + 22 + k * 42.0
        mb.box((xx, by, T + 86.0), (2.8, 38.0, 2.8), mat, tile=6.0, count_key="crane_cross_member")
    # A 字架与拉索，让高耸剪影更有辨识度。
    apex_x, apex_z = -4520.0, T + 162.0
    for sy in (-1, 1):
        yy = by + sy * 18.0
        mb.cyl((rail_land - 25, yy, T + 84.0), (apex_x, yy, apex_z), 2.3, 2.1, mat, sides=8, count_key="crane_Aframe_leg")
        mb.cyl((rail_sea + 12, yy, T + 84.0), (apex_x, yy, apex_z), 2.3, 2.1, mat, sides=8, count_key="crane_Aframe_leg")
        mb.cyl((apex_x, yy, apex_z - 2), (tip_x + 48, yy, T + 112.0), 0.65, 0.65, "MAT_Steel", sides=6, count_key="crane_stay_rope")
        mb.cyl((apex_x, yy, apex_z - 2), (back_x + 14, yy, T + 111.0), 0.65, 0.65, "MAT_Steel", sides=6, count_key="crane_backstay_rope")
    mb.box((apex_x, by, apex_z), (5.2, 43.0, 4.4), mat, tile=6.0, count_key="crane_apex_tie")
    mb.cyl((apex_x, by, apex_z + 4.5), (apex_x, by, apex_z + 15.0), 0.65, 0.25, "MAT_Steel", sides=6, count_key="crane_lightning_rod")
    mb.sphere((apex_x, by, apex_z + 15.2), 1.25, "MAT_BeaconRed", segs=8, rings=5, count_key="crane_obstruction_light")
    # 小车、玻璃司机室与吊具。
    trolley_x = -4238.0 + (variant % 3 - 1) * 22.0
    mb.box((trolley_x, by, T + 86.0), (22.0, 48.0, 5.4), "MAT_Steel", tile=5.0, count_key="crane_trolley")
    mb.box((trolley_x + 1.0, by - 23.0, T + 79.5), (13.0, 12.0, 8.5), "MAT_MetalWhite", tile=5.0, count_key="crane_operator_cabin")
    mb.box((trolley_x + 1.0, by - 29.1, T + 80.8), (10.4, 0.6, 4.5), "MAT_GlassDark", count_key="crane_cabin_window")
    spreader_z = T + 42.0 + (variant % 3) * 5.0
    for sx in (-8.5, 8.5):
        for sy in (-10.0, 10.0):
            mb.cyl((trolley_x + sx, by + sy, T + 83.0), (trolley_x + sx, by + sy, spreader_z + 4.2), 0.22, 0.22, "MAT_Steel", sides=5, count_key="crane_hoist_cable")
    mb.box((trolley_x, by, spreader_z + 2.3), (9.8, 30.0, 3.8), "MAT_MarkingYellow", count_key="crane_spreader")
    cmat = ["MAT_ContainerTeal", "MAT_ContainerRust", "MAT_ContainerOchre", "MAT_ContainerNavy"][variant % 4]
    mb.box((trolley_x, by, spreader_z - 3.1), (7.0, 26.0, 6.1), cmat, tile=13.0, count_key="crane_suspended_container")
    # 梯子与平台。
    mb.box((rail_sea + 3.1, by - 18.0, T + 21.0), (0.65, 1.0, 42.0), "MAT_Steel", count_key="crane_access_ladder")
    mb.box((rail_sea + 12.0, by, T + 46.0), (26.0, 38.5, 0.55), "MAT_Steel", count_key="crane_service_walkway")


def build_harbor_cranes():
    mb = MeshBuilder("GEO_Harbor_GantryCranes")
    zs = [-120.0, 180.0, 480.0, 780.0, 1080.0, 1370.0]
    for i, z in enumerate(zs):
        add_sts_crane(mb, z, i)
    obj = mb.finish(COL["30_港口与码头"])
    HARBOR_REPORT["crane_count"] = len(zs)
    HARBOR_REPORT["crane_positions"] = [{"x": -4410.0, "z": z} for z in zs]
    HARBOR_REPORT["crane_counts"] = mb.counts
    return obj


for _fn in (build_quay, build_warehouses, build_container_yard, build_harbor_cranes):
    _fn()


# ---------------------------------------------------------------------------
# 月港会馆：钟楼、铜绿穹顶、石柱与广场，是小镇的垂直地标。
# ---------------------------------------------------------------------------

HALL_REPORT = {}


def build_civic_hall():
    mb = MeshBuilder("GEO_Yuegang_CivicHall")
    pad = PAD_BY_ID["pad_townhall"]
    hx, hz, base_y = pad["x"], pad["z"], pad["surfaceY"]
    fx, fz = bc.BAY_CX - hx, bc.BAY_CZ - hz
    rz = math.atan2(fx, fz)
    # 广场地坪先于建筑铺装，全部落在整平后的台地上。
    mb.cyl_z(hx, -hz, base_y - 2.0, base_y + 0.62, 146.0, 146.0, "MAT_ConcreteLight", sides=56, count_key="plaza_base")
    mb.cyl_z(hx, -hz, base_y + 0.62, base_y + 0.71, 110.0, 110.0, "MAT_Stone", sides=48, count_key="plaza_inlay")
    mb.cyl_z(hx, -hz, base_y + 0.71, base_y + 0.77, 76.0, 76.0, "MAT_ConcreteLight", sides=40, count_key="plaza_center")
    top = base_y + 0.77
    with mb.transform(xf_trs((hx, -hz, top), rz)):
        # 主厅基座、台阶与墙身。
        mb.box((0, 7, 1.1), (102, 52, 2.2), "MAT_Stone", tile=7.0, count_key="civic_podium")
        for k in range(4):
            mb.box((0, -22.2 - k * 1.25, 1.65 - k * 0.43), (38 - k * 1.1, 3.2, 0.72), "MAT_ConcreteLight", tile=4.0, count_key="civic_steps")
        # 左右翼墙与石勒脚。
        body_bottom = 2.2
        body_top = 30.6
        mb.box((0, 7.5, body_bottom + (body_top - body_bottom) / 2), (94, 46, body_top - body_bottom), "MAT_PlasterCream", tile=5.0, count_key="civic_main_wall")
        mb.box((0, 7.5, body_bottom + 2.6), (94.6, 46.6, 5.2), "MAT_Stone", tile=7.0, count_key="civic_plinth")
        mb.box((0, 7.5, body_top - 0.5), (95.5, 47.5, 1.5), "MAT_Stone", tile=6.0, count_key="civic_cornice")
        # 两翼屋顶。
        for sx in (-1, 1):
            wing_w = 32.0
            # 在中央钟楼两侧各建一段斜屋顶，中央留给山花与塔。
            with mb.transform(xf_trs((sx * 30.5, 7.5, 0), 0)):
                add_gable_roof(mb, body_top, wing_w, 46, 9.0, "MAT_RoofSlate", "MAT_PlasterCream", overhang=1.35)
                # 正立面山花石饰。
                mb.box((0, -23.7, body_top + 1.2), (wing_w + 4, 2.8, 1.2), "MAT_Stone", tile=4.0, count_key="civic_dentil")
        # 两翼的柱式与高窗。
        for wing_cx in (-30.5, 30.5):
            for k in range(5):
                lx = wing_cx + (k - 2) * 6.45
                # 石柱从铺地贯通至檐口，前方有柱头与柱础。
                mb.box((lx, -15.8, 2.2 + 14.2), (1.05, 1.4, 28.4), "MAT_Stone", tile=4.0, count_key="civic_pilaster")
                mb.box((lx, -16.0, 2.8), (1.65, 1.85, 1.1), "MAT_ConcreteLight", tile=3.0, count_key="civic_column_base")
                mb.box((lx, -16.0, 29.8), (1.6, 1.85, 1.25), "MAT_ConcreteLight", tile=3.0, count_key="civic_column_capital")
            for row, zc in enumerate((11.0, 21.8)):
                for k in range(4):
                    lx = wing_cx + (k - 1.5) * 7.25
                    mb.box((lx, -15.38, zc), (3.75, 0.28, 7.6 if row == 1 else 5.5), "MAT_RailWhite", count_key="civic_window_frame")
                    mb.box((lx, -15.56, zc), (3.12, 0.17, 7.0 if row == 1 else 4.9), "MAT_GlassDark", count_key="civic_window_glass")
                    mb.box((lx, -15.67, zc), (0.24, 0.12, 6.95 if row == 1 else 4.85), "MAT_RailWhite", count_key="civic_window_mullion")
                    mb.box((lx, -15.67, zc), (3.08, 0.12, 0.24), "MAT_RailWhite", count_key="civic_window_mullion")
            # 底座券廊：深色拱形门洞以石框和半圆拱顶表现。
            for k in (-1.5, 1.5, 0):
                lx = wing_cx + k * 7.25
                mb.box((lx, -15.36, 6.0), (4.3, 0.32, 6.4), "MAT_Stone", tile=4.0, count_key="civic_arcade_frame")
                mb.box((lx, -15.58, 5.65), (3.25, 0.2, 5.5), "MAT_GlassDark", count_key="civic_arcade_dark")
                mb.cyl((lx, -15.52, 8.4), (lx, -15.85, 8.4), 1.63, 1.63, "MAT_GlassDark", sides=20, count_key="civic_arcade_arch")
        # 中央钟塔：石基、灰泥上身、四面钟盘与铜绿穹顶。
        tx, ty = 0.0, -10.5
        mb.box((tx, ty, 0.6 + 35.4), (24.0, 23.0, 70.8), "MAT_PlasterCream", tile=5.0, count_key="civic_tower_shaft")
        mb.box((tx, ty, 8.2), (24.8, 23.8, 15.0), "MAT_Stone", tile=7.0, count_key="civic_tower_base")
        for zz in (16.0, 31.5, 47.0, 64.0):
            mb.box((tx, ty, zz), (25.3 - (zz - 16) * 0.02, 24.3 - (zz - 16) * 0.02, 1.35), "MAT_Stone", tile=5.0, count_key="civic_tower_stringcourse")
        mb.box((tx, ty, 72.0), (26.2, 25.2, 2.1), "MAT_ConcreteLight", tile=4.0, count_key="civic_tower_cornice")
        mb.box((tx, ty, 71.0 + 10.2), (20.6, 19.2, 19.4), "MAT_PlasterCream", tile=5.0, count_key="civic_belfry")
        mb.box((tx, ty, 90.5), (22.8, 21.4, 1.8), "MAT_Stone", tile=4.0, count_key="civic_belfry_cornice")
        # 钟楼立柱小扶壁。
        for sx in (-1, 1):
            for sy in (-1, 1):
                mb.box((tx + sx * 10.0, ty + sy * 10.4, 47.0), (2.1, 2.1, 52.0), "MAT_Stone", tile=5.0, count_key="civic_tower_quoin")
                mb.box((tx + sx * 8.9, ty + sy * 8.3, 80.5), (1.6, 1.6, 19.0), "MAT_Stone", tile=4.0, count_key="civic_belfry_quoin")
        # 钟室四面的深色开口与石框。
        for face in ("front", "back", "east", "west"):
            if face == "front":
                mb.box((tx, ty - 9.66, 81.5), (10.4, 0.38, 13.0), "MAT_Stone", tile=4.0, count_key="civic_belfry_opening")
                mb.box((tx, ty - 9.9, 81.4), (8.0, 0.25, 11.4), "MAT_GlassDark", count_key="civic_belfry_opening")
                for bx in (-2.7, 0, 2.7):
                    mb.box((tx + bx, ty - 10.07, 81.4), (0.55, 0.26, 11.5), "MAT_Stone", tile=3.0, count_key="civic_belfry_louver")
                # 铜钟以简化的钟形轮廓悬在中央。
                mb.cyl((tx, ty - 9.88, 80.4), (tx, ty - 9.88, 85.1), 1.25, 2.05, "MAT_Copper", sides=16, count_key="civic_bell")
                mb.sphere((tx, ty - 9.88, 80.4), 0.55, "MAT_Steel", segs=8, rings=5, count_key="civic_bell_clapper")
            elif face == "back":
                mb.box((tx, ty + 9.66, 81.5), (10.4, 0.38, 13.0), "MAT_Stone", tile=4.0, count_key="civic_belfry_opening")
                mb.box((tx, ty + 9.9, 81.4), (8.0, 0.25, 11.4), "MAT_GlassDark", count_key="civic_belfry_opening")
            elif face == "east":
                mb.box((tx + 10.36, ty, 81.5), (0.38, 9.8, 13.0), "MAT_Stone", tile=4.0, count_key="civic_belfry_opening")
                mb.box((tx + 10.61, ty, 81.4), (0.25, 7.4, 11.4), "MAT_GlassDark", count_key="civic_belfry_opening")
            else:
                mb.box((tx - 10.36, ty, 81.5), (0.38, 9.8, 13.0), "MAT_Stone", tile=4.0, count_key="civic_belfry_opening")
                mb.box((tx - 10.61, ty, 81.4), (0.25, 7.4, 11.4), "MAT_GlassDark", count_key="civic_belfry_opening")
        # 四面钟盘在塔身约 59m 高处，外圈铜边、象牙白盘面、深色刻度与指针。
        zc = 58.2
        for axis in ("front", "back", "east", "west"):
            if axis == "front":
                c0 = (tx, ty - 11.55, zc); c1 = (tx, ty - 12.15, zc); dirv = Vector((0, 0, 1))
            elif axis == "back":
                c0 = (tx, ty + 11.55, zc); c1 = (tx, ty + 12.15, zc); dirv = Vector((0, 0, 1))
            elif axis == "east":
                c0 = (tx + 12.05, ty, zc); c1 = (tx + 12.65, ty, zc); dirv = Vector((0, 0, 1))
            else:
                c0 = (tx - 12.05, ty, zc); c1 = (tx - 12.65, ty, zc); dirv = Vector((0, 0, 1))
            mb.cyl(c0, c1, 5.75, 5.75, "MAT_Copper", sides=28, count_key="civic_clock_bezel")
            # 内盘略凸出。
            if axis == "front":
                d2 = (tx, ty - 12.16, zc); d3 = (tx, ty - 12.32, zc); U, V = Vector((1, 0, 0)), Vector((0, 0, 1))
            elif axis == "back":
                d2 = (tx, ty + 12.16, zc); d3 = (tx, ty + 12.32, zc); U, V = Vector((-1, 0, 0)), Vector((0, 0, 1))
            elif axis == "east":
                d2 = (tx + 12.66, ty, zc); d3 = (tx + 12.82, ty, zc); U, V = Vector((0, 1, 0)), Vector((0, 0, 1))
            else:
                d2 = (tx - 12.66, ty, zc); d3 = (tx - 12.82, ty, zc); U, V = Vector((0, -1, 0)), Vector((0, 0, 1))
            mb.cyl(d2, d3, 5.05, 5.05, "MAT_RailWhite", sides=28, count_key="civic_clock_face")
            basept = Vector(d3) + (Vector(d3) - Vector(d2)).normalized() * 0.06
            for h in range(12):
                a = 2 * math.pi * h / 12.0
                p_in = basept + U * math.cos(a) * 3.9 + V * math.sin(a) * 3.9
                p_out = basept + U * math.cos(a) * 4.55 + V * math.sin(a) * 4.55
                mb.cyl(p_in, p_out, 0.23 if h % 3 else 0.33, 0.23 if h % 3 else 0.33, "MAT_RubberDark", sides=6, count_key="civic_clock_tick")
            # 指针指向约 10:10，长短不同。
            p_ctr = basept + U * 0.0 + V * 0.0
            a_h = math.radians(305.0)
            a_m = math.radians(60.0)
            mb.cyl(p_ctr, p_ctr + U * math.cos(a_h) * 2.75 + V * math.sin(a_h) * 2.75, 0.36, 0.16, "MAT_RubberDark", sides=6, count_key="civic_clock_hand")
            mb.cyl(p_ctr, p_ctr + U * math.cos(a_m) * 4.0 + V * math.sin(a_m) * 4.0, 0.25, 0.10, "MAT_RubberDark", sides=6, count_key="civic_clock_hand")
            mb.sphere(tuple(p_ctr), 0.48, "MAT_Copper", segs=8, rings=5, count_key="civic_clock_hub")
        # 铜绿穹顶：八角收分，带八条凸肋、顶球与旗杆。
        mb.cyl_z(tx, ty, 91.4, 103.0, 11.6, 3.2, "MAT_Copper", sides=8, smooth=False, count_key="civic_copper_dome")
        mb.cyl_z(tx, ty, 102.2, 106.0, 3.3, 1.1, "MAT_Copper", sides=16, count_key="civic_dome_lantern")
        mb.sphere((tx, ty, 106.3), 1.75, "MAT_MetalWhite", segs=10, rings=6, count_key="civic_finial_orb")
        mb.cyl_z(tx, ty, 107.5, 120.5, 0.48, 0.18, "MAT_Steel", sides=8, count_key="civic_finial_spire")
        mb.box((tx + 0.9, ty, 117.2), (3.2, 0.23, 1.65), "MAT_RedPaint", count_key="civic_weather_vane")
        for k in range(8):
            a = 2 * math.pi * k / 8.0
            ca, sa = math.cos(a), math.sin(a)
            mb.cyl((tx + 11.72 * ca, ty + 11.72 * sa, 91.7), (tx + 3.3 * ca, ty + 3.3 * sa, 102.9), 0.33, 0.24, "MAT_Steel", sides=5, count_key="civic_dome_rib")
        # 广场四角的古典灯柱与长椅式石墩，提供人尺度参照。
        for sx in (-1, 1):
            for sy in (-1, 1):
                px, py = sx * 88.0, sy * 62.0
                mb.cyl_z(px, py, 0.0, 11.0, 0.6, 0.38, "MAT_Steel", sides=8, count_key="plaza_lamp_post")
                mb.cyl_z(px, py, 10.8, 11.6, 1.75, 1.2, "MAT_Steel", sides=10, count_key="plaza_lamp_bowl")
                mb.sphere((px, py, 11.7), (1.35, 1.35, 1.6), "MAT_LampWarm", segs=10, rings=6, count_key="plaza_lamp_lantern")
        mb.box((0, 0, 0.7), (74, 31, 1.4), "MAT_Stone", tile=6.0, count_key="plaza_fountain_rim")
    obj = mb.finish(COL["20_月港镇"])
    HALL_REPORT.update({"position": [hx, hz], "plazaTopY": round(top, 3), "facing": "toward bay center",
                        "counts": mb.counts})
    return obj


build_civic_hall()


# ---------------------------------------------------------------------------
# 归航灯塔：灯塔礁上的红白塔身、环形观景廊、发光灯室、铜顶与守塔人小屋。
# ---------------------------------------------------------------------------

LIGHTHOUSE_REPORT = {}


def build_lighthouse():
    mb = MeshBuilder("GEO_ReturningLighthouse_Hero")
    isle = next(i for i in bc.ISLANDS if i["id"] == "lighthouse_rock")
    gx, gz = isle["x"], isle["z"]
    gy = ground(gx, gz)
    fx, fz = bc.BAY_CX - gx, bc.BAY_CZ - gz
    rz = math.atan2(fx, fz)
    z0 = 8.6  # 塔基落座标高（相对地面）
    ztop = 80.0
    base_r, top_r = 14.2, 8.9
    with mb.transform(xf_trs((gx, -gz, gy), rz)):
        # 砌石基台从岩顶以下长出，侧壁向下收脚，保证不同角度都不露空。
        mb.cyl_z(0, 0, -8.0, 7.2, 25.0, 21.0, "MAT_Stone", sides=24, count_key="lh_rock_foundation")
        mb.cyl_z(0, 0, 7.2, 10.4, 21.0, 18.0, "MAT_ConcreteLight", sides=24, count_key="lh_plinth")
        mb.cyl_z(0, 0, 10.4, 11.3, 18.5, 18.5, "MAT_Stone", sides=24, count_key="lh_plinth_cap")
        # 底门面朝港湾：石券门套、深色木门、半圆拱、门前石阶。
        mb.box((0, -16.3, 15.2), (5.1, 2.2, 8.0), "MAT_Stone", tile=4.0, count_key="lh_doorway_arch")
        mb.box((0, -17.45, 14.8), (3.15, 0.8, 6.6), "MAT_Wood", tile=4.0, count_key="lh_door")
        mb.cyl((0, -17.25, 17.9), (0, -17.9, 17.9), 1.58, 1.58, "MAT_Wood", sides=20, count_key="lh_door_arch")
        for k in range(3):
            mb.box((0, -18.2 - k * 1.4, 9.8 - k * 0.65), (7 - k * 0.6, 2.0, 0.7), "MAT_ConcreteLight", tile=4.0, count_key="lh_door_steps")
        # 红白相间的收分塔身，用连续锥台分段，色带交界处无缝。
        stops = [(0.00, "MAT_MetalWhite"), (0.24, "MAT_RedPaint"), (0.38, "MAT_MetalWhite"), (0.55, "MAT_RedPaint"),
                 (0.69, "MAT_MetalWhite"), (0.83, "MAT_RedPaint"), (0.93, "MAT_MetalWhite"), (1.001, None)]
        for k in range(len(stops) - 1):
            u0, mat = stops[k]
            u1 = stops[k + 1][0]
            za = z0 + (ztop - z0) * u0
            zb = z0 + (ztop - z0) * u1
            ra = base_r + (top_r - base_r) * u0
            rb = base_r + (top_r - base_r) * u1
            mb.cyl_z(0, 0, za, zb, ra, rb, mat, sides=32, caps=False, smooth=True, tile=8.0 if mat == "MAT_MetalWhite" else None, count_key="lh_tower_band")
            # 色带交界嵌一条细窄的涂料收边，近看有层次。
            if k > 0:
                mb.cyl_z(0, 0, za - 0.38, za + 0.38, ra + 0.14, ra + 0.14, "MAT_Steel", sides=32, caps=False, count_key="lh_band_trim")
        # 塔身不同方位的圆窗。
        for iz, (frac, angles) in enumerate([(0.23, (-1.20, -1.95)), (0.505, (-0.95, -1.57, -2.20)), (0.76, (-1.05, -1.57, -2.1)), (0.88, (-1.25, -1.85))]):
            zz = z0 + (ztop - z0) * frac
            rr = base_r + (top_r - base_r) * frac
            for aa in angles:
                dx, dy = math.cos(aa), math.sin(aa)
                mb.cyl((dx * (rr - 0.35), dy * (rr - 0.35), zz), (dx * (rr + 0.42), dy * (rr + 0.42), zz), 1.85, 1.85, "MAT_RailWhite", sides=12, count_key="lh_porthole_frame")
                mb.cyl((dx * (rr + 0.25), dy * (rr + 0.25), zz), (dx * (rr + 0.58), dy * (rr + 0.58), zz), 1.34, 1.34, "MAT_GlassDark", sides=12, count_key="lh_porthole")
        # 廊台托座、环形走道与栏杆。
        mb.cyl_z(0, 0, ztop - 3.2, ztop, top_r + 0.15, 11.8, "MAT_Stone", sides=32, count_key="lh_corbel")
        mb.cyl_z(0, 0, ztop, ztop + 1.25, 15.0, 15.0, "MAT_Steel", sides=32, count_key="lh_gallery_deck")
        mb.cyl_z(0, 0, ztop + 1.25, ztop + 1.7, 14.7, 14.7, "MAT_ConcreteLight", sides=32, caps=False, count_key="lh_gallery_rim")
        for k in range(24):
            aa = 2 * math.pi * k / 24
            px, py = 14.35 * math.cos(aa), 14.35 * math.sin(aa)
            mb.cyl((px, py, ztop + 1.6), (px, py, ztop + 6.3), 0.23, 0.23, "MAT_Steel", sides=6, count_key="lh_rail_post")
            aa2 = 2 * math.pi * (k + 1) / 24
            qx, qy = 14.35 * math.cos(aa2), 14.35 * math.sin(aa2)
            mb.cyl((px, py, ztop + 6.25), (qx, qy, ztop + 6.25), 0.27, 0.27, "MAT_Steel", sides=6, count_key="lh_rail_top")
            mb.cyl((px, py, ztop + 4.15), (qx, qy, ztop + 4.15), 0.16, 0.16, "MAT_Steel", sides=6, count_key="lh_rail_mid")
        # 灯室基座、十二根窗棂、暖光透镜与金属灯顶。
        mb.cyl_z(0, 0, ztop + 1.25, ztop + 4.5, 10.3, 9.6, "MAT_Navy", sides=24, count_key="lh_lantern_base")
        mb.cyl_z(0, 0, ztop + 4.5, ztop + 17.0, 8.55, 8.55, "MAT_LighthouseLens", sides=24, caps=False, count_key="lh_lantern_glass")
        mb.sphere((0, 0, ztop + 10.5), (5.7, 5.7, 6.1), "MAT_LighthouseLens", segs=20, rings=10, count_key="lh_fresnel_lens")
        for k in range(12):
            aa = 2 * math.pi * k / 12
            px, py = 8.72 * math.cos(aa), 8.72 * math.sin(aa)
            mb.cyl((px, py, ztop + 4.4), (px, py, ztop + 17.2), 0.34, 0.34, "MAT_Steel", sides=6, count_key="lh_lantern_mullion")
        mb.cyl_z(0, 0, ztop + 17.0, ztop + 18.5, 10.7, 10.7, "MAT_Steel", sides=24, count_key="lh_lantern_eave")
        mb.cyl_z(0, 0, ztop + 18.5, ztop + 31.0, 11.2, 2.3, "MAT_Copper", sides=24, smooth=True, count_key="lh_copper_dome")
        mb.cyl_z(0, 0, ztop + 30.5, ztop + 34.8, 2.6, 1.5, "MAT_Copper", sides=16, count_key="lh_dome_lantern")
        mb.sphere((0, 0, ztop + 35.3), 2.25, "MAT_MetalWhite", segs=12, rings=7, count_key="lh_finial_orb")
        mb.cyl_z(0, 0, ztop + 36.5, ztop + 46.0, 0.52, 0.15, "MAT_Steel", sides=8, count_key="lh_lightning_rod")
        # 雷击警示红珠与顶端避雷器。
        mb.sphere((0, 0, ztop + 21.2), 0.62, "MAT_BeaconRed", segs=8, rings=5, count_key="lh_roof_beacon")
        # 守塔人小屋贴塔身东北侧，石基下沉到岩面以下。
        hx, hy = 27.5, 5.0
        mb.box((hx, hy, -4.3), (25, 18, 11.4), "MAT_Stone", tile=6.0, count_key="lh_cottage_foundation")
        ffloor = 1.4
        mb.box((hx, hy, ffloor + 6.2), (23, 16, 12.4), "MAT_PlasterCream", tile=5.0, count_key="lh_cottage_wall")
        add_gable_roof(mb, ffloor + 12.4, 23, 16, 5.4, "MAT_RoofTerracotta", "MAT_PlasterCream", overhang=1.0)
        mb.box((hx + 4.2, hy + 1.4, ffloor + 14.3), (2.4, 2.2, 6.0), "MAT_Stone", tile=4.0, count_key="lh_cottage_chimney")
        # 面向灯塔的侧墙门窗。
        for side_y in (hy - 8.08, hy + 8.08):
            for k in (-1, 0, 1):
                mb.box((hx + k * 6.4, side_y, ffloor + 6.5), (2.4, 0.3, 3.2), "MAT_RailWhite", count_key="lh_cottage_window_frame")
                mb.box((hx + k * 6.4, side_y + (0.18 if side_y > hy else -0.18), ffloor + 6.5), (1.75, 0.2, 2.55), "MAT_GlassDark", count_key="lh_cottage_window")
        mb.box((hx + 0.6, hy - 8.3, ffloor + 2.7), (3.3, 0.45, 5.2), "MAT_Wood", tile=3.0, count_key="lh_cottage_door")
        mb.box((hx - 8.0, hy - 4.0, ffloor + 2.5), (2.8, 0.3, 4.6), "MAT_Steel", tile=4.0, count_key="lh_cottage_utility_door")
    obj = mb.finish(COL["40_灯塔与雷达"])
    LIGHTHOUSE_REPORT.update({"position": [gx, gz], "groundY": round(gy, 3), "towerBaseLocalY": z0, "roofTopY": round(gy + ztop + 46.0, 3),
                              "facingTowardBayYaw": round(rz, 5), "counts": mb.counts})
    return obj


build_lighthouse()


# ---------------------------------------------------------------------------
# 鹰嘴山雷达站：高峰上的格构塔、预警雷达帆、白色球形雷达罩与值守掩体。
# ---------------------------------------------------------------------------

RADAR_REPORT = {}


def build_radar_station():
    mb = MeshBuilder("GEO_EagleCrest_RadarStation")
    pad = PAD_BY_ID["pad_radar"]
    rx, rz, gy = pad["x"], pad["z"], pad["surfaceY"]
    facing_rz = -0.12
    with mb.transform(xf_trs((rx, -rz, gy), facing_rz)):
        # 八角形钢筋混凝土基座，部分埋入山体以消化台地边缘。
        mb.cyl_z(0, 0, -9.0, 7.0, 31.0, 27.0, "MAT_Concrete", sides=8, smooth=False, count_key="radar_tower_plinth")
        mb.cyl_z(0, 0, 7.0, 9.0, 25.4, 24.4, "MAT_ConcreteLight", sides=8, smooth=False, count_key="radar_tower_plinth_cap")
        # 格构塔四角收分柱，分节涂橙白航空警示色。
        levels = [9.0, 23.0, 37.0, 51.0, 65.0, 79.0, 93.0, 107.0]
        def half_at(zv):
            return 11.0 + (4.5 - 11.0) * ((zv - 9.0) / 98.0)
        for bi in range(len(levels) - 1):
            z0, z1 = levels[bi], levels[bi + 1]
            h0, h1 = half_at(z0), half_at(z1)
            legmat = "MAT_PaintOrange" if bi % 2 == 0 else "MAT_MetalWhite"
            for sx, sy in [(-1, -1), (1, -1), (1, 1), (-1, 1)]:
                p0 = Vector((sx * h0, sy * h0, z0))
                p1 = Vector((sx * h1, sy * h1, z1))
                mb.cyl(p0, p1, 0.92, 0.78, legmat, sides=8, caps=False, smooth=True, tile=6.0, count_key="radar_lattice_leg")
            # 每层水平环梁与交叉斜腹杆。
            cs = [Vector((-h1, -h1, z1)), Vector((h1, -h1, z1)), Vector((h1, h1, z1)), Vector((-h1, h1, z1))]
            cs0 = [Vector((-h0, -h0, z0)), Vector((h0, -h0, z0)), Vector((h0, h0, z0)), Vector((-h0, h0, z0))]
            for k in range(4):
                mb.cyl(cs[k], cs[(k + 1) % 4], 0.42, 0.42, "MAT_Steel", sides=6, caps=False, count_key="radar_ring_beam")
                mb.cyl(cs0[k], cs[(k + 1) % 4], 0.88, 0.88, "MAT_Steel", sides=7, caps=False, count_key="radar_ring_beam")
                if (bi + k) % 2 == 0:
                    mb.cyl(cs0[k], cs[(k + 1) % 4], 0.4, 0.4, "MAT_Steel", sides=6, caps=False, count_key="radar_x_brace")
                    mb.cyl(cs[k], cs0[(k + 1) % 4], 0.32, 0.32, "MAT_Steel", sides=6, caps=False, count_key="radar_x_brace")
                else:
                    mb.cyl(cs0[(k + 1) % 4], cs[k], 0.4, 0.4, "MAT_Steel", sides=6, caps=False, count_key="radar_x_brace")
                    mb.cyl(cs0[k], cs[(k + 1) % 4], 0.32, 0.32, "MAT_Steel", sides=6, caps=False, count_key="radar_x_brace")
            # 楼层检修平台与栏杆。
            if bi in (2, 4, 6):
                rr = h0 * (1 - 0.0) + 1.6
                mb.box((0, 0, z0), (rr * 2, rr * 2, 0.6), "MAT_Steel", tile=6.0, count_key="radar_service_platform")
        # 顶部回转平台、回转轴承和驱动舱。
        mb.box((0, 0, 108.2), (15.0, 15.0, 2.4), "MAT_Steel", tile=6.0, count_key="radar_rotating_platform")
        mb.cyl_z(0, 0, 109.4, 116.4, 4.4, 3.9, "MAT_Navy", sides=16, count_key="radar_slew_drive")
        mb.box((0, 0, 118.0), (14.0, 8.0, 5.6), "MAT_MetalWhite", tile=6.0, count_key="radar_pedestal_yoke")
        # 大型预警雷达帆：主反射面、背肋、馈源臂与警示灯。
        ant_z = 136.0
        mb.box((0, 0, ant_z), (58.0, 2.6, 17.5), "MAT_MetalWhite", tile=11.0, count_key="radar_main_reflector")
        mb.box((0, -1.75, ant_z), (58.8, 0.65, 1.2), "MAT_Steel", tile=6.0, count_key="radar_reflector_frame")
        mb.box((0, -1.75, ant_z + 8.2), (58.8, 0.65, 1.2), "MAT_Steel", tile=6.0, count_key="radar_reflector_frame")
        mb.box((0, -1.75, ant_z - 8.2), (58.8, 0.65, 1.2), "MAT_Steel", tile=6.0, count_key="radar_reflector_frame")
        for xx in (-28.5, -14.25, 0.0, 14.25, 28.5):
            mb.box((xx, -1.75, ant_z), (0.85, 0.7, 17.0), "MAT_Steel", tile=6.0, count_key="radar_reflector_rib")
        # 背面水平桁架和斜撑。
        for zz in (ant_z - 5.2, ant_z + 5.2):
            mb.cyl((-23.5, 2.1, zz), (23.5, 2.1, zz), 0.65, 0.65, "MAT_Steel", sides=6, count_key="radar_back_truss")
            for xx in (-20, -10, 0, 10, 20):
                mb.cyl((xx, 1.55, ant_z), (xx * 1.04, 2.4, zz), 0.38, 0.38, "MAT_Steel", sides=6, count_key="radar_back_stay")
        mb.cyl((0, 1.5, ant_z + 1.5), (0, 20.0, ant_z + 5.8), 0.75, 0.55, "MAT_Steel", sides=8, count_key="radar_feed_boom")
        mb.sphere((0, 20.5, ant_z + 5.9), (2.7, 3.3, 2.7), "MAT_PaintOrange", segs=12, rings=7, count_key="radar_feed_horn")
        mb.sphere((0, 0, ant_z + 10.2), 1.15, "MAT_BeaconRed", segs=10, rings=6, count_key="radar_obstruction_beacon")
        for sx in (-1, 1):
            mb.sphere((sx * 28.0, 0.9, ant_z + 8.9), 0.62, "MAT_BeaconRed", segs=8, rings=5, count_key="radar_reflector_beacon")
            mb.cyl_z(sx * 27.2, 0.2, ant_z + 9.0, ant_z + 17.0, 0.33, 0.12, "MAT_Steel", sides=6, count_key="radar_antenna_rod")
        # 顶部避雷针与侧向微波天线。
        mb.cyl_z(28.0, -0.2, ant_z + 9.0, ant_z + 26.0, 0.42, 0.12, "MAT_Steel", sides=6, count_key="radar_lightning_mast")
        for sx in (-1, 1):
            mb.cyl((sx * 5.4, 0.4, 118.0), (sx * 5.4, 0.4, 126.0), 0.35, 0.26, "MAT_Steel", sides=6, count_key="radar_microwave_mast")
            mb.box((sx * 5.4, 1.0, 125.0), (5.0, 1.2, 2.2), "MAT_MetalWhite", tile=4.0, count_key="radar_microwave_panel")
        # 白色球形雷达罩及其基座。
        dx0, dy0 = 43.0, -7.0
        mb.cyl_z(dx0, dy0, -1.5, 4.0, 18.7, 16.8, "MAT_ConcreteLight", sides=22, count_key="radome_pad")
        mb.cyl_z(dx0, dy0, 4.0, 29.0, 7.4, 5.6, "MAT_MetalWhite", sides=20, count_key="radome_pedestal")
        mb.cyl_z(dx0, dy0, 27.0, 30.5, 7.5, 8.6, "MAT_Steel", sides=20, count_key="radome_adapter_ring")
        mb.sphere((dx0, dy0, 46.2), 17.25, "MAT_MetalWhite", segs=28, rings=16, tile=12.0, count_key="radome_sphere")
        mb.cyl_z(dx0, dy0, 45.5, 46.8, 17.38, 17.38, "MAT_Steel", sides=28, caps=False, count_key="radome_equator_band")
        mb.sphere((dx0, dy0, 63.2), 0.85, "MAT_BeaconRed", segs=8, rings=5, count_key="radome_beacon")
        mb.box((dx0, dy0 - 7.0, 6.0 + 3.1), (3.2, 0.4, 6.0), "MAT_Navy", tile=4.0, count_key="radome_access_door")
        # 值守掩体、卫星碟、太阳能板与通风设备。
        add_flat_block(mb, -35.0, 9.0, 39.0, 25.0, 13.4, "MAT_Concrete", "MAT_Concrete", "MAT_Steel", floors=1, tile_wall=8.0, count_key="radar_ops_bunker")
        mb.box((-38.0, 8.0, 15.0), (4.0, 8.0, 1.6), "MAT_MetalWhite", tile=4.0, count_key="radar_roof_ac_unit")
        for sx in (-1, 1):
            px, py = -35.0 + sx * 12.0, 9.0 + 5.5
            mb.box((px, py, 15.9), (9.0, 5.4, 0.55), "MAT_SolarBlue", rz=sx * 0.18, count_key="radar_solar_panel")
            mb.box((px, py, 15.45), (9.2, 5.8, 0.36), "MAT_Steel", rz=sx * 0.18, count_key="radar_solar_frame")
        # 小口径卫星通信碟，朝向东南海面。
        mb.cyl_z(-45.0, 24.8, 0.0, 8.8, 0.6, 0.35, "MAT_Steel", sides=8, count_key="radar_satcom_post")
        mb.cyl((-45.0, 24.8, 9.3), (-41.0, 26.1, 11.1), 4.25, 3.85, "MAT_MetalWhite", sides=20, count_key="radar_satcom_dish")
        mb.cyl((-42.6, 25.6, 10.8), (-39.8, 26.3, 11.4), 0.3, 0.6, "MAT_Steel", sides=8, count_key="radar_satcom_feed")
        # 台地上的短护栏，围绕北侧观景岩台边缘。
        for k in range(24):
            aa = math.radians(210 + k * 5)
            mb.cyl((58.0 * math.cos(aa), 33.0 * math.sin(aa) + 2.5, 0.0), (58.0 * math.cos(aa), 33.0 * math.sin(aa) + 2.5, 2.3), 0.17, 0.17, "MAT_Steel", sides=6, count_key="radar_guardrail_post")
            if k < 23:
                aa2 = math.radians(210 + (k + 1) * 5)
                mb.cyl((58.0 * math.cos(aa), 33.0 * math.sin(aa) + 2.5, 2.25), (58.0 * math.cos(aa2), 33.0 * math.sin(aa2) + 2.5, 2.25), 0.18, 0.18, "MAT_Steel", sides=6, count_key="radar_guardrail_top")
    obj = mb.finish(COL["40_灯塔与雷达"])
    RADAR_REPORT.update({"position": [rx, rz], "groundY": round(gy, 3), "peakVisualTopY": round(gy + ant_z + 26.0, 3), "radomeCenterY": round(gy + 46.2, 3),
                         "counts": mb.counts})
    return obj


build_radar_station()


# ---------------------------------------------------------------------------
# 风岭风电场：南侧山脊六台三叶片风力发电机，叶片按真实翼型思路分节扭转。
# ---------------------------------------------------------------------------

WIND_REPORT = {"turbines": []}


def add_wind_blade(mb, hub, angle, radius, chord_scale=1.0):
    """在转子平面 XZ 中画一片扭转叶片。angle=0 竖直向上，正角朝 +X。"""
    hx, hy, hz = hub
    r_vals = [3.4, 8.0, 18.0, 34.0, 52.0, 68.0, radius * 0.93, radius]
    chord = [3.6, 5.2, 6.8, 7.8, 6.6, 4.6, 2.4, 0.45]
    thick = [2.9, 2.4, 1.75, 1.35, 1.05, 0.75, 0.38, 0.09]
    twist = [0.48, 0.42, 0.34, 0.255, 0.17, 0.09, 0.025, 0.0]
    radial = Vector((math.sin(angle), 0.0, math.cos(angle)))
    tangent = Vector((math.cos(angle), 0.0, -math.sin(angle)))
    yaxis = Vector((0.0, 1.0, 0.0))
    rings = []
    for r, c, th, tw in zip(r_vals, chord, thick, twist):
        c *= chord_scale
        th *= chord_scale
        ca, sa = math.cos(tw), math.sin(tw)
        ring = []
        # 菱形翼型截面：前缘、压力面、后缘、吸力面，弦向与厚度方向绕展向扭转。
        for cx, ty in [(c * 0.5, 0.0), (c * 0.05, th * 0.5), (-c * 0.5, 0.0), (c * 0.05, -th * 0.5)]:
            off = tangent * (cx * ca - ty * sa) + yaxis * (cx * sa + ty * ca)
            ring.append(Vector(hub) + radial * r + off)
        rings.append(ring)
    verts = [tuple(v) for ring in rings for v in ring]
    faces = []
    for k in range(len(rings) - 1):
        for j in range(4):
            j2 = (j + 1) % 4
            a, b = k * 4 + j, k * 4 + j2
            c, d = (k + 1) * 4 + j2, (k + 1) * 4 + j
            faces.append((a, b, c, d))
    faces.append((3, 2, 1, 0))
    faces.append(tuple((len(rings) - 1) * 4 + j for j in range(4)))
    mb.raw(verts, faces, "MAT_MetalWhite", smooth=False, count_key="wind_blade_section")


def add_wind_turbine(mb, idx, gx, gz, rz, hub_h, radius, phase=0.0):
    gy = ground(gx, gz)
    with mb.transform(xf_trs((gx, -gz, gy), rz)):
        # 基础承台、检修环与锥形钢塔。
        mb.cyl_z(0, 0, -6.0, 2.6, 12.8, 11.2, "MAT_ConcreteLight", sides=8, smooth=False, count_key="wind_foundation")
        mb.cyl_z(0, 0, 2.6, hub_h - 3.0, 6.1, 3.0, "MAT_MetalWhite", sides=18, caps=False, smooth=True, tile=8.0, count_key="wind_tower")
        for frac in (0.17, 0.38, 0.60, 0.82, 0.985):
            zz = 2.6 + (hub_h - 5.6) * frac
            rr = 6.1 + (3.0 - 6.1) * frac
            mb.cyl_z(0, 0, zz - 0.48, zz + 0.48, rr + 0.22, rr + 0.22, "MAT_Steel", sides=18, caps=False, count_key="wind_tower_flange")
        # 基础旁检修箱与避雷接地排。
        mb.box((8.4, 2.2, 2.3), (3.6, 2.8, 3.6), "MAT_Steel", tile=4.0, count_key="wind_inverter_cabinet")
        mb.box((-6.8, 0.0, 5.5 + 3.4), (0.36, 0.36, 6.8), "MAT_Steel", count_key="wind_ground_rod")
        # 机舱流线分段、轮毂导流罩、冷却单元和测风桅杆。
        nac_z = hub_h + 2.0
        mb.box((0, 1.2, nac_z - 0.6), (8.6, 20.5, 8.2), "MAT_MetalWhite", tile=7.0, count_key="wind_nacelle")
        mb.box((0, 5.2, nac_z + 3.9), (5.8, 8.0, 2.2), "MAT_MetalWhite", tile=6.0, count_key="wind_nacelle_cap")
        mb.box((0, 12.2, nac_z - 0.2), (6.4, 4.6, 6.6), "MAT_Steel", tile=5.0, count_key="wind_nacelle_rear")
        mb.box((0, 1.8, nac_z + 4.7), (4.0, 6.8, 1.8), "MAT_Steel", tile=4.0, count_key="wind_gearbox_cooler")
        mb.sphere((0, -10.0, hub_h), (4.45, 5.2, 4.45), "MAT_MetalWhite", segs=18, rings=9, tile=8.0, count_key="wind_hub_spinner")
        mb.cyl_z(0, 7.0, nac_z + 4.0, nac_z + 10.0, 0.28, 0.18, "MAT_Steel", sides=6, count_key="wind_anemometer_mast")
        mb.box((0.5, 7.0, nac_z + 10.3), (2.8, 0.25, 0.24), "MAT_Steel", count_key="wind_anemometer_crossarm")
        mb.sphere((0, 7.0, nac_z + 10.4), (0.75, 0.75, 0.75), "MAT_PaintOrange", segs=8, rings=5, count_key="wind_anemometer_cup")
        mb.sphere((0, 2.0, nac_z + 5.25), 0.55, "MAT_BeaconRed", segs=8, rings=5, count_key="wind_aviation_light")
        for k in range(3):
            add_wind_blade(mb, (0.0, -10.4, hub_h), phase + k * 2 * math.pi / 3.0, radius, chord_scale=0.92 + (idx % 3) * 0.035)
    return gy


def build_wind_farm():
    mb = MeshBuilder("GEO_Windridge_TurbineFarm")
    # 全部位于南侧分水岭的迎风脊线上，朝向湾心可见。角度是绕湾心的方位。
    specs = [(57.0, 0.510, 164.0, 82.0, 0.21), (67.0, 0.535, 170.0, 87.0, 0.76), (78.0, 0.520, 174.0, 90.0, 1.38),
             (89.5, 0.545, 169.0, 86.0, 1.92), (101.0, 0.53, 165.0, 83.0, 2.46), (112.5, 0.515, 161.0, 80.0, 2.94)]
    for i, (deg, s, hubh, radius, phase) in enumerate(specs, 1):
        gx, gz = polar_town(math.radians(deg), s)
        fx, fz = bc.BAY_CX - gx, bc.BAY_CZ - gz
        rz = math.atan2(fx, fz)
        gy = add_wind_turbine(mb, i, gx, gz, rz, hubh, radius, phase)
        WIND_REPORT["turbines"].append({"id": f"wind_{i:02d}", "x": round(gx, 2), "z": round(gz, 2), "groundY": round(gy, 2),
                                         "hubHeight": hubh, "rotorRadius": radius, "yawTowardBay": round(rz, 5),
                                         "topY": round(gy + hubh + radius, 2)})
    obj = mb.finish(COL["45_风电场与小地标"])
    WIND_REPORT["counts"] = mb.counts
    return obj


build_wind_farm()


# ---------------------------------------------------------------------------
# 南湾村、北岬村：内湾两处小型聚落，保留中心小广场和石井。
# ---------------------------------------------------------------------------

VILLAGE_REPORT = {}


def add_village(mb, pad_id, count, seed, floors_choices, style="village"):
    rng = random.Random(seed)
    pad = PAD_BY_ID[pad_id]
    gx0, gz0 = pad["x"], pad["z"]
    rx, rzr, ang = pad["rx"], pad["rz"], pad["angle"]
    ca, sa = math.cos(ang), math.sin(ang)
    placed = []
    tries = 0
    while len(placed) < count and tries < 600:
        tries += 1
        q = 0.615 * math.sqrt(rng.random())
        aa = rng.random() * 2.0 * math.pi
        an, bn = q * math.cos(aa), q * math.sin(aa)
        dx = ca * an * rx - sa * bn * rzr
        dz = sa * an * rx + ca * bn * rzr
        gx, gz = gx0 + dx, gz0 + dz
        if math.hypot(gx - gx0, gz - gz0) < 64.0:
            continue
        width = rng.uniform(21.0, 31.0)
        depth = rng.uniform(15.0, 21.0)
        if any(math.hypot(gx - p["x"], gz - p["z"]) < (width + p["width"]) * 0.5 + 9.0 for p in placed):
            continue
        # 朝向湾心，带小角度自然偏转。
        fx, fz = bc.BAY_CX - gx, bc.BAY_CZ - gz
        fl = math.hypot(fx, fz)
        fx, fz = fx / fl, fz / fl
        tw = rng.uniform(-0.16, 0.16)
        fx, fz = fx * math.cos(tw) - fz * math.sin(tw), fx * math.sin(tw) + fz * math.cos(tw)
        rz = math.atan2(fx, fz)
        floors = rng.choice(floors_choices)
        wall = rng.choices(["MAT_PlasterCream", "MAT_PlasterPeach", "MAT_PlasterMint", "MAT_Stone"], weights=[.32, .30, .18, .20])[0]
        roof = "MAT_RoofTerracotta" if rng.random() < 0.78 else "MAT_RoofSlate"
        info = add_house(mb, gx, gz, rz, width, depth, floors, wall, roof, rng, style=style,
                         floor_h=4.0, roof_rise=rng.uniform(3.6, 5.1), trim_mat="MAT_ConcreteLight" if wall == "MAT_Stone" else "MAT_RailWhite")
        placed.append({"kind": style, "x": round(gx, 2), "z": round(gz, 2), "width": round(width, 2), "depth": round(depth, 2),
                       "floors": floors, "wall": wall, "roof": roof, "groundY": round(info["floorY"], 2)})
    # 小广场与水井，保持中心留白。
    by = pad["surfaceY"]
    mb.cyl_z(gx0, -gz0, by - 1.5, by + 0.45, 53.0, 53.0, "MAT_ConcreteLight", sides=32, count_key="village_plaza_disc")
    mb.cyl_z(gx0, -gz0, by + 0.45, by + 0.72, 34.0, 34.0, "MAT_Stone", sides=28, count_key="village_plaza_inlay")
    mb.cyl_z(gx0, -gz0, by + 0.45, by + 2.5, 7.0, 6.4, "MAT_Stone", sides=18, count_key="village_well_rim")
    mb.cyl_z(gx0, -gz0, by + 2.5, by + 2.58, 5.15, 5.15, "MAT_GlassDark", sides=18, count_key="village_well_water")
    for sx in (-1, 1):
        mb.cyl_z(gx0 + sx * 6.2, -gz0, by + 2.0, by + 11.5, 0.45, 0.33, "MAT_Wood", sides=8, count_key="village_well_post")
    mb.box((gx0, -gz0, by + 11.7), (16.0, 5.0, 0.65), "MAT_RoofTerracotta", rz=0.15, tile=5.0, count_key="village_well_roof")
    return placed


def build_villages():
    south = MeshBuilder("GEO_SouthBay_Village")
    south_list = add_village(south, "pad_south_village", 19, 77131, (1, 1, 2), style="village")
    south_obj = south.finish(COL["45_风电场与小地标"])
    north = MeshBuilder("GEO_NorthCape_Village")
    north_list = add_village(north, "pad_north_village", 15, 88432, (1, 1, 2), style="village")
    north_obj = north.finish(COL["45_风电场与小地标"])
    VILLAGE_REPORT["south"] = {"name": "南湾村", "center": [PAD_BY_ID["pad_south_village"]["x"], PAD_BY_ID["pad_south_village"]["z"]],
                                "surfaceY": PAD_BY_ID["pad_south_village"]["surfaceY"], "houses": south_list}
    VILLAGE_REPORT["north"] = {"name": "北岬村", "center": [PAD_BY_ID["pad_north_village"]["x"], PAD_BY_ID["pad_north_village"]["z"]],
                                "surfaceY": PAD_BY_ID["pad_north_village"]["surfaceY"], "houses": north_list}
    return south_obj, north_obj


build_villages()


# ---------------------------------------------------------------------------
# 防波堤、木质渔业栈桥和航标浮标。
# ---------------------------------------------------------------------------

HARBOR_EXTRA = {}


def catmull_path(ctrl, subdiv=8):
    pts = [Vector((float(p[0]), float(p[1]), 0)) for p in ctrl]
    if len(pts) < 2:
        return [(p.x, p.y) for p in pts]
    out = []
    for i in range(len(pts) - 1):
        p0 = pts[max(0, i - 1)]
        p1 = pts[i]
        p2 = pts[i + 1]
        p3 = pts[min(len(pts) - 1, i + 2)]
        for k in range(subdiv):
            t = k / float(subdiv)
            t2, t3 = t * t, t * t * t
            q = 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
            out.append((q.x, q.y))
    out.append((pts[-1].x, pts[-1].y))
    return out


def add_rubble_breakwater(mb, ctrl, crest_h, half_crest, half_bottom, subdiv=7, tile=30.0):
    pts = catmull_path(ctrl, subdiv)
    n = len(pts)
    profile = [(-half_bottom, -8.0), (-half_crest - 8.0, crest_h * 0.46), (-half_crest, crest_h),
               (half_crest, crest_h), (half_crest + 8.0, crest_h * 0.46), (half_bottom, -8.0)]
    verts, faces, uvs = [], [], []
    cum = [0.0]
    for i in range(1, n):
        cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    rows = []
    for i, (gx, gz) in enumerate(pts):
        a = pts[max(0, i - 1)]
        b = pts[min(n - 1, i + 1)]
        tx, tz = b[0] - a[0], b[1] - a[1]
        ln = math.hypot(tx, tz) or 1.0
        nx, nz = -tz / ln, tx / ln
        row = []
        for off, zz in profile:
            ggx, ggz = gx + nx * off, gz + nz * off
            row.append(len(verts))
            verts.append((ggx, -ggz, zz))
        rows.append(row)
    # 剖面各段带独立 UV，纹理沿堤轴与坡向连续。
    vcoord = [0.0]
    for k in range(len(profile) - 1):
        d = math.hypot(profile[k + 1][0] - profile[k][0], profile[k + 1][1] - profile[k][1])
        vcoord.append(vcoord[-1] + d / tile)
    for i in range(n - 1):
        for k in range(len(profile) - 1):
            a, b = rows[i][k], rows[i][k + 1]
            c, d = rows[i + 1][k + 1], rows[i + 1][k]
            faces.append((a, b, c, d))
            u0, u1 = cum[i] / tile, cum[i + 1] / tile
            uvs.append([(u0, vcoord[k]), (u0, vcoord[k + 1]), (u1, vcoord[k + 1]), (u1, vcoord[k])])
        # 端部两侧三角形封口。
    for row in (rows[0], rows[-1]):
        for k in range(1, len(profile) - 2):
            tri = (row[0], row[k], row[k + 1])
            faces.append(tri if row is rows[0] else tuple(reversed(tri)))
            uvs.append([(verts[idx][0] / tile, verts[idx][2] / tile) for idx in (faces[-1])])
    mb.raw(verts, faces, "MAT_ShoreRock", uvs, smooth=True, count_key="breakwater_rubble_armor")
    return pts, crest_h


def add_nav_beacon(mb, gx, gz, base_y, color="red", height=15.0, big=False, count_key="beacon"):
    """防波堤头的固定灯桩。原点在堤顶，便于记录坐标。"""
    by = -gz
    r0, r1 = (3.8, 2.2) if big else (2.9, 1.55)
    band = "MAT_RedPaint" if color == "red" else "MAT_BeaconGreen"
    mb.cyl_z(gx, by, base_y - 0.8, base_y + 1.6, r0 + 0.9, r0 + 0.6, "MAT_ConcreteLight", sides=16, count_key=count_key + "_plinth")
    mb.cyl_z(gx, by, base_y + 1.6, base_y + height, r0, r1, "MAT_MetalWhite", sides=16, tile=5.0, count_key=count_key + "_tower")
    mb.cyl_z(gx, by, base_y + height * 0.62, base_y + height * 0.62 + 2.0, r0 * 0.68 + 0.18, r0 * 0.65 + 0.18, band, sides=16, count_key=count_key + "_band")
    mb.cyl_z(gx, by, base_y + height, base_y + height + 0.9, r1 + 1.05, r1 + 1.05, "MAT_Steel", sides=16, count_key=count_key + "_gallery")
    mb.cyl_z(gx, by, base_y + height + 0.9, base_y + height + 3.8, r1 * 0.72, r1 * 0.72, "MAT_LighthouseLens", sides=14, count_key=count_key + "_lantern")
    mb.cyl_z(gx, by, base_y + height + 3.8, base_y + height + 6.2, r1 * 1.1, 0.28, band, sides=14, count_key=count_key + "_cape")
    mb.sphere((gx, by, base_y + height + 6.1), 0.63 if not big else 0.86, band, segs=10, rings=6, count_key=count_key + "_topmark")


def build_breakwaters():
    mb = MeshBuilder("GEO_Breakwaters_RubbleMound")
    north_s = polar_town(2 * math.pi - 2.67, 0.019)
    south_s = polar_town(2.69, 0.020)
    north = [north_s, (north_s[0] + 280, north_s[1] + 5), (-4210, -2060), (-3720, -1830), (-3260, -1400), (-2920, -970), (-2785, -790)]
    south = [south_s, (south_s[0] + 268, south_s[1] + 12), (-4380, 2670), (-3930, 2470), (-3510, 2140), (-3130, 1690), (-2805, 1230)]
    crest = 13.2
    npts, _ = add_rubble_breakwater(mb, north, crest, 8.5, 31.0)
    spts, _ = add_rubble_breakwater(mb, south, crest, 8.5, 31.0)
    obj = mb.finish(COL["30_港口与码头"])
    # 堤顶混凝土巡查道，略高于抛石，显出一条利落的弧线。
    cw = MeshBuilder("GEO_Breakwater_CrestWalk")
    for pts in (npts, spts):
        verts, faces, uvs = [], [], []
        cum = [0.0]
        for i in range(len(pts)):
            if i:
                cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
            a, b = pts[max(0, i - 1)], pts[min(len(pts) - 1, i + 1)]
            tx, tz = b[0] - a[0], b[1] - a[1]
            ln = math.hypot(tx, tz) or 1.0
            nx, nz = -tz / ln, tx / ln
            for sgn in (-1, 1):
                verts.append((pts[i][0] + sgn * nx * 3.4, -(pts[i][1] + sgn * nz * 3.4), crest + 0.52))
        for i in range(len(pts) - 1):
            a = i * 2
            faces.append((a, a + 2, a + 3, a + 1))
            uvs.append([(cum[i] / 8.0, 0), (cum[i + 1] / 8.0, 0), (cum[i + 1] / 8.0, 0.85), (cum[i] / 8.0, 0.85)])
        cw.raw(verts, faces, "MAT_ConcreteLight", uvs, smooth=False, count_key="breakwater_crest_walk")
    cw.finish(COL["30_港口与码头"])
    nav = MeshBuilder("GEO_Breakwater_Beacons")
    add_nav_beacon(nav, npts[-1][0], npts[-1][1], crest + 0.4, "green", 15.5)
    add_nav_beacon(nav, spts[-1][0], spts[-1][1], crest + 0.4, "red", 17.5, big=True)
    nav.finish(COL["30_港口与码头"])
    HARBOR_EXTRA["breakwaters"] = {
        "north": {"name": "北防波堤", "crestY": crest + 0.5, "controlPoints": [[round(p[0], 2), round(p[1], 2)] for p in north],
                  "head": [round(npts[-1][0], 2), round(npts[-1][1], 2)], "beacon": "green"},
        "south": {"name": "南防波堤", "crestY": crest + 0.5, "controlPoints": [[round(p[0], 2), round(p[1], 2)] for p in south],
                  "head": [round(spts[-1][0], 2), round(spts[-1][1], 2)], "beacon": "red"},
    }
    return obj


def add_fixed_ribbon(mb, pts, width, top_z, mat, tile=6.0, count_key="pier_deck"):
    n = len(pts)
    verts, faces, uvs = [], [], []
    dist = 0.0
    prev = None
    for i, (gx, gz) in enumerate(pts):
        a, b = pts[max(0, i - 1)], pts[min(n - 1, i + 1)]
        tx, tz = b[0] - a[0], b[1] - a[1]
        ln = math.hypot(tx, tz) or 1.0
        nx, nz = -tz / ln, tx / ln
        if prev:
            dist += math.hypot(gx - prev[0], gz - prev[1])
        prev = (gx, gz)
        for sgn in (-1, 1):
            verts.append((gx + sgn * nx * width / 2, -(gz + sgn * nz * width / 2), top_z))
        for k in range(2):
            pass
    for i in range(n - 1):
        a = i * 2
        faces.append((a, a + 1, a + 3, a + 2))
        u0 = sum(math.hypot(pts[j + 1][0] - pts[j][0], pts[j + 1][1] - pts[j][1]) for j in range(i)) / tile
        u1 = u0 + math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) / tile
        uvs.append([(u0, 0), (u0, width / tile), (u1, width / tile), (u1, 0)])
    mb.raw(verts, faces, mat, uvs, smooth=False, count_key=count_key)


def add_timber_pier(mb, theta, start_s, length_m, width=18.0, name="pier"):
    th = theta
    # 从岸边陆侧沿径向指向湾心。
    er = np.array([math.cos(th), math.sin(th)])
    r0 = float(bc.base_land_fields(np.array([bc.BAY_CX + 7000 * er[0]]), np.array([bc.BAY_CZ + 7000 * er[1]]))[0][0])
    _, _, _, _, thick, rmid, _ = bc.base_land_fields(np.array([bc.BAY_CX + 7000 * er[0]]), np.array([bc.BAY_CZ + 7000 * er[1]]))
    r_start = float(rmid - float(thick) / 2) + start_s
    L = length_m
    n = max(12, int(L / 12.0))
    pts = []
    for i in range(n + 1):
        t = i / float(n)
        r = r_start - t * L
        pts.append((bc.BAY_CX + r * math.cos(th), bc.BAY_CZ + r * math.sin(th)))
    deck_y = 5.9
    add_fixed_ribbon(mb, pts, width, deck_y, "MAT_Wood", tile=6.0, count_key="timber_pier_deck")
    # 端部横向扩展成 T 字钓鱼平台。
    ex, ez = pts[-1]
    nx, nz = -math.sin(th), math.cos(th)
    tx, tz = -math.cos(th), -math.sin(th)
    platform_pts = [(ex + nx * 21 + tx * (-6), ez + nz * 21 + tz * (-6)), (ex + nx * 21 + tx * 28, ez + nz * 21 + tz * 28),
                    (ex - nx * 21 + tx * 28, ez - nz * 21 + tz * 28), (ex - nx * 21 + tx * (-6), ez - nz * 21 + tz * (-6)),
                    (ex + nx * 21 + tx * (-6), ez + nz * 21 + tz * (-6))]
    add_fixed_ribbon(mb, platform_pts, 0.01, deck_y + 0.03, "MAT_Wood", tile=6.0, count_key="timber_pier_head")
    # 重铺头部甲板：用稍宽的短带，保证纹理朝切向。
    head_a=(ex+nx*18.5-tx*4, ez+nz*18.5-tz*4); head_b=(ex+nx*18.5+tx*26,ez+nz*18.5+tz*26)
    mb.box(((head_a[0]+head_b[0])/2 - nx*0.0, -(head_a[1]+head_b[1])/2, deck_y+0.02), (width*2.22, 32.0, 0.42), "MAT_Wood", rz=math.atan2(-nz, nx)+math.pi/2, tile=5.0, count_key="timber_pier_head_deck")
    # 木桩、横担与护栏。
    for i, (gx, gz) in enumerate(pts):
        a, b = pts[max(0, i - 1)], pts[min(n - 1, i + 1)]
        dx, dz = b[0] - a[0], b[1] - a[1]
        ll = math.hypot(dx, dz) or 1.0
        px, pz = -dz / ll, dx / ll
        if i % 2 == 0 or i == len(pts) - 1:
            for sgn in (-1, 1):
                xx, zz = gx + sgn * px * (width / 2 - 0.9), gz + sgn * pz * (width / 2 - 0.9)
                mb.cyl_z(xx, -zz, -9.0, deck_y + 2.65, 0.95, 0.82, "MAT_Wood", sides=8, tile=5.0, count_key="timber_pier_pile")
            mb.box((gx, -gz, deck_y - 0.25), (width + 3.5, 1.6, 1.2), "MAT_Wood", rz=math.atan2(-pz, px) + math.pi / 2, tile=4.0, count_key="timber_pier_crosshead")
            # 护栏横梁连接每根立柱。
            if i + 2 <= len(pts) - 1:
                for sgn in (-1, 1):
                    a0 = Vector((gx + sgn * px * (width / 2 - 0.9), -(gz + sgn * pz * (width / 2 - 0.9)), deck_y + 2.45))
                    bq = pts[i + 2]
                    b0 = Vector((bq[0] + sgn * px * (width / 2 - 0.9), -(bq[1] + sgn * pz * (width / 2 - 0.9)), deck_y + 2.45))
                    mb.cyl(a0, b0, 0.38, 0.38, "MAT_Wood", sides=6, tile=5.0, count_key="timber_pier_rail")
    # 岸边登陆坡道：混凝土台座从沙岸上嵌入，木栈桥自其伸出。
    start_x, start_z = pts[0]
    gy = max(deck_y + 1.0, ground(start_x + math.cos(th) * (start_s + 1), start_z + math.sin(th) * (start_s + 1)))
    mb.box((start_x, -start_z, (gy + deck_y) / 2 - 0.7), (width + 6.0, 18.0, max(2.0, gy - deck_y + 1.4)), "MAT_ConcreteLight", rz=math.atan2(-math.sin(th), math.cos(th)) + math.pi/2, tile=6.0, count_key="timber_pier_landing")
    return {"name": name, "start": [round(start_x, 2), round(start_z, 2)], "end": [round(ex, 2), round(ez, 2)], "length": length_m, "width": width, "deckY": deck_y}


def build_piers():
    mb = MeshBuilder("GEO_TimberPiers")
    reports = []
    reports.append(add_timber_pier(mb, 2.03, 42.0, 285.0, 18.0, name="南湾渔码头"))
    reports.append(add_timber_pier(mb, -1.80, 38.0, 260.0, 17.0, name="北岬渔码头"))
    # 月港镇西南角的旧木栈桥，从码头南侧岸线伸出，和混凝土集装箱港形成材质对比。
    reports.append(add_timber_pier(mb, 2.76, 26.0, 235.0, 16.0, name="月港老栈桥"))
    obj = mb.finish(COL["30_港口与码头"])
    HARBOR_EXTRA["piers"] = reports
    return obj


def build_buoys():
    mb = MeshBuilder("GEO_AnchorageMarkerBuoys")
    cx, cz = 6400.0, 2300.0
    radius = 1050.0
    reports = []
    for k in range(10):
        ang = 2 * math.pi * k / 10.0 + 0.12
        gx = cx + radius * math.cos(ang)
        gz = cz + radius * math.sin(ang)
        red = (k % 2 == 0)
        mainmat = "MAT_RedPaint" if red else "MAT_BeaconGreen"
        # 浮体、防撞护舷、锥形顶罩、格构灯架与顶标。
        mb.sphere((gx, -gz, 0.45), (3.5, 3.5, 2.25), mainmat, segs=16, rings=8, count_key="buoy_float")
        mb.cyl_z(gx, -gz, -0.8, 2.1, 3.65, 3.65, "MAT_Steel", sides=16, count_key="buoy_bumper")
        mb.cyl_z(gx, -gz, 1.55, 5.7, 2.75, 0.95, mainmat, sides=14, count_key="buoy_daymark")
        mb.cyl_z(gx, -gz, 2.25, 2.95, 2.9, 2.9, "MAT_RailWhite", sides=16, count_key="buoy_reflective_band")
        for a in range(4):
            aa = 2 * math.pi * a / 4 + math.pi / 4
            mb.cyl((gx + 1.15 * math.cos(aa), -gz + 1.15 * math.sin(aa), 5.5), (gx + 0.42 * math.cos(aa), -gz + 0.42 * math.sin(aa), 10.3), 0.17, 0.13, "MAT_Steel", sides=5, count_key="buoy_lattice_leg")
        for zz, rr in ((6.5, 0.98), (8.0, 0.77), (9.5, 0.56)):
            mb.cyl_z(gx, -gz, zz - 0.09, zz + 0.09, rr + 0.13, rr + 0.13, "MAT_Steel", sides=12, caps=False, count_key="buoy_lattice_ring")
        mb.cyl_z(gx, -gz, 10.1, 11.4, 0.7, 0.55, mainmat, sides=10, count_key="buoy_topmark_body")
        mb.cyl_z(gx, -gz, 11.4, 13.4, 0.55, 0.04, mainmat, sides=10, count_key="buoy_topmark_cone")
        mb.sphere((gx, -gz, 10.45), 0.55, "MAT_BeaconRed" if red else "MAT_BeaconGreen", segs=10, rings=6, count_key="buoy_light")
        reports.append({"id": f"buoy_{k+1:02d}", "x": round(gx, 2), "z": round(gz, 2), "color": "red" if red else "green", "anchorY": 0.0})
    obj = mb.finish(COL["70_近海浮标"])
    HARBOR_EXTRA["buoys"] = {"center": [cx, cz], "ringRadius": radius, "list": reports}
    return obj


build_breakwaters()
build_piers()
build_buoys()


# ---------------------------------------------------------------------------
# 植被：低模针叶与阔叶树按材质合并为两个网格，控制 draw call 与三角面。
# ---------------------------------------------------------------------------

VEGETATION_REPORT = {}


def airbase_q(gx, gz):
    dx, dz = gx - bc.AIRBASE_CENTER[0], gz - bc.AIRBASE_CENTER[1]
    tx, tz = bc.AIRBASE_TANGENT
    px, pz = bc.AIRBASE_PERP
    u = dx * tx + dz * tz
    v = dx * px + dz * pz
    return (abs(u / (bc.AIRBASE_HALF_LENGTH + 120.0)) ** 4 + abs(v / (bc.AIRBASE_HALF_WIDTH + 120.0)) ** 4) ** 0.25


def slope_at(gx, gz, d=11.0):
    hx0, hx1 = ground(gx - d, gz), ground(gx + d, gz)
    hz0, hz1 = ground(gx, gz - d), ground(gx, gz + d)
    return math.hypot((hx1 - hx0) / (2 * d), (hz1 - hz0) / (2 * d))


def add_conifer_lowpoly(mb, gx, gz, gy, height, radius, mat, rng, tint=0):
    n = 7
    rot = rng.random() * 2 * math.pi
    tiers = [(0.015, 0.58, 1.0), (0.30, 0.82, 0.72), (0.56, 1.0, 0.48)]
    for frac_bot, frac_top, rad_k in tiers:
        zb = gy + height * frac_bot
        zt = gy + height * frac_top
        ring = []
        for i in range(n):
            a = rot + 2 * math.pi * i / n + (0.07 if frac_bot > 0.1 else 0.0)
            rr = radius * rad_k * (1.0 + 0.045 * math.sin(i * 3.1 + frac_top * 11.0))
            ring.append((gx + rr * math.cos(a), -gz + rr * math.sin(a), zb))
        apex = (gx, -gz, zt)
        verts = ring + [apex]
        faces = []
        for i in range(n):
            # 顶点朝外，坡面同时向上；底口开放，由双面材质承接仰视。
            faces.append((i, (i + 1) % n, n))
        mb.raw(verts, faces, mat, smooth=False, count_key="conifer_tier")


def add_broadleaf_lowpoly(mb, gx, gz, gy, height, radius, mat, rng, trunk_mat="MAT_Trunk"):
    n = 6
    rot = rng.random() * 2 * math.pi
    # 六棱树干，上下半径不同且无底盖，树冠会遮住顶部。
    ringb, ringt = [], []
    for i in range(n):
        a = rot + 2 * math.pi * i / n
        rb = radius * 0.15
        rt = radius * 0.10
        ringb.append((gx + rb * math.cos(a), -gz + rb * math.sin(a), gy - 1.0))
        ringt.append((gx + rt * math.cos(a), -gz + rt * math.sin(a), gy + height * 0.68))
    verts = ringb + ringt
    faces = [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)]
    mb.raw(verts, faces, trunk_mat, smooth=True, count_key="broadleaf_trunk")
    # 两团略错开的低模树冠，比一个球更像阔叶树。
    cz = gy + height * 0.69
    mb.sphere((gx, -gz, cz), (radius, radius, height * 0.34), mat, segs=7, rings=5, tile=6.0, count_key="broadleaf_crown")
    a = rng.random() * 2 * math.pi
    mb.sphere((gx + radius * 0.48 * math.cos(a), -gz + radius * 0.48 * math.sin(a), cz - height * 0.11),
              (radius * 0.68, radius * 0.68, height * 0.25), mat, segs=6, rings=4, tile=6.0, count_key="broadleaf_lobe")


def build_vegetation():
    rng = random.Random(30517)
    houses = list(TOWN_REPORT["houses"])
    for vs in ("south", "north"):
        houses.extend(VILLAGE_REPORT[vs]["houses"])
    pad_centers = [(p["x"], p["z"], p.get("rx", p.get("radius", 200))) for p in PADS]
    def excluded(gx, gz):
        if airbase_q(gx, gz) < 1.46:
            return True
        if near_quay(gx, gz, 135.0):
            return True
        hall = PAD_BY_ID["pad_townhall"]
        if math.hypot(gx - hall["x"], gz - hall["z"]) < 238.0:
            return True
        for cx, cz, rr in pad_centers:
            if rr > 300 and math.hypot(gx - cx, gz - cz) < 92.0:
                return True
        for h in houses:
            if abs(gx - h["x"]) < 32 and abs(gz - h["z"]) < 32 and math.hypot(gx - h["x"], gz - h["z"]) < max(h["width"], h["depth"]) * 0.70 + 12.0:
                return True
        for w in WIND_REPORT["turbines"]:
            if math.hypot(gx - w["x"], gz - w["z"]) < 28.0:
                return True
        return False
    con = MeshBuilder("GEO_Forest_Conifer")
    broad = MeshBuilder("GEO_Forest_Broadleaf")
    con_placed = []
    broad_placed = []
    target_con, target_broad = 1880, 360
    attempts = 0
    max_attempts = 90000
    # 针叶林倾向中高坡，低频密度场留下林间草坡与岩脊。
    while len(con_placed) < target_con and attempts < max_attempts:
        attempts += 1
        gx = rng.uniform(-9200.0, 6700.0)
        gz = rng.uniform(-9300.0, 9300.0)
        _, _, _, _, sg = bc.raw_fields(np.array([gx]), np.array([gz]))
        if float(sg[0]) < 0.06 or float(sg[0]) > 0.955:
            continue
        # 仅主岛，礁岛不铺树。
        _, _, _, _, _, _, fm = bc.base_land_fields(np.array([gx]), np.array([gz]))
        if float(fm[0]) < 18.0:
            continue
        hv = ground(gx, gz)
        if hv < 32.0 or hv > 690.0:
            continue
        sl = slope_at(gx, gz)
        if sl > 1.42:
            continue
        # 低地小镇背后保留开阔草甸，森林主要贴在85m以上的山腰。
        density = 0.12 + 0.72 * float(bc.smoothstep(55.0, 165.0, hv)) * (1.0 - 0.75 * float(bc.smoothstep(520.0, 720.0, hv)))
        density *= 0.70 + 0.30 * math.sin(gx / 760.0 + 0.4) * math.cos(gz / 650.0 + 1.7)
        density *= 1.0 - 0.78 * (1.0 - float(bc.smoothstep(0.054, 0.095, float(sg[0]))))
        if rng.random() > max(0.025, density):
            continue
        if excluded(gx, gz):
            continue
        # 疏密竞争，避免大片均匀铺点。
        htree = rng.uniform(22.0, 39.0) * (1.0 + 0.10 * math.sin(gx / 430.0 + gz / 370.0))
        rtree = rng.uniform(5.4, 8.6) * (htree / 30.0)
        mat = rng.choices(["MAT_FoliageDark", "MAT_FoliageMid", "MAT_FoliageDark", "MAT_FoliageMid"], weights=[.42, .31, .16, .11])[0]
        add_conifer_lowpoly(con, gx, gz, hv, htree, rtree, mat, rng)
        con_placed.append((gx, gz, hv, htree, rtree))
    attempts = 0
    while len(broad_placed) < target_broad and attempts < 50000:
        attempts += 1
        gx = rng.uniform(-8600.0, 5200.0)
        gz = rng.uniform(-8600.0, 9000.0)
        hv = ground(gx, gz)
        if hv < 20.0 or hv > 490.0:
            continue
        _, _, _, _, sg = bc.raw_fields(np.array([gx]), np.array([gz]))
        if float(sg[0]) < 0.065 or float(sg[0]) > 0.92:
            continue
        _, _, _, _, _, _, fm = bc.base_land_fields(np.array([gx]), np.array([gz]))
        if float(fm[0]) < 25.0:
            continue
        sl = slope_at(gx, gz)
        if sl > 1.05:
            continue
        if excluded(gx, gz):
            continue
        # 靠近镇区、村落和林缘的阔叶树带一点暖绿。
        density = 0.28 * math.exp(-((hv - 150.0) / 180.0) ** 2) + 0.10
        if rng.random() > density:
            continue
        ht = rng.uniform(15.0, 26.0)
        rr = rng.uniform(7.0, 11.5)
        mat = rng.choice(["MAT_FoliageMid", "MAT_FoliageLight", "MAT_FoliageMid", "MAT_FoliageDark"])
        add_broadleaf_lowpoly(broad, gx, gz, hv, ht, rr, mat, rng)
        broad_placed.append((gx, gz, hv, ht, rr))
    con_obj = con.finish(COL["50_植被与田野"])
    broad_obj = broad.finish(COL["50_植被与田野"])
    VEGETATION_REPORT.update({"conifer_count": len(con_placed), "broadleaf_count": len(broad_placed),
                              "conifer_vertex_count": len(con.verts), "broadleaf_vertex_count": len(broad.verts),
                              "conifer_materials": con.mats, "broadleaf_materials": broad.mats,
                              "method": "每棵树低模实体几何，同材质合并为两个网格；非硬件实例"})
    return con_obj, broad_obj


build_vegetation()


# ---------------------------------------------------------------------------
# 两种原创近防炮。原型位于世界原点，局部 +Z 向上、+Y（Blender）为炮口前向。
# 默认 glTF 轴变换后，游戏坐标为 +Y 向上、炮口朝 -Z；整体绕竖轴旋转即改变朝向。
# ---------------------------------------------------------------------------

CIWS_REPORT = {"types": [], "deployments": []}


def bolt_ring(mb, cx, cy, z0, z1, radius, count, rbolt, mat="MAT_Steel", phase=0.0, count_key="ring_bolt"):
    for i in range(count):
        aa = phase + 2.0 * math.pi * i / count
        mb.cyl_z(cx + radius * math.cos(aa), cy + radius * math.sin(aa), z0, z1, rbolt, rbolt, mat, sides=6, caps=True, smooth=False, count_key=count_key)


def build_ciws_type_a():
    mb = MeshBuilder("CIWS_Type_A")
    # 混凝土垫座、钢制回转支承与四组展开驻锄。
    mb.cyl_z(0, 0, 0.0, 0.20, 2.20, 2.12, "MAT_ConcreteLight", sides=12, caps=True, smooth=False, tile=4.0, count_key="ciws_a_foundation")
    mb.cyl_z(0, 0, 0.20, 0.43, 1.86, 1.82, "MAT_Steel", sides=24, caps=True, smooth=True, tile=4.0, count_key="ciws_a_ground_ring")
    mb.cyl_z(0, 0, 0.43, 0.87, 1.52, 1.37, "MAT_Olive", sides=24, caps=True, smooth=True, tile=4.0, count_key="ciws_a_pedestal")
    mb.cyl_z(0, 0, 0.87, 1.07, 1.27, 1.34, "MAT_Steel", sides=24, caps=True, smooth=True, tile=4.0, count_key="ciws_a_slew_bearing")
    bolt_ring(mb, 0, 0, 0.43, 0.53, 1.62, 16, 0.10, "MAT_Steel", 0.11, "ciws_a_anchor_bolt")
    bolt_ring(mb, 0, 0, 1.07, 1.19, 1.16, 18, 0.075, "MAT_Steel", 0.05, "ciws_a_bearing_bolt")
    for k in range(4):
        ang = math.pi / 4.0 + k * math.pi / 2.0
        ca, sa = math.cos(ang), math.sin(ang)
        mb.box((ca * 1.70, sa * 1.70, 0.56), (3.05, 0.36, 0.30), "MAT_Olive", rz=ang, tile=4.0, count_key="ciws_a_outrigger_arm")
        mb.box((ca * 1.02, sa * 1.02, 0.78), (0.70, 0.58, 0.38), "MAT_Steel", rz=ang, tile=4.0, count_key="ciws_a_outrigger_clamp")
        mb.cyl_z(ca * 3.02, sa * 3.02, 0.0, 0.50, 0.56, 0.54, "MAT_Steel", sides=14, caps=True, tile=4.0, count_key="ciws_a_jack_foot")
        mb.cyl_z(ca * 3.02, sa * 3.02, 0.50, 1.16, 0.23, 0.20, "MAT_Steel", sides=12, caps=True, count_key="ciws_a_leveling_jack")
        mb.cyl_z(ca * 3.02, sa * 3.02, 1.16, 1.32, 0.37, 0.37, "MAT_Navy", sides=12, caps=True, count_key="ciws_a_jack_handle_hub")
        mb.box((ca * 3.02 + sa * 0.31, sa * 3.02 - ca * 0.31, 1.29), (0.12, 0.68, 0.12), "MAT_Navy", rz=ang + 0.0, count_key="ciws_a_jack_handle")
        mb.cyl_z(ca * 3.02, sa * 3.02, 1.31, 1.40, 0.13, 0.13, "MAT_PaintOrange", sides=8, count_key="ciws_a_jack_marker")
    # 下炮塔的十二边形装甲转台。
    mb.cyl_z(0, -0.02, 1.07, 1.24, 1.12, 1.20, "MAT_Navy", sides=12, caps=True, smooth=False, count_key="ciws_a_turret_skirt")
    mb.cyl_z(0, -0.03, 1.24, 2.27, 1.11, 1.03, "MAT_Olive", sides=12, caps=True, smooth=False, tile=4.0, count_key="ciws_a_turret_core")
    mb.cyl_z(0, -0.03, 2.27, 2.37, 1.00, 0.89, "MAT_Olive", sides=12, caps=True, smooth=False, tile=4.0, count_key="ciws_a_turret_cap")
    # 正面装甲块与警示条、铆钉。
    mb.box((0, 1.045, 1.68), (1.18, 0.22, 0.78), "MAT_Olive", tile=4.0, count_key="ciws_a_front_glacis")
    mb.box((0, 1.165, 1.43), (0.94, 0.09, 0.24), "MAT_Hazard", tile=2.4, count_key="ciws_a_hazard_band")
    for sx in (-1, 1):
        for zz in (1.52, 1.84):
            mb.sphere((sx * 0.43, 1.17, zz), 0.055, "MAT_Steel", segs=6, rings=4, count_key="ciws_a_armor_rivet")
        # 侧裙反应装甲盒。
        mb.box((sx * 1.00, 0.06, 1.67), (0.28, 1.36, 0.90), "MAT_Olive", tile=4.0, count_key="ciws_a_side_armor")
        mb.box((sx * 1.15, 0.07, 1.67), (0.12, 1.08, 0.58), "MAT_Navy", tile=4.0, count_key="ciws_a_side_panel")
        for yy in (-0.34, 0.07, 0.48):
            mb.sphere((sx * 1.17, yy, 1.88), 0.052, "MAT_Steel", segs=6, rings=4, count_key="ciws_a_side_bolt")
    # 左侧外挂供弹鼓，端盖、加强箍与锁紧机构。
    mb.cyl((-1.96, -0.25, 1.55), (-0.64, -0.25, 1.55), 0.57, 0.57, "MAT_Olive", sides=24, caps=True, smooth=True, tile=4.0, count_key="ciws_a_ammo_drum")
    mb.cyl((-2.02, -0.25, 1.55), (-1.92, -0.25, 1.55), 0.605, 0.605, "MAT_Steel", sides=24, caps=True, smooth=True, tile=4.0, count_key="ciws_a_drum_endcap")
    mb.cyl((-2.075, -0.25, 1.55), (-2.02, -0.25, 1.55), 0.24, 0.19, "MAT_Steel", sides=14, caps=True, count_key="ciws_a_drum_hub")
    for xx in (-1.75, -1.39, -1.03, -0.72):
        mb.cyl((xx - 0.055, -0.25, 1.55), (xx + 0.055, -0.25, 1.55), 0.592, 0.592, "MAT_Navy", sides=24, caps=False, count_key="ciws_a_drum_rib")
    mb.cyl((-1.545, -0.25, 1.55), (-1.475, -0.25, 1.55), 0.595, 0.595, "MAT_PaintOrange", sides=24, caps=False, count_key="ciws_a_drum_id_band")
    mb.box((-1.37, -0.25, 2.16), (0.52, 0.52, 0.18), "MAT_Steel", tile=3.0, count_key="ciws_a_drum_latch")
    # 右侧光电/火控电子箱及把手。
    mb.box((1.06, -0.22, 1.78), (0.60, 1.02, 0.82), "MAT_Navy", tile=4.0, count_key="ciws_a_avionics_box")
    mb.box((1.14, -0.22, 2.22), (0.36, 0.66, 0.11), "MAT_Steel", tile=3.0, count_key="ciws_a_avionics_lid")
    for yy in (-0.51, 0.07):
        mb.sphere((1.37, yy, 1.93), 0.065, "MAT_Steel", segs=7, rings=4, count_key="ciws_a_avionics_latch")
    for zz in (1.43, 1.56, 1.69):
        mb.box((1.22, -0.92 - 0.0 * zz, zz), (0.42, 0.08, 0.055), "MAT_RubberDark", count_key="ciws_a_avionics_vent")
    # 左侧的圆形搜索雷达罩，短桅、密封圈、侧面小凸包与警示灯。
    mb.cyl_z(-0.34, -0.38, 2.28, 2.64, 0.42, 0.32, "MAT_Olive", sides=20, caps=True, tile=4.0, count_key="ciws_a_radome_mount")
    mb.cyl_z(-0.34, -0.38, 2.62, 2.72, 0.47, 0.47, "MAT_Steel", sides=24, caps=True, smooth=True, count_key="ciws_a_radome_collar")
    mb.sphere((-0.34, -0.38, 3.14), (0.59, 0.59, 0.61), "MAT_MetalWhite", segs=24, rings=14, tile=5.0, count_key="ciws_a_radome")
    mb.cyl_z(-0.34, -0.38, 3.125, 3.155, 0.594, 0.594, "MAT_Navy", sides=24, caps=False, count_key="ciws_a_radome_seam")
    mb.sphere((-0.34, -0.38, 3.752), 0.075, "MAT_BeaconRed", segs=8, rings=5, count_key="ciws_a_radome_beacon")
    # 右侧小型光电跟踪球与安装架。
    mb.box((0.53, 0.25, 2.39), (0.66, 0.58, 0.30), "MAT_Olive", tile=3.0, count_key="ciws_a_eo_base")
    mb.sphere((0.53, 0.33, 2.68), 0.29, "MAT_GlassDark", segs=18, rings=10, count_key="ciws_a_eo_ball")
    mb.cyl((0.53, 0.54, 2.68), (0.53, 0.64, 2.69), 0.19, 0.18, "MAT_Navy", sides=16, caps=True, smooth=True, count_key="ciws_a_eo_lens_hood")
    mb.cyl((0.53, 0.63, 2.69), (0.53, 0.66, 2.69), 0.135, 0.135, "MAT_GlassDark", sides=16, caps=True, smooth=True, count_key="ciws_a_eo_lens")
    mb.cyl((0.57, -0.56, 2.0), (0.65, -0.69, 3.84), 0.045, 0.02, "MAT_Steel", sides=6, caps=True, count_key="ciws_a_antenna_whip")
    # 右侧俯仰耳轴支座与外露轴盖。
    for sx in (-1, 1):
        mb.box((sx * 0.63, 0.02, 2.23), (0.19, 0.80, 0.70), "MAT_Olive", tile=3.0, count_key="ciws_a_trunnion_cheek")
        mb.cyl((sx * 0.74, 0.08, 2.23), (sx * 0.83, 0.08, 2.23), 0.30, 0.27, "MAT_Navy", sides=16, caps=True, smooth=True, count_key="ciws_a_trunnion_cap")
        mb.cyl((sx * 0.83, 0.08, 2.23), (sx * 0.86, 0.08, 2.23), 0.105, 0.095, "MAT_Steel", sides=8, caps=True, count_key="ciws_a_trunnion_bolt")
    # 七管转管炮：俯仰枢轴在耳轴中心，炮管组朝 +Y 并微微上抬。
    pivot = Vector((0.28, 0.02, 2.22))
    elev = 0.142
    with mb.transform(Matrix.Translation(pivot) @ Matrix.Rotation(elev, 4, "X")):
        mb.box((0, 0.00, 0.02), (0.92, 1.24, 0.80), "MAT_Olive", tile=4.0, count_key="ciws_a_gun_receiver")
        mb.box((0, -0.04, 0.42), (0.68, 0.76, 0.16), "MAT_Steel", tile=3.0, count_key="ciws_a_gun_top_cover")
        mb.box((0, -0.68, 0.05), (0.76, 0.20, 0.68), "MAT_Navy", tile=3.0, count_key="ciws_a_receiver_backplate")
        bolt_ring(mb, 0, 0, 0, 0, 0, 0, 0) if False else None
        for sx in (-1, 1):
            for sz in (-0.21, 0.21):
                mb.sphere((sx * 0.466, -0.33, 0.02 + sz), 0.065, "MAT_Steel", segs=6, rings=4, count_key="ciws_a_receiver_bolt")
        mb.cyl((0, 0.60, 0.02), (0, 1.70, 0.02), 0.48, 0.43, "MAT_Steel", sides=24, caps=True, smooth=True, tile=3.0, count_key="ciws_a_rotor_housing")
        for yy in (0.66, 0.82, 1.40, 1.58, 1.69):
            rr = 0.50 if yy < 1.0 else 0.448
            mb.cyl((0, yy - 0.045, 0.02), (0, yy + 0.045, 0.02), rr, rr, "MAT_Navy", sides=24, caps=False, smooth=True, count_key="ciws_a_rotor_band")
        mb.cyl((0, 1.70, 0.02), (0, 1.79, 0.02), 0.36, 0.35, "MAT_Steel", sides=24, caps=True, smooth=True, count_key="ciws_a_rotor_face")
        # 七个独立炮管绕炮轴均布，每个有自身炮口箍。
        for k in range(7):
            aa = 2 * math.pi * k / 7.0 + 0.22
            bx, bz = 0.232 * math.cos(aa), 0.232 * math.sin(aa) + 0.02
            mb.cyl((bx, 1.74, bz), (bx, 4.28, bz), 0.085, 0.082, "MAT_Steel", sides=10, caps=True, smooth=True, tile=2.5, count_key="ciws_a_barrel")
            mb.cyl((bx, 2.06, bz), (bx, 2.30, bz), 0.115, 0.115, "MAT_Navy", sides=10, caps=True, smooth=True, count_key="ciws_a_barrel_sleeve")
            mb.cyl((bx, 4.19, bz), (bx, 4.34, bz), 0.118, 0.135, "MAT_Navy", sides=10, caps=True, smooth=True, count_key="ciws_a_muzzle_brake")
            mb.cyl((bx, 4.34, bz), (bx, 4.345, bz), 0.068, 0.068, "MAT_RubberDark", sides=10, caps=True, count_key="ciws_a_bore")
        for yy, rr in ((2.78, 0.365), (3.55, 0.348), (4.07, 0.332)):
            mb.cyl((0, yy - 0.085, 0.02), (0, yy + 0.085, 0.02), rr, rr, "MAT_Navy", sides=24, caps=True, smooth=True, count_key="ciws_a_barrel_clamp")
            for k in range(7):
                aa = 2 * math.pi * k / 7.0 + 0.22
                mb.sphere((0.232 * math.cos(aa), yy, 0.236 * math.sin(aa) + 0.02), 0.055, "MAT_Steel", segs=6, rings=4, count_key="ciws_a_clamp_bolt")
            mb.sphere((0, yy, 0.02 + rr + 0.025), 0.07, "MAT_PaintOrange", segs=7, rings=4, count_key="ciws_a_clamp_sight")
        mb.sphere((0, 3.55, 0.02 + 0.415), 0.105, "MAT_Navy", segs=10, rings=6, count_key="ciws_a_gun_reflector")
    # 炮箱下部的俯仰伺服作动筒与柔性供弹槽。
    mb.cyl((0.03, 0.58, 1.77), (0.25, 0.55, 2.14), 0.15, 0.12, "MAT_Steel", sides=12, caps=True, tile=3.0, count_key="ciws_a_elevation_actuator")
    mb.cyl((-0.05, 0.05, 1.98), (0.30, 0.39, 2.12), 0.13, 0.13, "MAT_RubberDark", sides=10, caps=True, count_key="ciws_a_ammo_chute")
    mb.sphere((-0.34, -0.38, 3.78), 0.045, "MAT_Navy", segs=6, rings=4, count_key="ciws_a_radome_vent")
    obj = mb.finish(COL["60_近防炮_独立件"])
    obj["suggested_yaw_axis_local"] = "Y"
    obj["yaw_pivot_local_y"] = 1.07
    obj["barrel_forward_local"] = "-Z"
    obj["pitch_pivot_local"] = [0.28, 2.22, -0.02]
    CIWS_REPORT["types"].append({"id": "ciws_type_a", "displayName": "隼眼七管转管近防炮", "node": obj.name,
                                  "file": "ciws/ciws_type_a.glb", "origin": "ground-level bottom center on vertical traverse axis",
                                  "heightMeters": round(max(v[2] for v in mb.verts), 3), "widthMeters": round(max(v[0] for v in mb.verts) - min(v[0] for v in mb.verts), 3),
                                  "lengthMeters": round(max(v[1] for v in mb.verts) - min(v[1] for v in mb.verts), 3),
                                  "barrels": 7, "radome": "port-side white spherical search radome with EO tracker starboard",
                                  "yawPivotHeightMeters": 1.07, "restBarrelAxisLocal": [0, 0, -1], "restBarrelElevationDeg": round(math.degrees(0.142), 2),
                                  "pitchPivotLocalThree": [0.28, 2.22, -0.02], "triangles": sum(max(0, len(p.vertices) - 2) for p in obj.data.polygons)})
    return obj, mb


def build_ciws_type_b():
    mb = MeshBuilder("CIWS_Type_B")
    # 八边形加固混凝土基座与装甲围壳，适合固定要塞/海上平台。
    mb.cyl_z(0, 0, 0.0, 0.68, 2.98, 2.75, "MAT_Concrete", sides=8, caps=True, smooth=False, tile=5.0, count_key="ciws_b_foundation")
    mb.cyl_z(0, 0, 0.68, 1.02, 2.63, 2.52, "MAT_Navy", sides=8, caps=True, smooth=False, tile=4.0, count_key="ciws_b_lower_collar")
    mb.cyl_z(0, 0, 1.02, 1.52, 2.32, 2.16, "MAT_Navy", sides=12, caps=True, smooth=False, tile=4.0, count_key="ciws_b_barbette")
    mb.cyl_z(0, 0, 1.52, 1.78, 2.24, 2.24, "MAT_Steel", sides=32, caps=True, smooth=True, tile=4.0, count_key="ciws_b_slew_ring")
    bolt_ring(mb, 0, 0, 0.68, 0.84, 2.40, 20, 0.115, "MAT_Steel", 0.08, "ciws_b_base_bolt")
    bolt_ring(mb, 0, 0, 1.78, 1.88, 1.965, 24, 0.075, "MAT_Steel", 0.13, "ciws_b_slew_bolt")
    # 主炮塔：八边形装甲体、上部收分、正面倾斜防盾。
    mb.cyl_z(0, 0, 1.78, 3.68, 2.06, 1.97, "MAT_Navy", sides=8, caps=True, smooth=False, tile=4.0, count_key="ciws_b_turret_body")
    mb.cyl_z(0, 0, 3.68, 4.12, 1.97, 1.42, "MAT_Navy", sides=8, caps=True, smooth=False, tile=4.0, count_key="ciws_b_turret_roof")
    mb.cyl_z(0, 0, 3.68, 3.80, 2.018, 2.012, "MAT_Steel", sides=8, caps=True, smooth=False, tile=4.0, count_key="ciws_b_armor_belt")
    # 正面 V 形附加装甲与警示标识。
    for sx in (-1, 1):
        ang = sx * 0.14
        mb.box((sx * 0.70, 1.865, 2.52), (1.44, 0.26, 1.32), "MAT_Navy", rz=ang, tile=4.0, count_key="ciws_b_glacis_plate")
        mb.box((sx * 0.70, 1.995, 2.05), (1.03, 0.10, 0.25), "MAT_Hazard", rz=ang, tile=2.5, count_key="ciws_b_hazard_panel")
        for zz in (2.18, 2.87):
            mb.sphere((sx * 0.97, 1.985 if sx > 0 else 1.985, zz), 0.074, "MAT_Steel", segs=6, rings=4, count_key="ciws_b_glacis_bolt")
        # 两侧厚重的装甲翼板、散热格栅和起吊耳。
        mb.box((sx * 1.985, -0.05, 2.68), (0.36, 2.42, 1.40), "MAT_Steel", tile=4.0, count_key="ciws_b_side_armor")
        mb.box((sx * 2.195, -0.05, 2.68), (0.15, 1.96, 0.96), "MAT_Navy", tile=4.0, count_key="ciws_b_side_armor_cover")
        for yy in (-0.70, -0.05, 0.60):
            mb.sphere((sx * 2.29, yy, 3.05), 0.075, "MAT_Steel", segs=6, rings=4, count_key="ciws_b_side_armor_bolt")
        for k in range(6):
            mb.box((sx * 2.282, 0.46, 2.36 + k * 0.105), (0.075, 0.58, 0.055), "MAT_RubberDark", count_key="ciws_b_vent_louver")
        # 后部弹药舱侧凸包。
        mb.box((sx * 1.46, -1.36, 2.80), (0.92, 0.92, 1.38), "MAT_Navy", tile=4.0, count_key="ciws_b_ammo_bustle")
        mb.box((sx * 1.46, -1.845, 2.83), (0.68, 0.14, 1.02), "MAT_Steel", tile=3.0, count_key="ciws_b_ammo_bustle_hatch")
        for zz in (2.51, 3.15):
            mb.sphere((sx * 1.46, -1.91, zz), 0.065, "MAT_Steel", segs=6, rings=4, count_key="ciws_b_bustle_hatch_bolt")
        # 起吊吊耳。
        mb.box((sx * 1.38, -0.94, 4.09), (0.19, 0.46, 0.48), "MAT_Steel", rz=sx * 0.52, count_key="ciws_b_lifting_lug")
    # 顶部回转座、雷达罩桅杆和白/橙相间的大型球形雷达罩。
    mb.cyl_z(0, -0.48, 4.04, 4.36, 0.85, 0.76, "MAT_Navy", sides=24, caps=True, tile=4.0, count_key="ciws_b_radar_turntable")
    mb.cyl_z(0, -0.48, 4.36, 4.58, 0.53, 0.52, "MAT_Steel", sides=20, caps=True, count_key="ciws_b_radome_mast")
    mb.cyl_z(0, -0.48, 4.56, 4.69, 0.77, 0.78, "MAT_Steel", sides=28, caps=True, smooth=True, count_key="ciws_b_radome_adapter")
    mb.sphere((0, -0.48, 5.28), (0.94, 0.94, 0.965), "MAT_MetalWhite", segs=28, rings=16, tile=6.0, count_key="ciws_b_radome")
    mb.cyl_z(0, -0.48, 5.215, 5.345, 0.95, 0.95, "MAT_PaintOrange", sides=28, caps=False, smooth=True, count_key="ciws_b_radome_band")
    mb.sphere((0, -0.48, 6.28), 0.085, "MAT_BeaconRed", segs=8, rings=5, count_key="ciws_b_radome_beacon")
    for k in range(8):
        aa = 2 * math.pi * k / 8
        mb.sphere((0.79 * math.cos(aa), -0.48 + 0.79 * math.sin(aa), 4.60), 0.068, "MAT_Steel", segs=6, rings=4, count_key="ciws_b_radome_bolt")
    # 双光电跟踪球，左右各一，深色镀膜窗口。
    for sx in (-1, 1):
        mb.cyl_z(sx * 1.11, 0.51, 3.88, 4.22, 0.22, 0.26, "MAT_Steel", sides=14, count_key="ciws_b_eo_gimbal_post")
        mb.box((sx * 1.11, 0.56, 4.24), (0.52, 0.48, 0.25), "MAT_Navy", tile=3.0, count_key="ciws_b_eo_gimbal_yoke")
        mb.sphere((sx * 1.11, 0.64, 4.38), 0.305, "MAT_GlassDark", segs=18, rings=10, count_key="ciws_b_eo_ball")
        mb.cyl((sx * 1.11, 0.88, 4.38), (sx * 1.11, 0.98, 4.39), 0.195, 0.18, "MAT_Navy", sides=16, caps=True, smooth=True, count_key="ciws_b_eo_hood")
        mb.cyl((sx * 1.11, 0.97, 4.39), (sx * 1.11, 1.0, 4.39), 0.135, 0.135, "MAT_GlassDark", sides=16, caps=True, smooth=True, count_key="ciws_b_eo_lens")
    # 后部通信天线与护栏管路。
    mb.cyl((0.84, -1.08, 4.05), (0.92, -1.22, 6.92), 0.055, 0.025, "MAT_Steel", sides=6, caps=True, count_key="ciws_b_antenna_whip")
    mb.sphere((0.92, -1.22, 6.93), 0.085, "MAT_BeaconRed", segs=8, rings=5, count_key="ciws_b_antenna_tip")
    for sx in (-1, 1):
        mb.cyl((sx * 0.63, -1.2, 4.09), (sx * 0.63, -1.2, 4.52), 0.085, 0.085, "MAT_Steel", sides=8, count_key="ciws_b_rail_post")
        mb.cyl((sx * 0.63, -1.2, 4.52), (sx * 0.63, -0.60, 4.20), 0.075, 0.075, "MAT_Steel", sides=8, count_key="ciws_b_rail_bar")
    # 两侧俯仰耳轴支座与装甲轴承盖。
    P = Vector((0.0, -0.04, 3.06))
    for sx in (-1, 1):
        mb.box((sx * 1.35, -0.04, 3.17), (0.30, 1.32, 1.26), "MAT_Navy", tile=4.0, count_key="ciws_b_elevation_cheek")
        mb.cyl((sx * 1.49, P.y, P.z), (sx * 1.66, P.y, P.z), 0.72, 0.66, "MAT_Steel", sides=24, caps=True, smooth=True, tile=4.0, count_key="ciws_b_trunnion_disc")
        mb.cyl((sx * 1.66, P.y, P.z), (sx * 1.72, P.y, P.z), 0.32, 0.27, "MAT_Navy", sides=18, caps=True, smooth=True, count_key="ciws_b_trunnion_cap")
        for k in range(6):
            aa = 2 * math.pi * k / 6.0 + 0.1
            mb.cyl((sx * 1.657, P.y + 0.52 * math.cos(aa), P.z + 0.52 * math.sin(aa)), (sx * 1.70, P.y + 0.52 * math.cos(aa), P.z + 0.52 * math.sin(aa)), 0.082, 0.075, "MAT_Steel", sides=6, caps=True, count_key="ciws_b_trunnion_bolt")
    # 双联六管近防炮，整体共用俯仰轴；每门炮六管均布，共十二管。
    elev = 0.125
    with mb.transform(Matrix.Translation(P) @ Matrix.Rotation(elev, 4, "X")):
        mb.box((0, 0.03, 0.01), (2.12, 1.08, 0.66), "MAT_Navy", tile=4.0, count_key="ciws_b_twin_cradle")
        mb.box((0, -0.47, 0.02), (1.95, 0.25, 0.56), "MAT_Steel", tile=3.0, count_key="ciws_b_cradle_back")
        for gx in (-0.70, 0.70):
            # 各自的后置电机/供弹机匣与八个加强箍。
            mb.cyl((gx, 0.18, 0.0), (gx, 1.48, 0.0), 0.475, 0.435, "MAT_Steel", sides=20, caps=True, smooth=True, tile=3.0, count_key="ciws_b_gun_motor")
            for yy in (0.26, 0.42, 0.72, 1.0, 1.26, 1.45):
                rr = 0.502 if yy < 0.6 else 0.452
                mb.cyl((gx, yy - 0.05, 0.0), (gx, yy + 0.05, 0.0), rr, rr, "MAT_Navy", sides=20, caps=False, smooth=True, count_key="ciws_b_motor_band")
            mb.cyl((gx, 1.46, 0.0), (gx, 1.56, 0.0), 0.355, 0.34, "MAT_Steel", sides=20, caps=True, smooth=True, count_key="ciws_b_rotor_face")
            for k in range(6):
                aa = 2 * math.pi * k / 6.0 + (0.0 if gx < 0 else 0.16)
                bx, bz = gx + 0.232 * math.cos(aa), 0.232 * math.sin(aa)
                mb.cyl((bx, 1.49, bz), (bx, 4.36, bz), 0.096, 0.09, "MAT_Steel", sides=10, caps=True, smooth=True, tile=2.5, count_key="ciws_b_barrel")
                mb.cyl((bx, 1.88, bz), (bx, 2.14, bz), 0.126, 0.12, "MAT_Navy", sides=10, caps=True, smooth=True, count_key="ciws_b_barrel_sleeve")
                mb.cyl((bx, 4.24, bz), (bx, 4.40, bz), 0.125, 0.145, "MAT_Navy", sides=10, caps=True, smooth=True, count_key="ciws_b_muzzle_brake")
                mb.cyl((bx, 4.40, bz), (bx, 4.405, bz), 0.072, 0.072, "MAT_RubberDark", sides=10, caps=True, count_key="ciws_b_bore")
            for yy, rr, cm in ((2.66, 0.38, "MAT_Navy"), (3.42, 0.36, "MAT_PaintOrange"), (4.02, 0.35, "MAT_Navy")):
                mb.cyl((gx, yy - 0.085, 0.0), (gx, yy + 0.085, 0.0), rr, rr, cm, sides=20, caps=True, smooth=True, count_key="ciws_b_barrel_clamp")
                for k in range(6):
                    aa = 2 * math.pi * k / 6.0 + (0.0 if gx < 0 else 0.16)
                    mb.sphere((gx + 0.232 * math.cos(aa), yy, 0.232 * math.sin(aa)), 0.055, "MAT_Steel", segs=6, rings=4, count_key="ciws_b_clamp_bolt")
            # 后机匣顶部供弹槽盖与警示盖板。
            mb.box((gx, 0.50, 0.50), (0.62, 0.68, 0.13), "MAT_PaintOrange", rz=0.0, tile=3.0, count_key="ciws_b_feed_cover")
            mb.box((gx, 0.50, 0.573), (0.38, 0.24, 0.03), "MAT_Hazard", tile=1.5, count_key="ciws_b_feed_warning")
        # 中间火控接线盒与同步轴。
        mb.box((0, 0.68, 0.37), (0.58, 0.55, 0.30), "MAT_Navy", tile=3.0, count_key="ciws_b_sync_box")
        mb.cyl((-0.70, 1.18, 0.0), (0.70, 1.18, 0.0), 0.115, 0.115, "MAT_Steel", sides=10, caps=True, smooth=True, count_key="ciws_b_sync_shaft")
        mb.cyl((-0.26, 0.48, 0.512), (-0.47, 0.45, 0.15), 0.095, 0.095, "MAT_RubberDark", sides=8, caps=True, count_key="ciws_b_feed_link")
        mb.cyl((0.26, 0.48, 0.512), (0.47, 0.45, 0.15), 0.095, 0.095, "MAT_RubberDark", sides=8, caps=True, count_key="ciws_b_feed_link")
    # 俯仰伺服作动筒两根。
    for sx in (-1, 1):
        mb.cyl((sx * 1.05, 0.55, 3.51), (sx * 0.96, 0.69, 2.93), 0.16, 0.125, "MAT_Steel", sides=12, caps=True, tile=3.0, count_key="ciws_b_elevation_actuator")
    obj = mb.finish(COL["60_近防炮_独立件"])
    obj["suggested_yaw_axis_local"] = "Y"
    obj["yaw_pivot_local_y"] = 1.55
    obj["barrel_forward_local"] = "-Z"
    obj["pitch_pivot_local"] = [0.0, 3.06, 0.04]
    CIWS_REPORT["types"].append({"id": "ciws_type_b", "displayName": "穹垒双联六管要塞近防炮", "node": obj.name,
                                  "file": "ciws/ciws_type_b.glb", "origin": "ground-level bottom center on vertical traverse axis",
                                  "heightMeters": round(max(v[2] for v in mb.verts), 3), "widthMeters": round(max(v[0] for v in mb.verts) - min(v[0] for v in mb.verts), 3),
                                  "lengthMeters": round(max(v[1] for v in mb.verts) - min(v[1] for v in mb.verts), 3),
                                  "barrels": 12, "gunClusters": 2, "radome": "large white spherical search radome with orange equatorial band, twin EO tracker balls",
                                  "yawPivotHeightMeters": 1.55, "restBarrelAxisLocal": [0, 0, -1], "restBarrelElevationDeg": round(math.degrees(0.125), 2),
                                  "pitchPivotLocalThree": [0.0, 3.06, 0.04], "triangles": sum(max(0, len(p.vertices) - 2) for p in obj.data.polygons)})
    return obj, mb


CIWS_A, CIWS_A_MB = build_ciws_type_a()
CIWS_B, CIWS_B_MB = build_ciws_type_b()
print("CIWS_TYPES", json.dumps(CIWS_REPORT["types"], ensure_ascii=False))

# 原型留在原点供独立导出和查看，正式地图只放链接副本，避免复制网格。
CIWS_A.hide_render = True
CIWS_B.hide_render = True
CIWS_A.hide_set(True)
CIWS_B.hide_set(True)

# B 阵营的两座海上固定炮台：给近防炮提供真实基座，也让锚地有可辨的防御建筑。
FORT_DECK_Y = 18.8
FORT_GUN_TOP = 19.32
FORT_SPECS = [
    {"id": "sea_fort_1", "name": "海垒一号", "x": 5750.0, "z": 1700.0, "ciws": "ciws_type_b"},
    {"id": "sea_fort_2", "name": "海垒二号", "x": 7100.0, "z": 1550.0, "ciws": "ciws_type_a"},
]


def build_sea_forts():
    mb = MeshBuilder("GEO_SeaForts_OffshoreBatteries")
    for idx, ft in enumerate(FORT_SPECS):
        gx, gz = ft["x"], ft["z"]
        by = -gz
        tx, tz = -gx, -gz
        tl = math.hypot(tx, tz)
        fx, fz = tx / tl, tz / tl
        rz_house = math.atan2(fx, fz)  # 房屋局部 -Y 朝向原点方向
        # 沉箱外壁分段收分、防撞带与厚甲板。
        mb.cyl_z(gx, by, -20.0, -2.0, 60.0, 58.0, "MAT_Concrete", sides=40, caps=False, smooth=True, tile=18.0, count_key="fort_caisson_lower")
        mb.cyl_z(gx, by, -2.0, FORT_DECK_Y - 1.7, 58.0, 51.0, "MAT_Concrete", sides=40, caps=False, smooth=True, tile=16.0, count_key="fort_caisson_upper")
        for zz, rr in ((-1.2, 57.5), (8.2, 55.1), (16.0, 52.4)):
            mb.cyl_z(gx, by, zz, zz + 0.75, rr + 0.25, rr + 0.25, "MAT_Steel", sides=40, caps=False, count_key="fort_armor_belt")
        mb.cyl_z(gx, by, FORT_DECK_Y - 1.7, FORT_DECK_Y, 52.6, 52.6, "MAT_ConcreteLight", sides=40, caps=True, tile=12.0, count_key="fort_main_deck")
        mb.cyl_z(gx, by, FORT_DECK_Y - 0.15, FORT_DECK_Y + 0.2, 52.7, 52.7, "MAT_Hazard", sides=40, caps=False, count_key="fort_deck_edge_mark")
        mb.cyl_z(gx, by, FORT_DECK_Y - 0.05, FORT_GUN_TOP, 16.2, 16.2, "MAT_ConcreteLight", sides=16, caps=True, smooth=False, tile=7.0, count_key="fort_gun_ring_pad")
        for k in range(12):
            aa = 2 * math.pi * k / 12.0 + 0.13
            # 炮位外圈系留环、甲板排水口盖。
            px, py = gx + 19.0 * math.cos(aa), by + 19.0 * math.sin(aa)
            mb.cyl_z(px, py, FORT_GUN_TOP - 0.1, FORT_GUN_TOP + 0.14, 0.55, 0.55, "MAT_Steel", sides=8, count_key="fort_tiedown_ring")
            mb.cyl_z(px, py, FORT_GUN_TOP + 0.12, FORT_GUN_TOP + 0.17, 0.28, 0.28, "MAT_RubberDark", sides=8, count_key="fort_tiedown_eye")
        # 甲板外圈栏杆，每 15° 一根柱，中间贯穿上下两道护索。
        nposts = 32
        for k in range(nposts):
            aa = 2 * math.pi * k / nposts
            rr = 50.8
            px, py = gx + rr * math.cos(aa), by + rr * math.sin(aa)
            mb.cyl((px, py, FORT_DECK_Y), (px, py, FORT_DECK_Y + 3.3), 0.17, 0.17, "MAT_Steel", sides=6, count_key="fort_rail_post")
            aa2 = 2 * math.pi * (k + 1) / nposts
            qx, qy = gx + rr * math.cos(aa2), by + rr * math.sin(aa2)
            for hh in (1.7, 3.25):
                mb.cyl((px, py, FORT_DECK_Y + hh), (qx, qy, FORT_DECK_Y + hh), 0.125, 0.125, "MAT_Steel", sides=5, count_key="fort_rail_bar")
        # 局部朝向原点方向：后置掩体、弹药箱、小艇吊架与暖光航标。
        with mb.transform(xf_trs((gx, by, FORT_DECK_Y), rz_house)):
            add_flat_block(mb, 0.0, 24.0, 30.0, 17.0, 9.8, "MAT_Concrete", "MAT_Concrete", "MAT_Steel", floors=1, tile_wall=8.0, count_key="fort_command_bunker")
            for sx in (-1, 1):
                mb.box((sx * 27.0, 10.0, 1.80), (11.0, 6.2, 3.6), "MAT_Navy", tile=4.0, count_key="fort_ammo_locker")
                mb.box((sx * 27.0, 10.0, 3.72), (11.5, 6.7, 0.5), "MAT_Hazard", tile=3.0, count_key="fort_ammo_locker_lid")
                mb.sphere((sx * 25.0, 10.0, 4.08), 0.22, "MAT_BeaconRed", segs=8, rings=5, count_key="fort_locker_beacon")
                mb.cyl_z(sx * 21.5, 31.0, 0.0, 8.5, 0.22, 0.16, "MAT_Steel", sides=8, count_key="fort_mast")
                mb.box((sx * 21.5, 31.0, 8.4), (4.0, 0.3, 0.3), "MAT_Steel", count_key="fort_mast_yard")
            # 屋顶旋转搜索雷达的小模型与通信杆。
            mb.cyl_z(0, 24.0, 11.1, 14.5, 0.42, 0.32, "MAT_Steel", sides=10, count_key="fort_roof_radar_mast")
            mb.box((0, 24.0, 14.35), (10.0, 1.2, 1.8), "MAT_MetalWhite", rz=0.4, tile=4.0, count_key="fort_roof_search_radar")
            mb.box((0, 24.0, 15.55), (4.8, 0.5, 0.45), "MAT_Steel", rz=0.4, count_key="fort_roof_radar_feed")
            mb.sphere((0, 24.0, 14.35), 0.34, "MAT_BeaconRed", segs=8, rings=5, count_key="fort_roof_beacon")
            # 两座海上炮台编号旗杆色板：一号橙白双带，二号青白双带，仅作识别不用文字贴图。
            bandmat = "MAT_PaintOrange" if idx == 0 else "MAT_AwningTeal"
            mb.cyl_z(-21.5, 31.0, 0.0, 16.5, 0.26, 0.16, "MAT_MetalWhite", sides=8, count_key="fort_flagstaff")
            mb.box((-21.5 - 1.8, 31.0, 15.0), (3.6, 0.18, 2.4), bandmat, count_key="fort_pennant")
            mb.box((-21.5 - 1.8, 31.0, 13.8), (3.6, 0.18, 0.6), "MAT_MetalWhite", count_key="fort_pennant_stripe")
            # 甲板居中的系泊绞盘与橙色救生圈。
            mb.cyl_z(26.0, -8.0, 0.0, 2.2, 2.4, 2.0, "MAT_Steel", sides=14, count_key="fort_capstan")
            mb.cyl_z(26.0, -8.0, 2.2, 2.75, 2.65, 2.4, "MAT_Navy", sides=16, count_key="fort_capstan_head")
            mb.cyl((28.5, 6.0, 1.5), (30.2, 6.0, 1.5), 0.95, 0.95, "MAT_PaintOrange", sides=16, count_key="fort_lifebuoy")
            mb.cyl((28.42, 6.0, 1.5), (28.5, 6.0, 1.5), 0.47, 0.47, "MAT_RubberDark", sides=14, count_key="fort_lifebuoy_center")
    obj = mb.finish(COL["30_港口与码头"])
    return obj


FORT_OBJ = build_sea_forts()


def deploy_ciws(proto, dep_id, type_id, label, gx, top_y, gz, target=(0.0, 0.0), location_kind="land"):
    dx, dz = target[0] - gx, target[1] - gz
    ln = math.hypot(dx, dz)
    fx, fz = dx / ln, dz / ln
    yaw = math.atan2(-fx, -fz)   # Blender/Three 绕 +Y 轴向同一右手系角度
    inst = bpy.data.objects.new(dep_id, proto.data)
    COL["60_近防炮_独立件"].objects.link(inst)
    inst.location = P(gx, top_y, gz)
    inst.rotation_euler = (0.0, 0.0, yaw)
    inst["ciws_type"] = type_id
    rec = {"id": dep_id, "label": label, "type": type_id, "node": inst.name, "locationKind": location_kind,
           "position": [round(gx, 3), round(float(top_y), 3), round(gz, 3)], "groundOrDeckY": round(float(top_y), 3),
           "yawRad": round(yaw, 6), "yawDeg": round(math.degrees(yaw) % 360.0, 3),
           "facing": [round(-math.sin(yaw), 6), 0.0, round(-math.cos(yaw), 6)]}
    CIWS_REPORT["deployments"].append(rec)
    return inst


_a1 = BASE_T @ Vector((-650.0, 480.0, 0.0))
_a2 = BASE_T @ Vector((690.0, 480.0, 0.0))
CIWS_DEPLOY_A1 = deploy_ciws(CIWS_A, "CIWS_Deploy_A1_FalconEye", "ciws_type_a", "A 阵营西砲位 隼眼", _a1.x, PAD_BY_ID["pad_airbase"]["surfaceY"], -_a1.y, location_kind="月弧航空基地后场西侧硬化土台")
CIWS_DEPLOY_A2 = deploy_ciws(CIWS_B, "CIWS_Deploy_A2_DomeBastion", "ciws_type_b", "A 阵营东砲位 穹垒", _a2.x, PAD_BY_ID["pad_airbase"]["surfaceY"], -_a2.y, location_kind="月弧航空基地后场东侧硬化土台")
CIWS_DEPLOY_B1 = deploy_ciws(CIWS_B, "CIWS_Deploy_B1_DomeBastion", "ciws_type_b", "B 阵营海垒一号 穹垒", FORT_SPECS[0]["x"], FORT_GUN_TOP, FORT_SPECS[0]["z"], location_kind="海垒一号炮台顶甲板")
CIWS_DEPLOY_B2 = deploy_ciws(CIWS_A, "CIWS_Deploy_B2_FalconEye", "ciws_type_a", "B 阵营海垒二号 隼眼", FORT_SPECS[1]["x"], FORT_GUN_TOP, FORT_SPECS[1]["z"], location_kind="海垒二号炮台顶甲板")
for p in (CIWS_DEPLOY_A1, CIWS_DEPLOY_A2, CIWS_DEPLOY_B1, CIWS_DEPLOY_B2):
    p["ciws_engagement_radius_suggestion"] = 5200.0
CIWS_REPORT["places"] = [{"id": ft["id"], "name": ft["name"], "x": ft["x"], "z": ft["z"], "deckY": FORT_DECK_Y, "gunMountTopY": FORT_GUN_TOP} for ft in FORT_SPECS]

if QUICK:
    bpy.ops.wm.save_as_mainfile(filepath=str(BUILD_DIR / "bay_partial.blend"))
    print("QUICK_SAVE", str(BUILD_DIR / "bay_partial.blend"))
    raise SystemExit(0)

# ---------------------------------------------------------------------------
# 交付：模型 .blend、主 GLB 与拆分 glTF、独立 CIWS、LOD 世界、构建统计。
# ---------------------------------------------------------------------------

CIWS_DIR = ASSET_DIR / "ciws"
CIWS_DIR.mkdir(exist_ok=True)
EXPORT_REPORT = {}


def mesh_triangles(obj):
    return sum(max(0, len(p.vertices) - 2) for p in obj.data.polygons)


def deselect_all():
    for o in bpy.context.view_layer.objects:
        o.select_set(False)


def export_gltf(path, objects, fmt="GLB", separate_textures=None):
    path = Path(path)
    deselect_all()
    hidden_state = {}
    for ob in objects:
        hidden_state[ob.name] = ob.hide_render
        ob.hide_render = False
        ob.hide_set(False)
        ob.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    kw = dict(filepath=str(path), export_format=fmt, use_selection=True, export_apply=True, export_yup=True,
              export_materials="EXPORT", export_image_format="AUTO", export_texcoords=True, export_normals=True,
              export_tangents=False, export_cameras=False, export_lights=False, export_animations=False,
              export_skins=False, export_morph=False, export_extras=True, export_draco_mesh_compression_enable=False,
              export_keep_originals=False)
    if fmt == "GLTF_SEPARATE":
        kw["export_texture_dir"] = separate_textures or "textures"
    t0 = time.time()
    res = bpy.ops.export_scene.gltf(**kw)
    for ob in objects:
        ob.hide_render = hidden_state[ob.name]
    print("EXPORT", fmt, path.name, res, "objects", len(objects), f"{time.time()-t0:.1f}s")
    deselect_all()


STATIC_COLLECTIONS = ["00_地形与岸线", "10_机场基地", "20_月港镇", "30_港口与码头", "40_灯塔与雷达", "45_风电场与小地标", "50_植被与田野", "70_近海浮标"]
static_objects = []
for cn in STATIC_COLLECTIONS:
    static_objects.extend([o for o in COL[cn].objects if o.type == "MESH"])
ciws_deploy_objects = [CIWS_DEPLOY_A1, CIWS_DEPLOY_A2, CIWS_DEPLOY_B1, CIWS_DEPLOY_B2]
world_objects = static_objects + ciws_deploy_objects
print("WORLD_EXPORT_OBJECTS", len(world_objects), "unique_source_tris", sum(mesh_triangles(o) for o in static_objects) + mesh_triangles(CIWS_A) + mesh_triangles(CIWS_B))

# 先保存模型源文件，贴图打包，日后单独打开即可编辑。
bpy.context.scene["asset_title"] = "新月湾 Crescent Bay"
bpy.context.scene["game_version_context"] = "v3.8.63_2026-12-16"
bpy.context.scene["coordinate_mapping"] = "Blender (X,Y,Z) = game (x,-z,y); glTF default Y-up maps back to game x,y,z"
bpy.context.scene["preview_only_note"] = "交付 .blend 的预览水面与灯光在 99_预览水面_不导出 / 80_相机与灯光 中，不随 GLB 导出。"
for o in world_objects:
    o.hide_set(False)
try:
    bpy.ops.file.pack_all()
except Exception as e:
    print("pack warning", e)
bpy.context.scene.render.resolution_x = 1760
bpy.context.scene.render.resolution_y = 990
bpy.context.scene.render.resolution_percentage = 100
bpy.ops.wm.save_as_mainfile(filepath=str(ASSET_DIR / "bay_crescent.blend"))
print("BLEND_SAVED", ASSET_DIR / "bay_crescent.blend")

# 主世界：PBR GLB，纹理内嵌；同时导出拆分 glTF 作为上传后缀或加载器受限时的备选。
export_gltf(ASSET_DIR / "bay_world.glb", world_objects, "GLB")
export_gltf(GLTF_DIR / "bay_world.gltf", world_objects, "GLTF_SEPARATE", separate_textures="textures")

# 两种近防炮单独交付，根对象位置在 (0,0,0)，原点位于底座底部回转轴中心。
export_gltf(CIWS_DIR / "ciws_type_a.glb", [CIWS_A], "GLB")
export_gltf(CIWS_DIR / "ciws_type_b.glb", [CIWS_B], "GLB")


def decimate_copy(src, name, ratio, col):
    ob = src.copy()
    ob.data = src.data.copy()
    ob.name = name
    ob.data.name = name + "_mesh"
    col.objects.link(ob)
    mod = ob.modifiers.new("LOD_Decimate", "DECIMATE")
    mod.decimate_type = "COLLAPSE"
    mod.ratio = ratio
    mod.use_collapse_triangulate = True
    deselect_all()
    ob.hide_set(False)
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.modifier_apply(modifier=mod.name)
    print("LOD_DECIMATE", src.name, "->", name, mesh_triangles(ob), "tris ratio", ratio)
    ob.hide_render = True
    return ob


def build_lod():
    lodcol = COL["90_LOD_远景简化"]
    lod_terrain = decimate_copy(TERRAIN_OBJ, "GEO_LOD_Terrain_Cloud", 0.34, lodcol)
    lod_cliff = decimate_copy(CLIFF_OBJ, "GEO_LOD_Terrain_Coast", 0.32, lodcol)
    # 远景建筑代理：只保留体量、墙体基色与双坡屋顶，不带窗框、门廊、阳台、栏杆。
    mb = MeshBuilder("GEO_LOD_Settlement_Blocks")
    allhouses = list(TOWN_REPORT["houses"]) + list(VILLAGE_REPORT["south"]["houses"]) + list(VILLAGE_REPORT["north"]["houses"])
    for h in allhouses:
        gx, gz = h["x"], h["z"]
        gy = ground(gx, gz)
        fx, fz = bc.BAY_CX - gx, bc.BAY_CZ - gz
        rz = math.atan2(fx, fz)
        width, depth = h["width"], h["depth"]
        floors = h["floors"]
        hh = floors * (4.3 if h.get("kind") == "townhouse" else 4.0)
        rise = max(2.9, min(width, depth) * 0.23)
        with mb.transform(xf_trs((gx, -gz, gy + 0.4), rz)):
            mb.box((0, 0, hh / 2 - 1.0), (width, depth, hh + 2.0), h["wall"], tile=5.0, count_key="lod_house_wall")
            add_gable_roof(mb, hh, width, depth, rise, h["roof"], h["wall"], overhang=0.8)
    lod_houses = mb.finish(lodcol)
    lod_houses.hide_render = True
    lod_keep_names = ["GEO_Airbase_Pavement", "GEO_Airbase_Hangars", "GEO_Airbase_ControlTower", "GEO_Harbor_Quay", "GEO_Harbor_Warehouses",
                      "GEO_Harbor_GantryCranes", "GEO_Yuegang_CivicHall", "GEO_ReturningLighthouse_Hero", "GEO_EagleCrest_RadarStation",
                      "GEO_Windridge_TurbineFarm", "GEO_Breakwaters_RubbleMound", "GEO_Breakwater_CrestWalk", "GEO_Breakwater_Beacons"]
    lod_objects = [lod_terrain, lod_cliff, lod_houses] + [bpy.data.objects[nm] for nm in lod_keep_names]
    return lod_objects


LOD_OBJECTS = build_lod()
lod_info = {"file": "bay_world_lod.glb", "source": "远景简化：地形与岸壁合并减面，建筑只保留体量与屋顶；省略细部窗框、道路、容器、植被、浮标、近防炮及海堡。",
            "objects": len(LOD_OBJECTS), "triangles": sum(mesh_triangles(o) for o in LOD_OBJECTS)}
export_gltf(ASSET_DIR / "bay_world_lod.glb", LOD_OBJECTS, "GLB")

# 构建报告（最终三角面、贴图与文件大小由后处理脚本从导出文件重新核算）。
BUILD_REPORT = {
    "asset_version": bc.ASSET_VERSION, "map_id": bc.MAP_ID, "display_name": bc.DISPLAY_NAME, "english_name": bc.ENGLISH_NAME,
    "generated_at": time.strftime("%Y-%m-%d %H:%M:%S %z"), "game_version_context": "v3.8.63_2026-12-16",
    "terrain": TERRAIN_STATS, "pads": PADS, "airbase": BASE_REPORT, "town": {k: v for k, v in TOWN_REPORT.items() if k != "houses"},
    "town_houses": TOWN_REPORT["houses"], "harbor": HARBOR_REPORT, "harbor_extra": HARBOR_EXTRA, "civic_hall": HALL_REPORT,
    "lighthouse": LIGHTHOUSE_REPORT, "radar": RADAR_REPORT, "wind_farm": WIND_REPORT, "villages": VILLAGE_REPORT,
    "vegetation": VEGETATION_REPORT, "ciws": CIWS_REPORT, "lod": lod_info,
    "object_triangles": {o.name: mesh_triangles(o) for o in world_objects},
    "unique_triangle_sum": sum(mesh_triangles(o) for o in static_objects) + mesh_triangles(CIWS_A) + mesh_triangles(CIWS_B),
    "rendered_triangle_sum_including_shared_ciws_instances": sum(mesh_triangles(o) for o in world_objects),
    "collections": {c.name: len(c.objects) for c in COL.values()},
    "materials": sorted(m.name for m in bpy.data.materials if m.name.startswith("MAT_")),
}
(BUILD_DIR / "build_report.json").write_text(json.dumps(BUILD_REPORT, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
print("BUILD_COMPLETE", time.strftime("%H:%M:%S"), "unique tris", BUILD_REPORT["unique_triangle_sum"], "drawn tris incl instances", BUILD_REPORT["rendered_triangle_sum_including_shared_ciws_instances"])
