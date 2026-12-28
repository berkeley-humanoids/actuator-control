"""
render_thumbnails.py

Download the vendors' STEP models and render each one as a line-art thumbnail: black outlines on silhouettes,
sharp creases and part boundaries, over flat gray shading in four tones.

Every actuator in docs/data/media.json with a direct `step_url` gets its STEP file at docs/models/<id>.step. That
folder is ignored by git: the site links to the vendor for downloads. Actuators that share a link share one file
(a hard link) and one image. Images go to docs/assets/thumbnails/<id>.png, and their paths into media.json.

Usage:
    uv run --no-project --with "cadquery-ocp<8" --with moderngl --with numpy --with pillow \\
        python docs/render_thumbnails.py
    # one file, for checking the look:
    ... python docs/render_thumbnails.py --step model.step --output preview.png

Files and images that exist are kept: delete a STEP file to download it again, or pass --force to render again.
Rendering needs an EGL device (a GPU or Mesa llvmpipe); --egl-device picks one when several exist.
"""

import argparse
import io
import json
import math
import os
import shutil
import tempfile
import urllib.request
import zipfile
from pathlib import Path

import moderngl
import numpy as np
from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepGProp import BRepGProp
from OCP.BRepLib import BRepLib_ToolTriangulatedShape
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.GProp import GProp_GProps
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED, TopAbs_SOLID
from OCP.TopExp import TopExp, TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape, TopTools_IndexedMapOfShape
from PIL import Image

DOCS = Path(__file__).parent
MEDIA_JSON = DOCS / "data" / "media.json"
THUMBNAILS = DOCS / "assets" / "thumbnails"
STEP_DIR = DOCS / "models"

SIZE = 720  # output image side, px
SUPERSAMPLE = 3  # render at SIZE * SUPERSAMPLE and box-filter down, which antialiases the lines
ELEVATION_DEG = 28.0  # camera height above the plane normal to the actuator axis
AZIMUTH_DEG = 35.0
CREASE_DEG = 32.0  # normals that turn by more than this across a pixel draw a line
LINE_PX = 1.5  # interior line width at the output size
OUTLINE_PX = 3.0  # silhouette line width at the output size
LIGHT = np.array([-0.45, 0.7, 0.55])  # view space: from the upper left, toward the viewer
TONES = (255, 238, 216, 188)  # gray levels, brightest first, for the lit, side, shadow and core bands
LINE_GRAY = 20
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64)"
MAX_MEMBER_BYTES = 400 * 2**20  # skip larger archive members; vendor STEP files are well under this


# ── STEP to triangles ─────────────────────────────────────────────────────────

def read_step(path: Path):
    reader = STEPControl_Reader()
    if reader.ReadFile(str(path)) != IFSelect_RetDone:
        raise ValueError(f"cannot read STEP file {path}")
    reader.TransferRoots()
    return reader.OneShape()


def bounding_size(shape) -> float:
    box = Bnd_Box()
    BRepBndLib.Add_s(shape, box)
    if box.IsOpen():  # stray unbounded surfaces: measure the solids alone
        box = Bnd_Box()
        explorer = TopExp_Explorer(shape, TopAbs_SOLID)
        while explorer.More():
            BRepBndLib.Add_s(explorer.Current(), box)
            explorer.Next()
    x0, y0, z0, x1, y1, z1 = box.Get()
    return math.dist((x0, y0, z0), (x1, y1, z1))


