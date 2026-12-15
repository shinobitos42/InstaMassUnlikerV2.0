@echo off
chcp 65001 >nul
title InstaMassUnliker v2.0
setlocal

cd /d "%~dp0"

echo ==================================================
echo        InstaMassUnliker v2.0 (Playwright)
echo ==================================================
echo.

where node >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js not found. Please install Node.js LTS from https://nodejs.org/
    pause
    exit /b 1
)

if not exist "node_modules\playwright-core" (
    echo [INFO] Installing dependencies on first run...
    call npm install
    if %errorlevel% neq 0 (
        echo [ERROR] Failed to install dependencies.
        pause
        exit /b 1
    )
)

node src/index.js %*
if %errorlevel% neq 0 (
    echo.
    echo [WARN] Process exited with code %errorlevel%.
)

echo.
pause
