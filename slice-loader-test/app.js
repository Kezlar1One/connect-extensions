// Slice loader test – proves an extension can read a point cloud file from the project.
// Steps: access token -> project region -> root folder -> list .las files -> download -> parse -> draw.

const $ = (id) => document.getElementById(id);
let API = null;
let token = null;
let tokenWaiter = null;      // resolves when Connect sends the token after consent
let apiBase = null;          // regional Core API base, e.g. https://app32.connect.trimble.com/tc/api/2.0

function log(msg) {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("log").prepend(li);
}
function setStatus(text, kind) { const el = $("status"); el.textContent = text; el.className = `pill pill-${kind}`; }
function fmtBytes(n) { if (n == null) return "?"; const u = ["B", "KB", "MB", "GB"]; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; }

// ---------------------------------------------------------------- access token
function isToken(v) { return typeof v === "string" && v.length > 40; }

async function getToken() {
  if (token) return token;
  const r = await API.extension.requestPermission("accesstoken");
  if (isToken(r)) { token = r; return token; }
  if (r === "denied") throw new Error("Access was denied in Trimble Connect.");
  log(`requestPermission → ${r}; waiting for you to approve in Connect…`);
  return new Promise((resolve, reject) => {
    tokenWaiter = { resolve, reject };
    setTimeout(() => reject(new Error("Timed out waiting for approval.")), 120000);
  });
}

// ---------------------------------------------------------------- Core API
const FALLBACK_HOSTS = {
  northamerica: "https://app.connect.trimble.com/tc/api/2.0",
  europe: "https://app21.connect.trimble.com/tc/api/2.0",
  unitedkingdom: "https://app22.connect.trimble.com/tc/api/2.0",
  asia: "https://app31.connect.trimble.com/tc/api/2.0",
  australia: "https://app32.connect.trimble.com/tc/api/2.0",
};

async function resolveRegion(project) {
  const loc = String(project.location || "").toLowerCase();
  log(`project location: "${project.location || "(not given)"}"`);
  try {
    const res = await fetch("https://app.connect.trimble.com/tc/api/2.0/regions");
    const regions = await res.json();
    const hit = (Array.isArray(regions) ? regions : []).find((r) => String(r.location || "").toLowerCase() === loc);
    if (hit && hit["tc-api"]) return hit["tc-api"].replace(/\/+$/, "");
    log("regions list didn't match the project location; using fallback table");
  } catch (e) {
    log(`regions lookup failed (${e.message}); using fallback table`);
  }
  return FALLBACK_HOSTS[loc] || FALLBACK_HOSTS.northamerica;
}

