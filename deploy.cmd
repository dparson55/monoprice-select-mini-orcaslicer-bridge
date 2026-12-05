@echo off
setlocal enabledelayedexpansion

set "PRINTER=printer3d.lan"
set "SRC_FILE=webui.src.html"
set "OUT_FILE=webui.min.html"

if not exist "!SRC_FILE!" (
    echo Error: "!SRC_FILE!" not found in %cd%
    pause
    exit /b 1
)

echo Minifying !SRC_FILE!

call :getfilesize "!SRC_FILE!" SRC_SIZE
call npx --yes html-minifier-terser ^
  --collapse-whitespace ^
  --remove-comments ^
  --remove-attribute-quotes ^
  --remove-optional-tags ^
  --remove-redundant-attributes ^
  --minify-css true ^
  --minify-js "{\"compress\":{\"passes\":2}}" ^
    "!SRC_FILE!" -o "!OUT_FILE!"

if errorlevel 1 (
    echo Error: Minification failed
    exit /b 1
)

call :getfilesize "!OUT_FILE!" OUT_SIZE
set /a "SRC_KB=(SRC_SIZE + 512) / 1024"
set /a "OUT_KB=(OUT_SIZE + 512) / 1024"

if !SRC_SIZE! gtr 0 (
    set /a "SAVED_PCT=100 - (OUT_SIZE * 100 / SRC_SIZE)"
) else (
    set "SAVED_PCT=0"
)

echo   Size: !SRC_KB! KB -^> !OUT_KB! KB (!SAVED_PCT!%% smaller)
echo.
echo Uploading !OUT_FILE! to http://!PRINTER!/page
echo.

set "HTTP_CODE=000"
for /f "delims=" %%S in ('curl -sS -o nul -w "%%{http_code}" -F "page=@%OUT_FILE%;filename=webui.html" "http://%PRINTER%/page" 2^>nul') do set "HTTP_CODE=%%S"

if not "!HTTP_CODE!"=="200" (
    echo Error: Upload failed - HTTP !HTTP_CODE!
    pause
    exit /b 1
)

echo SUCCESS

timeout /t 3 /nobreak >nul

exit /b 0

:getfilesize
set "%~2=%~z1"
exit /b 0
