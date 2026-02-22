@echo off
chcp 65001 >nul
setlocal

REM Update timetable data (Windows) - v7
REM Usage:
REM   update_data_windows.bat [XLSX_PATH] [GENED_XLSM_PATH]
REM Examples:
REM   update_data_windows.bat timetable_data_template_v7.xlsx gened.xlsm
REM   update_data_windows.bat mydata.xlsx

set "TERM=2026-1"
set "XLSX=%~1"
set "GENED=%~2"

if "%XLSX%"=="" set "XLSX=timetable_data_template_v7.xlsx"
if "%GENED%"=="" set "GENED=gened.xlsm"

py -m pip install -q openpyxl

if exist "%GENED%" (
  py import_gened_xlsm.py --gened "%GENED%" --template "%XLSX%"
)

py export_timetable.py "%XLSX%" --term %TERM% --out data.json

echo.
echo Done. data.json and data.js were updated.
pause
