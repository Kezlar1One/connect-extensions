// Read the points inside a cutting box from a Reality Capture point cloud shown in the viewer.
//
// The viewer hands out (API.viewer.getPointClouds) a signed link to the cloud's Potree 1.7
// tileset: cloud.js (JSON) + an octree of tiles. Every point lives in exactly one tile, so a
// full-density slice = every tile, at every level, whose box overlaps the cutting box.
// Undocumented format (found by probing, 2026-12-09) – Trimble may change it.
//
//   cloud.js   { version, octreeDir, points, boundingBox (cube), scale, hierarchyStepSize,
//                pointAttributes: [...] }
//   *.hrc      5 bytes per node, breadth first: uint8 child mask, uint32 point count.
//              A node at a level that is a multiple of hierarchyStepSize keeps its own
//              children in its own .hrc.
//   *.bin      per point: attributes in order; POSITION_CARTESIAN = 3 × uint32, scaled,
//              relative to the tile's box minimum.
(function (root) {
  const ATTR_BYTES = {
    POSITION_CARTESIAN: 12, POSITION_PROJECTED_PROFILE: 8, COLOR_PACKED: 4, RGBA_PACKED: 4,
    RGB_PACKED: 3, NORMAL_FLOATS: 12, INTENSITY: 2, CLASSIFICATION: 1, NORMAL_SPHEREMAPPED: 2,
    NORMAL_OCT16: 2, NORMAL: 12, RETURN_NUMBER: 1, NUMBER_OF_RETURNS: 1, SOURCE_ID: 2,
    GPS_TIME: 8, SPACING: 4, INDICES: 4,
  };

  // URL of a file in the tileset folder, keeping the signature (query string) of the link.
  function makeResolver(cloudUrl) {
    const u = new URL(cloudUrl);
    const dir = u.pathname.replace(/[^/]*$/, "");
    return (rel) => `${u.origin}${dir}${rel}${u.search}`;
  }

  // Stable identity of a cloud (the link's signature and the viewer's id change per load).
  function cloudKey(cloudUrl) {
    try { return new URL(cloudUrl).pathname.replace(/[^/]*$/, ""); } catch (e) { return String(cloudUrl); }
  }

  async function fetchOk(url, signal, what) {
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error(`${what}: ${r.status} ${r.statusText}`);
    return r;
  }

  async function readCloudInfo(cloudUrl, signal) {
    const r = await fetchOk(cloudUrl, signal, "cloud.js");
    const text = await r.text();
    let meta;
    try { meta = JSON.parse(text); } catch (e) { throw new Error("cloud.js is not JSON – unknown tileset format"); }
    return meta;
  }

  function layout(meta) {
    const attrs = meta.pointAttributes;
    if (!Array.isArray(attrs)) {
      throw new Error(`tiles are stored as ${JSON.stringify(attrs)} – only uncompressed (.bin) tiles are supported so far`);
    }
    let stride = 0, pos = -1, cls = -1;
    for (const a of attrs) {
      const n = ATTR_BYTES[a];
      if (n == null) throw new Error(`unknown point attribute ${a}`);
      if (a === "POSITION_CARTESIAN") pos = stride;
      if (a === "CLASSIFICATION") cls = stride;
      stride += n;
    }
    if (pos < 0) throw new Error("tiles have no positions");
    return { stride, pos, cls };
  }

  // Folder of a node, e.g. r -> "r", r0 -> "r", r0123 -> "r/0123", r01234 -> "r/0123".
  function hierPath(name, step) {
    const idx = name.slice(1);
    let p = "r";
    for (let i = 0; i + step <= idx.length; i += step) p += "/" + idx.slice(i, i + step);
    return p;
  }

  function childBox(b, i) {
    const hx = (b.ux - b.lx) / 2, hy = (b.uy - b.ly) / 2, hz = (b.uz - b.lz) / 2;
    const lx = b.lx + (i & 4 ? hx : 0), ly = b.ly + (i & 2 ? hy : 0), lz = b.lz + (i & 1 ? hz : 0);
    return { lx, ly, lz, ux: lx + hx, uy: ly + hy, uz: lz + hz };
  }

  // Parse one .hrc into nodes {name, mask, count}; the first record is the node itself.
  function parseHrc(buf, baseName) {
    const dv = new DataView(buf);
    const out = new Map();
    if (buf.byteLength < 5) return out;
    const first = { name: baseName, mask: dv.getUint8(0), count: dv.getUint32(1, true) };
    out.set(baseName, first);
    const queue = [first];
    let off = 5;
    while (queue.length && off + 5 <= buf.byteLength) {
      const n = queue.shift();
      for (let i = 0; i < 8; i++) {
        if (!(n.mask & (1 << i))) continue;
        if (off + 5 > buf.byteLength) break;
        const c = { name: n.name + i, mask: dv.getUint8(off), count: dv.getUint32(off + 1, true) };
        off += 5;
        out.set(c.name, c);
        queue.push(c);
      }
    }
    return out;
  }

  function invRotate(q, x, y, z) {
    const qx = -q.x, qy = -q.y, qz = -q.z, qw = q.w;
    const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
    return [x + qw * tx + (qy * tz - qz * ty), y + qw * ty + (qz * tx - qx * tz), z + qw * tz + (qx * ty - qy * tx)];
  }
  function rotate(q, x, y, z) { return invRotate({ x: -q.x, y: -q.y, z: -q.z, w: q.w }, x, y, z); }

  // World-axis bounds of the (possibly rotated) cutting box.
  function boxBounds(box) {
    const b = { lx: Infinity, ly: Infinity, lz: Infinity, ux: -Infinity, uy: -Infinity, uz: -Infinity };
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      const [x, y, z] = rotate(box.q, sx * box.hx, sy * box.hy, sz * box.hz);
      b.lx = Math.min(b.lx, box.cx + x); b.ux = Math.max(b.ux, box.cx + x);
      b.ly = Math.min(b.ly, box.cy + y); b.uy = Math.max(b.uy, box.cy + y);
      b.lz = Math.min(b.lz, box.cz + z); b.uz = Math.max(b.uz, box.cz + z);
    }
    return b;
  }
  const overlaps = (a, b, e) => a.lx <= b.ux + e && a.ux >= b.lx - e && a.ly <= b.uy + e && a.uy >= b.ly - e && a.lz <= b.uz + e && a.uz >= b.lz - e;

  async function streamPotreeBox(cloudUrl, box, onProgress, signal, opts) {
    const concurrency = (opts && opts.concurrency) || 16;
    // detail cap (fix 22): each level halves the point spacing; read down to the first level whose
    // spacing is minSpacing or finer, and skip the levels below it.
    // The extraction thins to a 1 cm grid, so finer levels cost download for no detail.
    const minSpacing = (opts && opts.minSpacing) || 0;
    const at = makeResolver(cloudUrl);
    const meta = await readCloudInfo(cloudUrl, signal);
    const lay = layout(meta);
    const octree = meta.octreeDir || "data";
    const step = meta.hierarchyStepSize || 5;
    const scale = meta.scale || 0.001;
    const bb = meta.boundingBox;
    const query = boxBounds(box);
    const eps = scale * 2;

    // 1. Walk the hierarchy, loading .hrc files only for branches that touch the box.
    const nodes = new Map();
    const loadHrc = async (name) => {
      const r = await fetchOk(at(`${octree}/${hierPath(name, step)}/${name}.hrc`), signal, `hierarchy ${name}`);
      for (const [k, v] of parseHrc(await r.arrayBuffer(), name)) if (!nodes.has(k) || k === name) nodes.set(k, v);
    };
    await loadHrc("r");
    const wanted = [];
    let hrcLoads = 1;
    // branches are walked in parallel (index files fetched side by side, not one after another);
    // a small limiter keeps the number of index requests in flight bounded
    let inFlight = 0; const queue = [];
    const limited = async (fn) => {
      if (inFlight >= concurrency) await new Promise((res) => queue.push(res));
      inFlight++;
      try { return await fn(); } finally { inFlight--; const nx = queue.shift(); if (nx) nx(); }
    };
    const levelOk = (name) => !(minSpacing > 0 && meta.spacing > 0) || meta.spacing / 2 ** (name.length - 2) > minSpacing;   // parent still coarser than the cap
    let skippedLevels = 0;
    const walk = async (name, nb) => {
      const n = nodes.get(name);
      if (!n || !overlaps(nb, query, eps)) return;
      if (n.count > 0) wanted.push({ name, box: nb, count: n.count });
      if (!n.mask) return;
      if (!levelOk(name + "0")) { skippedLevels++; return; }   // children are finer than the cap
      let missing = false;
      for (let i = 0; i < 8; i++) if ((n.mask & (1 << i)) && !nodes.has(name + i)) missing = true;
      if (missing) {
        await limited(() => loadHrc(name)); hrcLoads++;
        if (onProgress) onProgress({ stage: "index", hrcLoads, tiles: wanted.length });
      }
      const kids = [];
      for (let i = 0; i < 8; i++) if (n.mask & (1 << i)) kids.push(walk(name + i, childBox(nb, i)));
      await Promise.all(kids);
    };
    await walk("r", { lx: bb.lx, ly: bb.ly, lz: bb.lz, ux: bb.ux, uy: bb.uy, uz: bb.uz });

    // 2. Fetch the tiles that overlap, decode, keep points inside the box.
    const total = wanted.reduce((s, w) => s + w.count * lay.stride, 0);
    const rotated = Math.abs(box.q.x) + Math.abs(box.q.y) + Math.abs(box.q.z) > 1e-9;
    let cap = 1 << 20, kept = 0, bytesRead = 0, pointsRead = 0, lastReport = 0;
    let xy = new Float64Array(cap * 2), zs = new Float32Array(cap), cls = new Uint8Array(cap);
    const keep = (x, y, z, c) => {
      if (kept === cap) {
        cap *= 2;
        const a = new Float64Array(cap * 2); a.set(xy); xy = a;
        const b = new Float32Array(cap); b.set(zs); zs = b;
        const d = new Uint8Array(cap); d.set(cls); cls = d;
      }
      xy[2 * kept] = x; xy[2 * kept + 1] = y; zs[kept] = z; cls[kept] = c; kept++;
    };
    const report = (done) => {
      const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
      if (onProgress && (done || now - lastReport > 250)) {
        lastReport = now;
        onProgress({ bytesRead, total, pointsRead, kept, tiles: wanted.length, done: !!done });
      }
    };
    const decode = (buf, w) => {
      const dv = new DataView(buf);
      let stride = lay.stride;
      if (buf.byteLength !== w.count * stride) {
        const s = buf.byteLength / w.count;
        if (!Number.isInteger(s) || s < 12) throw new Error(`tile ${w.name}: ${buf.byteLength} bytes for ${w.count} points – unexpected layout`);
        stride = s;   // trust the tile; positions still come first
      }
      const { cx, cy, cz, hx, hy, hz, q } = box;
      const ox = w.box.lx, oy = w.box.ly, oz = w.box.lz;
      for (let p = 0; p + stride <= buf.byteLength; p += stride) {
        const x = dv.getUint32(p + lay.pos, true) * scale + ox;
        const y = dv.getUint32(p + lay.pos + 4, true) * scale + oy;
        const z = dv.getUint32(p + lay.pos + 8, true) * scale + oz;
        pointsRead++;
        let dx = x - cx, dy = y - cy, dz = z - cz;
        if (rotated) [dx, dy, dz] = invRotate(q, dx, dy, dz);
        if (dx >= -hx && dx <= hx && dy >= -hy && dy <= hy && dz >= -hz && dz <= hz) {
          keep(x, y, z, lay.cls >= 0 && stride === lay.stride ? dv.getUint8(p + lay.cls) : 0);
        }
      }
    };
    let next = 0;
    const worker = async () => {
      while (next < wanted.length) {
        if (signal && signal.aborted) throw new Error("Cancelled.");
        const w = wanted[next++];
        const r = await fetchOk(at(`${octree}/${hierPath(w.name, step)}/${w.name}.bin`), signal, `tile ${w.name}`);
        const buf = await r.arrayBuffer();
        bytesRead += buf.byteLength;
        decode(buf, w);
        report(false);
      }
    };
    report(false);
    await Promise.all(Array.from({ length: Math.min(concurrency, wanted.length) }, worker));
    report(true);
    const classCounts = new Float64Array(256);   // points in the box per classification code
    for (let i = 0; i < kept; i++) classCounts[cls[i]]++;
    return {
      classCounts, hasClassAttr: lay.cls >= 0, cloudClassCounts: meta.pointClassCount || null,
      xy: xy.subarray(0, kept * 2), z: zs.subarray(0, kept), cls: cls.subarray(0, kept),
      bytesRead, pointsRead, tiles: wanted.length, hrcLoads, cloudPoints: meta.points, meta,
      capLevel: minSpacing > 0 && meta.spacing > 0 ? Math.max(0, Math.ceil(Math.log2(meta.spacing / minSpacing))) : null, skippedLevels,
    };
  }

  const api = { streamPotreeBox, readCloudInfo, cloudKey, parseHrc, hierPath };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.RcStream = api;
})(typeof self !== "undefined" ? self : this);
