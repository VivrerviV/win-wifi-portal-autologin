@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0set_credentials.ps1"
if errorlevel 1 exit /b %errorlevel%
echo.
echo Credentials saved (DPAPI encrypted, current user only).
timeout /t 2 >nul