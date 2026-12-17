"""写出 16bit 高度图、从导出文件复算统计并生成 manifest.json。

运行：python bay_finalize_manifest.py <项目根>
不修改 GLB、模型或游戏代码。
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import struct
import sys
import zlib
from datetime import datetime
from pathlib import Path

import numpy as np
from PIL import Image

from bay_common import (
    AIRBASE_CENTER, ASSET_VERSION, BAY_CX, BAY_CZ, DISPLAY_NAME, ENGLISH_NAME, HEIGHT_ENCODE_MAX, ISLANDS,
    MAP_ID, NX, NZ, XMAX, XMIN, ZMAX, ZMIN,
)

ROOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parents[4]
ASSET = ROOT / "assets" / "models" / "bay"
BUILD = ROOT / ".workbuddy" / "bay_build"
REPORT = json.loads((BUILD / "build_report.json").read_text(encoding="utf-8"))


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1048576), b""):
            h.update(chunk)
    return h.hexdigest()


def write_gray16_png(path, rows_north_to_south_uint16):
    """显式写 PNG color type 0, bit depth 16, 网络字节序，避免 Pillow 的 16 位模式歧义。"""
    arr = np.asarray(rows_north_to_south_uint16, dtype=">u2")
    h, w = arr.shape
    raw = bytearray()
    for row in arr:
        raw.append(0)
        raw.extend(row.tobytes())

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 16, 0, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")
    Path(path).write_bytes(png)


def read_gray16_png(path):
    data = Path(path).read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    pos = 8
    idat = bytearray()
    width = height = None
    while pos < len(data):
        ln, tag = struct.unpack_from(">I4s", data, pos)
        body = data[pos + 8:pos + 8 + ln]
        if tag == b"IHDR":
            width, height, bit, color, comp, filt, interlace = struct.unpack(">IIBBBBB", body)
            assert (bit, color, interlace) == (16, 0, 0)
        elif tag == b"IDAT":
            idat.extend(body)
        pos += 12 + ln
    raw = zlib.decompress(bytes(idat))
    rows = []
    stride = width * 2 + 1
    for y in range(height):
        assert raw[y * stride] == 0
        rows.append(np.frombuffer(raw, dtype=">u2", count=width, offset=y * stride + 1))
    return np.stack(rows).astype(np.uint16)


def glb_stats(path):
    b = Path(path).read_bytes()
    magic, ver, length = struct.unpack_from("<4sII", b, 0)
    assert magic == b"glTF" and ver == 2 and length == len(b)
    jlen, jtype = struct.unpack_from("<II", b, 12)
    j = json.loads(b[20:20 + jlen])
    bin_start = 20 + jlen + 8
    acc = j["accessors"]
    mesh_tris = []
    mesh_verts = []
    for mesh in j.get("meshes", []):
        mt = mv = 0
        for p in mesh["primitives"]:
            if "indices" in p:
                mt += acc[p["indices"]]["count"] // 3
            else:
                mt += acc[p["attributes"]["POSITION"]]["count"] // 3
            mv += acc[p["attributes"]["POSITION"]]["count"]
        mesh_tris.append(mt)
        mesh_verts.append(mv)
    inst_tris = inst_verts = inst_prims = mesh_nodes = 0
    for n in j.get("nodes", []):
        if "mesh" in n:
            mesh_nodes += 1
            inst_tris += mesh_tris[n["mesh"]]
            inst_verts += mesh_verts[n["mesh"]]
            inst_prims += len(j["meshes"][n["mesh"]]["primitives"])
    images = j.get("images", [])
    return {
        "bytes": len(b), "sha256": sha256(path), "gltfVersion": j.get("asset", {}).get("version"),
        "generator": j.get("asset", {}).get("generator"), "nodes": len(j.get("nodes", [])),
        "meshNodes": mesh_nodes, "uniqueMeshes": len(j.get("meshes", [])),
        "materials": len(j.get("materials", [])), "textures": len(j.get("textures", [])), "images": len(images),
        "allImagesEmbedded": all(i.get("mimeType") == "image/png" and "bufferView" in i for i in images),
        "uniqueMeshTriangles": sum(mesh_tris), "sceneTrianglesIncludingSharedInstances": inst_tris,
        "uniqueMeshPositionVertices": sum(mesh_verts), "sceneVerticesIncludingSharedInstances": inst_verts,
        "drawCallsPrimitiveCount": inst_prims, "extensionsUsed": j.get("extensionsUsed", []),
        "nodeNames": [n.get("name") for n in j.get("nodes", [])],
    }


def main():
    npz = np.load(BUILD / "bay_heightfield.npz")
    xs, zs, H = npz["x"], npz["z"], npz["h"].astype(np.float64)
    assert len(xs) == NX and len(zs) == NZ and xs[0] == XMIN and xs[-1] == XMAX and zs[0] == ZMIN and zs[-1] == ZMAX
    # PNG 第一行是北侧 ZMIN，与 NPZ 的 H[j=0] 一致，不能再上下翻转。
    q = np.rint(np.clip(H / HEIGHT_ENCODE_MAX, 0.0, 1.0) * 65535.0).astype(np.uint16)
    hp = ASSET / "heightmap_16bit.png"
    write_gray16_png(hp, q)
    q2 = read_gray16_png(hp)
    assert np.array_equal(q, q2) and q2.shape == (NZ, NX)
    # 给 05c-map-assets.js 使用的无头二进制高度场：行优先、北到南，平台小端 uint16。
    # 与 PNG 解码后的节点值逐元素相同，避免浏览器 Canvas 将 16 位灰度压成 8 位。
    hb = ASSET / "heightmap_16bit.bin"
    hb.write_bytes(q.astype("<u2").tobytes(order="C"))
    assert len(hb.read_bytes()) == NX * NZ * 2
    assert np.array_equal(np.frombuffer(hb.read_bytes(), dtype="<u2").reshape(NZ, NX), q2)
    decoded = q2.astype(np.float64) / 65535.0 * HEIGHT_ENCODE_MAX
    assert np.max(np.abs(decoded - H)) <= HEIGHT_ENCODE_MAX / 65535.0 * 0.51
    assert np.all(q2[H <= 0] == 0) and np.all(q2[H > 0] > 0)
    land = H > 0
    max_idx = np.unravel_index(np.argmax(H), H.shape)

    # 主要导出文件：从真实 GLB 解析，不复制脚本自报数。
    glb = glb_stats(ASSET / "bay_world.glb")
    lod = glb_stats(ASSET / "bay_world_lod.glb")
    ciws_a = glb_stats(ASSET / "ciws" / "ciws_type_a.glb")
    ciws_b = glb_stats(ASSET / "ciws" / "ciws_type_b.glb")

    # 校验独立 glTF 的 URI 与外置资源齐全。
    gt_path = ASSET / "gltf" / "bay_world.gltf"
    gt = json.loads(gt_path.read_text(encoding="utf-8"))
    uris = [b["uri"] for b in gt.get("buffers", []) if "uri" in b] + [im["uri"] for im in gt.get("images", []) if "uri" in im]
    missing = [u for u in uris if not (gt_path.parent / u).exists()]
    assert not missing, missing

    textures = []
    for p in sorted((ASSET / "textures").glob("*.png")):
        with Image.open(p) as im:
            textures.append({"file": "textures/" + p.name, "width": im.width, "height": im.height, "mode": im.mode,
                             "bytes": p.stat().st_size, "sha256": sha256(p)})

    previews = []
    titles = {
        "00_preview_contact_sheet.jpg": "标注版联系表",
        "01_top_overview.png": "顶视正交总览",
        "02_flight_bay_approach.png": "从东南海上中空接近，整座月牙岛与内湾",
        "03_flight_runway_departure.png": "月弧航空基地跑道、机堡与塔台起飞方向",
        "04_flight_harbor_low.png": "低空飞入月港内湾，集装箱港、南防波堤与南部山脊",
        "05_town_harbor_closeup.png": "月港镇、月港会馆、仓库群、集装箱堆场与岸桥近景",
        "06_bay_interior_to_south_ridge.png": "湾内低空望向南岸村落、沙滩与风岭",
        "07_ciws_type_a_detail.png": "隼眼七管转管近防炮摄影棚细节",
        "08_ciws_type_b_detail.png": "穹垒双联六管要塞近防炮摄影棚细节",
        "09_lighthouse_and_east_isles.png": "灯塔礁与归航灯塔近景",
        "10_west_ridges_dusk.png": "西侧山脊暮色，雷达站、会馆、港口与海滨小镇",
        "11_sea_forts_closeup.png": "海垒一号炮台与B锚地航标近景",
    }
    for rel, title in titles.items():
        p = ASSET / "previews" / rel
        if p.exists():
            with Image.open(p) as im:
                previews.append({"file": "previews/" + rel, "title": title, "width": im.width, "height": im.height, "bytes": p.stat().st_size, "sha256": sha256(p)})

    A_SPAWN = [-5150.0, 1300.0, -5200.0]
    B_SPAWN = [6400.0, 1000.0, 2300.0]
    A_SURF = REPORT["pads"][0]["surfaceY"]
    dist = math.hypot(B_SPAWN[0] - A_SPAWN[0], B_SPAWN[2] - A_SPAWN[2])
    WALL_R = 11800.0
    ciws = REPORT["ciws"]
    # 移动端/接入摘要。
    landmarks = [
        {"id": "airbase_yuehu", "name": "月弧航空基地", "type": "A 阵营陆上基地", "center": [AIRBASE_CENTER[0], A_SURF, AIRBASE_CENTER[1]],
         "runway": {"length": 1980.0, "width": 132.0, "yawRad": round(math.atan2(0.659, 0.752), 6), "heading": "沿月牙岛西北段切线，朝向可俯看内湾与港口"},
         "features": ["沥青跑道与七段式跑道号", "四座半椭圆拱顶机堡", "玻璃塔台、旋转监视雷达与通信杆", "三座燃料储罐与输油管", "保障楼、营房、器材库、风向袋、高杆灯", "两座 CIWS 硬化炮位"]},
        {"id": "yuegang_port", "name": "月港集装箱码头", "type": "港口", "quay": REPORT["harbor"]["quay"],
         "cranes": 6, "cranePositions": REPORT["harbor"]["crane_positions"], "warehouses": 7, "containerStacks": REPORT["harbor"]["container_stacks"],
         "containerUnits": REPORT["harbor"]["container_units"], "maxStackLayers": REPORT["harbor"]["max_stack_layers"], "features": ["橙白岸桥、A 字架与吊具悬箱", "红瓦与蓝灰瓦港仓", "四个颜色的集装箱与堆位", "黄色车道标线、护舷、缆桩、轨道"]},
        {"id": "yuegang_civic_hall", "name": "月港会馆", "type": "钟楼地标", "position": REPORT["civic_hall"]["position"], "groundY": REPORT["pads"][1]["surfaceY"], "plazaTopY": REPORT["civic_hall"]["plazaTopY"],
         "features": ["双翼新古典立面与石柱", "中央钟楼四面钟盘、钟室与铜钟", "铜绿八角穹顶与风向标", "下沉石基圆广场、四角灯柱"]},
        {"id": "returning_lighthouse", "name": "归航灯塔", "type": "离岸灯塔", "rockCenter": REPORT["lighthouse"]["position"], "rockTopY": REPORT["lighthouse"]["groundY"],
         "towerRoofTopY": REPORT["lighthouse"]["roofTopY"], "features": ["红白相间收分塔身与圆窗", "环形观景廊、栏杆、发光灯室", "铜绿穹顶、球形顶饰与避雷针", "守塔人小屋、石基、烟囱与门窗"]},
        {"id": "eagle_crest_radar", "name": "鹰嘴山雷达站", "type": "山顶雷达站", "position": REPORT["radar"]["position"], "groundY": REPORT["radar"]["groundY"], "topY": REPORT["radar"]["peakVisualTopY"],
         "features": ["橙白航空警示色格构塔", "大型预警雷达帆、馈源臂与警示灯", "白色大型球形雷达罩与橙色腰线", "混凝土掩体、太阳能板、卫星碟、微波天线"]},
        {"id": "windridge", "name": "风岭风电场", "type": "山脊风电", "count": 6, "turbines": REPORT["wind_farm"]["turbines"], "features": ["锥形钢塔与法兰环", "机舱、轮毂、测风桅杆、航空灯", "三叶片扭转翼型，六台相位各异"]},
        {"id": "harbor_breakwaters", "name": "北防波堤与南防波堤", "type": "港湾防护", "south": REPORT["harbor_extra"]["breakwaters"]["south"], "north": REPORT["harbor_extra"]["breakwaters"]["north"], "features": ["抛石斜坡、混凝土巡查道", "绿色与红色导航灯桩、透镜与顶标"]},
        {"id": "timber_piers", "name": "渔业木栈桥", "type": "码头", "list": REPORT["harbor_extra"]["piers"]},
        {"id": "south_bay_village", "name": "南湾村", "type": "南岸村落", "center": REPORT["villages"]["south"]["center"], "surfaceY": REPORT["villages"]["south"]["surfaceY"], "houses": len(REPORT["villages"]["south"]["houses"]), "features": ["彩色坡顶民居", "中心广场石井与木顶"]},
        {"id": "north_cape_village", "name": "北岬村", "type": "北岸村落", "center": REPORT["villages"]["north"]["center"], "surfaceY": REPORT["villages"]["north"]["surfaceY"], "houses": len(REPORT["villages"]["north"]["houses"]), "features": ["彩色坡顶民居", "中心广场石井与木顶"]},
        {"id": "sea_forts", "name": "海垒一号与海垒二号", "type": "B 阵营海上固定炮台", "positions": REPORT["ciws"]["places"], "features": ["收分混凝土沉箱与防撞钢带", "后置指挥掩体、旋转搜索雷达", "弹药箱、旗杆、系泊绞盘、救生圈", "甲板栏杆与顶部 CIWS 炮座"]},
        {"id": "anchorage_buoys", "name": "B 锚地航标浮标", "type": "航道标识", "center": [6400.0, 2300.0], "ringRadius": 1050.0, "count": 10, "buoys": REPORT["harbor_extra"]["buoys"]["list"]},
        {"id": "yuegang_old_pier", "name": "月港老栈桥", "type": "历史木栈桥", "note": "西南岸的月港老栈桥与两座渔码头合计三座木栈桥，载于 timber_piers.list"},
    ]

    files = {}
    for rel in ["bay_crescent.blend", "bay_world.glb", "bay_world_lod.glb", "heightmap_16bit.png", "heightmap_16bit.bin", "ciws/ciws_type_a.glb", "ciws/ciws_type_b.glb", "gltf/bay_world.gltf", "gltf/bay_world.bin"]:
        p = ASSET / rel
        files[rel] = {"bytes": p.stat().st_size, "sha256": sha256(p)}
    for t in textures:
        files[t["file"]] = {"bytes": t["bytes"], "sha256": t["sha256"]}
    for p in sorted((ASSET / "gltf" / "textures").glob("*.png")):
        files["gltf/textures/" + p.name] = {"bytes": p.stat().st_size, "sha256": sha256(p)}

    manifest = {
        "schema": "maritime-air-combat.map-manifest/1",
        "assetVersion": ASSET_VERSION, "mapId": MAP_ID, "displayName": DISPLAY_NAME, "englishName": ENGLISH_NAME,
        "status": "model_and_preview_candidate_not_integrated", "generatedAt": datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S %z"),
        "modelingBaselineGameVersion": REPORT["game_version_context"], "reportedProjectVersionAtDelivery": "v3.8.71_2026-12-16",
        "modelUrl": "bay_world.glb",
        "authorship": "本项目原创程序化建模与原创程序化贴图；未下载第三方模型、图片或 HDRI；未启用插件素材库。",
        "coordinateSystem": {"units": "meter", "up": "+Y", "right": "+X", "depth": "+Z", "handedness": "right-handed",
                             "authoring": "Blender (X,Y,Z) = game (x,-z,y)，glTF 2.0 默认 Y-up 导出后回到游戏坐标 (x,y,z)",
                             "azimuthConvention": "CIWS yaw 绕游戏 +Y 轴，0° 朝 -Z；朝向向量 = [-sin(yaw),0,-cos(yaw)]"},
        "terrain": {"domain": {"xMin": XMIN, "xMax": XMAX, "zMin": ZMIN, "zMax": ZMAX}, "widthX": XMAX - XMIN, "depthZ": ZMAX - ZMIN,
                    "gridNodes": {"nx": NX, "nz": NZ}, "gridSpacingXZ": [round(float(xs[1] - xs[0]), 9), round(float(zs[1] - zs[0]), 9)],
                    "seaLevel": 0.0, "landNodes": int(land.sum()), "landMinY": round(float(H[land].min()), 6), "landMaxY": round(float(H.max()), 6),
                    "maxHeightAt": [float(xs[max_idx[1]]), round(float(zs[max_idx[0]]), 6)],
                    "topMeshTriangles": REPORT["terrain"]["land_triangles"], "verticalCliffs": {"fromTopToY": -46.0, "triangles": REPORT["terrain"]["cliff_triangles"]},
                    "surfaceRule": "海面为原版 World 水体 y=0，不在 GLB 内。陆地面只在 y>0 处存在，岸边沿高度场等值线裁成清晰竖直岩壁，岩壁穿过 y=0，无水平陆地面贴在海平面上。",
                    "biomeNotes": "主岛为月牙形环抱内湾，西侧最高；内湾低坡为原创草地、裸岩、沙滩北纬贴图；外岸为悬崖；十座独立礁岛颜色分绿丘、玄武岩与灯塔礁。"},
        "heightmap": {"file": "heightmap_16bit.png", "format": "PNG 灰度 16 位无符号，color type 0，bit depth 16，非隔行，PNG 网络大端", "width": NX, "height": NZ,
                      "orientation": "第一行北端 z=-15000，最后一行南端 z=+15000；第一列西端 x=-12000，最后一列东端 x=+12000；行列均包含端点。",
                      "sampleMeaning": "节点对齐的地表顶高，海上节点为 0。", "encodedMin": 0, "encodedMax": 65535,
                      "decodeFormula": "surfaceY_m = uint16BigEndian / 65535 * 2048.0", "heightMinMeters": 0.0, "heightMaxMeters": HEIGHT_ENCODE_MAX, "quantizationMeters": HEIGHT_ENCODE_MAX / 65535.0,
                      "runtimeSampling": "建议双线性采样归一化 x,z 到 [0,NX-1]/[0,NZ-1]；值 <= 1.0 m 视为海面返回 0，否则返回正高度。网格外为深海 0。不要把正高度再减去海平面。",
                      "binaryFile": "heightmap_16bit.bin", "binaryFormat": "无文件头，行优先 561 行 × 449 列，每节点 little-endian uint16；第 0 行北端 zMin，第 0 列西端 xMin；与同目录 16bit PNG 节点值一一对应。",
                      "binaryBytes": hb.stat().st_size, "binarySha256": sha256(hb),
                      "measured": {"landNodeMinDecoded": round(float(decoded[H > 0].min()), 6), "landNodeMaxDecoded": round(float(decoded.max()), 6), "maxRoundTripErrorMeters": round(float(np.max(np.abs(decoded - H))), 6),
                                   "seaNodes": int((q2 == 0).sum()), "sha256": sha256(hp)},
                      "note": "高度场为运行时物理/出生/贴地参考；GLB 顶面是按高度场裁边的展示网格，两者在海岸线亚网格处可有数米级差异。"},
        "playableAirspace": {"shape": "circle", "center": [0.0, 0.0], "radius": WALL_R, "softBoundary": WALL_R, "boundaryPush": 11000.0, "aiArenaRadius": 11000.0,
                             "note": "建议值。既有代码以原点为圆心的空气墙；半径 11800 的圆完整落在 24000×30000 地形域内，并完整包住双方 3600m 补给圈。请 lead 结合实际平衡决定。"},
        "factions": {
            "A": {"role": "land_base", "name": "月弧航空基地", "spawnSuggested": A_SPAWN, "spawnSurfacePoint": [-5150.0, -5200.0], "surfaceY": A_SURF,
                  "clearanceAboveSurface": round(A_SPAWN[1] - A_SURF, 3), "supplyCenter": [-5150.0, A_SURF, -5200.0],
                  "note": "现有 placeLocalSpawn 使用 max(sp.y, ground+950) 并朝地图原点；此处 sp.y=1300 高于 surfaceY+950=1296.791，生效高度 1300m。"},
            "B": {"role": "sea_anchorage", "name": "东部海上锚地", "spawnSuggested": B_SPAWN, "spawnSurfacePoint": [6400.0, 2300.0], "surfaceY": 0.0, "waterY": 0.0,
                  "clearanceAboveSurface": 1000.0, "supplyCenter": [6400.0, 0.0, 2300.0],
                  "note": "B 锚地在月牙岛外海开口，不烘入舰船；建议由 lead 在原位生成游戏原有水面舰艇作为舰队，保留现有近防炮与战舰逻辑。海垒一号/二号是固定岸炮/海堡基座，可作为 CIWS 阵地。"},
        },
        "supplyZones": [{"team": "A", "center": [-5150.0, A_SURF, -5200.0], "radius": 3600.0}, {"team": "B", "center": [6400.0, 0.0, 2300.0], "radius": 3600.0}],
        "separation": {"spawnHorizontalMeters": round(dist, 3), "sumSupplyRadii": 7200.0, "gapBetweenSupplyCircles": round(dist - 7200.0, 3),
                       "aCenterToOrigin": round(math.hypot(-5150, -5200), 3), "bCenterToOrigin": round(math.hypot(6400, 2300), 3),
                       "bothSupplyCirclesFullyInsideWall": bool(math.hypot(-5150, -5200) + 3600 < WALL_R and math.hypot(6400, 2300) + 3600 < WALL_R),
                       "note": "两补给圈不重叠，圆心间净交战区宽度见 gapBetweenSupplyCircles。"},
        "ciws": ciws,
        "landmarks": landmarks,
        "islandList": [{"id": i["id"], "kind": i["kind"], "center": [i["x"], i["z"]], "rx": i["rx"], "rz": i["rz"], "angleRad": i["angle"], "peakY": i["peak"]} for i in ISLANDS],
        "settlement": {"townName": "月港镇", "townhouses": REPORT["town"]["house_count"], "southVillageHouses": len(REPORT["villages"]["south"]["houses"]), "northVillageHouses": len(REPORT["villages"]["north"]["houses"]),
                       "wallTypes": ["奶油灰泥", "蜜桃灰泥", "薄荷灰泥", "暖灰石砌"], "roofTypes": ["赤陶瓦", "板岩蓝灰瓦"], "floorHeightTown": 4.3, "floorHeightVillage": 4.0},
        "harbor": {"quay": REPORT["harbor"]["quay"], "warehouses": REPORT["harbor"]["warehouses"], "containerYard": {"columns": 5, "stacks": REPORT["harbor"]["container_stacks"], "containers": REPORT["harbor"]["container_units"], "maxLayers": REPORT["harbor"]["max_stack_layers"]},
                   "cranes": REPORT["harbor"]["crane_positions"], "breakwaters": REPORT["harbor_extra"]["breakwaters"], "piers": REPORT["harbor_extra"]["piers"], "buoys": REPORT["harbor_extra"]["buoys"]},
        "vegetation": REPORT["vegetation"],
        "lod": {"strategy": "中远景 LOD：主文件中重复的静态建筑细节已按区域与材质合并；另导出纯远景低模 bay_world_lod.glb，可单独或按距离切换。", "glb": lod, "omits": ["独立树木", "城镇道路标线", "集装箱堆场", "浮标", "近防炮与海垒炮台", "机坪标线、储罐、加油设施等微细节"],
                "whatItKeeps": ["减面的地形与岸壁", "城镇与两村简化房屋体量及彩瓦屋顶", "月弧基地跑道、机库、塔台", "码头、港仓、岸桥、会馆、灯塔、雷达站、风机、防波堤"],
                "note": "主 GLB 三角面包含联接复制的四座 CIWS 实例绘制量；唯一网格三角面小于场景绘制三角面。LOD 是真实独立导出文件，不是仅改扩展名的副本。"},
        "exports": {
            "bay_world.glb": glb,
            "gltf/bay_world.gltf": {"fallback": True, "externalUrisChecked": len(uris), "missing": missing, "bytes": gt_path.stat().st_size, "sha256": sha256(gt_path),
                                    "note": "拆分 glTF + .bin + textures/；与 GLB 同一源场景，Y-up，无 Draco 压缩。适合作为上传后缀受限时的备选；未在游戏前端实测。"},
            "bay_world_lod.glb": lod, "ciws/ciws_type_a.glb": ciws_a, "ciws/ciws_type_b.glb": ciws_b,
        },
        "geometryTotals": {"mainUniqueMeshTriangles": glb["uniqueMeshTriangles"], "mainSceneDrawnTriangles": glb["sceneTrianglesIncludingSharedInstances"], "mainUniquePositionVertices": glb["uniqueMeshPositionVertices"],
                           "mainMaterials": glb["materials"], "mainTexturesEmbedded": glb["textures"], "mainDrawCallsPrimitiveCount": glb["drawCallsPrimitiveCount"],
                           "lodTriangles": lod["uniqueMeshTriangles"], "lodRatioToMainDrawn": round(lod["sceneTrianglesIncludingSharedInstances"] / glb["sceneTrianglesIncludingSharedInstances"], 4),
                           "ciwsATriangles": ciws_a["uniqueMeshTriangles"], "ciwsBTriangles": ciws_b["uniqueMeshTriangles"],
                           "buildScriptSelfCheckUniqueTriangles": REPORT["unique_triangle_sum"], "buildScriptSelfCheckDrawnTrianglesIncludingInstances": REPORT["rendered_triangle_sum_including_shared_ciws_instances"],
                           "note": "此处全部由最终 GLB 访问器重新统计，非仅复制建模脚本估计。"},
        "objectTrianglesInWorldGLB": REPORT["object_triangles"],
        "textures": textures,
        "textureSummary": {"count": len(textures), "bytes": sum(t["bytes"] for t in textures), "maxWidth": max(t["width"] for t in textures), "maxHeight": max(t["height"] for t in textures),
                           "terrainSize": [1600, 2000], "tilingDetails": "512×512（少量 256）", "format": "全部原创程序化 PNG，glTF PBR baseColorTexture；粗糙度、金属度、自发光为 Principled BSDF 标量因子，未烘焙法线贴图。",
                           "embeddedInMainGLB": glb["images"], "allImagesEmbedded": glb["allImagesEmbedded"], "note": "GLB 内嵌全部使用的 22 张原始 PNG；gltf/textures 为拆分版副本。"},
        "materials": {"count": glb["materials"], "pbr": "glTF metallic-roughness PBR，由 Blender Principled BSDF 导出", "alpha": "全部不透明，无透明混合海水", "extensionsUsed": glb["extensionsUsed"], "names": REPORT["materials"]},
        "previews": previews,
        "rawPreviewSources": [{"file": "previews/raw/" + p.name, "width": Image.open(p).width, "height": Image.open(p).height, "bytes": p.stat().st_size, "sha256": sha256(p)} for p in sorted((ASSET / "previews" / "raw").glob("*.png")) if (ASSET / "previews" / "raw").exists()],
        "source": {"blend": "bay_crescent.blend", "blendNote": "含打包贴图、可编辑网格与分层集合；80_相机与灯光、99_预览水面_不导出为预览辅助，不属于运行时资产。", "scripts": ["source/bay_common.py", "source/bay_generate_textures.py", "source/bay_build_blend.py", "source/bay_render_previews.py", "source/bay_annotate_previews.py", "source/bay_finalize_manifest.py"], "runtimePathToken": "/preview"},
        "water": {"runtimeAssetIncluded": False, "note": "GLB/glTF 不含整片海水或预览平面。预览水面只是带原创波纹纹理的 Blender PBR 代理；游戏运行时继续复用原版 World 的 _buildSea/_buildSky/_buildLights 和海水着色、波浪、反射、雾、昼夜。", "seaLevel": 0.0},
        "integration": {
            "status": "ready_for_lead_review_not_connected_to_game",
            "suggestedTheaterKey": "bay", "suggestedStartGameArgument": "bay", "registrationName": "bay", "assetDirectory": "assets/models/bay/",
            "doNotChangeThisRound": ["未改 src/05-world.js 及其他游戏JS", "未改房间/权威判定/近防炮战斗逻辑", "未改现有海岸线地图或将其下线", "未改排行榜/联机协议"],
            "leadChecklist": ["确认合法性与资产体量后，决定是否在 World 中注册 theater 'bay' 加载本 GLB/heightmap", "按本 manifest 的 spawnSuggested、supplyZones、playableAirspace 替换/扩展当前硬编码塔位（仅代码侧任务）", "海水继续原版；不要把预览代理贴图或平面导出到运行时", "若在游戏中使用本模型自带四座静态 CIWS 节点，请勿在完全相同位置再叠加一套可见代理；游戏业务对象另建", "运行 groundHeightAt 用 heightmap_16bit.png 解码并注意双线性边界与海面0", "在 file://、手机 WebView 与 Toy 上传实测 GLB 或拆分 glTF 的加载和后缀支持"],
        },
        "knownLimitations": [
            "仅建模与预览，未接入游戏，未载入实际 Three.js r149 前端实测，未知实际 draw call 合并、内存、帧率与平台上传后缀表现。",
            "没有实现骨骼、旋转炮塔动画或可动部件层级；CIWS A/B 是完整静置网格，原点在底部回转轴，可用根节点整体 yaw；俯仰角与局部枢轴写在 manifest 供后续绑定时参考，未做独立节点绑定。",
            "地形采用约 53.57m 等距网格和裁边，远景纹理相对柔和；从贴脸地面视角看植被为低模几何，水域边缘阴影受预览代理光照影响，不等同最终游戏实机渲染。",
            "海垒两座固定海上炮台与灯塔礁、其他礁岛是静态装饰/基座本体，没有额外碰撞体；游戏碰撞/命中仍须由 lead 按 heightmap 或包围体定义。",
            "GLB 材质仅 baseColorTexture + 标量 metallic/roughness/emissive；无单独法线贴图、AO、金属粗糙度打包贴图，未做 Draco 压缩。材质含 KHR_materials_emissive_strength 拓展，目标加载器是否支持该拓展未在本机实测。",
            "B 舰队舰船未烘入 GLB；预览仅展示锚地浮标、海垒炮台与灯塔礁。原版舰船/战斗判定应由 lead 接入。",
            "未替换或改坏原版海面、天空、座舱、HUD、音频；游戏版本未升级。",
        ],
        "files": files,
    }
    # 把高度图与其余校验结果写在最后，确保生成的 manifest 自己不含递归哈希。
    (ASSET / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print("HEIGHTMAP_OK", q2.shape, int(q2.min()), int(q2.max()), "roundtrip_max_err_m", float(np.max(np.abs(decoded - H))))
    print("GLB_STATS", glb["uniqueMeshTriangles"], glb["sceneTrianglesIncludingSharedInstances"], glb["drawCallsPrimitiveCount"], glb["materials"], glb["textures"])
    print("LOD_STATS", lod["uniqueMeshTriangles"], lod["sceneTrianglesIncludingSharedInstances"], lod["drawCallsPrimitiveCount"])
    print("CIWS_STATS", ciws_a["uniqueMeshTriangles"], ciws_b["uniqueMeshTriangles"])
    print("MANIFEST", ASSET / "manifest.json", (ASSET / "manifest.json").stat().st_size)
    print("DIST", round(dist, 3), "GAP", round(dist - 7200, 3))


if __name__ == "__main__":
    main()
