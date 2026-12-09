"""
Convert a car 3D model folder (1.obj + 1.mtl + BMP/PNG/JPG textures) into a single
compact binary glTF 2.0 (.glb) file for cloud on-demand hot-update delivery.

Preserves exact OBJ group names (for doors/windows/hood/trunk/sunroof/wheels/plates)
and exact MTL material names (for paint/glass/lamps/tires/rims/plates).
"""

import io
import json
import os
from pathlib import Path
import struct
import sys

import numpy as np
from PIL import Image


def parse_mtl(mtl_path: Path) -> dict:
    mats = {}
    cur = None
    for raw in mtl_path.read_text("utf-8", errors="ignore").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 1)
        if len(parts) < 2:
            continue
        k, v = parts[0], parts[1].strip()
        if k == "newmtl":
            cur = mats[v] = {"name": v, "kd": [0.8, 0.8, 0.8], "d": 1.0, "map_kd": None}
        elif cur is not None:
            if k == "Kd":
                nums = [float(x) for x in v.split()[:3]]
                if len(nums) == 3:
                    cur["kd"] = nums
            elif k == "d":
                try:
                    cur["d"] = float(v)
                except ValueError:
                    pass
            elif k == "map_Kd":
                cur["map_kd"] = Path(v).name
    return mats


def find_texture_file(folder: Path, filename: str) -> Path | None:
    if not filename:
        return None
    direct = folder / filename
    if direct.exists():
        return direct
    low = filename.lower()
    for p in folder.iterdir():
        if p.is_file() and p.name.lower() == low:
            return p
    return None


def encode_texture(tex_path: Path, max_dim: int = 1024) -> tuple[bytes, str]:
    img = Image.open(tex_path)
    if max(img.size) > max_dim:
        img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    has_alpha = img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info)
    if has_alpha:
        img.convert("RGBA").save(buf, format="PNG", optimize=True)
        return buf.getvalue(), "image/png"
    img.convert("RGB").save(buf, format="JPEG", quality=86, optimize=True)
    return buf.getvalue(), "image/jpeg"


