@echo off
setlocal
cd /d "%~dp0"
if not "%~1"=="" (
  if not exist "%~1\main.py" (
    echo Drag the ComfyUI folder that contains main.py onto this launcher.
    pause
    exit /b 1
  )
  set "COMFY_HOME=%~f1"
)
if not defined COMFY_HOME set "COMFY_HOME=%USERPROFILE%\ComfyUI"
set "LAUNCH_PYTHON=python"
if exist "%COMFY_HOME%\main.py" (
  if exist "%COMFY_HOME%\..\python_embeded\python.exe" set "LAUNCH_PYTHON=%COMFY_HOME%\..\python_embeded\python.exe"
  if exist "%COMFY_HOME%\.venv\Scripts\python.exe" set "LAUNCH_PYTHON=%COMFY_HOME%\.venv\Scripts\python.exe"
  if exist "%COMFY_HOME%\venv\Scripts\python.exe" set "LAUNCH_PYTHON=%COMFY_HOME%\venv\Scripts\python.exe"
)
"%LAUNCH_PYTHON%" local_studio.py
if errorlevel 1 pause
