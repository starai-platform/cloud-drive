# Cloud Drive

面向 DYU 更新制品和团队文件的独立管理站：Vue 3 + TypeScript、Fastify、SQLite、本地不可变存储、Nginx 下载分发。目标部署环境为 Ubuntu 24.04 + aaPanel。

**已完成可运行的本地开发版本；生产上线仍须通过服务器、真实客户端与迁移验收。** 本项目独立于 dyuapp 和客户端仓库，不自动发布版本或切换线上下载域名。

## 快速启动

**Ubuntu 24.04 + aaPanel 部署：**选择 [单域名版](docs/16-aapanel-single-domain.md) 或 [双域名版](docs/08-aapanel-ubuntu24-deployment.md)。两份文档均包含完整安装、生产配置、HTTPS、备份和更新步骤。本项目使用 SQLite，无需配置 MariaDB 或 Redis。

**Windows 本地使用：双击 [启动云盘.cmd](启动云盘.cmd)**，首次按提示创建管理员。自动完成依赖、构建和 Nginx 启动，打开 `http://127.0.0.1:7311`。停止时双击 [停止云盘.cmd](停止云盘.cmd)。详见 [Windows 一键启动说明](docs/13-windows-local.md)。

下面是手动开发模式：

使用 Node 24 和 npm 11.16 或更高版本，在项目根目录执行：

```powershell
npm ci
npm run db:migrate
npm run user:create -- admin
npm run dev
```

首次创建管理员时隐藏输入至少 12 字符密码，无默认账号密码。管理界面：[http://127.0.0.1:5173](http://127.0.0.1:5173)。开发默认数据目录为本项目的 `data/`，不会写入其他项目数据库。

本地无需复制生产 `.env.example`。如需自定义目录、端口、磁盘保护线，参阅 [本地配置与运维](docs/12-implementation.md)。生产使用 HTTPS，可用同一域名或独立管理 / 下载域名，选择对应 Nginx 模板。

文件下载依赖 Nginx 处理 `X-Accel-Redirect`。仅启动 Vite 和 Node 可操作管理与上传；完整下载、HEAD、Range 需要另配置 Nginx。模板在 [deploy/nginx](deploy/nginx/README.md)。

## 已实施功能

- 账号会话、CSRF、角色、用户管理、只显示一次的服务令牌与即时撤销。
- 多个命名空间、空间切换与改名、团队目录、搜索分页、分组回收与恢复。
- 空间默认私有；公开文件匿名直下，私有文件使用限时下载令牌，提供友好 URL、每连接限速和 IPv4/IPv6/CIDR 黑名单。
- 流式分片上传、摘要校验、暂停/取消、IndexedDB 续传、持久化合并任务和重启恢复。
- 固定公开制品 key、原始 Bearer PUT、批次校验、引用保护、退役墓碑和同内容恢复。
- Nginx 已发字节增量统计、日志轮转水位、审计、磁盘状态、SQLite 在线备份和独立恢复。
- 生命周期维护、磁盘孤儿登记、GC 计划及宽限期后重新校验执行。

公开 key 永久绑定原始内容，不能覆盖。网盘“文件就绪”不等于 dyuapp“版本发布”。

普通文件地址为下载来源上的 `/d/<空间slug>/<目录>/<文件名>`。私有文件令牌默认 24 小时，空间令牌默认 7 天，最长 30 天；限速默认 `0`，黑名单默认空。空间改为私有不会撤销原有公开制品 URL。使用方法与 Cloudflare 回源尚未认证时的 IP 限制说明见 [空间下载与访问限制](docs/17-workspace-downloads.md)。升级时须显式运行 `npm run db:migrate`，再按部署流程构建和重启。

## 验证

```powershell
npm run build
npm run typecheck
npm run lint
npm test
npm run test:http
npm run test:windows
npm run test:e2e
python scripts/verify-docs.py
npm run check:repo
```

`test:http` 使用真实 Nginx；Linux 可通过 PATH 或 `NGINX_BIN` 指定，Windows 设置 `NGINX_BIN` 或将官方测试版放在 `.tools/nginx-1.30.9/nginx.exe`。不会把缺少 Nginx 当作通过。浏览器测试使用本机 Chrome；也可设置 `PLAYWRIGHT_CHANNEL=msedge`，或安装相应 Playwright 浏览器。测试管理员与数据只创建在隔离目录。

上线前仍需完成真实 Ubuntu/aaPanel、客户端和迁移验收，详见 [开发与验收](docs/10-development-and-acceptance.md)。本机审计与生成的验收报告保存在不提交的 `docs/local/`。

## 文档与结构

| 文档 | 内容 |
| --- | --- |
| [文档索引](docs/README.md) | 按使用、开发、部署和维护查找文档 |
| [02 产品需求](docs/02-product-requirements.md) | MVP、角色、文件与 URL 规则 |
| [03 架构](docs/03-architecture.md) / [04 数据模型](docs/04-data-model.md) | 存储一致性、目录和约束 |
| [05 API](docs/05-api-contract.md) / [06 Web](docs/06-web-management.md) | 协议和页面规范 |
| [07 接入迁移](docs/07-update-integration.md) / [08 双域名部署](docs/08-aapanel-ubuntu24-deployment.md) | 原签名流程、Nginx 与 systemd |
| [09 运维](docs/09-operations-and-cost.md) / [10 验收](docs/10-development-and-acceptance.md) | 备份、预算、开发及上线门槛 |
| [11 决策](docs/11-decisions-and-references.md) / [12 实施](docs/12-implementation.md) | 已知假设、运行命令、当前边界 |
| [13 Windows 一键启动](docs/13-windows-local.md) | 双击启动、首次管理员、完整本地下载与停止 |
| [14 上传和 URL 体验](docs/14-file-experience.md) | 多选/拖拽、目录上传、自动刷新和地址复制 |
| [15 多空间](docs/15-workspaces.md) | 新建、改名、切换和空间地址 |
| [16 单域名部署](docs/16-aapanel-single-domain.md) | 一个 HTTPS 站点提供管理、API 和下载 |
| [17 空间下载与访问限制](docs/17-workspace-downloads.md) | 公开/私有、友好 URL、限时令牌、限速和 IP 黑名单 |
| [GitHub 提交与协作](CONTRIBUTING.md) | 提交范围、排除规则、提交前检查 |

源码：`apps/api`、`apps/web`、`packages/contracts`；正式迁移：`database/migrations`；部署模板：`deploy`；测试：`tests`。

VPS 参数、真实域名、异机备份、历史 blockmap、Windows/macOS 实际更新与生产灰度均须在上线前补齐。
