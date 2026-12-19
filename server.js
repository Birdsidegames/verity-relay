// Relay central da Verity Nexus.
//
// Faz duas coisas:
//  1) Liga uma conexao role=site a uma conexao role=game que usem o MESMO
//     codigo de sala (?room=XXXX) e repassa mensagens JSON de um lado pro
//     outro, sem entender o conteudo.
//  1b) NOVO: o proprio Minecraft pode se conectar aqui com /connect (caminho
//     /mc/SALA/TOKEN). Este arquivo faz o papel do antigo conector em Python:
//     le o chat e o karma, manda pro site e devolve a resposta pro jogo.
//     Assim funciona direto do celular, sem PC.
//  2) Rota HTTP POST /ai: repassa uma chamada de IA (formato OpenAI) para um
//     provedor da lista permitida (Groq, OpenRouter...), pro modo "nuvem" do site.
//
// SEGURANCA: tudo exige o RELAY_TOKEN (variavel de ambiente). Sem o token
// certo nao entra conexao nenhuma nem chamada de IA. Veja README.md.
//
// Variaveis de ambiente (todas opcionais, menos RELAY_TOKEN em producao):
//   RELAY_TOKEN        senha compartilhada (site + conector + este servidor)
//   ALLOWED_ORIGINS    origens permitidas pro /ai, separadas por virgula
//                      (ex.: https://lambent-puppy-2e71cb.netlify.app). Vazio = qualquer.
//   AI_ALLOWED_HOSTS   hosts de IA extras permitidos, separados por virgula
//   AI_RATE_PER_MIN    chamadas /ai por minuto por IP (padrao 20)
//   WS_RATE_PER_MIN    conexoes WebSocket por minuto por IP (padrao 30)
//   TRUST_PROXY_HOPS   quantos proxies confiaveis ha na frente (padrao 1, Render)
//   VERITY_SELECTOR    seletor da entidade da Verity (padrao @e[tag=verity,c=1])
//   MC_CHATS_PER_MIN   mensagens de chat por minuto por sala (padrao 20)
//   ALLOW_IP_PAIRING   0 desliga o pareamento por IP (Minecraft sem caminho/token no /connect)

const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;

// ---------------------------------------------------------------- token
let RELAY_TOKEN = (process.env.RELAY_TOKEN || "").trim();
let tokenGenerated = false;
if (!RELAY_TOKEN) {
  RELAY_TOKEN = crypto.randomBytes(16).toString("hex");
  tokenGenerated = true;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(RELAY_TOKEN));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// ---------------------------------------------------------------- limites
function makeLimiter(max, windowMs) {
  const hits = new Map(); // chave -> [timestamps]
  setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [k, arr] of hits) {
      const fresh = arr.filter((t) => t > cutoff);
      if (fresh.length) hits.set(k, fresh); else hits.delete(k);
    }
  }, windowMs).unref();
  return function allow(key) {
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => t > now - windowMs);
    if (arr.length >= max) { hits.set(key, arr); return false; }
    arr.push(now);
    hits.set(key, arr);
    return true;
  };
}

const aiLimiter = makeLimiter(+process.env.AI_RATE_PER_MIN || 20, 60_000);
const wsLimiter = makeLimiter(+process.env.WS_RATE_PER_MIN || 30, 60_000);
const badTokenLimiter = makeLimiter(10, 10 * 60_000); // tentativas de token errado

const TRUST_HOPS = Math.max(0, +(process.env.TRUST_PROXY_HOPS ?? 1));
function clientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (xff.length && TRUST_HOPS > 0) return xff[Math.max(0, xff.length - TRUST_HOPS)];
  return req.socket.remoteAddress || "?";
}

