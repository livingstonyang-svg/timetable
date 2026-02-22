"""export_timetable.py

엑셀(원자료+매핑) 파일을 읽어서 웹에서 쓰기 좋은 data.json(+ data.js)을 생성합니다.

기본 사용(전공/핵심전공/연계·융합 전공인정만):
  pip install openpyxl
  python export_timetable.py "과목시간표조회_개선안_2026-1_v3.xlsx" --term 2026-1 --out data.json

마이크로디그리/코드쉐어까지 같이 포함(원본 .xlsm 필요):
  python export_timetable.py "과목시간표조회_개선안_2026-1_v3.xlsx" \
    --raw-xlsm "☆ 2026-1 수강편람 및 수업시간표 260209(5차).xlsm" \
    --term 2026-1 --out data.json

출력:
  - data.json : fetch로 불러오기 좋은 JSON
  - data.js   : file://(더블클릭)로 열어도 동작하도록 window.TIMETABLE_DATA에 JSON을 심어둔 JS

설계 원칙:
- 웹 화면은 'data.json / data.js'만 교체해도 최신화되도록(HTML/JS 최소 수정)
- 원자료에서 교수 2명 이상인 경우(동일 학수번호-분반이 여러 줄):
  → 과목 1개로 합치고, 교수 목록을 배열로 내보냄(대표교수는 lead=true)
- 개인정보/민감 정보(사번 등)는 내보내지 않음
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import math
import re
from collections import OrderedDict, defaultdict
from pathlib import Path

import openpyxl

STOP_EXACT = {
    "수강대상학과",
    "전체학과",
    "해당학과",
    "타학과",
    "수강대상학부",
    "전체학부",
}
STOP_SUBSTRINGS = ["수강대상", "전체", "대상학과", "수강대상학과", "전체학과"]


def _zfill2(n: int) -> str:
    return str(n).zfill(2) if n < 100 else str(n)


def _safe_int_to_str(x) -> str:
    if x is None:
        return ""
    try:
        return str(int(x))
    except Exception:
        return str(x).strip()


def _safe_str(x) -> str:
    return str(x).strip() if x is not None else ""


def _is_truthy(x) -> bool:
    if x is None:
        return False
    s = str(x).strip().upper()
    return s in {"Y", "YES", "TRUE", "1", "O", "○", "대표"}


def _time_to_hhmm(v) -> str:
    """엑셀 셀의 시간 값을 'HH:MM' 문자열로 정규화합니다."""
    if v is None:
        return ""
    # openpyxl은 시간 셀을 datetime.time으로 주는 경우가 많음
    if isinstance(v, _dt.time):
        return v.strftime("%H:%M")
    if isinstance(v, _dt.datetime):
        return v.time().strftime("%H:%M")
    # 어떤 파일은 float(하루=1.0)로 들어올 수 있음
    if isinstance(v, (int, float)) and 0 <= float(v) < 1.0:
        total = int(round(float(v) * 24 * 60))
        hh = total // 60
        mm = total % 60
        return f"{hh:02d}:{mm:02d}"
    s = str(v).strip()
    # 9:0 같은 형태도 허용
    m = re.match(r"^(\d{1,2})[:.](\d{1,2})$", s)
    if m:
        hh = int(m.group(1))
        mm = int(m.group(2))
        if 0 <= hh <= 23 and 0 <= mm <= 59:
            return f"{hh:02d}:{mm:02d}"
    # 이미 HH:MM 형태라면 그대로
    m2 = re.match(r"^(\d{2}):(\d{2})$", s)
    if m2:
        return s
    return ""


def build_slot_times(wb) -> dict[str, list[str]]:
    """(선택) MAP_TimeSlots 시트에서 교시코드(A,1,10...) -> 시작/종료 시각(HH:MM)을 읽습니다.

    시트 형식(권장):
      A열: slot (예: A, 1, 10)
      B열: start (예: 09:00)
      C열: end   (예: 10:15)
      1행은 헤더로 두고, 데이터는 2행부터.

    반환 예:
      {"A": ["09:00", "10:15"], "1": ["09:00", "09:50"], ...}
    """
    name_candidates = ["MAP_TimeSlots", "MAP_TimeSlot", "TIME_SLOTS", "TIMESLOTS"]
    ws = None
    for nm in name_candidates:
        if nm in wb.sheetnames:
            ws = wb[nm]
            break
    if ws is None:
        return {}

    out: dict[str, list[str]] = {}
    for r in range(2, ws.max_row + 1):
        slot = ws.cell(r, 1).value
        start = ws.cell(r, 2).value
        end = ws.cell(r, 3).value
        if slot in (None, ""):
            continue
        slot_s = _safe_str(slot)
        start_s = _time_to_hhmm(start)
        end_s = _time_to_hhmm(end)
        if not slot_s or not start_s or not end_s:
            continue
        out[slot_s] = [start_s, end_s]

    return out



def extract_program_tokens(s: str) -> list[str]:
    """연계/융합 인정 셀에서 전공/학과 이름만 뽑아냅니다."""
    if not s:
        return []
    s = str(s)
    candidates = re.findall(r"[0-9A-Za-z가-힣·ㆍ()]+(?:전공|학과)", s)
    out: list[str] = []
    for c in candidates:
        c = c.strip()
        if not c:
            continue
        if c in STOP_EXACT:
            continue
        if any(sub in c for sub in STOP_SUBSTRINGS):
            continue
        if c not in out:
            out.append(c)
    return out


def build_core_map(wb) -> dict[str, str]:
    ws = wb["MAP_CoreMajor"]
    m: dict[str, str] = {}
    for r in range(2, ws.max_row + 1):
        college = ws.cell(r, 2).value
        dept = ws.cell(r, 3).value
        major = ws.cell(r, 4).value
        core = ws.cell(r, 5).value
        if not college or not dept or not major:
            continue
        key = f"{str(college).strip()}|{str(dept).strip()}|{str(major).strip()}"
        m[key] = (str(core).strip() if core else "")
    return m


def _norm_org(s: str) -> str:
    """조직/학과 이름 매칭을 위해 공백을 제거한 정규화 문자열을 만듭니다."""
    return re.sub(r"\s+", "", str(s or "").strip())


def build_dept_targets(ws_core) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    """MAP_CoreMajor 기준으로 '학과' -> (핵심전공/전공 target 목록) 매핑을 만듭니다.

    반환:
      - pair_map:  "{college}||{dept}"(정규화) -> [target, ...]
      - dept_map:  "{dept}"(정규화) -> [target, ...]  (단과대학 무시, 전체 합본)
    """
    pair_bucket: dict[str, list[str]] = defaultdict(list)
    dept_bucket: dict[str, list[str]] = defaultdict(list)

    for r in range(2, ws_core.max_row + 1):
        college = _safe_str(ws_core.cell(r, 2).value)
        dept = _safe_str(ws_core.cell(r, 3).value)
        major = _safe_str(ws_core.cell(r, 4).value)
        core = _safe_str(ws_core.cell(r, 5).value)
        if not college or not dept or not major:
            continue
        target = core if core else major

        k_pair = f"{_norm_org(college)}||{_norm_org(dept)}"
        if target and target not in pair_bucket[k_pair]:
            pair_bucket[k_pair].append(target)

        k_dept = _norm_org(dept)
        if target and target not in dept_bucket[k_dept]:
            dept_bucket[k_dept].append(target)

    return dict(pair_bucket), dict(dept_bucket)


def _split_dept_list(s: str) -> list[str]:
    if not s:
        return []
    raw = str(s)
    parts = re.split(r"[\n,;/]+", raw)
    out = []
    for p in parts:
        p = p.strip()
        if not p:
            continue
        if p not in out:
            out.append(p)
    return out


def _expand_gened_targets(gened_meta: dict, pair_map: dict[str, list[str]], dept_map: dict[str, list[str]]) -> list[str]:
    """교양필수 등에서 '수강대상학과'가 주어진 경우, 해당 학과들의 target(핵심전공/전공)을 반환합니다."""
    college = _safe_str(gened_meta.get("genedAudienceCollege", ""))
    depts_raw = _safe_str(gened_meta.get("genedAudienceDept", ""))
    if not depts_raw:
        return []

    norm_col = _norm_org(college)
    targets: list[str] = []
    for d in _split_dept_list(depts_raw):
        # 일부 셀은 '공과대학자유전공학부'처럼 단과대학명이 붙어있을 수 있어 제거 시도
        d2 = d
        if college and d.startswith(college):
            d2 = d[len(college):].strip()

        # 1) (단과,학과)로 정확 매칭
        k1 = f"{norm_col}||{_norm_org(d2)}"
        k2 = f"{norm_col}||{_norm_org(d)}"
        cand = pair_map.get(k1) or pair_map.get(k2)

        # 2) 학과만으로 매칭(보조)
        if not cand:
            cand = dept_map.get(_norm_org(d2)) or dept_map.get(_norm_org(d))

        if cand:
            for t in cand:
                if t and t not in targets:
                    targets.append(t)

    return targets





def build_link_map_list(ws) -> tuple[dict[str, list[str]], dict[str, str]]:
    out: dict[str, list[str]] = {}
    raw: dict[str, str] = {}
    for r in range(2, ws.max_row + 1):
        code = ws.cell(r, 2).value
        sec = ws.cell(r, 3).value
        recog = ws.cell(r, 4).value
        if code in (None, "") or sec in (None, ""):
            continue
        code_str = _safe_int_to_str(code)
        try:
            sec_str = _zfill2(int(sec))
        except Exception:
            sec_str = str(sec).strip()
            if sec_str.isdigit() and len(sec_str) == 1:
                sec_str = "0" + sec_str
        key = code_str + sec_str
        if recog and str(recog).strip():
            raw[key] = str(recog).strip()
            tokens = extract_program_tokens(str(recog))
            if tokens:
                out[key] = tokens
    return out, raw




def _find_header_col(headers, keywords: list[str]) -> int | None:
    """헤더(1행)에서 키워드가 포함된 컬럼 인덱스를 찾습니다(1-based)."""
    for i, h in enumerate(headers, start=1):
        if h is None:
            continue
        s = str(h).strip().lower()
        for kw in keywords:
            if kw.lower() in s:
                return i
    return None


def parse_map_microdegree(wb) -> tuple[dict[str, list[str]], bool]:
    """(선택) MAP_MicroDegree 시트에서 마이크로디그리 매핑을 읽습니다.

    권장 형식(1행 헤더, 2행부터 데이터):
      A열: 마이크로디그리명
      B열: 학수번호
      C열: 분반

    반환:
      (micro_map, exists)
      - micro_map: {마이크로디그리명: [courseId, ...]}
      - exists: 시트가 존재하면 True, 없으면 False
    """
    name_candidates = ["MAP_MicroDegree", "MAP_MicroDegrees", "MAP_Microdegree", "MAP_MICRODEGREE"]
    ws = None
    for nm in name_candidates:
        if nm in wb.sheetnames:
            ws = wb[nm]
            break
    if ws is None:
        return {}, False

    headers = [ws.cell(1, c).value for c in range(1, ws.max_column + 1)]
    md_col = _find_header_col(headers, ["마이크로", "micro"])
    cid_col = _find_header_col(headers, ["courseid"])
    code_col = _find_header_col(headers, ["학수", "coursecode", "code"])
    sec_col = _find_header_col(headers, ["분반", "section"])

    # 기본 컬럼(헤더가 없거나 못 찾으면)
    if md_col is None:
        md_col = 1

    micro_map: dict[str, list[str]] = defaultdict(list)

    for r in range(2, ws.max_row + 1):
        md_name = _safe_str(ws.cell(r, md_col).value)
        if not md_name:
            continue

        course_id = ""
        if cid_col is not None:
            course_id = _safe_str(ws.cell(r, cid_col).value).replace("-", "").strip()
        else:
            if code_col is None:
                code_col = 2
            if sec_col is None:
                sec_col = 3

            code = ws.cell(r, code_col).value
            sec = ws.cell(r, sec_col).value
            if code in (None, "") or sec in (None, ""):
                continue

            code_str = _safe_int_to_str(code)
            try:
                sec_str = _zfill2(int(sec))
            except Exception:
                sec_str = str(sec).strip()
                if sec_str.isdigit() and len(sec_str) == 1:
                    sec_str = "0" + sec_str
            course_id = code_str + sec_str

        if course_id:
            micro_map[md_name].append(course_id)

    # 중복 제거(순서 유지)
    out: dict[str, list[str]] = {}
    for k, ids in micro_map.items():
        out[k] = list(OrderedDict.fromkeys(ids))
    return out, True


def parse_map_codeshare(wb) -> tuple[set[str], bool]:
    """(선택) MAP_CodeShare 시트에서 코드쉐어 과목(courseId 집합)을 읽습니다.

    권장 형식(1행 헤더, 2행부터 데이터):
      A열: 학수번호
      B열: 분반
      C열: 코드쉐어(Y/N)  # 생략 가능(생략 시 존재하는 행은 모두 코드쉐어로 처리)

    반환: (codeshare_set, exists)
    """
    name_candidates = ["MAP_CodeShare", "MAP_Codeshare", "MAP_CODESHARE", "CODESHARE"]
    ws = None
    for nm in name_candidates:
        if nm in wb.sheetnames:
            ws = wb[nm]
            break
    if ws is None:
        return set(), False

    headers = [ws.cell(1, c).value for c in range(1, ws.max_column + 1)]
    cid_col = _find_header_col(headers, ["courseid"])
    code_col = _find_header_col(headers, ["학수", "coursecode", "code"])
    sec_col = _find_header_col(headers, ["분반", "section"])
    flag_col = _find_header_col(headers, ["코드", "codeshare"])

    out: set[str] = set()

    for r in range(2, ws.max_row + 1):
        course_id = ""
        if cid_col is not None:
            course_id = _safe_str(ws.cell(r, cid_col).value).replace("-", "").strip()
        else:
            if code_col is None:
                code_col = 1
            if sec_col is None:
                sec_col = 2
            code = ws.cell(r, code_col).value
            sec = ws.cell(r, sec_col).value
            if code in (None, "") or sec in (None, ""):
                continue
            code_str = _safe_int_to_str(code)
            try:
                sec_str = _zfill2(int(sec))
            except Exception:
                sec_str = str(sec).strip()
                if sec_str.isdigit() and len(sec_str) == 1:
                    sec_str = "0" + sec_str
            course_id = code_str + sec_str

        if not course_id:
            continue

        # flag가 없으면 행이 존재하는 것만으로 Y로 처리
        if flag_col is None:
            out.add(course_id)
            continue

        v = ws.cell(r, flag_col).value
        if v in (None, ""):
            out.add(course_id)
        elif _is_truthy(v):
            out.add(course_id)
        else:
            # N이면 제외(그냥 무시)
            pass

    return out, True


def parse_map_course_notes(wb) -> tuple[dict[str, str], bool]:
    """(선택) MAP_CourseNotes 시트에서 과목 비고를 읽습니다.

    권장 형식(1행 헤더, 2행부터 데이터):
      A열: 학수번호
      B열: 분반
      C열: 비고

    반환: (notes_map, exists)
      - notes_map: {courseId: "비고 텍스트"}
    """
    name_candidates = ["MAP_CourseNotes", "MAP_Notes", "MAP_Remarks", "MAP_REMARKS"]
    ws = None
    for nm in name_candidates:
        if nm in wb.sheetnames:
            ws = wb[nm]
            break
    if ws is None:
        return {}, False

    headers = [ws.cell(1, c).value for c in range(1, ws.max_column + 1)]
    cid_col = _find_header_col(headers, ["courseid"])
    code_col = _find_header_col(headers, ["학수", "coursecode", "code"])
    sec_col = _find_header_col(headers, ["분반", "section"])
    note_col = _find_header_col(headers, ["비고", "note", "remark"])

    if note_col is None:
        note_col = 3

    bucket: dict[str, list[str]] = defaultdict(list)

    for r in range(2, ws.max_row + 1):
        course_id = ""
        if cid_col is not None:
            course_id = _safe_str(ws.cell(r, cid_col).value).replace("-", "").strip()
        else:
            if code_col is None:
                code_col = 1
            if sec_col is None:
                sec_col = 2
            code = ws.cell(r, code_col).value
            sec = ws.cell(r, sec_col).value
            if code in (None, "") or sec in (None, ""):
                continue
            code_str = _safe_int_to_str(code)
            try:
                sec_str = _zfill2(int(sec))
            except Exception:
                sec_str = str(sec).strip()
                if sec_str.isdigit() and len(sec_str) == 1:
                    sec_str = "0" + sec_str
            course_id = code_str + sec_str

        if not course_id:
            continue

        note = _safe_str(ws.cell(r, note_col).value)
        if not note:
            continue
        bucket[course_id].append(note)

    out: dict[str, str] = {}
    for cid, notes in bucket.items():
        uniq = list(OrderedDict.fromkeys([n.strip() for n in notes if n and str(n).strip()]))
        out[cid] = " / ".join(uniq)
    return out, True




def parse_notices(wb) -> tuple[list[dict], bool]:
    """(선택) NOTICES/INFO_Notices 시트에서 안내/주의사항 텍스트를 읽습니다.

    권장 형식(1행 헤더, 2행부터 데이터):
      section | title | content | order | enabled

    - section: (선택) 분류/구분
    - title: 제목
    - content: 본문(여러 줄 가능)
    - order: 정렬용 숫자(작을수록 위)
    - enabled: Y/N (N이면 내보내지 않음)

    반환:
      (notices, exists)
    """
    name_candidates = ["NOTICES", "INFO_Notices", "INFO_NOTICES", "공지", "안내", "NOTICE"]
    ws = None
    for nm in name_candidates:
        if nm in wb.sheetnames:
            ws = wb[nm]
            break
    if ws is None:
        return [], False

    headers = [ws.cell(1, c).value for c in range(1, ws.max_column + 1)]
    sec_col = _find_header_col(headers, ["section", "구분", "분류", "type"])
    title_col = _find_header_col(headers, ["title", "제목"])
    content_col = _find_header_col(headers, ["content", "내용", "본문", "text", "텍스트"])
    order_col = _find_header_col(headers, ["order", "순서", "정렬"])
    enabled_col = _find_header_col(headers, ["enabled", "사용", "표시", "활성"])

    # fallback (A~E)
    if sec_col is None:
        sec_col = 1
    if title_col is None:
        title_col = 2
    if content_col is None:
        content_col = 3

    out: list[dict] = []
    for r in range(2, ws.max_row + 1):
        sec = _safe_str(ws.cell(r, sec_col).value) if sec_col else ""
        title = _safe_str(ws.cell(r, title_col).value) if title_col else ""
        content = _safe_str(ws.cell(r, content_col).value) if content_col else ""
        if not title and not content:
            continue

        if enabled_col is not None:
            en = _safe_str(ws.cell(r, enabled_col).value).upper()
            if en in ("N", "NO", "0", "FALSE", "F"):
                continue

        order = 0
        if order_col is not None:
            ov = ws.cell(r, order_col).value
            try:
                order = int(float(ov))
            except Exception:
                order = 0

        out.append({
            "section": sec,
            "title": title or sec or "안내",
            "content": content,
            "order": order,
        })

    return out, True

def parse_map_general_ed(wb) -> tuple[dict[str, dict], bool]:
    """(선택) MAP_GeneralEd 시트에서 교양(영역/대상/비고) 메타데이터를 읽습니다.

    권장 형식(1행 헤더, 2행부터 데이터):
      학수번호 | 분반 | 교양구분 | 교양영역(대) | 교양영역(소) | 수강대상단과 | 수강대상학과 | 수강대상학년 | 교양비고 | source

    반환:
      (gened_map, exists)
      - gened_map: {courseId: {genedType, genedAreaMain, genedAreaSub, genedAudienceCollege, genedAudienceDept, genedAudienceGrade, genedNote, genedSource}}
    """
    name_candidates = ["MAP_GeneralEd", "MAP_GeneralED", "MAP_Gened", "MAP_GeneralEducation"]
    ws = None
    for nm in name_candidates:
        if nm in wb.sheetnames:
            ws = wb[nm]
            break
    if ws is None:
        return {}, False

    headers = [ws.cell(1, c).value for c in range(1, ws.max_column + 1)]
    cid_col = _find_header_col(headers, ["courseid"])
    code_col = _find_header_col(headers, ["학수", "coursecode", "code"])
    sec_col = _find_header_col(headers, ["분반", "section"])
    type_col = _find_header_col(headers, ["교양구분", "이수"])
    area1_col = _find_header_col(headers, ["교양영역(대)", "영역(대)", "대영역", "영역대"])
    area2_col = _find_header_col(headers, ["교양영역(소)", "영역(소)", "소영역", "영역소"])
    aud_college_col = _find_header_col(headers, ["수강대상단과", "대상단과", "단과"])
    aud_dept_col = _find_header_col(headers, ["수강대상학과", "대상학과", "학과"])
    aud_grade_col = _find_header_col(headers, ["수강대상학년", "대상학년", "학년"])
    note_col = _find_header_col(headers, ["교양비고", "비고", "note", "remark"])
    src_col = _find_header_col(headers, ["source", "출처"])

    if note_col is None:
        note_col = 9  # 권장 포맷 기준

    bucket: dict[str, dict] = {}
    notes_bucket: dict[str, list[str]] = defaultdict(list)

    for r in range(2, ws.max_row + 1):
        course_id = ""
        if cid_col is not None:
            course_id = _safe_str(ws.cell(r, cid_col).value).replace("-", "").strip()
        else:
            if code_col is None:
                code_col = 1
            if sec_col is None:
                sec_col = 2
            code = ws.cell(r, code_col).value
            sec = ws.cell(r, sec_col).value
            if code in (None, "") or sec in (None, ""):
                continue
            code_str = _safe_int_to_str(code)
            try:
                sec_str = _zfill2(int(sec))
            except Exception:
                sec_str = str(sec).strip()
                if sec_str.isdigit() and len(sec_str) == 1:
                    sec_str = "0" + sec_str
            course_id = code_str + sec_str

        if not course_id:
            continue

        item = bucket.get(course_id) or {
            "genedType": "",
            "genedAreaMain": "",
            "genedAreaSub": "",
            "genedAudienceCollege": "",
            "genedAudienceDept": "",
            "genedAudienceGrade": "",
            "genedNote": "",
            "genedSource": "",
        }

        def fill(k, v):
            v = _safe_str(v)
            if v and not item.get(k):
                item[k] = v

        if type_col is not None:
            fill("genedType", ws.cell(r, type_col).value)
        if area1_col is not None:
            fill("genedAreaMain", ws.cell(r, area1_col).value)
        if area2_col is not None:
            fill("genedAreaSub", ws.cell(r, area2_col).value)
        if aud_college_col is not None:
            fill("genedAudienceCollege", ws.cell(r, aud_college_col).value)
        if aud_dept_col is not None:
            fill("genedAudienceDept", ws.cell(r, aud_dept_col).value)
        if aud_grade_col is not None:
            fill("genedAudienceGrade", ws.cell(r, aud_grade_col).value)
        if src_col is not None:
            fill("genedSource", ws.cell(r, src_col).value)

        note = _safe_str(ws.cell(r, note_col).value)
        if note:
            notes_bucket[course_id].append(note)

        bucket[course_id] = item

    # note merge
    for cid, notes in notes_bucket.items():
        uniq = list(OrderedDict.fromkeys([n.strip() for n in notes if n and str(n).strip()]))
        if cid in bucket:
            bucket[cid]["genedNote"] = " / ".join(uniq)

    return bucket, True




def parse_microdegree_and_codeshare(raw_xlsm: Path) -> tuple[dict[str, list[str]], set[str]]:
    """원본 수강편람(.xlsm)의 '마이크로디그리', '코드쉐어안내' 시트에서 매핑을 뽑습니다.

    반환:
      - micro_map: 마이크로디그리명 -> [courseId, ...]
      - codeshare_set: {courseId, ...}

    주의: openpyxl은 엑셀 수식을 계산하지 못하므로, 원본 파일에 "저장된 계산 결과"가 있어야 합니다.
    (일반적으로 배포용 수강편람은 이미 계산된 값이 저장되어 있어 문제 없습니다.)
    """
    wb = openpyxl.load_workbook(raw_xlsm, data_only=True, keep_vba=True)

    micro_map: dict[str, list[str]] = defaultdict(list)
    codeshare_set: set[str] = set()

    # 1) 마이크로디그리
    if "마이크로디그리" in wb.sheetnames:
        ws = wb["마이크로디그리"]
        # header row 찾기
        header_row = None
        for r in range(1, min(ws.max_row, 200) + 1):
            row = [ws.cell(r, c).value for c in range(1, min(ws.max_column, 30) + 1)]
            if any(isinstance(v, str) and "마이크로디그리" in v for v in row) and any(
                isinstance(v, str) and "학수번호" in v for v in row
            ):
                header_row = r
                break
        if header_row:
            # 컬럼 위치 파악
            headers = [ws.cell(header_row, c).value for c in range(1, ws.max_column + 1)]
            col = {str(h).strip(): i + 1 for i, h in enumerate(headers) if h is not None}
            # 필수 컬럼
            need = ["마이크로디그리 명", "학수번호", "분반"]
            if all(k in col for k in need):
                for r in range(header_row + 1, ws.max_row + 1):
                    md_name = ws.cell(r, col["마이크로디그리 명"]).value
                    code = ws.cell(r, col["학수번호"]).value
                    sec = ws.cell(r, col["분반"]).value
                    if not md_name or code in (None, "") or sec in (None, ""):
                        continue
                    md_name = _safe_str(md_name)
                    code_str = _safe_int_to_str(code)
                    sec_str = _safe_str(sec)
                    if sec_str.isdigit():
                        sec_str = sec_str.zfill(2)
                    course_id = code_str + sec_str
                    if course_id not in micro_map[md_name]:
                        micro_map[md_name].append(course_id)

    # 2) 코드쉐어
    if "코드쉐어안내" in wb.sheetnames:
        ws = wb["코드쉐어안내"]
        header_row = None
        for r in range(1, min(ws.max_row, 200) + 1):
            row = [ws.cell(r, c).value for c in range(1, min(ws.max_column, 30) + 1)]
            if any(isinstance(v, str) and "학수번호" in v for v in row) and any(
                isinstance(v, str) and "분반" in v for v in row
            ):
                header_row = r
                break
        if header_row:
            headers = [ws.cell(header_row, c).value for c in range(1, ws.max_column + 1)]
            col = {str(h).strip(): i + 1 for i, h in enumerate(headers) if h is not None}
            if "학수번호" in col and "분반" in col:
                for r in range(header_row + 1, ws.max_row + 1):
                    code = ws.cell(r, col["학수번호"]).value
                    sec = ws.cell(r, col["분반"]).value
                    if code in (None, "") or sec in (None, ""):
                        continue
                    code_str = _safe_int_to_str(code)
                    sec_str = _safe_str(sec)
                    if sec_str.isdigit():
                        sec_str = sec_str.zfill(2)
                    course_id = code_str + sec_str
                    codeshare_set.add(course_id)

    return dict(micro_map), codeshare_set


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("xlsx", help="개선안 엑셀 파일 경로(.xlsx)")
    ap.add_argument("--raw-xlsm", default="", help="원본 수강편람(.xlsm) 경로(마이크로디그리/코드쉐어 포함 시)")
    ap.add_argument("--term", default="", help="예: 2026-1")
    ap.add_argument("--out", default="data.json", help="출력 JSON 파일명")
    args = ap.parse_args()

    xlsx_path = Path(args.xlsx)
    if not xlsx_path.exists():
        raise SystemExit(f"파일을 찾을 수 없습니다: {xlsx_path}")

    raw_xlsm = Path(args.raw_xlsm) if args.raw_xlsm else None
    if raw_xlsm and not raw_xlsm.exists():
        raise SystemExit(f"raw-xlsm 파일을 찾을 수 없습니다: {raw_xlsm}")

    wb = openpyxl.load_workbook(xlsx_path, data_only=False)

    core_map = build_core_map(wb)
    dept_pair_map, dept_map = build_dept_targets(wb["MAP_CoreMajor"])
    link_map_list, link_map_raw = build_link_map_list(wb["MAP_LinkProgram"])
    extra_map_list, extra_map_raw = build_link_map_list(wb["MAP_ExtraRecognition"])

    slot_times = build_slot_times(wb)

    # (선택) xlsx 내부에서 관리하는 추가 데이터(없어도 동작)
    notes_map, _has_notes_sheet = parse_map_course_notes(wb)
    notices, _has_notices_sheet = parse_notices(wb)
    gened_map, _has_gened_sheet = parse_map_general_ed(wb)
    micro_map_sheet, has_micro_sheet = parse_map_microdegree(wb)
    codeshare_sheet, has_codeshare_sheet = parse_map_codeshare(wb)

    raw_micro_map: dict[str, list[str]] = {}
    raw_codeshare_set: set[str] = set()
    if raw_xlsm:
        raw_micro_map, raw_codeshare_set = parse_microdegree_and_codeshare(raw_xlsm)

    # 우선순위: MAP_ 시트가 있으면 그 값을 사용(담당자가 엑셀로 직접 관리 가능)
    # 시트가 존재하지만 비어있으면(유효 데이터 0행) raw-xlsm 결과로 폴백합니다.
    micro_map: dict[str, list[str]] = micro_map_sheet if (has_micro_sheet and micro_map_sheet) else raw_micro_map
    codeshare_set: set[str] = codeshare_sheet if (has_codeshare_sheet and codeshare_sheet) else raw_codeshare_set

    # courseId -> [microdegree names]
    micro_by_course: dict[str, list[str]] = defaultdict(list)
    for md_name, ids in micro_map.items():
        for cid in ids:
            micro_by_course[cid].append(md_name)

    ws_courses = wb["COURSES"]
    headers = [ws_courses.cell(1, c).value for c in range(1, ws_courses.max_column + 1)]
    idx = {h: i + 1 for i, h in enumerate(headers) if h is not None}

    def cell(r: int, h: str):
        return ws_courses.cell(r, idx[h]).value

    def cell_opt(r: int, h: str):
        col = idx.get(h)
        if not col:
            return None
        return ws_courses.cell(r, col).value

    # ---- 1) row-level로 먼저 읽고(courseId 기준으로 합치기) ----
    rows_by_id: dict[str, list[dict]] = defaultdict(list)

    for r in range(2, ws_courses.max_row + 1):
        code = cell(r, "학수번호")
        title = cell(r, "과목명")
        if (code in (None, "")) and not title:
            continue

        code_str = _safe_int_to_str(code)
        section = cell(r, "분반")
        try:
            sec_str = _zfill2(int(section))
        except Exception:
            sec_str = str(section).strip() if section is not None else ""
            if sec_str.isdigit() and len(sec_str) == 1:
                sec_str = "0" + sec_str

        course_id = code_str + sec_str

        college = _safe_str(cell(r, "대학"))
        dept = _safe_str(cell(r, "학부/학과"))
        major = _safe_str(cell(r, "전공"))

        key_open = f"{college}|{dept}|{major}"
        core = core_map.get(key_open, "")
        std = core if core else major

        recog_list: list[str] = []
        for x in [
            std,
            *(link_map_list.get(course_id, [])),
            *(extra_map_list.get(course_id, [])),
        ]:
            if x and x not in recog_list:
                recog_list.append(x)

        time_str = _safe_str(cell(r, "강의시간"))
        days = sorted(set(re.findall(r"[월화수목금토일]", time_str)))

        grade_val = cell(r, "학년")
        if isinstance(grade_val, (int, float)) and not (
            isinstance(grade_val, float) and math.isnan(grade_val)
        ):
            try:
                grade_out = int(grade_val)
            except Exception:
                grade_out = _safe_str(grade_val)
        else:
            grade_out = _safe_str(grade_val)

        instructor_name = _safe_str(cell(r, "담당교수"))
        lead = _is_truthy(cell(r, "대표교수여부"))
        note_str = _safe_str(cell_opt(r, "비고"))

        rows_by_id[course_id].append(
            {
                # course core fields(대표 1개만 사용)
                "courseCode": code_str,
                "section": sec_str,
                "courseId": course_id,
                "title": _safe_str(title),
                "category": _safe_str(cell(r, "이수구분")),
                "college": college,
                "dept": dept,
                "major": major,
                "openCore": core,
                "grade": grade_out,
                "credits": _safe_str(cell(r, "학점(학점-강의-실습)")),
                "time": time_str,
                "room": _safe_str(cell(r, "강의실")),
                "recognitions": recog_list,
                "days": days,
                "linkedRaw": link_map_raw.get(course_id, ""),
                "extraRaw": extra_map_raw.get(course_id, ""),
                # instructor row fields
                "_instructor": instructor_name,
                "_lead": lead,
                "_note": note_str,
            }
        )

    # ---- 2) courseId 기준으로 합치기 (교수 2명 이상) ----
    courses: list[dict] = []
    for course_id, rows in rows_by_id.items():
        # base: 첫 행
        base = dict(rows[0])
        base.pop("_instructor", None)
        base.pop("_lead", None)
        base.pop("_note", None)

        # instructors
        seen = set()
        leads = []
        others = []
        for rr in rows:
            name = rr.get("_instructor", "")
            if not name or name in seen:
                continue
            seen.add(name)
            item = {"name": name, "lead": bool(rr.get("_lead"))}
            if item["lead"]:
                leads.append(item)
            else:
                others.append(item)

        instructors = leads + others
        base["instructors"] = instructors
        base["instructor"] = ", ".join([x["name"] for x in instructors])
        base["leadInstructor"] = leads[0]["name"] if leads else (instructors[0]["name"] if instructors else "")

        # note(비고): COURSES 시트의 '비고' 컬럼 또는 MAP_CourseNotes(우선)에서 가져옵니다.
        notes = []
        for rr in rows:
            n = rr.get("_note", "")
            if n and n not in notes:
                notes.append(n)
        note_merged = " / ".join(notes)
        note_final = notes_map.get(course_id, "") or note_merged

        # (선택) 교양 메타데이터(MAP_GeneralEd)
        gd = gened_map.get(course_id)
        if gd:
            # 별도 필드로도 담아둠(웹에서 표시/검색 용)
            base.update(gd)

            # 비고(note)에는 교양비고를 뒤에 붙입니다(중복 방지)
            gn = _safe_str(gd.get("genedNote", ""))
            if gn:
                if note_final:
                    if gn not in note_final:
                        note_final = note_final + " / " + gn
                else:
                    note_final = gn

            # 수강대상 학과가 있는 교양필수는, 해당 학과의 target(핵심전공/전공)을 recognitions에 추가하여
            # '학생 기준' 모드에서도 해당 학생들에게 노출될 수 있게 합니다.
            extra_targets = _expand_gened_targets(gd, dept_pair_map, dept_map)
            if extra_targets:
                rec_list = base.get("recognitions") or []
                for t in extra_targets:
                    if t and t not in rec_list:
                        rec_list.append(t)
                base["recognitions"] = rec_list

        base["note"] = note_final

        # microdegree / codeshare
        mds = micro_by_course.get(course_id, [])
        base["microdegrees"] = sorted(set(mds))
        base["isCodeShare"] = course_id in codeshare_set

        courses.append(base)

    # ---- 3) 단과대학-학과(학부/학과)-전공 트리 만들기 ----
    ws_core = wb["MAP_CoreMajor"]
    tree: dict[str, dict[str, list[dict]]] = defaultdict(lambda: defaultdict(list))

    for r in range(2, ws_core.max_row + 1):
        college = _safe_str(ws_core.cell(r, 2).value)
        dept = _safe_str(ws_core.cell(r, 3).value)
        major = _safe_str(ws_core.cell(r, 4).value)
        core = _safe_str(ws_core.cell(r, 5).value)
        if not college or not dept or not major:
            continue
        target = core if core else major

        # dept 레벨(학과만 선택해도 되도록): dept가 하나의 target만 가지면 그 target, 여러개면 'ALL'
        # -> JS에서 dept 선택 시 해당 dept의 target들을 모두 OR로 보여줄 수 있게 targets 배열로 구성
        tree[college][dept].append({"major": major, "target": target})

    org_tree = []
    for college in sorted(tree.keys(), key=lambda x: x.lower()):
        depts = []
        for dept in sorted(tree[college].keys(), key=lambda x: x.lower()):
            majors_raw = tree[college][dept]
            # 중복 제거
            uniq = OrderedDict()
            for it in majors_raw:
                k = (it["major"], it["target"])
                if k not in uniq:
                    uniq[k] = it
            majors = list(uniq.values())
            majors.sort(key=lambda x: x["major"].lower())
            targets = list(OrderedDict.fromkeys([m["target"] for m in majors]))
            depts.append({"dept": dept, "targets": targets, "majors": majors})
        org_tree.append({"college": college, "depts": depts})

    microdegrees = sorted(micro_map.keys(), key=lambda x: x.lower())

    payload = {
        "term": args.term or "",
        "generatedAt": _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "orgTree": org_tree,
        "microdegrees": microdegrees,
        "slotTimes": slot_times,
        "notices": notices,
        "courses": courses,
    }

    out_json = xlsx_path.parent / args.out
    out_json.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    out_js = out_json.with_suffix(".js")
    out_js.write_text(
        "window.TIMETABLE_DATA = " + json.dumps(payload, ensure_ascii=False) + ";\n",
        encoding="utf-8",
    )

    print(f"OK: {out_json}")
    print(f"OK: {out_js}")


if __name__ == "__main__":
    main()
