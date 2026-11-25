// EBO Desk front end.
// Rust does the Enabot cloud login. This file runs the Agora parts in the webview:
//   RTM (messages)  -> robot commands + telemetry
//   RTC (media)     -> live video (and optional listen)
// Protocol (opcodes, payloads) from https://github.com/Playcolors-co/ha-enabot (MIT).

const { invoke } = window.__TAURI__.core;
const $ = (s) => document.querySelector(s);

// ---- opcodes ----
const OP = {
  HANDSHAKE: 101003, INFO: 101004, HEARTBEAT: 101005, MOVE: 101007,
  TELEMETRY: 101026, GET_SETTINGS: 101027, SETTINGS: 101028,
  SLEEP: 101047, LISTEN: 102001, VOLUME: 102023, NIGHT: 102035,
  QUALITY: 102055, SPEED: 103009, MOVE_MODE: 103011, DOCK: 103043,
  LASER: 103051, SAY: 103501,
  TALK: 102003, ROAM: 101061, AVOID: 103045, MOTION_GET: 103021, MOTION: 103022, MOTION_ECHO: 103024,
  EYES: 104057, ROTATE: 103001, TALK_VOL: 102031,
  IMAGE_STYLE: 102057, SPORTS_REC: 101049, CALL_REC: 103071, UPLOAD_CLOUD: 104099, AI_ASK: 103301,
};
const QUIET = new Set([OP.TELEMETRY, OP.HEARTBEAT, OP.MOVE]);

// ---- state ----
let robots = [];
let robot = null;      // selected robot {id, name}
let sess = null;       // Agora session from Rust
let rtm = null;
let sid = null;
let timers = [];
let telemetry = {}, settings = {};
let listenOn = false;
let laserOn = false;
let gotVideo = false;

// ---------------- helpers ----------------
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("bad", bad);
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), bad ? 6000 : 2500);
}

function log(...a) {
  const el = $("#log");
  const line = new Date().toLocaleTimeString() + "  " + a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  el.textContent = (line + "\n" + el.textContent).slice(0, 20000);
  invoke("write_log", { line: new Date().toISOString() + "  " + a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") }).catch(() => {});
}
const errText = (e) => (e && ((e.code !== undefined ? `[${e.code}] ` : "") + (e.message || e.reason || JSON.stringify(e)))) || String(e);
const seenQuiet = {};

function show(view) {
  $("#view-list").hidden = view !== "list";
  $("#view-drive").hidden = view !== "drive";
  $("#btn-back").hidden = view !== "drive";
  $("#crumbs").textContent = view === "drive" && robot ? robot.name : "";
}

function setConn(state) {
  const p = $("#hud-conn");
  p.classList.toggle("ok", state === "online");
  p.classList.toggle("wait", state === "connecting");
  p.querySelector("b").textContent = state;
}

// ---------------- settings ----------------
async function openSettings(errMsg = "") {
  const s = await invoke("get_settings");
  const f = $("#settings-form");
  f.email.value = s.email || "";
  f.region.value = s.region || "";
  f.host.value = s.host || "";
  f.app_id.value = s.app_id || "";
  f.password.value = ""; f.payload_key.value = ""; f.sign_key.value = "";
  f.password.placeholder = s.has_password ? "(saved - leave empty to keep)" : "required";
  f.payload_key.placeholder = s.has_payload_key ? "(saved - leave empty to keep)" : "required";
  f.sign_key.placeholder = s.has_sign_key ? "(saved - leave empty to keep)" : "required";
  f.sleep_minutes.value = String(sleepMinutes());
  $("#settings-err").textContent = errMsg;
  $("#settings").showModal();
}

$("#settings-form").addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "save") return;
  e.preventDefault();
  const f = e.target;
  localStorage.setItem("sleepMinutes", String(Math.max(0, Number(f.sleep_minutes.value) || 0)));
  try {
    await invoke("save_settings", {
      input: {
        email: f.email.value, region: f.region.value, host: f.host.value, app_id: f.app_id.value,
        password: f.password.value, payload_key: f.payload_key.value, sign_key: f.sign_key.value,
      },
    });
    $("#settings").close();
    await loadRobots();
  } catch (err) {
    $("#settings-err").textContent = String(err);
  }
});

// ---------------- robot list ----------------
async function loadRobots() {
  show("list");
  $("#list-status").textContent = "Logging in…";
  $("#robot-grid").innerHTML = "";
  try {
    const r = await invoke("connect");
    robots = r.robots || [];
    $("#list-status").textContent = robots.length ? "" : "No robots on this account.";
    for (const rb of robots) {
      const b = document.createElement("button");
      b.className = "robot";
      b.innerHTML = `<div class="face"><span></span><span></span></div><b></b><small></small>`;
      b.querySelector("b").textContent = rb.name;
      b.querySelector("small").textContent = `ID ${rb.id}` + (rb.model ? ` · ${rb.model}` : "");
      b.onclick = () => startDrive(rb);
      $("#robot-grid").append(b);
    }
    if (robots.length === 1 && !loadRobots._autoDone) {
      loadRobots._autoDone = true;
      startDrive(robots[0]);
    }
  } catch (err) {
    $("#list-status").textContent = "";
    openSettings(String(err));
  }
}

