@echo off
setlocal
chcp 65001 >nul
where.exe node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js 22 or later is required. Install it from https://nodejs.org/ and run this file again.
  pause
  exit /b 1
)
node.exe "%~dp0local-helper\setup.mjs" %*
set "setup_exit=%errorlevel%"
pause
exit /b %setup_exit%
