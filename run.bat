@echo off
cd /d %~dp0
where pythonw >nul 2>nul
if %errorlevel%==0 (
  start "" pythonw ds_scout.py
) else (
  where pyw >nul 2>nul
  if %errorlevel%==0 (
    start "" pyw ds_scout.py
  ) else (
    echo Python not found. Install Python 3 from https://www.python.org/downloads/
    echo and tick "Add python.exe to PATH", then run this again.
    pause
  )
)
