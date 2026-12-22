@echo off
setlocal
chcp 65001 >nul
title Cloud Drive - Stop Local
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js 24 is required to stop the local launcher.
    pause
    exit /b 1
)
node.exe "%~dp0scripts\start-windows.mjs" --stop
set "launcher_exit=%errorlevel%"
if not "%launcher_exit%"=="0" pause
exit /b %launcher_exit%
