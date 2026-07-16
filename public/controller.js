// ============================================================================
//  CEBONG RACE — Phone Controller
//  Pure input device. Streams steering + SWIM/BURST state to the arena screen.
// ============================================================================

const proto = location.protocol === "https:" ? "wss" : "ws";
const ws = new WebSocket(`${proto}://${location.host}`);
let pid = null;
let joined = false;

// Local input state, streamed to the screen at a fixed tick rate.
const input = { mx: 0, my: 0, thrust: null, swim: false, burst: false, atk: false };

// Motion-control state (shake = speed, tilt = steer, jolt = attack)
const motion = {
  active: false,        // sensors granted & delivering data
  thrust: 0,            // 0..1.4 forward speed from shake intensity
  tilt: 0,              // -1..1 left/right from device tilt
  shakeEnergy: 0,       // smoothed acceleration delta
  lastAx: 0, lastAy: 0, lastAz: 0, hasLast: false,
  atkUntil: 0,          // timestamp attack flag stays raised until
  atkCooldown: 0,       // timestamp before which no new jolt-attack fires
  // Diagnostics (shown in the on-screen debug overlay)
  perm: "n/a",          // permission result string
  mCount: 0, oCount: 0, // devicemotion / deviceorientation event counts
  lastD: 0,             // latest raw acceleration delta
  gamma: 0,             // latest raw roll
};

// ---- Join flow --------------------------------------------------------------
const joinEl = document.getElementById("join");
const padEl = document.getElementById("pad");
const codeIn = document.getElementById("codeIn");
const nameIn = document.getElementById("nameIn");
const errEl = document.getElementById("err");

document.getElementById("goBtn").onclick = tryJoin;
codeIn.addEventListener("keydown", (e) => { if (e.key === "Enter") tryJoin(); });

// If the QR/URL carried a code (?code=XXXX), pre-fill it and join automatically.
const urlCode = (new URLSearchParams(location.search).get("code") || "").trim().toUpperCase();
let motionAsked = false;
if (urlCode.length === 4) {
  codeIn.value = urlCode;
  // Join as soon as the socket is ready (auto — no tap needed).
  const autoJoin = () => tryJoin(true);
  if (ws.readyState === ws.OPEN) autoJoin();
  else ws.addEventListener("open", autoJoin, { once: true });
}

function tryJoin(auto) {
  const code = codeIn.value.trim().toUpperCase();
  if (code.length !== 4) { errEl.textContent = "Masukin kode 4 huruf."; return; }
  if (ws.readyState !== ws.OPEN) {
    if (auto) { ws.addEventListener("open", () => tryJoin(true), { once: true }); return; }
    errEl.textContent = "Menyambung… coba lagi."; return;
  }
  errEl.textContent = "";
  // Request motion sensors. iOS 13+ only grants this from a user gesture — on an
  // auto-join (from QR) there's no gesture yet, so the first tap on the pad
  // (see armMotionOnFirstTap) re-attempts it. Android grants without a gesture.
  if (!motionAsked) { motionAsked = true; enableMotion().then(setMotionStatus); }
  ws.send(JSON.stringify({ t: "join", code, name: nameIn.value.trim() || "Cebong" }));
}

// After an auto-join, the first touch anywhere on the controller re-tries the
// motion permission (a real user gesture), so iOS players still get sensors.
function armMotionOnFirstTap() {
  const retry = () => {
    if (!motion.active) enableMotion().then(setMotionStatus);
    padEl.removeEventListener("touchstart", retry);
    padEl.removeEventListener("mousedown", retry);
  };
  padEl.addEventListener("touchstart", retry, { passive: true });
  padEl.addEventListener("mousedown", retry);
}

ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.t === "joined") {
    joined = true;
    pid = m.pid;
    joinEl.style.display = "none";
    padEl.classList.add("on");
    document.getElementById("meName").textContent = nameIn.value.trim() || "Cebong";
    startSending();
    // On auto-join (from QR), iOS needs a real tap to grant motion — arm it.
    if (!motion.active) armMotionOnFirstTap();
  } else if (m.t === "join_err") {
    errEl.textContent = m.reason || "Could not join.";
  } else if (m.t === "room_closed") {
    showBig("SCREEN LEFT");
    joined = false;
  } else if (m.t === "fb") {
    handleFeedback(m.data);
  }
};

ws.onclose = () => { if (joined) showBig("DISCONNECTED"); };

