@echo off
set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo Installing dependencies...
  call npm install
)
start "" /B "node_modules\electron\dist\electron.exe" .
