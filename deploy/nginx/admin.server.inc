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
    add_header Referrer-Policy same-origin always;
}
