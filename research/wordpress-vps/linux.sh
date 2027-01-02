#!/bin/bash
# Vultr Ubuntu 24.04 cloud-init user data. Stock WordPress only, #5356.
set -euo pipefail
umask 077

mkdir -p /var/lib/pf-stock-wp
if [ -f /var/lib/pf-stock-wp/ready ]; then
  exit 0
fi
exec >>/var/log/pf-stock-wp-bootstrap.log 2>&1
on_exit() {
  rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'failed rc=%s\n' "$rc" >/var/lib/pf-stock-wp/status
  fi
}
trap on_exit EXIT
printf 'started %s\n' "$(date -u +%FT%TZ)" >/var/lib/pf-stock-wp/status

WP_VERSION=7.2
WP_SHA1=9f3496c6e1d8f6a7d7fe14fffaf9d67af2cb8e17
WP_CLI_VERSION=2.12.0
WP_CLI_SHA512=be928f6b8ca1e8dfb9d2f4b75a13aa4aee0896f8a9a0a1c45cd5d2c98605e6172e6d014dda2e27f88c98befc16c040cbb2bd1bfa121510ea5cdf5f6a30fe8832
APP=/opt/pf-stock-wp
mkdir -p "$APP"

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl unzip openssl python3 docker.io docker-compose-v2
systemctl enable --now docker

# WORKLOAD_INSTALL

curl -q -fsSL --retry 3 "https://wordpress.org/wordpress-$WP_VERSION.zip" -o "$APP/wordpress.zip"
curl -q -fsSL --retry 3 "https://wordpress.org/wordpress-$WP_VERSION.zip.sha1" -o "$APP/wordpress.zip.sha1"
[ "$(cat "$APP/wordpress.zip.sha1")" = "$WP_SHA1" ]
printf '%s  %s\n' "$WP_SHA1" "$APP/wordpress.zip" | sha1sum -c -
unzip -q "$APP/wordpress.zip" -d "$APP"
rm "$APP/wordpress.zip" "$APP/wordpress.zip.sha1"

curl -q -fsSL --retry 3 \
  "https://github.com/wp-cli/wp-cli/releases/download/v$WP_CLI_VERSION/wp-cli-$WP_CLI_VERSION.phar" \
  -o "$APP/wp-cli.phar"
printf '%s  %s\n' "$WP_CLI_SHA512" "$APP/wp-cli.phar" | sha512sum -c -

cat >"$APP/Dockerfile" <<'DOCKERFILE'
FROM php:8.3-fpm@sha256:e3bfbde2c74c0c75cf80ef90c1a6d4b7c7f782fd93e8a727435a20e9de2c1883
RUN apt-get update \
    && apt-get install -y --no-install-recommends libpng-dev libjpeg62-turbo-dev libfreetype6-dev libzip-dev \
    && docker-php-ext-configure gd --with-freetype --with-jpeg \
    && docker-php-ext-install -j2 mysqli opcache gd zip \
    && rm -rf /var/lib/apt/lists/*
COPY php-performance.ini /usr/local/etc/php/conf.d/zz-performance.ini
RUN sed -i \
      -e 's/^pm = .*/pm = dynamic/' \
      -e 's/^pm.max_children = .*/pm.max_children = 8/' \
      -e 's/^pm.start_servers = .*/pm.start_servers = 4/' \
      -e 's/^pm.min_spare_servers = .*/pm.min_spare_servers = 2/' \
      -e 's/^pm.max_spare_servers = .*/pm.max_spare_servers = 4/' \
      /usr/local/etc/php-fpm.d/www.conf \
    && printf '\npm.max_requests = 1000\n' >> /usr/local/etc/php-fpm.d/www.conf
DOCKERFILE

cat >"$APP/php-performance.ini" <<'PHP_INI'
memory_limit=256M
opcache.enable=1
opcache.memory_consumption=256
opcache.interned_strings_buffer=16
opcache.max_accelerated_files=20000
opcache.validate_timestamps=0
opcache.save_comments=1
PHP_INI

cat >"$APP/mariadb-performance.cnf" <<'MYSQL'
[mysqld]
innodb_buffer_pool_size=1G
innodb_log_file_size=256M
max_connections=100
skip_name_resolve=ON
MYSQL
chmod 644 "$APP/mariadb-performance.cnf"

cat >"$APP/nginx.conf" <<'NGINX'
server {
    listen 80;
    server_name _;
    root /var/www/html;
    index index.php;
    location / { try_files $uri $uri/ /index.php?$args; }
    location ~ \.php$ {
        try_files $uri =404;
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
        fastcgi_pass php:9000;
    }
    location ~ /\. { deny all; }
}
NGINX

