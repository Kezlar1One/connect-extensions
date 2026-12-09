"""Floorplan face extraction – prototype (Python, for tuning the logic).

Input : a horizontal point cloud slice (LAS).
Output: wall-face linework (DXF) with layers for fitted lines and proposals, plus a JSON report.

Pipeline
  1. Downsample to a fine grid and compute each point's local direction (PCA).
  2. Find the building's main direction from the linear points.
  3. Group linear points into the two main families (0° and 90°) and an off-grid family.
  4. Within each family, find wall-face lines by clustering perpendicular offsets,
     then split each line into runs wherever the gap is larger than the auto-bridge limit.
  5. Drop clutter (short, unconnected runs) and off-grid stubs (open doors etc.).
  6. Fit each run according to the trueness mode.
  7. Join corners and T-junctions that nearly meet (auto) and propose the rest.
  8. Propose bridges for collinear gaps larger than the auto limit (never auto-close doors).
"""
from __future__ import annotations

import argparse
import json
import math
from dataclasses import dataclass, field, asdict

import laspy
import numpy as np
from scipy.spatial import cKDTree
from scipy.signal import find_peaks


# ---------------------------------------------------------------- parameters
@dataclass
class Params:
    voxel: float = 0.01            # m, downsample grid
    pca_radius: float = 0.06       # m, neighbourhood for local direction (fine scale)
    pca_radius_coarse: float = 0.15  # m, second, larger neighbourhood for thick/noisy faces
    linearity_min: float = 0.90    # 0..1, how line-like a neighbourhood must be (off-grid lines)
    linearity_min_grid: float = 0.60  # looser test for points already aligned with the grid
    family_tol_deg: float = 10.0   # local direction within this of 0/90 -> that family
    offset_bin: float = 0.005      # m, histogram bin for perpendicular offsets
    offset_band: float = 0.025     # m, points within this of a peak belong to it
    peak_min_pts: int = 20         # min points supporting a wall-face line
    run_break: float = 0.05        # m, gap that splits a run (below = continuous)
    auto_gap: float = 0.30         # m, gaps up to this are bridged automatically
    propose_gap: float = 1.50      # m, gaps up to this become proposals
    door_gap: tuple = (0.70, 1.00) # m, proposed gaps in this range are flagged as doorways
    min_run: float = 0.30          # m, runs shorter than this must connect to survive
    connect_tol: float = 0.06      # m, "connects" = endpoint this close to another line
    corner_auto: float = 0.15      # m, extend/trim to corner automatically within this
    corner_propose: float = 0.60   # m, propose a corner connection within this
    mode: str = "best"             # exact | best | ortho
    snap_deg: float = 2.0          # best-fit mode: snap to grid within this
    offgrid_min_len: float = 1.0   # m, off-grid lines shorter than this are ignored
    offgrid_min_density: float = 40.0  # downsampled points per metre for an off-grid wall


@dataclass
class Seg:
    p0: np.ndarray
    p1: np.ndarray
    kind: str = "fitted"           # fitted | proposed
    note: str = ""
    family: str = ""
    n_pts: int = 0
    max_dev_mm: float = 0.0        # 95th percentile distance of its points from the line
    bridged_m: float = 0.0         # length of small gaps bridged inside the run
    angle_off_grid_deg: float = 0.0
    group: int = -1                # proposals that belong to one review item share a group

    @property
    def length(self):
        return float(np.hypot(*(self.p1 - self.p0)))


# ---------------------------------------------------------------- helpers
def rot(theta):
    c, s = math.cos(theta), math.sin(theta)
    return np.array([[c, -s], [s, c]])


def voxel_downsample(P, size):
    keys = np.floor(P / size).astype(np.int64)
    _, idx, counts = np.unique(keys, axis=0, return_index=True, return_counts=True)
    return P[idx], counts


def local_directions(P, radius):
    tree = cKDTree(P)
    nbrs = tree.query_ball_point(P, radius)
    ang = np.full(len(P), np.nan)
    lin = np.zeros(len(P))
    for i, nb in enumerate(nbrs):
        if len(nb) < 6:
            continue
        Q = P[nb] - P[nb].mean(0)
        w, v = np.linalg.eigh(Q.T @ Q)
        if w[1] <= 0:
            continue
        lin[i] = 1 - w[0] / w[1]
        ang[i] = math.atan2(v[1, 1], v[0, 1])
    return ang, lin