// ---------------- RTM: commands ----------------
const enc = new TextEncoder();
const dec = new TextDecoder();
let pendingMove = null;
let sendQ = [];
let sending = false;

function send(id, data) {
  if (!rtm || !sess) return;
  const msg = { id, type: 0, timestamp: Date.now() };
  if (sid) msg.sid = sid;
  if (data !== undefined) msg.data = data;
  if (id === OP.MOVE) pendingMove = msg;   // only the newest steering vector matters
  else sendQ.push(msg);
  if (!QUIET.has(id)) log("→", id, data ?? "");
  pump();
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej({ code: "timeout", message: `no answer in ${ms / 1000} s` }), ms))]);

// Publish with a short timeout so one slow send never blocks the others.
function publishRaw(m) {
  const p = rtm.publish(sess.robot_rtm, enc.encode(JSON.stringify(m)), { channelType: "USER" });
  const t = new Promise((_, rej) => setTimeout(() => rej({ code: "timeout", message: "no answer in 4 s" }), 4000));
  return Promise.race([p, t]);
}

async function pump() {
  if (sending) return;
  sending = true;
  try {
    while (rtm && sess && (pendingMove || sendQ.length)) {
      let m;
      if (pendingMove) { m = pendingMove; pendingMove = null; } else m = sendQ.shift();
      try {
        await publishRaw(m);
        robotReachable();
      } catch (e) {
        if (String(e?.code) === "-11033" || /offline/i.test(e?.message || "")) {
          if (robotOnline !== false) log("robot is offline for messages (asleep?) - waking it");
          robotOnline = false;
          sendQ = sendQ.filter((x) => x.id === OP.HANDSHAKE || x.id === OP.SLEEP);
        } else {
          log("publish failed", m.id, errText(e));
        }
      }
    }
  } finally {
    sending = false;
  }
}

// ---- robot presence: the robot can be asleep and not listen to messages yet ----
let robotOnline = null;   // null = unknown, false = offline, true = talking
function startSequence() {
  send(OP.HANDSHAKE, { userId: sess.account });
  send(OP.SLEEP, { isSleeping: false });
  setTimeout(() => { send(OP.GET_SETTINGS); send(OP.MOTION_GET); }, 800);
}
function robotReachable() {
  lastRobotAt = Date.now();
  rejoins = 0;
  if (robotOnline === true) return;
  const wasOffline = robotOnline === false;
  robotOnline = true;
  if (wasOffline) { log("robot is online for messages - sending handshake again"); startSequence(); }
}
// While offline: heartbeat goes direct (not queued) every 2 s, so we notice when it wakes.
async function heartbeat() {
  if (!rtm || !sess) return;
  if (robotOnline === false) {
    try {
      await publishRaw({ id: OP.HEARTBEAT, type: 0, timestamp: Date.now(), ...(sid ? { sid } : {}), data: { state: 0 } });
      robotReachable();
    } catch { /* still asleep */ }
  } else {
    send(OP.HEARTBEAT, { state: 0 });
  }
}

function onRtmMessage(ev) {
  let obj, raw;
  try {
    raw = typeof ev.message === "string" ? ev.message : dec.decode(ev.message);
    obj = JSON.parse(raw);
  } catch {
    log("← (not JSON)", ev.channelType, ev.channelName, ev.publisher, String(raw).slice(0, 200));
    return;
  }
  const id = obj.id, data = obj.data || {};
  if (obj.rsid) sid = obj.rsid;
  robotReachable();
  seenQuiet[id] = (seenQuiet[id] || 0) + 1;
  if (!QUIET.has(id) || seenQuiet[id] <= 2) log("←", id, `[${ev.channelType} from ${ev.publisher}]`, QUIET.has(id) ? obj : data);
  if (id === OP.TELEMETRY) { telemetry = data; renderTelemetry(); }
  else if (id === OP.SETTINGS) { Object.assign(settings, data); renderSettings(); }
  else if (id === OP.MOTION || id === OP.MOTION_ECHO) { Object.assign(settings, data); renderSettings(); }
}

// ---- watchdog: the robot is silent -> rejoin with a fresh cloud session ----
// When the robot is happy it sends 101006 about every second. If it is silent, it does
// not know us: it stops the video after ~5 s and ignores commands. Waiting does not help.
// A fresh cloud session + a new RTC/RTM join wakes it (same as the HA add-on).
let lastRobotAt = 0;
let rejoins = 0;
const SILENT_MS = 10000, MAX_REJOINS = 4;
function robotWatchdog() {
  if (!sess || reconnecting || sleeping) return;
  if (Date.now() - lastRobotAt < SILENT_MS) return;
  if (rejoins >= MAX_REJOINS) {
    $("#video-msg").textContent = "The robot does not answer.\nClose the EBO HOME app on your phone, then press “Wake”.";
    $("#video-msg").hidden = false;
    return;
  }
  rejoins++;
  reconnect(`robot silent for ${SILENT_MS / 1000} s (rejoin ${rejoins}/${MAX_REJOINS})`);
}

