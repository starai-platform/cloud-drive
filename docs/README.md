# 文档索引

首次使用先看根目录 [README](../README.md)。Windows 用户可直接阅读 [一键启动](13-windows-local.md)。

| 目标 | 文档 |
| --- | --- |
| 本地使用与上传 | [运行命令](12-implementation.md)、[Windows 启停](13-windows-local.md)、[批量上传和 URL](14-file-experience.md)、[多个空间](15-workspaces.md) |
| 下载与访问限制 | [公开/私有空间、友好 URL、下载令牌、限速和 IP 黑名单](17-workspace-downloads.md) |
| 理解功能与页面 | [产品需求](02-product-requirements.md)、[Web 管理界面](06-web-management.md) |
| 开发与接口 | [架构](03-architecture.md)、[数据模型](04-data-model.md)、[API 契约](05-api-contract.md)、[开发与验收](10-development-and-acceptance.md) |
| 单域名部署 | [Ubuntu 24.04 / aaPanel 单域名完整步骤](16-aapanel-single-domain.md) |
| 双域名部署 | [Ubuntu 24.04 / aaPanel 双域名完整步骤](08-aapanel-ubuntu24-deployment.md) |
| 客户端接入 | [更新接入与迁移](07-update-integration.md) |
| 维护与排查 | [运维与成本](09-operations-and-cost.md)、[决策与参考](11-decisions-and-references.md) |
| 提交 GitHub | [协作与排除规则](../CONTRIBUTING.md) |

`images/` 只保存经过挑选的测试示例图。测试运行时的截图、trace、视频和报告写入忽略的 `test-results/` 或 `playwright-report/`，不会覆盖文档图片。

`local/` 保存原维护者的本机审计、制品清单和执行日志，可能包含真实路径及环境信息，已排除提交；全新克隆不需要该目录。文档校验脚本可自动创建其中的报告目录。

旧版生成目录 `evidence/` 同样被排除；需要发布的示例图统一保存在 `images/`。
