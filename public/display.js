// ============================================================================
//  CEBONG RACE — Arena Screen (authoritative race sim)
//  Laptop = the track (cervix -> uterus -> fallopian tube -> egg).
//  Each phone drives one sperm. First to reach the egg fertilizes = winner.
// ============================================================================

const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
ctx.imageSmoothingEnabled = false;

const VW = 480, VH = 270;
canvas.width = VW;
canvas.height = VH;

// Tall vertical world. Start at the bottom, egg at the top.
const WORLD = { w: 480, h: 3200 };
const START_Y = WORLD.h - 120;
const EGG = { x: WORLD.w / 2, y: 120, r: 46 };

// ---- Networking -------------------------------------------------------------
const proto = location.protocol === "https:" ? "wss" : "ws";
const ws = new WebSocket(`${proto}://${location.host}`);
let roomCode = null;

ws.onopen = () => ws.send(JSON.stringify({ t: "host" }));
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.t === "hosted") {
    roomCode = m.code;
    document.getElementById("code").textContent = m.code;
    const playUrl = `${location.protocol}//${location.host}/play`;
    document.getElementById("joinUrl").textContent = playUrl;
    setupShare(playUrl, m.code);
  } else if (m.t === "player_join") {
    addPlayer(m.pid, m.name);
  } else if (m.t === "player_leave") {
    removePlayer(m.pid);
  } else if (m.t === "input") {
    const p = players.get(m.pid);
    if (p) p.input = m.data;
  }
};
function fb(pid, data) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "fb", pid, data }));
}

// ---- Game state -------------------------------------------------------------
const PALETTE = ["#6cf", "#5cff8f", "#ffd15c", "#ff5cd1", "#ff9c5c", "#d15cff", "#5cffe8", "#ff5c5c"];
let colorIdx = 0;

const players = new Map();
const fx = [];
let tick = 0;
let running = false;
let winner = null;       // pid of the sperm that fertilized
let finishOrder = [];     // pids in the order they arrived

// Physics constants
const ACCEL = 0.14;       // per-frame thrust while SWIM held
const BURST = 3.6;        // one-shot impulse
const BURST_CD = 90;      // frames
const DRAG = 0.92;        // velocity decay (fluid resistance)
const MAX_SPD = 3.2;

// Combat constants
const ATTACK_CD = 32;     // frames between attacks
const ATTACK_REACH = 30;  // how far the tail-whip reaches
const ATTACK_DMG = 22;    // damage per hit
const MAX_HP = 100;
const RESPAWN_FRAMES = 150;

function addPlayer(pid, name) {
  const color = PALETTE[colorIdx++ % PALETTE.length];
  players.set(pid, {
    pid, name: (name || "Sperm").slice(0, 10), color,
    x: 80 + Math.random() * (WORLD.w - 160),
    y: START_Y + Math.random() * 40,
    vx: 0, vy: 0,
    facing: -Math.PI / 2,     // pointing up
    burstCd: 0, stun: 0,
    hp: MAX_HP, maxHp: MAX_HP,
    atkCd: 0, atkAnim: 0, invuln: 0,
    dead: false, respawn: 0, kills: 0,
    progress: 0, finished: false, rank: 0,
    input: { mx: 0, my: 0, swim: false, burst: false, atk: false },
    _burst: false, _atk: false,
  });
  renderLobby();
}
function removePlayer(pid) { players.delete(pid); renderLobby(); }

// ---- Track geometry ---------------------------------------------------------
// The tube narrows and widens along its length -> natural obstacles.
// Returns the walkable {left,right} x-range at a given world y.
function trackBounds(y) {
  const cx = WORLD.w / 2;
  // Base half-width breathes along the track using a couple of sine terms.
  let half = 150 + Math.sin(y * 0.004) * 40 + Math.sin(y * 0.011 + 1.3) * 26;
  // Pinch points (tight passages) at specific depths.
  for (const pinch of [2400, 1500, 700]) {
    const d = Math.abs(y - pinch);
    if (d < 160) half -= (160 - d) * 0.55;
  }
  half = Math.max(46, half);
  return { left: cx - half, right: cx + half };
}

// Obstacles laid out along the track (deterministic-ish, seeded per session).
const wbcs = [];     // white blood cells: bounce you back
const currents = []; // fluid zones: push you back down
const acids = [];    // acidic pockets: heavy drag

