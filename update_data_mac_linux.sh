#!/usr/bin/env bash
set -euo pipefail

# Update timetable data (macOS/Linux) - v7
# Usage:
#   ./update_data_mac_linux.sh [XLSX_PATH] [GENED_XLSM_PATH]

TERM="2026-1"
XLSX="${1:-timetable_data_template_v7.xlsx}"
GENED="${2:-gened.xlsm}"

python3 -m pip install -q openpyxl

if [ -f "$GENED" ]; then
  python3 import_gened_xlsm.py --gened "$GENED" --template "$XLSX"
fi

python3 export_timetable.py "$XLSX" --term "$TERM" --out data.json
echo "Done. data.json and data.js were updated."
