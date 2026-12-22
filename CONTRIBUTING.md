# 提交与协作

使用 Node 24、npm 11.16 或更高版本，运行 `npm ci`。启动方式见 [README](README.md)，公共文档见 [文档索引](docs/README.md)。

## 仓库目录

| 路径 | 用途 | 提交 |
| --- | --- | --- |
| `apps/`、`packages/` | API、Web、共享契约源码 | 是，排除各自的依赖和 `dist/` |
| `database/` | 正式迁移与设计参考 SQL | 是 |
| `deploy/` | Nginx、systemd、日志轮转模板 | 是，保持示例值 |
| `scripts/`、`tests/` | 启动、维护、校验脚本及测试 | 是 |
| `docs/`、`docs/images/` | 公共说明和精选测试示例图 | 是，排除 `docs/local/` |
| `.env.example`、配置文件、`package-lock.json` | 可复现构建与环境示例 | 是 |
| `data/`、`storage/`、`backups/`、`logs/` | 用户文件、数据库、备份、日志 | 否 |
| `.env`、`.env.*`、私钥和证书 | 本机配置与凭据 | 否，只有 `.env.example` 例外 |
| `.tools/`、`node_modules/`、`dist/` | 下载工具、依赖、构建产物 | 否 |
| `docs/local/`、`test-results/`、`playwright-report/` | 本机审计和自动生成报告 | 否 |

自定义数据目录应放在仓库之外。如果曾误把数据暂存，用 `git restore --staged -- "具体路径"` 撤销暂存，保留本机文件；初始提交尚未建立时可用 `git rm --cached -- "具体文件"`。不要用 `git clean` 整理用户数据。

## 提交前检查

```powershell
npm run build
npm run typecheck
npm run lint
npm test
python scripts/verify-docs.py
npm run check:repo
git add --all
npm run check:repo -- --staged
git diff --cached --check
git diff --cached --stat
```

涉及下载、一键启动或页面流程时，另运行 `npm run test:http`、`npm run test:windows`、`npm run test:e2e`。这些检查依赖 Nginx 或浏览器，安装说明见 README。

`check:repo` 检查待提交候选文件；加 `--staged` 时读取 Git 暂存区内容，防止工作区已删掉的凭据仍留在暂存区。它检查忽略文件、数据库、私钥、部分常见令牌特征和超过 50 MiB 的文件，仅报告文件名和问题类型。它不能发现所有敏感内容，仍需人工阅读差异；二进制发布包应放在制品存储或 GitHub Releases。

确认暂存内容后，按自己的 GitHub 仓库设置 remote，再提交和推送。项目不会自动创建远程仓库、提交或推送。

## 迁移与换行

已应用的 `database/migrations/*.sql` 不可修改，包含空白和换行。数据库保存迁移摘要，Windows 与 Linux 必须读取同一组字节；修正或扩展结构时新增迁移。

`.gitattributes` 让常规文本使用 LF，Windows 启动脚本使用 CRLF；SQL 迁移禁用 Git 文本转换。不要对迁移运行自动格式化或 `git add --renormalize`。`schema.reference.sql` 是设计参考，正式升级以迁移文件为准。

当前仓库未附授权许可证；发布到公开仓库前，应由项目所有者确认源码与示例图片的发布权利，并选择需要的许可证。
