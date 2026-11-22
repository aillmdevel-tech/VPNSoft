#!/bin/sh
set -eu
umask 077
stage=$1
domain=route.centv.ru
app_dir=/opt/route-distribution
data_dir=/var/lib/route-distribution
web=/var/www/route-public
unit=/etc/systemd/system/route-distribution.service
site=/etc/nginx/sites-available/$domain
test ! -e "$app_dir" && test ! -e "$data_dir" && test ! -e "$unit"
test -L "/etc/nginx/sites-enabled/$domain"
test -s "/etc/letsencrypt/live/$domain/fullchain.pem"
test "$(find "$stage/private/android" -name '[0-9][0-9].zip' | wc -l)" -eq 30
test "$(find "$stage/private/macos" -name '[0-9][0-9].zip' | wc -l)" -eq 30
if ! id route-dist >/dev/null 2>&1; then useradd -r -M -s /usr/sbin/nologin route-dist; fi
cp -p "$site" "$stage/nginx.before"
install -d -o root -g route-dist -m 0750 "$app_dir"
for module in distribution.py admin.py; do
    install -o root -g route-dist -m 0640 "$stage/$module" "$app_dir/$module"
done
install -d -o route-dist -g route-dist -m 0700 "$data_dir" "$data_dir/android" "$data_dir/macos"
for filename in code.key registry.json; do
    install -o route-dist -g route-dist -m 0600 "$stage/private/$filename" "$data_dir/$filename"
done
for platform in android macos; do
    install -o route-dist -g route-dist -m 0600 "$stage/private/$platform/"*.zip "$data_dir/$platform/"
done
cat > "$unit" <<'UNIT'
[Unit]
Description=Route client profile server
After=network.target
[Service]
Type=simple
User=route-dist
Group=route-dist
ExecStart=/usr/bin/python3 /opt/route-distribution/distribution.py --root /var/lib/route-distribution
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/route-distribution
Restart=on-failure
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 "$unit"
cleanup() {
    rc=$?
    if [ "$rc" -ne 0 ]; then
        cp "$stage/nginx.before" "$site"
        systemctl reload nginx
        systemctl disable --now route-distribution.service || true
        rm -f "$unit" "$web/index.html" "$web/route.apk" "$web/route-macos.zip"
        rm -rf "$app_dir" "$data_dir"
        systemctl daemon-reload
    fi
}
trap cleanup EXIT
systemctl daemon-reload
systemctl enable --now route-distribution.service
sleep 1
systemctl is-active --quiet route-distribution.service
install -m 0644 "$stage/route.apk" "$web/route.apk"
install -m 0644 "$stage/route-macos.zip" "$web/route-macos.zip"
install -m 0644 "$stage/index.html" "$web/index.html"
cat > "$site" <<'NGINX'
server {
    listen 80;
    listen [::]:80;
    server_name route.centv.ru;
    location ^~ /.well-known/acme-challenge/ { root /var/www/route-public; }
    location / { return 308 https://route.centv.ru$request_uri; }
}
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name route.centv.ru;
    ssl_certificate /etc/letsencrypt/live/route.centv.ru/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/route.centv.ru/privkey.pem;
    root /var/www/route-public;
    client_max_body_size 1k;
    add_header X-Content-Type-Options nosniff always;
    location = / { try_files /index.html =404; }
    location = /route.apk {
        types { application/vnd.android.package-archive apk; }
        add_header Content-Disposition 'attachment; filename="route.apk"';
        add_header Cache-Control 'no-cache';
        try_files $uri =404;
    }
    location = /route-macos.zip {
        default_type application/zip;
        add_header Content-Disposition 'attachment; filename="route-macos.zip"';
        add_header Cache-Control 'no-cache';
        try_files $uri =404;
    }
    location = /v1/profiles {
        access_log off;
        proxy_pass http://127.0.0.1:18282;
        proxy_set_header X-Route-Client-IP $remote_addr;
        proxy_no_cache 1;
        proxy_cache_bypass 1;
        proxy_read_timeout 12s;
    }
    location / { return 404; }
}
NGINX
nginx -t
systemctl reload nginx
curl -fSs --noproxy '*' --resolve route.centv.ru:443:132.243.161.102 \
    --retry 4 --retry-all-errors --retry-delay 2 --connect-timeout 4 --max-time 8 \
    -o /dev/null https://route.centv.ru/
printf 'profile distribution active\n'
