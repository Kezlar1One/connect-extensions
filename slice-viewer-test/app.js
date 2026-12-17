// Slice viewer test – 3D Viewer extension.
// Clip box (viewer tool) + LAS file in the project -> stream the file, keep points in the box
// -> extract wall faces in the browser -> draw them over the scan as line markups.

const $ = (id) => document.getElementById(id);
let API = null;
let token = null, tokenWaiter = null, apiBase = null;
let currentBox = null;          // last clip box (mm, position = centre)
let files = [];
let projectRoot = null;          // Explorer root folder id
let lastSrc = null;              // source of the last extraction (for Save to Connect)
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
let loadingSources = false;
function updateRunButton() {
  // step 2 waits for step 1: no clip box, no loading or choosing a cloud
  $("btn-files").disabled = !API || !currentBox || loadingSources;
  $("file").disabled = !currentBox;
  refreshSourceLabels();
  const src = sources[Number($("file").value)];
  $("btn-run").disabled = !(currentBox && src && !src.problem) || !!abort;
}

// the cloud entry shows the clip box's slice thickness, so it follows the box as it changes
function refreshSourceLabels() {
  const sel = $("file");
  const thick = currentBox ? ` · slice ${(currentBox.sizeZ / 1000).toFixed(2)} m thick` : "";
  sources.forEach((s_, i) => {
    if (s_.kind !== "rc" || !s_.cloudLabel) return;
    s_.label = s_.cloudLabel + thick;
    const o = sel.querySelector(`option[value="${i}"]`);
    if (o) o.textContent = s_.problem ? `${s_.label} – ${s_.problem}` : s_.label;
  });
}

