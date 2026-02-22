"""import_gened_xlsm.py

관리부서에서 받는 교양(교필/교선) 엑셀(.xlsm) 파일에서
- 교양영역(대/소)
- 수강대상(단과/학과/학년)
- 교양 비고
를 추출하여, 템플릿(xlsx)의 MAP_GeneralEd 시트로 옮겨 담습니다.

사용 예:
  pip install openpyxl
  python import_gened_xlsm.py --gened "☆ 20261수강편람 및 수업시간표교필교선_6차수정.xlsm" \
      --template "timetable_data_template_v6.xlsx"

설명:
- 이 스크립트는 매크로를 실행하지 않습니다(값만 읽습니다).
- MAP_GeneralEd 시트가 없으면 자동으로 생성합니다.
- 기존 MAP_GeneralEd 내용은 덮어씁니다.

"""

from __future__ import annotations

import argparse
import math
import re
from pathlib import Path

import openpyxl


def _safe_str(v) -> str:
    return str(v).strip() if v is not None else ""


def _safe_code(v) -> str:
    if v is None:
        return ""
    try:
        if isinstance(v, float) and math.isnan(v):
            return ""
    except Exception:
        pass
    try:
        return str(int(v))
    except Exception:
        return str(v).strip()


def _safe_sec(v) -> str:
    if v is None:
        return ""
    try:
        if isinstance(v, float) and math.isnan(v):
            return ""
    except Exception:
        pass
    s = str(v).strip()
    if s.isdigit():
        if len(s) == 1:
            return "0" + s
        if len(s) == 2:
            return s
        # 3자리 이상(드물지만) 그대로
        return s
    return s


BIG_RE = re.compile(r"^\s*\d+(?:\.\d+)+\.\s*([^\(\n\r]+)")
SUB_RE = re.compile(r"^\s*-\s*(.+)")
GROUP_RE = re.compile(r"^\s*\(\d+\)\s*([^\(\n\r]+)")


def _is_header_row(values: list) -> bool:
    s = " ".join([_safe_str(v) for v in values if v is not None])
    return ("학수번호" in s) and ("분반" in s)


def _find_col(values: list, keyword: str) -> int | None:
    for i, v in enumerate(values, start=1):
        if v is None:
            continue
        if keyword in _safe_str(v):
            return i
    return None


