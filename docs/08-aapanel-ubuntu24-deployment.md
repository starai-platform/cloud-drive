# 08 aaPanel + Ubuntu 24.04 部署手册

**本文是生产部署流程。当前源码已可本地运行，生产仍须完成独立验收。** 已实现的 npm scripts、CLI、运行说明和验证边界见 [实施状态](12-implementation.md) 及 [开发验收](10-development-and-acceptance.md)。

## 1. 服务器前提

Ubuntu 24.04 LTS，已安装 aaPanel，使用面板管理的 Nginx。建议起步 2 vCPU / 2 GiB RAM，磁盘按文件量、分片峰值、保留期、备份另算；资源建议必须通过实测确认。

aaPanel 官方列有 Ubuntu 24.04 支持，参见 [官方仓库](https://github.com/aapanel/aapanel)。已有面板无需重装，也不要另外 `apt install nginx` 抢占 80/443 或覆盖面板服务。若实际网站引擎是 Apache/OpenLiteSpeed，本文配置不能直接套用，应先为此站确定独立 Nginx 分发入口。

填好以下记录：

| 参数 | 部署时填写 |
| --- | --- |
| VPS 地区 / IPv4 / IPv6 | 待填 |
| 月流量额度、进出计量方式、超额费用 | 待填 |
| 出口带宽、共享/独享、是否限速 | 待填 |
| 管理域名 | `drive.example.com` → 实际值 |
| 下载域名 | `download.example.com` → 实际值 |
| 数据盘挂载点、总量、剩余量 | 待填 |
| Nginx 二进制、主配置、PID 路径和 worker 用户 | 以面板实际安装为准 |
| Node 24 绝对路径 | 以面板运行时管理器为准 |

VPS 地域和公网下载合规要求由实际部署地决定，不能在未确定地域时假设所有域名要求相同。先验证 DNS、证书和目标用户网络，再做生产迁移。

## 2. 软件和进程选择

通过 aaPanel 安装 Node 24 的维护补丁版，确认 CLI 和服务使用同一版本。仅在原生依赖缺少预编译包时安装 Ubuntu 编译工具（build-essential、python3、pkg-config），构建过程不能作为 root 长期运行服务。

推荐 systemd 管理唯一 Node 进程、aaPanel 管 Nginx 和证书。若更习惯面板 Node/PM2，可改用单实例 fork，设置完全一致的运行用户、环境、工作目录和入口；**systemd 与 PM2 二选一**，不能同时拉起两个合并/清理 worker。aaPanel 的 Node 运行时、Mapping、SSL 等入口见 [Node.js Project](https://www.aapanel.com/docs/Function/Node.html)。

## 3. 目录与权限

以下示例在 root 管理 shell 中执行，首次创建前先用 `id` / `getent` 检查同名用户组。不要递归 chmod 777。Nginx worker 通常是 `www`，以下必须改成实际用户。

```bash
groupadd --system cloud-drive-read
adduser --system --group --home /nonexistent --no-create-home cloud-drive
usermod -aG cloud-drive-read www
install -d -o root -g root -m 0755 /www/wwwroot/cloud-drive
install -d -o cloud-drive -g cloud-drive-read -m 2750 /www/cloud-drive-data
install -d -o cloud-drive -g cloud-drive-read -m 2750 /www/cloud-drive-data/blobs
install -d -o cloud-drive -g cloud-drive-read -m 2700 /www/cloud-drive-data/metadata
install -d -o cloud-drive -g cloud-drive-read -m 2700 /www/cloud-drive-data/uploads
install -d -o cloud-drive -g cloud-drive-read -m 2700 /www/cloud-drive-data/staging
install -d -o cloud-drive -g cloud-drive-read -m 2700 /www/cloud-drive-data/quarantine
install -d -o cloud-drive -g cloud-drive-read -m 2700 /www/cloud-drive-data/backups
install -d -o root -g cloud-drive-read -m 0750 /www/wwwlogs/cloud-drive
install -o www -g cloud-drive-read -m 0640 /dev/null /www/wwwlogs/cloud-drive/admin.access.log
install -o www -g cloud-drive-read -m 0640 /dev/null /www/wwwlogs/cloud-drive/download.access.log
install -d -o root -g root -m 0700 /etc/cloud-drive
```

`install ... /dev/null ...access.log` **仅首次初始化**，已有日志时不要执行，以免清空。代码由独立部署账号或 root 更新，应用用户只有读取/执行权；配置和依赖安装在部署阶段完成。

Nginx worker 需只读 blobs，应用可读日志、可写 data；metadata/uploads 不对 www 开放。把共享 `www` 用户加入读取组也意味着该用户运行的其他站点进程可读取 blobs：若 VPS 承载不受信任代码，必须使用单独用户的 Nginx 实例或容器隔离下载服务，再按该入口配置反代，不能把 Web 登录权限当作主机进程隔离。

用 `stat` 检查 uploads/staging/blobs 的设备 ID 相同，用服务实际身份确认能创建临时文件并独占 hard link。应用自行建立的 blob 子目录要沿用 2750，文件 0640，不能给 Nginx 写权。

## 4. 代码、构建和初始化

把独立项目部署到 `/www/wwwroot/cloud-drive`，不要把客户端整个 release/build、私钥或其他站点源码复制进去。正式实现后，根 package.json 应提供：

```bash
cd /www/wwwroot/cloud-drive
npm ci --include=dev
npm run build
npm run db:migrate
npm run user:create -- admin
npm run verify:storage
```

以上脚本已实现，具体命令见 [实施状态](12-implementation.md)。`user:create` 从隐藏交互读取密码，不能把密码放命令参数。迁移和初始化使用与服务相同的生产环境，依赖安装用部署账号，DB 操作用 cloud-drive 用户，避免生成 root 拥有的 DB/WAL 文件。

将 [.env.example](../.env.example) 安全复制为 `/etc/cloud-drive/cloud-drive.env`，设置真实来源、盘路径、月预算并设 `0600 root:root`。由 systemd 读取，不在 Nginx 静态目录放生产 `.env`。URL、路径、并发和上传上限启动时统一校验并对 capabilities 下发。

## 5. systemd

检查 Node 的绝对路径，例如 aaPanel 安装目录下的 Node；模板 `/opt/node24/bin/node` 是占位，必须替换。

```bash
install -m 0644 deploy/systemd/cloud-drive.service.example /etc/systemd/system/cloud-drive.service
systemctl daemon-reload
systemctl enable --now cloud-drive
systemctl status cloud-drive --no-pager
journalctl -u cloud-drive -n 100 --no-pager
curl --fail http://127.0.0.1:7310/api/v1/health/ready
```

启动失败时先看入口文件、Node 路径、配置权限、数据库归属和目录可写性。不要反复重建空 DB。正常 SIGTERM 停止接新上传，持久化任务状态，取消/收尾在途流，关闭 DB；超过 120 秒后 systemd 才强制结束，下次启动靠持久化状态恢复。

## 6. aaPanel 两个 HTTPS 站点

1. 两个域名 DNS 指向 VPS；AAAA 仅在 IPv6 下载路径也通过验证时添加。
2. aaPanel 创建管理域名和下载域名站点，使用 Nginx。站点类型/UI 名称随版本变化，可用普通静态站或 Proxy Project 后编辑配置，参见 [Proxy Project](https://www.aapanel.com/docs/Function/proxy.html)。
3. 申请并启用证书、测试续期。保留面板的 ACME `.well-known` location。只在 HTTP 端口跳 HTTPS，所有实际 PUT/下载直接使用 HTTPS，不能依靠客户端跟随重定向。
4. 在全局 `http {}` 中 include 一次 [http-context.conf](../deploy/nginx/http-context.conf)。若用面板已加载的 http 片段目录，确认不重复 include。
5. 两个现有 HTTPS server 分别 include [admin.server.inc](../deploy/nginx/admin.server.inc) 和 [download.server.inc](../deploy/nginx/download.server.inc)。先移除重复的 location/旧反代/PHP 执行规则，保留原 listen、server_name、SSL。
6. 下载站关闭 gzip、Brotli、图片优化、JS/浏览器挑战、验证码和内容改写。管理域名可保留不妨碍 API 的保护；上传路径不使用会把整个请求先写临时文件的代理缓存。
7. 用面板实际 Nginx 二进制检查与重载。常见命令如下，路径以实际为准：

```bash
/www/server/nginx/sbin/nginx -t
/www/server/nginx/sbin/nginx -s reload
```

如果使用全局 CDN/WAF，首次验收直接回源 VPS。接入 CDN 后要再跑一轮 Range、长度、无跳转及摘要验证，不能用 CDN 首页可访问代替。

反向代理只信本机。模板覆盖客户端输入的 `X-Forwarded-For`，后端仅信 `127.0.0.1`；以后增加外层代理时先定义可信链再配置 real_ip，不能直接信任任意 XFF。

## 7. 网络开放和日志轮换

公网只需下载/管理入口的 80/443，面板和 SSH 按已有管理策略访问。7310 不对公网监听；SQLite 无网络端口。不要为此项目重置整机防火墙。

安装 [logrotate 模板](../deploy/logrotate/cloud-drive.example) 前核对 nginx PID 和 www 用户。执行 `logrotate -d /etc/logrotate.d/cloud-drive` 进行只读演练。支持 rename/create 轮换，不用 copytruncate；采集器需追完旧 inode，避免漏计或重复计数。

## 8. 传输验收

先用本地构造的已知 bytes fixture，通过 Web 或测试令牌建立一个测试制品 key，确保不会被生产清单引用。以下域名和文件名都要替换：

```bash
curl --fail --head https://download.example.com/general/win/ui-1234567890123.zip
curl --fail --range 0-0 --dump-header /tmp/cloud-drive-range.headers --output /tmp/cloud-drive-range.bin https://download.example.com/general/win/ui-1234567890123.zip
wc -c /tmp/cloud-drive-range.bin
curl --fail --output /tmp/cloud-drive-fixture.zip https://download.example.com/general/win/ui-1234567890123.zip
sha256sum /tmp/cloud-drive-fixture.zip
```

HEAD 检查 Content-Length、Content-Type、无意外 Content-Encoding 和 Location；Range 必须 206、正确 Content-Range、长度 1，实际单字节与源文件相同；完整 GET 摘要与源一致。curl 默认不跟随 3xx，人工检查状态，不把 `--fail` 单独当无跳转证明。

还要验证 `/_blob/` 无法外部访问、未授权 PUT 401、已存在 key PUT 412、不存在 key 404 且无长期缓存、私有下载未登录 401。必须通过真正 Nginx 分发，不能只测 Node mock。

## 9. 小流量上线

按 [迁移文档](07-update-integration.md) 执行“镜像、签署、校验、切换、灰度”。在目标地区真实网络测试完整安装器和 UI 包的中位速度、p95 时间、失败率。确认一个更新高峰时带宽和磁盘余量。

完成一次异机/独立目录恢复，记录可接受的 RPO/RTO，再认定具备上线条件。生产证书续期、流量告警、备份通知均需验证到达；不在本轮文档阶段创建真实定时任务。
