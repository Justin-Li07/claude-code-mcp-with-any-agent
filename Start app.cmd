@echo off
rem Double-click this file to start the app. Keep the window open while you use it.
setlocal
title Agent hub
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed, and the app needs it.
  echo Install the "LTS" version from https://nodejs.org, then double-click this file again.
  echo.
  pause
  exit /b 1
)

node "%~dp0scripts\start.mjs" %*
if errorlevel 1 (
  echo.
  echo Press any key to close this window.
  pause >nul
  exit /b 1
)
endlocal
