@echo off
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul
cd /d %~dp0
if not exist out mkdir out
cl /nologo /O2 /MT /EHsc /std:c++17 /DUNICODE /D_UNICODE /Fo:out\ /Fe:out\emde-a.exe A-native\main.cpp /link /SUBSYSTEM:WINDOWS user32.lib gdi32.lib shell32.lib || exit /b 1
cl /nologo /O2 /MT /EHsc /std:c++17 /DUNICODE /D_UNICODE /Fo:out\ /Fe:out\emde-b.exe B-webview2\main.cpp /I B-webview2 /link /SUBSYSTEM:WINDOWS user32.lib gdi32.lib shell32.lib ole32.lib advapi32.lib shlwapi.lib version.lib oleaut32.lib B-webview2\third_party\webview2\WebView2LoaderStatic.lib || exit /b 1
