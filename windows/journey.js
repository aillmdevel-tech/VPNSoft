(() => {
  "use strict";

  const clientHeader = { "X-Route-Client": "Journey" };
  const byID = id => document.getElementById(id);
  let lastState = "";
  let ready = false;
  let sequence = 0;

  async function refresh() {
    const request = ++sequence;
    try {
      const response = await fetch("/api/state");
      if (!response.ok) throw new Error();
      const body = await response.text();
      if (request !== sequence || body === lastState) return;
      const state = JSON.parse(body);
      lastState = body;
      document.documentElement.dataset.windowsSky = state.solarSky ? "solar" : "light";
      byID("windows-sky").checked = state.solarSky;
      byID("windows-mode-setting").hidden = !state.tun;
      byID("windows-mode").value = state.tun?.selected ? "tun" : "proxy";
      byID("windows-mode").disabled = state.phase !== "home" || state.busy || (state.internetGuard?.blocked === true && state.internetGuard.scope === "all");
      byID("windows-proxy-setting").hidden = !state.windowsProxy || state.tun?.selected;
      byID("windows-proxy-toggle").checked = !!state.windowsProxy?.enabled;
      const address = !state.tun?.selected && state.activeSocks
        ? [`SOCKS5 · 127.0.0.1:${state.activeSocks}`, state.activeHttp && `HTTP · 127.0.0.1:${state.activeHttp}`]
          .filter(Boolean).join("  |  ")
        : "";
      byID("windows-proxy").textContent = address;
      byID("windows-proxy").hidden = !address;
      const disconnected = state.tun?.selected && state.phase === "home" && state.status !== "Отключено";
      const proxyDetail = disconnected ? state.status : state.windowsProxy?.error || "";
      byID("windows-proxy-detail").textContent = proxyDetail;
      byID("windows-proxy-detail").hidden = !proxyDetail;
      const filter = state.serverFilter;
      const reset = byID("windows-servers-reset");
      reset.hidden = !filter?.total || (filter.defaultEnabled && !filter.hasOverrides);
      reset.disabled = state.busy;
      window.routeState(state);
    } catch {
      if (request !== sequence) return;
      lastState = "";
      byID("state").textContent = "Локальный сервис недоступен";
      byID("windows-proxy").hidden = true;
      byID("windows-proxy-detail").hidden = true;
    }
  }

  async function send(path, body, contentType) {
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { ...clientHeader, "Content-Type": contentType },
        body,
      });
      if (!response.ok) throw new Error();
      return await response.json();
    } catch {
      return { ok: false, message: "Не удалось связаться с локальным сервисом" };
    } finally {
      lastState = "";
      void refresh();
    }
  }

  const sendAction = (action, value) => send("/api/action", JSON.stringify({ action, value }), "application/json");
  const feedback = (ok, message) => window.routeImportResult(ok, message);

  function download(base64, type, name) {
    const data = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([data], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function installControls() {
    const resetServers = document.createElement("button");
    resetServers.id = "windows-servers-reset";
    resetServers.type = "button";
    resetServers.textContent = "Включить все";
    resetServers.hidden = true;
    resetServers.onclick = () => void window.RouteHost.post("servers-enable-all");
    document.querySelector(".profile-table-head").append(resetServers);

    const archive = document.createElement("input");
    archive.type = "file";
    archive.accept = ".zip,application/zip";
    archive.hidden = true;
    archive.id = "windows-zip-file";
    archive.onchange = async () => {
      const file = archive.files[0];
      archive.value = "";
      if (!file) return;
      if (file.size > 1048576) {
        feedback(false, "Размер ZIP-комплекта должен быть до 1 МБ");
        return;
      }
      const result = await send("/api/zip", file, "application/zip");
      feedback(result.ok, result.message);
    };
    document.body.append(archive);
    const importZip = document.createElement("button");
    importZip.type = "button";
    importZip.className = "choice";
    importZip.textContent = "Импортировать ZIP-комплект";
    importZip.onclick = () => archive.click();
    byID("options").prepend(importZip);

    const json = document.createElement("input");
    json.type = "file";
    json.accept = ".json,application/json";
    json.hidden = true;
    json.onchange = async () => {
      const file = json.files[0];
      json.value = "";
      if (!file) return;
      if (file.size <= 1048576) window.routePaste(await file.text(), true);
      else feedback(false, "Размер JSON-профиля должен быть до 1 МБ");
    };
    document.body.append(json);
    const importJSON = document.createElement("button");
    importJSON.type = "button";
    importJSON.className = "choice";
    importJSON.textContent = "Открыть JSON-файл";
    importJSON.onclick = () => json.click();
    byID("paste-json").after(importJSON);

    const theme = document.createElement("label");
    theme.className = "pref-row";
    theme.htmlFor = "windows-sky";
    const title = document.createElement("span");
    title.textContent = "Небо по времени суток";
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.id = "windows-sky";
    toggle.setAttribute("role", "switch");
    toggle.onchange = () => window.RouteHost.post("solar-sky", String(toggle.checked));
    theme.append(title, toggle);
    byID("sound-row").after(theme);
    const modeSetting = document.createElement("section");
    modeSetting.id = "windows-mode-setting";
    modeSetting.className = "pref-group";
    modeSetting.hidden = true;
    const modeLabel = document.createElement("label");
    modeLabel.className = "pref-row";
    modeLabel.htmlFor = "windows-mode";
    const modeTitle = document.createElement("span");
    modeTitle.textContent = "Режим подключения";
    const modeHelp = document.createElement("small");
    modeHelp.textContent = "Для TUN Windows запросит права администратора";
    modeTitle.append(modeHelp);
    const mode = document.createElement("select");
    mode.id = "windows-mode";
    mode.add(new Option("Прокси", "proxy"));
    mode.add(new Option("TUN", "tun"));
    mode.onchange = () => window.RouteHost.post("connection-mode", mode.value);
    modeLabel.append(modeTitle, mode);
    modeSetting.append(modeLabel);
    byID("pref-tunnel").before(modeSetting);
    const proxySetting = document.createElement("section");
    proxySetting.id = "windows-proxy-setting";
    proxySetting.className = "pref-group";
    proxySetting.hidden = true;
    const proxyLabel = document.createElement("label");
    proxyLabel.className = "pref-row";
    proxyLabel.htmlFor = "windows-proxy-toggle";
    const proxyTitle = document.createElement("span");
    proxyTitle.textContent = "Прокси Windows";
    const proxyHelp = document.createElement("small");
    proxyHelp.textContent = "Для приложений, использующих настройки системы";
    proxyTitle.append(proxyHelp);
    const proxyToggle = document.createElement("input");
    proxyToggle.type = "checkbox";
    proxyToggle.id = "windows-proxy-toggle";
    proxyToggle.setAttribute("role", "switch");
    proxyToggle.onchange = () => window.RouteHost.post("windows-proxy", String(proxyToggle.checked));
    proxyLabel.append(proxyTitle, proxyToggle);
    proxySetting.append(proxyLabel);
    byID("pref-tunnel").before(proxySetting);
    byID("pref-tunnel").querySelector("summary span").textContent = "Настройки локального прокси";
    byID("pref-update").hidden = true;
    const version = document.createElement("p");
    version.className = "windows-version";
    version.textContent = "Journey · Windows";
    byID("pref-update").after(version);
    byID("activation").querySelector("p").textContent = "Сервер использует формат комплекта для macOS.";

    const proxy = document.createElement("p");
    proxy.id = "windows-proxy";
    proxy.hidden = true;
    byID("scene-note").after(proxy);
    const proxyDetail = document.createElement("p");
    proxyDetail.id = "windows-proxy-detail";
    proxyDetail.hidden = true;
    proxy.after(proxyDetail);
  }

  window.RouteHost = {
    async post(action, value = "") {
      if (action === "ready") {
        if (ready) return;
        ready = true;
        installControls();
        void refresh();
        setInterval(refresh, 1200);
        return;
      }
      if (action === "zip") {
        byID("windows-zip-file").click();
        return;
      }
      if (action === "paste-link" || action === "paste-json") {
        try {
          const value = await navigator.clipboard.readText();
          if (value.trim()) window.routePaste(value, action === "paste-json");
          else feedback(false, "Буфер обмена пуст");
        } catch {
          feedback(false, "Вставьте данные через Ctrl+V в форме подписки или ручного ввода");
        }
        return;
      }
      if (action === "encrypted-subscription") {
        feedback(false, "Для зашифрованной подписки нужен экспорт из Happ");
        return;
      }
      const [revision, profile] = action === "profile-qr" ? JSON.parse(value) : [];
      const result = await sendAction(action, profile || value);
      if (action === "profile-qr") {
        window.routeQR(revision, result.data || "", result.message || "");
        return;
      }
      if (!result.ok) {
        feedback(false, result.message);
        return;
      }
      try {
        if (action === "copy-json") {
          await navigator.clipboard.writeText(result.data);
          feedback(true, "JSON скопирован");
        } else if (action === "share") {
          download(result.data, "application/zip", "Route-Profiles.zip");
        } else if (action === "share-qr-image") {
          download(result.data, "image/png", "Route-Profile.png");
        } else if (result.message) {
          feedback(true, result.message);
        }
      } catch {
        feedback(false, "Не удалось сохранить профиль");
      }
    },
  };
})();
