"""Score the wall extraction against the benchmark set of manual linework.

Each folder here is one pair: `slice.las` (the point slice), `manual.dxf` (hand-drawn
linework, LWPOLYLINE/LINE, open or closed) and `pair.json` (notes, expected style).

For every pair and every mode it runs the Python prototype and, unless --no-js, the browser
version (slice-viewer-test/extract.js under Node), then scores the output against the manual
lines. Results go to `results/<date>.json` (with --save), the Python output of every mode is
written as a DXF to `results/dxf/<pair>-auto-<walls>-<angles>.dxf` (for checking in TBC/CAD),
and a table is printed.

Metrics (all lengths are along the manual lines, sampled every 1 cm):
  recall_all        share of manual length with an auto line (fitted + assumed) within tol
  recall_supported  same, counting only manual length that has scan points within `support`
  recall_with_prop  recall_all if every proposal were accepted
  precision         share of auto (fitted + assumed) length within tol of a manual line
  offset_mm         median / p90 distance auto→manual where both exist
  corner_mm         per manual vertex, distance to the nearest auto corner (line end); max/median
  angle_diff_deg    per manual edge, |angle(manual) − angle(auto lines matched to it)|; max/median
  review_items      proposals + doorway gaps + lines flagged to check
"""
import argparse
import datetime as dt
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import ezdxf
import laspy
import numpy as np
from scipy.spatial import cKDTree

HERE = Path(__file__).resolve().parent
PROTO = HERE.parent / "prototype"
sys.path.insert(0, str(PROTO))
import extract as pyx  # noqa: E402

MODES = [("straight", "best"), ("straight", "exact"), ("realistic", "best"), ("realistic", "exact")]
LINE_KINDS = ("fitted", "assumed", "hint", "glazing")


def sample(p0, p1, step=0.01):
    p0, p1 = np.asarray(p0, float), np.asarray(p1, float)
    n = max(2, int(np.hypot(*(p1 - p0)) / step) + 1)
    return p0 + (p1 - p0) * np.linspace(0, 1, n)[:, None]


def read_manual(path):
    segs = []
    for e in ezdxf.readfile(path).modelspace():
        t = e.dxftype()
        if t == "LWPOLYLINE":
            pts = [(p[0], p[1]) for p in e.get_points()]
            if e.closed and pts and pts[0] != pts[-1]:
                pts.append(pts[0])
        elif t == "POLYLINE":
            pts = [(v.dxf.location[0], v.dxf.location[1]) for v in e.vertices]
            if e.is_closed and pts and pts[0] != pts[-1]:
                pts.append(pts[0])
        elif t == "LINE":
            pts = [tuple(e.dxf.start)[:2], tuple(e.dxf.end)[:2]]
        else:
            continue
        segs += [(a, b) for a, b in zip(pts[:-1], pts[1:]) if np.hypot(b[0] - a[0], b[1] - a[1]) > 0.005]
    return segs


def run_python(P, walls, angles, dxf_path=None, z=0.0):
    prm = pyx.Params(walls=walls, angles=angles)
    _, segs, props, report = pyx.extract(P[:, :2], prm, None)
    if dxf_path:
        pyx.write_dxf(str(dxf_path), segs, props, z)
    lines = [dict(p0=s.p0.tolist(), p1=s.p1.tolist(), kind=s.kind) for s in segs]
    proposals = [dict(p0=p.p0.tolist(), p1=p.p1.tolist(), kind=p.kind) for p in props]
    return lines, proposals, report


def run_js(P, walls, angles, dxf_path=None, z=0.0):
    if walls != "straight":
        return None  # browser version has straight walls only so far
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        np.ascontiguousarray(P[:, :2], dtype="<f8").tofile(td / "xy.f64")
        if P.shape[1] > 2:
            np.ascontiguousarray(P[:, 2], dtype="<f8").tofile(td / "z.f64")
        (td / "p.json").write_text(json.dumps({"angles": angles}))
        subprocess.run(["node", str(HERE / "run_js.js"), str(td / "xy.f64"), str(td / "p.json"), str(td / "o.json")] + ([str(td / "z.f64")] if P.shape[1] > 2 else []),
                       check=True)
        R = json.loads((td / "o.json").read_text())
    if dxf_path:
        S = lambda d: pyx.Seg(np.array(d["p0"]), np.array(d["p1"]), kind=d["kind"], note=d.get("note") or "")
        pyx.write_dxf(str(dxf_path), [S(d) for d in R["lines"]], [S(d) for d in R["proposals"]], z)
    return R["lines"], R["proposals"], R["report"]


def angle_of(a, b):
    return np.degrees(np.arctan2(b[1] - a[1], b[0] - a[0])) % 180


