@echo off
setlocal
chcp 65001 >nul

:: ================= CONFIGURATION =================
set SERVER_IP=YOUR_SERVER_IP_HERE
set USER=root
set REMOTE_DIR=/root/meteorwalletclaimer
:: =================================================

echo ==========================================
echo Stopping Bot on Server: %SERVER_IP%
echo ==========================================

if "%SERVER_IP%"=="YOUR_SERVER_IP_HERE" (
    echo [WARNING] PLEASE EDIT THIS FILE AND SET YOUR SERVER_IP!
    echo Right-click server_stop.bat -^> Edit
    pause
    exit /b
)

echo.
echo Connecting to stop container...
ssh %USER%@%SERVER_IP% "cd %REMOTE_DIR% && chmod +x stop_docker.sh && ./stop_docker.sh"

echo.
echo ==========================================
echo Bot Stopped and Undeployed!
echo ==========================================
pause
