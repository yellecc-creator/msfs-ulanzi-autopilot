@echo off
setlocal
cd /d "%~dp0bridge"

where node >nul 2>nul
if errorlevel 1 (
    echo Node.js was not found. Please install the LTS version from https://nodejs.org and run this file again.
    pause
    exit /b 1
)

if not exist node_modules (
    echo Installing dependencies - first run only...
    call npm install
    if errorlevel 1 (
        echo npm install failed.
        pause
        exit /b 1
    )
)

node launcher.mjs
if errorlevel 1 (
    echo.
    echo The bridge could not be started. See bridge\bridge.log for details.
    pause
    exit /b 1
)