def tessellate(shape):
    """Triangles of every face, with per-vertex surface normals and the index of the solid they belong to.

    Returns:
        positions (N, 3), normals (N, 3), part ids (N,), triangles (M, 3) int32.
    """
    BRepMesh_IncrementalMesh(shape, 0.0015 * bounding_size(shape), False, 0.25, True)

    solids = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_SOLID, solids)
    face_solids = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(shape, TopAbs_FACE, TopAbs_SOLID, face_solids)

    positions, normals, parts, triangles = [], [], [], []
    count = 0
    explorer = TopExp_Explorer(shape, TopAbs_FACE)
    while explorer.More():
        face = TopoDS.Face_s(explorer.Current())
        explorer.Next()
        location = TopLoc_Location()
        triangulation = BRep_Tool.Triangulation_s(face, location)
        if triangulation is None:
            continue
        BRepLib_ToolTriangulatedShape.ComputeNormals_s(face, triangulation)
        transform = location.Transformation()
        flip = face.Orientation() == TopAbs_REVERSED

        index = face_solids.FindIndex(face)
        part = 0
        if index and face_solids.FindFromIndex(index).Size():
            part = solids.FindIndex(face_solids.FindFromIndex(index).First())

        for i in range(1, triangulation.NbNodes() + 1):
            point = triangulation.Node(i).Transformed(transform)
            normal = triangulation.Normal(i).Transformed(transform)
            positions.append((point.X(), point.Y(), point.Z()))
            sign = -1.0 if flip else 1.0
            normals.append((sign * normal.X(), sign * normal.Y(), sign * normal.Z()))
            parts.append(part)
        for i in range(1, triangulation.NbTriangles() + 1):
            a, b, c = triangulation.Triangle(i).Get()
            triangles.append((count + a - 1, count + b - 1, count + c - 1))  # winding is unused: no culling
        count += triangulation.NbNodes()

    if not triangles:
        raise ValueError("the STEP file has no surfaces")
    return (np.array(positions, np.float32), np.array(normals, np.float32), np.array(parts, np.float32),
            np.array(triangles, np.int32))


# ── Orientation ───────────────────────────────────────────────────────────────

def actuator_axis(shape, positions: np.ndarray) -> np.ndarray:
    """Unit vector along the actuator's rotation axis, pointing at its output end.

    The axis is the direction shared by the largest area of cylindrical faces. Bodies without cylinders fall back
    to the principal axis of the vertex cloud that differs most from the other two. The output end is taken to be
    the end with fewer edges: connectors, labels and vents sit on the back.
    """
    area_by_direction = []
    explorer = TopExp_Explorer(shape, TopAbs_FACE)
    while explorer.More():
        face = TopoDS.Face_s(explorer.Current())
        explorer.Next()
        surface = BRepAdaptor_Surface(face)
        if surface.GetType() != GeomAbs_Cylinder:
            continue
        d = surface.Cylinder().Axis().Direction()
        direction = np.array([d.X(), d.Y(), d.Z()])
        props = GProp_GProps()
        BRepGProp.SurfaceProperties_s(face, props)
        for entry in area_by_direction:
            if abs(entry[0] @ direction) > 0.995:
                entry[1] += props.Mass()
                break
        else:
            area_by_direction.append([direction, props.Mass()])

    if area_by_direction:
        axis = max(area_by_direction, key=lambda entry: entry[1])[0]
    else:
        centered = positions - positions.mean(axis=0)
        values, vectors = np.linalg.eigh(centered.T @ centered)
        axis = vectors[:, 0] if values[1] - values[0] > values[2] - values[1] else vectors[:, 2]

    coordinates = positions @ axis
    low, high = coordinates.min(), coordinates.max()
    slab = 0.15 * (high - low)
    edges = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_EDGE, edges)
    ends = [0, 0]
    for i in range(1, edges.Size() + 1):
        curve = BRepAdaptor_Curve(TopoDS.Edge_s(edges.FindKey(i)))
        p = curve.Value((curve.FirstParameter() + curve.LastParameter()) / 2)
        t = np.array([p.X(), p.Y(), p.Z()]) @ axis
        if t < low + slab:
            ends[0] += 1
        elif t > high - slab:
            ends[1] += 1
    return axis if ends[1] <= ends[0] else -axis


