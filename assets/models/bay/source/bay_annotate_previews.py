"""为原始渲染添加中文说明与地标标注。

输入：.workbuddy/bay_build/raw_previews 中的原始 PNG；
输出：assets/models/bay/previews 中同名标注 PNG。仅绘制文字、引线与半透明底板。
运行：python bay_annotate_previews.py <项目根>
"""
from __future__ import annotations
import math
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parents[4]
RAW = ROOT / ".workbuddy" / "bay_build" / "raw_previews"
OUT = ROOT / "assets" / "models" / "bay" / "previews"
OUT.mkdir(parents=True, exist_ok=True)
FONT_REG = r"C:\Windows\Fonts\msyh.ttc"
FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"

WATER_NOTE = "预览水面为海平面代理，不是交付海水资产；最终复用游戏 World 原版海水"
INK = (238, 244, 244, 252)
MUTED = (183, 203, 207, 242)
ACCENT = (240, 187, 92, 255)
CYAN = (118, 226, 242, 255)


def font(size, bold=False):
    return ImageFont.truetype(FONT_BOLD if bold else FONT_REG, size=size)


def rounded(draw, box, radius, fill, outline=None, width=1):
    draw.rounded_rectangle(tuple(int(v) for v in box), radius=radius, fill=fill, outline=outline, width=width)


def write_footer(img, title, note=WATER_NOTE, subtitle=None):
    W, H = img.size
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    dr = ImageDraw.Draw(layer)
    margin = max(24, int(W * 0.022))
    ftitle = font(max(20, int(W * 0.0135)), True)
    fnote = font(max(15, int(W * 0.0105)))
    # 底部信息带左深右透，避免挡住主体，且文字对比足够。
    grad_h = max(92, int(H * 0.115))
    for y in range(grad_h):
        alpha = int(182 * (1 - y / grad_h) ** 1.3)
        dr.line((0, H - grad_h + y, W, H - grad_h + y), fill=(7, 18, 25, alpha))
    # 左侧竖色条与标题。
    ty = H - margin - 56
    dr.rectangle((margin, ty + 3, margin + 4, ty + 50), fill=ACCENT)
    dr.text((margin + 17, ty), title, font=ftitle, fill=INK)
    dr.text((margin + 17, ty + 32), note, font=fnote, fill=MUTED)
    if subtitle:
        tw = dr.textlength(subtitle, font=fnote)
        dr.text((W - margin - tw, ty + 32), subtitle, font=fnote, fill=MUTED)
    return Image.alpha_composite(img.convert("RGBA"), layer).convert("RGB")


