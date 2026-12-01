@echo off
title AudioRead - Remote AI Audiobook Reader
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo ============================================================
    echo   Node.js is not installed yet!
    echo   Please install Node.js LTS from: https://nodejs.org/
    echo   Then double-click start.bat again.
    echo ============================================================
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo ============================================================
    echo   First-time setup: Installing dependencies...
    echo ============================================================
    call npm install --no-audit --no-fund
    echo.
)

echo ============================================================
echo   Starting AudioRead on http://localhost:9090
echo   Keep this window open while listening.
echo ============================================================
echo.

start "" "http://localhost:9090"
node server.js
pause
