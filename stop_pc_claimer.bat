@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

echo Stopping Meteor Wallet Local PC Claimer, batch watchdog, and SSH tunnel...
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'cmd.exe' -and $_.CommandLine -match 'start_pc_claimer') -or ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'index\.js') -or ($_.Name -eq 'ssh.exe' -and $_.CommandLine -match '8787:127\.0\.0\.1:8787') -or ($_.Name -eq 'powershell.exe' -and $_.CommandLine -match '8787:127\.0\.0\.1:8787') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo Stopped cleanly.
