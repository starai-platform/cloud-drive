# Include inside one aaPanel HTTPS server for management and public downloads.
# Reuse the SPA, API and internal blob locations exactly once.
include /www/wwwroot/cloud-drive/deploy/nginx/admin.server.inc;
access_log /www/wwwlogs/cloud-drive/download.access.log cloud_drive_json buffer=32k flush=1s if=$cd_log_public;

location ~ ^/(?:general|zhangyuge)/(?:win|mac)/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:exe|zip|dmg|blockmap)$ {
    client_max_body_size 2g;
    client_body_timeout 300s;
    gzip off;
    if ($cd_put_requires_length) { return 411; }
    proxy_request_buffering off;
    include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;
    # Public assets never use a browser session as an upload credential.
    proxy_set_header Cookie "";
    proxy_hide_header Set-Cookie;
    proxy_pass http://127.0.0.1:7310;
}

# Unknown artifact paths must not fall through to the SPA's index.html.
location ~ ^/(?:general|zhangyuge)(?:/|$) {
    add_header Cache-Control "no-store" always;
    return 404;
}
