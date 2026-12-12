@echo off
setlocal
cd /d "%~dp0"
title Washington Home Search - Online Server
echo ========================================================
echo   Starting Washington Home Search Online Server
echo ========================================================
echo.

:: Public tunnels serve listing data only; personal research stays in the browser.
set WHS_READ_ONLY=1
where cloudflared.exe >nul 2>&1 || (echo cloudflared.exe is required. & exit /b 1)
if exist ".venv\Scripts\python.exe" set "PATH=%CD%\.venv\Scripts;%PATH%"
python -c "import socket; s=socket.socket(); s.bind(('127.0.0.1',8000))" || (echo Port 8000 unavailable. Tunnel cancelled. & exit /b 1)
:: Start FastAPI in background
start /B python -m uvicorn app:app --host 127.0.0.1 --port 8000

:: Never forward an unrelated or writable local server.
powershell.exe -NoProfile -Command "foreach ($i in 1..20) { try { $h = Invoke-RestMethod http://127.0.0.1:8000/api/health -TimeoutSec 2; if ($h.read_only -eq $true -and $h.status -eq 'ok' -and $h.listings -gt 0) { exit 0 } } catch {} Start-Sleep -Seconds 1 }; exit 1"
if errorlevel 1 (echo Read-only health check failed. Tunnel cancelled. & exit /b 1)

:: Start Cloudflare Tunnel
echo Starting Secure Cloudflare Tunnel...
cloudflared.exe tunnel --url http://127.0.0.1:8000
pause
