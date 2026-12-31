const { getDb } = require('./_db');
const { readSession } = require('./auth/_session');
const { isAdmin, requireAdmin, requireAdminOrOperator } = require('./auth/_admin');
const { enforceRateLimit } = require('./_ratelimit');
const { getCachedBlob, setCachedBlob } = require('./_stats');
const { decField } = require('./_crypto'); // founder_email 복호화(users.email 암호문이 복사돼 저장됨)

// ?visit=stats 캐시(기간별) — 쿼리 15개 순차 왕복(~2초+)을 캐시히트 1회 읽기로. 방문 지표는 2분 지연 무해.
const VISIT_STATS_TTL = 120000;
const _visitStatsCache = {}; // { 'day'|'week'|'month': { at, data } }

// 매장 대표 썸네일(리스트/상세 카드용) — 활성 '마감임박' 캠페인 썸네일 우선, 없으면 '좋아요순' 후기 썸네일.
//  둘 다 핫링크 URL(네이버 blogthumb 등, 클라가 referrerpolicy=no-referrer로 로드). 없으면 클라가 카테고리 타일로 폴백.
//  ? 는 camp 쪽에 today 1개(활성=빈 마감일 OR 마감일>=오늘KST, 상시는 맨 뒤). idx_campaigns_place_id / idx_reviews_place_id로 매장당 소량 스캔.
const CAMP_THUMB_SUB = "SELECT c.thumbnail FROM campaigns c WHERE c.place_id=p.id AND COALESCE(c.hidden,0)=0 AND c.thumbnail IS NOT NULL AND c.thumbnail<>'' AND (c.deadline='' OR c.deadline IS NULL OR c.deadline>=?) ORDER BY (c.deadline='' OR c.deadline IS NULL) ASC, c.deadline ASC LIMIT 1";
const REVIEW_THUMB_SUB = "SELECT r.thumbnail FROM reviews r WHERE r.place_id=p.id AND COALESCE(r.hidden,0)=0 AND r.thumbnail IS NOT NULL AND r.thumbnail<>'' ORDER BY COALESCE(r.like_count,0) DESC, r.id DESC LIMIT 1";

function toPlace(row) {
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    category: row.category,
    foodSubtype: row.food_subtype || '',   // 음식점 세부(치킨·피자·고기·분식·술집) — 지도 핀 글리프용
    // 첫 후기 작성자 닉네임: 저장된 스냅샷(founder_nickname)은 작성자가 닉네임을 바꿔도 안 갱신돼
    //  후기 카드(현재 닉네임 조인)와 어긋남 → founder_user_id로 조인한 현재 닉네임(founder_nickname_live) 우선.
    founderNickname: row.founder_nickname_live || row.founder_nickname || '',
    founderEmail: decField(row.founder_email),
    founderUrl: row.founder_url || '',
    founderKind: row.founder_kind || '',   // 'review'=첫 후기 작성자 / 그 외(''/'report')=최초제보자
    hidden: !!row.hidden
  };
}

async function ensureSiteVisitTables(db) {
  await db.execute("CREATE TABLE IF NOT EXISTS site_daily (visit_date TEXT PRIMARY KEY, pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0)");
  await db.execute("CREATE TABLE IF NOT EXISTS site_visitor (visit_date TEXT NOT NULL, visitor_key TEXT NOT NULL, PRIMARY KEY(visit_date, visitor_key))");
  await db.execute("CREATE TABLE IF NOT EXISTS site_referrer (ref TEXT PRIMARY KEY, cnt INTEGER DEFAULT 0)");
  // 일별 유입경로(채널별 날짜 축) — "어느 날 어떤 채널로 몇 명 왔나"(블로그/카톡 효과 측정용). 기존 site_referrer는 누적 유지.
  await db.execute("CREATE TABLE IF NOT EXISTS site_referrer_daily (visit_date TEXT NOT NULL, ref TEXT NOT NULL, cnt INTEGER DEFAULT 0, PRIMARY KEY(visit_date, ref))");
  // 접속 환경별 일자 집계(app/mweb/pcweb) — 앱 vs 웹 유입 파악.
  await db.execute("CREATE TABLE IF NOT EXISTS site_platform_daily (visit_date TEXT NOT NULL, platform TEXT NOT NULL, cnt INTEGER DEFAULT 0, PRIMARY KEY(visit_date, platform))");
  // GNB 탭 클릭 일자 집계(홈/내장소/커뮤니티/MY) — 어느 메뉴를 많이 쓰나(switchTab에서 ?visit=gnb&tab=).
  await db.execute("CREATE TABLE IF NOT EXISTS gnb_daily (visit_date TEXT NOT NULL, tab TEXT NOT NULL, cnt INTEGER DEFAULT 0, PRIMARY KEY(visit_date, tab))");
  // 커뮤니티 세그먼트 조회 일자 집계(수다방/후기/내후기) — 커뮤니티 안에서 뭘 많이 보나(setCommunitySeg·openCommunity에서 ?visit=cmseg&seg=).
  await db.execute("CREATE TABLE IF NOT EXISTS cmseg_daily (visit_date TEXT NOT NULL, seg TEXT NOT NULL, cnt INTEGER DEFAULT 0, PRIMARY KEY(visit_date, seg))");
  // 이 달의 후기왕 진입 클릭 일자 집계 — 후기 탭 '이 달의 후기왕' 링크 클릭수(openReviewKing에서 ?visit=reviewking).
  await db.execute("CREATE TABLE IF NOT EXISTS reviewking_daily (visit_date TEXT PRIMARY KEY, cnt INTEGER DEFAULT 0)");
  // 핀 보기 모드(카테고리/플랫폼) 일자 집계 — 유저가 어느 모드로 매장을 찾나(부팅 시 현재 모드 1회 보고, ?visit=pinmode&mode=).
  // cnt는 IP+일자 중복제거한 '유저 수'(pinmode_visitor로 신규일 때만 +1). 유저당 한 버킷(부팅 모드)이라 두 값 합≈당일 고유 유저.
  await db.execute("CREATE TABLE IF NOT EXISTS pinmode_daily (visit_date TEXT NOT NULL, mode TEXT NOT NULL, cnt INTEGER DEFAULT 0, PRIMARY KEY(visit_date, mode))");
  await db.execute("CREATE TABLE IF NOT EXISTS pinmode_visitor (visit_date TEXT NOT NULL, mode TEXT NOT NULL, visitor_key TEXT NOT NULL, PRIMARY KEY(visit_date, mode, visitor_key))");
  await db.execute("CREATE TABLE IF NOT EXISTS app_install_daily (visit_date TEXT NOT NULL, action TEXT NOT NULL, cnt INTEGER DEFAULT 0, PRIMARY KEY(visit_date, action))"); // 모바일웹 앱 설치 팝업(show=노출/install=다운로드탭)
  // 지도 검색창 사용 집계 — 일별 검색 횟수 + 최근 검색어 로그(어드민: 얼마나 쓰나 + 뭘 검색하나 태그)
  await db.execute("CREATE TABLE IF NOT EXISTS search_daily (visit_date TEXT PRIMARY KEY, cnt INTEGER DEFAULT 0)");
  await db.execute("CREATE TABLE IF NOT EXISTS search_log (id INTEGER PRIMARY KEY AUTOINCREMENT, term TEXT, created_at TEXT DEFAULT (datetime('now')))");
  // 결과 0건 검색(수요는 있는데 못 찾은 검색어 = 데이터/지역 공백 신호)
  await db.execute("CREATE TABLE IF NOT EXISTS search_zero_daily (visit_date TEXT PRIMARY KEY, cnt INTEGER DEFAULT 0)");
  await db.execute("CREATE TABLE IF NOT EXISTS search_zero_log (id INTEGER PRIMARY KEY AUTOINCREMENT, term TEXT, created_at TEXT DEFAULT (datetime('now')))");
  // 체류시간 집계(일별 평균 = dwell_sum/dwell_count 초). 이탈 시 클라 sendBeacon(?visit=dwell)이 누적.
  try { await db.execute("ALTER TABLE site_daily ADD COLUMN dwell_sum INTEGER DEFAULT 0"); } catch (e) { /* 이미 있음 */ }
  try { await db.execute("ALTER TABLE site_daily ADD COLUMN dwell_count INTEGER DEFAULT 0"); } catch (e) { /* 이미 있음 */ }
}
function kstDay() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // KST 날짜(YYYY-MM-DD)
}
// 유입경로 분류: referrer URL → 채널 키. 빈 값=직접, 내부이동은 null(집계 제외), 주요 채널은 묶고 그 외엔 호스트명.
function classifyReferrer(ref) {
  if (!ref) return 'direct';
  let host;
  try { host = new URL(ref).hostname.toLowerCase(); } catch (e) { return 'direct'; }
  host = host.replace(/^(www\.|m\.|l\.)/, '');
  if (host === 'muhyeop.com' || host.endsWith('.muhyeop.com')) return null; // 내부 이동 제외
  if (host.includes('naver')) return 'naver';
  if (host.includes('instagram')) return 'instagram';
  if (host.includes('google')) return 'google';
  if (host.includes('daum')) return 'daum';
  if (host.includes('kakao') || host.includes('kko')) return 'kakao';
  if (host.includes('youtube') || host.includes('youtu.be')) return 'youtube';
  if (host.includes('facebook') || host === 'fb.com') return 'facebook';
  if (host.includes('threads')) return 'threads'; // threads.com·threads.net 등 → 스레드로 통합
  if (host.includes('daangn') || host.includes('karrot')) return 'daangn';
  if (host.includes('chatgpt') || host.includes('openai')) return 'chatgpt'; // ChatGPT(chatgpt.com·chat.openai.com) 통합
  if (host.includes('perplexity')) return 'perplexity';
  if (host.includes('claude')) return 'claude';
  return host;
}

// 명시적 채널 태그(공유 링크 ?ref=kakao / ?utm_source= 등) → 정규화 키. referrer가 안 넘어오는
//  카톡·앱 인앱브라우저 유입을 정확히 세기 위함(안 붙으면 direct로 뭉뚱그려짐). 사용자 입력이라 소독.
function normalizeSrc(src) {
  if (!src) return null;
  const s = String(src).toLowerCase().trim().replace(/[^a-z0-9_-]/g, '').slice(0, 20);
  if (!s) return null;
  // 알려진 채널은 '부분일치'로 흡수(변형 태그 통합): chatgptcom→chatgpt, ig_text_post_permali→instagram,
  //  threadscom→threads, blognaver→naver 등. 정확일치 alias만 쓰던 과거 버전의 미분류 누락 해소.
  if (s.includes('kakao') || s.includes('kko') || s.includes('openchat') || s.includes('opench')) return 'kakao';
  if (s.includes('thread')) return 'threads';
  if (s.includes('instagram') || s === 'insta' || s === 'ig' || s.startsWith('ig_') || s.startsWith('igsh')) return 'instagram';
  if (s.includes('chatgpt') || s.includes('openai')) return 'chatgpt';
  if (s.includes('perplexity')) return 'perplexity';
  if (s.includes('claude')) return 'claude';
  if (s.includes('naver') || s === 'blog') return 'naver';
  if (s.includes('facebook') || s === 'fb') return 'facebook';
  if (s.includes('youtube') || s.includes('youtu')) return 'youtube';
  if (s.includes('google')) return 'google';
  if (s.includes('daangn') || s.includes('karrot')) return 'daangn';
  if (s.includes('tiktok')) return 'tiktok';
  return s;
}

// 방문 집계 제외 IP(운영자 본인 등) — 자기 접속이 PV/UV/체류시간을 부풀리지 않게.
// 기본: 확인된 집 IP. 추가/변경은 환경변수 EXCLUDED_VISIT_IPS(콤마 구분)로도 가능(집 IP 바뀔 때).
const EXCLUDED_VISIT_IPS = new Set(
  ['119.67.74.173'].concat(String(process.env.EXCLUDED_VISIT_IPS || '').split(','))
    .map(s => s.trim()).filter(Boolean)
);

