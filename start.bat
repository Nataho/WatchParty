@echo off
setlocal
title Watch Party Server
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is required but was not found.
  echo Install it from https://nodejs.org/ and run this file again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo.
  echo Installing dependencies for the first run...
  echo.
  call npm install
  if errorlevel 1 (
    echo.
    echo npm install failed. Check your internet connection and try again.
    echo.
    pause
    exit /b 1
  )
)

if not exist "videos" mkdir "videos"
if not exist "data" mkdir "data"

echo.
echo Starting Watch Party...
echo.
node server.js

echo.
echo The server stopped.
pause
