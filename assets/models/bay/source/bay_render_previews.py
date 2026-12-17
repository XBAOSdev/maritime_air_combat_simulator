"""为新月湾 .blend 临时添加预览相机、日光与海平面代理并渲染。

海平面代理只在本次渲染的内存场景中存在，不会保存到 GLB、glTF 或模型清单。
用法：blender -b <scene.blend> --python bay_render_previews.py -- <项目根> [--draft] [--only=top,03]
"""
from __future__ import annotations

import math
import os
import sys
import time
from pathlib import Path

import bpy
from mathutils import Vector

ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
ROOT = Path(ARGS[0]).resolve() if ARGS else Path(__file__).resolve().parents[4]
DRAFT = "--draft" in ARGS
ONLY = set()
SAVE_BLEND = "--save-blend" in ARGS
for a in ARGS:
    if a.startswith("--only="):
        ONLY.update(a.split("=", 1)[1].split(","))
ASSET = ROOT / "assets" / "models" / "bay"
PREV = ASSET / "previews"
BUILD = ROOT / ".workbuddy" / "bay_build"
PREV.mkdir(parents=True, exist_ok=True)

scene = bpy.context.scene
scene.render.engine = "BLENDER_EEVEE"
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGB"
scene.render.image_settings.color_depth = "8"
scene.render.image_settings.compression = 35
scene.render.film_transparent = False
scene.render.resolution_percentage = 100
scene.render.use_file_extension = True
scene.render.use_overwrite = True
try:
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
except Exception as e:
    print("color-management fallback", e)
scene.view_settings.exposure = 0.28
try:
    scene.eevee.taa_render_samples = 16 if DRAFT else 32
    scene.eevee.use_raytracing = False
    scene.eevee.shadow_ray_count = 2
    scene.eevee.use_shadows = True
except Exception as e:
    print("eevee setting warning", e)

preview = bpy.data.collections.get("80_相机与灯光")
if preview is None:
    preview = bpy.data.collections.new("80_相机与灯光")
    scene.collection.children.link(preview)
watercol = bpy.data.collections.get("99_预览水面_不导出")


def P(x, y, z):
    return Vector((float(x), -float(z), float(y)))


# 原世界着色器只用于预览天空，渐变是节点程序生成，不使用外部 HDRI。
world = bpy.data.worlds.new("月湾_预览天空")
world.use_nodes = True
scene.world = world
nt = world.node_tree
nt.nodes.clear()
out = nt.nodes.new("ShaderNodeOutputWorld")
bg = nt.nodes.new("ShaderNodeBackground")
tc = nt.nodes.new("ShaderNodeTexCoord")
sep = nt.nodes.new("ShaderNodeSeparateXYZ")
ramp = nt.nodes.new("ShaderNodeValToRGB")
ramp.color_ramp.elements[0].position = 0.0
ramp.color_ramp.elements[0].color = (0.63, 0.76, 0.86, 1.0)
ramp.color_ramp.elements[1].position = 1.0
ramp.color_ramp.elements[1].color = (0.12, 0.36, 0.67, 1.0)
mapr = nt.nodes.new("ShaderNodeMapRange")
mapr.inputs["From Min"].default_value = -0.12
mapr.inputs["From Max"].default_value = 0.72
mapr.inputs["To Min"].default_value = 0.03
mapr.inputs["To Max"].default_value = 0.97
nt.links.new(tc.outputs["Generated"], sep.inputs["Vector"])
nt.links.new(sep.outputs["Z"], mapr.inputs["Value"])
nt.links.new(mapr.outputs["Result"], ramp.inputs["Fac"])
nt.links.new(ramp.outputs["Color"], bg.inputs["Color"])
bg.inputs["Strength"].default_value = 0.72
nt.links.new(bg.outputs["Background"], out.inputs["Surface"])

