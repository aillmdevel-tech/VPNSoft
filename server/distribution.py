#!/usr/bin/env python3
import argparse
import base64
import hashlib
import hmac
import ipaddress
import json
import re
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from admin import STYLE, download_audit, inventory, render

INSTALLATION_ID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")
VERSION = re.compile(r"[a-zA-Z0-9.+_-]{1,32}")


def get_device(data):
    if not isinstance(data, dict) or not {"id", "version"} <= data.keys() <= {"id", "version", "model"}:
        return None
    identifier, version, model = data["id"], data["version"], data.get("model", "")
    if not all(isinstance(item, str) for item in (identifier, version, model)):
        return None
    if not INSTALLATION_ID.fullmatch(identifier) or not VERSION.fullmatch(version):
        return None
    return identifier, model[:72] if model.isprintable() else "", version


class Distribution(ThreadingHTTPServer):
    daemon_threads = True
    def __init__(self, root, address, downloads=None):
        self.root=root
        self.downloads=downloads or Path("/var/log/nginx/route")
        admin_digest = root / "admin.sha256"
        self.admin_digest = admin_digest.read_text().strip() if admin_digest.is_file() else ""
        self.key=(root/"code.key").read_bytes()
        self.codes=json.loads((root/"registry.json").read_text())
        self.mutex=threading.Lock()
        self.db=sqlite3.connect(str(root/"limits.sqlite3"),check_same_thread=False)
        self.db.execute("CREATE TABLE IF NOT EXISTS failures (client TEXT NOT NULL, at INTEGER NOT NULL)")
        self.db.execute("CREATE INDEX IF NOT EXISTS failures_time ON failures(at)")
        self.db.execute("CREATE INDEX IF NOT EXISTS failures_client ON failures(client, at)")
        self.db.execute("""CREATE TABLE IF NOT EXISTS issuance
            (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, client TEXT NOT NULL, platform TEXT NOT NULL,
             installation TEXT, model TEXT, version TEXT)""")
        self.db.execute("CREATE INDEX IF NOT EXISTS issuance_client ON issuance(client, platform)")
        self.db.execute("CREATE INDEX IF NOT EXISTS issuance_installation ON issuance(installation)")
        self.db.commit()
        super().__init__(address, Handler)

    def activate(self, client, code, platform):
        now=int(time.time())
        with self.mutex:
            self.db.execute("DELETE FROM failures WHERE at < ?",(now-3600,))
            per_client=self.db.execute("SELECT count(*) FROM failures WHERE client = ? AND at >= ?",
                                      (client,now-600)).fetchone()[0]
            all_clients=self.db.execute("SELECT count(*) FROM failures").fetchone()[0]
            if per_client>=8 or all_clients>=150:
                self.db.commit()
                return 429,None,None
            token=hmac.new(self.key,code.encode(),hashlib.sha256).hexdigest()
            client_id=self.codes.get(token)
            if client_id is None:
                self.db.execute("INSERT INTO failures VALUES (?,?)",(client,now))
                self.db.commit()
                return 401,None,None
            self.db.commit()
        content=(self.root/platform/(client_id+".zip")).read_bytes()
        return 200,content,client_id

    def register_issuance(self, client_id, platform, device):
        identifier, model, version = (None, None, None)
        if device is not None:
            raw, model, version = device
            identifier = hmac.new(self.key, f"installation:{platform}:{raw}".encode(), hashlib.sha256).hexdigest()
        with self.mutex, self.db:
            self.db.execute("INSERT INTO issuance(at,client,platform,installation,model,version) VALUES(?,?,?,?,?,?)",
                            (int(time.time()), client_id, platform, identifier, model, version))

    def snapshot(self):
        with self.mutex:
            last = self.db.execute("""SELECT at, client, platform, installation, model, version
                                      FROM issuance ORDER BY id DESC LIMIT 100""").fetchall()
            by_bundle = self.db.execute("""SELECT client, platform, count(*), max(at)
                                           FROM issuance GROUP BY client, platform""").fetchall()
            devices = self.db.execute("""SELECT i.installation, i.platform, i.model, i.version, i.client, g.n, i.at
                       FROM (SELECT installation, max(id) AS latest, count(*) AS n FROM issuance
                             WHERE installation IS NOT NULL GROUP BY installation) AS g
                       JOIN issuance AS i ON i.id = g.latest ORDER BY i.id DESC""").fetchall()
        return last, by_bundle, devices, sum(row[2] for row in by_bundle)

    def admin_authorized(self, value):
        if not self.admin_digest or not value.startswith("Basic ") or len(value) > 256:
            return False
        try:
            credentials = base64.b64decode(value[6:], validate=True)
        except (ValueError, TypeError):
            return False
        return hmac.compare_digest(self.admin_digest, hashlib.sha256(credentials).hexdigest())

