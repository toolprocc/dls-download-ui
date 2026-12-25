#!/bin/bash
cd "$(dirname "$0")"
export DLS_AUTOSTOP=1
if command -v node >/dev/null 2>&1; then node app/server.mjs
else echo "未找到 Node.js，请先安装 Node.js 18+（https://nodejs.org），再运行本脚本。"; fi