// ---- Feedback from the arena (burst, block, combat, win, lose) --------------
let lastView = null; // most recent mini-view snapshot from the arena
function handleFeedback(d) {
  if (!d) return;
  if (d.event === "view") {
    lastView = d.v;
    return;
  }
  if (d.event === "burst") {
    buzz(20);
  } else if (d.event === "block") {
    buzz([40, 30, 40]);
    flashScreen("#ffffff30");
    showBig("BLOCKED!", 700);
  } else if (d.event === "attack_hit") {
    buzz(15);
  } else if (d.event === "hit") {
    buzz([30, 20, 30]);
    flashScreen("#ff000038");
  } else if (d.event === "kill") {
    buzz([20, 30, 60]);
    showBig("KILL!", 700);
  } else if (d.event === "killed") {
    buzz([80, 40, 80]);
    flashScreen("#ff000050");
    showBig("K.O.");
  } else if (d.event === "respawn") {
    showBig("");
  } else if (d.event === "miss") {
    buzz([50, 30, 50]);
    flashScreen("#ff000038");
    showBig("MELESET!", 1200);
  } else if (d.event === "win") {
    buzz([60, 40, 120]);
    showBig("YOU MADE IT!");
  } else if (d.event === "lose") {
    buzz(40);
    showBig("TOO SLOW");
  }
}

const bigEl = document.getElementById("big");
let bigTimer = null;
function showBig(text, ms) {
  bigEl.textContent = text;
  if (bigTimer) clearTimeout(bigTimer);
  if (text && ms) bigTimer = setTimeout(() => { bigEl.textContent = ""; }, ms);
}
function buzz(pattern) { if (navigator.vibrate) navigator.vibrate(pattern); }
function flashScreen(color) {
  document.body.style.transition = "none";
  document.body.style.background = color;
  setTimeout(() => { document.body.style.background = "#1c0812"; }, 90);
}

// ---- Analog steering (left half, floating) ----------------------------------
const stickZone = document.getElementById("stickZone");
const stickBase = document.getElementById("stickBase");
const stickNub = document.getElementById("stickNub");
const steerHint = document.getElementById("steerHint");
const MAX_R = 52;
let stickId = null, baseX = 0, baseY = 0;

function placeStick(x, y) {
  stickBase.style.left = x + "px"; stickBase.style.top = y + "px";
  stickNub.style.left = x + "px"; stickNub.style.top = y + "px";
  stickBase.style.display = "block"; stickNub.style.display = "block";
  if (steerHint) steerHint.style.display = "none";
}
function moveNub(x, y) {
  let dx = x - baseX, dy = y - baseY;
  const d = Math.hypot(dx, dy);
  if (d > MAX_R) { dx = dx / d * MAX_R; dy = dy / d * MAX_R; }
  stickNub.style.left = (baseX + dx) + "px";
  stickNub.style.top = (baseY + dy) + "px";
  input.mx = dx / MAX_R;
  input.my = dy / MAX_R;
}
function releaseStick() {
  stickId = null;
  input.mx = 0; input.my = 0;
  stickBase.style.display = "none"; stickNub.style.display = "none";
  if (steerHint) steerHint.style.display = "block";
}

stickZone.addEventListener("touchstart", (e) => {
  const t = e.changedTouches[0];
  stickId = t.identifier; baseX = t.clientX; baseY = t.clientY;
  placeStick(baseX, baseY);
  e.preventDefault();
}, { passive: false });

stickZone.addEventListener("touchmove", (e) => {
  for (const t of e.changedTouches) {
    if (t.identifier === stickId) { moveNub(t.clientX, t.clientY); break; }
  }
  e.preventDefault();
}, { passive: false });

function endTouch(e) {
  for (const t of e.changedTouches) {
    if (t.identifier === stickId) { releaseStick(); break; }
  }
}
stickZone.addEventListener("touchend", endTouch);
stickZone.addEventListener("touchcancel", endTouch);

// ---- Action buttons ---------------------------------------------------------
function bindButton(id, key) {
  const el = document.getElementById(id);
  const down = (e) => { input[key] = true; e.preventDefault(); };
  const up = (e) => { input[key] = false; e.preventDefault(); };
  el.addEventListener("touchstart", down, { passive: false });
  el.addEventListener("touchend", up, { passive: false });
  el.addEventListener("touchcancel", up, { passive: false });
  // Mouse fallback for desktop testing
  el.addEventListener("mousedown", down);
  el.addEventListener("mouseup", up);
}
bindButton("bSwim", "swim");
bindButton("bBurst", "burst");
bindButton("bAtk", "atk");