def extract_general_ed_records(gened_xlsm: Path) -> list[dict]:
    wb = openpyxl.load_workbook(gened_xlsm, data_only=True, keep_vba=True)

    out: list[dict] = []

    def parse_sheet(ws, kind: str):
        nonlocal out

        current_big = None
        current_sub = None
        current_group = None

        r = 1
        while r <= ws.max_row:
            a = ws.cell(r, 1).value
            if isinstance(a, str):
                m = BIG_RE.match(a)
                if m:
                    current_big = m.group(1).strip()
                    current_sub = None
                    current_group = None
                m = SUB_RE.match(a)
                if m:
                    current_sub = m.group(1).strip()
                if kind == "필수":
                    m = GROUP_RE.match(a)
                    if m:
                        current_group = m.group(1).strip()

            # 헤더 탐지
            row_vals = [ws.cell(r, c).value for c in range(1, min(ws.max_column, 30) + 1)]
            if not _is_header_row(row_vals):
                r += 1
                continue

            # 컬럼 찾기
            idx_code = _find_col(row_vals, "학수번호")
            idx_sec = _find_col(row_vals, "분반")
            idx_cat = _find_col(row_vals, "이수")
            idx_note = _find_col(row_vals, "비고")
            idx_college = _find_col(row_vals, "단과대학")
            idx_depts = _find_col(row_vals, "[학부]학과")
            idx_grade = _find_col(row_vals, "수강대상")  # "수강대상 학년"을 포함

            # 일부 시트는 "수강대상 학년" 헤더가 분리되어 있을 수 있어 보조 탐색
            if idx_grade is None:
                idx_grade = _find_col(row_vals, "학년")

            # 테이블 본문
            last_college = ""
            last_depts = ""
            last_grade = ""
            rr = r + 1
            while rr <= ws.max_row:
                # 다음 헤더면 종료
                rr_vals = [ws.cell(rr, c).value for c in range(1, min(ws.max_column, 30) + 1)]
                if _is_header_row(rr_vals):
                    break

                code = ws.cell(rr, idx_code).value if idx_code else None
                sec = ws.cell(rr, idx_sec).value if idx_sec else None

                # 빈 줄/구분 줄 처리
                if (code is None or _safe_code(code) == "") and (sec is None or _safe_sec(sec) == ""):
                    # heading이 끼어들면 종료
                    a2 = ws.cell(rr, 1).value
                    if isinstance(a2, str) and (BIG_RE.match(a2) or (kind == "필수" and GROUP_RE.match(a2))):
                        break
                    rr += 1
                    continue

                code_str = _safe_code(code)
                sec_str = _safe_sec(sec)
                if not code_str or not sec_str:
                    rr += 1
                    continue

                cat = _safe_str(ws.cell(rr, idx_cat).value) if idx_cat else ""
                note = _safe_str(ws.cell(rr, idx_note).value) if idx_note else ""
                college = _safe_str(ws.cell(rr, idx_college).value) if idx_college else ""
                depts = _safe_str(ws.cell(rr, idx_depts).value) if idx_depts else ""
                grade = _safe_str(ws.cell(rr, idx_grade).value) if idx_grade else ""

                # 병합 셀(빈칸) 보정: 직전 값 유지
                if not college:
                    college = last_college
                else:
                    last_college = college

                if not depts:
                    depts = last_depts
                else:
                    last_depts = depts

                if not grade:
                    grade = last_grade
                else:
                    last_grade = grade

                area_big = "공통교양" if kind == "필수" else (current_big or "")
                area_sub = (current_group or "") if kind == "필수" else (current_sub or "")

                out.append(
                    {
                        "학수번호": code_str,
                        "분반": sec_str,
                        "교양구분": cat,
                        "교양영역(대)": area_big,
                        "교양영역(소)": area_sub,
                        "수강대상단과": college,
                        "수강대상학과": depts,
                        "수강대상학년": grade,
                        "교양비고": note,
                        "source": f"{ws.title}",
                    }
                )

                rr += 1

            r = rr

        return

    # 필수/선택 시트명은 학교마다 조금 다를 수 있어 후보로 처리
    sheet_candidates = [
        ("교양필수(공통교양)", "필수"),
        ("교양선택(균형교양)및기타분류교과", "선택"),
    ]

    for name, kind in sheet_candidates:
        if name in wb.sheetnames:
            parse_sheet(wb[name], kind)

    return out


def ensure_map_general_ed_sheet(wb) -> openpyxl.worksheet.worksheet.Worksheet:
    if "MAP_GeneralEd" in wb.sheetnames:
        ws = wb["MAP_GeneralEd"]
    else:
        ws = wb.create_sheet("MAP_GeneralEd")
        ws.append(
            [
                "학수번호",
                "분반",
                "교양구분",
                "교양영역(대)",
                "교양영역(소)",
                "수강대상단과",
                "수강대상학과",
                "수강대상학년",
                "교양비고",
                "source",
            ]
        )
    return ws


def clear_data_rows(ws):
    if ws.max_row <= 1:
        return
    ws.delete_rows(2, ws.max_row - 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gened", required=True, help="관리부서 교양 파일(.xlsm)")
    ap.add_argument("--template", required=True, help="템플릿/개선안 파일(.xlsx)")
    args = ap.parse_args()

    gened_path = Path(args.gened)
    template_path = Path(args.template)

    if not gened_path.exists():
        raise SystemExit(f"파일을 찾을 수 없습니다: {gened_path}")
    if not template_path.exists():
        raise SystemExit(f"파일을 찾을 수 없습니다: {template_path}")

    records = extract_general_ed_records(gened_path)
    if not records:
        raise SystemExit("교양 데이터를 추출하지 못했습니다. (시트명/헤더를 확인해 주세요)")

    twb = openpyxl.load_workbook(template_path)
    ws = ensure_map_general_ed_sheet(twb)

    # 기존 내용 삭제 후 새로 채우기
    clear_data_rows(ws)

    for rec in records:
        ws.append(
            [
                rec.get("학수번호", ""),
                rec.get("분반", ""),
                rec.get("교양구분", ""),
                rec.get("교양영역(대)", ""),
                rec.get("교양영역(소)", ""),
                rec.get("수강대상단과", ""),
                rec.get("수강대상학과", ""),
                rec.get("수강대상학년", ""),
                rec.get("교양비고", ""),
                rec.get("source", ""),
            ]
        )

    twb.save(template_path)
    print(f"OK: MAP_GeneralEd updated ({len(records)} rows) -> {template_path}")


if __name__ == "__main__":
    main()
