@echo off
setlocal
chcp 65001 >nul
if errorlevel 1 (
  echo Failed to switch the console to UTF-8.
  pause
  exit /b 1
)
rem Usage: start.bat [app^|headless^|probe]   (default: app)
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found. Install it from https://nodejs.org/ and try again.
  pause
  exit /b 1
)

if not exist "node_modules\electron\package.json" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

set "MODE=%~1"
if "%MODE%"=="" set "MODE=app"

if /i "%MODE%"=="app" (
  call npm start
) else if /i "%MODE%"=="headless" (
  call npm run headless
) else if /i "%MODE%"=="probe" (
  call npm run probe
) else (
  echo Unknown mode "%MODE%". Use: app, headless or probe.
  exit /b 1
)

if errorlevel 1 pause
endlocal