// ---------------- connect / disconnect ----------------
let starting = false;
async function startDrive(rb) {
  if (starting) return false;
  starting = true;
  try { return await startDriveInner(rb); } finally { starting = false; }
}
async function startDriveInner(rb) {
  await stopDrive();
  hideSleep();
  markActive();
  robot = rb;
  show("drive");
  setConn("connecting");
  $("#video-msg").textContent = "Connecting…";
  $("#video-msg").hidden = false;
  gotVideo = false;
  telemetry = {}; settings = {};
  try {
    sess = await invoke("robot_session", { robotId: Number(rb.id) });
    sid = sess.sid ?? null;
    log("session", { channel: sess.rtc_channel, rtm_user: sess.rtm_user, robot_rtm: sess.robot_rtm, robot_rtc_uid: sess.robot_rtc_uid, sid });
    robotOnline = null;
    await connectRtm();
    videoStartAt = Date.now(); lastFrameAt = 0;
    await connectVideo();
    setConn("online");
    // Same start sequence as the app / HA add-on.
    startSequence();
    timers.push(setInterval(heartbeat, 2000));
    timers.push(setInterval(driveTick, 100));
    timers.push(setInterval(idleCheck, 5000));
    // Tokens last ~24 h: renew the whole session after 20 h.
    timers.push(setTimeout(() => reconnect("session is 20 h old"), 20 * 3600 * 1000));
    reconnectTries = 0;
    lastRobotAt = Date.now();   // start the silence clock now
    timers.push(setInterval(robotWatchdog, 2000));
    return true;
  } catch (err) {
    setConn("offline");
    $("#video-msg").textContent = "Could not connect:\n" + errText(err);
    log("connect error", errText(err));
    toast("Could not connect: " + (err?.message || err), true);
    return false;
  }
}