async function tc(path) {
  const res = await fetch(`${apiBase}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText} on ${path} ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function listFiles(rootId) {
  const found = [];
  const queue = [{ id: rootId, path: "/" }];
  let folders = 0;
  while (queue.length && folders < 60) {
    const { id, path } = queue.shift();
    folders++;
    const items = await tc(`/folders/${id}/items`);
    for (const it of items) {
      const type = String(it.type || "").toUpperCase();
      if (type === "FOLDER") {
        queue.push({ id: it.id, path: `${path}${it.name}/` });
      } else if (/\.(las|laz|e57|xyz)$/i.test(it.name || "")) {
        found.push({ ...it, folder: path });
      }
    }
  }
  return found;
}

// ---------------------------------------------------------------- LAS parsing
function parseLAS(buf) {
  const dv = new DataView(buf);
  const sig = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (sig !== "LASF") throw new Error("Not a LAS file (missing LASF signature).");
  const vMaj = dv.getUint8(24), vMin = dv.getUint8(25);
  const offset = dv.getUint32(96, true);
  const fmt = dv.getUint8(104) & 0x3f;        // high bits flag compression (LAZ)
  const compressed = (dv.getUint8(104) & 0x80) !== 0;
  const recLen = dv.getUint16(105, true);
  let count = dv.getUint32(107, true);
  if (vMin >= 4 && count === 0) count = Number(dv.getBigUint64(247, true));
  const sx = dv.getFloat64(131, true), sy = dv.getFloat64(139, true), sz = dv.getFloat64(147, true);
  const ox = dv.getFloat64(155, true), oy = dv.getFloat64(163, true), oz = dv.getFloat64(171, true);
  const maxX = dv.getFloat64(179, true), minX = dv.getFloat64(187, true);
  const maxY = dv.getFloat64(195, true), minY = dv.getFloat64(203, true);
  const maxZ = dv.getFloat64(211, true), minZ = dv.getFloat64(219, true);
  if (compressed) throw new Error("This is a compressed (LAZ) file; this test only reads plain LAS.");
  const n = Math.min(count, Math.floor((buf.byteLength - offset) / recLen));
  const xy = new Float64Array(n * 2);
  const z = new Float32Array(n);
  for (let i = 0, p = offset; i < n; i++, p += recLen) {
    xy[2 * i] = dv.getInt32(p, true) * sx + ox;
    xy[2 * i + 1] = dv.getInt32(p + 4, true) * sy + oy;
    z[i] = dv.getInt32(p + 8, true) * sz + oz;
  }
  return { version: `${vMaj}.${vMin}`, fmt, recLen, count, n, xy, z,
           bounds: { minX, maxX, minY, maxY, minZ, maxZ } };
}

function drawPlan(las) {
  const c = $("plan");
  c.hidden = false;
  const ctx = c.getContext("2d");
  const W = c.width, H = c.height, pad = 20;
  const { minX, maxX, minY, maxY } = las.bounds;
  const s = Math.min((W - 2 * pad) / (maxX - minX || 1), (H - 2 * pad) / (maxY - minY || 1));
  // accumulate density per pixel, then draw
  const dens = new Uint32Array(W * H);
  for (let i = 0; i < las.n; i++) {
    const px = Math.floor(pad + (las.xy[2 * i] - minX) * s);
    const py = Math.floor(H - pad - (las.xy[2 * i + 1] - minY) * s);
    if (px >= 0 && px < W && py >= 0 && py < H) dens[py * W + px]++;
  }
  const img = ctx.createImageData(W, H);
  for (let k = 0; k < W * H; k++) {
    const d = dens[k];
    const o = 4 * k;
    if (d) {
      const v = Math.min(255, 90 + 40 * Math.log2(1 + d));
      img.data[o] = v * 0.55; img.data[o + 1] = v * 0.8; img.data[o + 2] = v; img.data[o + 3] = 255;
    } else {
      img.data[o] = 31; img.data[o + 1] = 35; img.data[o + 2] = 41; img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  // 1 m scale bar
  ctx.fillStyle = "#fff";
  ctx.fillRect(pad, H - 12, s, 3);
  ctx.font = "11px sans-serif";
  ctx.fillText("1 m", pad + s + 6, H - 8);
}

// ---------------------------------------------------------------- UI actions
$("btn-list").addEventListener("click", async () => {
  $("btn-list").disabled = true;
  $("list-status").textContent = "Working…";
  try {
    await getToken();
    log("access token received");
    const project = await API.project.getCurrentProject();
    log(`project: ${project.name} (${project.id})`);
    apiBase = await resolveRegion(project);
    log(`Core API: ${apiBase}`);
    const proj = await tc(`/projects/${project.id}`);
    const rootId = proj.rootId || proj.rootFolderId;
    if (!rootId) throw new Error(`no root folder id in project response (keys: ${Object.keys(proj).join(", ")})`);
    log(`root folder: ${rootId}`);
    const files = await listFiles(rootId);
    log(`found ${files.length} point cloud file(s)`);
    const tbody = $("files").querySelector("tbody");
    tbody.innerHTML = "";
    for (const f of files) {
      const tr = document.createElement("tr");
      tr.className = "file";
      tr.innerHTML = `<td></td><td>${fmtBytes(f.size)}</td><td></td>`;
      tr.children[0].textContent = f.name;
      tr.children[2].textContent = f.folder;
      tr.addEventListener("click", () => loadFile(f));
      tbody.append(tr);
    }
    $("files").hidden = files.length === 0;
    $("list-status").textContent = files.length ? "Click a file to load it." : "No .las/.laz/.e57/.xyz files found.";
  } catch (e) {
    $("list-status").textContent = `Error: ${e.message}`;
    log(`ERROR ${e.message}`);
  } finally {
    $("btn-list").disabled = false;
  }
});

async function loadFile(f) {
  $("load-status").textContent = `Getting download link for ${f.name}…`;
  $("stats").textContent = "";
  try {
    const t0 = performance.now();
    const dl = await tc(`/files/fs/${f.id}/downloadurl`);
    const url = dl.url || dl.downloadUrl || dl;
    if (typeof url !== "string") throw new Error(`unexpected download response: ${JSON.stringify(dl).slice(0, 200)}`);
    log("download link received");
    $("load-status").textContent = `Downloading ${f.name}…`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText}`);
    const buf = await res.arrayBuffer();
    const t1 = performance.now();
    log(`downloaded ${fmtBytes(buf.byteLength)} in ${((t1 - t0) / 1000).toFixed(1)} s`);
    if (!/\.las$/i.test(f.name)) throw new Error("Downloaded, but this test only parses .las files.");
    const las = parseLAS(buf);
    const t2 = performance.now();
    const b = las.bounds;
    $("stats").innerHTML =
      `LAS ${las.version}, point format ${las.fmt}, ${las.n.toLocaleString()} points<br>` +
      `X ${b.minX.toFixed(3)} … ${b.maxX.toFixed(3)} &nbsp; Y ${b.minY.toFixed(3)} … ${b.maxY.toFixed(3)} &nbsp; ` +
      `Z ${b.minZ.toFixed(3)} … ${b.maxZ.toFixed(3)}<br>` +
      `download ${((t1 - t0) / 1000).toFixed(1)} s, parse ${((t2 - t1) / 1000).toFixed(2)} s`;
    drawPlan(las);
    $("load-status").textContent = `Loaded ${f.name}.`;
    log(`parsed ${las.n} points`);
  } catch (e) {
    const hint = /Failed to fetch|NetworkError/i.test(e.message)
      ? " (the browser blocked the request – likely a cross-site (CORS) restriction on the download link)" : "";
    $("load-status").textContent = `Error: ${e.message}${hint}`;
    log(`ERROR ${e.message}${hint}`);
  }
}

// ---------------------------------------------------------------- Connect events
function onEvent(event, args) {
  const data = args && args.data;
  if (event === "extension.accessToken") {
    if (isToken(data)) {
      token = data;
      log("access token received from Connect");
      if (tokenWaiter) { tokenWaiter.resolve(token); tokenWaiter = null; }
    } else if (data === "denied" && tokenWaiter) {
      tokenWaiter.reject(new Error("Access was denied in Trimble Connect."));
      tokenWaiter = null;
    }
  }
}

async function start() {
  if (window.parent === window) {
    setStatus("Not inside Connect", "wait");
    $("standalone").hidden = false;
    return;
  }
  try {
    API = await TrimbleConnectWorkspace.connect(window.parent, onEvent, 30000);
    setStatus("Connected", "ok");
    $("btn-list").disabled = false;
    log("Connected to Trimble Connect");
    await API.ui.setMenu({
      title: "Slice loader test",
      icon: "https://kezlar1one.github.io/connect-extensions/slice-loader-test/icon.svg",
      command: "slice_test",
    });
  } catch (e) {
    setStatus("Connection failed", "bad");
    log(`Error: ${e.message || e}`);
  }
}

start();
