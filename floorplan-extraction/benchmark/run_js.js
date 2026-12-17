// Runs the browser extraction (slice-viewer-test/extract.js) on xy points from a .f64 file.
// Usage: node run_js.js points.f64 params.json out.json [z.f64] [cls.u8]
const fs = require("fs");
const path = require("path");
const { extractFloorplan } = require(path.join(__dirname, "../../slice-viewer-test/extract.js"));
const buf = fs.readFileSync(process.argv[2]);
const xy = new Float64Array(buf.buffer, buf.byteOffset, buf.length / 8);
const params = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
let z;
if (process.argv[5]) { const zb = fs.readFileSync(process.argv[5]); z = new Float64Array(zb.buffer, zb.byteOffset, zb.length / 8); }
let cls;
if (process.argv[6]) { const cb = fs.readFileSync(process.argv[6]); cls = new Uint8Array(cb.buffer, cb.byteOffset, cb.length); }
const res = extractFloorplan(xy, params, z, cls);
fs.writeFileSync(process.argv[4], JSON.stringify(res));
