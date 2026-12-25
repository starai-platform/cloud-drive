# 04 数据库设计

参考结构见 [schema.reference.sql](../database/schema.reference.sql)。字段时间统一为 UTC Unix 毫秒整数，API 输出 ISO 8601；所有大小保存 bytes 整数。ID 用安全随机 UUID，不承担授权作用。JSON 字段只能存经过 schema 校验的对象，不保存密码、完整令牌、Cookie 或更新私钥。

## 1. 表与职责

| 表 | 关键字段 | 用途 |
| --- | --- | --- |
| users | username_key、password_hash、role、auth_version | 团队账号、密码摘要、撤销会话版本 |
| sessions | token_hash、user_id、csrf_hash、expires_at | 服务端会话，仅存随机凭据摘要 |
| api_tokens | token_hash、scopes_json、prefixes_json、expires_at、revoked_at | 自动化上传令牌，首次创建只显示一次明文 |
| workspaces | id、name、name_key、root_id、slug、visibility、download_rate_limit、blocked_ips_json、policy_version、revision | 命名空间、独立目录根和文件下载策略，默认空间保留原 root |
| workspace_download_tokens | token_hash、workspace_id、node_id、owner_id、owner_auth_version、policy_version、expires_at、revoked_at | 仅用于空间文件下载的限时凭据；可绑定单个文件，明文只在创建时返回 |
| blobs | sha256、size_bytes、storage_key、state | 物理不可变内容，可被多个逻辑文件引用 |
| nodes | workspace_id、parent_id、kind、name、name_key、blob_sha256、deleted_at | 按空间区分的虚拟目录和普通文件 |
| upload_sessions | owner_id、target_json、expected_size、expected_sha256、reserved_bytes、receipt_json | 分片会话、预留空间、完成回执 |
| upload_parts | session_id、part_index、size_bytes、sha256、storage_key | 确认落盘的分片 |
| public_assets | object_key、blob_sha256、size_bytes、state、protected_until | 公开更新 key 的不可变绑定及墓碑 |
| release_batches | external_revision、target_json、state、protected、metadata_json | 云盘内的制品批次，不代表客户端发布状态 |
| release_items | batch_id、object_key、role、expected_size、expected_sha256、expected_sha512、asset_id | 批次所需文件与完成情况 |
| jobs | type、state、lease_until、attempts、payload_json | 合并、校验、备份、清理持久化任务 |
| audit_events | actor、action、resource、result、request_id | 管理操作与授权失败的审计 |
| download_aggregates | hour_utc、origin、object_key、method、status、traffic_class、body_bytes | 小时级访问和发送量 |
| log_cursors | source、device、inode、offset_bytes、generation | 日志采集断点与轮换恢复 |
| settings | key、value_json、revision | 非秘密设置、乐观并发版本 |
| idempotency_records | actor_id、route、idempotency_key、request_sha256、receipt_json | 创建操作幂等与状态未知恢复，不存 token 明文 |

## 2. 普通目录规则

`nodes` 统一存文件和目录。默认空间保留 `id=root`；新增空间拥有自己的受保护根，普通列表不展示内部空间根。`003_workspaces.sql` 无损回填已有节点的默认空间。目录 `blob_sha256=NULL`，文件必须指向 ready blob。父节点必须是同一空间的目录，不能移动到后代、跨空间移动或修改、删除空间根，由数据库约束、服务事务和路径测试保证。

`name_key = name.normalize('NFC').toLowerCase()`，由服务端生成，不能相信前端；这是明确选定的去重规则，不宣称是完整 Unicode case folding。对存活节点建立 `(workspace_id, parent_id, name_key)` 唯一索引。Linux 磁盘区分大小写不改变 Web 规则。

删除目录时，在同一事务标记整个后代树的 `deleted_at` 和同一 `trash_group`。恢复整个分组前验证目标父目录、名称冲突和公开引用。大目录操作用后台 job，提交完成前锁定相关节点，不能边删边返回成功。

`004_workspace_downloads.sql` 为已有空间增加下载策略：`visibility='private'`、`download_rate_limit=0`、`blocked_ips_json=[]`、`policy_version=1`，不会将已有文件改为公开，也不改 blob 字节。`slug` 独立于空间显示名称，唯一且按安全 URL 段校验；只改显示名称不自动改 slug。友好 URL 按当前空间 slug 和虚拟目录生成，不能拼接物理路径。

`workspace_download_tokens` 只保存随机 32 bytes 凭据的 SHA-256 摘要。`node_id` 非空时必须是相同空间内的存活文件；为空时表示整个空间范围，只有管理员或维护者可以创建。专用下载令牌不提供文件列表、上传或管理权限。每次下载核对空间、可选文件、令牌撤销/到期、账号状态与 `owner_auth_version`；空间令牌的拥有者降为只读账号后也不能继续使用整个空间的范围。

修改空间可见性时，在同一事务更新 `policy_version` 并撤销已有下载令牌。该版本与普通资源 `revision` 分开，防止再次改回原可见性后旧凭据复活。IP 黑名单和限速配置作用于后续下载请求。文件级令牌默认 24 小时，空间级默认 7 天，最长 30 天；这些令牌不延长文件或 blob 的保留期。

## 3. 公开制品规则