// ---------------------------------------------------------------- clip box
function showBox(update) {
  const b = update && update.sectionBox;
  if (!b) return;
  if (update.action === "removed") {
    currentBox = null;
    fill("box", [["Status", "clip box removed"]]); $("box").hidden = false;
    updateRunButton();
    return;
  }
  currentBox = b;
  // the clip box numbers (Z, X/Y range, rotation) are not shown to users; only messages are
  $("box").replaceChildren(); $("box").hidden = true;
  // gentle hint on thickness (mm): thin slices are sparse, thick ones slow and catch furniture
  const t = b.sizeZ;
  const hint = t < 30 ? "Very thin – walls may come out patchy. About 100 mm works well."
    : t > 300 ? "Thick slice – slower, and furniture and sills get mixed in. About 100 mm works well."
    : "";
  if (hint) {
    const dd = document.createElement("dd"); dd.className = "warn"; dd.textContent = hint;
    $("box").append(dd); $("box").hidden = false;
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
      else if (/\.la[sz]$/i.test(it.name || "")) found.push({ ...it, folder: path, folderId: id });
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
      item.cloudLabel = `${Number(m.points).toLocaleString()} points in cloud`;
      item.label = item.cloudLabel;
      if (!Array.isArray(m.pointAttributes)) item.problem = `tiles stored as ${m.pointAttributes} (not supported yet)`;
    } catch (e) { item.problem = e.message; }
    out.push(item);
  }
  return out;
}
const SHOW_EXPLORER = false;      // Explorer LAS/LAZ files hidden from users for now (user, 2026-12-16)
$("btn-files").addEventListener("click", async () => {
  loadingSources = true; $("btn-files").disabled = true;
  $("file-status").textContent = ""; $("file-status").hidden = true;
  sources = [];
  const notes = [];
  try {
    const rc = await listRealityCapture();
    sources.push(...rc);
    log(`Reality Capture: ${rc.length} cloud(s) in the viewer`);
  } catch (e) { notes.push(`Reality Capture: ${e.message}`); log(`ERROR Reality Capture: ${e.message}`); }
  if (SHOW_EXPLORER) try {
    await getToken();
    const project = await API.project.getCurrentProject();
    apiBase = await resolveRegion(project);
    const proj = await tc(`/projects/${project.id}`);
    projectRoot = proj.rootId || proj.rootFolderId;
    files = await listLas(projectRoot);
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
  log(`sources: ${nrc} Reality Capture cloud(s), ${nf} Explorer file(s)` + (notes.length ? ` (${notes.join("; ")})` : ""));
  // text under the list only for problems
  $("file-status").hidden = sources.length > 0;
  $("file-status").textContent = sources.length ? "" :
    (SHOW_EXPLORER ? "Nothing found. Turn on a cloud in Reality Capture, or add a .las/.laz to Explorer." : "Nothing found. Turn on a point cloud in the viewer.") + (notes.length ? ` (${notes.join("; ")})` : "");
  loadingSources = false;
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
// Display groups (user, 2026-12-16): check pieces and wall-hung objects are one group, "Assumed Unwanted"
const GROUP = (k) => (k === "isolated" || k === "object" ? "unwanted" : k);
const UNWANTED_RGB = { r: 214, g: 39, b: 40, a: 255 };
const COLOURS = {
  fitted: { r: 26, g: 160, b: 70, a: 255 }, assumed: { r: 0, g: 166, b: 214, a: 255 },
  isolated: UNWANTED_RGB, object: UNWANTED_RGB, unwanted: UNWANTED_RGB,
  proposed: { r: 181, g: 23, b: 158, a: 255 }, doorway: { r: 235, g: 190, b: 0, a: 255 },
};

async function clearLines() {
  if (!drawnIds.length) return;
  try { await API.markup.removeMarkups(drawnIds); } catch (e) { log(`ERROR clearing: ${e.message || e}`); }
  drawnIds = [];
}

// ---------------------------------------------------------------- extraction in a background worker
// (falls back to running in the panel if workers aren't available)
let worker = null;
const buildV = (() => { const sc = [...document.scripts].find((x) => /app\.js\?v=/.test(x.src)); const m = sc && sc.src.match(/v=(\d+)/); return m ? m[1] : ""; })();
function runExtraction(xy, z, cls) {
  try { if (!worker) worker = new Worker(`extract-worker.js?v=${buildV}`); } catch (e) { worker = null; }
  if (!worker) return Promise.resolve(FloorplanExtract.extractFloorplan(xy, undefined, z, cls));
  return new Promise((resolve, reject) => {
    worker.onmessage = (e) => (e.data.ok ? resolve(e.data.result) : reject(new Error(e.data.error)));
    worker.onerror = (e) => { worker = null; log(`extraction worker failed (${e.message || "error"}) – running in the panel`); resolve(FloorplanExtract.extractFloorplan(xy, undefined, z, cls)); };
    worker.postMessage({ xy: xy.slice(), z: z ? z.slice() : null, cls: cls ? cls.slice() : null, v: buildV });
  });
}

// ---------------------------------------------------------------- markups helpers
const toMk = (p0, p1, z, color) => ({
  start: { positionX: p0[0] * 1000, positionY: p0[1] * 1000, positionZ: z },
  end: { positionX: p1[0] * 1000, positionY: p1[1] * 1000, positionZ: z }, color,
});
async function addSegs(segs, z) {
  if (!segs.length) return [];
  const added = await API.markup.addLineMarkups(segs.map((s) => toMk(s.p0, s.p1, z, s.color)));
  const ids = (added || []).map((a) => a && a.id);
  drawnIds.push(...ids.filter((x) => x !== undefined));
  return ids;
}
async function removeIds(ids) {
  const real = (ids || []).filter((x) => x !== undefined);
  if (!real.length) return;
  try { await API.markup.removeMarkups(real); } catch (e) { log(`ERROR removing markups: ${e.message || e}`); }
  drawnIds = drawnIds.filter((x) => !real.includes(x));
}
const lineZ = () => lastDraw.topmm - Number($("line-depth").value);

// ---------------------------------------------------------------- review state (test: Not a wall)
// Not a wall has two ways to select: "line" (click near a line) and "area" (click corners of a
// polygon; every line mostly inside it is selected). One change can hold many lines.
// changes: [{ type: "notwall", segs: [...], ids }]; shown: [{ seg, id }] = lines currently drawn
const review = { mode: "review", how: "line", sel: null, hl: [], poly: [], polyIds: [], changes: [] };
let shown = [];
let focusLogged = false;
let closedAt = 0;
const RED = { r: 214, g: 39, b: 40, a: 255 }, GREY = { r: 107, g: 114, b: 128, a: 255 }, ORANGE = { r: 224, g: 123, b: 0, a: 255 };
const KIND_LABEL = { fitted: "Fitted Wall", assumed: "Assumed Wall", proposed: "Possible Wall", doorway: "Doorway",
  isolated: "Assumed Unwanted", object: "Assumed Unwanted", unwanted: "Assumed Unwanted" };
const segLen = (s) => Math.hypot(s.p1[0] - s.p0[0], s.p1[1] - s.p0[1]);
const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.02;
const sameSeg = (a, b) => (near(a.p0, b.p0) && near(a.p1, b.p1)) || (near(a.p0, b.p1) && near(a.p1, b.p0));
const isRemoved = (s) => review.changes.some((c) => c.segs.some((r) => sameSeg(r, s)));
const totalLen = (segs) => segs.reduce((t, s) => t + segLen(s), 0);
const describe = (segs) => segs.length === 1 ? `${KIND_LABEL[segs[0].kind] || segs[0].kind} · ${segLen(segs[0]).toFixed(2)} m`
  : `${segs.length} lines · ${totalLen(segs).toFixed(2)} m`;
function distToSeg(x, y, s) {
  const [ax, ay] = s.p0, [bx, by] = s.p1;
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)) : 0;
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}
function inPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// share of a line's length inside the polygon (sampled)
function fracInside(s, poly) {
  let n = 0; const N = 20;
  for (let k = 0; k <= N; k++) { const t = k / N; if (inPoly(s.p0[0] + (s.p1[0] - s.p0[0]) * t, s.p0[1] + (s.p1[1] - s.p0[1]) * t, poly)) n++; }
  return n / (N + 1);
}
// grey dashes along each removed line, small red cross at its middle
function notWallMarks(segs) {
  const out = [];
  for (const seg of segs) {
    const L = segLen(seg), n = Math.max(2, Math.round(L / 0.15));
    for (let k = 0; k < n; k++) {
      const t0 = k / n, t1 = (k + 0.6) / n;
      out.push({ p0: [seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t0, seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t0],
                 p1: [seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t1, seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t1], color: GREY });
    }
    const mx = (seg.p0[0] + seg.p1[0]) / 2, my = (seg.p0[1] + seg.p1[1]) / 2, h = Math.min(0.04, L * 0.25);
    out.push({ p0: [mx - h, my - h], p1: [mx + h, my + h], color: RED }, { p0: [mx - h, my + h], p1: [mx + h, my - h], color: RED });
  }
  return out;
}

async function drawResult(result, zmm) {
  await clearLines();
  review.sel = null; review.hl = []; review.poly = []; review.polyIds = [];
  const all = result.lines.concat(result.proposals).filter((s) => !isRemoved(s));
  const ids = await addSegs(all.map((s) => ({ p0: s.p0, p1: s.p1, color: COLOURS[s.kind] || COLOURS.fitted })), zmm);
  shown = all.map((seg, i) => ({ seg, id: ids[i] }));
  for (const c of review.changes) c.ids = (c.fresh || $("rv-show-removed").checked) ? await addSegs(notWallMarks(c.segs), zmm) : [];
  $("btn-clear").disabled = false; $("btn-clear").hidden = false;   // shown once anything has been extracted
  renderReview();
  return all.length;
}

async function clearHighlight() {
  if (review.hl.length) await removeIds(review.hl);
  review.hl = [];
}
async function clearPoly() {
  if (review.polyIds.length) await removeIds(review.polyIds);
  review.poly = []; review.polyIds = [];
}
// sel = { idx: [indices into shown] }
async function selectLines(idx) {
  await clearHighlight();
  if (!idx.length) { review.sel = null; renderReview(); return; }
  review.sel = { idx };
  const segs = [];
  for (const i of idx) {
    const s = shown[i].seg, L = segLen(s) || 1;
    const nx = -(s.p1[1] - s.p0[1]) / L * 0.012, ny = (s.p1[0] - s.p0[0]) / L * 0.012;
    // a single line gets a thick (3-line) highlight; many lines just turn red
    for (const k of idx.length === 1 ? [0, 1, -1] : [0]) segs.push({ p0: [s.p0[0] + k * nx, s.p0[1] + k * ny], p1: [s.p1[0] + k * nx, s.p1[1] + k * ny], color: RED });
  }
  review.hl = await addSegs(segs, lineZ());
  renderReview();
}
async function confirmRemove() {
  if (!review.sel) return;
  const idx = review.sel.idx.slice().sort((a, b) => b - a);
  const segs = idx.map((i) => shown[i].seg), ids = idx.map((i) => shown[i].id);
  await clearHighlight();
  await removeIds(ids);
  for (const i of idx) shown.splice(i, 1);
  const c = { type: "notwall", segs, ids: [], fresh: true };   // fresh = marked since the last re-run
  c.ids = await addSegs(notWallMarks(segs), lineZ());
  review.changes.push(c);
  review.sel = null;
  log(`not a wall: removed ${describe(segs)}`);
  renderReview();
}
async function cancelSelection() {
  await clearHighlight();
  await clearPoly();
  review.sel = null;
  renderReview();
}
async function undoChange(c) {
  if (!c) return;
  if (review.sel || review.poly.length) await cancelSelection();
  await removeIds(c.ids);
  review.changes = review.changes.filter((x) => x !== c);
  const ids = await addSegs(c.segs.map((s) => ({ p0: s.p0, p1: s.p1, color: COLOURS[s.kind] || COLOURS.fitted })), lineZ());
  c.segs.forEach((seg, k) => shown.push({ seg, id: ids[k] }));
  log(`undo: put back ${describe(c.segs)}`);
  renderReview();
}
async function setMode(m) {
  await cancelSelection();
  review.mode = review.mode === m ? "review" : m;   // clicking the active tool turns it off

  renderReview();
}
async function setHow(h) {
  await cancelSelection();
  review.how = h;
  renderReview();
}
// area: add a corner; a click back on the first corner (or Enter) closes it
async function addCorner(x, y) {
  const poly = review.poly;
  if (poly.length >= 3) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [px, py] of poly) { minX = Math.min(minX, px); maxX = Math.max(maxX, px); minY = Math.min(minY, py); maxY = Math.max(maxY, py); }
    const tol = Math.max(0.05, 0.05 * Math.hypot(maxX - minX, maxY - minY));
    if (Math.hypot(x - poly[0][0], y - poly[0][1]) <= tol) return finishArea();
  }
  poly.push([x, y]);
  // corner tick + edge from the previous corner
  const t = 0.03, segs = [{ p0: [x - t, y], p1: [x + t, y], color: ORANGE }, { p0: [x, y - t], p1: [x, y + t], color: ORANGE }];
  if (poly.length > 1) segs.push({ p0: poly[poly.length - 2], p1: [x, y], color: ORANGE });
  review.polyIds.push(...await addSegs(segs, lineZ()));
  renderReview();
}
async function undoCorner() {
  if (!review.poly.length) return;
  const keep = review.poly.slice(0, -1);
  await clearPoly();
  for (const [x, y] of keep) await addCorner(x, y);
  renderReview();
}
async function finishArea() {
  const poly = review.poly.slice();
  if (poly.length < 3) return;
  closedAt = Date.now();
  await clearPoly();
  const idx = [];
  shown.forEach((s, i) => { if (fracInside(s.seg, poly) >= 0.5) idx.push(i); });
  log(`area: ${idx.length} line(s) mostly inside`);
  await selectLines(idx);
  if (!idx.length) renderReview("No lines are mostly inside that area.");
}
function onPick(d) {
  // temporary diagnostics: every pick and why it was or wasn't used
  const why = review.mode !== "notwall" ? "no tool on" : !lastDraw ? "no result" : !d || !d.position ? "no position in event"
    : review.how === "area" && Date.now() - closedAt < 600 ? "ignored (double-click after closing)"
    : review.how === "area" && review.sel ? "ignored (selection waiting for Remove/Cancel)" : "used";
  log(`pick: ${d && d.position ? `${d.position.x.toFixed(2)}, ${d.position.y.toFixed(2)}` : JSON.stringify(d).slice(0, 120)} – ${why}` +
      (review.mode === "notwall" ? ` [${review.how}, corners ${review.poly.length}, sel ${review.sel ? review.sel.idx.length : 0}]` : ""));
  if (review.mode === "notwall" && lastDraw && (!d || !d.position)) {
    // the viewer only reports a position when the click hits scan points; empty floor in the slice has none
    renderReview("That click didn't land on any scan points. Click on points – a wall, furniture or other scan.");
    return;
  }
  if (review.mode !== "notwall" || !lastDraw || !d || !d.position) return;
  const { x, y } = d.position;
  if (review.how === "area") {
    if (Date.now() - closedAt < 600) return;           // second click of a double-click that closed the area
    if (review.sel) return;                            // confirm or cancel the selection first
    addCorner(x, y).catch((e) => log(`ERROR adding corner: ${e.message || e}`));
    return;
  }
  if (!shown.length) return;
  let best = -1, bestD = Infinity;
  shown.forEach((s, i) => { const dd = distToSeg(x, y, s.seg); if (dd < bestD) { bestD = dd; best = i; } });
  if (best < 0) return;
  if (review.sel && review.sel.idx.length === 1 && review.sel.idx[0] === best) cancelSelection();   // same line again = deselect
  else selectLines([best]);
}