// ---------------- auto-reconnect ----------------
let reconnecting = false;
let reconnectTries = 0;
async function reconnect(why) {
  if (reconnecting || !robot || sleeping) return;
  reconnecting = true;
  log("reconnecting:", why);
  toast("Reconnecting...");
  try {
    while (robot && !sleeping) {
      if (await startDrive(robot)) break;
      reconnectTries++;
      const wait = Math.min(60, 5 * 2 ** Math.min(reconnectTries, 4));
      log(`reconnect failed, next try in ${wait} s`);
      $("#video-msg").textContent = `Connection lost. Next try in ${wait} s...`;
      $("#video-msg").hidden = false;
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  } finally {
    reconnecting = false;
  }
}

// ---------------- auto-sleep ----------------
// After N idle minutes we leave the session, so the robot can sleep (saves battery).
let lastActive = Date.now();
let sleeping = false;
function markActive() { lastActive = Date.now(); }
function sleepMinutes() {
  const v = Number(localStorage.getItem("sleepMinutes") ?? 5);
  return Number.isFinite(v) && v >= 0 ? v : 5;
}
async function idleCheck() {
  const m = sleepMinutes();
  if (!m || !sess || sleeping || roamOn || talking) return;
  if (Date.now() - lastActive < m * 60000) return;
  log(`idle for ${m} min - letting the robot sleep`);
  sleeping = true;
  await stopDrive();
  $("#sleep-overlay").hidden = false;
}
function hideSleep() { sleeping = false; $("#sleep-overlay").hidden = true; }
["keydown", "pointerdown", "pointermove", "wheel"].forEach((ev) => window.addEventListener(ev, markActive, { passive: true }));

async function connectRtm() {
  const { RTM } = AgoraRTM;
  rtm = new RTM(sess.app_id, sess.rtm_user, { logLevel: "warn" });
  rtm.addEventListener("message", onRtmMessage);
  const myRtm = rtm;
  rtm.addEventListener("status", (e) => {
    log("rtm status", e.state, e.reason);
    if (rtm === myRtm && (e.state === "FAILED" || (e.state === "DISCONNECTED" && e.reason !== "LOGOUT"))) {
      setTimeout(() => reconnect("message link " + e.state + " " + e.reason), 1000);
    }
  });
  rtm.addEventListener("tokenPrivilegeWillExpire", () => reconnect("message token expires"));
  rtm.addEventListener("presence", (e) => log("rtm presence", e.eventType, e.channelName, e.publisher));
  await rtm.login({ token: sess.rtm_token });
  try {
    await rtm.subscribe(sess.robot_rtm, { withMessage: true, withPresence: true });
  } catch (e) {
    log("rtm subscribe (optional) failed", errText(e));
  }
}

// ---------------- video (native Agora SDK in Rust) ----------------
// Rust joins the RTC channel, decodes the robot's H.265 and sends JPEG frames here.
let videoOn = false;
let lastFrameAt = 0;
let drawing = false;

async function connectVideo() {
  const { Channel } = window.__TAURI__.core;
  const canvas = $("#video-canvas");
  const ctx2d = canvas.getContext("2d");
  const onFrame = new Channel();
  let frames = 0;
  onFrame.onmessage = async (buf) => {
    lastFrameAt = Date.now();
    if (drawing) return;            // drop a frame if the last one is still drawing
    drawing = true;
    try {
      const data = buf instanceof ArrayBuffer ? buf : new Uint8Array(buf).buffer;
      const bmp = await createImageBitmap(new Blob([data], { type: "image/jpeg" }));
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width; canvas.height = bmp.height;
        log("video size", `${bmp.width}x${bmp.height}`);
      }
      ctx2d.drawImage(bmp, 0, 0);
      bmp.close();
      if (++frames === 1) { log("first video frame shown"); gotVideo = true; $("#video-msg").hidden = true; }
    } catch (e) {
      if (frames < 3) log("frame draw failed", errText(e));
    } finally {
      drawing = false;
    }
  };
  const onEvent = new Channel();
  onEvent.onmessage = (msg) => {
    log("video:", msg);
    // sound file finished (713) or failed (714): free the audio track again
    const mix = /^mixing state (\d+)/.exec(msg);
    if (mix) onMixing(Number(mix[1]));
    // "quality <uid> <q>": uid 0 = this PC's download, robot uid = the robot's upload
    const q = /^quality (\d+) (\d+)/.exec(msg);
    if (q && (q[1] === "0" || q[1] === String(sess?.robot_rtc_uid))) {
      quality[q[1] === "0" ? "pc" : "robot"] = Number(q[2]);
      renderQuality();
    }
    const rec = /^recorder state (\d+) reason (\d+)/.exec(msg);
    if (rec) onRecorder(Number(rec[1]), Number(rec[2]));
    // token expiry, or connection state 5 = FAILED
    if (/^token-/.test(msg) || /^connection state 5 /.test(msg)) setTimeout(() => reconnect("video: " + msg), 500);
  };
  log("video join", { uid: sess.rtc_uid });
  await invoke("video_start", {
    appId: sess.app_id, token: sess.rtc_token, channel: sess.rtc_channel, uid: String(sess.rtc_uid),
    onFrame, onEvent,
  });
  videoOn = true;
  // Show a hint when frames stop (robot asleep).
  timers.push(setInterval(() => {
    if (!videoOn) return;
    const stale = lastFrameAt && Date.now() - lastFrameAt > 4000;
    if (stale) { $("#video-msg").textContent = "No video right now (robot asleep?). Try “Wake”."; $("#video-msg").hidden = false; }
    else if (lastFrameAt) $("#video-msg").hidden = true;
    else if (Date.now() - videoStartAt > 15000) { $("#video-msg").textContent = "Connected, waiting for video… Try “Wake”."; }
  }, 1000));
}
let videoStartAt = 0;

async function stopDrive() {
  timers.forEach((t) => { clearInterval(t); clearTimeout(t); });
  timers = [];
  keys.clear(); joyVec = null;
  if (rtm && sess) {
    try { await withTimeout(rtm.publish(sess.robot_rtm, enc.encode(JSON.stringify({ id: OP.MOVE, type: 0, timestamp: Date.now(), sid, data: { lx: 0, ly: 0, rx: 0, ry: 0, buttons: 1 } })), { channelType: "USER" }), 1000); } catch {}
  }
  if (recording) await stopRecording(true);
  quality.robot = quality.pc = 0; renderQuality();
  if (talking) await setTalk(false);
  if (soundPlaying) { soundPlaying = null; renderSounds(); }
  if (videoOn) { videoOn = false; try { await invoke("video_stop"); } catch {} }
  if (rtm) { const old = rtm; rtm = null; try { await withTimeout(old.logout(), 2000); } catch {} }
  sess = null; pendingMove = null; sendQ = []; robotOnline = null;
  { const c = $("#video-canvas"); c.getContext("2d").clearRect(0, 0, c.width, c.height); }
  setConn("offline");
}

// ---------------- driving ----------------
// Vector: ly<0 forward, ly>0 back, rx<0 left, rx>0 right. buttons:1 = dual-stick scheme.
const keys = new Set();
let joyVec = null;
let wasMoving = false;

function currentVector() {
  if (joyVec) return joyVec;
  const boost = keys.has("shift");
  const p = boost ? 100 : 70, t = boost ? 90 : 60;
  let ly = 0, rx = 0;
  if (keys.has("w") || keys.has("arrowup")) ly -= p;
  if (keys.has("s") || keys.has("arrowdown")) ly += p;
  if (keys.has("a") || keys.has("arrowleft")) rx -= t;
  if (keys.has("d") || keys.has("arrowright")) rx += t;
  return { lx: 0, ly, rx, ry: 0 };
}

