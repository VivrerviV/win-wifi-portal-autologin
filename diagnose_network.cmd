@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PY_EXE="
where python >nul 2>nul && set "PY_EXE=python.exe"
if not defined PY_EXE for /d %%D in ("%ProgramFiles%\Python*") do if exist "%%D\python.exe" set "PY_EXE=%%D\python.exe"
if not defined PY_EXE (
  echo Python 3 not found. Please install Python 3 and add it to PATH.
  pause
  exit /b 1
)
"%PY_EXE%" "%~dp0monitor_daemon.py" --dry-run
echo.
pause