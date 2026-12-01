@echo off
setlocal
chcp 65001 >nul

:: ================= CONFIGURATION =================
set SERVER_IP=YOUR_SERVER_IP_HERE
set USER=root
set REMOTE_DIR=/root/meteorwalletclaimer
:: =================================================

echo ==========================================
echo Deploying and Starting on Server: %SERVER_IP%
echo ==========================================

if "%SERVER_IP%"=="YOUR_SERVER_IP_HERE" (
    echo [WARNING] PLEASE EDIT THIS FILE AND SET YOUR SERVER_IP!
    echo Right-click server_start.bat -^> Edit
    pause
    exit /b
)

echo.
echo [1/3] Transferring files to server...
ssh %USER%@%SERVER_IP% "mkdir -p %REMOTE_DIR%"
scp package.json index.js Dockerfile .env .dockerignore settings.json start_docker.sh stop_docker.sh %USER%@%SERVER_IP%:%REMOTE_DIR%

echo.
echo [2/3] Transferring folders...
scp -r utils scripts %USER%@%SERVER_IP%:%REMOTE_DIR%

echo.
echo [3/3] Starting Bot on Server...
ssh %USER%@%SERVER_IP% "cd %REMOTE_DIR% && chmod +x start_docker.sh stop_docker.sh && ./start_docker.sh --build"

echo.
echo ==========================================
echo Deployment and Start Complete!
echo ==========================================
pause
