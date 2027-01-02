/**
 * 디너의여왕 서버 사이드 수집기 (어드민 데이터수집 Phase 1)
 *
 * - scripts/scrape-dinnerqueen.js + normalize-dinnerqueen.js의 결정적 파서를 서버로 이식(파일 I/O 없음, AI토큰 0).
 * - 증분 수집: scrape_state.last_max_id 커서 이후(id가 더 큰) 캠페인만 처리.
 * - 운영 매장/캠페인과 대조해 활성 채널중복(dup_active)은 스테이징에서 제외.
 * - 결과를 scraped_items(status='pending')에 INSERT OR IGNORE, scrape_state/scrape_runs 갱신.
 *
 * ⚠️ robots 허용 범위 내 저빈도. 새 api 파일 아님(_ 접두사 = 함수 카운트 제외).
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const BASE = 'https://dinnerqueen.net';
const listUrl = (area2, region = '서울') => `${BASE}/taste?ct=${encodeURIComponent('지역')}&area1=${encodeURIComponent(region)}&area2=${encodeURIComponent(area2)}`;
const SEOUL_AREA2 = ['강남/논현/압구정', '강동/천호', '강서/목동/마곡', '건대/왕십리', '관악/신림', '교대/사당', '노원/강북', '명동/이태원', '삼성/선릉', '서초/반포', '송파/잠실', '수유/동대문/중랑', '시청/남대문', '여의도/영등포/구로', '종로/대학로', '홍대/마포/신촌', '기타'];
// 경기 하위지역(디너의여왕 area2). '인천/부천/부평'은 인천 지역과 겹쳐 제외.
const GYEONGGI_AREA2 = ['수원/화성/오산/평택', '의정부/동두천', '성남/판교', '광명/시흥', '과천/안양/안산', '남양주/구리/하남', '일산/파주/고양/김포/포천', '기타'];
// 지역별 하위지역 맵(하위지역 선택 수집 지원 지역만). 부산/인천은 하위지역 미지원(전체만).
const AREA2_BY_REGION = { '서울': SEOUL_AREA2, '경기': GYEONGGI_AREA2 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// ===== 파싱 (scrape-dinnerqueen.js와 동일 로직) =====
function stripTags(s) {
  return s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}
function metaContent(html, prop) {
  const m = html.match(new RegExp(`<meta property="${prop}" content="([^"]*)"`));
  return m ? m[1] : '';
}
function parseTitle(ogTitle) {
  let t = ogTitle.replace(/^디너의여왕\s*-\s*/, '').trim();
  const brackets = [...t.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]);
  const region = brackets[0] || '';
  let name = t.replace(/\[[^\]]*\]/g, '').trim().replace(/\s*\d+\s*차\s*$/, '').trim();
  return { region, name };
}
function titleSection(html) {
  const i = html.indexOf('id="TasteDetailTitle"');
  if (i < 0) return '';
  const j = html.indexOf('제공 내역', i);
  return html.slice(i, j > 0 ? j : i + 8000);
}
function parseChannel(html) {
  const blob = (titleSection(html).match(/qz-ico[^"]*/g) || []).join(' ');
  const ch = [];
  if (/reels/.test(blob)) ch.push('릴스');
  if (/clip|klip/.test(blob)) ch.push('클립');
  if (/nv-blog|_blog\b/.test(blob)) ch.push('블로그');
  if (/sns-ins|_insta/.test(blob) && !ch.includes('릴스')) ch.push('인스타그램');
  if (/youtube|ytb/.test(blob)) ch.push('유튜브');
  let out = ch;
  if (out.includes('클립') && out.includes('블로그')) out = out.filter((c) => c !== '블로그');
  return out.join(',');
}
const CT_NON_CATEGORY = new Set(['릴스', '클립', '블로그', '인스타그램', '인스타', '유튜브', '기자단', '페이백', '맞춤', '지역']);
function parsePlatformCategory(html) {
  const cts = [...new Set([...html.matchAll(/ct=([가-힣]+)/g)].map((m) => m[1]))];
  return cts.find((c) => !CT_NON_CATEGORY.has(c)) || '';
}
function parseAddress(html, storeName) {
  const txt = stripTags(html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, ''));
  let m = txt.match(/방문\s*위치\s*[:：]\s*([가-힣][가-힣A-Za-z0-9\s\-]+?\d[\d\-]*(?:\s*[가-힣]+\s*\d[\d\-]*)*)/);
  if (m) return m[1].replace(/\s+/g, ' ').trim();
  m = html.match(/주석처리\.\s*([가-힣0-9][가-힣A-Za-z0-9\s\-]+?)\s*-->/);
  if (!m) return '';
  let addr = m[1].replace(/\s+/g, ' ').trim();
  if (storeName && addr.endsWith(storeName)) addr = addr.slice(0, -storeName.length).trim();
  return addr;
}
function parseVisit(html) {
  const txt = stripTags(html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, ''));
  const hm = txt.match(/체험\s*시간\s*[:：]?\s*(.+?)(?=\s*휴무일|\s*방문\s*위치|\s*해당\s*캠페인|$)/);
  const cm = txt.match(/휴무일\s*[:：]?\s*(.+?)(?=\s*방문\s*위치|\s*해당\s*캠페인|\s*예약\s*문의|$)/);
  let hours = hm ? hm[1].replace(/\s+/g, ' ').trim().slice(0, 150) : '';
  let closedRaw = cm ? cm[1].replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  const bi = txt.indexOf('방문 및 예약');
  if (bi >= 0) {
    const be = txt.indexOf('방문 위치', bi);
    const block = txt.slice(bi, be > 0 ? be : bi + 800);
    const bans = (block.match(/(?<![가-힣])[월화수목금토일][월화수목금토일요,\s및]*\s*(?:[가-힣]{1,4}\s*)?(?:체험|방문|이용)\s*(?:불가|휴무)/g) || []).join(' ');
    if (bans) closedRaw += ' ' + bans;
    if (!/\d/.test(hours)) {
      const bm = block.match(/(?:방문\s*가능\s*시간|영업\s*시간|이용\s*시간|체험\s*가능\s*시간)\s*[-:：]?\s*([^★]*?\d[^★]*)/);
      if (bm) hours = bm[1].replace(/\s+/g, ' ').trim().slice(0, 150);
      else {
        // 라벨 없이 문장에 시간이 박힌 경우: "13:00 이후부터 체험가능", "17시 이후 방문가능", "11:00~22:00"
        const tm = block.match(/(\d{1,2}\s*:\s*\d{2}(?:\s*[~\-–]\s*\d{1,2}\s*:\s*\d{2})?|\d{1,2}\s*시(?:\s*\d{1,2}\s*분?)?)\s*(이후|부터)?/);
        if (tm) hours = (tm[1] + (tm[2] ? ' 이후' : '')).replace(/\s+/g, ' ').trim();
      }
    }
  }
  return { hours, closedRaw };
}
const ALL_DAYS = ['월', '화', '수', '목', '금', '토', '일'];
const WEEK = ['일', '월', '화', '수', '목', '금', '토'];
function daysFromText(t) {
  const set = new Set();
  if (/주말/.test(t)) { set.add('토'); set.add('일'); }
  if (/평일/.test(t)) ['월', '화', '수', '목', '금'].forEach((d) => set.add(d));
  for (const m of t.matchAll(/([월화수목금토일])\s*[~\-–]\s*([월화수목금토일])/g)) {
    let a = WEEK.indexOf(m[1]);
    for (let k = 0; k < 7; k++) { const idx = (a + k) % 7; set.add(WEEK[idx]); if (WEEK[idx] === m[2]) break; }
  }
  for (const d of ALL_DAYS) if (new RegExp(`(^|[^가-힣])${d}(요일)?([^가-힣~\\-–]|$)`).test(t)) set.add(d);
  return set;
}
const CLOSED_AFTER = /(?:체험\s*불가|불가|휴무일?|휴무)\s*[:：\-]?\s*([월화수목금토일요,\s~\-–]*)/g;
const CLOSED_BEFORE = /(?<![가-힣])(주말|평일|[월화수목금토일][월화수목금토일요,\s~\-–/]*)\s*(?:(?:체험|방문|이용)\s*)?(?:불가|휴무)/g;
const WEEKEND_CLOSE = /(주말|평일)(?:[\s,/·및]|체험|이용|방문|공휴일?|[월화수목금토일](?:요일)?)*(?:불가|휴무|제외)/g;
function collectClosed(text) {
  const set = new Set();
  for (const m of text.matchAll(CLOSED_AFTER)) daysFromText(m[1]).forEach((d) => set.add(d));
  for (const m of text.matchAll(CLOSED_BEFORE)) daysFromText(m[1]).forEach((d) => set.add(d));
  return set;
}
// "~할/될/볼 수 있(없)"의 '수'가 수요일로 오인되는 것 방지(한글 뒤 ' 수 있/없' 제거).
const stripSuAux = (s) => (s || '').replace(/([가-힣])\s*수\s*(있|없)/g, '$1 $2');
// '요일' 접미 제거: "화요일~일요일"이 범위 파서에서 "일~일"로 깨지는 것 방지("화~일"로 정규화). 공휴일은 먼저 제거.
const dayNorm = (s) => stripSuAux((s || '').replace(/공휴일?/g, ' ').replace(/요일/g, '')).replace(/\s+/g, ' ');
function deriveDays(hoursIn, closedIn) {
  const hours = dayNorm(hoursIn);
  const closedRaw = dayNorm(closedIn);
  let openSet;
  // 전 요일 가능 신호: 매일/모든 요일/연중무휴 + '모두 가능'·'영업시간 내'·'상시'(요일 제한 없음)
  if (/매일|모든\s*요일|연중무휴|무휴|모두\s*가능|영업\s*시간\s*내|상시/.test(hours)) {
    openSet = new Set(ALL_DAYS);
  } else {
    const openText = hours.replace(CLOSED_BEFORE, ' ').replace(WEEKEND_CLOSE, ' ').replace(CLOSED_AFTER, ' ');
    const s = daysFromText(openText);
    openSet = s.size ? s : new Set(ALL_DAYS);
  }
  const closed = collectClosed(hours);
  daysFromText(closedRaw).forEach((d) => closed.add(d));
  for (const m of `${hours} ${closedRaw}`.matchAll(WEEKEND_CLOSE)) daysFromText(m[1]).forEach((d) => closed.add(d));
  const avail = ALL_DAYS.filter((d) => openSet.has(d) && !closed.has(d));
  return avail.length === 0 ? '' : avail.join(',');
}
const TIME_RE = /\d{1,2}\s*[:시]\s*\d{0,2}\s*[~\-–]\s*[^\d~]{0,6}\d{1,2}/g;
function stripDayClosed(text) {
  return text
    .replace(CLOSED_BEFORE, (m, g) => (daysFromText(g).size ? ' ' : m))
    .replace(CLOSED_AFTER, (m, g) => (daysFromText(g).size ? ' ' : m));
}
function stripExclusionNotes(s) {
  const t = s
    .replace(/[(（★•]*\s*(?:[월화수목금토일](?:요일)?|주말|평일|공휴일?)(?:[\s,/및·]+|체험|이용|방문|공휴일?|[월화수목금토일](?:요일)?)*(?:불가|휴무|제외)\s*[)）]?/g, ' ')
    .replace(/[(（★•]*\s*(?:체험\s*불가|불가|휴무일?|휴무|제외)\s*[:：\-]?\s*(?:[월화수목금토일](?:요일)?|주말|평일|공휴일)(?:[,\s/·및]+|[월화수목금토일](?:요일)?|주말|평일|공휴일)*\s*[)）]?/g, ' ');
  return t.replace(/\(\s*\)/g, ' ').replace(/\s+/g, ' ').trim();
}
function cleanHours(hours) {
  if (!hours) return '';
  const tidy = (s) => s.replace(/\s+/g, ' ').replace(/\(\s*\)/g, ' ').replace(/[\s★•\-:：/·,]+$/, '').replace(/\s+/g, ' ').trim();
  const src = stripExclusionNotes(hours);
  const times = src.match(TIME_RE) || [];
  let out;
  if (times.length === 0) {
    return ''; // 유효 시간대(HH:MM 범위) 없으면 비움 — "이내 : 연중무휴 예약필수…" 같은 안내문이 통째로 들어가던 버그 방지
  } else if (times.length > 1) {
    out = tidy(src); // 다중 시간대는 전체 유지
  } else {
    let h = stripDayClosed(src);
    // 선행 요일-접두(예: "평일/주말(매일)", "월~금") 제거 — /·(·)·매 포함해 통째로 떼어냄(시간만 남김)
    h = h.replace(/^[\s★•\-]*(?:주말|평일|매일|모든\s*요일|연중무휴|[월화수목금토일])[월화수목금토일요주말평일매및연중무휴,\s~\-–/()·]*\s*[:：]?\s*/, '');
    out = tidy(h);
  }
  return /\d/.test(out) ? out : '';
}
function parseExcludeHoliday(hours, closedRaw) {
  const blob = `${hours} ${closedRaw}`;
  if (!/공휴/.test(blob)) return '';
  // 공휴일 ~(최대 12자, '전날 방문' 등 사이문구 허용)~ 불가/휴무/제외  또는 그 역순
  if (/공휴일?.{0,12}(체험\s*불가|불가능|불가|휴무|제외)/.test(blob)) return 'Y';
  if (/(체험\s*불가|불가|휴무|제외)[^가-힣]{0,10}공휴일?/.test(blob)) return 'Y';
  return '';
}
function parseDeadline(html) {
  const m = html.match(/(\d{2})\.(\d{2})\.(\d{2})\s*[–\-~]\s*(\d{2})\.(\d{2})\.(\d{2})/);
  return m ? `20${m[4]}-${m[5]}-${m[6]}` : '';
}
function parseContent(html) {
  const txt = stripTags(html
    .replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '').replace(/<!--[\s\S]*?-->/g, ' '));
  const i = txt.indexOf('제공 내역');
  if (i < 0) return '';
  let seg = txt.slice(i + 5);
  const cut = seg.search(/참여\s*전|필수\s*확인|유의사항|주의사항|매장\s*정보|방문\s*및\s*예약|방문\s*위치|블로그\s*키워드|체험\s*시간|예약\s*필수|https?:\/\//);
  if (cut > 0) seg = seg.slice(0, cut);
  return seg.replace(/^내역\s*/, '').replace(/-->/g, ' ').replace(/(\s*\+\s*){2,}/g, ' + ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

// ===== 정규화 (normalize-dinnerqueen.js와 동일) =====
function cleanContent(c) {
  if (!c) return '';
  return c.replace(/qz-[a-z-]+/gi, ' ').replace(/해당 캠페인은[^.]*합니다\.?/g, ' ').replace(/(\s*\+\s*){2,}/g, ' + ').replace(/\s+/g, ' ').trim();
}
// 헤어/미용실 계열 → '헤어'(뷰티에서 분리, 2026-09-23). 피부·네일·에스테틱 등은 뷰티 유지.
//  강한신호(헤어/미용실/바버/이발)는 즉시 헤어. 약한신호(펌/염색/커트/샴푸/스타일링)는
//  속눈썹펌·래쉬·천연염색(공예)·네일 같은 뷰티/공예 지표가 없을 때만. 펫미용/이발은 제외(기타).
const HAIR_PET = /반려|강아지|고양이|멍멍|애견|펫/;
const HAIR_STRONG = /헤어|미용실|바버샵|바버|이발/;
const HAIR_WEAK = /펌(?![프킨])|염색|커트|컷트|헤어컷|샴푸|스타일링/;
const HAIR_NOT = /속눈썹|래쉬|천연염색|네일/;
function isHair(s) {
  if (HAIR_PET.test(s)) return false;      // 고양이미용실·멍멍이발소 등 동물미용 → 헤어 아님
  if (HAIR_STRONG.test(s)) return true;    // 헤어/미용실/바버/이발 = 확실
  if (HAIR_NOT.test(s)) return false;      // 속눈썹펌·천연염색 등은 뷰티/공예
  return HAIR_WEAK.test(s);
}
// 사진관/포토스튜디오/셀프사진/포토부스 → '사진관'(문화에서 분리, 2026-09-23).
const PHOTO_RE = /사진관|셀프\s*사진|포토\s*부스|증명\s*사진|여권\s*사진|프로필\s*(?:사진|촬영|스튜디오)|바디\s*프로필|사진\s*스튜디오|셀프\s*스튜디오|스냅\s*사진|포토\s*그래피|인생네컷|즉석\s*사진|흑백\s*사진|포토이즘|포토시그니처|하루필름|포토그레이|셀픽스|포토매틱|모노맨션/;
function categoryByKeyword(content, name) {
  const s = content + ' ' + name;
  if (/(?<![가-힣])사주|(?<![가-힣])타로|운세|점집|(?<![가-힣])신점|철학관|작명|무속|명리|손금|관상|점사/.test(s)) return '운세'; // 운세/사주/타로/신점 → '운세' 카테고리(2026-10-16, 기타서 분리). '유타로'·'혁신점' 등 상호/지점명 오매치 방지(앞 글자 한글이면 제외)
  // 운동/피트니스(헬스·필라테스·요가·골프·크로스핏·PT·복싱·주짓수·테니스 등) → '운동' 카테고리(2026-09-20).
  //  낚시·승마·다이빙·서핑·수영·볼링·당구·크루즈 등 여가성 활동은 '운동' 아님 → 아래에서 '기타' 유지.
  //  '다이어트짐/○○짐'은 뷰티(다이어트)보다 먼저 운동으로. 짐(gym)은 이삿짐/화물짐 등 오검출 방지 위해 앞뒤 조건 부여.
  if (/헬스|스포애니|피트니스|휘트니스|운동\s*센터|운동\s*클럽|필라테스|요가|골프|스크린골프|클라이밍|크로스핏|복싱|주짓수|테니스|스쿼시|\bPT\b|퍼스널\s*트레이닝|무에타이|킥복싱|펜싱|스피닝|폴댄스|점핑\s*다이어트|웨이트\s*트레이닝|축구|풋살|농구|배드민턴|탁구|(?<!이삿)(?<!이사)(?<!화물)짐(?!\s*(?:배송|보관|캐리어|가방|나눔))(?![가-힣])/.test(s)) return '운동';
  if (/볼링|당구|다이빙|서핑|스케이트|양궁|크루즈|유람선|요트|배낚시|선상낚시|실내낚시|좌대낚시|바다낚시|낚시터|밤낚시|키즈수영|수영강습|수영\s*특강|수영교실|유아수영|아기수영|생존수영|승마클럽|승마체험|승마장|승마공원|롤러장|롤러스케이트|트램폴린/.test(s)) return '기타';
  // 레포츠/수상레저·짐보관·주차·레이저태그 등 여가활동/서비스 → 기타 (숙박/여가·문화로 오분류 방지, 2026-10-10)
  if (/레포츠|수상\s*레[저져]|해양\s*레[저져]|짐\s*보관|물품\s*보관|캐리어\s*보관|보관소|셀프\s*스토리지|스토리지|발[렛레]\s*파킹|발[렛레]파킹|주차장|장기\s*주차|공항\s*주차|레이저\s*태그|레이저\s*서바이벌/.test(s)) return '기타';
  // 찜질방·사우나 → 기타(운동 판정 이후라 휘트니스&사우나는 운동 유지). 숙박(찜질방펜션 등)이면 아래 숙박 규칙에 양보.
  if (!/숙박|호텔|모텔|펜션|글램핑|카라반|풀빌라|리조트|게스트하우스|한옥스테이|캠핑/.test(s) && /찜질방|사우나/.test(s)) return '기타';
  // 자동차(세차/정비) → '자동차'(기타서 분리, 2026-10-16). 세차/디테일링/카센터 등.
  if (/세차|세차장|손세차|셀프세차|디테일링|광택|카센터|카\s*케어|자동차\s*정비|자동차\s*수리|자동차\s*공업|엔진오일|타이어\s*(?:교체|샵|전문)|썬팅|틴팅|오토바이\s*정비/.test(s)) return '자동차';
  // 반려동물(펫) → '반려동물'(기타서 분리, 2026-10-16). 펫샵·동물병원·애견미용 등.
  if (/애견|반려동물|반려견|반려묘|퍼피|펫샵|펫호텔|펫카페|펫막스|펫스토어|반려용품|\b펫\b|강아지|고양이|동물병원|동물\s*미용|파충류|파충류샵|게코샵|게코|이구아나|비어디드래곤|렙타일|앵무새|햄스터|고슴도치/.test(s)) return '반려동물';
  if (/세탁|빨래|드라이클리닝|코인빨래|코인워시|수선|열쇠|철물|프린트|인쇄|택배|무인점포|무인매장|키즈카페|베이비카페|영유아카페|놀이방|홈케어|하우스클리닝|입주청소|이사청소|줄눈|매트리스\s*청소|카페트\s*청소|카펫\s*청소|소파\s*청소|스터디\s*카페|스터디\s*룸|스터디\s*라운지|독서실/.test(s)) return '기타';
  if (/약손|안마|마사지|지압|경락|스웨디시|발마사지|타이마사지|풋마사지|스포츠마사지|림프|테라피|족욕|디톡스\s*족욕|웰리스|웰니스|상담센터|심리상담|전화상담|방문상담|발달센터|치유센터|금거래소|금은방|귀금속|결혼정보|소개팅|컨설팅|신당(?!동|점|본|역)|(?<![가-힣])신점|보살|운전면허/.test(s)) return '기타'; // 신당: '신당동'·'○○신당점'(지점) 제외, '천신당'(점집)은 유지
  if (/안경|선글라스|콘택트\s*렌즈|안경원|아이웨어|가죽벨트|넥타이|지갑|파우치/.test(s)) return '안경/잡화';
  // 파티룸·공간대여 → '파티룸'(기타서 분리, 2026-10-16, 문화 규칙보다 먼저). 단 숙박(게스트하우스·펜션 등)이면 숙박/여가 우선. 창고/셀프스토리지는 보관(기타, 위 레포츠 규칙에서 처리).
  if (!/숙박|호텔|모텔|펜션|글램핑|카라반|풀빌라|리조트|게스트하우스|한옥스테이|캠핑/.test(s) && /파티룸|루프탑\s*파티|모임\s*공간|공간\s*대여|파티\s*공간|대관\s*(?:룸|공간|홀)|연습실\s*대여/.test(s)) return '파티룸';
  if (/창고\s*(?:대여|제공)|공유창고|셀프\s*스토리지/.test(s)) return '기타';
  // 헤어/미용실은 뷰티보다 먼저 판정(뷰티에서 분리, 2026-09-23)
  if (isHair(s)) return '헤어';
  // 눈썹·왁싱·SMP 등 명백한 뷰티는 이름에 '스튜디오/공방'이 있어도 뷰티 — 문화 규칙보다 먼저 판정
  if (/뷰티|눈썹|브로우|왁싱|반영구|[Ss][Mm][Pp]\b|두피채움|속눈썹|네일/.test(s)) return '뷰티';
  // 사진관/포토스튜디오는 문화보다 먼저 분리(2026-09-23)
  if (PHOTO_RE.test(s)) return '사진관';
  // 꽃집(생화 판매/배달) → '꽃집'(신규, 2026-10-16). 플라워 클래스/공방/원데이는 문화 유지라 제외.
  if (/꽃집|꽃\s*배달|플라워\s*샵|플라워샵|화훼|생화|꽃다발|플로리스트|꽃\s*가게|꽃\s*선물/.test(s) && !/클래스|원데이|공방|레슨|배우|체험|자격증|강좌/.test(s)) return '꽃집';
  if (/원데이\s*클래스|클래스\s*체험|보컬|레슨|트레이닝|학원|공방|드로잉|플라워|캔들|공예|만들기|전시|관람|원데이클래스|대관|스튜디오|방탈출|보드게임|갤러리|공연|영화|VR|브이알|테마파크|미술관|박물관|아쿠아리움|수족관|만화카페|만화방|북카페/.test(s)) return '문화';
  if (/케이크|디저트|베이커리|빵집|제과점|제과|식빵|바게트|소금빵|카스테라|카스텔라|빵\s*(?:종류|무제한|맛집|가게)|커피|브런치|룸카페|카페(?!트)|도넛|도너츠|donut|마카롱|와플|타르트|베이글|크로플|크루아상|휘낭시에|쿠키|스콘|푸딩|빙수|젤라또|아이스크림|스무디|밀크티|버블티|에스프레소|라떼|티라미수|롤케익|생과일|카눌레|팬케이크|프레첼|츄러스|약과|양갱|앙버터/.test(s)) return '카페';
  // '펌(?![프킨])': 클리닉펌·셋팅펌·다운펌 등은 잡되 펌프킨/펌프는 제외(\b펌\b는 한글에서 클리닉펌 등을 못 잡았음).
  //  추가(2026-09-14, 강남맛집 등 짧은 내용 대응): 바버샵·이발·커트·샴푸·스타일링(이발/헤어), 여드름·아로마·헤드스파(피부/스파).
  if (/네일|피부|왁싱|미용|에스테틱|태닝|속눈썹|반영구|필러|보톡스|두피|체형|튼살|셀룰라이트|다이어트|풋앤바디|바디케어|스킨케어|피부관리|메이크업|브로우|눈썹|슈가링|제모|타투|\bSMP\b|두피채움|페디큐어|풋케어|발각질|내성발톱|발톱무좀|여드름|아로마|헤드스파/.test(s)) return '뷰티';
  // 술집이 이름에 '호텔'을 브랜드로 쓰는 경우(맥주호텔 등)는 숙박 아닌 음식점 → 맥주/호프류 있으면 숙박 규칙 제외.
  if (!/맥주|호프|생맥|치맥|이자카야|\b펍\b/.test(s) && /숙박|호텔|모텔|펜션|글램핑|카라반|풀빌라|리조트|게스트하우스|한옥스테이|캠핑/.test(s)) return '숙박/여가';
  // 의류/패션: 정장·셔츠·실내복·구제 등(강남맛집/포블로그/구구다스 등에서 '음식점' 기본값으로 오분류되던 케이스, 2026-09-16)
  if (/맞춤정장|맞춤셔츠|와이셔츠|드레스셔츠|정장|양복|한복|교복|실내복|실외복|아동복|유아복|원피스|니트\b|코트\b|자켓|재킷|가디건|맨투맨|후드티|청바지|데님|의류|구제샵|구제옷|편집샵|스트릿웨어/.test(s)) return '의류';
  if (/식사|한우|고기|맛집|정육|초밥|스시|오마카세|파스타|삼겹|국밥|치킨|피자|족발|해산물|일식|중식|양식|한식|뷔페|음식|식당|쌀국수|국수|분식|포차|이자카야|와인|샴페인|맥주|칵테일|하이볼|고깃집|횟집|수산|장어|곱창|막창|전골|찜닭|매운탕|감자탕|갈비탕|양꼬치|돈까스|샐러드|버거|정식|식닭|짬뽕|마라탕|보쌈|덮밥|찌개|라멘|우동|카츠|웨딩홀|예식장|피로연|연회장/.test(s)) return '음식점';
  return '';
}
function mapCategory(platformCat, content, name) {
  const s = content + ' ' + name;
  // 운동/스포츠는 플랫폼 카테고리(뷰티·맛집 등) 지름길보다 먼저 판정. 필라테스/요가/골프 등이 뷰티·음식점으로 새던 것 방지(2026-09-01)
  //  gym/fitness는 '운동'(2026-09-20), 여가성(볼링·당구·다이빙·서핑·크루즈)·족욕·점사는 '기타' 유지.
  if (/헬스|스포애니|피트니스|휘트니스|운동\s*센터|운동\s*클럽|필라테스|요가|골프|스크린골프|클라이밍|크로스핏|복싱|주짓수|테니스|스쿼시|\bPT\b|퍼스널\s*트레이닝|무에타이|킥복싱|펜싱|스피닝|폴댄스|웨이트\s*트레이닝|축구|풋살|농구|배드민턴|탁구|(?<!이삿)(?<!이사)(?<!화물)짐(?!\s*(?:배송|보관|캐리어|가방|나눔))(?![가-힣])/i.test(s)) return { cat: '운동', flag: false };
  if (/볼링|당구|다이빙|서핑|크루즈|유람선|요트|족욕|점사/i.test(s)) return { cat: '기타', flag: false };
  // 찜질방·사우나 → 기타(운동 이후, 숙박 키워드 있으면 제외해 숙박/여가로)
  if (!/숙박|호텔|모텔|펜션|글램핑|카라반|풀빌라|리조트|게스트하우스|한옥스테이|캠핑/.test(s) && /찜질방|사우나/.test(s)) return { cat: '기타', flag: false };
  // 헤어/미용실은 플랫폼 '뷰티' 지름길보다 먼저 → '헤어'(뷰티에서 분리, 2026-09-23)
  if (isHair(s)) return { cat: '헤어', flag: false };
  // 사진관/포토스튜디오는 플랫폼 지름길보다 먼저 → '사진관'(문화에서 분리, 2026-09-23)
  if (PHOTO_RE.test(s)) return { cat: '사진관', flag: false };
  if (platformCat === '뷰티') return { cat: '뷰티', flag: false };
  if (platformCat === '맛집') {
    if (/카페(?!트)|디저트|케이크|베이커리|커피|브런치|빙수|마카롱|도넛|와플|타르트|아이스크림|젤라또|스무디|밀크티|버블티|베이글|크로플|휘낭시에|쿠키/.test(s)) return { cat: '카페', flag: false };
    return { cat: '음식점', flag: false };
  }
  if (platformCat === '여가') {
    if (/숙박|호텔|모텔|펜션|글램핑|카라반|풀빌라|캠핑|리조트|게스트하우스|한옥스테이|독채|\b스테이\b/.test(s)) return { cat: '숙박/여가', flag: false };
    if (/헬스|스포애니|피트니스|휘트니스|운동\s*센터|운동\s*클럽|필라테스|요가|골프|클라이밍|스크린골프|퍼스널트레이닝|폴댄스|\bPT\b/i.test(s)) return { cat: '운동', flag: false };
    if (/사주|타로|운세|점집|신점|철학관|작명/.test(s)) return { cat: '운세', flag: false };
    if (/파티룸|루프탑\s*파티|모임\s*공간|공간\s*대여/.test(s)) return { cat: '파티룸', flag: false };
    if (/레포츠|수상\s*레[저져]|해양\s*레[저져]|짐\s*보관|보관소|스토리지|주차장|발[렛레]\s*파킹|레이저\s*태그/.test(s)) return { cat: '기타', flag: false };
    return { cat: '문화', flag: true };
  }
  if (platformCat === '배송') return { cat: '기타', flag: true };
  const auto = categoryByKeyword(content, name);
  return { cat: auto || '음식점', flag: !auto };
}
const CATEGORY_OVERRIDE = [
  [/프리즘\s*홍대점/, '기타'],
  [/에뚜왈\s*가로수길점/, '카페'],
  [/부타캣\s*강서점/, '문화'],
  [/마라공방/, '음식점'],   // '공방'이 문화로 오검출되던 마라탕 체인
  [/제이델링/, '카페'],     // 디저트/델리 카페 체인(음식점 오검출 방지)
];

// ===== 수집 파이프라인 =====
// 더보기(AJAX) 페이지: /taste/taste_list?...&page=N → {layout, has_next}. X-Requested-With 필수.
async function fetchTasteListPage(area1, area2, page) {
  const url = `${BASE}/taste/taste_list?ct=${encodeURIComponent('지역')}&area1=${encodeURIComponent(area1)}&area2=${encodeURIComponent(area2)}&page=${page}&ctype=&query=`;
  const res = await fetch(url, { method: 'POST', headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest', Referer: listUrl(area2, area1) } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const ids = [...String(j.layout || '').matchAll(/\/taste\/(\d+)/g)].map((m) => parseInt(m[1], 10));
  return { ids, hasNext: !!j.has_next };
}
// 한 지역(area2)의 목록을 페이지네이션으로 수집. sinceId(커서)보다 최신인 페이지까지만 훑고 멈춤(증분=빠름, 리셋 후=깊게).
async function collectAreaIds(area1, area2, sinceId = 0, maxPages = 10) {
  const idSet = new Set();
  for (let page = 1; page <= maxPages; page++) {
    let r;
    try { r = await fetchTasteListPage(area1, area2, page); } catch (e) { break; }
    if (!r.ids.length) break;
    r.ids.forEach((id) => idSet.add(id));
    if (sinceId && Math.max(...r.ids) <= sinceId) break; // 이 페이지가 전부 커서 이하면 이후는 볼 필요 없음
    if (!r.hasNext) break;
    await sleep(600);
  }
  return [...idSet];
}
async function collectIds(mode, region = '서울', sinceId = 0) {
  // 디너의여왕은 독립 '인천' 지역(area1)이 없고, 인천을 경기>인천/부천/부평 하위지역에 둔다.
  if (region === '인천') return collectAreaIds('경기', '인천/부천/부평', sinceId);
  if (mode === 'all-seoul' && region === '서울') {
    // 서울 전역: 하위지역별로 수집(각 지역은 페이지 얕게 3장까지 — 전역은 폭이 넓어 과도한 요청 방지)
    const idSet = new Set();
    for (const a2 of SEOUL_AREA2) {
      for (const id of await collectAreaIds(region, a2, sinceId, 3)) idSet.add(id);
      await sleep(300);
    }
    return [...idSet];
  }
  if (AREA2_BY_REGION[region] && AREA2_BY_REGION[region].includes(mode)) {
    return collectAreaIds(region, mode, sinceId); // 특정 하위지역(서울·경기), 페이지네이션
  }
  return collectAreaIds(region, '전체', sinceId); // 지역 전체, 페이지네이션
}

function scrapeDetail(html, id) {
  const og = metaContent(html, 'og:title');
  const { region, name } = parseTitle(og);
  const channel = parseChannel(html);
  const address = parseAddress(html, name);
  const deadline = parseDeadline(html);
  const rawContent = parseContent(html);
  const platformCategory = parsePlatformCategory(html);
  const { hours: rawHours, closedRaw } = parseVisit(html);
  let days = deriveDays(rawHours, closedRaw);
  const hours = cleanHours(rawHours);
  const excludeHoliday = parseExcludeHoliday(rawHours, closedRaw);
  const content = cleanContent(rawContent);
  // 예약필수·자유텍스트로 요일/공휴일이 안내문에만 있는 케이스 감지(예: "연중무휴"인데 실제 월~목·공휴일 불가).
  // 제한 문구가 있는데 결과가 전 요일이면 → 틀린 전요일 대신 비우고 검수 플래그. 공휴일 언급인데 미반영도 플래그.
  const noticeBlob = `${rawHours} ${closedRaw}`;
  const hasDayRestriction = /(?:방문|체험|이용)\s*불가|방문\s*불가|휴무|제외/.test(noticeBlob);
  // 격주/매월 N번째 요일 휴무처럼 단순 요일로 표현 불가한 케이스 → 요일 비우고 검수 플래그.
  // ('매주 X요일 휴무'는 단순(X 매주 휴무)이라 제외 — 격주/매월/N번째/N주차만 복잡)
  const complexClosure = /(격주|매월\s*[첫둘셋넷\d]|첫\s*번?째|두\s*번?째|세\s*번?째|네\s*번?째|둘째|셋째|넷째|\d\s*주\s*차|주말\s*제외\s*격주)/.test(noticeBlob);
  // 전 요일 신호(연중무휴/매일/모든요일/모두가능): '그외 시간 체험불가' 같은 시간제한을 요일제한으로 오인해 비우지 않게 함.
  const allDaysSignal = /연중무휴|매일|모든\s*요일|모두\s*가능|상시/.test(noticeBlob);
  let scheduleWarn = false;
  if (complexClosure) { days = ''; scheduleWarn = true; }
  if (hasDayRestriction && !allDaysSignal && days.split(',').filter(Boolean).length === 7) { days = ''; scheduleWarn = true; }
  if (/공휴/.test(noticeBlob) && excludeHoliday !== 'Y') scheduleWarn = true;
  // 대표 썸네일: og:image(캠페인 이미지). 디너의여왕은 og:image가 'https://dinnerqueen.net'+실제CDN으로 이중접두되는 버그가 있어 교정.
  let thumbnail = (metaContent(html, 'og:image') || '').trim().replace(/^https?:\/\/dinnerqueen\.net(?=https?:\/\/)/i, '');
  return { id, url: `${BASE}/taste/${id}`, region, name, channel, platformCategory, address, deadline, content, hours, days, excludeHoliday, scheduleWarn, thumbnail };
}

// 정규화 + 제외 판정 → 스테이징 후보 or null(제외)
function normalizeItem(d, reqRegion = '서울') {
  const region = d.region || '';
  if (/랜덤픽/.test(region)) return { excluded: '배송형(랜덤픽)' };
  // area1(지역)을 명시적으로 지정해 수집하므로 태그 지역명 불일치로는 제외하지 않는다(전국 대응).
  // 통합 지역이 태그와 다름: 충청=충남/충북·세종, 전라=전북/전남, 경남에 울산 포함, 인천=인천/부천/부평 등.
  if (!d.address) return { excluded: '주소없음' };
  const override = CATEGORY_OVERRIDE.find(([re]) => re.test(d.name));
  const mapped = mapCategory(d.platformCategory || '', d.content, d.name);
  const cat = override ? override[1] : mapped.cat;
  const catFlagged = !override && mapped.flag;
  const flags = [];
  if (catFlagged) flags.push(d.platformCategory ? `카테고리확인(${d.platformCategory}→${cat})` : '카테고리확인');
  if (!d.channel) flags.push('채널확인');
  if (!d.days) flags.push('가능요일확인');
  if (d.scheduleWarn) flags.push('요일·공휴일 재확인(안내문)');
  return { item: { ...d, category: cat, flags: flags.join(' ') } };
}

const norm = (s) => (s || '').replace(/\s/g, '');
const chans = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

// 운영 매장/캠페인 맵 로드
// 주소에서 시/도·시군구 추출 — 같은 이름 다른 지점 구분용
const _SIDO = [['서울', /^서울/], ['부산', /^부산/], ['대구', /^대구/], ['인천', /^인천/], ['광주', /^광주/], ['대전', /^대전/], ['울산', /^울산/], ['세종', /^세종/], ['경기', /^경기/], ['강원', /^강원/], ['충북', /^(충청북|충북)/], ['충남', /^(충청남|충남)/], ['전북', /^(전라북|전북)/], ['전남', /^(전라남|전남)/], ['경북', /^(경상북|경북)/], ['경남', /^(경상남|경남)/], ['제주', /제주/]];
function canonSido(a) { a = String(a || '').replace(/\s/g, ''); for (const [k, re] of _SIDO) if (re.test(a)) return k; return ''; }
function cityGu(a) { const toks = String(a || '').split(/\s+/).filter((t) => !canonSido(t)); const gu = toks.find((t) => /^[가-힣]{1,5}(?:구|군)$/.test(t)); if (gu) return gu; const si = toks.find((t) => /^[가-힣]{1,5}시$/.test(t)); return si || ''; }
// 같은 지역인가: 시/도 다르면 false, 시/군/구 둘 다 있는데 다르면 false, 그 외 true(정보 부족 시 하위호환)
function sameRegion(a, b) { const sa = canonSido(a), sb = canonSido(b); if (sa && sb && sa !== sb) return false; const ca = cityGu(a), cb = cityGu(b); if (ca && cb) return ca === cb; return true; }

async function loadDedupe(db) {
  const [pRes, cRes] = await Promise.all([
    db.execute('SELECT id, name, address FROM places'),
    db.execute('SELECT place_id, channels, deadline, hidden FROM campaigns'),
  ]);
  const placeByNorm = new Map(); // 이름 → 같은 이름 매장 배열(지점별 주소가 다를 수 있음)
  for (const p of pRes.rows) { const k = norm(p.name); if (!placeByNorm.has(k)) placeByNorm.set(k, []); placeByNorm.get(k).push(p); }
  const campByPlace = new Map();
  for (const c of cRes.rows) {
    if (!campByPlace.has(c.place_id)) campByPlace.set(c.place_id, []);
    let ch = []; try { ch = JSON.parse(c.channels || '[]'); } catch (e) {}
    campByPlace.get(c.place_id).push({ channels: ch, deadline: c.deadline, hidden: c.hidden });
  }
  return { placeByNorm, campByPlace };
}

// 플랫폼별 doneIds(이미 처리한 source_id) 세션 캐시. 예전엔 각 러너가 매 수집마다
//  `SELECT source_id FROM scraped_items WHERE platform=X`를 통째로 읽어(리뷰노트 20만행 등) Turso rows-read가 폭증.
//  → 크롤러 세션에서 DONE_TTL마다 1번만 읽고 메모리 유지. 새로 스테이징한 id는 각 러너가 doneIds.add(id)로 즉시 추가하므로
//  재수집/재fetch가 없다(= 네이버/카카오 지오코딩 쿼터 안전). ⚠️ 서버리스(단발 호출)에선 모듈이 매번 새로 로드돼 캐시가 비어
//  기존과 동일하게 1회 로드(동작 불변). 반환값은 '캐시된 Set'(같은 ref)이라 러너의 .add()가 다음 패스에도 유지됨.
const _doneCache = new Map(); // platform -> { ids:Set, at:number }
const DONE_TTL_MS = Number(process.env.DONE_TTL_MS) || 30 * 60 * 1000;
async function getDoneIds(db, platform, { num = false } = {}) {
  const c = _doneCache.get(platform);
  if (c && Date.now() - c.at < DONE_TTL_MS) return c.ids;
  const rows = (await db.execute({ sql: 'SELECT source_id FROM scraped_items WHERE platform = ?', args: [platform] })).rows;
  const ids = new Set(rows.map((r) => (num ? Number(r.source_id) : String(r.source_id))));
  _doneCache.set(platform, { ids, at: Date.now() });
  return ids;
}

// 활성 채널중복이면 dup_active(스킵), 만료만 겹치면 renew, 채널 안겹치면 add_channel, 매장없으면 new_place.
// ⚠️ 같은 이름이라도 **주소 지역(시/군/구)이 다르면 다른 지점 → new_place**(같은 이름 다른 지점 병합 방지).
function classify(item, dedupe, today) {
  const cands = dedupe.placeByNorm.get(norm(item.name)) || [];
  const csvCh = chans(item.channel);
  if (!cands.length) return { status: 'new_place', matchedPlaceId: null };
  let p;
  if (item.address && cands.some((c) => c.address)) {
    p = cands.find((c) => c.address && sameRegion(item.address, c.address));
    if (!p) return { status: 'new_place', matchedPlaceId: null }; // 같은 이름·다른 지역 = 다른 지점
  } else {
    p = cands[0]; // 주소 정보 없으면 기존처럼 이름만 매칭
  }
  const existing = dedupe.campByPlace.get(p.id) || [];
  const active = existing.filter((c) => !c.hidden && (!c.deadline || c.deadline >= today));
  const activeCh = new Set(active.flatMap((c) => c.channels));
  const expiredCh = new Set(existing.filter((c) => c.hidden || (c.deadline && c.deadline < today)).flatMap((c) => c.channels));
  if (csvCh.some((c) => activeCh.has(c))) return { status: 'dup_active', matchedPlaceId: p.id };
  if (csvCh.some((c) => expiredCh.has(c))) return { status: 'renew', matchedPlaceId: p.id };
  return { status: 'add_channel', matchedPlaceId: p.id };
}

/**
 * 증분 수집 실행. { db, mode:'jeonche'|'all-seoul', limit } → 요약
 */
async function runDinnerqueen({ db, mode = 'jeonche', limit = 40, region = '서울', deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '디너의여왕'; // scraped_items에 저장되는 표시용 플랫폼명(지역 무관)
  // 커서는 수집 범위별로 분리 — taste ID가 전 지역 공통 번호라, 커서 하나로 여러 범위 돌리면 낮은 ID가 스킵됨.
  // 서울 전체/전역=기존 키('디너의여왕'), 서울 특정 하위지역='디너의여왕:서울:하위지역', 그 외 지역='디너의여왕:지역'.
  const stateKey = (AREA2_BY_REGION[region] && AREA2_BY_REGION[region].includes(mode)) ? `디너의여왕:${region}:${mode}`
    : (region === '서울' ? '디너의여왕' : `디너의여왕:${region}`);
  const today = new Date().toISOString().slice(0, 10);

  const stRes = await db.execute({ sql: 'SELECT last_max_id FROM scrape_state WHERE platform = ?', args: [stateKey] });
  const lastMaxId = Number(stRes.rows[0]?.last_max_id || 0);

  const allIds = await collectIds(mode, region, lastMaxId);
  // 신규(커서 초과)를 '오름차순'으로 처리 → limit에 걸려 못 받은 상위 신규는 다음 실행에서 이어받음(스킵 방지)
  const newIds = allIds.filter((id) => id > lastMaxId).sort((a, b) => a - b);
  const targets = newIds.slice(0, limit);

  // 지역 순회 시 crawl-worker가 미리 1번 읽어 넘겨주면 재사용(전체테이블 반복읽기 방지). 없으면 자체 로드.
  const dedupe = _dedupe || await loadDedupe(db);
  let staged = 0, excluded = 0, dupActive = 0, failed = 0;
  // 커서는 '연속으로 성공 처리한 대상의 최댓값'까지만 전진(과거: 목록 최댓값으로 점프 → 미처리 신규 영구 스킵 버그).
  // 실패가 나면 그 지점 이후는 커서를 올리지 않아 다음 실행에서 재시도(누락 방지).
  let cursorAdvance = lastMaxId, sawFail = false;

  let timedOut = false, processed = 0;
  for (let i = 0; i < targets.length; i++) {
    // 시간 예산 초과 시 중단 — 커서는 성공 구간까지만 전진하므로 못한 신규는 다음 실행에서 이어받음.
    if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
    processed++;
    const id = targets[i];
    let ok = false;
    try {
      const html = await fetchText(`${BASE}/taste/${id}`);
      const d = scrapeDetail(html, id);
      const nz = normalizeItem(d, region);
      if (nz.excluded) { excluded++; ok = true; }
      else {
        const it = nz.item;
        const cls = classify(it, dedupe, today);
        if (cls.status === 'dup_active') { dupActive++; ok = true; } // 활성 중복은 스테이징 안 함
        else {
          const ins = await db.execute({
            sql: `INSERT OR IGNORE INTO scraped_items
              (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
            args: [platform, id, it.url, it.name, it.address, it.category, it.channel, it.content, it.deadline || '',
              it.hours || '', it.days || '', it.excludeHoliday === 'Y' ? 1 : 0, it.flags || '', cls.status, cls.matchedPlaceId, it.thumbnail || ''],
          });
          if (ins.rowsAffected > 0) staged++;
          ok = true;
        }
      }
    } catch (e) { failed++; }
    if (ok && !sawFail) cursorAdvance = id; // 실패 전까지의 연속 성공 구간만 커서 전진
    else if (!ok) sawFail = true;
    if (i < targets.length - 1) await sleep(300); // 상세 fetch 간 저빈도 딜레이(예의). 600→300ms로 처리량↑
  }

  const newCursor = Math.max(lastMaxId, cursorAdvance);
  await db.execute({
    sql: `INSERT INTO scrape_state (platform, last_max_id, last_run_at) VALUES (?, ?, datetime('now','+9 hours'))
          ON CONFLICT(platform) DO UPDATE SET last_max_id = excluded.last_max_id, last_run_at = excluded.last_run_at`,
    args: [stateKey, newCursor],
  });
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [stateKey, lastMaxId, newCursor, processed, staged, excluded + dupActive,
      `mode=${mode} 지역=${region} 신규후보 ${newIds.length} 처리 ${processed}/${targets.length} (dup_active ${dupActive}, 실패 ${failed}${timedOut ? ', 시간초과중단' : ''})`],
  });

  return { platform, region, mode, cursorFrom: lastMaxId, cursorTo: newCursor, newCandidates: newIds.length, processed, remaining: Math.max(0, newIds.length - processed), staged, excluded, dupActive, failed, timedOut };
}

// ===== 포블로그 (4blog.net) =====
const FB_BASE = 'https://4blog.net';
// 포블로그 채널값 → 무협맵 채널(블로그/클립/인스타그램/릴스/유튜브). tiktok·threads·etc는 대응값 없어 '' (검수)
const FB_CH = { blog: '블로그', reels: '릴스', clip: '클립', insta: '인스타그램', instar21: '인스타그램', instagram: '인스타그램', youtube: '유튜브', youtube21: '유튜브', shorts: '유튜브' };
// 전체 지역(local) 캠페인 목록. V2 엔드포인트(무한스크롤)로 전량 페이지네이션. 상세 주소로 지역 판정(전국).
const fbListUrl = (offset, limit) => `${FB_BASE}/loadMoreDataCategoryV2?offset=${offset}&limit=${limit}&category=&category1=local&location=&location1=&search=&search2=&bid=`;
async function fbFetchList(offset, limit) {
  const res = await fetch(fbListUrl(offset, limit), { headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest', Referer: `${FB_BASE}/list` } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
const NAME_CH_SUFFIX = /\s*[(（](?:인스타그램|인스타|블로그|릴스|클립|유튜브|쇼츠|틱톡|스레드|reels|clip)[)）]\s*$/i;
// 캠페인 유형/모집 텍스트 접미사(매장명 아님): "릴스체험단", "(무제한모집)", "- 릴스 프리미엄", "(피드 또는 릴스)" 등
const FB_NAME_JUNK = /\s*[-–·]?\s*[(（\[]?\s*(?:무제한\s*모집|피드\s*(?:또는|or|\/)\s*릴스|릴스\s*프리미엄|프리미엄|(?:릴스|클립|인스타그램|인스타|블로그|유튜브|피드)?\s*체험단?|기자단|재모집|추가\s*모집)\s*[)）\]]?\s*$/i;
function fbName(nm) {
  const m = String(nm || '').match(/^\[([^\]]*)\]\s*(.+)$/);
  let name = (m ? m[2] : String(nm || '')).replace(/\s*\d+\s*차\s*$/, '').replace(NAME_CH_SUFFIX, '').trim();
  for (let k = 0; k < 3 && FB_NAME_JUNK.test(name); k++) name = name.replace(FB_NAME_JUNK, '').trim(); // 접미사 반복 제거
  return { region: m ? m[1] : '', name };
}
function fbDeadline(mmdd) {
  const m = String(mmdd || '').match(/(\d{1,2})\.(\d{1,2})/);
  if (!m) return '';
  const now = new Date(); let y = now.getFullYear(); const mo = +m[1], da = +m[2];
  if ((now - new Date(y, mo - 1, da)) > 45 * 86400000) y++;
  return `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
}
function fbParseDetail(html) {
  // 주소: campaigninfo '체험 장소' 라벨
  let address = '';
  const im = html.match(/campaigninfo-label"?>\s*체험\s*장소\s*<\/label>\s*<div class="campaigninfo-text"[^>]*>([\s\S]*?)<\/div>/);
  if (im) {
    const a = im[1].replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').replace(/^\s*주소\s*/, '').trim();
    const am = a.match(/[가-힣][가-힣A-Za-z0-9\s\-]+?\d[\d\-]*(?:\s*[가-힣]+\s*\d[\d\-]*)*/);
    address = am ? am[0].trim() : '';
  }
  // 영업/이용시간·휴무·요일제약: 본문 free-text
  const txt = stripTags(html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' '));
  // 시간: 체험가능시간 > 블로거이용시간 > 이용시간 > 영업시간(리뷰어 기준 우선). HH:MM~HH:MM 또는 N시~N시만 채택(깨진 값 방지).
  let hours = '';
  const hSrc = txt.match(/체험\s*가능\s*시간\s*[:：]?\s*([^\n]{0,40})/)
    || txt.match(/블로거\s*이용\s*시간\s*[:：]?\s*([^\n]{0,40})/)
    || txt.match(/이용\s*시간\s*[:：]?\s*([^\n]{0,40})/)
    || txt.match(/영업\s*시간\s*[:：]?\s*([^\n]{0,40})/);
  if (hSrc) {
    const r = hSrc[1].match(/\d{1,2}:\d{2}\s*[~\-–]\s*\d{1,2}:\d{2}/) || hSrc[1].match(/\d{1,2}\s*시\s*(?:\d{2}\s*분)?\s*[~\-–]\s*\d{1,2}\s*시\s*(?:\d{2}\s*분)?/);
    if (r) hours = r[0].replace(/\s+/g, '').replace(/[-–]/, '~');
  }
  // 요일: ① 명시 '체험 가능/불가 요일' 우선 ② 휴무일(연중무휴=전체, 'X요일 휴무/방문·예약·체험 불가'만 제외) ③ 없으면 빈값.
  //   발렛불가/화기 사용 불가/포장 불가 등 비휴무 문맥은 요일 제외에 반영하지 않음.
  let days = '', holiday = '';
  const av = txt.match(/체험\s*가능\s*요일\s*[:：]?\s*([월화수목금토일\s\/,·]+)/);
  const un = txt.match(/체험\s*불가능?\s*요일\s*[:：]?\s*([월화수목금토일\s\/,·.]*(?:공휴일)?)/);
  if (av || un) {
    const avSet = new Set(av ? (av[1].match(/[월화수목금토일]/g) || []) : ALL_DAYS);
    const unSet = new Set(un ? (un[1].match(/[월화수목금토일]/g) || []) : []);
    days = ALL_DAYS.filter((d) => avSet.has(d) && !unSet.has(d)).join(',');
    if (un && /공휴일/.test(un[1])) holiday = 'Y';
  } else {
    const hm = txt.match(/휴무일?\s*[:：]\s*([^\n*]{0,30})/);
    const closed = new Set();
    for (const mm of txt.matchAll(/([월화수목금토일])요일\s*(?:정기\s*)?(?:휴무|(?:방문|예약|체험)\s*불가)/g)) closed.add(mm[1]);
    for (const mm of txt.matchAll(/(?:매주\s*)?([월화수목금토일])\s*휴무/g)) closed.add(mm[1]);
    const yearRound = hm && /연중\s*무휴|무휴|없음/.test(hm[1]);
    if (yearRound || closed.size) days = ALL_DAYS.filter((d) => !closed.has(d)).join(',');
    if (/공휴일\s*(?:휴무|방문\s*불가|예약\s*불가|불가|제외)/.test(txt)) holiday = 'Y';
  }
  // 모집 마감일: 캘린더 '리뷰어 모집' end. FullCalendar end는 exclusive(마지막날 다음날)이라 −1일 = 실제 모집 마감.
  // (end 그대로면 선정일이 됨 — 모집 13일까지 / 선정 14일)
  let deadline = '';
  const cal = html.match(/title\s*:\s*["'][^"']*모집[^"']*["']\s*,\s*start\s*:\s*["'][\d\-]+["']\s*,\s*end\s*:\s*["']([\d\-]{8,10})["']/);
  if (cal) {
    const dt = new Date(cal[1] + 'T00:00:00');
    dt.setDate(dt.getDate() - 1);
    deadline = dt.toISOString().slice(0, 10);
  }
  return { address, hours, days, holiday, deadline };
}

// 포블로그 campaign 링크에서 CID 추출(우리 DB 캠페인 ↔ 목록 item 매칭용)
const FB_CAMP_LINK_RE = /4blog\.net\/campaign\/(\d+)/;
// 현재 '활성' 목록(REMAINDATE>=0, category1=local) 전량 수집. featured(저CID)도 최상단에 떠서 CID커서로 놓치던 것 포착.
// 상세 fetch 없이 목록 item(CID·REQ_CLOSE_DT·CATEGORY·KEYWORD·REVIEWER_BENEFIT 포함)만. 멱등.
async function fbFetchActiveList(hardCap = 1500) {
  const out = []; const seen = new Set(); let offset = 0;
  while (offset < hardCap) {
    let batch;
    try { batch = await fbFetchList(offset, 30); } catch (e) { break; }
    if (!Array.isArray(batch) || !batch.length) break;
    for (const it of batch) {
      if ((it.CATEGORY1 || 'local') !== 'local') continue;
      const rem = Number(it.REMAINDATE);
      if (isFinite(rem) && rem < 0) continue; // 신청 마감 지난 것 제외(활성만 reconcile)
      const cid = Number(it.CID);
      if (seen.has(cid)) continue; seen.add(cid);
      out.push(it);
    }
    if (batch.length < 30) break; // 마지막 페이지
    offset += 30;
    await sleep(400);
  }
  return out;
}

// ⚠️ 포블로그 상세 페이지가 2026-11 '로그인월'로 전환됨(GET /campaign/{cid}/ → "로그인 - 포블로그" 페이지, campaigninfo/체험장소 마커
//  사라짐·모든 CID 동일 길이). 공개로 주소를 더는 못 읽음. 목록 API(loadMoreDataCategoryV2)는 여전히 공개 →
//  목록의 name + LOCATION_NM(시/동)으로 네이버 로컬검색해 도로명 해석(리뷰노트 rnResolveAddress와 동일 전략).
//  좌표·정식명·카테고리는 승인/오토파일럿이 재확인. 요일/시간은 상세가 로그인월이라 미확보(검수 플래그).
async function fbResolveAddress(name, locationNm, nameRegion) {
  if (!name) return '';
  // 지역 힌트: LOCATION_NM("[시흥시/배곧동]")의 시·동 + CAMPAIGN_NM "[강남/역삼]" 접두(fbName.region). 중복 제거.
  const regs = [];
  for (const src of [locationNm, nameRegion]) String(src || '').replace(/[\[\]]/g, '').split('/').map((s) => s.trim()).filter(Boolean).forEach((r) => regs.push(r));
  const uniq = [...new Set(regs)];
  const cityTok = uniq.find((r) => /[시도군]$/.test(r)) || uniq[0] || '';
  const cityStem = cityTok.replace(/(특별자치시|특별자치도|특별시|광역시|시|도|군)$/, ''); // "시흥시"→"시흥"(도로명 "경기도 시흥시…" 매칭)
  if (!uniq.length) return ''; // 지역 힌트 없으면 포기(name-only는 동명 타지점 오매칭 위험) → noAddr(다음 실행 재시도)
  for (const v of rnNameVariants(name)) {
    for (const r of uniq) {
      let items = []; try { items = await rnNaverLocal(`${v} ${r}`); } catch (e) {}
      for (const it of items) {
        const a = (it.roadAddress || it.address || '').replace(/<[^>]+>/g, '').trim();
        const lat = Number(it.mapy) / 1e7, lng = Number(it.mapx) / 1e7;
        if (!(lat >= 33 && lat <= 39.6 && lng >= 124.5 && lng <= 132)) continue; // 한국 범위
        if (cityStem && !a.includes(cityStem) && !a.includes(cityTok)) continue;  // 시/도 일치(프랜차이즈 오지점 방지)
        return a;
      }
      await sleep(90);
    }
  }
  return '';
}

// '활성목록 reconcile' 방식(2026-11, 대량누락 수정). 기존은 CID커서(>last_max_id)만 신규로 봐서:
//  ① featured·저CID 활성건을 영구 미수집(커서가 최댓값에 고정), ② 같은 CID로 마감만 연장되는 포블 캠페인을
//     커서가 안 커져 재처리 못 해 우리 DB 마감이 옛날 걸로 굳어 만료(활성 651 ↔ 우리 13). →
//  현재 활성목록 전체를 훑어: (1)이미 campaign 있는 CID는 목록 REQ_CLOSE_DT로 마감만 즉시 갱신(상세 불필요·무제한),
//  (2)campaign 없는 CID만 상세 fetch로 주소 확보해 신규 스테이징(limit개/실행, 저CID부터 — 오래된 미수집 우선).
//  renew를 scraped_items 재스테이징에 의존하지 않음(UNIQUE+INSERT OR IGNORE가 같은 CID 재적재를 막고,
//   insertCampaign도 link 일치 시 마감을 안 고쳐 파이프라인상 '동일 link 연장' 갱신 경로가 없기 때문) → 목록 기반 직접 갱신.
async function runFoblog({ db, limit = 40, dedupe: _dedupe = null }) {
  const platform = '포블로그';
  const today = new Date().toISOString().slice(0, 10);
  const stRes = await db.execute({ sql: 'SELECT last_max_id FROM scrape_state WHERE platform = ?', args: [platform] });
  const lastMaxId = Number(stRes.rows[0]?.last_max_id || 0);

  const active = await fbFetchActiveList();

  // 우리 DB: foblog campaign(CID→{id,deadline,hidden}) + staged(CID→status)
  const campRows = (await db.execute("SELECT id, deadline, hidden, link FROM campaigns WHERE link LIKE '%4blog.net/campaign/%'")).rows;
  const campByCid = new Map();
  for (const c of campRows) { const m = FB_CAMP_LINK_RE.exec(String(c.link || '')); if (m) campByCid.set(Number(m[1]), { id: Number(c.id), deadline: String(c.deadline || ''), hidden: Number(c.hidden || 0) }); }
  const stagedByCid = new Map((await db.execute("SELECT source_id, status FROM scraped_items WHERE platform='포블로그'")).rows.map((r) => [Number(r.source_id), String(r.status)]));

  const dedupe = _dedupe || await loadDedupe(db);
  let staged = 0, renewed = 0, current = 0, dupActive = 0, excluded = 0, noAddr = 0, failed = 0;
  const needStage = []; // campaign 없는 CID(신규 or 과거 rejected 재활성) — 목록+네이버로 스테이징

  // 1) 이미 campaign 있는 CID: 목록 REQ_CLOSE_DT로 마감만 갱신(연장·만료재활성). 상세 불필요 → 전건 처리.
  for (const it of active) {
    const cid = Number(it.CID);
    const c = campByCid.get(cid);
    if (!c) {
      const prev = stagedByCid.get(cid);
      if (prev === undefined || prev === 'rejected') needStage.push(it); // 신규 또는 재활성 후보(pending=이미 큐·registered=아래 campaign 있음)
      continue;
    }
    const fbDl = fbDeadline(it.REQ_CLOSE_DT);
    // 마감 다르면(연장/수정) 갱신. hidden(신고숨김 등)은 보존 — 이용자 '협찬종료' 신고를 임의로 되살리지 않음.
    if (fbDl && fbDl !== c.deadline && !c.hidden) {
      await db.execute({ sql: 'UPDATE campaigns SET deadline=? WHERE id=?', args: [fbDl, c.id] });
      renewed++;
    } else current++;
  }

  // 2) 신규/재활성: 상세가 로그인월이라 목록 필드 + 네이버 주소해석으로 스테이징(limit개까지, 나머지 다음 실행). 저CID부터.
  //    요일/시간은 미확보(상세 로그인월) → 비움 + '가능요일확인' 플래그. 주소 해석 실패분은 rejected 안 남기고 다음 실행 재시도.
  const targets = needStage.sort((a, b) => Number(a.CID) - Number(b.CID)).slice(0, limit);
  for (const it of targets) {
    const cid = Number(it.CID);
    try {
      const { name, region: nmRegion } = fbName(it.CAMPAIGN_NM);
      if (!name) { excluded++; continue; }
      const channel = FB_CH[String(it.CATEGORY || '').toLowerCase()] || '';
      const content = cleanContent(String(it.REVIEWER_BENEFIT || ''));
      const address = await fbResolveAddress(name, it.LOCATION_NM, nmRegion);
      if (!address) { noAddr++; continue; } // 네이버 해석 실패 → 스킵(rejected 안 남김, 다음 실행 재시도)
      const deadline = fbDeadline(it.REQ_CLOSE_DT);
      const auto = categoryByKeyword(String(it.KEYWORD || '') + ' ' + content, name);
      const category = auto || '음식점';
      const flags = [];
      if (!auto) flags.push('카테고리확인(기본값 음식점)');
      if (!channel) flags.push('채널확인');
      flags.push('가능요일확인'); // 상세 로그인월이라 요일/시간 미확보 → 검수에서 확인
      const item = { name, url: `${FB_BASE}/campaign/${cid}/`, channel, category, address, deadline, content, hours: '', days: '', excludeHoliday: '', flags: flags.join(' ') };
      // 대표 썸네일: 목록 item의 PRID+IMGKEY → 포블로그 CloudFront(상세가 로그인월이라 목록 필드로 구성).
      //  URL 형식은 리스트 렌더 JS(main.js) `.../public/pr/{PRID}/thumbnail/{IMGKEY}`에서 확인. (CloudFront가 octet-stream로 주지만 실제 JPEG, img로 렌더됨)
      const fbThumb = (it.PRID && it.IMGKEY) ? `https://d3oxv6xcx9d0j1.cloudfront.net/public/pr/${it.PRID}/thumbnail/${it.IMGKEY}` : '';
      const cls = classify(item, dedupe, today);
      if (cls.status === 'dup_active') { dupActive++; continue; }
      const prev = stagedByCid.get(cid);
      if (prev === 'rejected') {
        // 과거 rejected(만료로 제외됐던 것)가 다시 활성 → UNIQUE로 INSERT OR IGNORE가 막으니 그 행을 UPDATE로 재활성(pending/auto_seen=0).
        await db.execute({
          sql: `UPDATE scraped_items SET source_url=?, name=?, address=?, category=?, channel=?, content=?, deadline=?, hours='', days='', exclude_holiday=0, flags=?, dedupe_status=?, matched_place_id=?, thumbnail=?, status='pending', auto_seen=0, auto_note='', reviewed_at=NULL WHERE platform='포블로그' AND source_id=?`,
          args: [item.url, name, address, category, channel, content, deadline || '', item.flags || '', cls.status, cls.matchedPlaceId, fbThumb, cid],
        });
        staged++;
      } else {
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES (?,?,?,?,?,?,?,?,?,'','',0,?,?,?,?,'pending')`,
          args: [platform, cid, item.url, name, address, category, channel, content, deadline || '', item.flags || '', cls.status, cls.matchedPlaceId, fbThumb],
        });
        if (ins.rowsAffected > 0) staged++;
      }
    } catch (e) { failed++; }
    await sleep(120); // 네이버 로컬검색 레이트리밋 회피
  }

  // 커서는 호환/효율용으로 최대 CID 유지(reconcile이 실질 소스라 더 이상 신규 판정 기준 아님).
  const newCursor = active.length ? Math.max(lastMaxId, ...active.map((it) => Number(it.CID))) : lastMaxId;
  await db.execute({
    sql: `INSERT INTO scrape_state (platform, last_max_id, last_run_at) VALUES (?, ?, datetime('now','+9 hours'))
          ON CONFLICT(platform) DO UPDATE SET last_max_id = excluded.last_max_id, last_run_at = excluded.last_run_at`,
    args: [platform, newCursor],
  });
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [platform, lastMaxId, newCursor, active.length, staged, excluded + dupActive + noAddr, `reconcile 활성 ${active.length} (신규/재활성 ${staged}, 마감갱신 ${renewed}, 유지 ${current}, dup_active ${dupActive}, 주소해석실패 ${noAddr}, 이름없음 ${excluded}, 실패 ${failed})`],
  });
  return { platform, cursorFrom: lastMaxId, cursorTo: newCursor, active: active.length, newCandidates: needStage.length, processed: targets.length, staged, renewed, current, dupActive, noAddr, excluded, failed };
}

// 플랫폼 디스패처
async function runScrape({ db, platform, mode, limit, region, deadlineTs, dedupe }) {
  // scraped_items.thumbnail 컬럼 보장(선반영돼 있으나 구 DB 대비 방어 — 중복이면 catch로 무시)
  try { await db.execute("ALTER TABLE scraped_items ADD COLUMN thumbnail TEXT"); } catch (_e) {}
  if (platform === 'foblog' || platform === '포블로그') return runFoblog({ db, limit, dedupe });
  if (platform === 'gangnam' || platform === '강남맛집') return runGangnam({ db, limit, deadlineTs, dedupe });
  if (platform === 'ringble' || platform === '링블') return runRingble({ db, limit, deadlineTs, dedupe });
  if (platform === 'seoulouba' || platform === '서울오빠') return runSeouloba({ db, limit, deadlineTs, dedupe });
  if (platform === 'reviewnote' || platform === '리뷰노트') return runReviewnote({ db, limit, deadlineTs, region, dedupe });
  if (platform === 'ohmyblog' || platform === '오마이블로그') return runOhmyblog({ db, limit, deadlineTs, dedupe });
  if (platform === 'gooddas' || platform === '99das' || platform === '구구다스') return runGooddas({ db, limit, deadlineTs, dedupe });
  if (platform === 'ramirami' || platform === '라미라미') return runRamirami({ db, limit, deadlineTs, dedupe });
  if (platform === 'revu' || platform === '레뷰') return runRevu({ db, limit, deadlineTs, dedupe });
  if (platform === 'popomon' || platform === '포포몬') return runPopomon({ db, limit, deadlineTs, dedupe });
  if (platform === 'mrblog' || platform === '미블') return runMrblog({ db, limit, deadlineTs, dedupe });
  if (platform === 'assaview' || platform === '아싸뷰') return runAssaview({ db, limit, deadlineTs, dedupe });
  if (platform === 'cometoplay' || platform === '놀러와') return runCometoplay({ db, limit, deadlineTs, dedupe });
  if (platform === 'pickly' || platform === '피클리') return runPickly({ db, limit, deadlineTs, dedupe });
  return runDinnerqueen({ db, mode, limit, region, deadlineTs, dedupe });
}

// 승인 대기(pending) 항목을 현재(개선된) 파서로 재파싱해 요일/시간/주소/공휴일/카테고리 갱신.
// 매장명·내용·채널·마감은 유지(손실 없음). 파서 개선 후 기존 스테이징 보정용.
async function reparsePending({ db, platform, only }) {
  const isFb = platform === 'foblog' || platform === '포블로그';
  const plat = isFb ? '포블로그' : '디너의여왕';
  const rows = (await db.execute({ sql: "SELECT * FROM scraped_items WHERE status='pending' AND platform=?", args: [plat] })).rows;
  let updated = 0, failed = 0;
  for (const r of rows) {
    try {
      let address, hours, days, excludeHoliday, category = r.category, deadline = r.deadline;
      if (isFb) {
        const html = await fetchText(r.source_url);
        const p = fbParseDetail(html);
        address = p.address || r.address;
        hours = cleanHours(p.hours);
        days = p.daysExplicit || deriveDays(p.hours, p.closedRaw);
        excludeHoliday = p.holidayExplicit || parseExcludeHoliday(p.hours, p.closedRaw);
        category = categoryByKeyword(String(r.content || ''), r.name) || r.category;
        if (p.deadline) deadline = p.deadline;
      } else {
        const html = await fetchText(`${BASE}/taste/${r.source_id}`);
        const d = scrapeDetail(html, r.source_id);
        address = d.address || r.address;
        hours = d.hours; days = d.days; excludeHoliday = d.excludeHoliday;
        const mapped = mapCategory(d.platformCategory || '', d.content || r.content, r.name);
        category = mapped.cat || r.category;
        if (d.deadline) deadline = d.deadline;
      }
      if (only === 'deadline') {
        // 마감일만 보정(수동 수정한 요일/시간/카테고리는 그대로 둠)
        await db.execute({ sql: 'UPDATE scraped_items SET deadline=? WHERE id=?', args: [deadline || '', r.id] });
      } else {
        const name = String(r.name || '').replace(NAME_CH_SUFFIX, '').trim();
        await db.execute({
          sql: 'UPDATE scraped_items SET name=?, address=?, hours=?, days=?, exclude_holiday=?, category=?, deadline=? WHERE id=?',
          args: [name, address, hours || '', days || '', excludeHoliday === 'Y' ? 1 : 0, category, deadline || '', r.id],
        });
      }
      updated++;
    } catch (e) { failed++; }
    await sleep(500);
  }
  return { platform: plat, pending: rows.length, updated, failed };
}

// ===== 강남맛집 (강남맛집.net, xn--939au0g4vj8sq.net) — 그누보드 SSR =====
// 목록 AJAX(_list_cmp_main.php, list_num=N)이 카드에 매장명·지역·채널·방문형여부·제공내역·D-day를 다 담아
// 상세 fetch 없이 목록만으로 수집. 좌표는 오토파일럿이 매장명+지역으로 지오코딩. UNIQUE(platform,source_id)로 멱등.
const GN_BASE = 'https://xn--939au0g4vj8sq.net';
const GN_LIST_URL = GN_BASE + '/theme/go/_list_cmp_main.php';
const GN_CH = { blog: '블로그', clip: '클립', insta: '인스타그램', reels: '릴스', youtube: '유튜브' };

function gnParseCards(html) {
  const items = [];
  for (const m of html.matchAll(/<li class='list_item[^']*'[^>]*data-product='(\d+)'[\s\S]*?<\/li>/g)) {
    const card = m[0], id = Number(m[1]);
    const type = (/class='type'>([^<]+)</.exec(card) || [])[1] || '';               // 방문형/배송형
    const ch = ((/<em class='(blog|clip|insta|reels|youtube)'>/i.exec(card) || [])[1] || 'blog').toLowerCase();
    let title = ((/<dt class='tit'><a[^>]*>([^<]+)</.exec(card) || [])[1] || '').trim();  // "[인천 미추홀] 매장명" (클립은 [클립] 대괄호가 앞/중간에 끼기도)
    title = title.replace(/\[(블로그|클립|인스타그램|릴스|유튜브|blog|clip|insta|reels|youtube)\]/gi, '').replace(/\s+/g, ' ').trim(); // 채널 대괄호 위치 무관 제거
    const benefit = ((/<dd class='sub_tit'>([^<]*)</.exec(card) || [])[1] || '').trim();     // 제공내역
    const dday = ((/class='day_c'>([^<]+)</.exec(card) || [])[1] || '').trim();
    // 대표 썸네일: imgArea의 thumb_img src(프로토콜상대 //gangnam-review.net/data/file/cmp/...). https: 접두.
    let thumb = ((/class='imgArea'[\s\S]*?<img[^>]*\bsrc='([^']+)'/.exec(card) || [])[1] || '').trim();
    if (thumb.startsWith('//')) thumb = 'https:' + thumb;
    else if (thumb.startsWith('/')) thumb = GN_BASE + thumb;
    const tm = title.match(/^\[([^\]]+)\]\s*(.+)$/);
    items.push({ id, type, channel: GN_CH[ch] || '블로그', region: tm ? tm[1].trim() : '', name: (tm ? tm[2] : title).trim(), benefit, dday, thumb });
  }
  return items;
}
// "N일 남음" → 오늘+N일(KST). 오늘 마감/임박 → 오늘. 불명 → ''(상시).
function gnDeadline(dday) {
  const m = String(dday).match(/(\d+)\s*일\s*남음/);
  if (m) return new Date(Date.now() + 9 * 3600e3 + Number(m[1]) * 86400e3).toISOString().slice(0, 10);
  if (/오늘|마감|임박|D-?\s*0|D-?DAY/i.test(dday)) return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  return '';
}
// all 피드는 list_num개를 그대로 반환(전 지역·전 채널 혼합, 서버 상한 ≈6.5천). 지역/카테고리 순회 불필요.
async function gnFetchList(listNum = 8000) {
  const res = await fetch(GN_LIST_URL, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `section=all&channel_v=&list_num=${listNum}`,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return gnParseCards(await res.text());
}
// 강남맛집 상세: 지도 div 뒤 텍스트에 정확 주소(도로명/지번+매장명)가 있음. 좌표는 페이지가 클라에서 지오코딩해 HTML엔 없음(기본값 제주).
function gnDetailAddress(html, name) {
  const m = html.match(/height:\s*300px[^>]*><\/div>\s*<div>\s*([\s\S]*?)<\/div>/);
  if (!m) return '';
  let a = m[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  if (name) a = a.replace(new RegExp('\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$'), '').trim();
  return a;
}
// 매장 작성 안내(cmp_guide)에서만 요일제한을 보수적으로 추출. 명시 신호 없으면 ''(상시). 페이지 약관·고객센터 문구는 이 블록 밖이라 오파싱 방지.
function gnGuideText(html) {
  const m = html.match(/cmp_guide["'][^>]*>([\s\S]*?)<\/dd>/);
  return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() : '';
}
function gnDaysFromGuide(text) {
  const ALL = ['월', '화', '수', '목', '금', '토', '일'];
  const t = (text || '').replace(/\s+/g, ' ');
  const weekendAllowed = /주말\s*(?:도\s*)?(?:방문|체험|이용)\s*가능|주말\s*가능/.test(t);
  const weekdayOnly = !weekendAllowed && /평일\s*만|평일\s*에만|평일\s*(?:만\s*)?(?:방문|체험|이용)\s*(?:가능|만)|주말\s*(?:및\s*공휴일\s*)?(?:체험\s*)?불가|주말\s*(?:방문\s*)?불가/.test(t);
  const excludeHoliday = /공휴일\s*(?:체험\s*|방문\s*)?불가|공휴일\s*제외/.test(t);
  const closed = new Set();
  // A) 요일 나열(콤마/슬래시 2개+) + (예약/방문/체험)? 불가/휴무 — "금,토 예약 불가"
  for (const m of t.matchAll(/([월화수목금토일](?:\s*[,·/]\s*[월화수목금토일])+)\s*(?:요일)?\s*(?:예약|방문|체험|영업)?\s*(?:불가|휴무|제외)/g)) {
    for (const ch of m[1].match(/[월화수목금토일]/g) || []) closed.add(ch);
  }
  // B) 단일 'X요일' + 휴무/예약불가/체험불가 — "일요일 휴무" ('요일' 필수로 당일/평일/매일의 '일' 오검출 방지)
  for (const m of t.matchAll(/([월화수목금토일])요일\s*(?:정기\s*)?(?:휴무|(?:예약|방문|체험)\s*불가)/g)) closed.add(m[1]);
  let days = [];
  const hasSignal = weekdayOnly || closed.size > 0;
  if (hasSignal) { const base = weekdayOnly ? ['월', '화', '수', '목', '금'] : ALL.slice(); days = base.filter((d) => !closed.has(d)); }
  else { const rng = t.match(/([월화수목금토일])\s*~\s*([월화수목금토일])/); if (rng) { const i = ALL.indexOf(rng[1]), j = ALL.indexOf(rng[2]); if (i >= 0 && j >= 0) { for (let k = i; ; k = (k + 1) % 7) { days.push(ALL[k]); if (k === j) break; } } } }
  return { days: days.join(','), excludeHoliday: excludeHoliday ? 1 : 0 };
}
// 카드 1건의 상세를 fetch해 정확주소·요일·공휴일 보강(신규 카드에만 호출). 실패 시 목록값으로 폴백.
async function gnScrapeDetail(id, name) {
  try {
    const html = await (await fetch(GN_BASE + '/cp/?id=' + id, { headers: { 'User-Agent': UA } })).text();
    const { days, excludeHoliday } = gnDaysFromGuide(gnGuideText(html));
    return { address: gnDetailAddress(html, name), days, excludeHoliday };
  } catch (e) { return { address: '', days: '', excludeHoliday: 0 }; }
}
async function runGangnam({ db, limit = 8000, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '강남맛집';
  const today = new Date().toISOString().slice(0, 10);
  const cards = await gnFetchList(Math.max(200, Math.min(12000, limit)));
  const visit = cards.filter((c) => c.type.includes('방문'));
  const dedupe = _dedupe || await loadDedupe(db);
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, timedOut = false;
  for (const c of visit) {
    if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
    processed++;
    if (!c.name) { excluded++; continue; }
    try {
      const deadline = gnDeadline(c.dday);
      const category = categoryByKeyword(c.benefit + ' ' + c.name, c.name) || '음식점';
      const cls = classify({ name: c.name, channel: c.channel, address: c.region }, dedupe, today);
      if (cls.status === 'dup_active') { dupActive++; continue; }
      // 신규만 상세 fetch(정확주소/요일/공휴일). 주소 못 얻으면 목록 지역으로 폴백.
      const d = await gnScrapeDetail(c.id, c.name);
      const ins = await db.execute({
        sql: `INSERT OR IGNORE INTO scraped_items
          (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
          VALUES (?,?,?,?,?,?,?,?,?,'',?,?,'',?,?,?,'pending')`,
        args: [platform, c.id, GN_BASE + '/cp/?id=' + c.id, c.name, d.address || c.region, category, c.channel, c.benefit, deadline, d.days || '', d.excludeHoliday || 0, cls.status, cls.matchedPlaceId, c.thumb || ''],
      });
      if (ins.rowsAffected > 0) staged++;
    } catch (e) { failed++; }
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('강남맛집', 0, 0, ?, ?, ?, ?)`,
    args: [processed, staged, excluded + dupActive, `방문형 ${visit.length} 처리 ${processed} (dup_active ${dupActive}, 실패 ${failed}${timedOut ? ', 시간초과중단' : ''})`],
  });
  return { platform, newCandidates: visit.length, processed, staged, excluded, dupActive, failed, timedOut };
}

// ===== 링블(ringble.co.kr) — PHP SSR, 방문형 카테고리(832) =====
// 목록 category.php?category=832&start=N(페이지) → 카드에 number·채널. 상세 detail.php?number=N에서
// 매장명·제공내역·방문가능시간(요일/시간)·위치(주소)·모집기간(마감)·네이버 플레이스. 배송형(제품)은 이 카테고리로 이미 제외됨.
const RB_BASE = 'https://www.ringble.co.kr';
const RB_VISIT_CAT = 832;
// 링블 지역 라벨 오염 정리("전남광주통합특별시"=광주광역시)
function rbCleanAddr(a) {
  // "전남광주통합특별시"는 전남+광주 통합 라벨. 뒤가 시/군이면 전남, 구면 광주로 분기(순천시→전남, 서구→광주)
  return (a || '')
    .replace(/전남광주통합특별시\s*(?=[가-힣]+[시군])/g, '전라남도 ')
    .replace(/전남광주통합특별시/g, '광주광역시')
    .replace(/\s+/g, ' ').trim();
}
// 신 구조(Next.js, 2027-01 리뉴얼): 매장명=og:title의 "[지역/시군구]" 접두 뒤, 제공/주소/채널/시간은
//  rbScrapeDetail에서 본문 라벨로 추출. MM.DD → YYYY-MM-DD 연도 추론(오늘 KST 기준 300일+ 미래=작년·60일+ 과거=내년, 12→1월 경계).
function rbYmd(mm, dd) {
  const now = new Date(); const kst = new Date(now.getTime() + (now.getTimezoneOffset() + 540) * 60000);
  let y = kst.getFullYear();
  const d = new Date(`${y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}T00:00:00+09:00`);
  if ((d - kst) / 86400000 > 300) y -= 1; else if ((kst - d) / 86400000 > 60) y += 1;
  return `${y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}
// 방문가능시간: 요일은 라벨로 파싱, 시간은 라벨만 떼고 값 그대로 저장(자유텍스트 보존).
// 개선된 방문가능시간 파서 v2
const DAYCH = '월화수목금토일';

// 라벨 문자열 → 커버 요일 Set. 평일/주말/매일 키워드를 먼저 처리·제거 후 개별/범위 스캔(평일의 '일' 오인 방지).
function expandDayLabel(lbl) {
  let s = lbl.replace(/\s|요일/g, '');
  const set = new Set();
  if (/평일/.test(s)) ['월', '화', '수', '목', '금'].forEach((d) => set.add(d));
  if (/주말/.test(s)) { set.add('토'); set.add('일'); }
  if (/매일|연중무휴/.test(s)) ALL_DAYS.forEach((d) => set.add(d));
  s = s.replace(/평일|주말|매일|연중무휴/g, ''); // 키워드 제거 후 남은 개별 요일만
  for (const m of s.matchAll(/([월화수목금토일])[~\-–]([월화수목금토일])/g)) {
    const i = ALL_DAYS.indexOf(m[1]), j = ALL_DAYS.indexOf(m[2]);
    if (i >= 0 && j >= 0) for (let k = i; ; k = (k + 1) % 7) { set.add(ALL_DAYS[k]); if (k === j) break; }
  }
  for (const ch of s.match(/[월화수목금토일]/g) || []) set.add(ch);
  return set;
}
function tidyLabel(lbl) {
  return lbl.replace(/\s*요일/g, '').replace(/\s*[~\-–]\s*/g, '~').replace(/\s*[,·]\s*/g, ',').replace(/\s+/g, '').trim();
}
function toHHMM(h, m, ctx) {
  h = parseInt(h, 10); m = m ? parseInt(m, 10) : 0;
  if (ctx === 'pm' && h < 12) h += 12;
  if (ctx === 'am' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
function ctxOf(s) { return /오후|저녁|정오/.test(s) ? 'pm' : (/오전|새벽|아침/.test(s) ? 'am' : ''); }
function parseOneTime(s, inheritCtx) {
  s = s.trim();
  const ctx = ctxOf(s) || inheritCtx || '';
  if (/정오/.test(s)) { const mm = (s.match(/12\s*시\s*(\d{1,2})?/) || [])[1]; return toHHMM('12', mm || '0', ''); }
  let m = s.match(/(\d{1,2})\s*:\s*(\d{2})/);
  if (m) return toHHMM(m[1], m[2], parseInt(m[1], 10) >= 13 ? '' : ctx);
  m = s.match(/(\d{1,2})\s*시\s*(?:(\d{1,2})\s*분|(반))?/);
  if (m) return toHHMM(m[1], m[3] ? '30' : (m[2] || '0'), ctx);
  m = s.match(/(\d{1,2})/);
  if (m) return toHHMM(m[1], '0', ctx);
  return '';
}
const TIMEEXP = '(?:오전|오후|저녁|새벽|아침|정오)?\\s*\\d{1,2}\\s*(?::\\s*\\d{2}|시\\s*(?:\\d{1,2}\\s*분|반)?)?';
function extractRanges(seg) {
  const out = [];
  const re = new RegExp(`(${TIMEEXP})\\s*(?:부터)?\\s*[~\\-–]\\s*(?:까지)?\\s*(${TIMEEXP})`, 'g');
  let m;
  while ((m = re.exec(seg))) {
    const aCtx = ctxOf(m[1]);
    let a = parseOneTime(m[1]);
    let bInherit = ctxOf(m[2]) ? '' : (aCtx === 'pm' ? 'pm' : '');
    let b = parseOneTime(m[2], bInherit);
    if (!a || !b) continue;
    // 명시적 24h HH:MM은 그대로 신뢰(PM 휴리스틱 미적용). '시' 한글표기만 보정 대상.
    const aExplicit = /\d\s*:\s*\d{2}/.test(m[1]); const bExplicit = /\d\s*:\s*\d{2}/.test(m[2]);
    let [ah, am] = a.split(':').map(Number); let [bh, bm] = b.split(':').map(Number);
    // 바레 시작(오전/새벽·명시HH:MM 아님) 1~7시인데 끝이 확실한 오후/저녁(>=13)이면 시작을 PM으로 (주말 3시~19:30 등)
    if (!ctxOf(m[1]) && !aExplicit && ah >= 1 && ah <= 7 && bh >= 13) { ah += 12; a = `${String(ah).padStart(2, '0')}:${String(am).padStart(2, '0')}`; }
    // overnight vs PM: 끝<=시작이면 — 명시HH:MM/저녁시작/새벽이면 익일(그대로), 아니면 한글 끝을 PM으로
    if (bh * 60 + bm <= ah * 60 + am) {
      const startEvening = ah >= 15 || /새벽|익일|다음날/.test(seg);
      if (!startEvening && !ctxOf(m[2]) && !bExplicit && bh < 12) { bh += 12; b = `${String(bh).padStart(2, '0')}:${String(bm).padStart(2, '0')}`; }
    }
    out.push(`${a}~${b}`);
  }
  return out;
}

function rbHoursDays(txt) {
  const cap = txt.match(/방문가능시간\s*[:：]?\s*([\s\S]*?)(?=\s*(?:제한인원|[-–]\s*위치|위치\s*[:：]|★|※|ㄴ|\d+\s*[.]\s|사전\s*예약|예약\s*문의|$))/);
  let val = (cap ? cap[1] : '').replace(/\s+/g, ' ').replace(/^[:：\s]+/, '').trim();
  if (!val) return { days: '', hours: '', excludeHoliday: 0 };
  // "A부터 [~] B까지" → "A~B" (대시 없는 범위 대응). 요일 라벨 뒤 콜론 제거("월~일 :").
  // 요일 사이의 '/'(시간 공유 나열, 예: "월~금/ 토/ 일 : 10:00~22:00")를 ','로 → 하나의 요일리스트로 인식.
  //   앞뒤가 모두 요일 문자일 때만(시간그룹 구분자 "…20:30 / 일 13:00"은 앞이 숫자라 미변환).
  val = val.replace(/([월화수목금토일])(\s*)\/(\s*)(?=[월화수목금토일])/g, '$1,$3');
  val = val.replace(/\s*부터\s*[~\-–]?\s*/g, '~').replace(/\s*까지/g, '').replace(/(:\d{2})\s*분/g, '$1').replace(/([월화수목금토일])\s*[:：]\s*(?=오전|오후|저녁|새벽|정오|\d|~)/g, '$1 ');

  // "X요일 HH:MM를 제외한 모든 영업시간내 방문 가능" → 상시(전체 요일), 시간 미상 (구 파서 동작 보존)
  if (/제외(?:한|하고)[\s\S]{0,20}?(?:모든|전체|상시|영업\s*시간|방문\s*가능)/.test(val)) {
    return { days: ALL_DAYS.join(','), hours: '', excludeHoliday: /공휴일[\s\S]{0,15}?(?:불가|제외|휴무)/.test(val) ? 1 : 0 };
  }
  // --- 제외요일/공휴일 (days 계산용, 삭제 전에 먼저) ---
  const closed = new Set();
  let excludeHoliday = /공휴일[\s\S]{0,15}?(?:불가|제외|휴무)/.test(val) ? 1 : 0; // '불가능'의 가능 오인 방지 위해 긍정매칭만
  for (const m of val.matchAll(/([월화수목금토일])(?:요일)?\s*(?:정기)?\s*(?:휴무|(?:방문|예약|체험)(?:\s*및\s*(?:방문|예약|체험))?\s*불가)/g)) closed.add(m[1]);
  for (const m of val.matchAll(/[(（]([월화수목금토일,\s]+?)[^)）]*?(?:불가|휴무|제외)[)）]/g)) (m[1].match(/[월화수목금토일]/g) || []).forEach((d) => closed.add(d));
  if (/주말(?![\s\S]{0,6}?가능)[\s\S]{0,25}?(?:불가|제외|휴무)/.test(val)) { closed.add('토'); closed.add('일'); }
  for (const m of val.matchAll(/([월화수목금토일])\s*[~\-–]\s*([월화수목금토일])\s*(?:체험|방문|예약)?\s*불가/g)) {
    const i = ALL_DAYS.indexOf(m[1]), j = ALL_DAYS.indexOf(m[2]); if (i >= 0 && j >= 0) for (let k = i; ; k = (k + 1) % 7) { closed.add(ALL_DAYS[k]); if (k === j) break; }
  }
  const banTimes = [];
  for (const m of val.matchAll(/(?:체험|방문|예약)\s*불가\s*시간\s*(\d{1,2}:\d{2})\s*[~\-–]\s*(\d{1,2}:\d{2})/g)) banTimes.push(`${m[1]}~${m[2]}`);

  // --- 브레이크타임 ---
  let brkStr = '', brkRange = '';
  const brk = val.match(new RegExp(`(${TIMEEXP})\\s*[~\\-–]\\s*(${TIMEEXP})\\s*브레이크`)) || val.match(new RegExp(`브레이크\\s*타?임?\\s*(${TIMEEXP})\\s*[~\\-–]\\s*(${TIMEEXP})`));
  if (brk) { const b = extractRanges(brk[0]); if (b.length) { brkRange = b[0]; brkStr = ` (브레이크 ${b[0]})`; } }
  const drop = (r) => banTimes.includes(r) || r === brkRange; // 제외시간·브레이크는 영업범위에서 뺌

  // 숙박
  if (/체크\s*인|체크\s*아웃|입실|퇴실/.test(val)) {
    const ci = val.match(new RegExp(`체크\\s*인\\s*(${TIMEEXP})`)); const co = val.match(new RegExp(`체크\\s*아웃\\s*(${TIMEEXP})`));
    const p = [];
    if (ci) p.push(`체크인 ${parseOneTime(ci[1])}`);
    if (co) p.push(`체크아웃 ${parseOneTime(co[1])}`);
    const posDays = expandDayLabel((val.match(new RegExp(`(평일|주말|매일|[월화수목금토일]\\s*[~\\-–]\\s*[월화수목금토일])`)) || [''])[0] || '');
    const days = ALL_DAYS.filter((d) => (posDays.size ? posDays.has(d) : true) && !closed.has(d));
    return { days: (posDays.size ? days : []).join(','), hours: p.join(' / '), excludeHoliday };
  }

  // --- 라벨 그룹 분할 ---
  // 라벨: 평일/주말/매일 or 요일범위/리스트/런(월화수금) — 뒤에 시간(숫자/오전/오후/정오/새벽)이 오는 것
  const dayTok = `(?:[${DAYCH}](?:요일)?\\s*[~\\-–]\\s*[${DAYCH}](?:요일)?|[${DAYCH}]{2,}|[${DAYCH}](?:요일)?)`;
  const labelRe = new RegExp(`(평일|주말|매일|연중무휴|${dayTok}(?:\\s*[,·]\\s*${dayTok})*)(?=\\s*(?:오전|오후|저녁|새벽|정오|\\d))`, 'g');

  const posDays = new Set();
  const groups = [];
  const labels = [...val.matchAll(labelRe)];
  if (labels.length) {
    for (let i = 0; i < labels.length; i++) {
      const start = labels[i].index, lbl = labels[i][0];
      const end = i + 1 < labels.length ? labels[i + 1].index : val.length;
      const body = val.slice(start + lbl.length, end);
      const ranges = extractRanges(body).filter((r) => !drop(r));
      expandDayLabel(lbl).forEach((d) => posDays.add(d));
      if (ranges.length) groups.push({ lbl: tidyLabel(lbl), ranges: [...new Set(ranges)] });
    }
  }
  let hours = '';
  if (groups.length) {
    const single = groups.length === 1;
    hours = groups.map((g) => {
      const t = g.ranges.join(', ');
      return single ? t : `${g.lbl} ${t}`; // 그룹 1개면 라벨 생략(요일칩과 중복)
    }).join(' / ');
  } else {
    // 라벨 없음 — 범위만(노트 세그먼트 자연 배제: 범위 있는 것만)
    const ranges = extractRanges(val).filter((r) => !drop(r));
    const uniq = [...new Set(ranges)];
    hours = uniq.length <= 2 ? uniq.join(', ') : uniq[0];
  }
  if (hours) hours += brkStr;

  let base;
  if (posDays.size) base = posDays;
  else if (closed.size) base = new Set(ALL_DAYS);
  else base = new Set();
  const days = ALL_DAYS.filter((d) => base.has(d) && !closed.has(d));
  return { days: days.join(','), hours: hours.trim(), excludeHoliday };
}
// 매장 주소(신 구조): 상세 본문 "위치 {주소} 지도 보기". 푸터 회사주소(라벨 '주소 :')와 구분됨.
function rbAddress(txt) {
  const a = (txt.match(/위치\s+([가-힣0-9][^]*?)\s*지도\s*보기/) || [])[1] || '';
  return rbCleanAddr(a).replace(/[\s\-–.]+$/, '').trim();
}
function rbDeadline(txt) {
  // 신 구조: "모집 기간 12.15(화) ~ 1.3(일)" → 종료일(연도 추론). 구 구조 "~ YY년 MM월 DD일" 폴백.
  let m = txt.match(/모집\s*기간[\s\S]{0,40}?~\s*(\d{1,2})\.(\d{1,2})\b/);
  if (m) return rbYmd(Number(m[1]), Number(m[2]));
  m = txt.match(/모집\s*기간[\s\S]*?~\s*(\d{2})년\s*(\d{2})월\s*(\d{2})일/);
  return m ? `20${m[1]}-${m[2]}-${m[3]}` : '';
}
// 채널(신 구조): 제목 앞 "{채널} 방문 {카테고리} {N}차 [지역/시군구]매장명" 뱃지열에서.
function rbChannel(txt) {
  const m = txt.match(/(블로그|릴스|인스타그램|인스타|클립|유튜브|쇼츠|기자단)\s*방문\s*[가-힣]+\s*\d+\s*차\s*\[/);
  let ch = m ? m[1] : '';
  if (ch === '인스타') ch = '인스타그램';
  return ch;
}
async function rbScrapeDetail(id) {
  const html = await (await fetch(`${RB_BASE}/campaign/${id}`, { headers: { 'User-Agent': UA } })).text();
  const og = (s) => (html.match(new RegExp(`property=["']og:${s}["'][^>]*content=["']([^"']+)`, 'i')) || html.match(new RegExp(`content=["']([^"']+)["'][^>]*property=["']og:${s}["']`, 'i')) || [])[1] || '';
  // 방문형 판정: og:title "[지역/시군구]매장명" 접두 필수(배송형 제품은 접두 없음 → 스킵).
  const title = og('title').replace(/&amp;/g, '&').trim();
  const regionM = title.match(/^\[([^/\]]+)\/([^\]]+)\]\s*(.+)$/);
  const name = regionM ? regionM[3].trim() : '';
  const txt = html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  // 제공(내용): "캠페인 정보 제공 {내용} (링블포인트|위치|업체유의)"
  let content = (txt.match(/캠페인\s*정보\s*제공\s+([^]*?)\s*(?:링블포인트|위치\s|업체\s*유의|유의사항)/) || txt.match(/제공\s+([^]*?)\s*(?:링블포인트|위치\s|업체\s*유의|유의사항)/) || [])[1] || '';
  content = content.replace(/\s+/g, ' ').trim();
  // 방문 시간 → rbHoursDays 재사용(서울오빠 공용 파서). 라벨만 '방문가능시간'으로 합성해 넘김.
  const seg = (txt.match(/방문\s*시간\s*([^]*?)\s*(?:예약\s*선정|캠페인\s*정보|제공|업체\s*유의|유의사항|당첨|$)/) || [])[1] || '';
  const hd = rbHoursDays(seg ? `방문가능시간 ${seg}` : '');
  // 대표 썸네일: og:image(legacy-img/mallimg 또는 supabase webp 캠페인 사진). 로고 제외. 쿠키 없이 핫링크.
  let thumbnail = og('image');
  if (/logo|default|no-?image|common\//i.test(thumbnail)) thumbnail = '';
  return {
    name, content, address: rbAddress(txt), channel: rbChannel(txt),
    days: hd.days, hours: hd.hours, excludeHoliday: hd.excludeHoliday, deadline: rbDeadline(txt),
    thumbnail, visitType: regionM ? '방문형' : '배송형',
    placeUrl: (html.match(/https?:\/\/naver\.me\/[A-Za-z0-9]+/) || html.match(/m\.place\.naver\.com\/place\/\d+/) || [])[0] || '',
  };
}
// 목록(신 구조): 캠페인 링크 /campaign/{id}만 수집(채널·매장정보는 상세에서). id는 신규 9000xxx·레거시 혼재라 문자열 유지.
function rbParseList(html) {
  return [...new Set([...html.matchAll(/\/campaign\/(\d+)/g)].map((m) => m[1]))];
}
async function rbFetchList(page) {
  const res = await fetch(`${RB_BASE}/category/${RB_VISIT_CAT}?page=${page}`, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return rbParseList(await res.text());
}
async function runRingble({ db, limit = 300, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '링블';
  const today = new Date().toISOString().slice(0, 10);
  const dedupe = _dedupe || await loadDedupe(db);
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, timedOut = false;
  const seen = new Set();
  for (let page = 1; page <= 15; page++) {
    let ids = [];
    try { ids = await rbFetchList(page); } catch (e) { break; }
    if (!ids.length) break;
    const fresh = ids.filter((id) => !seen.has(id));
    if (fresh.length === 0) break; // 전 페이지 공통 추천블록만 반복 = 마지막 페이지
    for (const id of fresh) {
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      seen.add(id);
      if (processed >= limit) { timedOut = true; break; }
      processed++;
      try {
        const d = await rbScrapeDetail(id);
        if (!d.name || d.visitType !== '방문형' || !d.address) { excluded++; continue; } // 배송형(제품)·추천블록·주소없음 스킵
        const channel = d.channel || '블로그';
        const category = categoryByKeyword(d.content + ' ' + d.name, d.name) || '음식점';
        const cls = classify({ name: d.name, channel, address: d.address }, dedupe, today);
        if (cls.status === 'dup_active') { dupActive++; continue; }
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'',?,?,?,'pending')`,
          args: [platform, id, `${RB_BASE}/campaign/${id}`, d.name, d.address || '', category, channel, d.content, d.deadline || '', d.hours || '', d.days || '', d.excludeHoliday || 0, cls.status, cls.matchedPlaceId, d.thumbnail || ''],
        });
        if (ins.rowsAffected > 0) staged++;
      } catch (e) { failed++; }
    }
    if (timedOut) break;
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('링블', 0, 0, ?, ?, ?, ?)`,
    args: [processed, staged, excluded + dupActive, `방문형 처리 ${processed} (dup_active ${dupActive}, 실패 ${failed}${timedOut ? ', 중단' : ''})`],
  });
  return { platform, newCandidates: processed, processed, staged, excluded, dupActive, failed, timedOut };
}

// ===== 서울오빠(seoulouba.co.kr) — 그누보드 SSR, 방문형 cat=377 =====
// 목록 /campaign/?cat=377&page=N → 카드 링크 ?c=N. 상세에서 매장명(카카오 공유 title)·제공내역·
// 위치(실주소)·방문가능시간(요일/시간, 링블 파서 재활용)·크리에이터모집(마감)·네이버 플레이스·채널.
const SO_BASE = 'https://seoulouba.co.kr';
const SO_VISIT_CAT = 377;
// 매장명+채널: 카카오 공유 title "[블로그+클립][판교] 쉐누하누" → 앞 [채널][지역] 제거, 채널은 첫 대괄호
// 서울오빠 채널 표기("인스타릴스","블로그+클립" 등)를 무협맵 표준으로. 조합은 콤마.
function soChannelNorm(raw) {
  // "인스타릴스"(인스타 릴스 = 릴스 콘텐츠)는 릴스 하나로. 그래야 남은 '인스타'는 피드용만 잡힘.
  const s = (raw || '').replace(/[[\]]/g, '').replace(/인스타그?램?\s*릴스/g, '릴스');
  const out = [];
  if (/블로그/.test(s)) out.push('블로그');
  if (/클립/.test(s)) out.push('클립');
  if (/릴스/.test(s)) out.push('릴스');
  if (/인스타/.test(s)) out.push('인스타그램');
  if (/유튜브|쇼츠/.test(s)) out.push('유튜브');
  if (/구매평/.test(s)) out.push('구매평');
  if (/기자단/.test(s)) out.push('기자단');
  return [...new Set(out)].join(',');
}
function soName(html) {
  const m = html.match(/content:\s*\{\s*title:\s*"([^"]+)"/) || html.match(/title:\s*"(\[[^"]+)"/);
  if (!m) return { name: '', channel: '' };
  const raw = m[1].replace(/&amp;/g, '&').trim();
  // 채널은 채널키워드 든 대괄호만(지역 대괄호 [판교] 등과 구분). 없으면 빈값.
  const chBracket = (raw.match(/\[[^\]]*\]/g) || []).find((b) => /블로그|클립|인스타|릴스|유튜브|구매평|기자단/.test(b));
  const channel = soChannelNorm(chBracket);
  let name = raw.replace(/^(?:\s*\[[^\]]*\])+\s*/, '').trim(); // 앞 [채널][지역] 다 제거
  // 캠페인 회차 날짜가 매장명 끝에 붙는 경우 제거(숙박 다회차 등):
  // "멀왓스테이 (9월 4일 ~ 9월 5일)"·"…9월 11일 ~ 9월 12일"·"…(9월13일)"·"…(9월 8일 방문)" → 매장명만.
  // 트레일링만 제거하므로 "3월3일 영통점"(브랜드명, 날짜가 앞)은 보존.
  name = name.replace(/\s*\(?\s*\d{1,2}\s*월\s*\d{1,2}\s*일\s*(?:~\s*\d{1,2}\s*월\s*\d{1,2}\s*일\s*)?(?:방문\s*)?\)?\s*$/, '').trim();
  // 이름 끝 노트 괄호 제거: "경성빵공장 남한산성점 (테이크아웃 가능)" → 매장명만. (지점명 "(강남점)" 등은 노트어가 없어 보존)
  name = name.replace(/\s*\((?:[^)]*(?:테이크아웃|포장|예약|주차|가능|필수|불가)[^)]*)\)\s*$/, '').trim();
  return { name, channel };
}
function soAddress(html) {
  const m = html.match(/map_adress[\s\S]*?txt_short[^>]*>\s*([^<]+?)\s*</);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}
// 대표 썸네일: 상세의 campaign_detail 업로드 사진 중 이 캠페인 id(_c_ 또는 _c.)가 박힌 것.
//  사이드바의 campaign_list(다른 캠페인 썸네일)는 제외해야 하므로 반드시 campaign_detail 경로 + 캠페인 id 일치. thumb- 축소본 우선.
function soThumb(html, c) {
  const h = String(html || ''), id = String(c);
  const thumb = h.match(new RegExp('https?:\\/\\/[^"\'\\s()]*\\/data\\/campaign_detail\\/\\d+\\/thumb-[^"\'\\s()]*_' + id + '_[^"\'\\s()]*\\.(?:jpg|jpeg|png|webp)', 'i'));
  if (thumb) return thumb[0];
  const full = h.match(new RegExp('https?:\\/\\/[^"\'\\s()]*\\/data\\/campaign_detail\\/\\d+\\/[^"\'\\s()]*_' + id + '\\.(?:jpg|jpeg|png|webp)', 'i'));
  return full ? full[0] : '';
}
function soContent(txt, html) {
  // 협찬내용 = 크리에이터모집 위의 tit_v3 (예: "70,000원 상당의 자유이용권")
  let c = ((html && html.match(/tit_v3[^>]*>([\s\S]*?)<\/strong>/)) || [])[1] || '';
  c = c.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  if (!c) { // 폴백1: '제공내역' 자유텍스트
    const m = txt.match(/제공내역\s*([\s\S]*?)\s*(?:\*|상세\s*제공내역|방문가능시간|크리에이터\s*모집|위치|리뷰어|유의사항)/);
    c = m ? m[1].replace(/\/\/-->|<!--|-->/g, ' ').replace(/[/|]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
    const dm = c.match(/^(.{4,}?)\s+\1$/); if (dm) c = dm[1]; // "X X" 연속 중복 제거
  }
  if (c.replace(/[^가-힣0-9A-Za-z]/g, '').length < 2 && html) { // 폴백2: 카카오 공유 설명
    c = ((html.match(/content:\s*\{[\s\S]*?description:\s*"([^"]+)"/) || [])[1] || '').replace(/&amp;/g, '&').replace(/\\n/g, ' ').trim();
  }
  return c;
}
function soDeadline(txt) {
  const m = txt.match(/크리에이터\s*모집[\s\S]{0,20}?~\s*(\d{2})-(\d{2})-(\d{2})/);
  return m ? `20${m[1]}-${m[2]}-${m[3]}` : '';
}
async function soScrapeDetail(c) {
  const html = await (await fetch(`${SO_BASE}/campaign/?c=${c}`, { headers: { 'User-Agent': UA } })).text();
  const txt = html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const { name, channel: chBracket } = soName(html);
  // 서울오빠는 블로그가 기본 채널이라 제목에 채널 대괄호를 안 붙인다(인스타/릴스/클립/유튜브만 [채널] 표기).
  // → 대괄호 없으면 '블로그'로 간주(채널 서브카테고리 교차검증: 무-대괄호는 인스타/클립 목록에 0건).
  const channel = chBracket || '블로그';
  const hd = rbHoursDays(txt); // "방문가능시간 : 월~일 17:30~19:30" — 링블과 동일 형식
  let address = soAddress(html);
  if (name) address = address.replace(new RegExp('\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$'), '').trim(); // 주소 뒤 매장명 제거
  return { name, channel, content: soContent(txt, html), address, days: hd.days, hours: hd.hours, excludeHoliday: hd.excludeHoliday, deadline: soDeadline(txt), thumbnail: soThumb(html, c), placeUrl: (html.match(/https?:\/\/naver\.me\/[A-Za-z0-9]+/) || [])[0] || '' };
}
const soParseList = (html) => [...new Set([...html.matchAll(/campaign\/\?c=(\d+)/g)].map((m) => Number(m[1])))];
async function runSeouloba({ db, limit = 300, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '서울오빠';
  const today = new Date().toISOString().slice(0, 10);
  const dedupe = _dedupe || await loadDedupe(db);
  // 이미 스테이징된 c는 상세 fetch 없이 스킵(무커서 재실행 시 신규로 전진)
  const doneIds = await getDoneIds(db, '서울오빠', { num: true });
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, timedOut = false;
  const seen = new Set();
  for (let page = 1; page <= 40; page++) {
    let cids = [];
    try { cids = soParseList(await (await fetch(`${SO_BASE}/campaign/?cat=${SO_VISIT_CAT}&page=${page}`, { headers: { 'User-Agent': UA } })).text()); } catch (e) { break; }
    const fresh = cids.filter((c) => !seen.has(c));
    if (!fresh.length) break; // 페이지 반복/끝
    for (const c of fresh) {
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      seen.add(c);
      if (doneIds.has(c)) continue; // 기처리 — detail fetch 없이 스킵
      if (processed >= limit) { timedOut = true; break; }
      processed++;
      try {
        const d = await soScrapeDetail(c);
        if (!d.name || !d.address) { excluded++; continue; }
        const category = categoryByKeyword(d.content + ' ' + d.name, d.name) || '음식점';
        const cls = classify({ name: d.name, channel: d.channel, address: d.address }, dedupe, today);
        if (cls.status === 'dup_active') { dupActive++; continue; }
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'',?,?,?,'pending')`,
          args: [platform, c, `${SO_BASE}/campaign/?c=${c}`, d.name, d.address, category, d.channel, d.content, d.deadline || '', d.hours || '', d.days || '', d.excludeHoliday || 0, cls.status, cls.matchedPlaceId, d.thumbnail || ''],
        });
        if (ins.rowsAffected > 0) { staged++; doneIds.add(c); }
      } catch (e) { failed++; }
      await sleep(700);
    }
    if (timedOut || processed >= limit) break;
    await sleep(500);
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('서울오빠', 0, 0, ?, ?, ?, ?)`,
    args: [processed, staged, excluded + dupActive, `방문형 처리 ${processed} (dup_active ${dupActive}, 제외 ${excluded}, 실패 ${failed}${timedOut ? ', 중단' : ''})`],
  });
  return { platform, newCandidates: processed, processed, staged, excluded, dupActive, failed, timedOut };
}

// ===== 리뷰노트 (reviewnote.co.kr) =====
// 목록이 Next.js SSR(__NEXT_DATA__)이라 로그인 없이 캠페인 리스트를 뽑는다(상세는 Firebase 인증 필요).
// 방문형(sort=VISIT)·실제 시/도만. 도로명 주소는 상세에만 있어 매장명+지역으로 로컬검색해 road 주소를 해석·저장
// → 이후 오토파일럿이 그 도로명으로 NCP 정밀 지오코딩(타 플랫폼과 동일 정확도).
const RN_BASE = 'https://www.reviewnote.co.kr';
const RN_REAL_SIDO = new Set(['서울', '경기', '인천', '강원', '대전', '세종', '충남', '충북', '부산', '울산', '경남', '경북', '대구', '광주', '전남', '전북', '제주']);
const RN_CAT = { 맛집: '음식점', 식품: '음식점', 뷰티: '뷰티', 여행: '숙박/여가', 디지털: '기타', 반려동물: '반려동물', 기타: '기타' };
// 쇼츠/틱톡은 앱에 없어 제외(매핑 없음 → '' → 스킵). BLOG_CLIP은 블로그+클립.
const RN_CH = { BLOG: '블로그', BLOG_CLIP: '블로그,클립', BLOGCLIP: '블로그,클립', INSTAGRAM: '인스타그램', INSTA: '인스타그램', REELS: '릴스', CLIP: '클립', YOUTUBE: '유튜브' };
const rnMapCh = (c) => RN_CH[String(c || '').toUpperCase()] || '';
// 매장명 앞쪽 평수/층수 접두 + 뒤쪽 안내 괄호 제거(여러 플랫폼 공용). 다 지워지면 원본 유지(안전).
// HTML 엔티티 디코드(매장명에 '&amp;'·'&#39;' 등이 그대로 저장돼 이미지/화면에 노출되던 것 방지). &amp;는 맨 마지막(이중 디코드 방지).
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(+d); } catch (e) { return _; } })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return _; } })
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&(?:#0?39|apos);/g, "'").replace(/&amp;/g, '&');
}
function cleanStoreName(name) {
  let n = decodeEntities(name).trim();
  let prev;
  // 접두 토큰은 '뒤에 공백이 있을 때만' 제거(붙어있는 실제 이름 '3층집'·'지하수'·'1943점' 오인 방지)
  do {
    prev = n;
    n = n
      .replace(/^\s*[\[［][^\]］}]*[\]］}]\s*/, '')                        // "[서구] …" / "[클립] …" (지역/채널 대괄호 접두; 뒤에 실제 이름 남을 때만)
      .replace(/\s*[\[［][^\]］}]*[\]］}]\s*$/, '')                        // "… [예약제 1:1 …]" (서비스설명 대괄호 접미)
      .replace(/\s*[&+]\s*$/, '')                                          // 대괄호 제거 후 남는 연결자("[아쿠아벤처]&[글로우펏]" 다중 처리)
      .replace(/^\s*(?:[A-Za-z]|\d{1,4})\s*동(?=\s)\s*/, '')             // "E동 …" / "101동 …" (건물 동 접두; 동네 洞 오인 방지 위해 영문·숫자+동만)
      .replace(/^\s*(?:지상|지하)?\s*\d+\s*평(?:대|형)?(?=\s)\s*/, '')  // "지상 200평대 …"
      .replace(/^\s*지하\s*\d+\s*층(?=\s)\s*/, '')                       // "지하 1층 …"
      .replace(/^\s*[Bb]\s*\d+\s*(?:호|층)(?=\s)\s*/, '')                // "B01호 …" / "B1층 …"
      .replace(/^\s*\d+\s*층(?=\s)\s*/, '')                              // "1층 …"
      .replace(/^\s*\d+\s*호(?=\s)\s*/, '')                              // "101호 …"
      .replace(/^\s*지층(?=\s)\s*/, '')                                  // "지층 …"
      .trim();
  } while (n && n !== prev);
  n = n.replace(/\s*\((?:[^)]*(?:테이크아웃|포장|예약|주차|가능|필수|불가|새주소|주소\s*이전|이전|신규\s*오픈|리뉴얼|재오픈|폐점|임시)[^)]*)\)\s*$/, '').trim();
  n = n.replace(/[.．。…]+\s*$/, '').trim();  // 끝 마침표/말줄임표 제거(레뷰 등 '장수촌.'·'앤크.' 아티팩트). 쉼표(,)·가운뎃점은 의도적 브랜드명일 수 있어 보존
  return n || String(name || '').trim();
}
const rnCleanName = (t) => cleanStoreName(String(t || '').replace(/^\s*(?:\[[^\]]*\]\s*)+/, '').replace(/\s*[/·]\s*$/, '').trim());
function rnDeadline(iso) { if (!iso) return ''; const d = new Date(iso); if (isNaN(d)) return ''; return new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10); }
// 매장이 아닌 캠페인(이벤트·전문서비스·온라인/재택)은 지오코딩 대상이 아니라 제외(geoFail로 세지 않음)
const RN_NONSTORE = /소개팅|세미나|법무법인|변호사|노무사|세무사|보험|대출|투자|코인|주식|온라인클래스|재택|택배|무료나눔|설문|앱테크|구독서비스/;
// content(제공내역)에만 드러나는 비매장 이벤트(이름엔 상호만 나옴): 소개팅·로테이션 미팅·올나잇/클럽 파티 등.
//  아싸뷰/놀러와는 제공내역에 '로테이션 소개팅권'처럼 적혀 이름기반 RN_NONSTORE로는 못 걸러짐. 와인파티(실제 와인바)는 제외.
const NONSTORE_CONTENT = /소개팅|로테이션|올나잇|클럽\s*파티|벙개|번개\s*모임/;
// 매장명 검색 변형: 전체명 → '/'분리 → 괄호제거 → 마지막토큰(디자이너/스텝명 등) 제거 → 브랜드+지점 → 브랜드.
// 첫 히트에서 멈추므로 정확한 전체명이 먼저, 노이즈 있는 이름만 점진 완화(리뷰노트 이름은 지점·스텝명이 붙어 검색 0건 나던 것 보완).
function rnNameVariants(name) {
  const base = String(name || '').trim(); const V = [];
  const push = (s) => { s = String(s || '').trim(); if (s && s.length >= 2 && !V.includes(s)) V.push(s); };
  push(base);
  if (base.includes('/')) base.split('/').forEach(push);
  const noBr = base.replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  push(noBr);
  const toks = noBr.split(/\s+/);
  if (toks.length >= 3) push(toks.slice(0, -1).join(' '));
  if (toks.length >= 2) push(toks.slice(0, 2).join(' '));
  push(toks[0]);
  return V;
}
async function rnFetchPage(page, city) {
  // v2 공개 API가 실제 페이지네이션 + `city=`(시/도) 지역필터를 지원. (SSG `/campaigns` 페이지는 page/필터를
  //  무시하고 빌드시점 96건만 고정 반환 → 전체 접근 불가였음. v2는 무인증으로 지역별 전량 페이징.)
  const cityQ = city ? `&city=${encodeURIComponent(city)}` : '';
  const res = await fetch(`${RN_BASE}/api/v2/campaigns?page=${page}&size=20${cityQ}`, { headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${RN_BASE}/campaigns` } });
  if (!res.ok) return null;
  try { return await res.json(); } catch (e) { return null; } // {page, objects, has_more, total_pages, total_count}
}
// 네이버 지역검색 일일 쿼터(25,000/day) 소진 서킷브레이커.
//  429 '쿼터 소진'(errorCode 010 / "Query limit exceeded")을 감지하면 그날(KST)은 호출을 아예 건너뜀 →
//  쿠키 만료 등으로 전건 네이버 폴백이 돌 때 쿼터 바닥에서 헛호출(429 재시도)이 폭증하던 것 차단. 자정(KST) 넘기면 자동 해제.
let _naverQuotaDeadDay = '';
const _naverDayKST = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const naverQuotaDead = () => _naverQuotaDeadDay === _naverDayKST();
// 크롤러 지역검색 일일 예산(안전마진): 전체 쿼터 25,000 중 크롤러 몫을 상한으로 묶어
//  env RN_LOCAL_DAILY_BUDGET로 조정. 진짜 한도(25,000/day)는 아래 서킷브레이커(naverQuotaDead)가 막는다.
//  ⚠️ 2026-12-29: 사실상 상한 해제(기본 100,000 >> 실쿼터 25,000)로 12/27 이전 상태 복구.
//   경위: 12/27에 1만 상한(19b144c)을 넣었더니, 리뷰노트(쿠키없이 전건 네이버해석)가 재스캔 중복 재해석으로
//   하루 2시간 만에 1만을 다 태우고(오늘 '일일예산도달' 202회·01시 158건→02시 이후 0) 신규 등록이 죽어
//   유입·활성이 반토막(13k→6.7k)났다. 쿠키/리뷰노트 API/실쿼터 문제 아님 = 내가 넣은 인위적 상한이 원인.
//   12/27 전엔 상한 없이 잘 돌았으므로(13k) 그 '검증된 상태'로 되돌린다. 실제 상한은 서킷브레이커(실 25k 소진 시)만.
//  ⚠️ 1/25 네이버 한도 5,000 축소 전까지만 유효 — 그 전에 B(reviewnote_seen)로 중복낭비 줄이고 카카오 로컬검색 이전 필수.
const RN_LOCAL_DAILY_BUDGET = Number(process.env.RN_LOCAL_DAILY_BUDGET) || 100000;
let _rnLocalBudgetDay = '', _rnLocalBudgetUsed = 0, _rnBudgetWarned = false;
const naverLocalPaused = () => naverQuotaDead() || (_rnLocalBudgetDay === _naverDayKST() && _rnLocalBudgetUsed >= RN_LOCAL_DAILY_BUDGET);
async function rnNaverLocal(q) {
  // 429(순간 레이트리밋)·5xx는 일시장애 → 백오프 재시도. 단 '일일 쿼터 소진'(errorCode 010)은 재시도 무의미 → 브레이커 ON 후 그날 전면 중단.
  if (naverQuotaDead()) return []; // 쿼터 소진된 날은 호출 스킵(헛호출 방지)
  // 일일 예산 체크(KST 날짜 바뀌면 리셋). 상한 도달 시 그날은 더 안 부름(유저검색/스윕 몫 보호).
  const _bday = _naverDayKST();
  if (_rnLocalBudgetDay !== _bday) { _rnLocalBudgetDay = _bday; _rnLocalBudgetUsed = 0; _rnBudgetWarned = false; }
  if (_rnLocalBudgetUsed >= RN_LOCAL_DAILY_BUDGET) {
    if (!_rnBudgetWarned) { _rnBudgetWarned = true; console.warn(`[네이버 지역검색] 크롤러 일일 예산 ${RN_LOCAL_DAILY_BUDGET} 도달 → 오늘 지역검색 폴백 보류(유저검색/스윕 몫 보호, 자정 KST 리셋).`); }
    return [];
  }
  _rnLocalBudgetUsed++;
  const url = `https://openapi.naver.com/v1/search/local.json?query=${encodeURIComponent(q)}&display=5`;
  const headers = { 'X-Naver-Client-Id': process.env.NAVER_SEARCH_CLIENT_ID, 'X-Naver-Client-Secret': process.env.NAVER_SEARCH_CLIENT_SECRET };
  for (let attempt = 0; attempt <= 2; attempt++) {
    let res;
    try { res = await fetch(url, { headers }); } catch (e) { if (attempt < 2) { await sleep(800 * (attempt + 1)); continue; } return []; }
    if (res.status === 429) {
      let body = ''; try { body = await res.text(); } catch (e) {}
      if (/query limit|quota|errorcode"?\s*:?\s*"?010/i.test(body)) { // 일일 쿼터 소진 → 그날 전면 중단
        if (_naverQuotaDeadDay !== _naverDayKST()) console.warn('[네이버 지역검색] ⚠️ 일일 쿼터(25,000) 소진 감지 → 오늘은 지역검색 호출 중단(자정 KST 리셋). ' + body.slice(0, 120));
        _naverQuotaDeadDay = _naverDayKST();
        return [];
      }
      if (attempt < 2) { await sleep(1200 * (attempt + 1)); continue; } // 순간 레이트리밋은 백오프 재시도
      return [];
    }
    if (res.status >= 500) { if (attempt < 2) { await sleep(1200 * (attempt + 1)); continue; } return []; }
    if (!res.ok) return [];
    try { return (await res.json()).items || []; } catch (e) { return []; }
  }
  return [];
}
// 카카오 로컬(키워드) 검색 — 네이버 25,000/day와 '완전 별개' 쿼터. 리뷰노트 주소해석 1순위(2026-12-29).
//  KAKAO_CLIENT_ID(= 카카오 앱 REST키, OAuth 로그인과 공용)로 dapi.kakao.com 호출. road_address_name + 좌표(x,y) 직접 제공.
//  429(일일 쿼터 소진)는 그날(KST) 전면 중단→네이버 폴백. 경위: 쿠키 만료(11/4)+카탈로그 폭증으로 네이버 25k를 리뷰노트가
//  독식·초과(12/27 'API 한도 초과')하며 수집이 느려짐 → 별개 쿼터인 카카오로 이전해 네이버 한도에서 해방(1/25 네이버 5k 축소 대비).
let _kakaoQuotaDeadDay = '';
const kakaoQuotaDead = () => _kakaoQuotaDeadDay === _naverDayKST();
async function kakaoLocal(q) {
  if (kakaoQuotaDead()) return [];
  const key = process.env.KAKAO_CLIENT_ID;
  if (!key) return [];
  const url = `https://dapi.kakao.com/v2/local/search/keyword.json?query=${encodeURIComponent(q)}&size=5`;
  for (let attempt = 0; attempt <= 2; attempt++) {
    let res;
    try { res = await fetch(url, { headers: { Authorization: `KakaoAK ${key}` } }); } catch (e) { if (attempt < 2) { await sleep(600 * (attempt + 1)); continue; } return []; }
    if (res.status === 429) { // 카카오 일일 쿼터 소진 → 그날 전면 중단(자정 KST 리셋), 네이버 폴백
      if (_kakaoQuotaDeadDay !== _naverDayKST()) console.warn('[카카오 지역검색] ⚠️ 일일 쿼터 소진 감지 → 오늘 카카오 호출 중단(네이버 폴백, 자정 KST 리셋).');
      _kakaoQuotaDeadDay = _naverDayKST();
      return [];
    }
    if (res.status >= 500) { if (attempt < 2) { await sleep(800 * (attempt + 1)); continue; } return []; }
    if (!res.ok) return [];
    try { return (await res.json()).documents || []; } catch (e) { return []; }
  }
  return [];
}
// 카카오로 매장명×지역 해석 → (구 일치, 없으면 시/도 일치)·한국좌표 결과의 도로명 반환(못 찾으면 null). 첫 히트 즉시 반환.
async function rnKakaoResolve(name, city, sigungu) {
  if (kakaoQuotaDead()) return null;
  for (const v of rnNameVariants(name)) {
    for (const q of [`${v} ${sigungu}`, `${v} ${city}`]) {
      let docs = []; try { docs = await kakaoLocal(q); } catch (e) {}
      for (const it of docs) {
        const a = (it.road_address_name || it.address_name || '').trim();
        const lat = Number(it.y), lng = Number(it.x);
        if (!(lat >= 33 && lat <= 39.6 && lng >= 124.5 && lng <= 132)) continue;
        if (sigungu) { if (!a.includes(sigungu)) continue; } // 구 일치(오지역 방지)
        else if (city && !a.includes(city)) continue;        // 구가 비면 시/도라도 일치
        if (a) return a;
      }
      await sleep(40);
    }
  }
  return null;
}
// 매장명 변형×지역으로 로컬검색 → 시군구 일치·한국좌표 결과의 도로명 반환(못 찾으면 null=스킵). 첫 히트 즉시 반환.
//  2026-12-29: 카카오(네이버와 별개 쿼터) 1순위 → 실패 시에만 네이버 폴백(쿠키 없이도 네이버 25k 한도에서 해방).
async function rnResolveAddress(name, city, sigungu) {
  const kakao = await rnKakaoResolve(name, city, sigungu);
  if (kakao) return kakao;
  if (naverLocalPaused()) return null; // (카카오 실패 후) 네이버 쿼터 소진/일일예산 도달 시 폴백 전체 생략(변형 루프·sleep 낭비 방지)
  for (const v of rnNameVariants(name)) {
    for (const q of [`${v} ${sigungu}`, `${v} ${city}`]) {
      let items = []; try { items = await rnNaverLocal(q); } catch (e) {}
      for (const it of items) {
        const a = (it.roadAddress || it.address || '').replace(/<[^>]+>/g, '').trim();
        const lat = Number(it.mapy) / 1e7, lng = Number(it.mapx) / 1e7;
        if (!(lat >= 33 && lat <= 39.6 && lng >= 124.5 && lng <= 132)) continue;
        if (sigungu && !a.includes(sigungu)) continue; // 시군구 일치 검증(오지역 방지)
        return a;
      }
      await sleep(90);
    }
  }
  return null;
}
// 리뷰노트 상세(인증) — possibleDays/possibleTime/address1/lat/lng 등. 세션 쿠키 필요
//   (.env.local REVIEWNOTE_COOKIE="reviewNoteSession=Fe26.2*..." — 네이버 간편로그인 세션, ~2주 만료 시 재복사. 미블과 동일 정책).
let _rnCookieCache;
function rnCookie() {
  if (_rnCookieCache !== undefined) return _rnCookieCache;
  const f = process.env.REVIEWNOTE_COOKIE_FILE; // 권장: 쿠키 파일 경로(쉘 glob로 * 뭉개짐 방지)
  if (f) { try { _rnCookieCache = require('fs').readFileSync(f.replace(/^~/, process.env.HOME || ''), 'utf8').trim(); } catch (e) { _rnCookieCache = ''; } }
  else _rnCookieCache = (process.env.REVIEWNOTE_COOKIE || '').trim();
  return _rnCookieCache;
}
async function rnFetchDetail(id) {
  const ck = rnCookie();
  if (!ck) return null; // 쿠키 없으면 상세 생략(요일/시간 빈 값 + 주소는 네이버검색 폴백)
  try {
    const res = await fetch(`${RN_BASE}/api/campaign?id=${id}`, { headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${RN_BASE}/campaigns/${id}`, Cookie: ck } });
    if (res.status === 401 || res.status === 403) return { _auth: false }; // 세션 만료 신호
    if (!res.ok) return null;
    return await res.json();
  } catch (e) { return null; }
}
// possibleDays → 요일 CSV. "월 / 화 / 수"(요일리스트) 또는 "11월 14일 토요일"(특정일=끝의 X요일만). impossibleDays는 제외.
function rnDays(possibleDays, impossibleDays) {
  const p = String(possibleDays || '').trim();
  if (!p) return '';
  let picked;
  if (/\d+\s*월\s*\d+\s*일/.test(p)) {            // 특정 날짜: "N월 N일 X요일" → X만(날짜의 월/일 글자 오추출 방지)
    const m = p.match(/([월화수목금토일])\s*요일/);
    picked = m ? [m[1]] : [];
  } else {                                        // 요일 리스트
    picked = [...new Set((p.match(/[월화수목금토일]/g) || []))];
  }
  const closed = new Set((String(impossibleDays || '').match(/[월화수목금토일]/g) || []));
  return ALL_DAYS.filter((d) => picked.includes(d) && !closed.has(d)).join(',');
}
// possibleTime → "HH:MM" 또는 "HH:MM~HH:MM". 한글시간은 parseOneTime(오전/오후 컨텍스트)로 정규화.
function rnHours(possibleTime) {
  const t = String(possibleTime || '').trim();
  if (!t) return '';
  const parts = t.split(/\s*[~\-–]\s*/);
  if (parts.length >= 2) { const a = parseOneTime(parts[0]), b = parseOneTime(parts[1]); return a && b ? `${a}~${b}` : (a || b || ''); }
  return parseOneTime(t) || '';
}
async function runReviewnote({ db, limit = 300, deadlineTs = 0, region = '', dedupe: _dedupe = null }) {
  const platform = '리뷰노트';
  const today = new Date().toISOString().slice(0, 10);
  // 지역 순회 시 crawl-worker가 미리 1번 읽어 넘겨주면 재사용. 없으면 자체 로드.
  const dedupe = _dedupe || await loadDedupe(db);
  const doneIds = await getDoneIds(db, '리뷰노트', { num: true });
  // 쿠키 비었으면 상세주소(address1) 미수신 → 전건 네이버 폴백(일일 쿼터 급증). 눈에 띄게 경고.
  //  (authFail은 401/403=쿠키 '만료'만 잡고, 파일이 '빈값'이면 rnFetchDetail이 null 조기반환이라 못 잡음 → 여기서 보완.)
  if (!rnCookie()) console.warn(`[리뷰노트] 세션 쿠키 비어있음 → 주소는 카카오 지역검색(네이버와 별개 쿼터)으로 해석, 실패 시 네이버 폴백. (요일/시간 상세는 쿠키 필요 — ${process.env.REVIEWNOTE_COOKIE_FILE || 'REVIEWNOTE_COOKIE'})`);
  // 좌표해석 반복실패(geoFail) 무한재시도 차단: 5회+ 실패 & 최근 7일내면 doneIds에 합류(이번 패스 스킵).
  //  7일 지나면 다시 재시도(쿠키 복구/데이터 변경 가능성). 쿼터 소진(일시)로 인한 실패는 적립 안 함(아래).
  try {
    await db.execute("CREATE TABLE IF NOT EXISTS reviewnote_geofail (source_id INTEGER PRIMARY KEY, fails INTEGER DEFAULT 0, last_at TEXT)");
    (await db.execute("SELECT source_id FROM reviewnote_geofail WHERE fails >= 5 AND last_at > datetime('now','-7 days')")).rows.forEach((r) => doneIds.add(Number(r.source_id)));
  } catch (e) {}
  // 재스캔 재해석 낭비 차단(2026-12-29): dup_active 등 '이미 네이버로 해석해 처리한' source_id를 seen에 적립해
  //  다음 패스부터 주소해석(네이버 호출) '전에' 스킵. 쿠키 없이 카탈로그가 커지며(8월 1.8만→12월 19.5만) 매 사이클
  //  중복을 재해석·폐기하던 낭비(적재율 8월 75%→12월 30%, 네이버 지역검색 쿼터 폭식의 실제 원인)의 근본 수정.
  //  각 캠페인당 네이버 해석 1회. TTL 45일(상시 활성창) 후 재평가, 신규 캠페인(새 id)은 seen에 없어 그대로 처리.
  try {
    await db.execute("CREATE TABLE IF NOT EXISTS reviewnote_seen (source_id INTEGER PRIMARY KEY, last_at TEXT)");
    (await db.execute("SELECT source_id FROM reviewnote_seen WHERE last_at > datetime('now','-45 days')")).rows.forEach((r) => doneIds.add(Number(r.source_id)));
  } catch (e) {}
  // 지역별(v2 `city=` 필터) 순회. 시/도마다 별도 페이지 커서(scrape_state '리뷰노트:서울' 등)를 두고,
  // 패스마다 이어서 훑고 끝(has_more=false)에 도달하면 1페이지로 돌아가 신규 재순회. 지역별이라 각 목록이
  // 작고 안정적이라(랭킹 변동 영향↓) 디너의여왕처럼 체계적으로 완주. region 없으면 전국 통합(레거시).
  const stateKey = region ? `리뷰노트:${region}` : '리뷰노트';
  const stRes = await db.execute({ sql: 'SELECT last_max_id FROM scrape_state WHERE platform = ?', args: [stateKey] });
  const startPage = Math.max(1, Number(stRes.rows[0]?.last_max_id || 0) || 1);
  const MAX_PAGES = region ? 12 : 40; // 지역별은 17개 순회라 패스당 12페이지(≈190건)씩; 전국모드는 40
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, geoFail = 0, authFail = 0, timedOut = false;
  let page = startPage, pagesThis = 0, reachedEnd = false, stopped = false;
  for (; pagesThis < MAX_PAGES; pagesThis++, page++) {
    if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; stopped = true; break; }
    let data; try { data = await rnFetchPage(page, region); } catch (e) { stopped = true; break; }
    if (!data || !Array.isArray(data.objects) || !data.objects.length) { reachedEnd = true; break; }
    for (const o of data.objects) {
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; stopped = true; break; }
      const id = Number(o.id);
      if (doneIds.has(id)) continue;
      // 방문형 + 실제 시/도 + 지원 채널만
      const channel = rnMapCh(o.channel);
      const city = (o.city || '').trim(), sigungu = ((o.sido || {}).name || '').trim();
      if (o.sort !== 'VISIT' || !RN_REAL_SIDO.has(city) || !channel) { excluded++; continue; }
      const rnName = rnCleanName(o.title);
      if (!rnName || RN_NONSTORE.test(rnName)) { excluded++; continue; } // 빈 이름·비매장(이벤트/서비스) 사전제외
      processed++;
      try {
        const name = rnName;
        // 상세(인증): 실주소(address1)·요일(possibleDays)·시간(possibleTime) 확보.
        // 쿠키 있으면 address1 사용(네이버 추정검색 대체=정확·요청↓), 없거나 만료면 네이버검색 폴백 + 요일/시간 빈 값.
        const detail = await rnFetchDetail(id);
        await sleep(150);
        if (detail && detail._auth === false) authFail++;
        let address = ((detail && detail.address1) || '').replace(/<[^>]+>/g, '').trim();
        if (!address) address = await rnResolveAddress(name, city, sigungu);
        if (!address) {
          geoFail++;
          // 네이버가 '실제로' 못 찾은 것만 실패 적립(쿼터 소진·일일예산 도달=미검색은 적립 안 함 → 자정 후 재시도 가능). 5회+ 쌓이면 다음 패스부터 스킵.
          if (!naverLocalPaused()) { try { await db.execute({ sql: "INSERT INTO reviewnote_geofail (source_id, fails, last_at) VALUES (?, 1, datetime('now')) ON CONFLICT(source_id) DO UPDATE SET fails = fails + 1, last_at = datetime('now')", args: [id] }); } catch (e) {} }
          continue; // 도로명 못 찾으면 스킵(이벤트·팝업 등)
        }
        const days = detail ? rnDays(detail.possibleDays, detail.impossibleDays) : '';
        const hours = detail ? rnHours(detail.possibleTime) : '';
        const exHol = detail && /공휴일/.test(String(detail.impossibleDays || '')) ? 1 : 0;
        const category = categoryByKeyword(o.offer || '', name) || RN_CAT[(o.category || {}).title] || '기타';
        const cls = classify({ name, channel, address }, dedupe, today);
        if (cls.status === 'dup_active') { dupActive++; doneIds.add(id); try { await db.execute({ sql: "INSERT INTO reviewnote_seen (source_id, last_at) VALUES (?, datetime('now')) ON CONFLICT(source_id) DO UPDATE SET last_at = datetime('now')", args: [id] }); } catch (e) {} continue; } // 이미 활성=중복 → seen 적립+세션 doneIds 추가로 다음 패스 네이버 재해석 스킵
        // 대표 썸네일: 목록 o.imageKey(Firebase Storage 키) → 리뷰노트 Cloudflare 이미지 리사이저 URL(사이트가 쓰는 640px)
        const rnThumb = o.imageKey ? `https://img.reviewnote.cloud/cdn-cgi/image/width=640,quality=60,format=auto,fit=scale-down/https://firebasestorage.googleapis.com/v0/b/reviewnote-e92d9.appspot.com/o/${encodeURIComponent(o.imageKey)}?alt=media` : '';
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'',?,?,?,'pending')`,
          args: [platform, id, `${RN_BASE}/campaigns/${id}`, name, address, category, channel, o.offer || '', rnDeadline(o.applyEndAt), hours, days, exHol, cls.status, cls.matchedPlaceId, rnThumb],
        });
        if (ins.rowsAffected > 0) { staged++; doneIds.add(id); try { await db.execute({ sql: "DELETE FROM reviewnote_geofail WHERE source_id = ?", args: [id] }); } catch (e) {} } // 복구 시 실패기록 정리(+세션 doneIds 추가로 재fetch 방지)
      } catch (e) { failed++; }
    }
    if (stopped) break;
    if (data.has_more === false) { reachedEnd = true; break; }
  }
  // 다음 커서: 끝 도달이면 1로 wrap(신규 재순회), 중간이면 다음 페이지에서 이어감
  const nextPage = reachedEnd ? 1 : page;
  await db.execute({
    sql: `INSERT INTO scrape_state (platform, last_max_id, last_run_at) VALUES (?, ?, datetime('now','+9 hours'))
          ON CONFLICT(platform) DO UPDATE SET last_max_id = excluded.last_max_id, last_run_at = excluded.last_run_at`,
    args: [stateKey, nextPage],
  });
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('리뷰노트', ?, ?, ?, ?, ?, ?)`,
    args: [startPage, nextPage, processed, staged, excluded + dupActive, `${region || '전국'} page ${startPage}~${page}${reachedEnd ? '(끝→1)' : ''} 처리 ${processed} (적재 ${staged}, dup_active ${dupActive}, 좌표실패 ${geoFail}, 제외 ${excluded}, 실패 ${failed}${authFail ? `, ⚠️세션만료 ${authFail}(REVIEWNOTE_COOKIE 갱신 필요)` : ''}${!rnCookie() ? ', ⚠️쿠키없음(갱신필요)' : ''}${naverQuotaDead() ? ', ⚠️네이버쿼터소진(폴백중단)' : (naverLocalPaused() ? ', ⚠️일일예산도달(폴백보류)' : '')}${timedOut ? ', 시간중단' : ''})`],
  });
  return { platform, region, newCandidates: processed, processed, staged, excluded, dupActive, geoFail, failed, timedOut, fromPage: startPage, toPage: page, reachedEnd };
}

// ===== 오마이블로그 (ohmyblog.co.kr) — 공개 REST JSON API =====
// 목록 `GET /api/web/campaign/active?page=N&limit=M` → {data:{campaigns[], total, page, totalPages}}(무인증, total~400).
//   app_type: A=방문체험 / C=방문기자단(둘 다 방문형·대상), B=제품체험(배송→제외).
// 상세 `GET /api/web/campaign/detail?app_seq=` → com_address1(전체주소)·appDe_visitInstruction(방문시간/공휴일)·sns_platforms(채널).
// 공개 링크백(원문 상세)은 `productDetail.apsl?app_seq={app_seq}`. 좌표는 없어 오토파일럿이 주소로 NCP 지오코딩.
const OMB_BASE = 'https://ohmyblog.co.kr';
const OMB_SNS = { NAVER_BLOG_POST: '블로그', NAVER_BLOG: '블로그', NAVER_CLIP: '클립', INSTAGRAM: '인스타그램', INSTAGRAM_POST: '인스타그램', INSTAGRAM_REELS: '릴스', YOUTUBE: '유튜브' }; // 쇼츠·틱톡은 매핑 없음(제외)
const ombMapCh = (s) => [...new Set(String(s || '').split(',').map((x) => OMB_SNS[x.trim().toUpperCase()]).filter(Boolean))].join(',');
// 매장명 정제: "[용인]" 접두 제거 + 언더바→공백 + 괄호 정리.
// 괄호가 '…점'으로 끝나면 지점명 → 괄호만 벗겨 공백 연결("리핸즈헤어(익산영등점)"→"리핸즈헤어 익산영등점").
// 그 외 괄호("(키오)"·"(블로그+클립)"·"(릴스)"·"(야외프로필)" 등 채널/태그/설명) → 통째로 제거.
const ombName = (n) => String(n || '')
  .replace(/^\s*\[[^\]]*\]\s*/, '')
  .replace(/^[가-힣]{1,6}\)\s*/, '') // 잘못된 "양산)" 류(닫힘괄호만 있는) 지역접두 제거
  .replace(/_/g, ' ')
  .replace(/\s*\(([^)]*)\)/g, (m, g) => { const t = g.trim(); return /점$/.test(t) ? ' ' + t : ''; })
  .replace(/\s*\d+\s*개\s*지점/g, '') // "울산 4개지점" 다지점 표기 → 수량표기 제거("메디앤컬필라테스 울산")
  .replace(/[()]/g, '') // 남은 홀짝 안 맞는 스트레이 괄호 제거
  .replace(/\s+/g, ' ')
  .trim();
async function ombFetch(path) {
  const res = await fetch(`${OMB_BASE}${path}`, { headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${OMB_BASE}/` } });
  if (!res.ok) return null;
  try { return await res.json(); } catch (e) { return null; }
}
// 방문시간/요일 파서 — appDe_visitInstruction의 "[요일 시간]" 대괄호에서 추출(visitInfo 구조화필드는 비어있음).
// 예: "[평일 10:00~20:00] ❌주말·공휴일 불가", "[월-금 10:00~20:00] [토 10:00~18:00]", "[화,수,목,금 …]".
const OMB_ALLDAYS = ['월', '화', '수', '목', '금', '토', '일'], OMB_WD = ['월', '화', '수', '목', '금'];
const ombNormTime = (x) => String(x)
  .replace(/오후\s*(\d{1,2})\s*시\s*(\d{1,2})?\s*분?/g, (m, h, mm) => { let H = +h; if (H < 12) H += 12; return H + ':' + (mm ? String(mm).padStart(2, '0') : '00'); }) // 오후 5시→17:00
  .replace(/오전\s*(\d{1,2})\s*시\s*(\d{1,2})?\s*분?/g, (m, h, mm) => String(h).padStart(2, '0') + ':' + (mm ? String(mm).padStart(2, '0') : '00'))
  .replace(/(\d{1,2})\s*시\s*(\d{1,2})\s*분/g, (m, h, mm) => String(h).padStart(2, '0') + ':' + String(mm).padStart(2, '0'))
  .replace(/(\d{1,2})\s*시/g, (m, h) => String(h).padStart(2, '0') + ':00')
  .replace(/(오전|오후)\s*(?=\d{1,2}:\d{2})/g, ''); // "오후 17:00" 같은 24h 표기의 오전/오후 라벨 제거
function ombDaysFromLabel(label) {
  const s = new Set(); let L = String(label).replace(/요일/g, '');
  if (/매일/.test(L)) { OMB_ALLDAYS.forEach((d) => s.add(d)); return s; }
  if (/평일/.test(L)) OMB_WD.forEach((d) => s.add(d));
  if (/주말/.test(L)) { s.add('토'); s.add('일'); }
  L = L.replace(/평일|매일|주말/g, '');
  // 범위(월~금, 일~목 등)를 요일 순환(월→…→일→월) 기준으로 확장 + 범위 문자열은 제거해 아래 개별 스캔이
  // 양끝만 줍는 것 방지. 역순/주 경계 넘는 범위(예: 일~목=일·월·화·수·목, 금~월=금·토·일·월)도 처리.
  L = L.replace(/([월화수목금토일])\s*[~\-]\s*([월화수목금토일])/g, (m, a, b) => {
    const ai = OMB_ALLDAYS.indexOf(a);
    if (ai >= 0) for (let k = 0; k < 7; k++) { const idx = (ai + k) % 7; s.add(OMB_ALLDAYS[idx]); if (OMB_ALLDAYS[idx] === b) break; }
    return ' ';
  });
  (L.match(/[월화수목금토일]/g) || []).forEach((d) => s.add(d));
  return s;
}
function ombHoursDays(raw) {
  const t = ombNormTime(stripTags(String(raw || '')));
  const brackets = [...t.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1].trim());
  const timed = brackets.filter((b) => /\d{1,2}:\d{2}/.test(b));
  // 유효 시간대: 전체 텍스트에서 추출('[...]' 없이 "17:00 - 02:00"만 있는 케이스 커버). '-'와 '~' 구분자 모두, 00:00~00:00 제외.
  const ranges = (t.match(/\d{1,2}:\d{2}\s*[-~]\s*\d{1,2}:\d{2}/g) || []).map((r) => r.replace(/\s*[-~]\s*/, '~').replace(/\s+/g, '')).filter((r) => r !== '00:00~00:00');
  // 시간대 1개면 요일 라벨은 '요일' 필드와 중복 → 시간만. 여러 개면 라벨 유지(구분 필요). 없으면 비움.
  let hours;
  if (ranges.length === 0) hours = '';
  else if (ranges.length === 1) hours = ranges[0];
  else hours = timed.map((b) => b.replace(/요일/g, '').replace(/\s*[-~]\s*/g, '~').replace(/\s+/g, ' ').trim()).join(' / ') || ranges.join(' / ');
  const hasHours = ranges.length > 0;
  const set = new Set();
  timed.forEach((b) => { b.split(/\s*\/\s*/).forEach((seg) => ombDaysFromLabel(seg.split(/\d{1,2}:\d{2}/)[0]).forEach((d) => set.add(d))); });
  brackets.filter((b) => !/\d/.test(b) && !/휴무|불가/.test(b)).forEach((b) => ombDaysFromLabel(b).forEach((d) => set.add(d)));
  if (/주말[^.]{0,12}(불가|휴무|안됨|안돼)/.test(t)) { set.delete('토'); set.delete('일'); }
  if (/일요일[^.]{0,12}(휴무|불가)|매주\s*일요일/.test(t)) set.delete('일');
  if (/토(요일)?[^.]{0,12}(휴무|불가)/.test(t)) set.delete('토');
  const excludeHoliday = /공휴일[^.]{0,12}(불가|휴무|안됨)/.test(t) ? 1 : 0;
  let days = OMB_ALLDAYS.filter((d) => set.has(d)).join(',');
  if (!hasHours && !brackets.some((b) => /[월화수목금토일]/.test(b) && !/휴무|불가/.test(b))) days = '';
  return { hours, days, excludeHoliday };
}
async function runOhmyblog({ db, limit = 400, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '오마이블로그';
  const today = new Date().toISOString().slice(0, 10);
  const dedupe = _dedupe || await loadDedupe(db);
  const doneIds = await getDoneIds(db, '오마이블로그', { num: true });
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, geoFail = 0, timedOut = false;
  let page = 1, totalPages = 1;
  do {
    if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
    const lj = await ombFetch(`/api/web/campaign/active?page=${page}&limit=60`);
    const d = lj && lj.data;
    if (!d || !Array.isArray(d.campaigns) || !d.campaigns.length) break;
    totalPages = Number(d.totalPages) || 1;
    for (const c of d.campaigns) {
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      const id = Number(c.app_seq);
      if (doneIds.has(id)) continue;
      if (c.app_type !== 'A' && c.app_type !== 'C') { excluded++; continue; } // 제품체험(B) 등 배송형 제외
      const channel = ombMapCh(c.sns_platforms);
      if (!channel) { excluded++; continue; } // 쇼츠/틱톡 전용 등 지원 채널 없음
      const rawName = c.app_companyName || c.com_companyName || '';
      if (/\d+\s*개\s*지점/.test(rawName)) { excluded++; continue; } // 다지점(N개지점) 캠페인은 지점 1곳만 주소가 와 핀 1개 모델과 안 맞음 → 제외
      const name = ombName(rawName);
      if (!name) { excluded++; continue; }
      if (processed >= limit) { timedOut = true; break; }
      processed++;
      try {
        const dj = await ombFetch(`/api/web/campaign/detail?app_seq=${id}`);
        await sleep(150);
        const dd = dj && dj.data;
        const address = (dd && (dd.com_address1 || dd.appDe_address1)) || '';
        if (!address) { geoFail++; continue; } // 주소 없으면 지오코딩 불가 → 스킵
        const { hours, days, excludeHoliday } = ombHoursDays(dd && dd.appDe_visitInstruction);
        const content = c.supplyItem || (dd && dd.appDe_supplyItem) || '';
        const deadline = c.app_recruitEndDate || '';
        const auto = categoryByKeyword(content + ' ' + name, name);
        const category = auto || '음식점';
        const cls = classify({ name, channel, address }, dedupe, today);
        if (cls.status === 'dup_active') { dupActive++; continue; }
        const flags = [];
        if (!auto) flags.push('카테고리확인(기본값 음식점)');
        // 대표 썸네일: 목록 c.thumbnail(상대경로) → 오마이블로그 베이스
        const ombThumb = c.thumbnail ? `${OMB_BASE}${String(c.thumbnail).startsWith('/') ? '' : '/'}${c.thumbnail}` : '';
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
          args: [platform, id, `${OMB_BASE}/productDetail.apsl?app_seq=${id}`, name, address, category, channel, content, deadline, hours, days, excludeHoliday, flags.join(' '), cls.status, cls.matchedPlaceId, ombThumb],
        });
        if (ins.rowsAffected > 0) { staged++; doneIds.add(id); }
      } catch (e) { failed++; }
    }
    page++;
  } while (page <= totalPages && !timedOut && processed < limit);
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('오마이블로그', 0, 0, ?, ?, ?, ?)`,
    args: [processed, staged, excluded + dupActive, `active 처리 ${processed} (적재 ${staged}, dup_active ${dupActive}, 주소실패 ${geoFail}, 제외 ${excluded}, 실패 ${failed}${timedOut ? ', 중단' : ''})`],
  });
  return { platform, newCandidates: processed, processed, staged, excluded, dupActive, geoFail, failed, timedOut };
}

// ===== 구구다스 (99das.com) — 공개 목록 JSON(cmpnList.do, XHR 헤더 필요) + 상세 HTML(주소/방문시간 SSR) =====
// 방문형=cmpnDcd AMZ027.001. 상세에 지번주소(class="addr")·카카오맵 좌표·방문가능시간 SSR. 원고료형(주소 없음)은 스킵.
const GD_BASE = 'https://99das.com';  // 2026-11: 99das가 www→non-www 301 리다이렉트로 전환 → POST가 리다이렉트에서 깨져 빈 목록(0건 수집)이던 것 수정
async function gdFetchList(page, unit = 20) {
  const body = `cmpnDcd=AMZ027.001&cmpnKindDcd=&type=cmpnList&area=&cate=&sns=&orderby=new&pageSize=${unit}&pageNum=${page}&tagId=cmpnList`;
  const res = await fetch(`${GD_BASE}/amz/list/cmpnList.do`, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json', Referer: `${GD_BASE}/amz/cmpn/amzCmpnList.do?cmpnDcd=AMZ027.001` },
    body,
  });
  if (!res.ok) return null;
  try { return await res.json(); } catch (e) { return null; }
}
const GD_CH = { '블로그': '블로그', '인스타그램': '인스타그램', '인스타': '인스타그램', '클립': '클립', '릴스': '릴스', '유튜브': '유튜브' };
const gdName = (n) => String(n || '').replace(/^\s*\[[^\]]*\]\s*/, '').replace(/\s+/g, ' ').trim(); // "[경남 밀양] 위양448" → "위양448"
// 구구다스 방문가능시간 파서(전용) — "평일 및 주말 10:00~19:00 (18:30 라스트오더)" 류.
// rbHoursDays(서울오빠/링블용)는 구구다스 포맷에서 요일 오인·괄호/후속 숫자를 시간으로 오독(55:00 등)해서 전용으로.
const GD_DAYS = ['월', '화', '수', '목', '금', '토', '일'];
function gdHoursDays(raw) {
  let s = String(raw || '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').replace(/\([^)]*\)/g, ' ').trim(); // 괄호(라스트오더 등) 제거
  // 한글 시간 정규화: "오후 2시(30분/반)"→"14:00(:30)", "오전 9시"→"09:00", 오전/오후 없는 "N시"→"N:00"
  s = s.replace(/(오전|오후|저녁|밤|낮)?\s*(\d{1,2})\s*시\s*(반|(\d{1,2})\s*분)?/g, (m, ap, h, half, mm) => {
    let H = +h; const M = half === '반' ? 30 : (mm ? +mm : 0);
    if ((ap === '오후' || ap === '저녁' || ap === '밤') && H < 12) H += 12;
    if ((ap === '오전' || ap === '낮') && H === 12) H = 0;
    return String(H).padStart(2, '0') + ':' + String(M).padStart(2, '0');
  });
  // 세그먼트("/") 단위로 open/close 판정 — 구구다스는 "월~토 … / 일요일 불가" 처럼 '/'로 가용/제외를 나눔.
  const addDays = (txt, target) => {
    if (/매일|연중무휴|무휴|모든\s*요일/.test(txt)) GD_DAYS.forEach((d) => target.add(d));
    if (/평일/.test(txt)) ['월', '화', '수', '목', '금'].forEach((d) => target.add(d));
    if (/주말/.test(txt)) { target.add('토'); target.add('일'); }
    let L = txt.replace(/평일|매일|주말|연중무휴|무휴|공휴일/g, ' '); // 공휴일 제거('일' 오인 방지)
    const rng = L.match(/([월화수목금토일])\s*~\s*([월화수목금토일])/);
    if (rng) { const a = GD_DAYS.indexOf(rng[1]); for (let k = 0; k < 7; k++) { const idx = (a + k) % 7; target.add(GD_DAYS[idx]); if (GD_DAYS[idx] === rng[2]) break; } }
    L = L.replace(/([월화수목금토일])\s*~\s*([월화수목금토일])/g, ' ');
    // 개별 요일: 한글 단어 속 글자('전화'의 화, '수요' 등) 오인 방지 — 앞이 한글이 아닐 때만.
    for (const m of L.matchAll(/(?:^|[^가-힣])([월화수목금토일])(?:요일)?/g)) target.add(m[1]);
  };
  const openSet = new Set(), closeSet = new Set();
  let excludeHoliday = 0;
  const times = [];
  for (const seg of s.split(/\s*\/\s*/)) {
    const isClosed = /불가|휴무|제외|안됨|안돼/.test(seg); // '체험 불가'·'방문 불가'·'~휴무' 모두 커버
    if (/공휴일/.test(seg) && isClosed) excludeHoliday = 1;
    addDays(seg, isClosed ? closeSet : openSet);
    if (!isClosed) { // 가용 세그의 유효 시간만(HH 0~29, MM 0~59)
      for (const m of seg.matchAll(/(\d{1,2}):(\d{2})\s*~\s*(\d{1,2}):(\d{2})/g))
        if (+m[1] <= 29 && +m[2] < 60 && +m[3] <= 29 && +m[4] < 60) times.push(`${m[1].padStart(2, '0')}:${m[2]}~${m[3].padStart(2, '0')}:${m[4]}`);
    }
  }
  closeSet.forEach((d) => openSet.delete(d)); // 제외(불가/휴무) 요일 빼기
  const days = GD_DAYS.filter((d) => openSet.has(d)).join(',');
  const hours = [...new Set(times)].join(', ');
  return { days, hours, excludeHoliday };
}
function gdParseDetail(html) {
  const h = String(html || '');
  // 방문 매장 주소: 지도 위젯의 class="smallmap_addr"(매장 주소) 우선 — 광고주 사무실 'ft_info_txt > 주소:'와 구분.
  // (99das 마크업 변경 2026-09: 구 "매장주소 :" 라벨·class="addr" 사라짐 → smallmap_addr로 전환, 구 패턴은 하위호환 폴백)
  let am = h.match(/class="smallmap_addr"\s*>\s*([^<]+?)\s*</);
  if (!am) am = h.match(/매장\s*주소\s*[:：]\s*(?:&nbsp;|\s)*([^<]+)/);
  if (!am) am = h.match(/class="addr"\s*>\s*([^<]+?)\s*</);
  let address = am ? am[1].replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() : '';
  // "도로명 (동/리) 매장명" 꼬리(괄호 이후) 제거 → 지오코딩 정확도
  address = address.replace(/\s*\([^)]*\).*$/, '').trim();
  // 방문가능시간: 라벨 이후 ~400자를 태그제거(시간이 sub-node에 있어도 회수) 후, 다음 섹션 라벨 전까지만.
  // gdHoursDays가 유효시간(HH<=29)만 남기므로 후속 내용의 쓰레기 숫자(48:00 등)는 자동 배제.
  let vt = '';
  const idx = h.indexOf('방문가능시간');
  if (idx >= 0) {
    vt = h.slice(idx, idx + 400).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ')
      .replace(/^방문가능시간\s*[:：]?\s*/, '')
      .split(/매장\s*주소|예약\s*전화|전화\s*번호|예약전화번호|제한\s*인원|예약\s*안내|예약\s*문의|예약\s*필수|제공\s*내역|이용\s*안내|주의\s*사항|오시는\s*길|캠페인|리뷰\s*가이드|필수\s*키워드/)[0];
  }
  const hd = gdHoursDays(vt);
  return { address, hours: hd.hours, days: hd.days, excludeHoliday: hd.excludeHoliday };
}
async function runGooddas({ db, limit = 400, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '구구다스';
  const today = new Date().toISOString().slice(0, 10);
  const dedupe = _dedupe || await loadDedupe(db);
  const doneIds = await getDoneIds(db, '구구다스');
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, geoFail = 0, timedOut = false;
  let page = 1;
  while (page <= 200) {
    if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
    const lj = await gdFetchList(page, 20);
    const list = lj && Array.isArray(lj.list) ? lj.list : [];
    if (!list.length) break;
    for (const c of list) {
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      if (String(c.cmpnDcd) !== 'AMZ027.001') { excluded++; continue; } // 방문형만
      const id = String(c.cmpnId || '');
      if (!id || doneIds.has(id)) continue;
      const name = gdName(c.cmpnNm);
      if (!name) { excluded++; continue; }
      const channel = GD_CH[String(c.cmpnKindDcdNm || '').trim()] || '블로그';
      if (processed >= limit) { timedOut = true; break; }
      processed++;
      try {
        const dres = await fetch(`${GD_BASE}/amz/cmpn/amzCmpnDtl.do?cmpnId=${id}`, { headers: { 'User-Agent': UA, Referer: `${GD_BASE}/` } });
        await sleep(150);
        if (!dres.ok) { failed++; continue; }
        const { address, hours, days, excludeHoliday } = gdParseDetail(await dres.text());
        if (!address) { geoFail++; continue; } // 원고료형 등 매장 주소 없음 → 스킵(방문형만)
        const content = String(c.oferBrekdn || '').trim();
        const rn = String(c.recrtEnDy || '');
        const deadline = /^\d{8}$/.test(rn) ? `${rn.slice(0, 4)}-${rn.slice(4, 6)}-${rn.slice(6, 8)}` : '';
        const auto = categoryByKeyword(content + ' ' + name, name);
        const category = auto || '음식점';
        const cls = classify({ name, channel, address }, dedupe, today);
        if (cls.status === 'dup_active') { dupActive++; continue; }
        const flags = [];
        if (!auto) flags.push('카테고리확인(기본값 음식점)');
        if (!hours) flags.push('가능시간확인');
        // 대표 썸네일: 목록 c.mainImgPath(상대경로) → 구구다스 CloudFront 베이스
        const gdThumb = c.mainImgPath ? `https://d26jvdwwu11rjl.cloudfront.net/${String(c.mainImgPath).replace(/^\/+/, '')}` : '';
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
          args: [platform, id, `${GD_BASE}/amz/cmpn/amzCmpnDtl.do?cmpnId=${id}`, name, address, category, channel, content, deadline, hours, days, excludeHoliday, flags.join(' '), cls.status, cls.matchedPlaceId, gdThumb],
        });
        if (ins.rowsAffected > 0) { staged++; doneIds.add(id); }
      } catch (e) { failed++; }
    }
    page++;
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('구구다스', 0, 0, ?, ?, ?, ?)`,
    args: [processed, staged, excluded + dupActive, `방문형 처리 ${processed} (적재 ${staged}, dup_active ${dupActive}, 주소없음 ${geoFail}, 제외 ${excluded}, 실패 ${failed}${timedOut ? ', 중단' : ''})`],
  });
  return { platform, newCandidates: processed, processed, staged, excluded, dupActive, geoFail, failed, timedOut };
}

// ===== 라미라미(ramirami.kr) =====
// 로그인 필수(회원 전용). 창업자(ramirami_founder)가 "함께 넣어달라"고 초대 → 허락 기반 수집.
// 로그인: POST /lib/member/member_ajax_proc.php (mode=login&v1=ID&v2=PW) → PHPSESSID 세션.
// 목록: POST /lib/campaigns_ajax_proc.php (formmode=campaign_list&page&zone=all&depth1=카테고리) → JSON{html,total_count}.
// 상세: GET /campaigns_view.html?uid=N → h3.title(이름)·방문주소·신청기간(마감)·체험권정보(제공)·홍보채널·방문형/배송형 badge.
// 방문형만 수집(배송형은 방문주소 없어 지도에 못 올림). 좌표는 승인/오토파일럿 때 _geocode가 주소로 변환.
// 계정은 코드에 하드코딩 금지 → 환경변수 RAMIRAMI_ID / RAMIRAMI_PW.
const RR_BASE = 'https://ramirami.kr';
const RR_CH = { '블로그': '블로그', '인스타': '인스타그램', '인스타그램': '인스타그램', '클립': '클립', '릴스': '릴스', '유튜브': '유튜브', '틱톡': '틱톡' };
// 라미라미 depth1(카테고리) → 무협맵 카테고리 기본값(categoryByKeyword 미검출 시 폴백).
// 시스템 taxonomy: 음식점·카페·뷰티·헤어·숙박/여가·문화·사진관·의류·안경/잡화·운동·반려동물·자동차·꽃집·파티룸·운세·기타 (2026-10-16).
// 방문형(위치 있음)만 대상.
const RR_CATS = [
  { depth1: 2, cat: '숙박/여가' }, // 숙박
  { depth1: 3, cat: '음식점' },   // 맛집
  { depth1: 4, cat: '뷰티' },     // 뷰티
  { depth1: 1, cat: '숙박/여가' }, // 여행(레저)
  { depth1: 7, cat: '반려동물' }, // 반려동물
];

async function rrCookies(res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return list.map((c) => String(c).split(';')[0]).filter(Boolean);
}
// 로그인 → 세션 쿠키 문자열 반환(실패 시 null)
async function rrLogin() {
  const id = process.env.RAMIRAMI_ID, pw = process.env.RAMIRAMI_PW;
  if (!id || !pw) return null;
  let r = await fetch(`${RR_BASE}/`, { headers: { 'User-Agent': UA } });
  let jar = await rrCookies(r);
  const body = new URLSearchParams({ mode: 'login', v1: id, v2: pw, v4: '', backurl: '/' }).toString();
  r = await fetch(`${RR_BASE}/lib/member/member_ajax_proc.php`, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Cookie: jar.join('; ') },
    body,
  });
  const j = await r.json().catch(() => ({}));
  if (String(j.code) !== '1') return null;
  const more = await rrCookies(r);
  if (more.length) jar = more; // 로그인 후 세션 회전 대응
  return jar.join('; ');
}
// 카테고리(depth1) 목록 페이지 → { uids, total }
async function rrFetchList(cookie, depth1, page) {
  const body = new URLSearchParams({ formmode: 'campaign_list', page: String(page), zone: 'all', depth1: String(depth1) }).toString();
  const r = await fetch(`${RR_BASE}/lib/campaigns_ajax_proc.php`, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie },
    body,
  });
  if (!r.ok) return { uids: [], total: 0 };
  const j = await r.json().catch(() => ({}));
  const html = (j && j.html) || '';
  const uids = [...new Set((html.match(/uid=(\d+)/g) || []).map((s) => s.replace('uid=', '')))];
  return { uids, total: Number(j && j.total_count) || 0 };
}
// 상세 HTML 파싱
function rrParseDetail(html) {
  const dd = (label) => {
    const m = html.match(new RegExp('__label">\\s*' + label + '\\s*</dt>\\s*<dd[^>]*>([\\s\\S]*?)</dd>'));
    return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
  };
  const nameM = html.match(/<h3\s+class="title"[^>]*>\s*([^<]+)<\/h3>/);
  const name = nameM ? nameM[1].trim() : '';
  const visitType = /badge[^"]*">\s*방문형\s*</.test(html) ? '방문형' : (/badge[^"]*">\s*배송형\s*</.test(html) ? '배송형' : '');
  // "도로명 (동/리) 매장명" → 지오코딩 정확도 위해 괄호 이후(동/리·매장명) 제거하고 도로명만
  let address = dd('방문주소').replace(/\s*\([^)]*\).*$/, '').trim();
  const period = dd('신청기간'); // "2026.09.15 ~ 2026.09.25 (11일)"
  const dm = period.match(/~\s*(\d{4})\.(\d{2})\.(\d{2})/);
  const deadline = dm ? `${dm[1]}-${dm[2]}-${dm[3]}` : '';
  // 협찬 내용은 '체험권 설명'(.exp-desc__text)에 있음(예: "객실+조식 <최대 4인>"). '체험권 정보'(상품만 제공 등)는 유형 요약이라 폴백.
  // 주의: "<최대 4인>" 처럼 한글 꺾쇠는 실제 태그가 아니므로 ASCII로 시작하는 태그만 제거하고 보존.
  let content = '';
  const em = html.match(/<p[^>]*class="[^"]*exp-desc__text[^"]*"[^>]*>([\s\S]*?)<\/p>/);
  if (em) content = em[1].replace(/<br\s*\/?>/gi, ' ').replace(/<\/?[a-zA-Z][^>]*>/g, '').replace(/\s+/g, ' ').trim();
  if (!content) content = dd('체험권 정보');
  const chanRaw = dd('홍보채널');
  const channel = [...new Set(String(chanRaw).split(/[\s,/]+/).map((s) => RR_CH[s]).filter(Boolean))].join(',');
  // 대표 썸네일: 로그인 상세 본문 exp-swiper 첫 슬라이드 background-image(/upload/exp/{YYYYMM}/{uid}_1_*.png).
  //  og:image는 사이트 공통 로고(upload/siteset/og_image.jpg)뿐이라 미사용. 1/N 슬라이드 첫 장이 대표 이미지(쿠키 없이 핫링크 됨).
  let thumbnail = (html.match(/exp-swiper[\s\S]*?background-image:\s*url\(\s*['"]?([^'")]+?)['"]?\s*\)/i) || [])[1] || '';
  if (thumbnail && !/^https?:\/\//i.test(thumbnail)) thumbnail = RR_BASE + (thumbnail.startsWith('/') ? '' : '/') + thumbnail;
  if (/siteset|og_image|\/logo|dummy|@temp/i.test(thumbnail)) thumbnail = '';
  return { name, address, deadline, content, visitType, channel, thumbnail };
}

// 스테이징 대상이 아닌 항목(만료/배송형/이름없음)을 rejected로 한 번 기록 → 다음 패스에 doneIds가 걸러 재요청 방지.
// (pending 큐엔 안 뜸. 이게 없으면 만료 캠페인을 매 패스 재fetch해 limit을 소진, 다른 카테고리까지 못 감.)
async function rrMarkSeen(db, uid, url, name, reason) {
  try {
    await db.execute({
      sql: `INSERT OR IGNORE INTO scraped_items
        (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, status, auto_seen, auto_note)
        VALUES ('라미라미',?,?,?,'','','','','','','',0,?,'',NULL,'rejected',1,?)`,
      args: [uid, url, name || '', reason, reason],
    });
  } catch (e) {}
}

async function runRamirami({ db, limit = 300, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '라미라미';
  const today = new Date().toISOString().slice(0, 10);
  const cookie = await rrLogin();
  if (!cookie) {
    await db.execute({
      sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note) VALUES ('라미라미', 0, 0, 0, 0, 0, ?)`,
      args: ['로그인 실패(RAMIRAMI_ID/RAMIRAMI_PW 환경변수 확인)'],
    });
    return { platform, error: 'login_failed', staged: 0 };
  }
  const dedupe = _dedupe || await loadDedupe(db);
  const doneIds = await getDoneIds(db, '라미라미');
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, noAddr = 0, expired = 0, timedOut = false;
  for (const C of RR_CATS) {
    if (timedOut) break;
    let page = 1;
    while (page <= 60) {
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      const { uids } = await rrFetchList(cookie, C.depth1, page);
      if (!uids.length) break;
      for (const uid of uids) {
        if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
        if (doneIds.has(uid)) continue;
        if (processed >= limit) { timedOut = true; break; }
        processed++;
        doneIds.add(uid); // 카테고리 간 중복 uid 재처리 방지
        try {
          const url = `${RR_BASE}/campaigns_view.html?uid=${uid}`;
          const dres = await fetch(url, { headers: { 'User-Agent': UA, Cookie: cookie, Referer: `${RR_BASE}/campaigns.html` } });
          await sleep(150);
          if (!dres.ok) { failed++; continue; }
          const d = rrParseDetail(await dres.text());
          if (d.visitType === '배송형') { excluded++; await rrMarkSeen(db, uid, url, d.name, '배송형(주소없음)'); continue; }
          if (!d.name) { excluded++; await rrMarkSeen(db, uid, url, '', '이름없음'); continue; }
          if (!d.address) { noAddr++; continue; } // 방문주소 없으면 지도에 못 올림 → 스킵(파싱 실패 가능성 있어 재요청 허용)
          if (d.deadline && d.deadline < today) { expired++; await rrMarkSeen(db, uid, url, d.name, `마감지남(${d.deadline})`); continue; } // 종료 캠페인은 기록 후 스킵(재요청 방지)
          const auto = categoryByKeyword((d.content || '') + ' ' + d.name, d.name);
          const category = auto || C.cat;
          const channel = d.channel || '블로그';
          const cls = classify({ name: d.name, channel, address: d.address }, dedupe, today);
          if (cls.status === 'dup_active') { dupActive++; continue; }
          const flags = [];
          if (!auto) flags.push(`카테고리확인(기본값 ${C.cat})`);
          if (!d.channel) flags.push('채널확인');
          // 라미라미는 예약제라 고정 요일/시간이 없는 게 정상 → 경고 플래그로 넣지 않음(오토파일럿이 전건 검수보류하던 원인)
          const ins = await db.execute({
            sql: `INSERT OR IGNORE INTO scraped_items
              (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
            args: [platform, uid, url, d.name, d.address, category, channel, d.content || '', d.deadline || '', '', '', 0, flags.join(' '), cls.status, cls.matchedPlaceId, d.thumbnail || ''],
          });
          if (ins.rowsAffected > 0) staged++;
        } catch (e) { failed++; }
      }
      page++;
    }
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('라미라미', 0, 0, ?, ?, ?, ?)`,
    args: [processed, staged, excluded + dupActive + noAddr + expired, `방문형 처리 ${processed} (적재 ${staged}, dup_active ${dupActive}, 마감지남 ${expired}, 주소없음 ${noAddr}, 배송형/제외 ${excluded}, 실패 ${failed}${timedOut ? ', 중단' : ''})`],
  });
  return { platform, newCandidates: processed, processed, staged, excluded, dupActive, noAddr, expired, failed, timedOut };
}

// ===== 미블 (mrblog.net) — 네이버 간편로그인 계정, 쿠키 세션 재사용(MRBLOG_COOKIE) =====
// 로그인이 네이버 OAuth라 ID/PW POST가 안 돼, 브라우저에서 '로그인 유지'로 받은 세션 쿠키를
// MRBLOG_COOKIE(.env.local/Vercel)에 넣어 그대로 재사용한다(만료 시 재복사). 창업자 허락 기반 수집(라미라미와 동일 정책).
// 리스트: GET /xhr/campaigns?type=all&page=N → JSON {count, html}. count=24면 다음 페이지. X-CSRF-TOKEN 헤더 필수(meta).
// 상세: GET /campaigns/{id} → JS var keyword(매장명)·var address(도로명)·모집기간 종료일(마감)·체험상품(내용)·영업시간(rbHoursDays).
// 좌표 없음 → 승인/오토파일럿이 도로명 지오코딩 + naverCanonicalName으로 네이버 정식명/카테고리 정규화(공용 경로).
const MB_BASE = 'https://www.mrblog.net';

function mbDecodeJs(s) { try { return JSON.parse('"' + String(s).replace(/"/g, '\\"') + '"'); } catch (e) { return String(s); } }

// 쿠키 세션 확보 + csrf 토큰(세션바운드). 쿠키 만료(→/login) 시 null.
async function mbSession() {
  const cookie0 = process.env.MRBLOG_COOKIE;
  if (!cookie0) return null;
  const r = await fetch(`${MB_BASE}/campaigns`, { headers: { 'User-Agent': UA, Cookie: cookie0 }, redirect: 'manual' });
  if (r.status >= 300 && r.status < 400) return null; // → /login = 쿠키 만료/오류
  const html = await r.text();
  const csrf = (html.match(/<meta name="csrf-token" content="([^"]+)"/) || [])[1] || '';
  if (!csrf) return null;
  // 세션 회전(Set-Cookie) 병합 — remember 쿠키로 재인증 시 새 laravel_session이 와도 이어지게
  let cookie = cookie0;
  const set = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  if (set.length) {
    const jar = {};
    cookie0.split(/;\s*/).forEach((kv) => { const i = kv.indexOf('='); if (i > 0) jar[kv.slice(0, i)] = kv.slice(i + 1); });
    set.forEach((c) => { const kv = String(c).split(';')[0]; const i = kv.indexOf('='); if (i > 0) jar[kv.slice(0, i)] = kv.slice(i + 1); });
    cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  return { cookie, csrf };
}

// 리스트 item HTML → [{ id, channel }] (채널 뱃지: blog/insta/clip/reels, 복수 가능)
function mbListItems(html) {
  const out = [];
  const re = /<a href="[^"]*campaigns\/(\d+)"[^>]*class="campaign_item">([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const area = (m[2].match(/<span class="area">([\s\S]*?)<\/span>\s*<strong/) || [])[1] || m[2];
    const ch = [];
    if (/sns_icon\s+blog/.test(area)) ch.push('블로그');
    if (/sns_icon\s+insta/.test(area)) ch.push('인스타그램');
    if (/class="clip"/.test(area)) ch.push('클립');
    if (/class="reels"/.test(area)) ch.push('릴스');
    // 목록 대표 썸네일: 아이템 블록 첫 <img>(div.thumb). http→https 강제(앱이 https라 mixed-content 방지), no-image 폴백 제외.
    //  ⚠️ non-greedy([^>]*?) 필수 — greedy면 같은 img의 onError="this.src='...no-image.jpg'"를 잡아버림.
    let thumb = (m[2].match(/<img\b[^>]*?\ssrc=["']([^"']+)["']/i) || [])[1] || '';
    if (/no-image/i.test(thumb)) thumb = '';
    if (thumb) thumb = thumb.trim().replace(/^http:\/\//i, 'https://');
    out.push({ id: m[1], channel: [...new Set(ch)].join(','), thumb });
  }
  return out;
}

async function mbFetchList(sess, page) {
  const url = `${MB_BASE}/xhr/campaigns?type=all&page=${page}&category=&order_by=&is_premium=&category_seq=`;
  const r = await fetch(url, { headers: { 'User-Agent': UA, Cookie: sess.cookie, 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-TOKEN': sess.csrf, Referer: `${MB_BASE}/campaigns`, Accept: 'application/json' } });
  if (!r.ok) return { items: [], count: 0 };
  const j = await r.json().catch(() => ({}));
  const html = (j && j.html) || '';
  return { items: mbListItems(html), count: Number(j && j.count) || 0 };
}

// 상세 HTML → { name, address, deadline, content, hours, days, excludeHoliday }
function mbParseDetail(html) {
  const strip = (h) => String(h || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  // 매장명: JS var keyword(카카오 장소검색용 깨끗한 상호). 폴백: subject의 "[지역] 상호"에서 접두 제거.
  let name = mbDecodeJs((html.match(/var keyword = "([^"]*)"/) || [])[1] || '').trim();
  if (!name) name = cleanStoreName(strip((html.match(/<strong class="subject">([^<]+)<\/strong>/) || [])[1] || ''));
  // 주소: JS var address(전체) → 괄호(동/건물) 이후 제거 = 도로명만(지오코딩 정확). 없으면 배송형/무매장.
  const address = mbDecodeJs((html.match(/var address = "([^"]*)"/) || [])[1] || '').replace(/\s*\([^)]*\).*$/, '').trim();
  // 마감 = 모집 기간 종료일
  const dd = (label) => { const mm = html.match(new RegExp('<dt>\\s*' + label + '\\s*</dt>\\s*<dd[^>]*>([\\s\\S]*?)</dd>')); return mm ? mm[1] : ''; };
  const dm = strip(dd('모집 기간')).match(/~\s*(\d{4})\.(\d{2})\.(\d{2})/);
  const deadline = dm ? `${dm[1]}-${dm[2]}-${dm[3]}` : '';
  // 내용 = 체험 상품(제공내역). 안내문(**, ※) 앞까지.
  let content = strip(dd('체험 상품')).split(/\*\*|※/)[0].trim();
  if (!content) content = strip((html.match(/<h3 class="subject">\s*제공 내역\s*<\/h3>\s*<div class="data[^"]*">([\s\S]*?)<\/div>/) || [])[1] || '').split(/\*\*|※/)[0].trim();
  content = content.slice(0, 200);
  // 영업(방문가능)시간 → rbHoursDays로 요일/시간 분리. 자유텍스트라 라벨·안내문·괄호주석을 정리하고
  // 휴무 절은 따로 보존(컷에 날아가지 않게)해 요일 제외가 유지되게 함.
  let hours = '', days = '', excludeHoliday = 0;
  const hb = html.match(/<h3 class="subject">\s*영업 시간\s*<\/h3>\s*<div class="data">([\s\S]*?)<\/div>/);
  if (hb) {
    let t = strip(hb[1])
      .replace(/방문\s*가능\s*요일\s*&?\s*방문\s*가능\s*시간/g, ' ')
      .replace(/(체험가능시간|방문가능시간|영업시간|방문시간|이용시간)\s*[:：]?/g, ' ')
      .replace(/[（(][^)）]*[)）]/g, ' ') // 괄호 주석(라스트오더/브레이크 등) 제거
      .replace(/(\d{1,2}\s*:\s*\d{2})\s*-\s*(\d{1,2}\s*:\s*\d{2})/g, '$1~$2') // 범위 하이픈 → ~
      .replace(/\s+/g, ' ').trim();
    const holiday = (t.match(/(?:매주\s*)?[월화수목금토일]+\s*(?:,\s*[월화수목금토일]+\s*)*(?:요일)?\s*(?:정기)?\s*휴무/) || [])[0] || '';
    // 안내문/비시간 경계에서 컷(요일·시간·'/'범위는 보존; '-'는 범위라 경계 제외)
    let seg = t.split(/[*※•·]|브레이크|두\s*타임|타임만|시간\s*조율|시간\/?날짜|협의\s*후?|예약\s*필수|당일\s*예약|방문\s*\d|\d일\s*전|선정\s*후|콘텐츠|필수입니다|매장\s*운영/)[0].trim();
    if (holiday && !seg.includes('휴무')) seg += ' / ' + holiday; // 휴무 절 복원(요일 제외 유지)
    seg = seg.replace(/\s+/g, ' ').trim();
    if (seg) {
      const hd = rbHoursDays('방문가능시간: ' + seg);
      if (hd.days || hd.hours) { days = hd.days; hours = hd.hours || ''; excludeHoliday = hd.excludeHoliday || 0; }
      if (!/\d{1,2}\s*:\s*\d{2}/.test(hours)) hours = ''; // 시각 없으면 신뢰불가 → 빈값(요일은 유지)
      hours = hours.slice(0, 90);
    }
  }
  // 대표 썸네일: 상세 og:image(캠페인 사진). 공통 로고/기본이미지는 제외.
  // ⚠️ 미블은 쿠키 로그인 전용이라 비인증 live 검증 불가 — og:image 표준 가정(없으면 빈값 폴백).
  let thumbnail = (html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) || [])[1] || '';
  if (/og_image|default|\/logo|placeholder/i.test(thumbnail)) thumbnail = '';
  return { name, address, deadline, content, hours, days, excludeHoliday, thumbnail };
}

// 스테이징 대상 아님(만료/이름없음)을 rejected로 기록 → 다음 패스 doneIds가 재요청 차단(라미라미 rrMarkSeen와 동일).
async function mbMarkSeen(db, id, url, name, reason) {
  try {
    await db.execute({
      sql: `INSERT OR IGNORE INTO scraped_items
        (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, status, auto_seen, auto_note)
        VALUES ('미블',?,?,?,'','','','','','','',0,?,'',NULL,'rejected',1,?)`,
      args: [id, url, name || '', reason, reason],
    });
  } catch (e) {}
}

async function runMrblog({ db, limit = 400, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '미블';
  const today = new Date().toISOString().slice(0, 10);
  const sess = await mbSession();
  if (!sess) {
    await db.execute({
      sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note) VALUES ('미블', 0, 0, 0, 0, 0, ?)`,
      args: ['세션 실패(MRBLOG_COOKIE 미설정/만료 — 브라우저에서 쿠키 재복사 필요)'],
    });
    return { platform, error: 'session_failed', staged: 0 };
  }
  const dedupe = _dedupe || await loadDedupe(db);
  const doneIds = await getDoneIds(db, '미블');
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, noAddr = 0, expired = 0, timedOut = false;
  let page = 1;
  while (page <= 200) {
    if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
    const { items, count } = await mbFetchList(sess, page);
    if (!items.length) break;
    for (const it of items) {
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      if (doneIds.has(it.id)) continue;
      if (processed >= limit) { timedOut = true; break; }
      processed++;
      doneIds.add(it.id);
      try {
        const url = `${MB_BASE}/campaigns/${it.id}`;
        const dres = await fetch(url, { headers: { 'User-Agent': UA, Cookie: sess.cookie, Referer: `${MB_BASE}/campaigns` } });
        await sleep(150);
        if (!dres.ok) { failed++; continue; }
        const d = mbParseDetail(await dres.text());
        if (!d.name) { excluded++; await mbMarkSeen(db, it.id, url, '', '이름없음'); continue; }
        if (!d.address) { noAddr++; continue; } // 배송형/주소없음 → 지도에 못 올림(파싱실패 가능성 있어 재요청 허용)
        if (d.deadline && d.deadline < today) { expired++; await mbMarkSeen(db, it.id, url, d.name, `마감지남(${d.deadline})`); continue; }
        const channel = it.channel || '블로그';
        const auto = categoryByKeyword((d.content || '') + ' ' + d.name, d.name);
        const category = auto || '기타'; // 미블 목록은 업종 미제공 → 승인 시 naverCanonicalName이 네이버 카테고리로 교정
        const cls = classify({ name: d.name, channel, address: d.address }, dedupe, today);
        if (cls.status === 'dup_active') { dupActive++; continue; }
        const flags = [];
        if (!auto) flags.push('카테고리확인(기본값 기타)');
        if (!it.channel) flags.push('채널확인');
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
          args: [platform, it.id, url, d.name, d.address, category, channel, d.content || '', d.deadline || '', d.hours || '', d.days || '', d.excludeHoliday ? 1 : 0, flags.join(' '), cls.status, cls.matchedPlaceId, it.thumb || d.thumbnail || ''],
        });
        if (ins.rowsAffected > 0) staged++;
      } catch (e) { failed++; }
    }
    if (timedOut) break;      // limit 도달/시간예산 초과 → 다음 페이지 안 받음(불필요 XHR 방지)
    if (count < 24) break;    // 마지막 페이지(한 페이지 24건 미만)
    page++;
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('미블', 0, 0, ?, ?, ?, ?)`,
    args: [processed, staged, excluded + dupActive + noAddr + expired, `처리 ${processed} (적재 ${staged}, dup_active ${dupActive}, 마감지남 ${expired}, 주소없음 ${noAddr}, 제외 ${excluded}, 실패 ${failed}${timedOut ? ', 중단' : ''})`],
  });
  return { platform, newCandidates: processed, processed, staged, excluded, dupActive, noAddr, expired, failed, timedOut };
}

// ===== 아싸뷰 (assaview.co.kr) — PHP SSR 체험단 =====
// 공개 SSR(로그인/쿠키 불필요, UA 헤더만). 방문형 목록(GET /campaign_list.php?type=area&page=N, 페이지당 ~21건)에서
// cp_id 추출 → 상세(GET /campaign.php?cp_id=ID) 파싱. 방문형만(배송형=매장주소 없음 스킵). UNIQUE(platform,source_id)로 멱등.
// 필드: 매장명=브랜드 span(괄호 없는 상호)·주소/방문시간=상세 '매장 주소'/'방문 가능 시간' 라벨(div.text_, <br> 구분)·
//       마감=카운트다운 타이머 data-countdown1(YYYY/MM/DD)·제공=p.comment·채널=아이콘(details aside). 좌표 없음 →
//       승인/오토파일럿이 도로명 지오코딩 + naverCanonicalName으로 네이버 정식명/카테고리 정규화(공용 경로, 미블과 동일).
const AV_BASE = 'https://assaview.co.kr';
// 채널 아이콘 파일명 → 무협맵 채널. "인스타 릴스"는 reels_icon(릴스 전용)이라 릴스로(인스타 피드와 구분).
const AV_CH_ICON = [[/blog/i, '블로그'], [/reels/i, '릴스'], [/clip/i, '클립'], [/youtube|ytb/i, '유튜브'], [/insta/i, '인스타그램']];

function avStrip(h) {
  return String(h || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
}

// 상세 HTML → { name, address, deadline, content, channel, hours, days, excludeHoliday, visitType }
function avParseDetail(html) {
  const h = String(html || '');
  // 매장명: 괄호 없는 상호 span(brand_name). 폴백: h1에서 "[지역]" 접두 제거 후 cleanStoreName.
  let name = avStrip((h.match(/<span class="brand_name">([\s\S]*?)<\/span>/) || [])[1] || '');
  if (!name) name = cleanStoreName(avStrip((h.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '').replace(/^\s*\[[^\]]*\]\s*/, ''));
  // 방문형/배송형: store_name span("매장 방문형" 등)
  const typeTxt = avStrip((h.match(/class="musinsa store_name"[^>]*>([\s\S]*?)<\/span>/) || [])[1] || '');
  const visitType = /방문형/.test(typeTxt) ? '방문형' : (/배송형/.test(typeTxt) ? '배송형' : '');
  // 제공내역 = 캠페인 코멘트(p.comment, 예: "[20만원 상당] ○○ 및 무료 입장")
  const content = avStrip((h.match(/<p class="comment">([\s\S]*?)<\/p>/) || [])[1] || '').slice(0, 200);
  // 채널: details aside 내부 tag_area(아이콘 src 우선, 폴백 span 텍스트)
  const chBlock = (h.match(/class="details aside"[^>]*>[\s\S]*?class="tag_area"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '';
  const chSet = new Set();
  for (const m of chBlock.matchAll(/<img[^>]*src="([^"]*)"/g)) { const hit = AV_CH_ICON.find(([re]) => re.test(m[1])); if (hit) chSet.add(hit[1]); }
  if (!chSet.size) {
    const t = avStrip(chBlock);
    if (/블로그/.test(t)) chSet.add('블로그');
    if (/릴스/.test(t)) chSet.add('릴스');
    if (/클립/.test(t)) chSet.add('클립');
    if (/유튜브/.test(t)) chSet.add('유튜브');
    if (/인스타/.test(t) && !chSet.has('릴스')) chSet.add('인스타그램');
  }
  const channel = [...chSet].join(',');
  // 매장 정보 블록(div.text_): '매장 주소 :' / '방문 가능 시간 :' 라벨(라벨 사이는 <br>). 여러 text_ 중 라벨 있는 것만 채택.
  let address = '', hoursRaw = '';
  for (const bm of h.matchAll(/class="text_"[^>]*>([\s\S]*?)<\/div>/g)) {
    for (const ln of bm[1].split(/<br\s*\/?>/i).map((x) => avStrip(x)).filter(Boolean)) {
      const am = ln.match(/매장\s*주소\s*[:：]\s*(.+)$/); if (am && !address) address = am[1].trim();
      const vm = ln.match(/방문\s*가능\s*시간\s*[:：]\s*(.+)$/); if (vm && !hoursRaw) hoursRaw = vm[1].trim();
    }
  }
  // "도로명 (동/리) 매장명/층" 꼬리(괄호 이후) 제거 → 지오코딩 정확도(미블·구구다스와 동일)
  address = address.replace(/\s*\([^)]*\).*$/, '').trim();
  // 방문가능시간 → rbHoursDays로 요일/시간/공휴일 분리(공용 파서). 시각 없는 모호표현(밤/점심 등)은 hours 빈값(요일만 유지).
  let hours = '', days = '', excludeHoliday = 0;
  if (hoursRaw) {
    const hd = rbHoursDays('방문가능시간: ' + hoursRaw);
    days = hd.days || ''; hours = hd.hours || ''; excludeHoliday = hd.excludeHoliday || 0;
    if (!/\d{1,2}\s*:\s*\d{2}/.test(hours)) hours = ''; // 시각 없으면 신뢰불가 → 빈값(요일은 유지)
    hours = hours.slice(0, 90);
  }
  // 마감 = 카운트다운 타이머(data-countdown1="YYYY/MM/DD HH:MM:SS", 연도 포함). 폴백: "N일 남음 (YY. MM. DD)".
  let deadline = '';
  const cm = h.match(/data-countdown1="(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if (cm) deadline = `${cm[1]}-${cm[2].padStart(2, '0')}-${cm[3].padStart(2, '0')}`;
  if (!deadline) { const pm = avStrip(h).match(/남음\s*\(\s*(\d{2})\.\s*(\d{1,2})\.\s*(\d{1,2})\s*\)/); if (pm) deadline = `20${pm[1]}-${pm[2].padStart(2, '0')}-${pm[3].padStart(2, '0')}`; }
  // 대표 썸네일: 상세 og:image(캠페인 업로드 사진, /data/campaign/thumb/...). 매장 공통 로고가 아니라 캠페인별 이미지.
  const thumbnail = metaContent(h, 'og:image');
  return { name, address, deadline, content, channel, hours, days, excludeHoliday, visitType, thumbnail };
}

async function avFetchList(page) {
  const r = await fetch(`${AV_BASE}/campaign_list.php?type=area&page=${page}`, { headers: { 'User-Agent': UA, Referer: `${AV_BASE}/` } });
  if (!r.ok) return [];
  const html = await r.text();
  return [...new Set((html.match(/cp_id=(\d+)/g) || []).map((s) => s.replace('cp_id=', '')))];
}

// 스테이징 대상 아님(배송형/만료/이름없음)을 rejected로 기록 → 다음 패스 doneIds가 재요청 차단(미블 mbMarkSeen와 동일).
async function avMarkSeen(db, id, url, name, reason) {
  try {
    await db.execute({
      sql: `INSERT OR IGNORE INTO scraped_items
        (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, status, auto_seen, auto_note)
        VALUES ('아싸뷰',?,?,?,'','','','','','','',0,?,'',NULL,'rejected',1,?)`,
      args: [id, url, name || '', reason, reason],
    });
  } catch (e) {}
}

async function runAssaview({ db, limit = 400, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '아싸뷰';
  const today = new Date().toISOString().slice(0, 10);
  const dedupe = _dedupe || await loadDedupe(db);
  const doneIds = await getDoneIds(db, '아싸뷰');
  // 마감 연장 재확인(renew, 2026-12-09): 아싸뷰는 캠페인 마감일을 계속 연장하는데, cp_id가 doneIds라 한 번 등록 후 재조회를 안 해
  //  옛(지난) 마감일로 굳어 '만료'로 집계되던 문제(실측 273개 중 활성 18개뿐) → 현재 목록에 떠있는 '기등록·만료' 캠페인은
  //  상세를 다시 받아 마감이 미래로 연장됐으면 campaigns.deadline을 UPDATE. 만료분만 재조회라 비용 제한적.
  const expiredCamps = {};
  for (const r of (await db.execute(`SELECT id, link, deadline FROM campaigns WHERE platform='아싸뷰' AND deadline != '' AND deadline < '${today}'`)).rows) {
    const m = String(r.link || '').match(/cp_id=(\d+)/); if (m) expiredCamps[m[1]] = { campId: r.id, dl: r.deadline };
  }
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, noAddr = 0, expired = 0, renewed = 0, timedOut = false;
  // 전체목록 reconcile(2026-11-23): 예전 `if(!newOnPage) break`는 '기존분만 있는 페이지'에서 멈춰 깊은 페이지의 미수집분(실측 59%)을
  //  놓쳤음(featured/기존이 앞페이지에 섞임). → '이번 실행에 처음 보는 목록 id'(seen) 기준으로 순회하고, 반복(새 id 0)이면 종료.
  //  doneIds(이미 상세처리=미수집 여부)와 seen(순회 종료판정)을 분리.
  const seen = new Set();
  let page = 1;
  while (page <= 200) {
    if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
    const ids = await avFetchList(page);
    if (!ids.length) break;
    let newListItems = 0;
    for (const id of ids) {
      if (!seen.has(id)) { seen.add(id); newListItems++; }
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      if (doneIds.has(id)) {
        // 이미 수집한 cp_id: '만료인데 사이트에 아직 있음'이면 마감 연장됐는지 상세 재조회 → 연장시 campaigns.deadline 갱신
        const ec = expiredCamps[id];
        if (ec && renewed < 500) {
          try {
            const dres = await fetch(`${AV_BASE}/campaign.php?cp_id=${id}`, { headers: { 'User-Agent': UA, Referer: `${AV_BASE}/campaign_list.php?type=area` } });
            await sleep(150);
            if (dres.ok) {
              const d = avParseDetail(await dres.text());
              if (d.deadline && d.deadline > ec.dl && d.deadline >= today) {
                await db.execute({ sql: 'UPDATE campaigns SET deadline=? WHERE id=?', args: [d.deadline, ec.campId] });
                renewed++; delete expiredCamps[id];
              }
            }
          } catch (e) {}
        }
        continue;
      }
      if (processed >= limit) { timedOut = true; break; }
      processed++;
      doneIds.add(id);
      try {
        const url = `${AV_BASE}/campaign.php?cp_id=${id}`;
        const dres = await fetch(url, { headers: { 'User-Agent': UA, Referer: `${AV_BASE}/campaign_list.php?type=area` } });
        await sleep(150);
        if (!dres.ok) { failed++; continue; }
        const d = avParseDetail(await dres.text());
        if (d.visitType === '배송형') { excluded++; await avMarkSeen(db, id, url, d.name, '배송형(주소없음)'); continue; }
        if (!d.name) { excluded++; await avMarkSeen(db, id, url, '', '이름없음'); continue; }
        if (RN_NONSTORE.test(d.name) || NONSTORE_CONTENT.test(d.content || '')) { excluded++; await avMarkSeen(db, id, url, d.name, '비매장(소개팅/파티)'); continue; } // 이름 또는 제공내역이 소개팅/파티 이벤트면 제외
        if (!d.address) { noAddr++; continue; } // 매장주소 없음 → 지도에 못 올림(파싱실패 가능성 있어 재요청 허용)
        if (d.deadline && d.deadline < today) { expired++; await avMarkSeen(db, id, url, d.name, `마감지남(${d.deadline})`); continue; }
        const channel = d.channel || '블로그';
        const auto = categoryByKeyword((d.content || '') + ' ' + d.name, d.name);
        const category = auto || '기타'; // 아싸뷰 목록은 업종 미제공 → 승인 시 naverCanonicalName이 네이버 카테고리로 교정
        const cls = classify({ name: d.name, channel, address: d.address }, dedupe, today);
        if (cls.status === 'dup_active') { dupActive++; continue; }
        const flags = [];
        if (!auto) flags.push('카테고리확인(기본값 기타)');
        if (!d.channel) flags.push('채널확인');
        if (!d.hours) flags.push('가능시간확인');
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
          args: [platform, id, url, d.name, d.address, category, channel, d.content || '', d.deadline || '', d.hours || '', d.days || '', d.excludeHoliday ? 1 : 0, flags.join(' '), cls.status, cls.matchedPlaceId, d.thumbnail || ''],
        });
        if (ins.rowsAffected > 0) staged++;
      } catch (e) { failed++; }
    }
    if (timedOut) break;
    if (!newListItems) break; // 이 페이지가 전부 '이미 본 목록 id'(목록 반복) → 전체 열거 끝(reconcile)
    page++;
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('아싸뷰', 0, 0, ?, ?, ?, ?)`,
    args: [processed, staged, excluded + dupActive + noAddr + expired, `처리 ${processed} (적재 ${staged}, 마감연장갱신 ${renewed}, dup_active ${dupActive}, 마감지남 ${expired}, 주소없음 ${noAddr}, 제외 ${excluded}, 실패 ${failed}${timedOut ? ', 중단' : ''})`],
  });
  return { platform, newCandidates: processed, processed, staged, renewed, excluded, dupActive, noAddr, expired, failed, timedOut };
}

// ===== 놀러와 (cometoplay.kr) — PHP SSR 체험단(핫이슈컴퍼니) =====
// 공개 SSR(UA 헤더만, 로그인 불필요). 방문형=지역 목록(GET /item_list.php?category_id=001&page=N, 20건/페이지, 숫자 페이징)에서
// it_id 추출 → 상세(GET /item.php?it_id=ID) 파싱. category 001=방문형만(002=제품/배송·004=기자단은 목록서 안 옴). UNIQUE 멱등.
// 필드: 매장명=og:title 끝 "[상호]"(h1은 제네릭 '놀러와체험단'이라 못 씀)·주소=업체주소 li·마감='리뷰어 신청' 종료일(MM.DD, 연도보정)·
//       채널=itname 앞 채널 span·제공=캠페인 설명(제공내역 구조필드 없음). ⚠️방문가능시간 구조필드 없음(영업시간 li 주석/빈값) → hours/days 비움.
//       좌표는 상세에 kakao 지도(LatLng)로 있으나 scraped_items 좌표컬럼 없음 → 승인/오토파일럿이 도로명 지오코딩 +
//       naverCanonicalName으로 네이버 정식명/카테고리 정규화(아싸뷰·미블과 동일 공용 경로). 업체주소 없는 건(배송성/무매장)은 스킵.
const CP_BASE = 'https://www.cometoplay.kr';
// 채널: class명(blog/insta/clip/reels/youtube) 또는 한글 텍스트로 탐지.
const CP_CH = [[/blog|블로그/i, '블로그'], [/reels|릴스/i, '릴스'], [/clip|클립/i, '클립'], [/youtube|ytb|유튜브/i, '유튜브'], [/insta|인스타/i, '인스타그램']];

function cpStrip(h) {
  return String(h || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
}
// 'MM.DD' → 'YYYY-MM-DD' (KST 기준, 연말 롤오버: 계산일이 오늘보다 90일+ 과거면 내년으로 — 12월에 1월 마감 수집 대비).
function cpYearDate(mm, dd) {
  const now = new Date(Date.now() + 9 * 3600e3);
  let y = now.getUTCFullYear();
  const today = now.toISOString().slice(0, 10);
  const mk = (yy) => `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  if (mk(y) < today && (Date.parse(today) - Date.parse(mk(y))) > 90 * 86400e3) y += 1;
  return mk(y);
}
// 제공내역: 상단 .etc_list2의 tit_etc2=제공내역 → etc2 값. (campain_info 테이블의 제공내역 li는 주석처리라 비어있음 →
//   예전엔 못 찾아 og 홍보문구+해시태그로 때웠던 버그. 실제 제공내역은 여기 있음, 2026-11-22)
function cpProvide(h) {
  const m = h.match(/tit_etc2">제공내역<\/span>\s*<span class="etc2[^"]*"[^>]*>([\s\S]*?)<\/span>/);
  if (!m) return '';
  let t = cpStrip(m[1]).replace(/^[★※▶\s]*제공내역\s*[:：]\s*/, ''); // 중복 라벨 제거
  t = t.replace(/\[[★☆][^\]]{0,400}\]/g, ' ').replace(/\s{2,}/g, ' ').trim(); // 긴 [★설명] 블록 제거(핵심 제공만)
  if (t.length > 180) t = t.slice(0, 180).replace(/\s+\S*$/, '') + '…';
  return t;
}
// 참고사항 원문(방문 가능시간/요일/공휴일이 들어있는 칸).
function cpRefText(h) {
  const m = h.match(/<li class="tit">참고사항<\/li>\s*<li\s+class="info"[^>]*>([\s\S]*?)<\/li>/);
  return m ? cpStrip(m[1]) : '';
}
const CP_DAYS = ['월', '화', '수', '목', '금', '토', '일'];
function cpExpandDays(seq) {
  seq = String(seq || '').replace(/\s/g, '');
  if (seq.includes('~')) {
    const p = seq.split('~').map((x) => (x.match(/[월화수목금토일]/) || [])[0]);
    const ia = CP_DAYS.indexOf(p[0]), ib = CP_DAYS.indexOf(p[1]);
    if (ia >= 0 && ib >= 0) { const r = []; for (let i = ia; i <= ib; i++) r.push(CP_DAYS[i]); return r; }
  }
  return [...seq.matchAll(/[월화수목금토일]/g)].map((m) => m[0]);
}
// 참고사항 → { hours, days, excludeHoliday }. cpStrip은 개행을 공백으로 합쳐 한 줄이므로(개행 분리 불가),
//  리뷰미션(사진/글자수/키워드/동영상)은 항상 방문조건 '뒤'에 오므로 첫 미션 마커에서 잘라 앞부분만 방문조건으로 사용.
function cpVisitInfo(ref) {
  const raw = String(ref || '');
  const cut = raw.search(/(리뷰\s*작성|사진\s*\d+\s*장|글자수|키워드를|동영상\s*\d|포스팅\s*작성|영수증\s*리뷰)/);
  const head = (cut > 0 ? raw.slice(0, cut) : raw).replace(/[★▶※☆]/g, ' ').replace(/\s+/g, ' ').trim();
  // '[체험가능시간]' 라벨이 있으면 그 뒤~다음 라벨([) 전까지를 시간 소스로 우선(없으면 head 전체).
  const lab = head.match(/체험\s*가능\s*시간\]?\s*([\s\S]*?)(?:\[|$)/);
  const timeSrc = (lab && lab[1].trim()) ? lab[1] : head;
  const excludeHoliday = /(공휴일|연휴)[은는,\s]*(?:체험|예약)?\s*(불가|휴무|제외)/.test(head);
  // 요일 파싱 전 비요일 단어(공휴일·평일·연휴·매일·휴일)의 '일'이 일요일로 오인되지 않게 제거(주말은 별도 처리).
  const dayText = head.replace(/공휴일|평일|연휴|매일|휴일/g, ' ');
  let days = '';
  const pos = dayText.match(/((?:[월화수목금토일]\s*[,~]?\s*)+)요일?\s*(?:까지\s*)?체험\s*가능/);
  const range = dayText.match(/([월화수목금토일])\s*~\s*([월화수목금토일])/); // "월~금" 단독 범위
  const weekendX = /주말\s*[xX×]|주말\s*(?:제외|불가|휴무|휴일)/.test(dayText);
  const neg = [...dayText.matchAll(/((?:[월화수목금토일]\s*[,/]?\s*)+)(?:요일)?(?:은|는)?\s*(?:체험|예약)?\s*불가/g)];
  if (pos) days = cpExpandDays(pos[1]).join(',');
  else if (range) { const d = cpExpandDays(range[1] + '~' + range[2]); if (d.length && d.length < 7) days = d.join(','); }
  else if (weekendX) days = '월,화,수,목,금';
  else if (neg.length) {
    const bad = new Set(); neg.forEach((m) => cpExpandDays(m[1]).forEach((d) => bad.add(d)));
    const ok = CP_DAYS.filter((d) => !bad.has(d));
    if (ok.length && ok.length < 7) days = ok.join(',');
  }
  // 시간: am/pm·오전/오후 접미 처리(놀러와는 "12:00pm ~ 17:30pm"처럼 24h에 pm 붙이기도).
  const conv = (hh, ap) => { hh = +hh; if (/pm|오후/i.test(ap || '') && hh < 12) hh += 12; if (/am|오전/i.test(ap || '') && hh === 12) hh = 0; return String(hh).padStart(2, '0'); };
  let hours = '';
  const t = timeSrc.match(/(\d{1,2})\s*(?::|시)\s*(\d{2})?\s*분?\s*(am|pm|오전|오후)?\s*~\s*(\d{1,2})\s*(?::|시)\s*(\d{2})?\s*분?\s*(am|pm|오전|오후)?/i);
  if (t) hours = `${conv(t[1], t[3])}:${t[2] || '00'}~${conv(t[4], t[6])}:${t[5] || '00'}`;
  else { const af = timeSrc.match(/(\d{1,2})\s*(?::|시)\s*(\d{2})?\s*(am|pm|오전|오후)?\s*이후/i); if (af) hours = `${conv(af[1], af[3])}:${af[2] || '00'} 이후`; }
  const resv = /(\d\s*일\s*전|하루\s*전|당일[^가-힣]{0,3}불가|예약\s*필수|예약\s*시간\s*철저|예약\s*철저)/.test(head);
  if (hours && resv) hours += ' (예약필수)'; else if (!hours && resv) hours = '예약필수';
  return { hours, days, excludeHoliday };
}
// 상세 HTML → { name, address, deadline, channel, content, hours, days, excludeHoliday }
function cpParseDetail(html) {
  const h = String(html || '');
  // 매장명 시드: og:title의 마지막 "[상호]"(h1은 제네릭). 폴백: itname에서 지역 대괄호 span 제거 후 마지막 대괄호.
  const og = (h.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || '';
  let seed = (og.match(/\[([^\]]+)\]\s*$/) || [])[1] || '';
  if (!seed) {
    const itn = (h.match(/class="itname[^"]*">([\s\S]*?)<\/div>/) || [])[1] || '';
    const t = cpStrip(itn.replace(/<span[^>]*>\s*\[[^\]]*\]\s*<\/span>/, '')); // 지역 대괄호 span 제거
    const brs = [...t.matchAll(/\[([^\]]+)\]/g)]; seed = brs.length ? brs[brs.length - 1][1] : '';
  }
  const name = cleanStoreName(seed);
  // 주소: 업체주소 li(<li class="tit">업체주소</li><li  class="info"> 도로명 <div id="map">…). ⚠️info li는 공백 2개(<li  class).
  let address = '';
  const am = h.match(/업체주소<\/li>\s*<li\s+class="info">\s*([^<]+)/);
  if (am) address = cpStrip(am[1]).replace(/\s*\([^)]*\).*$/, '').trim();
  // 마감 = '리뷰어 신청'의 종료일(MM.DD). 리뷰등록/선정/베스트 등 다른 일정과 혼동 방지 위해 라벨 고정.
  let deadline = '';
  const dm = h.match(/리뷰어\s*신청\s*<\/em>\s*\d{1,2}\.\d{1,2}\s*~\s*(\d{1,2})\.(\d{1,2})/);
  if (dm) deadline = cpYearDate(+dm[1], +dm[2]);
  // 채널: itname 앞 블록의 채널 span(class/텍스트). 폴백 블로그.
  const ii = h.indexOf('class="itname');
  const win = ii >= 0 ? h.slice(Math.max(0, ii - 400), ii) : '';
  const chSet = new Set();
  for (const m of win.matchAll(/<span class="([^"]+)"[^>]*>([^<]*)<\/span>/g)) {
    const hit = CP_CH.find(([re]) => re.test(m[1]) || re.test(m[2])); if (hit) chSet.add(hit[1]);
  }
  const channel = [...chSet].join(',');
  // 협찬 내용 = 실제 제공내역(상단 .etc2) + 참고사항에서 방문시간/요일/공휴일 파싱.
  const content = cpProvide(h);
  const v = cpVisitInfo(cpRefText(h));
  // 대표 썸네일: 상세 og:image(캠페인 대표 사진, /data/main/...). 매장 공통이 아니라 캠페인별 이미지.
  const thumbnail = metaContent(h, 'og:image');
  return { name, address, deadline, channel, content, hours: v.hours, days: v.days, excludeHoliday: v.excludeHoliday, thumbnail };
}

async function cpFetchList(page) {
  const r = await fetch(`${CP_BASE}/item_list.php?category_id=001&page=${page}`, { headers: { 'User-Agent': UA, Referer: `${CP_BASE}/` } });
  if (!r.ok) return [];
  const html = await r.text();
  return [...new Set((html.match(/it_id=(\d{6,})/g) || []).map((s) => s.replace('it_id=', '')))];
}

// 스테이징 대상 아님(만료/이름없음)을 rejected로 기록 → 다음 패스 doneIds가 재요청 차단(아싸뷰 avMarkSeen와 동일).
async function cpMarkSeen(db, id, url, name, reason) {
  try {
    await db.execute({
      sql: `INSERT OR IGNORE INTO scraped_items
        (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, status, auto_seen, auto_note)
        VALUES ('놀러와',?,?,?,'','','','','','','',0,?,'',NULL,'rejected',1,?)`,
      args: [id, url, name || '', reason, reason],
    });
  } catch (e) {}
}

async function runCometoplay({ db, limit = 400, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '놀러와';
  const today = new Date().toISOString().slice(0, 10);
  const dedupe = _dedupe || await loadDedupe(db);
  const doneIds = await getDoneIds(db, '놀러와');
  let staged = 0, excluded = 0, dupActive = 0, failed = 0, processed = 0, noAddr = 0, expired = 0, timedOut = false;
  // 전체목록 reconcile(2026-11-23): 아싸뷰와 동일 — '이번 실행에 처음 보는 목록 id'(seen) 기준 순회, 반복되면 종료.
  //  예전 `if(!newOnPage) break`가 앞페이지의 기존분에서 멈춰 깊은 페이지 미수집분을 놓치던 것 수정.
  const seen = new Set();
  let page = 1;
  while (page <= 200) {
    if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
    const ids = await cpFetchList(page);
    if (!ids.length) break;
    let newListItems = 0;
    for (const id of ids) {
      if (!seen.has(id)) { seen.add(id); newListItems++; }
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      if (doneIds.has(id)) continue;
      if (processed >= limit) { timedOut = true; break; }
      processed++;
      doneIds.add(id);
      try {
        const url = `${CP_BASE}/item.php?it_id=${id}`;
        const dres = await fetch(url, { headers: { 'User-Agent': UA, Referer: `${CP_BASE}/item_list.php?category_id=001` } });
        await sleep(150);
        if (!dres.ok) { failed++; continue; }
        const d = cpParseDetail(await dres.text());
        if (!d.name) { excluded++; await cpMarkSeen(db, id, url, '', '이름없음'); continue; }
        if (RN_NONSTORE.test(d.name) || NONSTORE_CONTENT.test(d.content || '')) { excluded++; await cpMarkSeen(db, id, url, d.name, '비매장(소개팅/파티)'); continue; } // 이름 또는 제공내역이 소개팅/파티 이벤트면 제외
        if (!d.address) { noAddr++; continue; } // 업체주소 없음(배송성/무매장/비정형) → 지도에 못 올림(파싱실패 가능성 있어 재요청 허용)
        if (d.deadline && d.deadline < today) { expired++; await cpMarkSeen(db, id, url, d.name, `마감지남(${d.deadline})`); continue; }
        const channel = d.channel || '블로그';
        const auto = categoryByKeyword((d.content || '') + ' ' + d.name, d.name);
        const category = auto || '기타'; // 놀러와 목록은 업종 미제공 → 승인 시 naverCanonicalName이 네이버 카테고리로 교정
        const cls = classify({ name: d.name, channel, address: d.address }, dedupe, today);
        if (cls.status === 'dup_active') { dupActive++; continue; }
        const flags = [];
        if (!auto) flags.push('카테고리확인(기본값 기타)');
        if (!d.channel) flags.push('채널확인');
        if (!d.content) flags.push('제공내역확인'); // 제공내역 .etc2 미검출 시 검수
        if (!d.hours) flags.push('가능시간확인'); // 참고사항에서 시간 못 뽑은 경우만
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
          args: [platform, id, url, d.name, d.address, category, channel, d.content || '', d.deadline || '', d.hours || '', d.days || '', d.excludeHoliday ? 1 : 0, flags.join(' '), cls.status, cls.matchedPlaceId, d.thumbnail || ''],
        });
        if (ins.rowsAffected > 0) staged++;
      } catch (e) { failed++; }
    }
    if (timedOut) break;
    if (!newListItems) break; // 이 페이지가 전부 '이미 본 목록 id'(목록 반복) → 전체 열거 끝(reconcile)
    page++;
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('놀러와', 0, 0, ?, ?, ?, ?)`,
    args: [processed, staged, excluded + dupActive + noAddr + expired, `처리 ${processed} (적재 ${staged}, dup_active ${dupActive}, 마감지남 ${expired}, 주소없음 ${noAddr}, 제외 ${excluded}, 실패 ${failed}${timedOut ? ', 중단' : ''})`],
  });
  return { platform, newCandidates: processed, processed, staged, excluded, dupActive, noAddr, expired, failed, timedOut };
}

// ===== 레뷰 (revu.net → 백엔드 api.weble.net 공개 API) =====
// revu.net은 AngularJS SPA라 HTML엔 데이터가 없고, 백엔드 api.weble.net에서 JSON을 받는다.
// 두 가지 모드:
//   ① 인증(REVU_ID/REVU_PW 있으면): POST /tokens {username,password,remember}로 JWT 발급 →
//      GET /v1/campaigns?page=&limit= 로 전체 카탈로그(활성 ~3천건) 페이지 순회. 방문형은 아이템별 venue 유무로 선별.
//   ② 무인증 폴백(계정 없으면): 공개 큐레이션 4개(/v1/campaigns/{deadline|trending|premier|high-selection})만,
//      page/limit/필터 무시돼 각 ~10건 고정(중복 제거 ~40, 방문형 ~13).
// 품질 최상: venue.addressFirst(도로명)·lat/lng·media(채널)·campaignData.reward(제공)·requestEndedOn(신청마감) 제공.
//   (scraped_items에 좌표 컬럼 없어 좌표 미저장 → 오토파일럿이 도로명으로 지오코딩. 주소 깨끗해 해석률 높음.)
//   (약관/레이트리밋: 요청 간 200ms 딜레이, 크롤러가 하루 단위로 순회. 신청은 원 플랫폼으로 링크(복제 아님).)
const REVU_API = 'https://api.weble.net';
const REVU_LISTS = ['deadline', 'trending', 'premier', 'high-selection'];
const REVU_MEDIA = { instagram: '인스타그램', blog: '블로그', naverblog: '블로그', youtube: '유튜브', clip: '클립', reels: '릴스', shorts: '쇼츠', tiktok: '틱톡' };
const REVU_CAT = { food: '음식점', restaurant: '음식점', cafe: '카페', beauty: '뷰티', accommodation: '숙박/여가', travel: '숙박/여가', culture: '문화', digital: '기타', life: '기타', other: '기타' };
// 레뷰 목록 아이템의 `category` 배열(예: ["맛집","방문형"])에 담긴 실제 업종 태그 → 우리 카테고리.
// venue.category는 대부분 'other'라 쓸모없고, 이 태그가 신뢰 가능한 업종 신호(2026-09-20).
const REVU_TAG_CAT = {
  '맛집': '음식점', '카페': '카페', '디저트': '카페',
  '뷰티샵': '뷰티', '뷰티': '뷰티', '스킨케어': '뷰티', '메이크업': '뷰티', '바디': '뷰티', '헤어': '뷰티',
  '숙박': '숙박/여가', '여행': '숙박/여가',
  '문화': '문화',
  '잡화': '안경/잡화', '안경': '안경/잡화',
  '지역_기타': '기타', '지역-기타': '기타', '기타': '기타',
};

const REVU_HEADERS = { 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json', Origin: 'https://www.revu.net', Referer: 'https://www.revu.net/' };

async function revuFetchList(kind) {
  try {
    const r = await fetch(`${REVU_API}/v1/campaigns/${kind}?limit=50&page=1`, { headers: REVU_HEADERS });
    if (!r.ok) return [];
    const j = await r.json();
    return Array.isArray(j && j.items) ? j.items : [];
  } catch (e) { return []; }
}

// 로그인(REVU_ID/REVU_PW) → JWT 토큰. 계정 없거나 실패 시 null(무인증 폴백).
async function revuLogin() {
  const id = process.env.REVU_ID, pw = process.env.REVU_PW;
  if (!id || !pw) return null;
  try {
    const r = await fetch(`${REVU_API}/tokens`, { method: 'POST', headers: REVU_HEADERS, body: JSON.stringify({ username: id, password: pw, remember: true }) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.token ? j.token : null;
  } catch (e) { return null; }
}

// 인증 상태 전체 캠페인 목록(page/limit). {items, total}
async function revuFetchAuthed(token, page, limit = 50) {
  try {
    const r = await fetch(`${REVU_API}/v1/campaigns?limit=${limit}&page=${page}`, { headers: { ...REVU_HEADERS, Authorization: `Bearer ${token}` } });
    if (!r.ok) return { items: [], total: 0 };
    const j = await r.json();
    return { items: Array.isArray(j.items) ? j.items : [], total: Number(j.total) || 0 };
  } catch (e) { return { items: [], total: 0 }; }
}

// 인증 상세: GET /campaigns/{id} → campaignOptions.altVisitInfo(방문/영업시간 자유텍스트) 확보용
// 상세 제공내역(HTML) 정리: 태그/엔티티 제거, ★ 안내문(얼굴공개필수 등) 컷, 공백 정리.
// 목록 campaignData.reward는 "증명사진"처럼 축약값이라, 상세 reward(=blogRewardDetail)의 실제 제공내역을 씀.
function revuRewardClean(t) {
  let s = String(t || '')
    .replace(/<br\s*\/?>(?=)/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&[a-z#0-9]+;/gi, ' ');
  // 안내문 경계에서 컷(제공내역만 남김): ★☆※, [참고/유의/주의사항], 줄머리 불릿(* - ·), 공백감싼 * 불릿
  s = s.split(/[★☆※]|\[(?:참고|유의|주의)\s*사항\]|\n\s*[*\-·]\s|\s\*\s/)[0];
  s = s.replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return s.slice(0, 200);
}
async function revuFetchDetail(token, id) {
  try {
    const r = await fetch(`${REVU_API}/campaigns/${id}`, { headers: { ...REVU_HEADERS, Authorization: `Bearer ${token}` } });
    if (!r.ok) return { alt: '', shortForm: '', reward: '' };
    const j = await r.json();
    const d = j && (j.data || j);
    const co = d && (d.campaignOptions || (d.data && d.data.campaignOptions));
    // 상세 제공내역: 최상위 reward(=campaignBlogData.blogRewardDetail)에 전체 텍스트가 있음(목록 reward는 축약)
    const rawReward = (d && d.reward) || (d && d.campaignBlogData && d.campaignBlogData.blogRewardDetail) || '';
    // shortForm='reels_only'면 인스타그램이 아니라 릴스 캠페인(목록 media엔 안 드러나고 상세에만 있음)
    return { alt: (co && co.altVisitInfo) ? String(co.altVisitInfo) : '', shortForm: (co && co.shortForm) ? String(co.shortForm) : '', reward: revuRewardClean(rawReward) };
  } catch (e) { return { alt: '', shortForm: '', reward: '' }; }
}
// altVisitInfo(자유텍스트)에서 방문/영업시간만 추출. 포맷 다양: "영업시간: 평일 …", "월~토 11:00~21:00 / 일 휴무",
// "매일 10:30~20:30", "09:30~19:00 / 월,화 정기휴무", "[방문 가능 시간] …", "인플루언서 방문가능시간 - 평일 …"
function revuVisitHours(alt) {
  let t = String(alt || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/[\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const m = t.match(/(?:인플루언서\s*)?방문\s*가능\s*한?\s*시간\s*대?\s*[\]:：]?\s*(.+)/) || t.match(/영업\s*시간\s*대?\s*[\]:：]?\s*(.+)/);
  let seg = m ? m[1] : t;
  seg = seg.replace(/^[\s\-*ㄴ▶■●◆★☆※:：]+/, ''); // 앞머리 불릿/기호 제거
  // ★☆※ 별표 주석은 뒤에 공백이 없어도('★주말') 경계로 처리 — 별표 뒤 안내문이 시간에 새는 것 방지
  seg = seg.split(/[★☆※]/)[0].trim();
  // 첫 '안내문' 마커 전까지만(=시간 부분)
  seg = seg.split(/\s*(?:[-*ㄴ▶■●◆]\s|주의사항|선정\s*후|최소\s*방문|예약\s*필수|당일\s*예약|매장\s*방문|콘텐츠\s*기재|쿠폰\s*발송|유선\s*예약|체험권\s*내)/)[0].trim();
  // 필러 제거: '영업시간 내/內 방문'·'영업시간 내/內' 같은 군말과 시간 감싼 괄호 → 요일·시간이 붙어 파서가 인식하게
  seg = seg.replace(/영업\s*시간\s*(?:내|內)\s*방문/g, '').replace(/영업\s*시간\s*(?:내|內)/g, '').replace(/[()（）]/g, ' ').replace(/\s+/g, ' ').trim();
  // 유효 신호: 시계시간(00:00) 또는 정확한 요일 토큰(매일/평일/주말/공휴일/휴무/월~토/월,화/월요일 등). '일정'의 '일' 같은 오탐 방지.
  const valid = /\d{1,2}\s*:\s*\d{2}/.test(seg) || /(매일|평일|주말|공휴일|휴무|[월화수목금토일]\s*[~\-]|[월화수목금토일]\s*,|[월화수목금토일]요일)/.test(seg);
  if (!valid) return '';
  return seg.replace(/[\s/·,]+$/, '').slice(0, 90);
}

// 시간 텍스트에서 '공휴일 (방문/체험) 불가/휴무/제외' 절 제거 + 공휴일제외 플래그. (요일칩/시간에 공휴일 문구가 섞이는 것 방지)
function revuStripHoliday(h) {
  let t = String(h || ''), ex = 0;
  if (/(?:주말\s*[,·]?\s*)?공휴일[^가-힣0-9]{0,6}(?:전날[^가-힣]{0,4})?(?:방문|체험|이용|예약)?\s*(?:절대\s*)?(?:불가|휴무|제외|안됨|불가능)/.test(t)) ex = 1;
  t = t.split(/\s*[/,]\s*/).filter((seg) => !(/공휴일/.test(seg) && /(불가|휴무|제외|절대|안됨)/.test(seg))).join(' / ');
  t = t.replace(/※?\s*공휴일[^가-힣]{0,6}(?:불가|휴무|제외|절대[^/,]*|안됨)/g, '').replace(/\s*[/,]\s*$/, '').replace(/^\s*[/,]\s*/, '').replace(/\s{2,}/g, ' ').replace(/※\s*$/, '').trim();
  return { hours: t, ex };
}

// 레뷰 캠페인 1건 → 스테이징(공개/인증 공용). 배송형(주소없음)·만료·중복은 스킵.
// seenVC: 같은 실행 내 '매장명+채널' 중복 제거(레뷰는 같은 매장·채널 캠페인을 여러 건 올림 → 지도엔 1개만).
// token: 있으면(인증) 상세 fetch로 방문시간(hours)까지 채움. 없으면 hours 빈값.
async function revuStageItem(db, it, dedupe, today, seen, doneIds, seenVC, token, c) {
  const id = String((it && (it.id || it.hash)) || '');
  if (!id || seen.has(id)) return;
  seen.add(id);
  if (doneIds.has(id)) return;
  c.processed++;
  const v = it.venue || {};
  const name = String(v.name || '').trim();
  const address = String(v.addressFirst || '').trim();
  if (!name) { c.excluded++; return; }
  if (!address) { c.noAddr++; return; } // 주소 없음 = 배송형/무매장 → 지도에 못 올림, 스킵
  // 모집 마감 = 신청 마감일(requestEndedOn). endedOn은 포스팅 포함 전체 종료일이라 D-day 과대.
  const deadline = String(it.requestEndedOn || it.endedOn || '').slice(0, 10);
  if (deadline && deadline < today) { c.expired++; return; }
  const mediaRaw = String(it.media || '').toLowerCase();
  let channel = REVU_MEDIA[mediaRaw] || '블로그';
  // 같은 매장+채널이 이 실행에서 이미 나왔으면 중복(레뷰 다건 등록) → 스킵
  const vcKey = name.replace(/\s+/g, '') + '|' + channel;
  if (seenVC.has(vcKey)) { c.dupActive++; return; }
  seenVC.add(vcKey);
  let content = (it.campaignData && it.campaignData.reward) ? String(it.campaignData.reward).trim() : '';
  const auto = categoryByKeyword(content + ' ' + name, name);
  // 레뷰 업종은 it.category 배열의 업종 태그(맛집/뷰티샵/숙박/문화 등)가 신뢰 가능. venue.category는 대부분 'other'.
  //  우선순위: 내용 키워드(운동·카페 등 세부 구분) → 레뷰 업종태그 → venue.category → 기타.
  const revuTag = Array.isArray(it.category) ? it.category.map(x => REVU_TAG_CAT[String(x).trim()]).find(Boolean) : null;
  const category = auto || revuTag || REVU_CAT[String(v.category || '').toLowerCase()] || '기타';
  const url = `https://www.revu.net/campaign/${id}`;
  const cls = classify({ name, channel, address }, dedupe, today);
  if (cls.status === 'dup_active') { c.dupActive++; return; }
  const flags = [];
  if (!auto && !revuTag && !REVU_CAT[String(v.category || '').toLowerCase()]) flags.push('카테고리확인(기본값 기타)');
  if (!REVU_MEDIA[mediaRaw]) flags.push('채널확인');
  if (!content) flags.push('내용확인');
  // 인증이면 상세에서 방문/영업시간 확보(altVisitInfo) → 서울오빠/링블 파서(rbHoursDays)로 요일·시간 분리.
  let hours = '', days = '', excludeHoliday = 0, shortForm = '';
  if (token) {
    const detail = await revuFetchDetail(token, id);
    const alt = detail.alt || '';
    shortForm = detail.shortForm || '';
    if (detail.reward && detail.reward.length >= 2) content = detail.reward; // 목록 축약 reward → 상세 실제 제공내역으로 교체
    await sleep(180); // 상세 fetch 레이트리밋
    // 공휴일 불가는 altVisitInfo 원문에서 직접 판정(★공휴일 체험불가처럼 rbHoursDays가 ★에서 잘려 놓치는 것 방지)
    const altHol = /공휴일[\s\S]{0,15}?(?:불가|휴무|제외|안됨|불가능)/.test(String(alt || '')) ? 1 : 0;
    const raw = revuVisitHours(alt);
    if (raw) {
      const hd = rbHoursDays('방문가능시간: ' + raw); // 라벨 붙여 공용 파서 재활용
      if (hd.days || hd.hours) { days = hd.days; hours = hd.hours || raw; excludeHoliday = hd.excludeHoliday || 0; }
      else hours = raw; // 파싱 실패 시 원문이라도 시간칸에
      const sh = revuStripHoliday(hours); hours = sh.hours; if (sh.ex) excludeHoliday = 1; // 공휴일 불가문구 제거+플래그
    }
    if (altHol) excludeHoliday = 1;
  }
  // 인스타그램으로 잡혔지만 상세가 릴스 전용(reels_only)이면 릴스로 교정(레뷰는 목록 media에 릴스 구분 없음)
  if (channel === '인스타그램' && /reels/i.test(shortForm)) channel = '릴스';
  // 대표 썸네일: 목록 it.thumbnail(weble.net CDN 전체 URL)
  const thumbnail = String(it.thumbnail || '').trim();
  const ins = await db.execute({
    sql: `INSERT OR IGNORE INTO scraped_items
      (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
      VALUES ('레뷰',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
    args: [id, url, name, address, category, channel, content, deadline || '', hours, days, excludeHoliday, flags.join(' '), cls.status, cls.matchedPlaceId, thumbnail],
  });
  if (ins.rowsAffected > 0) { c.staged++; doneIds.add(id); }
}

async function runRevu({ db, limit = 4000, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '레뷰';
  const today = new Date().toISOString().slice(0, 10);
  const dedupe = _dedupe || await loadDedupe(db);
  const doneIds = await getDoneIds(db, '레뷰');
  const seen = new Set();       // 같은 실행 내 source_id 중복 방지
  const seenVC = new Set();     // 같은 실행 내 매장명+채널 중복 방지(레뷰 다건 등록 제거)
  const c = { staged: 0, excluded: 0, dupActive: 0, expired: 0, noAddr: 0, processed: 0 };
  let timedOut = false, total = 0;
  const token = await revuLogin();
  const mode = token ? 'authed' : 'public';
  if (token) {
    // 인증: 전체 카탈로그 page 순회(방문형만 아이템별로 걸러 적재)
    const PER = 50;
    for (let page = 1; page <= 200; page++) {
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      if (c.processed >= limit) break;
      const { items, total: tot } = await revuFetchAuthed(token, page, PER);
      if (tot) total = tot;
      if (!items.length) break;
      for (const it of items) await revuStageItem(db, it, dedupe, today, seen, doneIds, seenVC, token, c);
      await sleep(200); // 레이트리밋(얌전하게)
      if (total && page >= Math.ceil(total / PER)) break;
    }
  } else {
    // 무인증 폴백: 공개 큐레이션 4개(~40건)
    for (const kind of REVU_LISTS) {
      if (deadlineTs && Date.now() > deadlineTs) { timedOut = true; break; }
      const items = await revuFetchList(kind);
      await sleep(150);
      for (const it of items) await revuStageItem(db, it, dedupe, today, seen, doneIds, seenVC, null, c);
    }
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('레뷰', 0, 0, ?, ?, ?, ?)`,
    args: [c.processed, c.staged, c.excluded + c.dupActive + c.expired + c.noAddr, `${mode}${total ? '/' + total : ''} 처리 ${c.processed} (적재 ${c.staged}, dup_active ${c.dupActive}, 마감지남 ${c.expired}, 주소없음/배송형 ${c.noAddr}, 제외 ${c.excluded}${timedOut ? ', 중단' : ''})`],
  });
  return { platform, mode, newCandidates: c.processed, processed: c.processed, staged: c.staged, excluded: c.excluded, dupActive: c.dupActive, expired: c.expired, noAddr: c.noAddr, total, timedOut };
}

// ===== 포포몬 (popomon.com, Next.js) — 무인증 공개 API =====
// 목록: POST /api_p/campaign/fetch_getcampaignlist?recruitType=visiting&pageNum=N (방문형 12건/페이지, campCount~3.5천)
//   → C_title(지역+매장명)·C_provision(제공)·C_regi_end_date(마감)·CS_type(채널)·경쟁률·썸네일 (주소·좌표 없음)
// 상세: GET /api_p/campaignDetail/fetch_getCampaignData?contentIdx=ID → C_address(주소)·C_address_detail(매장명)·C_visit_time(방문시간)
//   좌표 없음 → 승인 시 주소로 지오코딩(리뷰노트/구구다스 패턴). 무인증 + 방문시간까지 보유.
const POP_API = 'https://popomon.com';
const POP_HEADERS = { 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json', Referer: 'https://popomon.com/next/campaign', Origin: 'https://popomon.com' };
const POP_MEDIA = { BLOG: '블로그', CLIP: '클립', INSTA: '인스타그램', INSTAGRAM: '인스타그램', REELS: '릴스', YOUTUBE: '유튜브', SHORTS: '쇼츠', TIKTOK: '틱톡' };
const POP_CAT = { ROOMS: '숙박/여가', HOTEL: '숙박/여가', TRAVEL: '숙박/여가', PENSION: '숙박/여가', FOOD: '음식점', RESTAURANT: '음식점', CAFE: '카페', BEAUTY: '뷰티', CULTURE: '문화' };

async function popFetchList(pageNum) {
  try {
    const r = await fetch(`${POP_API}/api_p/campaign/fetch_getcampaignlist?searchAlign=latest&bigRecruitType=Lvisiting&recruitType=visiting&interestsFilter=ALL&snsSubFilter=&pageNum=${pageNum}`, { method: 'POST', headers: POP_HEADERS, body: '{}' });
    if (!r.ok) return { items: [], campCount: 0 };
    const j = await r.json();
    return { items: (j.data && Array.isArray(j.data.contentsData)) ? j.data.contentsData : [], campCount: Number(j.data && j.data.campCount) || 0 };
  } catch (e) { return { items: [], campCount: 0 }; }
}
async function popFetchDetail(contentIdx) {
  try {
    const r = await fetch(`${POP_API}/api_p/campaignDetail/fetch_getCampaignData?contentIdx=${contentIdx}`, { headers: POP_HEADERS });
    if (!r.ok) return null;
    const j = await r.json();
    return (j.data && j.data.contentsData) ? j.data.contentsData : null;
  } catch (e) { return null; }
}
// 매장명: C_address_detail(상세주소=매장명) 우선. 단 주소가 섞여오면(시/도+번지) 마지막 숫자토큰 뒤(=매장명)만.
function popName(title, addrDetail) {
  let d = String(addrDetail || '').trim();
  const isFloor = t => /^(지하|지\d|B\d|\d+\s*층|\d+\s*호|\d+F)/i.test(t) || /^\d+$/.test(t);
  const looksAddr = /(특별자치도|특별시|광역시|[가-힣]{2,}시|[가-힣]{2,}군|[가-힣]{2,}구|[가-힣]{2,}[동리읍면])/.test(d) && /\d/.test(d);
  if (d && looksAddr) {
    // "강원 속초시 … 16-1 유진게찜" → 마지막 숫자 포함 토큰 뒤가 매장명
    const toks = d.split(/\s+/); let last = -1;
    toks.forEach((t, i) => { if (/\d/.test(t)) last = i; });
    const tail = toks.slice(last + 1).join(' ').trim();
    d = tail || '';
  }
  // C_address_detail이 '건물명+호수'(예: 금강벤처텔 405호)면 매장명이 아니라 위치라 C_title로 폴백.
  const isBuilding = /(벤처텔|오피스텔|지식산업센터|빌딩|타워|프라자|플라자|아파트|상가|오피스|백화점|아울렛|스퀘어|센터|지하상가)/.test(d) && /\d+\s*(호|층|F)/i.test(d);
  // 'E동 2층 체리피트니스'처럼 건물 동/층으로 시작하면 매장명이 아니라 위치 → C_title로 폴백(제목이 정식 상호).
  const startsLoc = /^\s*(?:[A-Za-z]|\d{1,4})\s*동(?=\s)/.test(d);
  // '동관 2층'·'롯데백화점 10층'·'…지하2층 B207호'처럼 층/호/지하로 '끝나면' 위치(상호 아님) → C_title 폴백.
  const endsLoc = /(?:지하\s*\d+|B\d+|\d+\s*층|\d+\s*호|\d+\s*F)\s*$/i.test(d);
  if (d && !isFloor(d) && !isBuilding && !startsLoc && !endsLoc && d.length <= 30) return cleanStoreName(d);
  // 폴백: C_title에서 [지역] 접두 + 날짜/방문 접미 제거
  return cleanStoreName(String(title || '').replace(/^\[[^\]]*\]\s*/, '').replace(/\s*\d{1,2}\/\d{1,2}\s*\([^)]*\).*$/, '').replace(/\s*(방문|예약)\s*$/, '').trim());
}

// 현재 활성(방문형) 목록 전수 수집. ⚠️ fetch_getcampaignlist의 pageNum은 '페이지'가 아니라 '오프셋'처럼 동작(12건 윈도우가
//  1칸씩 슬라이드) → pageNum을 **받은 개수만큼 전진**(off += items.length)해 non-overlap으로 전수 순회. 기존 `page++`(1칸)+
//  `anyNew` 조기중단은 윈도우 겹침 때문에 깊은/최근 활성 대량 미수집의 원인이었음(2026-11 reconcile 전환). 멱등.
async function popFetchActiveList({ hardCapReqs = 500, deadlineTs = 0 } = {}) {
  const map = new Map(); // C_idx → item (dedupe)
  let off = 0, noNew = 0, reqs = 0, campCount = 0;
  while (reqs < hardCapReqs) {
    if (deadlineTs && Date.now() > deadlineTs) break;
    const { items, campCount: cc } = await popFetchList(off);
    reqs++;
    if (cc) campCount = cc;
    if (!items.length) break;
    let added = 0;
    for (const it of items) { const id = String(it.C_idx || ''); if (id && !map.has(id)) { map.set(id, it); added++; } }
    off += items.length;                 // 다음 블록 = 현재 오프셋 + 받은 개수(겹침 없이 전진)
    if (added === 0) { if (++noNew >= 3) break; } else noNew = 0; // 신규 0이 연속이면 catalog 끝
    await sleep(80);
  }
  return { items: [...map.values()], campCount, reqs };
}

// '활성목록 reconcile'(2026-11, 대량누락 수정). 기존은 doneIds 영구스킵 + 슬라이드 페이지네이션 + anyNew 조기중단으로
//  실제 활성 ~4천 중 극소수만 수집하고 마감연장도 못 따라감(활성 405 중 맞는 건 ~29). → 현재 활성 전수를 훑어
//  (1)이미 campaign 있는 C_idx는 C_regi_end_date로 마감 갱신(renew, 상세 불필요·무제한) (2)없는 C_idx만 상세(공개 API)
//  fetch_getCampaignData로 주소·방문시간 확보해 신규 스테이징(limit개/실행). 포블로그 reconcile과 동형(포포몬은 상세가 공개).
async function runPopomon({ db, limit = 400, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '포포몬';
  const today = new Date().toISOString().slice(0, 10);
  const dedupe = _dedupe || await loadDedupe(db);

  const { items: all, campCount, reqs } = await popFetchActiveList({ deadlineTs });
  // ONGOING & 미만료만 reconcile 대상
  const active = all.filter((it) => String(it.C_state) === 'ONGOING' && (() => { const dl = String(it.C_regi_end_date || '').slice(0, 10); return !dl || dl >= today; })());

  // 우리 DB: campaign(C_idx→{id,deadline,hidden}) + staged(C_idx→status)
  const campByIdx = new Map();
  for (const r of (await db.execute("SELECT id, deadline, hidden, link FROM campaigns WHERE link LIKE '%popomon.com/campaign/%'")).rows) {
    const m = String(r.link || '').match(/campaign\/(\d+)/); if (m) campByIdx.set(m[1], { id: Number(r.id), deadline: String(r.deadline || ''), hidden: Number(r.hidden || 0) });
  }
  const stagedByIdx = new Map((await db.execute("SELECT source_id, status FROM scraped_items WHERE platform='포포몬'")).rows.map((r) => [String(r.source_id), String(r.status)]));

  const seenVC = new Set();
  const c = { staged: 0, renewed: 0, current: 0, excluded: 0, dupActive: 0, noAddr: 0, failed: 0 };
  const needStage = [];

  // 1) 이미 campaign 있는 C_idx: 목록 C_regi_end_date로 마감만 갱신(연장·만료재활성). 상세 불필요 → 전건.
  for (const it of active) {
    const id = String(it.C_idx || ''); if (!id) continue;
    const camp = campByIdx.get(id);
    if (!camp) {
      const prev = stagedByIdx.get(id);
      if (prev === undefined || prev === 'rejected') needStage.push(it); // 신규 or 과거 rejected 재활성(pending=이미 큐)
      continue;
    }
    const dl = String(it.C_regi_end_date || '').slice(0, 10);
    if (dl && dl !== camp.deadline && !camp.hidden) { // 신고숨김은 보존
      await db.execute({ sql: 'UPDATE campaigns SET deadline=? WHERE id=?', args: [dl, camp.id] });
      c.renewed++;
    } else c.current++;
  }

  // 2) 신규/재활성: 상세(공개 API)로 주소·방문시간 확보해 스테이징(limit개까지, 나머지 다음 실행). 목록 순서=최신부터.
  const targets = needStage.slice(0, limit);
  for (const it of targets) {
    if (deadlineTs && Date.now() > deadlineTs) break;
    const id = String(it.C_idx || '');
    try {
      const deadline = String(it.C_regi_end_date || '').slice(0, 10);
      const d = await popFetchDetail(id);
      await sleep(200); // 레이트리밋
      if (!d) { c.noAddr++; continue; }
      const address = String(d.C_address || '').trim();
      if (!address) { c.noAddr++; continue; } // 주소 없으면 지도에 못 올림
      const name = popName(d.C_title || it.C_title, d.C_address_detail);
      if (!name) { c.excluded++; continue; }
      const channel = POP_MEDIA[String(it.CS_type || '').toUpperCase()] || '블로그';
      const vcKey = name.replace(/\s+/g, '') + '|' + channel;
      if (seenVC.has(vcKey)) { c.dupActive++; continue; }
      seenVC.add(vcKey);
      // 제공내용 = C_provision + 금액(C_provision_price). 상세(d) 우선(목록 it.C_provision은 잘려 오는 경우).
      const provision = String((d && d.C_provision) || it.C_provision || '').trim();
      const provPrice = Number((d && d.C_provision_price) || it.C_provision_price || 0);
      let content = provision;
      if (provPrice > 0) content = provision ? `${provision} (${provPrice.toLocaleString()}원 상당)` : `${provPrice.toLocaleString()}원 상당`;
      // 방문시간(C_visit_time) → 요일·시간 분리(rbHoursDays) + 공휴일 처리
      const vt = String(d.C_visit_time || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
      let hours = '', days = '', excludeHoliday = 0;
      if (vt) {
        const altHol = /공휴일[\s\S]{0,15}?(?:불가|휴무|제외|안됨|불가능)/.test(vt) ? 1 : 0;
        const hd = rbHoursDays('방문가능시간: ' + vt);
        if (hd.days || hd.hours) { days = hd.days; hours = hd.hours || vt.slice(0, 100); excludeHoliday = hd.excludeHoliday || 0; }
        else hours = vt.slice(0, 100);
        const sh = revuStripHoliday(hours); hours = sh.hours; if (sh.ex || altHol) excludeHoliday = 1;
      }
      const auto = categoryByKeyword(content + ' ' + name, name);
      const category = auto || POP_CAT[String(it.CT_type || '').toUpperCase()] || '기타';
      const url = `https://popomon.com/campaign/${id}`;
      // 대표 썸네일: 목록 it.thumb_img(CloudFront 전체 URL)
      const thumbnail = String(it.thumb_img || '').trim();
      const cls = classify({ name, channel, address }, dedupe, today);
      if (cls.status === 'dup_active') { c.dupActive++; continue; }
      const flags = [];
      if (!auto && !POP_CAT[String(it.CT_type || '').toUpperCase()]) flags.push('카테고리확인(기본값 기타)');
      const prev = stagedByIdx.get(id);
      if (prev === 'rejected') {
        // 과거 rejected가 다시 활성 → UNIQUE 때문에 INSERT OR IGNORE가 막으니 UPDATE로 재활성(pending/auto_seen=0).
        await db.execute({
          sql: `UPDATE scraped_items SET source_url=?, name=?, address=?, category=?, channel=?, content=?, deadline=?, hours=?, days=?, exclude_holiday=?, flags=?, dedupe_status=?, matched_place_id=?, thumbnail=?, status='pending', auto_seen=0, auto_note='', reviewed_at=NULL WHERE platform='포포몬' AND source_id=?`,
          args: [url, name, address, category, channel, content, deadline || '', hours, days, excludeHoliday, flags.join(' '), cls.status, cls.matchedPlaceId, thumbnail, id],
        });
        c.staged++;
      } else {
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES ('포포몬',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
          args: [id, url, name, address, category, channel, content, deadline || '', hours, days, excludeHoliday, flags.join(' '), cls.status, cls.matchedPlaceId, thumbnail],
        });
        if (ins.rowsAffected > 0) c.staged++;
      }
    } catch (e) { c.failed++; }
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('포포몬', 0, 0, ?, ?, ?, ?)`,
    args: [active.length, c.staged, c.excluded + c.dupActive + c.noAddr, `reconcile 활성 ${active.length}/${campCount}(req ${reqs}) (신규/재활성 ${c.staged}, 마감갱신 ${c.renewed}, 유지 ${c.current}, dup ${c.dupActive}, 주소없음 ${c.noAddr}, 제외 ${c.excluded}, 실패 ${c.failed})`],
  });
  return { platform, active: active.length, campCount, newCandidates: needStage.length, processed: targets.length, staged: c.staged, renewed: c.renewed, current: c.current, dupActive: c.dupActive, noAddr: c.noAddr, excluded: c.excluded, failed: c.failed };
}

// ===== 피클리(picklykorea.kr, 2026-12-15) =====
// 창업자가 "무협맵에 넣어달라" 초대 → 허락 기반 수집(라미라미·미블과 동일 정책). 무인증 공개 JSON API.
//  목록 GET /api/businesses?limit=100 (전체 활성 ≈45건 한 번에, 지역은 locationTags 태그라 순회 불필요),
//  상세 GET /api/businesses/{uuid}: address(도로명)·latitude/longitude(이미 지오코딩됨)·visitDays(요일배열)·
//  businessHours·applicationEndDate(마감)·productInfoOne(제공)·categoryId·channel. 채널=naver_blog만 수집
//  (xiaohongshu=중국인 체험단 스킵, 목록 레벨에서 거름). 배송형(category delivery) 스킵. 좌표는 scraped_items에
//  저장란 없어 미저장→오토파일럿이 주소 지오코딩(주소 깔끔해 무난). 요일=visitDays, 시간=businessHours.
const PICKLY_BASE = 'https://picklykorea.kr';
const PICKLY_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
// 피클리 category slug → 우리 16종(없으면 categoryByKeyword 폴백, 그래도 없으면 기타). delivery=배송형 스킵.
const PICKLY_CAT = { restaurant: '음식점', cafe: '카페', beauty: '뷰티', travel: '숙박/여가', fashion: '의류', delivery: null };
const PICKLY_DAY_ORDER = ['월', '화', '수', '목', '금', '토', '일'];
async function picklyGet(path) {
  try { const r = await fetch(PICKLY_BASE + path, { headers: { 'User-Agent': PICKLY_UA, Accept: 'application/json' } }); if (!r.ok) return null; return await r.json(); } catch (e) { return null; }
}
function picklyArr(j) { return Array.isArray(j) ? j : (j && (j.data || j.businesses || j.items || j.list || j.content)) || []; }
async function picklyFetchCategories() { const j = await picklyGet('/api/categories'); const m = {}; picklyArr(j).forEach((c) => { if (c && c.id) m[c.id] = c.slug; }); return m; }
// ⚠️ 채널 필터는 반드시 ?channel=naver_blog — 파라미터 없이 호출하면 전체(≈45)가 샤오홍슈로 라벨돼 옴(기본셋=중국인 체험단).
//  ?channel=naver_blog로 받아야 네이버 블로그 공고(≈30)만 정확히 온다(상세 channel=naver_blog 일치).
async function picklyFetchList() { return picklyArr(await picklyGet('/api/businesses?channel=naver_blog&limit=100')); }
async function picklyFetchDetail(id) { return picklyGet('/api/businesses/' + encodeURIComponent(id)); }
function picklyDays(arr) { if (!Array.isArray(arr)) return ''; const set = new Set(arr.map((d) => String(d).trim())); return PICKLY_DAY_ORDER.filter((d) => set.has(d)).join(','); }

async function runPickly({ db, limit = 100, deadlineTs = 0, dedupe: _dedupe = null }) {
  const platform = '피클리';
  const today = new Date().toISOString().slice(0, 10);
  const dedupe = _dedupe || await loadDedupe(db);

  const cats = await picklyFetchCategories();
  const all = await picklyFetchList();
  // 활성 + 미만료만. ⚠️ 채널은 목록 `channel`이 전부 xiaohongshu로 나와 신뢰 불가 → 상세의 channel로 거른다(아래 루프).
  const active = all.filter((b) => String(b.status) === 'active'
    && (() => { const dl = String(b.applicationEndDate || '').slice(0, 10); return !dl || dl >= today; })());

  // 기존 campaign(link로 uuid) → 마감 갱신 / staged 상태
  const campByUuid = new Map();
  for (const r of (await db.execute("SELECT id, deadline, hidden, link FROM campaigns WHERE link LIKE '%picklykorea.kr/business/%'")).rows) {
    const m = String(r.link || '').match(/business\/([0-9a-fA-F-]+)/); if (m) campByUuid.set(m[1], { id: Number(r.id), deadline: String(r.deadline || ''), hidden: Number(r.hidden || 0) });
  }
  const stagedByUuid = new Map((await db.execute("SELECT source_id, status FROM scraped_items WHERE platform='피클리'")).rows.map((r) => [String(r.source_id), String(r.status)]));

  const c = { staged: 0, renewed: 0, current: 0, excluded: 0, dupActive: 0, noAddr: 0, failed: 0 };
  const needStage = [];
  for (const b of active) {
    const id = String(b.id || ''); if (!id) continue;
    const camp = campByUuid.get(id);
    if (!camp) {
      const prev = stagedByUuid.get(id);
      if (prev === undefined || prev === 'rejected') needStage.push(b);
      continue;
    }
    const dl = String(b.applicationEndDate || '').slice(0, 10);
    if (dl && dl !== camp.deadline && !camp.hidden) { await db.execute({ sql: 'UPDATE campaigns SET deadline=? WHERE id=?', args: [dl, camp.id] }); c.renewed++; }
    else c.current++;
  }

  const targets = needStage.slice(0, limit);
  for (const b of targets) {
    if (deadlineTs && Date.now() > deadlineTs) break;
    const id = String(b.id);
    try {
      const d = await picklyFetchDetail(id);
      await sleep(200);
      if (!d) { c.failed++; continue; }
      if (String(d.channel) !== 'naver_blog') { c.excluded++; continue; } // 샤오홍슈(중국인 체험단) 스킵 — 상세 channel 기준
      const slug = cats[d.categoryId] || '';
      if (slug === 'delivery' || PICKLY_CAT[slug] === null) { c.excluded++; continue; } // 배송형 스킵
      const address = String(d.address || d.location || '').trim();
      if (!address) { c.noAddr++; continue; }
      const name = cleanStoreName(String(d.name || b.name || '').trim());
      if (!name) { c.excluded++; continue; }
      const channel = '블로그'; // naver_blog
      const deadline = String(d.applicationEndDate || b.applicationEndDate || '').slice(0, 10);
      const prod = String(d.productInfoOne || d.oneLineIntro || b.oneLineIntro || '').replace(/\s+/g, ' ').trim();
      const benefit = Number(d.benefitsOne || b.benefitsOne || 0);
      let content = prod;
      if (benefit > 0 && !/원|만원/.test(prod)) content = prod ? `${prod} (${benefit.toLocaleString()}원 상당)` : `${benefit.toLocaleString()}원 상당`;
      const days = picklyDays(d.visitDays);
      const hours = String(d.businessHours || '').replace(/\s+/g, '').replace(/-/, '~');
      const auto = categoryByKeyword(content + ' ' + name, name);
      const category = auto || PICKLY_CAT[slug] || '기타';
      const url = `${PICKLY_BASE}/business/${id}`;
      // 대표 썸네일: 상세/목록 imageUrl(상대경로 /objects/businesses/...webp) → 피클리 베이스 접두.
      const imgPath = String(d.imageUrl || b.imageUrl || '').trim();
      const thumbnail = imgPath ? (/^https?:\/\//.test(imgPath) ? imgPath : PICKLY_BASE + (imgPath.startsWith('/') ? '' : '/') + imgPath) : '';
      const cls = classify({ name, channel, address }, dedupe, today);
      if (cls.status === 'dup_active') { c.dupActive++; continue; }
      const flags = [];
      if (!auto && !PICKLY_CAT[slug]) flags.push('카테고리확인(기본값 기타)');
      if (!hours) flags.push('가능시간확인');
      if (!days) flags.push('가능요일확인');
      const prev = stagedByUuid.get(id);
      if (prev === 'rejected') {
        await db.execute({
          sql: `UPDATE scraped_items SET source_url=?, name=?, address=?, category=?, channel=?, content=?, deadline=?, hours=?, days=?, exclude_holiday=?, flags=?, dedupe_status=?, matched_place_id=?, thumbnail=?, status='pending', auto_seen=0, auto_note='', reviewed_at=NULL WHERE platform='피클리' AND source_id=?`,
          args: [url, name, address, category, channel, content, deadline, hours, days, 0, flags.join(' '), cls.status, cls.matchedPlaceId, thumbnail, id],
        });
        c.staged++;
      } else {
        const ins = await db.execute({
          sql: `INSERT OR IGNORE INTO scraped_items
            (platform, source_id, source_url, name, address, category, channel, content, deadline, hours, days, exclude_holiday, flags, dedupe_status, matched_place_id, thumbnail, status)
            VALUES ('피클리',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
          args: [id, url, name, address, category, channel, content, deadline, hours, days, 0, flags.join(' '), cls.status, cls.matchedPlaceId, thumbnail],
        });
        if (ins.rowsAffected > 0) c.staged++;
      }
    } catch (e) { c.failed++; }
  }
  await db.execute({
    sql: `INSERT INTO scrape_runs (platform, cursor_from, cursor_to, fetched, staged, excluded, note)
          VALUES ('피클리', 0, 0, ?, ?, ?, ?)`,
    args: [active.length, c.staged, c.excluded + c.dupActive + c.noAddr, `naver_blog 활성 ${active.length}/${all.length} (신규 ${c.staged}, 마감갱신 ${c.renewed}, 유지 ${c.current}, dup ${c.dupActive}, 주소없음 ${c.noAddr}, 제외 ${c.excluded}, 실패 ${c.failed})`],
  });
  return { platform, active: active.length, total: all.length, newCandidates: needStage.length, processed: targets.length, staged: c.staged, renewed: c.renewed, current: c.current, dupActive: c.dupActive, noAddr: c.noAddr, excluded: c.excluded, failed: c.failed };
}

// 네이버 로컬검색 카테고리 문자열(예 "음식점>한식", "미용>미용실") → 우리 16종(2026-10-16).
//  순서대로 첫 매치(구체적→일반). 크롤러가 naverCanonicalName 조회 때 받은 카테고리를 이걸로 매핑해
//  '네이버 기준' 분류에 사용(키워드 추측 대체). 매칭 없으면 null → 호출측이 키워드 폴백.
function mapNaverCat(cat, name) {
  const c = String(cat || '');
  if (!c) return null;
  const nm = String(name || '');
  if (/반려동물|애견|고양이카페|동물카페|강아지|펫/.test(c) && !/동물원/.test(c)) return '반려동물';
  if (/동물병원/.test(c)) return '반려동물';
  if (/미용실|이용원|이용\b|바버|두피|탈모|머리염색/.test(c)) return '헤어';
  if (/미용|피부|체형|속눈썹|네일|메이크업|반영구|미용문신|왁싱|제모|태닝|에스테틱|발관리|안마|마사지|지압|비만|슈가링/.test(c)) return '뷰티';
  if (/사진|스튜디오|포토/.test(c)) return '사진관';
  if (/세차|자동차정비|자동차수리|자동차\b|타이어|카센터|카케어|모터스/.test(c)) return '자동차';
  if (/꽃집|꽃배달|화훼|플라워/.test(c)) return '꽃집';
  if (/운세|사주|타로|점집|철학관|작명|무속|명리/.test(c)) return '운세';
  if (/파티룸|이벤트,파티/.test(c)) return '파티룸';
  // 네이버 '장소대여/공간대여/임대업'은 포괄적(파티룸+연습실+스터디+필라테스+영화관) → 이름으로 재판정.
  //  이름에 명시 신호 없으면 null 반환 → 호출측이 키워드 분류(기존 카테고리) 사용(2026-10-16).
  if (/장소대여|공간대여|임대업/.test(c)) {
    if (/파티|루프탑|연회|돌잔치|베이비\s*샤워|브라이덜|모임\s*공간|렌탈하우스|대관/.test(nm)) return '파티룸';
    if (/연습실|합주|녹음|보컬|밴드/.test(nm)) return '문화';
    if (/스터디|독서실|공부방/.test(nm)) return '기타';
    if (/필라테스|요가|헬스|피트니스|\bPT\b|복싱|주짓수|클라이밍/i.test(nm)) return '운동';
    if (/영화|시네마|갤러리|전시|공연|키즈|놀이방|북카페/.test(nm)) return '문화';
    if (/카페|커피|디저트|베이커리|브런치|빙수/.test(nm)) return '카페';
    if (/호프|포차|이자카야|식당|맛집/.test(nm)) return '음식점';
    if (/공유오피스|비상주|사무실|코워킹|오피스|소호/.test(nm)) return '기타'; // 공유오피스/비상주사무실류(임대업)는 파티룸 아님
    return '기타'; // 신호 없는 일반 장소대여/임대업 = 기타(공유오피스 등 오할당 방지). 명시적 파티 신호만 파티룸.
  }
  if (/헬스|필라테스|요가|골프|스크린골프|클라이밍|크로스핏|복싱|권투|주짓수|테니스|스쿼시|탁구|배드민턴|축구|풋살|농구|볼링(?!장\s*카페)|스포츠시설|스포츠센터|실내체육관|롤러,인라인|스케이트장|무용,발레|무예|격투|스킨스쿠버|킥복싱|펜싱|스피닝|폴댄스|승마|레크레이션교육|스포츠교실|수영/.test(c)) return '운동';
  // 숙박/여가 = 실제 '숙박'만(네이버 '숙박>*'). '여행,명소>*'(테마파크·관람체험·동물원·놀이공원 등)는 아래 문화로(2026-11-01 결정, 네이버 기준).
  //  ⚠️ '쇼핑,유통>캠핑용품'(캠핑 용품점=리테일)은 숙박 아님 → '용품/쇼핑/유통' 들어가면 제외(고릴라캠핑 등, 2026-11-08).
  if (!/용품|쇼핑|유통/.test(c) && /숙박|펜션|호텔|모텔|민박|캠핑|야영|리조트|게스트하우스|전통숙소|한옥|글램핑|카라반|풀빌라|독채|\b스테이\b/.test(c)) return '숙박/여가';
  // '힐링카페'(안마의자/휴식 체험 공간, 네이버 분류)는 커피 카페가 아니라 기타. '카페' 포함이라 여기서 명시 제외.
  if (/힐링카페/.test(c)) return '기타';
  if (/카페,디저트|브런치카페|테마카페|북카페|디저트|베이커리|제과|빙수|도넛|커피/.test(c) && !/스터디카페|방탈출|보드카페|만화카페/.test(c)) return '카페';
  // 문화 = 네이버 '여행,명소>*' 전부(테마파크·관람,체험·동물원·식물원·관광·놀이공원·워터파크·아쿠아리움·수족관) + 전시/공연/학원/오락류.
  if (/여행|명소|관람,체험|체험여행|동물원|식물원|관광|놀이공원|워터파크|아쿠아리움|수족관|키즈카페|실내놀이터|음악교육|미술교육|문화,예술|미술관|박물관|공연|갤러리|공방|방탈출|보드카페|보드게임|PC방|노래방|만화|VR|테마파크|오락시설|전시|웅변,화술|학원|교습|학습지|어학|영어교육|댄스교육|레슨|스터디카페|독서실/.test(c)) return '문화';
  if (/종합패션|의류|웨딩드레스|예복|한복|정장|아동복|신발/.test(c) && !/패션잡화/.test(c)) return '의류';
  if (/안경|선글라스|패션잡화|귀금속|보석|시계|가방|잡화|액세서리|주얼리|휴대폰|가전|금매매|예물/.test(c)) return '안경/잡화';
  if (/음식점|한식|중식|일식|양식|분식|술집|주점|이자카야|바\(BAR\)|포장마차|뷔페|도시락|컵밥|고기|육류|해물|생선|치킨|피자|요리|식당|국밥|면류|샐러드|샌드위치|햄버거|이탈리아|파스타|스파게티|레스토랑|떡,한과/.test(c)) return '음식점';
  return '기타';
}
module.exports = { categoryByKeyword, mapNaverCat, cleanStoreName, decodeEntities, isHair, PHOTO_RE, loadDedupe, runDinnerqueen, runFoblog, runGangnam, runRingble, runSeouloba, runReviewnote, rnFetchDetail, rnDays, rnHours, runOhmyblog, ombHoursDays, runGooddas, gdParseDetail, runRamirami, rrParseDetail, rrLogin, rrFetchList, runRevu, revuFetchList, revuLogin, revuFetchAuthed, revuFetchDetail, revuRewardClean, revuVisitHours, runPopomon, popFetchList, popFetchActiveList, popFetchDetail, runMrblog, mbSession, mbFetchList, mbParseDetail, mbListItems, runAssaview, avParseDetail, avFetchList, runCometoplay, cpParseDetail, cpFetchList, runPickly, picklyFetchList, picklyFetchDetail, picklyFetchCategories, picklyDays, runScrape, reparsePending, fbParseDetail, fbName, fbDeadline, fbFetchList, fbFetchActiveList, fbResolveAddress, FB_CAMP_LINK_RE, SEOUL_AREA2, AREA2_BY_REGION, deriveDays, cleanHours, parseExcludeHoliday, scrapeDetail, gnFetchList, gnScrapeDetail, gnDetailAddress, gnGuideText, gnDaysFromGuide, rbScrapeDetail, rbParseList, rbFetchList, rbHoursDays, soScrapeDetail, soParseList, soName, soAddress, gdFetchList, ombFetch, rnFetchPage, SO_BASE, SO_VISIT_CAT };
