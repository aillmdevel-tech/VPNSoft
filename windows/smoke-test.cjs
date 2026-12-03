"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

async function main() {
  const bundle = path.resolve(process.argv[2] || "build/VPNSoft-Windows-x64");
  const app = path.join(bundle, "resources", "app");
  const { startService } = require(path.join(app, "service.cjs"));
  const tmp = await fs.realpath(os.tmpdir());
  const fixture = await fs.mkdtemp(path.join(tmp, "vpnsoft-smoke-"));
  let host;
  try {
    await Promise.all([
      fs.access(path.join(bundle, "VPNSoft.exe")),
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
    console.log("Windows package starts with a clean profile directory and serves the 3D Journey interface.");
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
