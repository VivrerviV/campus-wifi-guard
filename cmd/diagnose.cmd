@echo off
chcp 65001 >nul
cd /d "%~dp0.."
where python.exe >nul 2>nul
if errorlevel 1 (
  py.exe -3 "%~dp0..\monitor_daemon.py" --dry-run
) else (
  python.exe "%~dp0..\monitor_daemon.py" --dry-run
)
echo.
pause