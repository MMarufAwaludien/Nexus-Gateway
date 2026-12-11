@echo off
setlocal
cd /d "%~dp0"

if "%PORT%"=="" set PORT=8787
if "%HOST%"=="" set HOST=127.0.0.1

echo.
echo   Nexus Gateway  -  http://%HOST%:%PORT%
echo   UI            -  http://%HOST%:%PORT%/
echo   OpenAI base   -  http://%HOST%:%PORT%/v1
echo.
echo   Tutup jendela ini untuk mematikan server.
echo.

node "%~dp0server.js"
if errorlevel 1 (
  echo.
  echo [!] Gagal menjalankan server. Pastikan Node.js 18+ terpasang: node -v
  pause
)
endlocal