cat >"$APP/nginx-main.conf" <<'NGINX_MAIN'
user nginx;
worker_processes auto;
pid /var/run/nginx.pid;
events { worker_connections 2048; }
http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    sendfile on;
    tcp_nopush on;
    keepalive_timeout 30;
    gzip off;
    include /etc/nginx/conf.d/*.conf;
}
NGINX_MAIN

cat >"$APP/compose.yaml" <<'COMPOSE'
services:
  db:
    image: mariadb:11.4@sha256:2d8656065c956480df99c4ffb304ecf7e351195bff5b46ab8aefaad644dd36dd
    environment:
      MARIADB_DATABASE: wordpress
      MARIADB_USER: wp
      MARIADB_PASSWORD: ${DB_PASSWORD}
      MARIADB_ROOT_PASSWORD: ${DB_ROOT_PASSWORD}
    volumes:
      - db-data:/var/lib/mysql
      - ./mariadb-performance.cnf:/etc/mysql/conf.d/zz-performance.cnf:ro
    healthcheck:
      test: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]
      interval: 5s
      timeout: 3s
      retries: 30
    restart: unless-stopped
  php:
    build: .
    volumes:
      - ./wordpress:/var/www/html
      - ./wp-cli.phar:/srv/wp-cli.phar:ro
    depends_on:
      db:
        condition: service_healthy
    restart: unless-stopped
  web:
    image: nginx:1.28-alpine@sha256:0dcc88822d45581e65ae329f8be769762bf628d3b2bb7d2a077d4aa5c98b30e3
    ports:
      - "127.0.0.1:8080:80"
    volumes:
      - ./wordpress:/var/www/html:ro
      - ./nginx-main.conf:/etc/nginx/nginx.conf:ro
      - ./nginx.conf:/etc/nginx/conf.d/default.conf:ro
    depends_on:
      - php
    restart: unless-stopped
volumes:
  db-data:
COMPOSE

DB_PASSWORD=$(openssl rand -hex 24)
DB_ROOT_PASSWORD=$(openssl rand -hex 24)
ADMIN_PASSWORD=$(openssl rand -hex 24)
printf 'DB_PASSWORD=%s\nDB_ROOT_PASSWORD=%s\n' "$DB_PASSWORD" "$DB_ROOT_PASSWORD" >"$APP/.env"
printf 'ADMIN_USER=admin\nADMIN_PASSWORD=%s\n' "$ADMIN_PASSWORD" >/root/pf-stock-wp-admin.env
chmod 600 "$APP/.env" /root/pf-stock-wp-admin.env
chown -R 33:33 "$APP/wordpress"
find "$APP/wordpress" -type d -exec chmod 755 {} +
find "$APP/wordpress" -type f -exec chmod 644 {} +

cd "$APP"
docker compose config --quiet
docker compose up -d --build --wait
if ! printf '%s\n' "$DB_PASSWORD" | docker compose exec -T php php /srv/wp-cli.phar config create \
  --path=/var/www/html --dbname=wordpress --dbuser=wp --prompt=dbpass \
  --dbhost=db --skip-check --allow-root >/dev/null 2>&1; then
  echo 'WP-CLI config create failed' >&2
  exit 1
fi
chown 33:33 "$APP/wordpress/wp-config.php"
chmod 640 "$APP/wordpress/wp-config.php"
if ! printf '%s\n' "$ADMIN_PASSWORD" | docker compose exec -T php php /srv/wp-cli.phar core install \
  --path=/var/www/html --url=http://localhost:8080 --title='WordPress baseline' \
  --admin_user=admin --prompt=admin_password \
  --admin_email=admin@example.invalid --skip-email --allow-root >/dev/null 2>&1; then
  echo 'WP-CLI core install failed' >&2
  exit 1
fi
docker compose exec -T php php /srv/wp-cli.phar rewrite structure '/%postname%/' \
  --path=/var/www/html --allow-root >/dev/null

curl -q -fsSL --max-time 20 http://127.0.0.1:8080/ -o /var/lib/pf-stock-wp/home.html
grep -q 'WordPress baseline' /var/lib/pf-stock-wp/home.html
curl -q -fsSL --max-time 20 http://127.0.0.1:8080/wp-admin/ -o /dev/null
{
  docker compose exec -T php php -v | head -1
  docker compose exec -T db mariadb --version
  docker compose exec -T php php -i | grep -E '^(memory_limit|opcache.enable|opcache.memory_consumption|opcache.max_accelerated_files) =>'
  MYSQL_PWD="$DB_PASSWORD" docker compose exec -T -e MYSQL_PWD db mariadb -u wp -N \
    -e "SHOW VARIABLES WHERE Variable_name IN ('innodb_buffer_pool_size', 'innodb_log_file_size', 'max_connections')"
  printf '\n== php -m ==\n'
  docker compose exec -T php php -m
} > /var/lib/pf-stock-wp/versions
grep -Eq '^innodb_buffer_pool_size[[:space:]]+1073741824$' /var/lib/pf-stock-wp/versions
grep -Eq '^innodb_log_file_size[[:space:]]+268435456$' /var/lib/pf-stock-wp/versions
grep -Eq '^max_connections[[:space:]]+100$' /var/lib/pf-stock-wp/versions
python3 "$APP/workload.py" --target stock-linux --base-url http://127.0.0.1:8080 \
  --requests 2 --warmup 1 --concurrency 1 > /var/lib/pf-stock-wp/workload-smoke.json
printf 'ready %s\n' "$(date -u +%FT%TZ)" >/var/lib/pf-stock-wp/status
touch /var/lib/pf-stock-wp/ready
