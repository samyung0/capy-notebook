"""One scene's drawn film under a changed coding, for its size (and, with `round`, its fidelity).
usage: variant.py <flags> <scene.py> <out.cmv> [--take <original.take>]
flags, joined by +:  base    the exporter as it is
                     19      zstd level 19 instead of 9
                     planes  residuals zigzagged and stored as byte planes (not a film a reader takes)
                     grid    records' floats as integers on a 1/65,536 grid (not a film a reader takes)
                     round   records' floats rounded to that grid but stored as the format stores
                             them: a film every reader takes, to check what `grid` would look like
"""
import json, sys
from collections import Counter
import numpy as np
from cmv_manimgx import cmv, export as E

flags, scene, out = set(sys.argv[1].split("+")), sys.argv[2], sys.argv[3]
take = sys.argv[5] if len(sys.argv) > 5 and sys.argv[4] == "--take" else None
STEP = 65536.0

if "planes" in flags:
    def put_ints(o, a):
        o.u32(a.shape[0]); o.u8(a.shape[1])
        v = np.ascontiguousarray(a.T).astype("<i4")
        v = ((v << 1) ^ (v >> 31)).astype("<u4")
        o.raw(np.ascontiguousarray(v.view(np.uint8).reshape(-1, 4).T).tobytes())
    cmv.put_ints = put_ints

if flags & {"grid", "round"}:
    def records(self, records, part, base=None, base2=None):
        R = np.frombuffer(records, np.uint8).reshape(-1, cmv.RECORD_BYTES)
        keys = R[:, : 8 * cmv.KEY_FIELDS].copy().view("<u8")
        ids = np.array([self.id(int(k)) for k in keys.ravel()], np.int64).reshape(keys.shape)
        fl = R[:, 56:64].copy().view("<i4").astype(np.int64)
        f = R[:, 64:].copy().view("<f4")
        g = np.round(np.nan_to_num(f.astype(np.float64), posinf=0, neginf=0) * STEP)
        g = np.clip(g, -2**31 + 1, 2**31 - 1)
        if "grid" in flags:
            floats = g.astype(np.int64)
        else:  # the rounded value's own float32 bits: what a reader of `grid` would hand the player
            floats = cmv.ordered(np.where(np.isfinite(f), g / STEP, f).astype("<f4"))
        q = np.concatenate([ids, fl, floats], 1)
        coding, r = cmv.code(q, base, base2, False)
        start = len(self.out.parts)
        self.out.u8(coding)
        cmv.put_ints(self.out, r)
        self.raw[part] += sum(len(x) for x in self.out.parts[start:])
        return q
    E.Exporter.records = records

settings = E.Settings(form="drawn", take=take)
if "19" in flags:
    settings.level = 19
s = E.export(scene, out, settings=settings)
print(json.dumps({"variant": sys.argv[1], "scene": s["scene"], "MB": s["MB"], "parts": s["drawn_parts_MB"],
                  "render_s": s["render_s"], "encode_s": s["encode_s"]}))
