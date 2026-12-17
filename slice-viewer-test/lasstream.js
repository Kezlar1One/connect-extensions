/* Streaming LAS reader with a box filter.
 * streamLasBox(response, box, onProgress, signal) -> { xy, z, header, bytesRead, pointsRead }
 *   response : fetch() Response for a .las file
 *   box      : { cx, cy, cz, hx, hy, hz, q: {x, y, z, w} }  centre and half sizes in metres,
 *              q = box rotation (quaternion). Points are tested in the box's own frame.
 *   Keeps only points inside the box; the file is never held in memory as a whole.
 */
(function (root) {
  "use strict";

  function readHeader(dv) {
    const sig = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    if (sig !== "LASF") throw new Error("Not a LAS file (missing LASF signature).");
    const vMaj = dv.getUint8(24), vMin = dv.getUint8(25);
    const headerSize = dv.getUint16(94, true);
    const offset = dv.getUint32(96, true);
    const fmtByte = dv.getUint8(104);
    if (fmtByte & 0x80) throw new Error("Compressed LAZ files are not supported yet – use a plain .las file.");
    const recLen = dv.getUint16(105, true);
    let count = dv.getUint32(107, true);
    if (vMin >= 4 && headerSize >= 255) {
      const c64 = Number(dv.getBigUint64(247, true));
      if (c64 > 0) count = c64;
    }
    return {
      version: `${vMaj}.${vMin}`, offset, fmt: fmtByte & 0x3f, recLen, count,
      sx: dv.getFloat64(131, true), sy: dv.getFloat64(139, true), sz: dv.getFloat64(147, true),
      ox: dv.getFloat64(155, true), oy: dv.getFloat64(163, true), oz: dv.getFloat64(171, true),
      maxX: dv.getFloat64(179, true), minX: dv.getFloat64(187, true),
      maxY: dv.getFloat64(195, true), minY: dv.getFloat64(203, true),
      maxZ: dv.getFloat64(211, true), minZ: dv.getFloat64(219, true),
    };
  }

  // rotate vector v by the inverse of unit quaternion q (into the box frame)
  function invRotate(q, x, y, z) {
    const qx = -q.x, qy = -q.y, qz = -q.z, qw = q.w;
    // t = 2 * cross(q.xyz, v)
    const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
    return [x + qw * tx + (qy * tz - qz * ty), y + qw * ty + (qz * tx - qx * tz), z + qw * tz + (qx * ty - qy * tx)];
  }

  async function streamLasBox(response, box, onProgress, signal) {
    const reader = response.body.getReader();
    const total = Number(response.headers.get("content-length")) || 0;
    const rotated = Math.abs(box.q.x) + Math.abs(box.q.y) + Math.abs(box.q.z) > 1e-9;
    let hdr = null;
    let pending = new Uint8Array(0);   // bytes not yet consumed
    let consumed = 0;                  // absolute file offset of pending[0]
    let bytesRead = 0, pointsRead = 0;
    let cap = 1 << 20, kept = 0;
    const classCounts = new Float64Array(256);   // points in the box per classification code
    let xy = new Float64Array(cap * 2), zs = new Float32Array(cap), cls = new Uint8Array(cap);
    let lastReport = 0;

    const keep = (x, y, z, c) => {
      if (kept === cap) {
        cap *= 2;
        const nxy = new Float64Array(cap * 2); nxy.set(xy); xy = nxy;
        const nz = new Float32Array(cap); nz.set(zs); zs = nz;
        const nc = new Uint8Array(cap); nc.set(cls); cls = nc;
      }
      xy[2 * kept] = x; xy[2 * kept + 1] = y; zs[kept] = z; cls[kept] = c; kept++;
      classCounts[c]++;
    };

    for (;;) {
      if (signal && signal.aborted) { reader.cancel(); throw new Error("Cancelled."); }
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.length;
      // join leftover with new bytes
      const buf = new Uint8Array(pending.length + value.length);
      buf.set(pending, 0); buf.set(value, pending.length);
      let pos = 0;
      if (!hdr) {
        if (buf.length < 375) { pending = buf; continue; }
        hdr = readHeader(new DataView(buf.buffer, buf.byteOffset, buf.byteLength));
      }
      // skip to the first point record
      if (consumed + pos < hdr.offset) {
        const skip = Math.min(buf.length - pos, hdr.offset - consumed - pos);
        pos += skip;
      }
      if (consumed + pos >= hdr.offset) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const rl = hdr.recLen;
        const { sx, sy, sz, ox, oy, oz } = hdr;
        const { cx, cy, cz, hx, hy, hz, q } = box;
        const cOff = hdr.fmt >= 6 ? 16 : 15, cMask = hdr.fmt >= 6 ? 0xff : 0x1f;   // classification byte
        while (pos + rl <= buf.length && pointsRead < hdr.count) {
          const x = dv.getInt32(pos, true) * sx + ox;
          const y = dv.getInt32(pos + 4, true) * sy + oy;
          const z = dv.getInt32(pos + 8, true) * sz + oz;
          pos += rl;
          pointsRead++;
          let dx = x - cx, dy = y - cy, dz = z - cz;
          if (rotated) [dx, dy, dz] = invRotate(q, dx, dy, dz);
          if (dx >= -hx && dx <= hx && dy >= -hy && dy <= hy && dz >= -hz && dz <= hz) {
            keep(x, y, z, dv.getUint8(pos - rl + cOff) & cMask);
          }
        }
      }
      pending = buf.slice(pos);
      consumed += pos;
      const now = performance.now();
      if (onProgress && now - lastReport > 250) {
        lastReport = now;
        onProgress({ bytesRead, total, pointsRead, kept, header: hdr });
      }
    }
    if (onProgress) onProgress({ bytesRead, total, pointsRead, kept, header: hdr, done: true });
    return { xy: xy.subarray(0, kept * 2), z: zs.subarray(0, kept), cls: cls.subarray(0, kept), header: hdr, bytesRead, pointsRead, classCounts };
  }

  const api = { streamLasBox, readHeader };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.LasStream = api;
})(typeof self !== "undefined" ? self : this);