// after extracting: choose Accept (straight to export) or Review + Edit (step 4, then Accept changes)
const flow = { review: false, accepted: false };
function renderFlow() {
  $("choice").hidden = !lastDraw || flow.review || flow.accepted;
  $("review").hidden = !lastDraw || !flow.review;
  $("export").hidden = !lastDraw || !flow.accepted;
}
$("btn-accept").addEventListener("click", () => { flow.accepted = true; flow.review = false; renderFlow(); log("accepted"); });
$("btn-review").addEventListener("click", () => { flow.review = true; flow.accepted = false; renderReview(); $("review").scrollIntoView({ block: "start", behavior: "smooth" }); });
$("btn-accept-changes").addEventListener("click", () => { if (review.sel || review.poly.length) cancelSelection(); flow.accepted = true; renderFlow(); $("export").scrollIntoView({ block: "start", behavior: "smooth" }); log(`accepted with ${review.changes.length} change(s)`); });

function renderReview(note) {
  renderFlow();
  for (const b of document.querySelectorAll(".mode[data-mode]")) b.setAttribute("aria-pressed", String(b.dataset.mode === review.mode));
  const card = $("rv-card");
  card.className = "card" + (review.mode === "notwall" ? " notwall" : "");
  card.innerHTML = "";
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (html, cls, fn) => { const e = el("button", cls); e.type = "button"; e.innerHTML = html; e.onclick = fn; return e; };
  if (review.mode === "review") {
    card.append(el("div", "title", "No tool selected"),
      el("div", "muted", "Choose a tool above. (Stepping through proposals will live here – not built yet.)"));
  } else {
    const how = el("div", "seg");
    const b1 = btn("Click a line", "", () => setHow("line")), b2 = btn("Draw an area", "", () => setHow("area"));
    b1.setAttribute("aria-pressed", String(review.how === "line")); b2.setAttribute("aria-pressed", String(review.how === "area"));
    how.append(b1, b2); card.append(how);
    if (review.sel) {
      const segs = review.sel.idx.map((i) => shown[i].seg);
      const rm = btn("Remove <kbd>Enter</kbd>", "btn-danger", confirmRemove);
      card.append(el("div", "title", `Selected: ${describe(segs)}`));
      const row = el("div", "row"); row.append(rm, btn("Cancel <kbd>Esc</kbd>", "secondary", cancelSelection)); card.append(row);
      setTimeout(() => {
        try { window.focus(); rm.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
        if (!focusLogged) { focusLogged = true; log(`keyboard focus after pick: ${document.hasFocus() ? "panel has it – Enter works" : "viewer kept it – click the panel first"}`); }
      }, 0);
    } else if (review.how === "line") {
      card.append(el("div", "muted", "Click on or near a line in the viewer – the nearest line is picked."));
    } else {
      const n = review.poly.length;
      card.append(el("div", "muted", n === 0 ? "Click the corners of an area in the viewer. Lines mostly inside it are selected."
        : `${n} corner${n > 1 ? "s" : ""} – ${n >= 3 ? "click the first corner again, or Enter, to finish" : "keep clicking corners"}.`));
      if (n) {
        const row = el("div", "row");
        const fin = btn("Finish <kbd>Enter</kbd>", "", finishArea); fin.disabled = n < 3;
        row.append(fin, btn("Undo corner <kbd>Ctrl+Z</kbd>", "secondary", undoCorner), btn("Cancel <kbd>Esc</kbd>", "secondary", cancelSelection));
        card.append(row);
      }
    }
    if (note) card.append(el("div", "warn", note));
  }
  $("rv-count").textContent = String(review.changes.length);
  const list = $("rv-list"); list.innerHTML = "";
  review.changes.forEach((c, k) => {
    const li = el("li");
    li.append(el("span", null, `${k + 1}. Not a wall · ${describe(c.segs)}`), btn("Undo", "secondary", () => undoChange(c)));
    list.append(li);
  });
  // step 4 buttons: no changes since the last run → Accept changes (blue), Re-run (white);
  // changes waiting → Re-run (blue) and Accept changes hidden until re-run
  const pending = review.changes.filter((c) => c.fresh !== false).length;
  $("btn-rerun").disabled = !lastCut || !pending;
  $("btn-rerun").classList.toggle("secondary", !pending);
  $("btn-accept-changes").hidden = pending > 0;
  $("btn-dxf").disabled = !lastDraw || !shown.length;
  $("btn-save-tc").disabled = !lastDraw || !shown.length;
  if (typeof updateCsvButton === "function") updateCsvButton();
}
for (const b of document.querySelectorAll(".mode[data-mode]")) b.addEventListener("click", () => setMode(b.dataset.mode));
$("rv-show-removed").addEventListener("change", async () => {
  if (!lastDraw) return;
  for (const c of review.changes) {
    if (c.fresh) continue;
    if ($("rv-show-removed").checked && !c.ids.length) c.ids = await addSegs(notWallMarks(c.segs), lineZ());
    else if (!$("rv-show-removed").checked && c.ids.length) { await removeIds(c.ids); c.ids = []; }
  }
});
try { const T = window.TrimbleConnectWorkspace && TrimbleConnectWorkspace.TOOLS; if (T) log(`viewer tools: ${JSON.stringify(T)}`); } catch (e) { /* ignore */ }
window.addEventListener("unhandledrejection", (e) => log(`ERROR ${e.reason && e.reason.message || e.reason}`));
// show which build is loaded, so it's clear when a GitHub update has arrived
(() => { const sc = [...document.scripts].find((x) => /app\.js\?v=/.test(x.src)); const m = sc && sc.src.match(/v=(\d+)/);
  if (m && $("build")) $("build").textContent = `Alpha build ${m[1].replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/, "$3/$2 $4:$5")}`; })();
$("btn-rerun").addEventListener("click", async () => {
  if (!lastCut || !lastDraw) return;
  const btn = $("btn-rerun"), bar = $("rv-progress");
  flow.accepted = false; renderFlow();
  btn.disabled = true; btn.textContent = "Re-running…"; bar.hidden = false;
  const t = performance.now();
  try {
    await new Promise((r) => setTimeout(r, 30));   // let the button change paint first
    const result = await runExtraction(lastCut.xy, lastCut.z, lastCut.cls);
    btn.textContent = "Drawing lines…";
    lastDraw.result = result;
    for (const c of review.changes) c.fresh = false;   // after a re-run, removed lines are hidden unless "Show removed"
    const n = await drawResult(result, lineZ());
    log(`re-run with ${review.changes.length} change(s): ${n} lines drawn in ${((performance.now() - t) / 1000).toFixed(1)} s (no new download)`);
  } catch (e) {
    log(`ERROR re-run: ${e.message || e}`);
  } finally {
    btn.textContent = "Re-run with changes"; bar.hidden = true;
    renderReview();
  }
});
document.addEventListener("keydown", (e) => {
  if (!lastDraw || /^(SELECT|INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  const k = e.key;
  if (k === "Enter") {
    if (review.sel) { e.preventDefault(); confirmRemove(); }
    else if (review.poly.length >= 3) { e.preventDefault(); finishArea(); }
  } else if (k === "Escape") {
    if (review.sel || review.poly.length) cancelSelection(); else if (review.mode !== "review") setMode(review.mode);
  } else if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === "z") {
    e.preventDefault();
    if (review.poly.length) undoCorner(); else undoChange(review.changes[review.changes.length - 1]);
  } else if (k === "1") setMode("notwall");
});

$("btn-run").addEventListener("click", async () => {
  const src = sources[Number($("file").value)];
  if (!src || !currentBox) return;
  const f = src.file;
  lastSrc = src;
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
      if (p.stage === "index") { $("run-status").textContent = `Reading the Reality Capture tile index… ${p.hrcLoads} index files, ${p.tiles} tiles so far`; return; }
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
      // fix 22: stop at the first tile level with point spacing 5 mm or finer (half the 1 cm engine grid)
      cut = await RcStream.streamPotreeBox(url, box, progress, abort.signal, { minSpacing: 0.005 });
      log(`Reality Capture: ${cut.tiles} tile(s) overlap the box, ${cut.hrcLoads} index file(s) read` +
        (cut.capLevel != null ? `, read down to level ${cut.capLevel}` : ""));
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
    lastCut = { xy: cut.xy, z: cut.z, cls: cut.cls || null };
    $("btn-save").disabled = nKept === 0;
    log(`${srcName}: read ${cut.pointsRead.toLocaleString()} points (${fmtBytes(cut.bytesRead)}) in ${((t1 - t0) / 1000).toFixed(1)} s; kept ${nKept.toLocaleString()}`);
    logClasses(srcName, cut);
    if (nKept < 100) throw new Error(`only ${nKept} points inside the clip box – check the box covers the scan.`);
    $("run-status").textContent = `Extracting walls from ${nKept.toLocaleString()} points…`;
    await new Promise((r) => setTimeout(r, 30));   // let the UI update
    $("progress").hidden = false; $("progress").removeAttribute("value");   // moving bar while extracting
    const result = await runExtraction(cut.xy, cut.z, cut.cls);
    const t2 = performance.now();
    // draw just under the top of the box, so lines sit above the slice's points in top view
    if (review.changes.length) log(`new slice: ${review.changes.length} change(s) from the last run cleared`);
    review.changes = []; review.mode = "review";
    flow.review = false; flow.accepted = false;
    lastDraw = { result, topmm: b.positionZ + b.sizeZ / 2 };
    const n = await drawResult(result, lastDraw.topmm - Number($("line-depth").value));
    const r = result.report;
    fill("result", [
      ["Points", `${nKept.toLocaleString()} in box (of ${cut.pointsRead.toLocaleString()} read)`],
      ["Time", `read ${((t1 - t0) / 1000).toFixed(1)} s, extract ${((t2 - t1) / 1000).toFixed(1)} s`],
      ["Walls", `${r.walls} faces, ${r.corners_assumed} corners + ${r.gaps_assumed} gaps assumed`],
      ["To review", `${r.proposals_to_review} possible walls, ${r.doorway_gaps} doorways, ${r.walls_isolated_to_check} assumed unwanted`],
      ["Objects", `${r.wall_hung_objects} wall-hung, ${r.walls_behind_furniture_proposed} wall(s) behind furniture`],
    ]);
    $("result").hidden = true;   // stats box hidden for now (user, 2026-12-16); stats still go to the event log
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
$("btn-clear").addEventListener("click", async () => {
  await clearLines();
  shown = []; review.sel = null; review.hl = []; review.poly = []; review.polyIds = []; review.mode = "review"; lastDraw = null;
  flow.review = false; flow.accepted = false;
  renderReview();
  log("lines cleared");
});


// ---------------------------------------------------------------- DXF export (R12 ASCII, metres)
// Same layers as the Python prototype. Exports what is on screen now: the result minus lines
// marked "Not a wall".
const DXF_LAYERS = {
  fitted: ["FP-FITTED-WALL", 3, "CONTINUOUS"], assumed: ["FP-ASSUMED-WALL", 4, "CONTINUOUS"],
  proposed: ["FP-POSSIBLE-WALL", 6, "CONTINUOUS"], doorway: ["FP-DOORWAY", 2, "CONTINUOUS"],
  unwanted: ["FP-ASSUMED-UNWANTED", 1, "CONTINUOUS"], isolated: ["FP-ASSUMED-UNWANTED", 1, "CONTINUOUS"],
  object: ["FP-ASSUMED-UNWANTED", 1, "CONTINUOUS"],
  hint: ["FP-USER-HINT", 5, "CONTINUOUS"], window: ["FP-GLAZING", 140, "CONTINUOUS"],
};
function writeDxf(segs, z) {
  const out = [];
  const g = (code, val) => out.push(String(code), String(val));
  const n = (v) => (Math.round(v * 10000) / 10000).toFixed(4);
  g(0, "SECTION"); g(2, "HEADER"); g(9, "$ACADVER"); g(1, "AC1009"); g(0, "ENDSEC");
  g(0, "SECTION"); g(2, "TABLES");
  g(0, "TABLE"); g(2, "LTYPE"); g(70, 2);
  g(0, "LTYPE"); g(2, "CONTINUOUS"); g(70, 0); g(3, "Solid line"); g(72, 65); g(73, 0); g(40, "0.0");
  g(0, "LTYPE"); g(2, "DASHED"); g(70, 0); g(3, "Dashed __ __ __"); g(72, 65); g(73, 2); g(40, "0.15"); g(49, "0.1"); g(49, "-0.05");
  g(0, "ENDTAB");
  // only layers that hold lines (no empty hint/glazing layers), one entry per name
  const layers = [...new Map(segs.map((sg) => DXF_LAYERS[sg.kind] || DXF_LAYERS.fitted).map((l) => [l[0], l])).values()];
  g(0, "TABLE"); g(2, "LAYER"); g(70, layers.length + 1);
  g(0, "LAYER"); g(2, "0"); g(70, 0); g(62, 7); g(6, "CONTINUOUS");
  for (const [name, col, lt] of layers) { g(0, "LAYER"); g(2, name); g(70, 0); g(62, col); g(6, lt); }
  g(0, "ENDTAB");
  g(0, "ENDSEC");
  g(0, "SECTION"); g(2, "ENTITIES");
  for (const s of segs) {
    const layer = (DXF_LAYERS[s.kind] || DXF_LAYERS.fitted)[0];
    g(0, "LINE"); g(8, layer);
    g(10, n(s.p0[0])); g(20, n(s.p0[1])); g(30, n(z));
    g(11, n(s.p1[0])); g(21, n(s.p1[1])); g(31, n(z));
  }
  g(0, "ENDSEC"); g(0, "EOF");
  return out.join("\r\n") + "\r\n";
}
function sliceZ() {
  // median height of the slice's points (sampled), like the Python prototype
  const zs = lastCut && lastCut.z;
  if (!zs || !zs.length) return lastDraw ? lastDraw.topmm / 1000 : 0;
  const step = Math.max(1, Math.floor(zs.length / 20000)), sample = [];
  for (let i = 0; i < zs.length; i += step) sample.push(zs[i]);
  sample.sort((a, b) => a - b);
  return sample[sample.length >> 1];
}
// ---------------------------------------------------------------- TBC feature codes (coded points)
// The user loads their FXL; each of our line types maps to one of its line feature codes.
// Export = points at every vertex as P,E,N,Z,Code (code + string number W1, W2…), for TBC's Process Feature Codes.
const LINE_TYPES = [
  ["fitted", "Fitted Wall"], ["assumed", "Assumed Wall"], ["proposed", "Possible Wall"],
  ["doorway", "Doorway"], ["unwanted", "Assumed Unwanted"],
];
let fxl = null;            // { name, features: [{ code, name, layer }] }
let codeMap = {};          // kind -> FXL code ("" = not exported)
try { codeMap = JSON.parse(localStorage.getItem("fp-codemap") || "{}"); } catch (e) { codeMap = {}; }
function parseFxl(text) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("not a readable FXL (XML) file");
  const features = [...doc.getElementsByTagNameNS("*", "LineFeatureDefinition")].map((e) => ({
    code: e.getAttribute("Code"), name: e.getAttribute("Name") || "", layer: e.getAttribute("Layer") || "" }))
    .filter((f) => f.code);
  if (!features.length) throw new Error("no line features found in that FXL");
  return features;
}
function renderMap() {
  const tb = $("fxl-map").querySelector("tbody");
  tb.innerHTML = "";
  $("fxl-map").hidden = !fxl;
  if (!fxl) { $("btn-csv").disabled = true; return; }
  for (const [kind, label] of LINE_TYPES) {
    const tr = document.createElement("tr");
    const td1 = document.createElement("td"); td1.textContent = label;
    const sel = document.createElement("select");
    sel.append(new Option("— not exported —", ""));
    for (const f of fxl.features) sel.append(new Option(`${f.code} – ${f.name}`, f.code));
    sel.value = fxl.features.some((f) => f.code === codeMap[kind]) ? codeMap[kind] : "";
    sel.onchange = () => { codeMap[kind] = sel.value; try { localStorage.setItem("fp-codemap", JSON.stringify(codeMap)); } catch (e) { /* ignore */ } updateCsvButton(); };
    const td2 = document.createElement("td"); td2.append(sel);
    tr.append(td1, td2); tb.append(tr);
  }
  updateCsvButton();
}
function updateCsvButton() {
  $("btn-csv").disabled = !fxl || !lastDraw || !shown.length || !LINE_TYPES.some(([k]) => codeMap[k]);
}
$("fxl-file").addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const features = parseFxl(await file.text());
    fxl = { name: file.name, features };
    // pre-map: an FXL feature whose layer is one of our DXF layers maps to that line type
    for (const [kind] of LINE_TYPES) {
      if (codeMap[kind] && features.some((f) => f.code === codeMap[kind])) continue;
      const hit = features.find((f) => f.layer === (DXF_LAYERS[kind] || [])[0]);
      codeMap[kind] = hit ? hit.code : "";
    }
    $("fxl-name").textContent = `${file.name} · ${features.length} line feature(s)`;
    log(`FXL: ${file.name} – line features ${features.map((f) => `${f.code} (${f.name}, layer ${f.layer})`).join(", ")}`);
    renderMap();
  } catch (err) {
    fxl = null; renderMap();
    $("fxl-name").textContent = "";
    $("run-status").textContent = `Error: ${err.message}`;
    log(`ERROR FXL: ${err.message}`);
  }
  e.target.value = "";
});
// chain segments with the same code that share an end point into polylines
function chainByCode(segs) {
  const key = (p) => `${p[0].toFixed(3)},${p[1].toFixed(3)}`;
  const used = new Array(segs.length).fill(false), out = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const code = segs[i].code, pts = [segs[i].p0, segs[i].p1];
    for (let grew = true; grew;) {
      grew = false;
      for (let k = 0; k < segs.length; k++) {
        if (used[k] || segs[k].code !== code) continue;
        const s = segs[k], a = key(pts[0]), b = key(pts[pts.length - 1]);
        if (key(s.p0) === b) pts.push(s.p1); else if (key(s.p1) === b) pts.push(s.p0);
        else if (key(s.p1) === a) pts.unshift(s.p0); else if (key(s.p0) === a) pts.unshift(s.p1);
        else continue;
        used[k] = true; grew = true;
      }
    }
    out.push({ code, pts });
  }
  return out;
}
$("btn-csv").addEventListener("click", () => {
  if (!fxl || !lastDraw) return;
  const segs = shown.map((x) => x.seg).filter((s) => codeMap[GROUP(s.kind)]).map((s) => ({ ...s, code: codeMap[GROUP(s.kind)] }));
  const strings = chainByCode(segs);
  const z = sliceZ(), count = {}, rows = [];
  let id = 1;
  for (const st of strings) {
    count[st.code] = (count[st.code] || 0) + 1;
    for (const p of st.pts) rows.push([id++, p[0].toFixed(4), p[1].toFixed(4), z.toFixed(4), `${st.code}${count[st.code]}`].join(","));   // P,E,N,Z,Code
  }
  const t = new Date(), pad = (v) => String(v).padStart(2, "0");
  const name = `floorplan-${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}-PENZD.csv`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([rows.join("\r\n") + "\r\n"], { type: "text/csv" }));
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  const skipped = shown.length - segs.length;
  log(`coded points: ${name} – ${rows.length} points in ${strings.length} line(s) (${Object.entries(count).map(([c, n]) => `${c}×${n}`).join(", ")}); ${skipped} line(s) of unmapped types left out`);
});

