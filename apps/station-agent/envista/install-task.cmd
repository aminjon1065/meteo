@echo off
rem Meteoportal: Task Scheduler job that runs envista-push.ps1 every 5 minutes.
rem Run it from the script folder as the Windows user Envista works under (NOT "as administrator"):
rem the task runs as that user, so SQL Server accepts it with Windows authentication.
setlocal
set "DIR=%~dp0"
if "%DIR:~-1%"=="\" set "DIR=%DIR:~0,-1%"
schtasks /Create /F /SC MINUTE /MO 5 /TN "Meteoportal Envista push" /RL LIMITED /TR "conhost.exe --headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"%DIR%\envista-push.ps1\""
if errorlevel 1 (
  echo The task was not created.
  exit /b 1
)
schtasks /Run /TN "Meteoportal Envista push"
echo.
echo Task "Meteoportal Envista push" created and started, it runs every 5 minutes.
echo Log: %DIR%\envista-push.log
echo Remove: schtasks /Delete /F /TN "Meteoportal Envista push"
