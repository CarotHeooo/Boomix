// Bomix v11 online server for Cloudflare Workers + Durable Objects.
// One Durable Object instance = one game room. The server is authoritative:
// it alone knows when each bomb explodes, validates every pass and skill,
// fills empty seats with bots, and keeps the room in sync for all players.

const MODES = {
  classic:  { target: 5,  maxCap: 10, bombs: 1 },
  team:     { target: 6,  maxCap: 10, bombs: 1 },
  survival: { target: 10, maxCap: 20, bombs: 1 },
  double:   { target: 6,  maxCap: 10, bombs: 2 },
  king:     { target: 5,  maxCap: 10, bombs: 1 },
};
const SKILLS = ["shield", "reverse", "swap", "trap"];
const SKILL_UNLOCK = { shield: 0, reverse: 100, swap: 250, trap: 500 };
const PACES = {
  fast:       { target: 5, fuse: 0.72, botHold: [450, 1500] },
  classic:    { target: 5, fuse: 1,    botHold: [700, 2600] },
  tournament: { target: 6, fuse: 1.12, botHold: [800, 2800] },
};
// Bot character kind by avatarSeed % 4: 0 young male, 1 young female, 2 old male, 3 old female.
const BOT_NAME_POOLS = [
  ["Tiểu Long","A Phong","Lâm Phong","Tử Hạo","Minh Khang","Gia Bảo","Hạo Nhiên","Tuấn Kiệt"],
  ["Mây Hồng","Bé Đào","Sen Ngọc","Tiểu Vy","Ngọc Anh","Mai Chi","Hồng Nhung","Thu Hằng"],
  ["Ông Hạc","Lão Tiên","Cụ Tùng","Ông Bụt","Lão Rùa","Cụ Phong","Ông Thọ","Lão Hạc"],
  ["Bà Sen","Lão Bà","Bà Mây","Cụ Đào","Bà Ngọc","Cụ Mai","Bà Thọ","Cụ Hằng"],
];
const QUICK_POOLS = {
  fast: Array.from({ length: 8 }, (_, i) => "FAST" + String(i + 1).padStart(2, "0")),
  classic: Array.from({ length: 12 }, (_, i) => "QUICK" + String(i + 1).padStart(2, "0")),
  tournament: Array.from({ length: 8 }, (_, i) => "TOUR" + String(i + 1).padStart(2, "0")),
};
const QUICK_ROOMS = [...QUICK_POOLS.fast, ...QUICK_POOLS.classic, ...QUICK_POOLS.tournament];
// Special Durable Object instance that only keeps the public room directory
// shown on the homepage. It is never a playable room.
const DIRECTORY_CODE = "BOMIX-LOBBY"; // <= 12 chars, the room-code limit
const DIRECTORY_TTL_MS = 30 * 60 * 1000;

const now = () => Date.now();
const rand = (min, max) => min + Math.random() * (max - min);
const choice = (arr) => arr[Math.floor(Math.random() * arr.length)];
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const uid = (prefix) => prefix + "-" + Math.random().toString(36).slice(2, 10);
const cleanCode = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 12);
const normalizeName = (v) => String(v || "").toLowerCase().normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d");
function isBadName(v) {
  const compact = normalizeName(v).replace(/[^a-z0-9]/g, "");
  const blocked = ["ditme", "dume", "duma", "vailon", "cailon", "conlon", "concac",
    "caiconcac", "dmm", "dcm", "vkl", "vcl", "fuck", "shit", "bitch", "porno", "xxx"];
  return blocked.some((word) => compact.includes(word));
}
const cleanName = (v) => {
  const name = String(v || "Người chơi").trim().slice(0, 20) || "Người chơi";
  return isBadName(name) ? "Người chơi" : name;
};
const skillUnlocked = (skill, rankPoints) =>
  SKILLS.includes(skill) && (Number(rankPoints) || 0) >= (SKILL_UNLOCK[skill] || 0);
