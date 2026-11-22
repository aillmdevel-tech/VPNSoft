#!/bin/sh
set -eu
umask 077
stage=$1
app=/opt/route-distribution
data=/var/lib/route-distribution
site=/etc/nginx/sites-available/route.centv.ru
nginx_conf=/etc/nginx/conf.d/route-admin.conf
rotation=/etc/logrotate.d/route-admin
web=/var/www/route-public/index.html
download_dir=/var/log/nginx/route
backup=$(mktemp -d /var/backups/route-admin.XXXXXXXX)
keep="distribution.py admin.py"
systemctl is-active --quiet route-distribution.service
systemctl is-active --quiet nginx
test ! -e "$nginx_conf" && test ! -e "$rotation" && test ! -e "$data/admin.sha256"
test ! -e "$app/admin.py"
test -f "$web"
cp -p "$app/distribution.py" "$site" "$web" "$backup/"
rollback() {
    rc=$?
    if [ "$rc" -ne 0 ]; then
        cp -p "$backup/distribution.py" "$app/distribution.py"
        cp -p "$backup/route.centv.ru" "$site"
        cp -p "$backup/index.html" "$web"
        rm -f "$nginx_conf" "$rotation" "$data/admin.sha256" "$app/admin.py"
        systemctl restart route-distribution.service || true
        nginx -t && systemctl reload nginx || true
        printf 'rollback attempted; backup %s\n' "$backup" >&2
    fi
}
trap rollback EXIT
python3 - "$site" "$backup/new-site" "$web" "$backup/new-index" <<'PY'
from pathlib import Path
import sys
site, patched, web, new_web = map(Path,sys.argv[1:])
config = site.read_text()
for asset in ("route.apk", "route-macos.zip"):
    marker = f"    location = /{asset} {{\n"
    if config.count(marker) != 1:
        raise SystemExit("Download location differs from expected configuration")
    config = config.replace(marker, marker
        + "        access_log /var/log/nginx/route/downloads.log route_download if=$route_download_record;\n"
        + "        add_header Set-Cookie $route_download_cookie;\n")
marker = "    location = /v1/profiles {"
if config.count(marker) != 1:
    raise SystemExit("Distribution location differs from expected configuration")
config = config.replace(marker, """    location = /admin { return 302 /admin/; }
    location = /admin/ {
        access_log off;
        limit_req zone=route_admin burst=8 nodelay;
        limit_req_status 429;
        proxy_pass http://127.0.0.1:18282;
        proxy_no_cache 1;
        proxy_cache_bypass 1;
        proxy_read_timeout 12s;
    }
    """ + marker.lstrip())
patched.write_text(config)
page = web.read_text()
if "</main>" not in page:
    raise SystemExit("Landing page differs from expected layout")
notice = ("<p><small>Для учёта загрузок сайт использует cookie браузера. При получении профилей "
          "новая версия приложения передаёт случайный ID установки, версию и модель устройства.</small></p>")
new_web.write_text(page if "Для учёта загрузок сайт использует cookie браузера." in page
                   else page.replace("</main>",notice+"</main>",1))
PY
python3 -m py_compile "$stage/distribution.py" "$stage/admin.py"
install -d -o root -g route-dist -m 0750 "$download_dir"
if [ ! -e "$download_dir/downloads.log" ]; then
    install -o www-data -g route-dist -m 0640 /dev/null "$download_dir/downloads.log"
fi
runuser -u route-dist -- test -r "$download_dir/downloads.log"
install -o root -g root -m 0644 "$stage/admin-nginx.conf" "$nginx_conf"
install -o root -g root -m 0644 "$stage/admin-logrotate" "$rotation"
install -o root -g root -m 0644 "$backup/new-site" "$site"
nginx -t
for filename in $keep; do
    install -o root -g route-dist -m 0640 "$stage/$filename" "$app/$filename"
done
install -o route-dist -g route-dist -m 0600 "$stage/admin.sha256" "$data/admin.sha256"
systemctl restart route-distribution.service
for attempt in 1 2 3 4; do
    status=$(curl --noproxy "*" -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:18282/admin/ || true)
    [ "$status" = 401 ] && break
    sleep 1
done
if [ "$status" != 401 ]; then
    printf 'unexpected dashboard status from backend: %s\n' "$status" >&2
    exit 1
fi
systemctl reload nginx
for attempt in 1 2 3 4 5 6; do
    status=$(curl --noproxy "*" -s -o /dev/null -w '%{http_code}' --max-time 3 --resolve route.centv.ru:443:127.0.0.1 https://route.centv.ru/admin/ || true)
    [ "$status" = 401 ] && break
    sleep 1
done
if [ "$status" != 401 ]; then
    printf 'unexpected dashboard status from nginx: %s\n' "$status" >&2
    exit 1
fi
install -o root -g root -m 0644 "$backup/new-index" "$web"
printf 'dashboard installed; backup %s\n' "$backup"
