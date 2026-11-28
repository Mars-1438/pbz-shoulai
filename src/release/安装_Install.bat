@echo off
chcp 65001 >nul
title PBZ Shoulai Mod Installer
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if errorlevel 1 (
  echo.
  echo Install failed, see the message above.
)
echo.
pause
