# Include inside each HTTPS server. Only a trusted X-Accel URI may access blobs.
location ^~ /_blob/ {
    error_log /dev/null;
    internal;
    alias /www/cloud-drive-data/blobs/;
    disable_symlinks on;
    autoindex off;
    sendfile on;
    tcp_nopush on;
    max_ranges 1;
    gzip off;
    types { }
    default_type application/octet-stream;
    add_header X-Content-Type-Options nosniff always;
    add_header X-Request-ID $request_id always;
    add_header Referrer-Policy no-referrer always;
    limit_except GET { deny all; }
    error_page 403 404 = @cloud_drive_storage_error;
}

location @cloud_drive_storage_error {
    error_log /dev/null;
    # A direct request to an internal location stays 404; missing authorized bytes are 503.
    if ($cd_request_path ~ "^/_blob/") { return 404; }
    add_header Cache-Control "no-store" always;
    add_header X-Content-Type-Options nosniff always;
    return 503;
}
