# 05 API 与上传协议

## 1. 通用约定

管理 API：`https://drive.example.com/api/v1`。公开制品协议：`https://download.example.com/<objectKey>`。API 返回 UTF-8 JSON；文件请求返回二进制。后端只监听 `127.0.0.1:7310`。

普通空间文件使用 `https://download.example.com/d/<slug>/<相对目录>/<文件名>`。管理 API 仍需团队账号权限；公开空间的具体文件可匿名下载，私有空间的友好 URL 需要专用下载令牌。所有空间文件默认私有，升级已有空间不会自动公开。

上述为双域名示例。单域名部署可将公开来源设为相同的 `https://drive.example.com`，公开路径仍为 `/<objectKey>`，不添加额外下载前缀。生产始终要求 HTTPS 和 Secure Cookie。

成功：`{"ok":true,"data":{},"requestId":"uuid"}`。错误：`{"ok":false,"error":{"code":"NAME_CONFLICT","message":"目标目录已有同名文件","retryable":false},"requestId":"uuid"}`。不得返回堆栈、物理路径、数据库 SQL 或凭据。

JSON 请求上限 1 MiB；批量条目最多 200；分页 `limit=50`、最大 200，cursor 为服务端签发或严格校验的稳定分页令牌。排序字段使用白名单、同值以 ID 排序。时间 ISO 8601，大小 bytes；所有路径和 scope 在服务端重新验证。

会话 Cookie：`__Host-cloud_drive_session`，Secure、HttpOnly、Path=/、SameSite=Lax，不设置 Domain，因此不会发到下载子域。空闲 12 小时、最长 7 天；初次登录和权限变更后旋转。使用维护中的 Argon2id 库保存密码，参数以目标 VPS 测试并记录，不自行实现算法。

Cookie 鉴权的非安全方法要求 `X-CSRF-Token` 和可信 Origin；缺 Origin 只允许明确支持的非浏览器 Bearer 请求。登录也校验 Origin，登录接口不开放跨站。服务端存会话随机值摘要和 CSRF 摘要，比较走成熟库/恒定时间接口。令牌和 Cookie 从日志中删去。

Bearer 令牌至少 32 随机 bytes，数据库只保存摘要、可展示前缀、权限、允许路径前缀和到期日。前缀按完整路径段比较，例如 `general/win/` 不能命中 `general/windows/`。停用用户、修改 auth_version、吊销 token 对后续请求立即生效；长上传每至多 5 秒及最终提交前复核。已交给 Nginx 的现有下载可能继续完成，不能承诺吊销能收回已发字节。

## 2. 端点目录