const paceOfCode = (code) => code.startsWith("FAST") ? "fast"
  : code.startsWith("TOUR") ? "tournament" : "classic";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export class BomixRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.code = "";
    this.sessions = new Map(); // ws -> playerId
    this.players = []; // seat order
    this.hostId = null;
    this.phase = "waiting"; // waiting | playing | finished
    this.mode = "classic";
    this.pace = "classic"; // fast | classic | tournament
    this.autoStartTimer = null;
    this.autoStartAt = 0;
    this.maxPlayers = 10;
    this.tournamentTotal = 0;
    this.matchNumber = 0;
    this.round = 0;
    this.bombs = [];
    this.bombTimers = new Map();
    this.botTimer = null;
    this.eventTimer = null;
    this.disconnectTimers = new Map();
    this.guesses = new Map(); // spectatorId -> targetId
    this.cumulative = new Map(); // playerId -> room points (tournament)
    this.participants = new Set();
    this.stats = new Map();
    this.slowUntil = 0;
    this.kingStreak = { id: null, count: 0 };
    this.invitePairs = new Set();
    this.directory = new Map(); // only used by the DIRECTORY_CODE instance
    this.directoryTimer = null;
    this.lastDirectorySyncAt = 0;
    this.lastDirectorySignature = "";
  }

  isDirectoryRoom() { return this.code === DIRECTORY_CODE; }

  roomSummary() {
    const host = this.playerById(this.hostId)
      || this.players.find((p) => !p.isBot && p.connected)
      || this.players.find((p) => !p.isBot) || null;
    return {
      code: this.code,
      phase: this.phase,
      mode: this.mode,
      pace: this.pace,
      isQuick: this.isQuickRoom(),
      version: 11,
      humans: this.players.filter((p) => !p.isBot && p.connected).length,
      players: this.players.length,
      seated: this.players.filter((p) => !p.spectator).length,
      spectators: this.players.filter((p) => p.spectator && !p.isBot && p.connected).length,
      maxPlayers: this.maxPlayers,
      hostName: host ? host.name : "",
      hostAvatarSeed: host ? host.avatarSeed : 3,
      tournamentTotal: this.tournamentTotal,
      matchNumber: this.matchNumber,
      updatedAt: now(),
    };
  }

  pruneDirectory() {
    const cutoff = now() - DIRECTORY_TTL_MS;
    for (const [code, room] of this.directory) {
      if (!room || room.updatedAt < cutoff || room.humans <= 0) this.directory.delete(code);
    }
    if (this.directory.size > 200) {
      const oldest = [...this.directory.values()].sort((a, b) => a.updatedAt - b.updatedAt);
      for (const room of oldest.slice(0, this.directory.size - 200)) this.directory.delete(room.code);
    }
  }

  async handleDirectory(request, url) {
    this.pruneDirectory();
    if (url.pathname.endsWith("/directory/list")) {
      const rooms = [...this.directory.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 60);
      return json({ rooms });
    }
    let body = {};
    try { body = await request.json(); } catch {}
    const code = cleanCode(body.code);
    if (!code || code === DIRECTORY_CODE) return json({ ok: false }, 400);
    if (url.pathname.endsWith("/directory/unregister") || !(Number(body.humans) > 0)) {
      this.directory.delete(code);
      return json({ ok: true });
    }
    this.directory.set(code, {
      code,
      phase: ["waiting", "playing", "finished"].includes(body.phase) ? body.phase : "waiting",
      mode: MODES[body.mode] ? body.mode : "classic",
      pace: PACES[body.pace] ? body.pace : "classic",
      isQuick: !!body.isQuick,
      version: 11,
      humans: clamp(Math.floor(Number(body.humans) || 0), 0, 100),
      players: clamp(Math.floor(Number(body.players) || 0), 0, 120),
      seated: clamp(Math.floor(Number(body.seated) || 0), 0, 100),
      spectators: clamp(Math.floor(Number(body.spectators) || 0), 0, 100),
      maxPlayers: clamp(Math.floor(Number(body.maxPlayers) || 10), 2, 20),
      hostName: body.hostName ? cleanName(body.hostName) : "",
      hostAvatarSeed: clamp(Math.floor(Number(body.hostAvatarSeed) || 3), 0, 99999),
      tournamentTotal: clamp(Math.floor(Number(body.tournamentTotal) || 0), 0, 9),
      matchNumber: clamp(Math.floor(Number(body.matchNumber) || 0), 0, 99),
      updatedAt: now(),
    });
    this.pruneDirectory();
    return json({ ok: true });
  }

  ensureDirectoryHeartbeat(humans) {
    if (humans <= 0) {
      if (this.directoryTimer) { clearTimeout(this.directoryTimer); this.directoryTimer = null; }
      return;
    }
    if (this.directoryTimer) return;
    this.directoryTimer = setTimeout(() => {
      this.directoryTimer = null;
      this.syncDirectory(true);
    }, 20000);
  }

  syncDirectory(force = false) {
    if (this.isDirectoryRoom() || !this.code || !this.env || !this.env.ROOMS) return;
    const summary = this.roomSummary();
    this.ensureDirectoryHeartbeat(summary.humans);
    const signature = [summary.code, summary.phase, summary.mode, summary.pace,
      summary.humans, summary.players, summary.spectators, summary.maxPlayers,
      summary.hostName, summary.hostAvatarSeed, summary.tournamentTotal,
      summary.matchNumber].join("|");
    const t = now();
    if (!force && signature === this.lastDirectorySignature
        && t - this.lastDirectorySyncAt < 15000) return;
    this.lastDirectorySignature = signature;
    this.lastDirectorySyncAt = t;
    try {
      const stub = this.env.ROOMS.get(this.env.ROOMS.idFromName(DIRECTORY_CODE));
      const path = summary.humans > 0 ? "/directory/register" : "/directory/unregister";
      const promise = stub.fetch(new Request(
        "https://room" + path + "?room=" + DIRECTORY_CODE,
        { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(summary) })).catch(() => {});
      if (this.ctx && this.ctx.waitUntil) this.ctx.waitUntil(promise);
    } catch {}
  }

  async fetch(request) {
    const url = new URL(request.url);
    const room = cleanCode(url.searchParams.get("room"));
    if (room) this.code = room;
    if (url.pathname.includes("/directory/")) {
      if (!this.isDirectoryRoom()) return new Response("Not found", { status: 404 });
      return this.handleDirectory(request, url);
    }
    if (url.pathname.endsWith("/status")) {
      return json(this.roomSummary());
    }
    if (this.isDirectoryRoom()) {
      return new Response("Directory is not a playable room", { status: 400 });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    this.sessions.set(server, null);
    server.addEventListener("message", (event) => {
      try { this.handleMessage(server, JSON.parse(event.data)); }
      catch { this.send(server, { type: "error", message: "Tin nhắn không hợp lệ." }); }
    });
    const onClose = () => this.handleDisconnect(server);
    server.addEventListener("close", onClose);
    server.addEventListener("error", onClose);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- messaging ----------
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch {} }
  broadcast(obj) { for (const ws of this.sessions.keys()) this.send(ws, obj); }
  sendToPlayer(id, obj) {
    for (const [ws, pid] of this.sessions) if (pid === id) this.send(ws, obj);
  }
  playerById(id) { return this.players.find((p) => p.id === id) || null; }
  alivePlayers() { return this.players.filter((p) => p.alive && !p.spectator); }

  publicState() {
    const t = now();
    return {
      code: this.code,
      phase: this.phase,
      mode: this.mode,
      pace: this.pace,
      isQuick: this.isQuickRoom(),
      autoStartInMs: Math.max(0, this.autoStartAt - t),
      maxPlayers: this.maxPlayers,
      hostId: this.hostId,
      matchNumber: this.matchNumber,
      tournamentTotal: this.tournamentTotal,
      round: this.round,
      slow: t < this.slowUntil,
      kingStreak: this.kingStreak,
      players: this.players.map((p) => ({
        id: p.id, name: p.name, avatarSeed: p.avatarSeed, skill: p.skill,
        rankPoints: p.rankPoints || 0, isBot: !!p.isBot, connected: !!p.connected,
        ready: !!p.ready, alive: !!p.alive, spectator: !!p.spectator, team: p.team || 0,
        score: this.cumulative.get(p.id) || 0,
        frozenMs: Math.max(0, (p.frozenUntil || 0) - t),
        shieldUsed: !!p.shieldUsed, skillUsed: !!p.skillUsed,
        guessed: this.guesses.has(p.id),
      })),
      bombs: this.bombs.map((b) => ({
        id: b.id, holderId: b.holderId, prevHolderId: b.prevHolderId, type: b.type,
      })),
      standings: [...this.cumulative.entries()]
        .map(([id, points]) => ({ id, name: this.playerById(id)?.name || "Người chơi", points }))
        .sort((a, b) => b.points - a.points),
    };
  }
  broadcastState() {
    this.broadcast({ type: "state", state: this.publicState() });
    this.syncDirectory();
  }
  event(kind, data = {}) { this.broadcast({ type: "event", kind, ...data }); }

  // ---------- joining / leaving ----------
  handleMessage(ws, msg) {
    if (!msg || typeof msg.type !== "string") return;
    if (msg.type === "join") return this.handleJoin(ws, msg);
    const playerId = this.sessions.get(ws);
    const player = playerId ? this.playerById(playerId) : null;
    if (!player) return this.send(ws, { type: "error", message: "Bạn chưa vào phòng." });
    switch (msg.type) {
      case "ready":
        player.ready = !!msg.ready; this.broadcastState(); break;
      case "settings":
        if (player.id === this.hostId && this.phase !== "playing") {
          this.applySettings(msg.settings || {}); this.broadcastState();
        } break;
      case "start":
        if (player.id === this.hostId) this.startMatch();
        else this.send(ws, { type: "error", message: "Chỉ chủ phòng mới bắt đầu được." });
        break;
      case "restart":
        if (player.id === this.hostId && this.phase === "finished") {
          if (this.tournamentTotal > 0 && this.matchNumber >= this.tournamentTotal) {
            this.cumulative.clear(); this.matchNumber = 0;
          }
          this.startMatch();
        } else { player.ready = true; this.broadcastState(); }
        break;
      case "pass": this.passBomb(player, msg.targetId, msg.bombId); break;
      case "skill": this.useSkill(player); break;
      case "guess": this.handleGuess(player, msg.targetId); break;
      case "leave": this.handleLeave(player); break;
      case "ping": this.send(ws, { type: "pong" }); break;
    }
  }

  applySettings(settings) {
    if (MODES[settings.mode]) this.mode = settings.mode;
    if (PACES[settings.pace]) this.pace = settings.pace;
    const cap = MODES[this.mode].maxCap;
    if (Number.isFinite(settings.maxPlayers)) {
      this.maxPlayers = clamp(Math.floor(settings.maxPlayers), 2, cap);
    } else {
      this.maxPlayers = clamp(this.maxPlayers, 2, cap);
    }
    if (Number.isFinite(settings.tournamentTotal)) {
      this.tournamentTotal = clamp(Math.floor(settings.tournamentTotal), 0, 9);
    }
    if (this.pace === "tournament" && this.tournamentTotal < 3) this.tournamentTotal = 3;
  }

  handleJoin(ws, msg) {
    const incoming = msg.player || {};
    const id = String(incoming.id || "").slice(0, 64);
    if (!id) return this.send(ws, { type: "error", message: "Thiếu mã người chơi." });
    if (msg.room) this.code = cleanCode(msg.room) || this.code;
    if (this.isDirectoryRoom()) {
      return this.send(ws, { type: "error", message: "Phòng này không chơi được.", fatal: true });
    }
    if (this.isQuickRoom()) this.pace = paceOfCode(this.code);

    let player = this.playerById(id);
    const isNew = !player;
    if (isNew) {
      const humans = this.players.filter((p) => !p.isBot).length;
      const spectatorSeat = this.phase === "playing";
      if (!spectatorSeat && humans >= this.maxPlayers) {
        return this.send(ws, { type: "error", message: "Phòng đã đầy, hãy chọn phòng khác.", fatal: true });
      }
      if (humans >= this.maxPlayers + 20) {
        return this.send(ws, { type: "error", message: "Phòng đã quá đông.", fatal: true });
      }
      let name = cleanName(incoming.name);
      if (this.players.some((p) => p.name === name)) name = (name + " " + Math.floor(rand(2, 99))).slice(0, 20);
      player = {
        id, name,
        avatarSeed: clamp(Math.floor(Number(incoming.avatarSeed) || 3), 0, 99999),
        skill: skillUnlocked(incoming.skill, incoming.rankPoints) ? incoming.skill : "shield",
        rankPoints: clamp(Math.floor(Number(incoming.rankPoints) || 0), 0, 100000),
        isBot: false, connected: true, ready: false,
        alive: false, spectator: spectatorSeat, team: 0,
        frozenUntil: 0, shieldUsed: false, skillUsed: false, lastPassAt: 0,
      };
      this.players.push(player);
      if (!this.cumulative.has(id)) this.cumulative.set(id, 0);
    } else {
      // Reconnect: same seat, same match state.
      player.connected = true;
      player.name = cleanName(incoming.name || player.name);
      player.avatarSeed = clamp(Math.floor(Number(incoming.avatarSeed) || player.avatarSeed), 0, 99999);
      player.rankPoints = clamp(Math.floor(Number(incoming.rankPoints) || player.rankPoints || 0), 0, 100000);
      if (this.phase !== "playing") {
        player.skill = skillUnlocked(incoming.skill, player.rankPoints) ? incoming.skill : "shield";
      }
      const timer = this.disconnectTimers.get(id);
      if (timer) { clearTimeout(timer); this.disconnectTimers.delete(id); }
    }
    this.sessions.set(ws, id);

    if (!this.hostId || !this.playerById(this.hostId)) {
      this.hostId = id;
      if (msg.create && this.phase === "waiting") this.applySettings(msg.create);
    }
    this.send(ws, { type: "joined", playerId: id, code: this.code, reconnected: !isNew });
    if (!isNew && this.phase === "playing") {
      this.send(ws, { type: "event", kind: "reconnected", message: "Đã kết nối lại vào trận." });
    }
    // Invite reward: both sides get coins once per pair in this room.
    const inviteId = String(msg.inviteId || "").slice(0, 64);
    if (isNew && inviteId && inviteId !== id && this.playerById(inviteId)) {
      const pairKey = inviteId + ">" + id;
      if (!this.invitePairs.has(pairKey)) {
        this.invitePairs.add(pairKey);
        this.sendToPlayer(inviteId, { type: "event", kind: "inviteBonus", coins: 30, message: player.name + " đã vào phòng theo lời mời của bạn." });
        this.send(ws, { type: "event", kind: "inviteBonus", coins: 30, message: "Bạn nhận thưởng mời bạn bè." });
      }
    }
    this.broadcastState();
    this.scheduleQuickAutoStart();
  }

  handleDisconnect(ws) {
    const playerId = this.sessions.get(ws);
    this.sessions.delete(ws);
    if (!playerId) return;
    const stillConnected = [...this.sessions.values()].includes(playerId);
    if (stillConnected) return;
    const player = this.playerById(playerId);
    if (!player || player.isBot) return;
    player.connected = false;
    if (this.hostId === playerId && this.phase !== "playing") this.migrateHost();
    this.broadcastState();
    this.scheduleQuickAutoStart();
    // 30 second grace period to reconnect before penalty / removal.
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(playerId);
      const p = this.playerById(playerId);
      if (!p || p.connected) return;
      if (this.phase === "playing" && p.alive) this.eliminate(p, "quit");
      this.players = this.players.filter((x) => x.id !== playerId);
      if (this.hostId === playerId) this.migrateHost();
      this.broadcastState();
      this.scheduleQuickAutoStart();
    }, 30000);
    this.disconnectTimers.set(playerId, timer);
  }

  handleLeave(player) {
    if (this.phase === "playing" && player.alive) this.eliminate(player, "quit");
    this.players = this.players.filter((p) => p.id !== player.id);
    for (const [ws, pid] of this.sessions) if (pid === player.id) this.sessions.set(ws, null);
    if (this.hostId === player.id) this.migrateHost();
    this.broadcastState();
    this.scheduleQuickAutoStart();
  }

  migrateHost() {
    const next = this.players.find((p) => !p.isBot && p.connected) || this.players.find((p) => !p.isBot);
    this.hostId = next ? next.id : null;
  }

  handleGuess(player, targetId) {
    if (this.phase !== "playing") return;
    if (player.alive) return this.sendToPlayer(player.id, { type: "error", message: "Đang thi đấu thì không đoán được." });
    if (this.alivePlayers().length <= 3) {
      return this.sendToPlayer(player.id, { type: "error", message: "Đã khóa đoán khi còn 3 người." });
    }
    const target = this.playerById(targetId);
    if (!target || !target.alive) return;
    this.guesses.set(player.id, targetId);
    this.sendToPlayer(player.id, { type: "event", kind: "guessLocked", message: "Bạn đoán " + target.name + " thắng." });
    this.broadcastState();
  }

  // ---------- match flow ----------
  startMatch() {
    if (this.phase === "playing") return;
    if (this.autoStartTimer) { clearTimeout(this.autoStartTimer); this.autoStartTimer = null; }
    this.autoStartAt = 0;
    // Late spectators become players; old bots are replaced by fresh fill.
    this.players = this.players.filter((p) => !p.isBot);
    let seated = 0;
    for (const p of this.players) {
      p.spectator = seated >= this.maxPlayers;
      if (!p.spectator) seated++;
      p.ready = false; p.frozenUntil = 0; p.shieldUsed = false; p.skillUsed = false;
    }
    const humans = this.players.filter((p) => !p.spectator).length;
    if (humans === 0) return;
    const modeTarget = MODES[this.mode].target;
    const target = Math.min(this.maxPlayers,
      this.pace === "tournament" ? Math.max(modeTarget, PACES.tournament.target) : modeTarget);
    const usedNames = new Set(this.players.map((p) => p.name));
    const kindCounts = [0, 0, 0, 0];
    this.players.filter((p) => !p.spectator).forEach((p) => {
      kindCounts[Math.abs(Math.floor(Number(p.avatarSeed) || 0)) % 4]++;
    });
    while (this.players.filter((p) => !p.spectator).length < target) {
      const least = Math.min(...kindCounts);
      const kind = choice([0, 1, 2, 3].filter((k) => kindCounts[k] === least));
      kindCounts[kind]++;
      const availableNames = BOT_NAME_POOLS[kind].filter((name) => !usedNames.has(name));
      let name = choice(availableNames.length ? availableNames : BOT_NAME_POOLS[kind]);
      if (usedNames.has(name)) name = name + " " + Math.floor(rand(2, 99));
      usedNames.add(name);
      const botRank = Math.floor(rand(0, 700));
      const botSkills = SKILLS.filter((skill) => skillUnlocked(skill, botRank));
      const bot = {
        id: uid("bot"), name,
        avatarSeed: Math.floor(rand(0, 350)) * 4 + kind + (Math.random() < 0.4 ? 10000 : 0),
        skill: choice(botSkills), rankPoints: botRank,
        isBot: true, connected: true, ready: true, alive: true, spectator: false,
        team: 0, frozenUntil: 0, shieldUsed: false, skillUsed: false, lastPassAt: 0,
      };
      this.players.push(bot);
      if (!this.cumulative.has(bot.id)) this.cumulative.set(bot.id, 0);
    }
    // Shuffle seats, assign teams for team mode.
    this.players.sort(() => Math.random() - 0.5);
    let seat = 0;
    for (const p of this.players) {
      p.alive = !p.spectator;
      p.team = this.mode === "team" && !p.spectator ? (seat++ % 2) + 1 : 0;
    }
    this.participants = new Set(this.alivePlayers().map((p) => p.id));
    this.stats = new Map([...this.participants].map((id) => [id, {
      passes: 0, clutch: 0, goldPass: 0, goldExploded: 0, fakeSurvived: 0,
      twinPass: 0, quit: false, placement: 0,
    }]));
    this.guesses.clear();
    this.bombs = [];
    this.clearMatchTimers();
    this.phase = "playing";
    this.matchNumber++;
    this.round = 1;
    this.slowUntil = 0;
    const alive = this.alivePlayers();
    const holders = [...alive].sort(() => Math.random() - 0.5).slice(0, MODES[this.mode].bombs);
    for (const holder of holders) this.addBomb(holder.id);
    this.event("matchStart", { mode: this.mode, matchNumber: this.matchNumber });
    this.broadcastState();
    this.scheduleBotLoop();
    this.scheduleRandomEvent();
  }

  createBomb(holderId, options = {}) {
    const weights = this.pace === "fast"
      ? [["normal", .42], ["ice", .08], ["gold", .10], ["fire", .20], ["fake", .08], ["twin", .12]]
      : this.pace === "tournament"
      ? [["normal", .55], ["ice", .12], ["gold", .15], ["fire", .06], ["fake", .07], ["twin", .05]]
      : [["normal", .52], ["ice", .12], ["gold", .12], ["fire", .10], ["fake", .07], ["twin", .07]];
    let type = options.forceType || "normal";
    if (!options.forceType) {
      let roll = Math.random();
      for (const [name, weight] of weights) {
        if (roll < weight) { type = name; break; }
        roll -= weight;
      }
    }
    const baseFuse = type === "fire" ? rand(3000, 6000)
      : type === "ice" ? rand(6000, 10000)
      : type === "gold" ? rand(5000, 9000)
      : type === "fake" ? rand(4500, 8000)
      : type === "twin" ? rand(6000, 10000)
      : rand(5000, 10000);
    const fuse = Math.round(baseFuse * PACES[this.pace].fuse);
    const hold = PACES[this.pace].botHold;
    const bomb = {
      id: uid("bomb"), holderId, prevHolderId: null, type,
      explodeAt: now() + fuse, holdSince: now(), trapBy: null,
      botHoldMs: rand(hold[0], hold[1]),
    };
    this.scheduleBomb(bomb);
    this.applyReceiveEffects(bomb, holderId, true);
    return bomb;
  }

  addBomb(holderId, options = {}) {
    const bomb = this.createBomb(holderId, options);
    this.bombs.push(bomb);
    if (bomb.type === "twin" && !options.noTwin && this.alivePlayers().length >= 4
        && this.bombs.length < 3) {
      const holders = new Set(this.bombs.map((b) => b.holderId));
      const candidates = this.alivePlayers().filter((p) => !holders.has(p.id));
      if (candidates.length) {
        const companion = this.createBomb(choice(candidates).id, { forceType: "normal" });
        this.bombs.push(companion);
        this.event("twinBomb", { playerId: holderId, companionId: companion.holderId });
      }
    }
    return bomb;
  }

  scheduleBomb(bomb) {
    const old = this.bombTimers.get(bomb.id);
    if (old) clearTimeout(old);
    const delay = Math.max(0, bomb.explodeAt - now());
    this.bombTimers.set(bomb.id, setTimeout(() => this.explodeBomb(bomb.id), delay));
  }

  applyReceiveEffects(bomb, holderId, isNewBomb = false) {
    const holder = this.playerById(holderId);
    if (!holder) return;
    if (bomb.type === "ice") holder.frozenUntil = Math.max(holder.frozenUntil || 0, now() + 1800);
    if (bomb.trapBy && bomb.trapBy !== holderId) {
      holder.frozenUntil = Math.max(holder.frozenUntil || 0, now() + 1800);
      bomb.trapBy = null;
      this.event("trapHit", { playerId: holderId });
    }
    bomb.holdSince = now();
    const hold = PACES[this.pace].botHold;
    bomb.botHoldMs = rand(hold[0], hold[1]);
    if (isNewBomb) { /* fuse already set */ }
  }

  validTargets(player) {
    return this.alivePlayers().filter((p) =>
      p.id !== player.id && (this.mode !== "team" || p.team !== player.team));
  }

  passBomb(player, targetId, bombId, options = {}) {
    if (this.phase !== "playing" || !player.alive) return false;
    const bomb = this.bombs.find((b) => b.id === bombId) || this.bombs.find((b) => b.holderId === player.id);
    if (!bomb || bomb.holderId !== player.id) return false;
    const target = this.playerById(targetId);
    if (!target || !target.alive || target.spectator || target.id === player.id) return false;
    if (this.mode === "team" && target.team === player.team) {
      this.sendToPlayer(player.id, { type: "error", message: "Đấu đội chỉ chuyền cho đội đối thủ." });
      return false;
    }
    const t = now();
    if (!options.bypass) {
      if ((player.frozenUntil || 0) > t) {
        this.sendToPlayer(player.id, { type: "error", message: "Bạn đang bị đóng băng." });
        return false;
      }
      const cooldown = t < this.slowUntil ? 900 : 250;
      if (t - (player.lastPassAt || 0) < cooldown) return false;
    }
    player.lastPassAt = t;
    const remaining = bomb.explodeAt - t;
    const clutch = remaining > 0 && remaining <= 1000;
    const st = this.stats.get(player.id);
    if (st) {
      st.passes++;
      if (clutch) st.clutch++;
      if (bomb.type === "gold") st.goldPass++;
      if (bomb.type === "twin") st.twinPass++;
    }
    bomb.prevHolderId = player.id;
    bomb.holderId = target.id;
    this.applyReceiveEffects(bomb, target.id);
    this.event("pass", { fromId: player.id, toId: target.id, bombId: bomb.id, bombType: bomb.type, clutch });
    if (clutch) this.event("clutch", { playerId: player.id, message: player.name + " chuyền sát nút!" });
    this.broadcastState();
    return true;
  }

  useSkill(player) {
    if (this.phase !== "playing" || !player.alive) return;
    if (player.skill === "shield") {
      return this.sendToPlayer(player.id, { type: "error", message: "Khiên Tiên tự kích hoạt khi bom nổ." });
    }
    if (player.skillUsed) return this.sendToPlayer(player.id, { type: "error", message: "Kỹ năng đã dùng trong trận này." });
    const bomb = this.bombs.find((b) => b.holderId === player.id);
    if (!bomb) return this.sendToPlayer(player.id, { type: "error", message: "Chỉ dùng kỹ năng khi đang giữ bom." });
    const targets = this.validTargets(player);
    if (!targets.length) return;
    if (player.skill === "reverse") {
      player.skillUsed = true;
      this.players.reverse();
      const prev = this.playerById(bomb.prevHolderId);
      const target = prev && prev.alive && targets.includes(prev) ? prev : choice(targets);
      this.event("skill", { playerId: player.id, skill: "reverse" });
      this.passBomb(player, target.id, bomb.id, { bypass: true });
    } else if (player.skill === "swap") {
      player.skillUsed = true;
      const target = choice(targets);
      const i = this.players.indexOf(player), j = this.players.indexOf(target);
      [this.players[i], this.players[j]] = [this.players[j], this.players[i]];
      const remaining = bomb.explodeAt - now();
      const st = this.stats.get(player.id);
      if (st && remaining > 0 && remaining <= 1000) st.clutch++;
      bomb.prevHolderId = player.id;
      bomb.holderId = target.id;
      target.frozenUntil = Math.max(target.frozenUntil || 0, now() + 800);
      this.applyReceiveEffects(bomb, target.id);
      this.event("skill", { playerId: player.id, skill: "swap", targetId: target.id });
      this.broadcastState();
    } else if (player.skill === "trap") {
      player.skillUsed = true;
      bomb.trapBy = player.id;
      this.event("skill", { playerId: player.id, skill: "trap" });
      this.broadcastState();
    }
  }

  explodeBomb(bombId) {
    if (this.phase !== "playing") return;
    const bomb = this.bombs.find((b) => b.id === bombId);
    if (!bomb) return;
    const holder = this.playerById(bomb.holderId);
    this.bombs = this.bombs.filter((b) => b.id !== bombId);
    const timer = this.bombTimers.get(bombId);
    if (timer) { clearTimeout(timer); this.bombTimers.delete(bombId); }
    if (!holder || !holder.alive) { this.afterBombGone(); return; }

    if (bomb.type === "fake") {
      const fakeStats = this.stats.get(holder.id);
      if (fakeStats) fakeStats.fakeSurvived++;
      this.event("fakeBomb", { playerId: holder.id });
      this.round++;
      const others = this.alivePlayers().filter((p) => p.id !== holder.id);
      if (others.length) this.addBomb(choice(others).id);
      else if (this.alivePlayers().length > 1) this.addBomb(holder.id);
      this.broadcastState();
      return;
    }

    if (holder.skill === "shield" && !holder.shieldUsed) {
      holder.shieldUsed = true;
      this.event("shieldSaved", { playerId: holder.id, bombType: bomb.type });
      this.round++;
      const others = this.alivePlayers().filter((p) => p.id !== holder.id);
      if (others.length) this.addBomb(choice(others).id);
      this.broadcastState();
      return;
    }
    const st = this.stats.get(holder.id);
    if (st && bomb.type === "gold") st.goldExploded++;
    this.event("explosion", { playerId: holder.id, bombType: bomb.type });
    this.eliminate(holder, "explosion");
    this.afterBombGone();
  }

  afterBombGone() {
    if (this.phase !== "playing") return;
    if (this.checkWinner()) return;
    // Keep the bomb count for the mode (double bomb refills after an explosion).
    while (this.bombs.length < MODES[this.mode].bombs && this.alivePlayers().length > 1) {
      const holders = new Set(this.bombs.map((b) => b.holderId));
      const candidates = this.alivePlayers().filter((p) => !holders.has(p.id));
      if (!candidates.length) break;
      this.round++;
      this.addBomb(choice(candidates).id);
    }
    this.broadcastState();
  }

  eliminate(player, reason) {
    if (!player.alive) return;
    const aliveBefore = this.alivePlayers().length;
    player.alive = false;
    const st = this.stats.get(player.id);
    if (st) {
      st.placement = aliveBefore;
      if (reason === "quit") st.quit = true;
    }
    // Any other bomb they held jumps to a random survivor, fuse unchanged.
    for (const bomb of this.bombs) {
      if (bomb.holderId === player.id) {
        const candidates = this.alivePlayers();
        if (candidates.length) {
          bomb.prevHolderId = player.id;
          bomb.holderId = choice(candidates).id;
          this.applyReceiveEffects(bomb, bomb.holderId);
        }
      }
    }
    if (reason === "quit") this.event("quit", { playerId: player.id });
    this.checkWinner();
    this.broadcastState();
  }

  checkWinner() {
    if (this.phase !== "playing") return true;
    const alive = this.alivePlayers();
    if (this.mode === "team") {
      const teams = new Set(alive.map((p) => p.team));
      if (teams.size <= 1 && alive.length) { this.finishMatch(null, alive[0].team); return true; }
      if (!alive.length) { this.finishMatch(null, 0); return true; }
      return false;
    }
    if (alive.length === 1) { this.finishMatch(alive[0].id, 0); return true; }
    if (alive.length === 0) { this.finishMatch(null, 0); return true; }
    return false;
  }

  finishMatch(winnerId, winnerTeam) {
    this.phase = "finished";
    this.clearMatchTimers();
    this.bombs = [];
    const participantIds = [...this.participants];
    const deltas = {};
    for (const id of participantIds) {
      const p = this.playerById(id);
      const st = this.stats.get(id) || {};
      let delta;
      if (this.mode === "team") {
        delta = p && p.team === winnerTeam ? 3 : -1;
      } else {
        delta = id === winnerId ? Math.max(1, participantIds.length - 1) : -1;
      }
      delta -= st.goldExploded || 0;
      delta += Math.min(2, st.clutch || 0);
      delta += Math.min(1, st.fakeSurvived || 0);
      if (st.quit) delta -= 1;
      deltas[id] = delta;
      this.cumulative.set(id, (this.cumulative.get(id) || 0) + delta);
      if (p && id === winnerId) st.placement = 1;
    }
    if (this.mode === "king" && winnerId) {
      if (this.kingStreak.id === winnerId) this.kingStreak.count++;
      else this.kingStreak = { id: winnerId, count: 1 };
    }
    const correctGuessers = [...this.guesses.entries()]
      .filter(([, target]) => target === winnerId).map(([id]) => id);
    const standings = this.publicState().standings;
    const tournamentFinished = this.tournamentTotal > 0 && this.matchNumber >= this.tournamentTotal;
    const championId = tournamentFinished && standings.length ? standings[0].id : null;
    this.broadcast({
      type: "result",
      matchId: this.code + "-" + this.matchNumber + "-" + now(),
      mode: this.mode, winnerId, winnerTeam,
      winnerName: winnerId ? (this.playerById(winnerId)?.name || "") : "",
      deltas,
      stats: Object.fromEntries(this.stats),
      correctGuessers,
      standings,
      tournament: {
        matchNumber: this.matchNumber, total: this.tournamentTotal,
        finished: tournamentFinished, championId,
        championName: championId ? (this.playerById(championId)?.name || "") : "",
      },
      kingStreak: this.kingStreak,
      pace: this.pace,
    });
    this.broadcastState();
    this.scheduleQuickAutoStart();
  }

  isQuickRoom() {
    return /^(QUICK|FAST|TOUR)\d+$/.test(this.code);
  }

  scheduleQuickAutoStart() {
    if (!this.isQuickRoom() || (this.phase !== "waiting" && this.phase !== "finished")) {
      if (this.autoStartTimer) { clearTimeout(this.autoStartTimer); this.autoStartTimer = null; }
      this.autoStartAt = 0;
      return;
    }
    const humans = this.players.filter((p) => !p.isBot && p.connected).length;
    if (!humans) {
      if (this.autoStartTimer) { clearTimeout(this.autoStartTimer); this.autoStartTimer = null; }
      this.autoStartAt = 0;
      return;
    }
    const delay = this.phase === "finished" ? 7000
      : humans >= 4 ? 3000 : humans >= 2 ? 8000 : 12000;
    const remaining = this.autoStartAt - now();
    if (this.autoStartTimer && remaining > 0 && remaining <= delay) return;
    if (this.autoStartTimer) clearTimeout(this.autoStartTimer);
    this.autoStartAt = now() + delay;
    this.event("quickCountdown", { seconds: Math.round(delay / 1000), humans });
    this.autoStartTimer = setTimeout(() => {
      this.autoStartTimer = null;
      this.autoStartAt = 0;
      const stillHere = this.players.some((p) => !p.isBot && p.connected);
      if (!stillHere || this.phase === "playing") return;
      if (this.phase === "finished" && this.tournamentTotal > 0
          && this.matchNumber >= this.tournamentTotal) {
        this.cumulative.clear();
        this.matchNumber = 0;
      }
      this.startMatch();
    }, delay);
  }

  clearMatchTimers() {
    for (const timer of this.bombTimers.values()) clearTimeout(timer);
    this.bombTimers.clear();
    if (this.botTimer) { clearTimeout(this.botTimer); this.botTimer = null; }
    if (this.eventTimer) { clearTimeout(this.eventTimer); this.eventTimer = null; }
  }

  scheduleBotLoop() {
    if (this.botTimer) clearTimeout(this.botTimer);
    const tick = () => {
      if (this.phase !== "playing") return;
      const t = now();
      for (const bomb of [...this.bombs]) {
        const holder = this.playerById(bomb.holderId);
        if (!holder || !holder.isBot || !holder.alive) continue;
        if ((holder.frozenUntil || 0) > t) continue;
        const held = t - bomb.holdSince;
        const remaining = bomb.explodeAt - t;
        const shouldPass = held >= bomb.botHoldMs || remaining < 900;
        if (!shouldPass) continue;
        if (!holder.skillUsed && holder.skill !== "shield" && Math.random() < 0.12) {
          this.useSkill(holder);
          continue;
        }
        const targets = this.validTargets(holder);
        if (!targets.length) continue;
        const humans = targets.filter((p) => !p.isBot);
        const target = humans.length && Math.random() < 0.55 ? choice(humans) : choice(targets);
        this.passBomb(holder, target.id, bomb.id);
      }
      this.botTimer = setTimeout(tick, this.pace === "fast" ? 250 : 350);
    };
    this.botTimer = setTimeout(tick, this.pace === "fast" ? 250 : 350);
  }

  scheduleRandomEvent() {
    if (this.eventTimer) clearTimeout(this.eventTimer);
    const fire = () => {
      if (this.phase !== "playing") return;
      const kind = choice(["wind", "petals", "lightning", "moon"]);
      if (kind === "wind") {
        this.players.sort(() => Math.random() - 0.5);
        this.event("randomEvent", { event: "wind", message: "Gió Tiên thổi đảo vị trí mọi người!" });
      } else if (kind === "petals") {
        this.event("randomEvent", { event: "petals", message: "Mưa Hoa Đào che mờ màn hình!" });
      } else if (kind === "lightning") {
        const alive = this.alivePlayers();
        if (alive.length) {
          const victim = choice(alive);
          victim.frozenUntil = Math.max(victim.frozenUntil || 0, now() + 2000);
          this.event("randomEvent", { event: "lightning", playerId: victim.id, message: "Sấm Sét khóa tay " + victim.name + "!" });
        }
      } else if (kind === "moon") {
        this.slowUntil = now() + 6000;
        this.event("randomEvent", { event: "moon", message: "Trăng Non làm mọi người chuyền chậm lại!" });
      }
      this.broadcastState();
      const gap = this.pace === "fast" ? rand(7000, 11000) : rand(9000, 15000);
      this.eventTimer = setTimeout(fire, gap);
    };
    this.eventTimer = setTimeout(fire, this.pace === "fast" ? rand(7000, 11000) : rand(9000, 15000));
  }
}