function buildTrack() {
  wbcs.length = 0; currents.length = 0; acids.length = 0;
  // White blood cells patrolling side to side
  for (let y = 2700; y > 300; y -= 210) {
    const b = trackBounds(y);
    wbcs.push({
      baseX: (b.left + b.right) / 2, y,
      amp: (b.right - b.left) * 0.32,
      phase: Math.random() * Math.PI * 2,
      spd: 0.01 + Math.random() * 0.015,
      r: 20 + Math.random() * 8,
    });
  }
  // Downward currents (against the racers) in the upper tube - gentle slowdown only
  currents.push({ y0: 1100, y1: 1450, push: 0.05 });
  currents.push({ y0: 500, y1: 780, push: 0.07 });
  // Acid pockets
  acids.push({ x: WORLD.w * 0.32, y: 1900, r: 70 });
  acids.push({ x: WORLD.w * 0.66, y: 980, r: 64 });
}

// ---- Lobby UI ---------------------------------------------------------------
const lobby = document.getElementById("lobby");
const startBtn = document.getElementById("startBtn");
const playersEl = document.getElementById("players");

function renderLobby() {
  playersEl.innerHTML = "";
  for (const p of players.values()) {
    const d = document.createElement("div");
    d.className = "pcard";
    d.style.borderColor = p.color; d.style.color = p.color;
    d.textContent = p.name;
    playersEl.appendChild(d);
  }
  const n = players.size;
  if (n > 0 && !running) { startBtn.disabled = false; startBtn.textContent = `START RACE — ${n} SWIMMER${n > 1 ? "S" : ""}`; }
  else if (!running) { startBtn.disabled = true; startBtn.textContent = "WAITING FOR SWIMMERS…"; }
}

startBtn.onclick = startRace;
function startRace() {
  if (players.size === 0) return;
  buildTrack();
  winner = null; finishOrder = [];
  colorIdx = 0;
  for (const p of players.values()) {
    p.x = 80 + Math.random() * (WORLD.w - 160);
    p.y = START_Y + Math.random() * 40;
    p.vx = 0; p.vy = 0; p.facing = -Math.PI / 2;
    p.burstCd = 0; p.stun = 0; p.progress = 0; p.finished = false; p.rank = 0;
    p.hp = p.maxHp; p.atkCd = 0; p.atkAnim = 0; p.invuln = 0;
    p.dead = false; p.respawn = 0; p.kills = 0;
  }
  running = true;
  lobby.style.display = "none";
  fx.push({ type: "banner", text: "GO!", life: 70 });
}

// ---- Simulation -------------------------------------------------------------
function dist(ax, ay, bx, by) { return Math.hypot(ax - bx, ay - by); }

