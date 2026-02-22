// 2026-1 수업시간표 조회 (정적 웹앱)
// v3 기능
// - 단과대학 → 학과 → (전공 선택) UI
// - 동일 학수번호-분반에 교수 2명 이상인 경우: 교수 목록으로 표기, 대표교수(lead) 굵게 표시
// - (선택) 마이크로디그리 / 코드쉐어 필터
// - data.js(window.TIMETABLE_DATA) 우선, 없으면 data.json fetch

let DATA = null;
let COURSES = [];
let COURSE_BY_ID = new Map();

let FILTERED = [];
const PAGE_SIZE = 50;
let shown = 0;

const CART_KEY = "timetable_cart_v1";
let CART = new Set(); // courseId

// 사용자 설정(브라우저에 저장)
const SETTINGS_KEY = "timetable_settings_v4";
let SETTINGS = { blockConflicts: true };

// 빠른검색(학과/전공) 인덱스
let ORG_INDEX = []; // [{type, display, college, dept, target, major, search}]
let TARGET_TO_ORG_ITEM = new Map();

// 교시(시간코드) -> 실제 시간 매핑(선택)
// data.json에 slotTimes가 있으면 자동 활성화됩니다.
let SLOT_TIMES = null; // Map(slot -> {start,end,startMin,endMin,label})

let GENED_SUB_BY_MAIN = new Map(); // genedAreaMain -> Set(genedAreaSub)


const DAYS_ORDER = ["월","화","수","목","금","토","일"];
const SLOT_ORDER = ["A","B","C","D","E","F","G", "0","1","2","3","4","5","6","7","8","9","10","11","12","13","14","15"];
const SLOT_RANK = new Map(SLOT_ORDER.map((s,i)=>[s,i]));

// 조직 트리
let ORG = []; // DATA.orgTree
let COLLEGES = [];
let DEPT_BY_COLLEGE = new Map(); // college -> [deptObj]
let DEPT_INFO = new Map(); // key college||dept -> deptObj

function normalize(s){
  return (s || "").toString().trim();
}

function courseHasGrade(c, g){
  const raw = (c && c.grade != null) ? String(c.grade).trim() : '';
  if(!raw) return false;
  // common formats: "1", "1,2", "1~4", "1-4"
  const gg = String(g).trim();
  if(!gg) return true;

  // range
  const range = raw.match(/(\d+)\s*[~\-]\s*(\d+)/);
  if(range){
    const a = parseInt(range[1], 10);
    const b = parseInt(range[2], 10);
    const x = parseInt(gg, 10);
    if(!Number.isNaN(a) && !Number.isNaN(b) && !Number.isNaN(x)){
      const lo = Math.min(a,b), hi = Math.max(a,b);
      return x >= lo && x <= hi;
    }
  }

  const nums = raw.match(/\d+/g) || [];
  return nums.includes(gg);
}


function loadSettings(){
  try{
    const obj = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    if(obj && typeof obj === "object"){
      if("blockConflicts" in obj) SETTINGS.blockConflicts = !!obj.blockConflicts;
    }
  }catch(e){}
}

function saveSettings(){
  try{ localStorage.setItem(SETTINGS_KEY, JSON.stringify(SETTINGS)); }catch(e){}
}


