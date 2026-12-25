# Nginx 模板使用说明

模板配合已实现的应用使用，生产仍需真实域名证书和目标服务器验收。完整操作分别见 [单域名部署](../../docs/16-aapanel-single-domain.md) 和 [双域名部署](../../docs/08-aapanel-ubuntu24-deployment.md)。

| 文件 | 放置上下文 |
| --- | --- |
| [http-context.conf](http-context.conf) | 现有 nginx.conf 的 `http {}` 中 include 一次 |
| [same-origin.server.inc](same-origin.server.inc) | 单域名：唯一 HTTPS server 内，管理和下载合并 |
| [proxy-common.inc](proxy-common.inc) | 由站点的代理 location include |
| [blob-internal.inc](blob-internal.inc) | 由所选 server 片段引入，无需手动重复加载 |
| [admin.server.inc](admin.server.inc) | 管理域名现有 HTTPS server 内 |
| [download.server.inc](download.server.inc) | 下载域名现有 HTTPS server 内 |

所有 `server.inc` 都是片段，**不是完整 server 块**。单域名只 include `same-origin.server.inc`；双域名分别 include `admin.server.inc` 和 `download.server.inc`。单域名片段内部已包含管理和 blob 配置，不能同时重复加载这些片段。保留 aaPanel 原有 listen、server_name、SSL 和 ACME 配置，移除冲突的 `location /`、旧反向代理和 PHP 解析。不要直接覆盖整个 aaPanel 主配置。

还需清理同一 server 中重复的 root、index、access_log、error_log、client_max_body_size，以及会抢先匹配制品请求的通用静态扩展正则。管理站以 `apps/web/dist` 为静态根，下载站不能把数据目录设为 root。两个 server 片段已包含 blob 内部片段，不需要再次 include `blob-internal.inc`。`http-context.conf` 要在站点通配 include 之前加载。

路径按 `/www/wwwroot/cloud-drive` 写死为部署约定；若换目录，统一替换并执行 aaPanel 使用的 Nginx 二进制 `-t`。未开启 Brotli 时不写 `brotli off`，避免 unknown directive；若全局启用了 Brotli，要在对应下载位置明确关闭并实测 Content-Encoding。

Nginx 必须能只读数据盘 blobs 和读取代码静态目录；应用必须能读取下载日志。日志文件权限和轮换见部署文档。`http-context.conf` 要先加载，否则站点引用日志格式会报错。

单域名仍保留两份日志：管理及旧 `/api/v1/files/:id/content` 写入 admin.access.log，`/d/` 空间下载（含私有令牌下载）与公开制品写入 download.access.log。两个日志源路径保持不同，不要把环境中的两项设成同一个文件。单域名公开代理会剥离 Cookie，原始 PUT 仍需 Bearer。

## 空间下载、限速和日志

`/d/空间URL名称/目录/文件名` 由 API 授权后通过内部 blob 分发，不能回退到 SPA。公开空间无需登录；私有空间使用下载令牌。空间下载均为 `private, no-store`，CDN 不得强制缓存 `/d/` 或旧 content 接口。策略变更作用于后续请求，不能收回已下载字节或中止已授权连接。

`X-Accel-Limit-Rate` 由 Nginx 执行，单位为每连接字节/秒，0 不限。不要用 `proxy_ignore_headers` 禁用该头。并行连接总速度可能高于此值，下载位置需关闭额外压缩与缓存。

access 日志只保留无 query 的原始路径。`/d/`、旧 `/api/v1/files/`、内部 blob 和缺失存储错误位置使用 `error_log /dev/null`，避免上游错误记录含令牌的原始请求行；这些位置通过脱敏 access、请求 ID 和应用结构化错误排障。Windows 生成配置时替换为 `nul`。主配置、CDN/WAF、浏览器历史等外部日志仍须单独检查，不要记录完整凭据 URL。下载设置 `Referrer-Policy: no-referrer`。

## 可信访客 IP

模板需要 `--with-http_realip_module`，使用实际 Nginx 二进制 `-V` 和 `-t` 检查。`$realip_remote_addr` 保留原始 TCP 对端，避免其他全局 real_ip 配置将未验证的头当成访客 IP。应用 `TRUST_PROXY=127.0.0.1`，只监听本机。Nginx 覆盖 X-Forwarded-For、X-Real-IP 和内部 IP 状态头。

直连按 TCP 来源判断。Cloudflare 网段或 CF 标记请求默认 `unverified-proxy`：空黑名单正常下载，非空黑名单返回 `503 CLIENT_IP_UNVERIFIED`。共享网段及全局共享 AOP 证书不能证明请求来自本账号站点，不能单凭 CF-Connecting-IP 放行。[Cloudflare 官方要求](https://developers.cloudflare.com/fundamentals/reference/http-headers/#trust-visitor-ip-headers)、[Nginx realip 模块](https://nginx.org/en/docs/http/ngx_http_realip_module.html)。网段变更时同步 [Cloudflare IP 列表](https://www.cloudflare.com/ips/) 到 `http-context.conf`。

需要代理后黑名单时，先配置本域名专属客户端 CA/证书及 zone/hostname 级 Authenticated Origin Pulls，再强制校验。以下仅为完成该配置后的 HTTPS server 补充示例，不能直接将占位证书路径上线：

```nginx
ssl_client_certificate /etc/cloud-drive/origin-client-ca.pem;
ssl_verify_client on;
real_ip_header CF-Connecting-IP;
real_ip_recursive on;
set_real_ip_from 173.245.48.0/20;
# 必须在这里补齐 http-context.conf 的全部 Cloudflare IPv4/IPv6 网段。
set $cd_authenticated_origin_enabled 1;
```

只有显式开启且 TLS 验证为 `SUCCESS` 才采用还原 IP。专属 CA/证书的正确部署是前提，开关本身不会认证 CF 头。上线须从允许/封禁的真实网络和直连源站分别验证。其他 CDN/反代也须建立可信来源链，不能直接信任用户可控头。
