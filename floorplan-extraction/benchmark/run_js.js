// Runs the browser extraction (slice-viewer-test/extract.js) on xy points from a .f64 file.
// Usage: node run_js.js points.f64 params.json out.json
const fs = require("fs");
const path = require("path");
const { extractFloorplan } = require(path.join(__dirname, "../../slice-viewer-test/extract.js"));
const buf = fs.readFileSync(process.argv[2]);
const xy = new Float64Array(buf.buffer, buf.byteOffset, buf.length / 8);
const params = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const res = extractFloorplan(xy, params);
fs.writeFileSync(process.argv[4], JSON.stringify(res));