def view_rotation(axis: np.ndarray) -> np.ndarray:
    """Rows are the camera's right, up and backward vectors in model coordinates, for an axis that points up."""
    helper = np.array([1.0, 0.0, 0.0]) if abs(axis[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
    x = np.cross(helper, axis)
    x /= np.linalg.norm(x)
    y = np.cross(axis, x)
    elevation, azimuth = math.radians(ELEVATION_DEG), math.radians(AZIMUTH_DEG)
    backward = math.cos(elevation) * (math.cos(azimuth) * x + math.sin(azimuth) * y) + math.sin(elevation) * axis
    right = np.cross(axis, backward)
    right /= np.linalg.norm(right)
    up = np.cross(backward, right)
    return np.stack([right, up, backward])


# ── Rendering ─────────────────────────────────────────────────────────────────

VERTEX_SHADER = """
#version 330
uniform mat4 projection;
uniform mat3 rotation;
in vec3 in_position;
in vec3 in_normal;
in float in_part;
out vec3 v_normal;
flat out float v_part;
void main() {
    gl_Position = projection * vec4(rotation * in_position, 1.0);
    v_normal = rotation * in_normal;
    v_part = in_part;
}
"""

FRAGMENT_SHADER = """
#version 330
in vec3 v_normal;
flat in float v_part;
layout(location = 0) out vec4 out_normal;
layout(location = 1) out vec4 out_part;
void main() {
    vec3 n = normalize(v_normal);
    if (n.z < 0.0) n = -n;  // STEP shells are not always consistently oriented; show the side facing the camera
    out_normal = vec4(n, 1.0);
    out_part = vec4(v_part, 0.0, 0.0, 1.0);
}
"""


def create_context(device: int | None) -> moderngl.Context:
    devices = [device] if device is not None else range(4)
    for index in devices:
        try:
            return moderngl.create_standalone_context(backend="egl", device_index=index)
        except Exception:
            continue
    raise RuntimeError("no usable EGL device; pass --egl-device")


def render_buffers(ctx, positions, normals, parts, triangles, rotation, side):
    """Normal, part-id and depth buffers of an orthographic view, each (side, side), row 0 at the top."""
    view = positions @ rotation.T
    lo, hi = view.min(axis=0), view.max(axis=0)
    center = (lo + hi) / 2
    half = 0.53 * max(hi[0] - lo[0], hi[1] - lo[1])
    depth = hi[2] - lo[2] + 1e-6
    # Orthographic projection to clip space; the nearest point (largest view z) maps to depth 0.
    projection = np.array([
        [1 / half, 0, 0, -center[0] / half],
        [0, 1 / half, 0, -center[1] / half],
        [0, 0, -2 / (1.02 * depth), 2 * center[2] / (1.02 * depth)],
        [0, 0, 0, 1],
    ], np.float32)

    program = ctx.program(vertex_shader=VERTEX_SHADER, fragment_shader=FRAGMENT_SHADER)
    program["projection"].write(projection.T.astype("f4").tobytes())
    program["rotation"].write(rotation.T.astype("f4").tobytes())
    buffers = [(ctx.buffer(positions.tobytes()), "3f", "in_position"),
               (ctx.buffer(normals.tobytes()), "3f", "in_normal"),
               (ctx.buffer(parts.tobytes()), "1f", "in_part")]
    vao = ctx.vertex_array(program, [(buffer, fmt, name) for buffer, fmt, name in buffers],
                           index_buffer=ctx.buffer(triangles.tobytes()), index_element_size=4)

    normal_texture = ctx.texture((side, side), 4, dtype="f4")
    part_texture = ctx.texture((side, side), 4, dtype="f4")
    depth_texture = ctx.depth_texture((side, side))
    framebuffer = ctx.framebuffer(color_attachments=[normal_texture, part_texture], depth_attachment=depth_texture)
    framebuffer.use()
    framebuffer.clear(0.0, 0.0, 0.0, 0.0, depth=1.0)
    ctx.enable(moderngl.DEPTH_TEST)
    vao.render(moderngl.TRIANGLES)
    ctx.finish()

    normal = np.frombuffer(normal_texture.read(), np.float32).reshape(side, side, 4)[::-1]
    part = np.frombuffer(part_texture.read(), np.float32).reshape(side, side, 4)[::-1, :, 0]
    z = np.frombuffer(depth_texture.read(), np.float32).reshape(side, side)[::-1]
    for resource in [vao, program, framebuffer, normal_texture, part_texture, depth_texture, *(b[0] for b in buffers)]:
        resource.release()
    return normal, part, z


def dilate(mask: np.ndarray, radius: float) -> np.ndarray:
    out = mask.copy()
    r = int(math.ceil(radius))
    height, width = mask.shape
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            if dx * dx + dy * dy > radius * radius or (dx == 0 and dy == 0):
                continue
            out[max(dy, 0):height + min(dy, 0), max(dx, 0):width + min(dx, 0)] |= \
                mask[max(-dy, 0):height + min(-dy, 0), max(-dx, 0):width + min(-dx, 0)]
    return out


def line_art(normal, part, z) -> Image.Image:
    covered = normal[..., 3] > 0.5
    n = normal[..., :3]

    # Edges between each pixel and its right and lower neighbors.
    edges = np.zeros(covered.shape, bool)
    cos_crease = math.cos(math.radians(CREASE_DEG))
    for a, b in [((slice(None), slice(None, -1)), (slice(None), slice(1, None))),
                 ((slice(None, -1), slice(None)), (slice(1, None), slice(None)))]:
        both = covered[a] & covered[b]
        crease = (n[a] * n[b]).sum(axis=-1) < cos_crease
        boundary = part[a] != part[b]
        step = np.abs(z[a] - z[b]) > 0.012
        edge = both & (crease | boundary | step)
        edges[a] |= edge
        edges[b] |= edge

    silhouette = covered & ~(covered & np.roll(covered, 1, 0) & np.roll(covered, -1, 0) &
                             np.roll(covered, 1, 1) & np.roll(covered, -1, 1))
    lines = dilate(edges, LINE_PX * SUPERSAMPLE / 2) | dilate(silhouette, OUTLINE_PX * SUPERSAMPLE / 2)
    alpha = dilate(covered, OUTLINE_PX * SUPERSAMPLE / 2)

    light = LIGHT / np.linalg.norm(LIGHT)
    lambert = np.clip(n @ light, 0, 1)
    gray = np.select([lambert > 0.82, lambert > 0.55, lambert > 0.25], TONES[:3], TONES[3]).astype(np.float32)
    gray[lines] = LINE_GRAY

    # Box-filter the supersampled image with premultiplied alpha.
    s = SUPERSAMPLE
    side = covered.shape[0] // s
    a = alpha.astype(np.float32)
    premultiplied = (gray * a).reshape(side, s, side, s).mean(axis=(1, 3))
    coverage = a.reshape(side, s, side, s).mean(axis=(1, 3))
    value = np.where(coverage > 0, premultiplied / np.maximum(coverage, 1e-6), 255)
    rgba = np.dstack([value, value, value, 255 * coverage]).round().clip(0, 255).astype(np.uint8)
    return Image.fromarray(rgba, "RGBA")


def render_step(ctx, path: Path, flip: bool = False) -> Image.Image:
    """Line-art image of the STEP file at `path`; `flip` shows the other end when the output end is misjudged."""
    shape = read_step(path)
    positions, normals, parts, triangles = tessellate(shape)
    axis = actuator_axis(shape, positions)
    rotation = view_rotation(-axis if flip else axis)
    normal, part, z = render_buffers(ctx, positions, normals, parts, triangles, rotation, SIZE * SUPERSAMPLE)
    return line_art(normal, part, z)


def save_png(image: Image.Image, path: Path) -> None:
    """Palette PNG with transparency: line art has few distinct colors, so this stays small."""
    image.quantize(colors=64, method=Image.Quantize.FASTOCTREE).save(path, optimize=True)


# ── Batch over media.json ─────────────────────────────────────────────────────

def extract_steps(archive: zipfile.ZipFile, folder: Path, nested: bool) -> None:
    """Write the STEP files in `archive`, and in zips inside it when `nested`, flat into `folder`.

    Member paths are dropped, so names from the archive cannot point outside `folder`.
    """
    for member in archive.infolist():
        suffix = Path(member.filename).suffix.lower()
        if member.is_dir() or member.file_size > MAX_MEMBER_BYTES:
            continue
        if suffix in (".step", ".stp"):
            target = folder / f"{sum(1 for _ in folder.iterdir())}{suffix}"
            target.write_bytes(archive.read(member))
        elif suffix == ".zip" and nested:
            with zipfile.ZipFile(io.BytesIO(archive.read(member))) as inner:
                extract_steps(inner, folder, nested=False)


def download_step(url: str, target: Path) -> None:
    """Save the STEP file at `url`, or the largest STEP file in the zip archive at `url`, as `target`."""
    with tempfile.TemporaryDirectory(dir=target.parent) as work:
        download = Path(work) / "download"
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(request, timeout=300) as response, open(download, "wb") as out:
            shutil.copyfileobj(response, out)
        steps = Path(work) / "steps"
        steps.mkdir()
        if zipfile.is_zipfile(download):
            with zipfile.ZipFile(download) as archive:
                extract_steps(archive, steps, nested=True)
        else:
            download.rename(steps / "0.step")
        found = sorted(steps.iterdir(), key=lambda path: path.stat().st_size)
        if not found:
            raise ValueError("no STEP file in the download")
        with open(found[-1], "rb") as step:
            if not step.read(64).lstrip().startswith(b"ISO-10303-21"):
                raise ValueError("the download is not a STEP file")
        found[-1].replace(target)


def download_all(media: dict, only: set[str] | None) -> None:
    """Download each direct STEP link once, to docs/models/<id>.step; ids that share a link share the file."""
    STEP_DIR.mkdir(exist_ok=True)
    links = [(actuator_id, entry["step_url"]) for actuator_id, entry in media["actuators"].items()
             if entry.get("step_url") and (not only or actuator_id in only)]
    saved = {url: STEP_DIR / f"{actuator_id}.step" for actuator_id, url in links
             if (STEP_DIR / f"{actuator_id}.step").exists()}
    for actuator_id, url in links:
        target = STEP_DIR / f"{actuator_id}.step"
        if target.exists():
            continue
        try:
            if url in saved:
                os.link(saved[url], target)
            else:
                download_step(url, target)
                saved[url] = target
        except Exception as error:  # one unreachable vendor must not stop the batch
            print(f"skip {actuator_id}: {error}")
            continue
        print(f"downloaded {actuator_id}")


def render_all(ctx, media: dict, only: set[str] | None, force: bool) -> None:
    """Render each downloaded STEP file once and record the image path of every actuator that uses it."""
    THUMBNAILS.mkdir(parents=True, exist_ok=True)
    rendered: dict[str, str] = {}  # step url -> thumbnail path, so siblings share one image
    for actuator_id, entry in media["actuators"].items():
        url = entry.get("step_url")
        step = STEP_DIR / f"{actuator_id}.step"
        if not url or not step.exists() or (only and actuator_id not in only):
            continue
        if url not in rendered:
            output = THUMBNAILS / f"{actuator_id}.png"
            if force or not output.exists():
                try:
                    image = render_step(ctx, step, flip=entry.get("render_flip", False))
                except Exception as error:  # one bad vendor file must not stop the batch
                    print(f"skip {actuator_id}: {error}")
                    continue
                save_png(image, output)
                print(f"rendered {actuator_id}")
            rendered[url] = f"assets/thumbnails/{output.name}"
        entry["thumbnail"] = rendered[url]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", nargs="*", help="actuator ids to process; default all with a direct STEP link")
    parser.add_argument("--force", action="store_true", help="render again even if the image exists")
    parser.add_argument("--step", type=Path, help="render this STEP file instead of the catalog")
    parser.add_argument("--output", type=Path, default=Path("preview.png"), help="output image for --step")
    parser.add_argument("--flip", action="store_true", help="with --step: show the other end")
    parser.add_argument("--egl-device", type=int, help="EGL device index; default the first that works")
    args = parser.parse_args()

    context = create_context(args.egl_device)
    if args.step:
        save_png(render_step(context, args.step, flip=args.flip), args.output)
    else:
        only = set(args.only) if args.only else None
        media = json.loads(MEDIA_JSON.read_text())
        download_all(media, only)
        render_all(context, media, only, args.force)
        MEDIA_JSON.write_text(json.dumps(media, indent=1, ensure_ascii=False) + "\n")
