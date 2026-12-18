// Bomix online server for Cloudflare Workers + Durable Objects.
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
const BOT_NAMES = ["Mây Hồng","Tiểu Long","Bé Đào","Sen Ngọc","Rùa Xanh","Hạc Tiên","Bánh Bao","Mèo Mây","Trà Sữa","Bé Thỏ","Mít Ướt","Cún Con","Bé Gấu","Su Su","Bơ Béo","Tí Nị","Ú Nu","Bé Cam","Tiểu Yến","Bé Xoài"];
const QUICK_ROOMS = Array.from({ length: 12 }, (_, i) => "QUICK" + String(i + 1).padStart(2, "0"));

const now = () => Date.now();
const rand = (min, max) => min + Math.random() * (max - min);
const choice = (arr) => arr[Math.floor(Math.random() * arr.length)];
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const uid = (prefix) => prefix + "-" + Math.random().toString(36).slice(2, 10);
const cleanName = (v) => String(v || "Người chơi").trim().slice(0, 20) || "Người chơi";
const cleanCode = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 12);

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
    this.lastEmoteAt = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const room = cleanCode(url.searchParams.get("room"));
    if (room) this.code = room;
    if (url.pathname.endsWith("/status")) {
      return json({
        code: this.code,
        phase: this.phase,
        mode: this.mode,
        humans: this.players.filter((p) => !p.isBot && p.connected).length,
        players: this.players.length,
        maxPlayers: this.maxPlayers,
      });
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
  broadcastState() { this.broadcast({ type: "state", state: this.publicState() }); }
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
      case "emote": this.handleEmote(player, msg.emote); break;
      case "guess": this.handleGuess(player, msg.targetId); break;
      case "leave": this.handleLeave(player); break;
      case "ping": this.send(ws, { type: "pong" }); break;
    }
  }

  applySettings(settings) {
    if (MODES[settings.mode]) this.mode = settings.mode;
    const cap = MODES[this.mode].maxCap;
    if (Number.isFinite(settings.maxPlayers)) {
      this.maxPlayers = clamp(Math.floor(settings.maxPlayers), 2, cap);
    } else {
      this.maxPlayers = clamp(this.maxPlayers, 2, cap);
    }
    if (Number.isFinite(settings.tournamentTotal)) {
      this.tournamentTotal = clamp(Math.floor(settings.tournamentTotal), 0, 9);
    }
  }

  handleJoin(ws, msg) {
    const incoming = msg.player || {};
    const id = String(incoming.id || "").slice(0, 64);
    if (!id) return this.send(ws, { type: "error", message: "Thiếu mã người chơi." });
    if (msg.room) this.code = cleanCode(msg.room) || this.code;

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
        skill: SKILLS.includes(incoming.skill) ? incoming.skill : "shield",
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
      if (this.phase !== "playing" && SKILLS.includes(incoming.skill)) player.skill = incoming.skill;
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
    // 30 second grace period to reconnect before penalty / removal.
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(playerId);
      const p = this.playerById(playerId);
      if (!p || p.connected) return;
      if (this.phase === "playing" && p.alive) this.eliminate(p, "quit");
      this.players = this.players.filter((x) => x.id !== playerId);
      if (this.hostId === playerId) this.migrateHost();
      this.broadcastState();
    }, 30000);
    this.disconnectTimers.set(playerId, timer);
  }

  handleLeave(player) {
    if (this.phase === "playing" && player.alive) this.eliminate(player, "quit");
    this.players = this.players.filter((p) => p.id !== player.id);
    for (const [ws, pid] of this.sessions) if (pid === player.id) this.sessions.set(ws, null);
    if (this.hostId === player.id) this.migrateHost();
    this.broadcastState();
  }

  migrateHost() {
    const next = this.players.find((p) => !p.isBot && p.connected) || this.players.find((p) => !p.isBot);
    this.hostId = next ? next.id : null;
  }

  handleEmote(player, emote) {
    const allowed = ["😂","😱","❤️","🌸","👟","🔥","Nhận lấy!","Đừng chuyền tôi!","Cứu với!","Hihi!"];
    if (!allowed.includes(emote)) return;
    const t = now();
    if (t - (this.lastEmoteAt.get(player.id) || 0) < 500) return;
    this.lastEmoteAt.set(player.id, t);
    this.event("emote", { playerId: player.id, emote });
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
    const target = Math.min(MODES[this.mode].target, this.maxPlayers);
    const usedNames = new Set(this.players.map((p) => p.name));
    while (this.players.filter((p) => !p.spectator).length < target) {
      let name = choice(BOT_NAMES);
      if (usedNames.has(name)) name = name + " " + Math.floor(rand(2, 99));
      usedNames.add(name);
      const bot = {
        id: uid("bot"), name,
        avatarSeed: Math.floor(rand(0, 1400)) + (Math.random() < 0.4 ? 10000 : 0),
        skill: choice(SKILLS), rankPoints: Math.floor(rand(0, 600)),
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
      passes: 0, clutch: 0, goldPass: 0, goldExploded: 0, quit: false, placement: 0,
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
    for (const holder of holders) this.bombs.push(this.createBomb(holder.id));
    this.event("matchStart", { mode: this.mode, matchNumber: this.matchNumber });
    this.broadcastState();
    this.scheduleBotLoop();
    this.scheduleRandomEvent();
  }

  createBomb(holderId) {
    const roll = Math.random();
    const type = roll < 0.62 ? "normal" : roll < 0.75 ? "ice" : roll < 0.87 ? "gold" : "fire";
    const fuse = type === "fire" ? rand(3000, 6000)
      : type === "ice" ? rand(6000, 10000)
      : type === "gold" ? rand(5000, 9000)
      : rand(5000, 10000);
    const bomb = {
      id: uid("bomb"), holderId, prevHolderId: null, type,
      explodeAt: now() + fuse, holdSince: now(), trapBy: null,
      botHoldMs: rand(700, 2600),
    };
    this.scheduleBomb(bomb);
    this.applyReceiveEffects(bomb, holderId, true);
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
    bomb.botHoldMs = rand(700, 2600);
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

    if (holder.skill === "shield" && !holder.shieldUsed) {
      holder.shieldUsed = true;
      this.event("shieldSaved", { playerId: holder.id, bombType: bomb.type });
      this.round++;
      const others = this.alivePlayers().filter((p) => p.id !== holder.id);
      if (others.length) this.bombs.push(this.createBomb(choice(others).id));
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
      this.bombs.push(this.createBomb(choice(candidates).id));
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
    });
    this.broadcastState();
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
        if (Math.random() < 0.08) this.handleEmote(holder, choice(["😂","😱","Nhận lấy!","Hihi!"]));
      }
      this.botTimer = setTimeout(tick, 350);
    };
    this.botTimer = setTimeout(tick, 350);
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
      this.eventTimer = setTimeout(fire, rand(9000, 15000));
    };
    this.eventTimer = setTimeout(fire, rand(9000, 15000));
  }
}

