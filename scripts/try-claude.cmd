@echo off
cd /d "%~dp0.."
call adp.cmd run --tool=claude -- claude
echo.
pause
