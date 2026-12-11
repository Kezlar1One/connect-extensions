// Slice viewer test – 3D Viewer extension.
// Cutting box (viewer tool) + LAS file in the project -> stream the file, keep points in the box
// -> extract wall faces in the browser -> draw them over the scan as line markups.

const $ = (id) => document.getElementById(id);
let API = null;
let token = null, tokenWaiter = null, apiBase = null;
let currentBox = null;          // last cutting box (mm, position = centre)
let files = [];
let drawnIds = [];
let abort = null;
let lastCut = null;             // { xy, z } of the last slice, for download
let lastDraw = null;            // { result, topmm } so lines can be redrawn at another height

function log(msg) {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("log").prepend(li);
}
function setStatus(text, kind) { const el = $("status"); el.textContent = text; el.className = `pill pill-${kind}`; }
function fill(id, rows) {
  const dl = $(id);
  dl.innerHTML = "";
  for (const [k, v] of rows) {
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = v;
    dl.append(dt, dd);
  }
}
const m3 = (mm) => (mm / 1000).toFixed(3);
const fmtBytes = (n) => { if (n == null) return "?"; const u = ["B", "KB", "MB", "GB"]; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; };
function updateRunButton() {
  const src = sources[Number($("file").value)];
  $("btn-run").disabled = !(currentBox && src && !src.problem) || !!abort;
}

// ---------------------------------------------------------------- cutting box
function showBox(update) {
  const b = update && update.sectionBox;
  if (!b) return;
  if (update.action === "removed") {
    currentBox = null;
    fill("box", [["Status", "cutting box removed"]]);
    updateRunButton();
    return;
  }
  currentBox = b;
  const yaw = Math.atan2(2 * (b.rotationW * b.rotationZ + b.rotationX * b.rotationY),
                         1 - 2 * (b.rotationY * b.rotationY + b.rotationZ * b.rotationZ)) * 180 / Math.PI;
  fill("box", [
    ["Slice Z (m)", `${m3(b.positionZ - b.sizeZ / 2)} … ${m3(b.positionZ + b.sizeZ / 2)}  (${m3(b.sizeZ)} thick)`],
    ["X range (m)", `${m3(b.positionX - b.sizeX / 2)} … ${m3(b.positionX + b.sizeX / 2)}`],
    ["Y range (m)", `${m3(b.positionY - b.sizeY / 2)} … ${m3(b.positionY + b.sizeY / 2)}`],
    ["Rotation", `${yaw.toFixed(2)}° about Z`],
  ]);
  // gentle hint on thickness (mm): thin slices are sparse, thick ones slow and catch furniture
  const t = b.sizeZ;
  const hint = t < 30 ? "Very thin – walls may come out patchy. About 100 mm works well."
    : t > 300 ? "Thick slice – slower, and furniture and sills get mixed in. About 100 mm works well."
    : "";
  if (hint) {
    const dd = document.createElement("dd"); dd.className = "warn"; dd.textContent = hint;
    $("box").append(dd);
  }
  updateRunButton();
}

// ---------------------------------------------------------------- access + files
const isToken = (v) => typeof v === "string" && v.length > 40;
async function getToken() {
  if (token) return token;
  const r = await API.extension.requestPermission("accesstoken");
  if (isToken(r)) { token = r; return token; }
  if (String(r).toLowerCase() === "denied") throw new Error("Access was denied in Trimble Connect.");
  log("waiting for you to approve access in Connect…");
  return new Promise((resolve, reject) => {
    tokenWaiter = { resolve, reject };
    setTimeout(() => reject(new Error("Timed out waiting for approval.")), 120000);
  });
}
const FALLBACK_HOSTS = {
  northamerica: "https://app.connect.trimble.com/tc/api/2.0", europe: "https://app21.connect.trimble.com/tc/api/2.0",
  unitedkingdom: "https://app22.connect.trimble.com/tc/api/2.0", asia: "https://app31.connect.trimble.com/tc/api/2.0",
  australia: "https://app32.connect.trimble.com/tc/api/2.0",
};
async function resolveRegion(project) {
  const loc = String(project.location || "").toLowerCase();
  try {
    const regions = await (await fetch("https://app.connect.trimble.com/tc/api/2.0/regions")).json();
    const hit = (Array.isArray(regions) ? regions : []).find((r) => String(r.location || "").toLowerCase() === loc);
    if (hit && hit["tc-api"]) return hit["tc-api"].replace(/\/+$/, "");
  } catch (_) { /* fall back */ }
  return FALLBACK_HOSTS[loc] || FALLBACK_HOSTS.northamerica;
}
async function tc(path) {
  const res = await fetch(`${apiBase}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} on ${path}`);
  return res.json();
}
async function listLas(rootId) {
  const found = [], queue = [{ id: rootId, path: "/" }];
  let folders = 0;
  while (queue.length && folders < 60) {
    const { id, path } = queue.shift();
    folders++;
    for (const it of await tc(`/folders/${id}/items`)) {
      if (String(it.type || "").toUpperCase() === "FOLDER") queue.push({ id: it.id, path: `${path}${it.name}/` });
      else if (/\.la[sz]$/i.test(it.name || "")) found.push({ ...it, folder: path });
    }
  }
  return found;
}