def annotate_top():
    img = Image.open(RAW / "01_top_overview.png").convert("RGBA")
    W, H = img.size
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    dr = ImageDraw.Draw(layer)
    # 顶视相机中心(0,0)，正交尺度 30050m 映射到 1600px。
    def p(x, z):
        return (W / 2 + x / 30050.0 * W, H / 2 + z / 30050.0 * W)
    # 标题卡片。
    rounded(dr, (42, 36, 705, 132), 16, (6, 21, 31, 204), (186, 205, 205, 64), 1)
    dr.text((65, 48), "新月湾", font=font(48, True), fill=INK)
    dr.text((252, 64), "Crescent Bay", font=font(27), fill=ACCENT)
    dr.text((66, 101), "候选海湾地图 顶视正交总览　北在上　单位米", font=font(21), fill=MUTED)
    # 内湾、外海弱标注。
    bx, by = p(-700, 1300)
    dr.text((bx, by), "新 月 内 湾", font=font(34), fill=(193, 224, 232, 100), anchor="mm")
    dr.text((1330, 120), "外 海", font=font(29), fill=(193, 224, 232, 115), anchor="mm")
    # 地标标签：anchor 是地图真实坐标；label 是左上角标签位置；颜色区分阵营、港口、自然地标。
    items = [
        (p(-5150, -5200), (190, 420), "A  月弧航空基地", "跑道、四座拱顶机堡、塔台与两座近防炮", CYAN),
        (p(-7071, 589), (72, 698), "鹰嘴山雷达站", "978 米峰顶的格构塔、雷达帆与球形雷达罩", (226, 222, 208, 255)),
        (p(-6030, 1750), (70, 836), "月港会馆", "铜绿穹顶钟楼与整平台地广场", ACCENT),
        (p(-4800, 330), (620, 720), "月港集装箱码头", "6 台岸桥、7 座仓库、536 个集装箱", (255, 167, 106, 255)),
        (p(-240, 7156), (860, 1210), "风岭风电场", "6 台三叶片风机沿南侧山脊布置", (231, 239, 235, 255)),
        (p(6400, 2300), (1170, 845), "B  海上锚地", "海垒一号与二号固定炮台、十枚航标浮标", (255, 146, 134, 255)),
        (p(7540, 3650), (1222, 1032), "灯塔礁 归航灯塔", "红白塔身、发光灯室与守塔人小屋", (255, 221, 152, 255)),
        (p(-2810, 5190), (650, 1098), "南湾村", "19 栋彩瓦民居、广场石井与渔业码头", (142, 222, 170, 255)),
    ]
    fnt = font(25, True)
    fsub = font(17)
    for (ax, ay), (lx, ly), title, sub, col in items:
        # 自适应标签宽度。
        tw = max(dr.textlength(title, font=fnt), dr.textlength(sub, font=fsub))
        box = (lx, ly, lx + tw + 48, ly + 65)
        # 引线先画，标签盖在上层。
        dr.line([(ax, ay), (lx, ly + 33)], fill=col[:3] + (190,), width=2)
        dr.ellipse((ax - 9, ay - 9, ax + 9, ay + 9), outline=(255, 255, 255, 240), width=2, fill=col[:3] + (235,))
        dr.ellipse((ax - 3, ay - 3, ax + 3, ay + 3), fill=(8, 22, 29, 255))
        rounded(dr, box, 10, (6, 20, 29, 206), col[:3] + (140,), 1)
        dr.rectangle((lx + 10, ly + 12, lx + 13, ly + 51), fill=col)
        dr.text((lx + 23, ly + 6), title, font=fnt, fill=INK)
        dr.text((lx + 24, ly + 38), sub, font=fsub, fill=MUTED)
    # 底部比例尺与说明。顶视 30050 m 对应 1600 px。
    kmpx = 5000.0 / 30050.0 * W
    sx, sy = 62, H - 202
    dr.line((sx, sy, sx + kmpx, sy), fill=INK, width=5)
    dr.line((sx, sy - 8, sx, sy + 8), fill=INK, width=3)
    dr.line((sx + kmpx, sy - 8, sx + kmpx, sy + 8), fill=INK, width=3)
    dr.line((sx + kmpx / 2, sy - 6, sx + kmpx / 2, sy + 6), fill=INK, width=2)
    dr.text((sx + kmpx + 16, sy - 16), "5 km", font=font(23, True), fill=INK)
    dr.text((sx, sy + 17), "海岸沙滩仅绘于内湾低坡；外岸为竖直岩壁接入海面", font=font(19), fill=MUTED)
    img = Image.alpha_composite(img, layer).convert("RGB")
    return write_footer(img, "01　顶视正交总览｜新月湾候选地图", WATER_NOTE + "　标注为后期说明", "渲染：Blender 5.3.1 EEVEE")


def annotate_callouts(img, note, callouts):
    W, H = img.size
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    dr = ImageDraw.Draw(layer)
    fc = font(25, True)
    for (lx, ly), (ax, ay), text, col in callouts:
        tw = dr.textlength(text, font=fc)
        box = (lx, ly, lx + tw + 32, ly + 42)
        # 引线折断为：标签中点→锚点。
        px = min(max(ax, box[0]), box[2])
        py = box[3] if ay > box[3] else (box[1] if ay < box[1] else (box[1] + box[3]) / 2)
        dr.line([(px, py), (ax, ay)], fill=col[:3] + (215,), width=2)
        dr.ellipse((ax - 6, ay - 6, ax + 6, ay + 6), fill=col[:3] + (255,), outline=(16, 26, 32, 240), width=2)
        rounded(dr, box, 9, (6, 19, 27, 208), col[:3] + (155,), 1)
        dr.rectangle((box[0] + 8, box[1] + 9, box[0] + 11, box[3] - 9), fill=col)
        dr.text((box[0] + 19, box[1] + 4), text, font=fc, fill=INK)
    return Image.alpha_composite(img.convert("RGBA"), layer).convert("RGB")


