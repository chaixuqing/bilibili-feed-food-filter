@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 node，请先安装 Node.js 或把 node 加入 PATH
  pause
  exit /b 1
)

echo 启动 magpie CORS 代理：http://127.0.0.1:8790/v1  ->  http://127.0.0.1:3425
echo 关闭此窗口即停止代理。
node magpie-cors-proxy.js
pause