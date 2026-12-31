const { getDb } = require('./_db');
const { readSession } = require('./auth/_session');
const { requireAdmin, isAdmin, requireAdminOrOperator } = require('./auth/_admin');
const { waitUntil } = require('@vercel/functions'); // 응답 후에도 백그라운드 작업 완료 보장(인스타 발행)
const { runScrape, reparsePending, AREA2_BY_REGION } = require('./_scrape');
const { enforceRateLimit } = require('./_ratelimit');
const { runAutopilot } = require('./_autopilot');
const { getCachedStats, refreshStatsCache, getCachedBlob, setCachedBlob } = require('./_stats');
const { decField } = require('./_crypto'); // reporter_email 복호화(users.email 암호문이 복사돼 저장됨)

// 어드민 대시보드 통계(?stats=1) 캐시 3단.
//  1) 인메모리: 같은 웜 인스턴스 재요청 즉시.
//  2) DB(stats_cache 1행): 콜드스타트·인스턴스 교체에도 유지 — 로컬 크롤러가 매 사이클 갱신해 대개 여기서 히트(~130ms).
//  3) 미스(크롤러 꺼져 오래됨): 1회 재계산 후 DB 기록.
// 운영자 본인 클릭이 조회/클릭 통계를 부풀리지 않게 제외(방문 집계 places.js와 동일 목록).
const EXCLUDED_TRACK_IPS = new Set(
  ['119.67.74.173'].concat(String(process.env.EXCLUDED_VISIT_IPS || '').split(','))
    .map(s => s.trim()).filter(Boolean)
);
const STATS_CACHE_TTL = 180000;    // 인메모리 3분
const STATS_CACHE_DB_TTL = 900000; // DB 15분(크롤러가 더 자주 갱신하므로 사실상 항상 신선)
let _statsCache = null; // { at:number, data:object }
let _clickCache = null; // { at:number, data:object } — clickstats 인메모리 캐시
const CLICK_CACHE_TTL = 300000; // 5분(조회/클릭 집계는 천천히 변해 5분 지연 무해)

function toCampaign(row) {
  return {
    id: row.id,
    placeId: row.place_id,
    platform: row.platform,
    channels: JSON.parse(row.channels || '[]'),
    content: row.content,
    deadline: row.deadline,
    link: row.link || '',
    operatingDays: JSON.parse(row.operating_days || '[]'),
    operatingHours: row.operating_hours || '',
    excludeHoliday: !!row.exclude_holiday,
    reporterNickname: row.reporter_nickname || '',
    reporterEmail: decField(row.reporter_email),
    reporterBlog: row.reporter_blog || '',
    reporterInstagram: row.reporter_instagram || '',
    reporterUrl: row.reporter_url || '',
    source: row.source || 'unknown',
    hidden: !!row.hidden,
    viewCount: row.view_count || 0,
    clickCount: row.click_count || 0,
    createdAt: row.created_at
  };
}

