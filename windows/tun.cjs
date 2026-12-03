"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const dns = require("node:dns/promises");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { engineFor, profilePath, parse } = require("./profile-store.cjs");
const tunTemplate = require("./tun-template.json");

const exec = promisify(execFile);
const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const adapterName = "VPNSoft-TUN";
const ps = value => "'" + value.replaceAll("'", "''") + "'";

class TunError extends Error {}

function wireguardEndpoint(endpoint) {
  const match = typeof endpoint === "string" && endpoint.match(/^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/);
  return match && { address: match[1] || match[2], port: Number(match[3]) };
}

const trustAddresses = /^\s*addresses\s*=\s*\[((?:"(?:\\.|[^"])*"|[^"\]])*)\]/m;

function providerSockets(profile, store) {
  try {
    const data = store.entries[profilePath(profile)];
    let sockets;
    switch (profile.kind) {
      case "trusttunnel": {
        const addresses = Buffer.from(data).toString("utf8").match(trustAddresses)?.[1] || "";
        sockets = [...addresses.matchAll(/"(?:\\.|[^"])*"/g)].map(entry => wireguardEndpoint(JSON.parse(entry[0])));
        break;
      }
      case "amneziawg":
        sockets = [...Buffer.from(data).toString("utf8").matchAll(/^\s*Endpoint\s*=\s*(\S+)/gim)]
          .map(entry => wireguardEndpoint(entry[1]));
        break;
      case "naive": {
        const config = parse(data);
        const proxy = config.proxy && new URL(config.proxy);
        sockets = proxy
          ? [{ address: proxy.hostname.replace(/^\[|\]$/g, ""), port: Number(proxy.port || 443) }]
          : (config.outbounds || []).filter(entry => entry.type === "naive")
            .map(entry => ({ address: entry.server, port: entry.server_port }));
        break;
      }
      case "mieru": {
        const config = parse(data);
        const active = config.profiles?.find(item => item.profileName === config.activeProfile);
        sockets = (active?.servers || []).flatMap(server => (server.portBindings || []).flatMap(binding => {
          if (Number.isInteger(binding.port)) return [{ address: server.ipAddress || server.domainName, port: binding.port }];
          const range = /^(\d+)-(\d+)$/.exec(binding.portRange || "");
          const count = range ? Number(range[2]) - Number(range[1]) + 1 : 0;
          if (count < 1 || count > 128) return [];
          return Array.from({ length: count }, (_, index) =>
            ({ address: server.ipAddress || server.domainName, port: Number(range[1]) + index }));
        }));
        break;
      }
      default:
        sockets = parse(data).outbounds.flatMap(({ settings = {} }) => [
          ...(settings.vnext || []),
          ...(settings.servers || []),
          ...(settings.peers || []).map(peer => wireguardEndpoint(peer.endpoint)),
          settings,
        ]);
    }
    return sockets.filter(server => typeof server?.address === "string" && server.address.length < 256 &&
      Number.isInteger(server.port) && server.port > 0 && server.port <= 65535);
  } catch {
    return [];
  }
}

async function resolveProfiles(candidates, store, cache = null) {
  const lookups = new Map();
  const resolve = host => {
    if (net.isIP(host)) return [host];
    if (cache) return Array.isArray(cache[host]) ? cache[host].filter(ip => typeof ip === "string" && net.isIP(ip)) : [];
    if (!lookups.has(host)) {
      lookups.set(host, dns.lookup(host, { all: true }).then(result => result.map(item => item.address), () => []));
    }
    return lookups.get(host);
  };
  const found = await Promise.all(candidates.map(async profile => {
    const sockets = providerSockets(profile, store);
    if (!sockets.length) return null;
    const records = await Promise.all(sockets.map(async ({ address, port }) => ({ address, port, ips: await resolve(address) })));
    return records.every(record => record.ips.length) ? { profile, records } : null;
  }));
  return found.filter(Boolean);
}