`object_key` 为完整相对路径，例如 `general/win/ui-1797843319313.zip`。唯一性覆盖 ready 和 retired，永久禁止将旧 key 绑定到其他 bytes。允许状态：`ready → retired`；应急恢复相同 bytes 可经 admin 审核 `retired → ready`，原 blob 不在时必须从可信备份核对摘要重建。不能修改其原摘要和大小。

`asset_id` 与 `node_id` 可分离。直接 PUT 可以只有公开映射，不必伪造私有目录；Web 制品上传创建一份相同 blob 的私有文件和映射。存在活跃/保护公开引用时，普通文件回收操作返回 `FILE_REFERENCED`，提示在制品页先处理引用。

公开制品绑定独立于 `workspaces.visibility`。将空间改为私有、调整 slug、撤销下载令牌都不改变既有 `public_assets` 的公开 URL、保护引用或墓碑，不会自动退役或回收这些制品。普通空间下载使用 `/d/` 路径，不能通过内容去重关系推导其他私有节点的访问权。

一个公开 asset 可被多个批次引用。批次 item 指向该 asset，并核对 expected_size、SHA-256、可选 SHA-512。**批次 ready 条件是所有 required item 完整校验通过，且公开 URL 已通过指定校验；批次本身不调用 dyuapp 发布接口。**

`protected=true` 的批次不得按年龄自动清理。历史 blockmap、当前稳定版、回退基线、构建机唯一副本都应保护。未建立生产发布引用同步前，所有已用于线上清单的文件默认人工保护，不能猜测“不是最新版本就可删”。

## 4. 上传状态机

```text
created → uploading → assembling → verifying → completed
                  ↘ cancelled / expired / failed
```

`complete` 用会话行的状态及 job 唯一幂等键领取任务；相同会话并发 complete 只返回同一 job。完成后的 `receipt_json` 存 node/asset、摘要、大小，重试返回原回执。取消和完成并发时以 DB compare-and-set 决定胜者；取消成功后不再产生新可见文件。

每个分片 `(session_id, part_index)` 唯一。相同索引、相同 bytes 重传返回已有记录；不同摘要返回 409，不能覆盖。数据库中存在 part 记录必须代表该片已持久化。会话失效后，所有块由清理任务释放。

## 5. 事务和一致性

| 操作 | 必须在事务中完成 |
| --- | --- |
| 新建上传 | 校验空间预留、创建会话、增加预留总量的逻辑记录 |
| 文件落盘完成 | 插入或复用 blob、创建 node/asset、完成会话、释放预留 |
| 公开 key 写入 | 唯一 key 插入、token 权限再次核对、审计；冲突回滚 |
| 目录移动 | 父目录存在性、循环检查、唯一性、revision 比对、更新 |
| 令牌吊销 | revoked_at 更新、撤销缓存、审计 |
| 空间可见性切换 | 检查 expectedRevision、更新 visibility 和 policy_version、撤销该空间旧下载令牌 |
| 清理 | 重新检查所有引用、持久化 gc_pending、记录 job |
| 日志采集 | 增加聚合量和推进 cursor 一起提交，避免重复计数 |

`nodes`、`settings` 等可编辑资源带整型 revision，写 API 必须提交 expectedRevision；不匹配返回 409。不得通过“最后一次写入获胜”覆盖另一个管理员的操作。

SQLite 事务保持短小，**事务内不做 HTTP、文件流传输、全量摘要、分片合并和外部备份**。这些操作先由任务完成，然后短事务提交结果。

## 6. 数据生命周期

- sessions：到期失效，定期删除；注销即删当前摘要，改密/停用增加 auth_version。
- workspace_download_tokens：到期或撤销立即拒绝新下载；过期/撤销后保留 30 天再清理记录。备份恢复时撤销快照中仍有效的下载令牌。
- audit_events：默认保留 180 天；IP 在可配置期后脱敏，导出要有权限和审计。
- 原始下载日志：默认 14 天；聚合 13 个月，支持自然月对比。
- 未完成上传：闲置 24 小时过期，总寿命最多 7 天。后台恢复明确展示 expiresAt。
- 普通回收站：30 天；容量不足不会自动突破公开引用保护。
- 公共 key 墓碑：永久保存；blob 仅在解除所有保护后进入清理。
- metadata_json 不保存私钥和上传令牌。导入 `batch.json` 只接受允许字段，自动剔除未知字段并报告。

## 7. 迁移和备份

使用递增 SQL 迁移和 `schema_migrations` 表，每个迁移记录摘要和执行时间。升级前在线备份 DB，更新代码后显式执行 `npm run db:migrate`；生产启动发现缺少迁移或摘要不匹配时退出，启动应用不能代替迁移命令。破坏性迁移单独评审；部署回滚前先判断旧代码能否读取新 schema。已执行的迁移字节不可修改。

参考 SQL 只用于设计审阅与临时库校验，不自动应用到现有 dyuapp 数据库。线上 DB 是独立文件。运行中备份通过 [SQLite Online Backup API](https://www.sqlite.org/backup.html)，不能只复制 `.db` 而遗漏 WAL。

恢复到独立目录后撤销会话、服务令牌、专用下载令牌及未完成任务，避免快照恢复出已失效凭据。旧版备份没有专用下载令牌表时仍可恢复，再通过显式迁移升级结构。恢复、GC 和空间变更都不能删除公开 key 墓碑。
