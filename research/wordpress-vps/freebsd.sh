#!/bin/sh
# Vultr FreeBSD 14 boot script. Stock WordPress in one jail, #5356.
set -eu
umask 077

STATE=/var/db/pf-stock-wp
mkdir -p "$STATE"
if [ -f "$STATE/ready" ]; then
  exit 0
fi
if [ -f "$STATE/status" ]; then
  printf 'Previous bootstrap stopped before ready. Inspect %s and the log.\n' "$STATE/status" >&2
  exit 1
fi
exec >>/var/log/pf-stock-wp-bootstrap.log 2>&1
on_exit() {
  rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'failed rc=%s\n' "$rc" >"$STATE/status"
  fi
}
trap on_exit EXIT
printf 'started %s\n' "$(date -u +%FT%TZ)" >"$STATE/status"

WP_VERSION=7.2
WP_SHA1=9f3496c6e1d8f6a7d7fe14fffaf9d67af2cb8e17
WP_CLI_VERSION=2.12.0
WP_CLI_SHA512=be928f6b8ca1e8dfb9d2f4b75a13aa4aee0896f8a9a0a1c45cd5d2c98605e6172e6d014dda2e27f88c98befc16c040cbb2bd1bfa121510ea5cdf5f6a30fe8832
JAIL_ROOT=/usr/local/jails/pfstock
DIST=$(mktemp -d /var/tmp/pf-stock-dist.XXXXXX)
trap 'on_exit; rm -rf "$DIST"' EXIT

release=$(freebsd-version -u | sed 's/-p[0-9][0-9]*$//')
case "$release" in
  14.*-RELEASE) ;;
  *) echo "FreeBSD 14 release required, got $release" >&2; exit 2 ;;
esac
base_url="https://download.freebsd.org/releases/amd64/amd64/$release"
fetch -o "$DIST/MANIFEST" "$base_url/MANIFEST"
fetch -o "$DIST/base.txz" "$base_url/base.txz"
want=$(awk -F '\t' '$1 == "base.txz" { print $2 }' "$DIST/MANIFEST")
[ "${#want}" -eq 64 ] || { echo 'bad base.txz manifest digest' >&2; exit 2; }
[ "$(sha256 -q "$DIST/base.txz")" = "$want" ] || { echo 'base.txz digest mismatch' >&2; exit 2; }
mkdir -p "$JAIL_ROOT"
tar -xpf "$DIST/base.txz" -C "$JAIL_ROOT"
cp /etc/resolv.conf "$JAIL_ROOT/etc/resolv.conf"
chmod 644 "$JAIL_ROOT/etc/resolv.conf"
mkdir -p "$JAIL_ROOT/usr/local/www"
chmod 755 "$JAIL_ROOT/usr/local/www"

cat >/etc/jail.conf <<'JAIL_CONFIG'
pfstock {
    path = "/usr/local/jails/pfstock";
    host.hostname = "pfstock.local";
    ip4 = inherit;
    mount.devfs;
    exec.start = "/bin/sh /etc/rc";
    exec.stop = "/bin/sh /etc/rc.shutdown";
}
JAIL_CONFIG
sysrc jail_enable=YES
sysrc jail_list=pfstock
service jail onestart pfstock

ASSUME_ALWAYS_YES=yes pkg -j pfstock install -y nginx php83 php83-mysqli php83-mbstring \
  php83-curl php83-gd php83-zip php83-xml php83-phar php83-opcache \
  php83-ctype php83-dom php83-fileinfo php83-filter php83-iconv \
  php83-posix php83-session php83-simplexml php83-tokenizer \
  php83-xmlreader php83-xmlwriter php83-sodium php83-zlib \
  mariadb114-server mariadb114-client python311 unzip
jexec -U www pfstock /bin/sh -c 'test -r /etc/resolv.conf'
jexec -U www pfstock /usr/bin/getent hosts api.wordpress.org >/dev/null

# WORKLOAD_INSTALL

