# 07 客户端接入、迁移与回滚

## 1. 集成原则

客户端和 dyuapp 的更新签名、安全校验、版本解析继续沿用；Cloud Drive 只承接可信文件的上传、管理、存储和分发。域名切换不等于签名清单切换。此次文档交付没有实际修改任何生产配置。

新下载来源必须是 HTTPS 根地址，例如 `https://download.example.com`。不能填管理站 `/api`、子目录、账号密码、临时查询参数或 VPS IP。云盘 API 端口无需向客户端开放。

## 2. 路径对应

| 本地来源 | 新站公开 URL |
| --- | --- |
| `release/upload/general/win/ui-<revision>.zip` | `https://download.example.com/general/win/ui-<revision>.zip` |
| `release/upload/general/win/ui-<revision>-delta.zip` | 同目录同名，仅在真实生成时上传 |
| `release/upload/zhangyuge/win/<name>.exe` | `https://download.example.com/zhangyuge/win/<name>.exe` |
| `release/upload/zhangyuge/win/<name>.exe.blockmap` | 与 EXE 同来源、同目录 |
| `release/upload/general/mac/<name>.zip` | Mac 自动升级 ZIP |
| `release/upload/general/mac/<name>.zip.blockmap` | 对应差分索引 |
| `release/upload/general/mac/<name>.dmg` | Mac 手动安装入口 |

这些变量必须替换为实际文件名。不可上传为 `/release/upload/general/...`。服务端不重压缩 ZIP、不修改 EXE 签名、不做图片优化。

`ui.json`、`desktop.json`、`batch.json` 和 `update-shell.json` 不是匿名下载根目录中的公开制品。需要时仅通过登录后的元数据导入接口使用；私钥、签名证书、打包凭据永远留在受控签名机。

## 3. 正确迁移顺序

1. **先部署并验收新站。** 确认新域名证书、公开 GET/HEAD、Range、PUT 禁覆盖和日志统计。先使用离线自制 fixture，不上传真实私钥。
2. **建立保留清单。** 从 dyuapp 现有活跃/暂停发布、手动安装地址、受支持旧基础版整理所有仍需访问的 key。当前 `release/upload` 只包含最近批次，不能代替历史清单。
3. **优先从构建机/归档复制 bytes。** 它们已有本地副本，可避免为迁移再从 US3 出网。缺失时只按明确 key 从 US3 拉取一次并校验，估算这次迁移的出站量；不全桶盲目镜像。
4. **补齐历史差分索引。** 桌面差分会访问旧版本安装器对应 blockmap。迁移所有受支持基线的索引；缺失会增加完整下载概率。根据手动安装和回退需求决定保留旧完整包，不能只迁移最新版。
5. **在 dyuapp 新增来源但暂不设默认。** 保留 US3 和 BERA，确认最多 12 项限制。之后让签名机读取包含新来源的配置。
6. **按原流程生成新的签名清单。** UI 复用旧 ZIP 时，使用“编辑下次发布 → 复用此记录的 ZIP”及更高修订号；验证旧内容、品牌、目标版本和新来源。桌面包按现有构建/续签工具产生包含新来源的有效清单，不手工改 JSON。
7. **上传新清单需要的所有制品并公开校验。** 因新来源尚未为平台默认，操作 4 可能仍检查旧来源；先执行下文的显式新来源校验。
8. **导入 dyuapp 并小比例测试。** 使用后台模拟检查和受控测试设备验证所选来源；需要平台默认切换才能命中新来源时，在已镜像和已签署的前提下选择维护窗口操作。
9. **设新来源为默认，重新运行操作 4。** 验证每个目标输出实际新来源。若仍打印旧来源，检查清单是否包含新域名，不能据此认定新站已通过。
10. **在 dyuapp 依次放量。** 建议 5% → 20% → 100%，每步观察不同网络和系统。默认来源切换是全局设置，不是按品牌独立灰度；只有已经签过该来源的旧活跃清单可能同时切换，切换前需覆盖这些文件。
11. **旧来源保持可用。** 至少观察 30 天，再按支持版本和访问日志决定。30 天不是强制删包期限；仍有旧客户端依赖时继续保留。

## 4. 旧清单和客户端的区别

