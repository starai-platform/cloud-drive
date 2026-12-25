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

单域名仍保留两份日志：按原始 URL 将管理 / 私有下载写入 admin.access.log，公开制品写入 download.access.log。两个日志源路径保持不同，不要把环境中的两项设成同一个文件。单域名公开代理会剥离 Cookie，原始 PUT 仍需 Bearer。