def convert_obj_to_glb(src_dir: str, out_glb: str, y_offset: float = 0.0, scale: float = 1.0):
    folder = Path(src_dir).resolve()
    obj_path = folder / "1.obj"
    mtl_path = folder / "1.mtl"
    if not obj_path.exists():
        objs = list(folder.glob("*.obj"))
        if not objs:
            raise FileNotFoundError(f"No .obj found in {folder}")
        obj_path = objs[0]
    if not mtl_path.exists():
        mtls = list(folder.glob("*.mtl"))
        mtl_path = mtls[0] if mtls else None

    mats_meta = parse_mtl(mtl_path) if mtl_path and mtl_path.exists() else {}

    vs = []
    vts = []
    vns = []
    # mesh_buckets[(group_name, mat_name)] -> list of triangle vertex tuples (vi, vti, vni)
    buckets: dict[tuple[str, str], list[tuple[int, int, int]]] = {}
    cur_g = "car_body"
    cur_m = "default"

    with obj_path.open("r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            c0 = line[:2]
            if c0 == "v ":
                p = line.split()
                vs.append((float(p[1]) * scale, float(p[2]) * scale + y_offset, float(p[3]) * scale))
            elif c0 == "vt":
                p = line.split()
                vts.append((float(p[1]), 1.0 - float(p[2])))
            elif c0 == "vn":
                p = line.split()
                vns.append((float(p[1]), float(p[2]), float(p[3])))
            elif c0 == "g " or c0 == "o ":
                name = line[2:].strip()
                if name:
                    cur_g = name
            elif line.startswith("usemtl "):
                cur_m = line[7:].strip() or "default"
            elif c0 == "f ":
                toks = line.split()[1:]
                if len(toks) < 3:
                    continue
                poly = []
                for t in toks:
                    parts = t.split("/")
                    vi = int(parts[0])
                    vi = vi - 1 if vi > 0 else len(vs) + vi
                    vti = -1
                    if len(parts) > 1 and parts[1]:
                        vti = int(parts[1])
                        vti = vti - 1 if vti > 0 else len(vts) + vti
                    vni = -1
                    if len(parts) > 2 and parts[2]:
                        vni = int(parts[2])
                        vni = vni - 1 if vni > 0 else len(vns) + vni
                    poly.append((vi, vti, vni))
                arr = buckets.setdefault((cur_g, cur_m), [])
                v0 = poly[0]
                for i in range(1, len(poly) - 1):
                    arr.append(v0)
                    arr.append(poly[i])
                    arr.append(poly[i + 1])

    vs_arr = np.array(vs, dtype=np.float32)
    vts_arr = np.array(vts, dtype=np.float32) if vts else np.zeros((0, 2), dtype=np.float32)
    vns_arr = np.array(vns, dtype=np.float32) if vns else np.zeros((0, 3), dtype=np.float32)

    bin_chunks = []
    bin_len = 0

    def append_bin(data: bytes) -> tuple[int, int]:
        nonlocal bin_len
        pad = (4 - (bin_len % 4)) % 4
        if pad:
            bin_chunks.append(b"\x00" * pad)
            bin_len += pad
        off = bin_len
        bin_chunks.append(data)
        bin_len += len(data)
        return off, len(data)

    buffer_views = []
    accessors = []
    images = []
    textures = []
    materials = []
    meshes = []
    nodes = []

    def add_bv(data: bytes, target: int | None = None) -> int:
        off, length = append_bin(data)
        bv = {"buffer": 0, "byteOffset": off, "byteLength": length}
        if target is not None:
            bv["target"] = target
        idx = len(buffer_views)
        buffer_views.append(bv)
        return idx

    # Build textures & materials
    tex_index_by_file = {}
    mat_index_by_name = {}
    used_mats = sorted({m for (_, m) in buckets.keys()})
    for mname in used_mats:
        meta = mats_meta.get(mname, {"kd": [0.8, 0.8, 0.8], "d": 1.0, "map_kd": None})
        pbr = {
            "baseColorFactor": [
                float(meta["kd"][0]),
                float(meta["kd"][1]),
                float(meta["kd"][2]),
                float(meta.get("d", 1.0)),
            ],
            "metallicFactor": 0.1,
            "roughnessFactor": 0.5,
        }
        tex_file = meta.get("map_kd")
        if tex_file:
            resolved = find_texture_file(folder, tex_file)
            if resolved:
                tkey = resolved.name.lower()
                if tkey not in tex_index_by_file:
                    img_bytes, mime = encode_texture(resolved)
                    bv_idx = add_bv(img_bytes)
                    img_idx = len(images)
                    images.append({"bufferView": bv_idx, "mimeType": mime, "name": resolved.stem})
                    tex_idx = len(textures)
                    textures.append({"source": img_idx})
                    tex_index_by_file[tkey] = tex_idx
                pbr["baseColorTexture"] = {"index": tex_index_by_file[tkey]}
                pbr["baseColorFactor"] = [1.0, 1.0, 1.0, 1.0]
        mat_idx = len(materials)
        materials.append({"name": mname, "pbrMetallicRoughness": pbr, "doubleSided": True})
        mat_index_by_name[mname] = mat_idx

    # Build indexed primitives per (group, mat)
    total_tris = 0
    for (gname, mname), tri_verts in buckets.items():
        if not tri_verts:
            continue
        uniq_map = {}
        u_pos = []
        u_uv = []
        u_norm = []
        indices = []
        has_uv = False
        has_norm = False

        for tup in tri_verts:
            idx = uniq_map.get(tup)
            if idx is None:
                idx = len(u_pos)
                uniq_map[tup] = idx
                vi, vti, vni = tup
                u_pos.append(vs_arr[vi])
                if 0 <= vti < len(vts_arr):
                    u_uv.append(vts_arr[vti])
                    has_uv = True
                else:
                    u_uv.append((0.0, 0.0))
                if 0 <= vni < len(vns_arr):
                    u_norm.append(vns_arr[vni])
                    has_norm = True
                else:
                    u_norm.append((0.0, 1.0, 0.0))
            indices.append(idx)

        pos_np = np.asarray(u_pos, dtype=np.float32)
        pmin = pos_np.min(axis=0).tolist()
        pmax = pos_np.max(axis=0).tolist()
        pos_bv = add_bv(pos_np.tobytes(), 34962)
        pos_acc = len(accessors)
        accessors.append({
            "bufferView": pos_bv,
            "componentType": 5126,
            "count": len(pos_np),
            "type": "VEC3",
            "min": pmin,
            "max": pmax,
        })

        attrs = {"POSITION": pos_acc}

        if has_norm:
            n_np = np.asarray(u_norm, dtype=np.float32)
            n_bv = add_bv(n_np.tobytes(), 34962)
            n_acc = len(accessors)
            accessors.append({
                "bufferView": n_bv,
                "componentType": 5126,
                "count": len(n_np),
                "type": "VEC3",
            })
            attrs["NORMAL"] = n_acc

        if has_uv:
            uv_np = np.asarray(u_uv, dtype=np.float32)
            uv_bv = add_bv(uv_np.tobytes(), 34962)
            uv_acc = len(accessors)
            accessors.append({
                "bufferView": uv_bv,
                "componentType": 5126,
                "count": len(uv_np),
                "type": "VEC2",
            })
            attrs["TEXCOORD_0"] = uv_acc

        if len(pos_np) <= 65535:
            idx_np = np.asarray(indices, dtype=np.uint16)
            idx_comp = 5123
        else:
            idx_np = np.asarray(indices, dtype=np.uint32)
            idx_comp = 5125
        idx_bv = add_bv(idx_np.tobytes(), 34963)
        idx_acc = len(accessors)
        accessors.append({
            "bufferView": idx_bv,
            "componentType": idx_comp,
            "count": len(idx_np),
            "type": "SCALAR",
        })

        mesh_idx = len(meshes)
        meshes.append({
            "name": gname,
            "primitives": [{
                "attributes": attrs,
                "indices": idx_acc,
                "material": mat_index_by_name[mname],
            }],
        })
        nodes.append({"name": gname, "mesh": mesh_idx})
        total_tris += len(indices) // 3

    pad_end = (4 - (bin_len % 4)) % 4
    if pad_end:
        bin_chunks.append(b"\x00" * pad_end)
        bin_len += pad_end
    bin_blob = b"".join(bin_chunks)

    gltf = {
        "asset": {"version": "2.0", "generator": "buick-3d-ios obj_to_glb"},
        "scene": 0,
        "scenes": [{"nodes": list(range(len(nodes)))}],
        "nodes": nodes,
        "meshes": meshes,
        "materials": materials,
        "buffers": [{"byteLength": len(bin_blob)}],
        "bufferViews": buffer_views,
        "accessors": accessors,
    }
    if images:
        gltf["images"] = images
    if textures:
        gltf["textures"] = textures

    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jpad = (4 - (len(json_bytes) % 4)) % 4
    if jpad:
        json_bytes += b" " * jpad

    total_size = 12 + 8 + len(json_bytes) + 8 + len(bin_blob)
    out_path = Path(out_glb)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total_size))
        f.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        f.write(json_bytes)
        f.write(struct.pack("<II", len(bin_blob), 0x004E4942))
        f.write(bin_blob)

    print(
        f"GLB_OK {out_path} | size={out_path.stat().st_size / 1048576:.2f} MB | "
        f"meshes={len(meshes)} | mats={len(materials)} | tex={len(images)} | tris={total_tris}"
    )


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python obj_to_glb.py <src_dir> <out_glb> [y_offset]")
        sys.exit(1)
    y_off = float(sys.argv[3]) if len(sys.argv) > 3 else 0.0
    convert_obj_to_glb(sys.argv[1], sys.argv[2], y_offset=y_off)