function buildDxf() {
  const segs = shown.map((x) => x.seg);
  const z = sliceZ();
  const t = new Date(), pad = (v) => String(v).padStart(2, "0");
  const stamp = `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}`;   // local time
  const byLayer = {};
  for (const sg of segs) { const l = (DXF_LAYERS[sg.kind] || DXF_LAYERS.fitted)[0]; byLayer[l] = (byLayer[l] || 0) + 1; }
  const summary = `${segs.length} lines at Z ${z.toFixed(3)} m (${Object.entries(byLayer).map(([k, v]) => `${k} ${v}`).join(", ")}); ` +
    `${review.changes.reduce((t, c) => t + c.segs.length, 0)} removed line(s) left out`;
  return { text: writeDxf(segs, z), name: `floorplan-${stamp}.dxf`, summary };
}
$("btn-dxf").addEventListener("click", () => {
  if (!lastDraw || !shown.length) return;
  const d = buildDxf();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([d.text], { type: "application/dxf" }));
  a.download = d.name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  log(`DXF downloaded: ${d.name} – ${d.summary}`);
});
async function projectRootId() {
  if (projectRoot) return projectRoot;
  await getToken();
  const project = await API.project.getCurrentProject();
  if (!apiBase) apiBase = await resolveRegion(project);
  const proj = await tc(`/projects/${project.id}`);
  projectRoot = proj.rootId || proj.rootFolderId;
  return projectRoot;
}
$("btn-save-tc").addEventListener("click", async () => {
  if (!lastDraw || !shown.length) return;
  const btn = $("btn-save-tc");
  btn.disabled = true; btn.textContent = "Saving…";
  try {
    const d = buildDxf();
    await getToken();
    // next to the source file if it came from Explorer, else the project's top folder
    const folderId = (lastSrc && lastSrc.file && lastSrc.file.folderId) || await projectRootId();
    const where = lastSrc && lastSrc.file ? (lastSrc.file.folder || "/") : "/";
    const form = new FormData();
    form.append("file", new Blob([d.text], { type: "application/dxf" }), d.name);
    const res = await fetch(`${apiBase}/files?parentId=${encodeURIComponent(folderId)}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
    const body = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} ${body.slice(0, 200)}`);
    log(`saved to Connect: Explorer ${where}${d.name} – ${d.summary}`);
    btn.textContent = "Saved ✓";
    setTimeout(() => { btn.textContent = "Save to Connect"; }, 4000);
  } catch (e) {
    log(`ERROR saving to Connect: ${e.message || e}`);
    btn.textContent = "Save to Connect";
    $("run-status").textContent = `Error: couldn't save to Connect – ${e.message || e}`;
  } finally {
    btn.disabled = !lastDraw || !shown.length;
  }
});