fetch -o "$DIST/wordpress.zip" "https://wordpress.org/wordpress-$WP_VERSION.zip"
fetch -o "$DIST/wordpress.zip.sha1" "https://wordpress.org/wordpress-$WP_VERSION.zip.sha1"
[ "$(cat "$DIST/wordpress.zip.sha1")" = "$WP_SHA1" ]
[ "$(sha1 -q "$DIST/wordpress.zip")" = "$WP_SHA1" ]
unzip -q "$DIST/wordpress.zip" -d "$JAIL_ROOT/usr/local/www"
chown -R 80:80 "$JAIL_ROOT/usr/local/www/wordpress"

fetch -o "$JAIL_ROOT/root/wp-cli.phar" \
  "https://github.com/wp-cli/wp-cli/releases/download/v$WP_CLI_VERSION/wp-cli-$WP_CLI_VERSION.phar"
[ "$(sha512 -q "$JAIL_ROOT/root/wp-cli.phar")" = "$WP_CLI_SHA512" ] || {
  echo 'WP-CLI digest mismatch' >&2
  exit 2
}

cat >"$JAIL_ROOT/usr/local/etc/nginx/nginx.conf" <<'NGINX'
user www;
worker_processes auto;
events { worker_connections 2048; }
http {
    include mime.types;
    default_type application/octet-stream;
    sendfile on;
    tcp_nopush on;
    keepalive_timeout 30;
    gzip off;
    server {
        listen 127.0.0.1:8080;
        server_name _;
        root /usr/local/www/wordpress;
        index index.php;
        location / { try_files $uri $uri/ /index.php?$args; }
        location ~ \.php$ {
            try_files $uri =404;
            include fastcgi_params;
            fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
            fastcgi_pass 127.0.0.1:9000;
        }
        location ~ /\. { deny all; }
    }
}
NGINX

cat >"$JAIL_ROOT/usr/local/etc/mysql/my.cnf" <<'MYSQL_CONFIG'
[mysqld]
bind-address=127.0.0.1
innodb_buffer_pool_size=1G
innodb_log_file_size=256M
max_connections=100
skip_name_resolve=ON
MYSQL_CONFIG
chmod 644 "$JAIL_ROOT/usr/local/etc/mysql/my.cnf"

if [ ! -f "$JAIL_ROOT/usr/local/etc/php-fpm.conf" ]; then
  cp "$JAIL_ROOT/usr/local/etc/php-fpm.conf.default" "$JAIL_ROOT/usr/local/etc/php-fpm.conf"
fi
if [ ! -f "$JAIL_ROOT/usr/local/etc/php-fpm.d/www.conf" ]; then
  cp "$JAIL_ROOT/usr/local/etc/php-fpm.d/www.conf.default" "$JAIL_ROOT/usr/local/etc/php-fpm.d/www.conf"
fi
sed -i '' \
  -e 's/^listen = .*/listen = 127.0.0.1:9000/' \
  -e 's/^pm = .*/pm = dynamic/' \
  -e 's/^pm.max_children = .*/pm.max_children = 8/' \
  -e 's/^pm.start_servers = .*/pm.start_servers = 4/' \
  -e 's/^pm.min_spare_servers = .*/pm.min_spare_servers = 2/' \
  -e 's/^pm.max_spare_servers = .*/pm.max_spare_servers = 4/' \
  "$JAIL_ROOT/usr/local/etc/php-fpm.d/www.conf"
printf '\npm.max_requests = 1000\n' >>"$JAIL_ROOT/usr/local/etc/php-fpm.d/www.conf"
if [ ! -f "$JAIL_ROOT/usr/local/etc/php.ini" ]; then
  cp "$JAIL_ROOT/usr/local/etc/php.ini-production" "$JAIL_ROOT/usr/local/etc/php.ini"
fi
cat >"$JAIL_ROOT/usr/local/etc/php/zz-performance.ini" <<'PHP_INI'
memory_limit=256M
opcache.enable=1
opcache.memory_consumption=256
opcache.interned_strings_buffer=16
opcache.max_accelerated_files=20000
opcache.validate_timestamps=0
opcache.save_comments=1
PHP_INI
cat >>"$JAIL_ROOT/etc/rc.conf" <<'JAIL_RC'
mysql_enable="YES"
php_fpm_enable="YES"
nginx_enable="YES"
JAIL_RC