| 方法 / 路径（管理域名） | 权限 | 结果 |
| --- | --- | --- |
| GET `/health/live` | 无 | 200，仅进程存活，不公开版本/配置 |
| GET `/health/ready` | 本机/监控 | DB、数据盘可读、配置检查；异常 503 |
| POST `/auth/login` | 无、限速 | 建会话，返回 user + csrfToken |
| POST `/auth/logout` | 会话 + CSRF | 204，撤销当前会话 |
| GET `/auth/me` | 会话 | 用户、角色、csrfToken |
| PUT `/auth/password` | 会话 + 当前密码 | 更新密码，撤销其他会话 |
| GET `/capabilities` | 登录 | 文件上限、块大小、并发、允许制品路径 |
| GET `/workspaces` | 会话 | 空间列表、根节点和下载策略 |
| POST `/workspaces` | admin / maintainer + CSRF | 创建空间，可设置 visibility、slug、限速和 IP 黑名单，201 |
| PATCH `/workspaces/:id` | admin / maintainer + CSRF | 修改空间设置，要求 expectedRevision |
| POST `/workspaces/:id/download-tokens` | 会话 + CSRF | 创建文件级或空间级下载令牌，明文只返回一次，201 |
| GET `/workspaces/:id/download-tokens` | 会话 | 下载令牌列表，viewer 仅自己创建的记录 |
| DELETE `/workspaces/:id/download-tokens/:tokenId` | 会话 + CSRF | 撤销，viewer 仅自己的令牌，204 |
| GET `/files?parentId=root&cursor=...` | file:read | 文件夹/文件分页 |
| GET `/files/search?q=...&cursor=...` | file:read | 限制在团队空间内搜索 |
| POST `/folders` | file:write | 建目录，201 |
| PATCH `/files/:id` | file:write | name / parentId / expectedRevision |
| DELETE `/files/:id` | file:delete | 普通文件入回收站；大目录 202 job |
| GET `/files/:id/content`、HEAD | 公开空间匿名；私有需凭据 | 兼容登录/Bearer/下载令牌，应用空间 IP 和限速策略后交给 Nginx |
| GET `/trash` | file:read | 已删除分组 |
| POST `/trash/:id/restore` | file:write | 恢复，处理冲突后完成 |
| DELETE `/trash/:id` | admin | 永久清理，受引用保护 |
| POST `/uploads` | file:write / artifact:write | 创建分片会话，201 |
| GET `/uploads/:id` | 会话拥有者 / admin | 状态、已收到块、过期时间 |
| PUT `/uploads/:id/parts/:index` | 同上 | 原始块 bytes |
| POST `/uploads/:id/complete` | 同上 | 202，同一 job 或已完成回执 |
| DELETE `/uploads/:id` | 同上 | 取消并安排清理 |
| GET `/jobs/:id` | 任务拥有者 / admin | 状态、进度、结果；禁止读取其他人秘密 |
| POST `/artifacts/batches` | artifact:write | 创建批次/导入允许的本地元数据 |
| GET `/artifacts/batches`、GET `/:id` | artifact:read | 批次与 items |
| POST `/artifacts/batches/:id/verify` | artifact:write | 本地摘要 + 可选指定公开来源校验 job |
| PUT `/artifacts/batches/:id/protection` | admin | 保护或解除保护，带理由 |
| GET `/artifacts/assets` | artifact:read | key、状态、摘要、引用、URL |
| POST `/artifacts/assets/:id/retire` | admin | 保护检查、410 墓碑 |
| POST `/artifacts/assets/:id/restore` | admin | 只恢复同一内容、重新验证 |
| GET `/metrics/summary?from=...&to=...&tz=Asia/Shanghai` | metrics:read | 时区汇总、采集水位 |
| GET `/metrics/objects` | metrics:read | 按实际发送 bytes 排序 |
| GET `/audit` | admin | 审计分页 |
| GET/POST/PATCH `/users...` | admin | 账号管理，无公网注册 |
| GET/POST `/tokens`、DELETE `/tokens/:id` | admin | 创建一次性显示明文、吊销 |
| GET/PUT `/settings` | admin | 非秘密设置与 expectedRevision |
| POST `/maintenance/backups` | admin | 202 备份 job，不返回公开下载地址 |

表中 scope 是能力名；用户角色映射为 scope，服务令牌只拿明确授予的 scope。`users...` 正式实现需细化为 GET `/users`、POST `/users`、PATCH `/users/:id`；不提供删除最后一个 admin 的操作。

`GET /workspaces` 返回 `items`，每项包含 `id`、`name`、`rootId`、`revision`、`createdAt`、`updatedAt`、`visibility`、`slug`、`downloadRateLimit`、`blockedIps`、`policyVersion` 和 `downloadBaseUrl`。空间名称先 trim，再使用 NFC 和大小写去重规则；重名返回 409。

创建示例：`{"name":"项目资料","visibility":"private","slug":"project-files","downloadRateLimit":0,"blockedIps":[]}`。除 name 外均可省略：visibility 默认 private，slug 根据名称生成，downloadRateLimit 默认 0，blockedIps 默认空数组。PATCH 接受相同设置字段及必须的 `expectedRevision`，例如 `{"visibility":"public","expectedRevision":1}`。只修改 name 时保留原 slug；slug 唯一且按 URL 单段规则校验，主动修改后旧地址不重定向。

`downloadRateLimit` 为每个下载请求/连接的 bytes/s，0 表示不限速，不是空间合计带宽。`blockedIps` 接受合法 IPv4、IPv6 或 CIDR，最多 200 条。visibility 切换在同一事务递增独立的 policyVersion 并撤销旧下载令牌；再次切换回来不会使旧令牌恢复。

