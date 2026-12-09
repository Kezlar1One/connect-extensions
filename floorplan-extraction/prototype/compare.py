"""Compare extracted linework against manual linework (DXF), using the scan as the referee.

Recall    : of the manual line length that the scan supports (points within `support` m),
            how much has an auto line within `tol` m.
Precision : of the auto fitted length, how much lies within `tol` m of a manual line.
Also lists the biggest misses and extras so they can be inspected.
"""
import argparse
import json

import ezdxf
import laspy
import numpy as np
from scipy.spatial import cKDTree


def sample(p0, p1, step=0.01):
    p0, p1 = np.asarray(p0, float), np.asarray(p1, float)
    n = max(2, int(np.hypot(*(p1 - p0)) / step) + 1)
    return p0 + (p1 - p0) * np.linspace(0, 1, n)[:, None]


def runs(mask, pts, min_len):
    out, i = [], 0
    while i < len(mask):
        if mask[i]:
            j = i
            while j < len(mask) and mask[j]:
                j += 1
            L = np.hypot(*(pts[j - 1] - pts[i]))
            if L >= min_len:
                out.append((round(float(L), 2), pts[i].round(2).tolist(), pts[j - 1].round(2).tolist()))
            i = j
        else:
            i += 1
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("las")
    ap.add_argument("result_json")
    ap.add_argument("manual_dxf")
    ap.add_argument("--tol", type=float, default=0.025)
    ap.add_argument("--support", type=float, default=0.03)
    a = ap.parse_args()
    f = laspy.read(a.las)
    scan = cKDTree(np.c_[f.x, f.y])
    R = json.load(open(a.result_json))
    auto_segs = [(s["p0"], s["p1"]) for s in R["lines"]]
    A = np.vstack([sample(*s) for s in auto_segs])
    auto_tree = cKDTree(A)

    man_segs = []
    for e in ezdxf.readfile(a.manual_dxf).modelspace().query("LWPOLYLINE"):
        pts = [(p[0], p[1]) for p in e.get_points()]
        man_segs += list(zip(pts[:-1], pts[1:]))
    M_parts = [sample(*s) for s in man_segs if np.hypot(*(np.subtract(s[1], s[0]))) > 0.005]
    M = np.vstack(M_parts)
    man_tree = cKDTree(M)

    d_scan, _ = scan.query(M)
    supported = d_scan <= a.support
    d_auto, _ = auto_tree.query(M)
    hit = d_auto <= a.tol
    recall = float((hit & supported).sum() / max(supported.sum(), 1))

    d_man, _ = man_tree.query(A)
    precision = float((d_man <= a.tol).mean())

    misses, extras = [], []
    for P in M_parts:
        ds, _ = scan.query(P)
        da, _ = auto_tree.query(P)
        misses += runs((ds <= a.support) & (da > a.tol), P, 0.15)
    for s in R["lines"]:
        P = sample(s["p0"], s["p1"])
        dm, _ = man_tree.query(P)
        extras += [(*r, s.get("kind", "")) for r in runs(dm > a.tol, P, 0.15)]
    misses.sort(reverse=True)
    extras.sort(reverse=True)

    # where both exist, how far apart are they (accuracy of the overlap)
    both = hit & supported
    out = {
        "mode": R["report"].get("mode"),
        "manual_length_m": round(len(M) * 0.01, 1),
        "manual_scan_supported_share": round(float(supported.mean()), 3),
        "recall_on_supported_manual": round(recall, 3),
        "precision_auto_vs_manual": round(precision, 3),
        "auto_vs_manual_offset_mm": {"median": round(float(np.median(d_auto[both]) * 1000), 1),
                                     "p90": round(float(np.percentile(d_auto[both], 90) * 1000), 1)},
        "misses_supported_but_not_auto": misses[:15],
        "extras_auto_not_manual": extras[:15],
    }
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
