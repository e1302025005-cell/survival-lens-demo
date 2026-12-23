import gzip
import io
import json
import math
from pathlib import Path

from PIL import Image, ImageDraw


DATA_DIR = Path(__file__).resolve().parent
SOURCE_PATH = DATA_DIR / "hirakata-map.json"
RASTER_SIZE = 2048


def polygons_for_feature(feature, key):
    geometry_type = feature.get("t", "Polygon")
    coordinates = feature[key]
    return coordinates if geometry_type == "MultiPolygon" else [coordinates]


def feature_bounds(polygons):
    points = [point for polygon in polygons for ring in polygon for point in ring]
    return [
        min(point[0] for point in points),
        min(point[1] for point in points),
        max(point[0] for point in points),
        max(point[1] for point in points),
    ]


def point_to_pixel(point, bounds):
    west, south, east, north = bounds
    return (
        (point[0] - west) / (east - west) * (RASTER_SIZE - 1),
        (north - point[1]) / (north - south) * (RASTER_SIZE - 1),
    )


def draw_hazard_image(features, coordinate_key, color_for_feature, bounds, output_path):
    image = Image.new("RGBA", (RASTER_SIZE, RASTER_SIZE), (0, 0, 0, 0))

    for feature in features:
        color = color_for_feature(feature)
        for polygon in polygons_for_feature(feature, coordinate_key):
            rings = [[point_to_pixel(point, bounds) for point in ring] for ring in polygon]
            all_points = [point for ring in rings for point in ring]
            left = max(0, math.floor(min(point[0] for point in all_points)) - 1)
            top = max(0, math.floor(min(point[1] for point in all_points)) - 1)
            right = min(RASTER_SIZE, math.ceil(max(point[0] for point in all_points)) + 2)
            bottom = min(RASTER_SIZE, math.ceil(max(point[1] for point in all_points)) + 2)
            if left >= right or top >= bottom:
                continue

            mask = Image.new("L", (right - left, bottom - top), 0)
            draw = ImageDraw.Draw(mask)
            draw.polygon(
                [(x - left, y - top) for x, y in rings[0]],
                fill=255,
            )
            for hole in rings[1:]:
                draw.polygon([(x - left, y - top) for x, y in hole], fill=0)

            overlay = Image.new("RGBA", mask.size, color)
            overlay.putalpha(mask.point(lambda value: value * color[3] // 255))
            image.alpha_composite(overlay, (left, top))

    image.save(output_path, format="PNG", optimize=True)


def write_gzip_json(path, value):
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    output = io.BytesIO()
    with gzip.GzipFile(fileobj=output, mode="wb", compresslevel=9, mtime=0) as compressed:
        compressed.write(encoded)
    path.write_bytes(output.getvalue())


def main():
    source = json.loads(SOURCE_PATH.read_text(encoding="utf-8"))
    route_flood = []
    for feature in source["flood"]:
        polygons = polygons_for_feature(feature, "g")
        route_flood.append({**feature, "b": feature_bounds(polygons)})

    route_landslides = []
    for feature in source["landslides"]:
        polygons = polygons_for_feature(feature, "r")
        route_landslides.append({**feature, "b": feature_bounds(polygons)})

    base_map = {
        "bounds": source["bounds"],
        "roads": source["roads"],
        "shelters": source["shelters"],
        "outline": source["outline"],
    }
    write_gzip_json(DATA_DIR / "hirakata-map.json.gz", base_map)
    write_gzip_json(
        DATA_DIR / "hirakata-hazards.json.gz",
        {"flood": route_flood, "landslides": route_landslides},
    )

    depth_colors = {
        1: (77, 170, 229, 71),
        2: (255, 194, 87, 79),
        3: (255, 137, 82, 87),
        4: (242, 91, 116, 92),
        5: (181, 82, 226, 102),
    }
    draw_hazard_image(
        source["flood"],
        "g",
        lambda feature: depth_colors.get(int(feature.get("d", 0)), depth_colors[1]),
        source["bounds"],
        DATA_DIR / "hirakata-flood.png",
    )
    draw_hazard_image(
        source["landslides"],
        "r",
        lambda feature: (255, 76, 110, 115)
        if feature["t"] == "red"
        else (250, 205, 75, 97),
        source["bounds"],
        DATA_DIR / "hirakata-landslide.png",
    )

    for path in (
        DATA_DIR / "hirakata-map.json.gz",
        DATA_DIR / "hirakata-hazards.json.gz",
        DATA_DIR / "hirakata-flood.png",
        DATA_DIR / "hirakata-landslide.png",
    ):
        print(f"{path.name}: {path.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