// ---------------------------------------------------------------- download the slice as LAS 1.4
// Point format 6 so class codes above 31 (Connect's 200–211) survive; unknown classes are 1.
function writeLas(xy, z, cls) {
  const n = xy.length / 2, hdr = 375, rec = 30;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xy[2 * i], y = xy[2 * i + 1], zz = z[i];
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (zz < minZ) minZ = zz; if (zz > maxZ) maxZ = zz;
  }
  const buf = new ArrayBuffer(hdr + n * rec), dv = new DataView(buf), u8 = new Uint8Array(buf);
  "LASF".split("").forEach((ch, k) => u8[k] = ch.charCodeAt(0));
  dv.setUint16(6, 0x10, true);                       // global encoding: WKT bit (required for formats 6+)
  dv.setUint8(24, 1); dv.setUint8(25, 4);
  const sw = "Floorplan Extraction"; for (let k = 0; k < sw.length; k++) u8[58 + k] = sw.charCodeAt(k);
  dv.setUint16(94, hdr, true); dv.setUint32(96, hdr, true); dv.setUint32(100, 0, true);
  dv.setUint8(104, 6); dv.setUint16(105, rec, true); dv.setUint32(107, 0, true);   // legacy count 0 for format 6
  const sc = 0.0001, ox = Math.floor(minX), oy = Math.floor(minY), oz = Math.floor(minZ);
  dv.setFloat64(131, sc, true); dv.setFloat64(139, sc, true); dv.setFloat64(147, sc, true);
  dv.setFloat64(155, ox, true); dv.setFloat64(163, oy, true); dv.setFloat64(171, oz, true);
  dv.setFloat64(179, maxX, true); dv.setFloat64(187, minX, true); dv.setFloat64(195, maxY, true);
  dv.setFloat64(203, minY, true); dv.setFloat64(211, maxZ, true); dv.setFloat64(219, minZ, true);
  dv.setBigUint64(247, BigInt(n), true); dv.setBigUint64(255, BigInt(n), true);   // point count, first returns
  for (let i = 0, p = hdr; i < n; i++, p += rec) {
    dv.setInt32(p, Math.round((xy[2 * i] - ox) / sc), true);
    dv.setInt32(p + 4, Math.round((xy[2 * i + 1] - oy) / sc), true);
    dv.setInt32(p + 8, Math.round((z[i] - oz) / sc), true);
    dv.setUint8(p + 14, 0x11);                       // return 1 of 1
    dv.setUint8(p + 16, cls ? cls[i] : 1);
  }
  return buf;
}
$("btn-save").addEventListener("click", () => {
  if (!lastCut) return;
  const blob = new Blob([writeLas(lastCut.xy, lastCut.z, lastCut.cls)], { type: "application/octet-stream" });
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
    case "viewer.onPicked": onPick(data); break;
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
    updateRunButton();
  } catch (e) {
    setStatus("Connection failed", "bad");
    log(`Error: ${e.message || e}`);
  }
}
start();