// Sources: Reality Capture clouds shown in the viewer (read straight from their tiles), then
// .las/.laz files in Explorer. sources[i] = { kind: "rc"|"file", label, ... }
let sources = [];
async function listRealityCapture() {
  const out = [];
  const pcs = (await API.viewer.getPointClouds()) || [];
  for (const pc of pcs) {
    if (!pc || !pc.url) continue;
    const item = { kind: "rc", key: RcStream.cloudKey(pc.url), url: pc.url, label: "Reality Capture cloud" };
    try {
      const m = await RcStream.readCloudInfo(pc.url);
      const t = m.tightBoundingBox || m.boundingBox;
      item.points = m.points;
      item.label = `${Number(m.points).toLocaleString()} points, ` +
        `Z ${t.lz.toFixed(2)}…${t.uz.toFixed(2)} m, X ${t.lx.toFixed(1)}…${t.ux.toFixed(1)}`;
      if (!Array.isArray(m.pointAttributes)) item.problem = `tiles stored as ${m.pointAttributes} (not supported yet)`;
    } catch (e) { item.problem = e.message; }
    out.push(item);
  }
  return out;
}
$("btn-files").addEventListener("click", async () => {
  $("btn-files").disabled = true;
  $("file-status").textContent = "Working…";
  sources = [];
  const notes = [];
  try {
    const rc = await listRealityCapture();
    sources.push(...rc);
    log(`Reality Capture: ${rc.length} cloud(s) in the viewer`);
  } catch (e) { notes.push(`Reality Capture: ${e.message}`); log(`ERROR Reality Capture: ${e.message}`); }
  try {
    await getToken();
    const project = await API.project.getCurrentProject();
    apiBase = await resolveRegion(project);
    const proj = await tc(`/projects/${project.id}`);
    files = await listLas(proj.rootId || proj.rootFolderId);
    sources.push(...files.map((f) => ({ kind: "file", file: f,
      label: `${f.folder === "/" ? "" : f.folder}${f.name} (${fmtBytes(f.size)})` })));
    log(`Explorer: ${files.length} point cloud file(s) via ${apiBase}`);
  } catch (e) { notes.push(`Explorer: ${e.message}`); log(`ERROR Explorer: ${e.message}`); }

  const sel = $("file");
  sel.innerHTML = "";
  const groups = { rc: "Reality Capture – clouds shown in the viewer", file: "Explorer files" };
  for (const kind of ["rc", "file"]) {
    const items = sources.map((s, i) => [s, i]).filter(([s]) => s.kind === kind);
    if (!items.length) continue;
    const g = document.createElement("optgroup");
    g.label = groups[kind];
    for (const [s, i] of items) {
      const o = document.createElement("option");
      o.value = String(i);
      o.textContent = s.problem ? `${s.label} – ${s.problem}` : s.label;
      o.disabled = !!s.problem;
      g.append(o);
    }
    sel.append(g);
  }
  const firstOk = sources.findIndex((s) => !s.problem);
  if (firstOk >= 0) sel.value = String(firstOk);
  sel.hidden = sources.length === 0;
  const nrc = sources.filter((s) => s.kind === "rc").length, nf = sources.length - nrc;
  $("file-status").textContent = sources.length
    ? `${nrc} Reality Capture cloud(s) in the viewer, ${nf} file(s) in Explorer.` + (notes.length ? ` (${notes.join("; ")})` : "")
    : `Nothing found. Turn on a cloud in Reality Capture, or add a .las/.laz to Explorer.` + (notes.length ? ` (${notes.join("; ")})` : "");
  $("btn-files").disabled = false;
  updateRunButton();
});
$("file").addEventListener("change", updateRunButton);

