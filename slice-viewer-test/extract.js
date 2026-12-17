/* Floorplan face extraction – JavaScript port of prototype/extract.py (straight walls).
 *
 * extractFloorplan(xy, params?, z?) -> { lines, proposals, report }
 *   xy: Float64Array [x0, y0, x1, y1, ...] in metres (a horizontal slice)
 *   z:  optional heights, one per point (enables the top-of-slice check, fix 12)
 *   lines / proposals: [{ p0: [x, y], p1: [x, y], kind, note }]
 *
 * Ported: downsampling, two-scale local directions, main direction, 0°/90° families,
 * face offsets, pieces, walls, straight fit (exact/best/ortho), short-piece clean-up,
 * wall-hung objects, duplicate faces, layout (fitted/assumed/proposed/doorway),
 * corners & T-junctions (context rule), steps, isolation flags, wall behind furniture.
 * Not ported yet: realistic (multi-segment) walls, off-grid walls, user hints.
 */
(function (root) {
  "use strict";

  const DEFAULTS = {
    angles: "best", snap_deg: 2.0,
    voxel: 0.01, pca_radius: 0.06, pca_radius_coarse: 0.15,
    linearity_min: 0.90, linearity_min_grid: 0.60, family_tol_deg: 10.0,
    offset_bin: 0.005, offset_band: 0.025, peak_min_pts: 20,
    piece_break: 0.05, piece_min_pts: 5, gap_spacing_factor: 5.0, piece_break_max: 0.15,
    step_tol: 0.015,
    assume_gap: 0.30, assume_corner: 0.30, propose_gap: 1.50,
    propose_corner: 0.60, propose_corner_frac: 0.15, propose_corner_max: 1.50,
    step_max: 1.50, door_gap: [0.70, 1.00],
    dup_tol: 0.05, dup_overlap: 0.80,
    behind_max: 1.0, front_max: 0.10, object_min_off: 0.015, object_max_len: 2.0, behind_reach: 1.5,
    min_wall: 0.30, connect_tol: 0.06,
    offgrid_min_len: 1.0, offgrid_min_density: 40.0,
    cleanup: true,                 // floor-plan clean-up stage (fixes 3–10, 12, 13)
  };

  // ------------------------------------------------------------ small numeric helpers
  const hypot = (x, y) => Math.sqrt(x * x + y * y);
  function median(arr) {
    const a = Float64Array.from(arr).sort();
    const n = a.length;
    if (!n) return NaN;
    return n % 2 ? a[(n - 1) >> 1] : (a[n / 2 - 1] + a[n / 2]) / 2;
  }
  function percentile(arr, q) {               // numpy default (linear)
    const a = Float64Array.from(arr).sort();
    const n = a.length;
    if (!n) return NaN;
    const pos = (q / 100) * (n - 1);
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return a[lo] + (a[hi] - a[lo]) * (pos - lo);
  }
  function interp(x, xp, fp) {                // numpy.interp (clamped)
    if (x <= xp[0]) return fp[0];
    const n = xp.length;
    if (x >= xp[n - 1]) return fp[n - 1];
    for (let i = 1; i < n; i++) {
      if (x <= xp[i]) {
        const t = (x - xp[i - 1]) / (xp[i] - xp[i - 1] || 1);
        return fp[i - 1] + t * (fp[i] - fp[i - 1]);
      }
    }
    return fp[n - 1];
  }
  function lineIntersection(a0, a1, b0, b1) {
    const dax = a1[0] - a0[0], day = a1[1] - a0[1];
    const dbx = b1[0] - b0[0], dby = b1[1] - b0[1];
    const den = dax * dby - day * dbx;
    if (Math.abs(den) < 1e-9) return null;
    const t = ((b0[0] - a0[0]) * dby - (b0[1] - a0[1]) * dbx) / den;
    return [a0[0] + t * dax, a0[1] + t * day];
  }
  function pointSegDistance(p, a, b) {
    const abx = b[0] - a[0], aby = b[1] - a[1];
    const L2 = Math.max(abx * abx + aby * aby, 1e-12);
    let t = ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / L2;
    t = Math.min(1, Math.max(0, t));
    return hypot(a[0] + t * abx - p[0], a[1] + t * aby - p[1]);
  }
  const segLen = (s) => hypot(s.p1[0] - s.p0[0], s.p1[1] - s.p0[1]);

  // scipy.signal.find_peaks(x, height, distance)
  function findPeaks(x, height, distance) {
    const peaks = [];
    let i = 1;
    const n = x.length;
    while (i < n - 1) {
      if (x[i - 1] < x[i]) {
        let ahead = i + 1;
        while (ahead < n - 1 && x[ahead] === x[i]) ahead++;
        if (x[ahead] < x[i]) {
          peaks.push((i + ahead - 1) >> 1);
          i = ahead;
        }
      }
      i++;
    }
    let sel = peaks.filter((p) => x[p] >= height);
    if (distance > 1 && sel.length > 1) {
      const keep = new Array(sel.length).fill(true);
      const order = sel.map((p, k) => k).sort((a, b) => (x[sel[a]] - x[sel[b]]) || (a - b));
      for (let oi = order.length - 1; oi >= 0; oi--) {
        const j = order[oi];
        if (!keep[j]) continue;
        let k = j - 1;
        while (k >= 0 && sel[j] - sel[k] < distance) { keep[k] = false; k--; }
        k = j + 1;
        while (k < sel.length && sel[k] - sel[j] < distance) { keep[k] = false; k++; }
      }
      sel = sel.filter((_, k) => keep[k]);
    }
    return sel;
  }

  // ------------------------------------------------------------ point steps
  function voxelDownsample(xy, size) {
    const n = xy.length / 2;
    const kx = new Int32Array(n), ky = new Int32Array(n);
    for (let i = 0; i < n; i++) { kx[i] = Math.floor(xy[2 * i] / size); ky[i] = Math.floor(xy[2 * i + 1] / size); }
    const idx = new Uint32Array(n);
    for (let i = 0; i < n; i++) idx[i] = i;
    idx.sort((a, b) => (kx[a] - kx[b]) || (ky[a] - ky[b]) || (a - b));
    const out = [];
    for (let k = 0; k < n; k++) {
      const i = idx[k];
      if (k === 0 || kx[i] !== kx[idx[k - 1]] || ky[i] !== ky[idx[k - 1]]) out.push(xy[2 * i], xy[2 * i + 1]);
    }
    return Float64Array.from(out);
  }

  function localDirections(D, radius) {
    const n = D.length / 2;
    const cell = radius;
    const grid = new Map();
    const key = (cx, cy) => cx * 73856093 ^ cy * 19349663;
    const cxs = new Int32Array(n), cys = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const cx = Math.floor(D[2 * i] / cell), cy = Math.floor(D[2 * i + 1] / cell);
      cxs[i] = cx; cys[i] = cy;
      const k = key(cx, cy);
      let b = grid.get(k);
      if (!b) { b = []; grid.set(k, b); }
      b.push(i);
    }
    const ang = new Float64Array(n).fill(NaN);
    const lin = new Float64Array(n);
    const r2 = radius * radius;
    const nb = [];
    for (let i = 0; i < n; i++) {
      const x = D[2 * i], y = D[2 * i + 1];
      nb.length = 0;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const b = grid.get(key(cxs[i] + dx, cys[i] + dy));
        if (!b) continue;
        for (const j of b) {
          if (cxs[j] !== cxs[i] + dx || cys[j] !== cys[i] + dy) continue;  // hash collision guard
          const ex = D[2 * j] - x, ey = D[2 * j + 1] - y;
          if (ex * ex + ey * ey <= r2) nb.push(j);
        }
      }
      if (nb.length < 6) continue;
      let mx = 0, my = 0;
      for (const j of nb) { mx += D[2 * j]; my += D[2 * j + 1]; }
      mx /= nb.length; my /= nb.length;
      let sxx = 0, syy = 0, sxy = 0;
      for (const j of nb) {
        const ex = D[2 * j] - mx, ey = D[2 * j + 1] - my;
        sxx += ex * ex; syy += ey * ey; sxy += ex * ey;
      }
      const tr = sxx + syy, det = sxx * syy - sxy * sxy;
      const disc = Math.sqrt(Math.max(tr * tr / 4 - det, 0));
      const w1 = tr / 2 + disc, w0 = tr / 2 - disc;
      if (w1 <= 0) continue;
      lin[i] = 1 - w0 / w1;
      // eigenvector of the larger eigenvalue
      let vx, vy;
      if (Math.abs(sxy) > 1e-15) { vx = w1 - syy; vy = sxy; }
      else if (sxx >= syy) { vx = 1; vy = 0; } else { vx = 0; vy = 1; }
      ang[i] = Math.atan2(vy, vx);
    }
    return { ang, lin };
  }

  // Main direction = strongest peak of the direction histogram (mod 90°), refined by the votes
  // within ±3° of it. An average would be pulled off the grid by walls at another angle.
  function dominantDirection(ang, lin, linMin) {
    const TWO_PI = 2 * Math.PI, nb = 360;
    const h = new Float64Array(nb);
    const A = [], W = [];
    for (let i = 0; i < ang.length; i++) {
      if (!(lin[i] >= linMin) || Number.isNaN(ang[i])) continue;
      let a4 = (4 * ang[i]) % TWO_PI; if (a4 < 0) a4 += TWO_PI;
      A.push(a4); W.push(lin[i]);
      let b = Math.floor(a4 / TWO_PI * nb); if (b >= nb) b = nb - 1;
      h[b] += lin[i];
    }
    let best = -1, bi = 0;
    for (let i = 0; i < nb; i++) {
      let v = 0;
      for (let k = -4; k <= 4; k++) v += h[(i + k + nb) % nb];
      if (v > best) { best = v; bi = i; }
    }
    const peak = (bi + 0.5) * TWO_PI / nb, lim = 4 * 3 * Math.PI / 180;
    let s = 0, c = 0;
    for (let i = 0; i < A.length; i++) {
      const d = Math.atan2(Math.sin(A[i] - peak), Math.cos(A[i] - peak));
      if (Math.abs(d) <= lim) { s += W[i] * Math.sin(d); c += W[i] * Math.cos(d); }
    }
    const ref = peak + Math.atan2(s, c);
    return Math.atan2(Math.sin(ref), Math.cos(ref)) / 4;
  }

  // ------------------------------------------------------------ floor-plan clean-up
  // Turns the raw extraction into a floor plan: one line per wall run, no stacked or tiny
  // pieces, no loose clutter, corners closed at any angle. Thresholds are listed (with their
  // reasons) in floorplan-extraction/DESIGN-NOTES.md → "Threshold table".
  function cleanupPlan(segs, proposals, ctx) {
    const P = ctx.points;                 // downsampled scan, Float64Array [x0,y0,x1,y1,…]
    const rep = {};
    const T = ctx.thresholds;
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
    const len = (sg) => Math.hypot(sg.p1[0] - sg.p0[0], sg.p1[1] - sg.p0[1]);
    const dir = (sg) => { const L = len(sg) || 1; return [(sg.p1[0] - sg.p0[0]) / L, (sg.p1[1] - sg.p0[1]) / L]; };
    const angDiff = (a, b) => { const c = Math.abs(a[0] * b[0] + a[1] * b[1]); return Math.acos(Math.min(1, c)) * 180 / Math.PI; };
    const ptSeg = (p, sg) => {
      const ab = sub(sg.p1, sg.p0), L2 = ab[0] * ab[0] + ab[1] * ab[1] || 1e-12;
      const t = Math.max(0, Math.min(1, ((p[0] - sg.p0[0]) * ab[0] + (p[1] - sg.p0[1]) * ab[1]) / L2));
      return Math.hypot(sg.p0[0] + t * ab[0] - p[0], sg.p0[1] + t * ab[1] - p[1]);
    };
    // grid for "is there scan near this point"
    const cell = 0.025, grid = new Set();   // "near scan" = within about 2.5–5 cm
    for (let i = 0; i < P.length; i += 2) grid.add(Math.floor(P[i] / cell) + "," + Math.floor(P[i + 1] / cell));
    const nearScan = (p) => {
      const cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (grid.has((cx + dx) + "," + (cy + dy))) return true;
      return false;
    };
    const support = (sg) => {
      const L = len(sg), n = Math.max(2, Math.ceil(L / 0.02)); let k = 0;
      for (let i = 0; i <= n; i++) { const t = i / n; if (nearScan([sg.p0[0] + t * (sg.p1[0] - sg.p0[0]), sg.p0[1] + t * (sg.p1[1] - sg.p0[1])])) k++; }
      return k / (n + 1);
    };
    const RANK = { fitted: 0, object: 1, assumed: 2, isolated: 3, proposed: 4, doorway: 4 };
    let all = segs.concat(proposals).filter((sg) => len(sg) > 1e-4);

    // --- line runs: parallel and within the stacking tolerance → same physical face
    // project b onto a's line: returns [t0, t1] along a (in metres from a.p0) and offset
    const onLine = (a, b) => {
      const d = dir(a), n = [-d[1], d[0]];
      const pr = (p) => [(p[0] - a.p0[0]) * d[0] + (p[1] - a.p0[1]) * d[1], (p[0] - a.p0[0]) * n[0] + (p[1] - a.p0[1]) * n[1]];
      const q0 = pr(b.p0), q1 = pr(b.p1);
      return { t0: Math.min(q0[0], q1[0]), t1: Math.max(q0[0], q1[0]), off: Math.max(Math.abs(q0[1]), Math.abs(q1[1])) };
    };
    const at = (a, t) => { const d = dir(a); return [a.p0[0] + d[0] * t, a.p0[1] + d[1] * t]; };

    // is the band between two parallel faces filled with points (an object's top), or empty
    // (the two faces of a wall)? Checked along the middle line of the band.
    const occ = (p) => grid.has(Math.floor(p[0] / cell) + "," + Math.floor(p[1] / cell));
    const bandFill = (o, q) => {
      const r = onLine(o, q), d = dir(o), nrm = [-d[1], d[0]];
      const sgn = ((q.p0[0] - o.p0[0]) * nrm[0] + (q.p0[1] - o.p0[1]) * nrm[1]) >= 0 ? 1 : -1;
      const a = Math.max(0, r.t0), b = Math.min(len(o), r.t1), mid = sgn * r.off / 2;
      let hit = 0, tot = 0;
      for (let t = a; t <= b; t += cell) { tot++; if (occ([o.p0[0] + d[0] * t + nrm[0] * mid, o.p0[1] + d[1] * t + nrm[1] * mid])) hit++; }
      return tot ? hit / tot : 0;
    };
    // connectors (assumed/proposed/doorway) hanging off removed pieces go with them, unless they
    // lie along a surviving wall line
    const dropWithConnectors = (gone) => {
      for (let pass = 0; pass < 3 && gone.size; pass++) {
        const more = new Set();
        for (const o of all) {
          if (gone.has(o) || !(o.kind === "assumed" || o.kind === "proposed" || o.kind === "doorway")) continue;
          if (![...gone].some((g) => ptSeg(o.p0, g) < T.connect_tol || ptSeg(o.p1, g) < T.connect_tol)) continue;
          const along = all.some((q) => !gone.has(q) && q.kind === "fitted" && angDiff(dir(q), dir(o)) <= T.parallel_deg && onLine(q, o).off <= T.stack_tol);
          if (!along) more.add(o);
        }
        all = all.filter((o) => !gone.has(o));
        gone = more;
      }
      all = all.filter((o) => !gone.has(o));
    };

    // (12) faces that only show at the top (or bottom) of the slice: sill fronts, desk edges,
    // blinds. A wall has points through the whole slice height.
    rep.top_only_dropped = 0; rep.top_only_flagged = 0;
    if (ctx.z) {
      const xy = ctx.xy, z = ctx.z, n = z.length;
      const stp = Math.max(1, Math.floor(n / 50000)), zsm = [];
      for (let i = 0; i < n; i += stp) zsm.push(z[i]);
      zsm.sort((a, b) => a - b);
      const zlo = zsm[Math.floor(0.005 * (zsm.length - 1))], zhi = zsm[Math.floor(0.995 * (zsm.length - 1))];
      const NB = T.height_bands, bh = (zhi - zlo) / NB;
      if (zhi - zlo >= 0.10) {                       // thinner slices can't tell
        // bucket raw points into a 5 cm grid (counting sort)
        const gc = 0.05;
        let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity;
        for (let i = 0; i < n; i++) { const x = xy[2 * i], y = xy[2 * i + 1]; if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y; }
        const nx = Math.floor((mxx - mnx) / gc) + 1, ny = Math.floor((mxy - mny) / gc) + 1;
        const start = new Int32Array(nx * ny + 1), cellOf = new Int32Array(n);
        for (let i = 0; i < n; i++) { const c = Math.floor((xy[2 * i] - mnx) / gc) * ny + Math.floor((xy[2 * i + 1] - mny) / gc); cellOf[i] = c; start[c + 1]++; }
        for (let c = 0; c < nx * ny; c++) start[c + 1] += start[c];
        const fill = start.slice(0, nx * ny), idx = new Int32Array(n);
        for (let i = 0; i < n; i++) idx[fill[cellOf[i]]++] = i;
        // points per height band along a face (p0 → p1, within face_tol)
        const bandCounts = (sg) => {
          const d = dir(sg), L = len(sg), cnt = new Int32Array(NB);
          const x0 = Math.max(0, Math.floor((Math.min(sg.p0[0], sg.p1[0]) - T.face_tol - mnx) / gc)), x1 = Math.min(nx - 1, Math.floor((Math.max(sg.p0[0], sg.p1[0]) + T.face_tol - mnx) / gc));
          const y0 = Math.max(0, Math.floor((Math.min(sg.p0[1], sg.p1[1]) - T.face_tol - mny) / gc)), y1 = Math.min(ny - 1, Math.floor((Math.max(sg.p0[1], sg.p1[1]) + T.face_tol - mny) / gc));
          let tot = 0;
          for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
            const c = cx * ny + cy;
            for (let k = start[c]; k < start[c + 1]; k++) {
              const i = idx[k], px = xy[2 * i] - sg.p0[0], py = xy[2 * i + 1] - sg.p0[1];
              const t = px * d[0] + py * d[1];
              if (t < 0 || t > L || Math.abs(-px * d[1] + py * d[0]) > T.face_tol) continue;
              const b = Math.min(NB - 1, Math.max(0, Math.floor((z[i] - zlo) / bh)));
              cnt[b]++; tot++;
            }
          }
          const need = Math.max(3, 0.02 * tot);
          return { filled: Array.from(cnt, (c) => c >= need), tot };
        };
        const coverage = (sg) => {
          const { filled, tot } = bandCounts(sg);
          if (tot < 10) return 1;                    // too few points to judge: leave it alone
          return filled.filter(Boolean).length / NB;
        };
        const cov = new Map();
        for (const sg of all) if (sg.kind === "fitted" || sg.kind === "isolated" || sg.kind === "object") cov.set(sg, coverage(sg));
        const full = [...cov].filter(([, c]) => c >= T.height_cover_min).map(([o]) => o);
        const gone = new Set();
        for (const [sg, c] of cov) {
          if (c >= T.height_cover_min) continue;
          const behind = full.some((f) => {
            if (angDiff(dir(f), dir(sg)) > T.parallel_deg) return false;
            const r = onLine(f, sg), ov = Math.min(r.t1, len(f)) - Math.max(r.t0, 0);
            if (r.off > T.top_behind_max || ov < 0.5 * len(sg)) return false;
            // close behind: only if the band between is filled (sill top), not empty (other face of a wall)
            return r.off > T.partner_max || bandFill(sg, f) >= T.fill_min;
          });
          if (behind) { gone.add(sg); rep.top_only_dropped++; continue; }
          // both edges of an object's top (bench, desk): another low face alongside it
          const pair = [...cov].some(([q, cq]) => q !== sg && cq < T.height_cover_min && angDiff(dir(q), dir(sg)) <= T.parallel_deg && (() => {
            const r = onLine(sg, q), ov = Math.min(r.t1, len(sg)) - Math.max(r.t0, 0);
            return r.off <= T.partner_max && ov >= 0.5 * Math.min(len(sg), len(q)); })());
          if (pair) { gone.add(sg); rep.top_only_dropped++; continue; }
          sg.kind = "isolated"; sg.note = `only seen in ${Math.round(c * NB)}/${NB} of the slice height – check`; rep.top_only_flagged++;
        }
        // fix 23: a face that stops below the slice top, with a parallel wall just behind it that
        // is seen above that top along the same stretch, is an object in front of the wall
        // (bench, cabinet, desk front). Two faces of one wall are both full height, so they never
        // match; a wall behind furniture is the back face, seen above the front one, so it stays.
        rep.objects_below_wall_top = 0;
        const topBand = (f) => f.lastIndexOf(true);
        for (const sg of all) {
          if (gone.has(sg) || (sg.kind !== "fitted" && sg.kind !== "isolated")) continue;
          const fs = bandCounts(sg);
          if (fs.tot < 10) continue;
          const top = topBand(fs.filled);
          if (top < 0 || top >= NB - 1) continue;   // reaches the slice top
          const L = len(sg), d = dir(sg);
          // window sill: the wall face below a window continues at full height either side on the
          // same line; an object's front has no wall on its line
          const onWallLine = all.some((q) => q !== sg && q.kind === "fitted" && angDiff(dir(q), d) <= T.parallel_deg && (() => {
            const r = onLine(sg, q);
            if (r.off > T.stack_tol || !((r.t1 <= 0 && r.t1 > -T.run_reach) || (r.t0 >= L && r.t0 < L + T.run_reach))) return false;
            const qb = bandCounts(q); return qb.tot >= 10 && topBand(qb.filled) >= NB - 1; })());
          if (onWallLine) continue;
          const back = all.some((f) => {
            if (f === sg || gone.has(f) || f.kind !== "fitted" || angDiff(dir(f), d) > T.parallel_deg) return false;
            const r = onLine(f, sg);
            // any gap: two faces of one wall reach the same top, so they never match below
            if (r.off <= T.stack_tol || r.off > T.top_behind_max) return false;
            const t0 = Math.max(r.t0, 0), t1 = Math.min(r.t1, len(f));
            if (t1 - t0 < 0.5 * L) return false;
            // the stretch of f behind sg
            const df = dir(f), sub = { p0: [f.p0[0] + df[0] * t0, f.p0[1] + df[1] * t0], p1: [f.p0[0] + df[0] * t1, f.p0[1] + df[1] * t1] };
            const fb = bandCounts(sub);
            return fb.tot >= 10 && topBand(fb.filled) > top;
          });
          if (!back) continue;
          sg.kind = "object"; sg.note = "object in front of a wall (stops below the slice top, wall seen above it)";
          rep.objects_below_wall_top++;
          // its corner closures / proposals go too, unless they lie along a wall
          for (const o of all) {
            if (!(o.kind === "assumed" || o.kind === "proposed" || o.kind === "doorway")) continue;
            if (!(ptSeg(o.p0, sg) < T.connect_tol || ptSeg(o.p1, sg) < T.connect_tol)) continue;
            if (!all.some((q) => q.kind === "fitted" && angDiff(dir(q), dir(o)) <= T.parallel_deg && onLine(q, o).off <= T.stack_tol)) gone.add(o);
          }
        }
        dropWithConnectors(gone);
      }
    }

    // (13) lone free-standing faces: a real partial wall inside a room shows both faces. A piece
    // with free ends, not part of a longer wall run, with scan on both sides (so not the
    // outline) needs a partner face; with one, points filling the band between them mean we
    // see the top of a solid object (bench), not a wall.
    rep.lone_faces_flagged = 0; rep.object_tops_dropped = 0; rep.thin_pairs_dropped = 0;
    {
      const solid = (o) => o.kind === "fitted" || o.kind === "assumed" || o.kind === "isolated" || o.kind === "object";
      const faceLike = (o) => o.kind === "fitted" || o.kind === "isolated" || o.kind === "object";
      const endFree = (o, p) => !all.some((q) => q !== o && solid(q) && ptSeg(p, q) < T.connect_tol);
      const inRun = (o) => all.some((q) => q !== o && q.kind === "fitted" && angDiff(dir(q), dir(o)) <= T.parallel_deg && (() => {
        const r = onLine(o, q); return r.off <= T.stack_tol && ((r.t1 <= 0 && r.t1 > -T.run_reach) || (r.t0 >= len(o) && r.t0 < len(o) + T.run_reach)); })());
      const scanSide = (o, sgn) => {
        const d = dir(o), nrm = [-d[1] * sgn, d[0] * sgn], L = len(o);
        for (let t = 0; t <= L; t += Math.max(0.1, L / 10))
          for (let off = T.side_min; off <= T.side_max; off += cell)
            if (occ([o.p0[0] + d[0] * t + nrm[0] * off, o.p0[1] + d[1] * t + nrm[1] * off])) return true;
        return false;
      };
      const gone = new Set(), lone = [];
      for (const o of all) {
        if (gone.has(o) || !(o.kind === "fitted" || o.kind === "isolated")) continue;
        if (!endFree(o, o.p0) || !endFree(o, o.p1) || inRun(o)) continue;
        if (!scanSide(o, 1) || !scanSide(o, -1)) continue;
        let partner = null, best = Infinity;
        for (const q of all) {
          if (q === o || !faceLike(q) || angDiff(dir(q), dir(o)) > T.parallel_deg) continue;
          const r = onLine(o, q), ov = Math.min(r.t1, len(o)) - Math.max(r.t0, 0);
          if (r.off <= T.stack_tol || r.off > T.partner_max || ov < 0.5 * len(o)) continue;
          if (r.off < best) { best = r.off; partner = { q, r }; }
        }
        if (!partner) { lone.push(o); continue; }
        // band between the faces: share of cells holding points along the middle line
        const { q, r } = partner;
        // (15) faces closer than the thinnest real partition: an object (cabinet side, panel)
        if (r.off < T.thin_pair_max) { gone.add(o); gone.add(q); rep.thin_pairs_dropped++; continue; }
        if (r.off >= 0.08 && bandFill(o, q) >= T.fill_min) { gone.add(o); gone.add(q); rep.object_tops_dropped++; }
      }
      for (const o of lone) {
        o.kind = "isolated"; o.note = "single face, free-standing – check"; rep.lone_faces_flagged++;
        // it doesn't reach for walls: drop proposals leaving it (not ones along it)
        all = all.filter((p) => !((p.kind === "proposed" || p.kind === "doorway") && (ptSeg(p.p0, o) < T.connect_tol || ptSeg(p.p1, o) < T.connect_tol) &&
                                  !(angDiff(dir(p), dir(o)) <= T.parallel_deg && onLine(o, p).off <= T.stack_tol)));
      }
      dropWithConnectors(gone);
    }

    // (3) stacked lines: a weaker line alongside a stronger one (≤ stack tol) loses the overlap
    let nStack = 0;
    all.sort((a, b) => (RANK[a.kind] - RANK[b.kind]) || (len(b) - len(a)));
    const out = [];
    for (const b of all) {
      let pieces = [b];
      for (const a of out) {
        if (angDiff(dir(a), dir(b)) > T.parallel_deg) continue;
        const next = [];
        for (const pc of pieces) {
          const r = onLine(a, pc);
          const La = len(a);
          if (r.off > T.stack_tol || r.t1 <= 0 || r.t0 >= La) { next.push(pc); continue; }
          // trim pc to the parts outside [0, La] along a
          const d = dir(pc), s0 = onLine(a, { p0: pc.p0, p1: pc.p0 }).t0;
          const sgn = (d[0] * dir(a)[0] + d[1] * dir(a)[1]) >= 0 ? 1 : -1;
          const tAt = (ta) => (ta - s0) * sgn;      // a-coordinate → distance along pc from pc.p0
          const Lp = len(pc);
          const cut0 = Math.max(0, Math.min(Lp, tAt(sgn > 0 ? 0 : La))), cut1 = Math.max(0, Math.min(Lp, tAt(sgn > 0 ? La : 0)));
          const lo = Math.min(cut0, cut1), hi = Math.max(cut0, cut1);
          nStack++;
          if (lo > T.min_piece) next.push(Object.assign({}, pc, { p0: pc.p0.slice(), p1: at(pc, lo) }));
          if (Lp - hi > T.min_piece) next.push(Object.assign({}, pc, { p0: at(pc, hi), p1: pc.p1.slice() }));
        }
        pieces = next;
        if (!pieces.length) break;
      }
      out.push(...pieces);
    }
    all = out;
    rep.stacked_trimmed = nStack;

    // (5) proposals: tiny ones become assumed; (4) ones crossing open floor are dropped
    let nTiny = 0, nOpen = 0;
    all = all.filter((sg) => {
      if (sg.kind !== "proposed") return true;
      const L = len(sg);
      if (L < T.absorb_len) { sg.kind = "assumed"; sg.note = (sg.note || "") + " (tiny, assumed)"; nTiny++; return true; }
      const alongWall = all.some((o) => o !== sg && (o.kind === "fitted") && angDiff(dir(o), dir(sg)) <= T.parallel_deg && onLine(o, sg).off <= T.stack_tol);
      if (!alongWall && L > T.open_floor_min && support(sg) < T.open_floor_support) { nOpen++; return false; }
      return true;
    });
    rep.proposals_tiny_to_assumed = nTiny;
    rep.proposals_open_floor_dropped = nOpen;

    // (10) small projections (frames, sills): a short fitted piece ≤ proj depth proud of a
    // parallel wall line that continues past it → flatten into the wall line
    let nProj = 0;
    const isWall = (o) => o.kind === "fitted" || o.kind === "assumed";
    for (const s of all.filter((x) => x.kind === "fitted" && len(x) <= T.proj_width)) {
      const host = all.find((o) => o !== s && o.kind === "fitted" && len(o) > len(s) && angDiff(dir(o), dir(s)) <= T.parallel_deg &&
                                   (() => { const r = onLine(o, s); return r.off > T.stack_tol && r.off <= T.proj_depth &&
                                            r.t1 >= -T.assume_gap && r.t0 <= len(o) + T.assume_gap; })());
      if (!host) continue;
      // returns joining the bump to the wall: short, roughly perpendicular, touching s
      const rets = all.filter((o) => o !== s && isWall(o) && len(o) <= T.proj_depth + T.stack_tol && angDiff(dir(o), dir(s)) > 45 &&
                                     (ptSeg(o.p0, s) < T.connect_tol || ptSeg(o.p1, s) < T.connect_tol));
      const r = onLine(host, s);
      s.flatten = true; rets.forEach((o) => { o.flatten = true; });
      // carry the host line across the bump (assumed where it had no scan)
      all.push({ p0: at(host, Math.max(r.t0, -T.assume_gap)), p1: at(host, Math.min(r.t1, len(host) + T.assume_gap)),
                 kind: "assumed", family: host.family, wall: -1, note: "wall behind small projection (frame/sill)", group: -1 });
      nProj++;
    }
    all = all.filter((o) => !o.flatten);
    rep.small_projections_flattened = nProj;

    // (9) one line per wall run: merge collinear, touching fitted/assumed pieces; tiny assumed
    // stubs are absorbed into the fitted line
    let nMerged = 0, changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < all.length && !changed; i++) {
        const a = all[i];
        if (!isWall(a)) continue;
        for (let j = 0; j < all.length; j++) {
          const b = all[j];
          if (i === j || !isWall(b) || angDiff(dir(a), dir(b)) > T.parallel_deg) continue;
          const r = onLine(a, b);
          if (r.off > T.stack_tol || r.t0 > len(a) + T.connect_tol || r.t1 < -T.connect_tol) continue;
          const sameKind = a.kind === b.kind;
          const absorb = (a.kind === "fitted" && b.kind === "assumed" && len(b) < T.absorb_len) ||
                         (b.kind === "fitted" && a.kind === "assumed" && len(a) < T.absorb_len);
          if (!sameKind && !absorb) continue;
          const keep = a.kind === "fitted" || !absorb ? a : b;
          const lo = Math.min(0, r.t0), hi = Math.max(len(a), r.t1);
          const merged = Object.assign({}, keep, { p0: at(a, lo), p1: at(a, hi), kind: absorb ? "fitted" : a.kind });
          all.splice(Math.max(i, j), 1); all.splice(Math.min(i, j), 1); all.push(merged);
          nMerged++; changed = true; break;
        }
      }
    }
    rep.pieces_merged = nMerged;

    // (6) off-angle strays: building directions = angles carrying ≥ dir_min_len of fitted line
    const bins = new Map();
    for (const o of all) if (o.kind === "fitted") {
      const d = dir(o); let a = Math.atan2(d[1], d[0]) * 180 / Math.PI; a = ((a % 90) + 90) % 90;
      const k = Math.round(a * 2) / 2; bins.set(k, (bins.get(k) || 0) + len(o));
    }
    const dirs = [...bins.entries()].filter(([, L]) => L >= T.dir_min_len).map(([k]) => k);
    const offBy = (o) => { const d = dir(o); let a = Math.atan2(d[1], d[0]) * 180 / Math.PI; a = ((a % 90) + 90) % 90;
      return Math.min(...dirs.map((k) => { const x = Math.abs(a - k) % 90; return Math.min(x, 90 - x); })); };
    let nOff = 0;
    if (dirs.length) for (const o of all) if (o.kind === "fitted" && len(o) < T.dir_min_len && offBy(o) > T.off_angle_deg) {
      o.kind = "isolated"; o.note = "off-angle piece – check"; nOff++;
    }
    rep.off_angle_flagged = nOff;
    // proposals must also follow a building direction
    const nPropBefore = all.length;
    if (dirs.length) all = all.filter((o) => !(o.kind === "proposed" && offBy(o) > T.off_angle_deg));
    rep.off_angle_proposals_dropped = nPropBefore - all.length;

    let crosses = null;
    // (14) check pieces are uncertain: no proposed lines leave them, not even extensions or
    // gaps along them. And a proposed line never crosses a wall line.
    {
      const checks = all.filter((o) => o.kind === "isolated");
      const n0 = all.length;
      all = all.filter((p) => !((p.kind === "proposed" || p.kind === "doorway") && checks.some((o) =>
        ptSeg(p.p0, o) < T.connect_tol || ptSeg(p.p1, o) < T.connect_tol)));
      rep.proposals_off_check_dropped = n0 - all.length;
      crosses = (p, w) => {
        const d = sub(p.p1, p.p0), e = sub(w.p1, w.p0), den = d[0] * e[1] - d[1] * e[0];
        if (Math.abs(den) < 1e-9) return false;
        const f = sub(w.p0, p.p0), t = (f[0] * e[1] - f[1] * e[0]) / den, u = (f[0] * d[1] - f[1] * d[0]) / den;
        const Lp = len(p), Lw = len(w), m = T.connect_tol;
        return t * Lp > m && t * Lp < Lp - m && u * Lw > 0.005 && u * Lw < Lw - 0.005;
      };
      const n1 = all.length;
      const wallsNow = all.filter((o) => o.kind === "fitted" || o.kind === "assumed");
      all = all.filter((p) => !(p.kind === "proposed" && wallsNow.some((w) => crosses(p, w))));
      rep.proposals_crossing_walls_dropped = n1 - all.length;
    }

    // (16) an opening: both faces of a wall have a gap at the same place → doorway gap there,
    // not proposed lines closing it
    {
      let nOpen = 0;
      const gaps = all.filter((o) => o.kind === "proposed");
      const done = new Set();
      const pieceAlong = (o, a, b, kind, note) => (b - a > T.min_piece ? Object.assign({}, o, { p0: at(o, a), p1: at(o, b), kind, note }) : null);
      for (const p of gaps) for (const q of gaps) {
        if (p === q || done.has(p) || done.has(q) || angDiff(dir(p), dir(q)) > T.parallel_deg) continue;
        const r = onLine(p, q);
        if (r.off <= T.stack_tol || r.off > T.partner_max) continue;
        const a = Math.max(0, r.t0), b = Math.min(len(p), r.t1);
        if (b - a < T.opening_min || b - a > T.opening_max) continue;
        // both must sit on wall lines (gaps in faces, not loose proposals)
        const onWall = (g) => all.some((w) => w.kind === "fitted" && angDiff(dir(w), dir(g)) <= T.parallel_deg && onLine(w, g).off <= T.stack_tol);
        if (!onWall(p) || !onWall(q)) continue;
        for (const [g, ga, gb] of [[p, a, b], [q, ...(() => { const rq = onLine(q, p); return [Math.max(0, rq.t0), Math.min(len(q), rq.t1)]; })()]]) {
          const parts = [pieceAlong(g, 0, ga, "proposed", g.note), pieceAlong(g, ga, gb, "doorway", "opening: gap in both faces"), pieceAlong(g, gb, len(g), "proposed", g.note)].filter(Boolean);
          all = all.filter((o) => o !== g).concat(parts);
          done.add(g);
        }
        nOpen++;
      }
      rep.openings_both_faces = nOpen;
    }

    // (8) corners at any angle: close free ends of non-parallel lines at their intersection
    const lineLike = (o) => isWall(o) || o.kind === "proposed" || o.kind === "doorway";
    const isFree = (o, end) => { const p = o[end];
      return !all.some((q) => q !== o && lineLike(q) && ptSeg(p, q) < T.connect_tol); };
    let nCorner = 0, nCornerProp = 0;
    const walls = all.filter((o) => o.kind === "fitted");
    const freeEnds = [];
    for (const o of walls) for (const e of ["p0", "p1"]) if (isFree(o, e)) freeEnds.push([o, e]);
    const used = new Set();
    for (let i = 0; i < freeEnds.length; i++) {
      const [a, ea] = freeEnds[i];
      if (used.has(i)) continue;
      let best = null;
      for (let j = 0; j < freeEnds.length; j++) {
        if (i === j || used.has(j)) continue;
        const [b, eb] = freeEnds[j];
        if (b === a || angDiff(dir(a), dir(b)) < T.corner_min_deg) continue;
        const da = dir(a), db = dir(b), den = da[0] * db[1] - da[1] * db[0];
        if (Math.abs(den) < 1e-9) continue;
        const w = sub(b.p0, a.p0), t = (w[0] * db[1] - w[1] * db[0]) / den;
        const X = [a.p0[0] + t * da[0], a.p0[1] + t * da[1]];
        // the corner must lie beyond (or just inside) each free end
        const ext = (o, e) => { const d = dir(o), s = e === "p1" ? 1 : -1, p = o[e];
          return s * ((X[0] - p[0]) * d[0] + (X[1] - p[1]) * d[1]); };
        const e1 = ext(a, ea), e2 = ext(b, eb);
        if (e1 < -T.connect_tol || e2 < -T.connect_tol) continue;
        const reach = Math.max(e1, e2);
        const lim = Math.min(T.propose_corner_max, Math.max(T.propose_corner, T.propose_corner_frac * Math.max(len(a), len(b))));
        if (reach > lim) continue;
        if (!best || reach < best.reach) best = { j, X, reach, b, eb };
      }
      if (!best) continue;
      used.add(i); used.add(best.j);
      const kind = best.reach <= T.assume_corner ? "assumed" : "proposed";
      for (const [o, e] of [[a, ea], [best.b, best.eb]]) {
        if (Math.hypot(best.X[0] - o[e][0], best.X[1] - o[e][1]) < 1e-3) continue;
        all.push({ p0: o[e].slice(), p1: best.X.slice(), kind, family: o.family, wall: -1,
                   note: `corner closure ${best.reach.toFixed(2)} m (any angle)`, group: -1 });
      }
      if (kind === "assumed") nCorner++; else nCornerProp++;
    }
    rep.any_angle_corners_assumed = nCorner;
    rep.any_angle_corners_proposed = nCornerProp;

    // (7) floor plan, not loose linework: drop small connected groups that touch nothing else
    const graphLike = all.filter((o) => lineLike(o) || o.kind === "isolated");
    const parent = graphLike.map((_, k) => k);
    const find = (k) => (parent[k] === k ? k : (parent[k] = find(parent[k])));
    for (let i = 0; i < graphLike.length; i++) for (let j = i + 1; j < graphLike.length; j++) {
      const a = graphLike[i], b = graphLike[j];
      if (ptSeg(a.p0, b) < T.connect_tol || ptSeg(a.p1, b) < T.connect_tol || ptSeg(b.p0, a) < T.connect_tol || ptSeg(b.p1, a) < T.connect_tol)
        parent[find(i)] = find(j);
    }
    const compLen = new Map();
    graphLike.forEach((o, k) => { const r = find(k); compLen.set(r, (compLen.get(r) || 0) + (o.kind === "proposed" || o.kind === "doorway" ? 0 : len(o))); });
    const drop = new Set();
    graphLike.forEach((o, k) => { if (compLen.get(find(k)) < T.loose_min_len) drop.add(o); });
    rep.loose_pieces_dropped = drop.size;
    all = all.filter((o) => !drop.has(o));

    // classes vote on the label (user, 2026-12-17). Only when the cloud uses Connect's codes
    // (some points 200–211). TBC's 202 "wall" covers any vertical surface (cupboard fronts too),
    // so classes never make a line a wall; a face whose points are mostly NOT wall/column/door
    // (unclassified 0/1, floor, ceiling, temporary, …) becomes Assumed Unwanted, so a wall the
    // classifier missed still shows for review instead of vanishing.
    rep.class_mode = "none"; rep.faces_voted_unwanted = 0;
    if (ctx.cls) {
      const xy = ctx.xy, cls = ctx.cls, n = cls.length;
      let connect = 0, other = 0;
      for (let i = 0; i < n; i++) { const c = cls[i]; if (c >= 200 && c <= 211) connect++; else if (c > 1) other++; }
      rep.class_mode = connect > 0 ? "connect" : other > 0 ? "unknown codes – ignored" : "none";
      if (connect > 0) {
        const WALLISH = new Set([202, 204, 206]);          // wall, columns, doors
        const gc = 0.05;
        let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity;
        for (let i = 0; i < n; i++) { const x = xy[2 * i], y = xy[2 * i + 1]; if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y; }
        const nx = Math.floor((mxx - mnx) / gc) + 1, ny = Math.floor((mxy - mny) / gc) + 1;
        const start = new Int32Array(nx * ny + 1), cellOf = new Int32Array(n);
        for (let i = 0; i < n; i++) { const c = Math.floor((xy[2 * i] - mnx) / gc) * ny + Math.floor((xy[2 * i + 1] - mny) / gc); cellOf[i] = c; start[c + 1]++; }
        for (let c = 0; c < nx * ny; c++) start[c + 1] += start[c];
        const fill = start.slice(0, nx * ny), idx = new Int32Array(n);
        for (let i = 0; i < n; i++) idx[fill[cellOf[i]]++] = i;
        const wallShare = (sg) => {
          const d = dir(sg), L = len(sg);
          const x0 = Math.max(0, Math.floor((Math.min(sg.p0[0], sg.p1[0]) - T.face_tol - mnx) / gc)), x1 = Math.min(nx - 1, Math.floor((Math.max(sg.p0[0], sg.p1[0]) + T.face_tol - mnx) / gc));
          const y0 = Math.max(0, Math.floor((Math.min(sg.p0[1], sg.p1[1]) - T.face_tol - mny) / gc)), y1 = Math.min(ny - 1, Math.floor((Math.max(sg.p0[1], sg.p1[1]) + T.face_tol - mny) / gc));
          let w = 0, tot = 0;
          for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
            const c = cx * ny + cy;
            for (let k = start[c]; k < start[c + 1]; k++) {
              const i = idx[k], px = xy[2 * i] - sg.p0[0], py = xy[2 * i + 1] - sg.p0[1];
              const t = px * d[0] + py * d[1];
              if (t < 0 || t > L || Math.abs(-px * d[1] + py * d[0]) > T.face_tol) continue;
              tot++; if (WALLISH.has(cls[i])) w++;
            }
          }
          return tot >= 10 ? w / tot : 1;                 // too few points: no vote
        };
        const gone = new Set();
        for (const o of all) {
          if (o.kind !== "fitted" && o.kind !== "isolated") continue;
          const share = wallShare(o);
          if (share >= T.class_wall_min) continue;
          // a face that carries on a line (any collinear piece within run_reach: wall, gap fill,
          // proposal, check) may be a wall the classifier missed: never delete it, only mark it red
          const onRun = all.some((q) => q !== o && q.kind !== "doorway" && angDiff(dir(q), dir(o)) <= T.parallel_deg && (() => {
            const r = onLine(o, q); return r.off <= T.stack_tol && ((r.t1 <= 0 && r.t1 > -T.run_reach) || (r.t0 >= len(o) && r.t0 < len(o) + T.run_reach)); })());
          if (share < T.class_drop_max && !onRun) {     // split vote (test): almost no wall points → delete
            gone.add(o); rep.faces_voted_dropped = (rep.faces_voted_dropped || 0) + 1;
            for (const q of all) if ((q.kind === "assumed" || q.kind === "proposed" || q.kind === "doorway") && (ptSeg(q.p0, o) < T.connect_tol || ptSeg(q.p1, o) < T.connect_tol) &&
              !all.some((f) => f !== o && f.kind === "fitted" && angDiff(dir(f), dir(q)) <= T.parallel_deg && onLine(f, q).off <= T.stack_tol)) gone.add(q);
            continue;
          }
          o.kind = "object"; o.note = `mostly not classed as wall (${Math.round(share * 100)} % wall points) – check`;
          rep.faces_voted_unwanted++;
          for (const q of all) {
            if (!(q.kind === "assumed" || q.kind === "proposed" || q.kind === "doorway")) continue;
            if (!(ptSeg(q.p0, o) < T.connect_tol || ptSeg(q.p1, o) < T.connect_tol)) continue;
            if (!all.some((f) => f.kind === "fitted" && angDiff(dir(f), dir(q)) <= T.parallel_deg && onLine(f, q).off <= T.stack_tol)) gone.add(q);
          }
        }
        all = all.filter((o) => !gone.has(o));
      }
    }

    // final: a proposed line never crosses a wall line (again, after corner closure and merging)
    {
      const n1 = all.length;
      const wallsNow = all.filter((o) => o.kind === "fitted" || o.kind === "assumed");
      all = all.filter((p) => !(p.kind === "proposed" && wallsNow.some((w) => crosses(p, w))));
      rep.proposals_crossing_walls_dropped += n1 - all.length;
    }
    // final: drop crumbs
    all = all.filter((o) => len(o) >= T.min_piece || o.kind === "assumed");
    return { segs: all.filter((o) => RANK[o.kind] !== 4), proposals: all.filter((o) => RANK[o.kind] === 4), report: rep };
  }

  // ------------------------------------------------------------ main
  function extractFloorplan(xy, userParams, zs, cls) {
    const prm = Object.assign({}, DEFAULTS, userParams || {});
    const report = {};
    const D = voxelDownsample(xy, prm.voxel);
    const nD = D.length / 2;
    let { ang, lin } = localDirections(D, prm.pca_radius);
    const coarse = localDirections(D, prm.pca_radius_coarse);
    for (let i = 0; i < nD; i++) {
      if (coarse.lin[i] > lin[i] || Number.isNaN(ang[i])) { ang[i] = coarse.ang[i]; lin[i] = coarse.lin[i]; }
    }
    const theta = dominantDirection(ang, lin, prm.linearity_min);
    report.main_direction_deg = +(theta * 180 / Math.PI).toFixed(3);
    const c = Math.cos(theta), s = Math.sin(theta);
    const toLocal = (x, y) => [c * x + s * y, -s * x + c * y];
    const toWorldXY = (lx, ly) => [lx * c - ly * s, lx * s + ly * c];
    const toWorld = (t, o, fam) => (fam === "H" ? toWorldXY(t, o) : toWorldXY(o, t));

    // local frame for downsampled points
    const A = new Float64Array(nD * 2);
    for (let i = 0; i < nD; i++) { const l = toLocal(D[2 * i], D[2 * i + 1]); A[2 * i] = l[0]; A[2 * i + 1] = l[1]; }
    const tol = prm.family_tol_deg * Math.PI / 180;
    const famH = new Uint8Array(nD), famV = new Uint8Array(nD);
    for (let i = 0; i < nD; i++) {
      if (Number.isNaN(ang[i]) || !(lin[i] >= prm.linearity_min_grid)) continue;
      const a = ang[i] - theta;
      let m = (a + Math.PI / 2) % Math.PI; if (m < 0) m += Math.PI;
      const fold = Math.abs(m - Math.PI / 2);
      if (fold < tol) famH[i] = 1;
      if (fold > Math.PI / 2 - tol) famV[i] = 1;
    }

    // raw points in local frame (for density / room-side tests)
    const nP = xy.length / 2;
    const AFx = new Float64Array(nP), AFy = new Float64Array(nP);
    for (let i = 0; i < nP; i++) { const l = toLocal(xy[2 * i], xy[2 * i + 1]); AFx[i] = l[0]; AFy[i] = l[1]; }
    const AFal = (fam) => (fam === "H" ? AFx : AFy);
    const AFpe = (fam) => (fam === "H" ? AFy : AFx);

    // ---- walls
    let walls = [];
    for (const [fam, mask, along, perp] of [["H", famH, 0, 1], ["V", famV, 1, 0]]) {
      const F = [];
      for (let i = 0; i < nD; i++) if (mask[i]) F.push([A[2 * i + along], A[2 * i + perp]]);   // [t, o]
      if (!F.length) continue;
      let omin = Infinity, omax = -Infinity;
      for (const f of F) { if (f[1] < omin) omin = f[1]; if (f[1] > omax) omax = f[1]; }
      const start = omin - prm.offset_bin, stop = omax + 2 * prm.offset_bin;
      const nEdges = Math.ceil((stop - start) / prm.offset_bin);
      const nb = nEdges - 1;
      const h = new Float64Array(nb);
      for (const f of F) {
        let k = Math.floor((f[1] - start) / prm.offset_bin);
        if (k >= nb) k = nb - 1;
        if (k >= 0) h[k]++;
      }
      const hs = new Float64Array(nb);
      for (let k = 0; k < nb; k++) hs[k] = ((k > 0 ? h[k - 1] : 0) + h[k] + (k < nb - 1 ? h[k + 1] : 0)) / 3;
      const peaks = findPeaks(hs, prm.peak_min_pts / 5, Math.floor(0.03 / prm.offset_bin + 1e-9));
      for (const pk of peaks) {
        const centre = start + (pk + 0.5) * prm.offset_bin;
        const L = F.filter((f) => Math.abs(f[1] - centre) <= prm.offset_band);
        if (L.length < prm.peak_min_pts) continue;
        L.sort((a, b) => a[0] - b[0]);
        const t = L.map((f) => f[0]), o = L.map((f) => f[1]);
        const cuts = [];
        if (t.length > 1) {
          const dt = [];
          for (let k = 1; k < t.length; k++) dt.push(t[k] - t[k - 1]);
          const w = 15, half = w >> 1;
          const pad = [];
          for (let k = 0; k < half; k++) pad.push(dt[0]);
          pad.push(...dt);
          for (let k = 0; k < half; k++) pad.push(dt[dt.length - 1]);
          for (let k = 0; k < dt.length; k++) {
            const local = median(pad.slice(k, k + w));
            const th = Math.min(prm.piece_break_max, Math.max(prm.piece_break, prm.gap_spacing_factor * local));
            if (dt[k] > th) cuts.push(k);
          }
        }
        const pieces = [];
        const starts = [0, ...cuts.map((k) => k + 1)], ends = [...cuts.map((k) => k + 1), t.length];
        for (let k = 0; k < starts.length; k++) if (ends[k] - starts[k] >= prm.piece_min_pts) pieces.push([starts[k], ends[k]]);
        const groups = [];
        let cur = [];
        for (const pc of pieces) {
          if (cur.length) {
            const prev = cur[cur.length - 1];
            const gap = t[pc[0]] - t[prev[1] - 1];
            const tpEnd = t[prev[1] - 1], tnStart = t[pc[0]];
            const op = [], on = [];
            for (let k = prev[0]; k < prev[1]; k++) if (t[k] >= tpEnd - 0.5) op.push(o[k]);
            for (let k = pc[0]; k < pc[1]; k++) if (t[k] <= tnStart + 0.5) on.push(o[k]);
            const step = Math.abs(median(on) - median(op));
            if (gap > prm.propose_gap || step > prm.step_tol) { groups.push(cur); cur = []; }
          }
          cur.push(pc);
        }
        if (cur.length) groups.push(cur);
        for (const g of groups) {
          const tt = [], oo = [];
          for (const [a, b] of g) for (let k = a; k < b; k++) { tt.push(t[k]); oo.push(o[k]); }
          // straight fit
          const n = tt.length;
          let mt = 0, mo = 0;
          for (let k = 0; k < n; k++) { mt += tt[k]; mo += oo[k]; }
          mt /= n; mo /= n;
          let stt = 0, sto = 0;
          for (let k = 0; k < n; k++) { stt += (tt[k] - mt) ** 2; sto += (tt[k] - mt) * (oo[k] - mo); }
          let bslope = stt > 0 ? sto / stt : 0, aint = mo - bslope * mt;
          const offDeg = Math.abs(Math.atan(bslope) * 180 / Math.PI);
          if (prm.angles === "ortho" || (prm.angles === "best" && offDeg <= prm.snap_deg)) { bslope = 0; aint = median(oo); }
          let t0 = Infinity, t1 = -Infinity;
          for (const v of tt) { if (v < t0) t0 = v; if (v > t1) t1 = v; }
          const gt = [t0, t1], go = [aint + bslope * t0, aint + bslope * t1];
          const dev = tt.map((v, k) => Math.abs(oo[k] - interp(v, gt, go)));
          walls.push({ family: fam, pieces: g.map(([a, b]) => [t[a], t[b - 1], b - a]), geom_t: gt, geom_o: go,
                       n_pts: n, dev95_mm: percentile(dev, 95) * 1000, angle_off_grid_deg: offDeg,
                       seg_ids: [], hidden: [], ends: {}, in_front: false });
        }
      }
    }
    const medO = (w) => median(w.geom_o);
    const wallPts = (w, ts) => ts.map((tv) => toWorld(tv, interp(tv, w.geom_t, w.geom_o), w.family));

    // ---- clean-up: short walls that touch nothing
    const covered = (w) => w.pieces.reduce((s_, p) => s_ + (p[1] - p[0]), 0);
    const short = walls.filter((w) => covered(w) < prm.min_wall);
    const long_ = walls.filter((w) => covered(w) >= prm.min_wall);
    const longLines = long_.map((w) => wallPts(w, w.geom_t));
    const keptShort = short.filter((w) => {
      const ep = wallPts(w, [w.geom_t[0], w.geom_t[w.geom_t.length - 1]]);
      return ep.some((p) => longLines.some((poly) => {
        for (let k = 0; k < poly.length - 1; k++) if (pointSegDistance(p, poly[k], poly[k + 1]) <= prm.connect_tol) return true;
        return false;
      }));
    });
    report.short_pieces_dropped = short.length - keptShort.length;
    walls = long_.concat(keptShort);

    // ---- room side and raw counts
    const gT0 = (w) => w.geom_t[0], gT1 = (w) => w.geom_t[w.geom_t.length - 1];
    function openSide(w, exclude) {
      const al = AFal(w.family), pe = AFpe(w.family);
      const o = medO(w), a = gT0(w), b = gT1(w);
      let plus = 0, minus = 0, fplus = 0, fminus = 0;
      for (let i = 0; i < nP; i++) {
        const tv = al[i];
        if (tv < a || tv > b) continue;
        if (exclude && tv >= exclude[0] && tv <= exclude[1]) continue;
        const d = pe[i] - o;
        if (d > 0.03 && d < 0.25) plus++;
        else if (d < -0.03 && d > -0.25) minus++;
        if (d > 0.3) fplus++;
        else if (d < -0.3) fminus++;
      }
      let near = 0;
      if (Math.max(plus, minus) >= 20 && Math.max(plus, minus) >= 2 * Math.max(Math.min(plus, minus), 1)) near = plus < minus ? 1 : -1;
      if (fplus < 0.1 * fminus && fminus > 50) return -1;
      if (fminus < 0.1 * fplus && fplus > 50) return 1;
      return near;
    }
    function rawCount(w, ta, tb) {
      const al = AFal(w.family), pe = AFpe(w.family);
      const o = medO(w);
      let n = 0;
      for (let i = 0; i < nP; i++) if (al[i] >= ta && al[i] <= tb && Math.abs(pe[i] - o) <= 0.012) n++;
      return n;
    }

    // ---- wall-hung objects
    const objects = [];
    // face lines as scanned, before any object removal (family, offset, pieces)
    const faceSnapshot = walls.map((w) => [w.family, medO(w), w.pieces.slice()]);
    const lineSupport = (family, o, t0, t1, tolO) => {
      let tot = 0;
      for (const [fam, of, pcs] of faceSnapshot) {
        if (fam !== family || Math.abs(of - o) > tolO) continue;
        for (const [a_, b_] of pcs) tot += Math.max(0, Math.min(b_, t1) - Math.max(a_, t0));
      }
      return tot;
    };
    let changed = true;
    while (changed) {
      changed = false;
      outer:
      for (let i = 0; i < walls.length; i++) {
        const b = walls[i];
        for (let j = 0; j < walls.length; j++) {
          const f = walls[j];
          if (i === j || f.family !== b.family) continue;
          const Lb = gT1(b) - gT0(b), Lf = gT1(f) - gT0(f);
          if (Lf > Lb + 1e-6) continue;
          const ov = Math.min(gT1(b), gT1(f)) - Math.max(gT0(b), gT0(f));
          if (ov < -prm.assume_gap) continue;
          const ob = interp((gT0(f) + gT1(f)) / 2, b.geom_t, b.geom_o);
          const d = medO(f) - ob;
          if (!(prm.object_min_off < Math.abs(d) && Math.abs(d) <= prm.front_max)) continue;
          let room = openSide(b, [gT0(f), gT1(f)]);
          if (room === 0) room = d > 0 ? 1 : -1;
          const fs = openSide(f);
          if (d * room <= 0 || !(fs === room || fs === 0)) continue;
          const pcs = f.pieces.slice().sort((p, q) => p[0] - q[0]);
          let keepObj, rest;
          if (ov > 0) {
            let bad = false;
            for (let k = 0; k < pcs.length - 1; k++) if (pcs[k + 1][0] - pcs[k][1] > prm.assume_gap) bad = true;
            if (bad) continue;
            keepObj = pcs; rest = [];
          } else if (gT0(f) >= gT1(b) - prm.assume_gap) {
            let k = 0;
            while (k + 1 < pcs.length && pcs[k + 1][0] - pcs[k][1] <= prm.assume_gap) k++;
            keepObj = pcs.slice(0, k + 1); rest = pcs.slice(k + 1);
          } else {
            let k = pcs.length - 1;
            while (k > 0 && pcs[k][0] - pcs[k - 1][1] <= prm.assume_gap) k--;
            keepObj = pcs.slice(k); rest = pcs.slice(0, k);
          }
          const t0 = keepObj[0][0], t1 = keepObj[keepObj.length - 1][1];
          if (t1 - t0 > prm.object_max_len) continue;
          // context: the better-scanned face line along the shared stretch is the wall
          {
            const w0 = Math.min(Math.min(...b.pieces.map((q) => q[0])), t0) - prm.assume_gap;
            const w1 = Math.max(Math.max(...b.pieces.map((q) => q[1])), t1) + prm.assume_gap;
            if (lineSupport(f.family, medO(f), w0, w1, prm.object_min_off) >=
                lineSupport(b.family, medO(b), w0, w1, prm.object_min_off)) continue;
          }
          const of_ = medO(f);
          if (walls.some((u) => u.family !== f.family && Math.min(Math.abs(medO(u) - t0), Math.abs(medO(u) - t1)) < 0.10
                                && gT0(u) - 0.3 <= of_ && of_ <= gT1(u) + 0.3)) continue;
          const obj = { family: f.family, pieces: keepObj, geom_t: [t0, t1],
                        geom_o: [interp(t0, f.geom_t, f.geom_o), interp(t1, f.geom_t, f.geom_o)] };
          b.hidden.push([t0, t1]);
          if (t0 < gT0(b) || t1 > gT1(b)) {
            const o0 = interp(gT0(b), b.geom_t, b.geom_o), o1 = interp(gT1(b), b.geom_t, b.geom_o);
            b.geom_t = [Math.min(t0, gT0(b)), Math.max(t1, gT1(b))];
            b.geom_o = [o0, o1];
          }
          objects.push([obj, Math.abs(d)]);
          if (rest.length) {
            const r0 = rest[0][0], r1 = rest[rest.length - 1][1];
            walls[j] = Object.assign({}, f, { pieces: rest, geom_t: [r0, r1],
              geom_o: [interp(r0, f.geom_t, f.geom_o), interp(r1, f.geom_t, f.geom_o)],
              n_pts: rest.reduce((s_, p) => s_ + p[2], 0), seg_ids: [], hidden: [], ends: {} });
          } else {
            walls.splice(j, 1);
          }
          changed = true;
          break outer;
        }
      }
    }
    report.wall_hung_objects = objects.length;

    // ---- duplicate faces
    const drop = new Set();
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      for (let j = 0; j < walls.length; j++) {
        const v = walls[j];
        if (i === j || drop.has(j) || v.family !== w.family) continue;
        if (Math.abs(medO(w) - medO(v)) > prm.dup_tol) continue;
        const ov = Math.min(gT1(w), gT1(v)) - Math.max(gT0(w), gT0(v));
        if (ov < prm.dup_overlap * (gT1(w) - gT0(w))) continue;
        const ta = Math.max(gT0(w), gT0(v)), tb = Math.min(gT1(w), gT1(v));
        if (rawCount(v, ta, tb) > 3 * rawCount(w, ta, tb)) { drop.add(i); break; }
      }
    }
    report.duplicate_faces_dropped = drop.size;
    walls = walls.filter((_, i) => !drop.has(i));

    // ---- layout
    const segs = [], proposals = [];
    let gid = 0;
    function addAlong(w, wi, t0, t1, kind, note) {
      const ts = [t0, ...w.geom_t.filter((x) => t0 < x && x < t1), t1];
      const pts = wallPts(w, ts);
      const ids = [];
      for (let k = 0; k < ts.length - 1; k++) {
        const sg = { p0: pts[k].slice(), p1: pts[k + 1].slice(), kind, wall: wi, family: w.family, note: note || "", group: -1 };
        if (kind === "proposed" || kind === "doorway") { sg.group = gid; proposals.push(sg); }
        else { segs.push(sg); ids.push(segs.length - 1); }
      }
      if (kind === "proposed" || kind === "doorway") gid++;
      return ids;
    }
    let nAssumedGaps = 0;
    walls.forEach((w, wi) => {
      let first = null, last = null;
      let wp;
      if (w.hidden.length) {
        const iv = w.pieces.map((p) => [p[0], p[1], "fitted"]);
        for (const [a, b] of w.hidden) {
          let cuts = [[a, b]];
          for (const [pa, pb] of w.pieces) {
            const nxt = [];
            for (const [ca, cb] of cuts) {
              if (pb <= ca || pa >= cb) nxt.push([ca, cb]);
              else { if (pa > ca) nxt.push([ca, pa]); if (pb < cb) nxt.push([pb, cb]); }
            }
            cuts = nxt;
          }
          for (const [ca, cb] of cuts) if (cb - ca > 0.01) iv.push([ca, cb, "hidden"]);
        }
        iv.sort((p, q) => (p[0] - q[0]) || (p[1] - q[1]));
        wp = iv;
      } else {
        wp = w.pieces.map((p) => [p[0], p[1], "fitted"]);
      }
      for (let k = 0; k < wp.length; k++) {
        const [a, b, src] = wp[k];
        if (src === "hidden") {
          const ids = addAlong(w, wi, a, b, "assumed", "wall behind wall-hung object");
          w.seg_ids.push(...ids);
          if (first === null) first = ids[0];
          last = ids[ids.length - 1];
          if (k + 1 < wp.length) {
            const nxt = wp[k + 1][0];
            if (nxt - b > 0.01) {
              const gap = nxt - b;
              if (gap <= prm.assume_gap) w.seg_ids.push(...addAlong(w, wi, b, nxt, "assumed", `gap ${gap.toFixed(2)} m filled`));
              else addAlong(w, wi, b, nxt, "proposed", `gap ${gap.toFixed(2)} m`);
            }
          }
          continue;
        }
        const ids = addAlong(w, wi, a, b, "fitted");
        if (first === null) first = ids[0];
        last = ids[ids.length - 1];
        w.seg_ids.push(...ids);
        if (k + 1 < wp.length) {
          const nxt = wp[k + 1][0];
          const gap = nxt - b;
          if (gap <= 0.01) continue;
          if (gap <= prm.assume_gap) { w.seg_ids.push(...addAlong(w, wi, b, nxt, "assumed", `gap ${gap.toFixed(2)} m filled`)); nAssumedGaps++; }
          else if (prm.door_gap[0] <= gap && gap <= prm.door_gap[1]) addAlong(w, wi, b, nxt, "doorway", `gap ${gap.toFixed(2)} m (doorway size – left open)`);
          else addAlong(w, wi, b, nxt, "proposed", `gap ${gap.toFixed(2)} m`);
        }
      }
      w.ends = { start: [first, "p0"], end: [last, "p1"] };
    });
    report.gaps_assumed = nAssumedGaps;
    // ---- off-grid walls (straight, exact): RANSAC lines among linear points of neither family
    {
      let seed = 1;
      const rnd = () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      let rem = [];
      for (let i = 0; i < nD; i++) if (lin[i] >= prm.linearity_min && !famH[i] && !famV[i]) rem.push([D[2 * i], D[2 * i + 1]]);
      let nOff = 0;
      for (let it = 0; it < 30 && rem.length >= 30; it++) {
        let best = null, bestN = 0;
        for (let k = 0; k < 200; k++) {
          const i = Math.floor(rnd() * rem.length); let j = Math.floor(rnd() * rem.length);
          if (i === j) continue;
          let dx = rem[j][0] - rem[i][0], dy = rem[j][1] - rem[i][1];
          const L = Math.hypot(dx, dy); if (L < 0.05) continue;
          dx /= L; dy /= L;
          const nx = -dy, ny = dx, px = rem[i][0], py = rem[i][1];
          const inl = new Uint8Array(rem.length); let n = 0;
          for (let q = 0; q < rem.length; q++) if (Math.abs((rem[q][0] - px) * nx + (rem[q][1] - py) * ny) < 0.015) { inl[q] = 1; n++; }
          if (n > bestN) { bestN = n; best = inl; }
        }
        if (!best || bestN < 30) break;
        const pts = rem.filter((_, q) => best[q]); rem = rem.filter((_, q) => !best[q]);
        let cx = 0, cy = 0; for (const p of pts) { cx += p[0]; cy += p[1]; } cx /= pts.length; cy /= pts.length;
        let sxx = 0, sxy = 0, syy = 0;
        for (const p of pts) { const a = p[0] - cx, b = p[1] - cy; sxx += a * a; sxy += a * b; syy += b * b; }
        const phi = 0.5 * Math.atan2(2 * sxy, sxx - syy), dx = Math.cos(phi), dy = Math.sin(phi);
        let dang = ((phi - theta) + Math.PI / 4) % (Math.PI / 2); if (dang < 0) dang += Math.PI / 2;
        if (Math.abs(dang - Math.PI / 4) < tol) continue;  // dang−π/4 = deviation from the grid
        const tt = pts.map((p) => (p[0] - cx) * dx + (p[1] - cy) * dy).sort((a, b) => a - b);
        let s0 = 0;
        for (let k = 1; k <= tt.length; k++) {
          if (k === tt.length || tt[k] - tt[k - 1] > 0.10) {
            const length = tt[k - 1] - tt[s0];
            if (length >= prm.offgrid_min_len && (k - s0) / length >= prm.offgrid_min_density) {
              segs.push({ p0: [cx + dx * tt[s0], cy + dy * tt[s0]], p1: [cx + dx * tt[k - 1], cy + dy * tt[k - 1]],
                          kind: "fitted", family: "offgrid", wall: -1, note: "off-grid wall", group: -1 });
              nOff++;
            }
            s0 = k;
          }
        }
      }
      report.offgrid_walls = nOff;
    }

    // ---- corners and T-junctions
    const ends = [];
    walls.forEach((w, wi) => { ends.push([w.ends.start[0], w.ends.start[1], wi]); ends.push([w.ends.end[0], w.ends.end[1], wi]); });
    const ekey = (si, at) => `${si}:${at}`;
    const endSet = new Set(ends.map((e) => ekey(e[0], e[1])));
    const done = new Set();
    let nAssumedCorners = 0;
    const angleBetween = (a, b) => {
      const dax = a.p1[0] - a.p0[0], day = a.p1[1] - a.p0[1], dbx = b.p1[0] - b.p0[0], dby = b.p1[1] - b.p0[1];
      const cc = Math.abs(dax * dbx + day * dby) / (hypot(dax, day) * hypot(dbx, dby) + 1e-12);
      return Math.acos(Math.min(1, cc)) * 180 / Math.PI;
    };
    const segWallLen = (sg) => (sg.wall >= 0 ? gT1(walls[sg.wall]) - gT0(walls[sg.wall]) : segLen(sg));
    const cornerLimit = (a, b) => Math.min(prm.propose_corner_max, Math.max(prm.propose_corner, prm.propose_corner_frac * Math.max(segWallLen(a), segWallLen(b))));
    const outward = (si, at) => { const sg = segs[si]; return at === "p0" ? [sg.p0[0] - sg.p1[0], sg.p0[1] - sg.p1[1]] : [sg.p1[0] - sg.p0[0], sg.p1[1] - sg.p0[1]]; };
    const sideCache = new Map();
    const wallSide = (k) => { if (!sideCache.has(k)) sideCache.set(k, openSide(walls[k])); return sideCache.get(k); };
    function sameSpace(a, b) {
      if (b.wall < 0 || (b.family !== "H" && b.family !== "V") || a.family === b.family) return true;
      const side = wallSide(b.wall);
      if (side === 0) return true;
      const mid = toLocal((a.p0[0] + a.p1[0]) / 2, (a.p0[1] + a.p1[1]) / 2);
      const pe = b.family === "H" ? 1 : 0;
      return (mid[pe] - medO(walls[b.wall])) * side > 0;
    }
    for (const [si, attr, wi] of ends) {
      if (done.has(ekey(si, attr))) continue;
      const a = segs[si];
      const E = a[attr].slice();
      let out = outward(si, attr);
      const on = hypot(out[0], out[1]) + 1e-12;
      out = [out[0] / on, out[1] / on];
      let best = null;
      for (let sj = 0; sj < segs.length; sj++) {
        const b = segs[sj];
        if (sj === si || (b.kind !== "fitted" && b.kind !== "assumed") || b.wall === wi) continue;
        if (angleBetween(a, b) < 30) continue;
        const X = lineIntersection(a.p0, a.p1, b.p0, b.p1);
        if (!X) continue;
        const v = [X[0] - E[0], X[1] - E[1]];
        const extA = hypot(v[0], v[1]);
        const limit = cornerLimit(a, b);
        if (extA > limit) continue;
        if (extA > 1e-6 && v[0] * out[0] + v[1] * out[1] < 0 && extA > prm.assume_corner) continue;
        let bAttr = null, extB = 0;
        if (pointSegDistance(X, b.p0, b.p1) < 1e-6) {
          if (!sameSpace(a, b)) continue;
        } else {
          const d0 = hypot(b.p0[0] - X[0], b.p0[1] - X[1]), d1 = hypot(b.p1[0] - X[0], b.p1[1] - X[1]);
          if (d0 <= d1) { bAttr = "p0"; extB = d0; } else { bAttr = "p1"; extB = d1; }
          if (!endSet.has(ekey(sj, bAttr)) || extB > limit) continue;
        }
        const cost = extA + extB;
        if (!best || cost < best.cost) best = { cost, sj, X, extA, bAttr, extB };
      }
      if (!best) continue;
      const { sj, X, extA, bAttr, extB } = best;
      done.add(ekey(si, attr));
      if (bAttr) done.add(ekey(sj, bAttr));
      if (Math.max(extA, extB) <= prm.assume_corner) {
        nAssumedCorners++;
        for (const [sk, at, ext] of [[si, attr, extA], [sj, bAttr, extB]]) {
          if (at === null || ext < 0.002) continue;
          const sg = segs[sk];
          const P0 = sg[at].slice();
          const o = outward(sk, at);
          if ((X[0] - P0[0]) * o[0] + (X[1] - P0[1]) * o[1] >= 0) {
            segs.push({ p0: P0, p1: X.slice(), kind: "assumed", wall: sg.wall, family: sg.family, note: `corner closure ${ext.toFixed(2)} m`, group: -1 });
          } else {
            sg[at] = X.slice();
            sg.note = (sg.note ? sg.note + "; " : "") + `trimmed ${ext.toFixed(2)} m at corner`;
          }
        }
      } else {
        const g = gid++;
        for (const [sk, at, ext] of [[si, attr, extA], [sj, bAttr, extB]]) {
          if (at === null || ext < 0.02) continue;
          const sg = segs[sk];
          proposals.push({ p0: sg[at].slice(), p1: X.slice(), kind: "proposed", family: sg.family, wall: -1, note: `corner extension ${ext.toFixed(2)} m`, group: g });
        }
      }
    }
    report.corners_assumed = nAssumedCorners;

    // ---- steps
    let nStepsA = 0, nStepsP = 0;
    const free = new Map();
    walls.forEach((w, wi) => { for (const key of ["start", "end"]) if (!done.has(ekey(w.ends[key][0], w.ends[key][1]))) free.set(`${wi}|${key}`, true); });
    for (const fk of Array.from(free.keys())) {
      if (!free.get(fk)) continue;
      const [wiS, key] = fk.split("|");
      const wi = +wiS, w = walls[wi];
      const tEnd = key === "end" ? gT1(w) : gT0(w);
      const oEnd = interp(tEnd, w.geom_t, w.geom_o);
      let best = null;
      for (const [fk2, ok] of free) {
        if (!ok) continue;
        const [wjS, key2] = fk2.split("|");
        const wj = +wjS;
        if (wj === wi || walls[wj].family !== w.family) continue;
        if (!((key === "end" && key2 === "start") || (key === "start" && key2 === "end"))) continue;
        const v = walls[wj];
        const t2 = key2 === "start" ? gT0(v) : gT1(v);
        const o2 = interp(t2, v.geom_t, v.geom_o);
        const step = Math.abs(o2 - oEnd);
        const along = key === "end" ? t2 - tEnd : tEnd - t2;
        if (!(prm.step_tol < step && step <= prm.step_max && -prm.assume_gap <= along && along <= prm.propose_gap)) continue;
        const cost = step + Math.abs(along);
        if (!best || cost < best.cost) best = { cost, wj, key2, t2, o2, step, along };
      }
      if (!best) continue;
      const { wj, key2, t2, o2, step, along } = best;
      const v = walls[wj];
      const tm = along < 0 ? (tEnd + t2) / 2 : t2;
      const pa = [toWorld(tEnd, oEnd, w.family), toWorld(tm, oEnd, w.family)];
      const pr = [toWorld(tm, oEnd, w.family), toWorld(tm, o2, w.family)];
      const pb = [toWorld(tm, o2, w.family), toWorld(t2, o2, w.family)];
      const mid = [(pr[0][0] + pr[1][0]) / 2, (pr[0][1] + pr[1][1]) / 2];
      if (segs.some((sg) => (sg.kind === "fitted" || sg.kind === "isolated") && pointSegDistance(mid, sg.p0, sg.p1) < 0.10)) {
        free.set(fk, false); free.set(`${wj}|${key2}`, false);
        continue;
      }
      const lo = Math.min(oEnd, o2), hi = Math.max(oEnd, o2);
      const between = walls.some((u, k) => u.family === w.family && k !== wi && k !== wj && lo + 0.03 < medO(u) && medO(u) < hi - 0.03 && gT0(u) - 0.1 <= tm && tm <= gT1(u) + 0.1);
      const crosses = (q0, q1) => segs.some((o_) => {
        if (o_.kind !== "fitted" && o_.kind !== "isolated" && o_.kind !== "assumed") return false;
        const X_ = lineIntersection(q0, q1, o_.p0, o_.p1);
        if (!X_) return false;
        return pointSegDistance(X_, q0, q1) < 1e-6 && pointSegDistance(X_, o_.p0, o_.p1) < 1e-6
          && Math.min(hypot(X_[0] - q0[0], X_[1] - q0[1]), hypot(X_[0] - q1[0], X_[1] - q1[1])) > 0.05;
      });
      const nearDup = proposals.concat(segs).some((q) => (q.note || "").includes("step return") && pointSegDistance(mid, q.p0, q.p1) < 0.3);
      if (between || nearDup || crosses(...pr) || crosses(...pa) || crosses(...pb)) continue;
      const small = step <= prm.assume_gap && Math.abs(along) <= prm.assume_gap;
      const kind = small ? "assumed" : "proposed";
      let g = -1;
      if (kind === "proposed") g = gid++;
      const otherFam = w.family === "H" ? "V" : "H";
      for (const [[q0, q1], fam] of [[pa, w.family], [pr, otherFam], [pb, w.family]]) {
        if (hypot(q1[0] - q0[0], q1[1] - q0[1]) < 0.01) continue;
        const sg = { p0: q0.slice(), p1: q1.slice(), kind, family: fam, wall: -1, note: `step return ${step.toFixed(2)} m`, group: g };
        (kind === "assumed" ? segs : proposals).push(sg);
      }
      done.add(ekey(w.ends[key][0], w.ends[key][1]));
      done.add(ekey(v.ends[key2][0], v.ends[key2][1]));
      free.set(fk, false); free.set(`${wj}|${key2}`, false);
      if (small) nStepsA++; else nStepsP++;
    }
    report.steps_assumed = nStepsA;
    report.steps_proposed = nStepsP;

    // ---- isolation flags
    function wallHasLink(w, wi) {
      for (const key of ["start", "end"]) if (w.ends[key] && done.has(ekey(w.ends[key][0], w.ends[key][1]))) return true;
      const my = w.seg_ids.map((k) => segs[k]);
      if (!my.length) return true;
      for (const p of [my[0].p0, my[my.length - 1].p1]) {
        for (const o of segs) {
          if (o.wall !== wi && ["fitted", "assumed", "hint", "window"].includes(o.kind) && pointSegDistance(p, o.p0, o.p1) <= prm.connect_tol) return true;
        }
      }
      return false;
    }
    let nIso = 0;
    walls.forEach((w, wi) => {
      if (!wallHasLink(w, wi)) {
        nIso++;
        for (const k of w.seg_ids) if (segs[k].kind === "fitted") { segs[k].kind = "isolated"; segs[k].note = "not connected to other walls – check (furniture?)"; }
      }
    });

    // ---- wall behind furniture
    let nBehind = 0;
    const isIso = (w) => w.seg_ids.some((k) => segs[k].kind === "isolated");
    walls.forEach((w, wi) => {
      if (!isIso(w)) return;
      const a = gT0(w), b = gT1(w), oF = medO(w);
      let best = null;
      walls.forEach((v, vj) => {
        if (vj === wi || v.family !== w.family || isIso(v)) return;
        const oV = medO(v);
        if (!(0.03 < Math.abs(oV - oF) && Math.abs(oV - oF) <= prm.behind_max)) return;
        const towardF = oF > oV ? 1 : -1;
        if (openSide(v, [a, b]) !== towardF) return;
        const line = walls.filter((u) => u.family === w.family && Math.abs(medO(u) - oV) <= prm.step_tol && !isIso(u));
        const left = line.filter((u) => gT1(u) <= a + 0.2 && a - gT1(u) <= prm.behind_reach).map(gT1);
        const right = line.filter((u) => gT0(u) >= b - 0.2 && gT0(u) - b <= prm.behind_reach).map(gT0);
        const cov = line.some((u) => gT0(u) <= a + 0.05 && gT1(u) >= b - 0.05);
        if (cov || !(left.length || right.length)) return;
        const t0 = left.length ? Math.max(...left) : a;
        const t1 = right.length ? Math.min(...right) : b;
        if (t1 - t0 < 0.2) return;
        const score = [-((left.length ? 1 : 0) + (right.length ? 1 : 0)), Math.abs(oV - oF)];
        if (!best || score[0] < best.score[0] || (score[0] === best.score[0] && score[1] < best.score[1])) {
          best = { score, oV, t0, t1, both: left.length > 0 && right.length > 0 };
        }
      });
      if (!best) return;
      const p0 = toWorld(best.t0, best.oV, w.family), p1 = toWorld(best.t1, best.oV, w.family);
      proposals.push({ p0, p1, kind: "proposed", family: w.family, wall: -1, group: gid++,
                       note: "wall behind furniture (" + (best.both ? "continues both sides" : "continues one side") + ")" });
      for (const k of w.seg_ids) if (segs[k].kind === "isolated") segs[k].note = "furniture / fixture in front of a wall (check)";
      nBehind++;
    });
    report.walls_behind_furniture_proposed = nBehind;

    // ---- wall-hung objects as output
    for (const [f, d] of objects) {
      const pts = wallPts(f, [f.geom_t[0], f.geom_t[1]]);
      segs.push({ p0: pts[0], p1: pts[1], kind: "object", family: f.family, wall: -1,
                  note: `wall-hung object ${(d * 1000).toFixed(0)} mm in front of wall`, group: -1 });
    }

    report.walls = walls.length;
    report.segments_fitted = segs.filter((sg) => sg.kind === "fitted" || sg.kind === "isolated").length;
    report.walls_isolated_to_check = nIso;
    report.assumed_length_m = +segs.filter((sg) => sg.kind === "assumed").reduce((s_, sg) => s_ + segLen(sg), 0).toFixed(2);
    report.proposals_to_review = new Set(proposals.filter((p) => p.kind === "proposed").map((p) => p.group)).size;
    report.doorway_gaps = new Set(proposals.filter((p) => p.kind === "doorway").map((p) => p.group)).size;
    report.points_in = nP;
    report.points_downsampled = nD;

    let outSegs = segs, outProps = proposals;
    if (prm.cleanup) {
      // thresholds derived from this scan where possible (see DESIGN-NOTES "Threshold table")
      const dev = walls.map((w) => w.dev95_mm).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
      const dev95 = dev.length ? dev[Math.floor(dev.length / 2)] / 1000 : 0.012;
      const T = {
        stack_tol: Math.min(0.030, Math.max(0.015, 1.5 * dev95)),  // two lines closer than the face's own scatter band are one face
        parallel_deg: 2.0,
        min_piece: 2 * prm.voxel,                                   // below 2 voxels a piece is noise
        absorb_len: 0.10,                                           // GUESS: assumed stubs shorter than this fold into the wall line
        open_floor_min: 0.30, open_floor_support: 0.30,             // GUESS: proposals > 0.3 m with < 30% scan along them and not on a wall line
        proj_depth: 0.045, proj_width: 0.30,                        // GUESS: frames/sills/architraves; real nibs are deeper (≥ ~50 mm)
        assume_gap: prm.assume_gap, connect_tol: prm.connect_tol,
        dir_min_len: 2.0, off_angle_deg: 3.0,                       // GUESS: a building direction carries ≥ 2 m of wall
        corner_min_deg: 10.0,
        assume_corner: prm.assume_corner, propose_corner: prm.propose_corner,
        propose_corner_frac: prm.propose_corner_frac, propose_corner_max: prm.propose_corner_max,
        loose_min_len: 1.0,                                         // GUESS: a connected group under 1 m touching nothing is clutter
        height_bands: 8, height_cover_min: 0.30,                    // clutter tops (sill, desk, blind, bench) fill 1–2/8 bands; walls 8/8, walls behind furniture 3–4/8 (35al). GUESS between
        face_tol: 0.015,                                            // raw points within this of a line count as its face (≈ 2× face dev95)
        top_behind_max: 0.80,                                       // GUESS: full-height wall behind a top-only face (35al desk edge 0.75 m)
        partner_max: 0.40,                                          // GUESS: thickest normal wall (two faces of one wall); min = stack tol
        thin_pair_max: 0.07,                                        // GUESS: thinnest real partition ~75 mm; closer free-standing pairs are objects
        opening_min: 0.60, opening_max: 1.20,                       // GUESS: door/opening widths incl. frames (gap in both faces)
        fill_min: 0.40,                                             // GUESS: share of the band between two faces holding points → object top
        run_reach: 3.0,                                             // GUESS: collinear wall piece within this = same wall run (scan gap)
        side_min: 0.40, side_max: 3.0,                              // GUESS: band either side checked for scan (inside vs outline)
        class_wall_min: 0.5,                                        // majority vote: below half wall/column/door points → Assumed Unwanted
        class_drop_max: prm.class_drop_max || 0,                    // split vote (off by default): below this share the face is deleted
      };
      const cl = cleanupPlan(segs, proposals, { points: D, thresholds: T, xy, z: zs && zs.length === nP ? zs : null, cls: cls && cls.length === nP ? cls : null });
      outSegs = cl.segs; outProps = cl.proposals;
      report.cleanup = Object.assign({ stack_tol_mm: +(T.stack_tol * 1000).toFixed(1), face_dev95_mm: +(dev95 * 1000).toFixed(1) }, cl.report);
    }
    const clean = (sg) => ({ p0: [sg.p0[0], sg.p0[1]], p1: [sg.p1[0], sg.p1[1]], kind: sg.kind, note: sg.note });
    return { lines: outSegs.map(clean), proposals: outProps.map(clean), report };
  }

  const api = { extractFloorplan, DEFAULTS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.FloorplanExtract = api;
})(typeof self !== "undefined" ? self : this);
