#!/usr/bin/env python3
import json
import subprocess
import sys
from pathlib import Path

node=json.loads(Path("/opt/route-node/config/node.json").read_text())
ip=node["ip"]
ports=node.get("listeners",[("udp",24441),("tcp",24442),("udp",24442),("tcp",24443),("udp",24443),
       ("udp",24444),("tcp",24445),("tcp",24446)])
def command(op, flags):
    return subprocess.run(["iptables","-w","5",op,"INPUT",*flags],stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE,check=False).returncode
for protocol, port in ports:
    rule=["-d",ip+"/32","-p",protocol,"--dport",str(port),"-m","comment","--comment","route-vpn","-j","ACCEPT"]
    if sys.argv[1]=="start":
        if command("-C",rule) and command("-I",rule):
            raise SystemExit("could not open a route VPN port")
    else:
        if not command("-C",rule):
            command("-D",rule)