// ---------------------------------------------------------------- LAZ decoder (loaded on first use)
let lazPerfPromise = null;
function loadLazPerf() {
  if (!lazPerfPromise) {
    lazPerfPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "vendor/laz-perf.js";
      s.onload = () => {
        const base = new URL("vendor/", location.href).href;
        createLazPerf({ locateFile: (f) => base + f }).then(resolve, reject);
      };
      s.onerror = () => reject(new Error("Could not load the LAZ decoder."));
      document.head.append(s);
    });
  }
  return lazPerfPromise;
}

// ---------------------------------------------------------------- cut + extract + draw
const COLOURS = {
  fitted: { r: 26, g: 160, b: 70, a: 255 }, assumed: { r: 0, g: 166, b: 214, a: 255 },
  isolated: { r: 224, g: 123, b: 0, a: 255 }, object: { r: 140, g: 86, b: 75, a: 255 },
  proposed: { r: 181, g: 23, b: 158, a: 255 }, doorway: { r: 214, g: 39, b: 40, a: 255 },
};

async function clearLines() {
  if (!drawnIds.length) return;
  try { await API.markup.removeMarkups(drawnIds); } catch (e) { log(`ERROR clearing: ${e.message || e}`); }
  drawnIds = [];
}

async function drawResult(result, zmm) {
  await clearLines();
  const all = result.lines.concat(result.proposals);
  const markups = all.map((s) => ({
    start: { positionX: s.p0[0] * 1000, positionY: s.p0[1] * 1000, positionZ: zmm },
    end: { positionX: s.p1[0] * 1000, positionY: s.p1[1] * 1000, positionZ: zmm },
    color: COLOURS[s.kind] || COLOURS.fitted,
  }));
  const added = await API.markup.addLineMarkups(markups);
  drawnIds = (added || []).map((a) => a.id).filter((x) => x !== undefined);
  $("btn-clear").disabled = false;
  return markups.length;
}