async function roomStatus(env, code) {
  const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
  const res = await stub.fetch(new Request("https://room/status?room=" + code));
  return res.json();
}

async function directoryRooms(env) {
  const stub = env.ROOMS.get(env.ROOMS.idFromName(DIRECTORY_CODE));
  const res = await stub.fetch(new Request(
    "https://room/directory/list?room=" + DIRECTORY_CODE));
  const data = await res.json();
  return Array.isArray(data.rooms) ? data.rooms : [];
}

let publicRoomsCache = { at: 0, data: null };
async function publicRooms(env) {
  if (publicRoomsCache.data && Date.now() - publicRoomsCache.at < 2500) {
    return publicRoomsCache.data;
  }
  const [listed, quickStatuses] = await Promise.all([
    directoryRooms(env).catch(() => []),
    Promise.all(QUICK_ROOMS.map((code) => roomStatus(env, code).catch(() => null))),
  ]);
  const codes = new Set();
  for (const room of listed) {
    const code = cleanCode(room && room.code);
    if (code && code !== DIRECTORY_CODE) codes.add(code);
  }
  for (const status of quickStatuses) {
    if (status && status.humans > 0) codes.add(status.code);
  }
  // Verify every listed room live so empty or stale rooms never show.
  const verified = await Promise.all(
    [...codes].slice(0, 80).map((code) => roomStatus(env, code).catch(() => null)));
  const rank = (room) => room.phase === "waiting"
    ? (room.humans < room.maxPlayers ? 0 : 3)
    : room.phase === "finished" ? 1 : 2;
  const rooms = verified
    .filter((room) => room && room.code && room.code !== DIRECTORY_CODE && room.humans > 0)
    .sort((a, b) => rank(a) - rank(b) || b.humans - a.humans
      || String(a.code).localeCompare(String(b.code)))
    .slice(0, 30);
  const data = { rooms, total: rooms.length, time: new Date().toISOString() };
  publicRoomsCache = { at: Date.now(), data };
  return data;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return json({ ok: true, game: "Bomix", version: 11, time: new Date().toISOString() });
    }
    if (url.pathname === "/api/quick") {
      const pace = PACES[url.searchParams.get("pace")] ? url.searchParams.get("pace") : "classic";
      const pool = QUICK_POOLS[pace];
      const statuses = await Promise.all(pool.map((code) => roomStatus(env, code).catch(() => null)));
      const valid = statuses.filter(Boolean);
      const waiting = valid.filter((s) => s.phase === "waiting" && s.humans > 0 && s.humans < s.maxPlayers)
        .sort((a, b) => b.humans - a.humans);
      const empty = valid.find((s) => s.phase === "waiting" && s.humans === 0);
      const finished = valid.filter((s) => s.phase === "finished" && s.humans < s.maxPlayers)
        .sort((a, b) => b.humans - a.humans);
      const playing = valid.filter((s) => s.phase === "playing")
        .sort((a, b) => a.humans - b.humans);
      const picked = waiting[0] || empty || finished[0] || playing[0] || valid[0];
      return json({ room: picked ? picked.code : pool[0], pace });
    }
    if (url.pathname === "/api/rooms") {
      return json(await publicRooms(env));
    }
    if (url.pathname === "/ws") {
      const code = cleanCode(url.searchParams.get("room"));
      if (!code || code.length < 3 || code === DIRECTORY_CODE) {
        return new Response("Missing room code", { status: 400 });
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(request);
    }

    // Static game files. Invite links use a clean path (/room/CODE/INVITER)
    // so copied links pasted into Zalo / Messenger open the game reliably.
    // Any unknown extensionless path also falls back to the game page instead
    // of a blank or 404 screen.
    const isInvitePath = /^\/(room|phong)\/[^/]+(?:\/[^/]+)?\/?$/.test(url.pathname);
    let response = await env.ASSETS.fetch(request);
    if (isInvitePath || (response.status === 404 && !/\.[a-z0-9]+$/i.test(url.pathname))) {
      response = await env.ASSETS.fetch(new Request(url.origin + "/index.html", request));
    }
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("text/html")) {
      const origin = url.origin;
      let html = await response.text();
      html = html
          .replaceAll("https://bomix.maxtnoob.workers.dev/og-image.jpg?v=11", origin + "/og-image.jpg?v=11")
        .replaceAll("https://bomix.maxtnoob.workers.dev/og-image.jpg?v=10", origin + "/og-image.jpg?v=11")
        .replaceAll("https://bomix.maxtnoob.workers.dev/og-image.jpg?v=9", origin + "/og-image.jpg?v=11")
        .replaceAll("https://bomix.maxtnoob.workers.dev/og-image.jpg?v=11", origin + "/og-image.jpg?v=11")
        .replace(/(<meta property="og:url" content=")[^"]*(")/, "$1" + origin + url.pathname + "$2")
        .replaceAll("__OG_IMAGE__", origin + "/og-image.jpg?v=11")
        .replaceAll("__OG_URL__", origin + url.pathname)
        .replaceAll("__SITE_ORIGIN__", origin);
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-cache");
      headers.set("content-type", "text/html; charset=utf-8");
      return new Response(html, { status: 200, headers });
    }
    return response;
  },
};
