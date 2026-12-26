# Inside drive.example.com's aaPanel HTTPS server, retaining aaPanel SSL/ACME.
root /www/wwwroot/cloud-drive/apps/web/dist;
index index.html;
client_max_body_size 1m;
access_log /www/wwwlogs/cloud-drive/admin.access.log cloud_drive_json buffer=32k flush=1s if=$cd_log_admin;
error_log /www/wwwlogs/cloud-drive/admin.error.log warn;

include /www/wwwroot/cloud-drive/deploy/nginx/blob-internal.inc;

location = /api/v1/health/ready {
    return 404;
}

# Query download credentials must not enter Nginx's raw-request error logs.
location ^~ /d/ {
    error_log /dev/null;
    gzip off;
    add_header Referrer-Policy no-referrer always;
    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header Cache-Control "private, no-store" always;
    include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;
    proxy_set_header Cookie "";
    proxy_hide_header Set-Cookie;
    proxy_pass http://127.0.0.1:7310;
}

# Includes the legacy file-content URL, which also accepts download tokens.
# Prevent the proxy prefix's automatic /files -> /files/ redirect on list requests.
location = /api/v1/files {
    include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;
    proxy_pass http://127.0.0.1:7310;
}

# Keep browser-cached legacy slash redirects usable without another redirect.
location = /api/v1/files/ {
    rewrite ^ /api/v1/files last;
}

location ^~ /api/v1/files/ {
    error_log /dev/null;
    add_header Referrer-Policy no-referrer always;
    include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;
    proxy_pass http://127.0.0.1:7310;
}

# Prevent Nginx's automatic trailing-slash 301 on POST /uploads.
location = /api/v1/uploads {
    include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;
    proxy_pass http://127.0.0.1:7310;
}

location ^~ /api/v1/uploads/ {
    client_max_body_size 12m;
    client_body_timeout 300s;
    proxy_request_buffering off;
    include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;
    proxy_pass http://127.0.0.1:7310;
}

location ^~ /api/v1/ {
    include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;
    proxy_pass http://127.0.0.1:7310;
}

location / {
    try_files $uri $uri/ /index.html;
    add_header Cache-Control "no-cache";
    add_header X-Content-Type-Options nosniff always;
    add_header X-Frame-Options DENY always;
    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header Referrer-Policy same-origin always;
    # Report-only first: review violations before switching to enforce. The SPA build emits no inline scripts.
    add_header Content-Security-Policy-Report-Only "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; worker-src 'self' blob:; form-action 'self'" always;
}
