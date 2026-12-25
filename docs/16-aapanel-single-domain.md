# Ubuntu 24.04 + aaPanel 部署：单域名版

本篇使用一个 HTTPS 站点 `drive.example.com`，同时提供管理界面、API 和公开下载。全篇可独立执行；需要隔离下载主机时改用 [双域名部署文档](08-aapanel-ubuntu24-deployment.md)。

适用于已经安装 aaPanel、Git、Nginx、MariaDB、Redis 和 PHP 的服务器。采用 **aaPanel 管理 Nginx / HTTPS，systemd 管理一个 Node API 进程**。

本项目需要 **Node.js 24、npm ≥ 11.16.0、本地 SQLite**。MariaDB、Redis 和 PHP 不参与本项目，无需创建 MySQL 数据库或导入 SQL，保留供其他站点使用即可。不要再通过 apt 安装另一套 Nginx。

以下命令在服务器的 **root Bash / SSH 终端**中逐段执行，不是在本地 Windows PowerShell 执行。任一步失败先处理再继续。首次部署只执行一次，已有实例按更新章节操作。本文是操作说明，尚未连接你的服务器执行部署。

## 1. 填好域名和路径

| 项目 | 本文示例 | 处理方式 |
| --- | --- | --- |
| Git 仓库 | `https://github.com/starai-platform/cloud-drive.git` | 使用现有仓库 |
| 管理与下载域名 | `drive.example.com` | 替换为你的同一个真实域名 |
| 代码目录 | `/www/wwwroot/cloud-drive` | 建议沿用，模板按此路径编写 |
| 数据目录 | `/www/cloud-drive-data` | 建议沿用，不能作为网站根目录 |
| API | `127.0.0.1:7310` | 只在服务器本机监听 |
| Node 路径 | 安装后检测 | systemd 使用绝对路径 |
| Nginx worker | 通常为 `www` | 根据进程列表核对 |

这个域名解析到 VPS。只有 IPv6 也能正常访问时才设置 AAAA。公网需要 80/443，SSH 和面板端口沿用现有管理策略；**无需开放 7310、5173 或额外数据库端口**。

管理和下载的 Origin 填完全相同的 HTTPS 根地址，例如两项都填 `https://drive.example.com`。只需一份证书；生产仍要求 HTTPS 和 Secure Cookie。

磁盘需容纳文件、分片、合并临时文件、回收站及本机备份。默认至少保留 `max(10 GiB, 磁盘总量的 10%)` 空闲，否则新上传返回 507。内存需同时考虑依赖安装、构建和现有 MariaDB 等服务的占用。

## 2. 安装 Node 24，核对 Nginx

