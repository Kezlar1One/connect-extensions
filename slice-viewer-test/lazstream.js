/* Streaming LAZ reader with a box filter.
 *
 * streamLazBox(url, box, onProgress, signal, lazPerf) -> { xy, z, header, bytesRead, pointsRead }
 *   url     : download URL of a .laz file (server must allow partial downloads, HTTP Range)
 *   box     : { cx, cy, cz, hx, hy, hz, q } as for LasStream.streamLasBox
 *   lazPerf : an initialised laz-perf module (createLazPerf()), used to decompress chunks
 *
 * How it works: LAZ compresses points in independent chunks (usually 50 000 points). The
 * chunk sizes are in a small compressed "chunk table" at the end of the file. We read the
 * header and the chunk table with two small range requests, then stream the point data and
 * decompress chunk by chunk, keeping only points inside the box.
 *
 * The chunk table decoder below is a port of LASzip's ArithmeticDecoder / IntegerCompressor
 * (decompression only), enough to read the table.
 */
(function (root) {
  "use strict";

  // ------------------------------------------------------------ LASzip arithmetic decoder
  const AC_MIN_LENGTH = 0x01000000, AC_MAX_LENGTH = 0xffffffff;
  const BM_LENGTH_SHIFT = 13, BM_MAX_COUNT = 1 << 13;
  const DM_LENGTH_SHIFT = 15, DM_MAX_COUNT = 1 << 15;

  class ArithmeticBitModel {
    constructor() { this.init(); }
    init() { this.bit0Count = 1; this.bitCount = 2; this.bit0Prob = 1 << (BM_LENGTH_SHIFT - 1); this.updateCycle = this.bitsUntilUpdate = 4; }
    update() {
      if ((this.bitCount += this.updateCycle) > BM_MAX_COUNT) {
        this.bitCount = (this.bitCount + 1) >>> 1;
        this.bit0Count = (this.bit0Count + 1) >>> 1;
        if (this.bit0Count === this.bitCount) ++this.bitCount;
      }
      const scale = Math.floor(0x80000000 / this.bitCount);
      this.bit0Prob = Math.floor((this.bit0Count * scale) / 2 ** (31 - BM_LENGTH_SHIFT));
      this.updateCycle = (5 * this.updateCycle) >>> 2;
      if (this.updateCycle > 64) this.updateCycle = 64;
      this.bitsUntilUpdate = this.updateCycle;
    }
  }

  class ArithmeticModel {
    constructor(symbols) {
      this.symbols = symbols;
      this.lastSymbol = symbols - 1;
      if (symbols > 16) {
        let tableBits = 3;
        while (symbols > (1 << (tableBits + 2))) ++tableBits;
        this.tableSize = 1 << tableBits;
        this.tableShift = DM_LENGTH_SHIFT - tableBits;
        this.decoderTable = new Uint32Array(this.tableSize + 2);
      } else {
        this.decoderTable = null; this.tableSize = 0; this.tableShift = 0;
      }
      this.distribution = new Uint32Array(symbols);
      this.symbolCount = new Uint32Array(symbols).fill(1);
      this.totalCount = 0;
      this.updateCycle = symbols;
      this.update();
      this.symbolsUntilUpdate = this.updateCycle = (symbols + 6) >>> 1;
    }
    update() {
      if ((this.totalCount += this.updateCycle) > DM_MAX_COUNT) {
        this.totalCount = 0;
        for (let n = 0; n < this.symbols; n++) this.totalCount += (this.symbolCount[n] = (this.symbolCount[n] + 1) >>> 1);
      }
      let sum = 0, s = 0;
      const scale = Math.floor(0x80000000 / this.totalCount);
      if (this.tableSize === 0) {
        for (let k = 0; k < this.symbols; k++) {
          this.distribution[k] = Math.floor((scale * sum) / 2 ** (31 - DM_LENGTH_SHIFT));
          sum += this.symbolCount[k];
        }
      } else {
        for (let k = 0; k < this.symbols; k++) {
          this.distribution[k] = Math.floor((scale * sum) / 2 ** (31 - DM_LENGTH_SHIFT));
          sum += this.symbolCount[k];
          const w = this.distribution[k] >>> this.tableShift;
          while (s < w) this.decoderTable[++s] = k - 1;
        }
        this.decoderTable[0] = 0;
        while (s <= this.tableSize) this.decoderTable[++s] = this.symbols - 1;
      }
      this.updateCycle = (5 * this.updateCycle) >>> 2;
      const maxCycle = (this.symbols + 6) << 3;
      if (this.updateCycle > maxCycle) this.updateCycle = maxCycle;
      this.symbolsUntilUpdate = this.updateCycle;
    }
  }

  class ArithmeticDecoder {
    constructor(bytes, pos) { this.b = bytes; this.p = pos; }
    byte() { return this.p < this.b.length ? this.b[this.p++] : 0; }
    init() {
      this.length = AC_MAX_LENGTH;
      this.value = ((this.byte() << 24) | (this.byte() << 16) | (this.byte() << 8) | this.byte()) >>> 0;
    }
    renorm() {
      do {
        this.value = ((this.value << 8) | this.byte()) >>> 0;
        this.length = (this.length * 256) >>> 0;
      } while (this.length < AC_MIN_LENGTH);
    }
    decodeBit(m) {
      const x = m.bit0Prob * (this.length >>> BM_LENGTH_SHIFT);
      let sym;
      if (this.value < x) { sym = 0; this.length = x; ++m.bit0Count; }
      else { sym = 1; this.value -= x; this.length -= x; }
      if (this.length < AC_MIN_LENGTH) this.renorm();
      if (--m.bitsUntilUpdate === 0) m.update();
      return sym;
    }
    decodeSymbol(m) {
      let n, sym, x, y = this.length;
      if (m.decoderTable) {
        this.length = this.length >>> DM_LENGTH_SHIFT;
        const dv = Math.floor(this.value / this.length);
        const t = dv >>> m.tableShift;
        sym = m.decoderTable[t];
        n = m.decoderTable[t + 1] + 1;
        while (n > sym + 1) {
          const k = (sym + n) >>> 1;
          if (m.distribution[k] > dv) n = k; else sym = k;
        }
        x = m.distribution[sym] * this.length;
        if (sym !== m.lastSymbol) y = m.distribution[sym + 1] * this.length;
      } else {
        x = sym = 0;
        this.length = this.length >>> DM_LENGTH_SHIFT;
        n = m.symbols;
        let k = n >>> 1;
        do {
          const z = this.length * m.distribution[k];
          if (z > this.value) { n = k; y = z; } else { sym = k; x = z; }
        } while ((k = (sym + n) >>> 1) !== sym);
      }
      this.value -= x;
      this.length = y - x;
      if (this.length < AC_MIN_LENGTH) this.renorm();
      ++m.symbolCount[sym];
      if (--m.symbolsUntilUpdate === 0) m.update();
      return sym;
    }
    readShort() {
      this.length = this.length >>> 16;
      const sym = Math.floor(this.value / this.length);
      this.value -= this.length * sym;
      if (this.length < AC_MIN_LENGTH) this.renorm();
      return sym;
    }
    readBits(bits) {
      if (bits > 19) {
        const lo = this.readShort();
        const hi = this.readBits(bits - 16);
        return hi * 65536 + lo;
      }
      this.length = this.length >>> bits;
      const sym = Math.floor(this.value / this.length);
      this.value -= this.length * sym;
      if (this.length < AC_MIN_LENGTH) this.renorm();
      return sym;
    }
  }

  // IntegerCompressor (decompress only), bits = 32, bitsHigh = 8
  class IntegerDecompressor {
    constructor(dec, bits, contexts) {
      this.dec = dec;
      this.bitsHigh = 8;
      if (bits && bits < 32) {
        this.corrBits = bits; this.corrRange = 2 ** bits;
        this.corrMin = -(this.corrRange / 2);
      } else {
        this.corrBits = 32; this.corrRange = 0; this.corrMin = -2147483648;
      }
      this.mBits = [];
      for (let i = 0; i < contexts; i++) this.mBits.push(new ArithmeticModel(this.corrBits + 1));
      this.mCorrector = [new ArithmeticBitModel()];
      for (let i = 1; i <= this.corrBits; i++) {
        this.mCorrector.push(new ArithmeticModel(i <= this.bitsHigh ? (1 << i) : (1 << this.bitsHigh)));
      }
    }
    readCorrector(mBits) {
      let c;
      const k = this.dec.decodeSymbol(mBits);
      if (k) {
        if (k < 32) {
          if (k <= this.bitsHigh) {
            c = this.dec.decodeSymbol(this.mCorrector[k]);
          } else {
            const k1 = k - this.bitsHigh;
            c = this.dec.decodeSymbol(this.mCorrector[k]);
            const c1 = this.dec.readBits(k1);
            c = c * 2 ** k1 + c1;
          }
          if (c >= 2 ** (k - 1)) c += 1; else c -= 2 ** k - 1;
        } else {
          c = this.corrMin;
        }
      } else {
        c = this.dec.decodeBit(this.mCorrector[0]);
      }
      return c;
    }
    decompress(pred, context) {
      let real = pred + this.readCorrector(this.mBits[context]);
      if (this.corrRange) {
        if (real < 0) real += this.corrRange;
        else if (real >= this.corrRange) real -= this.corrRange;
        return real;
      }
      return real | 0;   // 32-bit wrap
    }
  }

  // Parse the chunk table. bytes start at the table (version u32, count u32, encoded entries)
  function readChunkTable(bytes, variable) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = dv.getUint32(0, true);
    const n = dv.getUint32(4, true);
    if (version !== 0) throw new Error(`Unsupported LAZ chunk table version ${version}.`);
    const dec = new ArithmeticDecoder(bytes, 8);
    dec.init();
    const ic = new IntegerDecompressor(dec, 32, 2);
    const counts = [], sizes = [];
    let prevCount = 0, prevSize = 0;
    for (let i = 0; i < n; i++) {
      if (variable) { prevCount = ic.decompress(prevCount, 0); counts.push(prevCount >>> 0); }
      prevSize = ic.decompress(prevSize, 1);
      sizes.push(prevSize >>> 0);
    }
    return { counts, sizes };
  }

  // ------------------------------------------------------------ header / VLRs
  function parseHeaderAndVlrs(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sig = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (sig !== "LASF") throw new Error("Not a LAS/LAZ file.");
    const vMin = dv.getUint8(25);
    const headerSize = dv.getUint16(94, true);
    const offset = dv.getUint32(96, true);
    const nVlr = dv.getUint32(100, true);
    const fmtByte = dv.getUint8(104);
    const recLen = dv.getUint16(105, true);
    let count = dv.getUint32(107, true);
    if (vMin >= 4 && headerSize >= 255) { const c = Number(dv.getBigUint64(247, true)); if (c > 0) count = c; }
    const h = {
      offset, fmt: fmtByte & 0x3f, compressed: (fmtByte & 0xc0) !== 0, recLen, count,
      sx: dv.getFloat64(131, true), sy: dv.getFloat64(139, true), sz: dv.getFloat64(147, true),
      ox: dv.getFloat64(155, true), oy: dv.getFloat64(163, true), oz: dv.getFloat64(171, true),
      chunkSize: null,
    };
    let p = headerSize;
    for (let i = 0; i < nVlr && p + 54 <= bytes.length; i++) {
      const userId = String.fromCharCode(...bytes.subarray(p + 2, p + 18)).replace(/\0+$/, "");
      const recId = dv.getUint16(p + 18, true);
      const len = dv.getUint16(p + 20, true);
      if (userId === "laszip encoded" && recId === 22204 && p + 54 + 16 <= bytes.length) {
        h.chunkSize = dv.getUint32(p + 54 + 12, true);
      }
      p += 54 + len;
    }
    return h;
  }

  // ------------------------------------------------------------ range requests
  async function rangeBytes(url, start, end, signal) {
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal });
    if (res.status !== 206) {
      try { res.body && res.body.cancel(); } catch (_) { /* ignore */ }
      throw new Error(`The file server doesn't support partial downloads (status ${res.status}), so LAZ can't be streamed this way.`);
    }
    const total = Number((res.headers.get("content-range") || "").split("/")[1]) || null;
    return { bytes: new Uint8Array(await res.arrayBuffer()), total };
  }

  function invRotate(q, x, y, z) {
    const qx = -q.x, qy = -q.y, qz = -q.z, qw = q.w;
    const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
    return [x + qw * tx + (qy * tz - qz * ty), y + qw * ty + (qz * tx - qx * tz), z + qw * tz + (qx * ty - qy * tx)];
  }

  // ------------------------------------------------------------ main
  async function streamLazBox(url, box, onProgress, signal, lazPerf) {
    // 1. header + VLRs
    const first = await rangeBytes(url, 0, 65535, signal);
    const fileSize = first.total;
    const hdr = parseHeaderAndVlrs(first.bytes);
    if (!hdr.compressed) throw new Error("This file is not compressed (use the LAS reader).");
    if (hdr.chunkSize == null) throw new Error("No LASzip information found in the file.");
    // 2. chunk table position (int64 at the start of point data; -1 → stored in the last 8 bytes)
    let tablePos;
    {
      const b = hdr.offset + 8 <= first.bytes.length
        ? first.bytes.subarray(hdr.offset, hdr.offset + 8)
        : (await rangeBytes(url, hdr.offset, hdr.offset + 7, signal)).bytes;
      tablePos = Number(new DataView(b.buffer, b.byteOffset, 8).getBigInt64(0, true));
      if (tablePos === -1) {
        const tail = (await rangeBytes(url, fileSize - 8, fileSize - 1, signal)).bytes;
        tablePos = Number(new DataView(tail.buffer, tail.byteOffset, 8).getBigInt64(0, true));
      }
    }
    // 3. chunk table
    const tableBytes = (await rangeBytes(url, tablePos, (fileSize || tablePos + 1048576) - 1, signal)).bytes;
    const variable = hdr.chunkSize === 0xffffffff;
    const table = readChunkTable(tableBytes, variable);
    const nChunks = table.sizes.length;
    const counts = variable ? table.counts
      : table.sizes.map((_, i) => (i < nChunks - 1 ? hdr.chunkSize : hdr.count - hdr.chunkSize * (nChunks - 1)));
    // 4. stream point data and decode chunk by chunk
    const dataStart = hdr.offset + 8;
    const res = await fetch(url, { headers: { Range: `bytes=${dataStart}-${tablePos - 1}` }, signal });
    if (res.status !== 206 && res.status !== 200) throw new Error(`download failed: ${res.status}`);
    const reader = res.body.getReader();
    const rotated = Math.abs(box.q.x) + Math.abs(box.q.y) + Math.abs(box.q.z) > 1e-9;
    const { sx, sy, sz, ox, oy, oz } = hdr;
    const { cx, cy, cz, hx, hy, hz, q } = box;

    const decoder = new lazPerf.ChunkDecoder();
    const pointPtr = lazPerf._malloc(hdr.recLen);
    let chunkPtr = 0, chunkCap = 0;

    let cap = 1 << 20, kept = 0;
    let xy = new Float64Array(cap * 2), zs = new Float32Array(cap), cls = new Uint8Array(cap);
    const classCounts = new Float64Array(256);   // points in the box per classification code
    const cOff = hdr.fmt >= 6 ? 16 : 15, cMask = hdr.fmt >= 6 ? 0xff : 0x1f;
    let pending = new Uint8Array(0);
    let chunkIdx = 0, bytesRead = first.bytes.length + tableBytes.length, pointsRead = 0, lastReport = 0;
    // for the first 200 OK fallback (whole file), skip to dataStart
    let skip = res.status === 200 ? dataStart : 0;

    try {
      for (;;) {
        if (signal && signal.aborted) { reader.cancel(); throw new Error("Cancelled."); }
        const { done, value } = await reader.read();
        if (done) break;
        bytesRead += value.length;
        let v = value;
        if (skip) { const s = Math.min(skip, v.length); v = v.subarray(s); skip -= s; if (!v.length) continue; }
        const buf = new Uint8Array(pending.length + v.length);
        buf.set(pending, 0); buf.set(v, pending.length);
        let pos = 0;
        while (chunkIdx < nChunks && buf.length - pos >= table.sizes[chunkIdx]) {
          const size = table.sizes[chunkIdx], n = counts[chunkIdx];
          if (size > chunkCap) {
            if (chunkPtr) lazPerf._free(chunkPtr);
            chunkCap = size; chunkPtr = lazPerf._malloc(chunkCap);
          }
          lazPerf.HEAPU8.set(buf.subarray(pos, pos + size), chunkPtr);
          decoder.open(hdr.fmt, hdr.recLen, chunkPtr);
          for (let i = 0; i < n; i++) {
            decoder.getPoint(pointPtr);
            const heap = lazPerf.HEAP32;
            const b4 = pointPtr >> 2;
            const x = heap[b4] * sx + ox, y = heap[b4 + 1] * sy + oy, z = heap[b4 + 2] * sz + oz;
            let dx = x - cx, dy = y - cy, dz = z - cz;
            if (rotated) [dx, dy, dz] = invRotate(q, dx, dy, dz);
            if (dx >= -hx && dx <= hx && dy >= -hy && dy <= hy && dz >= -hz && dz <= hz) {
              if (kept === cap) {
                cap *= 2;
                const nxy = new Float64Array(cap * 2); nxy.set(xy); xy = nxy;
                const nz = new Float32Array(cap); nz.set(zs); zs = nz;
                const nc = new Uint8Array(cap); nc.set(cls); cls = nc;
              }
              const c = lazPerf.HEAPU8[pointPtr + cOff] & cMask;
              xy[2 * kept] = x; xy[2 * kept + 1] = y; zs[kept] = z; cls[kept] = c; kept++;
              classCounts[c]++;
            }
          }
          pointsRead += n;
          pos += size;
          chunkIdx++;
        }
        pending = buf.slice(pos);
        const now = (typeof performance !== "undefined" ? performance : Date).now();
        if (onProgress && now - lastReport > 250) {
          lastReport = now;
          onProgress({ bytesRead, total: fileSize, pointsRead, kept, header: hdr });
        }
      }
    } finally {
      decoder.delete();
      lazPerf._free(pointPtr);
      if (chunkPtr) lazPerf._free(chunkPtr);
    }
    if (onProgress) onProgress({ bytesRead, total: fileSize, pointsRead, kept, header: hdr, done: true });
    return { xy: xy.subarray(0, kept * 2), z: zs.subarray(0, kept), cls: cls.subarray(0, kept), header: hdr, bytesRead, pointsRead, classCounts };
  }

  const api = { streamLazBox, readChunkTable, parseHeaderAndVlrs };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.LazStream = api;
})(typeof self !== "undefined" ? self : this);