// ---------------------------------------------------------------- IA na nuvem
const AI_HOSTS = new Set([
  "api.groq.com",
  "openrouter.ai",
  "api.openai.com",
  "generativelanguage.googleapis.com",
  "api.together.xyz",
  "api.mistral.ai",
  ...(process.env.AI_ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
]);
const DEFAULT_AI_BASE_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_AI_BODY_BYTES = 200 * 1024;
const AI_TIMEOUT_MS = 40_000;

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
function corsOrigin(req) {
  const origin = req.headers.origin || "";
  if (!ALLOWED_ORIGINS.length) return "*";
  return ALLOWED_ORIGINS.includes(origin) ? origin : null;
}

function send(res, status, text, extra = {}) {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", ...extra });
  res.end(text);
}

function handleAiProxy(req, res, cors) {
  const ip = clientIp(req);
  const base = cors ? { "access-control-allow-origin": cors, vary: "Origin" } : {};

  // 1) autenticacao
  const token = req.headers["x-relay-token"];
  if (!safeEqual(token, RELAY_TOKEN)) {
    if (!badTokenLimiter(ip)) return send(res, 429, "Muitas tentativas erradas. Aguarde alguns minutos.", base);
    return send(res, 401, "Token do relay invalido ou ausente.", base);
  }
  // 2) limite de uso
  if (!aiLimiter(ip)) return send(res, 429, "Muitas chamadas de IA em pouco tempo. Aguarde um minuto.", { ...base, "retry-after": "60" });

  let body = "";
  let tooBig = false;
  req.on("data", (chunk) => {
    if (tooBig) return;
    body += chunk;
    if (body.length > MAX_AI_BODY_BYTES) { tooBig = true; req.destroy(); }
  });
  req.on("error", () => {});
  req.on("end", () => {
    if (tooBig) return send(res, 413, "Pedido grande demais.", base);
    let p;
    try { p = JSON.parse(body); } catch { return send(res, 400, "JSON invalido.", base); }

    const apiKey = String(p.api_key || "").trim();
    if (!apiKey || apiKey.length > 300 || /[\r\n]/.test(apiKey)) return send(res, 400, "api_key ausente ou invalida.", base);

    // 3) provedor permitido
    let target;
    try { target = new URL(String(p.base_url || "").trim() || DEFAULT_AI_BASE_URL); }
    catch { return send(res, 400, "base_url invalido.", base); }
    if (target.protocol !== "https:" || target.username || target.password || (target.port && target.port !== "443")) {
      return send(res, 400, "base_url precisa ser https simples (sem usuario/porta).", base);
    }
    if (!AI_HOSTS.has(target.hostname.toLowerCase())) {
      return send(res, 400, "Provedor nao permitido: " + target.hostname + ". Permitidos: " + [...AI_HOSTS].join(", ") + ".", base);
    }

    // 4) validacao do conteudo
    const msgs = Array.isArray(p.messages) ? p.messages : [];
    if (!msgs.length || msgs.length > 60) return send(res, 400, "messages deve ter de 1 a 60 itens.", base);
    for (const m of msgs) {
      if (!m || typeof m.content !== "string" || m.content.length > 12000 || !["system", "user", "assistant"].includes(m.role)) {
        return send(res, 400, "messages com formato invalido.", base);
      }
    }
    const model = typeof p.model === "string" ? p.model.trim() : "";
    if (!model || model.length > 120 || /[^\w.:\/\-]/.test(model)) return send(res, 400, "model ausente ou invalido.", base);

    const forward = JSON.stringify({
      model,
      messages: msgs.map((m) => ({ role: m.role, content: m.content })),
      temperature: typeof p.temperature === "number" ? Math.min(2, Math.max(0, p.temperature)) : undefined,
      max_tokens: typeof p.max_tokens === "number" ? Math.min(1024, Math.max(1, Math.floor(p.max_tokens))) : 300,
    });

    const upstream = https.request(target, {
      method: "POST",
      timeout: AI_TIMEOUT_MS,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + apiKey,
        "content-length": Buffer.byteLength(forward),
      },
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, {
        "content-type": upRes.headers["content-type"] || "application/json",
        ...base,
      });
      upRes.pipe(res);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("a IA demorou demais")));
    upstream.on("error", (err) => {
      log("erro chamando IA na nuvem:", err.message);
      send(res, 502, "Nao consegui falar com a IA na nuvem: " + err.message, base);
    });
    upstream.end(forward);
  });
}

// ---------------------------------------------------------------- http
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");

  if (url.pathname === "/ai") {
    const cors = corsOrigin(req);
    if (req.method === "OPTIONS") {
      if (!cors) return send(res, 403, "Origem nao permitida.");
      return send(res, 204, "", {
        "access-control-allow-origin": cors,
        "access-control-allow-headers": "content-type, x-relay-token",
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-max-age": "600",
        vary: "Origin",
      });
    }
    if (!cors) return send(res, 403, "Origem nao permitida.");
    if (req.method !== "POST") return send(res, 405, "Use POST.", { "access-control-allow-origin": cors });
    return handleAiProxy(req, res, cors);
  }

  // pagina de status (sem revelar nada sensivel)
  send(res, 200, "Relay da Verity Nexus no ar.\n");
});


