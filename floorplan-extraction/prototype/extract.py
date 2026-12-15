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
    merge_doubles: bool = False    # (off) average near-equal faces – superseded by wall-hung objects
    debug_point: tuple = None
    behind_max: float = 1.0        # m, furniture may stand up to this far in front of its wall
    front_max: float = 0.10        # m, wall-hung objects stand up to this far in front of the wall
    object_min_off: float = 0.015  # m, closer than this it is the same face
    object_max_len: float = 2.0    # m, longer pieces are not treated as wall-hung objects
    behind_reach: float = 1.5      # m, the wall must continue within this of the furniture's ends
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
    in_front: bool = False
    hidden: list = field(default_factory=list)   # (t0, t1) spans hidden behind wall-hung objects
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
    a4 = np.mod(4 * ang[m], 2 * np.pi)
    w = lin[m]
    # the main direction is the strongest peak of the direction histogram (mod 90°), not the
    # average: walls at another angle (e.g. a wing at 13°) and clutter would pull an average
    # off the building's grid, and then every square wall is fitted 1-2° skew.
    nb = 360  # 0.25° bins in the 90° period
    h, _ = np.histogram(a4, bins=nb, range=(0, 2 * np.pi), weights=w)
    k = np.ones(9)  # ±1° smoothing
    hs = np.convolve(np.r_[h[-4:], h, h[:4]], k, mode="valid")
    peak = (np.argmax(hs) + 0.5) * 2 * np.pi / nb
    d = np.angle(np.exp(1j * (a4 - peak)))
    near = np.abs(d) <= 4 * math.radians(3)  # refine with the votes within ±3° of the peak
    ref = peak + math.atan2((w[near] * np.sin(d[near])).sum(), (w[near] * np.cos(d[near])).sum())
    return math.atan2(math.sin(ref), math.cos(ref)) / 4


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


