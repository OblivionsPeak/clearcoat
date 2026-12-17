@echo off
setlocal
cd /d "%~dp0"
if not defined COMFY_HOME set "COMFY_HOME=%USERPROFILE%\ComfyUI"
if exist "%COMFY_HOME%\venv\Scripts\python.exe" (
  "%COMFY_HOME%\venv\Scripts\python.exe" local_studio.py
) else (
  python local_studio.py
)
if errorlevel 1 pause