async function cacheProviders(candidates, store, target) {
  const resolved = await resolveProfiles(candidates, store);
  const cache = Object.fromEntries(resolved.flatMap(item =>
    item.records.filter(record => !net.isIP(record.address)).map(record => [record.address, record.ips])));
  await fs.writeFile(target + ".tmp", JSON.stringify(cache), { mode: 0o600 });
  await fs.rename(target + ".tmp", target);
}

function pinnedAddress(cache, host) {
  const addresses = cache?.[host];
  if (!Array.isArray(addresses)) return null;
  return addresses.find(ip => typeof ip === "string" && net.isIP(ip) === 4)
    || addresses.find(ip => typeof ip === "string" && net.isIP(ip) === 6);
}

function pinProviderEndpoint(cache, value) {
  const endpoint = wireguardEndpoint(value);
  const ip = endpoint && pinnedAddress(cache, endpoint.address);
  return ip ? (net.isIP(ip) === 6 ? "[" + ip + "]" : ip) + ":" + endpoint.port : value;
}

function pinProviders(config, cache) {
  for (const outbound of config.outbounds) {
    const settings = outbound.settings || {};
    for (const server of [...(settings.vnext || []), ...(settings.servers || []), settings]) {
      const original = server.address;
      const ip = pinnedAddress(cache, original);
      if (!ip) continue;
      server.address = ip;
      const stream = outbound.streamSettings;
      if (stream?.security === "tls" && !stream.tlsSettings?.serverName) (stream.tlsSettings ||= {}).serverName = original;
    }
    for (const peer of settings.peers || []) peer.endpoint = pinProviderEndpoint(cache, peer.endpoint);
  }
}

async function prepareProviders(candidates, store, cache = null) {
  const usable = await resolveProfiles(candidates, store, cache);
  if (!usable.length) throw new TunError(cache
    ? "Защите нужен известный IP сервера. Разрешите интернет, затем снова включите защиту."
    : "Для TUN нужен доступный профиль с известным адресом сервера");
  const { stdout } = await exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$adapters = @(Get-NetAdapter -IncludeHidden | Where-Object { $_.Status -eq 'Up' })",
    "$routes = @(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -PolicyStore ActiveStore | Sort-Object { $_.RouteMetric + $_.InterfaceMetric })",
    "$physical = @($adapters | Where-Object { $_.HardwareInterface } | ForEach-Object ifIndex)",
    "$route = $routes | Where-Object { $physical -contains $_.InterfaceIndex } | Select-Object -First 1",
    "if (!$route) { $local = @($adapters | Where-Object { $_.InterfaceDescription -notmatch 'Wintun|WireGuard|VPN|Tunnel|TAP|PPP' -and $_.Name -notmatch '(^|[-_ ])TUN($|[-_ ])|happ-xray' } | ForEach-Object ifIndex); $route = $routes | Where-Object { $local -contains $_.InterfaceIndex } | Select-Object -First 1 }",
    "if ($route) { $other = $routes | Where-Object { $_.InterfaceAlias -match 'happ-xray' } | Select-Object -First 1; @{ name=$route.InterfaceAlias; happ=[bool]$other } | ConvertTo-Json -Compress }",
  ].join("; ")], { windowsHide: true, timeout: 8000 }).catch(() => ({ stdout: "" }));
  let network;
  try { network = JSON.parse(stdout); } catch {}
  if (!network?.name) throw new TunError("Windows не нашла обычный сетевой адаптер для подключения TUN");
  return {
    underlay: network.name,
    happActive: network.happ,
    profiles: usable.map(item => item.profile),
    resolved: Object.fromEntries(usable.flatMap(item =>
      item.records.filter(record => !net.isIP(record.address)).map(record => [record.address, record.ips]))),
    bypass: [...new Set(usable.flatMap(item => item.records.flatMap(({ ips }) =>
      ips.map(ip => ip + (net.isIP(ip) === 4 ? "/32" : "/128")))))],
    endpoints: [...new Set(usable.flatMap(item => item.records.flatMap(({ ips, port }) => ips.map(ip => ip + "|" + port))))],
    sockets: [...new Set(usable.flatMap(item => item.records.flatMap(({ ips, port }) =>
      ips.map(ip => engineFor(item.profile.kind) + "|" + ip + "|" + port))))].map(key => {
        const [engine, ip, port] = key.split("|");
        return { engine, ip, port: Number(port) };
      }),
  };
}

