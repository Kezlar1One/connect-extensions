"""Plot points, extracted lines, proposals and (optionally) the manual DXF for comparison."""
import argparse
import json

import laspy
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("las")
    ap.add_argument("result_json")
    ap.add_argument("png")
    ap.add_argument("--manual")
    ap.add_argument("--xlim", type=float, nargs=2)
    ap.add_argument("--ylim", type=float, nargs=2)
    ap.add_argument("--title", default="")
    a = ap.parse_args()
    f = laspy.read(a.las)
    P = np.c_[f.x, f.y]
    R = json.load(open(a.result_json))
    zoom = a.xlim is not None
    fig, ax = plt.subplots(figsize=(10, 8) if zoom else (18, 11))
    step = 1 if zoom else 3
    ax.scatter(P[::step, 0], P[::step, 1], s=0.4 if zoom else 0.15, c="#9aa5c4", zorder=1)
    if a.manual:
        import ezdxf
        doc = ezdxf.readfile(a.manual)
        for e in doc.modelspace().query("LWPOLYLINE"):
            pts = np.array([(p[0], p[1]) for p in e.get_points()])
            ax.plot(pts[:, 0], pts[:, 1], "-", c="#f2b134", lw=3.5, alpha=0.45, zorder=2)
    for s in R["lines"]:
        p0, p1 = np.array(s["p0"]), np.array(s["p1"])
        col = {"isolated": "#e07b00", "assumed": "#00a6d6", "hint": "#1f3fbf", "window": "#e6b800", "object": "#8c564b"}.get(s.get("kind"), "#1a7f37")
        ax.plot(*np.c_[p0, p1], "-", c=col, lw=2.5 if s.get("kind") in ("hint", "window") else 1.4, zorder=3)
        if zoom:
            ax.plot(*np.c_[p0, p1], "o", c="#1a7f37", ms=3, zorder=3)
    for p in R["proposals"]:
        p0, p1 = np.array(p["p0"]), np.array(p["p1"])
        c = "#d62728" if p["kind"] == "doorway" else "#b5179e"
        ax.plot(*np.c_[p0, p1], "--", c=c, lw=1.4, zorder=4)
    if zoom:
        ax.set_xlim(*a.xlim)
        ax.set_ylim(*a.ylim)
    ax.set_aspect("equal")
    ax.grid(alpha=0.25)
    from matplotlib.lines import Line2D
    handles = [Line2D([], [], c="#9aa5c4", marker="o", ls="", label="scan points"),
               Line2D([], [], c="#1a7f37", label="auto: fitted face"),
               Line2D([], [], c="#00a6d6", label="auto: assumed (small gap / corner, marked)"),
               Line2D([], [], c="#e07b00", label="auto: isolated line (check – furniture?)"),
               Line2D([], [], c="#1f3fbf", lw=2.5, label="wall from your hint (snapped, fills gaps only)"),
               Line2D([], [], c="#e6b800", lw=2.5, label="glazing from your hint"),
               Line2D([], [], c="#8c564b", label="wall-hung object (set aside)"),
               Line2D([], [], c="#b5179e", ls="--", label="proposal (needs confirming)"),
               Line2D([], [], c="#d62728", ls="--", label="doorway-sized gap (left open)")]
    if a.manual:
        handles.insert(1, Line2D([], [], c="#f2b134", lw=3.5, alpha=0.45, label="your manual linework"))
    ax.legend(handles=handles, loc="upper left", fontsize=9)
    ax.set_title(a.title)
    fig.savefig(a.png, dpi=90, bbox_inches="tight")


if __name__ == "__main__":
    main()
