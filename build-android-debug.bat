@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 20 or newer is required.
  exit /b 1
)

set "LOCAL_JDK="
for /d %%D in ("%~dp0.cache\jdk17\*") do (
  if exist "%%~fD\bin\java.exe" if not defined LOCAL_JDK set "LOCAL_JDK=%%~fD"
)
if defined LOCAL_JDK set "JAVA_HOME=%LOCAL_JDK%"
if exist "%~dp0.cache\android-sdk\platforms\android-34\android.jar" set "ANDROID_HOME=%~dp0.cache\android-sdk"
if not defined GRADLE_USER_HOME set "GRADLE_USER_HOME=%~dp0.cache\gradle"

echo Building the Android debug APK with the existing WebView UI.
echo A previous debug APK with the same version in dist\release will be replaced.
node scripts\build-apps.js android --debug %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" (
  echo Android debug build failed. See the error above.
  exit /b %RESULT%
)
if "%~1"=="--check" (
  echo Android build prerequisites passed.
) else (
  echo Android debug APK is in dist\release.
)
exit /b 0
