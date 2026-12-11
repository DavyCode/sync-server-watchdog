// TradeNest FX sync server.
// Runs one MetaTrader 5 copy per member account under Wine. Each copy signs in with the member's
// investor password and runs the TradeNest connector, which posts deals to this program. The
// TradeNest backend then collects them over the API below. No packages needed beyond Node 22.

import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

const env = {
  secret: required("SYNC_SECRET"),
  key: Buffer.from(required("SYNC_KEY"), "hex"),
  dataDir: process.env.DATA_DIR || "/srv/tradenest",
  mt5Base: process.env.MT5_BASE || "/opt/wine/drive_c/Program Files/MetaTrader 5",
  connector: process.env.CONNECTOR || "/app/connector/TradeNestSync.ex5",
  wineprefix: process.env.WINEPREFIX || "/opt/wine",
  display: process.env.DISPLAY || ":99",
  // Inside Docker the HTTPS proxy is another container, so the API listens on 0.0.0.0 there. It isn't published to the internet.
  apiHost: process.env.API_HOST || "127.0.0.1",
  apiPort: Number(process.env.API_PORT || 8080),
  ingestPort: Number(process.env.INGEST_PORT || 8081),
  // The chart the connector is placed on. Any symbol the broker lists works.
  symbol: process.env.CHART_SYMBOL || "EURUSD",
};
if (env.key.length !== 32) throw new Error("SYNC_KEY must be 64 hex characters");

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const accountsDir = join(env.dataDir, "accounts");
const LOGIN_WAIT_MS = 90_000;
const MAX_DEALS = 200_000;

// ── Passwords are only kept encrypted, so a copy of the disk alone doesn't reveal them. ──
function seal(text) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", env.key, iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
}
function open(sealed) {
  const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", env.key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}

// ── Files for each account ──
const dirOf = (id) => join(accountsDir, id);
const terminalDir = (id) => join(dirOf(id), "mt5");
const readJson = async (path, fallback) => JSON.parse(await readFile(path, "utf8").catch(() => JSON.stringify(fallback)));
const writeJson = (path, value) => writeFile(path, JSON.stringify(value));
// Wine shows the Linux root as drive Z.
const winPath = (path) => `Z:${path.replaceAll("/", "\\")}`;
// MetaTrader writes its own settings as UTF-16 with a byte order mark, and reads them the same way.
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text.replace(/\n/g, "\r\n"), "utf16le")]);
const iniValue = (v) => String(v).replace(/[\r\n]/g, "");

/** Live state per account, held in memory. */
const running = new Map();

async function launch(id) {
  const account = await readJson(join(dirOf(id), "account.json"), null);
  if (!account) return;
  const dir = terminalDir(id);
  const ingest = `http://127.0.0.1:${env.ingestPort}`;
  await mkdir(join(dir, "MQL5", "Presets"), { recursive: true });
  await writeFile(
    join(dir, "MQL5", "Presets", "tradenest.set"),
    utf16(`JournalAddress=${ingest}/ingest/${id}\nAccessToken=${account.token}\nSyncSeconds=60\n`),
  );
  const ini = join(dir, "start.ini");
  await writeFile(
    ini,
    utf16(
      [
        "[Common]",
        `Login=${iniValue(account.login)}`,
        `Password=${iniValue(open(account.password))}`,
        `Server=${iniValue(account.server)}`,
        "KeepPrivate=1",
        "NewsEnable=0",
        "CertInstall=0",
        "[Experts]",
        "AllowLiveTrading=0",
        "AllowDllImport=0",
        "Enabled=1",
        "Account=0",
        "Profile=0",
        "WebRequest=1",
        `WebRequestUrl=${ingest}`,
        "[StartUp]",
        "Expert=TradeNestSync",
        "ExpertParameters=tradenest.set",
        `Symbol=${env.symbol}`,
        "Period=H1",
        "",
      ].join("\n"),
    ),
    { mode: 0o600 },
  );
  const state = running.get(id) ?? { id, status: "connecting", error: null, restarts: 0, startedAt: 0 };
  running.set(id, state);
  state.status = "connecting";
  state.startedAt = Date.now();
  state.stopping = false;
  const child = spawn("wine", [join(dir, "terminal64.exe"), "/portable", `/config:${winPath(ini)}`], {
    env: { ...process.env, WINEPREFIX: env.wineprefix, DISPLAY: env.display, WINEDEBUG: "-all" },
    stdio: "ignore",
  });
  state.child = child;
  // The terminal reads its settings once at start, so the file with the password doesn't stay on disk.
  setTimeout(() => rm(ini, { force: true }).catch(() => undefined), 30_000).unref();
  child.on("exit", () => {
    state.child = null;
    if (state.stopping) return;
    // A refused login won't fix itself, and retrying it could get the account locked by the broker.
    if (state.status === "login_failed") return;
    state.restarts += 1;
    state.status = "connecting";
    const wait = Math.min(5_000 * 2 ** Math.min(state.restarts, 6), 300_000);
    console.log(`terminal ${id} stopped; restarting in ${wait / 1000}s`);
    setTimeout(() => launch(id).catch((e) => console.error("restart failed", id, e)), wait).unref();
  });
}

