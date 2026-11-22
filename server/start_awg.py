#!/usr/bin/env python3
import ipaddress
import json
import signal
import socket
import subprocess
import time
from pathlib import Path

BASE=Path("/opt/route-node")
NAME="routeawg0"
CHAIN="ROUTE_AWG_OUT"
PORT=24444
VACATE=[]

def call(*cmd, check=True):
    return subprocess.run(cmd, check=check, universal_newlines=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=10)

def rule(table, chain, *items):
    args=("iptables","-w","5","-t",table)
    if call(*args,"-C",chain,*items,check=False).returncode:
        call(*args,"-I",chain,"1",*items)
        VACATE.append((*args,"-D",chain,*items))

def term(*_):
    raise SystemExit(0)

signal.signal(signal.SIGTERM,term)
data=json.loads((BASE/"config/node.json").read_text())
net=ipaddress.IPv4Network(data["network"])
if call("ip","link","show",NAME,check=False).returncode==0:
    raise RuntimeError("existing interface conflicts with routeawg0")
if Path("/proc/sys/net/ipv4/ip_forward").read_text().strip()!="1":
    raise RuntimeError("IPv4 forwarding must be enabled on the gateway")
routes=[line.split() for line in call("ip","-4","route","show").stdout.splitlines()]
for row in routes:
    try:prefix=ipaddress.ip_network(row[0],strict=False)
    except ValueError:continue
    if net.overlaps(prefix):raise RuntimeError("tunnel pool overlaps existing routing")
gateway=next(row for row in routes if row[0]=="default" and "dev" in row)
interface=gateway[gateway.index("dev")+1]
proc=None
try:
    proc=subprocess.Popen([str(BASE/"bin/amneziawg-go"),"-f",NAME],stdin=subprocess.DEVNULL)
    control=Path(f"/run/amneziawg/{NAME}.sock")
    for i in range(55):
        if control.exists():break
        if proc.poll() is not None:raise RuntimeError("gateway process exited")
        time.sleep(.10)
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
        s.settimeout(4)
        s.connect(str(control))
        s.sendall(b"set=1\n"+(BASE/"config/wg.uapi").read_bytes()+b"\n")
        received=b""
        while b"\n\n" not in received:
            block=s.recv(256)
            if not block:break
            received+=block
        if received.strip()!=b"errno=0":raise RuntimeError("peer configuration rejected")
    call("ip","address","add",data["interface_address"],"dev",NAME)
    call("ip","link","set","dev",NAME,"mtu","1280","up")
    call("iptables","-w","5","-N",CHAIN)
    VACATE.append(("iptables","-w","5","-X",CHAIN))
    VACATE.append(("iptables","-w","5","-F",CHAIN))
    ranges=("0.0.0.0/8","10.0.0.0/8","100.64.0.0/10","127.0.0.0/8","169.254.0.0/16",
            "172.16.0.0/12","192.168.0.0/16","224.0.0.0/3",data["ip"]+"/32")
    for private in ranges:
        call("iptables","-w","5","-A",CHAIN,"-d",private,"-j","DROP")
    call("iptables","-w","5","-A",CHAIN,"-s",str(net),"-o",interface,"-j","ACCEPT")
    call("iptables","-w","5","-A",CHAIN,"-j","DROP")
    rule("filter","FORWARD","-i",NAME,"-j",CHAIN)
    rule("filter","FORWARD","-o",NAME,"-m","conntrack","--ctstate","ESTABLISHED,RELATED","-j","ACCEPT")
    rule("filter","INPUT","-i",NAME,"-j","DROP")
    rule("nat","POSTROUTING","-s",str(net),"-o",interface,"-j","MASQUERADE")
    rc=proc.wait()
    raise SystemExit(rc)
finally:
    for cmd in reversed(VACATE):
        call(*cmd,check=False)
    if proc is not None and proc.poll() is None:
        proc.terminate()
        try:proc.wait(4)
        except subprocess.TimeoutExpired:proc.kill();proc.wait()
    call("ip","link","del",NAME,check=False)
