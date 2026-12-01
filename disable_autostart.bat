@echo off
setlocal
chcp 65001 >nul
set "STARTUP_FILE=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Meteor Wallet Claimer.cmd"

if exist "%STARTUP_FILE%" (
    del /f /q "%STARTUP_FILE%"
    echo Removed Windows Startup auto-boot entry:
    echo "%STARTUP_FILE%"
) else (
    echo Windows Startup auto-boot entry was not present.
)