function driveTick() {
  const v = currentVector();
  const moving = v.ly !== 0 || v.rx !== 0 || v.lx !== 0 || v.ry !== 0;
  if (moving || wasMoving) {
    send(OP.MOVE, { lx: Math.round(v.lx), ly: Math.round(v.ly), rx: Math.round(v.rx), ry: Math.round(v.ry), buttons: 1 });
  }
  wasMoving = moving;
}

const DRIVE_KEYS = new Set(["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright", "shift"]);
function keyActive() {
  return !$("#view-drive").hidden && !$("#settings").open &&
    !(document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName));
}
window.addEventListener("keydown", (e) => {
  if (!keyActive()) return;
  const k = e.key.toLowerCase();
  if (k === " ") { keys.clear(); joyVec = null; e.preventDefault(); return; }
  if (!DRIVE_KEYS.has(k)) return;
  keys.add(k);
  document.querySelector(`kbd[data-k="${k}"]`)?.classList.add("down");
  e.preventDefault();
});
window.addEventListener("keyup", (e) => {
  const k = e.key.toLowerCase();
  keys.delete(k);
  document.querySelector(`kbd[data-k="${k}"]`)?.classList.remove("down");
});
window.addEventListener("blur", () => { keys.clear(); joyVec = null; document.querySelectorAll("kbd.down").forEach((x) => x.classList.remove("down")); });

// on-screen joystick (mouse / touch / pen)
(() => {
  const joy = $("#joy"), knob = $("#joy-knob");
  let id = null;
  const R = 46;
  const move = (e) => {
    const r = joy.getBoundingClientRect();
    let dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    const d = Math.hypot(dx, dy);
    if (d > R) { dx *= R / d; dy *= R / d; }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    joyVec = { lx: 0, ly: (dy / R) * 100, rx: (dx / R) * 80, ry: 0 };
  };
  const end = () => { id = null; joyVec = null; knob.style.transform = ""; joy.classList.remove("active"); };
  joy.addEventListener("pointerdown", (e) => { id = e.pointerId; joy.setPointerCapture(id); joy.classList.add("active"); move(e); });
  joy.addEventListener("pointermove", (e) => { if (e.pointerId === id) move(e); });
  joy.addEventListener("pointerup", end);
  joy.addEventListener("pointercancel", end);
})();

// ---------------- controls ----------------
function seg(sel, onPick) {
  const el = $(sel);
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    setSeg(sel, b.dataset.v);
    onPick(Number(b.dataset.v));
  });
}
function setSeg(sel, v) {
  $(sel).querySelectorAll("button").forEach((b) => b.classList.toggle("on", String(b.dataset.v) === String(v)));
}
function slider(sel, outSel, onCommit) {
  const el = $(sel);
  el.addEventListener("input", () => ($(outSel).textContent = el.value));
  el.addEventListener("change", () => onCommit(Number(el.value)));
}

slider("#speed", "#speed-out", (v) => send(OP.SPEED, { moveSpeed: v }));
slider("#volume", "#volume-out", (v) => send(OP.VOLUME, { playbackVolume: v, isPlaybackMuted: false }));
seg("#move-mode", (v) => send(OP.MOVE_MODE, { moveMode: v }));
seg("#night", (v) => send(OP.NIGHT, { shootMode: v }));
seg("#quality", (v) => send(OP.QUALITY, { videoQuality: v }));

$("#btn-dock").onclick = () => { send(OP.DOCK, { startUp: true }); toast("Going home to the dock"); };
$("#btn-laser").onclick = () => { laserOn = !laserOn; $("#btn-laser").classList.toggle("on", laserOn); send(OP.LASER, { laser: laserOn }); };
// talk: hold the button (or T) to speak through the robot
let talking = false;
async function setTalk(on) {
  if (on === talking) return;
  talking = on;
  $("#btn-talk").classList.toggle("on", on);
  if (sess && !soundPlaying) send(OP.TALK, { type: 1, open: on ? 1 : 0 });
  try { await invoke("video_talk", { on }); }
  catch (e) { log("talk", errText(e)); if (on) toast("Talk failed: " + errText(e), true); talking = false; $("#btn-talk").classList.remove("on"); }
}
{
  const b = $("#btn-talk");
  b.addEventListener("pointerdown", (e) => { b.setPointerCapture(e.pointerId); setTalk(true); });
  b.addEventListener("pointerup", () => setTalk(false));
  b.addEventListener("pointercancel", () => setTalk(false));
}
window.addEventListener("keydown", (e) => { if (e.key.toLowerCase() === "t" && !e.repeat && keyActive()) setTalk(true); });
window.addEventListener("keyup", (e) => { if (e.key.toLowerCase() === "t") setTalk(false); });
window.addEventListener("blur", () => setTalk(false));

