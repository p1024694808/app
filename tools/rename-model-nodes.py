#!/usr/bin/env python3
"""把 GLB 里「纯数字网格名」按 rig 清单批量改成 app.js 自适配能认的语义节点名。

用法:
    python tools/rename-model-nodes.py <input.glb> <spec.json> <output.glb>

spec.json 格式（几何坐标无关，只按旧节点名里的 id 匹配）:
    {
      "doors": {"lf": [41, 44, ...], "rf": [...], "lr": [...], "rr": [...]},
      "windows": {"lf": 144, "rf": 152, "lr": 143, "rr": 151},
      "trunk": [15, 16, ...],
      "hood": [59],
      "sunroof": [150, 36],
      "wheelPrefixes": {"rr": "mesh_7_22_nr_", "rf": "mesh_7_22_nr.001_", ...},
      "wheelIds": {"lf": [77, 78, ...], ...}
    }

改名后的节点名形如 `mesh_0_<新id>_nr_lf_door` / `..._lf_window` / `..._trunk` /
`..._hood` / `..._sunroof` / `..._lf_wheel`，其中新 id 唯一（原 id 可能重复，不能继续用）。
"""
import json
import struct
import sys


def load_glb(path):
    data = open(path, 'rb').read()
    magic, version, total = struct.unpack_from('<4sII', data, 0)
    assert magic == b'glTF', 'not a GLB'
    pos = 12
    chunks = []
    while pos < total:
        length, ctype = struct.unpack_from('<I4s', data, pos)
        payload = data[pos + 8: pos + 8 + length]
        chunks.append((ctype, payload))
        pos += 8 + length
    js = json.loads(chunks[0][1].decode('utf-8'))
    rest = []
    for ctype, payload in chunks[1:]:
        rest.append((ctype, payload))
    return js, rest


def save_glb(js, rest, path):
    js_bytes = json.dumps(js, ensure_ascii=False).encode('utf-8')
    pad = (4 - len(js_bytes) % 4) % 4
    js_bytes += b' ' * pad
    body = struct.pack('<I4s', len(js_bytes), b'JSON') + js_bytes
    for ctype, payload in rest:
        pad = (4 - len(payload) % 4) % 4
        body += struct.pack('<I4s', len(payload), ctype) + payload + b'\0' * pad
    out = struct.pack('<4sII', b'glTF', 2, 12 + len(body)) + body
    open(path, 'wb').write(out)


def main():
    if len(sys.argv) != 4:
        print(__doc__)
        sys.exit(1)
    src, spec_path, dst = sys.argv[1], sys.argv[2], sys.argv[3]
    spec = json.load(open(spec_path, encoding='utf-8-sig'))
    js, rest = load_glb(src)

    nodes = js.get('nodes', [])
    # 旧 id → 节点下标（只处理带 mesh 的节点）
    import re
    id_re = re.compile(r'^mesh_\d+_(\d+)_nr')
    by_id = {}
    max_id = 0
    for i, n in enumerate(nodes):
        nm = n.get('name') or ''
        m = id_re.match(nm)
        if not m:
            continue
        oid = int(m.group(1))
        max_id = max(max_id, oid)
        by_id.setdefault(oid, []).append(i)

    assign = {}  # node index -> suffix

    def assign_ids(ids, suffix):
        if ids is None:
            return
        if isinstance(ids, (int, str)):
            ids = [ids]
        for oid in ids:
            for i in by_id.get(int(oid), []):
                assign.setdefault(i, suffix)

    for k, oid in (spec.get('windows') or {}).items():
        assign_ids(oid, f'{k}_window')
    for k, ids in (spec.get('doors') or {}).items():
        assign_ids([x for x in ids if x not in set((spec.get('windows') or {}).values())], f'{k}_door')
    assign_ids(spec.get('trunk'), 'trunk')
    assign_ids(spec.get('hood'), 'hood')
    assign_ids(spec.get('sunroof'), 'sunroof')
    for k, ids in (spec.get('wheelIds') or {}).items():
        assign_ids(ids, f'{k}_wheel')
    for k, prefix in (spec.get('wheelPrefixes') or {}).items():
        for i, n in enumerate(nodes):
            nm = n.get('name') or ''
            if n.get('mesh') is None:
                continue
            if nm.startswith(prefix) and i not in assign:
                assign[i] = f'{k}_wheel'

    next_id = max_id + 1000
    changed = 0
    for i in sorted(assign):
        n = nodes[i]
        n['name'] = f'mesh_0_{next_id}_nr_{assign[i]}'
        next_id += 1
        changed += 1

    save_glb(js, rest, dst)
    print(f'{src} -> {dst}: renamed {changed} nodes, new id range {max_id + 1000}..{next_id - 1}')


if __name__ == '__main__':
    main()
