#!/usr/bin/env python3
"""Generate independent node credentials and per-device profile banks."""
import argparse
import base64
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import uuid
from pathlib import Path
from urllib.parse import quote

INSTALL = "/opt/route-node"
PORT = {"xhttp-tls":24441,"naive":24442,"trusttunnel":24443,"amneziawg":24444,"mieru":24445,"xhttp-reality":24446}
PRIVATE = ["0.0.0.0/8","10.0.0.0/8","100.64.0.0/10","127.0.0.0/8","169.254.0.0/16","172.16.0.0/12","192.168.0.0/16","224.0.0.0/3","::1/128","fc00::/7","fe80::/10"]
COVER = "www.cloudflare.com"
SHAPES = {
    "S1": "16", "S2":"16", "S3":"16", "S4":"16",
    "H1":"441947976-441997976", "H2":"825375710-825425710",
    "H3":"1235088655-1235138655", "H4":"1682569731-1682619731",
}
def json_text(obj):
    return json.dumps(obj,indent=2)+"\n"
def write(path, obj):
    path.write_text(json_text(obj) if isinstance(obj,(dict,list)) else obj)
def run(*args, data=None):
    return subprocess.run(args,input=data,check=True,capture_output=True,timeout=20).stdout
def keypair():
    priv = run("openssl","genpkey","-algorithm","X25519","-outform","DER")
    pub = run("openssl","pkey","-inform","DER","-pubout","-outform","DER",data=priv)
    return priv[-32:],pub[-32:]
def b64(value):
    return base64.b64encode(value).decode()
