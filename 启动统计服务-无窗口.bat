@echo off
chcp 65001 >nul
title MiMo Token Statistics - no window
cd /d "%~dp0"

rem Headless launcher. pythonw / pyw has no console, so the startup banner
rem and any traceback go to a log file instead of a window.
rem To watch it: open .cache\server.log. To stop it: the stop script.

set "LOG=.cache\server.log"
set "PORT=8765"
rem shift moves %0 as well, so remember the script name before parsing args.
set "SELF=%~nx0"

rem Pull --port out of the arguments. shift does not touch %*, so the exact
rem same arguments are still handed to server.py below.
:parse
if "%~1"=="" goto parsed
if /i "%~1"=="--port" goto takeport
shift
goto parse
:takeport
shift
set "PORT=%~1"
shift
goto parse
:parsed

rem One service per port: if it is already listening, do not start a second one.
netstat -ano | findstr "LISTENING" | findstr ":%PORT% " >nul && goto busy

set "RUNNER="
where pythonw.exe >nul 2>nul && set "RUNNER=pythonw.exe"
if not defined RUNNER where pyw.exe >nul 2>nul && set "RUNNER=pyw.exe"
if not defined RUNNER goto norunner

if not exist ".cache" mkdir ".cache"
start "" %RUNNER% server.py --log-file "%LOG%" %*
exit /b 0

:busy
echo.
echo   服务已经在 %PORT% 端口运行：http://127.0.0.1:%PORT%/
echo   要停掉它，运行 停止统计服务.bat %PORT%
echo.
echo   想同时再起一个，请换个端口，例如：
echo     %SELF% --port 8766
echo.
pause
exit /b 1

:norunner
echo.
echo   没找到 pythonw.exe 或 pyw.exe，无法在无窗口下运行。
echo   请改用 启动统计服务.bat，它会保留一个命令行窗口。
echo.
pause
exit /b 1