文件列表、搜索和回收站接受 `workspaceId`；未传时兼容默认空间 `default`。文件写入和上传使用所选空间的实际 `rootId` / `parentId`，服务端检查节点归属，拒绝跨空间移动和恢复。旧服务令牌的文件路径授权限定在默认空间，公开制品保持全局路径规则。

## 3. 分片上传详细流程

文件列表与单文件详情返回可选 `publicUrl`。只有该 node 显式绑定、内容匹配且状态为 ready 的公开制品才返回公开下载地址；普通文件和 retired 映射返回 null。不会仅凭 blob 去重关系公开另一个私有 node 的 URL；服务令牌仍受路径前缀限制。

普通文件另外返回 `downloadUrl` 和 `downloadRequiresToken`。downloadUrl 是当前友好 URL，不含令牌；downloadRequiresToken 表示通过该地址下载是否需要专用下载令牌。普通文件界面的复制地址操作使用这组字段，publicUrl 保留用于独立制品业务。

创建请求：

```json
{
  "target": {"kind":"file","parentId":"root","name":"client-backup.zip"},
  "size": 10485760,
  "sha256": "<可选，完整文件的64位小写十六进制摘要>"
}
```

响应 data：`id`、`chunkSize:8388608`、`partCount:2`、`maxConcurrency:3`、`expiresAt`、`receivedParts:[]`。前端读取 capabilities 和响应，不用各页自设常量。完整摘要可在 Web Worker 中增量计算，不能用一次 `arrayBuffer()` 读取整个 8 GiB 文件。

制品 target 改为 `{"kind":"artifact","objectKey":"general/win/ui-1797843319313.zip","batchId":"uuid"}`，要求 expected SHA-256，若来自已有清单还带对应预期长度和可选 SHA-512。服务端先查 token 的品牌/平台前缀权限。

索引从 0 开始，`partCount=ceil(size/chunkSize)`；末块为剩余长度。零字节普通文件 `partCount=0`，直接 complete；公开制品不允许零字节。

块请求带 `Content-Length`、`Content-Type: application/octet-stream` 和 `X-Part-SHA256`。服务端实际流计算摘要并硬限制长度；中断不登记 received。收到同一块相同内容返回 200，首次成功 201，不同内容返回 409 `PART_CONFLICT`。不能仅凭前端摘要跳过读取新上传块。

GET 会话返回 `receivedParts` 及每块摘要。浏览器刷新后可从 IndexedDB 恢复会话 ID，但必须让用户重新选原文件，并核对大小、完整摘要或逐块摘要，不能仅凭文件名/lastModified 续接另一份文件。会话属主、token、到期状态每次复核。

complete 只入队，不阻塞整个合并过程。响应 202 `{"jobId":"uuid","uploadId":"uuid"}`；轮询 jobs 使用 1/2/5 秒退避。完成后 receipt 包括 nodeId/assetId、size、sha256、publicUrl（如有）。重复 complete 返回同一回执。

上传取消使用 AbortController 终止前端流，再 DELETE 会话。服务端取消未持久化临时文件并释放预留，已完成的文件不因晚到 cancel 删除。

## 4. 兼容现有发布脚本的原始 PUT

路径示例：`PUT https://download.example.com/zhangyuge/win/ui-1797843319313.zip`。

必须带 `Authorization: Bearer <token>`、`If-None-Match: *`、正确 `Content-Length`，body 是文件原始 bytes。`Content-Type: application/octet-stream` 与现有脚本一致。**不是 multipart，不是 JSON，也不能要求先建立浏览器分片会话。** 2 GiB 上限适用于原始制品 PUT，超出返回 413。

