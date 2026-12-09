"""Floorplan face extraction – prototype v2 (Python, for tuning the logic).

Input : a horizontal point cloud slice (LAS).
Output: wall-face linework (DXF) on layers by how each line was produced, plus a JSON report.

Two independent options control the result:
  --walls straight   each wall face is one straight line (pieces of a wall share that line)
  --walls realistic  each wall face follows the scan as a multi-segment line where it bows or kinks
  --angles exact|best|ortho   (straight walls only) keep fitted angles / snap near-grid / force grid

Line types in the output:
  fitted    – drawn on scan points
  assumed   – small gaps and corner closures filled automatically (marked, not hidden)
  proposed  – larger gaps / corner extensions the user must confirm
  doorway   – doorway-sized gaps, left open
  isolated  – fitted lines connected to nothing (check: furniture?)

Pipeline
  1. Downsample; local direction at two scales; building main direction.
  2. Split points into 0°/90° families (and an off-grid family).
  3. Per family, find wall-face offsets (histogram peaks); along each, split points into
     pieces at any real gap; group neighbouring pieces into walls.
  4. Fit each wall: one line (straight) or a simplified profile (realistic).
  5. Lay out each wall: covered parts = fitted; gaps = assumed / proposed / doorway.
  6. Join wall ends to corners and T-junctions: small = assumed, larger = proposed.
"""
from __future__ import annotations

import argparse
import json
import math
from dataclasses import dataclass, asdict, field

import laspy
import numpy as np
from scipy.spatial import cKDTree
from scipy.signal import find_peaks


# ---------------------------------------------------------------- parameters
@dataclass
class Params:
    # --- options
    walls: str = "straight"        # straight | realistic
    angles: str = "best"           # exact | best | ortho   (straight walls)
    snap_deg: float = 2.0          # best: snap to grid when within this
    bow_tol: float = 0.015         # m, realistic: add a bend where the face departs this much
    min_bend_seg: float = 0.40     # m, realistic: shortest segment between bends
    bend_gain: float = 0.002       # m, realistic: a bend must improve the fit (90th pct) by this much
    # --- detection
    voxel: float = 0.01
    pca_radius: float = 0.06
    pca_radius_coarse: float = 0.15
    linearity_min: float = 0.90    # off-grid lines
    linearity_min_grid: float = 0.60
    family_tol_deg: float = 10.0
    offset_bin: float = 0.005
    offset_band: float = 0.025
    peak_min_pts: int = 20
    piece_break: float = 0.05      # m, a gap larger than this splits a face into pieces
    piece_min_pts: int = 5
    gap_spacing_factor: float = 5.0  # a gap must also be this many times the local point spacing
    piece_break_max: float = 0.15    # m, ...but any gap over this always splits
    step_tol: float = 0.015        # m, neighbouring pieces offset by more than this are different walls
    # --- assumptions
    assume_gap: float = 0.30       # m, gaps up to this are filled automatically (marked assumed)
    assume_corner: float = 0.30    # m, corner/T extensions up to this are made automatically
    propose_gap: float = 1.50      # m, gaps up to this are proposed
    propose_corner: float = 0.60   # m, corner extensions up to this are always proposed...
    propose_corner_frac: float = 0.15  # ...or up to this fraction of the longer wall involved
    propose_corner_max: float = 1.50   # m, but never more than this
    step_max: float = 1.50         # m, parallel walls stepped by up to this may get a proposed return
    door_gap: tuple = (0.70, 1.00) # m, proposed gaps in this range are tagged doorway, left open
    # --- clean-up
    dup_tol: float = 0.05          # m, a weaker parallel face this close to a stronger one is a duplicate
    dup_overlap: float = 0.80      # share of the weaker face's length that must lie alongside the stronger
    min_wall: float = 0.30         # m, walls shorter than this survive only if they connect
    connect_tol: float = 0.06
    offgrid_min_len: float = 1.0
    offgrid_min_density: float = 40.0


@dataclass
class Seg:
    p0: np.ndarray
    p1: np.ndarray
    kind: str = "fitted"           # fitted | assumed | proposed | doorway | isolated
    wall: int = -1
    family: str = ""
    note: str = ""
    group: int = -1                # review item id for proposals

    @property
    def length(self):
        return float(np.hypot(*(self.p1 - self.p0)))