// ---- Motion controls: shake = speed, tilt = steer, jolt = attack ------------
// Tunables (feel free to adjust for your phone).
const SHAKE_GAIN = 0.11;     // how much each unit of shake energy adds to thrust
const SHAKE_DECAY = 0.86;    // per-frame decay of thrust when you stop shaking
const SHAKE_MAX = 1.4;       // cap matches display.js thrust ceiling
const JOLT_THRESH = 22;      // acceleration delta that counts as an attack jolt
const JOLT_MS = 160;         // how long the attack flag stays raised per jolt
const JOLT_COOLDOWN = 320;   // min gap between jolt-attacks
const TILT_RANGE = 35;       // degrees of roll mapped to full left/right steer

function onDeviceMotion(e) {
  motion.mCount++;
  const a = e.accelerationIncludingGravity || e.acceleration;
  if (!a) return;
  const ax = a.x || 0, ay = a.y || 0, az = a.z || 0;
  if (motion.hasLast) {
    // Frame-to-frame acceleration change = shake intensity.
    const d = Math.abs(ax - motion.lastAx) + Math.abs(ay - motion.lastAy) + Math.abs(az - motion.lastAz);
    motion.lastD = d;
    // Smooth it so speed ramps instead of flickering.
    motion.shakeEnergy = motion.shakeEnergy * 0.7 + d * 0.3;
    motion.thrust = Math.min(SHAKE_MAX, motion.thrust * SHAKE_DECAY + motion.shakeEnergy * SHAKE_GAIN);

    // A single sharp jolt (much bigger than ambient shake) triggers an attack.
    const now = perfNow();
    if (d > JOLT_THRESH && now > motion.atkCooldown) {
      motion.atkUntil = now + JOLT_MS;
      motion.atkCooldown = now + JOLT_COOLDOWN;
      buzz(15);
    }
  }
  motion.lastAx = ax; motion.lastAy = ay; motion.lastAz = az; motion.hasLast = true;
  motion.active = true;
}

function onDeviceOrientation(e) {
  motion.oCount++;
  // gamma = left/right roll in degrees (phone held upright, portrait).
  if (e.gamma == null) return;
  motion.gamma = e.gamma;
  motion.tilt = Math.max(-1, Math.min(1, e.gamma / TILT_RANGE));
  motion.active = true;
}

function perfNow() { return (window.performance && performance.now) ? performance.now() : new Date().getTime(); }

// iOS 13+ gates motion behind an explicit permission call from a user gesture.
async function enableMotion() {
  const secure = window.isSecureContext;
  let ok = true;
  let permParts = [];
  try {
    if (typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") {
      const r = await DeviceMotionEvent.requestPermission();
      permParts.push("motion:" + r);
      if (r !== "granted") ok = false;
    } else {
      permParts.push(typeof DeviceMotionEvent !== "undefined" ? "motion:auto" : "motion:MISSING");
    }
    if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
      const r = await DeviceOrientationEvent.requestPermission();
      permParts.push("orient:" + r);
      if (r !== "granted") ok = false;
    } else {
      permParts.push(typeof DeviceOrientationEvent !== "undefined" ? "orient:auto" : "orient:MISSING");
    }
  } catch (err) { ok = false; permParts.push("err:" + (err && err.message ? err.message : err)); }
  motion.perm = (secure ? "" : "INSECURE! ") + permParts.join(" ");
  // Always attach listeners — even if requestPermission wasn't needed (Android),
  // and even if it "failed" so the debug overlay can still show event counts.
  window.addEventListener("devicemotion", onDeviceMotion);
  window.addEventListener("deviceorientation", onDeviceOrientation);
  return ok;
}

const modeEl = document.getElementById("ctrlMode");
function setMotionStatus(ok) {
  // Poll: flip to motion-on the moment real sensor events start arriving.
  let waited = 0;
  const iv = setInterval(() => {
    waited += 250;
    if (motion.active && (motion.mCount > 1 || motion.oCount > 1)) {
      document.body.classList.add("motion-on");
      if (modeEl) modeEl.textContent = "SHAKE to swim · TILT to steer · JOLT to attack";
      clearInterval(iv);
    } else if (waited >= 3000) {
      // No events after 3s — fall back to touch and explain why.
      if (modeEl) {
        modeEl.textContent = motion.perm.startsWith("INSECURE")
          ? "motion blocked (not HTTPS) — use touch"
          : "no motion events — use touch controls";
      }
      clearInterval(iv);
    }
  }, 250);
}

