@echo off
setlocal
cd /d "%~dp0bridge"

where node >nul 2>nul
if errorlevel 1 (
    echo Node.js was not found. Please install the LTS version from https://nodejs.org and run this file again.
    pause
    exit /b 1
)

echo Starting the MSFS bridge in this window (for troubleshooting).
echo Start Microsoft Flight Simulator and load a flight. Press Ctrl+C to stop.
echo.
node bridge.mjs
pause