// photo
async function takePhoto() {
  try { const d = new Date(), z = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}-${z(d.getMinutes())}-${z(d.getSeconds())}`;
    const p = await invoke("save_photo", { stamp }); toast("Photo saved: " + p); log("photo", p); }
  catch (e) { toast("No photo: " + errText(e), true); }
}
$("#btn-photo").onclick = takePhoto;
window.addEventListener("keydown", (e) => { if (e.key.toLowerCase() === "p" && !e.repeat && keyActive()) takePhoto(); });

// obstacle avoidance + roaming
let roamOn = false;
$("#btn-avoid").onclick = () => {
  const on = !$("#btn-avoid").classList.contains("on");
  $("#btn-avoid").classList.toggle("on", on);
  settings.avoidobstacle = on;
  send(OP.AVOID, { avoidobstacle: on });
};
$("#btn-roam").onclick = () => {
  roamOn = !roamOn;
  $("#btn-roam").classList.toggle("on", roamOn);
  send(OP.ROAM, { isRoamOn: roamOn, sensitivity: 5 });
  toast(roamOn ? "Roaming: EBO drives around by itself" : "Roaming off");
};

$("#sleep-wake").onclick = () => { hideSleep(); if (robot) startDrive(robot); };

$("#btn-wake").onclick = () => {
  // Robot silent: messages cannot reach it, so rejoin. Otherwise a normal wake message.
  if (robot && (!sess || Date.now() - lastRobotAt > 3000)) { rejoins = 0; reconnect("wake button"); }
  else send(OP.SLEEP, { isSleeping: false });
};
$("#btn-sleep").onclick = () => send(OP.SLEEP, { isSleeping: true });
$("#btn-full").onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else $(".stage").requestFullscreen().catch(() => {});
};
$("#btn-listen").onclick = async () => {
  listenOn = !listenOn;
  $("#btn-listen").classList.toggle("on", listenOn);
  if (!recording) send(OP.LISTEN, { type: 1, open: listenOn ? 1 : 0 });
  try { await invoke("video_listen", { on: listenOn }); } catch (e) { log("listen", errText(e)); }
};
$("#say-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = $("#say-text").value.trim();
  if (!t || !sess) return;
  send(OP.SAY, { userId: sess.account, text: t });
  $("#say-text").value = "";
  $("#say-text").blur();
});

// ---------------- rendering ----------------
function renderTelemetry() {
  const b = telemetry.battery || {}, st = telemetry.status || {};
  const pct = b.percentage;
  const batt = $("#hud-batt");
  batt.querySelector("b").textContent = pct == null ? "–" : `${pct}%${b.chargeStatus ? " ⚡" : ""}`;
  batt.classList.toggle("charging", !!b.chargeStatus);
  batt.classList.toggle("low", pct != null && pct < 20 && !b.chargeStatus);
  const w = telemetry.wifiStrength;
  $("#hud-wifi").querySelector("b").textContent = w == null ? "–" : String(w);
  // Only models with a laser (e.g. EBO Air 2) report laserStatus. Hide the button otherwise.
  $("#btn-laser").hidden = st.laserStatus == null;
  if (st.laserStatus != null) { laserOn = !!st.laserStatus; $("#btn-laser").classList.toggle("on", laserOn); }
}

function renderSettings() {
  const s = settings;
  if (s.moveSpeed != null) { $("#speed").value = s.moveSpeed; $("#speed-out").textContent = s.moveSpeed; }
  if (s.playbackVolume != null) { $("#volume").value = s.playbackVolume; $("#volume-out").textContent = s.playbackVolume; }
  if (s.moveMode != null) setSeg("#move-mode", s.moveMode);
  if (s.shootMode != null) setSeg("#night", s.shootMode);
  if (s.videoQuality != null) setSeg("#quality", s.videoQuality);
  if (s.avoidobstacle != null) $("#btn-avoid").classList.toggle("on", !!s.avoidobstacle);
  if (s.talkbackVolume != null) { $("#talkvol").value = s.talkbackVolume; $("#talkvol-out").textContent = s.talkbackVolume; }
  if (s.imageStyle != null) setSeg("#imgstyle", s.imageStyle);
  if (s.sportsRecord != null) $("#sw-sportsrec").checked = !!s.sportsRecord;
  if (s.callAutoRecording != null) $("#sw-callrec").checked = !!s.callAutoRecording;
  if (s.videoUploadCloud != null) $("#sw-cloud").checked = !!s.videoUploadCloud;
}

// ---------------- tabs ----------------
function openTab(name) {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll(".tab-page").forEach((p) => (p.hidden = p.dataset.page !== name));
  try { localStorage.setItem("tab", name); } catch {}
}
$(".tabs").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) openTab(b.dataset.tab); });
try { const t = localStorage.getItem("tab"); if (t && document.querySelector(`.tabs [data-tab="${t}"]`)) openTab(t); } catch {}

// ---------------- more robot settings ----------------
slider("#talkvol", "#talkvol-out", (v) => send(OP.TALK_VOL, { talkbackVolume: v }));
// The robot does not report image style back, so remember the last choice.
seg("#imgstyle", (v) => { settings.imageStyle = v; send(OP.IMAGE_STYLE, { imageStyle: v }); });
$("#sw-sportsrec").onchange = (e) => send(OP.SPORTS_REC, { sportsRecord: e.target.checked });
$("#sw-callrec").onchange = (e) => send(OP.CALL_REC, { callAutoRecording: e.target.checked ? 1 : 0 });
$("#sw-cloud").onchange = (e) => send(OP.UPLOAD_CLOUD, { videoUploadCloud: e.target.checked });
$("#rotate").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b) send(OP.ROTATE, { angle: Number(b.dataset.a) });
});
$("#ask-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("#ask-text").value.trim();
  if (!q || !sess) return;
  send(OP.AI_ASK, { modelType: 0, session: "", question: q, userId: sess.account });
  toast("Asked EBO. It answers out loud.");
  $("#ask-text").value = "";
  $("#ask-text").blur();
});

// ---------------- eyes ----------------
// mode 1 = moving eyes (style 1..6), 2 = clock (style 1..2), 3 = custom (made in the EBO HOME app).
// The robot does not report the eyes back, so we remember the last choice.
const EYES = [
  ...[1, 2, 3, 4, 5, 6].map((n) => ({ mode: 1, style: n, label: `Style ${n}` })),
  { mode: 2, style: 1, label: "Clock 1" }, { mode: 2, style: 2, label: "Clock 2" },
  { mode: 3, style: 1, label: "Custom" },
];
const eyesKey = (e) => `${e.mode}-${e.style}`;
function renderEyes() {
  let cur = null;
  try { cur = localStorage.getItem("eyes"); } catch {}
  const box = $("#eyes");
  box.innerHTML = "";
  for (const e of EYES) {
    const b = document.createElement("button");
    b.className = `eye-tile m${e.mode} s${e.style}` + (cur === eyesKey(e) ? " on" : "");
    b.innerHTML = e.mode === 2 ? `<span class="clock">12:00</span>` : e.mode === 3 ? `<span class="star">★</span>` : `<span class="num">${e.style}</span>`;
    b.append(Object.assign(document.createElement("small"), { textContent: e.label }));
    b.onclick = () => {
      send(OP.EYES, {
        status: 0, mode: e.mode,
        dynamicEyes: { autoFollow: false, styleId: e.mode === 1 ? e.style : 1 },
        timeEyes: { styleId: e.mode === 2 ? e.style : 1 },
        customEyes: { timeStyle: 0 },
      });
      try { localStorage.setItem("eyes", eyesKey(e)); } catch {}
      renderEyes();
    };
    box.append(b);
  }
}
renderEyes();

// ---------------- signal quality (why the video freezes) ----------------
// Agora rates each link every 2 s: 1 excellent, 2 good, 3 poor, 4 bad, 5 very bad, 6 down.
// "robot" = the robot's upload (its Wi-Fi). "pc" = this PC's download.
const quality = { robot: 0, pc: 0 };
const QWORD = ["?", "excellent", "good", "poor", "bad", "very bad", "down"];
function renderQuality() {
  const pill = $("#hud-signal"), worst = Math.max(quality.robot, quality.pc);
  pill.hidden = !worst;
  pill.classList.toggle("ok", worst > 0 && worst <= 2);
  pill.classList.toggle("warn", worst === 3);
  pill.classList.toggle("bad", worst >= 4);
  const who = quality.robot >= quality.pc ? "robot Wi-Fi" : "PC network";
  pill.querySelector("b").textContent = worst <= 2 ? "good" : `${QWORD[worst] || "?"} (${who})`;
  pill.title = `Robot upload: ${QWORD[quality.robot] || "?"}\nPC download: ${QWORD[quality.pc] || "?"}`;
}

// ---------------- record video on this PC (MP4 in Videos\EBO Desk) ----------------
let recording = null; // {path, start}
function stamp() {
  const d = new Date(), z = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}-${z(d.getMinutes())}-${z(d.getSeconds())}`;
}
async function startRecording() {
  if (!sess || recording) return;
  if (!listenOn) send(OP.LISTEN, { type: 1, open: 1 }); // robot mic on, for sound in the video
  try {
    const path = await invoke("record_start", { robotUid: String(sess.robot_rtc_uid), stamp: stamp() });
    recording = { path, start: Date.now() };
    log("recording to", path);
  } catch (e) {
    if (!listenOn) send(OP.LISTEN, { type: 1, open: 0 });
    toast("Recording failed: " + errText(e), true);
  }
  renderRecording();
}
async function stopRecording(quiet = false) {
  if (!recording) return;
  const r = recording;
  recording = null;
  try { await invoke("record_stop"); } catch {}
  if (!listenOn && sess) send(OP.LISTEN, { type: 1, open: 0 });
  if (!quiet) toast("Video saved: " + r.path);
  log("recording saved", r.path);
  renderRecording();
}
function onRecorder(state, reason) {
  // reason 1 = cannot write the file, 2 = no stream, 3 = too long
  if (reason === 1) toast("Recording: cannot write the file", true);
  if (reason === 3 && recording) stopRecording();
}
function renderRecording() {
  $("#btn-record").classList.toggle("on", !!recording);
  $("#btn-record").textContent = recording ? "■ Stop recording" : "● Record video";
  $("#hud-rec").hidden = !recording;
}
setInterval(() => {
  if (!recording) return;
  const s = Math.floor((Date.now() - recording.start) / 1000);
  $("#hud-rec b").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}, 500);