// ---- Debug overlay: tap the "your view" label 3x to toggle ------------------
let dbgOn = false;
const dbgEl = document.getElementById("dbg");
(function initDbgToggle() {
  const label = document.getElementById("viewLabel");
  let taps = 0, ttimer = null;
  if (label) label.addEventListener("click", () => {
    taps++;
    clearTimeout(ttimer);
    ttimer = setTimeout(() => { taps = 0; }, 600);
    if (taps >= 3) { taps = 0; dbgOn = !dbgOn; if (dbgEl) dbgEl.style.display = dbgOn ? "block" : "none"; }
  });
})();
setInterval(() => {
  if (!dbgOn || !dbgEl) return;
  dbgEl.textContent =
    `secure=${window.isSecureContext}\n` +
    `perm=${motion.perm}\n` +
    `motionEvts=${motion.mCount} orientEvts=${motion.oCount}\n` +
    `active=${motion.active}\n` +
    `rawDelta=${motion.lastD.toFixed(1)} gamma=${motion.gamma.toFixed(0)}\n` +
    `thrust=${motion.thrust.toFixed(2)} tilt=${motion.tilt.toFixed(2)}\n` +
    `joined=${joined} ws=${ws.readyState}`;
}, 200);

// ---- Input tick: stream state to the screen ~30x/sec ------------------------
function startSending() {
  setInterval(() => {
    if (!joined || ws.readyState !== ws.OPEN) return;

    // Decay thrust each tick too, so it falls off even between motion events.
    if (motion.active) motion.thrust *= 0.94;

    let mx = input.mx, my = input.my, thrust = null, atk = input.atk;
    if (motion.active) {
      // Steering: tilt sets left/right; bias upward (toward the egg) so the
      // player always has forward drive and just steers side to side.
      mx = motion.tilt;
      my = -0.85;                        // mostly upward
      thrust = Math.min(SHAKE_MAX, motion.thrust);
      atk = input.atk || perfNow() < motion.atkUntil;
    }

    ws.send(JSON.stringify({ t: "input", data: {
      mx: +mx.toFixed(3), my: +my.toFixed(3),
      thrust: thrust != null ? +thrust.toFixed(3) : null,
      swim: input.swim, burst: input.burst, atk: !!atk,
    }}));
  }, 33);
}

// ---- Mini-view renderer: draw the player's own window of the world ----------
const viewCanvas = document.getElementById("view");
const vctx = viewCanvas.getContext("2d");
vctx.imageSmoothingEnabled = false;
const VC = viewCanvas.width;        // internal px (square)
const HALF = VC / 2;
const VIEW_R = 150;                 // must match display.js VIEW_R
const SCALE = HALF / VIEW_R;        // world units -> canvas px
let viewTick = 0;

