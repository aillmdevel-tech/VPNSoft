"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { app, BrowserWindow, dialog, Menu, nativeImage, screen, session, Tray } = require("electron");
const { defaultData, startService } = require("./service.cjs");
const { WindowsBroker, isInstalledClient, isInstalled, installedExe, installService } = require("./broker.cjs");

const title = "VPNSoft · Маршрут";
const userData = path.join(defaultData, "Desktop");
fs.mkdirSync(userData, { recursive: true });
app.setPath("userData", userData);
app.setAppUserModelId("net.pulseroute.journey");
app.enableSandbox();

let window;
let service;
let tray;
let exiting = false;

function portraitSize(workArea) {
  // Match the original Journey viewport and leave room for the Windows title bar.
  const scale = Math.min(1, (workArea.width - 36) / 390, (workArea.height - 56) / 844);
  return {
    width: Math.max(320, Math.floor(390 * scale)),
    height: Math.max(430, Math.floor(844 * scale)),
  };
}

function showWindow() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function allowPermission(origin, permission, details) {
  if (origin !== service.origin) return false;
  if (permission === "clipboard-read" || permission === "clipboard-sanitized-write") return true;
  return permission === "media" && (
    details.mediaType === "video" || (details.mediaTypes?.length === 1 && details.mediaTypes[0] === "video")
  );
}

async function open() {
  const desktopKey = randomUUID();
  const autoConnect = process.argv.includes("--startup");
  const broker = isInstalledClient() ? new WindowsBroker() : null;
  const setupTun = !!broker && process.argv.includes("--setup-complete");
  const pickApplications = async () => {
    const selection = await dialog.showOpenDialog(window, {
      title: "Программы, которым нужен VPN",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Программы Windows", extensions: ["exe"] }],
    });
    return selection.canceled ? [] : selection.filePaths;
  };
  const install = broker ? null : async () => {
    const resume = (await service.state()).phase === "connected";
    await installService();
    app.relaunch({ execPath: installedExe, args: resume ? ["--resume-vpn"] : [] });
    setTimeout(() => app.quit(), 200);
  };
  service = await startService({ desktop: true, desktopKey, autoConnect, broker, pickApplications,
    install, setupTun, resumeAtLaunch: process.argv.includes("--resume-vpn") });
  if (app.isPackaged) app.setLoginItemSettings({
    openAtLogin: true,
    name: "VPNSoftJourney",
    path: process.execPath,
    args: ["--startup"],
  });
  Menu.setApplicationMenu(null);
  await session.defaultSession.setProxy({ mode: "direct" });
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const size = portraitSize(display.workAreaSize);
  window = new BrowserWindow({
    ...size,
    x: display.workArea.x + Math.round((display.workArea.width - size.width) / 2),
    y: display.workArea.y + Math.round((display.workArea.height - size.height - 40) / 2),
    title,
    icon: path.join(__dirname, "icon.png"),
    useContentSize: true,
    minWidth: 340,
    minHeight: 480,
    resizable: true,
    maximizable: true,
    fullscreenable: false,
    autoHideMenuBar: true,
    show: false,
    backgroundColor: "#6fdaf8",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  window.on("close", event => {
    if (exiting || !tray) return;
    event.preventDefault();
    window.hide();
  });
  window.on("page-title-updated", event => event.preventDefault());
  window.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== service.origin) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [service.origin + "/api/action"] },
    (details, send) => {
      const requestHeaders = details.requestHeaders;
      if (details.webContentsId === window.webContents.id && details.method === "POST") {
        requestHeaders["X-VPNSoft-Desktop"] = desktopKey;
      }
      send({ requestHeaders });
    });
  session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) =>
    contents === window.webContents && !!allowPermission(origin, permission, details));
  session.defaultSession.setPermissionRequestHandler((contents, permission, answer, details) => {
    const origin = URL.canParse(details.requestingUrl) ? new URL(details.requestingUrl).origin : "";
    answer(contents === window.webContents && !!allowPermission(origin, permission, details));
  });
  const routeAction = action => service.desktopAction(action).catch(error => {
    dialog.showErrorBox(title, error.message);
  });
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, "icon.png")).resize({ width: 32, height: 32 }));
  tray.setToolTip("VPNSoft");
  tray.on("click", showWindow);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Открыть VPNSoft", click: showWindow },
    { label: "Подключить", click: () => void routeAction("connect") },
    { label: "Отключить", click: () => void routeAction("disconnect") },
    { type: "separator" },
    { label: "Выйти", click: () => app.quit() },
  ]));
  if (!autoConnect) window.once("ready-to-show", showWindow);
  await window.loadURL(service.origin + "/");
}

if (app.isPackaged && process.argv.includes("--install-service")) {
  app.whenReady().then(async () => {
    await installService();
    app.relaunch({ execPath: installedExe, args: ["--setup-complete"] });
    app.quit();
  }).catch(error => {
    dialog.showErrorBox(title, error.message);
    app.exit(1);
  });
} else if (app.isPackaged && isInstalled() && !isInstalledClient()) {
  const args = process.argv.includes("--startup") ? ["--startup"] : [];
  const child = spawn(installedExe, args, { detached: true, stdio: "ignore" });
  child.once("error", () => { dialog.showErrorBox(title, "Не удалось запустить установленный VPNSoft."); app.quit(); });
  child.once("spawn", () => { child.unref(); app.quit(); });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", event => {
    if (!service || exiting) return;
    event.preventDefault();
    exiting = true;
    service.close().finally(() => {
      tray?.destroy();
      app.quit();
    });
  });
  app.whenReady().then(open).catch(error => {
    dialog.showErrorBox(title, error.code === "EADDRINUSE"
      ? "Порт 17681 занят. Закройте предыдущий экземпляр VPNSoft."
      : error.code === "VPNSOFT_SETUP" ? error.message
        : "Не удалось открыть приложение. Проверьте, что файлы рядом с VPNSoft.exe на месте.");
    app.quit();
  });
}