// ---------------------------------------------------------------- Minecraft direto
// Acoes que o add-on aceita. Qualquer outra (inclusive transform_following_day,
// que so o proprio jogo decide) e descartada aqui, nao importa o que a IA mandar.
const MC_ALLOWED = new Set(["start_following", "stop_following", "drop_item", "play_sound",
  "give_gift", "forgive", "transform_back", "return_to_player"]);
const MC_RARE = ["diamond", "netherite", "emerald", "elytra", "totem", "nether_star", "beacon", "dragon"];
const MC_QUERIES = new Set(["get_coords", "get_own_coords", "get_dimension"]);
const VERITY_SELECTOR = (process.env.VERITY_SELECTOR || "@e[tag=verity,c=1]").replace(/[\r\n"]/g, "");
const DIMENSIONS = { "0": "overworld", "1": "nether", "2": "the_end", overworld: "overworld", nether: "nether", the_end: "the_end", end: "the_end" };
const chatLimiter = makeLimiter(+process.env.MC_CHATS_PER_MIN || 20, 60_000);
const hintLimiter = makeLimiter(1, 60_000);

const cleanName = (n) => String(n || "").replace(/["\\\r\n]/g, "").slice(0, 48);

function parseTarget(result) {
  const r = result || {};
  const raw = r.details || r.statusMessage || "";
  let data = null;
  try { data = JSON.parse(raw); } catch {
    const m = String(raw).match(/\[[\s\S]*\]|\{[\s\S]*\}/);
    if (m) { try { data = JSON.parse(m[0]); } catch { data = null; } }
  }
  if (Array.isArray(data)) data = data[0];
  if (!data || typeof data !== "object") return null;
  const pos = data.position || {};
  const [x, y, z] = ["x", "y", "z"].map((k) => Math.round(Number(pos[k])));
  if ([x, y, z].some((n) => !Number.isFinite(n))) return null;
  const dim = DIMENSIONS[String(data.dimension ?? "").toLowerCase()] || String(data.dimension ?? "desconhecida");
  return { x, y, z, dimension: dim };
}

class McSession {
  constructor(ws, room, r) {
    this.ws = ws; this.room = room; this.r = r;
    this.pending = new Map();
    this.chatPlayers = new Map();   // id da conversa -> jogador (pra responder pra pessoa certa)
    this.lastPlayer = "";
  }
  // a sala trata esta sessao como o "jogo": ela so precisa de readyState, send e close
  get readyState() { return this.ws.readyState; }
  close(code, reason) { try { this.ws.close(code, reason); } catch {} }
  send(raw) { this.onSite(raw).catch((e) => log(`sala ${this.room}: erro tratando msg do site:`, e.message)); }

  _env(purpose, body, rid) {
    return JSON.stringify({ header: { version: 1, requestId: rid || crypto.randomUUID(), messagePurpose: purpose, messageType: "commandRequest" }, body });
  }
  _raw(purpose, body, rid) { if (this.ws.readyState === 1) this.ws.send(this._env(purpose, body, rid)); }
  subscribe() { this._raw("subscribe", { eventName: "PlayerMessage" }); }

  cmd(line, wait = true) {
    const rid = crypto.randomUUID();
    if (!wait) { this._raw("commandRequest", { origin: { type: "player" }, version: 1, commandLine: line }, rid); return Promise.resolve(null); }
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(rid); resolve(null); }, 2500);
      this.pending.set(rid, (body) => { clearTimeout(timer); this.pending.delete(rid); resolve(body); });
      this._raw("commandRequest", { origin: { type: "player" }, version: 1, commandLine: line }, rid);
    });
  }

  async readState(player) {
    const res = await this.cmd(`scoreboard players list "${cleanName(player)}"`);
    const text = String((res && res.statusMessage) || "");
    const score = (name) => {
      for (const ln of text.split(/\r?\n/)) {
        if (ln.includes(name)) { const m = ln.match(/-?\d+/); if (m) return parseInt(m[0], 10); }
      }
      return null;
    };
    let k = score("verity_karma");
    const d = score("verity_demon");
    if (k === null) { log(`sala ${this.room}: nao consegui ler o placar de ${cleanName(player)} (karma ficou em 50). Resposta: ${JSON.stringify(text.slice(0, 120))}`); k = 50; }
    return { karma: Math.max(0, Math.min(100, k)), demon: d === 1 };
  }

  async onRaw(raw) {
    let j; try { j = JSON.parse(raw); } catch { return; }
    const h = j.header || {}, b = j.body || {};
    if (h.messagePurpose === "commandResponse") {
      const f = this.pending.get(h.requestId); if (f) f(b);
    } else if (h.messagePurpose === "event" && h.eventName === "PlayerMessage" && b.type === "chat") {
      const who = cleanName(b.sender), msg = String(b.message || "");
      if (!who || !msg || msg.startsWith("/")) return;
      this.handleChat(who, msg).catch((e) => log(`sala ${this.room}: erro no chat:`, e.message));
    }
  }

  async handleChat(who, text) {
    this.lastPlayer = who;
    const site = this.r.site;
    if (!site || site.readyState !== 1) {
      if (hintLimiter(this.room)) this.say("§e[Verity]§r §7A mente da Verity está desligada. Abra o app e toque em Iniciar.");
      return;
    }
    if (!chatLimiter(this.room)) { log(`sala ${this.room}: limite de chat atingido`); return; }
    const { karma, demon } = await this.readState(who);
    const id = crypto.randomUUID();
    this.chatPlayers.set(id, who);
    if (this.chatPlayers.size > 300) this.chatPlayers.delete(this.chatPlayers.keys().next().value);
    log(`sala ${this.room}: ${who}: ${text.slice(0, 60)} (karma=${karma} demonio=${demon})`);
    if (site.readyState === 1) site.send(JSON.stringify({ type: "chat", id, player: who, text: text.slice(0, 500), karma, demon }));
  }

  say(text) {
    const payload = JSON.stringify({ rawtext: [{ text }] });
    this.cmd("tellraw @a " + payload, false);
  }

  // mensagens que vieram do site
  async onSite(raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === "query") {
      const result = await this.runQuery(String(m.action || ""), String(m.id || ""));
      const site = this.r.site;
      if (site && site.readyState === 1) site.send(JSON.stringify({ type: "query_result", id: m.id, result }));
    } else if (m.type === "reply") {
      this.applyReply(m);
    }
  }

  async runQuery(action, id) {
    if (!MC_QUERIES.has(action)) return "ação de consulta não suportada nesta versão";
    if (this.ws.readyState !== 1) return "indisponível (Minecraft não conectado agora)";
    if (action === "get_own_coords") {
      const t = parseTarget(await this.cmd(`querytarget ${VERITY_SELECTOR}`));
      if (!t) return "não consegui localizar minha própria entidade no jogo (o add-on precisa marcar a Verity com a tag verity)";
      return `minhas coordenadas: x=${t.x} y=${t.y} z=${t.z} (${t.dimension})`;
    }
    const who = this.chatPlayers.get(id.split(":")[0]) || this.lastPlayer;
    if (!who) return "indisponível (nenhum jogador falou ainda)";
    const t = parseTarget(await this.cmd(`querytarget "${cleanName(who)}"`));
    if (!t) return `não consegui ler a posição de ${who}`;
    if (action === "get_dimension") return `${who} está em: ${t.dimension}`;
    return `coordenadas de ${who}: x=${t.x} y=${t.y} z=${t.z}`;
  }

  applyReply(m) {
    const who = this.chatPlayers.get(String(m.id || "")) || this.lastPlayer || "Jogador";
    const message = String(m.message ?? m.text ?? "").replace(/\s*\n\s*/g, " ").trim().slice(0, 600);
    const actions = [];
    for (const a of Array.isArray(m.actions) ? m.actions : []) {
      if (!a || typeof a !== "object" || !MC_ALLOWED.has(a.action)) continue;
      const item = String((a.args && a.args.item_id) || "");
      if (a.action === "drop_item" && MC_RARE.some((x) => item.includes(x))) continue;
      actions.push({ action: a.action, args: (a.args && typeof a.args === "object") ? a.args : {} });
      if (actions.length >= 6) break;
    }
    let kc = Number(m.karma_change ?? m.karma ?? 0);
    if (!Number.isFinite(kc)) kc = 0;
    kc = Math.max(-1, Math.min(1, kc));
    const payload = JSON.stringify({ p: who, m: message, karma: kc, actions, lang: "pt" });
    this.cmd("scriptevent verity:say " + payload, false);
    log(`sala ${this.room}: Verity -> ${who}: ${message.slice(0, 60)}${actions.length ? " ações=" + actions.map((a) => a.action).join(",") : ""}`);
  }
}