function update() {
  tick++;
  if (!running) return;

  // Move white blood cells
  for (const w of wbcs) w.x = w.baseX + Math.sin(tick * w.spd + w.phase) * w.amp;

  for (const p of players.values()) {
    if (p.finished) continue;

    // Dead sperm: count down to respawn near the back of the pack
    if (p.dead) {
      p.respawn--;
      if (p.respawn <= 0) {
        p.dead = false;
        p.hp = p.maxHp;
        // Respawn a bit behind the current field so it's a setback, not a reset
        let backY = START_Y;
        for (const q of players.values()) if (!q.dead && q.y > backY) backY = q.y;
        p.y = Math.min(WORLD.h - 30, backY + 60);
        p.x = WORLD.w / 2 + (Math.random() * 80 - 40);
        p.vx = 0; p.vy = 0; p.invuln = 90;
        fb(p.pid, { event: "respawn" });
      }
      continue;
    }

    const inp = p.input || {};

    if (p.stun > 0) p.stun--;
    if (p.burstCd > 0) p.burstCd--;
    if (p.atkCd > 0) p.atkCd--;
    if (p.atkAnim > 0) p.atkAnim--;
    if (p.invuln > 0) p.invuln--;

    // Steering: analog sets facing direction
    const mag = Math.hypot(inp.mx || 0, inp.my || 0);
    if (mag > 0.2) p.facing = Math.atan2(inp.my, inp.mx);

    if (p.stun === 0) {
      // Forward thrust — analog: shake intensity (thrust 0..1.4) or SWIM button (=1)
      const thrust = inp.thrust != null ? inp.thrust : (inp.swim ? 1 : 0);
      if (thrust > 0.03) {
        p.vx += Math.cos(p.facing) * ACCEL * thrust;
        p.vy += Math.sin(p.facing) * ACCEL * thrust;
      }
      // BURST -> one-shot lunge (edge-triggered)
      if (inp.burst && !p._burst && p.burstCd === 0) {
        p.burstCd = BURST_CD;
        p.vx += Math.cos(p.facing) * BURST;
        p.vy += Math.sin(p.facing) * BURST;
        fx.push({ type: "burst", x: p.x, y: p.y, life: 14, color: p.color });
        fb(p.pid, { event: "burst" });
      }
      // ATTACK -> tail-whip at rivals in front (edge-triggered)
      if (inp.atk && !p._atk && p.atkCd === 0) {
        p.atkCd = ATTACK_CD;
        p.atkAnim = 10;
        const hx = p.x + Math.cos(p.facing) * 12;
        const hy = p.y + Math.sin(p.facing) * 12;
        fx.push({ type: "whip", x: hx, y: hy, dir: p.facing, life: 10, color: p.color });
        let landed = false;
        for (const o of players.values()) {
          if (o === p || o.dead || o.finished || o.invuln > 0) continue;
          if (dist(hx, hy, o.x, o.y) < ATTACK_REACH + 6) {
            // Only hit targets roughly in front (within ~120° arc)
            const ang = Math.atan2(o.y - p.y, o.x - p.x);
            let da = Math.abs(((ang - p.facing + Math.PI) % (Math.PI * 2)) - Math.PI);
            if (da > 1.1) continue;
            o.hp -= ATTACK_DMG;
            const kb = Math.atan2(o.y - p.y, o.x - p.x);
            o.vx += Math.cos(kb) * 3.2; o.vy += Math.sin(kb) * 3.2;
            o.stun = 12;
            landed = true;
            fx.push({ type: "pop", x: o.x, y: o.y, life: 12, color: "#fff" });
            fb(o.pid, { event: "hit", hp: Math.max(0, o.hp) });
            if (o.hp <= 0) {
              o.dead = true;
              o.respawn = RESPAWN_FRAMES;
              p.kills++;
              fx.push({ type: "pop", x: o.x, y: o.y, life: 22, color: o.color });
              fb(o.pid, { event: "killed" });
              fb(p.pid, { event: "kill" });
            }
          }
        }
        if (landed) fb(p.pid, { event: "attack_hit" });
      }
    }
    p._burst = !!inp.burst;
    p._atk = !!inp.atk;

    // Currents push down (backward)
    for (const c of currents) if (p.y > c.y0 && p.y < c.y1) p.vy += c.push;
    // Acid pockets: heavy drag + slow
    let drag = DRAG;
    for (const a of acids) if (dist(p.x, p.y, a.x, a.y) < a.r) drag = 0.8;

    p.vx *= drag; p.vy *= drag;
    // Speed cap
    const sp = Math.hypot(p.vx, p.vy);
    if (sp > MAX_SPD) { p.vx = p.vx / sp * MAX_SPD; p.vy = p.vy / sp * MAX_SPD; }

    p.x += p.vx; p.y += p.vy;

    // White blood cell collision -> bounce back + brief stun
    for (const w of wbcs) {
      if (dist(p.x, p.y, w.x, w.y) < w.r + 8) {
        const a = Math.atan2(p.y - w.y, p.x - w.x);
        p.x = w.x + Math.cos(a) * (w.r + 9);
        p.y = w.y + Math.sin(a) * (w.r + 9);
        p.vx = Math.cos(a) * 2.2; p.vy = Math.sin(a) * 2.2 + 1.0; // knocked back & down
        p.stun = 16;
        fx.push({ type: "pop", x: p.x, y: p.y, life: 12, color: "#fff" });
        fb(p.pid, { event: "block" });
      }
    }

    // Track walls
    const b = trackBounds(p.y);
    if (p.x < b.left) { p.x = b.left; p.vx = Math.abs(p.vx) * 0.3; }
    if (p.x > b.right) { p.x = b.right; p.vx = -Math.abs(p.vx) * 0.3; }
    if (p.y > WORLD.h - 20) { p.y = WORLD.h - 20; p.vy = Math.min(0, p.vy); }

    // Progress + finish check
    p.progress = Math.max(0, Math.min(1, (START_Y - p.y) / (START_Y - EGG.y)));
    if (!winner && dist(p.x, p.y, EGG.x, EGG.y) < EGG.r + 8) {
      p.finished = true;
      winner = p.pid;
      finishOrder.push(p.pid);
      p.rank = 1;
      fx.push({ type: "fertilize", x: EGG.x, y: EGG.y, life: 200, color: p.color });
      fx.push({ type: "banner", text: `${p.name} FERTILIZED!`, life: 240 });
      // Tell everyone the outcome
      for (const q of players.values()) fb(q.pid, { event: q.pid === p.pid ? "win" : "lose" });
      showResults();
    } else if (!p.finished && p.y < EGG.y - EGG.r) {
      // Swam past the egg without entering it — missed. Bounce back to just
      // below the egg so they get another close-range attempt, and tell the
      // phone it whiffed.
      p.y = EGG.y + EGG.r + 40;
      p.x = EGG.x + (Math.random() * 50 - 25);
      p.vx = 0; p.vy = 0; p.stun = 8;
      fx.push({ type: "pop", x: p.x, y: p.y, life: 16, color: "#ff5c5c" });
      fb(p.pid, { event: "miss" });
    }
  }

  for (let i = fx.length - 1; i >= 0; i--) { fx[i].life--; if (fx[i].life <= 0) fx.splice(i, 1); }
}

