@echo off
setlocal
title ClipCut — YouTube Video Trimmer Backend
cd /d "%~dp0"

echo ========================================================
echo   ClipCut - Local Trimming Engine Launcher (Windows)
echo ========================================================
echo.

where python >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Python 3 is not installed or not in PATH.
  echo Please install Python 3.10+ from https://www.python.org/downloads/
  echo Make sure to check "Add Python to PATH" during installation.
  pause
  exit /b 1
)

if not exist ".venv\Scripts\python.exe" (
  echo [1/3] Creating virtual environment (.venv)...
  python -m venv .venv
  if errorlevel 1 (
    echo [ERROR] Failed to create virtual environment.
    pause
    exit /b 1
  )
)

echo [2/3] Checking / installing Python dependencies...
".venv\Scripts\python.exe" -m pip install --upgrade --quiet -r backend\requirements.txt
if errorlevel 1 (
  echo [WARN] Could not verify/update packages automatically. Attempting to start anyway...
)

echo [3/3] Starting ClipCut server on http://127.0.0.1:8765 ...
echo.
".venv\Scripts\python.exe" backend\server.py
pause
