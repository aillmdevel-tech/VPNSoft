"use strict";

const fs = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const { promisify, parseArgs } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { ProfileStore, activate, engineFor, profilePath, parse, hostOf, max } = require("./profile-store.cjs");
const { TunError, WindowsTun, cacheProviders, pinnedAddress, pinProviderEndpoint, pinProviders,
  prepareProviders, providerSockets, trustAddresses } = require("./tun.cjs");

const run = promisify(execFile);
const localhost = "127.0.0.1";
const version = "0.5 Journey · Windows";
const engines = path.join(__dirname, "engines");
const assets = path.join(__dirname, "journey");
const curl = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "curl.exe");
const noEnabledServers = "Все серверы выключены";
const defaultTunnel = { socks: 17680, http: 10809, mode: "proxy", lan: "off", method: "GET", timeout: 6, interval: 15,
  sniff: "profile", mux: "profile", ip: "profile", fragment: "profile", engineDNS: "profile" };
const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".webp": "image/webp", ".png": "image/png", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8" };

function normalizeServerFilter(value) {
  const overrides = Array.isArray(value?.overrides) ? value.overrides : [];
  return {
    defaultEnabled: value?.defaultEnabled !== false,
    overrides: [...new Set(overrides.filter(key => typeof key === "string" && /^(host|profile):.{1,255}$/.test(key)))],
  };
}

function isServerEnabled(filter, key) {
  return filter.defaultEnabled !== filter.overrides.includes(key);
}

function options(value) {
  const next = { ...defaultTunnel };
  for (const [key, range] of Object.entries({
    socks: [1024, 65535], timeout: [5, 15],
  })) {
    if (Number.isInteger(value[key]) && value[key] >= range[0] && value[key] <= range[1]) next[key] = value[key];
  }
  const values = { http: [0, 8080, 10809], interval: [15, 30, 60], method: ["GET", "HEAD"],
    sniff: ["profile", "on", "off"], mux: ["profile", "off", "4", "8", "16"], ip: ["profile", "UseIPv4", "UseIPv6"],
    fragment: ["profile", "tlshello"], engineDNS: ["profile", "cloudflare", "google", "quad9"] };
  for (const [key, accepted] of Object.entries(values)) {
    if (accepted.includes(value[key])) next[key] = value[key];
  }
  if (next.http === next.socks) throw new Error("У HTTP и SOCKS5 должны быть разные порты");
  return next;
}

function proxyConfig(config, opts) {
  const external = config.inbounds?.find(p => p.protocol === "socks");
  const udp = opts.mode === "tun";
  const socks = { listen: localhost, port: opts.socks, protocol: "socks", tag: external?.tag || "route-socks",
    settings: { auth: "noauth", udp, ...(udp && { ip: localhost }) } };
  if (opts.sniff === "profile" && external?.sniffing) socks.sniffing = external.sniffing;
  if (opts.sniff === "on") socks.sniffing = { enabled: true, destOverride: ["http", "tls", "quic"], routeOnly: true };
  config.inbounds = opts.http ? [socks, { listen: localhost, port: opts.http, protocol: "http", tag: "route-http" }] : [socks];
  config.log = { access: "none", error: "none", loglevel: "none" };
  delete config.api;
  delete config.reverse;
  delete config.observatory;
  delete config.burstObservatory;
  let direct = config.outbounds.find(x => x.protocol === "freedom" && x.tag)?.tag;
  if (!direct) {
    direct = "route-direct";
    while (config.outbounds.some(x => x.tag === direct)) direct += "-local";
    config.outbounds.push({ tag: direct, protocol: "freedom" });
  }
  const bypass = [
    { type: "field", domain: ["domain:ru", "domain:su", "domain:xn--p1ai", "domain:localhost", "domain:local", "domain:lan", "domain:home.arpa"], outboundTag: direct },
    { type: "field", ip: ["geoip:private", "geoip:ru"], outboundTag: direct },
  ];
  config.routing ||= {};
  config.routing.domainStrategy ||= udp ? "AsIs" : "IPIfNonMatch";
  config.routing.rules = [...(udp ? [] : bypass), ...(config.routing.rules || [])];
  const dns = { cloudflare: "https://1.1.1.1/dns-query", google: "https://8.8.8.8/dns-query", quad9: "https://9.9.9.9/dns-query" }[opts.engineDNS];
  if (dns) config.dns = { ...config.dns, servers: [dns] };
  for (const outbound of config.outbounds) {
    if (["freedom", "blackhole", "dns"].includes(outbound.protocol)) continue;
    const stream = outbound.streamSettings ||= {};
    // Bundles prepared for macOS may pin their sockets to en0.
    if (opts.underlay) (stream.sockopt ||= {}).interface = opts.underlay;
    else if (stream.sockopt) delete stream.sockopt.interface;
    if (opts.ip !== "profile") (stream.sockopt ||= {}).domainStrategy = opts.ip;
    const vision = outbound.settings?.vnext?.some(v => v.users?.some(u => u.flow === "xtls-rprx-vision"));
    if (!vision && opts.mux !== "profile") {
      outbound.mux = opts.mux === "off" ? { enabled: false } : { enabled: true, concurrency: Number(opts.mux) };
    }
  }
  if (opts.fragment === "tlshello") {
    let tag = "route-tls-fragment";
    while (config.outbounds.some(x => x.tag === tag)) tag += "-local";
    const selected = config.outbounds.filter(x => x.streamSettings?.security === "tls" &&
      (!x.streamSettings.network || ["tcp", "raw"].includes(x.streamSettings.network)) && !x.streamSettings.sockopt?.dialerProxy);
    for (const outbound of selected) (outbound.streamSettings.sockopt ||= {}).dialerProxy = tag;
    if (selected.length) config.outbounds.push({ tag, protocol: "freedom",
      ...(opts.underlay && { streamSettings: { sockopt: { interface: opts.underlay } } }), settings: {
      fragment: { packets: "tlshello", length: "100-200", interval: "10-20" },
    } });
  }
  return config;
}