function renderView() {
  viewTick++;
  // Fleshy backdrop
  vctx.fillStyle = "#2a0812";
  vctx.fillRect(0, 0, VC, VC);
  const v = lastView;
  if (!v) {
    vctx.fillStyle = "#634"; vctx.font = "7px 'Courier New'"; vctx.textAlign = "center";
    vctx.fillText("waiting…", HALF, HALF);
    vctx.textAlign = "left";
    return;
  }

  const sx = (wx) => HALF + wx * SCALE;  // world-relative -> canvas
  const sy = (wy) => HALF + wy * SCALE;

  // Tube walls (vertical lines at wallL / wallR offsets)
  vctx.fillStyle = "#160610";
  const lx = sx(v.wallL), rx = sx(v.wallR);
  if (lx > 0) vctx.fillRect(0, 0, lx, VC);
  if (rx < VC) vctx.fillRect(rx, 0, VC - rx, VC);
  vctx.strokeStyle = "#7a2a44"; vctx.lineWidth = 1;
  vctx.beginPath(); vctx.moveTo(lx, 0); vctx.lineTo(lx, VC);
  vctx.moveTo(rx, 0); vctx.lineTo(rx, VC); vctx.stroke();

  // Obstacles
  for (const o of v.obs) {
    if (o.t === "w") {
      vctx.fillStyle = "#f2f2f7";
      vctx.beginPath(); vctx.arc(sx(o.x), sy(o.y), o.r * SCALE, 0, Math.PI * 2); vctx.fill();
      vctx.fillStyle = "#c9c9e0";
      vctx.beginPath(); vctx.arc(sx(o.x), sy(o.y), o.r * SCALE * 0.45, 0, Math.PI * 2); vctx.fill();
    } else if (o.t === "a") {
      vctx.fillStyle = "rgba(120,255,90,.22)";
      vctx.beginPath(); vctx.arc(sx(o.x), sy(o.y), o.r * SCALE, 0, Math.PI * 2); vctx.fill();
    } else if (o.t === "c") {
      // Draw current zone as wavy horizontal lines (downward flow)
      vctx.fillStyle = "rgba(100,180,255,.12)";
      const top = sy(o.y0 - v.me.y), bot = sy(o.y1 - v.me.y);
      vctx.fillRect(0, Math.max(0, top), VC, Math.min(VC, bot - top));
      vctx.strokeStyle = "rgba(100,180,255,.4)"; vctx.lineWidth = 1;
      const y = (tick * 1.5) % 12;
      for (let ry = -12 + y; ry < VC; ry += 12) {
        if (ry < top || ry > bot) continue;
        vctx.beginPath(); vctx.moveTo(0, ry); vctx.lineTo(VC, ry); vctx.stroke();
      }
    }
  }

  // Egg direction: draw it if within view, else an arrow pointing to it
  const e = v.egg;
  if (Math.abs(e.dx) < VIEW_R + e.r && Math.abs(e.dy) < VIEW_R + e.r) {
    vctx.fillStyle = e.win ? "#ff8fce" : "#ffd15c";
    vctx.beginPath(); vctx.arc(sx(e.dx), sy(e.dy), e.r * SCALE, 0, Math.PI * 2); vctx.fill();
  } else {
    // arrow at edge toward egg
    const ang = Math.atan2(e.dy, e.dx);
    const ax = HALF + Math.cos(ang) * (HALF - 8);
    const ay = HALF + Math.sin(ang) * (HALF - 8);
    vctx.fillStyle = "#ffd15c";
    vctx.save(); vctx.translate(ax, ay); vctx.rotate(ang);
    vctx.beginPath(); vctx.moveTo(6, 0); vctx.lineTo(-4, -4); vctx.lineTo(-4, 4); vctx.fill();
    vctx.restore();
  }

  // Other sperm
  for (const o of v.others) {
    if (o.d) { vctx.fillStyle = "#666"; }
    else { vctx.fillStyle = o.c; }
    vctx.beginPath(); vctx.ellipse(sx(o.x), sy(o.y), 4, 2.5, o.f, 0, Math.PI * 2); vctx.fill();
  }

  // Me (always center), flashing if stunned/attacking
  const me = v.me;
  if (!me.dead) {
    vctx.strokeStyle = me.c; vctx.lineWidth = 1.5;
    // little tail
    vctx.beginPath();
    vctx.moveTo(HALF, HALF);
    vctx.lineTo(HALF - Math.cos(me.f) * 8, HALF - Math.sin(me.f) * 8);
    vctx.stroke();
    if (me.atk) {
      vctx.strokeStyle = "#fff"; vctx.lineWidth = 2;
      vctx.beginPath();
      vctx.moveTo(HALF + Math.cos(me.f) * 4, HALF + Math.sin(me.f) * 4);
      vctx.lineTo(HALF + Math.cos(me.f) * 22, HALF + Math.sin(me.f) * 22);
      vctx.stroke();
    }
    vctx.fillStyle = me.stun && (viewTick % 4 < 2) ? "#fff" : me.c;
    vctx.beginPath(); vctx.ellipse(HALF, HALF, 5, 3.5, me.f, 0, Math.PI * 2); vctx.fill();
  }

  // HUD strip: HP + progress + kills
  vctx.fillStyle = "rgba(0,0,0,.55)"; vctx.fillRect(0, 0, VC, 9);
  vctx.fillStyle = "#2a0818"; vctx.fillRect(2, 2, 40, 5);
  vctx.fillStyle = me.hp > me.max * 0.3 ? "#2ecc71" : "#ff5c5c";
  vctx.fillRect(2, 2, 40 * (me.hp / me.max), 5);
  vctx.fillStyle = "#ffd15c"; vctx.font = "6px 'Courier New'"; vctx.textAlign = "right";
  vctx.fillText(Math.round(me.prog * 100) + "%  K:" + me.kills, VC - 2, 7);
  vctx.textAlign = "left";

  // Burst cooldown pip
  document.getElementById("bBurst").classList.toggle("cool", me.burstCd > 0);
}
setInterval(() => { if (joined) renderView(); }, 50);

// Keep the screen awake where supported
if ("wakeLock" in navigator) {
  const req = () => navigator.wakeLock.request("screen").catch(() => {});
  req();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) req(); });
}