def score(man_segs, lines, proposals, scan, tol, support):
    auto = [s for s in lines if s["kind"] in LINE_KINDS]
    M_parts = [sample(*s) for s in man_segs]
    M = np.vstack(M_parts)
    A = np.vstack([sample(s["p0"], s["p1"]) for s in auto]) if auto else np.empty((0, 2))
    AP = np.vstack([A] + [sample(p["p0"], p["p1"]) for p in proposals]) if proposals else A
    big = np.full(len(M), 9e9)
    d_auto = cKDTree(A).query(M)[0] if len(A) else big
    d_ap = cKDTree(AP).query(M)[0] if len(AP) else big
    supported = scan.query(M)[0] <= support
    hit = d_auto <= tol
    man_tree = cKDTree(M)
    prec = float((man_tree.query(A)[0] <= tol).mean()) if len(A) else 0.0

    # corners: manual vertices vs auto line ends
    verts = np.unique(np.round(np.array([p for s in man_segs for p in s]), 4), axis=0)
    ends = np.array([p for s in auto for p in (s["p0"], s["p1"])]) if auto else np.zeros((1, 2)) + 9e9
    corner = cKDTree(ends).query(verts)[0] * 1000

    # angle per manual edge vs the auto lines that lie along it
    adiff = []
    for (a, b), P in zip(man_segs, M_parts):
        if np.hypot(b[0] - a[0], b[1] - a[1]) < 0.3:
            continue
        am = angle_of(a, b)
        best = None
        for s in auto:
            L = np.hypot(*np.subtract(s["p1"], s["p0"]))
            if s["kind"] != "fitted" or L < 0.3:
                continue
            if np.median(cKDTree(P).query(sample(s["p0"], s["p1"]))[0]) > tol:
                continue
            d = abs((angle_of(s["p0"], s["p1"]) - am + 90) % 180 - 90)
            best = d if best is None else min(best, d)  # closest matching piece
        if best is not None:
            adiff.append(best)

    both = hit & supported
    r = lambda x, n=3: round(float(x), n)
    return {
        "manual_length_m": r(len(M) * 0.01, 2),
        "scan_supported_share": r(supported.mean()),
        "recall_all": r(hit.mean()),
        "recall_supported": r((hit & supported).sum() / max(supported.sum(), 1)),
        "recall_with_prop": r((d_ap <= tol).mean()),
        "precision": r(prec),
        "offset_mm": {"median": r(np.median(d_auto[both]) * 1000, 1) if both.any() else None,
                      "p90": r(np.percentile(d_auto[both], 90) * 1000, 1) if both.any() else None},
        "corner_mm": {"median": r(np.median(corner), 1), "max": r(corner.max(), 1)},
        "angle_diff_deg": {"median": r(np.median(adiff), 2) if adiff else None,
                           "max": r(max(adiff), 2) if adiff else None},
        "auto_lines": len(auto),
        "review_items": len(proposals) + sum(1 for s in lines if s["kind"] == "isolated"),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pairs", nargs="*", help="pair folders (default: all)")
    ap.add_argument("--tol", type=float, default=0.025)
    ap.add_argument("--support", type=float, default=0.03)
    ap.add_argument("--no-js", action="store_true")
    ap.add_argument("--js-only", action="store_true", help="score the browser engine only (fast)")
    ap.add_argument("--tag", default="", help="suffix for saved result/DXF names, e.g. v3")
    ap.add_argument("--modes", default="all", help="e.g. straight/exact,straight/best (default: all)")
    ap.add_argument("--save", action="store_true", help="write results/<date>.json")
    a = ap.parse_args()
    dirs = [Path(p) for p in a.pairs] or sorted(p.parent for p in HERE.glob("*/pair.json"))
    out = {"date": dt.date.today().isoformat(), "tol_m": a.tol, "pairs": {}}
    for d in dirs:
        meta = json.loads((d / "pair.json").read_text())
        sp = d / meta.get("slice", "slice.las")
        if not sp.exists() and meta.get("slice_external"):
            sp = Path(meta["slice_external"])  # large slices live outside git
        f = laspy.read(sp)
        P = np.c_[f.x, f.y, f.z]
        scan = cKDTree(P[:, :2])
        man = read_manual(d / meta.get("manual", "manual.dxf"))
        res = {}
        modes = MODES if a.modes == "all" else [tuple(m.split("/")) for m in a.modes.split(",")]
        for walls, angles in modes:
            for eng, fn in (("py", None if a.js_only else run_python), ("js", None if a.no_js else run_js)):
                if fn is None:
                    continue
                if True:
                    dxf = HERE / "results" / "dxf" / f"{meta['name']}-{eng}-{walls}-{angles}{'-' + a.tag if a.tag else ''}.dxf"
                    dxf.parent.mkdir(parents=True, exist_ok=True)
                    o = fn(P, walls, angles, dxf, float(np.median(f.z)))

                if o is None:
                    continue
                res[f"{eng}:{walls}/{angles}"] = score(man, o[0], o[1], scan, a.tol, a.support)
                res[f"{eng}:{walls}/{angles}"]["report"] = o[2]
        out["pairs"][meta["name"]] = {"expect": meta.get("expect"), "results": res}

    cols = ["recall_all", "recall_supported", "recall_with_prop", "precision"]
    for name, pr in out["pairs"].items():
        print(f"\n== {name}  (expected style: {pr['expect']})")
        print(f"{'run':24s} " + " ".join(f"{c[:12]:>12s}" for c in cols) + "   offset med/p90   corner med/max   angle med/max  review")
        for k, s in pr["results"].items():
            print(f"{k:24s} " + " ".join(f"{s[c]:12.3f}" for c in cols)
                  + f"   {s['offset_mm']['median']!s:>5}/{s['offset_mm']['p90']!s:<6}"
                  + f"   {s['corner_mm']['median']!s:>5}/{s['corner_mm']['max']!s:<6}"
                  + f"   {s['angle_diff_deg']['median']!s:>4}/{s['angle_diff_deg']['max']!s:<5}"
                  + f"  {s['review_items']}")
    if a.save:
        (HERE / "results").mkdir(exist_ok=True)
        p = HERE / "results" / f"{out['date']}{'-' + a.tag if a.tag else ''}.json"
        p.write_text(json.dumps(out, indent=1))
        print(f"\nsaved {p}")


if __name__ == "__main__":
    main()