// ===== SEO 서버렌더(지역/매장 랜딩 + 동적 sitemap) =====
// 함수 12개 제한으로 새 파일 대신 places.js에 합침. vercel.json rewrite로 예쁜 URL 매핑:
//   /r/:region → ?seo=region&region= / /p/:id → ?seo=place&id= / /sitemap.xml → ?seo=sitemap
// SPA(JS렌더)는 네이버 Yeti·구글 크롤러에 콘텐츠가 안 잡혀, 지역·매장별 '사실필드+후기링크' HTML을 서버렌더해 롱테일 색인.
// 노출은 사실필드(매장명·주소·카테고리·플랫폼·마감일)+후기 블로그 링크백만(법적 노선 동일), 이미지/원문 미복제.
const SEO_BASE = 'https://muhyeop.com';
// SEO 허브 지역(지역 페이지 상호 내부링크용): 활성 협찬 많고 '고유 이름'인 시군구 위주(중구/서구 등 모호명 제외).
//  지역 페이지끼리 연결해 구글 크롤 확산 + 권위 전달. (sigunguOf가 내는 이름과 동일 표기여야 링크 유효)
const SEO_HUB_REGIONS = ['강남구', '마포구', '송파구', '서초구', '영등포구', '광진구', '성동구', '종로구', '관악구', '분당구', '제주시', '해운대구', '부산진구', '수성구', '남양주시', '평택시'];
// 지역×카테고리 롱테일 SEO 페이지(/r/{지역}/{업종}). 검색량 많은 업종만 — URL 슬러그 ↔ DB category ↔ 표시 라벨.
const SEO_CAT_LIST = [
  { slug: '맛집', cat: '음식점', label: '맛집' },
  { slug: '카페', cat: '카페', label: '카페' },
  { slug: '뷰티', cat: '뷰티', label: '뷰티' },
  { slug: '헤어', cat: '헤어', label: '헤어' },
  { slug: '숙박', cat: '숙박/여가', label: '숙박·여가' },
  { slug: '문화', cat: '문화', label: '문화' },
  { slug: '운동', cat: '운동', label: '운동' },
  { slug: '사진관', cat: '사진관', label: '사진관' },
];
const SEO_CAT_BY_KEY = {};   // URL 입력(슬러그 또는 DB명) → {slug,cat,label}
const SEO_CAT_BY_DBCAT = {}; // DB category → {slug,cat,label}
for (const c of SEO_CAT_LIST) { SEO_CAT_BY_KEY[c.slug] = c; SEO_CAT_BY_KEY[c.cat] = c; SEO_CAT_BY_DBCAT[c.cat] = c; }
function seoEsc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function seoToday() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
function sigunguOf(addr) {
  const all = String(addr || '').match(/[가-힣]+(?:시|군|구)/g) || [];
  const spec = all.filter(t => !/(광역시|특별시|특별자치시|특별자치도|도)$/.test(t));
  return spec.length ? spec[spec.length - 1] : '';
}
function seoNotFound() { return '<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>찾을 수 없음 | 무협맵</title><meta name="robots" content="noindex"></head><body><p>페이지를 찾을 수 없어요. <a href="https://muhyeop.com/">무협맵 홈</a></p></body></html>'; }
function seoPage({ title, desc, canonical, bodyHtml, jsonld, noindex }) {
  return `<!doctype html><html lang="ko"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${seoEsc(title)}</title>
<meta name="description" content="${seoEsc(desc)}">
${noindex ? '<meta name="robots" content="noindex,follow">\n' : ''}<link rel="canonical" href="${seoEsc(canonical)}">
<meta property="og:title" content="${seoEsc(title)}"><meta property="og:description" content="${seoEsc(desc)}"><meta property="og:type" content="website"><meta property="og:url" content="${seoEsc(canonical)}">
${jsonld ? `<script type="application/ld+json">${jsonld.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}</script>` : ''}
<style>
:root{--red:#e82a2d;--ink:#1a1a1a;--sub:#6b6b70;--muted:#9a9aa0;--line:#ececef;--bg:#f6f6f8;--card:#fff;--link:#1a56db}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Pretendard',sans-serif;max-width:600px;margin:0 auto;padding:0 16px 56px;color:var(--ink);line-height:1.6;background:var(--bg);-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
.top{display:flex;align-items:center;gap:7px;padding:15px 2px;position:sticky;top:0;background:var(--bg);z-index:3}
.brand{display:inline-flex;align-items:center;gap:6px;font-weight:800;font-size:18px;color:var(--red);letter-spacing:-.02em}
.brand .dot{width:19px;height:19px;border-radius:50%;background:var(--red);display:inline-flex;align-items:center;justify-content:center;color:#fff;font-size:11px;font-weight:900}
h1{font-size:25px;line-height:1.28;margin:6px 0 8px;letter-spacing:-.02em;font-weight:800}
.addr{color:var(--sub);font-size:14px;margin:0 0 10px;display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.cat{display:inline-block;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:3px 11px;font-size:12.5px;color:var(--sub);font-weight:600}
h2{font-size:13px;color:var(--muted);font-weight:800;margin:30px 0 11px;letter-spacing:.02em;text-transform:none}
ul{padding:0;margin:0;list-style:none;display:flex;flex-direction:column;gap:9px}
li{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:13px 15px;line-height:1.55;font-size:14.5px}
a{color:var(--link);text-decoration:none}
.tag{display:inline-block;background:#fff1f1;color:var(--red);border-radius:7px;padding:2px 8px;font-size:11.5px;font-weight:800;margin-right:6px;vertical-align:1px}
.muted{color:var(--muted);font-size:13px}
.cta{display:flex;align-items:center;justify-content:center;gap:7px;margin:4px 0 6px;background:var(--red);color:#fff;padding:16px 20px;border-radius:15px;font-weight:800;font-size:16.5px;box-shadow:0 7px 20px rgba(232,42,45,.26);transition:transform .12s ease,box-shadow .12s ease}
.cta:active{transform:translateY(1px);box-shadow:0 4px 12px rgba(232,42,45,.22)}
.cta-note{text-align:center;color:var(--muted);font-size:12.5px;margin:0 0 4px}
.hook{display:inline-block;background:#fff1f1;color:var(--red);border:1px solid #ffd7d7;border-radius:11px;padding:8px 13px;font-size:13.5px;font-weight:700;margin:2px 0 13px}
.hook b{font-weight:900}
.hook.alt{background:#eef3ff;color:#1a56db;border-color:#d6e2ff}
.camp li{display:flex;flex-direction:column;gap:7px}
.camp-top{display:flex;align-items:center;gap:8px}
.dday{margin-left:auto;font-size:12px;font-weight:800;color:var(--sub);background:#f0f0f3;border-radius:7px;padding:2px 9px;white-space:nowrap}
.dday.hot{background:#fff1f1;color:var(--red)}
.camp-txt{font-size:14px;color:var(--ink);line-height:1.5}
.revs li{display:flex;gap:12px;align-items:flex-start}
.rv-thumb{width:62px;height:62px;border-radius:12px;object-fit:cover;flex:0 0 62px;background:#f0f0f3}
.rv-thumb.rv-fb{object-fit:contain;padding:3px;background:#ffeef0}
.rv-body{display:flex;flex-direction:column;gap:3px;min-width:0}
.rv-t{font-weight:700;font-size:14.5px;line-height:1.4;color:var(--ink)}
.rv-ex{font-size:12.5px;color:var(--sub);line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin:1px 0 2px}
.rv-meta{font-size:12.5px;color:var(--muted)}
.rv-meta a{color:var(--red);font-weight:800}
.more{display:inline-block;margin-top:15px;font-weight:700;font-size:14.5px}
.band{margin:34px 0 4px;background:linear-gradient(160deg,#2a1218,#140a0c 72%);border:1px solid #3a2026;border-radius:20px;padding:22px 18px 20px;text-align:center}
.mascot{width:104px;height:104px;border-radius:50%;margin-bottom:6px;object-fit:contain;box-shadow:0 0 0 1px rgba(255,255,255,.04)}
.band h3{margin:4px 0 5px;font-size:18px;font-weight:800;letter-spacing:-.01em;color:#fff}
.band p{margin:0 0 15px;color:#e7cfd3;font-size:13.5px}
.foot{margin-top:38px;padding-top:20px;border-top:1px solid var(--line);color:var(--muted);font-size:12.5px;line-height:1.65}
.foot a{color:var(--sub);font-weight:700}
@media (prefers-color-scheme:dark){:root{--ink:#ededf0;--sub:#b4b4ba;--muted:#88888f;--line:#2b2b30;--bg:#141416;--card:#1e1e22;--link:#79a9ff}.cat{background:var(--card)}.tag{background:#3a1618}.hook{background:#3a1618;border-color:#5a2226}.hook.alt{background:#17233f;border-color:#2a3d63}.dday{background:#2b2b30}.rv-thumb{background:#2b2b30}.rv-thumb.rv-fb{background:#3a1618}}
</style>
</head><body>
<header class="top"><a class="brand" href="/"><span class="dot">무</span>무협맵</a></header>
<main>${bodyHtml}</main>
<footer class="foot">무협맵은 리뷰노트·디너의여왕·강남맛집·레뷰·미블 등 여러 체험단·협찬 플랫폼 정보를 지도 한곳에 모아 보여주는 서비스입니다. 신청은 각 플랫폼에서 진행됩니다. · <a href="/">무협맵 홈 →</a></footer>
</body></html>`;
}
async function renderSeo(req, res, db) {
  const type = req.query.seo;
  const today = seoToday();
  const activeSub = "EXISTS(SELECT 1 FROM campaigns c WHERE c.place_id=p.id AND COALESCE(c.hidden,0)=0 AND (c.deadline='' OR c.deadline IS NULL OR c.deadline>=?))";
  const reviewSub = "EXISTS(SELECT 1 FROM reviews r WHERE r.place_id=p.id AND COALESCE(r.hidden,0)=0)";

  if (type === 'sitemap') {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=172800');
    // 매장별 최신 후기 등록일(rev_last)을 lastmod로 → 새 후기 올라오면 구글이 그 매장 페이지를 더 빨리 재크롤.
    //  후기 없는(활성 협찬만) 매장은 lastmod 생략(구글 크롤 휴리스틱에 맡김). idx_reviews_place_id(place_id,hidden,id)로 매장당 소량 스캔.
    const rows = (await db.execute({ sql: `SELECT p.id, p.address, p.category, (${activeSub}) AS is_active, (SELECT MAX(r.created_at) FROM reviews r WHERE r.place_id=p.id AND COALESCE(r.hidden,0)=0) AS rev_last FROM places p WHERE COALESCE(p.hidden,0)=0 AND ((${activeSub}) OR (${reviewSub}))`, args: [today, today] })).rows;
    const regions = new Set();
    const catPair = {};  // "지역\u0000슬러그" → 활성 매장수 (롱테일 /r/{지역}/{업종})
    for (const r of rows) {
      const sg = sigunguOf(r.address); if (!sg) continue;
      regions.add(sg);
      if (r.is_active) { const ci = SEO_CAT_BY_DBCAT[r.category]; if (ci) { const k = sg + '\u0000' + ci.slug; catPair[k] = (catPair[k] || 0) + 1; } }
    }
    // 활성 3곳 이상 조합만(얇은·noindex 페이지는 사이트맵 제외)
    const catPairUrls = Object.entries(catPair).filter(([, c]) => c >= 3).map(([k]) => { const [sg, slug] = k.split('\u0000'); return `<url><loc>${SEO_BASE}/r/${encodeURIComponent(sg)}/${encodeURIComponent(slug)}</loc><changefreq>daily</changefreq></url>`; });
    const urls = ['/', '/privacy.html', '/terms.html'].map(u => `<url><loc>${SEO_BASE}${u}</loc></url>`)
      .concat([...regions].map(rg => `<url><loc>${SEO_BASE}/r/${encodeURIComponent(rg)}</loc><changefreq>daily</changefreq></url>`))
      .concat(catPairUrls)
      .concat(rows.map(r => `<url><loc>${SEO_BASE}/p/${r.id}</loc>${r.rev_last ? `<lastmod>${String(r.rev_last).slice(0, 10)}</lastmod>` : ''}</url>`));
    res.status(200).send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`);
    return;
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=172800');

  if (type === 'region') {
    const region = String(req.query.region || '').slice(0, 20);
    if (!region) { res.status(404).send(seoNotFound()); return; }
    // 지역×카테고리 롱테일(/r/{지역}/{업종}) — cat 있으면 업종 필터. 미지원 업종이면 404.
    const catKey = String(req.query.cat || '').slice(0, 20);
    const catInfo = catKey ? SEO_CAT_BY_KEY[catKey] : null;
    if (catKey && !catInfo) { res.status(404).send(seoNotFound()); return; }
    const catLabel = catInfo ? catInfo.label : '';
    const rows = (await db.execute({
      sql: `SELECT p.id,p.name,p.category,c.platform,c.deadline FROM campaigns c JOIN places p ON p.id=c.place_id
            WHERE COALESCE(p.hidden,0)=0 AND COALESCE(c.hidden,0)=0 AND p.address LIKE ?${catInfo ? ' AND p.category=?' : ''}
              AND (c.deadline='' OR c.deadline IS NULL OR c.deadline>=?)
            ORDER BY (c.deadline='' OR c.deadline IS NULL) ASC, c.deadline ASC LIMIT 150`,
      args: catInfo ? [`%${region}%`, catInfo.cat, today] : [`%${region}%`, today],
    })).rows;
    const seen = new Set(), items = [];
    for (const r of rows) { if (seen.has(r.id)) continue; seen.add(r.id); items.push(r); }
    const n = items.length;
    const kw = catInfo ? `${region} ${catLabel}` : region;
    const title = `${kw} 체험단·협찬${n ? ` ${n}곳` : ''} | 무협맵`;
    const desc = catInfo
      ? `${region}에서 모집 중인 ${catLabel} 무료 체험단·협찬 ${n}곳. ${region} ${catLabel} 협찬을 무협맵 지도에서 한눈에.`
      : `${region}에서 모집 중인 무료 체험단·협찬 ${n}곳. 맛집·카페·뷰티·숙박 등 ${region} 협찬을 무협맵 지도에서 한눈에.`;
    const canonical = catInfo ? `${SEO_BASE}/r/${encodeURIComponent(region)}/${encodeURIComponent(catInfo.slug)}` : `${SEO_BASE}/r/${encodeURIComponent(region)}`;
    const list = items.map(r => `<li><a href="${SEO_BASE}/p/${r.id}">${seoEsc(r.name)}</a> <span class="tag">${seoEsc(r.category || '기타')}</span>${r.platform ? `<span class="tag">${seoEsc(r.platform)}</span>` : ''}<span class="muted">${r.deadline ? ` ~${seoEsc(r.deadline)}` : ' 상시'}</span></li>`).join('');
    const jsonld = JSON.stringify({ '@context': 'https://schema.org', '@type': 'ItemList', name: `${kw} 체험단·협찬`, numberOfItems: n, itemListElement: items.slice(0, 30).map((r, i) => ({ '@type': 'ListItem', position: i + 1, url: `${SEO_BASE}/p/${r.id}`, name: r.name })) });
    // 같은 지역 업종별 네비(내부링크 — 롱테일 색인 확산)
    const catNav = `<h2>${seoEsc(region)} 업종별 체험단</h2><p class="muted"><a href="${SEO_BASE}/r/${encodeURIComponent(region)}" style="margin-right:10px">전체</a>`
      + SEO_CAT_LIST.filter(c => !catInfo || c.slug !== catInfo.slug).map(c => `<a href="${SEO_BASE}/r/${encodeURIComponent(region)}/${encodeURIComponent(c.slug)}" style="margin-right:10px">${c.label}</a>`).join('') + `</p>`;
    const body = `<h1>${seoEsc(kw)} 체험단·협찬</h1>
<p>${seoEsc(region)}에서 모집 중인 ${catInfo ? seoEsc(catLabel) + ' ' : ''}무료 협찬(체험단) ${n}곳을 모았어요. ${catInfo ? `${seoEsc(region)} ${seoEsc(catLabel)} 체험단을` : '내 주변 맛집·카페·뷰티·숙박 협찬을'} 지도에서 확인하세요.</p>
<a class="cta" href="${SEO_BASE}/">지도에서 보기 →</a>
${n ? `<h2>모집 중인 협찬</h2><ul>${list}</ul>` : `<p>지금은 ${catInfo ? seoEsc(kw) + ' ' : ''}모집 중인 협찬이 없어요. 지도에서 다른 ${catInfo ? '업종·' : ''}지역을 둘러보세요.</p>`}
${catNav}
<h2>다른 지역 체험단</h2><p class="muted">${SEO_HUB_REGIONS.filter(r => r !== region).map(r => `<a href="${SEO_BASE}/r/${encodeURIComponent(r)}" style="margin-right:10px">${r}</a>`).join('')}</p>`;
    // 모집 중 협찬 0곳인 지역(·업종) 페이지는 빈·유사 콘텐츠라 색인 제외(구글 '중복' 클러스터 방지). 협찬 뜨면 자동 재색인.
    res.status(200).send(seoPage({ title, desc, canonical, bodyHtml: body, jsonld, noindex: n === 0 }));
    return;
  }

  if (type === 'place') {
    const id = Number(req.query.id);
    if (!id) { res.status(404).send(seoNotFound()); return; }
    const p = (await db.execute({ sql: "SELECT * FROM places WHERE id=? AND COALESCE(hidden,0)=0", args: [id] })).rows[0];
    if (!p) { res.status(404).send(seoNotFound()); return; }
    const camps = (await db.execute({ sql: `SELECT platform,content,deadline FROM campaigns WHERE place_id=? AND COALESCE(hidden,0)=0 AND (deadline='' OR deadline IS NULL OR deadline>=?) ORDER BY (deadline='' OR deadline IS NULL) ASC, deadline ASC LIMIT 20`, args: [id, today] })).rows;
    const revs = (await db.execute({ sql: `SELECT url,title,author,thumbnail,excerpt FROM reviews WHERE place_id=? AND COALESCE(hidden,0)=0 ORDER BY id DESC LIMIT 20`, args: [id] })).rows;
    const cat = p.category || '기타';
    const title = `${p.name} 체험단·협찬·후기 | 무협맵`;
    const desc = `${p.name}(${p.address || ''}) 체험단·협찬 정보와 블로그 후기 ${revs.length}건. ${cat} 협찬을 무협맵 지도에서 확인하세요.`;
    const canonical = `${SEO_BASE}/p/${id}`;
    // 마감 D-day(KST). 상시=라벨 '상시', 3일 이내=hot 강조.
    const ddayOf = (dl) => {
      if (!dl) return { label: '상시', hot: false };
      const d = Math.round((Date.parse(dl + 'T00:00:00+09:00') - Date.parse(today + 'T00:00:00+09:00')) / 86400000);
      if (d <= 0) return { label: '오늘 마감', hot: true };
      return { label: `D-${d}`, hot: d <= 3 };
    };
    const campHtml = camps.length ? `<h2>진행 중인 협찬 ${camps.length}건</h2><ul class="camp">${camps.map(c => { const dd = ddayOf(c.deadline); return `<li><div class="camp-top">${c.platform ? `<span class="tag">${seoEsc(c.platform)}</span>` : ''}<span class="dday${dd.hot ? ' hot' : ''}">${dd.label}</span></div><div class="camp-txt">${seoEsc(c.content || '체험 제공')}</div></li>`; }).join('')}</ul>` : '';
    // 상단 후크(모집 건수·최임박 마감 / 없으면 후기 수) — 스크롤 전에 '지금 모집 중' 인지시켜 CTA 전환 유도.
    const soonDated = camps.filter(c => c.deadline);
    const hookHtml = camps.length
      ? `<div class="hook">🔥 지금 체험단 <b>${camps.length}건</b> 모집 중${soonDated.length ? ` · 마감 ${ddayOf(soonDated[0].deadline).label}` : ''}</div>`
      : (revs.length ? `<div class="hook alt">✍️ 방문 블로그 후기 <b>${revs.length}건</b></div>` : '');
    // 후기 제목을 '읽히는 본문 텍스트'로 노출(키워드=매장·지역·메뉴·'후기'/'체험단'이 블로그 제목에 응집) + 원문은 링크백(nofollow).
    //  예전엔 제목이 outbound nofollow 링크 anchor로만 있어 페이지 콘텐츠로 약했음 → 제목=콘텐츠, 링크는 '원문 보기'로 분리(SEO·공생).
    //  약관 제7조(후기=제목·발췌 요약 노출 이용허락)·개인정보처리방침 범위 내. 본문 전체·후기별 페이지는 만들지 않음(링크백 모델 유지).
    // 썸네일(네이버 blogthumb.pstatic.net)은 referer 핫링크 차단(muhyeop referer→403) → img에 referrerpolicy="no-referrer"로 referer 안 보내면 200.
    //  (페이지 전체 no-referrer는 금지 — '원문 보기' 클릭 referer를 무협맵으로 남겨 블로거 유입 크레딧 유지해야 함.) 깨지면 onerror로 캐릭터 폴백.
    const CH_FB = '/image/img_seo_char.png';
    const revHtml = revs.length ? `<h2>${seoEsc(p.name)} 블로그 후기 ${revs.length}건</h2><ul class="revs">${revs.map(r => {
      const th = r.thumbnail ? seoEsc(r.thumbnail) : CH_FB;
      // 발췌 스니펫(§28 인용·약관 제7조 범위): 짧게만(≤120자) + CSS 2줄 클램프. 원문은 '원문 보기' 링크백 유지. 본문 전체 복제 아님.
      let ex = r.excerpt ? String(r.excerpt).replace(/\s+/g, ' ').trim() : '';
      if (ex.length > 120) ex = ex.slice(0, 120) + '…';
      const exHtml = ex ? `<span class="rv-ex">${seoEsc(ex)}</span>` : '';
      return `<li><img class="rv-thumb" src="${th}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${CH_FB}';this.classList.add('rv-fb')"><div class="rv-body"><span class="rv-t">${seoEsc(r.title || (p.name + ' 방문 후기'))}</span>${exHtml}<span class="rv-meta">${r.author ? `${seoEsc(r.author)} · ` : ''}<a href="${seoEsc(r.url)}" rel="nofollow">원문 보기 →</a></span></div></li>`;
    }).join('')}</ul>` : '';
    const jo = { '@context': 'https://schema.org', '@type': 'LocalBusiness', name: p.name };
    if (p.address) jo.address = p.address;
    // ⚠️ Review 구조화 데이터 제거(2026-11-26): 무협맵 후기는 별점(평점)이 없어, schema Review를
    //  reviewRating/aggregateRating 없이 내보내면 구글 서치콘솔이 '심각 문제'로 플래그(리뷰 리치스니펫 제외).
    //  평점 조작은 정책 위반이라 불가 → Review JSON-LD 자체를 빼고, 블로그 링크백은 HTML(revHtml, rel=nofollow)로만 유지.
    // 지역 페이지로 내부 링크(SEO): 매장→소속 시군구 랜딩. 고아(orphan)였던 /r/ 페이지에 내부링크를 꽂아
    //  구글 발견·색인·권위 전달을 높인다(매장 수만 페이지가 지역 페이지를 가리킴).
    const region = sigunguOf(p.address);
    const regionLink = region ? `<a class="more" href="${SEO_BASE}/r/${encodeURIComponent(region)}">${seoEsc(region)} 체험단·협찬 더 보기 →</a>` : '';
    const body = `<h1>${seoEsc(p.name)}</h1>
${hookHtml}
<p class="addr">📍 ${seoEsc(p.address || '')}${cat ? ` <span class="cat">${seoEsc(cat)}</span>` : ''}</p>
<a class="cta" href="${SEO_BASE}/?place=${id}">🗺️ 지도에서 이 매장 체험단 보기</a>
<p class="cta-note">설치 없이 바로 · 내 주변 무료 체험단도 한눈에</p>
${campHtml}${revHtml}
${(!camps.length && !revs.length) ? '<p class="muted">아직 등록된 협찬·후기가 없어요.</p>' : ''}
${regionLink}
<div class="band">
<img class="mascot" src="/image/img_seo_char.png" alt="무협맵 캐릭터" width="84" height="84" loading="lazy">
<h3>내 주변 무료 체험단, 지도로 찾기</h3>
<p>전국 체험단·협찬을 지도 한 곳에서 — 무협맵</p>
<a class="cta" href="${SEO_BASE}/">🗺️ 지도에서 체험단 찾기</a>
</div>`;
    // 활성 협찬·후기 둘 다 없는 빈 매장 페이지는 거의 동일한 보일러플레이트라 구글이 '중복'으로 묶음 → 색인 제외
    //  (noindex,follow). 삭제가 아니라 색인만 빼는 거라 URL 유지 + 나중에 협찬/후기 생기면 자동 재색인.
    const thin = !camps.length && !revs.length;
    res.status(200).send(seoPage({ title, desc, canonical, bodyHtml: body, jsonld: JSON.stringify(jo), noindex: thin }));
    return;
  }
  res.status(404).send(seoNotFound());
}

module.exports = async function handler(req, res) {
  const db = getDb();
  try {
    await db.execute("ALTER TABLE places ADD COLUMN hidden INTEGER DEFAULT 0");
  } catch (e) {
    // 컬럼이 이미 있으면 무시
  }
  try {
    await db.execute("ALTER TABLE places ADD COLUMN founder_user_id INTEGER REFERENCES users(id)");
  } catch (e) {
    // 컬럼이 이미 있으면 무시
  }
  try {
    // 음식점 세부 핀(치킨·피자·고기·분식·술집) 지도 글리프용. 네이버 세부 카테고리에서 파생(backfill).
    await db.execute("ALTER TABLE places ADD COLUMN food_subtype TEXT");
  } catch (e) {
    // 컬럼이 이미 있으면 무시
  }

  // ===== SEO 서버렌더 페이지(지역/매장/사이트맵) — 크롤러용, 공개 GET =====
  if (req.query.seo !== undefined) {
    if (req.method !== 'GET') { res.status(405).end(); return; }
    try { return await renderSeo(req, res, db); }
    catch (e) { res.status(500).send('error'); return; }
  }

  // ===== 사이트 방문 집계 (?visit=1 기록 / ?visit=stats 조회) — 함수 12개 제한 때문에 places.js에 합침 =====
  if (req.query.visit !== undefined) {
    // 기록: 공개 페이지 로드 시 POST ?visit=1 (fire-and-forget). PV=총 방문, UV=IP+일 중복제거. fail-open.
    if (req.method === 'POST' && req.query.visit === '1') {
      try {
        await ensureSiteVisitTables(db);
        const day = kstDay();
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        if (EXCLUDED_VISIT_IPS.has(ip)) return res.status(200).json({ ok: true, excluded: true }); // 운영자 본인 접속은 집계 제외
        await db.execute({ sql: "INSERT INTO site_daily (visit_date, pv, uv) VALUES (?, 1, 0) ON CONFLICT(visit_date) DO UPDATE SET pv = pv + 1", args: [day] });
        const ins = await db.execute({ sql: "INSERT OR IGNORE INTO site_visitor (visit_date, visitor_key) VALUES (?, ?)", args: [day, ip] });
        if (ins.rowsAffected > 0) {
          await db.execute({ sql: "UPDATE site_daily SET uv = uv + 1 WHERE visit_date = ?", args: [day] });
        }
        // 공유 링크의 명시적 채널(?ref=)이 있으면 우선(카톡 등 referrer 미전달 유입 정확 추적), 없으면 referrer로 분류.
        const refKey = normalizeSrc(req.body && req.body.src) || classifyReferrer(req.body && req.body.ref);
        if (refKey) {
          await db.execute({ sql: "INSERT INTO site_referrer (ref, cnt) VALUES (?, 1) ON CONFLICT(ref) DO UPDATE SET cnt = cnt + 1", args: [refKey] });
          await db.execute({ sql: "INSERT INTO site_referrer_daily (visit_date, ref, cnt) VALUES (?, ?, 1) ON CONFLICT(visit_date, ref) DO UPDATE SET cnt = cnt + 1", args: [day, refKey] });
        }
        // 접속 환경(ios/android/app/mweb/pcweb) 일자별 집계 — 값이 이상하면 pcweb로 폴백
        // 'app'은 iOS/안드 미구분 구버전 앱 호환(신버전은 ios/android로 세분)
        const plat = ({ ios: 'ios', android: 'android', app: 'app', mweb: 'mweb', pcweb: 'pcweb' })[String(req.body && req.body.platform)] || 'pcweb';
        await db.execute({ sql: "INSERT INTO site_platform_daily (visit_date, platform, cnt) VALUES (?, ?, 1) ON CONFLICT(visit_date, platform) DO UPDATE SET cnt = cnt + 1", args: [day, plat] });
      } catch (e) { /* 집계 실패는 무시 */ }
      return res.status(200).json({ ok: true });
    }
    // 체류시간 기록: 이탈 시 sendBeacon POST ?visit=dwell {dwell:초}. 일별 dwell_sum/dwell_count 누적(평균 산출용). fail-open.
    if (req.method === 'POST' && req.query.visit === 'dwell') {
      try {
        await ensureSiteVisitTables(db);
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        if (EXCLUDED_VISIT_IPS.has(ip)) return res.status(200).json({ ok: true, excluded: true }); // 운영자 본인 접속은 체류시간 집계 제외
        const day = kstDay();
        let sec = Math.round(Number(req.body && req.body.dwell) || 0);
        if (sec > 0) {
          if (sec > 1800) sec = 1800; // 30분 상한(백그라운드 방치 등 이상치 컷)
          await db.execute({ sql: "INSERT INTO site_daily (visit_date, pv, uv, dwell_sum, dwell_count) VALUES (?, 0, 0, ?, 1) ON CONFLICT(visit_date) DO UPDATE SET dwell_sum = dwell_sum + ?, dwell_count = dwell_count + 1", args: [day, sec, sec] });
        }
      } catch (e) { /* 무시 */ }
      return res.status(200).json({ ok: true });
    }
    // GNB 탭 클릭 기록: 탭 전환 시 POST ?visit=gnb&tab=home|places|favorites|community|my (fire-and-forget). 일별 탭 클릭수 누적.
    if (req.method === 'POST' && req.query.visit === 'gnb') {
      try {
        await ensureSiteVisitTables(db);
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        if (EXCLUDED_VISIT_IPS.has(ip)) return res.status(200).json({ ok: true, excluded: true }); // 운영자 본인 클릭 제외
        const tab = String(req.query.tab || '');
        if (['home', 'places', 'favorites', 'community', 'my'].includes(tab)) {
          await db.execute({ sql: "INSERT INTO gnb_daily (visit_date, tab, cnt) VALUES (?, ?, 1) ON CONFLICT(visit_date, tab) DO UPDATE SET cnt = cnt + 1", args: [kstDay(), tab] });
        }
      } catch (e) { /* 무시 */ }
      return res.status(200).json({ ok: true });
    }

    // 커뮤니티 세그먼트 조회 기록: POST ?visit=cmseg&seg=seoichu|feed|myreviews (fire-and-forget). 일별 세그 조회수 누적.
    if (req.method === 'POST' && req.query.visit === 'cmseg') {
      try {
        await ensureSiteVisitTables(db);
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        if (EXCLUDED_VISIT_IPS.has(ip)) return res.status(200).json({ ok: true, excluded: true }); // 운영자 본인 제외
        const seg = String(req.query.seg || '');
        if (['seoichu', 'feed', 'myreviews'].includes(seg)) {
          await db.execute({ sql: "INSERT INTO cmseg_daily (visit_date, seg, cnt) VALUES (?, ?, 1) ON CONFLICT(visit_date, seg) DO UPDATE SET cnt = cnt + 1", args: [kstDay(), seg] });
        }
      } catch (e) { /* 무시 */ }
      return res.status(200).json({ ok: true });
    }

    // 이 달의 후기왕 진입 클릭 기록: POST ?visit=reviewking (openReviewKing에서 fire-and-forget). 일별 클릭수 누적.
    if (req.method === 'POST' && req.query.visit === 'reviewking') {
      try {
        await ensureSiteVisitTables(db);
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        if (EXCLUDED_VISIT_IPS.has(ip)) return res.status(200).json({ ok: true, excluded: true }); // 운영자 본인 클릭 제외
        await db.execute({ sql: "INSERT INTO reviewking_daily (visit_date, cnt) VALUES (?, 1) ON CONFLICT(visit_date) DO UPDATE SET cnt = cnt + 1", args: [kstDay()] });
      } catch (e) { /* 무시 */ }
      return res.status(200).json({ ok: true });
    }

    // 핀 보기 모드 집계: POST ?visit=pinmode&mode=category|platform (부팅 시 현재 모드 1회, fire-and-forget).
    // 유저가 어느 모드로 매장을 찾나. IP+일자+모드 중복제거(pinmode_visitor 신규일 때만 pinmode_daily +1) → cnt=고유 유저 수.
    if (req.method === 'POST' && req.query.visit === 'pinmode') {
      try {
        await ensureSiteVisitTables(db);
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        if (EXCLUDED_VISIT_IPS.has(ip)) return res.status(200).json({ ok: true, excluded: true }); // 운영자 본인 제외
        const mode = String(req.query.mode || '');
        if (['category', 'platform'].includes(mode)) {
          const day = kstDay();
          const ins = await db.execute({ sql: "INSERT OR IGNORE INTO pinmode_visitor (visit_date, mode, visitor_key) VALUES (?, ?, ?)", args: [day, mode, ip] });
          if (ins.rowsAffected > 0) {
            await db.execute({ sql: "INSERT INTO pinmode_daily (visit_date, mode, cnt) VALUES (?, ?, 1) ON CONFLICT(visit_date, mode) DO UPDATE SET cnt = cnt + 1", args: [day, mode] });
          }
        }
      } catch (e) { /* 무시 */ }
      return res.status(200).json({ ok: true });
    }

    // 지도 검색창 사용 집계: POST ?visit=search {q:검색어} (searchRegion에서 fire-and-forget, 운영자 IP 제외).
    //  일별 검색 횟수(search_daily) + 최근 검색어 로그(search_log, 최근 500건만 유지). 빈 검색은 클라에서 이미 제외.
    if (req.method === 'POST' && req.query.visit === 'search') {
      try {
        await ensureSiteVisitTables(db);
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        if (EXCLUDED_VISIT_IPS.has(ip)) return res.status(200).json({ ok: true, excluded: true }); // 운영자 본인 검색 제외
        const q = String((req.body && req.body.q) || '').trim().slice(0, 60);
        if (req.query.zero === '1') {
          // 결과 0건: 시작 핑이 이미 search_daily/search_log에 기록했으므로 여기선 '0건'만 별도 집계(이중카운트 X).
          await db.execute({ sql: "INSERT INTO search_zero_daily (visit_date, cnt) VALUES (?, 1) ON CONFLICT(visit_date) DO UPDATE SET cnt = cnt + 1", args: [kstDay()] });
          if (q) {
            await db.execute({ sql: "INSERT INTO search_zero_log (term) VALUES (?)", args: [q] });
            if (Math.random() < 0.05) { try { await db.execute("DELETE FROM search_zero_log WHERE id <= (SELECT MAX(id) - 500 FROM search_zero_log)"); } catch (e) {} }
          }
          return res.status(200).json({ ok: true });
        }
        await db.execute({ sql: "INSERT INTO search_daily (visit_date, cnt) VALUES (?, 1) ON CONFLICT(visit_date) DO UPDATE SET cnt = cnt + 1", args: [kstDay()] });
        if (q) {
          await db.execute({ sql: "INSERT INTO search_log (term) VALUES (?)", args: [q] });
          // 로그 무한증가 방지: 가끔(5%) 최근 500건만 남기고 정리
          if (Math.random() < 0.05) { try { await db.execute("DELETE FROM search_log WHERE id <= (SELECT MAX(id) - 500 FROM search_log)"); } catch (e) {} }
        }
      } catch (e) { /* 무시 */ }
      return res.status(200).json({ ok: true });
    }

    // 모바일웹 앱 설치 팝업 집계: POST ?visit=appinstall&action=show|install (운영자 IP 제외)
    if (req.method === 'POST' && req.query.visit === 'appinstall') {
      try {
        await ensureSiteVisitTables(db);
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        if (EXCLUDED_VISIT_IPS.has(ip)) return res.status(200).json({ ok: true, excluded: true });
        const action = String(req.query.action || '');
        if (['show', 'install', 'dismiss'].includes(action)) {
          await db.execute({ sql: "INSERT INTO app_install_daily (visit_date, action, cnt) VALUES (?, ?, 1) ON CONFLICT(visit_date, action) DO UPDATE SET cnt = cnt + 1", args: [kstDay(), action] });
        }
      } catch (e) { /* 무시 */ }
      return res.status(200).json({ ok: true });
    }
    // 조회: 어드민 대시보드 GET ?visit=stats[&period=day|week|month]
    if (req.method === 'GET' && req.query.visit === 'stats') {
      if (!requireAdminOrOperator(req, res)) return;  // 앱 내 운영자 대시보드도 읽기 허용(집계만)
      const vsPeriod = req.query.period === 'week' ? 'week' : req.query.period === 'month' ? 'month' : 'day';
      if (_visitStatsCache[vsPeriod] && Date.now() - _visitStatsCache[vsPeriod].at < VISIT_STATS_TTL) return res.status(200).json(_visitStatsCache[vsPeriod].data);
      const vsCached = await getCachedBlob(db, 'visitstats:' + vsPeriod, VISIT_STATS_TTL);
      if (vsCached) { _visitStatsCache[vsPeriod] = { at: Date.now(), data: vsCached }; return res.status(200).json(vsCached); }
      try {
      await ensureSiteVisitTables(db);
      const day = kstDay();
      const today = (await db.execute({ sql: "SELECT pv, uv, dwell_sum, dwell_count FROM site_daily WHERE visit_date = ?", args: [day] })).rows[0] || {};
      const total = (await db.execute("SELECT COALESCE(SUM(pv),0) AS pv, COALESCE(SUM(uv),0) AS uv FROM site_daily")).rows[0] || {};
      const dwellAvg = (r) => { const c = Number(r.dwell_count || 0); return c > 0 ? Math.round(Number(r.dwell_sum || 0) / c) : 0; };

      // 당일 재방문 회원 수 = 오늘(KST) 방문한 '기존' 회원 수(당일 가입자 제외).
      // user_visits.visit_date=KST 날짜, users.created_at=UTC → date(created_at,'+9 hours')로 KST 가입일 비교.
      let todayMemberReturning = 0;
      try {
        await db.execute("CREATE TABLE IF NOT EXISTS user_visits (user_id INTEGER NOT NULL, visit_date TEXT NOT NULL, UNIQUE(user_id, visit_date))");
        const mr = (await db.execute({
          sql: "SELECT COUNT(*) AS n FROM user_visits uv JOIN users u ON u.id = uv.user_id WHERE uv.visit_date = ? AND date(u.created_at, '+9 hours') <> ?",
          args: [day, day]
        })).rows[0] || {};
        todayMemberReturning = Number(mr.n || 0);
      } catch (e) {}
      // 어제 재방문 회원 수 — 운영자 대시보드 리텐션 히어로의 전일 대비(델타)·'어제 N명' 푸터용.
      let yesterdayMemberReturning = 0;
      try {
        const yday = new Date(Date.now() + 9 * 3600 * 1000 - 86400000).toISOString().slice(0, 10);
        const mr2 = (await db.execute({
          sql: "SELECT COUNT(*) AS n FROM user_visits uv JOIN users u ON u.id = uv.user_id WHERE uv.visit_date = ? AND date(u.created_at, '+9 hours') <> ?",
          args: [yday, yday]
        })).rows[0] || {};
        yesterdayMemberReturning = Number(mr2.n || 0);
      } catch (e) {}

      // 오늘 방문한 로그인 회원 수(당일 가입 포함) → 비회원 추정 = UV − 로그인회원.
      // ⚠️ 추정치: UV는 IP+일 기준이라 오차 있고, '회원이 로그아웃 상태로 방문'은 비회원에 섞임.
      let todayMemberTotal = 0;
      try {
        const mt = (await db.execute({ sql: "SELECT COUNT(*) AS n FROM user_visits WHERE visit_date = ?", args: [day] })).rows[0] || {};
        todayMemberTotal = Number(mt.n || 0);
      } catch (e) {}
      const todayNonMemberEst = Math.max(0, Number(today.uv || 0) - todayMemberTotal);

      // 기간별 시계열: PV=SUM(pv)(site_daily), UV=COUNT(DISTINCT visitor_key)(site_visitor, 기간 내 진짜 고유)
      const period = req.query.period === 'week' ? 'week' : req.query.period === 'month' ? 'month' : 'day';
      let series;
      if (period === 'day') {
        const rows = (await db.execute("SELECT visit_date AS k, pv, uv, dwell_sum, dwell_count FROM site_daily ORDER BY visit_date DESC LIMIT 14")).rows;
        series = rows.map(r => ({ label: String(r.k).slice(5), pv: Number(r.pv || 0), uv: Number(r.uv || 0), dwell: dwellAvg(r) })).reverse();
      } else {
        const keyExpr = period === 'week' ? "strftime('%Y-%W', visit_date)" : "substr(visit_date,1,7)";
        const pvRows = (await db.execute(`SELECT ${keyExpr} AS k, SUM(pv) AS pv, MIN(visit_date) AS mind FROM site_daily GROUP BY k ORDER BY k DESC LIMIT 12`)).rows;
        const uvRows = (await db.execute(`SELECT ${keyExpr} AS k, COUNT(DISTINCT visitor_key) AS uv FROM site_visitor GROUP BY k`)).rows;
        const uvMap = {}; uvRows.forEach(r => { uvMap[r.k] = Number(r.uv || 0); });
        series = pvRows.map(r => ({
          label: period === 'month' ? (String(r.k).slice(5) + '월') : (String(r.mind || '').slice(5) + '~'),
          pv: Number(r.pv || 0), uv: uvMap[r.k] || 0
        })).reverse();
      }
      const refRows = (await db.execute("SELECT ref, cnt FROM site_referrer ORDER BY cnt DESC LIMIT 8")).rows;
      // 오늘 유입경로(채널별) — "오늘 방문자 어디서 왔나"
      const todayRefRows = (await db.execute({ sql: "SELECT ref, cnt FROM site_referrer_daily WHERE visit_date = ? ORDER BY cnt DESC", args: [day] })).rows;
      // 최근 14일 일별 유입경로 — 날짜×채널 매트릭스(블로그/카톡 올린 날 효과 확인용)
      const since = new Date(Date.now() + 9 * 3600 * 1000 - 13 * 86400 * 1000).toISOString().slice(0, 10);
      const rdRows = (await db.execute({ sql: "SELECT visit_date AS d, ref, cnt FROM site_referrer_daily WHERE visit_date >= ? ORDER BY visit_date DESC", args: [since] })).rows;
      const rdMap = {};
      rdRows.forEach(r => { (rdMap[r.d] = rdMap[r.d] || {})[r.ref] = Number(r.cnt || 0); });
      const referrerDaily = Object.keys(rdMap).sort().reverse().map(d => ({ date: d, channels: rdMap[d] }));
      // 접속 환경(app/mweb/pcweb): 오늘 + 최근 14일 날짜×환경
      const todayPlatRows = (await db.execute({ sql: "SELECT platform, cnt FROM site_platform_daily WHERE visit_date = ? ORDER BY cnt DESC", args: [day] })).rows;
      const pdRows = (await db.execute({ sql: "SELECT visit_date AS d, platform, cnt FROM site_platform_daily WHERE visit_date >= ? ORDER BY visit_date DESC", args: [since] })).rows;
      const pdMap = {};
      pdRows.forEach(r => { (pdMap[r.d] = pdMap[r.d] || {})[r.platform] = Number(r.cnt || 0); });
      const platformDaily = Object.keys(pdMap).sort().reverse().map(d => ({ date: d, platforms: pdMap[d] }));
      // 이웃추가(서이추) 게시글 수 — 전체(테이블 미생성 시 0)
      let seoichuCount = 0;
      try {
        const sc = (await db.execute("SELECT COUNT(*) AS n FROM seoichu_posts")).rows[0] || {};
        seoichuCount = Number(sc.n || 0);
      } catch (e) {}
      // GNB 탭 클릭(오늘 + 누적) — 탭별 몇 번 눌렸나(홈/내장소/커뮤니티/MY)
      const gnbToday = {}, gnbTotal = {};
      try {
        (await db.execute({ sql: "SELECT tab, cnt FROM gnb_daily WHERE visit_date = ?", args: [day] })).rows.forEach(r => { gnbToday[r.tab] = Number(r.cnt || 0); });
        (await db.execute("SELECT tab, SUM(cnt) AS cnt FROM gnb_daily GROUP BY tab")).rows.forEach(r => { gnbTotal[r.tab] = Number(r.cnt || 0); });
      } catch (e) {}
      // 커뮤니티 세그먼트 조회(오늘 + 누적) — 수다방/후기/내후기 중 뭘 많이 보나
      const cmSegToday = {}, cmSegTotal = {};
      try {
        (await db.execute({ sql: "SELECT seg, cnt FROM cmseg_daily WHERE visit_date = ?", args: [day] })).rows.forEach(r => { cmSegToday[r.seg] = Number(r.cnt || 0); });
        (await db.execute("SELECT seg, SUM(cnt) AS cnt FROM cmseg_daily GROUP BY seg")).rows.forEach(r => { cmSegTotal[r.seg] = Number(r.cnt || 0); });
      } catch (e) {}
      // 지도 검색: 오늘/누적 횟수 + 최근 검색어 태그(최근 100건 내 중복 묶어 최신순)
      let searchToday = 0, searchTotal = 0, recentSearches = [];
      try {
        searchToday = Number(((await db.execute({ sql: "SELECT cnt FROM search_daily WHERE visit_date = ?", args: [day] })).rows[0] || {}).cnt || 0);
        searchTotal = Number(((await db.execute("SELECT COALESCE(SUM(cnt),0) AS n FROM search_daily")).rows[0] || {}).n || 0);
        const srows = (await db.execute("SELECT term, COUNT(*) AS cnt, MAX(id) AS mx FROM (SELECT id, term FROM search_log ORDER BY id DESC LIMIT 100) GROUP BY term ORDER BY mx DESC")).rows;
        recentSearches = srows.map(r => ({ term: r.term, cnt: Number(r.cnt || 0) }));
      } catch (e) {}
      // 결과 0건 검색: 오늘/누적 + 최근 0건 검색어 태그(데이터/지역 공백 신호)
      let searchZeroToday = 0, searchZeroTotal = 0, recentZeroSearches = [];
      try {
        searchZeroToday = Number(((await db.execute({ sql: "SELECT cnt FROM search_zero_daily WHERE visit_date = ?", args: [day] })).rows[0] || {}).cnt || 0);
        searchZeroTotal = Number(((await db.execute("SELECT COALESCE(SUM(cnt),0) AS n FROM search_zero_daily")).rows[0] || {}).n || 0);
        const zrows = (await db.execute("SELECT term, COUNT(*) AS cnt, MAX(id) AS mx FROM (SELECT id, term FROM search_zero_log ORDER BY id DESC LIMIT 100) GROUP BY term ORDER BY mx DESC")).rows;
        recentZeroSearches = zrows.map(r => ({ term: r.term, cnt: Number(r.cnt || 0) }));
      } catch (e) {}
      // 이 달의 후기왕 진입 클릭: 오늘/누적(단일 카운터)
      let reviewkingToday = 0, reviewkingTotal = 0;
      try {
        reviewkingToday = Number(((await db.execute({ sql: "SELECT cnt FROM reviewking_daily WHERE visit_date = ?", args: [day] })).rows[0] || {}).cnt || 0);
        reviewkingTotal = Number(((await db.execute("SELECT COALESCE(SUM(cnt),0) AS n FROM reviewking_daily")).rows[0] || {}).n || 0);
      } catch (e) {}
      // 핀 보기 모드(카테고리/플랫폼) 오늘+누적 고유 유저 수
      const pinModeToday = { category: 0, platform: 0 }, pinModeTotal = { category: 0, platform: 0 };
      try {
        (await db.execute({ sql: "SELECT mode, cnt FROM pinmode_daily WHERE visit_date = ?", args: [day] })).rows.forEach(r => { pinModeToday[r.mode] = Number(r.cnt || 0); });
        (await db.execute("SELECT mode, SUM(cnt) AS cnt FROM pinmode_daily GROUP BY mode")).rows.forEach(r => { pinModeTotal[r.mode] = Number(r.cnt || 0); });
      } catch (e) {}
      // 모바일웹 앱 설치 팝업: 노출(show)/다운로드탭(install) 오늘+누적
      const appInstallToday = { show: 0, install: 0, dismiss: 0 }, appInstallTotal = { show: 0, install: 0, dismiss: 0 };
      try {
        (await db.execute({ sql: "SELECT action, cnt FROM app_install_daily WHERE visit_date = ?", args: [day] })).rows.forEach(r => { appInstallToday[r.action] = Number(r.cnt || 0); });
        (await db.execute("SELECT action, SUM(cnt) AS cnt FROM app_install_daily GROUP BY action")).rows.forEach(r => { appInstallTotal[r.action] = Number(r.cnt || 0); });
      } catch (e) {}
      // 앱 스토어 누적 다운로드(로컬 크론 store-downloads.cjs가 app_downloads에 저장한 스냅샷). iOS·play 모두 total=누적 신규설치, play.active=활성 기기수(iOS는 null).
      const storeDownloads = { ios: null, play: null };
      try {
        (await db.execute("SELECT platform, total, as_of, active FROM app_downloads")).rows.forEach(r => {
          storeDownloads[r.platform] = { total: Number(r.total || 0), asOf: r.as_of || '', active: (r.active == null ? null : Number(r.active)) };
        });
      } catch (e) {}
      // 스파크라인용 고정 14일 일별(기간 토글과 무관) — 핵심지표 리텐션·회원·방문 카드.
      //  방문추이 차트만 period 토글(series)을 쓰고, 상단 스파크라인은 늘 일별이라 토글에 안 흔들림.
      const sparkDayRows = (await db.execute("SELECT visit_date AS k, pv, uv FROM site_daily ORDER BY visit_date DESC LIMIT 14")).rows;
      // 일별 집계 맵(가입·재방문회원수) — day 시계열 + 아래 week/month와 함께 카드별 탭에 사용.
      const sgMap = {}, retMap = {};
      try { (await db.execute({ sql: "SELECT date(created_at,'+9 hours') AS d, COUNT(*) AS c FROM users WHERE date(created_at,'+9 hours') >= ? GROUP BY d", args: [since] })).rows.forEach(r => { sgMap[r.d] = Number(r.c || 0); }); } catch (e) {}
      try { (await db.execute({ sql: "SELECT uv.visit_date AS d, COUNT(DISTINCT uv.user_id) AS c FROM user_visits uv JOIN users u ON u.id=uv.user_id WHERE uv.visit_date >= ? AND date(u.created_at,'+9 hours') < uv.visit_date GROUP BY uv.visit_date", args: [since] })).rows.forEach(r => { retMap[r.d] = Number(r.c || 0); }); } catch (e) {}
      // 핵심지표 카드별 일/주/월 탭용: 지표별(uv=순방문/signup=가입/retention=재방문회원수) 3기간 시계열.
      //  day=최근14일 / week=최근12주 / month=최근12개월. retention=그 기간 방문한 기존회원(가입<방문일) 수.
      const okRows = async (sql) => { try { return (await db.execute(sql)).rows; } catch (e) { return []; } };
      const mkSeries = (rows, lab) => rows.map(r => ({ label: lab(r), val: Number(r.v || 0) })).reverse();
      const wkLabel = r => String(r.mind || '').slice(5) + '~';
      const moLabel = r => String(r.k || '').slice(5) + '월';
      const spark = {
        uv: {
          day: sparkDayRows.map(r => ({ label: String(r.k).slice(5), val: Number(r.uv || 0) })).reverse(),
          week: mkSeries(await okRows("SELECT strftime('%Y-%W', visit_date) AS k, COUNT(DISTINCT visitor_key) AS v, MIN(visit_date) AS mind FROM site_visitor GROUP BY k ORDER BY k DESC LIMIT 12"), wkLabel),
          month: mkSeries(await okRows("SELECT substr(visit_date,1,7) AS k, COUNT(DISTINCT visitor_key) AS v FROM site_visitor GROUP BY k ORDER BY k DESC LIMIT 12"), moLabel),
        },
        signup: {
          day: sparkDayRows.map(r => ({ label: String(r.k).slice(5), val: sgMap[r.k] || 0 })).reverse(),
          week: mkSeries(await okRows("SELECT strftime('%Y-%W', created_at, '+9 hours') AS k, COUNT(*) AS v, MIN(date(created_at,'+9 hours')) AS mind FROM users GROUP BY k ORDER BY k DESC LIMIT 12"), wkLabel),
          month: mkSeries(await okRows("SELECT strftime('%Y-%m', created_at, '+9 hours') AS k, COUNT(*) AS v FROM users GROUP BY k ORDER BY k DESC LIMIT 12"), moLabel),
        },
        retention: {
          day: sparkDayRows.map(r => ({ label: String(r.k).slice(5), val: retMap[r.k] || 0 })).reverse(),
          week: mkSeries(await okRows("SELECT strftime('%Y-%W', uv.visit_date) AS k, COUNT(DISTINCT uv.user_id) AS v, MIN(uv.visit_date) AS mind FROM user_visits uv JOIN users u ON u.id=uv.user_id WHERE date(u.created_at,'+9 hours') < uv.visit_date GROUP BY k ORDER BY k DESC LIMIT 12"), wkLabel),
          month: mkSeries(await okRows("SELECT substr(uv.visit_date,1,7) AS k, COUNT(DISTINCT uv.user_id) AS v FROM user_visits uv JOIN users u ON u.id=uv.user_id WHERE date(u.created_at,'+9 hours') < uv.visit_date GROUP BY k ORDER BY k DESC LIMIT 12"), moLabel),
        },
      };
      // 리텐션 요약(운영자 대시보드 성장 카드용): 전체 회원 / 가입 후 1회+ 재방문 / 최근 7일 활동.
      //  EXISTS 서브쿼리는 user_visits(user_id,visit_date) UNIQUE 인덱스로 처리(빠름), 응답은 캐시됨.
      let retentionSummary = { members: 0, everReturned: 0, active7: 0 };
      try {
        const rs = (await db.execute(`SELECT COUNT(*) members,
          SUM(CASE WHEN EXISTS(SELECT 1 FROM user_visits v WHERE v.user_id=u.id AND v.visit_date > date(u.created_at,'+9 hours')) THEN 1 ELSE 0 END) ever_ret,
          SUM(CASE WHEN EXISTS(SELECT 1 FROM user_visits v WHERE v.user_id=u.id AND v.visit_date >= date('now','+9 hours','-7 days')) THEN 1 ELSE 0 END) act7
          FROM users u`)).rows[0] || {};
        retentionSummary = { members: Number(rs.members || 0), everReturned: Number(rs.ever_ret || 0), active7: Number(rs.act7 || 0) };
      } catch (e) {}
      const vsPayload = {
        spark, retentionSummary,
        gnbToday, gnbTotal, cmSegToday, cmSegTotal, appInstallToday, appInstallTotal, storeDownloads,
        reviewkingToday, reviewkingTotal, pinModeToday, pinModeTotal,
        searchToday, searchTotal, recentSearches,
        searchZeroToday, searchZeroTotal, recentZeroSearches,
        todayPv: Number(today.pv || 0), todayUv: Number(today.uv || 0),
        totalPv: Number(total.pv || 0), totalUv: Number(total.uv || 0),
        todayDwell: dwellAvg(today), todayDwellCount: Number(today.dwell_count || 0),
        todayMemberReturning, yesterdayMemberReturning,
        todayMemberTotal, todayNonMemberEst, seoichuCount,
        period, series,
        referrers: refRows.map(r => ({ ref: r.ref, cnt: Number(r.cnt || 0) })),
        todayReferrers: todayRefRows.map(r => ({ ref: r.ref, cnt: Number(r.cnt || 0) })),
        referrerDaily,
        todayPlatforms: todayPlatRows.map(r => ({ platform: r.platform, cnt: Number(r.cnt || 0) })),
        platformDaily
      };
      _visitStatsCache[vsPeriod] = { at: Date.now(), data: vsPayload };
      await setCachedBlob(db, 'visitstats:' + vsPeriod, vsPayload);
      return res.status(200).json(vsPayload);
      } catch (e) {
        // 500으로 통째 실패 대신, 에러 메시지를 응답에 담아 진단 가능하게(대시보드는 빈 값으로 degrade)
        return res.status(200).json({ todayPv: 0, todayUv: 0, totalPv: 0, totalUv: 0, period: 'day', series: [], spark: { uv: { day: [], week: [], month: [] }, signup: { day: [], week: [], month: [] }, retention: { day: [], week: [], month: [] } }, referrers: [], _error: String((e && e.message) || e) });
      }
    }
    return res.status(400).json({ error: 'visit 파라미터 오류' });
  }

  // ===== 앱스토어 지표(평점·리뷰) — 공개 iTunes API를 서버에서 프록시(CORS 회피). 어드민 대시보드용.
  // 다운로드(판매량)는 공개 API가 없어 App Store Connect API 키(.p8) 필요 → downloads는 별도(현재 null). =====
  if (req.query.appstore !== undefined) {
    if (!requireAdminOrOperator(req, res)) return;  // 평점은 공개 iTunes 프록시(집계) — 운영자 대시보드 허용
    const APP_ID = '6794363402';
    try {
      const [lkRes, rssRes] = await Promise.all([
        fetch(`https://itunes.apple.com/lookup?id=${APP_ID}&country=kr`).catch(() => null),
        fetch(`https://itunes.apple.com/kr/rss/customerreviews/id=${APP_ID}/sortBy=mostRecent/json`).catch(() => null),
      ]);
      const lk = lkRes && lkRes.ok ? await lkRes.json().catch(() => null) : null;
      const rss = rssRes && rssRes.ok ? await rssRes.json().catch(() => null) : null;
      const app = (lk && lk.results && lk.results[0]) || {};
      const entries = (rss && rss.feed && rss.feed.entry) || [];
      const reviews = entries.filter(e => e['im:rating']).map(e => ({
        rating: Number(e['im:rating'].label) || 0,
        title: (e.title && e.title.label) || '',
        content: (e.content && e.content.label) || '',
        author: (e.author && e.author.name && e.author.name.label) || '',
        version: (e['im:version'] && e['im:version'].label) || '',
      })).slice(0, 10);
      return res.status(200).json({
        rating: Number(app.averageUserRating || 0),
        ratingCount: Number(app.userRatingCount || 0),
        version: app.version || '',
        reviews,
        downloads: null, // App Store Connect API 키 설정 시 추가 예정
      });
    } catch (e) {
      return res.status(200).json({ rating: 0, ratingCount: 0, reviews: [], downloads: null, _error: String((e && e.message) || e) });
    }
  }

  // ===== Google Play 평점·리뷰 (어드민/운영자 대시보드) =====
  // Play는 iTunes 같은 공개 집계 API가 없고 스토어 페이지는 평점을 난독화 블롭에 넣어 안정적 스크래핑 불가 →
  //   전체 평점/개수는 API로 못 가져옴(Play Console에서 확인). 대신 Reviews API로 받은 '최근 리뷰들의 평균 ★'을 표시.
  // 리뷰 본문 = Play Developer Reviews API(androidpublisher.reviews.list). GOOGLE_PLAY_SA_JSON(서비스계정 JSON 한 줄) 필요.
  //   ⚠️ 구글 제한: 최근 ~7일 신규 리뷰만 반환. 선행조건: ①GCP 프로젝트에 'Android Developer API' 활성화
  //   ②Play Console에서 그 SA에 리뷰 조회 권한 부여. 미충족 시 needsPlayAuth/needsApiEnable 플래그로 안내.
  if (req.query.playstore !== undefined) {
    if (!requireAdminOrOperator(req, res)) return;
    const PKG = 'com.muhyeop.app';
    const out = { reviews: [], reviewAvg: null, reviewCount: 0, needsPlayAuth: false, needsApiEnable: false };
    try {
      const saRaw = process.env.GOOGLE_PLAY_SA_JSON;
      if (!saRaw) { out.needsPlayAuth = true; return res.status(200).json(out); }
      const sa = JSON.parse(saRaw);
      const crypto = require('crypto');
      const b64url = (b) => Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
      const now = Math.floor(Date.now() / 1000);
      const jh = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const jp = b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
      const jsig = b64url(crypto.sign('RSA-SHA256', Buffer.from(jh + '.' + jp), sa.private_key));
      const tk = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jh + '.' + jp + '.' + jsig }) })).json();
      if (!tk.access_token) { out.needsPlayAuth = true; out._authError = tk.error_description || tk.error || 'OAuth 토큰 실패'; return res.status(200).json(out); }
      const rr = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PKG}/reviews?maxResults=25&translationLanguage=ko`, { headers: { Authorization: 'Bearer ' + tk.access_token } });
      const rj = await rr.json().catch(() => ({}));
      if (!rr.ok) {
        const msg = (rj.error && rj.error.message) || ('HTTP ' + rr.status);
        if (/has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(msg)) out.needsApiEnable = true;
        out._reviewError = msg;
        return res.status(200).json(out);
      }
      out.reviews = (rj.reviews || []).map((rv) => {
        const uc = (rv.comments || []).map((c) => c.userComment).find(Boolean) || {};
        const dc = (rv.comments || []).map((c) => c.developerComment).find(Boolean) || null;
        const secs = uc.lastModified && uc.lastModified.seconds;
        return {
          rating: Number(uc.starRating || 0),
          title: '',
          author: rv.authorName || '익명',
          content: (uc.text || '').replace(/\s+/g, ' ').trim(),
          version: uc.appVersionName || '',
          date: secs ? new Date(Number(secs) * 1000).toISOString().slice(0, 10) : '',
          reply: dc ? (dc.text || '') : '',
        };
      }).filter((r) => r.content || r.rating);
      const rated = out.reviews.filter((r) => r.rating > 0);
      out.reviewCount = out.reviews.length;
      out.reviewAvg = rated.length ? Math.round((rated.reduce((s, r) => s + r.rating, 0) / rated.length) * 10) / 10 : null;
      return res.status(200).json(out);
    } catch (e) {
      out._error = String((e && e.message) || e);
      return res.status(200).json(out);
    }
  }

  // 커뮤니티 '새글' 점 표시용: GET ?community=latest → 최신 유저글(후기·서이추) 작성시각(epoch ms, 0=글 없음).
  //  클라가 localStorage '마지막 본 시각'과 비교해 GNB/PC 커뮤니티 아이콘 점 토글. (reviews 라우팅 밖 — 독립 분기)
  if (req.method === 'GET' && req.query.community === 'latest') {
    const toMs = t => t ? (Date.parse(String(t).replace(' ', 'T') + 'Z') || 0) : 0;
    let latest = 0;
    try { const r = (await db.execute("SELECT MAX(created_at) t FROM reviews WHERE COALESCE(hidden,0)=0")).rows[0]; latest = Math.max(latest, toMs(r && r.t)); } catch (e) {}
    try { const r = (await db.execute("SELECT MAX(created_at) t FROM seoichu_posts WHERE COALESCE(hidden,0)=0")).rows[0]; latest = Math.max(latest, toMs(r && r.t)); } catch (e) {}
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    return res.status(200).json({ latestAt: latest });
  }

  // ===== 블로그 글 → 후기 자동매칭 (?blogimport=list) — 엔진은 _blogimport.js. docs/product/20 =====
  if (req.query.blogimport !== undefined) {
    const session = readSession(req);
    if (!session || !session.userId) return res.status(401).json({ error: '로그인이 필요해요.' });
    if (req.query.blogimport === 'list' && req.method === 'GET') {
      // 유저의 네이버 블로그 id 확인(프로필 SNS: url_platform='블로그')
      const u = (await db.execute({ sql: "SELECT url_platform, url_id FROM users WHERE id=?", args: [session.userId] })).rows[0];
      if (!u || u.url_platform !== '블로그' || !u.url_id) return res.status(400).json({ error: '프로필에 네이버 블로그를 먼저 등록해주세요.', needBlog: true });
      // 이미 등록된 후기 url(중복 제외)
      let existing = new Set();
      try {
        const er = (await db.execute({ sql: "SELECT url FROM reviews WHERE user_id=?", args: [session.userId] })).rows;
        existing = new Set(er.map(r => String(r.url || '').split('?')[0]));
      } catch (e) {}
      const { importList } = require('./_blogimport');
      // 배치: 미등록 글 최신 30개씩만(검토 피로↓·AI 빠름). 등록 후 다시 불러오면 그 다음(더 과거) 30개. done=더 없음.
      const result = await importList({ db, blogId: u.url_id, existingUrls: existing, batch: 30 });
      return res.status(200).json(result);
    }
    // 선택분 일괄 등록 — items:[{link, placeId}]. 본인 블로그 글만, 중복/레이트리밋/founder 승격은 기존 후기 플로우와 동일.
    if (req.query.blogimport === 'commit' && req.method === 'POST') {
      if (!await enforceRateLimit(req, res, { name: 'review', limit: 15, windowSec: 60 })) return;
      const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
      if (!items.length) return res.status(400).json({ error: '등록할 항목이 없어요.' });
      const u = (await db.execute({ sql: "SELECT url_platform, url_id FROM users WHERE id=?", args: [session.userId] })).rows[0];
      if (!u || u.url_platform !== '블로그' || !u.url_id) return res.status(400).json({ error: '프로필에 네이버 블로그를 먼저 등록해주세요.' });
      const myBlog = String(u.url_id).toLowerCase();
      const { validateAndExtract, ensureReviewTables } = require('./_reviews');
      await ensureReviewTables(db);
      let registered = 0, skipped = 0, failed = 0;
      for (const it of items.slice(0, 40)) {
        const url = String((it && (it.link || it.url)) || '').trim();
        const pid = Number(it && it.placeId);
        if (!url || !pid) { failed++; continue; }
        const pr = (await db.execute({ sql: "SELECT name FROM places WHERE id=? AND COALESCE(hidden,0)=0", args: [pid] })).rows[0];
        if (!pr) { failed++; continue; }
        try {
          const result = await validateAndExtract(url, pr.name);
          if (!result.ok) { failed++; continue; }
          const d = result.data;
          if (String(d.blogId || '').toLowerCase() !== myBlog) { failed++; continue; }  // 본인 블로그 글만(남의 글 등록 방지)
          const dup = await db.execute({ sql: 'SELECT id FROM reviews WHERE place_id=? AND log_no=? AND COALESCE(hidden,0)=0', args: [pid, d.logNo] });
          if (dup.rows.length) { skipped++; continue; }
          await db.execute({
            sql: `INSERT INTO reviews (place_id, url, blog_id, log_no, title, thumbnail, excerpt, author, user_id, post_date, source) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            args: [pid, d.url, d.blogId, d.logNo, d.title, d.thumbnail, d.excerpt, session.nickname || d.author, session.userId, d.postDate || '', 'blogimport'],
          });
          try {  // 첫 후기 작성자 founder 승격(기존 후기 등록과 동일)
            const fUrl = d.blogId ? ('https://blog.naver.com/' + d.blogId) : '';
            await db.execute({ sql: "UPDATE places SET founder_user_id=?, founder_nickname=?, founder_url=?, founder_kind='review' WHERE id=? AND (founder_kind IS NULL OR founder_kind <> 'review')", args: [session.userId, session.nickname || '', fUrl, pid] });
          } catch (e) {}
          registered++;
        } catch (e) { failed++; }
      }
      return res.status(200).json({ registered, skipped, failed });
    }
    // 글 제외(폐점/매칭 불가 등) — 그 글을 blogimport_cache에 status='skip' 기록 → 다시 불러와도 안 뜸.
    if (req.query.blogimport === 'skip' && req.method === 'POST') {
      const url = String((req.body && req.body.url) || '').split('?')[0].trim();
      if (!url) return res.status(400).json({ error: 'url이 필요해요.' });
      const m = url.match(/blog\.naver\.com\/([^/?#]+)/);
      const blogId = m ? m[1] : '';
      try {
        await db.execute("CREATE TABLE IF NOT EXISTS blogimport_cache (url TEXT PRIMARY KEY, blog_id TEXT, is_review INTEGER, store TEXT, region TEXT, status TEXT, created_at TEXT)");
        await db.execute({ sql: "INSERT INTO blogimport_cache (url, blog_id, status, created_at) VALUES (?,?,'skip',datetime('now')) ON CONFLICT(url) DO UPDATE SET status='skip'", args: [url, blogId] });
      } catch (e) { return res.status(500).json({ error: '처리 실패' }); }
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'unknown blogimport action' });
  }

  // ===== 매장 추천(place_recommends) — 함수 12개 제한 때문에 places.js에 합침 (?recommend=...) =====
  //  후기 등록한 리뷰어만 매장을 '추천' + 좋았던 점(태그). 한 유저·한 매장 1회(UNIQUE). 공개 집계=count+태그별 수.
  //  설계: docs/product/21-store-feedback-portal.md '추천 기능 착수 설계 확정'. [[frontend]] 추천.
  if (req.query.recommend !== undefined) {
    const action = req.query.recommend;
    const session = readSession(req);
    try {
      await db.execute(`CREATE TABLE IF NOT EXISTS place_recommends (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        place_id INTEGER NOT NULL,
        tags TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE(user_id, place_id)
      )`);
      await db.execute("CREATE INDEX IF NOT EXISTS idx_place_recommends_place ON place_recommends(place_id)");
    } catch (e) { /* 이미 존재 */ }

    // 조회(공개): GET ?recommend=place&placeId=N → {count, tags:[{tag,count}](count순), mine:{recommended,tags}}
    if (req.method === 'GET' && action === 'place') {
      const pid = Number(req.query.placeId);
      if (!pid) return res.status(400).json({ error: 'placeId 필요' });
      const rows = (await db.execute({ sql: 'SELECT user_id, tags FROM place_recommends WHERE place_id=?', args: [pid] })).rows;
      const tagCount = new Map();
      let mine = { recommended: false, tags: [], hasReview: false };
      for (const r of rows) {
        let ts = []; try { ts = JSON.parse(r.tags || '[]'); } catch (e) {}
        for (const t of ts) tagCount.set(t, (tagCount.get(t) || 0) + 1);
        if (session && Number(r.user_id) === Number(session.userId)) { mine.recommended = true; mine.tags = ts; }
      }
      // 후기 보유 여부(추천 자격) — 클라가 CTA 탭 시점에 미등록이면 게이트 띄우게.
      if (session) {
        const hr = (await db.execute({ sql: 'SELECT 1 FROM reviews WHERE place_id=? AND user_id=? AND COALESCE(hidden,0)=0 LIMIT 1', args: [pid, session.userId] })).rows.length;
        mine.hasReview = !!hr;
      }
      const tags = [...tagCount.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count);
      // 아바타: 먼저 추천한 순(created_at ASC) 최대 3명의 프로필 이미지(없으면 null → 클라가 기본 아바타)
      const avRows = (await db.execute({ sql: 'SELECT u.profile_image AS img FROM place_recommends pr LEFT JOIN users u ON u.id=pr.user_id WHERE pr.place_id=? ORDER BY pr.created_at ASC, pr.id ASC LIMIT 3', args: [pid] })).rows;
      const avatars = avRows.map(r => r.img || null);
      res.setHeader('Cache-Control', 'private, no-store'); // mine 개인화 섞임 → 공유캐시 금지
      return res.status(200).json({ count: rows.length, tags, avatars, mine });
    }

    // 저장(생성/수정): POST ?recommend=save {placeId, tags:[]} — 로그인 + 후기자격 + 태그 최소1
    if (req.method === 'POST' && action === 'save') {
      if (!session) return res.status(401).json({ error: '로그인 필요' });
      const pid = Number(req.body && req.body.placeId);
      let tags = Array.isArray(req.body && req.body.tags) ? req.body.tags.map(t => String(t).slice(0, 20)).filter(Boolean).slice(0, 12) : [];
      if (!pid) return res.status(400).json({ error: 'placeId 필요' });
      if (!tags.length) return res.status(400).json({ error: '태그를 하나 이상 선택해주세요' });
      // 자격: 그 매장에 내 후기가 있어야 추천 가능(인증된 추천)
      const hasReview = (await db.execute({ sql: 'SELECT 1 FROM reviews WHERE place_id=? AND user_id=? AND COALESCE(hidden,0)=0 LIMIT 1', args: [pid, session.userId] })).rows.length;
      if (!hasReview) return res.status(403).json({ error: 'need_review' });
      await db.execute({
        sql: `INSERT INTO place_recommends (user_id, place_id, tags) VALUES (?,?,?)
              ON CONFLICT(user_id, place_id) DO UPDATE SET tags=excluded.tags, updated_at=datetime('now')`,
        args: [session.userId, pid, JSON.stringify(tags)]
      });
      const count = (await db.execute({ sql: 'SELECT COUNT(*) n FROM place_recommends WHERE place_id=?', args: [pid] })).rows[0].n;
      return res.status(200).json({ ok: true, count });
    }

    // 취소: DELETE ?recommend=1&placeId=N (본인만)
    if (req.method === 'DELETE') {
      if (!session) return res.status(401).json({ error: '로그인 필요' });
      const pid = Number(req.query.placeId);
      if (!pid) return res.status(400).json({ error: 'placeId 필요' });
      await db.execute({ sql: 'DELETE FROM place_recommends WHERE user_id=? AND place_id=?', args: [session.userId, pid] });
      const count = (await db.execute({ sql: 'SELECT COUNT(*) n FROM place_recommends WHERE place_id=?', args: [pid] })).rows[0].n;
      return res.status(200).json({ ok: true, count });
    }

    return res.status(400).json({ error: 'recommend 파라미터 오류' });
  }

  // ===== 후기(리뷰) 라우팅 — 함수 12개 제한 때문에 places.js에 합침 (?reviews=...) =====
  if (req.query.reviews !== undefined) {
    const { validateAndExtract, ensureReviewTables, toReview } = require('./_reviews');
    await ensureReviewTables(db);
    const action = req.query.reviews;
    const session = readSession(req);

    // 어드민: 이벤트 후기 랭킹 GET ?reviews=ranking&from=YYYY-MM-DD&to=YYYY-MM-DD
    //  후기 수 TOP(1·2·3등) + 좋아요 받은 수 TOP(특별상). 운영자(user_id 12) 제외. 기간 빈값=전체.
    if (req.method === 'GET' && action === 'ranking') {
      if (!requireAdmin(req, res)) return;
      const kstD = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? s : null;
      const from = kstD(req.query.from), to = kstD(req.query.to);
      const where = ['COALESCE(r.hidden,0)=0', 'r.user_id IS NOT NULL', 'r.user_id <> 12'];
      const args = [];
      if (from) { where.push("date(r.created_at,'+9 hours') >= ?"); args.push(from); }
      if (to) { where.push("date(r.created_at,'+9 hours') <= ?"); args.push(to); }
      const w = where.join(' AND ');
      const toRow = r => ({ userId: r.uid, nickname: r.nick || '(닉없음)', count: Number(r.n || 0), likes: Number(r.likes || 0) });
      const byCount = (await db.execute({ sql: `SELECT r.user_id uid, NULLIF(u.nickname,'') nick, COUNT(*) n, SUM(COALESCE(r.like_count,0)) likes FROM reviews r LEFT JOIN users u ON u.id=r.user_id WHERE ${w} GROUP BY r.user_id ORDER BY n DESC, likes DESC LIMIT 20`, args })).rows.map(toRow);
      const byLikes = (await db.execute({ sql: `SELECT r.user_id uid, NULLIF(u.nickname,'') nick, SUM(COALESCE(r.like_count,0)) likes, COUNT(*) n FROM reviews r LEFT JOIN users u ON u.id=r.user_id WHERE ${w} GROUP BY r.user_id ORDER BY likes DESC, n DESC LIMIT 20`, args })).rows.map(toRow);
      return res.status(200).json({ from: from || null, to: to || null, byCount, byLikes });
    }

    // 어드민 전체 목록: GET ?reviews=all (숨김 포함, 매장명/작성자 조인)
    if (req.method === 'GET' && action === 'all') {
      if (!requireAdmin(req, res)) return;
      const r = await db.execute(`
        SELECT r.*, p.name AS place_name,
               COALESCE(NULLIF(u.nickname,''),
                 (SELECT u2.nickname FROM users u2 WHERE u2.url_platform='블로그' AND u2.url_id=r.blog_id AND NULLIF(u2.nickname,'') IS NOT NULL ORDER BY u2.id DESC LIMIT 1)
               ) AS user_nickname
        FROM reviews r
        LEFT JOIN places p ON p.id = r.place_id
        LEFT JOIN users u ON u.id = r.user_id
        ORDER BY r.id DESC`);
      return res.status(200).json(r.rows.map(row => ({
        id: row.id, placeId: row.place_id, placeName: row.place_name || '',
        url: row.url, title: row.title || '블로그 후기',
        author: row.user_nickname || row.author || '',
        likeCount: Number(row.like_count || 0),
        clickCount: Number(row.click_count || 0),
        postDate: row.post_date || '', createdAt: row.created_at,
        hidden: !!row.hidden
      })));
    }

    // 클릭수 트래킹: POST ?reviews=track&id= (공개, 후기 카드 클릭 시 블로그로 이동하며 호출)
    if (req.method === 'POST' && action === 'track') {
      const id = Number(req.query.id);
      if (!id) return res.status(400).json({ error: 'id 필요' });
      try {
        await db.execute({ sql: 'UPDATE reviews SET click_count = COALESCE(click_count,0) + 1 WHERE id = ?', args: [id] });
      } catch (e) { /* 트래킹 실패는 무시(fail-open) */ }
      return res.status(200).json({ ok: true });
    }

    // 최근 등록 후기(공개, 라이브버블용): GET ?reviews=recent&limit=N — 매장명·닉네임 조인, 숨김/숨김매장 제외.
    if (req.method === 'GET' && action === 'recent') {
      const limit = Math.min(30, Math.max(1, Number(req.query.limit) || 20));
      const rows = (await db.execute({
        sql: `SELECT r.place_id AS placeId, p.name AS placeName, r.created_at AS createdAt,
                     COALESCE(NULLIF(u.nickname,''), NULLIF(r.author,'')) AS nickname
              FROM reviews r JOIN places p ON p.id = r.place_id
              LEFT JOIN users u ON u.id = r.user_id
              WHERE COALESCE(r.hidden,0)=0 AND COALESCE(p.hidden,0)=0
              ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
        args: [limit]
      })).rows;
      res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=1200');
      return res.status(200).json(rows.map(x => ({
        placeId: Number(x.placeId), placeName: x.placeName || '', nickname: x.nickname || '익명', createdAt: x.createdAt || ''
      })));
    }

    // 커뮤니티 후기 피드(공개): GET ?reviews=feed&mine=1&sort=latest|likes&limit=&offset=
    //  매장(이름·카테고리) 조인 + 작성자 닉/블로그. mine=1은 로그인 본인 후기만. 반환={total, items}.
    if (req.method === 'GET' && action === 'feed') {
      const limit = Math.min(60, Math.max(1, Number(req.query.limit) || 30));
      const offset = Math.max(0, Number(req.query.offset) || 0);
      const mine = req.query.mine !== undefined;
      const order = req.query.sort === 'likes' ? 'r.like_count DESC, r.id DESC' : 'r.created_at DESC, r.id DESC';
      const where = ['COALESCE(r.hidden,0)=0', 'COALESCE(p.hidden,0)=0'];
      const wargs = [];
      if (mine) {
        if (!session) return res.status(200).json({ total: 0, items: [] }); // 비로그인 '내 후기' 빈 목록
        where.push('r.user_id = ?'); wargs.push(session.userId);
      }
      // 지역(시/도) 필터 — 매장 주소 접두. 정식명(경상남도)·축약(경남) 모두 매칭. '전체'=필터 없음.
      // ⚠️ 전남+광주 통합(2026-07-01): 통합 후 주소가 "전남광주통합특별시 ○구/○시"로 저장됨(네이버 지오코딩).
      //   통합특별시 안에서 '구'(동/서/남/북/광산구)=옛 광주, '시/군'(순천·여수·목포·담양…)=옛 전남.
      //   → 광주 탭 = 통합특별시 5개 자치구 + 옛 '광주%', 전남 탭 = 통합특별시 시/군 + 옛 '전남/전라남도', 광주 자치구 제외.
      //   ('경기 광주시'는 '경기'로 시작 → 광주 탭에 안 걸림)
      const GWANGJU_GU = ['동구', '서구', '남구', '북구', '광산구'];
      const guCond = GWANGJU_GU.map(g => `p.address LIKE '전남광주통합특별시 ${g}%' OR p.address LIKE '전남광주 ${g}%'`).join(' OR ');
      const REGION_PREFIX = {
        '서울': ['서울'], '부산': ['부산'], '대구': ['대구'], '인천': ['인천'], '대전': ['대전'], '울산': ['울산'],
        '세종': ['세종'], '경기': ['경기'], '강원': ['강원'],
        '충북': ['충북', '충청북도'], '충남': ['충남', '충청남도'], '전북': ['전북', '전라북도'],
        '경북': ['경북', '경상북도'], '경남': ['경남', '경상남도'], '제주': ['제주'],
      };
      const region = String(req.query.region || '').trim();
      if (!mine && region && region !== '전체') {
        if (region === '광주') {
          where.push(`(p.address LIKE '광주%' OR ${guCond})`);
        } else if (region === '전남') {
          where.push(`((p.address LIKE '전남%' OR p.address LIKE '전라남도%') AND NOT (${guCond}))`);
        } else if (REGION_PREFIX[region]) {
          const prefs = REGION_PREFIX[region];
          where.push('(' + prefs.map(() => 'p.address LIKE ?').join(' OR ') + ')');
          prefs.forEach(p => wargs.push(p + '%'));
        }
      }
      const whereSql = where.join(' AND ');
      const totalRow = (await db.execute({
        sql: `SELECT COUNT(*) AS n FROM reviews r JOIN places p ON p.id = r.place_id WHERE ${whereSql}`,
        args: wargs
      })).rows[0] || {};
      // 매장별 '활성 캠페인 있음' 플래그 → 클라가 '매장보기' 시 네트워크 대기 없이 바로 캠페인 탭으로 열게([[frontend]]).
      //  활성 정의 = 숨김 아님 AND (상시(빈 마감일)는 등록 45일 이내 OR 마감일>=오늘KST). campaigns.js 활성필터와 동일.
      const feedToday = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const activeExists = "EXISTS(SELECT 1 FROM campaigns c WHERE c.place_id=r.place_id AND COALESCE(c.hidden,0)=0 AND (((c.deadline='' OR c.deadline IS NULL) AND c.created_at>=datetime('now','-45 days')) OR c.deadline>=?))";
      const r = await db.execute({
        sql: `SELECT r.*, p.name AS place_name, p.category AS place_category,
                     ${activeExists} AS has_active,
                     COALESCE(NULLIF(u.nickname,''),
                       (SELECT u2.nickname FROM users u2 WHERE u2.url_platform='블로그' AND u2.url_id=r.blog_id AND NULLIF(u2.nickname,'') IS NOT NULL ORDER BY u2.id DESC LIMIT 1)
                     ) AS user_nickname
              FROM reviews r
              JOIN places p ON p.id = r.place_id
              LEFT JOIN users u ON u.id = r.user_id
              WHERE ${whereSql}
              ORDER BY ${order}
              LIMIT ? OFFSET ?`,
        args: [feedToday, ...wargs, limit, offset]
      });
      // ⚠️ 피드 응답엔 사용자별 상태(liked=내가 누른 하트, mine=내 후기)가 섞임 → 같은 URL이 사람마다 다른 몸체.
      //   CDN은 쿠키를 캐시키에 안 넣으므로 public 캐시하면 다른 사용자/과거 좋아요 상태가 새어 "일부만 반영"처럼 보임.
      //   그래서 피드는 공유 캐시 금지(좋아요 즉시 정합).
      res.setHeader('Cache-Control', 'private, no-store');
      // 좋아요 상태(하트 채움) — 로그인 시 내가 누른 것
      let likedSet = new Set();
      if (session && r.rows.length) {
        const ids = r.rows.map(x => x.id);
        const lk = await db.execute({ sql: `SELECT review_id FROM review_likes WHERE voter_key = ? AND review_id IN (${ids.map(() => '?').join(',')})`, args: ['u' + session.userId, ...ids] });
        likedSet = new Set(lk.rows.map(x => x.review_id));
      }
      const items = r.rows.map(row => {
        const rv = toReview(row, likedSet.has(row.id));
        rv.placeName = row.place_name || '';
        rv.hasActive = !!Number(row.has_active);  // 매장 활성 캠페인 유무 → 매장보기 시 바로 캠페인 탭
        rv.mine = !!(session && row.user_id != null && row.user_id === session.userId);  // 본인 후기(삭제 뱃지)
        return rv;
      });
      return res.status(200).json({ total: Number(totalRow.n || 0), items });
    }

    // 목록: GET ?reviews=list&placeId=&sort=latest|likes
    if (req.method === 'GET') {
      const placeId = Number(req.query.placeId);
      if (!placeId) return res.status(400).json({ error: 'placeId가 필요합니다.' });
      // '첫 후기' 작성자(founder_kind='review')의 후기만 최상단 고정 + 뱃지. 최초제보자/크롤러는 미표시(2026-10-16).
      let founderUserId = null;
      try {
        const pf = await db.execute({ sql: 'SELECT founder_user_id, founder_kind FROM places WHERE id = ?', args: [placeId] });
        const prow = pf.rows[0];
        if (prow && prow.founder_kind === 'review') { const fv = prow.founder_user_id; founderUserId = (fv == null) ? null : Number(fv); }
      } catch (e) {}
      const baseOrder = req.query.sort === 'likes' ? 'r.like_count DESC, r.id DESC' : 'r.id DESC';
      // founderUserId는 우리 DB의 정수 PK(Number 강제)라 인라인 안전
      const order = founderUserId != null
        ? `CASE WHEN r.user_id = ${founderUserId} THEN 0 ELSE 1 END, ${baseOrder}`
        : baseOrder;
      const r = await db.execute({
        sql: `SELECT r.*,
                     COALESCE(
                       NULLIF(u.nickname, ''),
                       (
                         SELECT u2.nickname
                         FROM users u2
                         WHERE u2.url_platform = '블로그'
                           AND u2.url_id = r.blog_id
                           AND NULLIF(u2.nickname, '') IS NOT NULL
                         ORDER BY u2.id DESC
                         LIMIT 1
                       )
                     ) AS user_nickname
              FROM reviews r
              LEFT JOIN users u ON u.id = r.user_id
              WHERE r.place_id = ? AND COALESCE(r.hidden,0)=0
              ORDER BY ${order}`,
        args: [placeId]
      });
      let likedSet = new Set();
      if (session && r.rows.length) {
        const ids = r.rows.map(x => x.id);
        const lk = await db.execute({ sql: `SELECT review_id FROM review_likes WHERE voter_key = ? AND review_id IN (${ids.map(() => '?').join(',')})`, args: ['u' + session.userId, ...ids] });
        likedSet = new Set(lk.rows.map(x => x.review_id));
      }
      return res.status(200).json(r.rows.map(row => {
        const rv = toReview(row, likedSet.has(row.id));
        rv.mine = !!(session && row.user_id != null && row.user_id === session.userId); // 본인 작성 여부(삭제 노출용)
        rv.isFounder = founderUserId != null && row.user_id != null && Number(row.user_id) === founderUserId; // 최초제보자 후기
        return rv;
      }));
    }

    // 검증(미저장 미리보기): POST ?reviews=validate { url, placeId } 또는 { url, placeName }(신규 매장)
    if (req.method === 'POST' && action === 'validate') {
      // 외부 블로그 fetch 남용 방지: IP당 1분에 20회
      if (!await enforceRateLimit(req, res, { name: 'review', limit: 20, windowSec: 60 })) return;
      const { url, placeId, placeName } = req.body || {};
      let name = '';
      if (placeId) {
        const pr = await db.execute({ sql: 'SELECT name FROM places WHERE id = ?', args: [Number(placeId)] });
        if (!pr.rows[0]) return res.status(404).json({ error: '매장을 찾을 수 없어요.' });
        name = pr.rows[0].name || '';
      } else if (placeName) {
        name = String(placeName).slice(0, 100);
      } else {
        return res.status(400).json({ error: 'placeId 또는 placeName이 필요합니다.' });
      }
      const result = await validateAndExtract(url, name);
      return res.status(result.ok ? 200 : 400).json(result);
    }

    // 등록: POST ?reviews=create { url, placeId } 또는 { url, newPlace:{name,address,lat,lng,naverCategory} }(없는 매장 생성)
    if (req.method === 'POST' && action === 'create') {
      if (!session) return res.status(401).json({ error: '로그인이 필요해요.' });
      // 후기 등록 스팸 방지: IP당 1분에 15회
      if (!await enforceRateLimit(req, res, { name: 'review', limit: 15, windowSec: 60 })) return;
      const { url, placeId, newPlace } = req.body || {};
      let pid = Number(placeId) || 0;
      let placeName = '';
      if (pid) {
        const pr = await db.execute({ sql: 'SELECT name FROM places WHERE id = ?', args: [pid] });
        if (!pr.rows[0]) return res.status(404).json({ error: '매장을 찾을 수 없어요.' });
        placeName = pr.rows[0].name;
      } else if (newPlace && newPlace.name && newPlace.lat != null && newPlace.lng != null) {
        placeName = String(newPlace.name).slice(0, 100);
      } else {
        return res.status(400).json({ error: 'placeId 또는 newPlace가 필요합니다.' });
      }
      // 검증 먼저 — 실패하면 매장을 만들지 않음(orphan 방지)
      const result = await validateAndExtract(url, placeName);
      if (!result.ok) return res.status(400).json(result);
      // 신규 매장: 좌표 범위 확인 → 같은 이름+좌표 있으면 재사용, 없으면 생성(카테고리 자동분류)
      if (!pid) {
        const lat = Number(newPlace.lat), lng = Number(newPlace.lng);
        if (!(lat >= 33 && lat <= 39.5 && lng >= 124 && lng <= 132)) {
          return res.status(400).json({ error: '매장 위치(좌표)가 올바르지 않아요.' });
        }
        const dup = await db.execute({
          sql: "SELECT id FROM places WHERE REPLACE(name,' ','') = REPLACE(?,' ','') AND ABS(lat - ?) < 0.0007 AND ABS(lng - ?) < 0.0007 LIMIT 1",
          args: [placeName, lat, lng]
        });
        if (dup.rows[0]) {
          pid = Number(dup.rows[0].id);
        } else {
          let category = '기타';
          // 네이버 기준(2026-10-16): 클라가 넘긴 네이버 카테고리를 16종으로 매핑 우선, 실패 시 키워드 폴백.
          try { const { categoryByKeyword, mapNaverCat } = require('./_scrape'); category = mapNaverCat(newPlace.naverCategory, placeName) || categoryByKeyword(String(newPlace.naverCategory || '') + ' ' + placeName, placeName) || '기타'; } catch (e) {}
          let femail = '';
          try { const er = await db.execute({ sql: 'SELECT email FROM users WHERE id = ?', args: [session.userId] }); femail = er.rows[0]?.email || ''; } catch (e) {}
          // 최초제보자 블로그 링크: 후기 블로그 홈(blog.naver.com/{blogId}) — 상세 '최초제보자' 닉네임 클릭 시 이동(예전 제보 플로우처럼)
          const founderUrl = result.data.blogId ? ('https://blog.naver.com/' + result.data.blogId) : '';
          const insP = await db.execute({
            sql: `INSERT INTO places (name, address, lat, lng, category, founder_nickname, founder_email, founder_url, founder_user_id, founder_kind) VALUES (?,?,?,?,?,?,?,?,?,'review')`,
            args: [placeName, String(newPlace.address || ''), lat, lng, category, session.nickname || '', femail, founderUrl, session.userId]
          });
          pid = Number(insP.lastInsertRowid);
        }
      }
      const d = result.data;
      const dup = await db.execute({ sql: 'SELECT id FROM reviews WHERE place_id = ? AND log_no = ? AND COALESCE(hidden,0)=0', args: [pid, d.logNo] });
      if (dup.rows.length) return res.status(409).json({ error: '이미 등록된 후기예요.' });
      const ins = await db.execute({
        sql: `INSERT INTO reviews (place_id, url, blog_id, log_no, title, thumbnail, excerpt, author, user_id, post_date, source) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        args: [pid, d.url, d.blogId, d.logNo, d.title, d.thumbnail, d.excerpt, session.nickname || d.author, session.userId, d.postDate || '', 'manual']
      });
      // '첫 후기' 작성자를 founder로 승격(founder_kind='review'). 최초제보자 개념 은퇴(2026-10-16)로
      //  founder 필드 = '첫 후기 작성자'로 일원화 → founder_kind가 아직 'review'가 아니면(크롤러/어드민/운영자/구 제보자)
      //  이 첫 후기 작성자로 승격. 이미 'review'면(먼저 후기 올린 사람) 덮어쓰지 않아 '가장 먼저 후기' 유지.
      try {
        const fUrl = result.data.blogId ? ('https://blog.naver.com/' + result.data.blogId) : '';
        await db.execute({
          sql: "UPDATE places SET founder_user_id=?, founder_nickname=?, founder_url=?, founder_kind='review' WHERE id=? AND (founder_kind IS NULL OR founder_kind <> 'review')",
          args: [session.userId, session.nickname || '', fUrl, pid],
        });
      } catch (e) {}
      const row = (await db.execute({ sql: 'SELECT * FROM reviews WHERE id = ?', args: [Number(ins.lastInsertRowid)] })).rows[0];
      return res.status(201).json(toReview(row, false));
    }

    // 좋아요 토글: POST ?reviews=like&id= (로그인 필요)
    if (req.method === 'POST' && action === 'like') {
      if (!session) return res.status(401).json({ error: '로그인이 필요해요.' });
      const id = Number(req.query.id);
      if (!id) return res.status(400).json({ error: 'id가 필요합니다.' });
      const review = await db.execute({ sql: 'SELECT id FROM reviews WHERE id = ? AND COALESCE(hidden,0)=0', args: [id] });
      if (!review.rows[0]) return res.status(404).json({ error: '후기를 찾을 수 없어요.' });
      const voterKey = 'u' + session.userId;
      const existing = await db.execute({ sql: 'SELECT 1 FROM review_likes WHERE review_id = ? AND voter_key = ?', args: [id, voterKey] });
      let liked;
      if (existing.rows.length) {
        await db.execute({ sql: 'DELETE FROM review_likes WHERE review_id = ? AND voter_key = ?', args: [id, voterKey] });
        await db.execute({ sql: 'UPDATE reviews SET like_count = MAX(0, COALESCE(like_count,0) - 1) WHERE id = ?', args: [id] });
        liked = false;
      } else {
        await db.execute({ sql: 'INSERT OR IGNORE INTO review_likes (review_id, voter_key) VALUES (?, ?)', args: [id, voterKey] });
        await db.execute({ sql: 'UPDATE reviews SET like_count = COALESCE(like_count,0) + 1 WHERE id = ?', args: [id] });
        liked = true;
      }
      const row = (await db.execute({ sql: 'SELECT like_count FROM reviews WHERE id = ?', args: [id] })).rows[0];
      return res.status(200).json({ liked, likeCount: Number(row?.like_count || 0) });
    }

    // 숨김 토글: PATCH ?reviews=&id= { hidden } (관리자)
    if (req.method === 'PATCH') {
      if (!requireAdmin(req, res)) return;
      const id = Number(req.query.id);
      if (!id) return res.status(400).json({ error: 'id가 필요합니다.' });
      const hidden = (req.body || {}).hidden ? 1 : 0;
      await db.execute({ sql: 'UPDATE reviews SET hidden = ? WHERE id = ?', args: [hidden, id] });
      return res.status(200).json({ id, hidden: !!hidden });
    }

    // 삭제: DELETE ?reviews=1&id= (관리자 또는 작성자 본인)
    if (req.method === 'DELETE') {
      const id = Number(req.query.id);
      if (!id) return res.status(400).json({ error: 'id가 필요합니다.' });
      if (!isAdmin(req)) {
        // 비관리자는 본인이 올린 후기만 삭제 가능
        if (!session) return res.status(401).json({ error: '로그인이 필요해요.' });
        const own = await db.execute({ sql: 'SELECT user_id FROM reviews WHERE id = ?', args: [id] });
        if (!own.rows[0]) return res.status(404).json({ error: '후기를 찾을 수 없어요.' });
        if (own.rows[0].user_id !== session.userId) return res.status(403).json({ error: '본인이 올린 후기만 삭제할 수 있어요.' });
      }
      await db.execute({ sql: 'DELETE FROM review_likes WHERE review_id = ?', args: [id] });
      await db.execute({ sql: 'DELETE FROM reviews WHERE id = ?', args: [id] });
      return res.status(200).json({ id });
    }

    res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  if (req.method === 'GET') {
    const q = req.query || {};
    // 어드민 조회: 서버 사이드 검색/필터/페이지네이션 (수천 건+ 대응). 이메일 등 PII 포함이라 관리자만.
    if (q.admin) {
      if (!requireAdmin(req, res)) return;
      const page = Math.max(1, parseInt(q.page, 10) || 1);
      const size = Math.min(500, Math.max(1, parseInt(q.size, 10) || 100));
      const where = []; const args = [];
      const today = new Date().toISOString().slice(0, 10);
      // 진행 중(노출) 캠페인 존재 여부: 숨김 안 됨 + 마감일 없음 또는 오늘 이후
      const activeSub = `EXISTS (SELECT 1 FROM campaigns c WHERE c.place_id = p.id AND COALESCE(c.hidden,0)=0 AND (c.deadline='' OR c.deadline IS NULL OR c.deadline >= ?))`;
      if (q.q) { where.push('p.name LIKE ?'); args.push('%' + q.q + '%'); }
      if (q.category && q.category !== 'all') { where.push('p.category = ?'); args.push(q.category); }
      // 상태 3분류: visible(노출=진행중 캠페인 있음) / expired(마감=진행중 캠페인 없음) / hidden(강제 숨김)
      if (q.status === 'visible') { where.push('COALESCE(p.hidden,0) = 0'); where.push(activeSub); args.push(today); }
      else if (q.status === 'expired') { where.push('COALESCE(p.hidden,0) = 0'); where.push('NOT ' + activeSub); args.push(today); }
      else if (q.status === 'hidden') { where.push('COALESCE(p.hidden,0) = 1'); }
      // ⚠️ founder_email은 암호문이라 이메일 부분검색은 매칭 안 됨(닉네임 검색은 정상). LIKE절은 무해하게 둠.
      if (q.reporter) { where.push('(p.founder_nickname LIKE ? OR p.founder_email LIKE ?)'); args.push('%' + q.reporter + '%', '%' + q.reporter + '%'); }
      const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
      const totalRes = await db.execute({ sql: `SELECT COUNT(*) AS n FROM places p ${whereSql}`, args });
      const total = Number(totalRes.rows[0]?.n || 0);
      const rowsRes = await db.execute({
        sql: `SELECT p.*, (SELECT COUNT(*) FROM campaigns c WHERE c.place_id = p.id AND COALESCE(c.hidden,0)=0 AND (c.deadline='' OR c.deadline IS NULL OR c.deadline>=?)) AS active_count
              FROM places p ${whereSql} ORDER BY p.id DESC LIMIT ? OFFSET ?`,
        args: [today, ...args, size, (page - 1) * size]
      });
      const rows = rowsRes.rows.map(r => ({ ...toPlace(r), activeCount: Number(r.active_count || 0) }));
      return res.status(200).json({ rows, total, page, size });
    }
    // 단일 매장 by-id 조회(공개): GET ?id=N — 비숨김 1건(PII 제거). 커뮤니티 후기 '매장보기'가
    //  방금 올린 후기 매장(?map=1 엣지캐시에 아직 없음)·죽은 매장을 메모리에 확보해 이동 가능하게.
    if (q.id !== undefined) {
      const pid = Number(q.id);
      if (!pid) return res.status(400).json({ error: 'id 필요' });
      const todayTh = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const row = (await db.execute({
        sql: `SELECT p.*, fu.nickname AS founder_nickname_live, (${CAMP_THUMB_SUB}) AS camp_thumb, (${REVIEW_THUMB_SUB}) AS review_thumb FROM places p LEFT JOIN users fu ON fu.id = p.founder_user_id WHERE p.id=? AND COALESCE(p.hidden,0)=0`,
        args: [todayTh, pid],
      })).rows[0];
      if (!row) return res.status(404).json({ error: '매장을 찾을 수 없어요.' });
      const p = toPlace(row); delete p.founderEmail;
      { const _th = row.camp_thumb || row.review_thumb; if (_th) p.thumbnail = _th; }
      try {
        const rc = (await db.execute({ sql: 'SELECT COUNT(*) c FROM place_recommends WHERE place_id=?', args: [pid] })).rows[0];
        if (rc && Number(rc.c)) p.recCount = Number(rc.c);   // 추천 1명+ 매장만 — 상세 즉시 집계 표시(map=1과 동일 규칙)
      } catch (e) {}
      res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
      return res.status(200).json(p);
    }
    // 지도 경량화 v2(2026-09-11): 지도 마커 = 활성 캠페인 OR 후기 있는 매장만(죽은 매장 제외).
    // 죽은 매장 ~1.6만 제외로 초기 로드/파싱 40%↓. hasReview 플래그로 클라 핀 상태(후기 매장=정상노출) 구분.
    if (q.map !== undefined) {
      res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=7200');
      const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const activeSub = "EXISTS(SELECT 1 FROM campaigns c WHERE c.place_id=p.id AND COALESCE(c.hidden,0)=0 AND (c.deadline='' OR c.deadline IS NULL OR c.deadline>=?))";
      const reviewSub = "EXISTS(SELECT 1 FROM reviews r WHERE r.place_id=p.id AND COALESCE(r.hidden,0)=0)";
      const rows = (await db.execute({
        sql: `SELECT p.*, (${reviewSub}) AS has_review, fu.nickname AS founder_nickname_live, (${CAMP_THUMB_SUB}) AS camp_thumb, (${REVIEW_THUMB_SUB}) AS review_thumb
              FROM places p LEFT JOIN users fu ON fu.id = p.founder_user_id
              WHERE COALESCE(p.hidden,0)=0 AND ((${activeSub}) OR (${reviewSub}))`,
        args: [today, today],
      })).rows;
      // 추천수(place_recommends) — 1명 이상인 매장만 recCount 부착(0명은 생략 → payload 거의 안 늘고,
      //  상세 열 때 호출 없이 CTA/집계를 즉시·정확히 결정. 상세의 태그·아바타는 열 때 loadRecommend가 채움).
      const recMap = {};
      try {
        const rr = (await db.execute("SELECT place_id, COUNT(*) c FROM place_recommends GROUP BY place_id")).rows;
        for (const row of rr) recMap[row.place_id] = Number(row.c);
      } catch (e) {}
      return res.status(200).json(rows.map(r => { const p = toPlace(r); delete p.founderEmail; p.hasReview = !!Number(r.has_review); const rc = recMap[p.id]; if (rc) p.recCount = rc; const th = r.camp_thumb || r.review_thumb; if (th) p.thumbnail = th; return p; }));
    }
    // 매장 검색(서버, 전체 비숨김 대상) — 지도셋에 없는 죽은 매장도 찾아서 후기 등록 가능하게. ?q=이름
    if (q.q !== undefined) {
      const term = String(q.q || '').replace(/\s/g, '').slice(0, 60);
      if (!term) return res.status(200).json([]);
      const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const rows = (await db.execute({
        sql: `SELECT p.*, fu.nickname AS founder_nickname_live, (${CAMP_THUMB_SUB}) AS camp_thumb, (${REVIEW_THUMB_SUB}) AS review_thumb FROM places p LEFT JOIN users fu ON fu.id = p.founder_user_id WHERE COALESCE(p.hidden,0)=0 AND REPLACE(p.name,' ','') LIKE ? ORDER BY (REPLACE(p.name,' ','') LIKE ?) DESC, p.id DESC LIMIT 40`,
        args: [today, '%' + term + '%', term + '%'],
      })).rows;
      // 검색결과 매장별 '활성 캠페인 수'를 함께 계산해 내려줌 → 클라 picker 뱃지/정렬이 캠페인 타일
      //  미로드(전국 흩어진 매장: 방탈출·보드게임 등)에도 "모집 N"을 정확히 표시(기존엔 전부 '모집 없음'으로 떴음).
      //  활성 = 숨김 아님 AND (마감일>=오늘KST OR (상시=빈 마감일 AND 등록 45일 이내)).
      const activeMap = {};
      const ids = rows.map(r => r.id);
      if (ids.length) {
        try {
          const ph = ids.map(() => '?').join(',');
          const ac = await db.execute({
            sql: `SELECT place_id, COUNT(*) AS n FROM campaigns
                  WHERE place_id IN (${ph}) AND COALESCE(hidden,0)=0
                    AND (((deadline='' OR deadline IS NULL) AND created_at >= datetime('now','-45 days')) OR (deadline >= ?))
                  GROUP BY place_id`,
            args: [...ids, today],
          });
          for (const r of ac.rows) activeMap[r.place_id] = Number(r.n);
        } catch (e) {}
      }
      return res.status(200).json(rows.map(r => { const p = toPlace(r); delete p.founderEmail; p.activeCount = activeMap[r.id] || 0; const th = r.camp_thumb || r.review_thumb; if (th) p.thumbnail = th; return p; }));
    }
    // 공개 지도 조회(레거시/폴백): 숨김 매장 제외 + 이메일(PII) 제외하고 전량 반환. (어드민은 여전히 이걸 사용)
    // 엣지 캐싱: 매장은 거의 안 바뀜 → 60분 CDN 캐시 + 120분 SWR (Fast Origin Transfer 절감, 2026-09-17).
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=7200');
    const result = await db.execute('SELECT p.*, fu.nickname AS founder_nickname_live FROM places p LEFT JOIN users fu ON fu.id = p.founder_user_id WHERE COALESCE(p.hidden,0)=0');
    return res.status(200).json(result.rows.map(r => { const p = toPlace(r); delete p.founderEmail; return p; }));
  }

  if (req.method === 'POST') {
    // 매장 제보 스팸 방지: IP당 1분에 15회
    if (!await enforceRateLimit(req, res, { name: 'write', limit: 15, windowSec: 60 })) return;
    const { name, address, lat, lng, founderUrl, naverCategory } = req.body || {};
    // category는 명시값 우선, 없으면 네이버 카테고리(naverCategory)를 16종으로 매핑(블로그 불러오기 신규매장 등 — 클라가 우리 분류체계 몰라도 OK)
    let category = req.body && req.body.category;
    if (!category && naverCategory) {
      try { const { categoryByKeyword, mapNaverCat } = require('./_scrape'); category = mapNaverCat(naverCategory, name) || categoryByKeyword(String(naverCategory || '') + ' ' + String(name || ''), name) || '기타'; } catch (e) { category = '기타'; }
    }
    if (!name || !address || lat == null || lng == null || !category) {
      return res.status(400).json({ error: 'name, address, lat, lng, category는 필수입니다.' });
    }
    // 수집 승인(source='admin') 중복 매장 방지: 같은 이름 + 같은 좌표 매장이 이미 있으면 새로 안 만들고 그걸 반환.
    // 디너의여왕은 채널(블로그/클립/인스타)마다 별도 캠페인이라 한 매장이 여러 행으로 승인되는데,
    // 이걸로 매장은 1개·캠페인만 여러 개 붙게 함(빠른 연속 승인 시 클라 메모리 dedup 경합도 서버에서 차단).
    if (req.body?.source === 'admin' || naverCategory) {
      const dup = await db.execute({
        sql: "SELECT id, name, address, lat, lng, category, founder_nickname, founder_email, founder_url FROM places WHERE REPLACE(name,' ','') = REPLACE(?,' ','') AND ABS(lat - ?) < 0.0007 AND ABS(lng - ?) < 0.0007 LIMIT 1",
        args: [String(name), Number(lat), Number(lng)],
      });
      if (dup.rows.length) {
        const p = dup.rows[0];
        return res.status(200).json({ id: p.id, name: p.name, address: p.address, lat: p.lat, lng: p.lng, category: p.category, founderNickname: p.founder_nickname || '', founderEmail: decField(p.founder_email), founderUrl: p.founder_url || '', deduped: true });
      }
    }
    // 어드민 등록(source='admin')은 운영자가 대신 입력하는 것이므로 로그인 세션을 최초 제보자로 기록하지 않음
    const session = (req.body?.source === 'admin') ? null : readSession(req);
    const founderNickname = session ? session.nickname : (req.body?.founderNickname || '');
    // 이메일은 로그인 사용자만 DB에서 조회해 저장(비로그인은 수집하지 않음 — 타인 이메일 임의 저장 방지)
    //  users.email은 이미 암호문(encField)이므로 그 암호문을 그대로 founder_email에 복사 저장 → 읽을 때 toPlace decField가 복호화.
    //  여기서 추가 encField 하면 이중암호화되므로 금지(read-only 복사).
    let finalFounderEmail = '';
    if (session) {
      try { const er = await db.execute({ sql: 'SELECT email FROM users WHERE id = ?', args: [session.userId] }); finalFounderEmail = er.rows[0]?.email || ''; } catch (_e) {}
    }
    const founderUserId = session ? session.userId : null;
    const result = await db.execute({
      sql: `INSERT INTO places (name, address, lat, lng, category, founder_nickname, founder_email, founder_url, founder_user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [name, address, lat, lng, category, founderNickname || '', finalFounderEmail, founderUrl || '', founderUserId]
    });
    const id = Number(result.lastInsertRowid);
    return res.status(201).json({ id, name, address, lat, lng, category, founderNickname: founderNickname || '', founderEmail: finalFounderEmail, founderUrl: founderUrl || '' });
  }

  if (req.method === 'PATCH') {
    const id = Number(req.query.id);
    const { name, address, category, lat, lng, hidden } = req.body || {};
    // 비관리자는 category 보정만 허용(공개 제보용). name/address/hidden 변경은 관리자만.
    if (!isAdmin(req) && (name !== undefined || address !== undefined || hidden !== undefined)) {
      return res.status(401).json({ error: '관리자 인증이 필요합니다.' });
    }
    if (!id || (!name && !address && !category && hidden === undefined)) {
      return res.status(400).json({ error: 'id와 수정할 항목(name, address, category, hidden 중 하나 이상)이 필요합니다.' });
    }
    const fields = [];
    const args = [];
    if (name) { fields.push('name = ?'); args.push(name); }
    if (category) { fields.push('category = ?'); args.push(category); }
    if (address) {
      fields.push('address = ?'); args.push(address);
      if (lat != null && lng != null) { fields.push('lat = ?', 'lng = ?'); args.push(lat, lng); }
    }
    if (hidden !== undefined) { fields.push('hidden = ?'); args.push(hidden ? 1 : 0); }
    args.push(id);
    await db.execute({ sql: `UPDATE places SET ${fields.join(', ')} WHERE id = ?`, args });
    return res.status(200).json({ id, name, address, category, lat, lng, hidden });
  }

  if (req.method === 'DELETE') {
    if (!requireAdmin(req, res)) return;
    const id = Number(req.query.id);
    if (!id) {
      return res.status(400).json({ error: 'id는 필수입니다.' });
    }
    await db.execute({ sql: 'DELETE FROM campaigns WHERE place_id = ?', args: [id] });
    await db.execute({ sql: 'DELETE FROM places WHERE id = ?', args: [id] });
    return res.status(200).json({ id });
  }

  res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
  return res.status(405).json({ error: 'Method Not Allowed' });
};
