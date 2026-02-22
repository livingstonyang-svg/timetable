# 시간표 조회 웹(정적) 스타터팩 v7

이 폴더는 **서버 없이도**(정적 파일만으로) 동작하는 시간표 조회 페이지입니다.

## 포함 기능
- **학과/전공 빠른검색**: 몇 글자만 입력하면 후보가 뜨고 선택 시 단과대학/학과/전공이 자동 설정
- **단과대학 → 학과 → (전공 선택)** 방식도 그대로 유지(드롭다운)
- `조회 기준`:
  - **내 전공(전공인정) 기준**: 학생 관점(추천)
  - **개설 학과(핵심전공) 기준**: 개설 주체 관점
- 동일 학수번호-분반에 **교수가 2명 이상** 있으면 과목 1개로 합쳐 표시
  - 대표교수(대표교수여부=Y)는 **굵은 글씨**로 강조
- (선택) **마이크로디그리 / 코드쉐어** 모아보기
- **교양(영역) 모아보기**: 검색 대상에서 `교양(영역)` 선택 → 교양구분/교양영역(대/소)로 필터링
- **학년(선택) 필터**: 이수구분 옆에서 1~5학년 필터 가능
- **안내/주의사항(텍스트)**: 엑셀 `NOTICES` 시트에 작성 → 화면 상단 "안내/주의사항"으로 표시
- 과목 **담기/빼기** (내 시간표)
  - (기본값) **시간 중복 과목은 담기 차단**(내 시간표 탭에서 끌 수 있음)
- **시간 중복 자동 표시**
  - 기본: 시간코드 기준(월1/화A 등)
  - (선택) 엑셀에 `MAP_TimeSlots` 시트를 추가하면 **실제 시각(HH:MM) 기준 중복**도 계산
- (선택) 과목 **비고(안내문)** 표시
  - `COURSES` 시트의 `비고` 컬럼 또는
  - `MAP_CourseNotes` 시트에서 (학수번호+분반 기준)으로 관리
- ✅ (v6) **교양(교필/교선) 영역/대상/비고 메타데이터** 지원
  - `MAP_GeneralEd` 시트
  - `import_gened_xlsm.py`로 관리부서 제공 .xlsm에서 자동 추출 가능

## 파일 설명
- `index.html` : 화면
- `style.css`  : 스타일
- `app.js`     : 동작 로직
- `data.json`  : 시간표 데이터(JSON)
- `data.js`    : file://(더블클릭)로 열어도 동작하게 만든 데이터(= window.TIMETABLE_DATA)
- `export_timetable.py` : **템플릿/개선 엑셀(.xlsx)** → data.json/data.js 생성
- `timetable_data_template_v6.xlsx` : **입력용 템플릿(빈 구조)** — 여기에 데이터를 넣고 export 실행
- `import_gened_xlsm.py` : **교양(교필/교선) .xlsm → MAP_GeneralEd** 자동 반영

## 실행 방법(가장 쉬움)
1) 이 폴더를 그대로 복사/업로드
2) `index.html` 더블클릭

정상이라면 화면 상단에 `과목수 2,3xx개` 같은 문구가 보입니다.

### 만약 그래도 안 뜨면(사내 보안/브라우저 정책)
아래 중 하나로 열면 100% 됩니다.

- Python 로컬 서버:
  ```bash
  python -m http.server 8000
  ```
  그리고 브라우저에서 `http://localhost:8000`

- VS Code라면 Live Server 확장 사용

## 학기 데이터 업데이트(중요)
### 1) 기본(전공/핵심전공/연계·융합 전공인정만)
템플릿 엑셀을 수정한 뒤, 같은 폴더에서:

```bash
pip install openpyxl
python export_timetable.py "timetable_data_template_v6.xlsx" --term 2026-1 --out data.json
```

그러면 `data.json`과 `data.js`가 새로 생성됩니다.

### 2) 교양(교필/교선) 영역/대상/비고를 같이 관리하고 싶을 때
관리부서에서 주는 교양 파일(.xlsm)이 있다면, 먼저 아래를 실행해 `MAP_GeneralEd`를 채웁니다.

```bash
python import_gened_xlsm.py --gened "관리부서_교양파일.xlsm" --template "timetable_data_template_v6.xlsx"
```

그 다음 export를 실행하면, 교양비고는 `note`에 자동으로 합쳐져 웹 화면에 반영됩니다.

> `MAP_GeneralEd`는 **원자료(COURSES)를 새로 붙여넣어도 사라지지 않는 '메타데이터 레이어'**로 두는 것을 권장합니다.

### 3) 마이크로디그리/코드쉐어 입력 방법
아래 2가지 중 택1입니다.

- **(추천) xlsx에서 직접 관리**: `MAP_MicroDegree`, `MAP_CodeShare` 시트를 만들고 내용을 입력
  - 이 경우 `--raw-xlsm` 없이도 표시됩니다.
- **(자동 추출) 원본 수강편람(.xlsm)에서 가져오기**: `--raw-xlsm` 옵션 사용
  - 단, xlsx에 `MAP_MicroDegree`/`MAP_CodeShare` 시트가 **존재하면 그 값이 우선**됩니다.

```bash
python export_timetable.py "timetable_data_template_v6.xlsx" \
  --raw-xlsm "원본_수강편람.xlsm" \
  --term 2026-1 --out data.json
```

## 배포
GitHub Pages / 학교 서버 / S3 같은 정적 호스팅에 이 폴더 파일을 그대로 올리면 끝입니다.

- 보통은 **`data.json` / `data.js`만 교체 업로드**해도 최신화됩니다.
