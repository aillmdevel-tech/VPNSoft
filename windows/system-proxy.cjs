"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const exec = promisify(execFile);
const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const command = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  "Add-Type -Path 'wininet-proxy.cs'",
  "$request = ConvertFrom-Json $env:VPNSOFT_PROXY_REQUEST",
  "if ($request.set) { $p = $request.set; [VPNSoft.WindowsProxy]::Write($p.Flags, $p.Server, $p.Bypass, $p.Pac) }",
  "[VPNSoft.WindowsProxy]::Read() | ConvertTo-Json -Compress",
].join("; ");

async function systemSettings(set) {
  const { stdout } = await exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], {
    cwd: __dirname, windowsHide: true, timeout: 12000,
    env: { ...process.env, VPNSOFT_PROXY_REQUEST: JSON.stringify({ set }) },
  });
  return JSON.parse(stdout);
}

function isOwned(current, applied) {
  return (current.Flags & 14) === (applied.Flags & 14)
    && current.Server === applied.Server && current.Bypass === applied.Bypass && current.Pac === applied.Pac;
}

class SystemProxy {
  constructor(data) {
    this.recovery = path.join(data, "windows-proxy-recovery.json");
    this.pending = Promise.resolve();
    this.port = 0;
  }

  update(port) {
    const task = this.pending.then(() => this.setPort(port));
    this.pending = task.catch(() => {});
    return task;
  }

  async setPort(port) {
    if (port && port === this.port) return;
    let lease;
    try {
      lease = JSON.parse(await fs.readFile(this.recovery, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (lease) {
      // Preserve changes made by the user or by another proxy while VPNSoft was running.
      if (isOwned(await systemSettings(), lease.applied)) {
        await systemSettings(lease.previous);
      }
      await fs.unlink(this.recovery);
    }
    this.port = 0;
    if (!port) return;
    const previous = await systemSettings();
    const applied = { Flags: 3, Server: "127.0.0.1:" + port, Bypass: "<local>", Pac: "" };
    await fs.writeFile(this.recovery, JSON.stringify({ previous, applied }), { mode: 0o600, flag: "wx" });
    const current = await systemSettings(applied);
    if (!isOwned(current, applied)) throw new Error("Windows did not apply the requested proxy settings");
    this.port = port;
  }
}

module.exports = { SystemProxy, systemSettings };