async function roomStatus(env, code) {
  const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
  const res = await stub.fetch(new Request("https://room/status?room=" + code));
  return res.json();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return json({ ok: true, game: "Bomix", time: new Date().toISOString() });
    }
    if (url.pathname === "/api/quick") {
      const statuses = await Promise.all(QUICK_ROOMS.map((code) => roomStatus(env, code).catch(() => null)));
      const waiting = statuses.filter((s) => s && s.phase === "waiting" && s.humans > 0 && s.humans < s.maxPlayers)
        .sort((a, b) => b.humans - a.humans);
      const empty = statuses.find((s) => s && s.humans === 0);
      const picked = waiting[0] || empty || statuses[0];
      return json({ room: picked ? picked.code : QUICK_ROOMS[0] });
    }
    if (url.pathname === "/api/rooms") {
      const statuses = await Promise.all(QUICK_ROOMS.map((code) => roomStatus(env, code).catch(() => null)));
      return json({ rooms: statuses.filter(Boolean) });
    }
    if (url.pathname === "/ws") {
      const code = cleanCode(url.searchParams.get("room"));
      if (!code || code.length < 3) return new Response("Missing room code", { status: 400 });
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
        .replaceAll("https://bomix.maxtnoob.workers.dev/og-image.jpg?v=7", origin + "/og-image.jpg?v=7")
        .replace(/(<meta property="og:url" content=")[^"]*(")/, "$1" + origin + url.pathname + "$2")
        .replaceAll("__OG_IMAGE__", origin + "/og-image.jpg?v=7")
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
