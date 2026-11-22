#!/bin/sh
set -eu
umask 022
stage=$1
web=/var/www/route-public
releases=/var/www/route-releases
site=/etc/nginx/sites-available/route.centv.ru
files="route.apk route-macos.zip version.json"
exec 9>/run/lock/route-release.lock
flock -n 9

python3 - "$stage" <<'PY'
import hashlib
import json
import re
import sys
from pathlib import Path
from zipfile import ZipFile
import plistlib

stage = Path(sys.argv[1])
manifest = json.loads((stage/"version.json").read_text())
for platform, filename in (("android","route.apk"), ("macos","route-macos.zip")):
    entry = manifest[platform]
    assert type(entry["build"]) is int and entry["build"] > 0
    assert re.fullmatch(r"[0-9]+(?:\.[0-9]+){1,2}",entry["version"])
    asset = stage/filename
    with asset.open("rb") as data:
        assert hashlib.file_digest(data,"sha256").hexdigest() == entry["sha256"]
    with ZipFile(asset) as package:
        assets = package.namelist()
        for art in ("home.webp","travel.webp","arrival.webp","return.webp","fox.webp","crab.webp"):
            assert any(name.endswith("/journey/"+art) for name in assets), art
        if platform == "macos":
            name = next(name for name in assets if name.endswith("/Contents/Info.plist"))
            info = plistlib.loads(package.read(name))
            assert info["CFBundleVersion"] == str(entry["build"])
            assert info["CFBundleShortVersionString"] == entry["version"]
PY

if [ -f "$web/version.json" ]; then
    python3 - "$stage/version.json" "$web/version.json" <<'PY'
import json, sys
new, current = [json.load(open(path)) for path in sys.argv[1:]]
platforms = ("android", "macos")
assert any(new[p]["build"] > current[p]["build"] for p in platforms), "No newer build"
for p in platforms:
    assert new[p] == current[p] or new[p]["build"] > current[p]["build"], f"Invalid {p} build"
PY
fi

backup=$(mktemp -d /var/backups/route-release.XXXXXXXX)
for file in $files .route-current; do
    if [ -e "$web/$file" ] || [ -L "$web/$file" ]; then cp -a "$web/$file" "$backup/$file"; fi
done
cp -p "$site" "$backup/site"
install -d -m 0755 "$releases"
release=$(mktemp -d "$releases/release.XXXXXXXX")
chmod 0755 "$release"
for file in $files; do install -m 0644 "$stage/$file" "$release/$file"; done

temp="$web/.route-next-$$"
config_changed=0
atomic_link() {
    ln -s "$1" "$temp"
    mv -Tf "$temp" "$web/$2"
}
rollback() {
    rc=$?
    rm -f "$temp"
    if [ "$rc" -ne 0 ]; then
        for file in .route-current $files; do
            if [ -e "$backup/$file" ] || [ -L "$backup/$file" ]; then
                cp -a "$backup/$file" "$temp"
                mv -Tf "$temp" "$web/$file"
            else
                rm -f "$web/$file"
            fi
        done
        if [ "$config_changed" = 1 ]; then
            cp -p "$backup/site" "$site"
            nginx -t && systemctl reload nginx || true
        fi
        printf 'release rollback attempted; backup %s\n' "$backup" >&2
    fi
}
trap rollback EXIT
if ! grep -qF 'location = /version.json' "$site"; then
    python3 - "$site" "$backup/new-site" <<'PY'
from pathlib import Path
import sys
source, target = map(Path, sys.argv[1:])
config = source.read_text()
marker = "    location = /v1/profiles {"
assert config.count(marker) == 1
new = """    location = /version.json {
        default_type application/json;
        add_header Cache-Control 'no-store' always;
        add_header X-Content-Type-Options nosniff always;
        access_log off;
        try_files $uri =404;
    }
"""
target.write_text(config.replace(marker,new+marker,1))
PY
    config_changed=1
    install -m 0644 "$backup/new-site" "$site"
    nginx -t
fi
atomic_link "$release" .route-current
for file in $files; do
    if [ "$(readlink "$web/$file" || true)" != ".route-current/$file" ]; then
        atomic_link ".route-current/$file" "$file"
    fi
done
if [ "$config_changed" = 1 ]; then systemctl reload nginx; fi

for attempt in 1 2 3 4 5 6; do
    if curl --noproxy '*' -fsS --max-time 5 --resolve route.centv.ru:443:127.0.0.1         https://route.centv.ru/version.json -o "$backup/fetched-version" 2>/dev/null         && cmp -s "$stage/version.json" "$backup/fetched-version"; then break; fi
    sleep 1
done
cmp -s "$stage/version.json" "$backup/fetched-version"
for file in route.apk route-macos.zip; do
    size=$(stat -c %s "$stage/$file")
    actual=$(curl --noproxy '*' -fsSI --max-time 5 --resolve route.centv.ru:443:127.0.0.1         "https://route.centv.ru/$file" | awk 'tolower($1)=="content-length:" {gsub(/\r/,"",$2);print $2}')
    [ "$size" = "$actual" ]
done
admin=$(curl --noproxy '*' -s -o /dev/null -w '%{http_code}' --max-time 5 --resolve route.centv.ru:443:127.0.0.1 https://route.centv.ru/admin/)
[ "$admin" = 401 ]
systemctl is-active --quiet route-distribution.service
printf 'published Route release; backup %s\n' "$backup"