# 主日光从南偏西照来，和顶视北方在上配合，在背光坡形成清楚的体积。
sun_data = bpy.data.lights.new("Preview_Sun", "SUN")
sun_data.energy = 3.05
sun_data.angle = math.radians(2.2)
sun_data.color = (1.0, 0.94, 0.84)
sun = bpy.data.objects.new("Preview_Sun", sun_data)
preview.objects.link(sun)
light_dir = Vector((-0.46, 0.38, -0.80)).normalized()
sun.rotation_euler = light_dir.to_track_quat("-Z", "Y").to_euler()


def get_material(name):
    return bpy.data.materials.get(name)


def make_preview_water():
    # 海水代理：只放在预览集合，永远不进入交付的 GLB/glTF。
    for o in list(watercol.objects):
        bpy.data.objects.remove(o, do_unlink=True)
    mat = bpy.data.materials.get("PREVIEW_Water_Proxy") or bpy.data.materials.new("PREVIEW_Water_Proxy")
    mat.use_nodes = True
    bs = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bs.inputs["Roughness"].default_value = 0.30
    bs.inputs["Metallic"].default_value = 0.0
    bs.inputs["IOR"].default_value = 1.33
    for n in list(mat.node_tree.nodes):
        if n.type == "TEX_IMAGE":
            mat.node_tree.nodes.remove(n)
    tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
    img = bpy.data.images.load(str(BUILD / "water_proxy_albedo.png"), check_existing=True)
    tex.image = img
    tex.extension = "REPEAT"
    tc = mat.node_tree.nodes.new("ShaderNodeTexCoord")
    mp = mat.node_tree.nodes.new("ShaderNodeMapping")
    mp.inputs["Scale"].default_value = (24.0, 24.0, 1.0)
    mat.node_tree.links.new(tc.outputs["UV"], mp.inputs["Vector"])
    mat.node_tree.links.new(mp.outputs["Vector"], tex.inputs["Vector"])
    mat.node_tree.links.new(tex.outputs["Color"], bs.inputs["Base Color"])
    # 轻微凹凸提升近景波光，仍是平面代理。
    bump = mat.node_tree.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.13
    bump.inputs["Distance"].default_value = 0.45
    mat.node_tree.links.new(tex.outputs["Color"], bump.inputs["Height"])
    mat.node_tree.links.new(bump.outputs["Normal"], bs.inputs["Normal"])
    mesh = bpy.data.meshes.new("PREVIEW_Sea_Plane_mesh")
    s = 38000.0
    mesh.from_pydata([(-s, -s, -0.10), (s, -s, -0.10), (s, s, -0.10), (-s, s, -0.10)], [], [(0, 1, 2, 3)])
    mesh.update()
    uv = mesh.uv_layers.new(name="UVMap")
    for i, co in enumerate([(0, 0), (1, 0), (1, 1), (0, 1)]):
        uv.data[i].uv = co
    mesh.materials.append(mat)
    obj = bpy.data.objects.new("PREVIEW_Sea_Plane_水面材质仅用于预览", mesh)
    watercol.objects.link(obj)
    return obj


water = make_preview_water()


def make_studio_ground():
    mat = bpy.data.materials.get("PREVIEW_Studio_Floor") or bpy.data.materials.new("PREVIEW_Studio_Floor")
    mat.use_nodes = True
    bs = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bs.inputs["Base Color"].default_value = (0.105, 0.135, 0.16, 1.0)
    bs.inputs["Roughness"].default_value = 0.76
    mesh = bpy.data.meshes.new("PREVIEW_Studio_Ground_mesh")
    s = 320.0
    mesh.from_pydata([(-s, -s, -0.015), (s, -s, -0.015), (s, s, -0.015), (-s, s, -0.015)], [], [(0, 1, 2, 3)])
    mesh.update()
    mesh.materials.append(mat)
    obj = bpy.data.objects.new("PREVIEW_Studio_Ground", mesh)
    preview.objects.link(obj)
    obj.hide_render = True
    return obj


studio_ground = make_studio_ground()


def make_camera(name):
    cd = bpy.data.cameras.new(name)
    cam = bpy.data.objects.new(name, cd)
    preview.objects.link(cam)
    scene.camera = cam
    return cam


