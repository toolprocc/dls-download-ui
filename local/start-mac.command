#!/bin/bash
cd "$(dirname "$0")"
export DLS_AUTOSTOP=1
if command -v node >/dev/null 2>&1; then node app/server.mjs
else echo "未找到 Node.js，请先到 https://nodejs.org 安装 LTS 版，再双击本文件。"; read -p "按回车关闭"; fi