| 场景 | HTTP | 处理 |
| --- | ---: | --- |
| 新 key 验证并持久化成功 | 201 | 返回 receipt，后续匿名 GET 立刻可读 |
| key 已存在（含 retired） | 412 | 不改 bytes，不覆盖；脚本会再完整回读核对 |
| 缺少 If-None-Match 条件 | 428 | 明确要求安全的创建条件 |
| 缺少长度 | 411 | 不接受未知大小原始 PUT |
| 错误长度/中断 | 400 或连接中止 | 不产生公开引用 |
| 无权写该前缀 | 403 | 在写磁盘前拒绝 |
| 超限/磁盘保护 | 413 / 507 | 保留旧文件，清理临时文件 |

首次 PUT 在断线前可能已经提交成功。重试遇到 412 后，脚本通过长度和完整摘要识别同一内容，属于安全恢复。不同内容占用了同 key 时必须停止并换修订号，不能提供“强制覆盖”。退役 key 的回读为 410，脚本会停止，不能用 PUT 自动复活。

前置条件检查和最终 DB 唯一约束都要存在；两个并发上传同 key 只能一个 201，另一个 412。Node 在返回 201 前必须完成 fsync 和 DB 提交。早期拒绝大 body 要终止/关闭流，避免无限后台消耗带宽；Nginx 对该路由关闭请求缓冲，设置 HTTP/1.1 并禁止代理重试。

## 5. 下载响应

本节表格的固定 ready/retired key 指公开制品协议。普通空间文件提供 GET/HEAD `/d/:slug/*`：逐段只解码一次、按空间内存活节点查找，不提供匿名目录列表；中文和空格必须按每个段进行 URL 编码，不把编码斜杠作为目录分隔符。

公开空间无需 Cookie、Referer 或令牌即可下载具体文件；私有空间要求专用下载令牌，通过查询参数 `token` 或 `Authorization: Bearer` 二选一，浏览器登录 Cookie 本身不能授权新的 `/d/` 私有路径。旧 `/api/v1/files/:id/content` 在私有空间继续兼容团队登录和原文件服务令牌，并支持专用下载令牌。新旧入口执行相同 IP/限速策略。

空间下载均返回 `Cache-Control: private, no-store`、附件 disposition 和 nosniff，`X-Accel-Limit-Rate` 为配置的每连接 bytes/s，0 表示不限。Nginx 发送实际字节并处理 HEAD、Range 和条件请求；不得让静态目录绕过授权和访问限制。空间变为私有不会撤销原 `/<objectKey>` 公开制品，也不会触发制品退役或 GC。

专用下载令牌创建示例：

```json
{"label":"交付给测试人员","nodeId":"<文件ID>","expiresInSeconds":86400}
```

POST `/workspaces/:id/download-tokens` 返回 `{"id":"<令牌ID>","token":"<仅本次显示的下载令牌>","expiresAt":"<ISO时间>","url":"https://download.example.com/d/project-files/client.zip?token=<下载令牌>"}`。示例均为占位符。nodeId 指定单个文件，默认有效 24 小时；省略时为整个空间范围，默认 7 天。有效期允许 60 秒至 30 天。viewer 只能创建自己可读的指定文件令牌，admin/maintainer 可以创建空间令牌。空间令牌返回根前缀及 token，具体文件需拼接相对路径；根地址不提供目录浏览。

GET 下载令牌列表只返回 id、label、nodeId、ownerId、createdAt、expiresAt、revokedAt 和 active，不返回明文或摘要。只读账号只能管理自己的记录，写入角色可以管理空间内全部下载令牌。下载逐次检查 token 范围、到期/撤销、账号停用/auth_version 和空间 policyVersion；完整链接和原始凭据不进入审计或访问日志。令牌撤销、可见性切换和备份恢复均使旧凭据失效；已开始的 Nginx 响应可能继续完成。

IP 黑名单按可信的 request.ip 匹配。普通 Cloudflare 共享代理尚未完成本站专属 mTLS 或等价回源认证时，代理入口标记 `unverified-proxy`；黑名单非空的下载返回 503 `CLIENT_IP_UNVERIFIED`，空黑名单仍正常下载。应用不通过信任任意原始 XFF/CF 请求头来绕过该状态。命中已确认的 IP 黑名单返回 403 `IP_BLOCKED`。