function escapeHtml(s){
  return (s ?? "").toString()
    .replace(/&/g,"&amp;")
    .replace(/</g,"&lt;")
    .replace(/>/g,"&gt;")
    .replace(/\"/g,"&quot;")
    .replace(/'/g,"&#39;");
}

function parseTimeSlots(timeStr){
  // 예: "화A,목A" / "금13,14,15" / "목10,11/화10,11"
  const s = (timeStr || "").toString().replace(/\s+/g,'');
  if(!s) return [];
  const groups = s.split('/');
  const out = [];
  for(const g of groups){
    if(!g) continue;
    const toks = g.split(',');
    let day = null;
    for(const tok0 of toks){
      const tok = tok0.trim();
      if(!tok) continue;
      const m = tok.match(/^([월화수목금토일])(.*)$/);
      if(m){
        day = m[1];
        const rest = m[2];
        if(rest) out.push({day, slot: rest});
      }else if(day){
        out.push({day, slot: tok});
      }
    }
  }
  // expand numeric ranges like 1~3 or 1-3
  const expanded = [];
  for(const p of out){
    const m = p.slot.match(/^(\d+)[~-](\d+)$/);
    if(m){
      let a = parseInt(m[1],10), b = parseInt(m[2],10);
      const step = a <= b ? 1 : -1;
      for(let n=a; (step>0 ? n<=b : n>=b); n+=step){
        expanded.push({day:p.day, slot:String(n)});
      }
    }else{
      expanded.push(p);
    }
  }
  return expanded;
}

function slotCompare(a,b){
  const ra = SLOT_RANK.has(a) ? SLOT_RANK.get(a) : 999;
  const rb = SLOT_RANK.has(b) ? SLOT_RANK.get(b) : 999;
  if(ra !== rb) return ra - rb;

  const na = parseInt(a,10), nb = parseInt(b,10);
  if(!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
  return a.localeCompare(b,'ko');
}

function parseHHMM(s){
  const t = (s || "").toString().trim();
  const m = t.match(/^(\d{1,2}):(\d{2})$/);
  if(!m) return null;
  const hh = parseInt(m[1],10);
  const mm = parseInt(m[2],10);
  if(Number.isNaN(hh) || Number.isNaN(mm)) return null;
  return hh*60 + mm;
}

function minutesToHHMM(min){
  const m = Math.max(0, Math.floor(min));
  const hh = Math.floor(m/60);
  const mm = m%60;
  return String(hh).padStart(2,'0') + ":" + String(mm).padStart(2,'0');
}

function buildSlotTimes(){
  SLOT_TIMES = null;
  const raw = DATA && DATA.slotTimes;
  if(!raw || typeof raw !== 'object') return;

  const map = new Map();
  for(const [slot, v] of Object.entries(raw)){
    let start = null, end = null;
    if(Array.isArray(v) && v.length >= 2){
      start = v[0]; end = v[1];
    }else if(v && typeof v === 'object'){
      start = v.start; end = v.end;
    }
    const sm = parseHHMM(start);
    const em = parseHHMM(end);
    if(sm === null || em === null) continue;
    map.set(String(slot), {
      start: String(start),
      end: String(end),
      startMin: sm,
      endMin: em,
      label: `${String(start)}-${String(end)}`
    });
  }
  SLOT_TIMES = map.size ? map : null;
}

function slotLabelHtml(slot){
  const t = SLOT_TIMES && SLOT_TIMES.get(String(slot));
  if(!t) return escapeHtml(slot);
  return `${escapeHtml(slot)}<br><span class="muted">${escapeHtml(t.label)}</span>`;
}

function getSlotRange(slot){
  return SLOT_TIMES ? SLOT_TIMES.get(String(slot)) : null;
}


function loadCart(){
  try{
    const arr = JSON.parse(localStorage.getItem(CART_KEY) || "[]");
    if(Array.isArray(arr)) CART = new Set(arr.map(x=>String(x)));
  }catch(e){
    CART = new Set();
  }
}

function saveCart(){
  try{ localStorage.setItem(CART_KEY, JSON.stringify(Array.from(CART))); }catch(e){}
}

function updateCartBadge(){
  const badge = document.getElementById('cartBadge');
  const n = CART.size;
  if(n>0){
    badge.style.display = 'inline-flex';
    badge.textContent = String(n);
  }else{
    badge.style.display = 'none';
  }
  document.getElementById('cartCount').textContent = String(n);
}

function buildDayChips(){
  const container = document.getElementById('dayChips');
  container.innerHTML = '';
  for(const d of DAYS_ORDER){
    const label = document.createElement('label');
    label.className = 'chip';
    label.innerHTML = `<input type="checkbox" value="${d}"><span>${d}</span>`;
    container.appendChild(label);
  }
}

function getSelectedDays(){
  const inputs = Array.from(document.querySelectorAll('#dayChips input[type="checkbox"]'));
  return inputs.filter(i=>i.checked).map(i=>i.value);
}

function saveSearchState(){
  const state = {
    searchType: document.getElementById('searchType')?.value || '',
    mode: document.getElementById('mode')?.value || '',
    college: document.getElementById('collegeSelect')?.value || '',
    dept: document.getElementById('deptSelect')?.value || '',
    majorTarget: document.getElementById('majorSelect')?.value || '',
    md: document.getElementById('mdSelect')?.value || '',
    keyword: document.getElementById('keyword')?.value || '',
    category: document.getElementById('category')?.value || '',
    grade: document.getElementById('grade')?.value || '',
    genedType: document.getElementById('genedType')?.value || '',
    genedAreaMain: document.getElementById('genedAreaMain')?.value || '',
    genedAreaSub: document.getElementById('genedAreaSub')?.value || '',
    days: getSelectedDays(),
  };
  try{ localStorage.setItem('timetable_state_v3', JSON.stringify(state)); }catch(e){}
}


function buildCategoryOptions(){
  const sel = document.getElementById('category');
  while(sel.options.length > 1) sel.remove(1);

  const set = new Set();
  for(const c of COURSES){
    if(c.category) set.add(c.category);
  }
  const arr = Array.from(set).sort((a,b)=>a.localeCompare(b,'ko'));
  for(const v of arr){
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = v;
    sel.appendChild(opt);
  }
}



function buildGradeOptions(){
  const sel = document.getElementById('grade');
  if(!sel) return;
  while(sel.options.length > 1) sel.remove(1);

  const set = new Set();
  for(const c of COURSES){
    const raw = (c && c.grade != null) ? String(c.grade).trim() : '';
    if(!raw) continue;
    const nums = raw.match(/\d+/g) || [];
    for(const n of nums){
      if(n) set.add(n);
    }
  }
  const arr = Array.from(set).sort((a,b)=>parseInt(a,10)-parseInt(b,10));
  for(const v of arr){
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = `${v}학년`;
    sel.appendChild(opt);
  }
  sel.disabled = arr.length === 0;
}

function buildGenedOptions(){
  const typeSel = document.getElementById('genedType');
  const mainSel = document.getElementById('genedAreaMain');
  const subSel = document.getElementById('genedAreaSub');
  if(!typeSel || !mainSel || !subSel) return;

  // reset (keep first option = 전체)
  while(typeSel.options.length > 1) typeSel.remove(1);
  while(mainSel.options.length > 1) mainSel.remove(1);
  while(subSel.options.length > 1) subSel.remove(1);

  const types = new Set();
  const mains = new Set();
  GENED_SUB_BY_MAIN = new Map();

  for(const c of COURSES){
    const t = normalize(c.genedType);
    const m = normalize(c.genedAreaMain);
    const s = normalize(c.genedAreaSub);
    if(t) types.add(c.genedType);
    if(m) mains.add(c.genedAreaMain);
    if(m && s){
      const key = c.genedAreaMain;
      if(!GENED_SUB_BY_MAIN.has(key)) GENED_SUB_BY_MAIN.set(key, new Set());
      GENED_SUB_BY_MAIN.get(key).add(c.genedAreaSub);
    }
  }

  const typeArr = Array.from(types).sort((a,b)=>String(a).localeCompare(String(b),'ko'));
  for(const v of typeArr){
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = v;
    typeSel.appendChild(opt);
  }

  const mainArr = Array.from(mains).sort((a,b)=>String(a).localeCompare(String(b),'ko'));
  for(const v of mainArr){
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = v;
    mainSel.appendChild(opt);
  }

  typeSel.disabled = typeArr.length === 0;
  mainSel.disabled = mainArr.length === 0;

  fillGenedAreaSubOptions(mainSel.value);
}

function fillGenedAreaSubOptions(main){
  const subSel = document.getElementById('genedAreaSub');
  if(!subSel) return;
  while(subSel.options.length > 1) subSel.remove(1);

  let set = null;
  const m = normalize(main);
  if(m && GENED_SUB_BY_MAIN.has(main)){
    set = GENED_SUB_BY_MAIN.get(main);
  }else if(!m){
    // union all
    const u = new Set();
    for(const sset of GENED_SUB_BY_MAIN.values()){
      for(const x of sset) u.add(x);
    }
    set = u;
  }

  const arr = set ? Array.from(set).sort((a,b)=>String(a).localeCompare(String(b),'ko')) : [];
  for(const v of arr){
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = v;
    subSel.appendChild(opt);
  }
  subSel.disabled = arr.length === 0;
}

function renderNotices(){
  const row = document.getElementById('noticeRow');
  const box = document.getElementById('noticeBox');
  const btn = document.getElementById('noticeToggle');
  if(!row || !box || !btn) return;

  const notices = (DATA && Array.isArray(DATA.notices)) ? DATA.notices : [];
  if(!notices.length){
    row.style.display = 'none';
    box.style.display = 'none';
    return;
  }

  row.style.display = 'flex';
  btn.style.display = 'inline-block';

  // build
  box.innerHTML = '';
  const sorted = notices.slice().sort((a,b)=>{
    const oa = (a && a.order != null) ? Number(a.order) : 0;
    const ob = (b && b.order != null) ? Number(b.order) : 0;
    if(oa !== ob) return oa - ob;
    return String(a.title||'').localeCompare(String(b.title||''),'ko');
  });

  for(const n of sorted){
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = n.title || n.section || '안내';
    details.appendChild(summary);

    const div = document.createElement('div');
    div.className = 'notice-content';
    div.textContent = (n.content || n.body || '').toString();
    details.appendChild(div);

    box.appendChild(details);
  }

  btn.addEventListener('click', ()=>{
    const open = box.style.display !== 'none';
    box.style.display = open ? 'none' : 'block';
    btn.textContent = open ? '안내/주의사항 보기' : '안내/주의사항 숨기기';
  });
}

function buildOrgIndex(){
  ORG = (DATA && DATA.orgTree) ? DATA.orgTree : [];
  COLLEGES = ORG.map(x=>x.college);
  DEPT_BY_COLLEGE = new Map();
  DEPT_INFO = new Map();

  for(const col of ORG){
    DEPT_BY_COLLEGE.set(col.college, col.depts || []);
    for(const d of (col.depts || [])){
      const key = `${col.college}||${d.dept}`;
      DEPT_INFO.set(key, d);
    }
  }
}

function normalizeSearch(s){
  return (s || "").toString().toLowerCase().replace(/\s+/g,'');
}

function buildOrgSearchIndex(){
  ORG_INDEX = [];
  TARGET_TO_ORG_ITEM = new Map();

  for(const col of ORG){
    const college = col.college;
    for(const d of (col.depts || [])){
      const dept = d.dept;

      // 학과(전공 전체) 엔트리
      ORG_INDEX.push({
        type: 'dept',
        display: dept,
        college,
        dept,
        target: '',
        major: '',
        search: normalizeSearch(`${dept} ${college}`)
      });

      // 전공 엔트리
      for(const m of (d.majors || [])){
        const item = {
          type: 'major',
          display: m.major,
          college,
          dept,
          target: m.target,
          major: m.major,
          search: normalizeSearch(`${m.major} ${dept} ${college} ${m.target}`)
        };
        ORG_INDEX.push(item);
        if(m.target && !TARGET_TO_ORG_ITEM.has(m.target)){
          TARGET_TO_ORG_ITEM.set(m.target, item);
        }
      }
    }
  }

  ORG_INDEX.sort((a,b)=>a.display.localeCompare(b.display,'ko'));
}

function hideOrgSuggest(){
  const box = document.getElementById('orgSuggest');
  if(box){
    box.style.display = 'none';
    box.innerHTML = '';
  }
}

function applyOrgSelection(item){
  if(!item) return;

  const collegeSel = document.getElementById('collegeSelect');
  const deptSel = document.getElementById('deptSelect');
  const majorSel = document.getElementById('majorSelect');

  collegeSel.value = item.college || '';
  fillDeptSelect(item.college || '');
  deptSel.value = item.dept || '';
  fillMajorSelect(item.college || '', item.dept || '');

  if(item.type === 'major' && item.target){
    majorSel.value = item.target;
  }else{
    majorSel.value = '';
  }

  const input = document.getElementById('orgSearch');
  if(input) input.value = item.display || '';

  hideOrgSuggest();

  // 검색 갱신
  saveSearchState();
  filterCourses();
}

function renderOrgSuggest(q){
  const box = document.getElementById('orgSuggest');
  if(!box) return;

  const query = normalizeSearch(q);
  if(!query){
    hideOrgSuggest();
    return;
  }

  // 포함 검색(부분일치) + 가까운 순 정렬
  const matches = ORG_INDEX
    .filter(x => x.search.includes(query))
    .sort((a,b)=>{
      const da = a.search.indexOf(query);
      const db = b.search.indexOf(query);
      if(da !== db) return da - db;
      return a.display.localeCompare(b.display,'ko');
    })
    .slice(0, 8);

  if(!matches.length){
    hideOrgSuggest();
    return;
  }

  box.innerHTML = '';
  for(const it of matches){
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sitem';
    const meta = it.type === 'major'
      ? `${it.college} / ${it.dept}`
      : `${it.college}`;
    btn.innerHTML = `<b>${escapeHtml(it.display)}</b><span class="smeta">${escapeHtml(meta)}</span>`;
    btn.addEventListener('click', ()=>applyOrgSelection(it));
    box.appendChild(btn);
  }
  box.style.display = 'flex';
}

function syncOrgSearchFromSelects(){
  const input = document.getElementById('orgSearch');
  if(!input) return;

  const dept = normalize(document.getElementById('deptSelect').value);
  const majorTarget = normalize(document.getElementById('majorSelect').value);

  if(majorTarget && TARGET_TO_ORG_ITEM.has(majorTarget)){
    input.value = TARGET_TO_ORG_ITEM.get(majorTarget).display;
    return;
  }
  if(dept){
    input.value = dept;
    return;
  }
  input.value = '';
}


function fillCollegeSelect(){
  const sel = document.getElementById('collegeSelect');
  sel.innerHTML = '';

  const opt0 = document.createElement('option');
  opt0.value = '';
  opt0.textContent = '단과대학 선택…';
  sel.appendChild(opt0);

  for(const c of COLLEGES){
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    sel.appendChild(opt);
  }
}

function fillDeptSelect(college){
  const sel = document.getElementById('deptSelect');
  sel.innerHTML = '';

  const opt0 = document.createElement('option');
  opt0.value = '';
  opt0.textContent = college ? '학과 선택…' : '단과대학을 먼저 선택하세요';
  sel.appendChild(opt0);

  const list = college ? (DEPT_BY_COLLEGE.get(college) || []) : [];
  for(const d of list){
    const opt = document.createElement('option');
    opt.value = d.dept;
    opt.textContent = d.dept;
    sel.appendChild(opt);
  }

  sel.disabled = !college;
}

function fillMajorSelect(college, dept){
  const sel = document.getElementById('majorSelect');
  sel.innerHTML = '';

  const opt0 = document.createElement('option');
  opt0.value = '';
  opt0.textContent = dept ? '전공 전체(학과 기준)' : '학과를 먼저 선택하세요';
  sel.appendChild(opt0);

  const key = `${college}||${dept}`;
  const info = (college && dept) ? DEPT_INFO.get(key) : null;
  const majors = info ? (info.majors || []) : [];
  // majors: {major, target}
  for(const m of majors){
    const opt = document.createElement('option');
    opt.value = m.target; // 필터의 target
    opt.textContent = m.major;
    sel.appendChild(opt);
  }

  sel.disabled = !(college && dept);
}

function fillMicrodegreeSelect(){
  const sel = document.getElementById('mdSelect');
  sel.innerHTML = '';

  const mds = (DATA && Array.isArray(DATA.microdegrees)) ? DATA.microdegrees : [];

  const opt0 = document.createElement('option');
  opt0.value = '';
  opt0.textContent = mds.length ? '마이크로디그리 선택…' : '마이크로디그리 데이터 없음';
  sel.appendChild(opt0);

  for(const md of mds){
    const opt = document.createElement('option');
    opt.value = md;
    opt.textContent = md;
    sel.appendChild(opt);
  }

  sel.disabled = !mds.length;
}

function updateControlsVisibility(){
  const t = document.getElementById('searchType').value;
  document.getElementById('controls-major').style.display = (t === 'major') ? 'block' : 'none';
  document.getElementById('controls-gened').style.display = (t === 'gened') ? 'block' : 'none';
  document.getElementById('controls-md').style.display = (t === 'microdegree') ? 'block' : 'none';
  document.getElementById('controls-codeshare').style.display = (t === 'codeshare') ? 'block' : 'none';
}

function getSelectedTargets(){
  const searchType = document.getElementById('searchType').value;

  if(searchType === 'major'){
    const college = normalize(document.getElementById('collegeSelect').value);
    const dept = normalize(document.getElementById('deptSelect').value);
    const majorTarget = normalize(document.getElementById('majorSelect').value);
    if(!college || !dept) return [];

    if(majorTarget){
      return [majorTarget];
    }
    const info = DEPT_INFO.get(`${college}||${dept}`);
    return info ? (info.targets || []) : [];
  }

  if(searchType === 'microdegree'){
    const md = normalize(document.getElementById('mdSelect').value);
    return md ? [md] : [];
  }

  if(searchType === 'codeshare'){
    // target 개념 없음
    return ['__CODESHARE__'];
  }

  return [];
}

function courseMatchesMajorMode(course, targets, mode){
  if(!targets || !targets.length) return false;

  if(mode === 'student'){
    const rec = course.recognitions || [];
    return targets.some(t => rec.includes(t));
  }

  // open mode: 핵심전공 기준(없으면 개설전공)
  return targets.some(t => {
    if(course.openCore) return course.openCore === t;
    return course.major === t;
  });
}

function courseMatchesSearchType(course){
  const t = document.getElementById('searchType').value;

  if(t === 'major'){
    const mode = document.getElementById('mode').value;
    const targets = getSelectedTargets();
    return courseMatchesMajorMode(course, targets, mode);
  }

  if(t === 'gened'){
    return !!(course.genedType || course.genedAreaMain || course.genedAreaSub);
  }

  if(t === 'microdegree'){
    const md = normalize(document.getElementById('mdSelect').value);
    if(!md) return false;
    return (course.microdegrees || []).includes(md);
  }

  if(t === 'codeshare'){
    return !!course.isCodeShare;
  }

  return false;
}

function filterCourses(){
  const searchType = document.getElementById('searchType').value;
  const keyword = normalize(document.getElementById('keyword').value);
  const category = normalize(document.getElementById('category').value);
  const grade = normalize(document.getElementById('grade').value);
  const selectedDays = getSelectedDays();

  // 교양(영역) 필터: 교양 검색 탭에서만 적용
  const genedType = normalize(document.getElementById('genedType')?.value);
  const genedAreaMain = normalize(document.getElementById('genedAreaMain')?.value);
  const genedAreaSub = normalize(document.getElementById('genedAreaSub')?.value);

  // 필수 조건
  if(searchType === 'major'){
    const college = normalize(document.getElementById('collegeSelect').value);
    const dept = normalize(document.getElementById('deptSelect').value);
    if(!college || !dept){
      FILTERED = [];
      shown = 0;
      updateSearchUI();
      return;
    }
  }
  if(searchType === 'microdegree'){
    const md = normalize(document.getElementById('mdSelect').value);
    if(!md){
      FILTERED = [];
      shown = 0;
      updateSearchUI();
      return;
    }
  }

  FILTERED = COURSES.filter(c => {
    if(!courseMatchesSearchType(c)) return false;
    if(category && c.category !== category) return false;
    if(grade && !courseHasGrade(c, grade)) return false;

    if(searchType === 'gened'){
      if(genedType && (c.genedType||'') !== genedType) return false;
      if(genedAreaMain && (c.genedAreaMain||'') !== genedAreaMain) return false;
      if(genedAreaSub && (c.genedAreaSub||'') !== genedAreaSub) return false;
    }

    if(selectedDays.length){
      const days = c.days || [];
      const ok = selectedDays.some(d => days.includes(d));
      if(!ok) return false;
    }

    if(keyword){
      const blob = `${c.courseCode} ${c.section} ${c.title} ${c.instructor} ${c.time} ${c.room} ${c.category} ${c.grade} ${ (c.microdegrees||[]).join(' ') } ${c.note||''} ${c.genedType||''} ${c.genedAreaMain||''} ${c.genedAreaSub||''} ${c.genedAudienceCollege||''} ${c.genedAudienceDept||''} ${c.genedAudienceGrade||''}`.toLowerCase();
      if(!blob.includes(keyword.toLowerCase())) return false;
    }
    return true;
  });

  FILTERED.sort((a,b)=>{
    const ta = a.time || '';
    const tb = b.time || '';
    const cmp = ta.localeCompare(tb,'ko');
    if(cmp !== 0) return cmp;
    return (a.title || '').localeCompare((b.title || ''),'ko');
  });

  shown = 0;
  updateSearchUI();
  renderMore(true);
}

function formatCourseId(c){
  return `${c.courseCode}-${c.section}`;
}

function isInCart(courseId){
  return CART.has(String(courseId));
}

function addToCart(courseId){
  CART.add(String(courseId));
  saveCart();
  updateCartBadge();
  renderCart();
  syncVisibleButtons();
}

function tryAddToCart(courseId){
  const cid = String(courseId);
  if(SETTINGS.blockConflicts){
    const cand = COURSE_BY_ID.get(cid);
    if(cand){
      const selected = Array.from(CART).map(id=>COURSE_BY_ID.get(String(id))).filter(Boolean);
      const {conflictCourseIds} = computeConflicts(selected.concat([cand]));
      if(conflictCourseIds.has(cid)){
        alert('이미 담은 과목과 시간이 겹쳐서 담을 수 없습니다.\n\n(필요하면 내 시간표 탭에서 “시간 중복 과목은 담기 차단”을 끄세요.)');
        return false;
      }
    }
  }
  addToCart(cid);
  return true;
}


function removeFromCart(courseId){
  CART.delete(String(courseId));
  saveCart();
  updateCartBadge();
  renderCart();
  syncVisibleButtons();
}


function computeTimeConflicts(selectedCourses){
  const timeConflicts = [];
  const timeConflictCourseIds = new Set();

  if(!SLOT_TIMES) return {timeConflicts, timeConflictCourseIds};

  // day -> [{start,end,courseId}]
  const byDay = new Map();

  for(const c of selectedCourses){
    const cid = String(c.courseId);
    for(const p of parseTimeSlots(c.time)){
      const r = getSlotRange(p.slot);
      if(!r) continue;
      if(!byDay.has(p.day)) byDay.set(p.day, []);
      byDay.get(p.day).push({
        start: r.startMin,
        end: r.endMin,
        courseId: cid,
      });
    }
  }

  // day|idA|idB -> [{start,end}]
  const pairIntervals = new Map();

  for(const [day, segs] of byDay.entries()){
    segs.sort((a,b)=>a.start-b.start || a.end-b.end);

    for(let i=0;i<segs.length;i++){
      const a = segs[i];
      for(let j=i+1;j<segs.length;j++){
        const b = segs[j];
        if(b.start >= a.end) break; // 더 이상 겹칠 수 없음(정렬됨)

        if(a.courseId === b.courseId) continue;

        const s = Math.max(a.start, b.start);
        const e = Math.min(a.end, b.end);
        if(s >= e) continue;

        const id1 = a.courseId < b.courseId ? a.courseId : b.courseId;
        const id2 = a.courseId < b.courseId ? b.courseId : a.courseId;
        const key = `${day}|${id1}|${id2}`;
        if(!pairIntervals.has(key)) pairIntervals.set(key, []);
        pairIntervals.get(key).push({start:s, end:e});
      }
    }
  }

  // merge intervals per pair
  for(const [key, ints] of pairIntervals.entries()){
    const [day, id1, id2] = key.split('|');
    ints.sort((a,b)=>a.start-b.start || a.end-b.end);

    const merged = [];
    for(const it of ints){
      const last = merged[merged.length-1];
      if(!last){
        merged.push({start:it.start, end:it.end});
      }else if(it.start <= last.end){
        last.end = Math.max(last.end, it.end);
      }else{
        merged.push({start:it.start, end:it.end});
      }
    }

    for(const it of merged){
      timeConflicts.push({day, start: it.start, end: it.end, ids:[id1,id2]});
      timeConflictCourseIds.add(id1);
      timeConflictCourseIds.add(id2);
    }
  }

  // sort for stable display
  timeConflicts.sort((a,b)=>{
    const da = DAYS_ORDER.indexOf(a.day);
    const db = DAYS_ORDER.indexOf(b.day);
    if(da !== db) return da - db;
    if(a.start !== b.start) return a.start - b.start;
    return a.end - b.end;
  });

  return {timeConflicts, timeConflictCourseIds};
}

function computeConflicts(selectedCourses){
  // 1) 슬롯(시간코드) 기준 중복: 주간표 그리기/셀 하이라이트용
  const occ = new Map(); // day-slot -> list of courseIds
  for(const c of selectedCourses){
    const cid = String(c.courseId);
    for(const p of parseTimeSlots(c.time)){
      const key = `${p.day}-${p.slot}`;
      if(!occ.has(key)) occ.set(key, []);
      occ.get(key).push(cid);
    }
  }

  const slotConflictKeys = [];
  const slotConflictCourseIds = new Set();
  for(const [key, ids] of occ.entries()){
    if(ids.length > 1){
      slotConflictKeys.push({key, ids});
      ids.forEach(id=>slotConflictCourseIds.add(id));
    }
  }

  // 2) (선택) 실제 시간 기준 중복: slotTimes가 있을 때만
  const {timeConflicts, timeConflictCourseIds} = computeTimeConflicts(selectedCourses);

  // 3) 합치기(카드에 '시간 중복' 태그 붙이기/담기 차단용)
  const conflictCourseIds = new Set();
  slotConflictCourseIds.forEach(x=>conflictCourseIds.add(x));
  timeConflictCourseIds.forEach(x=>conflictCourseIds.add(x));

  return {occ, slotConflictKeys, slotConflictCourseIds, timeConflicts, timeConflictCourseIds, conflictCourseIds};
}

function formatInstructorsHtml(c){
  const list = Array.isArray(c.instructors) ? c.instructors : [];
  if(!list.length) return escapeHtml(c.instructor || '');
  return list.map(x => x.lead ? `<b>${escapeHtml(x.name)}</b>` : escapeHtml(x.name)).join(', ');
}

function getLeadInstructorName(c){
  const list = Array.isArray(c.instructors) ? c.instructors : [];
  const lead = list.find(x=>x.lead);
  return lead ? lead.name : (list[0] ? list[0].name : (c.instructor||''));
}

function renderCard(c, context){
  const cid = String(c.courseId);
  const div = document.createElement('div');
  div.className = 'card';
  div.dataset.courseId = cid;

  const top = document.createElement('div');
  top.className = 'card-top';

  const left = document.createElement('div');
  left.style.flex = "1";

  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = c.title || '(과목명 없음)';

  const meta = document.createElement('div');
  meta.className = 'meta';

  const gradeText = c.grade ? `${escapeHtml(String(c.grade))}학년` : '';

  const genedBits = [];
  if(c.genedType) genedBits.push(String(c.genedType));
  if(c.genedAreaMain) genedBits.push(String(c.genedAreaMain));
  if(c.genedAreaSub) genedBits.push(String(c.genedAreaSub));
  const genedText = genedBits.length ? `교양: ${genedBits.join(' · ')}` : '';

  meta.innerHTML = `
    <span><b>${escapeHtml(formatCourseId(c))}</b></span>
    <span>${escapeHtml(c.category || '')}</span>
    ${genedText ? `<span>${escapeHtml(genedText)}</span>` : ''}
    <span>${escapeHtml(c.credits || '')}</span>
    <span>${gradeText}</span>
    <span>${formatInstructorsHtml(c)}</span>
    <span>${escapeHtml(c.time || '')}</span>
    <span>${escapeHtml(c.room || '')}</span>
    <span>개설: ${escapeHtml(c.major || '')}</span>
  `;

  left.appendChild(title);
  left.appendChild(meta);

  if(c.note){
    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = c.note;
    left.appendChild(note);
  }

  const right = document.createElement('div');
  right.style.display = "flex";
  right.style.flexDirection = "column";
  right.style.gap = "8px";
  right.style.alignItems = "flex-end";

  const btn = document.createElement('button');
  btn.className = 'btn small';
  btn.dataset.action = "toggleCart";
  btn.dataset.courseId = cid;

  if(context === "cart"){
    btn.textContent = '빼기';
    btn.classList.add('danger');
    btn.addEventListener('click', ()=>removeFromCart(cid));
  }else{
    btn.addEventListener('click', ()=>{
      if(isInCart(cid)) removeFromCart(cid);
      else tryAddToCart(cid);
      syncVisibleButtons();
    });
  }

  right.appendChild(btn);

  top.appendChild(left);
  top.appendChild(right);
  div.appendChild(top);

  // tags
  const tags = document.createElement('div');
  tags.className = 'tags';

  // special tags
  if(c.isCodeShare){
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = '코드쉐어';
    tags.appendChild(tag);
  }

  // gened tags (limit)
  if(c.genedType){
    const tag = document.createElement('span');
    tag.className = 'tag';
    const t = String(c.genedType);
    tag.textContent = (t.includes('교') ? t : ('교양' + t));
    tags.appendChild(tag);
  }
  if(c.genedAreaMain){
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = String(c.genedAreaMain);
    tags.appendChild(tag);
  }

  const mds = (c.microdegrees || []).slice(0, 3);
  for(const md of mds){
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = md;
    tags.appendChild(tag);
  }

  // recognitions tags (limit)
  const rec = (c.recognitions || []).slice(0, 10);
  for(const t of rec){
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = t;
    tags.appendChild(tag);
  }

  if(tags.childElementCount) div.appendChild(tags);

  return div;
}

function syncVisibleButtons(){
  for(const btn of document.querySelectorAll('button[data-action="toggleCart"]')){
    const cid = btn.dataset.courseId;
    const inCart = isInCart(cid);
    if(inCart){
      btn.textContent = '빼기';
      btn.classList.add('danger');
      btn.classList.remove('secondary');
    }else{
      btn.textContent = '담기';
      btn.classList.remove('danger');
      btn.classList.remove('secondary');
    }
  }
}

function updateSearchUI(){
  document.getElementById('resultCount').textContent = FILTERED.length.toLocaleString();

  document.getElementById('results').innerHTML = '';
  document.getElementById('empty').style.display = FILTERED.length ? 'none' : 'block';

  const moreBtn = document.getElementById('moreBtn');
  moreBtn.style.display = FILTERED.length > PAGE_SIZE ? 'inline-block' : 'none';
}

function renderMore(clear=false){
  const list = document.getElementById('results');
  const moreBtn = document.getElementById('moreBtn');

  if(clear){
    list.innerHTML = '';
    shown = 0;
  }

  const next = FILTERED.slice(shown, shown + PAGE_SIZE);
  for(const c of next){
    list.appendChild(renderCard(c, "search"));
  }
  shown += next.length;

  moreBtn.style.display = shown < FILTERED.length ? 'inline-block' : 'none';
  syncVisibleButtons();
}

function renderCart(){
  const list = document.getElementById('cartList');
  const empty = document.getElementById('cartEmpty');

  const selected = Array.from(CART).map(id=>COURSE_BY_ID.get(String(id))).filter(Boolean);

  list.innerHTML = '';
  empty.style.display = selected.length ? 'none' : 'block';

  const {slotConflictKeys, timeConflicts, conflictCourseIds} = computeConflicts(selected);

  const conflictSummary = document.getElementById('conflictSummary');

  // 실제 시간 기준 중복(가능할 때) → 없으면 슬롯 기준 중복
  if(timeConflicts.length){
    const parts = timeConflicts.slice(0,3).map(x=>{
      return `${x.day} ${minutesToHHMM(x.start)}-${minutesToHHMM(x.end)}`;
    });
    const more = timeConflicts.length > 3 ? ` 외 ${timeConflicts.length-3}건` : '';
    conflictSummary.textContent = `⚠ 중복 시간 ${timeConflicts.length}건: ${parts.join(', ')}${more}`;
  }else if(slotConflictKeys.length){
    const parts = slotConflictKeys.slice(0,3).map(x=>{
      const [day, slot] = x.key.split('-');
      return `${day}${slot}(${x.ids.length})`;
    });
    const more = slotConflictKeys.length > 3 ? ` 외 ${slotConflictKeys.length-3}건` : '';
    conflictSummary.textContent = `⚠ 중복 시간 ${slotConflictKeys.length}건: ${parts.join(', ')}${more}`;
  }else{
    conflictSummary.textContent = '중복 시간 없음';
  }

  selected.sort((a,b)=>{
    const ta = a.time || '';
    const tb = b.time || '';
    const cmp = ta.localeCompare(tb,'ko');
    if(cmp !== 0) return cmp;
    return (a.title||'').localeCompare(b.title||'','ko');
  });

  for(const c of selected){
    const card = renderCard(c, "cart");
    if(conflictCourseIds.has(String(c.courseId))){
      const tag = document.createElement('span');
      tag.className = 'tag conflict';
      tag.textContent = '시간 중복';
      const tags = card.querySelector('.tags') || (()=>{ const t=document.createElement('div'); t.className='tags'; card.appendChild(t); return t; })();
      tags.prepend(tag);
    }
    list.appendChild(card);
  }

  if(document.getElementById('gridPanel').style.display !== 'none'){
    renderTimetable(selected);
  }
}

function renderTimetable(selectedCourses){
  const tbl = document.getElementById('timetable');
  tbl.innerHTML = '';
  if(!selectedCourses.length) return;

  const {occ, slotConflictKeys} = computeConflicts(selectedCourses);
  const conflictKeySet = new Set(slotConflictKeys.map(x=>x.key));

  const slotSet = new Set();
  for(const c of selectedCourses){
    for(const p of parseTimeSlots(c.time)){
      slotSet.add(p.slot);
    }
  }
  const slots = Array.from(slotSet).sort(slotCompare);

  const trHead = document.createElement('tr');
  const th0 = document.createElement('th');
  th0.className = 'slot';
  th0.textContent = '시간';
  trHead.appendChild(th0);
  for(const d of DAYS_ORDER){
    const th = document.createElement('th');
    th.textContent = d;
    trHead.appendChild(th);
  }
  tbl.appendChild(trHead);

  for(const slot of slots){
    const tr = document.createElement('tr');
    const tdSlot = document.createElement('td');
    tdSlot.className = 'slot';
    tdSlot.innerHTML = slotLabelHtml(slot);
    tr.appendChild(tdSlot);

    for(const day of DAYS_ORDER){
      const td = document.createElement('td');
      td.className = 'tcell';
      const key = `${day}-${slot}`;
      const ids = occ.get(key) || [];
      if(conflictKeySet.has(key)) td.classList.add('conflict');

      for(const id of ids){
        const c = COURSE_BY_ID.get(String(id));
        if(!c) continue;
        const mini = document.createElement('div');
        mini.className = 'mini';
        mini.innerHTML = `<b>${escapeHtml(c.title)}</b><br><span class="muted">${escapeHtml(formatCourseId(c))} · ${escapeHtml(getLeadInstructorName(c) || '')}</span>`;
        td.appendChild(mini);
      }

      tr.appendChild(td);
    }
    tbl.appendChild(tr);
  }
}

function toggleGrid(){
  const gridPanel = document.getElementById('gridPanel');
  const btn = document.getElementById('toggleViewBtn');
  const on = gridPanel.style.display !== 'none';
  if(on){
    gridPanel.style.display = 'none';
    btn.textContent = '주간표 보기';
  }else{
    gridPanel.style.display = 'block';
    btn.textContent = '주간표 숨기기';
    renderCart();
  }
}

function downloadCsv(){
  const selected = Array.from(CART).map(id=>COURSE_BY_ID.get(String(id))).filter(Boolean);
  if(!selected.length){
    alert('담은 과목이 없습니다.');
    return;
  }

  const header = ["학수번호","분반","과목명","이수구분","학점","학년","담당교수","강의시간","강의실","개설전공","마이크로디그리","코드쉐어","전공인정(요약)"];
  const rows = [header.join(",")];

  for(const c of selected){
    const recog = (c.recognitions || []).join(" | ");
    const mds = (c.microdegrees || []).join(" | ");
    const line = [
      c.courseCode, c.section, c.title, c.category, c.credits, c.grade,
      c.instructor, c.time, c.room, c.major,
      mds, c.isCodeShare ? 'Y' : '',
      recog
    ].map(v => {
      const s = (v || "").toString().replace(/\"/g,'\"\"');
      return `"${s}"`;
    }).join(",");
    rows.push(line);
  }

  const blob = new Blob([rows.join("\n")], {type:"text/csv;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const term = (DATA && DATA.term) ? DATA.term : '';
  a.href = url;
  a.download = `timetable_${term}_cart.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function setData(payload){
  DATA = payload;
  buildSlotTimes();
  COURSES = (DATA && DATA.courses) ? DATA.courses : [];

  COURSE_BY_ID = new Map();
  for(const c of COURSES){
    COURSE_BY_ID.set(String(c.courseId), c);
  }

  const meta = document.getElementById('meta');
  meta.textContent = `데이터: ${DATA.term || ''} (생성: ${DATA.generatedAt || ''}) · 과목수 ${COURSES.length.toLocaleString()}개`;

  buildOrgIndex();
  buildOrgSearchIndex();
  fillCollegeSelect();
  fillDeptSelect('');
  fillMajorSelect('', '');
  syncOrgSearchFromSelects();

  fillMicrodegreeSelect();

  buildCategoryOptions();
  buildDayChips();

  buildGradeOptions();
  buildGenedOptions();
  renderNotices();

  loadCart();
  updateCartBadge();

  loadSettings();
  const blockCb = document.getElementById('blockConflicts');
  if(blockCb){
    blockCb.checked = !!SETTINGS.blockConflicts;
    blockCb.addEventListener('change', ()=>{
      SETTINGS.blockConflicts = !!blockCb.checked;
      saveSettings();
    });
  }

  // restore state
  try{
    const saved = JSON.parse(localStorage.getItem('timetable_state_v3') || '{}');

    if(saved.searchType) document.getElementById('searchType').value = saved.searchType;
    updateControlsVisibility();

    if(saved.mode) document.getElementById('mode').value = saved.mode;

    if(saved.college){
      document.getElementById('collegeSelect').value = saved.college;
      fillDeptSelect(saved.college);
    }
    if(saved.dept){
      document.getElementById('deptSelect').value = saved.dept;
      fillMajorSelect(saved.college || '', saved.dept);
    }
    if(saved.majorTarget){
      document.getElementById('majorSelect').value = saved.majorTarget;
    }

    if(saved.md){
      document.getElementById('mdSelect').value = saved.md;
    }

    if(saved.keyword) document.getElementById('keyword').value = saved.keyword;
    if(saved.category) document.getElementById('category').value = saved.category;
    if(saved.grade) document.getElementById('grade').value = saved.grade;

    if(saved.genedType) document.getElementById('genedType').value = saved.genedType;
    if(saved.genedAreaMain){
      document.getElementById('genedAreaMain').value = saved.genedAreaMain;
      fillGenedAreaSubOptions(saved.genedAreaMain);
    }
    if(saved.genedAreaSub) document.getElementById('genedAreaSub').value = saved.genedAreaSub;
    if(saved.days && Array.isArray(saved.days)){
      for(const cb of document.querySelectorAll('#dayChips input[type="checkbox"]')){
        cb.checked = saved.days.includes(cb.value);
      }
    }
  }catch(e){}

  syncOrgSearchFromSelects();

  // wire events
  const handler = ()=>{
    saveSearchState();
    filterCourses();
  };

  document.getElementById('searchType').addEventListener('change', ()=>{
    updateControlsVisibility();
    handler();
  });

  document.getElementById('mode').addEventListener('change', handler);

  document.getElementById('collegeSelect').addEventListener('change', (e)=>{
    const college = e.target.value;
    fillDeptSelect(college);
    document.getElementById('deptSelect').value = '';
    fillMajorSelect('', '');
    syncOrgSearchFromSelects();
    hideOrgSuggest();
    handler();
  });

  document.getElementById('deptSelect').addEventListener('change', (e)=>{
    const college = document.getElementById('collegeSelect').value;
    const dept = e.target.value;
    fillMajorSelect(college, dept);
    document.getElementById('majorSelect').value = '';

    const orgInput = document.getElementById('orgSearch');
    if(orgInput) orgInput.value = '';
    hideOrgSuggest();
    handler();
  });

  document.getElementById('majorSelect').addEventListener('change', ()=>{ syncOrgSearchFromSelects(); handler(); });
  document.getElementById('mdSelect').addEventListener('change', handler);

  document.getElementById('keyword').addEventListener('input', handler);
  document.getElementById('category').addEventListener('change', handler);
  document.getElementById('dayChips').addEventListener('change', handler);

  const gradeSel = document.getElementById('grade');
  if(gradeSel) gradeSel.addEventListener('change', handler);

  // 교양(영역) 필터
  const gt = document.getElementById('genedType');
  const gm = document.getElementById('genedAreaMain');
  const gs = document.getElementById('genedAreaSub');
  if(gt) gt.addEventListener('change', handler);
  if(gm) gm.addEventListener('change', (e)=>{
    fillGenedAreaSubOptions(e.target.value);
    if(gs) gs.value = '';
    handler();
  });
  if(gs) gs.addEventListener('change', handler);

  // 학과/전공 빠른검색
  const orgInput = document.getElementById('orgSearch');
  if(orgInput){
    orgInput.addEventListener('input', ()=>renderOrgSuggest(orgInput.value));
    orgInput.addEventListener('focus', ()=>renderOrgSuggest(orgInput.value));
    orgInput.addEventListener('keydown', (e)=>{
      if(e.key === 'Escape'){
        hideOrgSuggest();
      }
      if(e.key === 'Enter'){
        e.preventDefault();
        const q = normalizeSearch(orgInput.value);
        if(!q) return;
        const matches = ORG_INDEX
          .filter(x => x.search.includes(q))
          .sort((a,b)=>{
            const da = a.search.indexOf(q);
            const db = b.search.indexOf(q);
            if(da !== db) return da - db;
            return a.display.localeCompare(b.display,'ko');
          })
          .slice(0, 1);
        if(matches.length) applyOrgSelection(matches[0]);
      }
    });
    orgInput.addEventListener('blur', ()=>setTimeout(hideOrgSuggest, 150));
  }
  document.getElementById('moreBtn').addEventListener('click', ()=>renderMore(false));

  document.getElementById('clearBtn').addEventListener('click', ()=>{
    document.getElementById('searchType').value = 'major';
    updateControlsVisibility();

    document.getElementById('mode').value = 'student';

    document.getElementById('collegeSelect').value = '';
    fillDeptSelect('');
    document.getElementById('deptSelect').value = '';
    fillMajorSelect('', '');
    document.getElementById('majorSelect').value = '';

    document.getElementById('mdSelect').value = '';

    document.getElementById('keyword').value = '';
    document.getElementById('category').value = '';
    document.getElementById('grade').value = '';

    // 교양(영역) 필터 초기화
    document.getElementById('genedType').value = '';
    document.getElementById('genedAreaMain').value = '';
    fillGenedAreaSubOptions('');
    document.getElementById('genedAreaSub').value = '';
    for(const cb of document.querySelectorAll('#dayChips input[type="checkbox"]')){
      cb.checked = false;
    }

    try{ localStorage.removeItem('timetable_state_v3'); }catch(e){}

    FILTERED = [];
    shown = 0;
    updateSearchUI();
  });

  // cart controls
  document.getElementById('toggleViewBtn').addEventListener('click', toggleGrid);
  document.getElementById('downloadCsvBtn').addEventListener('click', downloadCsv);
  document.getElementById('clearCartBtn').addEventListener('click', ()=>{
    if(!CART.size) return;
    if(!confirm('담은 과목을 모두 비울까요?')) return;
    CART.clear();
    saveCart();
    updateCartBadge();
    renderCart();
    syncVisibleButtons();
  });

  // tabs
  const tabSearchBtn = document.getElementById('tabBtnSearch');
  const tabCartBtn = document.getElementById('tabBtnCart');
  const tabSearch = document.getElementById('tab-search');
  const tabCart = document.getElementById('tab-cart');

  function activateTab(name){
    const isSearch = name === 'search';
    tabSearch.style.display = isSearch ? 'block' : 'none';
    tabCart.style.display = isSearch ? 'none' : 'block';
    tabSearchBtn.classList.toggle('active', isSearch);
    tabCartBtn.classList.toggle('active', !isSearch);
    tabSearchBtn.setAttribute('aria-selected', isSearch ? 'true' : 'false');
    tabCartBtn.setAttribute('aria-selected', !isSearch ? 'true' : 'false');
    if(!isSearch) renderCart();
  }

  tabSearchBtn.addEventListener('click', ()=>activateTab('search'));
  tabCartBtn.addEventListener('click', ()=>activateTab('cart'));

  // initial
  FILTERED = [];
  shown = 0;
  updateSearchUI();
  renderCart();
  syncVisibleButtons();

  // run initial filter if state existed
  filterCourses();
}

async function init(){
  if(window.TIMETABLE_DATA){
    setData(window.TIMETABLE_DATA);
    return;
  }

  try{
    const res = await fetch('./data.json', {cache:'no-store'});
    if(!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    setData(payload);
  }catch(err){
    document.getElementById('meta').textContent = `데이터 로딩 실패: ${err}`;
    document.getElementById('dataLoader').style.display = 'block';

    const fileInput = document.getElementById('jsonFile');
    fileInput.addEventListener('change', async (e)=>{
      const f = e.target.files && e.target.files[0];
      if(!f) return;
      try{
        const text = await f.text();
        const payload = JSON.parse(text);
        setData(payload);
        document.getElementById('dataLoader').style.display = 'none';
      }catch(e2){
        alert('JSON을 읽지 못했습니다. data.json 파일이 맞는지 확인하세요.');
      }
    });
  }
}
init();
