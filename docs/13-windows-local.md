# Windows 本地一键启动

双击项目根目录的 [启动云盘.cmd](../启动云盘.cmd)。需要已安装 Node.js 24 和 npm ≥ 11.16，首次安装项目依赖和下载 Nginx 时需要联网，不需要管理员权限。

脚本会检查环境和端口、按锁文件安装依赖、构建、初始化独立本地数据库、检查存储，再启动 API 与 Nginx 并打开浏览器。源码和依赖未变化时复用已完成的安装与构建结果。

第一次运行按窗口提示设置管理员账号和密码。密码隐藏输入两次，至少 12 个字符；没有默认密码。以后双击会直接启动。运行中保留启动窗口，双击 [停止云盘.cmd](../停止云盘.cmd) 或在启动窗口按 Ctrl+C 停止。

| 项目 | 默认位置 |
| --- | --- |
| 管理页面 | `http://127.0.0.1:7311` |
| 本地制品下载 | `http://127.0.0.1:7312` |
| API（内部使用） | `127.0.0.1:7310` |
| 本地账号、文件、备份 | `data/windows-local/` |
| 本地访问日志、Nginx 配置 | `data/windows-local/.windows-runtime/` |
| 工具缓存、启动记录 | `.tools/` |

监听仅限本机回环地址。此入口使用独立的本地配置和开发 Cookie，不读取根 `.env`，不会将生产 HTTPS 配置改为 HTTP。停止不会删除账号、文件或备份。再次双击不会重复启动，也不会结束其他程序。

本地 Nginx 提供真实文件下载、HEAD 和单段 Range；不需要另外安装系统 Nginx。缺少组件时从 [Nginx 官方下载](https://nginx.org/en/download.html) 获取固定 1.30.9 Windows 包，核对已固定的归档及程序 SHA-256 后运行。Windows 模式不使用 Linux 的 `disable_symlinks` 指令，不代替 Ubuntu 部署验收。

可在项目目录的 PowerShell 使用：

```powershell
# 只检查 Node/npm 及默认端口，不创建账号或启动服务
node scripts/start-windows.mjs --check

# 自定义一组连续端口：API 7410、管理 7411、下载 7412
node scripts/start-windows.mjs --port 7410

# 自定义数据目录，不自动打开浏览器
node scripts/start-windows.mjs --data-dir "D:\Cloud Drive Data" --no-open

# 依赖或构建缓存损坏时重新安装和构建
node scripts/start-windows.mjs --repair

# 停止本项目的一键启动实例
node scripts/start-windows.mjs --stop
```

默认保留至少 1 GiB 或磁盘总量 5% 的可用空间，取较大者。需要调整本地保护线时，在启动前设置 `CLOUD_DRIVE_LOCAL_MIN_FREE_BYTES` 或 `CLOUD_DRIVE_LOCAL_MIN_FREE_PERCENT`。生产配置仍按原部署文档使用。

`--data-dir` 不能指向 `apps/web/dist` 及其子目录，以免将私有数据库放进静态站点。

端口被其他程序占用时，脚本会显示具体端口并退出；不会自动结束占用程序。安装/构建/迁移失败时窗口保留错误信息，修复后重新双击即可。本地运行日志可能包含文件路径和文件名，请按团队资料妥善保管。

## 本机验证

2026-12-22 在 Windows x64、Node 24.16.0、npm 11.16.0、Nginx 1.30.9 上完成：

- `启动云盘.cmd --check` 通过；首次管理员创建在交互终端实测通过，两次密码输入均隐藏。
- 固定归档校验和 PowerShell 解压安装实测通过。
- `npm run test:windows` 的 5 项真实集成测试通过，覆盖中文/空格数据目录、管理页及登录、私有上传下载/Range、匿名制品不可覆盖、重复启动和停止后数据保留、静态目录保护。
- API 类型检查、ESLint 和文档校验通过。停止后启动进程正常退出，测试服务均已停止。

本地工具缓存和隔离测试数据由 `.gitignore` 排除，停止服务不会删除这些目录，也不会删除账号或上传文件。
