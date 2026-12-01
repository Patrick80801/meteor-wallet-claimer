@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title Meteor Wallet Claimer

powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue) { exit 1 }"
if errorlevel 1 (
    echo Meteor Wallet Claimer is already running on port 8787.
    exit /b 0
)

echo ====================================================
echo   Meteor Wallet Harvest Moon - Local PC Claimer
echo ====================================================
echo Auto-reconnecting SSH bridge tunnel is managed automatically.
echo Keep this window open (or minimized) for 24/7 claiming and Mini App sync.
echo.

:loop
node index.js
echo.
echo [Claimer exited at %TIME%] Restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop
