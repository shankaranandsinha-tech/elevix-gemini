@echo off
rem Double-click this file to start the Elevix clip server. Close the window to stop it.
cd /d "%~dp0"
title Elevix clip server
where uv >nul 2>nul
if errorlevel 1 (
  echo This needs "uv", a small program that installs and runs Python for you.
  echo Get it from https://docs.astral.sh/uv/ and then double-click this file again.
  if not defined CLIP_NO_PAUSE pause
  exit /b 1
)
echo Starting. The first time takes a minute, because it downloads the packages.
uv run --quiet --no-project --python 3.13 --with-requirements requirements.txt python -W ignore clip_server.py
echo.
echo The clip server has stopped. If you did not stop it, read the message above.
echo If it says the address is already in use, the server is already running in another window.
if not defined CLIP_NO_PAUSE pause
