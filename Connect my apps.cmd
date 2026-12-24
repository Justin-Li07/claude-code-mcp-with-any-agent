@echo off
rem Double-click to let Claude Code and Codex use the hub. It asks before each change.
setlocal
title Connect my apps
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

node "%~dp0scripts\connect.mjs" %*
echo.
echo Press any key to close this window.
pause >nul
endlocal