// Classification probe (parked item 10): report which class codes the source carries, so we can
// see in a live run what Connect keeps. Logging only; extraction does not use classes yet.
// Names: LAS standard 0–18; 200–211 as Connect's 3D Viewer lists them for Reality Capture clouds.
const CLASS_NAMES = { 0: "never classified", 1: "unclassified", 2: "ground", 3: "low veg", 4: "medium veg",
  5: "high veg", 6: "building", 7: "noise", 9: "water", 17: "bridge", 18: "high noise",
  200: "other/outside", 201: "floor", 202: "wall", 203: "ceiling", 204: "columns", 205: "beams",
  206: "doors", 207: "noise", 208: "pipes", 211: "temporary" };
function classSummary(counts) {
  const tot = counts.reduce((a, b) => a + b, 0);
  if (!tot) return "none";
  const rows = [];
  counts.forEach((n, c) => { if (n) rows.push([c, n]); });
  rows.sort((a, b) => b[1] - a[1]);
  return rows.map(([c, n]) => `${c}${CLASS_NAMES[c] ? ` ${CLASS_NAMES[c]}` : ""} ${(100 * n / tot).toFixed(n / tot < 0.01 ? 2 : 0)}%`).join(" · ");
}
function logClasses(srcName, cut) {
  if (cut.header) log(`${srcName} file: LAS ${cut.header.version}, point format ${cut.header.fmt}`);
  if (cut.hasClassAttr === false) { log("classes: the tiles have no classification attribute"); return; }
  if (cut.cloudClassCounts) {
    const cc = cut.cloudClassCounts, arr = new Array(256).fill(0);
    if (Array.isArray(cc)) cc.forEach((n, i) => { if (i < 256) arr[i] = +n || 0; });
    else Object.entries(cc).forEach(([k, n]) => { if (+k < 256) arr[+k] = +n || 0; });
    log(`classes in the whole cloud (tile index): ${classSummary(arr)}`);
    if (!arr.some((n) => n)) log(`tile index class counts as stored: ${JSON.stringify(cc).slice(0, 300)}`);
  }
  if (cut.classCounts) log(`classes in the clip box: ${classSummary(Array.from(cut.classCounts))}`);
}