DB_PASSWORD=$(openssl rand -hex 24)
ADMIN_PASSWORD=$(openssl rand -hex 24)
printf 'ADMIN_USER=admin\nADMIN_PASSWORD=%s\n' "$ADMIN_PASSWORD" \
  >/root/pf-stock-wp-admin.env
chmod 600 /root/pf-stock-wp-admin.env

jexec pfstock service mysql-server start
jexec pfstock /usr/local/sbin/php-fpm -t
jexec pfstock /usr/local/sbin/nginx -t
jexec pfstock /usr/local/bin/mariadb -u root <<SQL
CREATE DATABASE wordpress CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'wp'@'127.0.0.1' IDENTIFIED BY '$DB_PASSWORD';
CREATE USER 'wp'@'localhost' IDENTIFIED BY '$DB_PASSWORD';
GRANT ALL PRIVILEGES ON wordpress.* TO 'wp'@'127.0.0.1';
GRANT ALL PRIVILEGES ON wordpress.* TO 'wp'@'localhost';
FLUSH PRIVILEGES;
SQL

jexec pfstock service php_fpm start
jexec pfstock service nginx start
if ! printf '%s\n' "$DB_PASSWORD" | jexec pfstock /usr/local/bin/php /root/wp-cli.phar config create \
  --path=/usr/local/www/wordpress --dbname=wordpress --dbuser=wp \
  --prompt=dbpass --dbhost=127.0.0.1 --skip-check --allow-root >/dev/null 2>&1; then
  echo 'WP-CLI config create failed' >&2
  exit 1
fi
chown 80:80 "$JAIL_ROOT/usr/local/www/wordpress/wp-config.php"
chmod 640 "$JAIL_ROOT/usr/local/www/wordpress/wp-config.php"
if ! printf '%s\n' "$ADMIN_PASSWORD" | jexec pfstock /usr/local/bin/php /root/wp-cli.phar core install \
  --path=/usr/local/www/wordpress --url=http://localhost:8080 \
  --title='WordPress baseline' --admin_user=admin \
  --prompt=admin_password --admin_email=admin@example.invalid \
  --skip-email --allow-root >/dev/null 2>&1; then
  echo 'WP-CLI core install failed' >&2
  exit 1
fi
jexec pfstock /usr/local/bin/php /root/wp-cli.phar rewrite structure '/%postname%/' \
  --path=/usr/local/www/wordpress --allow-root >/dev/null

fetch -o "$STATE/home.html" http://127.0.0.1:8080/
grep -q 'WordPress baseline' "$STATE/home.html"
fetch -o /dev/null http://127.0.0.1:8080/wp-admin/
sockstat -4 -l -P tcp -j pfstock >"$STATE/listeners"
grep -Eq '(^|[[:space:]])127\.0\.0\.1:3306([[:space:]]|$)' "$STATE/listeners"
jexec pfstock /usr/local/bin/php -v >"$STATE/php-version.txt"
{
  head -1 "$STATE/php-version.txt"
  jexec pfstock /usr/local/bin/mariadb --version
  jexec pfstock /usr/local/bin/php -i | grep -E '^(memory_limit|opcache.enable|opcache.memory_consumption|opcache.max_accelerated_files) =>'
  jexec pfstock /usr/local/bin/mariadb -u root -N \
    -e "SHOW VARIABLES WHERE Variable_name IN ('innodb_buffer_pool_size', 'innodb_log_file_size', 'max_connections')"
  printf '\n== php -m ==\n'
  jexec pfstock /usr/local/bin/php -m
} >"$STATE/versions"
grep -Eq '^innodb_buffer_pool_size[[:space:]]+1073741824$' "$STATE/versions"
grep -Eq '^innodb_log_file_size[[:space:]]+268435456$' "$STATE/versions"
grep -Eq '^max_connections[[:space:]]+100$' "$STATE/versions"
jexec pfstock /usr/local/bin/python3.11 /usr/local/bin/pf-workload.py \
  --target stock-freebsd --base-url http://127.0.0.1:8080 \
  --requests 2 --warmup 1 --concurrency 1 >"$STATE/workload-smoke.json"
printf 'ready %s\n' "$(date -u +%FT%TZ)" >"$STATE/status"
touch "$STATE/ready"
