@echo off
rem ai-dev-proxy wrapper: add this folder to PATH, then run: adp ready
setlocal
set "ADP_NODE=node"
if exist "%~dp0portable.json" set "ADP_NODE=%~dp0bin\node.exe"
"%ADP_NODE%" "%~dp0cli\adp.cjs" %*
exit /b %errorlevel%
