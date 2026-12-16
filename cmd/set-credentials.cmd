@echo off
chcp 65001 >nul
cd /d "%~dp0.."
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0..\scripts\Set-Credentials.ps1"
echo.
pause