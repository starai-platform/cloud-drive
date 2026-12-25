proxy_http_version 1.1;
proxy_set_header Connection "";
proxy_set_header Host $host;
proxy_set_header X-Real-IP $cd_client_ip;
# Replace client-supplied forwarding headers at this single trusted edge.
proxy_set_header X-Forwarded-For $cd_client_ip;
proxy_set_header X-Cloud-Drive-Client-IP-Status $cd_client_ip_status;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Request-ID $request_id;
proxy_hide_header X-Cloud-Drive-Traffic-Class;
proxy_connect_timeout 5s;
proxy_read_timeout 900s;
proxy_send_timeout 900s;
proxy_next_upstream off;
proxy_cache off;