| 请求 | 必须行为 |
| --- | --- |
| GET ready key | 200、正确完整 Content-Length、原 bytes |
| HEAD ready key | 与 GET 对应的元数据，无 body |
| Range `bytes=0-0` | 206、Content-Length=1、Content-Range=`bytes 0-0/总长` |
| Range `bytes=100-`、`bytes=-1024` | 合法单段范围按 HTTP 语义响应 |
| 超出总长的单段范围 | 416、Content-Range=`bytes */总长` |
| If-Range 不匹配 | 正常完整 200，由 Nginx 决定 |
| If-None-Match 命中 | 304，无文件 body |
| retired / 不存在 | 410 / 404，`Cache-Control: no-store` |
| 内部 `/_blob/...` 外部访问 | 404，不泄露物理文件 |
| 不允许的方法 | 405、适当 Allow，禁止 DELETE/POST 公共变更 |

当前客户端不使用 multipart ranges。模板设 `max_ranges 1`：超过限制时 Nginx 可能忽略 Range 而返回 200，而不是自动返回 416；测试应按此约定判断。不能把所有不带 206 的多段请求都当缺陷。

下载默认 `application/octet-stream` 或准确归档 MIME、`Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`。不启用 gzip/Brotli 或 WAF 内容改写。默认无 CORS；后台复制 URL 和浏览器导航下载无需跨域 JS。若以后增加跨域 JS 读取，单独限定 Origin 和暴露 Range 元数据，不能开放携带凭据的 `*`。

## 6. 批次导入和公开校验

创建批次接受 `{revision,target,items:[{objectKey,role,size,sha256,sha512?,required}]}`。可以粘贴/上传本地 `batch.json` 及受支持的 `ui.json/desktop.json`，仅解析白名单字段；`batch.json` 的 foundations 不含完整摘要时，必须补充原签名清单或本地制品摘要。单靠文件名或 size 不标为校验通过。

导入元数据不是重新签名。网盘计算所得摘要只证明存储内容；客户端仍按原公钥验证原清单。若网盘实现清单验签，必须使用维护库和明确配置的公钥版本，不把上传者提供的任意公钥当信任根。

Web 的“本地校验”不产生公网回读；“公开校验”会消耗出口，开始前展示预估字节，记录 runId、来源和校验模式。远端来源只能从管理员预配置列表选择，不能接受任意 URL、用户信息、重定向或私网地址。完整回读与 Range 小样明确分开显示。

## 7. 错误码和重试

通用：`UNAUTHENTICATED` 401、`FORBIDDEN` 403、`NOT_FOUND` 404、`REVISION_CONFLICT` 409、`RATE_LIMITED` 429、`INSUFFICIENT_STORAGE` 507、`STORAGE_UNAVAILABLE` 503。

文件：`INVALID_NAME` 400、`NAME_CONFLICT` 409、`INVALID_PARENT` 409、`FILE_REFERENCED` 409、`KEY_RETIRED` 410、`KEY_EXISTS` 412、`PRECONDITION_REQUIRED` 428。

空间下载：`DOWNLOAD_TOKEN_REQUIRED` 401、`DOWNLOAD_TOKEN_INVALID` 401、`AMBIGUOUS_CREDENTIALS` 400、`IP_BLOCKED` 403、`CLIENT_IP_UNVERIFIED` 503、`INVALID_SLUG` 400、`INVALID_IP_RULE` 400、`INVALID_RATE_LIMIT` 400。代理 IP 未验证属于部署状态，需要修正回源配置，不应无限重试下载。

上传：`UPLOAD_EXPIRED` 410、`PART_CONFLICT` 409、`SIZE_MISMATCH` 422、`HASH_MISMATCH` 422、`UPLOAD_TOO_LARGE` 413、`UPLOAD_BUSY` 409。

只对网络断开、408、429、502/503/504 做有上限的退避。429 尊重 Retry-After；401/403/409/412/422 要按协议处理，不盲目重试。修改操作状态未知先查询会话/job/目标，再决定重发。普通创建操作的 Idempotency-Key 绑定 actor、路由和请求摘要，重复不同内容返回 409，持久化 24 小时；令牌明文不存入幂等回执。