async function stopTerminal(id) {
  const state = running.get(id);
  if (!state?.child) return;
  state.stopping = true;
  const child = state.child;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 10_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.kill("SIGTERM");
  });
}

/** Reads the terminal's own journal to see whether the broker accepted the login. */
async function loginStatus(id) {
  const logs = join(terminalDir(id), "logs");
  const files = (await readdir(logs).catch(() => [])).filter((f) => f.endsWith(".log")).sort();
  const last = files.at(-1);
  if (!last) return null;
  const raw = await readFile(join(logs, last));
  const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.subarray(2).toString("utf16le") : raw.toString("utf8");
  const lines = text.split(/\r?\n/).filter((l) => /authoriz/i.test(l));
  const line = lines.at(-1);
  if (!line) return null;
  if (/failed|invalid account/i.test(line)) return { status: "login_failed", error: line.replace(/^.*?(authoriz)/i, "$1").trim() };
  if (/authorized on/i.test(line)) return { status: "connected", error: null };
  return null;
}

async function refresh(id) {
  const state = running.get(id);
  if (!state) return null;
  const seen = await loginStatus(id);
  if (seen && state.status !== "stopped") Object.assign(state, seen);
  const info = await readJson(join(dirOf(id), "info.json"), {});
  // A terminal that has posted recently is working, whatever its log says.
  if (info.lastPushAt && info.lastPushAt > state.startedAt) state.status = "connected";
  return { status: state.status, error: state.error, currency: info.currency ?? null, lastPushAt: info.lastPushAt ?? null, restarts: state.restarts };
}

