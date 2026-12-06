@echo off
setlocal
cd /d "%~dp0"
call npm run card:studio
if errorlevel 1 pause