// ---- Camera (vertical only, follows the leader) -----------------------------
const cam = { y: START_Y - VH / 2 };
function updateCamera() {
  let topY = START_Y;
  for (const p of players.values()) if (p.y < topY) topY = p.y;
  const target = topY - VH * 0.55;
  cam.y += (target - cam.y) * 0.08;
  cam.y = Math.max(0, Math.min(WORLD.h - VH, cam.y));
}

// ---- Rendering --------------------------------------------------------------
function draw() {
  // Fleshy gradient background
  const g = ctx.createLinearGradient(0, 0, 0, VH);
  g.addColorStop(0, "#3a0f22"); g.addColorStop(1, "#1c0812");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, VW, VH);

  const toY = (wy) => Math.round(wy - cam.y);

  // Track walls (fill outside the tube dark)
  ctx.fillStyle = "#160610";
  for (let sy = 0; sy < VH; sy += 2) {
    const wy = cam.y + sy;
    const b = trackBounds(wy);
    ctx.fillRect(0, sy, b.left, 2);
    ctx.fillRect(b.right, sy, VW - b.right, 2);
  }
  // Wall edges
  ctx.strokeStyle = "#7a2a44"; ctx.lineWidth = 2;
  ctx.beginPath();
  for (let sy = 0; sy <= VH; sy += 4) {
    const b = trackBounds(cam.y + sy);
    if (sy === 0) { ctx.moveTo(b.left, sy); } else ctx.lineTo(b.left, sy);
  }
  ctx.stroke();
  ctx.beginPath();
  for (let sy = 0; sy <= VH; sy += 4) {
    const b = trackBounds(cam.y + sy);
    if (sy === 0) { ctx.moveTo(b.right, sy); } else ctx.lineTo(b.right, sy);
  }
  ctx.stroke();

  // Current zones (flowing arrows downward)
  for (const c of currents) {
    for (let y = c.y0; y < c.y1; y += 26) {
      const sy = toY((y + (tick * 1.5) % 26));
      if (sy < -10 || sy > VH + 10) continue;
      ctx.strokeStyle = "rgba(120,180,255,.25)"; ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(VW * 0.3, sy); ctx.lineTo(VW * 0.5, sy + 8); ctx.lineTo(VW * 0.7, sy);
      ctx.stroke();
    }
  }

  // Acid pockets
  for (const a of acids) {
    const sy = toY(a.y);
    if (sy < -a.r || sy > VH + a.r) continue;
    ctx.fillStyle = "rgba(120,255,90,.16)";
    ctx.beginPath(); ctx.arc(a.x, sy, a.r, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "rgba(150,255,120,.5)";
    ctx.beginPath(); ctx.arc(a.x, sy, a.r, 0, Math.PI * 2); ctx.stroke();
  }

  // White blood cells
  for (const w of wbcs) {
    const sy = toY(w.y);
    if (sy < -w.r || sy > VH + w.r) continue;
    ctx.fillStyle = "#f2f2f7";
    ctx.beginPath(); ctx.arc(w.x, sy, w.r, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#c9c9e0"; // nucleus
    ctx.beginPath(); ctx.arc(w.x, sy, w.r * 0.45, 0, Math.PI * 2); ctx.fill();
    // spikes
    ctx.strokeStyle = "#f2f2f7"; ctx.lineWidth = 2;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + w.phase;
      ctx.beginPath();
      ctx.moveTo(w.x + Math.cos(a) * w.r, sy + Math.sin(a) * w.r);
      ctx.lineTo(w.x + Math.cos(a) * (w.r + 4), sy + Math.sin(a) * (w.r + 4));
      ctx.stroke();
    }
  }

  // The egg (finish) — pulsing
  const eggSy = toY(EGG.y);
  if (eggSy < VH + EGG.r + 40) {
    const pulse = EGG.r + Math.sin(tick * 0.08) * 3;
    // corona
    ctx.strokeStyle = "rgba(255,209,92,.35)"; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(EGG.x, eggSy, pulse + 12, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = winner ? "#ff8fce" : "#ffd15c";
    ctx.beginPath(); ctx.arc(EGG.x, eggSy, pulse, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = winner ? "#ff6cb8" : "#ffb84d";
    ctx.beginPath(); ctx.arc(EGG.x, eggSy, pulse * 0.6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#fff6"; // shine
    ctx.beginPath(); ctx.arc(EGG.x - pulse * 0.3, eggSy - pulse * 0.3, pulse * 0.18, 0, Math.PI * 2); ctx.fill();
  }

  // Sperm
  for (const p of players.values()) {
    const sy = toY(p.y);
    if (sy < -30 || sy > VH + 30) continue;
    drawSperm(p, p.x, sy);
  }

  // FX
  for (const f of fx) {
    if (f.type === "burst") {
      const r = (14 - f.life) * 2.5;
      ctx.strokeStyle = f.color; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(f.x, toY(f.y), r, 0, Math.PI * 2); ctx.stroke();
    } else if (f.type === "pop") {
      const r = 14 - f.life;
      ctx.strokeStyle = f.color; ctx.lineWidth = 2;
      ctx.strokeRect(f.x - r, toY(f.y) - r, r * 2, r * 2);
    } else if (f.type === "whip") {
      const sy = toY(f.y);
      ctx.strokeStyle = f.color; ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(f.x, sy, ATTACK_REACH * (1 - f.life / 10), f.dir - 0.9, f.dir + 0.9);
      ctx.stroke();
    } else if (f.type === "fertilize") {
      const r = (200 - f.life) * 1.2;
      ctx.strokeStyle = f.color; ctx.lineWidth = 3; ctx.globalAlpha = Math.max(0, f.life / 200);
      ctx.beginPath(); ctx.arc(f.x, toY(f.y), r, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 1;
    } else if (f.type === "banner") {
      ctx.fillStyle = "#ffd15c"; ctx.font = "18px 'Courier New'"; ctx.textAlign = "center";
      ctx.globalAlpha = Math.min(1, f.life / 40);
      ctx.fillText(f.text, VW / 2, 40);
      ctx.globalAlpha = 1; ctx.textAlign = "left";
    }
  }

  // Off-screen bottom indicators for trailing swimmers
  for (const p of players.values()) {
    if (p.finished) continue;
    const sy = toY(p.y);
    if (sy > VH + 20) {
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.moveTo(p.x, VH - 4); ctx.lineTo(p.x - 5, VH - 12); ctx.lineTo(p.x + 5, VH - 12);
      ctx.fill();
    }
  }
}

function drawSperm(p, x, y) {
  // Dead: draw a faded husk drifting down until respawn
  if (p.dead) {
    ctx.globalAlpha = 0.4;
    ctx.fillStyle = "#666";
    ctx.beginPath(); ctx.ellipse(x, y, 6, 4, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#888"; ctx.font = "6px 'Courier New'"; ctx.textAlign = "center";
    ctx.fillText("K.O. " + Math.ceil(p.respawn / 60) + "s", x, y - 10);
    ctx.textAlign = "left"; ctx.globalAlpha = 1;
    return;
  }

  const wob = Math.sin(tick * 0.5 + x) * 0.5;
  const a = p.facing + (p.stun > 0 ? wob * 2 : wob * 0.4);
  const blink = (p.invuln > 0 && Math.floor(tick / 3) % 2 === 0);

  ctx.globalAlpha = blink ? 0.35 : 1;
  // Tail (wiggling segments behind)
  ctx.strokeStyle = p.color; ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x, y);
  const tailLen = 14;
  for (let i = 1; i <= 5; i++) {
    const t = i / 5;
    const wiggle = Math.sin(tick * 0.4 - i) * 4 * t;
    const bx = x - Math.cos(a) * tailLen * t + Math.cos(a + Math.PI / 2) * wiggle;
    const by = y - Math.sin(a) * tailLen * t + Math.sin(a + Math.PI / 2) * wiggle;
    ctx.lineTo(bx, by);
  }
  ctx.stroke();
  // Attack lunge: a bright jab extending from the head
  if (p.atkAnim > 0) {
    const reach = ATTACK_REACH * (p.atkAnim / 10);
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(x + Math.cos(a) * 6, y + Math.sin(a) * 6);
    ctx.lineTo(x + Math.cos(a) * reach, y + Math.sin(a) * reach);
    ctx.stroke();
  }
  // Head
  ctx.fillStyle = p.stun > 0 && Math.floor(tick / 3) % 2 ? "#fff" : p.color;
  ctx.beginPath();
  ctx.ellipse(x, y, 6, 4, a, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;

  // HP bar above the head
  if (p.hp < p.maxHp) {
    ctx.fillStyle = "#000";
    ctx.fillRect(x - 8, y - 16, 16, 3);
    ctx.fillStyle = p.hp > p.maxHp * 0.3 ? "#2ecc71" : "#ff5c5c";
    ctx.fillRect(x - 8, y - 16, 16 * (p.hp / p.maxHp), 3);
  }
  // Name
  ctx.fillStyle = p.color; ctx.font = "6px 'Courier New'"; ctx.textAlign = "center";
  ctx.fillText(p.name, x, y - 20);
  ctx.textAlign = "left";
}

// ---- HUD: race positions ----------------------------------------------------
const hudEl = document.getElementById("hud");
const leaderEl = document.getElementById("leader");
const leaderRowsEl = document.getElementById("leaderRows");
function renderHud() {
  if (!running) { hudEl.innerHTML = ""; leaderEl.style.display = "none"; return; }
  const list = [...players.values()].sort((a, b) => b.progress - a.progress);
  hudEl.innerHTML = "";
  list.forEach((p, i) => {
    const d = document.createElement("div");
    d.className = "phud";
    d.style.borderColor = p.color;
    const pct = Math.round(p.progress * 100);
    const tag = p.finished ? "🏆" : `#${i + 1}`;
    d.innerHTML =
      `<div class="nm" style="color:${p.color}">${tag} ${p.name}</div>
       <div class="bar"><i class="xpf" style="width:${pct}%;background:${p.color}"></i></div>`;
    hudEl.appendChild(d);
  });

  // Right-side leaderboard: who's closest to the egg
  leaderEl.style.display = "block";
  leaderRowsEl.innerHTML = "";
  list.forEach((p, i) => {
    const pct = Math.round(p.progress * 100);
    const medal = i === 0 ? "🥇" : i === 1 ? "🥈" : i === 2 ? "🥉" : `#${i + 1}`;
    const row = document.createElement("div");
    row.className = "lrow" + (i === 0 ? " p1" : "");
    row.innerHTML =
      `<span class="lrank">${p.finished ? "🏆" : medal}</span>
       <span class="ldot" style="background:${p.color}"></span>
       <span class="lname" style="color:${p.color}">${p.name}</span>
       <span class="lpct">${pct}%</span>`;
    leaderRowsEl.appendChild(row);
  });
}

// ---- Share link -------------------------------------------------------------
function setupShare(playUrl, code) {
  const btn = document.getElementById("shareBtn");
  const msg = document.getElementById("shareMsg");
  // URL carries the code so scanning drops the player straight into the game.
  const joinUrl = `${playUrl}?code=${code}`;
  const text = `Ikutan Cebong Race! Buka ${joinUrl}`;

  // Render the QR (encodes the code-carrying URL) using the vendored library.
  try {
    const qr = qrcode(0, "M");        // type auto, medium error correction
    qr.addData(joinUrl);
    qr.make();
    // Scale so the QR fills the 180px img crisply.
    const img = document.getElementById("qr");
    img.src = qr.createDataURL(6, 8);
  } catch (e) {
    // If the QR lib failed to load, just hide the QR block — link still works.
    const w = document.getElementById("qrWrap");
    if (w) w.style.display = "none";
  }

  btn.onclick = async () => {
    // Native share sheet on mobile/supported browsers; clipboard fallback otherwise.
    try {
      if (navigator.share) {
        await navigator.share({ title: "Cebong Race", text, url: joinUrl });
        return;
      }
    } catch { /* user cancelled share — fall through to clipboard */ }
    try {
      await navigator.clipboard.writeText(text);
      msg.textContent = "✓ Link tersalin ke clipboard!";
    } catch {
      msg.textContent = joinUrl;
    }
    setTimeout(() => { msg.textContent = ""; }, 3000);
  };
}

// ---- Results overlay --------------------------------------------------------
function showResults() {
  const w = players.get(winner);
  const banner = document.getElementById("resultBanner");
  banner.style.display = "flex";
  banner.querySelector("#rTitle").textContent = "FERTILIZED!";
  banner.querySelector("#rWho").textContent = w ? w.name + " made it in" : "";
  banner.querySelector("#rWho").style.color = w ? w.color : "#fff";
}
document.getElementById("againBtn").onclick = () => {
  document.getElementById("resultBanner").style.display = "none";
  startRace();
};

// ---- Per-player view streaming ----------------------------------------------
// Each phone shows a small window of the world centered on its own sperm.
// We send a compact snapshot: nearby entities in that player's local frame.
const VIEW_R = 150; // world radius the phone can see around its swimmer
function streamViews() {
  if (!running) return;
  for (const p of players.values()) {
    // Entities within view radius, positions relative to this player.
    const others = [];
    for (const o of players.values()) {
      if (o === p) continue;
      if (Math.abs(o.x - p.x) > VIEW_R || Math.abs(o.y - p.y) > VIEW_R) continue;
      others.push({ x: Math.round(o.x - p.x), y: Math.round(o.y - p.y),
        c: o.color, d: o.dead ? 1 : 0, f: +o.facing.toFixed(2) });
    }
    const obs = [];
    for (const w of wbcs) {
      if (Math.abs(w.x - p.x) > VIEW_R || Math.abs(w.y - p.y) > VIEW_R) continue;
      obs.push({ x: Math.round(w.x - p.x), y: Math.round(w.y - p.y), r: Math.round(w.r), t: "w" });
    }
    for (const a of acids) {
      if (Math.abs(a.x - p.x) > VIEW_R + a.r || Math.abs(a.y - p.y) > VIEW_R + a.r) continue;
      obs.push({ x: Math.round(a.x - p.x), y: Math.round(a.y - p.y), r: Math.round(a.r), t: "a" });
    }
    for (const c of currents) {
      if (p.y < c.y0 - VIEW_R || p.y > c.y1 + VIEW_R) continue;
      obs.push({ y0: c.y0, y1: c.y1, push: c.push, t: "c" });
    }
    // Wall x-offsets at this player's depth, and egg direction if near/ahead.
    const b = trackBounds(p.y);
    const eggDy = EGG.y - p.y, eggDx = EGG.x - p.x;
    fb(p.pid, { event: "view", v: {
      me: { c: p.color, f: +p.facing.toFixed(2), hp: Math.round(p.hp), max: p.maxHp,
            dead: p.dead ? 1 : 0, stun: p.stun > 0 ? 1 : 0, atk: p.atkAnim > 0 ? 1 : 0,
            burstCd: p.burstCd, prog: +p.progress.toFixed(2), kills: p.kills },
      wallL: Math.round(b.left - p.x), wallR: Math.round(b.right - p.x),
      egg: { dx: Math.round(eggDx), dy: Math.round(eggDy), r: EGG.r, win: winner ? 1 : 0 },
      others, obs,
    }});
  }
}

// ---- Main loop --------------------------------------------------------------
function loop() {
  update();
  updateCamera();
  draw();
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
setInterval(() => { if (running) renderHud(); }, 200);
// Stream the mini-view to phones ~15x/sec (light on bandwidth).
setInterval(streamViews, 66);
