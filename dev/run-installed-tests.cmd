@echo off
rem Double-click to test the REAL extension in Chrome for Testing.
rem Uses a throwaway profile with made-up sessions; your own Chrome and accounts are never touched.
cd /d "%~dp0.."

if not exist "dev\.cache\browsers\chrome" (
  echo Chrome for Testing is not installed yet. Downloading it once, about 150 MB...
  call npx --yes @puppeteer/browsers install chrome@stable --path "%CD%\dev\.cache\browsers"
  if errorlevel 1 (
    echo.
    echo The download failed. Check your connection and try again.
    pause
    exit /b 1
  )
)

echo.
node dev\installed-test.mjs
echo.
if errorlevel 1 (
  echo Something failed. The FAIL lines above say what.
) else (
  echo All checks passed.
)
pause
