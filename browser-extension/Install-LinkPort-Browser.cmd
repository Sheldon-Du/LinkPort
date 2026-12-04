@echo off
setlocal
set "HOST=%~dp0..\LinkPort.Native.exe"
if not exist "%HOST%" set "HOST=%~dp0LinkPort.Native.exe"
if not exist "%HOST%" (
  echo LinkPort.Native.exe was not found. Keep the browser folder next to LinkPort.exe.
  pause
  exit /b 1
)
"%HOST%" --register
set "RESULT=%ERRORLEVEL%"
pause
exit /b %RESULT%
