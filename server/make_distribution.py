#!/usr/bin/env python3
import csv
import hashlib
import hmac
import json
import os
import secrets
import sys
import zipfile
from pathlib import Path

source=Path(sys.argv[1])
destination=Path(sys.argv[2])
codes_path=Path(sys.argv[3])
expected_nodes=set(sys.argv[4:])
if len(expected_nodes)<1:
    raise SystemExit("supply verified node labels")
os.umask(0o077)
if codes_path.exists():
    with codes_path.open() as f:
        entries={row["client"]:row["code"] for row in csv.DictReader(f)}
else:
    codes=set()
    while len(codes)<30: codes.add(str(100000+secrets.randbelow(900000)))
    numbers=sorted(codes)
    secrets.SystemRandom().shuffle(numbers)
    entries={f"{i:02}":code for i,code in enumerate(numbers,1)}
    with codes_path.open("x") as f:
        writer=csv.writer(f)
        writer.writerow(("client","code"))
        writer.writerows(entries.items())
if len(entries)!=30 or len(set(entries.values()))!=30:
    raise SystemExit("invalid unique code registry")

destination.mkdir(mode=0o700,exist_ok=False)
key=secrets.token_bytes(32)
(destination/"code.key").write_bytes(key)
registry={}
for number,code in entries.items():
    token=hmac.new(key,code.encode(),hashlib.sha256).hexdigest()
    registry[token]=number
    for platform in ("android","macos"):
        src=source/platform/number
        out=destination/platform
        out.mkdir(exist_ok=True)
        old=json.loads((src/"profiles.json").read_text())["profiles"]
        profiles=[p for p in old if p["id"].split("-")[0] in expected_nodes]
        assert len(profiles)==6*len(expected_nodes), "pending or missing profiles"
        assert len({p["id"] for p in profiles})==len(profiles)
        assert len({p["port"] for p in profiles})==len(profiles)
        with zipfile.ZipFile(out/(number+".zip"),"w",zipfile.ZIP_DEFLATED) as z:
            z.writestr("profiles.json",json.dumps({"profiles":profiles},indent=2))
            for p in profiles:
                ext={"trusttunnel":"toml","amneziawg":"conf"}.get(p["kind"],"json")
                name=f'{p["id"]}.{ext}'
                z.write(src/name,name)
                cert=src/(p["id"]+".pem")
                if cert.exists(): z.write(cert,cert.name)
(destination/"registry.json").write_text(json.dumps(registry)+"\n")
print(f"Prepared {len(registry)} unique codes for {6*len(expected_nodes)} profiles per client and platform.")
