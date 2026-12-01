@echo off
setlocal
chcp 65001 >nul
set "WORKDIR=%~dp0"
if "%WORKDIR:~-1%"=="\" set "WORKDIR=%WORKDIR:~0,-1%"
set "STARTUP_FILE=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Meteor Wallet Claimer.cmd"

(
    echo @echo off
    echo cd /d "%WORKDIR%"
    echo start "Meteor Wallet Claimer" /min cmd /c "start_pc_claimer.bat"
) > "%STARTUP_FILE%"

echo Enabled Windows Startup auto-boot:
echo "%STARTUP_FILE%"
