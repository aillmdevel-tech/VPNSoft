"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

async function main() {
  const bundle = path.resolve(process.argv[2] || "build/VPNSoft-Windows-x64");
  const app = path.join(bundle, "resources", "app");
  const { startService } = require(path.join(app, "service.cjs"));
  const { zipSync, strToU8 } = require(path.join(app, "node_modules", "fflate"));
  const tmp = await fs.realpath(os.tmpdir());
  const fixture = await fs.mkdtemp(path.join(tmp, "vpnsoft-smoke-"));
  let host;
  try {
    await Promise.all([
      fs.access(path.join(bundle, "VPNSoft.exe")),
      fs.access(path.join(bundle, "Setup-VPNSoft.cmd")),
      fs.access(path.join(app, "broker", "VPNSoft.Service.dll")),
      fs.access(path.join(app, "engines", "amneziawg", "amneziawg.exe")),
      fs.access(path.join(app, "engines", "mieru.exe")),
    ]);
    const listener = net.createServer();
    await new Promise((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const { port } = listener.address();
    await new Promise(resolve => listener.close(resolve));
    host = await startService({ dataDir: fixture, port });
    const state = await fetch(host.origin + "/api/state").then(response => response.json());
    assert.equal(state.platform, "windows");
    assert.equal(state.phase, "home");
    assert.equal(state.count, 0);
    const page = await fetch(host.origin + "/").then(response => response.text());
    assert.match(page, /windows\.js/);
    assert.match(page, /globe3d\.js/);
    const asset = await fetch(host.origin + "/globe3d.js");
    assert.equal(asset.status, 200);
    await asset.arrayBuffer();
    await host.close();
    host = null;

    let prepared = false;
    const broker = { async request(type, fields) {
      if (type === "status") return { blocked: false, scope: "all", apps: [] };
      assert.equal(type, "prepare");
      assert.equal(fields.endpoints[0].ip, "127.0.0.1");
      prepared = true;
      throw new Error("Isolated TUN smoke test");
    } };
    host = await startService({ dataDir: fixture, port, desktop: true, broker, setupTun: true });
    const setup = await host.state();
    assert.equal(setup.tun.selected, true);
    assert.equal(setup.phase, "home");
    assert.equal(prepared, false);
    const profile = { id: "local-test", kind: "xhttp-tls", port: 28233, name: "Local test" };
    const client = { outbounds: [{ protocol: "vless", settings: { vnext: [
      { address: "127.0.0.1", port: 28234, users: [{ id: randomUUID(), encryption: "none" }] },
    ] }, streamSettings: { network: "xhttp", xhttpSettings: { path: "/test" } } }] };
    const zip = zipSync({ "profiles.json": strToU8(JSON.stringify({ profiles: [profile] })),
      "local-test.json": strToU8(JSON.stringify(client)) });
    const imported = await fetch(host.origin + "/api/zip", { method: "POST",
      headers: { origin: host.origin, "x-route-client": "Journey", "content-type": "application/zip" }, body: zip,
    }).then(response => response.json());
    assert.equal(imported.ok, true);
    for (let attempt = 0; attempt < 30 && !prepared; attempt++) await delay(100);
    assert.equal(prepared, true, "first import must request TUN without a second click");
    console.log("Windows package loads Journey and first setup requests TUN after importing a profile.");
  } finally {
    await host?.close();
    const resolved = await fs.realpath(fixture);
    if (path.dirname(resolved) !== tmp || !path.basename(resolved).startsWith("vpnsoft-smoke-")) {
      throw new Error("Unexpected smoke-test directory");
    }
    await fs.rm(resolved, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
