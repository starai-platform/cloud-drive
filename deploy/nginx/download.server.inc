# Inside download.example.com's aaPanel HTTPS server, retaining SSL/ACME.
client_max_body_size 2g;
client_body_timeout 300s;
gzip off;
access_log /www/wwwlogs/cloud-drive/download.access.log cloud_drive_json buffer=32k flush=1s;
error_log /www/wwwlogs/cloud-drive/download.error.log warn;

include /www/wwwroot/cloud-drive/deploy/nginx/blob-internal.inc;

# Application must also reject noncanonical raw keys, query strings and methods.
location ~ ^/(?:general|zhangyuge)/(?:win|mac)/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:exe|zip|dmg|blockmap)$ {
    if ($cd_put_requires_length) { return 411; }
    proxy_request_buffering off;
    include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;
    proxy_pass http://127.0.0.1:7310;
}

location / {
    add_header Cache-Control "no-store" always;
    return 404;
}