async function waitForLogin(id) {
  const until = Date.now() + LOGIN_WAIT_MS;
  while (Date.now() < until) {
    const now = await refresh(id);
    if (now && now.status !== "connecting") return now;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return { status: "connecting", error: null };
}

async function removeAccount(id) {
  await stopTerminal(id);
  running.delete(id);
  await rm(dirOf(id), { recursive: true, force: true });
}

// ── HTTP helpers ──
async function body(req, limit = 5_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Too large"), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try { return text ? JSON.parse(text) : {}; } catch { throw Object.assign(new Error("That isn't valid JSON"), { status: 400 }); }
}
function send(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
function bearer(req) {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}
function same(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
const validId = (id) => /^[0-9a-f-]{36}$/.test(id);

// ── The API the TradeNest backend calls. Only reachable through the HTTPS proxy. ──
const api = createServer(async (req, res) => {
  try {
    if (!same(bearer(req), env.secret)) return send(res, 401, { message: "Not allowed" });
    const url = new URL(req.url, "http://x");
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && url.pathname === "/health") {
      const states = [...running.values()];
      return send(res, 200, { ok: true, accounts: states.length, connected: states.filter((s) => s.status === "connected").length, freeMemoryMb: Math.round((await import("node:os")).freemem() / 1e6) });
    }

    if (req.method === "POST" && url.pathname === "/accounts") {
      const input = await body(req, 10_000);
      const login = String(input.login ?? "").trim();
      const server = String(input.server ?? "").trim();
      const password = String(input.password ?? "");
      if (input.platform !== "mt5") return send(res, 400, { message: "Signing in by password works for MT5 accounts only. Use the connector for MT4." });
      if (!/^\d{3,20}$/.test(login) || server.length < 2 || server.length > 120 || password.length < 4 || password.length > 128) {
        return send(res, 400, { message: "Check the account number, server and investor password." });
      }
      const id = randomUUID();
      await mkdir(dirOf(id), { recursive: true });
      await cp(env.mt5Base, terminalDir(id), { recursive: true });
      await mkdir(join(terminalDir(id), "MQL5", "Experts"), { recursive: true });
      await cp(env.connector, join(terminalDir(id), "MQL5", "Experts", "TradeNestSync.ex5"));
      await writeJson(join(dirOf(id), "account.json"), { id, platform: "mt5", login, server, password: seal(password), token: randomBytes(24).toString("base64url"), createdAt: Date.now() });
      await launch(id);
      const result = await waitForLogin(id);
      if (result.status === "login_failed") {
        await removeAccount(id);
        return send(res, 400, { message: "MetaTrader refused that login. Check the account number, investor password and server." });
      }
      return send(res, 201, { id, ...result });
    }

    if (parts[0] === "accounts" && parts[1] && validId(parts[1])) {
      const id = parts[1];
      if (!running.has(id)) return send(res, 404, { message: "No such account" });
      if (req.method === "DELETE" && parts.length === 2) {
        await removeAccount(id);
        return send(res, 200, { ok: true });
      }
      if (req.method === "GET" && parts.length === 2) return send(res, 200, await refresh(id));
      if (req.method === "GET" && parts[2] === "deals") {
        const from = Number(url.searchParams.get("from") || 0);
        const deals = Object.values(await readJson(join(dirOf(id), "deals.json"), {})).filter((d) => d.time >= from);
        const info = await readJson(join(dirOf(id), "info.json"), {});
        return send(res, 200, { ...(await refresh(id)), deals, gmtOffset: info.gmtOffset ?? 0 });
      }
    }
    return send(res, 404, { message: "Not found" });
  } catch (err) {
    console.error(err);
    send(res, err.status ?? 500, { message: err.status ? err.message : "The sync server hit a problem" });
  }
});

// ── Where each terminal's connector posts its deals. Only reachable from this machine. ──
const ingest = createServer(async (req, res) => {
  try {
    const match = /^\/ingest\/([0-9a-f-]{36})$/.exec(new URL(req.url, "http://x").pathname);
    if (req.method !== "POST" || !match) return send(res, 404, { message: "Not found" });
    const id = match[1];
    const account = await readJson(join(dirOf(id), "account.json"), null);
    if (!account || !same(bearer(req), account.token)) return send(res, 401, { message: "Not allowed" });
    const payload = await body(req);
    if (payload.account?.login && String(payload.account.login) !== account.login) return send(res, 409, { message: "Wrong account" });
    const path = join(dirOf(id), "deals.json");
    const deals = await readJson(path, {});
    for (const deal of Array.isArray(payload.deals) ? payload.deals : []) {
      if (deal && typeof deal.ticket === "string" && Object.keys(deals).length < MAX_DEALS) deals[deal.ticket] = deal;
    }
    await writeJson(path, deals);
    await writeJson(join(dirOf(id), "info.json"), { currency: payload.account?.currency ?? null, gmtOffset: Number(payload.gmtOffset) || 0, lastPushAt: Date.now() });
    send(res, 200, { ok: true });
  } catch (err) {
    console.error(err);
    send(res, err.status ?? 500, { message: "Couldn't save that" });
  }
});

// ── Start every saved account again after a restart, a few seconds apart so the server isn't swamped. ──
await mkdir(accountsDir, { recursive: true });
const saved = (await readdir(accountsDir)).filter(validId);
for (const [i, id] of saved.entries()) {
  running.set(id, { id, status: "connecting", error: null, restarts: 0, startedAt: Date.now() });
  setTimeout(() => launch(id).catch((e) => console.error("launch failed", id, e)), i * 5_000).unref();
}
await stat(env.mt5Base).catch(() => { throw new Error(`MetaTrader 5 isn't installed at ${env.mt5Base}`); });

api.listen(env.apiPort, env.apiHost, () => console.log(`API on ${env.apiHost}:${env.apiPort}`));
ingest.listen(env.ingestPort, "127.0.0.1", () => console.log(`Connector intake on 127.0.0.1:${env.ingestPort}`));