# 名称、文件、相机游戏坐标、目标游戏坐标、焦距、分辨率、正交尺度（正交相机用）。
SHOTS = {
    "top": dict(file="01_top_overview.png", cam=(0, 36000, 0), target=(0, 0, 0), lens=40, res=(1600, 1600), ortho=30050.0, top=True),
    "02": dict(file="02_flight_bay_approach.png", cam=(7600, 2250, 10300), target=(-1200, 220, 150), lens=30, res=(1760, 990)),
    "03": dict(file="03_flight_runway_departure.png", cam=(-7100, 1250, -7200), target=(-1500, 160, 550), lens=29, res=(1760, 990)),
    "04": dict(file="04_flight_harbor_low.png", cam=(-2360, 330, 2580), target=(-4770, 72, 360), lens=29, res=(1760, 990)),
    "05": dict(file="05_town_harbor_closeup.png", cam=(-2980, 620, 1960), target=(-5700, 65, 520), lens=35, res=(1760, 990)),
    "06": dict(file="06_bay_interior_to_south_ridge.png", cam=(-800, 330, 3650), target=(-2100, 185, 5500), lens=36, res=(1760, 990)),
    "07": dict(file="07_ciws_type_a_detail.png", cam=(-3600, 70, -4450), target=(-4070, 20, -4930), lens=55, res=(1600, 1000), studio_ciws="A"),
    "08": dict(file="08_ciws_type_b_detail.png", cam=(535, 88, 3810), target=(950, 47, 4470), lens=55, res=(1600, 1000), studio_ciws="B"),
    "09": dict(file="09_lighthouse_and_east_isles.png", cam=(8100, 230, 4250), target=(7540, 104, 3520), lens=40, res=(1760, 990)),
    "10": dict(file="10_west_ridges_dusk.png", cam=(-120, 1020, -7150), target=(-5800, 430, 600), lens=32, res=(1760, 990), dusk=True),
    "11": dict(file="11_sea_forts_closeup.png", cam=(6250, 112, 2200), target=(5760, 48, 1710), lens=62, res=(1760, 990)),
}
if ONLY:
    SHOTS = {k: v for k, v in SHOTS.items() if k in ONLY or v["file"] in ONLY}

