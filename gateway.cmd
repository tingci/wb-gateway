@echo off
setlocal
rem wb-gateway service control.
rem Usage: gateway.cmd start / stop / restart / status / logs / open
rem Double-click without arguments: interactive menu.
rem This file must stay CRLF + ANSI. See README 9.2.

set "PS1=%~dp0scripts\gateway-service.ps1"
if not exist "%PS1%" (
  echo [ERROR] scripts\gateway-service.ps1 not found.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
set "RC=%ERRORLEVEL%"

rem No arguments means the user double-clicked: keep the window open.
if "%~1"=="" pause
exit /b %RC%
