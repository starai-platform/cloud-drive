@echo off
setlocal
chcp 65001 >nul
title Cloud Drive - Windows Local
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js 24 is required: https://nodejs.org/en/download
    pause
    exit /b 1
)
node.exe "%~dp0scripts\start-windows.mjs" %*
set "launcher_exit=%errorlevel%"
if not "%launcher_exit%"=="0" (
    echo.
    echo Cloud Drive could not start. Please check the error above.
    pause
)
exit /b %launcher_exit%