module.exports = async function handler(req, res) {
  const db = getDb();
  try {
    await db.execute("ALTER TABLE campaigns ADD COLUMN source TEXT DEFAULT 'unknown'");
  } catch (e) {
    // 컬럼이 이미 있으면 무시
  }
  try {
    await db.execute("ALTER TABLE campaigns ADD COLUMN hidden INTEGER DEFAULT 0");
  } catch (e) {
    // 컬럼이 이미 있으면 무시
  }
  try {
    await db.execute("ALTER TABLE campaigns ADD COLUMN user_id INTEGER REFERENCES users(id)");
  } catch (e) {
    // 컬럼이 이미 있으면 무시
  }
  // 조회/클릭수 누적 (표시는 나중, 카운트는 지금부터 — 소급 불가)
  try {
    await db.execute("ALTER TABLE campaigns ADD COLUMN view_count INTEGER DEFAULT 0");
  } catch (e) {}
  try {
    await db.execute("ALTER TABLE campaigns ADD COLUMN click_count INTEGER DEFAULT 0");
  } catch (e) {}
  try {
    await db.execute(`CREATE TABLE IF NOT EXISTS campaign_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      visitor_key TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(campaign_id, kind, visitor_key)
    )`);
  } catch (e) {}
  // 데이터수집(Phase 1) 스테이징 테이블
  try {
    await db.execute(`CREATE TABLE IF NOT EXISTS scraped_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL, source_id INTEGER, source_url TEXT,
      name TEXT, address TEXT, category TEXT, channel TEXT, content TEXT, deadline TEXT,
      hours TEXT, days TEXT, exclude_holiday INTEGER DEFAULT 0,
      flags TEXT, dedupe_status TEXT, matched_place_id INTEGER,
      status TEXT NOT NULL DEFAULT 'pending', created_campaign_id INTEGER,
      created_at TEXT DEFAULT (datetime('now','+9 hours')), reviewed_at TEXT,
      UNIQUE(platform, source_id)
    )`);
    // 오토파일럿 추적 컬럼: auto_seen=1이면 이미 자동판정 완료(재평가 안 함), auto_note=판정 사유
    try { await db.execute("ALTER TABLE scraped_items ADD COLUMN auto_seen INTEGER DEFAULT 0"); } catch (e) {}
    try { await db.execute("ALTER TABLE scraped_items ADD COLUMN auto_note TEXT"); } catch (e) {}
    await db.execute(`CREATE TABLE IF NOT EXISTS scrape_state (
      platform TEXT PRIMARY KEY, last_max_id INTEGER, last_run_at TEXT
    )`);
    await db.execute(`CREATE TABLE IF NOT EXISTS scrape_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL,
      run_at TEXT DEFAULT (datetime('now','+9 hours')),
      cursor_from INTEGER, cursor_to INTEGER, fetched INTEGER, staged INTEGER, excluded INTEGER, note TEXT
    )`);
  } catch (e) {}

  // ===== 데이터수집(Phase 1): ?action=scrape|staged|runs|review (모두 관리자 전용) =====
  const action = req.query.action;
  if (action) {
    // 인스타 자동 발행 크론: Vercel Cron(Authorization: Bearer CRON_SECRET) 또는 관리자. 컴퓨터(크롤러) 꺼져 있어도 서버가 발행.
    // 웹툰(날이면) + 카드. last_post_date 가드로 하루 1포스트·크롤러와 중복 안 됨.
    if (action === 'igcron' && (req.method === 'GET' || req.method === 'POST')) {
      const cronAuth = !!process.env.CRON_SECRET && req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`;
      if (!cronAuth && !isAdmin(req)) return res.status(401).json({ error: '권한이 없습니다.' });
      // 검증용: dry=1이면 발행 없이 '오늘 카드'만 서버에서 생성해 미리보기 URL 반환
      if (req.query.dry === '1') {
        let preview; try { preview = await require('./_igpost').generatePreview(db); } catch (e) { preview = { error: String(e.message || e) }; }
        return res.status(200).json({ dry: true, preview });
      }
      process.env.IG_POST_ENABLED = '1'; // 서버 env에 플래그 없이도 크론 경로는 발행 허용
      // 이미지 생성이 30~165초라 호출자(cron-job.org 등)가 타임아웃(30s)으로 '실패' 오인 → 즉시 202 응답하고
      // 발행은 waitUntil로 백그라운드에서 완료(함수는 maxDuration 300s까지 살아있음). 서버 가드로 중복 방지.
      waitUntil((async () => {
        try { await require('./_igwebtoon').runWebtoonPost(db); } catch (e) {}
        try { await require('./_igpost').runDailyIgPost(db); } catch (e) {}
        try { await require('./_igpost').generateDailyStory(db); } catch (e) {} // 9:16 스토리 이미지(수동 발행용)
      })());
      return res.status(202).json({ accepted: true });
    }
    // 오토파일럿: 크론(Authorization: Bearer CRON_SECRET) 또는 관리자만. requireAdmin 게이트 앞에서 자체 인증.
    // Vercel 크론은 GET으로 호출하므로 GET/POST 모두 허용. dry=1이면 미리보기(쓰기 없음).
    if (action === 'autopilot' && (req.method === 'GET' || req.method === 'POST')) {
      const cronAuth = !!process.env.CRON_SECRET && req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`;
      if (!cronAuth && !isAdmin(req)) return res.status(401).json({ error: '권한이 없습니다.' });
      const dry = req.query.dry === '1';
      // 시간 예산: Vercel 함수 최대 300초. 240초 안에서 '수집 먼저 → 그 신규까지 같은 실행에서 검수·등록'.
      // 수집에 상한(SCRAPE_MS)을 둬서 오토파일럿이 항상 돌 시간을 확보. 각 단계 예산 초과 시 중단,
      // 나머지는 다음 실행으로(증분 커서·auto_seen이 이어받음).
      const start = Date.now();
      const TOTAL_MS = 280000; // Vercel 함수 300초 한계 아래로(버퍼 20초). 중단돼도 커서/auto_seen이 이어받아 안전.
      const SCRAPE_MS = 190000; // 수집을 최대로(무료 한도). 나머지(~90초)는 오토파일럿 몫
      const willScrape = !!req.query.scrape && !dry;
      // 1) 수집 먼저: 오늘 신규를 큐에 채워 '같은 실행'의 오토파일럿이 바로 검수·등록하게.
      let scrape = null;
      if (willScrape) {
        try {
          scrape = await runScrape({
            db, platform: req.query.scrape, mode: req.query.mode || 'jeonche',
            limit: 250, region: req.query.region || '서울', deadlineTs: start + SCRAPE_MS,
          });
        } catch (e) { scrape = { error: '수집 실패: ' + (e.message || e) }; }
      }
      // 2) 오토파일럿: 방금 수집분 + 남은 백로그를 검수·등록. 전체 예산까지(수집이 앞에서 상한 걸려 시간 남음).
      let summary;
      try {
        summary = await runAutopilot({ db, dry, deadlineTs: start + TOTAL_MS });
      } catch (e) {
        return res.status(500).json({ error: '오토파일럿 실패: ' + (e.message || e) });
      }
      return res.status(200).json({ ...summary, scrape });
    }
    if (!requireAdmin(req, res)) return;
    if (action === 'scrape' && req.method === 'POST') {
      const platform = req.query.platform || 'dinnerqueen';
      let limit = Math.min(60, Math.max(1, parseInt(req.query.limit, 10) || 40));
      // 지역(디너의여왕만): 서울/부산/경기/인천. 커서는 범위(지역·서울하위지역)별로 분리 관리됨.
      const REGIONS = ['서울', '부산', '경기', '인천'];
      const region = REGIONS.includes(req.query.region) ? req.query.region : '서울';
      // 범위(mode): 전체 / 서울전역(all-seoul, 서울만) / 특정 하위지역(서울·경기). 유효하지 않으면 전체.
      const rawMode = req.query.mode || 'jeonche';
      const subs = AREA2_BY_REGION[region];
      let mode = 'jeonche';
      if (region === '서울' && rawMode === 'all-seoul') mode = 'all-seoul';
      else if (subs && subs.includes(rawMode)) mode = rawMode;
      // 커서 키: 스크래퍼(runDinnerqueen)와 동일 규칙
      const cursorKey = (platform === 'foblog' || platform === '포블로그') ? '포블로그'
        : ((subs && subs.includes(mode)) ? `디너의여왕:${region}:${mode}`
          : (region === '서울' ? '디너의여왕' : `디너의여왕:${region}`));
      try {
        if (req.query.reset === '1') {
          // 커서 리셋: 현재 목록 전체를 다시 훑어 놓친 것 복구/재수집(이미 있는 건 dup_active로 안전 제외).
          // 목록 전체가 한 번에 담기도록 limit을 최대로 올림. (해당 범위의 커서만 리셋)
          await db.execute({ sql: "UPDATE scrape_state SET last_max_id = 0 WHERE platform = ?", args: [cursorKey] });
          limit = 60;
        }
        const summary = await runScrape({ db, platform, mode, limit, region });
        return res.status(200).json(summary);
      } catch (e) {
        return res.status(500).json({ error: '수집 실패: ' + (e.message || e) });
      }
    }
    if (action === 'reparse' && req.method === 'POST') {
      const platform = req.query.platform || 'dinnerqueen';
      try {
        const summary = await reparsePending({ db, platform, only: req.query.only });
        return res.status(200).json(summary);
      } catch (e) {
        return res.status(500).json({ error: '재파싱 실패: ' + (e.message || e) });
      }
    }
    if (action === 'staged' && req.method === 'GET') {
      const status = req.query.status || 'pending';
      const args = [];
      let sql = 'SELECT * FROM scraped_items';
      const where = [];
      if (status !== 'all') { where.push('status = ?'); args.push(status); }
      if (req.query.platform) { where.push('platform = ?'); args.push(req.query.platform); }
      if (where.length) sql += ' WHERE ' + where.join(' AND ');
      sql += ' ORDER BY id DESC LIMIT 500';
      const r = await db.execute({ sql, args });
      return res.status(200).json(r.rows);
    }
    if (action === 'runs' && req.method === 'GET') {
      const r = await db.execute('SELECT * FROM scrape_runs ORDER BY id DESC LIMIT 50');
      return res.status(200).json(r.rows);
    }
    if (action === 'review' && req.method === 'PATCH') {
      const id = Number(req.query.id);
      if (!id) return res.status(400).json({ error: 'id는 필수입니다.' });
      const { status, createdCampaignId } = req.body || {};
      if (!['pending', 'approved', 'rejected', 'registered'].includes(status)) {
        return res.status(400).json({ error: 'status 값이 올바르지 않습니다.' });
      }
      await db.execute({
        sql: `UPDATE scraped_items SET status = ?, created_campaign_id = ?, reviewed_at = datetime('now','+9 hours') WHERE id = ?`,
        args: [status, createdCampaignId || null, id],
      });
      return res.status(200).json({ id, status });
    }
    if (action === 'bulkreview' && req.method === 'PATCH') {
      const { ids, status } = req.body || {};
      if (!['pending', 'rejected'].includes(status)) return res.status(400).json({ error: 'status 값이 올바르지 않습니다.' });
      const nums = (Array.isArray(ids) ? ids : []).map(Number).filter(Boolean).slice(0, 500);
      if (!nums.length) return res.status(400).json({ error: 'ids가 필요합니다.' });
      const placeholders = nums.map(() => '?').join(',');
      await db.execute({
        sql: `UPDATE scraped_items SET status = ?, reviewed_at = datetime('now','+9 hours') WHERE id IN (${placeholders}) AND status = 'pending'`,
        args: [status, ...nums],
      });
      return res.status(200).json({ count: nums.length, status });
    }
    if (action === 'editstaged' && req.method === 'PATCH') {
      const id = Number(req.query.id);
      if (!id) return res.status(400).json({ error: 'id는 필수입니다.' });
      const b = req.body || {};
      const sets = []; const args = [];
      for (const f of ['name', 'address', 'category', 'channel', 'content', 'deadline', 'hours', 'days']) {
        if (b[f] !== undefined) { sets.push(`${f} = ?`); args.push(String(b[f])); }
      }
      if (b.excludeHoliday !== undefined) { sets.push('exclude_holiday = ?'); args.push(b.excludeHoliday ? 1 : 0); }
      if (!sets.length) return res.status(200).json({ id });
      args.push(id);
      await db.execute({ sql: `UPDATE scraped_items SET ${sets.join(', ')} WHERE id = ?`, args });
      return res.status(200).json({ id });
    }
    return res.status(400).json({ error: '지원하지 않는 action/method' });
  }

  // 조회/클릭 트래킹: POST /api/campaigns?track=view|click&id=123 (IP+일자 기준 중복 제거)
  if (req.method === 'POST' && (req.query.track === 'view' || req.query.track === 'click')) {
    const id = Number(req.query.id);
    if (!id) return res.status(400).json({ error: 'id는 필수입니다.' });
    const kind = req.query.track;
    const col = kind === 'click' ? 'click_count' : 'view_count';
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    if (EXCLUDED_TRACK_IPS.has(ip)) return res.status(200).json({ ok: true, excluded: true }); // 운영자 본인 클릭 제외
    const day = new Date().toISOString().slice(0, 10);
    const visitorKey = `${ip}|${day}`;
    try {
      const ins = await db.execute({
        sql: 'INSERT OR IGNORE INTO campaign_events (campaign_id, kind, visitor_key) VALUES (?, ?, ?)',
        args: [id, kind, visitorKey]
      });
      if (ins.rowsAffected > 0) {
        await db.execute({ sql: `UPDATE campaigns SET ${col} = COALESCE(${col}, 0) + 1 WHERE id = ?`, args: [id] });
      }
    } catch (e) {}
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'GET') {
    const q = req.query || {};
    // 어드민 조회: 서버 사이드 검색/필터/페이지네이션 (수천 건+ 대응). 이메일 등 PII 포함이라 관리자만.
    if (q.admin) {
      if (!requireAdmin(req, res)) return;
      const page = Math.max(1, parseInt(q.page, 10) || 1);
      const size = Math.min(500, Math.max(1, parseInt(q.size, 10) || 100));
      const where = []; const args = [];
      if (q.q) { where.push('pl.name LIKE ?'); args.push('%' + q.q + '%'); }
      if (q.platform && q.platform !== 'all') { where.push('c.platform = ?'); args.push(q.platform); }
      if (q.channel && q.channel !== 'all') { where.push('c.channels LIKE ?'); args.push('%"' + q.channel + '"%'); }
      // ⚠️ reporter_email은 암호문이라 이메일 부분검색은 매칭 안 됨(닉네임 검색은 정상). LIKE절은 무해하게 둠.
      if (q.reporter) { where.push('(c.reporter_nickname LIKE ? OR c.reporter_email LIKE ?)'); args.push('%' + q.reporter + '%', '%' + q.reporter + '%'); }
      if (q.source === 'user') where.push("c.source = 'user'");
      else if (q.source === 'admin') where.push("c.source = 'admin'");
      else if (q.source === 'ai') where.push("c.source = 'ai'");
      const today = new Date().toISOString().slice(0, 10);
      if (q.status === 'active') { where.push("(((c.deadline='' OR c.deadline IS NULL) AND c.created_at >= datetime('now','-45 days')) OR c.deadline >= ?)"); args.push(today); }
      else if (q.status === 'expired') { where.push("(c.deadline != '' AND c.deadline IS NOT NULL AND c.deadline < ?)"); args.push(today); }
      const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
      const totalRes = await db.execute({ sql: `SELECT COUNT(*) AS n FROM campaigns c LEFT JOIN places pl ON pl.id = c.place_id ${whereSql}`, args });
      const total = Number(totalRes.rows[0]?.n || 0);
      const rowsRes = await db.execute({
        sql: `SELECT c.*, pl.name AS place_name FROM campaigns c LEFT JOIN places pl ON pl.id = c.place_id ${whereSql} ORDER BY c.id DESC LIMIT ? OFFSET ?`,
        args: [...args, size, (page - 1) * size]
      });
      const rows = rowsRes.rows.map(r => ({ ...toCampaign(r), placeName: r.place_name || '' }));
      return res.status(200).json({ rows, total, page, size });
    }
    // 어드민 대시보드 통계: 캠페인 전량을 클라로 내리지 않고 서버에서 집계(COUNT/GROUP BY)만 반환 → 대시보드 즉시 렌더.
    if (q.stats) {
      if (!requireAdminOrOperator(req, res)) return;  // 집계만 — 앱 내 운영자 대시보드 허용
      // 1) 인메모리(같은 웜 인스턴스 재요청 즉시)
      if (_statsCache && Date.now() - _statsCache.at < STATS_CACHE_TTL) {
        return res.status(200).json(_statsCache.data);
      }
      // 2) DB 캐시(콜드스타트·인스턴스 교체에도 유지). 크롤러가 매 사이클 갱신 → 대개 여기서 즉시 히트.
      // 3) 미스(오래됨)면 1회 재계산 + DB 기록. 계산 로직은 api/_stats.js(크롤러와 공용).
      let payload = await getCachedStats(db, STATS_CACHE_DB_TTL);
      if (!payload) payload = await refreshStatsCache(db);
      _statsCache = { at: Date.now(), data: payload };
      return res.status(200).json(payload);
    }

    // 어드민: 캠페인 상세보기(view)/링크클릭(click) — 일별 + 지역(시/도)별. campaign_events 집계.
    if (q.clickstats) {
      if (!requireAdminOrOperator(req, res)) return;  // 집계만 — 앱 내 운영자 대시보드 허용
      // 캐시 3단(?stats=1과 동일 전략): campaign_events(4만여행)를 매 로드 3회 풀스캔하던 걸 캐시로.
      if (_clickCache && Date.now() - _clickCache.at < CLICK_CACHE_TTL) return res.status(200).json(_clickCache.data);
      const cachedClick = await getCachedBlob(db, 'clickstats', CLICK_CACHE_TTL);
      if (cachedClick) { _clickCache = { at: Date.now(), data: cachedClick }; return res.status(200).json(cachedClick); }
      const daily = (await db.execute(`
        SELECT date(created_at,'+9 hours') AS d,
          SUM(CASE WHEN kind='view' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN kind='click' THEN 1 ELSE 0 END) AS clicks
        FROM campaign_events GROUP BY d ORDER BY d DESC LIMIT 30`)).rows
        .map(r => ({ date: r.d, views: Number(r.views || 0), clicks: Number(r.clicks || 0) }));
      // 시/도 매칭: 축약형 + 정식 명칭(경상남도·충청남도 등) + 특별자치도 모두 인식 → 같은 라벨로 집계('기타' 과대계상 방지)
      //  정식 도이름이 축약형으로 시작 안 해(예 "경상남도".startsWith("경남")=false) 1,600여건이 기타로 빠지던 버그.
      const SIDO_MAP = [
        ['서울', '서울'], ['부산', '부산'], ['대구', '대구'], ['인천', '인천'], ['광주', '광주'], ['대전', '대전'], ['울산', '울산'],
        ['세종', '세종'], ['경기', '경기'], ['강원', '강원'],
        ['충청북도', '충북'], ['충북', '충북'], ['충청남도', '충남'], ['충남', '충남'],
        ['전라북도', '전북'], ['전북', '전북'], ['전라남도', '전남'], ['전남', '전남'],
        ['경상북도', '경북'], ['경북', '경북'], ['경상남도', '경남'], ['경남', '경남'],
        ['제주', '제주'],
      ];
      const per = (await db.execute(`
        SELECT p.address AS addr, p.category AS category,
          SUM(CASE WHEN e.kind='view' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN e.kind='click' THEN 1 ELSE 0 END) AS clicks
        FROM campaign_events e JOIN campaigns c ON c.id=e.campaign_id JOIN places p ON p.id=c.place_id
        GROUP BY p.id`)).rows;
      const byS = {}, byC = {};
      for (const r of per) {
        const v = Number(r.views || 0), ck = Number(r.clicks || 0);
        const s = (SIDO_MAP.find(([pre]) => String(r.addr || '').trim().startsWith(pre)) || [null, '기타'])[1];
        if (!byS[s]) byS[s] = { views: 0, clicks: 0 };
        byS[s].views += v; byS[s].clicks += ck;
        const cat = String(r.category || '기타').trim() || '기타';
        if (!byC[cat]) byC[cat] = { views: 0, clicks: 0 };
        byC[cat].views += v; byC[cat].clicks += ck;
      }
      const toSorted = (obj, key) => Object.entries(obj).map(([k, val]) => ({ [key]: k, views: val.views, clicks: val.clicks }))
        .sort((a, b) => (b.views + b.clicks) - (a.views + a.clicks));
      // 플랫폼(리뷰노트/디너의여왕/강남맛집/…)별 상세보기(view)/페이지이동(click): 누적 + 오늘(KST)
      const platforms = (await db.execute(`
        SELECT COALESCE(NULLIF(TRIM(c.platform),''),'기타') AS platform,
          SUM(CASE WHEN e.kind='view' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN e.kind='click' THEN 1 ELSE 0 END) AS clicks,
          SUM(CASE WHEN e.kind='view'  AND date(e.created_at,'+9 hours')=date('now','+9 hours') THEN 1 ELSE 0 END) AS viewsToday,
          SUM(CASE WHEN e.kind='click' AND date(e.created_at,'+9 hours')=date('now','+9 hours') THEN 1 ELSE 0 END) AS clicksToday
        FROM campaign_events e JOIN campaigns c ON c.id=e.campaign_id
        GROUP BY platform`)).rows
        .map(r => ({ platform: r.platform, views: Number(r.views || 0), clicks: Number(r.clicks || 0), viewsToday: Number(r.viewsToday || 0), clicksToday: Number(r.clicksToday || 0) }))
        .sort((a, b) => (b.views + b.clicks) - (a.views + a.clicks));
      const clickPayload = { daily, regions: toSorted(byS, 'region'), categories: toSorted(byC, 'category'), platforms };
      _clickCache = { at: Date.now(), data: clickPayload };
      await setCachedBlob(db, 'clickstats', clickPayload);
      return res.status(200).json(clickPayload);
    }
    // ── 지도 경량화(뷰포트 로딩) 공개 분기 — 2026-09-01 ──
    const kstDay = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const activeSql = "COALESCE(c.hidden,0)=0 AND COALESCE(p.hidden,0)=0 AND (((c.deadline='' OR c.deadline IS NULL) AND c.created_at >= datetime('now','-45 days')) OR c.deadline >= ?)";
    // 반경(bbox) 안 활성 캠페인 수 — 내 장소 카드 '모집 N건'. idx_places_lat_lng 사용, 페이로드 {count}.
    if (q.count === 'active' && q.bbox) {
      res.setHeader('Cache-Control', 'public, s-maxage=1800, stale-while-revalidate=3600');
      const p4 = String(q.bbox).split(',').map(Number);
      if (p4.length !== 4 || !p4.every(v => Number.isFinite(v))) return res.status(400).json({ error: 'bbox must be W,S,E,N' });
      const [w, s, e, n] = p4;
      const r = await db.execute({
        sql: `SELECT COUNT(*) AS n FROM campaigns c JOIN places p ON p.id=c.place_id WHERE p.lat BETWEEN ? AND ? AND p.lng BETWEEN ? AND ? AND ${activeSql}`,
        args: [s, n, w, e, kstDay]
      });
      return res.status(200).json({ count: Number(r.rows[0]?.n || 0) });
    }
    // 전역 활성 캠페인 수(총 협찬수). 페이로드 소량.
    if (q.count === 'active') {
      res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=7200');
      const r = await db.execute({ sql: `SELECT COUNT(*) AS n FROM campaigns c LEFT JOIN places p ON p.id=c.place_id WHERE ${activeSql}`, args: [kstDay] });
      return res.status(200).json({ count: Number(r.rows[0]?.n || 0) });
    }
    // 최근 활성 캠페인 N건(라이브버블). 매장 이름/좌표 조인(클릭 시 focus용).
    if (q.recent) {
      res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=7200');
      const n = Math.min(50, Math.max(1, parseInt(q.recent, 10) || 20));
      const r = await db.execute({
        sql: `SELECT c.*, p.name AS place_name, p.lat AS place_lat, p.lng AS place_lng FROM campaigns c LEFT JOIN places p ON p.id=c.place_id WHERE ${activeSql} ORDER BY c.id DESC LIMIT ?`,
        args: [kstDay, n]
      });
      return res.status(200).json(r.rows.map(row => { const c = toCampaign(row); delete c.reporterEmail; c.placeName = row.place_name || ''; c.placeLat = row.place_lat; c.placeLng = row.place_lng; return c; }));
    }
    // 특정 매장의 활성 캠페인(상세 폴백) — 화면 밖 매장을 focus(버블·검색)로 열 때 사용.
    if (q.placeId) {
      res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=7200');
      const pid = parseInt(q.placeId, 10);
      if (!Number.isFinite(pid)) return res.status(400).json({ error: 'placeId invalid' });
      const r = await db.execute({
        sql: `SELECT c.* FROM campaigns c LEFT JOIN places p ON p.id=c.place_id WHERE c.place_id=? AND ${activeSql}`,
        args: [pid, kstDay]
      });
      return res.status(200).json(r.rows.map(row => { const c = toCampaign(row); delete c.reporterEmail; return c; }));
    }
    // 뷰포트(bbox=W,S,E,N) 안 매장의 활성 캠페인만. idx_places_lat_lng 사용.
    if (q.bbox) {
      res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=7200');
      const p4 = String(q.bbox).split(',').map(Number);
      if (p4.length !== 4 || !p4.every(v => Number.isFinite(v))) return res.status(400).json({ error: 'bbox must be W,S,E,N' });
      const [w, s, e, n] = p4;
      const r = await db.execute({
        sql: `SELECT c.* FROM campaigns c JOIN places p ON p.id=c.place_id WHERE p.lat BETWEEN ? AND ? AND p.lng BETWEEN ? AND ? AND ${activeSql}`,
        args: [s, n, w, e, kstDay]
      });
      return res.status(200).json(r.rows.map(row => { const c = toCampaign(row); delete c.reporterEmail; delete c.viewCount; delete c.clickCount; return c; }));
    }
    // 공개 지도 조회(전량, 하위호환/폴백): 숨김 캠페인 + 숨김 매장 소속 캠페인 제외, 이메일(PII) 제외하고 반환
    // ?active=1: 만료(마감 지난) 캠페인 제외 → 공개 페이로드 대폭 축소(만료분은 화면에 안 쓰임). 공개 앱만 사용.
    // 엣지 캐싱: 활성 협찬은 크롤로 하루 단위 갱신 → 60분 CDN 캐시 + 120분 stale-while-revalidate (Fast Origin Transfer 절감, 2026-09-17).
    //   방문자마다 12k행 조회(≈6초)하던 것을 대부분 CDN 히트(≈50ms)로. 제보 등 쓰기 후 최대 5분 지연(SWR로 자동 갱신).
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=7200');
    const activeOnly = q.active === '1';
    const kstToday = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const extra = activeOnly ? " AND (((c.deadline='' OR c.deadline IS NULL) AND c.created_at >= datetime('now','-45 days')) OR c.deadline >= ?)" : '';
    const result = await db.execute({
      sql: `SELECT c.* FROM campaigns c
      LEFT JOIN places p ON p.id = c.place_id
      WHERE COALESCE(c.hidden,0)=0 AND COALESCE(p.hidden,0)=0${extra}`,
      args: activeOnly ? [kstToday] : []
    });
    return res.status(200).json(result.rows.map(r => { const c = toCampaign(r); delete c.reporterEmail; return c; }));
  }

  if (req.method === 'POST') {
    // 제보 스팸 방지: IP당 1분에 15회
    if (!await enforceRateLimit(req, res, { name: 'write', limit: 15, windowSec: 60 })) return;
    const {
      placeId, platform, channels, content, deadline, link,
      operatingDays, operatingHours, excludeHoliday,
      reporterBlog, reporterInstagram, reporterUrl, source, thumbnail
    } = req.body || {};
    if (!placeId || !platform || !content || !channels?.length) {
      return res.status(400).json({ error: 'placeId, platform, content, channels는 필수입니다.' });
    }
    // 과거 마감일 제보 차단(유저 제보 한정) — 이미 끝난 캠페인 등록 방지. 상시(빈 값)는 허용.
    // deadline은 'YYYY-MM-DD' 문자열이라 KST 오늘과 문자열 비교 가능.
    if (source !== 'admin' && deadline) {
      const todayKST = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      if (String(deadline) < todayKST) {
        return res.status(400).json({ error: '마감일이 이미 지났습니다. 진행 중인 협찬만 등록할 수 있어요.' });
      }
    }
    // 수집 승인(source='admin') 중복 캠페인 방지: 같은 링크(플랫폼 캠페인 URL은 고유) 캠페인이 이미 있으면 새로 안 만들고 그걸 반환.
    // (동시 승인/처리로 같은 캠페인이 2개 생기던 것 방지)
    if (source === 'admin' && link) {
      const dupC = await db.execute({ sql: 'SELECT id FROM campaigns WHERE link = ? LIMIT 1', args: [String(link)] });
      if (dupC.rows.length) return res.status(200).json({ id: Number(dupC.rows[0].id), deduped: true });
    }
    // 어드민 등록(source='admin')은 운영자가 대신 입력하는 것이므로 로그인 세션을 제보자로 기록하지 않음
    const session = (source === 'admin') ? null : readSession(req);
    const reporterNickname = session ? session.nickname : (req.body?.reporterNickname || '');
    // 이메일은 로그인 사용자만 DB에서 조회해 저장(비로그인은 수집하지 않음 — 타인 이메일 임의 저장 방지)
    //  users.email은 이미 암호문(encField) → 그 암호문을 그대로 reporter_email에 복사 저장, 읽을 때 toCampaign decField가 복호화.
    //  추가 encField 하면 이중암호화되므로 금지(read-only 복사).
    let reporterEmail = '';
    if (session) {
      try { const er = await db.execute({ sql: 'SELECT email FROM users WHERE id = ?', args: [session.userId] }); reporterEmail = er.rows[0]?.email || ''; } catch (_e) {}
    }
    const userId = session ? session.userId : null;
    const result = await db.execute({
      sql: `INSERT INTO campaigns (place_id, platform, channels, content, deadline, link, operating_days, operating_hours, exclude_holiday, thumbnail, reporter_nickname, reporter_email, reporter_blog, reporter_instagram, reporter_url, source, user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        placeId, platform, JSON.stringify(channels || []), content, deadline || '', link || '',
        JSON.stringify(operatingDays || []), operatingHours || '', excludeHoliday ? 1 : 0,
        // 썸네일은 수집 승인(admin)분만 수용 — 유저 제보의 임의 이미지 URL 주입 방지
        source === 'admin' ? String(thumbnail || '').slice(0, 500) : '',
        reporterNickname || '', reporterEmail || '', reporterBlog || '', reporterInstagram || '', reporterUrl || '',
        source === 'admin' ? 'admin' : 'user', userId
      ]
    });
    const id = Number(result.lastInsertRowid);
    // 최초제보자가 없는 매장(어드민 시딩 등)에 실제 유저가 제보하면 그 제보자를 최초제보자로 지정.
    // 비로그인 유저의 최초 제보(founder_nickname 있음)는 WHERE 조건으로 보호되어 덮어쓰지 않음.
    if (source !== 'admin') {
      try {
        await db.execute({
          sql: `UPDATE places SET founder_nickname = ?, founder_url = ?, founder_user_id = ?
                WHERE id = ? AND founder_user_id IS NULL AND (founder_nickname IS NULL OR founder_nickname = '')`,
          args: [reporterNickname || '', reporterUrl || '', userId, placeId]
        });
      } catch (_e) {}
    }
    return res.status(201).json({
      id, placeId, platform, channels: channels || [], content, deadline: deadline || '', link: link || '',
      operatingDays: operatingDays || [], operatingHours: operatingHours || '', excludeHoliday: !!excludeHoliday,
      reporterNickname: reporterNickname || '', reporterEmail: reporterEmail || '',
      reporterBlog: reporterBlog || '', reporterInstagram: reporterInstagram || '', reporterUrl: reporterUrl || '',
      source: source === 'admin' ? 'admin' : 'user',
      createdAt: new Date().toISOString().slice(0, 19).replace('T', ' ')
    });
  }

  if (req.method === 'PATCH') {
    if (!requireAdmin(req, res)) return;
    const id = Number(req.query.id);
    if (!id) {
      return res.status(400).json({ error: 'id는 필수입니다.' });
    }
    const body = req.body || {};
    // 부분 업데이트: hidden 토글만 (신고 목록에서 캠페인 숨김/노출). 전체 수정 PATCH는 platform을 항상 보냄.
    if (body.hidden !== undefined && body.platform === undefined) {
      await db.execute({ sql: 'UPDATE campaigns SET hidden = ? WHERE id = ?', args: [body.hidden ? 1 : 0, id] });
      return res.status(200).json({ id, hidden: !!body.hidden });
    }
    const {
      platform, channels, content, deadline, link,
      operatingDays, operatingHours, excludeHoliday
    } = body;
    await db.execute({
      sql: `UPDATE campaigns SET platform = ?, channels = ?, content = ?, deadline = ?, link = ?,
            operating_days = ?, operating_hours = ?, exclude_holiday = ? WHERE id = ?`,
      args: [
        platform, JSON.stringify(channels || []), content, deadline || '', link || '',
        JSON.stringify(operatingDays || []), operatingHours || '', excludeHoliday ? 1 : 0, id
      ]
    });
    return res.status(200).json({ id, platform, channels: channels || [], content, deadline: deadline || '', link: link || '', operatingDays: operatingDays || [], operatingHours: operatingHours || '', excludeHoliday: !!excludeHoliday });
  }

  if (req.method === 'DELETE') {
    if (!requireAdmin(req, res)) return;
    const id = Number(req.query.id);
    if (!id) {
      return res.status(400).json({ error: 'id는 필수입니다.' });
    }
    await db.execute({ sql: 'DELETE FROM campaigns WHERE id = ?', args: [id] });
    return res.status(200).json({ id });
  }

  res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
  return res.status(405).json({ error: 'Method Not Allowed' });
};
