# 11 决策、假设与参考资料

## 1. 已选取的设计决策

| 决策 | 理由 | 代价 / 后续条件 |
| --- | --- | --- |
| 独立项目 | 不侵入原客户端和 dyuapp | 三处职责要保持边界 |
| 本地磁盘作为主存储 | 用户下载直接走 VPS，减少 US3 按量出口依赖 | 自己承担磁盘、备份和带宽 |
| 单域名 / 双域名可选 | 单域名简化部署；双域名提供独立下载来源 | 均强制 HTTPS / Secure Cookie；单域名公开路径剥离 Cookie、附件不在线执行 |
| 原路径、原 bytes | 兼容现有签名和发布脚本 | 不允许重压缩、覆盖或改名原 key |
| Node + Vue | 与现有维护栈接近，流式处理清晰 | 原生 SQLite 依赖要做 Ubuntu 构建验证 |
| SQLite 单进程 | 单机低运维，足以管理元数据 | 多节点前迁移 DB，不能开 cluster |
| X-Accel 下载 | Nginx 承担大文件和 Range | 必须真实 Nginx 集成测试 |
| 独占文件提交 + DB 唯一 key | 并发与崩溃时不覆盖旧包 | 需要本地同盘与孤儿清理 |
| Nginx 已发字节统计 | 能看到重试和中断带来的真实量 | 与服务商账单仍有口径差 |
| dyuapp 保留发布职责 | 不重写已有签名、版本与灰度系统 | 域名切换需按原签名流程 |
| 自动化 PUT + Web 分片并存 | 兼容现有脚本，同时方便大文件管理 | 必须共用同一校验/落盘服务 |

所有选择以单台可信团队 VPS 为前提。若 `www` 用户还运行不可信站点，要改变下载服务进程隔离；不能只依靠此项目登录鉴权保障主机内部隔离。

## 2. 明确未知事项

- VPS 的实际出口线路、带宽、月流量和超额费用；因此不承诺性能、月费用或同时下载人数。
- 昨日 9 GB 的按对象访问明细；只能提出有代码依据的可能来源。
- 当前生产默认下载地址；本地 batch 只显示最近构建时选择 US3。
- BERA 域名实际后端和变慢原因；没有测速、DNS 链和回源证据。
- US3 的 30 GB 是否促销、资源包、账号特惠及其精确口径；文档按用户描述作预算假设。
- 真实在线设备数、品牌分布、Mac/Windows 比例、更新频率、旧客户端留存。
- 最终管理员域名、下载域名、备份目的地及通知渠道。

这些参数不阻止完成开发规格，但属于部署门槛。不可用任意价格表、通用 VPS 配置或本地构建状态替用户补出事实。

## 3. 文档依据

核查日期：2026-12-22。外部文档和面板 UI 可能变化，实施时按实际安装版本验证，不把网页示例中新的可选指令直接复制给旧 Nginx。

| 来源 | 本文使用范围 |
| --- | --- |
| [aaPanel 官方仓库](https://github.com/aapanel/aapanel) | 支持系统与部署背景 |
| [aaPanel Node.js Project](https://www.aapanel.com/docs/Function/Node.html) | Node 运行时、项目、映射与 SSL 管理 |
| [aaPanel Proxy Project](https://www.aapanel.com/docs/Function/proxy.html) | 本机服务反向代理 |
| [Nginx core](https://nginx.org/en/docs/http/ngx_http_core_module.html) | internal、alias、sendfile、max_ranges |
| [Nginx proxy](https://nginx.org/en/docs/http/ngx_http_proxy_module.html) | proxy_pass、请求缓冲、超时、代理重试 |
| [Nginx headers](https://nginx.org/en/docs/http/ngx_http_headers_module.html) | Cache-Control 和 add_header 继承 |
| [Nginx log](https://nginx.org/en/docs/http/ngx_http_log_module.html) | 内部跳转后日志、发送字节 |
| [Nginx XSendfile 示例](https://github.com/nginxinc/nginx-wiki/blob/master/source/start/topics/examples/xsendfile.rst) | X-Accel-Redirect 与 internal alias |
| [Node 发布表](https://nodejs.org/en/about/previous-releases) | 受支持 LTS 选择 |
| [Fastify LTS](https://fastify.dev/docs/latest/Reference/LTS/) | 框架维护状态与 Node 支持核对入口 |
| [Vue Quick Start](https://vuejs.org/guide/quick-start.html) | Vue/Vite/TypeScript 工程方案 |
| [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) | Node SQLite 绑定选型 |
| [SQLite WAL](https://www.sqlite.org/wal.html) | WAL 单机限制、事务运行边界 |
| [SQLite Online Backup](https://www.sqlite.org/backup.html) | 运行中一致备份 |
| [UCloud 官方计费文档仓库](https://github.com/UCloudDoc-Team/ufile/blob/master/bill/billing.md) | 区分存储、外网下载、CDN 回源计费 |

源项目的本机审计和制品快照保存在不提交的 `docs/local/`，供原维护者核对。公开文档与应用不依赖相邻客户端仓库或这些快照；接入时需按自己的客户端验证 [迁移流程](07-update-integration.md)。

## 4. 范围与验证边界

仓库保留开发文档、环境变量示例、Nginx/systemd/logrotate 模板、数据库迁移、源码和测试。运行说明见 [12 实施状态](12-implementation.md)，提交规则见 [协作说明](../CONTRIBUTING.md)。本机审计、用户数据、下载工具和生成报告不提交。

文档校验脚本验证 JSON、链接和参考 SQL。另已建立真实 Nginx HTTP 测试，Windows 结果不能替代 Ubuntu/aaPanel 的部署验收；各类测试分开记录。