@dataclass
class Wall:
    family: str
    pieces: list                   # list of (t0, t1, n_pts)
    geom_t: np.ndarray             # profile vertices along the wall (local frame)
    geom_o: np.ndarray
    n_pts: int
    dev95_mm: float
    angle_off_grid_deg: float
    seg_ids: list = field(default_factory=list)
    ends: dict = field(default_factory=dict)   # "start"/"end" -> (seg index, "p0"/"p1")


# ---------------------------------------------------------------- helpers
def rot(theta):
    c, s = math.cos(theta), math.sin(theta)
    return np.array([[c, -s], [s, c]])


def voxel_downsample(P, size):
    keys = np.floor(P / size).astype(np.int64)
    _, idx = np.unique(keys, axis=0, return_index=True)
    return P[idx]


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
    a4 = 4 * ang[m]
    w = lin[m]
    return math.atan2((w * np.sin(a4)).sum(), (w * np.cos(a4)).sum()) / 4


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


def douglas_peucker(t, o, eps):
    """Indices of vertices to keep so the polyline stays within eps of the profile."""
    keep = np.zeros(len(t), bool)
    keep[[0, -1]] = True
    stack = [(0, len(t) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        tt, oo = t[i:j + 1], o[i:j + 1]
        lin = o[i] + (o[j] - o[i]) * (tt - t[i]) / max(t[j] - t[i], 1e-9)
        k = int(np.argmax(np.abs(oo - lin)))
        if abs(oo[k] - lin[k]) > eps:
            keep[i + k] = True
            stack += [(i, i + k), (i + k, j)]
    return np.where(keep)[0]


def piecewise_fit(t, o, knots, iters=2):
    """Least-squares continuous piecewise-linear fit with bends at `knots`.
    A straight line is the special case with two knots, so this never fits worse than it.
    Outliers (beyond 3x the median absolute residual) are dropped and the fit repeated."""
    n = len(knots)
    B = np.stack([np.interp(t, knots, np.eye(n)[k]) for k in range(n)], axis=1)
    use = np.ones(len(t), bool)
    for _ in range(iters + 1):
        coef, *_ = np.linalg.lstsq(B[use], o[use], rcond=None)
        r = np.abs(o - B @ coef)
        mad = np.median(r[use]) + 1e-6
        use = r <= 3 * mad * 1.4826
    return coef


# ---------------------------------------------------------------- wall fitting
def fit_wall(t, o, prm: Params):
    """Return profile vertices (gt, go), dev95 (m) and true angle off grid (deg) for one wall."""
    # true (exact) straight fit: o = a + b t
    b, a = np.polyfit(t, o, 1)
    off_deg = abs(math.degrees(math.atan(b)))
    t0, t1 = float(t.min()), float(t.max())
    if prm.walls == "straight":
        if prm.angles == "ortho" or (prm.angles == "best" and off_deg <= prm.snap_deg):
            b, a = 0.0, float(np.median(o))
        gt = np.array([t0, t1])
        go = a + b * gt
    else:
        # realistic: robust profile (median offset per 5 cm bin), simplified within bow_tol
        edges = np.arange(t0, t1 + 0.05, 0.05)
        idx = np.clip(np.digitize(t, edges) - 1, 0, len(edges) - 2)
        bt, bo = [], []
        for k in np.unique(idx):
            m = idx == k
            if m.sum() >= 3:
                bt.append(float(np.median(t[m])))
                bo.append(float(np.median(o[m])))
        if len(bt) < 2:
            gt = np.array([t0, t1])
            go = a + b * gt
        else:
            bt, bo = np.array(bt), np.array(bo)
            keep = douglas_peucker(bt, bo, prm.bow_tol)
            # drop bends that make segments too short (keep the ends)
            kept = [keep[0]]
            for k in keep[1:-1]:
                if bt[k] - bt[kept[-1]] >= prm.min_bend_seg and bt[keep[-1]] - bt[k] >= prm.min_bend_seg:
                    kept.append(k)
            kept.append(keep[-1])
            knots = bt[kept].copy()
            knots[0], knots[-1] = t0, t1
            # keep a bend only if it improves the fit by at least `bend_gain`
            def score(kn):
                c = piecewise_fit(t, o, kn)
                r = np.abs(o - np.interp(t, kn, c))
                return float(np.percentile(r, 90))
            changed = True
            while changed and len(knots) > 2:
                changed = False
                base = score(knots)
                gains = [score(np.delete(knots, k)) - base for k in range(1, len(knots) - 1)]
                k = int(np.argmin(gains))
                if gains[k] < prm.bend_gain:
                    knots = np.delete(knots, k + 1)
                    changed = True
            gt = knots
            go = piecewise_fit(t, o, knots)
    dev = np.abs(o - np.interp(t, gt, go))
    return gt, go, float(np.percentile(dev, 95)), off_deg


def to_world(t, o, fam, R):
    loc = np.c_[t, o] if fam == "H" else np.c_[o, t]
    return loc @ R


def wall_points_on_profile(wall, t_values, R):
    o = np.interp(t_values, wall.geom_t, wall.geom_o)
    return to_world(np.asarray(t_values, float), o, wall.family, R)


def snap_hints(lines, walls, A, R, prm, band=0.25, end_reach=0.5):
    """Turn rough user-drawn lines into precise ones (two passes).
    Pass 1 – position: direction snapped to the building grid if within 10°; the line moves to
             the closest detected wall face of that direction within `band` that overlaps it,
             else to the median of scan points in the band, else stays as drawn.
    Pass 2 – ends: each end moves to the nearest crossing line within `end_reach`, where
             crossing lines are detected walls *and the other hints*."""
    items = []
    for line in lines:
        pts = np.array(line, float)
        for h0, h1 in zip(pts[:-1], pts[1:]):
            l0, l1 = h0 @ R.T, h1 @ R.T
            d = l1 - l0
            ang = math.degrees(math.atan2(d[1], d[0])) % 180
            if min(ang, 180 - ang) <= 10:
                fam, al, pe = "H", 0, 1
            elif abs(ang - 90) <= 10:
                fam, al, pe = "V", 1, 0
            else:
                items.append(dict(fam=None, p0=h0, p1=h1, source="off-grid, as drawn"))
                continue
            t0, t1 = sorted([l0[al], l1[al]])
            o_h = (l0[pe] + l1[pe]) / 2
            best, source = None, "as drawn"
            for w in walls:
                if w.family != fam:
                    continue
                o_w = float(np.median(w.geom_o))
                overlap = min(t1, w.geom_t[-1]) - max(t0, w.geom_t[0])
                if abs(o_w - o_h) <= band and overlap > 0 and (best is None or abs(o_w - o_h) < abs(best - o_h)):
                    best, source = o_w, "snapped to wall"
            if best is None:
                m = (A[:, al] > t0) & (A[:, al] < t1) & (np.abs(A[:, pe] - o_h) <= band)
                if m.sum() >= 20:
                    best, source = float(np.median(A[m, pe])), "snapped to scan points"
                else:
                    best = o_h
            items.append(dict(fam=fam, o=best, t0=t0, t1=t1, source=source))
    # crossing candidates: (family, position, t-range)
    cross = [(w.family, float(np.median(w.geom_o)), w.geom_t[0], w.geom_t[-1]) for w in walls]
    cross += [(it["fam"], it["o"], it["t0"], it["t1"]) for it in items if it["fam"]]
    out = []
    for it in items:
        if it["fam"] is None:
            out.append(Seg(np.array(it["p0"]), np.array(it["p1"]), kind="hint", note="user hint (" + it["source"] + ")"))
            continue
        def snap_end(t_end):
            cand = None
            for fam2, o2, a2, b2 in cross:
                if fam2 == it["fam"] or abs(o2 - t_end) > end_reach:
                    continue
                if not (a2 - end_reach <= it["o"] <= b2 + end_reach):
                    continue
                if cand is None or abs(o2 - t_end) < abs(cand - t_end):
                    cand = o2
            return t_end if cand is None else cand
        ta, tb = snap_end(it["t0"]), snap_end(it["t1"])
        o = it["o"]
        loc = np.array([[ta, o], [tb, o]]) if it["fam"] == "H" else np.array([[o, ta], [o, tb]])
        p = loc @ R
        out.append(Seg(p[0], p[1], kind="hint", family=it["fam"], note="user hint (" + it["source"] + ")"))
    return out


# ---------------------------------------------------------------- main
def extract(P, prm: Params, hints=None):
    report = {}
    if hints and hints.get("ignore"):
        from matplotlib.path import Path
        keep = np.ones(len(P), bool)
        for poly in hints["ignore"]:
            keep &= ~Path(np.array(poly)).contains_points(P)
        report["points_ignored_by_hint"] = int((~keep).sum())
        P = P[keep]
    D = voxel_downsample(P, prm.voxel)
    ang, lin = local_directions(D, prm.pca_radius)
    ang_c, lin_c = local_directions(D, prm.pca_radius_coarse)
    use_c = (lin_c > lin) | np.isnan(ang)
    ang = np.where(use_c, ang_c, ang)
    lin = np.where(use_c, lin_c, lin)
    theta = dominant_direction(ang, lin, prm.linearity_min)
    report["main_direction_deg"] = round(math.degrees(theta), 3)

    R = rot(-theta)
    A = D @ R.T                       # local frame: main direction = X
    a_loc = ang - theta
    valid = ~np.isnan(a_loc)
    linear = valid & (lin >= prm.linearity_min)
    fold = np.abs(((a_loc + math.pi / 2) % math.pi) - math.pi / 2)
    tol = math.radians(prm.family_tol_deg)
    grid_ok = valid & (lin >= prm.linearity_min_grid)
    fam_h = grid_ok & (fold < tol)
    fam_v = grid_ok & (fold > math.pi / 2 - tol)

    # ---- 3/4: walls
    walls: list[Wall] = []
    for fam, mask, along, perp in (("H", fam_h, 0, 1), ("V", fam_v, 1, 0)):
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
            t, o = L[:, along], L[:, perp]
            # split into pieces at real gaps; what counts as a gap adapts to local point spacing
            dt = np.diff(t)
            if len(dt) > 0:
                w = 15
                pad = np.pad(dt, (w // 2, w // 2), mode="edge")
                local = np.array([np.median(pad[k:k + w]) for k in range(len(dt))])
                thresh = np.clip(prm.gap_spacing_factor * local, prm.piece_break, prm.piece_break_max)
                cuts = np.where(dt > thresh)[0]
            else:
                cuts = np.array([], int)
            pieces = []
            for s0, s1 in zip(np.r_[0, cuts + 1], np.r_[cuts + 1, len(t)]):
                if s1 - s0 >= prm.piece_min_pts:
                    pieces.append((s0, s1))
            # group pieces into walls: neighbours closer than the proposal limit
            groups, cur = [], []
            for pc in pieces:
                if cur:
                    gap = t[pc[0]] - t[cur[-1][1] - 1]
                    # compare offsets near the join (last/first 0.5 m) so a gently bowed wall stays one wall
                    prev = cur[-1]
                    tp, op = t[prev[0]:prev[1]], o[prev[0]:prev[1]]
                    tn, on = t[pc[0]:pc[1]], o[pc[0]:pc[1]]
                    step = abs(np.median(on[tn <= tn[0] + 0.5]) - np.median(op[tp >= tp[-1] - 0.5]))
                    if gap > prm.propose_gap or step > prm.step_tol:
                        groups.append(cur)
                        cur = []
                cur.append(pc)
            if cur:
                groups.append(cur)
            for g in groups:
                idx = np.concatenate([np.arange(a, b) for a, b in g])
                gt, go, dev, offdeg = fit_wall(t[idx], o[idx], prm)
                walls.append(Wall(fam, [(float(t[a]), float(t[b - 1]), b - a) for a, b in g],
                                  gt, go, len(idx), dev * 1000, offdeg))

    # ---- clean-up: drop short walls (by covered length) that touch nothing
    def covered(w):
        return sum(p[1] - p[0] for p in w.pieces)
    short = [w for w in walls if covered(w) < prm.min_wall]
    long_ = [w for w in walls if covered(w) >= prm.min_wall]
    def endpoints(w):
        return wall_points_on_profile(w, [w.geom_t[0], w.geom_t[-1]], R)
    long_lines = [wall_points_on_profile(w, w.geom_t, R) for w in long_]
    kept_short = []
    for w in short:
        ep = endpoints(w)
        ok = any(point_seg_distance(p, poly[k], poly[k + 1]) <= prm.connect_tol
                 for p in ep for poly in long_lines for k in range(len(poly) - 1))
        if ok:
            kept_short.append(w)
    report["short_pieces_dropped"] = len(short) - len(kept_short)
    walls = long_ + kept_short

    # ---- duplicate faces: weak parallel faces hugging a stronger one (skirting, double registration)
    AF = P @ R.T   # all raw points in the local frame (downsampling hides real density)

    def raw_count(w, ta, tb):
        al, pe = (0, 1) if w.family == "H" else (1, 0)
        o = float(np.median(w.geom_o))
        m = (AF[:, al] >= ta) & (AF[:, al] <= tb) & (np.abs(AF[:, pe] - o) <= 0.012)
        return int(m.sum())
    drop = set()
    for i, w in enumerate(walls):
        for j, v in enumerate(walls):
            if i == j or j in drop or v.family != w.family:
                continue
            if abs(float(np.median(w.geom_o)) - float(np.median(v.geom_o))) > prm.dup_tol:
                continue
            ov = min(w.geom_t[-1], v.geom_t[-1]) - max(w.geom_t[0], v.geom_t[0])
            if ov < prm.dup_overlap * (w.geom_t[-1] - w.geom_t[0]):
                continue
            ta, tb = max(w.geom_t[0], v.geom_t[0]), min(w.geom_t[-1], v.geom_t[-1])
            if raw_count(v, ta, tb) > 3 * raw_count(w, ta, tb):
                drop.add(i)
                break
    report["duplicate_faces_dropped"] = len(drop)
    walls = [w for i, w in enumerate(walls) if i not in drop]

    # ---- 5: lay out each wall into fitted / assumed / proposed / doorway segments
    segs: list[Seg] = []
    proposals: list[Seg] = []
    gid = [0]

    def add_along(w, wi, t0, t1, kind, note=""):
        """Add segment(s) following the wall's geometry from t0 to t1 (splitting at bends)."""
        inner = [x for x in w.geom_t if t0 < x < t1]
        ts = [t0] + inner + [t1]
        pts = wall_points_on_profile(w, ts, R)
        ids = []
        for k in range(len(ts) - 1):
            s = Seg(pts[k].copy(), pts[k + 1].copy(), kind=kind, wall=wi, family=w.family, note=note)
            if kind in ("proposed", "doorway"):
                s.group = gid[0]
                proposals.append(s)
            else:
                segs.append(s)
                ids.append(len(segs) - 1)
        if kind in ("proposed", "doorway"):
            gid[0] += 1
        return ids

    n_assumed_gaps = 0
    for wi, w in enumerate(walls):
        first, last = None, None
        for k, (a, b, n) in enumerate(w.pieces):
            ids = add_along(w, wi, a, b, "fitted")
            if first is None:
                first = ids[0]
            last = ids[-1]
            w.seg_ids += ids
            if k + 1 < len(w.pieces):
                nxt = w.pieces[k + 1][0]
                gap = nxt - b
                if gap <= prm.assume_gap:
                    w.seg_ids += add_along(w, wi, b, nxt, "assumed", f"gap {gap:.2f} m filled")
                    n_assumed_gaps += 1
                elif prm.door_gap[0] <= gap <= prm.door_gap[1]:
                    add_along(w, wi, b, nxt, "doorway", f"gap {gap:.2f} m (doorway size – left open)")
                else:
                    add_along(w, wi, b, nxt, "proposed", f"gap {gap:.2f} m")
        w.ends = {"start": (first, "p0"), "end": (last, "p1")}
    report["gaps_assumed"] = n_assumed_gaps

    # ---- off-grid walls (straight, exact)
    rng = np.random.default_rng(1)
    remaining = D[linear & ~fam_h & ~fam_v]
    offgrid_walls = 0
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
        c = pts.mean(0)
        _, v = np.linalg.eigh((pts - c).T @ (pts - c))
        d = v[:, 1]
        dang = abs(((math.atan2(d[1], d[0]) - theta) + math.pi / 4) % (math.pi / 2) - math.pi / 4)
        if dang < tol:
            continue
        tt = (pts - c) @ d
        order = np.argsort(tt)
        tt = tt[order]
        cuts = np.where(np.diff(tt) > 0.10)[0]
        for s0, s1 in zip(np.r_[0, cuts + 1], np.r_[cuts + 1, len(tt)]):
            length = tt[s1 - 1] - tt[s0]
            if length >= prm.offgrid_min_len and (s1 - s0) / length >= prm.offgrid_min_density:
                segs.append(Seg(c + d * tt[s0], c + d * tt[s1 - 1], kind="fitted", family="offgrid",
                                note="off-grid wall"))
                offgrid_walls += 1
    report["offgrid_walls"] = offgrid_walls

    # ---- 6: corners and T-junctions, per free wall end
    ends = []   # (seg index, attr, wall index or None)
    for wi, w in enumerate(walls):
        ends.append((*w.ends["start"], wi))
        ends.append((*w.ends["end"], wi))
    for si, s in enumerate(segs):
        if s.family == "offgrid":
            ends += [(si, "p0", None), (si, "p1", None)]
    end_set = {(e[0], e[1]) for e in ends}
    done = set()
    n_assumed_corners = 0

    def angle_between(a, b):
        da, db = a.p1 - a.p0, b.p1 - b.p0
        c = abs(da @ db) / (np.hypot(*da) * np.hypot(*db) + 1e-12)
        return math.degrees(math.acos(min(1.0, c)))

    def seg_wall_len(s):
        if s.wall >= 0:
            w = walls[s.wall]
            return float(w.geom_t[-1] - w.geom_t[0])
        return s.length

    def corner_limit(a, b):
        L = max(seg_wall_len(a), seg_wall_len(b))
        return float(np.clip(prm.propose_corner_frac * L, prm.propose_corner, prm.propose_corner_max))

    def outward(si, attr):
        s = segs[si]
        return (s.p0 - s.p1) if attr == "p0" else (s.p1 - s.p0)

    for si, attr, wi in ends:
        if (si, attr) in done:
            continue
        a = segs[si]
        E = getattr(a, attr).copy()
        out = outward(si, attr)
        out = out / (np.hypot(*out) + 1e-12)
        best = None
        for sj, b in enumerate(segs):
            if sj == si or b.kind not in ("fitted", "assumed") or (wi is not None and b.wall == wi):
                continue
            if angle_between(a, b) < 30:
                continue
            X = line_intersection(a.p0, a.p1, b.p0, b.p1)
            if X is None:
                continue
            v = X - E
            ext_a = float(np.hypot(*v))
            limit = corner_limit(a, b)
            if ext_a > limit:
                continue
            if ext_a > 1e-6 and (v @ out) < 0 and ext_a > prm.assume_corner:
                continue   # X lies back inside this wall by more than a small trim
            if point_seg_distance(X, b.p0, b.p1) < 1e-6:
                b_attr, ext_b = None, 0.0
            else:
                d0, d1 = np.hypot(*(b.p0 - X)), np.hypot(*(b.p1 - X))
                b_attr, ext_b = ("p0", d0) if d0 <= d1 else ("p1", d1)
                if (sj, b_attr) not in end_set or ext_b > limit:
                    continue
            cost = ext_a + ext_b
            if best is None or cost < best[0]:
                best = (cost, sj, X, ext_a, b_attr, ext_b)
        if best is None:
            continue
        _, sj, X, ext_a, b_attr, ext_b = best
        b = segs[sj]
        done.add((si, attr))
        if b_attr:
            done.add((sj, b_attr))
        if max(ext_a, ext_b) <= prm.assume_corner:
            n_assumed_corners += 1
            for sk, at, ext in ((si, attr, ext_a), (sj, b_attr, ext_b)):
                if at is None or ext < 0.002:
                    continue
                s = segs[sk]
                P0 = getattr(s, at).copy()
                o = outward(sk, at)
                if (X - P0) @ o >= 0:
                    # extend: add a marked assumed piece from the end to the corner
                    segs.append(Seg(P0, X.copy(), kind="assumed", wall=s.wall, family=s.family,
                                    note=f"corner closure {ext:.2f} m"))
                else:
                    # overshoot: trim the fitted line back to the corner
                    setattr(s, at, X.copy())
                    s.note = (s.note + "; " if s.note else "") + f"trimmed {ext:.2f} m at corner"
        else:
            g = gid[0]
            gid[0] += 1
            for sk, at, ext in ((si, attr, ext_a), (sj, b_attr, ext_b)):
                if at is None or ext < 0.02:
                    continue
                s = segs[sk]
                proposals.append(Seg(getattr(s, at).copy(), X.copy(), kind="proposed", family=s.family,
                                     note=f"corner extension {ext:.2f} m", group=g))
    report["corners_assumed"] = n_assumed_corners

    # ---- steps: a free end of one wall facing a parallel, offset wall that starts nearby
    n_steps_assumed = n_steps_proposed = 0
    free = {}
    for wi, w in enumerate(walls):
        for key in ("start", "end"):
            if (w.ends[key][0], w.ends[key][1]) not in done:
                free[(wi, key)] = True
    for (wi, key) in list(free):
        if not free.get((wi, key)):
            continue
        w = walls[wi]
        t_end = w.geom_t[-1] if key == "end" else w.geom_t[0]
        o_end = float(np.interp(t_end, w.geom_t, w.geom_o))
        best = None
        for (wj, key2) in free:
            if wj == wi or not free.get((wj, key2)) or walls[wj].family != w.family:
                continue
            v = walls[wj]
            t2 = v.geom_t[0] if key2 == "start" else v.geom_t[-1]
            # the other wall must continue on the far side (end meets start)
            if (key, key2) not in (("end", "start"), ("start", "end")):
                continue
            o2 = float(np.interp(t2, v.geom_t, v.geom_o))
            step = abs(o2 - o_end)
            along = (t2 - t_end) if key == "end" else (t_end - t2)
            if not (prm.step_tol < step <= prm.step_max and -prm.assume_gap <= along <= prm.propose_gap):
                continue
            cost = step + abs(along)
            if best is None or cost < best[0]:
                best = (cost, wj, key2, t2, o2, step, along)
        if best is None:
            continue
        _, wj, key2, t2, o2, step, along = best
        v = walls[wj]
        # return placed at the end that sticks out further (or midway if they overlap)
        tm = (t_end + t2) / 2 if along < 0 else (t2 if key == "end" else t2)
        pa = to_world(np.array([t_end, tm]), np.array([o_end, o_end]), w.family, R)
        pr = to_world(np.array([tm, tm]), np.array([o_end, o2]), w.family, R)
        pb = to_world(np.array([tm, t2]), np.array([o2, o2]), w.family, R)
        # skip if a fitted wall already forms the return here
        mid = pr.mean(0)
        if any(s.kind in ("fitted", "isolated") and point_seg_distance(mid, s.p0, s.p1) < 0.10 for s in segs):
            free[(wi, key)] = free[(wj, key2)] = False
            continue
        # not a step if another parallel wall sits between the two faces at the return position
        lo, hi = sorted([o_end, o2])
        between = any(u.family == w.family and k not in (wi, wj)
                      and lo + 0.03 < float(np.median(u.geom_o)) < hi - 0.03
                      and u.geom_t[0] - 0.1 <= tm <= u.geom_t[-1] + 0.1
                      for k, u in enumerate(walls))
        # ...or if the return / fill-in pieces would cut through a wall
        def crosses(q0, q1):
            for o_ in segs:
                if o_.kind not in ("fitted", "isolated", "assumed"):
                    continue
                X_ = line_intersection(q0, q1, o_.p0, o_.p1)
                if X_ is None:
                    continue
                if (point_seg_distance(X_, q0, q1) < 1e-6 and point_seg_distance(X_, o_.p0, o_.p1) < 1e-6
                        and min(np.hypot(*(X_ - q0)), np.hypot(*(X_ - q1))) > 0.05):
                    return True
            return False
        # ...or if a step return was already proposed right here
        near_dup = any("step return" in q.note and point_seg_distance(mid, q.p0, q.p1) < 0.3 for q in proposals + segs)
        if between or near_dup or crosses(*pr) or crosses(*pa) or crosses(*pb):
            continue
        small = step <= prm.assume_gap and abs(along) <= prm.assume_gap
        kind = "assumed" if small else "proposed"
        g = -1
        if kind == "proposed":
            g = gid[0]
            gid[0] += 1
        other_fam = "V" if w.family == "H" else "H"
        for (q0, q1), fam in (((pa[0], pa[1]), w.family), ((pr[0], pr[1]), other_fam), ((pb[0], pb[1]), w.family)):
            if np.hypot(*(q1 - q0)) < 0.01:
                continue
            sg = Seg(q0.copy(), q1.copy(), kind=kind, family=fam, note=f"step return {step:.2f} m", group=g)
            (segs if kind == "assumed" else proposals).append(sg)
        done.add(w.ends[key][:2])
        done.add(v.ends[key2][:2])
        free[(wi, key)] = free[(wj, key2)] = False
        if small:
            n_steps_assumed += 1
        else:
            n_steps_proposed += 1
    report["steps_assumed"] = n_steps_assumed
    report["steps_proposed"] = n_steps_proposed

    # ---- user hints: rough lines snapped onto the detected geometry
    if hints and hints.get("add"):
        n_h = 0
        for sg in snap_hints(hints["add"], walls, A, R, prm):
            segs.append(sg)
            n_h += 1
            # a hint replaces proposals lying along it
            proposals[:] = [q for q in proposals
                            if not (point_seg_distance(q.p0, sg.p0, sg.p1) < 0.08
                                    and point_seg_distance(q.p1, sg.p0, sg.p1) < 0.08)]
        report["hint_lines"] = n_h

    # ---- flag walls connected to nothing (possible furniture)
    def wall_has_link(w, wi):
        for key in ("start", "end"):
            if w.ends[key] and (w.ends[key][0], w.ends[key][1]) in done:
                return True
        my = [segs[k] for k in w.seg_ids]
        for p in (my[0].p0, my[-1].p1):
            for k, o in enumerate(segs):
                if o.wall != wi and o.kind in ("fitted", "assumed", "hint") and point_seg_distance(p, o.p0, o.p1) <= prm.connect_tol:
                    return True
        return False
    n_iso = 0
    for wi, w in enumerate(walls):
        if not wall_has_link(w, wi):
            n_iso += 1
            for k in w.seg_ids:
                if segs[k].kind == "fitted":
                    segs[k].kind = "isolated"
                    segs[k].note = "not connected to other walls – check (furniture?)"

    # ---- report
    report["walls"] = len(walls)
    report["segments_fitted"] = sum(1 for s in segs if s.kind in ("fitted", "isolated"))
    report["walls_isolated_to_check"] = n_iso
    report["assumed_length_m"] = round(sum(s.length for s in segs if s.kind == "assumed"), 2)
    report["proposals_to_review"] = len({p.group for p in proposals if p.kind == "proposed"})
    report["doorway_gaps"] = len({p.group for p in proposals if p.kind == "doorway"})
    devs = [w.dev95_mm for w in walls]
    report["wall_deviation_p95_mm"] = {"median": round(float(np.median(devs)), 1), "max": round(float(np.max(devs)), 1)}
    if prm.walls == "realistic":
        bends = [len(w.geom_t) - 2 for w in walls]
        report["walls_with_bends"] = int(sum(1 for b in bends if b > 0))
        report["bends_total"] = int(sum(bends))
    return walls, segs, proposals, report


def write_dxf(path, segs, proposals, z):
    import ezdxf
    doc = ezdxf.new("R2010", setup=True)
    doc.units = ezdxf.units.M
    layers = {"fitted": ("FP-FITTED", 3, "CONTINUOUS"), "isolated": ("FP-CHECK", 30, "CONTINUOUS"),
              "assumed": ("FP-ASSUMED", 4, "CONTINUOUS"), "proposed": ("FP-PROPOSED", 6, "DASHED"),
              "doorway": ("FP-DOORWAY-GAP", 1, "DASHED"), "hint": ("FP-USER-HINT", 5, "CONTINUOUS")}
    for name, col, lt in layers.values():
        doc.layers.add(name, color=col, linetype=lt)
    msp = doc.modelspace()
    for s in list(segs) + list(proposals):
        msp.add_line((*s.p0, z), (*s.p1, z), dxfattribs={"layer": layers[s.kind][0]})
    doc.saveas(path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("las")
    ap.add_argument("--out", default="out")
    ap.add_argument("--walls", default="straight", choices=["straight", "realistic"])
    ap.add_argument("--angles", default="best", choices=["exact", "best", "ortho"])
    ap.add_argument("--hints", help="JSON with 'add' (rough wall lines) and 'ignore' (polygons)")
    args = ap.parse_args()
    f = laspy.read(args.las)
    P = np.c_[f.x, f.y]
    z = float(np.median(f.z))
    prm = Params(walls=args.walls, angles=args.angles)
    hints = json.load(open(args.hints)) if args.hints else None
    walls, segs, proposals, report = extract(P, prm, hints)
    report["options"] = {"walls": args.walls, "angles": args.angles}
    write_dxf(f"{args.out}.dxf", segs, proposals, z)
    with open(f"{args.out}.json", "w") as fh:
        json.dump({"report": report, "params": asdict(prm),
                   "lines": [dict(p0=s.p0.round(4).tolist(), p1=s.p1.round(4).tolist(), kind=s.kind,
                                  wall=s.wall, family=s.family, note=s.note) for s in segs],
                   "walls": [dict(family=w.family, n_pts=w.n_pts, dev95_mm=round(w.dev95_mm, 1),
                                  off_grid_deg=round(w.angle_off_grid_deg, 2), bends=len(w.geom_t) - 2)
                             for w in walls],
                   "proposals": [dict(p0=p.p0.round(4).tolist(), p1=p.p1.round(4).tolist(), kind=p.kind,
                                      note=p.note, group=p.group) for p in proposals]}, fh, indent=1)
    print(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