function tunConfig(port, bypass, log, ipv6 = true) {
  const config = structuredClone(tunTemplate);
  config.log.output = log;
  config.outbounds[0].server_port = port;
  const inbound = config.inbounds[0];
  inbound.route_exclude_address = [...new Set([...inbound.route_exclude_address, ...bypass])];
  if (!ipv6) {
    config.dns.strategy = "ipv4_only";
    config.dns.rules = [{ query_type: ["AAAA", "HTTPS", "SVCB"], action: "predefined", rcode: "NOERROR" }];
    // Keep IPv6 on the adapter so cached or literal addresses cannot escape the tunnel.
    config.route.rules.push({ ip_version: 6, action: "reject", method: "default", no_drop: true });
  }
  return config;
}

function workerCommand(engine, dir, protectedRoute) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -Path " + ["tun-worker.cs", "internet-guard.cs"].map(name => ps(path.join(__dirname, name))).join(", "),
    "[VPNSoft.TunWorker]::Run(" + [process.pid, ps(engine), ps(dir), ps(adapterName), protectedRoute ? "$true" : "$false"].join(", ") + ")",
  ].join("; ");
}

const elevate = [
  "$ErrorActionPreference = 'Stop'",
  "$arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ' + $env:VPNSOFT_TUN_COMMAND",
  "(Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -Verb RunAs -WindowStyle Hidden -ArgumentList $arguments -PassThru).Id",
].join("; ");

class WindowsTun {
  constructor(data, engines, bypass, port, happActive, endpoints = null, broker = null, sockets = []) {
    this.data = data;
    this.engine = path.join(engines, "sing-box.exe");
    this.bypass = bypass;
    this.port = port;
    this.happActive = happActive;
    this.endpoints = endpoints;
    this.broker = broker;
    this.sockets = sockets;
    this.prepared = false;
    this.nativeAwg = false;
    this.dir = null;
    this.worker = 0;
    this.requested = false;
    this.ready = false;
    this.ipv6 = null;
    this.verificationError = "";
    this.accessVerified = false;
    this.exitMatches = false;
  }

  async status() {
    if (this.broker) return (await this.broker.request("status")).tun;
    if (!this.dir) return "";
    return fs.readFile(path.join(this.dir, "state"), "utf8").then(result => result.trim(), () => "");
  }