class Handler(BaseHTTPRequestHandler):
    server_version="Route"
    def log_message(self, *args):
        pass

    def send(self, status, body, content_type, headers=()):
        self.send_response(status)
        self.send_header("Content-Type",content_type)
        self.send_header("Cache-Control","no-store")
        self.send_header("Content-Length",str(len(body)))
        if status==429:self.send_header("Retry-After","600")
        for name, value in headers: self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/admin/" or not self.server.admin_digest:
            self.send(404, b'{"error":"not_found"}', "application/json")
            return
        if not self.server.admin_authorized(self.headers.get("Authorization", "")):
            self.send(401, b'{"error":"access_denied"}', "application/json",
                      (("WWW-Authenticate", 'Basic realm="Route admin", charset="UTF-8"'),))
            return
        digest = base64.b64encode(hashlib.sha256(STYLE.encode()).digest()).decode()
        body = render(inventory(self.server.root, self.server.codes.values()), self.server.snapshot(),
                      download_audit(self.server.downloads))
        self.send(200, body, "text/html; charset=utf-8", (
            ("Content-Security-Policy", f"default-src 'none'; style-src 'sha256-{digest}'; frame-ancestors 'none'; base-uri 'none'"),
            ("X-Content-Type-Options", "nosniff"),
            ("X-Frame-Options", "DENY"),
            ("Referrer-Policy", "no-referrer"),
        ))

    def do_POST(self):
        if self.path!="/v1/profiles":
            self.send(404,b'{"error":"not_found"}',"application/json")
            return
        try:
            size=int(self.headers.get("Content-Length","0"))
            if not 0<size<=768: raise ValueError()
            body=json.loads(self.rfile.read(size))
            if not isinstance(body, dict) or not {"code","platform"} <= body.keys() <= {"code","platform","device"}:
                raise ValueError()
            if not re.fullmatch(r"[0-9]{6}",body["code"]):
                raise ValueError()
            platform=body["platform"]
            if platform not in ("android","macos"):raise ValueError()
            ip=ipaddress.ip_address(self.headers.get("X-Route-Client-IP",self.client_address[0]))
            client=str(ipaddress.ip_network((ip,64),strict=False)) if ip.version==6 else str(ip)
        except (TypeError,ValueError,KeyError):
            self.send(400,b'{"error":"invalid_request"}',"application/json")
            return
        try:
            status,data,client_id=self.server.activate(client,body["code"],platform)
        except OSError:
            self.send(503,b'{"error":"unavailable"}',"application/json")
            return
        if status==200:
            try:
                self.send(status,data,"application/zip")
            except (BrokenPipeError, ConnectionResetError):
                return
            try:
                self.server.register_issuance(client_id,platform,get_device(body.get("device")))
            except sqlite3.Error as problem:
                # Do not report client credentials or request contents in the journal.
                print("Issuance audit write failed:", type(problem).__name__, flush=True)
        else:
            self.send(status,b'{"error":"access_denied"}',"application/json")

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--root",type=Path,required=True)
    p.add_argument("--port",type=int,default=18282)
    a=p.parse_args()
    Distribution(a.root,("127.0.0.1",a.port)).serve_forever()
if __name__=="__main__":
    main()
