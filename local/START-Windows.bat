@echo off
chcp 65001 >nul
title DLS 下载器
cd /d "%~dp0"
set DLS_AUTOSTOP=1
"runtime\node.exe" "app\server.mjs"
if errorlevel 1 (
  echo.
  echo DLS 下载器异常退出，上面是错误信息。按任意键关闭窗口。
  pause >nul
)
exit /b 0
