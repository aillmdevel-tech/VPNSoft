"""Private distribution inventory. All displayed values are escaped."""
import gzip
from collections import Counter, deque
from datetime import datetime, timezone
from html import escape
from zipfile import ZipFile
import json
import re
import time

CLIENT = re.compile(r"[0-9]{2}")
BROWSER = re.compile(r"[0-9a-f]{32}")
PLATFORMS = ("android", "macos")
FORMATS = {"/route.apk": "Android APK", "/route-macos.zip": "macOS ZIP"}
BROWSER_SYSTEMS = {"Android", "macOS", "iOS", "Windows", "Linux", "Не определено"}
STYLE = """
:root{color-scheme:light;--ink:#16352e;--muted:#4f6860;--line:#d8e4dc;--card:#fff;--safe:#256449}
*{box-sizing:border-box}body{font:15px/1.55 system-ui,sans-serif;color:var(--ink);background:#f2f6f3;margin:0}
main{max-width:1150px;margin:auto;padding:34px 22px 52px}h1{font-size:clamp(30px,6vw,46px);line-height:1.08;margin:0}
h2{font-size:21px;margin:0 0 8px}p{margin:6px 0 10px;color:var(--muted)}nav{display:flex;gap:10px;flex-wrap:wrap;margin:20px 0}
nav a{padding:6px 12px;background:var(--card);border:1px solid var(--line);border-radius:8px;color:var(--safe)}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px}
.metric,section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px}
.metric strong{font-size:25px;display:block}.metric span{color:var(--muted);font-size:13px}
section{margin-top:18px}.table{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left;white-space:nowrap}
th,td{padding:8px 10px;border-bottom:1px solid var(--line)}th{font-size:12px;font-weight:650;color:var(--muted)}
summary{color:var(--safe);cursor:pointer}ul{margin:5px 0;padding-left:22px}code{font-size:12px}
"""
def timestamp(instant):
    if not instant:
        return "—"
    return datetime.fromtimestamp(instant, timezone.utc).strftime("%d.%m.%Y %H:%M UTC")


def inventory(root, client_ids):
    nominal = []
    for client in sorted(set(client_ids)):
        if not CLIENT.fullmatch(client):
            continue
        for platform in PLATFORMS:
            try:
                with ZipFile(root / platform / (client + ".zip")) as archive:
                    items = json.loads(archive.read("profiles.json"))["profiles"]
                    profile_ids = tuple(item["id"] for item in items)
            except (OSError, ValueError, KeyError, TypeError):
                continue
            nominal.append((client, platform, profile_ids))
    return nominal


def download_audit(directory):
    """Return recent entries and counts across the retained access log files."""
    cutoff = time.time() - 90 * 86400
    counts = Counter()
    browsers = set()
    recent = deque(maxlen=100)
    paths = sorted(directory.glob("downloads.log*"), key=lambda p:
                   int(p.name.split(".")[2]) if len(p.name.split(".")) > 2 and p.name.split(".")[2].isdigit() else 0,
                   reverse=True)
    for path in paths:
        try:
            opener = gzip.open if path.suffix == ".gz" else open
            with opener(path, "rt", encoding="utf-8", errors="replace") as events:
                for line in events:
                    try:
                        event = json.loads(line)
                        product = FORMATS[event["path"]]
                        if event["method"] != "GET" or not BROWSER.fullmatch(event["browser"]):
                            continue
                        system = event["system"]
                        if system not in BROWSER_SYSTEMS:
                            continue
                        sent = int(event["sent"])
                        if sent < 1:
                            continue
                        status = event["status"]
                        if status == "200" and event["complete"] == "OK" and sent == int(event["length"]):
                            kind = "Полный файл"
                        elif status == "206" and event["complete"] == "OK" and sent == int(event["length"]):
                            kind = "Часть файла"
                        else:
                            continue
                        when = int(float(event["at"]))
                    except (ValueError, KeyError, TypeError, OverflowError):
                        continue
                    if when < cutoff:
                        continue
                    counts[(product, kind)] += 1
                    browsers.add(event["browser"])
                    recent.append((when, product, system, event["browser"][:12], kind))
        except (OSError, EOFError):
            # Rotation may rename an archive while the request is in progress.
            continue
    recent = sorted(recent, key=lambda row: row[0], reverse=True)
    return counts, len(browsers), recent


