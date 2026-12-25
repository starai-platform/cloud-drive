# 12 实施状态与本地运行

本项目从文档工程进入源码实施。技术和权限边界继续以 02–05 为准；原来的审计快照、生产部署参数未知项和上线门槛仍有效。本地通过构建或业务测试不代表已经完成 Ubuntu、aaPanel Nginx 或真实客户端验收。

完整命令结果与本机执行日志保存在不提交的 `docs/local/evidence/`；新环境应按 README 运行检查。公开文档中的平台验证不能代替自己的服务器验收。

## 本地启动

需要 Node 24 和 npm 11.16 或更高版本；依赖按根目录锁文件安装：

```powershell
npm ci
```

根 `package.json` 显式禁止 `better-sqlite3` 的安装脚本，直接使用 13.2.0 包内的跨平台预编译模块，避免 npm ci 误触发 node-gyp 回退；Argon2 与 esbuild 只允许已锁定版本的安装脚本。规则通过 [npm allowScripts](https://docs.npmjs.com/cli/v11/commands/npm-approve-scripts/) 维护，干净安装后另做真实数据库、密码验证及构建测试。暂未覆盖预编译模块的其他 CPU/操作系统组合需单独验证。

`.env.example` 是生产 HTTPS 示例，默认管理与下载使用同一域名，也可分别填写两个 HTTPS 来源；不能直接用于无 TLS 的本地开发。可在根目录创建不提交仓库的 `.env`：

```dotenv
NODE_ENV=development
HOST=127.0.0.1
PORT=7310
ADMIN_ORIGIN=http://127.0.0.1:5173
DOWNLOAD_ORIGIN=http://127.0.0.1:7310
COOKIE_SECURE=false
APP_DATA_ROOT=D:/CloudDriveData
MIN_FREE_DISK_BYTES=10737418240
MIN_FREE_DISK_PERCENT=10
```

```powershell
npm run db:migrate
npm run user:create -- admin
npm run verify:storage
npm run dev
```

`user:create` 只接受账号和可选角色参数。密码在交互终端隐藏输入两次，没有默认密码，也不允许通过命令行参数传密码。账号初始化会写本项目独立数据库，不连接 dyuapp 数据库。

管理界面为 `http://127.0.0.1:5173`，Vite 将 `/api/v1` 代理到本机 API。开发 Cookie 使用独立名称且仅限开发环境；生产使用 Secure 的 Host Cookie。生产按 [单域名](16-aapanel-single-domain.md) 或 [双域名](08-aapanel-ubuntu24-deployment.md) 文档配置 TLS、权限和反向代理。

下载保持生产设计：API 鉴权后返回 `X-Accel-Redirect`，实际文件、HEAD、Range 和条件请求由 Nginx 处理。直接访问本地 Node 端口不能替代 Nginx 下载验收；本地前后端开发服务器可以验证管理和上传流程，下载字节验收需另外启用 Nginx。

## 运维命令

| 命令 | 实际行为 |
| --- | --- |
| `npm run verify:storage` | 建立运行目录，测试同盘、独占创建、硬链接、文件 fsync 和磁盘保护线；Linux 还测试目录 fsync |
| `npm run backup:create` | 在线备份 SQLite，复制快照中节点及在线/受保护制品引用的不可变 blobs，完整核对大小和 SHA-256，最后发布 manifest |
| `npm run backup:verify -- <备份目录>` | 验证 DB 摘要、SQLite integrity/FK、迁移清单、引用完整性和每个 blob 的实际摘要 |
| `npx tsx --env-file-if-exists=.env apps/api/src/cli.ts restore:create <备份目录> <全新目录>` | 验证后恢复到全新目录；目录已存在即拒绝，不覆盖生产 |
| `npm run restore:verify -- <独立恢复目录>` | 验证恢复数据库及其所有所需 blob；不会连接生产服务 |
| `npm run gc:plan` | 持久化具体候选清单，标记无引用 blob 为 gc_pending 并设置 24 小时宽限期，输出计划 ID |
| `npm run gc:apply -- <计划ID>` | 宽限期后重新验证 schema、引用、保护、文件类型/大小和维护锁，再删除具体物理文件，保留摘要元数据和公开 key 墓碑 |
| `npx tsx --env-file-if-exists=.env apps/api/src/cli.ts metrics:collect` | 手动采集一次配置的 Nginx JSON 日志，用于诊断采集水位 |
| `npx tsx --env-file-if-exists=.env apps/api/src/cli.ts maintenance:run` | 持久化维护任务：安全清理过期回收站、上传残留、过期会话/幂等记录/审计/聚合，并登记无 DB 引用的磁盘孤儿 |

本机备份目录只有本机暂存的意义。源码不内置远端备份凭据或自创加密协议；异机副本需部署成熟备份工具后，另外验证取回和恢复。

恢复会撤销快照里的全部登录会话、服务令牌和未完成上传/后台任务，防止恢复出早已吊销的凭据或不存在的临时分片。恢复后的管理员密码保留，可重新登录并换发最小权限令牌。恢复回执记录快照水位、耗时和凭据处理结果。

备份以 SQLite Online Backup API 创建一致快照，包含 WAL 中已提交的数据。备份与 GC 通过持久化 jobs 互斥；在备份完成并验证前不释放保护。`manifest.json` 是完成标记，缺少它或只有 `manifest.pending.json` 的目录不能用于恢复。备份失败的暂存目录保留用于诊断，不自动当成成功备份。备份复制期间逐文件检查目标盘的保护线。

GC 的计划保存在独立数据库的 jobs 表中，不信任外部传入的任意路径或摘要清单。apply 逐项短事务重新查引用并同步 unlink，避免新上传引用插入检查和删除之间。已重新上传为 ready 或新增引用的候选会跳过；重复执行已成功计划返回原结果。公开 key 永不删除或重新绑定。

应用每小时创建一个有唯一幂等键的持久化维护 job。普通回收站超过配置保留期后分批清理元数据，重新检查整个后代树，在线或受保护制品的同摘要引用会阻止删除。过期会话、180 天审计、13 个月聚合和幂等记录按各自保留期清理。上传清理还处理已完成、失败、取消和过期会话的块残留，以及至少 24 小时的孤立 staging/会话目录，并避开活跃流。维护任务不是自动 GC apply：无引用 bytes 仍需明确计划及宽限期。

针对“blob 硬链接已提交、数据库引用尚未提交就崩溃”的情况，维护任务扫描严格内容寻址目录，只处理至少 24 小时且没有 blob 元数据的普通文件，流式核对文件名摘要后登记为 gc_pending。摘要不符、符号链接和不符合目录约定的内容只计异常，保持原文件。后续仍由管理员 gc:plan/apply 再验证，不直接 unlink 未登记 bytes。

## Web 管理界面的实施边界

制品创建页支持 API 规范的 `items` 数组，或包含 `items` 的 JSON，每项需要完整大小与 SHA-256。也可直接选择本地制品，由 Web Worker 增量计算摘要并生成清单；创建批次后将文件加入上传队列。

原发布脚本的 `batch.json` 如果只有 `foundations`、文件名或大小而没有完整摘要，需要补充带摘要的 `items`，或选择本地制品生成清单。当前没有任意格式批次文件的自动导入，不会只凭文件名或大小将制品标记为校验通过。

浏览器上传任务按账号持久化。刷新后需重新选择原文件，核对完整摘要与已确认分片后继续；退出登录会中止在途请求并释放内存中的文件引用。普通私有文件不会自动建立公开 URL。大目录移入回收站收到后台任务后，界面等待任务成功才显示完成，离开页面不取消已提交的服务端任务。

## 实际字节与统计水位

沿用 `deploy/nginx/http-context.conf` 的 JSON 字段。公开制品路径和私有 `files/:id/content` 路径纳入统计，其他管理 API、静态网页和 PUT 不计作文件下载。

采集器增量读取有限窗口，在同一 SQLite 事务内更新聚合和 cursor；末尾半行保留到下次采集，完整坏行计入错误并跳过。rename/create 轮换先按 device/inode 查找未压缩的旧文件并追完，再读取新文件。旧 inode 已丢失、压缩、截断或旧文件以不完整行结束时保留明确的统计缺口告警，不能将结果当成精确账单。日志轮换仍依赖部署模板和 Nginx 正确执行 reopen。

统计保存 UTC 小时聚合，页面按指定时区分日；区间的精度为小时。`bodyBytes` 是响应体发送量，`totalBytes` 含 HTTP 头，`requests` 是 HTTP 请求数。HEAD、304、206、499 和失败请求保留原状态，不能将请求数推断为安装或成功下载数。只有服务端可信的 verification 标签归为校验流量，其他均为 unknown。服务商账单量保持未接入，预算为 0 表示未知。

`/api/v1/maintenance/status` 返回磁盘保护线、已存储字节、上传预留、活跃会话、日志水位和备份是否超过 26 小时。它不证明证书续期、VPS 套餐或异机备份已经正常。

## 运维模块已执行验证

`npx vitest run tests/operations.test.ts` 使用真实临时 SQLite 和实际文件，当前 9 项通过：

- 完整行/半行/坏行、重复轮询幂等和持久化 cursor。
- rename 轮换时追完旧 inode，再统计新日志；包含取消下载的实际已发字节，忽略普通管理 JSON。
- 旧 inode 不可找回时显示统计缺口。
- 注入聚合失败时事务回滚 cursor，恢复后只统计一次。
- WAL 在线快照、引用文件摘要、独立恢复及既有目录拒绝。
- DB manifest 缺少引用、物理文件损坏时拒绝校验。
- GC 的 24 小时宽限、计划后新引用保护、重复 apply。
- 在线公开制品和备份租约阻止不安全回收。
- 到期回收站保护检查、旧审计/聚合清理和 DB 前崩溃孤儿登记，确认不会直接删除孤儿 bytes。

运维源文件的 TypeScript 检查和 ESLint 已通过。Windows 不提供 POSIX 目录 fsync，本地结果不能替代 Linux 文件系统上的断电/崩溃耐久性测试。

## 尚需独立验收的边界

Windows 真实 Nginx 已覆盖 GET/HEAD/206/304/416 与实际 Range bytes；生产 Ubuntu/aaPanel 的 TLS、disable_symlinks、目录 fsync 与同样的下载矩阵仍需重验。此外，8 GiB 流的峰值 RSS、异机灾难恢复、VPS 出口测速、10 万条元数据性能、原发布脚本完整联调、真实 Windows/macOS 更新、历史 blockmap 完整性和新域名签名迁移尚未验收。

远端备份同步、备份保留层级、证书检查和外部告警通知尚未自动化。每日本机备份提供 [oneshot service 模板](../deploy/systemd/cloud-drive-backup.service.example) 和 [timer 模板](../deploy/systemd/cloud-drive-backup.timer.example)，使用服务器本地时间 02:30 加至多 10 分钟随机延迟；部署者校准 Node 路径、目录权限和时间后安装。自定义备份盘需同时加入 service 的 ReadWritePaths。不要另外在面板重复调度相同备份。本轮未在真实服务器安装或启用 timer。本地文档校验、业务测试、浏览器 E2E 和真实 Nginx 验收应分别记录，不能相互替代。