$("btn-run").addEventListener("click", async () => {
  const src = sources[Number($("file").value)];
  if (!src || !currentBox) return;
  const f = src.file;
  const b = currentBox;
  const box = {
    cx: b.positionX / 1000, cy: b.positionY / 1000, cz: b.positionZ / 1000,
    hx: b.sizeX / 2000, hy: b.sizeY / 2000, hz: b.sizeZ / 2000,
    q: { x: b.rotationX || 0, y: b.rotationY || 0, z: b.rotationZ || 0, w: b.rotationW == null ? 1 : b.rotationW },
  };
  abort = new AbortController();
  log(`box: Z ${m3(b.positionZ - b.sizeZ / 2)}…${m3(b.positionZ + b.sizeZ / 2)} m (${m3(b.sizeZ)} thick), ` +
      `X ${m3(b.positionX - b.sizeX / 2)}…${m3(b.positionX + b.sizeX / 2)}, Y ${m3(b.positionY - b.sizeY / 2)}…${m3(b.positionY + b.sizeY / 2)}`);
  updateRunButton();
  $("btn-cancel").hidden = false;
  $("progress").hidden = false;
  $("progress").value = 0;
  $("result").hidden = true;
  const t0 = performance.now();
  try {
    let total = (f && f.size) || 0;
    const progress = (p) => {
      if (p.total) total = p.total;
      const frac = total ? p.bytesRead / total : 0;
      $("progress").value = frac;
      const secs = (performance.now() - t0) / 1000;
      const rate = p.bytesRead / Math.max(secs, 0.001);
      const eta = total && rate ? (total - p.bytesRead) / rate : 0;
      $("run-status").textContent =
        `Reading ${fmtBytes(p.bytesRead)} of ${fmtBytes(total)} (${(frac * 100).toFixed(0)}%)` +
        (p.tiles ? ` from ${p.tiles} tiles` : "") + ` – ` +
        `${p.kept.toLocaleString()} points in the box – ${fmtBytes(rate)}/s` + (eta > 1 && !p.done ? `, about ${Math.ceil(eta)} s left` : "");
    };
    let cut, srcName;
    if (src.kind === "rc") {
      srcName = "Reality Capture";
      // the viewer re-signs the link when the cloud reloads: ask again, match by tileset folder
      let url = src.url;
      try {
        const now = (await API.viewer.getPointClouds()) || [];
        const hit = now.find((pc) => pc && pc.url && RcStream.cloudKey(pc.url) === src.key);
        if (hit) url = hit.url;
        else log("that Reality Capture cloud is no longer shown in the viewer – using the link from when it was listed");
      } catch (e) { /* keep the old link */ }
      $("run-status").textContent = "Reading the Reality Capture tile index…";
      cut = await RcStream.streamPotreeBox(url, box, progress, abort.signal);
      log(`Reality Capture: ${cut.tiles} tile(s) overlap the box, ${cut.hrcLoads} index file(s) read`);
    } else {
      srcName = /\.laz$/i.test(f.name) ? "LAZ" : "LAS";
      await getToken();
      $("run-status").textContent = `Getting download link for ${f.name}…`;
      const dl = await tc(`/files/fs/${f.id}/downloadurl`);
      const url = dl.url || dl.downloadUrl || dl;
      if (srcName === "LAZ") {
        $("run-status").textContent = "Loading the LAZ decoder…";
        const lazPerf = await loadLazPerf();
        cut = await LazStream.streamLazBox(url, box, progress, abort.signal, lazPerf);
      } else {
        const res = await fetch(url, { signal: abort.signal });
        if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText}`);
        total = Number(res.headers.get("content-length")) || total;
        cut = await LasStream.streamLasBox(res, box, progress, abort.signal);
      }
    }
    const t1 = performance.now();
    const nKept = cut.xy.length / 2;
    lastCut = { xy: cut.xy, z: cut.z };
    $("btn-save").disabled = nKept === 0;
    log(`${srcName}: read ${cut.pointsRead.toLocaleString()} points (${fmtBytes(cut.bytesRead)}) in ${((t1 - t0) / 1000).toFixed(1)} s; kept ${nKept.toLocaleString()}`);
    if (nKept < 100) throw new Error(`only ${nKept} points inside the cutting box – check the box covers the scan.`);
    $("run-status").textContent = `Extracting walls from ${nKept.toLocaleString()} points…`;
    await new Promise((r) => setTimeout(r, 30));   // let the UI update
    const result = FloorplanExtract.extractFloorplan(cut.xy);
    const t2 = performance.now();
    // draw just under the top of the box, so lines sit above the slice's points in top view
    lastDraw = { result, topmm: b.positionZ + b.sizeZ / 2 };
    const n = await drawResult(result, lastDraw.topmm - Number($("line-depth").value));
    const r = result.report;
    fill("result", [
      ["Points", `${nKept.toLocaleString()} in box (of ${cut.pointsRead.toLocaleString()} read)`],
      ["Time", `read ${((t1 - t0) / 1000).toFixed(1)} s, extract ${((t2 - t1) / 1000).toFixed(1)} s`],
      ["Walls", `${r.walls} faces, ${r.corners_assumed} corners + ${r.gaps_assumed} gaps assumed`],
      ["To review", `${r.proposals_to_review} proposals, ${r.doorway_gaps} doorway gaps, ${r.walls_isolated_to_check} to check`],
      ["Objects", `${r.wall_hung_objects} wall-hung, ${r.walls_behind_furniture_proposed} wall(s) behind furniture`],
    ]);
    $("result").hidden = false;
    $("legend").hidden = false;
    $("run-status").textContent = `Done – drew ${n} lines.`;
    log(`extraction: ${JSON.stringify(r)}`);
  } catch (e) {
    const msg = e.name === "AbortError" ? "Cancelled." : (e.message || String(e));
    $("run-status").textContent = `Error: ${msg}`;
    log(`ERROR ${msg}`);
  } finally {
    abort = null;
    $("btn-cancel").hidden = true;
    $("progress").hidden = true;
    updateRunButton();
  }
});
$("line-depth").addEventListener("change", async () => {
  if (!lastDraw) return;
  const d = Number($("line-depth").value);
  const n = await drawResult(lastDraw.result, lastDraw.topmm - d);
  log(`redrew ${n} lines ${d ? `${d} mm below` : "at"} the box top`);
});
$("btn-cancel").addEventListener("click", () => { if (abort) abort.abort(); });
$("btn-clear").addEventListener("click", async () => { await clearLines(); log("lines cleared"); });


// ---------------------------------------------------------------- download the slice as LAS 1.2
function writeLas(xy, z) {
  const n = xy.length / 2, hdr = 227, rec = 20;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xy[2 * i], y = xy[2 * i + 1], zz = z[i];
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (zz < minZ) minZ = zz; if (zz > maxZ) maxZ = zz;
  }
  const buf = new ArrayBuffer(hdr + n * rec), dv = new DataView(buf), u8 = new Uint8Array(buf);
  "LASF".split("").forEach((ch, k) => u8[k] = ch.charCodeAt(0));
  dv.setUint8(24, 1); dv.setUint8(25, 2);
  const sw = "Slice viewer test"; for (let k = 0; k < sw.length; k++) u8[58 + k] = sw.charCodeAt(k);
  dv.setUint16(94, hdr, true); dv.setUint32(96, hdr, true); dv.setUint32(100, 0, true);
  dv.setUint8(104, 0); dv.setUint16(105, rec, true); dv.setUint32(107, n, true); dv.setUint32(111, n, true);
  const sc = 0.0001, ox = Math.floor(minX), oy = Math.floor(minY), oz = Math.floor(minZ);
  dv.setFloat64(131, sc, true); dv.setFloat64(139, sc, true); dv.setFloat64(147, sc, true);
  dv.setFloat64(155, ox, true); dv.setFloat64(163, oy, true); dv.setFloat64(171, oz, true);
  dv.setFloat64(179, maxX, true); dv.setFloat64(187, minX, true); dv.setFloat64(195, maxY, true);
  dv.setFloat64(203, minY, true); dv.setFloat64(211, maxZ, true); dv.setFloat64(219, minZ, true);
  for (let i = 0, p = hdr; i < n; i++, p += rec) {
    dv.setInt32(p, Math.round((xy[2 * i] - ox) / sc), true);
    dv.setInt32(p + 4, Math.round((xy[2 * i + 1] - oy) / sc), true);
    dv.setInt32(p + 8, Math.round((z[i] - oz) / sc), true);
    dv.setUint8(p + 15, 1);
  }
  return buf;
}
$("btn-save").addEventListener("click", () => {
  if (!lastCut) return;
  const blob = new Blob([writeLas(lastCut.xy, lastCut.z)], { type: "application/octet-stream" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "slice-from-box.las";
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  log(`saved slice-from-box.las (${(lastCut.xy.length / 2).toLocaleString()} points)`);
});

// ---------------------------------------------------------------- Connect
function onEvent(event, args) {
  const data = args && args.data;
  switch (event) {
    case "viewer.onSectionBoxChanged": showBox(data); break;
    case "extension.accessToken":
      if (isToken(data)) {
        token = data;
        if (tokenWaiter) { tokenWaiter.resolve(token); tokenWaiter = null; }
      } else if (String(data).toLowerCase() === "denied" && tokenWaiter) {
        tokenWaiter.reject(new Error("Access was denied in Trimble Connect.")); tokenWaiter = null;
      }
      break;
    default: break;
  }
}

async function start() {
  if (window.parent === window) { setStatus("Not inside Connect", "wait"); return; }
  try {
    API = await TrimbleConnectWorkspace.connect(window.parent, onEvent, 30000);
    setStatus("Connected", "ok");
    log("Connected to the 3D Viewer");
    $("btn-files").disabled = false;
  } catch (e) {
    setStatus("Connection failed", "bad");
    log(`Error: ${e.message || e}`);
  }
}
start();
