#!/usr/bin/env python3
"""Provision short-lived NaiveProxy leaf certificates without rotating client trust."""
import argparse
import json
import os
import secrets
import shutil
import subprocess
from pathlib import Path

def run(*args):
    return subprocess.run(tuple(map(str,args)),check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=20)

def make_ca(folder,label):
    run("openssl","req","-new","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1","-days","1095",
        "-nodes","-subj",f"/CN=Route {label} Naive CA","-addext","basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext","keyUsage=critical,keyCertSign,cRLSign","-keyout",folder/"naive-ca.key","-out",folder/"naive-ca.pem")
    run("openssl","genpkey","-algorithm","EC","-pkeyopt","ec_paramgen_curve:prime256v1","-out",folder/"naive.key")

def renew(folder,ip):
    name=folder/"naive.pem"
    if name.exists():
        good=subprocess.run(("openssl","x509","-checkend","604800","-noout","-in",str(name)),
               stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode
        if not good:return False
    csr=folder/"naive-renew.csr"
    ext=folder/"naive-renew.ext"
    temporary=folder/"naive-renew.pem"
    try:
        ext.write_text("basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n"
                       f"subjectAltName=IP:{ip}\n")
        run("openssl","req","-new","-key",folder/"naive.key","-subj",f"/CN={ip}","-out",csr)
        run("openssl","x509","-req","-in",csr,"-CA",folder/"naive-ca.pem","-CAkey",folder/"naive-ca.key",
            "-set_serial","0x"+secrets.token_hex(16),"-days","30","-extfile",ext,"-out",temporary)
        run("openssl","verify","-CAfile",folder/"naive-ca.pem","-verify_ip",ip,temporary)
        if os.geteuid()==0:
            import grp
            os.chown(temporary,0,grp.getgrnam("routevpn").gr_gid)
            os.chmod(temporary,0o640)
        os.replace(temporary,name)
        return True
    finally:
        for p in (csr,ext,temporary):
            if p.exists():p.unlink()

def main():
    p=argparse.ArgumentParser()
    p.add_argument("config",type=Path)
    p.add_argument("--profiles",type=Path)
    p.add_argument("--label")
    a=p.parse_args()
    os.umask(0o077)
    ip=json.loads((a.config/"node.json").read_text())["ip"]
    if a.profiles:
        if not (a.config/"naive-ca.key").exists():make_ca(a.config,a.label)
        renew(a.config,ip)
        ca=(a.config/"naive-ca.pem").read_text()
        for number in range(1,31):
            user=f"{number:02}"
            name=f"{a.label}-naive-{user}"
            f=a.profiles/"macos"/user/(name+".json")
            obj=json.loads(f.read_text())
            obj["outbounds"][0]["tls"]["certificate"]=ca.splitlines()
            f.write_text(json.dumps(obj,indent=2)+"\n")
            p=a.profiles/"android"/user/(name+".pem")
            p.write_text(ca)
        f=a.config/"Caddyfile"
        f.write_text(f.read_text().replace("/config/tls.pem /opt/route-node/config/tls.key",
                                           "/config/naive.pem /opt/route-node/config/naive.key"))
    elif renew(a.config,ip):
        run("systemctl","try-restart","route-node-naive.service")
if __name__=="__main__":
    main()