def table(headers, rows, html_columns=()):
    if not rows:
        return "<p>Записей пока нет.</p>"
    heading = "".join(f"<th scope=col>{escape(label)}</th>" for label in headers)
    data = []
    for row in rows:
        cells = "".join(f"<td>{value if i in html_columns else escape(str(value))}</td>"
                        for i, value in enumerate(row))
        data.append(f"<tr>{cells}</tr>")
    return f'<div class="table"><table><thead><tr>{heading}</tr></thead><tbody>{"".join(data)}</tbody></table></div>'


def profiles(names):
    return (f"<details><summary>{len(names)} профилей</summary><ul>"
            + "".join(f"<li><code>{escape(name)}</code></li>" for name in names)
            + "</ul></details>")


def render(nominal, snapshot, downloads):
    issues, issue_counts, devices, total = snapshot
    counts, browser_count, recent = downloads
    full = sum(count for (product, kind), count in counts.items() if kind == "Полный файл")
    partial = sum(count for (product, kind), count in counts.items() if kind == "Часть файла")
    metrics = "".join(f'<div class="metric"><strong>{n}</strong><span>{label}</span></div>' for n, label in (
        (len({client for client, platform, names in nominal}), "Комплектов"), (total, "Выдач конфигов"),
        (len(devices), "Установок с ID"), (full, "Полных загрузок")))
    stats = {(client, platform): (n, last) for client, platform, n, last in issue_counts}
    bundle_rows = [(client, platform, profiles(names), stats.get((client, platform), (0, None))[0],
                    timestamp(stats.get((client, platform), (0, None))[1])) for client, platform, names in nominal]
    issue_rows = [(timestamp(at), client, platform, (installation or "")[:12] or "—",
                   model or "—", version or "—") for at, client, platform, installation, model, version in issues]
    device_rows = [(installation[:12], platform, model or "—", version or "—", client, n, timestamp(at))
                   for installation, platform, model, version, client, n, at in devices]
    download_rows = [(timestamp(at), product, system, browser, kind) for at, product, system, browser, kind in recent]
    doc = f"""<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Админка Маршрута</title><style>{STYLE}</style><main><h1>Админка Маршрута</h1>
<nav aria-label="Разделы"><a href="#bundles">Комплекты</a><a href="#devices">Установки</a>
<a href="#issues">Выдачи</a><a href="#downloads">Загрузки</a></nav><div class="metrics">{metrics}</div>
<section id="bundles"><h2>Комплекты конфигов</h2>
<p>Выдачи учитываются с момента включения учёта. Ноль означает отсутствие записей за этот период.</p>
{table(("Номер", "Платформа", "Состав", "Выдач", "Последняя выдача"), bundle_rows, (2,))}</section>
<section id="devices"><h2>Установки, получавшие профили</h2>
<p>Идентификатор создаётся приложением. После переустановки он может измениться.</p>
{table(("ID", "Платформа", "Модель", "Версия", "Последний комплект", "Выдач", "Последняя выдача"), device_rows)}</section>
<section id="issues"><h2>Последние выдачи конфигов</h2>
<p>До 100 записей. Старые версии приложения могут выдавать комплект без ID установки.</p>
{table(("Время", "Комплект", "Платформа", "ID установки", "Модель", "Версия"), issue_rows)}</section>
<section id="downloads"><h2>Загрузки приложения</h2>
<p>Полных файлов {full} · частичных ответов {partial} · браузеров {browser_count}. Журнал за последние 90 дней.</p>
<p>До 100 записей. Браузерный ID и заявленная система описывают загрузку. Установку APK или запуск приложения они не подтверждают.</p>
{table(("Время", "Файл", "Система браузера", "ID браузера", "Передача"), download_rows)}</section></main></html>"""
    return doc.encode()
