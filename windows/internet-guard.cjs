"use strict";

const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const run = promisify(execFile);
const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const source = path.join(__dirname, "internet-guard.cs");
const quote = text => "'" + text.replaceAll("'", "''") + "'";
const load = "$ErrorActionPreference = 'Stop'; Add-Type -Path " + quote(source) + "; ";
const launch = (args, options) => run(shell, ["-NoProfile", "-NonInteractive", ...args], {
  windowsHide: true, ...options,
});

async function isBlocked() {
  const { stdout } = await launch(["-Command", load + "[VPNSoft.InternetGuard]::IsBlocked()"], { timeout: 8000 });
  const result = stdout.trim();
  if (result !== "True" && result !== "False") throw new Error("Не удалось прочитать правила защиты Windows");
  return result === "True";
}

async function setBlocked(blocked) {
  const command = "try { " + load + "[VPNSoft.InternetGuard]::SetBlocked($" + (blocked ? "true" : "false") + "); exit 0 }" +
    " catch { $errorCode = $_.Exception.GetBaseException(); if ($errorCode -is [ComponentModel.Win32Exception])" +
    " { exit $errorCode.NativeErrorCode }; exit 1 }";
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  const script = "$ErrorActionPreference = 'Stop'; try { $worker = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe')" +
    " -ArgumentList '-NoProfile -NonInteractive -EncodedCommand " + encoded +
    "' -Verb RunAs -WindowStyle Hidden -PassThru -Wait; $worker.ExitCode }" +
    " catch { $errorCode = $_.Exception.GetBaseException(); if ($errorCode -is [ComponentModel.Win32Exception])" +
    " { $errorCode.NativeErrorCode } else { 'launch-error' } }";
  const reply = await launch(["-Command", script], { timeout: 90000 }).catch(error => ({
    stdout: error.killed ? "1223" : "launch-error",
  }));
  if (await isBlocked() === blocked) return;
  const status = reply.stdout.trim();
  if (status === "1223") throw new Error("Запрос администратора Windows закрыт без подтверждения");
  if (/^-?\d+$/.test(status) && Number(status)) {
    const code = (Number(status) >>> 0).toString(16).toUpperCase().padStart(8, "0");
    throw new Error("Windows отклонила правила защиты (0x" + code + ")");
  }
  throw new Error("Не удалось применить правила защиты Windows");
}

module.exports = { isBlocked, setBlocked };
