// Slice viewer test – 3D Viewer extension.
// 1) listens for the viewer's cutting box (section box) and shows it in metres
// 2) shows picked points (to compare viewer and LAS coordinates)
// 3) draws extracted linework as line markups over the scan

const $ = (id) => document.getElementById(id);
let API = null;
let drawnIds = [];
let currentBox = null;   // last cutting box (mm, position = centre)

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
const m = (mm) => (mm / 1000).toFixed(3);

// ---------------------------------------------------------------- cutting box
function showBox(update) {
  const b = update && update.sectionBox;
  if (!b) return;
  if (update.action === "removed") {
    currentBox = null;
    fill("box", [["Status", "cutting box removed"]]);
    return;
  }
  currentBox = b;
  // rotation about Z (from the quaternion), for information
  const yaw = Math.atan2(2 * (b.rotationW * b.rotationZ + b.rotationX * b.rotationY),
                         1 - 2 * (b.rotationY * b.rotationY + b.rotationZ * b.rotationZ)) * 180 / Math.PI;
  // position may be the centre or a corner – both readings shown until we confirm which
  fill("box", [
    ["Action", update.action],
    ["Centre (m)", `${m(b.positionX)}, ${m(b.positionY)}, ${m(b.positionZ)}`],
    ["Size (m)", `${m(b.sizeX)} × ${m(b.sizeY)} × ${m(b.sizeZ)}`],
    ["Slice Z (m)", `${m(b.positionZ - b.sizeZ / 2)} … ${m(b.positionZ + b.sizeZ / 2)}  (${m(b.sizeZ)} thick)`],
    ["X range (m)", `${m(b.positionX - b.sizeX / 2)} … ${m(b.positionX + b.sizeX / 2)}`],
    ["Y range (m)", `${m(b.positionY - b.sizeY / 2)} … ${m(b.positionY + b.sizeY / 2)}`],
    ["Rotation", `${yaw.toFixed(2)}° about Z`],
  ]);
  log(`cutting box ${update.action}: ${JSON.stringify(b)}`);
}

// ---------------------------------------------------------------- picked point
function showPick(d) {
  if (!d || !d.position) return;
  const p = d.position;
  fill("pick", [
    ["Position (raw)", `${p.x.toFixed(3)}, ${p.y.toFixed(3)}, ${p.z.toFixed(3)}`],
    ["Model", d.modelId || "–"],
    ["Point cloud", d.url ? "yes" : "no"],
  ]);
  log(`picked: ${JSON.stringify(d)}`);
}

// ---------------------------------------------------------------- draw lines
const COLOURS = {
  fitted: { r: 26, g: 160, b: 70, a: 255 },
  assumed: { r: 0, g: 166, b: 214, a: 255 },
  isolated: { r: 224, g: 123, b: 0, a: 255 },
  object: { r: 140, g: 86, b: 75, a: 255 },
  proposed: { r: 181, g: 23, b: 158, a: 255 },
  doorway: { r: 214, g: 39, b: 40, a: 255 },
};

$("btn-draw").addEventListener("click", async () => {
  $("btn-draw").disabled = true;
  try {
    const res = await fetch("result-slice1.json");
    const data = await res.json();
    // draw inside the cutting box (mid-height) so the box doesn't clip the lines away
    const zmm = currentBox ? currentBox.positionZ : data.z_m * 1000;
    const all = data.lines.concat(data.proposals);
    const markups = all.map((s) => ({
      start: { positionX: s.p0[0] * 1000, positionY: s.p0[1] * 1000, positionZ: zmm },
      end: { positionX: s.p1[0] * 1000, positionY: s.p1[1] * 1000, positionZ: zmm },
      color: COLOURS[s.kind] || COLOURS.fitted,
    }));
    const added = await API.markup.addLineMarkups(markups);
    drawnIds = drawnIds.concat((added || []).map((a) => a.id).filter((x) => x !== undefined));
    $("draw-status").textContent = `Drew ${markups.length} lines at Z ${m(zmm)} m (${data.lines.length} walls/assumed, ${data.proposals.length} proposals).`;
    log(`addLineMarkups: ${markups.length} sent, ${(added || []).length} returned`);
    $("btn-clear").disabled = false;
  } catch (e) {
    $("draw-status").textContent = `Error: ${e.message || e}`;
    log(`ERROR drawing: ${e.message || e}`);
  } finally {
    $("btn-draw").disabled = false;
  }
});

$("btn-clear").addEventListener("click", async () => {
  try {
    await API.markup.removeMarkups(drawnIds.length ? drawnIds : undefined);
    log(`removed ${drawnIds.length || "all"} markups`);
    drawnIds = [];
    $("draw-status").textContent = "Cleared.";
  } catch (e) {
    log(`ERROR clearing: ${e.message || e}`);
  }
});

// ---------------------------------------------------------------- Connect
function onEvent(event, args) {
  const data = args && args.data;
  switch (event) {
    case "viewer.onSectionBoxChanged": showBox(data); break;
    case "viewer.onPicked": showPick(data); break;
    case "viewer.onSectionPlaneChanged": log(`section plane ${data && data.action}`); break;
    default: break;
  }
}

async function start() {
  if (window.parent === window) {
    setStatus("Not inside Connect", "wait");
    return;
  }
  try {
    API = await TrimbleConnectWorkspace.connect(window.parent, onEvent, 30000);
    setStatus("Connected", "ok");
    log("Connected to the 3D Viewer");
    $("btn-draw").disabled = false;
    try {
      const host = await API.extension.getHost();
      log(`host: ${JSON.stringify(host)}`);
    } catch (_) { /* older viewer */ }
  } catch (e) {
    setStatus("Connection failed", "bad");
    log(`Error: ${e.message || e}`);
  }
}

start();
