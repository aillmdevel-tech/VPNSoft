#!/usr/bin/env python3
import json
import os
import pwd
import shutil
import subprocess
import sys
import time
from pathlib import Path

BASE=Path("/opt/route-node")
SYSTEMD=Path("/etc/systemd/system")
CFG=BASE/"config"
BINS=BASE/"bin"
SRC=Path(sys.argv[1]).resolve()
UNITS={}
ENV="Environment=HOME=/var/lib/route-vpn\n"
PORTS=[tuple(pair) for pair in json.loads((SRC/"config/node.json").read_text()).get("listeners",
       [("udp",24441),("tcp",24442),("udp",24442),("tcp",24443),("udp",24443),
        ("udp",24444),("tcp",24445),("tcp",24446)])]
def cmd(*args, check=True, out=True):
    capture={"stdout":subprocess.PIPE,"stderr":subprocess.PIPE} if out else {}
    return subprocess.run(tuple(map(str,args)),universal_newlines=True,check=check,timeout=45,**capture)

def user(name,group=None):
    try:
        pwd.getpwnam(name)
    except KeyError:
        args=["useradd","-r","-M","-s","/usr/sbin/nologin"]
        if group:
            args+=["-g",group]
        cmd(*args,name)

def service(label, invocation, extra="", runner="routevpn", kind="simple"):
    deps="After=network-online.target\nWants=network-online.target\n"
    if label!="ports":deps+="After=route-node-ports.service\nRequires=route-node-ports.service\n"
    who=f"User={runner}\n" if runner else ""
    restart="Restart=on-failure\nRestartSec=3\n" if kind=="simple" else "RemainAfterExit=yes\n"
    UNITS[f"route-node-{label}.service"]=(f"[Unit]\nDescription=Route VPN {label}\n{deps}\n"
        f"[Service]\nType={kind}\n{who}WorkingDirectory={BASE}\n{ENV}"
        f"ExecStart={invocation}\n{restart}NoNewPrivileges=yes\n{extra}\n"
        "[Install]\nWantedBy=route-node.target\n")

service("ports","/usr/bin/python3 /opt/route-node/open_ports.py start",
        "ExecStop=/usr/bin/python3 /opt/route-node/open_ports.py stop",runner=None,kind="oneshot")
service("xray",f"{BINS}/xray run -c {CFG}/xray.json")
service("naive",f"{BINS}/caddy run --config {CFG}/Caddyfile --adapter caddyfile")
service("trust",f"{BINS}/trusttunnel {CFG}/trust-vpn.toml {CFG}/trust-hosts.toml")
service("awg","/usr/bin/python3 /opt/route-node/start_awg.py",runner=None)
service("mieru",f"{BINS}/mita run",
        f"SupplementaryGroups=routevpn\nRuntimeDirectory=route-mita\n"
        f"Environment=MITA_UDS_PATH=/run/route-mita/mita.sock\nEnvironment=MITA_CONFIG_JSON_FILE={CFG}/mita.json",runner="mita")
UNITS["route-node.target"]="[Unit]\nDescription=Route VPN gateways\n[Install]\nWantedBy=multi-user.target\n"

if BASE.exists() or any((SYSTEMD/name).exists() for name in UNITS):
    raise SystemExit("route node files already present; use an explicit upgrade")
if Path("/proc/sys/net/ipv4/ip_forward").read_text().strip()!="1":
    raise SystemExit("IPv4 forwarding disabled")
with os.scandir(SRC/"bin") as _:
    pass
bound=cmd("ss","-H","-lntu").stdout.splitlines()
for row in bound:
    parts=row.split()
    if len(parts)>4 and (parts[0],int(parts[4].rsplit(":",1)[-1])) in PORTS:
        raise SystemExit("route service would conflict with an existing listener")
os.umask(0o077)
created=False
written=[]
services=[name for name in UNITS if name.endswith(".service")]
try:
    user("routevpn")
    user("mita")
    group=pwd.getpwnam("routevpn").pw_gid
    shutil.copytree(SRC,BASE)
    created=True
    for current,dirs,files in os.walk(BASE):
        os.chown(current,0,group)
        os.chmod(current,0o750)
        for filename in files:
            path=Path(current)/filename
            private_ca=filename.endswith("-ca.key")
            os.chown(path,0,0 if private_ca else group)
            os.chmod(path,0o600 if private_ca else (0o750 if path.parent==BINS else 0o640))
    home=Path("/var/lib/route-vpn")
    home.mkdir(exist_ok=True)
    os.chown(home,pwd.getpwnam("routevpn").pw_uid,group)
    for args in ((BINS/"xray","run","-test","-c",CFG/"xray.json"),
                 (BINS/"caddy","validate","--config",CFG/"Caddyfile","--adapter","caddyfile")):
        result=cmd(*args,check=False)
        if result.returncode:
            raise RuntimeError(f"configuration rejected by {Path(args[0]).name}: {result.stderr[:300]}")
    for name,content in UNITS.items():
        path=SYSTEMD/name
        path.write_text(content)
        path.chmod(0o644)
        written.append(path)
    cmd("systemctl","daemon-reload")
    cmd("systemctl","enable",*services,"route-node.target")
    cmd("systemctl","start","route-node.target")
    time.sleep(5)
    for unit in services:
        if cmd("systemctl","is-active","--quiet",unit,check=False).returncode:
            raise RuntimeError("gateway service failed: "+unit)
    print("active_services",len(services),flush=True)
    print("node",json.loads((CFG/"node.json").read_text())["ip"],flush=True)
except Exception as exc:
    if written:
        cmd("systemctl","disable","--now","route-node.target",*services,check=False)
        for path in written:
            if path.exists():path.unlink()
        cmd("systemctl","daemon-reload",check=False)
    if created:
        cmd("python3",BASE/"open_ports.py","stop",check=False)
        shutil.rmtree(BASE)
    raise SystemExit(str(exc))
