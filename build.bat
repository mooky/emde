@echo off
rem Builds emde from the source currently checked out: the UI first, then the app.
rem It never runs git, so local changes are left alone.
setlocal DisableDelayedExpansion
set "EXE=%~dp0target\release\emde.exe"

set "STEP=open the source folder"
pushd "%~dp0" || goto :failed

set "STEP=npm ci"
echo === %STEP%
call npm ci || goto :failed

set "STEP=npm run build"
echo === %STEP%
call npm run build || goto :failed

rem --target-dir keeps the exe where EXE says, even if CARGO_TARGET_DIR is set.
set "STEP=cargo build"
echo === %STEP%
call cargo build --release --locked --target-dir target || goto :failed

set "CODE=0"
setlocal EnableDelayedExpansion
echo.
echo Build succeeded: !EXE!
endlocal
goto :end

:failed
set "CODE=%ERRORLEVEL%"
if "%CODE%"=="0" set "CODE=1"
echo.
echo BUILD FAILED at step: %STEP% (exit code %CODE%)

:end
popd
rem Explorer starts a double-clicked script as cmd /c ""path" ", ending in quote,
rem space, quote. Pause only then, so the window stays open long enough to be read.
rem The path itself is not matched: one containing = would break the substitution.
setlocal EnableDelayedExpansion
set "TAIL=!cmdcmdline:~-3!"
set "TAIL=!TAIL:"=Q!"
if "!TAIL!"=="Q Q" pause
endlocal
exit /b %CODE%