def main():
    annotated_top = annotate_top()
    annotated_top.save(OUT / "01_top_overview.png", optimize=True)
    titles = {
        "02_flight_bay_approach.png": ("02　从东南海上接近新月湾", "中空总览　相机高度 2250 m　焦距 30 mm"),
        "03_flight_runway_departure.png": ("03　月弧航空基地起飞方向", "中空　相机高度 1250 m　焦距 29 mm"),
        "04_flight_harbor_low.png": ("04　低空飞入月港内湾", "低空　相机高度 330 m　焦距 29 mm"),
        "05_town_harbor_closeup.png": ("05　月港镇、月港会馆与集装箱港近景", "中低空斜俯　相机高度 620 m　焦距 35 mm"),
        "06_bay_interior_to_south_ridge.png": ("06　湾内望向南岸村落与风岭", "低空　相机高度 330 m　焦距 36 mm"),
        "09_lighthouse_and_east_isles.png": ("09　灯塔礁与归航灯塔", "近景　相机高度 230 m　焦距 40 mm"),
        "10_west_ridges_dusk.png": ("10　西侧山脊暮色与鹰嘴山雷达站", "暮色光照　相机高度 1020 m　焦距 32 mm"),
        "11_sea_forts_closeup.png": ("11　B 锚地海垒炮台与航标浮标", "近景　相机高度 112 m　焦距 62 mm"),
    }
    for name, (title, sub) in titles.items():
        raw = Image.open(RAW / name).convert("RGB")
        # 图片为 1760x990；在底部标题带内已写明预览海水性质。
        final = write_footer(raw, title, WATER_NOTE, sub)
        final.save(OUT / name, optimize=True)
    # 07 隼眼：摄影棚独立件细节标注。坐标为最终1600×1000图像的近似投影位置。
    a = Image.open(RAW / "07_ciws_type_a_detail.png").convert("RGB")
    a = annotate_callouts(a, "A", [
        ((58, 290), (315, 438), "七管转管炮", ACCENT),
        ((1020, 190), (875, 308), "白色球形搜索雷达罩", ACCENT),
        ((1045, 705), (1138, 650), "外挂供弹鼓与识别环", CYAN),
        ((1225, 806), (1190, 756), "展开式驻锄", (142, 222, 170, 255)),
    ])
    a = write_footer(a, "07　近防炮 A 型｜隼眼七管转管近防炮", "摄影棚细节预览，无预览水面。独立 GLB 根节点原点位于底部回转轴中心。", "1600×1000　相机距约 13 m")
    a.save(OUT / "07_ciws_type_a_detail.png", optimize=True)
    b = Image.open(RAW / "08_ciws_type_b_detail.png").convert("RGB")
    b = annotate_callouts(b, "B", [
        ((56, 405), (490, 523), "双联六管炮，共十二管", ACCENT),
        ((1020, 180), (840, 287), "橙带球形搜索雷达罩", ACCENT),
        ((1160, 400), (858, 382), "光电跟踪球", CYAN),
        ((1120, 695), (1005, 620), "侧面装甲与散热格栅", (142, 222, 170, 255)),
    ])
    b = write_footer(b, "08　近防炮 B 型｜穹垒双联六管要塞近防炮", "摄影棚细节预览，无预览水面。独立 GLB 根节点原点位于底部回转轴中心。", "1600×1000　相机距约 17 m")
    b.save(OUT / "08_ciws_type_b_detail.png", optimize=True)
    # 联系表便于总览，不替代单张原图。
    files = ["01_top_overview.png", "02_flight_bay_approach.png", "03_flight_runway_departure.png", "04_flight_harbor_low.png",
             "05_town_harbor_closeup.png", "06_bay_interior_to_south_ridge.png", "07_ciws_type_a_detail.png", "08_ciws_type_b_detail.png",
             "09_lighthouse_and_east_isles.png", "10_west_ridges_dusk.png", "11_sea_forts_closeup.png"]
    sheet = Image.new("RGB", (2400, 1450), (10, 24, 32))
    dr = ImageDraw.Draw(sheet)
    # 4 列 3 行；总览为方形并居中于同尺寸格中。
    thumb_w, thumb_h = 552, 345
    cells = []
    for row in range(3):
        for col in range(4):
            cells.append((44 + col * (thumb_w + 30), 126 + row * (thumb_h + 34)))
    for name, (x, y) in zip(files, cells):
        im = Image.open(OUT / name).convert("RGB")
        if name.startswith("01"):
            im = im.resize((345, 345), Image.Resampling.LANCZOS)
            sheet.paste(im, (x + (thumb_w - 345) // 2, y))
        else:
            im.thumbnail((thumb_w, thumb_h), Image.Resampling.LANCZOS)
            ox = x + (thumb_w - im.width) // 2
            sheet.paste(im, (ox, y))
        dr.rectangle((x, y, x + thumb_w, y + thumb_h), outline=(62, 88, 98), width=1)
    dr.text((48, 32), "新月湾 Crescent Bay｜建模预览联系表", font=font(38, True), fill=INK)
    dr.text((1720, 46), "Blender 5.3.1　原创建模与程序化贴图", font=font(21), fill=ACCENT)
    dr.text((48, 1378), "候选资产 V0.1　仅建模阶段　预览水面为海平面代理，最终复用游戏原版海水", font=font(22), fill=MUTED)
    dr.text((1745, 1378), "11 张原图见 previews 目录", font=font(22), fill=ACCENT)
    sheet.save(OUT / "00_preview_contact_sheet.jpg", quality=92, optimize=True)
    print("ANNOTATED", len(files), "previews")


if __name__ == "__main__":
    main()