def snap_hints(lines, walls, A, R, prm, band=0.25, end_reach=0.5, kind="hint", others=()):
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
            best, source, best_key = None, "as drawn", None
            for w in walls:
                if w.family != fam:
                    continue
                o_w = float(np.median(w.geom_o))
                overlap = min(t1, w.geom_t[-1]) - max(t0, w.geom_t[0])
                if abs(o_w - o_h) > band or overlap < -2.0:
                    continue
                # overlapping walls win; otherwise the nearest wall continuing in line (gap ≤ 2 m)
                key = (0 if overlap > 0 else 1, abs(o_w - o_h))
                if best_key is None or key < best_key:
                    best, best_key = o_w, key
                    source = "snapped to wall" if overlap > 0 else "snapped to wall line nearby"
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
    cross += list(others)
    out = []
    for it in items:
        if it["fam"] is None:
            out.append(Seg(np.array(it["p0"]), np.array(it["p1"]), kind=kind, note="user hint (" + it["source"] + ")"))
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
        out.append(Seg(p[0], p[1], kind=kind, family=it["fam"], note="user hint (" + it["source"] + ")"))
    snap_hints.last_items = [(it["fam"], it["o"], it["t0"], it["t1"]) for it in items if it["fam"]]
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

    def open_side(w, exclude=None, band=(0.03, 0.25), far=(0.3, 1e9)):
        """+1 / -1: which side of the face is the room; 0 if unclear.
        Near the face the room side is empty; further out the room side has other walls and
        furniture, while the outside of a cropped slice has nothing at all."""
        al, pe = (0, 1) if w.family == "H" else (1, 0)
        o = float(np.median(w.geom_o))
        m = (AF[:, al] >= w.geom_t[0]) & (AF[:, al] <= w.geom_t[-1])
        if exclude is not None:
            m &= ~((AF[:, al] >= exclude[0]) & (AF[:, al] <= exclude[1]))
        d = AF[m, pe] - o
        plus = int(((d > band[0]) & (d < band[1])).sum())
        minus = int(((d < -band[0]) & (d > -band[1])).sum())
        fplus = int(((d > far[0]) & (d < far[1])).sum())
        fminus = int(((d < -far[0]) & (d > -far[1])).sum())
        near = 0
        if max(plus, minus) >= 20 and max(plus, minus) >= 2 * max(min(plus, minus), 1):
            near = 1 if plus < minus else -1
        # a side with (almost) nothing beyond it is outside the scanned area, not the room
        if fplus < 0.1 * fminus and fminus > 50:
            return -1
        if fminus < 0.1 * fplus and fplus > 50:
            return 1
        return near

    def raw_count(w, ta, tb):
        al, pe = (0, 1) if w.family == "H" else (1, 0)
        o = float(np.median(w.geom_o))
        m = (AF[:, al] >= ta) & (AF[:, al] <= tb) & (np.abs(AF[:, pe] - o) <= 0.012)
        return int(m.sum())
    # ---- wall-hung objects (pictures, TVs, panels): a face a few cm in front of a wall face,
    # on the room side and facing the same room, overlapping it or continuing end to end.
    # The back face is the wall; it continues behind the object (marked assumed).
    objects = []
    # face lines as scanned, before any object removal: (family, offset, pieces)
    face_snapshot = [(w.family, float(np.median(w.geom_o)), list(w.pieces)) for w in walls]

    def line_support(family, o, t0, t1, tol):
        """Scanned length on the face line at offset o (±tol) within [t0, t1]."""
        tot = 0.0
        for fam, of, pcs in face_snapshot:
            if fam != family or abs(of - o) > tol:
                continue
            for a_, b_, _ in pcs:
                tot += max(0.0, min(b_, t1) - max(a_, t0))
        return tot

    changed = True
    while changed:
        changed = False
        for i, b in enumerate(walls):
            for j, f in enumerate(walls):
                if i == j or f.family != b.family:
                    continue
                Lb, Lf = b.geom_t[-1] - b.geom_t[0], f.geom_t[-1] - f.geom_t[0]
                if Lf > Lb + 1e-6:
                    continue
                ov = min(b.geom_t[-1], f.geom_t[-1]) - max(b.geom_t[0], f.geom_t[0])
                if ov < -prm.assume_gap:
                    continue                      # not alongside and not end to end
                tb = min(max(f.geom_t[0], b.geom_t[0]), b.geom_t[-1])
                ob = float(np.interp((f.geom_t[0] + f.geom_t[-1]) / 2, b.geom_t, b.geom_o))
                d = float(np.median(f.geom_o)) - ob
                if not (prm.object_min_off < abs(d) <= prm.front_max):
                    continue
                room = open_side(b, exclude=(f.geom_t[0], f.geom_t[-1]))
                if room == 0:
                    # no evidence either side of b (e.g. exterior wall, data cropped at the
                    # facade): take the side the short piece stands on as the room side
                    room = 1 if d > 0 else -1
                if d * room <= 0 or open_side(f) not in (room, 0):
                    continue
                # the object is only the part of f next to b (stop at f's first real gap,
                # e.g. a doorway); any remainder of f stays a wall
                pcs = sorted(f.pieces)
                if ov > 0:
                    if any(pcs[k + 1][0] - pcs[k][1] > prm.assume_gap for k in range(len(pcs) - 1)):
                        continue
                    keep_obj, rest = pcs, []
                elif f.geom_t[0] >= b.geom_t[-1] - prm.assume_gap:        # f continues after b
                    k = 0
                    while k + 1 < len(pcs) and pcs[k + 1][0] - pcs[k][1] <= prm.assume_gap:
                        k += 1
                    keep_obj, rest = pcs[:k + 1], pcs[k + 1:]
                else:                                                      # f comes before b
                    k = len(pcs) - 1
                    while k > 0 and pcs[k][0] - pcs[k - 1][1] <= prm.assume_gap:
                        k -= 1
                    keep_obj, rest = pcs[k:], pcs[:k]
                t0, t1 = float(keep_obj[0][0]), float(keep_obj[-1][1])
                if t1 - t0 > prm.object_max_len:
                    continue
                # context: which face is the wall? Compare how much of each face line was
                # scanned along the stretch they share (plus the object's own reach). A face
                # split into short pieces is still a wall if, together, it is the better-scanned
                # line; the deeper line is then a recess/window reveal, not the wall.
                bp = [q for q in b.pieces]
                w0 = min(min(q[0] for q in bp), t0) - prm.assume_gap
                w1 = max(max(q[1] for q in bp), t1) + prm.assume_gap
                of_line = float(np.median(f.geom_o))
                sup_f = line_support(f.family, of_line, w0, w1, prm.object_min_off)
                sup_b = line_support(b.family, float(np.median(b.geom_o)), w0, w1, prm.object_min_off)
                if sup_f >= sup_b:
                    continue
                # a wall-hung object doesn't run into a crossing wall (that would be a wall piece)
                of_ = float(np.median(f.geom_o))
                if any(u.family != f.family and min(abs(float(np.median(u.geom_o)) - t0),
                                                    abs(float(np.median(u.geom_o)) - t1)) < 0.10
                       and u.geom_t[0] - 0.3 <= of_ <= u.geom_t[-1] + 0.3 for u in walls):
                    continue
                obj = Wall(f.family, keep_obj, np.array([t0, t1]),
                           np.interp([t0, t1], f.geom_t, f.geom_o), sum(p_[2] for p_ in keep_obj),
                           f.dev95_mm, f.angle_off_grid_deg)
                # f is an object in front of b: b continues across its span
                b.hidden.append((t0, t1))
                if t0 < b.geom_t[0] or t1 > b.geom_t[-1]:
                    nt0, nt1 = min(t0, b.geom_t[0]), max(t1, b.geom_t[-1])
                    o0 = float(np.interp(b.geom_t[0], b.geom_t, b.geom_o))
                    o1 = float(np.interp(b.geom_t[-1], b.geom_t, b.geom_o))
                    gt = b.geom_t.copy()
                    go = b.geom_o.copy()
                    gt[0], gt[-1] = nt0, nt1
                    go[0], go[-1] = o0, o1
                    b.geom_t, b.geom_o = gt, go
                objects.append((obj, abs(d)))
                if rest:
                    r0, r1 = float(rest[0][0]), float(rest[-1][1])
                    walls[j] = Wall(f.family, rest, np.array([r0, r1]),
                                    np.interp([r0, r1], f.geom_t, f.geom_o), sum(p_[2] for p_ in rest),
                                    f.dev95_mm, f.angle_off_grid_deg)
                else:
                    del walls[j]
                changed = True
                break
            if changed:
                break
    report["wall_hung_objects"] = len(objects)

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

    # ---- near-equal doubles (e.g. two scans misaligned by a few cm): merge into one face
    merged = 0
    changed = prm.merge_doubles
    while changed:
        changed = False
        for i in range(len(walls)):
            for j in range(i + 1, len(walls)):
                w, v = walls[i], walls[j]
                if v.family != w.family:
                    continue
                if abs(float(np.median(w.geom_o)) - float(np.median(v.geom_o))) > prm.dup_tol:
                    continue
                ov = min(w.geom_t[-1], v.geom_t[-1]) - max(w.geom_t[0], v.geom_t[0])
                shorter = min(w.geom_t[-1] - w.geom_t[0], v.geom_t[-1] - v.geom_t[0])
                overlapping = ov > 0 and ov >= 0.5 * shorter
                end_to_end = -prm.assume_gap <= ov <= 0.05      # one continues where the other stops
                if not (overlapping or end_to_end):
                    continue
                cw = raw_count(w, w.geom_t[0], w.geom_t[-1])
                cv = raw_count(v, v.geom_t[0], v.geom_t[-1])
                knots = np.unique(np.r_[w.geom_t, v.geom_t])
                if prm.walls == "straight":
                    knots = np.array([knots[0], knots[-1]])
                # weighted average of the two faces where both exist, either face elsewhere
                ow = np.interp(knots, w.geom_t, w.geom_o)
                ovv = np.interp(knots, v.geom_t, v.geom_o)
                in_w = (knots >= w.geom_t[0]) & (knots <= w.geom_t[-1])
                in_v = (knots >= v.geom_t[0]) & (knots <= v.geom_t[-1])
                o_all = np.where(in_w & in_v, (cw * ow + cv * ovv) / max(cw + cv, 1),
                                 np.where(in_w, ow, ovv))
                if prm.walls == "straight":
                    o_all[:] = (cw * float(np.median(w.geom_o)) + cv * float(np.median(v.geom_o))) / max(cw + cv, 1)
                pcs = sorted(w.pieces + v.pieces)
                union = [list(pcs[0])]
                for a_, b_, n_ in pcs[1:]:
                    if a_ <= union[-1][1]:
                        union[-1][1] = max(union[-1][1], b_)
                        union[-1][2] += n_
                    else:
                        union.append([a_, b_, n_])
                walls[i] = Wall(w.family, [tuple(u) for u in union], knots, o_all, w.n_pts + v.n_pts,
                                max(w.dev95_mm, v.dev95_mm), min(w.angle_off_grid_deg, v.angle_off_grid_deg))
                del walls[j]
                merged += 1
                changed = True
                break
            if changed:
                break
    report["double_faces_merged"] = merged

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
        if w.hidden:
            # timeline of fitted pieces and hidden spans; hidden spans are drawn as assumed
            iv = [(a, b, "fitted") for a, b, n in w.pieces]
            for a, b in w.hidden:
                # only the parts of the hidden span not already fitted
                cuts = [(a, b)]
                for pa, pb, _ in w.pieces:
                    nxt = []
                    for ca, cb in cuts:
                        if pb <= ca or pa >= cb:
                            nxt.append((ca, cb))
                        else:
                            if pa > ca:
                                nxt.append((ca, pa))
                            if pb < cb:
                                nxt.append((pb, cb))
                    cuts = nxt
                iv += [(ca, cb, "hidden") for ca, cb in cuts if cb - ca > 0.01]
            iv.sort()
            w_pieces = iv
        else:
            w_pieces = [(a, b, "fitted") for a, b, n in w.pieces]
        for k, (a, b, src) in enumerate(w_pieces):
            if src == "hidden":
                ids = add_along(w, wi, a, b, "assumed", "wall behind wall-hung object")
                w.seg_ids += ids
                if first is None:
                    first = ids[0]
                last = ids[-1]
                if k + 1 < len(w_pieces):
                    nxt = w_pieces[k + 1][0]
                    if nxt - b > 0.01:
                        gap = nxt - b
                        if gap <= prm.assume_gap:
                            w.seg_ids += add_along(w, wi, b, nxt, "assumed", f"gap {gap:.2f} m filled")
                        else:
                            add_along(w, wi, b, nxt, "proposed", f"gap {gap:.2f} m")
                continue
            ids = add_along(w, wi, a, b, "fitted")
            if first is None:
                first = ids[0]
            last = ids[-1]
            w.seg_ids += ids
            if k + 1 < len(w_pieces):
                nxt = w_pieces[k + 1][0]
                gap = nxt - b
                if gap <= 0.01:
                    continue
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


    side_cache = {}

    def wall_side(k):
        if k not in side_cache:
            side_cache[k] = open_side(walls[k])
        return side_cache[k]

    def same_space(a, b):
        """Context rule: a wall can only meet a face that looks into the space the wall is in.
        b's open (room) side must point towards a. Unknown evidence → allowed."""
        if b.wall < 0 or b.family not in ("H", "V") or a.family == b.family:
            return True
        side = wall_side(b.wall)
        if side == 0:
            return True
        pe = 1 if b.family == "H" else 0
        o_b = float(np.median(walls[b.wall].geom_o))
        mid_a = ((a.p0 + a.p1) / 2) @ R.T
        return (mid_a[pe] - o_b) * side > 0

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
                # T-junction: a wall can only run into a face from the space that face looks into
                if not same_space(a, b):
                    continue
            else:
                d0, d1 = np.hypot(*(b.p0 - X)), np.hypot(*(b.p1 - X))
                b_attr, ext_b = ("p0", d0) if d0 <= d1 else ("p1", d1)
                if (sj, b_attr) not in end_set or ext_b > limit:
                    continue
            cost = ext_a + ext_b
            if best is None or cost < best[0]:
                best = (cost, sj, X, ext_a, b_attr, ext_b)
        if prm.debug_point is not None and np.hypot(*(E - np.array(prm.debug_point))) < 0.1:
            print("DEBUG end", E.round(3), "wall", wi, "best", None if best is None else (round(best[0], 3), best[1], best[2].round(3), segs[best[1]].kind, segs[best[1]].wall))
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

    # ---- user hints
    if hints:
        def near_stroke(sg, stroke, tol=0.15):
            pts = np.array(stroke, float)
            d = lambda q: min(point_seg_distance(q, a_, b_) for a_, b_ in zip(pts[:-1], pts[1:]))
            mid = (sg.p0 + sg.p1) / 2
            return d(sg.p0) <= tol and d(sg.p1) <= tol and d(mid) <= tol

        # remove: delete output lines lying along a user stroke ("not a wall")
        n_rm = 0
        for stroke in hints.get("remove", []):
            before = len(segs) + len(proposals)
            keep_idx = [k for k, sg in enumerate(segs) if not near_stroke(sg, stroke)]
            remap = {old: new for new, old in enumerate(keep_idx)}
            segs[:] = [segs[k] for k in keep_idx]
            # keep the record of joined ends in step with the new numbering
            done_new = {(remap[k], at) for k, at in done if k in remap}
            done.clear()
            done.update(done_new)
            for w in walls:
                w.seg_ids = [remap[k] for k in w.seg_ids if k in remap]
                for key in ("start", "end"):
                    if w.ends.get(key) and w.ends[key][0] not in remap:
                        w.ends[key] = None
                    elif w.ends.get(key):
                        w.ends[key] = (remap[w.ends[key][0]], w.ends[key][1])
            proposals[:] = [q for q in proposals if not near_stroke(q, stroke)]
            n_rm += before - len(segs) - len(proposals)
        report["lines_removed_by_hint"] = n_rm

        def drop_along(sg, kinds, tol=0.08):
            """Remove output lines/proposals that lie along a hinted line. Proposals are
            removed if they mostly run along it (a hint confirms them); lines only if fully."""
            def along(q, full):
                d = q.p1 - q.p0
                e = sg.p1 - sg.p0
                if abs(d @ e) < 0.98 * np.hypot(*d) * np.hypot(*e):
                    return False
                S = q.p0 + d * np.linspace(0, 1, 11)[:, None]
                share = np.mean([point_seg_distance(x, sg.p0, sg.p1) < tol for x in S])
                return share >= (0.99 if full else 0.5)
            segs[:] = [q for q in segs if q is sg or q.kind not in kinds or not along(q, True)]
            proposals[:] = [q for q in proposals if q.kind not in kinds or not along(q, False)]

        # window: glazing lines (replace frame fragments and proposals along them)
        win_items = []
        if hints.get("window"):
            wins = snap_hints(hints["window"], walls, A, R, prm, kind="window")
            win_items = snap_hints.last_items
            for sg in wins:
                sg.note = sg.note.replace("user hint", "glazing (user hint)")
                segs.append(sg)
                drop_along(sg, ("fitted", "isolated", "assumed", "proposed", "doorway"))
            report["glazing_lines"] = len(wins)

        # add: walls; only the parts not already drawn are added
        if hints.get("add"):
            adds = snap_hints(hints["add"], walls, A, R, prm, others=win_items)
            n_h, filled = 0, 0.0
            existing = [q for q in segs if q.kind in ("fitted", "isolated", "assumed", "window")]
            for sg in adds:
                L = sg.length
                n = max(2, int(L / 0.01) + 1)
                S = sg.p0 + (sg.p1 - sg.p0) * np.linspace(0, 1, n)[:, None]
                cov = np.array([any(point_seg_distance(q, e.p0, e.p1) < 0.03 for e in existing) for q in S])
                k = 0
                while k < n:
                    if not cov[k]:
                        j = k
                        while j < n and not cov[j]:
                            j += 1
                        a_, b_ = S[max(k - 1, 0)], S[min(j, n - 1)]
                        if np.hypot(*(b_ - a_)) >= 0.05:
                            piece = Seg(a_.copy(), b_.copy(), kind="hint", family=sg.family, note=sg.note)
                            segs.append(piece)
                            drop_along(piece, ("proposed", "doorway"))
                            n_h += 1
                            filled += piece.length
                        k = j
                    else:
                        k += 1
                # existing lines along a confirmed wall are no longer "isolated"
                for e in segs:
                    if e.kind == "isolated" and point_seg_distance(e.p0, sg.p0, sg.p1) < 0.05 and point_seg_distance(e.p1, sg.p0, sg.p1) < 0.05:
                        e.kind = "fitted"
                        e.note = "confirmed by user hint"
            report["hint_lines"] = n_h
            report["hint_length_filled_m"] = round(filled, 2)

    # ---- flag walls connected to nothing (possible furniture)
    def wall_has_link(w, wi):
        for key in ("start", "end"):
            if w.ends.get(key) and (w.ends[key][0], w.ends[key][1]) in done:
                return True
        my = [segs[k] for k in w.seg_ids]
        if not my:
            return True
        for p in (my[0].p0, my[-1].p1):
            for k, o in enumerate(segs):
                if o.wall != wi and o.kind in ("fitted", "assumed", "hint", "window") and point_seg_distance(p, o.p0, o.p1) <= prm.connect_tol:
                    return True
        return False
    n_iso = 0
    for wi, w in enumerate(walls):
        if w.in_front:
            for k in w.seg_ids:
                if segs[k].kind == "fitted":
                    segs[k].kind = "isolated"
                    segs[k].note = "in front of wall line – check (furniture / lining / nib?)"
            n_iso += 1
            continue
        if not wall_has_link(w, wi):
            n_iso += 1
            for k in w.seg_ids:
                if segs[k].kind == "fitted":
                    segs[k].kind = "isolated"
                    segs[k].note = "not connected to other walls – check (furniture?)"

    # ---- wall behind furniture: for each unconnected (furniture-like) line, find a parallel wall
    # line close behind it that continues on one or both sides, and propose the hidden stretch
    n_behind = 0

    for wi, w in enumerate(walls):
        if not any(segs[k].kind == "isolated" for k in w.seg_ids):
            continue
        a, b = float(w.geom_t[0]), float(w.geom_t[-1])
        oF = float(np.median(w.geom_o))
        best = None
        for vj, v in enumerate(walls):
            if vj == wi or v.family != w.family:
                continue
            if any(segs[k].kind == "isolated" for k in v.seg_ids):
                continue
            oV = float(np.median(v.geom_o))
            if not (0.03 < abs(oV - oF) <= prm.behind_max):
                continue
            # the wall behind must face the furniture's room (not be the far face of a wall)
            toward_F = 1 if oF > oV else -1
            if open_side(v, exclude=(a, b)) != toward_F:
                continue
            # neighbours on the same line as v (within step_tol), left and right of the furniture
            line = [u for u in walls if u.family == w.family and abs(float(np.median(u.geom_o)) - oV) <= prm.step_tol
                    and not any(segs[k].kind == "isolated" for k in u.seg_ids)]
            left = [u.geom_t[-1] for u in line if u.geom_t[-1] <= a + 0.2 and a - u.geom_t[-1] <= prm.behind_reach]
            right = [u.geom_t[0] for u in line if u.geom_t[0] >= b - 0.2 and u.geom_t[0] - b <= prm.behind_reach]
            covered = any(u.geom_t[0] <= a + 0.05 and u.geom_t[-1] >= b - 0.05 for u in line)
            if covered or not (left or right):
                continue
            t0 = max(left) if left else a
            t1 = min(right) if right else b
            if t1 - t0 < 0.2:
                continue
            score = (-(bool(left) + bool(right)), abs(oV - oF))
            if best is None or score < best[0]:
                best = (score, oV, t0, t1, bool(left) and bool(right))
        if best is None:
            continue
        _, oV, t0, t1, both = best
        pts = to_world(np.array([t0, t1]), np.array([oV, oV]), w.family, R)
        g = gid[0]
        gid[0] += 1
        proposals.append(Seg(pts[0], pts[1], kind="proposed", family=w.family, group=g,
                             note="wall behind furniture (" + ("continues both sides" if both else "continues one side") + ")"))
        for k in w.seg_ids:
            if segs[k].kind == "isolated":
                segs[k].note = "furniture / fixture in front of a wall (check)"
        n_behind += 1
    report["walls_behind_furniture_proposed"] = n_behind

    # ---- wall-hung objects as their own output (so the user sees what was set aside)
    for f, d in objects:
        pts = wall_points_on_profile(f, [f.geom_t[0], f.geom_t[-1]], R)
        segs.append(Seg(pts[0], pts[1], kind="object", family=f.family,
                        note=f"wall-hung object {d * 1000:.0f} mm in front of wall"))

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
    # same names/colours as the browser panel (user, 2026-12-16); check + wall-hung object = Assumed Unwanted
    layers = {"fitted": ("FP-FITTED-WALL", 3, "CONTINUOUS"), "assumed": ("FP-ASSUMED-WALL", 4, "CONTINUOUS"),
              "proposed": ("FP-POSSIBLE-WALL", 6, "CONTINUOUS"), "doorway": ("FP-DOORWAY", 2, "CONTINUOUS"),
              "isolated": ("FP-ASSUMED-UNWANTED", 1, "CONTINUOUS"), "object": ("FP-ASSUMED-UNWANTED", 1, "CONTINUOUS"),
              "hint": ("FP-USER-HINT", 5, "CONTINUOUS"), "window": ("FP-GLAZING", 140, "CONTINUOUS")}
    used = {layers[s.kind] for s in list(segs) + list(proposals)}   # only layers that hold lines
    for name, col, lt in dict((v[0], v) for v in used).values():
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
                   "walls": [dict(family=w.family, n_pts=int(w.n_pts), dev95_mm=round(w.dev95_mm, 1),
                                  off_grid_deg=round(w.angle_off_grid_deg, 2), bends=len(w.geom_t) - 2)
                             for w in walls],
                   "proposals": [dict(p0=p.p0.round(4).tolist(), p1=p.p1.round(4).tolist(), kind=p.kind,
                                      note=p.note, group=p.group) for p in proposals]}, fh, indent=1)
    print(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