def dominant_direction(ang, lin, lin_min):
    m = (lin >= lin_min) & ~np.isnan(ang)
    a4 = 4 * ang[m]  # 4x angle makes 0/90/180/270 coincide
    w = lin[m]
    return math.atan2((w * np.sin(a4)).sum(), (w * np.cos(a4)).sum()) / 4


def fit_line(pts, fixed_angle=None):
    """Return (centre, unit direction) for a set of points."""
    c = pts.mean(0)
    if fixed_angle is None:
        Q = pts - c
        w, v = np.linalg.eigh(Q.T @ Q)
        d = v[:, 1]
    else:
        d = np.array([math.cos(fixed_angle), math.sin(fixed_angle)])
        n = np.array([-d[1], d[0]])
        c = c - n * ((pts - c) @ n).mean() + n * np.median((pts - c) @ n)
    return c, d / np.linalg.norm(d)


def seg_from_points(pts, angle, mode, snap_deg, family):
    # exact fit first, to know how far off grid this face really is
    c, d = fit_line(pts)
    true_ang = math.atan2(d[1], d[0])
    off = math.degrees(abs(((true_ang - angle) + math.pi / 2) % math.pi - math.pi / 2))
    if mode == "ortho" or (mode == "best" and off <= snap_deg):
        c, d = fit_line(pts, fixed_angle=angle)
    t = (pts - c) @ d
    n = np.array([-d[1], d[0]])
    dev = np.abs((pts - c) @ n)
    s = Seg(c + d * t.min(), c + d * t.max(), family=family, n_pts=len(pts),
            max_dev_mm=float(np.percentile(dev, 95) * 1000), angle_off_grid_deg=off)
    return s


def line_intersection(a0, a1, b0, b1):
    da, db = a1 - a0, b1 - b0
    den = da[0] * db[1] - da[1] * db[0]
    if abs(den) < 1e-9:
        return None
    t = ((b0[0] - a0[0]) * db[1] - (b0[1] - a0[1]) * db[0]) / den
    return a0 + t * da


def point_seg_distance(p, a, b):
    ab = b - a
    t = np.clip(((p - a) @ ab) / max(ab @ ab, 1e-12), 0, 1)
    return float(np.hypot(*(a + t * ab - p)))


