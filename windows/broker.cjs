"use strict";

const net = require("node:net");
const path = require("node:path");
const fs = require("node:fs");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const pipe = "\\\\.\\pipe\\VPNSoftJourney";
const root = path.join(process.env.ProgramW6432 || process.env.ProgramFiles || "C:\\Program Files", "VPNSoft");
const installedExe = path.join(root, "VPNSoft.exe");
const isInstalled = () => fs.existsSync(path.join(root, "owner.sid")) && fs.existsSync(installedExe);
const isInstalledClient = () => path.resolve(process.execPath).toLowerCase() === installedExe.toLowerCase();
const exec = promisify(execFile);

async function installService() {
  const system = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const programFiles = path.dirname(root);
  const bundledDotnet = path.join(path.dirname(process.execPath), "dotnet", "dotnet.exe");
  const dotnet = fs.existsSync(bundledDotnet) ? bundledDotnet : path.join(programFiles, "dotnet", "dotnet.exe");
  const shell = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  const ps = value => "'" + value.replaceAll("'", "''") + "'";
  const assembly = path.join(__dirname, "broker", "VPNSoft.Service.dll");
  if (!fs.existsSync(dotnet)) throw new Error("Для установки службы нужен x64-рантайм .NET 10");
  if (!fs.existsSync(assembly)) throw new Error("Файлы установщика VPNSoft отсутствуют");
  const runtimes = await exec(dotnet, ["--list-runtimes"], { windowsHide: true, timeout: 8000 });
  if (!/^Microsoft\.NETCore\.App 10\./m.test(runtimes.stdout))
    throw new Error("Установите .NET 10 Runtime x64 для службы TUN");
  if (isInstalled() && !isInstalledClient()) {
    const command = "@(Get-Process VPNSoft -ErrorAction SilentlyContinue | Where-Object Path -eq " + ps(installedExe) + ").Count";
    const processes = await exec(shell, ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true });
    if (Number(processes.stdout.trim()) > 0) throw new Error("Закройте установленный VPNSoft через «Выйти» в трее и повторите установку");
  }
  try {
    const probe = await exec(dotnet, [assembly, "--preflight"], { windowsHide: true, timeout: 12000 });
    if (probe.stdout.trim() !== "VPNSOFT_SETUP_READY") throw new Error("VPNSOFT_SETUP_READY missing");
  } catch (error) {
    if (/0x800711c7|code integrity|application control|политика управления приложениями/i.test(error.stderr || error.message)) {
      throw new Error("Windows заблокировала службу TUN. Для этой политики нужна сборка с доверенной подписью.");
    }
    throw new Error("Не удалось проверить службу TUN. Распакуйте весь архив и запустите установщик из новой папки.");
  }
  const { stdout } = await exec(path.join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { windowsHide: true });
  const sid = stdout.match(/"?(S-\d+(?:-\d+){2,})"?\s*$/)?.[1];
  if (!sid) throw new Error("Не удалось определить учётную запись Windows");
  const command = '"' + assembly + '" --install ' + sid;
  const script = "$ErrorActionPreference='Stop'; try { $p=Start-Process -FilePath " + ps(dotnet) +
    " -Verb RunAs -WindowStyle Hidden -ArgumentList " + ps(command) +
    " -PassThru -Wait; $p.ExitCode } catch { $errorCode=$_.Exception.GetBaseException(); " +
    " if ($errorCode -is [ComponentModel.Win32Exception]) { $errorCode.NativeErrorCode } else { 'error' } }";
  const result = await exec(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, timeout: 180000 });
  if (result.stdout.trim() === "1223") throw new Error("Запрос администратора закрыт без подтверждения");
  if (result.stdout.trim() !== "0" || !isInstalled()) throw new Error("Windows не завершила установку службы VPNSoft");
}

function exchange(type, fields) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipe);
    let response = "";
    let received = false;
    socket.setEncoding("utf8");
    socket.setTimeout(type === "stop" ? 17000 : 10000, () => {
      socket.destroy(new Error("Служба VPNSoft не ответила"));
    });
    socket.once("connect", () => socket.write(JSON.stringify({ type, ...fields }) + "\n"));
    socket.on("data", piece => {
      if (received) return;
      response += piece;
      if (response.length > 65536) return socket.destroy(new Error("Ответ службы VPNSoft слишком велик"));
      const end = response.indexOf("\n");
      if (end < 0) return;
      received = true;
      try {
        const reply = JSON.parse(response.slice(0, end));
        if (!reply.ok) throw new Error(reply.message);
        resolve(reply.state);
      } catch (error) {
        reject(error);
      } finally {
        // Confirm that the complete response reached the client before the service disconnects.
        socket.end("\n");
      }
    });
    socket.once("error", reject);
    socket.once("close", hadError => {
      if (!hadError) reject(new Error("Служба VPNSoft закрыла соединение"));
    });
  });
}

class WindowsBroker {
  queue = Promise.resolve();

  request(type, fields) {
    const next = this.queue.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await exchange(type, fields);
        } catch (error) {
          if (!["EBUSY", "EAGAIN"].includes(error.code) || attempt >= 4) {
            if (error.code === "ENOENT") throw new Error("Служба VPNSoft не запущена");
            throw error;
          }
          await delay(100);
        }
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }
}

module.exports = { WindowsBroker, isInstalledClient, isInstalled, installedExe, installService };
