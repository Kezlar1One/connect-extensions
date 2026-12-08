// Hello World – Trimble Connect project extension
// Uses the Trimble Connect Workspace API, loaded from Trimble's CDN in index.html.

const $ = (id) => document.getElementById(id);
let API = null;

function log(msg) {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("log").prepend(li);
}

function setStatus(text, kind) {
  const el = $("status");
  el.textContent = text;
  el.className = `pill pill-${kind}`;
}

function fillList(id, obj) {
  const dl = $(id);
  dl.innerHTML = "";
  for (const [key, value] of Object.entries(obj || {})) {
    if (value === null || value === undefined || value === "") continue;
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = key;
    dd.textContent = typeof value === "object" ? JSON.stringify(value) : String(value);
    dl.append(dt, dd);
  }
  if (!dl.children.length) dl.innerHTML = "<dt>No data returned</dt>";
}

// ---- Views ---------------------------------------------------------------
const VIEWS = { hello_home: "view-home", hello_token: "view-token", hello_config: "view-settings" };

function showView(command) {
  const target = VIEWS[command] || "view-home";
  for (const id of Object.values(VIEWS)) $(id).hidden = id !== target;
  if (API && command !== "hello_config") API.ui.setActiveMenuItem(command).catch(() => {});
}

// ---- Access token --------------------------------------------------------
function describeToken(value) {
  if (value === "pending") return "Waiting for you to approve access in Trimble Connect…";
  if (value === "denied") return "Access was denied. You can try again.";
  if (typeof value !== "string" || value.length < 20) return `Unexpected response: ${value}`;
  // The token is a JWT; read its expiry without showing the token itself.
  let expiry = "";
  try {
    const payload = JSON.parse(atob(value.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (payload.exp) expiry = `, expires ${new Date(payload.exp * 1000).toLocaleTimeString()}`;
  } catch (_) { /* not a JWT – fine */ }
  return `Token received (${value.length} characters${expiry}). The extension can now call the REST API.`;
}

$("btn-token").addEventListener("click", async () => {
  if (!API) return;
  $("btn-token").disabled = true;
  try {
    const result = await API.extension.requestPermission("accesstoken");
    $("token-result").textContent = describeToken(result);
    log(`requestPermission → ${result === "pending" || result === "denied" ? result : "token"}`);
  } catch (err) {
    $("token-result").textContent = `Error: ${err && err.message ? err.message : err}`;
  } finally {
    $("btn-token").disabled = false;
  }
});

// ---- Events from Trimble Connect ---------------------------------------
function onEvent(event, args) {
  const data = args && args.data;
  switch (event) {
    case "extension.command":
      log(`command: ${data}`);
      showView(data);
      break;
    case "extension.accessToken":
      log("access token event");
      $("token-result").textContent = describeToken(data);
      break;
    case "extension.userSettingsChanged":
      log("user settings changed");
      loadUser();
      break;
    default:
      log(`event: ${event}`);
  }
}

async function loadProject() {
  const project = await API.project.getCurrentProject();
  fillList("project", project);
  log(`project: ${project && project.name}`);
}

async function loadUser() {
  const settings = await API.user.getUserSettings();
  fillList("user", settings);
}

// ---- Start ---------------------------------------------------------------
async function start() {
  if (window.parent === window) {
    setStatus("Not inside Connect", "wait");
    $("standalone").hidden = false;
    log("Page loaded outside Trimble Connect – hosting OK");
    return;
  }
  try {
    API = await TrimbleConnectWorkspace.connect(window.parent, onEvent, 30000);
    setStatus("Connected", "ok");
    log("Connected to Trimble Connect");

    await API.ui.setMenu({
      title: "Hello World",
      icon: "https://kezlar1one.github.io/connect-extensions/hello-world/icon.svg",
      command: "hello_home",
      subMenus: [
        { title: "Project info", command: "hello_home" },
        { title: "Access token test", command: "hello_token" }
      ]
    });
    showView("hello_home");

    await Promise.all([loadProject(), loadUser()]);
  } catch (err) {
    setStatus("Connection failed", "bad");
    log(`Error: ${err && err.message ? err.message : err}`);
  }
}

start();