function createNaive(config, port, cert, underlay, cache) {
  if (config.proxy) {
    const u = new URL(config.proxy);
    if (!["https:", "quic:"].includes(u.protocol) || !u.hostname) throw new Error("Проверьте профиль NaiveProxy");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    config = { outbounds: [{ type: "naive", server: host, server_port: Number(u.port || 443),
      username: decodeURIComponent(u.username), password: decodeURIComponent(u.password), quic: u.protocol === "quic:",
      tls: { enabled: true, server_name: host, ...(cert && { certificate: cert.trim().split(/\r?\n/) }) } }] };
  }
  config.log = { disabled: true };
  config.inbounds = [{ type: "socks", listen: localhost, listen_port: port }];
  for (const out of config.outbounds || []) {
    if (out.type !== "naive") continue;
    if (underlay) out.bind_interface = underlay;
    else delete out.bind_interface;
    const ip = pinnedAddress(cache, out.server);
    if (ip) {
      if (out.tls?.enabled) (out.tls.server_name ||= out.server);
      out.server = ip;
    }
  }
  return config;
}

async function freePort(port) {
  const s = net.createServer();
  await new Promise((resolve, reject) => s.once("error", reject).listen(port, localhost, resolve));
  await new Promise(resolve => s.close(resolve));
}