  async elevate(signal) {
    this.requested = true;
    try {
      const request = await exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", elevate], {
        windowsHide: true, timeout: 90000, signal,
        env: { ...process.env, VPNSOFT_TUN_COMMAND: Buffer.from(workerCommand(this.engine, this.dir, !!this.endpoints), "utf16le").toString("base64") },
      });
      this.worker = Number(request.stdout.trim());
      if (!Number.isSafeInteger(this.worker) || this.worker < 1) throw new Error();
    } catch {
      throw new TunError("Для запуска TUN подтвердите запрос прав администратора Windows");
    }
  }

  async arm(signal) {
    if (this.broker) {
      signal.throwIfAborted();
      try {
        await this.broker.request("prepare", { port: this.port, endpoints: this.sockets });
        this.prepared = true;
      } catch (error) {
        throw new TunError(error.message);
      }
      return;
    }
    if (!this.endpoints) return;
    this.dir = await fs.mkdtemp(path.join(this.data, "tun-"));
    await fs.writeFile(path.join(this.dir, "endpoints"), this.endpoints.join("\n"), { mode: 0o600 });
    await this.elevate(signal);
    for (let attempt = 0; attempt < 65; attempt++) {
      const status = await this.status();
      if (status === "armed") return;
      if (status.startsWith("error") || status === "stopped") break;
      await delay(200, null, { signal });
    }
    throw new TunError("Windows не разрешила подключение к серверу VPN. Блокировка интернета сохраняется.");
  }

  async start(signal, ipv6, awg = "") {
    this.ipv6 = ipv6;
    this.nativeAwg = !!awg;
    if (this.broker) {
      try {
        await this.broker.request(awg ? "launch-awg" : "launch", awg ? { awg } : { ipv6 });
        for (let attempt = 0; attempt < 75; attempt++) {
          const state = await this.broker.request("status");
          if (state.tun === "ready") {
            if (awg) this.ipv6 = state.awgIpv6;
            this.ready = true;
            return;
          }
          if (/^(error|exited|stopped)/.test(state.tun)) break;
          await delay(240, null, { signal });
        }
      } catch (error) {
        signal.throwIfAborted();
        throw new TunError(error.message);
      }
      throw new TunError(awg ? "Служба VPNSoft не смогла запустить адаптер AmneziaWG"
        : "Служба VPNSoft не смогла запустить адаптер TUN");
    }
    if (awg) throw new TunError("Для AmneziaWG нужна установленная служба VPNSoft");
    this.dir ||= await fs.mkdtemp(path.join(this.data, "tun-"));
    const conf = path.join(this.dir, "tun.json");
    const tmp = conf + ".tmp";
    const log = path.join(this.dir, "tun.log");
    await fs.writeFile(tmp, JSON.stringify(tunConfig(this.port, this.bypass, log, ipv6)), { mode: 0o600 });
    try {
      await exec(this.engine, ["check", "-c", tmp], { windowsHide: true, timeout: 9000, signal });
    } catch {
      throw new TunError("Не прошла проверка конфигурации TUN");
    }
    await fs.rename(tmp, conf);
    if (!this.requested) await this.elevate(signal);
    for (let attempt = 0; attempt < 100; attempt++) {
      const status = await this.status();
      if (status === "ready") {
        this.ready = true;
        return;
      }
      if (status.startsWith("error") || status === "exited" || status === "stopped") break;
      await delay(200, null, { signal });
    }
    const reason = await fs.readFile(log, "utf8").then(line => line.split(/\r?\n/).filter(Boolean).at(-1), () => "");
    if (reason) console.error("TUN startup:", reason.slice(0, 350));
    throw new TunError("Windows не подняла адаптер TUN. Проверьте доступность сетевого подключения");
  }

  async verifyRunning() {
    if (await this.status() !== "ready") throw new TunError("Сетевой адаптер TUN завершил работу");
  }

  async setVerified(seconds, observedExit) {
    if (!this.broker || !this.ready) return;
    try {
      const state = await this.broker.request("verified", { verifiedSeconds: seconds, observedExit });
      this.accessVerified = seconds > 0 && (state.accessVerified ?? (state.blocked === true && state.scope === "selected"));
      if (seconds > 0) this.verificationError = "";
    } catch (error) {
      this.accessVerified = false;
      // The app block remains in force. A filter error must not disconnect the VPN for other apps.
      if (this.verificationError !== error.message) console.error("VPN app protection:", error.message);
      this.verificationError = error.message;
    }
  }

  async stop() {
    if (this.broker) {
      this.ready = false;
      this.accessVerified = false;
      if (this.prepared) {
        await this.broker.request("stop").catch(error => console.error("TUN cleanup:", error.message));
        this.prepared = false;
      }
      return;
    }
    const dir = this.dir;
    if (!dir) return;
    this.ready = false;
    if (this.requested) {
      await fs.writeFile(path.join(dir, "stop"), "", { mode: 0o600 });
      // Removing the config is also a stop signal for a worker started just after UAC cancellation.
      await fs.rm(path.join(dir, "tun.json"), { force: true });
      for (let attempt = 0; this.worker && attempt < 65; attempt++) {
        const status = await this.status();
        if (status === "stopped" || status === "exited" || status.startsWith("error")) break;
        try {
          process.kill(this.worker, 0);
        } catch (error) {
          if (error.code === "ESRCH") break;
        }
        await delay(200);
      }
    }
    this.dir = null;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

module.exports = {
  TunError, WindowsTun, cacheProviders, pinnedAddress, pinProviderEndpoint, pinProviders,
  prepareProviders, providerSockets, trustAddresses, tunConfig,
};
