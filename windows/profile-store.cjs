"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { zlibSync, unzlibSync, zipSync, unzipSync } = require("fflate");
const QRCode = require("qrcode");

const max = 1024 * 1024;
const validID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const files = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}\.(json|toml|conf|pem)$/;
const xrayKinds = new Set(["xray", "vless", "vmess", "shadowsocks", "socks", "trojan", "wireguard", "hysteria", "xhttp-tls", "xhttp-reality"]);
const engines = { naive: "sing-box", trusttunnel: "trusttunnel", amneziawg: "amneziawg", mieru: "mieru" };
const typeFor = kind => kind === "amneziawg" ? "conf" : kind === "trusttunnel" ? "toml" : "json";
const engineFor = kind => xrayKinds.has(kind) ? "xray" : Object.hasOwn(engines, kind) ? engines[kind] : undefined;
const qrPrefix = "route-profile:1:";
const invalid = () => new Error("Проверьте формат или параметры профиля");
const profilePath = (p, extension = typeFor(p.kind)) => p.id + "." + extension;
const raw = data => Buffer.from(JSON.stringify(data), "utf8");
const parse = data => JSON.parse(Buffer.from(data).toString("utf8").replace(/^\uFEFF/, ""));

function readBundle(data) {
  if (data.length > max) throw invalid();
  let entries;
  let expanded = 0;
  try {
    const seen = new Set();
    entries = unzipSync(new Uint8Array(data), { filter(file) {
      const name = file.name.toLowerCase();
      expanded += file.originalSize;
      if (expanded > max || seen.size >= 64 || !files.test(file.name)
          || reserved.test(name.split(".")[0]) || seen.has(name)) throw invalid();
      seen.add(name);
      return true;
    } });
  } catch {
    throw new Error("Неверный ZIP-комплект или превышен допустимый размер");
  }
  return entries;
}

function validate(profiles, entries) {
  if (!Array.isArray(profiles) || profiles.length > 32) throw invalid();
  const ids = new Set();
  const ports = new Set();
  for (const p of profiles) {
    if (!p || typeof p.id !== "string" || !validID.test(p.id) || reserved.test(p.id) || p.id.toLowerCase() === "profiles"
      || ids.has(p.id.toLowerCase()) || ports.has(p.port) || !engineFor(p.kind)
      || !Number.isInteger(p.port) || p.port < 1024 || p.port > 65535
      || !Object.hasOwn(entries, profilePath(p))) throw invalid();
    ids.add(p.id.toLowerCase());
    ports.add(p.port);
  }
  return profiles;
}

function hostOf(profile, entries) {
  try {
    const config = entries[profilePath(profile)];
    if (profile.kind === "amneziawg" || profile.kind === "trusttunnel") {
      const text = Buffer.from(config).toString("utf8");
      const endpoint = profile.kind === "amneziawg"
        ? text.match(/^\s*Endpoint\s*=\s*(\S+)/im)?.[1]
        : text.match(/^\s*addresses\s*=\s*\[\s*"([^"]+)"/m)?.[1];
      if (!endpoint) return "";
      return new URL("http://" + endpoint).hostname.replace(/^\[|\]$/g, "");
    }
    const c = parse(config);
    if (profile.kind === "naive") return c.proxy ? new URL(c.proxy).hostname : c.outbounds?.find(x => x.type === "naive")?.server;
    if (profile.kind === "mieru") {
      const s = c.profiles?.find(x => x.profileName === c.activeProfile)?.servers?.[0];
      return s?.ipAddress || s?.domainName;
    }
    for (const { settings: s } of c.outbounds || []) {
      const host = s?.vnext?.[0]?.address || s?.servers?.[0]?.address || s?.address;
      if (typeof host === "string" && host) return host;
      if (s?.peers?.[0]?.endpoint) return new URL("http://" + s.peers[0].endpoint).hostname;
    }
  } catch {
    return "";
  }
  return "";
}

