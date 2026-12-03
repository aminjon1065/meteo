@echo off
rem Meteoportal: Task Scheduler job that runs envista-push.ps1 once an hour, at minute 1 (hh:01),
rem when the hour is over: the portal shows hourly averages.
rem Run it from the script folder as the Windows user Envista works under (NOT "as administrator"):
rem the task runs as that user, so SQL Server accepts it with Windows authentication.
setlocal
set "DIR=%~dp0"
if "%DIR:~-1%"=="\" set "DIR=%DIR:~0,-1%"
schtasks /Create /F /SC HOURLY /MO 1 /ST 00:01 /TN "Meteoportal Envista push" /RL LIMITED /TR "conhost.exe --headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"%DIR%\envista-push.ps1\""
if errorlevel 1 (
  echo The task was not created.
  exit /b 1
)
schtasks /Run /TN "Meteoportal Envista push"
echo.
echo Task "Meteoportal Envista push" created and started, it runs every hour at hh:01.
echo Log: %DIR%\envista-push.log
echo Remove: schtasks /Delete /F /TN "Meteoportal Envista push"
