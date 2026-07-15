import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "public");

// ---- Static file server ----------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".ico": "image/x-icon",
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  if (urlPath === "/") urlPath = "/index.html";
  if (urlPath === "/play") urlPath = "/play.html";
  const filePath = path.join(PUBLIC, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
});

// ---- Rooms ------------------------------------------------------------------
// A room = one big screen (display) + N phones (controllers).
// The display holds the authoritative game sim; phones only stream input.
const rooms = new Map(); // code -> { display: ws|null, controllers: Map<pid, ws> }

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no ambiguous chars
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  } while (rooms.has(code));
  return code;
}

function send(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  ws.meta = { role: null, room: null, pid: null };

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.t) {
      // Display asks for a fresh room code
      case "host": {
        const code = makeCode();
        rooms.set(code, { display: ws, controllers: new Map() });
        ws.meta = { role: "display", room: code, pid: null };
        send(ws, { t: "hosted", code });
        break;
      }

      // Phone joins an existing room
      case "join": {
        const code = (msg.code || "").toUpperCase();
        const room = rooms.get(code);
        if (!room || !room.display) {
          send(ws, { t: "join_err", reason: "Room not found" });
          return;
        }
        const pid = "p" + Math.random().toString(36).slice(2, 8);
        ws.meta = { role: "controller", room: code, pid };
        room.controllers.set(pid, ws);
        send(ws, { t: "joined", code, pid });
        // Tell the display a new player showed up
        send(room.display, { t: "player_join", pid, name: msg.name || "Player" });
        break;
      }

      // Phone streams input -> forward to that room's display
      case "input": {
        const room = rooms.get(ws.meta.room);
        if (room && room.display && ws.meta.pid) {
          send(room.display, { t: "input", pid: ws.meta.pid, data: msg.data });
        }
        break;
      }

      // Display -> phone feedback (haptics, respawn, hp, etc.)
      case "fb": {
        const room = rooms.get(ws.meta.room);
        if (room) {
          const target = room.controllers.get(msg.pid);
          if (target) send(target, { t: "fb", data: msg.data });
        }
        break;
      }

      // Display -> phone per-player render snapshot (mini-view of the game)
      case "view": {
        const room = rooms.get(ws.meta.room);
        if (room) {
          const target = room.controllers.get(msg.pid);
          if (target) send(target, { t: "view", data: msg.data });
        }
        break;
      }
    }
  });

  ws.on("close", () => {
    const { role, room: code, pid } = ws.meta;
    const room = rooms.get(code);
    if (!room) return;
    if (role === "display") {
      // Screen left: tell all phones and tear the room down
      for (const c of room.controllers.values()) send(c, { t: "room_closed" });
      rooms.delete(code);
    } else if (role === "controller" && pid) {
      room.controllers.delete(pid);
      send(room.display, { t: "player_leave", pid });
    }
  });
});

server.listen(PORT, () => {
  console.log(`\n  Second-Screen Brawler running`);
  console.log(`  Screen (laptop):  http://localhost:${PORT}/`);
  console.log(`  Phone (gamepad):  http://<your-lan-ip>:${PORT}/play\n`);
});
