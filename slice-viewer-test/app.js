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
function updateRunButton() { $("btn-run").disabled = !(currentBox && $("file").value) || !!abort; }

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

$("btn-files").addEventListener("click", async () => {
  $("btn-files").disabled = true;
  $("file-status").textContent = "Working…";
  try {
    await getToken();
    const project = await API.project.getCurrentProject();
    apiBase = await resolveRegion(project);
    const proj = await tc(`/projects/${project.id}`);
    files = await listLas(proj.rootId || proj.rootFolderId);
    const sel = $("file");
    sel.innerHTML = "";
    for (const f of files) {
      const o = document.createElement("option");
      o.value = f.id;
      o.textContent = `${f.folder === "/" ? "" : f.folder}${f.name} (${fmtBytes(f.size)})`;
      sel.append(o);
    }
    sel.hidden = files.length === 0;
    $("file-status").textContent = files.length ? `${files.length} file(s) found.` : "No .las or .laz files found in this project.";
    log(`found ${files.length} point cloud file(s) via ${apiBase}`);
    updateRunButton();
  } catch (e) {
    $("file-status").textContent = `Error: ${e.message}`;
    log(`ERROR ${e.message}`);
  } finally {
    $("btn-files").disabled = false;
  }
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
  const f = files.find((x) => x.id === $("file").value);
  if (!f || !currentBox) return;
  const b = currentBox;
  const box = {
    cx: b.positionX / 1000, cy: b.positionY / 1000, cz: b.positionZ / 1000,
    hx: b.sizeX / 2000, hy: b.sizeY / 2000, hz: b.sizeZ / 2000,
    q: { x: b.rotationX || 0, y: b.rotationY || 0, z: b.rotationZ || 0, w: b.rotationW == null ? 1 : b.rotationW },
  };
  abort = new AbortController();
  updateRunButton();
  $("btn-cancel").hidden = false;
  $("progress").hidden = false;
  $("progress").value = 0;
  $("result").hidden = true;
  const t0 = performance.now();
  try {
    await getToken();
    $("run-status").textContent = `Getting download link for ${f.name}…`;
    const dl = await tc(`/files/fs/${f.id}/downloadurl`);
    const url = dl.url || dl.downloadUrl || dl;
    const isLaz = /\.laz$/i.test(f.name);
    let total = f.size || 0;
    const progress = (p) => {
      const frac = total ? p.bytesRead / total : 0;
      $("progress").value = frac;
      const secs = (performance.now() - t0) / 1000;
      const rate = p.bytesRead / Math.max(secs, 0.001);
      const eta = total && rate ? (total - p.bytesRead) / rate : 0;
      $("run-status").textContent =
        `Reading ${fmtBytes(p.bytesRead)} of ${fmtBytes(total)} (${(frac * 100).toFixed(0)}%) – ` +
        `${p.kept.toLocaleString()} points in the box – ${fmtBytes(rate)}/s` + (eta > 1 && !p.done ? `, about ${Math.ceil(eta)} s left` : "");
    };
    let cut;
    if (isLaz) {
      $("run-status").textContent = "Loading the LAZ decoder…";
      const lazPerf = await loadLazPerf();
      cut = await LazStream.streamLazBox(url, box, (p) => { if (p.total) total = p.total; progress(p); }, abort.signal, lazPerf);
    } else {
      const res = await fetch(url, { signal: abort.signal });
      if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText}`);
      total = Number(res.headers.get("content-length")) || total;
      cut = await LasStream.streamLasBox(res, box, progress, abort.signal);
    }
    const t1 = performance.now();
    const nKept = cut.xy.length / 2;
    lastCut = { xy: cut.xy, z: cut.z };
    $("btn-save").disabled = nKept === 0;
    log(`${isLaz ? "LAZ" : "LAS"}: read ${cut.pointsRead.toLocaleString()} points (${fmtBytes(cut.bytesRead)}) in ${((t1 - t0) / 1000).toFixed(1)} s; kept ${nKept.toLocaleString()}`);
    if (nKept < 100) throw new Error(`only ${nKept} points inside the cutting box – check the box covers the scan.`);
    $("run-status").textContent = `Extracting walls from ${nKept.toLocaleString()} points…`;
    await new Promise((r) => setTimeout(r, 30));   // let the UI update
    const result = FloorplanExtract.extractFloorplan(cut.xy);
    const t2 = performance.now();
    // draw just under the top of the box, so lines sit above the slice's points in top view
    const n = await drawResult(result, b.positionZ + b.sizeZ / 2 - 1);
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

// ---------------------------------------------------------------- viewer probe (temporary)
// Looks for a route from what the viewer shows (incl. Reality Capture clouds) to readable data.
$("btn-probe").addEventListener("click", async () => {
  const out = $("probe-out");
  const lines = [];
  const put = (k, v) => {
    let t; try { t = typeof v === "string" ? v : JSON.stringify(v, null, 1); } catch (e) { t = String(v); }
    if (t && t.length > 4000) t = t.slice(0, 4000) + " …(cut)";
    lines.push(`## ${k}\n${t}`); out.textContent = lines.join("\n\n");
  };
  const tryCall = async (k, fn) => {
    try { const v = await Promise.race([fn(), new Promise((_, r) => setTimeout(() => r(new Error("timeout 15 s")), 15000))]); put(k, v); return v; }
    catch (e) { put(k, `ERROR ${e && e.message || e}`); return null; }
  };
  $("btn-probe").disabled = true;
  out.textContent = "Probing…";
  try {
    await tryCall("project", () => API.project.getCurrentProject());
    const all = await tryCall("viewer.getModels()", () => API.viewer.getModels());
    await tryCall('viewer.getModels("loaded")', () => API.viewer.getModels("loaded"));
    const pcs = await tryCall("viewer.getPointClouds()", () => API.viewer.getPointClouds());
    await tryCall("viewer.getTrimbimModels()", () => API.viewer.getTrimbimModels());
    await tryCall("viewer.getSettings()", () => API.viewer.getSettings());
    for (const m of (all || []).slice(0, 10)) {
      const id = m && (m.id || m.modelId);
      if (id) await tryCall(`viewer.getLoadedModel(${id})`, () => API.viewer.getLoadedModel(id));
    }
    // Reality Capture clouds come as Potree 1.x tilesets: cloud.js (JSON metadata) + octree files.
    const hex = (buf, n = 64) => Array.from(new Uint8Array(buf).slice(0, n)).map((b) => b.toString(16).padStart(2, "0")).join(" ");
    for (const pc of (pcs || []).slice(0, 3)) {
      if (!pc || !pc.url) continue;
      const u = new URL(pc.url);
      const dir = u.pathname.replace(/[^/]*$/, "");
      const at = (rel) => `${u.origin}${dir}${rel}${u.search}`;
      let meta = null;
      await tryCall(`cloud.js for ${pc.id}`, async () => {
        const r = await fetch(pc.url);
        const text = await r.text();
        try { meta = JSON.parse(text); } catch (e) { /* not JSON */ }
        return `status ${r.status}\n${text}`;
      });
      const octree = (meta && meta.octreeDir) || "data";
      const laz = meta && (meta.pointAttributes === "LAZ" || meta.pointAttributes === "LAS");
      const ext = meta && meta.pointAttributes === "LAZ" ? "laz" : meta && meta.pointAttributes === "LAS" ? "las" : "bin";
      for (const rel of [`${octree}/r/r.hrc`, `${octree}/r/r.${ext}`, `${octree}/r/r0.${ext}`, `${octree}/r/r00.${ext}`, `${octree}/r/r0/r00.${ext}`]) {
        await tryCall(`fetch ${rel}`, async () => {
          const r = await fetch(at(rel));
          const b = await r.arrayBuffer();
          return `status ${r.status}, ${b.byteLength} bytes, first bytes: ${hex(b)}`;
        });
      }
      put("note", `pointAttributes=${JSON.stringify(meta && meta.pointAttributes)}, compressed=${laz}`);
    }
    log("viewer probe done – use Copy result and paste it to Claude");
  } finally {
    $("btn-probe").disabled = false;
  }
});
$("btn-probe-copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("probe-out").textContent); log("probe result copied"); }
  catch (e) { log("copy failed – select the text in the box and copy it by hand"); }
});