在 aaPanel **Website → Node.js Project → Node version manager / Manage versions** 安装 Node **24.x**，并把命令行版本切到 24。入口名称随面板版本变化，参见 [aaPanel Node 官方说明](https://www.aapanel.com/docs/Function/Node.html)。此处只安装运行时，不再创建 PM2 / Node 项目进程。

重新打开 SSH 终端检查：

```bash
node -v
npm -v
command -v node
command -v npm
```

Node 必须为 `v24.x`。若 npm 低于 11.16.0，在切到正确 Node 后执行 `npm install --global npm@11.16.0`，再检查版本。

下文还使用 curl、sudo、python3 和 logrotate。若系统缺少这些基础命令，可先补装；不会安装另一套 Web 服务或数据库：

```bash
apt-get update
apt-get install --no-install-recommends ca-certificates curl sudo python3 logrotate
```

在同一个 root Bash 中保存变量：

```bash
APP_DIR=/www/wwwroot/cloud-drive
DATA_DIR=/www/cloud-drive-data
NODE_BIN="$(readlink -f "$(command -v node)")"
NODE_DIR="$(dirname "$NODE_BIN")"
NGINX_BIN=/www/server/nginx/sbin/nginx
export PATH="$NODE_DIR:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

"$NODE_BIN" -e 'if (process.versions.node.split(".")[0] !== "24") process.exit(1)'
"$NGINX_BIN" -v
"$NGINX_BIN" -t
ps -eo user,group,args | grep '[n]ginx: worker'
df -h /www
ss -lntp | grep ':7310' || true
```

Node 检查失败、Nginx 路径不同或 7310 已被其他程序使用时先修正，不要结束其他站点的进程。Node 应装在 `/www` 或 `/opt` 等服务可访问位置；不要使用 `/root/.nvm` 中的运行时，服务模板的 `ProtectHome=true` 会阻止访问。

以下默认 worker 是 www，若实际不同，修改变量：

```bash
NGINX_USER=www
id "$NGINX_USER"
```

后续沿用这些变量；SSH 断开后重新执行变量定义。

## 3. 创建账号，拉取源码并构建

使用 `cloud-deploy` 安装依赖 / 更新源码，`cloud-drive` 运行服务。运行账号不需要修改源码。

```bash
getent group cloud-drive-read >/dev/null || groupadd --system cloud-drive-read
id cloud-drive >/dev/null 2>&1 || adduser --system --group --home /nonexistent --no-create-home cloud-drive
id cloud-deploy >/dev/null 2>&1 || adduser --disabled-password --gecos '' cloud-deploy
usermod -aG cloud-drive-read "$NGINX_USER"

install -d -o cloud-deploy -g cloud-deploy -m 0755 "$APP_DIR"
sudo -u cloud-deploy -H git clone --branch main https://github.com/starai-platform/cloud-drive.git "$APP_DIR"
```

代码目录必须为空，已有文件时停止核对，不要删除目录后重试。私有仓库需为服务器上的 cloud-deploy 配置仓库读取凭据或只读 Deploy key；Windows 保存的 GitHub 登录不会同步到服务器。不要把令牌写进 clone URL。

安装、构建与检查：

```bash
sudo -u cloud-deploy -H env PATH="$PATH" npm_config_cache=/home/cloud-deploy/.npm bash <<'BASH'
set -e
umask 0022
cd /www/wwwroot/cloud-drive
npm ci --include=dev
npm run build
npm run typecheck
npm run lint
npm test
python3 scripts/verify-docs.py
npm run check:repo
BASH
```

不要先使用 `npm ci --omit=dev`，构建需要 devDependencies。保留锁文件和 allowScripts 策略，不用 `--ignore-scripts` 跳过全部安装脚本，不上传 Windows 的 node_modules。

使用部署账号自己的 npm 缓存，避免 aaPanel 全局缓存归 root 所有时出现 EACCES；不要递归修改其他项目共用的全局缓存权限。

如需运行真实 HTTP 集成测试，部分 aaPanel Nginx 含 Lua 模块，需要让隔离测试配置加载面板原有的 Lua 库。先核对主配置中的 `lua_package_path`，再按实际路径执行：

```bash
sudo -u cloud-deploy -H env PATH="$PATH" \
    npm_config_cache=/home/cloud-deploy/.npm \
    NGINX_BIN="$NGINX_BIN" \
    NGINX_TEST_HTTP_CONFIG='lua_package_path "/www/server/nginx/lib/lua/?.lua;;";' \
    bash -c 'cd /www/wwwroot/cloud-drive && npm run test:http'
```

`NGINX_TEST_HTTP_CONFIG` 仅用于测试临时配置，不会修改生产 Nginx；普通 Nginx 可省略此项。

仅在依赖明确提示需要本机编译工具时，再安装 `build-essential python3 pkg-config` 并排查具体依赖；不要改锁文件或放开全部安装脚本。构建后应存在：

- `apps/api/dist/main.js`
- `apps/api/dist/cli.js`
- `apps/web/dist/index.html`

## 4. 数据目录与日志权限

```bash
install -d -o cloud-drive -g cloud-drive-read -m 2750 "$DATA_DIR"
install -d -o cloud-drive -g cloud-drive-read -m 2750 "$DATA_DIR/blobs"
for name in metadata uploads staging quarantine backups; do
    install -d -o cloud-drive -g cloud-drive-read -m 2700 "$DATA_DIR/$name"
done

install -d -o root -g cloud-drive-read -m 0750 /www/wwwlogs/cloud-drive
for name in admin.access.log download.access.log; do
    if [ ! -e "/www/wwwlogs/cloud-drive/$name" ]; then
        install -o "$NGINX_USER" -g cloud-drive-read -m 0640 /dev/null "/www/wwwlogs/cloud-drive/$name"
    fi
done
install -d -o root -g root -m 0700 /etc/cloud-drive

stat -c '%d %U:%G %a %n' "$DATA_DIR"/{blobs,uploads,staging,metadata}
sudo -u "$NGINX_USER" test -x "$DATA_DIR/blobs"
sudo -u "$NGINX_USER" test ! -r "$DATA_DIR/metadata"
```

blobs / uploads / staging 设备号应相同，应用依赖同盘硬链接和 fsync。Nginx 只读 blobs，不能读 metadata / uploads。setgid 目录使后续 blob 文件及子目录继承读取组，不要使用 chmod 777。

共享 www 用户运行的其他 PHP 站点也可能通过读取组访问 blobs。若同机运行不受信任的站点，应为下载入口使用独立进程 / 容器用户隔离，不能只靠云盘登录实现主机内隔离。

## 5. 写生产配置

仅首次复制，已有配置不覆盖：

```bash
if [ ! -e /etc/cloud-drive/cloud-drive.env ]; then
    install -o root -g root -m 0600 "$APP_DIR/.env.example" /etc/cloud-drive/cloud-drive.env
fi
nano /etc/cloud-drive/cloud-drive.env
```

没有 nano 可用 vi 或面板文件编辑器。修改下列字段，其他字段先保留示例值：

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=7310
ADMIN_ORIGIN=https://drive.example.com
DOWNLOAD_ORIGIN=https://drive.example.com
TRUST_PROXY=127.0.0.1
COOKIE_SECURE=true
APP_DATA_ROOT=/www/cloud-drive-data
SQLITE_PATH=/www/cloud-drive-data/metadata/cloud-drive.db
LOG_SOURCE_DOWNLOAD=/www/wwwlogs/cloud-drive/download.access.log
LOG_SOURCE_ADMIN=/www/wwwlogs/cloud-drive/admin.access.log
BACKUP_LOCAL_DIR=/www/cloud-drive-data/backups
```

两项替换为同一个真实域名，不加末尾 `/` 或路径。月预算 `MONTHLY_TRANSFER_BUDGET_BYTES=0` 表示未知，并非无限流量。变更数据目录时，同步修改 Nginx blob alias、systemd 的 ReadWritePaths 及相关命令。

配置保存在网站外，由 systemd 读取后传给服务，无需让应用账号直接读取这个 root:root 0600 文件。**不要直接在 root 终端运行未加载生产配置的 npm run db:migrate，否则可能生成开发目录 data/。**

## 6. 迁移数据库并创建管理员

在当前 root Bash 定义 CLI 函数。它以实际服务用户运行，加载同一生产配置，并为隐藏密码输入分配终端：

```bash
cloud_drive_cli() {
    systemd-run --quiet --wait --collect --pty \
        --property=User=cloud-drive \
        --property=Group=cloud-drive-read \
        --property=UMask=0027 \
        --property=WorkingDirectory="$APP_DIR" \
        --property=EnvironmentFile=/etc/cloud-drive/cloud-drive.env \
        "$NODE_BIN" "$APP_DIR/apps/api/dist/cli.js" "$@"
}

cloud_drive_cli migrate
cloud_drive_cli storage:verify
cloud_drive_cli user:create admin
```

密码至少 12 字符，输入两次且不回显；没有默认密码，不通过命令参数或环境变量传入密码。迁移应输出 `migrated: true`，存储检查应输出 `storageVerified: true`。已有数据应用多空间迁移后仍保留默认空间和原文件。

此处使用 transient service，不是 --scope；环境文件、用户和伪终端由 systemd 处理。选项见 [systemd-run 说明](https://www.freedesktop.org/software/systemd/man/255/systemd-run.html)。SSH 重新登录后需重新定义第 2 节变量和此函数。

## 7. 安装服务，开机启动

将模板占位 Node 路径替换为实际路径，保留其他服务隔离设置：

```bash
sed "s|/opt/node24/bin/node|$NODE_BIN|g" \
    "$APP_DIR/deploy/systemd/cloud-drive.service.example" \
    > /etc/systemd/system/cloud-drive.service
chmod 0644 /etc/systemd/system/cloud-drive.service

systemd-analyze verify /etc/systemd/system/cloud-drive.service
systemctl daemon-reload
systemctl enable --now cloud-drive
systemctl status cloud-drive --no-pager
curl --fail --silent --show-error http://127.0.0.1:7310/api/v1/health/ready
```

readiness 应返回 ok: true。失败时先检查：

```bash
journalctl -u cloud-drive -n 100 --no-pager
ss -lntp | grep ':7310'
```

生产入口为 `apps/api/dist/main.js`，仅监听 127.0.0.1:7310，不运行 npm run dev、Vite 或 Windows cmd。不要再在 aaPanel Node / PM2 启动同一项目，避免两个上传 / 清理 worker 竞争。

服务源码只读、数据目录可写。使用外接数据盘时，为主服务及备份服务配置 `RequiresMountsFor=/www/cloud-drive-data`，确保先挂载再启动；环境和目录隔离见 [systemd 执行环境说明](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)。

## 8. aaPanel 只创建一个 HTTPS 静态站

在 **Website → Add site** 创建 `drive.example.com`，PHP 选择 **Static / 纯静态**，不建数据库、不建 FTP。这类站点可能位于 PHP Project 分类，面板操作见 [aaPanel Website 官方说明](https://www.aapanel.com/docs/Function/php.html)。

初始网站目录使用 `/www/wwwroot/drive.example.com` 等独立空目录，供建站与初次证书验证。不要把数据目录或整个 Git 仓库作为网站根，不要让面板递归修改仓库权限。申请 SSL，确认 HTTPS 证书有效。

### 8.1 全局 http 配置

在 **App Store → Nginx → Settings / Config** 的已有 `http { ... }` 内、站点配置通配 include 之前加入一次：

```nginx
include /www/wwwroot/cloud-drive/deploy/nginx/http-context.conf;
```

它定义日志格式及原始 URL 分类 map，不能放在单个 server 内，不能重复加载。编辑前备份面板原配置。

### 8.2 唯一 HTTPS server

打开该站配置，保留 listen 443 ssl、server_name、证书路径和 ACME .well-known 规则，在 HTTPS 对应的 `server { ... }` 内加入：

```nginx
include /www/wwwroot/cloud-drive/deploy/nginx/same-origin.server.inc;
```

**只加入这一个站点片段**。它内部复用管理与 blob 配置，不能再同时加入 admin.server.inc、download.server.inc 或 blob-internal.inc，也不要复制其他 server 块嵌套进去。

先清理这个 server 原有的 root、index、access_log、error_log、client_max_body_size、location /、旧反代、PHP / rewrite 和通用静态扩展缓存 location，避免重复或抢先匹配。保留不影响 /api/v1/、/_blob/、制品路径和前端路由的安全 / ACME 规则。

片段自动使用 `/www/wwwroot/cloud-drive/apps/web/dist` 作为前端静态根，并按路径处理：

| 路径 | 行为 |
| --- | --- |
| /、/login、/files、/settings 等 | 管理界面及前端路由 |
| /api/v1/... | API、分片上传、需授权的私有下载 |
| /general/win/...、/general/mac/...、/zhangyuge/win/...、/zhangyuge/mac/... | 公开制品 GET / HEAD / Bearer PUT |
| /_blob/... | Nginx 内部路径，外部请求拒绝 |

公开 key 仍是 `general/win/文件.zip`，不加 /download 前缀，现有发布脚本只需填写新的 HTTPS 根来源。未知制品 key 返回 404，不会误回管理页 HTML。

管理和下载日志仍分别写 admin.access.log、download.access.log，按原始请求路径分类，X-Accel 内部转发后也不会把公开下载漏记或重复计数。

下载持续使用 application/octet-stream、attachment 和 nosniff，不提供上传 HTML / SVG 的同源在线预览。浏览器对 attachment 的处理见 [MDN Content-Disposition](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Disposition)。同域名请求会携带该主机 Cookie，公开路径的 Nginx 代理会剥离 Cookie；公开 PUT 必须使用 Bearer 令牌，不能用管理登录代替。

下载路径禁用 gzip / Brotli 和内容改写，不加验证码、JS 挑战、防盗链或强制登录。模板已关闭 gzip；只有已安装 Brotli 模块时才加对应 brotli off。首次验收直连回源，之后接 CDN 再重测，CDN 不得缓存登录 / API / 私有下载响应。

### 8.3 检查并重载

```bash
"$NGINX_BIN" -t
```

只有 successful 才执行：

```bash
"$NGINX_BIN" -s reload
```

新 worker 会获取读取组权限。配置失败时修复当前站点 / include，不覆盖整份 nginx.conf，也不重启整个面板。HTTP 只做跳转和 ACME，实际上传 / 下载直接使用 HTTPS。

## 9. 登录与真实文件验收

先替换真实域名：

```bash
ADMIN_ORIGIN=https://drive.example.com
DOWNLOAD_ORIGIN=https://drive.example.com

curl --fail --silent --show-error "$ADMIN_ORIGIN/api/v1/health/live"
curl --head "$ADMIN_ORIGIN/"
curl --head "$DOWNLOAD_ORIGIN/_blob/not-public"
```

根页面 / 是管理首页，应为 200；live 检查成功，外部 /_blob/ 为 404。公开下载使用同一个域名后的完整 key。公网 ready 被模板屏蔽，只在服务器回环地址检查。

浏览器用 admin 登录后：

1. 新建两个名称不同的空间，在各自空间建同名目录，切换并验证列表、搜索、回收站的范围。
2. 多选上传两个小文件，再拖入文件夹，完成合并后应自动显示，刷新后仍在原空间。
3. 下载私有文件，复制文件 / 空间 URL，悬停查看完整地址；退出后私有下载应拒绝访问。
4. 在更新制品页用没有生产引用的测试文件创建公开 key，复制实际 URL，验证 HEAD、Range 和完整摘要。

例如已上传一个测试 ZIP 后，替换真实 URL：

```bash
TEST_URL='https://drive.example.com/general/win/ui-1234567890123.zip'
CHECK_DIR="$(mktemp -d /tmp/cloud-drive-check.XXXXXX)"
curl --silent --show-error --head "$TEST_URL"
curl --silent --show-error --range 0-0 \
    --dump-header "$CHECK_DIR/range.headers" \
    --output "$CHECK_DIR/range.bin" "$TEST_URL"
cat "$CHECK_DIR/range.headers"
wc -c "$CHECK_DIR/range.bin"
curl --fail --silent --show-error --output "$CHECK_DIR/full.zip" "$TEST_URL"
sha256sum "$CHECK_DIR/full.zip"
```

HEAD 应为 200，Content-Length 正确。Range 必须为 206、Content-Range 为 bytes 0-0/总长度，正文 1 字节；完整摘要与原文件 / Web 显示一致。不能出现意外 Location 或 Content-Encoding。curl 未使用 -L，需要人工核对状态，不能只看退出码。

还需检查未知 key 为 404、匿名 PUT 拒绝、已存在 key 不可覆盖。公开 key 永久绑定内容，测试 key 不要用于真实发布。实际 bytes 必须经 Nginx，不能只测 Node。

下载后等待日志刷盘和采集，再看统计：

```bash
tail -n 3 /www/wwwlogs/cloud-drive/download.access.log
cloud_drive_cli metrics:collect
```

日志应为 JSON 行，首次统计通常需等十几秒。

## 10. 每日备份与日志轮换

先实际创建一次备份，记录输出的具体备份目录：

```bash
cloud_drive_cli backup:create
cloud_drive_cli backup:verify /www/cloud-drive-data/backups/替换为刚输出的具体目录名
```

备份包含 SQLite 一致快照及所需 blobs，面板的“网站文件备份”通常不包含独立数据目录，不能替代它。不要复制运行中的单个 cloud-drive.db 文件作为完整备份。

安装定时器：

```bash
sed "s|/opt/node24/bin/node|$NODE_BIN|g" \
    "$APP_DIR/deploy/systemd/cloud-drive-backup.service.example" \
    > /etc/systemd/system/cloud-drive-backup.service
install -m 0644 "$APP_DIR/deploy/systemd/cloud-drive-backup.timer.example" \
    /etc/systemd/system/cloud-drive-backup.timer
chmod 0644 /etc/systemd/system/cloud-drive-backup.service

systemd-analyze verify /etc/systemd/system/cloud-drive-backup.service /etc/systemd/system/cloud-drive-backup.timer
systemctl daemon-reload
systemctl enable --now cloud-drive-backup.timer
systemctl list-timers cloud-drive-backup.timer --no-pager
timedatectl
```

默认按服务器本地时区每天 02:30 加最多 10 分钟随机延迟执行。TRANSFER_BUDGET_TIMEZONE 不改变定时器时区。不要在面板计划任务中重复调度。查看日志：`journalctl -u cloud-drive-backup -n 100 --no-pager`。

本机备份仍会随 VPS 故障丢失，需要异机副本及实际取回恢复演练。项目尚未自动实现长期备份保留策略，需监控磁盘和副本数量。

日志轮换：

```bash
install -m 0644 "$APP_DIR/deploy/logrotate/cloud-drive.example" /etc/logrotate.d/cloud-drive
nano /etc/logrotate.d/cloud-drive
logrotate -d /etc/logrotate.d/cloud-drive
```

核对 create 中的 www 是实际 worker、PID 是当前 Nginx 路径，且没有面板 / 其他 logrotate 任务覆盖同一组日志。使用 rename / create 和 USR1 reopen，不用 copytruncate；不要用初始化命令覆盖已有日志。

## 11. 以后从 GitHub 更新

在维护窗口执行，先重新定义第 2 节变量和第 6 节函数。记录当前提交号，停止备份与主服务，用旧版本创建备份：

```bash
cd "$APP_DIR"
sudo -u cloud-deploy -H git status --short
sudo -u cloud-deploy -H git rev-parse HEAD
systemctl stop cloud-drive-backup.timer cloud-drive-backup.service
systemctl stop cloud-drive
cloud_drive_cli backup:create
```

记录备份目录并运行 backup:verify。Git 有未提交内容时先保留核对，不用 reset --hard 或 git clean 覆盖它们。

工作区干净、备份通过后：

```bash
sudo -u cloud-deploy -H git -C "$APP_DIR" pull --ff-only origin main
```

重新执行第 3 节“安装、构建与检查”整个代码块，成功后：

```bash
cloud_drive_cli migrate
cloud_drive_cli storage:verify
"$NGINX_BIN" -t
systemctl start cloud-drive
curl --fail --silent --show-error http://127.0.0.1:7310/api/v1/health/ready
"$NGINX_BIN" -s reload
systemctl start cloud-drive-backup.timer
```

每步成功再继续。重测登录、空间、上传、私有和公开下载。生产启动只校验迁移，**不会自动应用新增迁移**，每次都需显式 migrate；已应用迁移的字节和换行不可改动。

切回旧代码不等于数据库回滚。已升级 schema 时，按版本兼容性修复，或将对应完整备份恢复到全新目录，不能覆盖运行中的数据库。可先做恢复演练：

```bash
install -d -o cloud-drive -g cloud-drive-read -m 2750 /www/cloud-drive-recovery
cloud_drive_cli restore:create /www/cloud-drive-data/backups/具体备份目录 /www/cloud-drive-recovery/restore-check-01
cloud_drive_cli restore:verify /www/cloud-drive-recovery/restore-check-01
```

目标子目录必须不存在。该命令不切换生产；真正切换还需同步环境、Nginx alias 和 service 写入路径。恢复撤销旧会话、令牌和未完成上传，需重新登录 / 签发凭据。Node 补丁版路径改变时，更新主服务与备份服务 ExecStart，并 daemon-reload。

## 空间下载升级注意

升级到本功能版本时需显式应用 `004_workspace_downloads.sql`，同步更新整套 `deploy/nginx` 模板并重载 Nginx；只更新前端不能启用 `/d/空间/目录/文件名`。已有空间保持私有，进入“下载设置”后可改为公开；公开文件无需登录或令牌。操作与令牌期限见 [空间下载说明](17-workspace-downloads.md)。

当前 Nginx 模板需要 realip 模块。直连可按来源 IP 使用黑名单；Cloudflare 后默认空黑名单正常下载，未配置专属可信回源认证时，非空黑名单会暂停该空间下载并返回 `CLIENT_IP_UNVERIFIED`。不要直接信任 CF 或 XFF 请求头。专属 mTLS 示例、日志脱敏取舍及每连接限速配置见 [Nginx 模板说明](../deploy/nginx/README.md)。CDN 不得强制缓存 `/d/` 与旧 content 接口。

## 12. 常见问题

| 现象 | 优先检查 |
| --- | --- |
| EBADENGINE | node 是否 24、npm 是否 ≥11.16.0，sudo 后 PATH 是否切回系统版本 |
| 私有仓库 Repository not found | cloud-deploy 是否在服务器上取得读取凭据，本机 Windows 凭据不共享 |
| Unknown log format / 未知 map 变量 | http-context 是否在全局 http 内、站点 include 前加载一次 |
| duplicate location / 重复 root | 面板默认项和片段冲突；移除冲突项，保留 SSL / ACME |
| 502 Bad Gateway | systemctl status、journal、Node 绝对路径、迁移和 7310 监听 |
| Production requires HTTPS origins | 管理 / 下载 Origin 都是 HTTPS、COOKIE_SECURE=true |
| 登录循环 / CSRF 403 | 实际域名 / 协议是否等于 ADMIN_ORIGIN，Host 是否保留，CDN / WAF 是否改写 |
| 上传 413 | 分片 location 应允许 12m、原始制品 PUT 上限 2g，外层 CDN 可能另有限制 |
| 上传 507 | 空闲磁盘、上传预留、本机备份、10 GiB / 10% 保护线 |
| 下载 403 / 503 | 空间 IP 策略、CLIENT_IP_UNVERIFIED、worker 读取组、父目录权限、blob 0640、请求 ID / 脱敏 access 日志 / 应用日志 |
| 根页面 / 404 或只有下载能用 | 是否误用了 download.server.inc；单域名应只包含 same-origin.server.inc |
| ZIP 404 / 返回 HTML | 通用静态正则、SPA fallback 或 CDN 是否抢先匹配，域名及 key 是否正确 |
| 统计为零 / 缺口 | JSON 日志、应用读取权限、请求是否经 Nginx、旧轮换日志是否可找回 |
| 迁移摘要变化 | 恢复对应版本原始迁移；不要改数据库摘要绕过检查 |
| systemd 203/EXEC / EACCES | Node 路径、父目录读取 / 执行权限、ProtectHome、node_modules 权限 |

客户端接入见 [迁移与回滚](07-update-integration.md)，运行语义见 [实施说明](12-implementation.md)，空间操作见 [多空间](15-workspaces.md)。目标服务器的 TLS、Linux 权限、真实网络、异机恢复和原客户端更新仍需按 [上线验收](10-development-and-acceptance.md) 完成。