if DRAFT:
    for sh in SHOTS.values():
        sh["res"] = (sh["res"][0] // 2, sh["res"][1] // 2)


def set_sun(dusk=False):
    if dusk:
        bg.inputs["Strength"].default_value = 0.38
        ramp.color_ramp.elements[0].color = (0.98, 0.52, 0.28, 1.0)
        ramp.color_ramp.elements[1].color = (0.09, 0.19, 0.43, 1.0)
        sun_data.energy = 2.15
        sun_data.color = (1.0, 0.57, 0.31)
        sun_data.angle = math.radians(2.8)
        ld = Vector((-0.78, 0.40, -0.27)).normalized()
        scene.view_settings.exposure = 0.52
    else:
        bg.inputs["Strength"].default_value = 0.72
        ramp.color_ramp.elements[0].color = (0.63, 0.76, 0.86, 1.0)
        ramp.color_ramp.elements[1].color = (0.12, 0.36, 0.67, 1.0)
        sun_data.energy = 3.05
        sun_data.color = (1.0, 0.94, 0.84)
        sun_data.angle = math.radians(2.2)
        ld = Vector((-0.46, 0.38, -0.80)).normalized()
        scene.view_settings.exposure = 0.28
    sun.rotation_euler = ld.to_track_quat("-Z", "Y").to_euler()


def render_shot(key, sh):
    t0 = time.time()
    hide = set()
    hide_state = {}
    obj = None
    was_hidden = None
    if "studio_ciws" in sh:
        # 独立件在保存的 .blend 里已在原点附近，镜头自动对准其上半部。
        stem = "CIWS_Type_A" if sh["studio_ciws"] == "A" else "CIWS_Type_B"
        obj = bpy.data.objects.get(stem)
        if obj is not None:
            was_hidden = obj.hide_render
            obj.hide_render = False
            obj.hide_set(False)
            loc = obj.matrix_world.translation
            top = obj.dimensions.z
            P0 = Vector((loc.x, loc.y, loc.z + top * 0.56))
            if sh["studio_ciws"] == "A":
                camgame = (loc.x - 6.8, 4.05, -(loc.y + 11.1))
                sh["lens"] = 45
                target_z = top * 0.54
            else:
                camgame = (loc.x - 9.4, 7.0, -(loc.y + 14.0))
                sh["lens"] = 40
                target_z = top * 0.455
            sh = dict(sh)
            sh["cam"] = camgame
            sh["target"] = (loc.x, target_z, -loc.y)
            hide = {o for o in scene.objects if o != obj and o.type == "MESH" and o.name not in ("PREVIEW_Sea_Plane_水面材质仅用于预览", "PREVIEW_Studio_Ground") and not o.name.startswith(stem)}
            hide_state = {o.name: (o.hide_render, o.hide_get()) for o in hide}
            # 地面换成中性摄影棚灰，避免地形穿插近景。
            water.hide_render = True
            studio_ground.hide_render = False
            set_sun(False)
            bg.inputs["Strength"].default_value = 1.15
            ramp.color_ramp.elements[0].color = (0.42, 0.47, 0.53, 1.0)
            ramp.color_ramp.elements[1].color = (0.16, 0.23, 0.34, 1.0)
        else:
            hide = set()
    else:
        water.hide_render = False
        set_sun(bool(sh.get("dusk")))
    for o in hide:
        o.hide_render = True
    cam = make_camera("PREVIEW_CAM_" + key)
    cam.data.lens = sh["lens"]
    cam.data.sensor_width = 36.0
    cam.data.clip_start = 1.0
    cam.data.clip_end = 150000.0
    if sh.get("top"):
        cam.data.type = "ORTHO"
        cam.data.ortho_scale = sh["ortho"]
        cam.location = P(*sh["cam"])
        cam.rotation_euler = (0, 0, 0)
    else:
        cam.data.type = "PERSP"
        cam.location = P(*sh["cam"])
        target = P(*sh["target"])
        cam.rotation_euler = (target - cam.location).to_track_quat("-Z", "Y").to_euler()
    scene.render.resolution_x, scene.render.resolution_y = sh["res"]
    out = (BUILD / "draft" if DRAFT else PREV) / sh["file"]
    out.parent.mkdir(exist_ok=True, parents=True)
    scene.render.filepath = str(out)
    bpy.ops.render.render(write_still=True)
    print(f"RENDERED {key} -> {out} in {time.time()-t0:.1f}s")
    for o in hide:
        hr, hv = hide_state[o.name]
        o.hide_render = hr
        o.hide_set(hv)
    if "studio_ciws" in sh and obj is not None:
        obj.hide_render = was_hidden
        obj.hide_set(True)
    water.hide_render = False
    studio_ground.hide_render = True
    if not SAVE_BLEND:
        bpy.data.objects.remove(cam, do_unlink=True)


for key, sh in SHOTS.items():
    render_shot(key, sh)
print("PREVIEW_RENDER_DONE", sorted(SHOTS.keys()))
if SAVE_BLEND and not DRAFT:
    set_sun(False)
    water.hide_render = False
    studio_ground.hide_render = True
    studio_ground.hide_set(True)
    cam = bpy.data.objects.get("PREVIEW_CAM_02") or bpy.data.objects.get("PREVIEW_CAM_01")
    if cam is not None:
        scene.camera = cam
    try:
        bpy.ops.file.pack_all()
    except Exception as e:
        print("preview pack warning", e)
    # 保存含预览灯光、相机、可丢弃的海平面代理的源文件，方便直接打开复现。
    bpy.ops.wm.save_as_mainfile(filepath=str(ASSET / "bay_crescent.blend"))
    print("PREVIEW_BLEND_SAVED", ASSET / "bay_crescent.blend")
