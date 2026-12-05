@echo off
setlocal enabledelayedexpansion
pushd "%~dp0"

rem Default Settings
set "PRINTER=printer3d.lan"
set "BRIDGE_PORT=8088"
set "MOCK_PORT=8089"
set "HTML_FILE=webui.src.html"

set "BRIDGE_MODE="
set "HTML_ARG="
set "SLOW_FLAG="

:parse_args
if "%~1"=="" goto :args_done
set "ARG=%~1"
set "VAL=%~2"

if /i "!ARG!"=="--help" goto :show_help
if /i "!ARG!"=="-h" goto :show_help
if /i "!ARG!"=="--slow" (
    set "SLOW_FLAG=--slow"
    shift
    goto :parse_args
)
if /i "!ARG!"=="--mode" (
    set "ISVALID="
    if /i "!VAL!"=="real" set "ISVALID=1"
    if /i "!VAL!"=="local-ui" set "ISVALID=1"
    if /i "!VAL!"=="mock" set "ISVALID=1"
    if not defined ISVALID goto :unknown_arg_value
    set "BRIDGE_MODE=!VAL!"
    shift
    shift
    goto :parse_args
)
if /i "!ARG!"=="--printer" (
    set "PRINTER=!VAL!"
    shift
    shift
    goto :parse_args
)
if /i "!ARG!"=="--port" (
    set "BRIDGE_PORT=!VAL!"
    shift
    shift
    goto :parse_args
)
if /i "!ARG!"=="--mock-port" (
    set "MOCK_PORT=!VAL!"
    shift
    shift
    goto :parse_args
)
if /i "!ARG!"=="--html" (
    set "HTML_FILE=!VAL!"
    set "HTML_ARG=--html "!VAL!""
    shift
    shift
    goto :parse_args
)

echo Unknown argument: !ARG!
goto :show_help

:unknown_arg_value
echo Argument: !ARG!
echo   Unknown value: !VAL!
goto :show_help

:args_done

echo MP Select Mini Bridge Launcher
echo.

where node >nul 2>&1
if not "!ERRORLEVEL!"=="0" (
    echo Error: Node.js is not installed or not in your PATH.
    echo Install it from https://nodejs.org or via: winget install -e --id OpenJS.NodeJS.LTS
    echo.
    pause
    popd
    exit /b 1
)

if "!BRIDGE_MODE!"=="" (
    echo 1 Printer - Local UI ^(!HTML_FILE!, instant load^)
    echo 2 Printer - Printer UI ^(streams slowly from printer^)
    echo 3 Mock Printer ^(instant load^)
    echo 4 Mock Printer ^(stream slowly^)
    echo.
    choice /c 1234 /n /m "Option: "
    echo.
    if "!ERRORLEVEL!"=="1" ( set "BRIDGE_MODE=local-ui" & set "HTML_ARG=--html "!HTML_FILE!"" )
    if "!ERRORLEVEL!"=="2" set "BRIDGE_MODE=real"
    if "!ERRORLEVEL!"=="3" set "BRIDGE_MODE=mock"
    if "!ERRORLEVEL!"=="4" (
        set "BRIDGE_MODE=mock"
        set "SLOW_FLAG=--slow"
    )
)

if "!HTML_ARG!"=="" (
    if /i "!BRIDGE_MODE!"=="mock" (
        if defined SLOW_FLAG (
            echo Web UI: Proxied from mock printer ^(slow simulation^)
        ) else (
            echo Web UI: Proxied from mock printer
        )
    ) else (
        echo Web UI: Proxied from printer
    )
) else (
    echo Web UI: !HTML_FILE!
)
echo.

echo OrcaSlicer Connection Settings
echo   Type: Octo/Klipper
echo   URL:  http://localhost:!BRIDGE_PORT!
echo.

if /i "!BRIDGE_MODE!"=="mock" (
    set "WT_EXISTS="
    dir /b "%ProgramFiles%\WindowsApps\Microsoft.WindowsTerminal*" >nul 2>&1 && set "WT_EXISTS=1"
    if not defined WT_EXISTS reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\App Paths\wt.exe" >nul 2>&1 && set "WT_EXISTS=1"
    if not defined WT_EXISTS reg query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\wt.exe" >nul 2>&1 && set "WT_EXISTS=1"

    if defined WT_EXISTS (
        wt -w 0 new-tab --title "Mock" --suppressApplicationTitle -d "%cd%" cmd /c "node mock.js --port !MOCK_PORT! !HTML_ARG! !SLOW_FLAG!" ; new-tab --title "Bridge" --suppressApplicationTitle -d "%cd%" cmd /c "node bridge.js --printer localhost:!MOCK_PORT! --port !BRIDGE_PORT! !HTML_ARG!"
    ) else (
        start "Mock"   /D "%cd%" cmd /c "node mock.js --port !MOCK_PORT! !HTML_ARG! !SLOW_FLAG!"
        start "Bridge" /D "%cd%" cmd /c "node bridge.js --printer localhost:!MOCK_PORT! --port !BRIDGE_PORT! !HTML_ARG!"
    )

    timeout /t 2 /nobreak >nul
    popd
    exit /b 0
) else (
    start "Bridge" /D "%cd%" cmd /c "node bridge.js --printer !PRINTER! --port !BRIDGE_PORT! !HTML_ARG!"
    popd
    exit /b 0
)

popd
exit /b 1

:show_help
echo Usage: start.cmd [--mode real^|local-ui^|mock] [--printer host[:port]] [--port num] [--mock-port num] [--html path] [--slow] [--help]
echo.
echo Options:
echo   --mode ^<real^|local-ui^|mock^>   Skip startup prompt and launch in real, local-ui, or mock mode
echo   --printer ^<host[:port]^>       Printer hostname/IP and optional port
echo   --port ^<num^>                  Local port for bridge.js to listen on ^(default: 8088^)
echo   --mock-port ^<num^>             Local port for mock.js in mock mode ^(default: 8089^)
echo   --html ^<path^>                 Serve a local HTML file for instant loading instead of
echo                                 streaming slowly from the printer
echo   --slow                        Simulate slow Wi-Fi HTML streaming in mock mode
echo   --help, -h
echo.
popd
exit /b 1