# ---------------------------------------------------------------- main steps
def extract(P, prm: Params):
    report = {}
    D, _ = voxel_downsample(P, prm.voxel)
    ang, lin = local_directions(D, prm.pca_radius)
    ang_c, lin_c = local_directions(D, prm.pca_radius_coarse)
    use_c = (lin_c > lin) | np.isnan(ang)          # take whichever scale looks more line-like
    ang = np.where(use_c, ang_c, ang)
    lin = np.where(use_c, lin_c, lin)
    theta = dominant_direction(ang, lin, prm.linearity_min)
    report["main_direction_deg"] = round(math.degrees(theta), 3)

    # work in a frame where the main direction is the X axis
    R = rot(-theta)
    A = D @ R.T
    a_loc = ang - theta
    valid = ~np.isnan(a_loc)
    linear = valid & (lin >= prm.linearity_min)
    fold = np.abs(((a_loc + math.pi / 2) % math.pi) - math.pi / 2)  # 0..90°, 0 = along X
    tol = math.radians(prm.family_tol_deg)
    grid_ok = valid & (lin >= prm.linearity_min_grid)
    fam_h = grid_ok & (fold < tol)
    fam_v = grid_ok & (fold > math.pi / 2 - tol)
    report["points_downsampled"] = int(len(D))
    report["share_linear"] = round(float(linear.mean()), 3)
    report["share_offgrid_linear"] = round(float((linear & ~fam_h & ~fam_v).sum() / max(linear.sum(), 1)), 3)

    segs: list[Seg] = []
    runs_by_line = []  # for gap proposals: (family, list of (t0, t1, seg_index))
    for fam, mask, along, perp, base_angle in (
        ("H", fam_h, 0, 1, 0.0),
        ("V", fam_v, 1, 0, math.pi / 2),
    ):
        F = A[mask]
        off = F[:, perp]
        bins = np.arange(off.min() - prm.offset_bin, off.max() + 2 * prm.offset_bin, prm.offset_bin)
        h, e = np.histogram(off, bins=bins)
        h_s = np.convolve(h, np.ones(3) / 3, mode="same")
        peaks, _ = find_peaks(h_s, height=prm.peak_min_pts / 5, distance=int(0.03 / prm.offset_bin))
        centres = (e[:-1] + e[1:]) / 2
        for pk in peaks:
            sel = np.abs(off - centres[pk]) <= prm.offset_band
            if sel.sum() < prm.peak_min_pts:
                continue
            L = F[sel]
            L = L[np.argsort(L[:, along])]
            t = L[:, along]
            gaps = np.diff(t)
            cuts = np.where(gaps > prm.auto_gap)[0]
            starts = np.r_[0, cuts + 1]
            ends = np.r_[cuts + 1, len(L)]
            line_runs = []
            for s0, s1 in zip(starts, ends):
                pts = L[s0:s1]
                if len(pts) < 8:
                    continue
                inner = np.diff(pts[:, along])
                bridged = float(inner[inner > prm.run_break].sum())
                sg = seg_from_points(pts @ R, base_angle + theta, prm.mode, prm.snap_deg, fam)
                sg.bridged_m = bridged
                if bridged > 0:
                    sg.note = f"bridged {bridged:.2f} m of small gaps"
                segs.append(sg)
                line_runs.append((float(pts[0, along]), float(pts[-1, along]), len(segs) - 1))
            runs_by_line.append((fam, along, line_runs))

    # off-grid lines: greedy RANSAC on remaining linear points, keep only long ones
    off_mask = linear & ~fam_h & ~fam_v
    offgrid = D[off_mask]
    ignored_offgrid = 0
    rng = np.random.default_rng(1)
    remaining = offgrid.copy()
    for _ in range(30):
        if len(remaining) < 30:
            break
        best = None
        for _ in range(200):
            i, j = rng.choice(len(remaining), 2, replace=False)
            d = remaining[j] - remaining[i]
            if np.hypot(*d) < 0.05:
                continue
            d = d / np.hypot(*d)
            n = np.array([-d[1], d[0]])
            inl = np.abs((remaining - remaining[i]) @ n) < 0.015
            if best is None or inl.sum() > best.sum():
                best = inl
        if best is None or best.sum() < 30:
            break
        pts = remaining[best]
        remaining = remaining[~best]
        c, d = fit_line(pts)
        # a real off-grid wall must be clearly off the grid...
        dang = abs(((math.atan2(d[1], d[0]) - theta) + math.pi / 4) % (math.pi / 2) - math.pi / 4)
        if dang < math.radians(prm.family_tol_deg):
            continue
        # ...and continuous: split the inliers wherever there is a gap, judge each piece
        t = (pts - c) @ d
        order = np.argsort(t)
        t, pts = t[order], pts[order]
        cuts = np.where(np.diff(t) > 0.10)[0]
        for s0, s1 in zip(np.r_[0, cuts + 1], np.r_[cuts + 1, len(t)]):
            piece = pts[s0:s1]
            length = t[s1 - 1] - t[s0]
            dense = len(piece) / max(length, 1e-6) >= prm.offgrid_min_density
            if length >= prm.offgrid_min_len and dense:
                sg = seg_from_points(piece, math.atan2(d[1], d[0]), "exact", 0, "offgrid")
                sg.note = "off-grid wall"
                segs.append(sg)
            elif length >= 0.2:
                ignored_offgrid += 1
    report["offgrid_pieces_ignored"] = ignored_offgrid

    # clutter filter: short runs survive only if they touch another (longer) line
    keep = []
    for i, s in enumerate(segs):
        if s.length >= prm.min_run:
            keep.append(True)
            continue
        touches = False
        for j, o in enumerate(segs):
            if i == j or o.length < prm.min_run:
                continue
            if min(point_seg_distance(s.p0, o.p0, o.p1), point_seg_distance(s.p1, o.p0, o.p1)) <= prm.connect_tol:
                touches = True
                break
        keep.append(touches)
    report["short_runs_dropped"] = int(len(keep) - sum(keep))
    idx_map = {}
    kept = []
    for i, (s, k) in enumerate(zip(segs, keep)):
        if k:
            idx_map[i] = len(kept)
            kept.append(s)
    segs = kept
    runs_by_line = [(f, al, [(a, b, idx_map[i]) for a, b, i in runs if i in idx_map]) for f, al, runs in runs_by_line]

    # corners and T-junctions, decided per free line end:
    # each end looks for the best non-parallel partner whose line it would meet at X, where
    # the partner either passes through X (T-junction) or has its own end near X (corner).
    proposals: list[Seg] = []
    auto_joins = 0
    connected = set()  # (seg index, "p0"/"p1")
    next_group = [0]

    def near_end(s, X):
        d0, d1 = np.hypot(*(s.p0 - X)), np.hypot(*(s.p1 - X))
        return ("p0", d0) if d0 <= d1 else ("p1", d1)

    def angle_between(a, b):
        da, db = a.p1 - a.p0, b.p1 - b.p0
        c = abs(da @ db) / (np.hypot(*da) * np.hypot(*db) + 1e-12)
        return math.degrees(math.acos(min(1.0, c)))

    for i, a in enumerate(segs):
        for end in ("p0", "p1"):
            if (i, end) in connected:
                continue
            E = getattr(a, end)
            best = None
            for j, b in enumerate(segs):
                if j == i or angle_between(a, b) < 30:
                    continue
                X = line_intersection(a.p0, a.p1, b.p0, b.p1)
                if X is None:
                    continue
                ext_a = float(np.hypot(*(E - X)))
                # X must be at *this* end of a (not nearer its other end)
                other = a.p1 if end == "p0" else a.p0
                if np.hypot(*(other - X)) < ext_a:
                    continue
                if ext_a > prm.corner_propose:
                    continue
                if point_seg_distance(X, b.p0, b.p1) < 1e-6:
                    b_end, ext_b = None, 0.0          # T-junction: X already on b
                else:
                    b_end, ext_b = near_end(b, X)      # corner: b must reach X too
                    if ext_b > prm.corner_propose:
                        continue
                cost = ext_a + ext_b
                if best is None or cost < best[0]:
                    best = (cost, j, X, ext_a, b_end, ext_b)
            if best is None:
                continue
            _, j, X, ext_a, b_end, ext_b = best
            b = segs[j]
            if max(ext_a, ext_b) <= prm.corner_auto:
                setattr(a, end, X.copy())
                connected.add((i, end))
                if b_end is not None:
                    setattr(b, b_end, X.copy())
                    connected.add((j, b_end))
                auto_joins += 1
            else:
                gid = next_group[0]
                next_group[0] += 1
                if ext_a > 0.02:
                    proposals.append(Seg(E.copy(), X.copy(), kind="proposed", group=gid,
                                         note=f"corner extension {ext_a:.2f} m", family=a.family))
                if b_end is not None and ext_b > 0.02:
                    proposals.append(Seg(getattr(b, b_end).copy(), X.copy(), kind="proposed", group=gid,
                                         note=f"corner extension {ext_b:.2f} m", family=b.family))
                connected.add((i, end))
                if b_end is not None:
                    connected.add((j, b_end))
    report["corners_joined_auto"] = auto_joins

    # flag lines that end up connected to nothing at either end: often furniture/fittings
    for i, s in enumerate(segs):
        free = [e for e in ("p0", "p1") if (i, e) not in connected]
        if len(free) == 2 and s.family != "offgrid":
            touching = any(min(point_seg_distance(s.p0, o.p0, o.p1), point_seg_distance(s.p1, o.p0, o.p1))
                           <= prm.connect_tol for k, o in enumerate(segs) if k != i)
            if not touching:
                s.kind = "isolated"
                s.note = (s.note + "; " if s.note else "") + "not connected to other walls – check (furniture?)"

    # collinear gap proposals (never closed automatically)
    for fam, along, runs in runs_by_line:
        runs = sorted(runs)
        for (a0, a1, ia), (b0, b1, ib) in zip(runs[:-1], runs[1:]):
            gap = b0 - a1
            if prm.auto_gap < gap <= prm.propose_gap:
                sa, sb = segs[ia], segs[ib]
                ea = sa.p1 if (sa.p1 @ (sb.p0 - sa.p0)) >= (sa.p0 @ (sb.p0 - sa.p0)) else sa.p0
                eb = sb.p0 if np.hypot(*(sb.p0 - ea)) < np.hypot(*(sb.p1 - ea)) else sb.p1
                note = f"gap {gap:.2f} m"
                if prm.door_gap[0] <= gap <= prm.door_gap[1]:
                    note += " (doorway size – left open)"
                    kind = "doorway"
                else:
                    kind = "proposed"
                # skip if a corner proposal already covers this gap
                dup = any(min(np.hypot(*(q.p0 - ea)) + np.hypot(*(q.p1 - eb)),
                              np.hypot(*(q.p0 - eb)) + np.hypot(*(q.p1 - ea))) < 0.10 for q in proposals)
                if not dup:
                    proposals.append(Seg(ea.copy(), eb.copy(), kind=kind, note=note, family=fam,
                                         group=next_group[0]))
                    next_group[0] += 1

    report["fitted_lines"] = len(segs)
    report["isolated_lines_to_check"] = sum(1 for s in segs if s.kind == "isolated")
    report["fitted_length_m"] = round(sum(s.length for s in segs), 2)
    report["proposals_to_review"] = len({p.group for p in proposals if p.kind == "proposed"})
    report["doorway_gaps"] = len({p.group for p in proposals if p.kind == "doorway"})
    devs = [s.max_dev_mm for s in segs]
    report["line_deviation_p95_mm"] = {"median": round(float(np.median(devs)), 1), "max": round(float(np.max(devs)), 1)}
    offs = [s.angle_off_grid_deg for s in segs if s.family in ("H", "V")]
    report["true_angle_off_grid_deg"] = {"median": round(float(np.median(offs)), 2), "max": round(float(np.max(offs)), 2)}
    return segs, proposals, report