// ---------------------------------------------------------------- diagnostico de baixo nivel
// Registra tudo que chega ao servidor ANTES de virar WebSocket (pedidos HTTP, tentativas de upgrade
// e handshakes recusados). Serve pra descobrir por que o Minecraft nao consegue conectar.
const redactPath = (p) => String(p || "").replace(/^(\/mc\/[^/]+)\/.*/, "$1/***").slice(0, 80);
server.on("request", (req) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/ai") return;
  log(`http: ${req.method} ${redactPath(u.pathname)} ua=${String(req.headers["user-agent"] || "-").slice(0, 60)} upgrade=${req.headers.upgrade || "-"}`);
});
server.on("upgrade", (req) => {
  const u = new URL(req.url, "http://x");
  log(`upgrade pedido: ${redactPath(u.pathname)} protocolos=${req.headers["sec-websocket-protocol"] || "-"} versao=${req.headers["sec-websocket-version"] || "-"} origin=${req.headers.origin || "-"} ua=${String(req.headers["user-agent"] || "-").slice(0, 60)}`);
});
server.on("clientError", (err) => { log("clientError:", err && (err.code || err.message)); });

// ---------------------------------------------------------------- websocket
// salas: codigo -> { site: ws|null, game: ws|null }
const rooms = new Map();
const ROOM_RE = /^[A-Za-z0-9_-]{4,64}$/;
const MAX_ROOMS = 200;
const IP_PAIRING = process.env.ALLOW_IP_PAIRING !== "0";

