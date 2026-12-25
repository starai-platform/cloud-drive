# 03 技术架构与存储一致性

## 1. 技术选型

| 层 | MVP 选择 | 原因和约束 |
| --- | --- | --- |
| 前端 | Vue 3、TypeScript、Vite、Vue Router、Pinia | 与已有 Vue 维护经验接近，部署为静态文件 |
| 后端 | Node.js 24 LTS、TypeScript、Fastify 的受支持稳定主版本 | 流式 HTTP、共享类型、单进程任务管理 |
| 参数校验 | JSON Schema + Fastify schema | 所有体积、枚举和响应字段都受约束 |
| 数据库 | SQLite + better-sqlite3 | 单机元数据、事务、低运维成本 |
| 文件 | 本地 ext4/XFS 数据盘、内容寻址 | 上传与最终存储在同一文件系统 |
| 下载 | aaPanel 已安装的 Nginx + X-Accel-Redirect | Node 做鉴权和查表，Nginx 发字节 |
| 进程 | systemd 单实例 | 明确日志、权限、重启策略；aaPanel PM2 为替代选项 |
| 测试 | Node/Vitest、临时 SQLite、Playwright、临时 Nginx | 离线验证流和 HTTP 语义 |

Node 24 是仍受支持的 LTS 选择，实施时锁定该主版本的安全补丁版，不默认追踪最新主版本；参见 [Node 发布表](https://nodejs.org/en/about/previous-releases)。Fastify 及其插件选匹配的受支持版本，依据 [Fastify LTS](https://fastify.dev/docs/latest/Reference/LTS/)，将精确版本及锁文件提交仓库。SQLite 库要使用包含上游修复的维护版本。

SQLite 使用本地文件、`foreign_keys=ON`、WAL、`synchronous=FULL`、`busy_timeout=5000`。一个应用进程负责写入和任务领取，不启 PM2 cluster。SQLite WAL 有单机共享内存约束，不能把 DB 放到 NFS；见 [SQLite WAL](https://www.sqlite.org/wal.html)。达到多节点需求时迁移 PostgreSQL，不能直接复制一份 DB 让多节点同时写。

## 2. 数据流

下图展示双域名入口。单域名部署将两个入口合并到同一 HTTPS server，按 API / 制品路径分流；两种方式都由 Node 授权查表、Nginx 发送文件。配置见 [单域名](16-aapanel-single-domain.md) 和 [双域名](08-aapanel-ubuntu24-deployment.md) 部署文档。

```mermaid
flowchart TB
  Browser[管理员浏览器] -->|HTTPS /api/v1| AdminNginx[管理域名 Nginx]
  AdminNginx --> API[Node 单实例 API]
  Publisher[现有发布脚本] -->|授权 PUT 原始 bytes| DownloadNginx[下载域名 Nginx]
  Client[Electron 客户端] -->|匿名 GET HEAD Range| DownloadNginx
  DownloadNginx -->|公开 key 查表| API
  API --> DB[(SQLite 元数据)]
  API --> Temp[分片与 staging]
  Temp -->|校验 原子提交| Blobs[不可变 blobs]
  API -->|X-Accel-Redirect 内部 URI| AdminNginx
  API -->|X-Accel-Redirect 内部 URI| DownloadNginx
  AdminNginx --> Blobs
  DownloadNginx --> Blobs
  DownloadNginx --> Logs[JSON access log]
  AdminNginx --> Logs
  Logs --> Collector[应用内增量日志任务]
  Collector --> DB
```

公开下载每次有一次本机元数据查询，Node 不读取完整下载文件、不自己实现 Range 拼包。只公开 `ready` 的映射。公开 alias 不能直接映射到整个磁盘目录，否则无法执行私有权限、墓碑和退役检查。

## 3. 源码与运行目录

源码已建立 npm workspaces：`apps/api`、`apps/web`、`packages/contracts`，使用统一根锁文件。当前实现与本地运行见 [实施状态](12-implementation.md)。

```text
cloud-drive/
  apps/api/src/{auth,files,uploads,artifacts,downloads,metrics,jobs,db}/
  apps/web/src/{pages,components,stores,api}/
  packages/contracts/src/          # 类型、错误、能力、版本化 schema
  database/migrations/            # 正式迁移
  database/schema.reference.sql   # 本次参考结构
  deploy/                         # Nginx、systemd、轮换
  scripts/                        # 初始化、备份、恢复、验收工具
  docs/
```

```text
/www/wwwroot/cloud-drive/         # 代码，线上构建产物只读
/www/cloud-drive-data/
  metadata/cloud-drive.db
  blobs/ab/cd/<64位小写sha256>    # 只有最终已验证文件
  staging/<随机ID>.part
  uploads/<会话ID>/<partIndex>.part
  quarantine/                    # 校验失败暂存，限时清理
  backups/                       # 本机暂存；不能当异机备份
/www/wwwlogs/cloud-drive-*.log
/etc/cloud-drive/cloud-drive.env # 凭据和生产配置
```

分片目录、staging、blobs 放同一挂载点。部署时比较设备 ID 并验证硬链接能力；跨盘配置不通过启动检查。数据路径不可位于 Web 静态根目录内。

## 4. 上传和原子提交

1. 鉴权、校验父目录和配额，用 `BEGIN IMMEDIATE` 为会话预留容量；把已用、预留、临时副本和磁盘保护线都算进去。
2. 分片以服务端生成的 ID 定位；以独占临时文件接收流。每块核对实际大小和摘要，fsync 后以“不替换已存在目标”的方式提交分片。
3. 合并任务取得持久化租约，顺序读取每一块并写入 staging；同时计算整个文件 SHA-256。按需计算 SHA-512 Base64 供制品核对。
4. 最终大小和客户端声明摘要必须一致。摘要不匹配留在隔离态，不生成可下载引用。
5. 对 staging fsync，调用同文件系统的**独占硬链接**把 bytes 提交为内容寻址路径；`EEXIST` 时核对现有 blob 的大小、类型和可信元数据。不能用可覆盖的普通 rename 实现“不覆盖”。
6. 确保目标为普通文件、非符号链接，设为 `0640`，持久化父目录。最终 blob 不再以写方式打开。内容寻址只去重物理 bytes，不跳过调用者的权限和上传校验。
7. 数据库事务插入 blob、普通文件/公开映射、完成会话并释放预留。提交后才返回 ready。失败时留下孤儿文件，可安全重试和扫描。
8. 事务完成后移除 staging 和分片，fsync 相应父目录。清理失败记任务，不回滚已成功的 ready 状态。

文件系统和数据库没有跨系统原子事务。**先落可信 bytes，后建可见引用**，允许短期孤儿，不允许数据库指向半文件。并发提交同 key 由数据库唯一约束和无替换文件提交共同防护。

合并需要额外 staging 空间：会话预留按预计峰值约 `2 × 文件大小` 估计（分片 + 合并文件），之后归还。原始 PUT 约预留 `1 × 大小`，另留安全余量。配额预留事务不能代替每块写入前的实际磁盘检查。

## 5. 公开下载与私有下载

公开请求按规范化的 key 查 `public_assets`，同时确认 blob 状态和物理普通文件可用。ready 后端返回内部 URI，例如 `/_blob/ab/cd/<sha256>`；内部路径只能由可信摘要生成，绝不来自用户传入路径。Nginx 的 `internal` location 提供真正文件。

私有请求 `/api/v1/files/:id/content` 先验证会话或令牌权限、文件是否存活，再返回同类内部 URI，附 `Cache-Control: private, no-store` 和安全的附件文件名。后台同源请求可以带 Cookie；公开下载域名不接受该 Cookie 作为上传权限。

Nginx 管理 Range、If-Range、If-None-Match、Last-Modified、Content-Length。Node 不为 X-Accel 响应手工伪造 Content-Length、Content-Range 或 Accept-Ranges。参考 [Nginx internal、alias、sendfile](https://nginx.org/en/docs/http/ngx_http_core_module.html) 和 [X-Accel 说明](https://github.com/nginxinc/nginx-wiki/blob/master/source/start/topics/examples/xsendfile.rst)。

公开 ready 内容默认 `Cache-Control: public, max-age=86400, immutable`；响应错误不带长期缓存。retired 返回 410、`no-store`。缓存意味着退役不能即时抹去已缓存内容；制品本来就是公开软件，紧急撤回仍由 dyuapp 停止下发。私密文件永不建立这种公开缓存映射。

## 6. 启动恢复和垃圾回收

- 失去租约的 `assembling/verifying` 任务重新检查磁盘和 DB，恢复为待校验或失败；不靠内存队列决定结果。
- 已完成会话重复 complete 返回同一 receipt，不能创建第二个 node。
- 缺少物理文件的 ready blob 进入故障告警，相应下载返回 503，禁止静默返回别的内容。
- 无引用最终文件先列为 orphan；超过 24 小时且无活跃任务引用、备份/维护锁后，才允许清理。
- 普通软删在 30 天后清理元数据引用；公开 key 墓碑永久保留。退役公开 blob 达到保留条件后可释放，墓碑保留原摘要、大小和历史信息。
- 清理使用持久化 `gc_pending` 和宽限期；重新检查所有 node、制品保护、上传及备份引用再 unlink。retired 墓碑可继续引用保留的 blob 元数据行，不阻止符合条件的物理 bytes 回收；该行保持 gc_pending，不能对新下载表现为 ready。同摘要内容重新落盘并完整验证后才可恢复 ready。失败重试不会让旧 key 指向新 bytes。

## 7. 扩展点

存储接口按 `putStaged / stat / openRead / commitExclusive / remove / health` 分离。MVP LocalStorageDriver 提供 Nginx 内部路径。未来远端驱动要重新定义 Range、鉴权、缓存和重定向兼容性，不能随意 302 到对象存储；已有客户端会拒绝不在允许集合中的跳转。

日志、任务和备份抽象为可替换服务，但第一版不引入 Redis/Kafka/Kubernetes。对象存储备份任务不得从任意用户 URL 抓取，远端迁移地址需要专用管理员配置、DNS/IP 检查和容量限制。
