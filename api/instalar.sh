#!/bin/bash
# instalar.sh: prepara srv01 para poster.hanner.dev y su servicio de guardado.
# Se corre desde el PC (se puede repetir: no toca los datos guardados):
#   scp api/servidor.mjs ubuntu@158.247.123.201:/tmp/poster-servidor.mjs
#   ssh ubuntu@158.247.123.201 'sudo bash -s' < api/instalar.sh
#
# Deja:
#   /home/srvp/poster/web      la página; la copia el despliegue (deploy.yml)
#   /home/srvp/poster/api      servidor.mjs; también lo copia el despliegue
#   /home/srvp/poster-datos    imágenes y registro, fuera del alcance de la llave de despliegue
#   contenedor poster-api      Node 24 en 127.0.0.1:4040, como srvp y sin privilegios
#   poster-api-recarga.path    reinicia el contenedor cuando el despliegue cambia servidor.mjs
#   nginx                      /api/ al contenedor, con límite de pedidos por IP
set -euo pipefail

RAIZ=/home/srvp/poster
DATOS=/home/srvp/poster-datos
SITIO=/etc/nginx/sites-available/poster

install -d -o srvp -g srvp -m 755 "$RAIZ/web" "$RAIZ/api"
install -d -o srvp -g srvp -m 700 "$DATOS"
# La página vivía en la raíz: la primera vez se pasa a web/ para no dejar el sitio vacío.
for f in index.html motor.js historial.js pdf-lib.min.js; do
  if [ -f "$RAIZ/$f" ] && [ ! -f "$RAIZ/web/$f" ]; then cp -p "$RAIZ/$f" "$RAIZ/web/$f"; fi
done
if [ -f /tmp/poster-servidor.mjs ]; then
  install -o srvp -g srvp -m 644 /tmp/poster-servidor.mjs "$RAIZ/api/servidor.mjs"
  rm -f /tmp/poster-servidor.mjs
fi
test -f "$RAIZ/api/servidor.mjs" || { echo "Falta $RAIZ/api/servidor.mjs" >&2; exit 1; }

# ---------- Contenedor ----------
docker pull -q node:24-alpine >/dev/null
if ! docker container inspect poster-api >/dev/null 2>&1; then
  # El código entra de solo lectura; solo /datos se puede escribir.
  docker run -d --name poster-api --restart unless-stopped \
    --user "$(id -u srvp):$(id -g srvp)" --read-only --cap-drop ALL --security-opt no-new-privileges \
    --memory 256m --pids-limit 64 --log-opt max-size=10m --log-opt max-file=3 \
    -p 127.0.0.1:4040:4040 \
    -v "$RAIZ/api:/app:ro" -v "$DATOS:/datos" \
    node:24-alpine node --disable-warning=ExperimentalWarning /app/servidor.mjs >/dev/null
fi

# ---------- Reinicio al desplegar ----------
cat > /etc/systemd/system/poster-api-recarga.service <<'EOF'
[Unit]
Description=Reinicia poster-api con el servidor.mjs nuevo

[Service]
Type=oneshot
ExecStart=/usr/bin/docker restart poster-api
EOF
cat > /etc/systemd/system/poster-api-recarga.path <<'EOF'
[Unit]
Description=Vigila /home/srvp/poster/api/servidor.mjs, que cambia el despliegue

[Path]
PathChanged=/home/srvp/poster/api/servidor.mjs

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now poster-api-recarga.path >/dev/null

# ---------- nginx ----------
cat > /etc/nginx/conf.d/poster-limits.conf <<'EOF'
# Pedidos a la API de poster.hanner.dev, por IP. La galería llega en un solo pedido: 20 por segundo sobra.
limit_req_zone $binary_remote_addr zone=poster_api:10m rate=20r/s;
EOF
cp -p "$SITIO" "$SITIO.antes"
cat > "$SITIO" <<'EOF'
# /etc/nginx/sites-available/poster  (enlazado en sites-enabled)
# Póster en hojas. La página está en /home/srvp/poster/web (la copia el despliegue de github.com/HannerB/POSTER);
# /api/ va al contenedor poster-api, que guarda en /home/srvp/poster-datos. Lo escribe api/instalar.sh.
server {
    server_name poster.hanner.dev;
    root /home/srvp/poster/web;
    index index.html;
    location / { try_files $uri $uri/ =404; }

    location /api/ {
        limit_req zone=poster_api burst=60 nodelay;
        limit_req_status 429;
        client_max_body_size 45m;       # servidor.mjs acepta hasta 40 MB por imagen
        proxy_pass http://127.0.0.1:4040;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }

    location ~ /\.(?!well-known).* { deny all; }

    listen [::]:443 ssl; # managed by Certbot
    listen 443 ssl; # managed by Certbot
    ssl_certificate /etc/letsencrypt/live/poster.hanner.dev/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/poster.hanner.dev/privkey.pem; # managed by Certbot
    include /etc/letsencrypt/options-ssl-nginx.conf; # managed by Certbot
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem; # managed by Certbot
}

server {
    if ($host = poster.hanner.dev) {
        return 301 https://$host$request_uri;
    } # managed by Certbot

    listen 80;
    listen [::]:80;
    server_name poster.hanner.dev;
    return 404; # managed by Certbot
}
EOF
if nginx -t 2>/dev/null; then
  systemctl reload nginx
else
  echo "nginx -t falló: dejo la configuración anterior" >&2
  mv "$SITIO.antes" "$SITIO"
  rm -f /etc/nginx/conf.d/poster-limits.conf
  nginx -t && systemctl reload nginx
  exit 1
fi

sleep 2
curl -sf http://127.0.0.1:4040/api/salud && echo
echo "poster-api listo"