function location(host) {
  if (host === "185.216.44.33") return "vilnius";
  return Object.entries({ "131.123.37.": "sofia", "132.243.161.": "zurich", "176.123.5.": "chisinau" })
    .find(([prefix]) => host.startsWith(prefix))?.[1] || "";
}

function links(text) {
  if (!text.includes("://") && /^[A-Za-z0-9_+\/=\s-]+$/.test(text)) {
    text = Buffer.from(text, "base64").toString("utf8");
  }
  return text.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(parseLink);
}

function parseLink(value) {
  if (value.startsWith("vmess://")) {
    const v = parse(Buffer.from(value.slice(8), "base64"));
    const settings = { vnext: [{ address: v.add, port: Number(v.port), users: [{ id: v.id, security: v.scy || "auto" }] }] };
    const streamSettings = { network: v.net || "tcp", security: v.tls || "none" };
    if (v.net === "ws" || v.net === "xhttp") streamSettings[v.net + "Settings"] = { path: v.path || "/", ...(v.host && { host: v.host }) };
    if (v.tls === "tls") streamSettings.tlsSettings = { serverName: v.sni || v.host || v.add };
    return { remarks: v.ps, outbounds: [{ protocol: "vmess", settings, streamSettings }] };
  }
  let u;
  try { u = new URL(value); } catch { throw invalid(); }
  const protocol = u.protocol.slice(0, -1);
  const address = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port || 443);
  if (!address || port < 1 || port > 65535 || !["vless", "trojan", "socks", "ss"].includes(protocol)) throw invalid();
  const username = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  const q = u.searchParams;
  const network = q.get("type") || "tcp";
  const security = q.get("security") || (protocol === "trojan" ? "tls" : "none");
  const streamSettings = { network, security };
  const sni = q.get("sni") || address;
  if (security === "tls") {
    streamSettings.tlsSettings = { serverName: sni };
    if (q.get("alpn")) streamSettings.tlsSettings.alpn = q.get("alpn").split(",");
    if (q.get("fp")) streamSettings.tlsSettings.fingerprint = q.get("fp");
  } else if (security === "reality") {
    streamSettings.realitySettings = { serverName: sni, fingerprint: q.get("fp") || "chrome", publicKey: q.get("pbk"), shortId: q.get("sid") || "", spiderX: q.get("spx") || "/" };
  }
  if (["ws", "xhttp", "splithttp", "httpupgrade"].includes(network)) {
    const transport = network === "splithttp" ? "xhttp" : network;
    streamSettings.network = transport;
    streamSettings[transport + "Settings"] = { path: q.get("path") || "/" };
    if (q.get("host")) {
      const field = transport === "ws" ? { headers: { Host: q.get("host") } } : { host: q.get("host") };
      Object.assign(streamSettings[transport + "Settings"], field);
    }
    if (transport === "xhttp") streamSettings.xhttpSettings.mode = q.get("mode") || "auto";
  }
  if (network === "grpc") streamSettings.grpcSettings = { serviceName: q.get("serviceName") || "" };
  const server = { address, port };
  let settings;
  if (protocol === "vless") {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(username)) throw invalid();
    settings = { vnext: [{ ...server, users: [{ id: username, encryption: q.get("encryption") || "none", flow: q.get("flow") || "" }] }] };
  } else {
    if (protocol === "trojan") server.password = username;
    if (protocol === "socks" && username) server.users = [{ user: username, pass: password }];
    if (protocol === "ss") {
      const auth = password ? username + ":" + password : Buffer.from(username, "base64url").toString("utf8");
      const colon = auth.indexOf(":");
      if (colon < 1) throw invalid();
      server.method = auth.slice(0, colon);
      server.password = auth.slice(colon + 1);
    }
    settings = { servers: [server] };
  }
  return { remarks: decodeURIComponent(u.hash.slice(1)), outbounds: [{ protocol: protocol === "ss" ? "shadowsocks" : protocol, settings, streamSettings }] };
}

