@echo off
chcp 65001 >nul
title PBZ Shoulai Mod Uninstaller
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1"
if errorlevel 1 (
  echo.
  echo Uninstall failed, see the message above.
)
echo.
pause
