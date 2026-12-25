@echo off
chcp 65001 >nul
title DLS 下载器
cd /d "%~dp0"
set DLS_AUTOSTOP=1
"runtime\node.exe" "app\server.mjs"
pause