function roomFor(code) {
  let r = rooms.get(code);
  if (!r) { r = { site: null, game: null }; rooms.set(code, r); }
  return r;
}

// O Minecraft pede o subprotocolo "com.microsoft.minecraft.wsencrypt". Se o servidor aceitar, o jogo
// espera uma negociacao de criptografia propria e derruba a conexao quando ela nao vem. Por isso NUNCA
// aceitamos subprotocolo nenhum (o conector original em Python tambem nao aceitava): a conexao segue sem ele.
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024, handleProtocols: () => false });
wss.on("wsClientError", (err) => { log("handshake websocket recusado:", err && err.message); });
wss.on("error", (err) => { log("erro no servidor websocket:", err && err.message); });

wss.on("connection", (ws, req) => {
  const ip = clientIp(req);
  const url = new URL(req.url, "http://x");
  let room = (url.searchParams.get("room") || "").trim();
  let role = (url.searchParams.get("role") || "").trim();
  let token = url.searchParams.get("token") || "";
  // Minecraft: /connect wss://ENDERECO/mc/SALA/TOKEN  (tambem vale ?role=mc&room=..&token=..)
  const mcPath = url.pathname.match(/^\/mc\/([^/]+)(?:\/([^/]+))?\/?$/);
  if (mcPath) {
    try { room = decodeURIComponent(mcPath[1]).trim(); if (mcPath[2]) token = decodeURIComponent(mcPath[2]); } catch { ws.close(4000, "Endereco invalido"); return; }
    role = "mc";
  }

  if (!wsLimiter(ip)) { log(`ws recusada (limite por IP) ip=${ip}`); ws.close(4029, "Muitas conexoes. Aguarde um minuto."); return; }

  // Alguns celulares/versoes do Minecraft podem descartar o caminho do endereco no /connect.
  // Nesse caso a conexao chega "pelada" (sem sala nem token). Se existir UM site ja autenticado
  // vindo do MESMO IP (mesmo aparelho/rede), liga o Minecraft a essa sala. Desligue com ALLOW_IP_PAIRING=0.
  let pairedByIp = false;
  if (IP_PAIRING && !mcPath && !token && !room && !role) {
    const cand = [...rooms.entries()].filter(([, rr]) => rr.site && rr.site.readyState === 1 && rr.site.clientIp === ip);
    if (cand.length === 1) { room = cand[0][0]; role = "mc"; pairedByIp = true; }
  }

  const tokenState = pairedByIp ? "pareado-por-ip" : (!token ? "ausente" : (safeEqual(token, RELAY_TOKEN) ? "ok" : "errado"));
  log(`ws chegou: caminho=${url.pathname.replace(/^(\/mc\/[^/]+)\/.*/, "$1/***")} parametros=[${[...url.searchParams.keys()].join(",")}] role=${role || "-"} token=${tokenState} ip=${ip} ua=${String(req.headers["user-agent"] || "-").slice(0, 60)}`);

  if (!pairedByIp && !safeEqual(token, RELAY_TOKEN)) {
    badTokenLimiter(ip);
    log(`ws recusada: token ${tokenState}`);
    ws.close(4003, "Token invalido");
    return;
  }
  if (!ROOM_RE.test(room) || (role !== "site" && role !== "game" && role !== "mc")) {
    log(`ws recusada: sala/role invalidos (sala=${room ? "ok" : "vazia"} role=${role || "-"})`);
    ws.close(4000, "Sala (4-64 letras/numeros) e role=site|game|mc sao obrigatorios");
    return;
  }
  if (!rooms.has(room) && rooms.size >= MAX_ROOMS) { ws.close(4008, "Servidor cheio"); return; }

  const r = roomFor(room);

  if (role === "mc") {
    // o Minecraft entra como o "jogo" da sala; quem fala com ele e esta sessao
    if (r.game) { try { r.game.close(4001, "Substituida por nova conexao"); } catch {} }
    const sess = new McSession(ws, room, r);
    r.game = sess;
    ws.isAlive = true;
    ws.noHeartbeat = true; // so manda ping (mantem a conexao viva), nunca derruba o jogo
    log(`sala ${room}: minecraft conectou direto`);
    if (r.site && r.site.readyState === 1) r.site.send(JSON.stringify({ type: "presence", role: "game", state: "online" }));
    ws.on("pong", () => { ws.isAlive = true; });
    ws.on("message", (data) => { sess.onRaw(data.toString()).catch((e) => log(`sala ${room}: erro lendo o jogo:`, e.message)); });
    sess.keepAlive = setInterval(() => { try { sess.cmd("list", false); } catch {} }, 40_000);
    ws.on("close", (code, reason) => {
      clearInterval(sess.keepAlive);
      log(`sala ${room}: minecraft fechou (codigo ${code}${reason && reason.length ? ", " + reason : ""})`);
      if (r.game === sess) {
        r.game = null;
        if (r.site && r.site.readyState === 1) r.site.send(JSON.stringify({ type: "presence", role: "game", state: "offline" }));
      }
      if (!r.site && !r.game) rooms.delete(room);
    });
    ws.on("error", (err) => log(`sala ${room}: erro (minecraft)`, err.message));
    sess.subscribe();
    return;
  }
  const other = role === "site" ? "game" : "site";

  if (r[role]) { try { r[role].close(4001, "Substituida por nova conexao"); } catch {} }
  r[role] = ws;
  ws.clientIp = ip;
  ws.isAlive = true;
  log(`sala ${room}: ${role} conectou`);

  // avisa o outro lado que alguem entrou/saiu (o site usa isso pra mostrar o estado do jogo)
  const notify = (peerRole, state) => {
    const peer = r[peerRole];
    if (peer && peer.readyState === 1) peer.send(JSON.stringify({ type: "presence", role, state }));
  };
  notify(other, "online");
  // quem acabou de entrar fica sabendo se o outro lado ja esta la
  if (r[other] && r[other].readyState === 1) ws.send(JSON.stringify({ type: "presence", role: other, state: "online" }));

  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", (data) => {
    const peer = r[other];
    if (peer && peer.readyState === 1) peer.send(data.toString());
  });
  ws.on("close", (code) => {
    if (r[role] === ws) { r[role] = null; notify(other, "offline"); }
    log(`sala ${room}: ${role} saiu (codigo ${code})`);
    if (!r.site && !r.game) rooms.delete(room);
  });
  ws.on("error", (err) => log(`sala ${room}: erro (${role})`, err.message));
});

// derruba conexoes mortas (celular que perdeu sinal, PC suspenso...)
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false && !ws.noHeartbeat) { ws.terminate(); continue; }
    ws.isAlive = false;
    if (!ws.noHeartbeat) { try { ws.ping(); } catch {} }
  }
}, 30_000);
heartbeat.unref();

server.listen(PORT, () => {
  log(`Relay da Verity Nexus ouvindo na porta ${PORT}`);
  if (tokenGenerated) {
    log("ATENCAO: RELAY_TOKEN nao foi definido. Token temporario desta execucao: " + RELAY_TOKEN);
    log("Ele muda a cada reinicio. Defina a variavel de ambiente RELAY_TOKEN no seu host pra fixar uma senha.");
  } else {
    log("RELAY_TOKEN carregado do ambiente.");
  }
});

module.exports = { server, wss, RELAY_TOKEN: () => RELAY_TOKEN };
