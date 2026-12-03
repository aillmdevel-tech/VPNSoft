const fs = require("node:fs/promises");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const app = path.join(process.env.ProgramFiles, "VPNSoft", "resources", "app");
const engines = path.join(app, "engines");
const { ProfileStore, profilePath, parse } = require(path.join(app, "profile-store.cjs"));
const loopback = "127.0.0.1";
const { primaryServer, exitServer, profileId } = JSON.parse(readFileSync(path.join(__dirname, "config.json"), "utf8"));
if (!net.isIPv4(primaryServer) || !net.isIPv4(exitServer) || primaryServer === exitServer ||
    typeof profileId !== "string" || !profileId.trim()) {
  throw new Error("config.json must specify two different server IPv4 addresses and an installed profile ID");
}
const proxyPort = 17733;
const run = promisify(execFile);
const curl = path.join(process.env.SystemRoot, "System32", "curl.exe");
const statusPath = path.join(__dirname, "status.json");
const pausePath = path.join(__dirname, "pause");
const sockets = new Set();
let verifiedUntil = 0;
let engine = null;
let closed = false;
let state = "";

async function report(next) {
  if (state === next) return;
  state = next;
  await fs.writeFile(statusPath, JSON.stringify({
    state, server: exitServer, parent: primaryServer, port: proxyPort, pid: process.pid,
    changedAt: new Date().toISOString(),
  }) + "\n").catch(() => {});
}

function block() {
  verifiedUntil = 0;
  for (const socket of sockets) socket.destroy();
}

function attach(socket) {
  sockets.add(socket);
  socket.on("error", () => socket.destroy());
  socket.once("close", () => sockets.delete(socket));
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: loopback, port, exclusive: true }, () => {
      server.removeListener("error", reject);
      resolve(server.address().port);
    });
  });
}

async function startEngine() {
  const store = new ProfileStore(path.join(process.env.LOCALAPPDATA, "VPNSoft", "Journey"), engines);
  await store.load();
  const profile = store.profiles.find(item => item.id === profileId);
  if (!profile) throw new Error("profile-missing");
  const source = parse(store.entries[profilePath(profile)]);
  const outbound = source.outbounds?.[0];
  const stream = outbound?.streamSettings;
  const peer = outbound?.settings?.vnext?.[0];
  if (source.outbounds.length !== 1 || outbound.protocol !== "vless" ||
      outbound.settings.vnext.length !== 1 || peer.address !== exitServer || peer.port !== 443 ||
      stream?.network !== "xhttp" || stream.security !== "tls" ||
      stream.xhttpSettings?.downloadSettings || stream.xhttpSettings?.extra?.downloadSettings ||
      stream.tlsSettings?.allowInsecure || outbound.proxySettings || stream.sockopt) {
    throw new Error("profile-changed");
  }
  const reservation = net.createServer();
  const port = await listen(reservation, 0);
  await new Promise(resolve => reservation.close(resolve));
  outbound.tag = "exit";
  stream.sockopt = { dialerProxy: "primary" };
  const config = {
    log: { access: "none", error: "none", loglevel: "none" },
    inbounds: [{ listen: loopback, port, protocol: "http", tag: "local-http" }],
    outbounds: [outbound, {
      tag: "primary", protocol: "socks",
      settings: { servers: [{ address: loopback, port: 17680 }] },
    }],
    routing: { rules: [{ type: "field", inboundTag: ["local-http"], outboundTag: "exit" }] },
  };
  const child = spawn(path.join(engines, "xray.exe"), ["run", "-c", "stdin:", "-format", "json"], {
    cwd: engines, stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
  });
  const handle = { child, port };
  engine = handle;
  const offline = () => {
    if (engine !== handle) return;
    engine = null;
    block();
  };
  child.once("error", offline);
  child.once("exit", offline);
  child.stdin.on("error", offline);
  child.stdin.end(JSON.stringify(config));
  return handle;
}

async function primaryActive() {
  try {
    const response = await fetch("http://127.0.0.1:17681/api/state", { signal: AbortSignal.timeout(1500) });
    const current = await response.json();
    return response.ok && current.phase === "connected" && current.tun?.active === true &&
      current.server === primaryServer && current.activeSocks === 17680;
  } catch {
    return false;
  }
}

async function exitIp(port) {
  const { stdout } = await run(curl, ["--disable", "--noproxy", "", "--proxy",
    "http://" + loopback + ":" + port, "--fail", "--silent", "--max-time", "4",
    "https://api.ipify.org/"], { timeout: 4500, windowsHide: true, maxBuffer: 1024 });
  return stdout.trim();
}

async function paused() {
  try {
    await fs.access(pausePath);
    return true;
  } catch (error) {
    return error.code !== "ENOENT";
  }
}

async function check() {
  try {
    if (await paused() || !await primaryActive()) {
      block();
      await report("blocked");
      return;
    }
    const current = engine || await startEngine();
    if (await exitIp(current.port) !== exitServer || await paused() || !await primaryActive() || engine !== current) {
      block();
      await report("blocked");
      return;
    }
    verifiedUntil = performance.now() + 5500;
    await report("ready");
  } catch {
    block();
    await report("blocked");
  }
}

const proxy = net.createServer({ pauseOnConnect: true }, async client => {
  attach(client);
  const current = engine;
  if (!current || performance.now() >= verifiedUntil || !await primaryActive() ||
      client.destroyed || current !== engine || performance.now() >= verifiedUntil) {
    client.destroy();
    return;
  }
  const upstream = net.connect(current.port, loopback);
  attach(upstream);
  client.once("close", () => upstream.destroy());
  upstream.once("close", () => client.destroy());
  client.pipe(upstream).pipe(client);
});

async function main() {
  await listen(proxy, proxyPort);
  await report("blocked");
  const expiry = setInterval(() => {
    if (verifiedUntil && performance.now() >= verifiedUntil) {
      block();
      void report("blocked");
    }
  }, 250);
  expiry.unref();
  while (!closed) {
    await check();
    await delay(2000);
  }
}

function stop() {
  closed = true;
  block();
  proxy.close();
  engine?.child.kill();
}

process.once("SIGTERM", stop);
process.once("SIGINT", stop);
process.once("exit", () => engine?.child.kill());
main().catch(() => {
  stop();
  process.exitCode = 1;
});