| 情形 | 结果 / 操作 |
| --- | --- |
| UI 清单含新来源且有匹配来源签名 | 后台可按默认项下发已有合法变体 |
| UI 清单不含新来源 | 继续旧地址，使用原签名机生成更高修订号清单 |
| 桌面清单含新来源、客户端支持来源切换 | 后台选择允许来源，安装器和 blockmap 同域 |
| 桌面清单不含新来源 | 无法只改后台强制迁移，重新生成合法清单或保留旧地址 |
| 旧客户端不支持来源切换 | 仍用原签名地址，必须保留，或安排合法客户端升级 |
| 某清单只有一个来源 | 无自动多来源容错保证 |

当前多个来源是**签名允许的可选择地址集合**，不能等同于“客户端测速、故障时自动轮询全部镜像”。网盘不新增未经验证的自动跨域重试。

## 5. 显式校验新来源

现有发布工具有 `--verify-cdn` 和 `--cdn-origin`。它核对本地有效清单和本地 bytes，并以明确 origin 验证清单来源；**不能把 `--cdn-origin` 当任意替换已签 URL 的开关**。

若清单是在新来源作为默认项时生成、其 URL 本来就是新来源，可以在客户端项目根目录运行：

```powershell
npm run update:publish -- --manifest release/import/general/win/ui.json --verify-cdn --cdn-origin https://download.example.com
```

如果需要在正式切默认之前验证，可在签名机使用受控的离线配置副本，把 `syncDownloadOrigins=false`、`cdnBaseUrl` 设为新来源，生成只用于预演的合法清单；不导入生产。正式发布重新按平台已保存的地址列表生成清单。也可对已经存在且签名有效的新来源 UI 清单变体作本地验证，禁止编辑 payload 后沿用旧签名。

无清单的基础 HTTP 验收可用离线 fixture 和 `curl`；它只验证传输，不代表清单签名与适配版本已验收。新站 Web 内的本地摘要核对同样不能代替最终发布校验。

## 6. 现有脚本直接上传

在签名机的安全环境注入 `CLIENT_UPDATE_CDN_TOKEN` 和 `CLIENT_UPDATE_ADMIN_TOKEN`。两个 token 分别属于云盘和 dyuapp，不混用；不要在 shell 命令、截图或此文档中填入明文。

```powershell
npm run update:publish -- --manifest release/import/general/win/ui.json --cdn-origin https://download.example.com --admin-url https://admin.example.com
```

前提：该清单的原 URL 就在新来源，且文件已经由签名流程生成。命令会授权 PUT、完整回读、再向 dyuapp 创建草稿；默认不放量。只有显式设置 `--rollout` 才会激活。生产使用前要核对实际后台来源，`admin.example.com` 是占位。

手动上传时加 `--skip-upload`，仍会公网完整回读。只想校验、不创建草稿时用 `--verify-cdn`；不要误把普通 publish 当只读检查。

## 7. 回滚

**仅回滚下载来源：** 先确认旧站存在相同 bytes、所有相关签名允许旧来源，再把 dyuapp 默认切回旧来源。客户端下次检查时选择合法来源；进行中的下载是否取消按现有客户端行为，不宣称瞬时切换。新站继续保留文件和日志供分析。

**撤回错误更新：** 在 dyuapp 暂停/撤回对应发布；网盘不能替代这一步。已经应用的版本不会因文件退役而自动降级。修复时按原规则提高修订号，桌面修复提高版本号，重新签名发布。

**新站服务回滚：** 保留 data、DB、密钥配置及代码前版。检查迁移兼容性，按备份恢复手册操作，不把旧空数据库覆盖现有库。不能为了修复连接问题直接重建存储。

## 8. 本项目未来改动的测试要求

只新增云盘来源、保持协议时，客户端原则上无需新增原始下载客户端或替换公共 transport。若确实改客户端更新逻辑，运行 `npm run test:client-updates` 并添加对应来源、Range、重试/缓存测试。

若改动触及用户提供的全局图片管线，必须额外按其 AGENTS.md 执行 `npm run test:image-pipeline` 和 `npm run frontend:build`；改 shared browser imports 或 frontend startup 再执行 `npm run test:client-dev-startup`。当前交付仅在独立目录写开发文档和参考模板，不触及这些逻辑。