async function fetchSmall(url, options = {}) {
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(14000) });
  const parts = [];
  let size = 0;
  for await (const part of response.body) {
    if ((size += part.length) > max) throw invalid();
    parts.push(part);
  }
  return { response, bytes: Buffer.concat(parts) };
}

class ProfileStore {
  constructor(data, engineDir) {
    this.file = path.join(data, "profiles.zip");
    this.engineDir = engineDir;
    this.profiles = [];
    this.entries = Object.create(null);
  }
  async load() {
    try {
      const data = await fs.readFile(this.file);
      this.entries = readBundle(data);
      this.profiles = validate(parse(this.entries["profiles.json"]).profiles, this.entries);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  async available(p) {
    const engine = engineFor(p.kind);
    const file = engine === "amneziawg" ? path.join(this.engineDir, engine, engine + ".exe") : path.join(this.engineDir, engine + ".exe");
    return fs.access(file).then(() => true, () => false);
  }
  async catalog() {
    return Promise.all(this.profiles.map(async p => {
      const endpoint = p.hidden ? "" : hostOf(p, this.entries) || "";
      return { id: p.id, name: p.name, kind: p.kind, endpoint, location: location(endpoint),
        hidden: !!p.hidden, subscriptionID: p.subscriptionID, subscriptionName: p.subscriptionName,
        unavailable: !(await this.available(p)) };
    }));
  }
  async save(profiles, entries) {
    validate(profiles, entries);
    const next = { ...entries, "profiles.json": raw({ profiles }) };
    const archive = zipSync(next);
    if (archive.length > max) throw invalid();
    const temp = this.file + ".tmp";
    await fs.writeFile(temp, archive, { mode: 0o600 });
    await fs.rename(temp, this.file);
    this.profiles = profiles;
    this.entries = next;
  }
  async importZip(data) {
    const imported = readBundle(data);
    const profiles = validate(parse(imported["profiles.json"]).profiles, imported);
    if (!profiles.length) throw invalid();
    const entries = { ...imported };
    const updated = [...profiles];
    const usedPorts = new Set(profiles.map(p => p.port));
    for (const p of this.profiles) {
      if (!p.local || profiles.some(x => x.id.toLowerCase() === p.id.toLowerCase())) continue;
      let port = p.port;
      while (usedPorts.has(port)) port = 20000 + ((port + 1) % 30000);
      usedPorts.add(port);
      updated.push({ ...p, port });
      entries[profilePath(p)] = this.entries[profilePath(p)];
    }
    await this.save(updated, entries);
    return "Профилей в комплекте: " + updated.length;
  }
  async add(action, value) {
    let source;
    let text = value.trim();
    if (action === "subscribe") {
      source = JSON.parse(text);
      if (source.id && !source.url) {
        source = this.profiles.find(p => p.subscriptionID === source.id)?.source;
        if (!source) throw invalid();
      }
      text = source.url;
    }
    if (text.startsWith(qrPrefix)) {
      if (text.length > 4096) throw invalid();
      const packed = Buffer.from(text.slice(qrPrefix.length), "base64url");
      const transfer = parse(unzlibSync(packed, { out: new Uint8Array(65537) }));
      if (!xrayKinds.has(transfer.kind) || typeof transfer.config !== "string") {
        throw new Error("Импортируйте этот профиль из ZIP");
      }
      const config = JSON.parse(transfer.config);
      config.remarks ||= transfer.name;
      text = JSON.stringify(config);
    }
    if (/^https:\/\//i.test(text) || (source?.allowInsecure && /^http:\/\//i.test(text))) {
      source ||= { url: text };
      const { response, bytes } = await fetchSmall(text);
      if (!response.ok) throw new Error("Сервер подписки не вернул профили");
      text = bytes.toString("utf8").replace(/^\uFEFF/, "").trim();
    }
    const profiles = [...this.profiles];
    const entries = { ...this.entries };
    const id = source && crypto.createHash("sha256").update(source.url).digest("hex").slice(0, 20);
    let count = 0;
    const usedPorts = new Set(profiles.map(p => p.port));
    for (const cfg of /^[\[{]/.test(text) ? [JSON.parse(text)].flat() : links(text)) {
      if (!cfg || !Array.isArray(cfg.outbounds) || !cfg.outbounds.length) throw invalid();
      const digest = crypto.createHash("sha256").update(raw([id, cfg])).digest("hex").slice(0, 20);
      const key = "own-" + digest;
      if (profiles.some(p => p.id === key)) continue;
      let port = 20000;
      while (usedPorts.has(port)) port++;
      usedPorts.add(port);
      const p = { local: true, id: key, kind: "xray", port, name: String(cfg.remarks || cfg.name || "").slice(0, 80) };
      if (source) Object.assign(p, { subscriptionID: id, subscriptionName: String(source.name || "").slice(0, 25), hidden: !!source.hidden, source });
      profiles.push(p);
      entries[profilePath(p)] = raw(cfg);
      count++;
    }
    await this.save(profiles, entries);
    return "Добавлено профилей: " + count;
  }
  async delete(ids) {
    const profiles = this.profiles.filter(p => !ids.includes(p.id));
    const entries = { ...this.entries };
    for (const p of this.profiles.filter(p => ids.includes(p.id))) {
      delete entries[profilePath(p)];
      delete entries[profilePath(p, "pem")];
    }
    await this.save(profiles, entries);
  }
  async export(action, value) {
    if (action === "share") {
      const ids = JSON.parse(value);
      const profiles = this.profiles.filter(p => ids.includes(p.id) && !p.hidden);
      if (!profiles.length) throw invalid();
      const entries = { "profiles.json": raw({ profiles: profiles.map(({ source, ...p }) => p) }) };
      for (const p of profiles) {
        for (const name of [profilePath(p), profilePath(p, "pem")]) {
          if (this.entries[name]) entries[name] = this.entries[name];
        }
      }
      return Buffer.from(zipSync(entries)).toString("base64");
    }
    const p = this.profiles.find(p => p.id === value && !p.hidden);
    if (!p || !xrayKinds.has(p.kind)) throw new Error("Экспортируйте этот профиль в ZIP");
    const config = Buffer.from(this.entries[profilePath(p)]).toString("utf8");
    if (action === "copy-json") return config;
    const transfer = { kind: p.kind, name: p.name, config };
    const text = qrPrefix + Buffer.from(zlibSync(raw(transfer))).toString("base64url");
    if (text.length > 2900) throw new Error("Профиль слишком велик для QR. Используйте ZIP");
    return (await QRCode.toBuffer(text)).toString("base64");
  }
}

async function activate(store, code) {
  code = code.trim();
  if (!/^\d{6}$/.test(code)) throw new Error("Введите шестизначный код доступа");
  let reply;
  try {
    reply = await fetchSmall("https://route.centv.ru/v1/profiles", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "macos", code }),
    });
  } catch (error) {
    const cause = error.cause?.code || error.name;
    if (/CERT|CERTIFICATE|TLS/i.test(cause)) throw new Error("Windows не смогла проверить сертификат route.centv.ru. Проверьте дату и время компьютера.");
    throw new Error("Нет соединения с route.centv.ru. Проверьте интернет или импортируйте ZIP-комплект.");
  }
  const { response, bytes } = reply;
  if (response.status === 401) throw new Error("Код доступа не принят");
  if (response.status === 429) throw new Error("Слишком много попыток. Попробуйте позже");
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/zip")) {
    throw new Error(`Сервер выдачи профилей ответил HTTP ${response.status} без ZIP-комплекта`);
  }
  try { return await store.importZip(bytes); }
  catch (error) {
    if (!error.code && !(error instanceof SyntaxError) && /[А-Яа-яЁё]/.test(error.message)) throw error;
    throw new Error("Сервер выдал ZIP-комплект, который не удалось импортировать. Попробуйте импортировать ZIP вручную.");
  }
}

module.exports = { ProfileStore, activate, engineFor, profilePath, parse, hostOf, max };