def b64url(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")
def make_cert(directory, ip, title):
    ca_key=directory/"ca.key"
    ca=directory/"ca.pem"
    key=directory/"tls.key"
    cert=directory/"tls.pem"
    csr=directory/"tls.csr"
    extensions=directory/"tls.ext"
    run("openssl","req","-new","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1","-nodes",
        "-days","1095","-subj",f"/CN={title} gateway CA","-addext","basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext","keyUsage=critical,keyCertSign,cRLSign","-keyout",ca_key,"-out",ca)
    run("openssl","req","-new","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1","-nodes",
        "-subj",f"/CN={ip}","-keyout",key,"-out",csr)
    write(extensions,"basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n"
        f"subjectAltName=IP:{ip},DNS:{title}.route.invalid\n")
    run("openssl","x509","-req","-in",csr,"-CA",ca,"-CAkey",ca_key,
        "-set_serial",secrets.token_hex(16).join(("0x","")),"-days","365","-extfile",extensions,"-out",cert)
    run("openssl","verify","-CAfile",ca,"-verify_ip",ip,cert)
    pin=hashlib.sha256(run("openssl","x509","-in",cert,"-outform","DER")).hexdigest()
    write(directory/"chain.pem",cert.read_text()+ca.read_text())
    for f in (ca_key,csr,extensions): f.unlink()
    return ca.read_text(),pin
def xray_in(ip, kind, clients, base, tls, reality):
    if kind=="xhttp-tls":
        stream={"network":"xhttp","security":"tls","tlsSettings":tls}
    else:
        stream={"network":"xhttp","security":"reality","realitySettings":reality}
    stream["xhttpSettings"]={"path":base,"mode":"auto"}
    return {"listen":ip,"port":PORT[kind],"protocol":"vless","settings":{"decryption":"none","clients":clients},"streamSettings":stream}
def xray_client(ip, kind, account, path, local_port, settings):
    sec="tls" if kind=="xhttp-tls" else "reality"
    key=sec+"Settings"
    return {"log":{"loglevel":"warning"},"inbounds":[{"port":local_port,"listen":"127.0.0.1","protocol":"socks",
             "settings":{"auth":"noauth"}}],
             "outbounds":[{"protocol":"vless","settings":{"vnext":[{"address":ip,"port":PORT[kind],
             "users":[{"id":account,"encryption":"none"}]}]},"streamSettings":{"network":"xhttp",
             "security":sec,key:settings,"xhttpSettings":{"path":path,"mode":"stream-up" if sec=="tls" else "auto"}}}]}
def formatted_toml(value):
    return json.dumps(value,ensure_ascii=False)
def create_node(output, assets, label, ip, sequence):
    node = output/"nodes"/label
    cfg=node/"config"
    cfg.mkdir(parents=True)
    (node/"bin").mkdir()
    for f in assets.iterdir():
        shutil.copyfile(f,node/"bin"/f.name)
        (node/"bin"/f.name).chmod(0o755)
    ca,pin=make_cert(cfg,ip,label)
    tag=f"{label}.route.invalid"
    reality_priv,reality_pub=keypair()
    awg_priv,awg_pub=keypair()
    key_protect=secrets.token_bytes(32)
    reality_short=secrets.token_hex(8)
    paths=["/"+secrets.token_urlsafe(15),"/"+secrets.token_urlsafe(15)]
    network=f"172.30.{249+sequence}"
    users={kind:[] for kind in PORT}
    awg_uapi=[f"private_key={awg_priv.hex()}",f"listen_port={PORT['amneziawg']}",
              *[f"{k.lower()}={v}" for k,v in SHAPES.items()],f"header_protection_key={key_protect.hex()}",
              "random_trailers=1","replace_peers=true"]
    for number in range(1,31):
        client=f"{number:02}"
        name=f"route-{client}"
        for kind in PORT:
            key=f"{label}-{kind}-{client}"
            index=list(PORT).index(kind)
            local=22000+sequence*10+index
            suffix="json"
            if kind=="xhttp-tls":
                uid=str(uuid.uuid4())
                users[kind].append({"id":uid})
                data=xray_client(ip,kind,uid,paths[0],local,{"serverName":ip,"alpn":["h3"],"pinnedPeerCertSha256":pin})
            elif kind=="xhttp-reality":
                uid=str(uuid.uuid4())
                users[kind].append({"id":uid})
                data=xray_client(ip,kind,uid,paths[1],local,{"serverName":COVER,"password":b64url(reality_pub),
                                       "shortId":reality_short,"fingerprint":"chrome"})
            elif kind=="naive":
                password=secrets.token_urlsafe(27)
                users[kind].append((name,password))
                data={"log":{"level":"error"},"inbounds":[{"type":"socks","listen":"127.0.0.1","listen_port":local}],
                      "outbounds":[{"type":"naive","tag":"remote","server":ip,"server_port":PORT[kind],
                      "username":name,"password":password,"quic":True,
                      "tls":{"enabled":True,"server_name":ip,"certificate":ca.splitlines()}}],"route":{"final":"remote"}}
            elif kind=="trusttunnel":
                password=secrets.token_urlsafe(27)
                users[kind].append((name,password))
                q=formatted_toml
                data=("loglevel = \"warn\"\nvpn_mode = \"general\"\nkillswitch_enabled = false\n"
                      f"[endpoint]\nname = {q(label)}\nhostname = {q(tag)}\naddresses = [{q(f'{ip}:{PORT[kind]}')}]\n"
                      f"has_ipv6 = false\nusername = {q(name)}\npassword = {q(password)}\nskip_verification = false\n"
                      f"certificate = {q(ca)}\nupstream_protocol = \"http3\"\ndns_upstreams = [\"tls://1.1.1.1\"]\n"
                      f"[listener.socks]\naddress = \"127.0.0.1:{local}\"\n")
                suffix="toml"
            elif kind=="amneziawg":
                priv,pub=keypair()
                psk=secrets.token_bytes(32)
                vpn_ip=f"{network}.{number+10}"
                awg_uapi.extend([f"public_key={pub.hex()}",f"preshared_key={psk.hex()}","replace_allowed_ips=true",
                                f"allowed_ip={vpn_ip}/32"])
                data=(f"[Interface]\nPrivateKey = {b64(priv)}\nAddress = {vpn_ip}/32\nDNS = 1.1.1.1\nMTU = 1280\n"
                      "Jc = 4\nJmin = 48\nJmax = 192\n"+
                      "".join(f"{k} = {v}\n" for k,v in SHAPES.items())+
                      f"HeaderProtectionKey = {b64(key_protect)}\nRandomTrailers = on\n"
                      f"\n[Peer]\nPublicKey = {b64(awg_pub)}\nPresharedKey = {b64(psk)}\n"
                      f"AllowedIPs = 0.0.0.0/0\nEndpoint = {ip}:{PORT[kind]}\nPersistentKeepalive = 25\n")
                suffix="conf"
            else:
                user={"name":name,"password":secrets.token_urlsafe(27)}
                users[kind].append(user)
                data={"profiles":[{"profileName":name,"user":user,"servers":[{"ipAddress":ip,
                      "portBindings":[{"port":PORT[kind],"protocol":"TCP"}]}]}],"activeProfile":name,
                      "socks5Port":local,"socks5ListenLAN":False,"loggingLevel":"INFO","advancedSettings":{"noCheckUpdate":True}}
            for platform in ("android","macos"):
                directory=output/"profiles"/platform/client
                directory.mkdir(parents=True,exist_ok=True)
                target=data
                if kind=="naive" and platform=="android":
                    auth=f"{quote(name,safe='')}:{quote(password,safe='')}"
                    target={"listen":f"socks://127.0.0.1:{local}","proxy":f"quic://{auth}@{ip}:{PORT[kind]}"}
                    write(directory/(key+".pem"),ca)
                write(directory/(key+"."+suffix),target)
                meta=directory/"profiles.json"
                manifest=json.loads(meta.read_text()) if meta.exists() else {"profiles":[]}
                manifest["profiles"].append({"id":key,"kind":kind,"port":local})
                write(meta,manifest)
    tls_srv={"alpn":["h3"],"certificates":[{"certificateFile":f"{INSTALL}/config/tls.pem","keyFile":f"{INSTALL}/config/tls.key"}]}
    reality_srv={"target":COVER+":443","serverNames":[COVER],"privateKey":b64url(reality_priv),"shortIds":[reality_short]}
    write(cfg/"xray.json",{"log":{"loglevel":"warning"},
        "inbounds":[xray_in(ip,"xhttp-tls",users["xhttp-tls"],paths[0],tls_srv,reality_srv),
                    xray_in(ip,"xhttp-reality",users["xhttp-reality"],paths[1],tls_srv,reality_srv)],
        "outbounds":[{"protocol":"freedom","tag":"out"},{"protocol":"blackhole","tag":"deny"}],
        "routing":{"domainStrategy":"IPIfNonMatch","rules":[{"type":"field","ip":PRIVATE,"outboundTag":"deny"}]}})
    opts="{\n admin off\n persist_config off\n auto_https off\n order forward_proxy before respond\n"
    opts+=" log {\n  level WARN\n  exclude http.log.error\n }\n"
    opts+=f" servers :{PORT['naive']} {{\n  protocols h1 h2 h3\n }}\n}}\n"
    conf=f"https://:{PORT['naive']} {{\n bind {ip}\n tls {INSTALL}/config/tls.pem {INSTALL}/config/tls.key\n forward_proxy {{\n"
    conf+="".join(f"  basic_auth {name} {password}\n" for name,password in users["naive"])
    conf+="  hide_ip\n  hide_via\n  ports 80 443\n  acl {\n   deny "+" ".join(PRIVATE)+"\n   allow all\n  }\n }\n respond \"Service available\"\n}\n"
    write(cfg/"Caddyfile",opts+conf)
    write(cfg/"trust-vpn.toml",f'listen_address = "{ip}:{PORT["trusttunnel"]}"\nipv6_available = false\n'
          'allow_private_network_connections = false\n'
          f'credentials_file = "{INSTALL}/config/trust-users.toml"\n[listen_protocols.http2]\n[listen_protocols.quic]\n')
    write(cfg/"trust-hosts.toml",f'[[main_hosts]]\nhostname = "{tag}"\ncert_chain_path = "{INSTALL}/config/chain.pem"\n'
          f'private_key_path = "{INSTALL}/config/tls.key"\n')
    write(cfg/"trust-users.toml","".join('\n[[client]]\nusername = '+formatted_toml(name)+'\npassword = '+formatted_toml(pw)+'\n'
                                      for name,pw in users["trusttunnel"]))
    write(cfg/"wg.uapi","\n".join(awg_uapi)+"\n")
    listeners=[[p,PORT[k]] for k,schemes in {
        "xhttp-tls":["udp"],"naive":["tcp","udp"],"trusttunnel":["tcp","udp"],
        "amneziawg":["udp"],"mieru":["tcp"],"xhttp-reality":["tcp"],
    }.items() for p in schemes]
    write(cfg/"node.json",{"ip":ip,"network":network+".0/24","interface_address":network+".1/24","listeners":listeners})
    write(cfg/"mita.json",{"listenIPAddress":ip,"portBindings":[{"port":PORT["mieru"],"protocol":"TCP"}],
                          "users":users["mieru"],"loggingLevel":"INFO"})

def main():
    p=argparse.ArgumentParser()
    p.add_argument("output",type=Path)
    p.add_argument("engines",type=Path)
    p.add_argument("nodes",nargs="+",help="label=ip")
    p.add_argument("--shift",type=int,default=0)
    p.add_argument("--offset",type=int,default=0)
    a=p.parse_args()
    import ipaddress
    os.umask(0o077)
    a.output.mkdir(exist_ok=False)
    for kind in PORT:
        PORT[kind]+=a.shift
    for seq,node in enumerate(a.nodes,a.offset):
        label,ip=node.split("=")
        if not label.isdigit() or len(label)>4: raise SystemExit("invalid node tag")
        create_node(a.output,a.engines,label,str(ipaddress.IPv4Address(ip)),seq)
        print(f"prepared {label}: 30 individual profiles for each of six protocols",flush=True)
if __name__=="__main__":
    main()