class Route {
  constructor(store, data, candidates, opts, publish, tun = null) {
    this.store = store;
    this.data = data;
    this.candidates = candidates;
    this.opts = opts;
    this.publish = publish;
    this.tun = tun;
    this.children = [];
    this.ctrl = new AbortController();
    this.refreshCandidates = false;
  }
  get signal() { return this.ctrl.signal; }
  launch(name, args, env = {}) {
    const child = spawn(path.join(engines, name + ".exe"), args, {
      cwd: engines, stdio: "ignore", windowsHide: true, env: { ...process.env, ...env },
    });
    const handle = { child, ended: false };
    handle.done = new Promise(resolve => {
      let finish = () => { handle.ended = true; resolve(); };
      child.once("exit", finish);
      child.once("error", error => {
        console.error("Engine start failed", name, error.code || "unknown");
        finish();
      });
    });
    this.children.push(handle);
  }
  async closeChildren() {
    const list = this.children.splice(0);
    for (const { child, ended } of list) if (!ended) child.kill();
    await Promise.all(list.map(x => x.done));
  }
  async start(profile, dir) {
    const engine = engineFor(profile.kind);
    const data = this.store.entries[profilePath(profile)];
    const config = name => path.join(dir, name);
    const json = (name, value) => fs.writeFile(config(name), JSON.stringify(value), { mode: 0o600 });
    const check = [freePort(this.opts.socks)];
    if (this.opts.http) check.push(freePort(this.opts.http));
    if (engine !== "xray" && engine !== "amneziawg") check.push(freePort(profile.port));
    await Promise.all(check);
    let router;
    if (engine === "xray") {
      router = parse(data);
    } else if (engine === "amneziawg") {
      router = { outbounds: [{ protocol: "freedom", tag: "awg-route",
        streamSettings: { sockopt: { interface: "VPNSoft-AWG" } } }] };
    } else {
      router = { outbounds: [{ protocol: "socks", settings: { servers: [{ address: localhost, port: profile.port }] } }] };
      if (engine === "sing-box") {
        const cert = this.store.entries[profilePath(profile, "pem")];
        await json("engine.json", createNaive(parse(data), profile.port, cert && Buffer.from(cert).toString("utf8"),
          this.opts.underlay, this.opts.providerCache));
        this.launch(engine, ["run", "-c", config("engine.json")]);
      } else if (engine === "trusttunnel") {
        let text = Buffer.from(data).toString("utf8");
        const re = /(\[listener\.socks\][^\[]*?\baddress\s*=\s*)"127\.0\.0\.1:\d+"/;
        if (!re.test(text) || /^\[listener\.tun\]/m.test(text)) throw new Error("Нужна настройка SOCKS5 для TrustTunnel");
        text = text.replace(trustAddresses, (line, values) => line.replace(values, values.replace(/"(?:\\.|[^"])*"/g,
          value => JSON.stringify(pinProviderEndpoint(this.opts.providerCache, JSON.parse(value))))));
        await fs.writeFile(config("engine.toml"), text.replace(re, '$1"127.0.0.1:' + profile.port + '"'), { mode: 0o600 });
        this.launch(engine, ["-c", config("engine.toml"), "-l", "error"]);
      } else if (engine === "mieru") {
        const cfg = parse(data);
        cfg.socks5Port = profile.port;
        cfg.socks5ListenLAN = false;
        cfg.httpProxyListenLAN = false;
        delete cfg.httpProxyPort;
        delete cfg.rpcPort;
        const active = cfg.profiles?.find(item => item.profileName === cfg.activeProfile);
        for (const server of active?.servers || []) {
          const ip = pinnedAddress(this.opts.providerCache, server.domainName);
          if (ip) {
            server.ipAddress = ip;
            delete server.domainName;
          }
        }
        await json("engine.json", cfg);
        this.launch(engine, ["run"], { MIERU_CONFIG_JSON_FILE: config("engine.json") });
      }
    }
    this.signal.throwIfAborted();
    if (this.opts.providerCache) pinProviders(router, this.opts.providerCache);
    await json("router.json", proxyConfig(router, this.opts));
    this.launch("xray", ["run", "-c", config("router.json")], { XRAY_LOCATION_ASSET: engines });
  }
  async probe(viaTun = false) {
    if (this.children.some(child => child.ended)) return false;
    const proxy = viaTun ? ["--noproxy", "*"] : ["--noproxy", "", "--socks5-hostname", localhost + ":" + this.opts.socks];
    const args = [...proxy, "--max-time", String(this.opts.timeout),
      "--silent", "--output", "NUL", "--write-out", "%{http_code}"];
    if (this.opts.method === "HEAD") args.push("--head");
    const urls = this.tun ? ["https://chatgpt.com/cdn-cgi/trace", "https://github.com/"]
      : ["https://api.telegram.org/", "https://chatgpt.com/cdn-cgi/trace"];
    const results = await Promise.all(urls.map(url => run(curl, [...args, url], {
      signal: this.signal, windowsHide: true, timeout: (this.opts.timeout + 1) * 1000,
    }).then(result => /^[23]\d\d$/.test(result.stdout), () => false)));
    const healthy = this.tun ? results.every(Boolean) : results.some(Boolean);
    return !this.signal.aborted && healthy && this.children.every(child => !child.ended);
  }
  async probeIPv6() {
    const probe = async address => run(curl, ["--noproxy", "", "--socks5-hostname", localhost + ":" + this.opts.socks,
      "--max-time", "4", "--silent", "--output", "NUL", "--write-out", "%{http_code}", "https://[" + address + "]/cdn-cgi/trace"],
    { signal: this.signal, windowsHide: true, timeout: 5000 }).then(result => /^[23]\d\d$/.test(result.stdout), () => false);
    const results = await Promise.all(["2606:4700:4700::1111", "2606:4700:4700::1001"].map(probe));
    this.signal.throwIfAborted();
    return results.some(Boolean);
  }
  async monitorProtectedExit(profile, signal) {
    const expected = this.opts.protectedExit;
    if (hostOf(profile, this.store.entries) !== expected ||
        (!this.opts.nativeExitPolicy && this.tun.ipv6 !== false)) {
      await this.tun.setVerified(0);
      return;
    }
    const probe = (args, url) => run(curl, ["--ipv4", "--fail", "--silent", "--max-time", "3", ...args, url],
      { signal, windowsHide: true, timeout: 3500 }).then(result => result.stdout.trim(), () => "");
    try {
      while (!signal.aborted && this.children.every(child => !child.ended)) {
        const [trace, socks] = await Promise.all([
          probe(["--noproxy", "*"], "https://1.1.1.1/cdn-cgi/trace"),
          probe(["--noproxy", "", "--socks5-hostname", localhost + ":" + this.opts.socks], "https://api.ipify.org"),
        ]);
        if (signal.aborted) break;
        const verified = trace.split(/\r?\n/).includes("ip=" + expected) && socks === expected &&
          this.children.every(child => !child.ended);
        this.tun.exitMatches = verified;
        await this.tun.setVerified(verified ? 7 : 0, verified ? expected : undefined);
        await delay(2500, null, { signal });
      }
    } finally {
      this.tun.exitMatches = false;
      await this.tun.setVerified(0);
    }
  }
  async tunFailure() {
    const result = await run(curl, ["--noproxy", "*", "--ipv4", "--max-time", "4", "--silent", "--output", "NUL",
      "--write-out", "%{http_code}", "https://1.1.1.1/cdn-cgi/trace"], {
      signal: this.signal, windowsHide: true, timeout: 5000,
    }).then(output => output.stdout, () => "");
    if (/^[23]\d\d$/.test(result)) {
      return new TunError(this.tun.happActive
        ? "Трафик по IP проходит, но сайты не открываются. Активен Happ. Отключите его и повторите проверку TUN."
        : "Трафик по IP проходит, но проверка сайтов через TUN не прошла.");
    }
    return new TunError("Адаптер TUN запустился, но трафик через него не проходит");
  }
  async monitor() {
    const dir = await fs.mkdtemp(path.join(this.data, "running-"));
    let verifiedTun = false;
    let tunDeadline = 0;
    try {
      if (this.tun?.endpoints || this.tun?.broker) {
        this.publish("", this.tun.broker ? "Подготовка маршрута" : "Запуск TUN");
        await this.tun.arm(this.signal);
      }
      while (!this.signal.aborted) {
        for (const profile of this.candidates) {
          this.signal.throwIfAborted();
          this.publish("", "Поиск маршрута");
          let exitWatch;
          const stopExitWatch = async () => {
            if (!exitWatch) return;
            exitWatch.controller.abort();
            await exitWatch.done;
            exitWatch = undefined;
          };
          try {
            const awg = profile.kind === "amneziawg";
            if (this.tun?.broker && (this.tun.nativeAwg || (awg && this.tun.ready))) {
              await this.tun.stop();
              await this.tun.arm(this.signal);
            }
            if (awg) {
              const text = Buffer.from(this.store.entries[profilePath(profile)]).toString("utf8").replace(/^\uFEFF/, "")
                .replace(/^(\s*Endpoint\s*=\s*)(\S+)/gim,
                  (_line, prefix, endpoint) => prefix + pinProviderEndpoint(this.opts.providerCache, endpoint));
              this.publish("", "Запуск TUN");
              await this.tun.start(this.signal, false, text);
              tunDeadline = Date.now() + 25000;
            }
            await this.start(profile, dir);
            await delay(750, null, { signal: this.signal });
            let successes = 0;
            let failed = 0;
            while (failed < 2 && !this.children.some(child => child.ended)) {
              let healthy = await this.probe();
              if (healthy && this.tun) {
                if (!this.tun.ready) {
                  const ipv6 = await this.probeIPv6();
                  this.publish("", "Запуск TUN");
                  await this.tun.start(this.signal, ipv6);
                  tunDeadline = Date.now() + 25000;
                } else if (!awg && !successes && this.tun.ipv6 && !(await this.probeIPv6())) {
                  break;
                }
                await this.tun.verifyRunning();
                healthy = await this.probe(true);
                if (!healthy && !successes) {
                  if (verifiedTun) tunDeadline = Date.now() + 25000;
                  if (Date.now() < tunDeadline) {
                    await delay(1200, null, { signal: this.signal });
                    healthy = await this.probe(true);
                  }
                  if (!healthy) {
                    if (Date.now() >= tunDeadline) throw await this.tunFailure();
                    this.publish("", "Проверяем следующий профиль");
                    break;
                  }
                }
                if (healthy) verifiedTun = true;
              }
              if (!this.opts.protectedExit) {
                await this.tun?.setVerified(healthy ? this.opts.interval + 2 * this.opts.timeout + 8 : 0);
              } else if (healthy && this.tun && !exitWatch) {
                const controller = new AbortController();
                const signal = AbortSignal.any([controller.signal, this.signal]);
                const done = this.monitorProtectedExit(profile, signal).catch(error => {
                  if (!signal.aborted) console.error("VPN exit verification failed", error.message);
                });
                exitWatch = { controller, done };
              } else if (!healthy) {
                await stopExitWatch();
              }
              if (healthy) {
                this.publish(profile.id, this.tun ? "TUN подключён" : "Прокси подключён");
                successes++;
                failed = 0;
              } else {
                if (this.tun && !successes && this.candidates.length > 1) break;
                failed++;
                if (this.tun?.ready) this.publish("", "Проверяем веб-доступ");
              }
              if (failed < 2) await delay((failed ? 2 : this.opts.interval) * 1000, null, { signal: this.signal });
            }
            if (successes) this.publish("", "Переподключение");
          } catch (error) {
            if (this.signal.aborted) break;
            if (this.refreshCandidates) return true;
            if (error instanceof TunError && !(profile.kind === "amneziawg" && this.candidates.length > 1)) throw error;
            if (this.tun && error.code === "EADDRINUSE") throw new TunError("Порт локального прокси занят. Освободите его или измените порт в настройках.");
            const message = error.code === "EADDRINUSE" ? "Локальный порт занят" : "Профиль не запустился";
            this.publish("", message);
          } finally {
            await stopExitWatch();
            if (this.signal.aborted) await this.tun?.stop();
            else if (!this.opts.protectedExit) await this.tun?.setVerified(0);
            await this.closeChildren();
          }
          if (this.refreshCandidates) return true;
        }
        if (!this.signal.aborted) {
          if (this.tun && !verifiedTun) {
            if (this.tun.ready) throw await this.tunFailure();
            throw new TunError(this.opts.preferredProfile || this.opts.server
              ? "Профили выбранного сервера не прошли проверку. Выберите другой сервер или «Автоматический выбор»."
              : "Ни один профиль TUN не прошёл проверку. Проверьте подключение и повторите попытку.");
          }
          this.publish("", "Серверы недоступны. Повторяем проверку");
          await delay(4000, null, { signal: this.signal });
        }
      }
    } catch (error) {
      if (!this.signal.aborted) throw error;
    } finally {
      await this.tun?.stop();
      await this.closeChildren();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
}

async function body(req, limit = max) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    if ((length += chunk.length) > limit) throw new Error("Размер данных превышен");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function reply(res, payload) {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

const defaultData = path.join(process.env.LOCALAPPDATA || __dirname, "VPNSoft", "Journey");

async function startService({ dataDir = defaultData, port = 17681, desktop = false, desktopKey, autoConnect = false,
  broker = null, pickApplications = null, install = null, resumeAtLaunch = false, setupTun = false } = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid local UI port");
  const address = localhost + ":" + port;
  const origin = "http://" + address;
  const data = path.resolve(dataDir);
  await fs.mkdir(data, { recursive: true, mode: 0o700 });
  const windowsProxy = desktop ? new (require("./system-proxy.cjs").SystemProxy)(data) : null;
  const guard = desktop && !broker ? require("./internet-guard.cjs") : null;
  let brokerState = broker ? await broker.request("status").catch(() => null) : null;
  if (setupTun && !brokerState) {
    throw Object.assign(new Error("Служба TUN не ответила после установки. Проверьте службу VPNSoftJourney."), { code: "VPNSOFT_SETUP" });
  }
  const legacyExit = broker ? await fs.readFile(path.join(__dirname, "protected-exit.json"), "utf8")
    .then(text => {
      const { ipv4 } = JSON.parse(text);
      return net.isIPv4(ipv4) ? ipv4 : "invalid";
    }).catch(error => error.code === "ENOENT" ? null : "invalid") : null;
  const configuredExit = () => brokerState?.exitIp || legacyExit;
  let blocked = broker ? (brokerState?.blocked ?? null) : guard ? await guard.isBlocked().catch(() => null) : null;
  const blocksAllApps = () => blocked === true && (!broker || brokerState?.scope === "all");
  let guardBusy = false;
  const cachePath = path.join(data, "provider-ips.json");
  let proxyError = "";
  const applyWindowsProxy = async port => {
    if (!windowsProxy) return;
    try {
      await windowsProxy.update(port);
      proxyError = "";
    } catch (error) {
      proxyError = port
        ? "Не удалось включить системный прокси Windows"
        : "Не удалось восстановить системный прокси Windows";
      console.error(proxyError, error.code || "WinINet");
    }
  };
  await applyWindowsProxy(0);
  const store = new ProfileStore(data, engines);
  await store.load();
  const prefsPath = path.join(data, "preferences.json");
  const prefs = { selected: "", server: "", priority: [], still: false, solarSky: false, systemProxy: false, tunnel: defaultTunnel };
  try { Object.assign(prefs, parse(await fs.readFile(prefsPath))); } catch (error) { if (error.code !== "ENOENT") throw error; }
  prefs.tunnel = options(prefs.tunnel);
  prefs.serverFilter = normalizeServerFilter(prefs.serverFilter);
  prefs.connectionMode = desktop && (blocksAllApps() || prefs.connectionMode === "tun") ? "tun" : "proxy";
  let route = null;
  let active = "";
  let status = "Отключено";
  let busy = false;
  let stopping = false;
  let queue = Promise.resolve();
  let reconnectTimer;

  const savePrefs = async (value = prefs) => {
    await fs.writeFile(prefsPath + ".tmp", JSON.stringify(value), { mode: 0o600 });
    await fs.rename(prefsPath + ".tmp", prefsPath);
  };
  if (setupTun) {
    prefs.connectionMode = "tun";
    prefs.connectOnLogin = true;
    await savePrefs();
  }
  let connectAfterImport = prefs.connectOnLogin === true && prefs.connectionMode === "tun" && store.profiles.length === 0;
  if (connectAfterImport) status = "Импортируйте VPN-профиль";
  const catalog = async () => {
    const items = await store.catalog();
    for (const item of items) {
      item.serverKey = item.endpoint ? "host:" + item.endpoint.toLowerCase() : "profile:" + item.id;
      item.serverDisabled = !isServerEnabled(prefs.serverFilter, item.serverKey);
      if (item.kind === "amneziawg" && (!broker || prefs.connectionMode !== "tun")) {
        item.unavailable = true;
        item.unavailableReason = broker ? "AmneziaWG работает в режиме TUN" : "Для AmneziaWG нужна служба VPNSoft";
      }
    }
    if (prefs.connectionMode === "tun") {
      for (const item of items) {
        if (item.unavailable) {
          item.unavailableReason ||= item.kind === "amneziawg"
            ? "Требуется разрешённое Windows ядро AmneziaWG" : "Ядро протокола отсутствует";
          continue;
        }
        if (!broker && blocked && engineFor(item.kind) !== "xray") {
          item.unavailable = true;
          item.unavailableReason = "Для защиты с этим протоколом нужна служба VPNSoft";
          continue;
        }
        const profile = store.profiles.find(candidate => candidate.id === item.id);
        if (!providerSockets(profile, store).length) {
          item.unavailable = true;
          item.unavailableReason = "В профиле отсутствует адрес VPN-сервера";
        }
      }
    }
    return items;
  };
  const state = async () => {
    const items = await catalog();
    const valid = items.some(p => p.id === prefs.selected && !p.unavailable && !p.serverDisabled);
    const servers = new Map(items.map(item => [item.serverKey, !item.serverDisabled]));
    const enabled = [...servers.values()].filter(Boolean).length;
    const proxy = windowsProxy && { enabled: !!prefs.systemProxy, active: !!windowsProxy.port, error: proxyError };
    const tun = desktop ? { selected: prefs.connectionMode === "tun", active: !!(active && route?.tun?.ready),
      ipv6: route?.tun?.ipv6 ?? null } : null;
    const label = active ? (tun?.active ? "TUN подключён" : proxy?.active ? "Прокси Windows" : "Локальный прокси")
      : !route && servers.size && !enabled ? noEnabledServers : status;
    return { version, platform: "windows", phase: route ? (active ? "connected" : "travel") : "home",
      status: label, windowsProxy: proxy, tun, count: items.length, catalog: items, active, busy: busy || stopping,
      internetGuard: desktop ? {
        blocked, pending: guardBusy, supportsApps: !!broker, serviceReady: !!brokerState, needsSetup: !!install,
        scope: brokerState?.scope || "all", apps: brokerState?.apps || [],
        exitIp: configuredExit(), exitMatches: !!route?.tun?.exitMatches,
        accessVerified: !!route?.tun?.accessVerified,
        accessError: route?.tun?.verificationError?.match(/0x[0-9a-f]{8}/i)?.[0] || null,
      } : null,
      routeFallback: !!(active && route?.opts.preferredProfile && active !== route.opts.preferredProfile),
      serverFilter: { defaultEnabled: prefs.serverFilter.defaultEnabled, hasOverrides: !!prefs.serverFilter.overrides.length,
        total: servers.size, enabled },
      selected: valid ? prefs.selected : "", server: valid ? prefs.server : "",
      priority: prefs.priority, still: prefs.still, solarSky: prefs.solarSky, tunnelOptions: prefs.tunnel,
      activeSocks: route?.opts.socks || 0, activeHttp: route?.opts.http || 0,
      sharedAddress: route ? localhost + ":" + route.opts.socks : "",
      route: items.find(p => p.id === active)?.name || active };
  };
  const stop = async () => {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    const current = route;
    active = "";
    stopping = true;
    status = "Отключение";
    try {
      await applyWindowsProxy(0);
      if (current) {
        current.ctrl.abort();
        await current.done;
      }
    } finally {
      route = null;
      stopping = false;
      status = "Отключено";
    }
  };
  const retryPinnedRoute = () => {
    if ((!blocked && !net.isIPv4(legacyExit)) || !configuredExit() || prefs.server !== configuredExit() ||
        prefs.connectionMode !== "tun" || stopping || reconnectTimer) return;
    const timer = setTimeout(() => {
      const reconnect = queue.then(async () => {
        if (reconnectTimer !== timer) return;
        reconnectTimer = undefined;
        if (prefs.server !== configuredExit() || prefs.connectionMode !== "tun") return;
        await start();
      });
      queue = reconnect.catch(error => {
        status = error instanceof TunError ? error.message : "Не удалось восстановить VPN";
        retryPinnedRoute();
      });
    }, 5000);
    reconnectTimer = timer;
  };
  const start = async () => {
    if (route) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    if (blocked === null && (guard || broker)) {
      if (broker) {
        brokerState = await broker.request("status").catch(() => null);
        blocked = brokerState?.blocked ?? null;
      }
      if (blocked === null) throw new TunError("Не удалось проверить блокировку интернета Windows");
    }
    const items = await catalog();
    if (items.length && items.every(item => item.serverDisabled)) throw new TunError(noEnabledServers);
    const available = items.filter(item => !item.unavailable && !item.serverDisabled);
    const usable = new Set(available.map(item => item.id));
    const selected = available.find(p => p.id === prefs.selected);
    if (!selected) {
      prefs.selected = "";
      prefs.server = "";
    }
    const preferredProfile = !prefs.server && selected ? selected.id : "";
    const preferredEndpoint = prefs.connectionMode === "tun" && preferredProfile ? selected.endpoint : "";
    const sorted = new Map(prefs.priority.map((id, i) => [id, i]));
    let candidates = [];
    for (const p of store.profiles) {
      if (!usable.has(p.id)) continue;
      if (prefs.server && hostOf(p, store.entries) !== prefs.server) continue;
      if (preferredProfile && p.id !== preferredProfile &&
          (!preferredEndpoint || hostOf(p, store.entries) !== preferredEndpoint)) continue;
      candidates.push(p);
    }
    if (!candidates.length) throw new Error("Нет доступного профиля для подключения");
    const order = profile => profile.id === preferredProfile ? -1 : (sorted.get(profile.id) ?? 99);
    candidates.sort((a, b) => order(a) - order(b));
    if ([prefs.tunnel.socks, prefs.tunnel.http].includes(port)) throw new Error("Порт прокси совпадает с портом интерфейса");
    let tun = null;
    let underlay;
    let providerCache = null;
    if (prefs.connectionMode === "tun") {
      await fs.access(path.join(engines, "wintun.dll")).catch(() => { throw new TunError("В сборке отсутствует драйвер Wintun"); });
      if (blocksAllApps())
        providerCache = await fs.readFile(cachePath).then(parse, () => ({}));
      const providers = await prepareProviders(candidates, store, providerCache);
      candidates = providers.profiles;
      underlay = providers.underlay;
      providerCache = providers.resolved;
      tun = new WindowsTun(data, engines, providers.bypass, prefs.tunnel.socks, providers.happActive,
        !broker && blocked ? providers.endpoints : null, broker, providers.sockets);
    } else if (prefs.systemProxy && windowsProxy && !prefs.tunnel.http) {
      throw new Error("Включите HTTP-прокси в настройках подключения");
    }
    const current = new Route(store, data, candidates, {
      ...prefs.tunnel, mode: prefs.connectionMode, server: prefs.server, preferredProfile, underlay, providerCache,
      protectedExit: blocked ? configuredExit() : null, nativeExitPolicy: !!brokerState?.exitIp,
    }, (id, message) => {
      if (route !== current || stopping) return;
      active = id;
      status = message;
      if (id && !tun && prefs.systemProxy && windowsProxy && windowsProxy.port !== current.opts.http) {
        void applyWindowsProxy(current.opts.http);
      }
    }, tun);
    route = current;
    status = "Поиск маршрута";
    current.done = current.monitor().then(refresh => {
      if (!refresh || stopping || route !== current) return;
      const resume = queue.then(async () => {
        if (stopping || route !== current || current.signal.aborted) return;
        await stop();
        await start();
      });
      queue = resume.catch(error => {
        status = error instanceof TunError ? error.message : "Не удалось обновить маршрут";
      });
    }).catch(async error => {
      if (route !== current || stopping) return;
      route = null;
      active = "";
      status = error instanceof TunError ? error.message : "Не удалось запустить подключение";
      await applyWindowsProxy(0);
      retryPinnedRoute();
    });
  };
  const changeServerFilter = async (type, value) => {
    const items = await catalog();
    const old = prefs.serverFilter;
    let next;
    if (type === "servers-enable-all") {
      next = { defaultEnabled: true, overrides: [] };
    } else {
      const { key, enabled } = JSON.parse(value);
      if (!items.some(item => item.serverKey === key)) throw new Error("Сервер уже удалён");
      if (type === "server-only") {
        next = { defaultEnabled: false, overrides: [key] };
      } else {
        if (typeof enabled !== "boolean") throw new Error("Неверное состояние сервера");
        if (isServerEnabled(old, key) === enabled) return;
        const overrides = old.overrides.filter(item => item !== key);
        if (enabled !== old.defaultEnabled) overrides.push(key);
        next = { defaultEnabled: old.defaultEnabled, overrides };
      }
    }
    if (next.defaultEnabled === old.defaultEnabled && next.overrides.length === old.overrides.length &&
        next.overrides.every(key => old.overrides.includes(key))) return;
    const enabled = items.filter(item => isServerEnabled(next, item.serverKey));
    const selection = enabled.some(item => item.id === prefs.selected) ? {} : { selected: "", server: "" };
    const updated = { ...prefs, ...selection, serverFilter: next };
    await savePrefs(updated);
    Object.assign(prefs, updated);
    if (!route) return;
    if (enabled.some(item => item.id === active)) {
      // Rebuild the engine's endpoint exclusions and candidates before the next connection attempt.
      route.refreshCandidates = true;
      return;
    }
    await stop();
    if (enabled.some(item => !item.unavailable)) {
      try { await start(); }
      catch (error) { status = error instanceof TunError ? error.message : "Не удалось обновить маршрут"; }
    }
  };
  const setGuard = async enable => {
    const resume = !!route;
    const keepTunnel = !!(route?.tun?.broker && route.tun.ready);
    guardBusy = true;
    try {
      if (enable && blocked === false) await cacheProviders(store.profiles, store, cachePath);
      if (broker) {
        brokerState = await broker.request("policy", { enable });
        blocked = brokerState.blocked;
      } else {
        await guard.setBlocked(enable);
        blocked = enable;
      }
      if (!enable) return;
      if (resume && !keepTunnel) await stop();
      prefs.connectionMode = "tun";
      await savePrefs();
      if (resume && !keepTunnel) await start();
    } catch (error) {
      const code = error.message.match(/\(0x[0-9A-Fa-f]{8}\)/)?.[0];
      if (code && !/[А-Яа-яЁё]/.test(error.message)) throw new Error("Windows отклонила правила защиты " + code);
      throw error;
    } finally {
      if (broker) {
        brokerState = await broker.request("status").catch(() => null);
        blocked = brokerState?.blocked ?? null;
      } else {
        blocked = await guard.isBlocked().catch(() => null);
      }
      guardBusy = false;
    }
  };
  const configureGuard = async (scope, apps) => {
    if (!broker) throw new Error("Установите фоновую службу VPNSoft");
    guardBusy = true;
    try {
      brokerState = await broker.request("policy", { scope, apps });
      blocked = brokerState.blocked;
    } catch (error) {
      const code = error.message.match(/\(0x[0-9A-Fa-f]{8}\)/)?.[0];
      if (code && !/[А-Яа-яЁё]/.test(error.message)) throw new Error("Windows отклонила правила защиты " + code);
      throw error;
    } finally { guardBusy = false; }
  };
  const change = async (action, value, bytes) => {
    if (route) throw new Error("Сначала отключите прокси");
    busy = true;
    try {
      if (action === "zip") return await store.importZip(bytes);
      if (action === "activate") return await activate(store, value);
      if (action === "delete") {
        const ids = JSON.parse(value);
        if (!Array.isArray(ids)) throw new Error("Выберите профили");
        await store.delete(ids);
        if (ids.includes(prefs.selected)) { prefs.selected = ""; prefs.server = ""; }
        prefs.priority = prefs.priority.filter(id => !ids.includes(id));
        await savePrefs();
        return "Профили удалены";
      }
      return await store.add(action, value);
    } finally {
      busy = false;
    }
  };
  const action = async (type, value, bytes) => {
    if (type === "connect") {
      await start();
    } else if (type === "disconnect") {
      connectAfterImport = false;
      await stop();
    } else if (["server-enabled", "server-only", "servers-enable-all"].includes(type)) {
      await changeServerFilter(type, value);
    } else if (type === "internet-guard") {
      if ((!guard && !broker) || !["true", "false"].includes(value)) throw new Error("Неверный режим защиты Windows");
      await setGuard(value === "true");
    } else if (type === "internet-guard-config") {
      const { scope, apps } = JSON.parse(value);
      if (!["all", "selected"].includes(scope) || !Array.isArray(apps)) throw new Error("Неверный список защиты");
      await configureGuard(scope, apps);
    } else if (type === "internet-guard-pick") {
      if (!broker || !pickApplications) throw new Error("Откройте установленный VPNSoft");
      const apps = await pickApplications();
      if (apps.length) await configureGuard(brokerState?.scope || "all", [...(brokerState?.apps || []), ...apps]);
    } else if (type === "install-service") {
      if (!install) throw new Error("Фоновая служба VPNSoft уже установлена");
      guardBusy = true;
      try { await install(); }
      finally { guardBusy = false; }
    } else if (["connect-server", "connect-priority", "select"].includes(type)) {
      const item = (await catalog()).find(p => p.id === value);
      if (item?.serverDisabled) throw new Error("Сервер выключен. Включите его в списке серверов.");
      if ((!item || item.unavailable) && (value || type !== "select")) throw new Error("Профиль недоступен в Windows");
      const server = type === "connect-server" ? item.endpoint : "";
      const changed = prefs.selected !== value || prefs.server !== server;
      const resume = !!route && changed;
      if (resume) await stop();
      prefs.selected = value;
      prefs.server = server;
      await savePrefs();
      if (resume || type !== "select") await start();
    } else if (type === "shutdown") {
      if (desktop) throw new Error("Закройте окно VPNSoft для завершения работы");
      await stop();
      setImmediate(() => server.close());
    } else if (type === "windows-proxy") {
      if (!windowsProxy) throw new Error("Откройте VPNSoft.exe, чтобы управлять прокси Windows");
      if (prefs.connectionMode === "tun") throw new Error("В режиме TUN системный прокси Windows не нужен");
      const enabled = value === "true";
      if (enabled && !(route?.opts.http ?? prefs.tunnel.http)) {
        throw new Error("Включите HTTP-прокси в настройках подключения");
      }
      prefs.systemProxy = enabled;
      await savePrefs();
      if (!enabled || active) await applyWindowsProxy(enabled ? route.opts.http : 0);
      if (proxyError) throw new Error(proxyError);
    } else if (type === "connection-mode") {
      if (!desktop || !["proxy", "tun"].includes(value)) throw new Error("Неверный режим подключения");
      if (route) throw new Error("Отключите подключение, чтобы сменить режим");
      if (blocksAllApps() && value !== "tun") throw new Error("При блокировке прямого интернета доступен только TUN");
      prefs.connectionMode = value;
      await savePrefs();
    } else if (["motion", "solar-sky", "priority", "tunnel-options"].includes(type)) {
      if (type === "motion") prefs.still = value === "true";
      if (type === "solar-sky") prefs.solarSky = value === "true";
      if (type === "tunnel-options") {
        const tunnel = options(JSON.parse(value));
        if (!tunnel.http && prefs.connectionMode === "proxy" && prefs.systemProxy && windowsProxy) {
          throw new Error("Сначала выключите прокси Windows");
        }
        prefs.tunnel = tunnel;
      }
      if (type === "priority") {
        const ids = JSON.parse(value);
        if (!Array.isArray(ids)) throw new Error("Неверный порядок профилей");
        prefs.priority = [...new Set(ids)].filter(id => store.profiles.some(p => p.id === id));
      }
      await savePrefs();
    } else if (["zip", "activate", "import", "subscribe", "delete"].includes(type)) {
      const message = await change(type, value, bytes);
      if (connectAfterImport && type !== "delete" && prefs.connectionMode === "tun" && store.profiles.length) {
        connectAfterImport = false;
        try { await start(); }
        catch (error) { status = error instanceof TunError ? error.message : "Профиль сохранён. Не удалось запустить TUN"; }
      }
      return { ok: true, message };
    } else if (["copy-json", "profile-qr", "share-qr-image", "share"].includes(type)) {
      return { ok: true, data: await store.export(type, value) };
    } else {
      throw new Error("Команда недоступна в Windows");
    }
    return { ok: true };
  };
  const server = http.createServer({ requestTimeout: 20000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.headers.host !== address || (req.headers["sec-fetch-site"] === "cross-site" && req.url.startsWith("/api/"))) {
      res.writeHead(403).end();
      return;
    }
    try {
      const url = new URL(req.url, origin);
      if (req.method === "GET" && url.pathname === "/api/state") return reply(res, await state());
      if (req.method === "POST" && ["/api/action", "/api/zip"].includes(url.pathname)) {
        if (req.headers.origin !== origin || req.headers["x-route-client"] !== "Journey") {
          res.writeHead(403).end();
          return;
        }
        const zip = url.pathname === "/api/zip";
        const bytes = await body(req, zip ? max : max * 2);
        const payload = zip ? { action: "zip", value: "" } : parse(bytes);
        if (typeof payload.action !== "string" || (payload.value !== undefined && typeof payload.value !== "string")) throw new Error("Неверный запрос");
        if (["internet-guard", "internet-guard-config", "internet-guard-pick", "install-service"].includes(payload.action) &&
            (!desktopKey || req.headers["x-vpnsoft-desktop"] !== desktopKey)) {
          return res.writeHead(403).end();
        }
        const task = queue.then(() => action(payload.action, payload.value || "", bytes));
        queue = task.catch(() => {});
        return reply(res, await task);
      }
      if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
      if (url.pathname === "/favicon.ico") return res.writeHead(204).end();
      if (url.pathname.startsWith("/api/")) return res.writeHead(404).end();
      const pathname = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
      const file = path.resolve(assets, "." + pathname);
      if (!file.startsWith(assets + path.sep)) return res.writeHead(403).end();
      const contentType = mime[path.extname(file)];
      if (!contentType) return res.writeHead(404).end();
      const content = await fs.readFile(file).catch(() => null);
      if (!content) return res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-cache", "Content-Length": content.length });
      res.end(req.method === "HEAD" ? undefined : content);
    } catch (error) {
      const safe = !error.code && !(error instanceof SyntaxError) && /[А-Яа-яЁё]/.test(error.message) && error.message.length < 150;
      reply(res, { ok: false, message: safe ? error.message : "Не удалось обработать запрос. Проверьте профиль или адрес" });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, localhost, () => {
      server.off("error", reject);
      resolve();
    });
  });
  if (store.profiles.length && (setupTun || resumeAtLaunch ||
      (autoConnect && (blocked || net.isIPv4(legacyExit) || (prefs.connectOnLogin === true && prefs.connectionMode === "tun"))))) {
    queue = start().catch(error => {
      status = error instanceof TunError ? error.message : "Не удалось подключиться при запуске";
      retryPinnedRoute();
    });
  }
  return {
    origin,
    state,
    desktopAction(type, value = "") {
      const next = queue.then(() => action(type, value));
      queue = next.catch(() => {});
      return next;
    },
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      await queue;
      await stop();
      await closed;
    },
  };
}

module.exports = { defaultData, startService };

if (require.main === module) {
  const { values } = parseArgs({ options: {
    data: { type: "string", default: defaultData },
    port: { type: "string", default: "17681" },
  } });
  startService({ dataDir: values.data, port: Number(values.port) }).then(service => {
    console.log("Journey " + service.origin + "/");
    for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => void service.close());
  }).catch(error => {
    console.error("Journey startup failed:", error.code || "configuration");
    process.exitCode = 1;
  });
}
