@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node.exe"
echo Running WiFi portal auto-login check once...
echo.
"%NODE_EXE%" "%~dp0auto_login.js" --once
echo.
echo Exit code: %ERRORLEVEL%
pause