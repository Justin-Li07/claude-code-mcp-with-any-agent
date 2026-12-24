@echo off
rem Double-click to connect your Grok Bots to the app. It asks before turning anything on.
setlocal
title Connect Grok Bot
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed, and this needs it.
  echo Install the "LTS" version from https://nodejs.org, then double-click this file again.
  echo.
  pause
  exit /b 1
)

node "%~dp0scripts\grok-connect.mjs" %*
echo.
echo Press any key to close this window.
pause >nul
endlocal