def write_dxf(path, segs, proposals, z):
    import ezdxf
    doc = ezdxf.new("R2010", setup=True)
    doc.units = ezdxf.units.M
    doc.layers.add("FP-FITTED", color=3)
    doc.layers.add("FP-PROPOSED", color=6, linetype="DASHED")
    doc.layers.add("FP-DOORWAY-GAP", color=1, linetype="DASHED")
    doc.layers.add("FP-CHECK", color=30)
    msp = doc.modelspace()
    for s in segs:
        layer = "FP-CHECK" if s.kind == "isolated" else "FP-FITTED"
        msp.add_line((*s.p0, z), (*s.p1, z), dxfattribs={"layer": layer})
    for p in proposals:
        layer = "FP-DOORWAY-GAP" if p.kind == "doorway" else "FP-PROPOSED"
        msp.add_line((*p.p0, z), (*p.p1, z), dxfattribs={"layer": layer})
    doc.saveas(path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("las")
    ap.add_argument("--out", default="out")
    ap.add_argument("--mode", default="best", choices=["exact", "best", "ortho"])
    args = ap.parse_args()
    f = laspy.read(args.las)
    P = np.c_[f.x, f.y]
    z = float(np.median(f.z))
    prm = Params(mode=args.mode)
    segs, proposals, report = extract(P, prm)
    report["mode"] = args.mode
    report["params"] = asdict(prm)
    write_dxf(f"{args.out}.dxf", segs, proposals, z)
    with open(f"{args.out}.json", "w") as fh:
        json.dump({"report": report,
                   "lines": [dict(p0=s.p0.round(4).tolist(), p1=s.p1.round(4).tolist(), length=round(s.length, 3),
                                  family=s.family, kind=s.kind, n_pts=s.n_pts, dev95_mm=round(s.max_dev_mm, 1),
                                  off_grid_deg=round(s.angle_off_grid_deg, 2), note=s.note) for s in segs],
                   "proposals": [dict(p0=p.p0.round(4).tolist(), p1=p.p1.round(4).tolist(), kind=p.kind, note=p.note, group=p.group)
                                 for p in proposals]}, fh, indent=1)
    print(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