$("#btn-record").onclick = () => (recording ? stopRecording() : startRecording());
window.addEventListener("keydown", (e) => {
  if (e.key.toLowerCase() === "r" && !e.repeat && keyActive()) recording ? stopRecording() : startRecording();
});

// ---------------- my sounds (files on this PC, played on the robot's speaker) ----------------
let soundPlaying = null; // file name
let soundList = [];
async function loadSounds() {
  try { soundList = await invoke("sound_list"); } catch (e) { log("sounds", errText(e)); soundList = []; }
  renderSounds();
}
function renderSounds() {
  const ul = $("#sounds");
  ul.innerHTML = "";
  if (!soundList.length) ul.innerHTML = `<li class="empty">No sounds yet.</li>`;
  for (const n of soundList) {
    const li = document.createElement("li");
    li.classList.toggle("on", soundPlaying === n);
    li.innerHTML = `<button class="play" title="Play on EBO"></button><span></span><button class="del ghost" title="Remove">✕</button>`;
    li.querySelector("span").textContent = n.replace(/\.[^.]+$/, "");
    li.querySelector(".play").textContent = soundPlaying === n ? "■" : "▶";
    li.querySelector(".play").onclick = () => (soundPlaying === n ? stopSound() : playSound(n));
    li.querySelector(".del").onclick = async () => {
      if (soundPlaying === n) await stopSound();
      try { await invoke("sound_delete", { name: n }); } catch (e) { toast(errText(e), true); }
      loadSounds();
    };
    ul.append(li);
  }
  $("#btn-sound-stop").disabled = !soundPlaying;
}
async function playSound(name) {
  if (!sess) { toast("Connect to EBO first", true); return; }
  send(OP.TALK, { type: 1, open: 1 }); // open the robot's speaker for our audio
  try {
    await invoke("sound_play", { name, volume: 100 });
    soundPlaying = name;
    log("sound play", name);
  } catch (e) {
    toast("Could not play: " + errText(e), true);
    if (!talking) send(OP.TALK, { type: 1, open: 0 });
  }
  renderSounds();
}
async function stopSound() {
  try { await invoke("sound_stop"); } catch {}
  if (soundPlaying && !talking && sess) send(OP.TALK, { type: 1, open: 0 });
  soundPlaying = null;
  renderSounds();
}
function onMixing(state) {
  // 713 = finished, 714 = failed
  if (state === 714) toast("Sound could not play (file format?)", true);
  if ((state === 713 || state === 714) && soundPlaying) stopSound();
}
$("#btn-sound-stop").onclick = stopSound;
async function addSoundFiles(files) {
  for (const f of files) {
    try {
      const buf = new Uint8Array(await f.arrayBuffer());
      const name = await invoke("sound_add", buf, { headers: { "x-name": encodeURIComponent(f.name) } });
      toast("Added " + name);
    } catch (e) { toast(errText(e), true); }
  }
  loadSounds();
}
$("#sound-file").onchange = (e) => { addSoundFiles([...e.target.files]); e.target.value = ""; };
{
  const d = $("#drop");
  d.addEventListener("dragover", (e) => { e.preventDefault(); d.classList.add("over"); });
  d.addEventListener("dragleave", () => d.classList.remove("over"));
  d.addEventListener("drop", (e) => { e.preventDefault(); d.classList.remove("over"); addSoundFiles([...e.dataTransfer.files]); });
}
loadSounds();

// ---------------- wiring ----------------
$("#btn-settings").onclick = () => openSettings();
$("#btn-refresh").onclick = () => loadRobots();
$("#btn-back").onclick = async () => { hideSleep(); await stopDrive(); robot = null; show("list"); };
window.addEventListener("beforeunload", () => { stopDrive(); });

(async () => {
  const s = await invoke("get_settings");
  if (!s.email || !s.has_password || !s.has_payload_key || !s.has_sign_key) {
    show("list");
    $("#list-status").textContent = "Open Settings to sign in.";
    openSettings();
  } else {
    loadRobots();
  }
})();
