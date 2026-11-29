const { getDb } = require('./_db');
const { requireAdmin, requireAdminOrOperator } = require('./auth/_admin');
const { readSession } = require('./auth/_session');
const { enforceRateLimit } = require('./_ratelimit');
const { decField } = require('./_crypto'); // 이메일 필드 복호화(at-rest 암호화 해제)

// 운영자 계정 user_id — 알림 탭(push_opens) 등 지표에서 본인 기록 제외. 기본 12(개짜장), 환경변수로 추가 가능.
const EXCLUDED_USER_IDS = new Set(
  ['12'].concat(String(process.env.EXCLUDED_USER_IDS || '').split(','))
    .map(s => s.trim()).filter(Boolean)
);

// 서이추 글 테이블 보장(최초 1회)
async function ensureSeoichuTable(db) {
  try {
    await db.execute(`CREATE TABLE IF NOT EXISTS seoichu_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      hidden INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')))`);
    await db.execute("CREATE INDEX IF NOT EXISTS idx_seoichu_created ON seoichu_posts(created_at)");
  } catch (e) {}
  try { await db.execute("ALTER TABLE users ADD COLUMN profile_image TEXT"); } catch (e) {}
}

// 서이추 글쓰기(공개 아님 — 로그인 + 블로그 등록자만). content 200자 제한, 레이트리밋.
async function handleSeoichuPost(req, res, db) {
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: '로그인이 필요해요.' });
  if (!await enforceRateLimit(req, res, { name: 'seoichu', limit: 10, windowSec: 300 })) return;
  await ensureSeoichuTable(db);
  // SNS(블로그/인스타) 등록 여부 확인 — 이웃찾기는 블로그·인스타 모두 가능
  const u = (await db.execute({ sql: "SELECT url_platform, url_id FROM users WHERE id = ?", args: [session.userId] })).rows[0];
  if (!u || !u.url_id || (u.url_platform !== '블로그' && u.url_platform !== '인스타그램')) {
    return res.status(400).json({ error: 'SNS 계정을 먼저 등록해주세요.', needBlog: true });
  }
  const content = String((req.body && req.body.content) || '').replace(/\s*\n\s*/g, ' ').trim().slice(0, 100);
  if (!content) return res.status(400).json({ error: '내용을 입력해주세요.' });
  const { hasProfanity } = require('./_profanity');
  if (hasProfanity(content)) return res.status(400).json({ error: '부적절한 표현이 포함되어 있어요. 수정 후 다시 등록해주세요.' });
  await db.execute({ sql: "INSERT INTO seoichu_posts (user_id, content) VALUES (?, ?)", args: [session.userId, content] });
  return res.status(201).json({ ok: true });
}

// 이웃찾기 글 삭제 — 로그인 + 본인 글만(DELETE ?seoichu=1&id=).
async function handleSeoichuDelete(req, res, db) {
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: '로그인이 필요해요.' });
  const id = Number(req.query.id);
  if (!id) return res.status(400).json({ error: 'id가 필요해요.' });
  await ensureSeoichuTable(db);
  const r = await db.execute({ sql: "DELETE FROM seoichu_posts WHERE id = ? AND user_id = ?", args: [id, session.userId] });
  if (!r.rowsAffected) return res.status(404).json({ error: '삭제할 글이 없거나 권한이 없어요.' });
  // 글 삭제 시 그 글의 댓글도 함께 삭제(고아 댓글 방지). 본인 글 확정(rowsAffected>0) 후 수행.
  try { await db.execute({ sql: "DELETE FROM seoichu_comments WHERE post_id = ?", args: [id] }); } catch (e) {}
  return res.status(200).json({ ok: true });
}

// ===== 이웃찾기 댓글 (연속성/대화 루프 + 작성자 푸시 알림) =====
async function ensureSeoichuCommentsTable(db) {
  try {
    await db.execute(`CREATE TABLE IF NOT EXISTS seoichu_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      hidden INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')))`);
    await db.execute("CREATE INDEX IF NOT EXISTS idx_seoichu_comments_post ON seoichu_comments(post_id)");
  } catch (e) {}
}

// 댓글 작성(POST ?comments=add&postId=) — 로그인 필수·레이트리밋·비속어차단, 작성자에게 푸시 알림(본인 제외).
async function handleSeoichuCommentAdd(req, res, db) {
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: '로그인이 필요해요.' });
  if (!await enforceRateLimit(req, res, { name: 'seoichu_comment', limit: 20, windowSec: 300 })) return;
  const postId = Number(req.query.postId || (req.body && req.body.postId));
  if (!postId) return res.status(400).json({ error: '글 id가 필요해요.' });
  const content = String((req.body && req.body.content) || '').replace(/\s*\n\s*/g, ' ').trim().slice(0, 300);
  if (!content) return res.status(400).json({ error: '내용을 입력해주세요.' });
  const { hasProfanity } = require('./_profanity');
  if (hasProfanity(content)) return res.status(400).json({ error: '부적절한 표현이 포함되어 있어요. 수정 후 다시 등록해주세요.' });
  await ensureSeoichuTable(db); await ensureSeoichuCommentsTable(db);
  // 대상 글 존재(+숨김 아님) 확인 → 작성자 id 확보
  const post = (await db.execute({ sql: "SELECT user_id FROM seoichu_posts WHERE id = ? AND COALESCE(hidden,0)=0", args: [postId] })).rows[0];
  if (!post) return res.status(404).json({ error: '글을 찾을 수 없어요.' });
  const ins = await db.execute({ sql: "INSERT INTO seoichu_comments (post_id, user_id, content) VALUES (?, ?, ?)", args: [postId, session.userId, content] });
  // 작성자에게 푸시(본인 댓글이면 생략) — fire-and-forget. 실패해도 댓글은 성공 응답.
  const authorId = Number(post.user_id);
  if (authorId && authorId !== session.userId) {
    try {
      // 작성자가 알림설정에서 '커뮤니티'를 꺼놨으면 발송 생략(push_comment_enabled=0). 컬럼 없으면 기본 ON.
      let commentOn = 1;
      try { commentOn = Number((await db.execute({ sql: "SELECT COALESCE(push_comment_enabled,1) AS e FROM users WHERE id = ?", args: [authorId] })).rows[0]?.e ?? 1); } catch (e) { commentOn = 1; }
      if (commentOn) {
        const toks = (await db.execute({ sql: "SELECT token, platform FROM push_tokens WHERE enabled=1 AND user_id = ?", args: [authorId] })).rows.filter(r => r.token);
        if (toks.length) {
          const { sendToDevices } = require('./_push');
          await sendToDevices(toks, { title: '💬 새 댓글', body: `${session.nickname || '누군가'}님이 회원님 글에 댓글을 남겼어요`, data: { kind: 'comment', postId: String(postId) } });
        }
      }
    } catch (e) {}
  }
  return res.status(201).json({ ok: true, id: Number(ins.lastInsertRowid || 0) });
}

// 댓글 삭제(DELETE ?comments=1&id=) — 본인 것만.
async function handleSeoichuCommentDelete(req, res, db) {
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: '로그인이 필요해요.' });
  const id = Number(req.query.id);
  if (!id) return res.status(400).json({ error: 'id가 필요해요.' });
  await ensureSeoichuCommentsTable(db);
  const r = await db.execute({ sql: "DELETE FROM seoichu_comments WHERE id = ? AND user_id = ?", args: [id, session.userId] });
  if (!r.rowsAffected) return res.status(404).json({ error: '삭제할 댓글이 없거나 권한이 없어요.' });
  return res.status(200).json({ ok: true });
}

// 앱 푸시(FCM) — 기기 토큰 + 관심위치 저장 테이블(로그인 안 해도 기기 단위). 설계: docs/product/16-push-notifications.md
async function ensurePushTables(db) {
  try { await db.execute("CREATE TABLE IF NOT EXISTS push_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, device_id TEXT, platform TEXT, token TEXT UNIQUE, enabled INTEGER DEFAULT 1, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))"); } catch (e) {}
  try { await db.execute("CREATE TABLE IF NOT EXISTS push_prefs (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT UNIQUE, user_id INTEGER, lat REAL, lng REAL, radius_km REAL DEFAULT 5, categories TEXT, digest TEXT DEFAULT 'instant', enabled INTEGER DEFAULT 1, updated_at TEXT DEFAULT (datetime('now')))"); } catch (e) {}
  // 알림 '탭'(앱 접근) 집계 — kind=digest(하루요약)|event(이벤트푸시). 로그인 유저면 user_id 귀속(비로그인 NULL).
  try { await db.execute("CREATE TABLE IF NOT EXISTS push_opens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, device_id TEXT, place_id INTEGER, kind TEXT, created_at TEXT DEFAULT (datetime('now')))"); } catch (e) {}
}

// POST /api/users?push=register {token, platform, deviceId} · ?push=prefs {deviceId, lat, lng, radiusKm?, categories?, enabled?}
async function handlePushPost(req, res, db, kind) {
  const body = req.body || {};
  const session = readSession(req);
  const userId = (session && session.userId) ? session.userId : null;
  await ensurePushTables(db);
  if (kind === 'register') {
    const token = String(body.token || '').trim();
    const deviceId = String(body.deviceId || '').trim();
    const platform = (body.platform === 'ios' || body.platform === 'android') ? body.platform : null;
    if (!token || !deviceId) return res.status(400).json({ error: 'token, deviceId required' });
    await db.execute({
      sql: "INSERT INTO push_tokens (user_id, device_id, platform, token, enabled, updated_at) VALUES (?, ?, ?, ?, 1, datetime('now')) ON CONFLICT(token) DO UPDATE SET user_id=COALESCE(excluded.user_id, user_id), device_id=excluded.device_id, platform=excluded.platform, enabled=1, updated_at=datetime('now')",
      args: [userId, deviceId, platform, token],
    });
    // 같은 기기의 옛 토큰(FCM 갱신으로 남은 것)은 비활성화 → 기기당 최신 1개만 유지(중복 알림 방지)
    await db.execute({ sql: "UPDATE push_tokens SET enabled=0 WHERE device_id=? AND token!=?", args: [deviceId, token] });
    return res.status(200).json({ ok: true });
  }
  if (kind === 'prefs') {
    const deviceId = String(body.deviceId || '').trim();
    if (!deviceId) return res.status(400).json({ error: 'deviceId required' });
    const la = Number(body.lat), ln = Number(body.lng);
    const radius = Number(body.radiusKm) > 0 ? Number(body.radiusKm) : 5;
    const cats = (body.categories && String(body.categories).trim()) ? String(body.categories).trim() : null;
    const enabled = (body.enabled === false || body.enabled === 0) ? 0 : 1;
    await db.execute({
      sql: "INSERT INTO push_prefs (device_id, user_id, lat, lng, radius_km, categories, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now')) ON CONFLICT(device_id) DO UPDATE SET user_id=COALESCE(excluded.user_id, user_id), lat=excluded.lat, lng=excluded.lng, radius_km=excluded.radius_km, categories=excluded.categories, enabled=excluded.enabled, updated_at=datetime('now')",
      args: [deviceId, userId, isFinite(la) ? la : null, isFinite(ln) ? ln : null, radius, cats, enabled],
    });
    return res.status(200).json({ ok: true });
  }
  if (kind === 'open') {
    // 알림 탭(앱 접근) 1건 기록. 공개(기기 단위) — 로그인 시 user_id 귀속. fail-open.
    if (userId != null && EXCLUDED_USER_IDS.has(String(userId))) return res.status(200).json({ ok: true, excluded: true }); // 운영자 본인 탭 제외
    try {
      const pid = Number(body.placeId); const k = (body.kind === 'digest' || body.kind === 'event') ? body.kind : null;
      await db.execute({ sql: "INSERT INTO push_opens (user_id, device_id, place_id, kind) VALUES (?, ?, ?, ?)", args: [userId, String(body.deviceId || '') || null, isFinite(pid) ? pid : null, k] });
    } catch (e) {}
    return res.status(200).json({ ok: true });
  }
  if (kind === 'digestpref') {
    // 하루요약 마스터 토글(users.push_digest_enabled). 로그인 필수. (레거시 — 구버전 클라 호환; 신규는 notifpref)
    if (!userId) return res.status(401).json({ error: '로그인이 필요해요.' });
    try { await db.execute("ALTER TABLE users ADD COLUMN push_digest_enabled INTEGER DEFAULT 1"); } catch (e) {}
    const on = (body.enabled === false || body.enabled === 0) ? 0 : 1;
    await db.execute({ sql: "UPDATE users SET push_digest_enabled=? WHERE id=?", args: [on, userId] });
    return res.status(200).json({ ok: true, enabled: on });
  }
  if (kind === 'notifpref') {
    // 알림설정 3토글 서버 반영(로그인 필수): digest=하루요약 / comment=수다방 댓글 / event=이벤트·공지 브로드캐스트.
    //  각 값은 효력(전체 알림 && 해당 하위토글)이라 클라가 0/1로 내려줌. 보낸 키만 갱신.
    if (!userId) return res.status(401).json({ error: '로그인이 필요해요.' });
    try { await db.execute("ALTER TABLE users ADD COLUMN push_digest_enabled INTEGER DEFAULT 1"); } catch (e) {}
    try { await db.execute("ALTER TABLE users ADD COLUMN push_comment_enabled INTEGER DEFAULT 1"); } catch (e) {}
    try { await db.execute("ALTER TABLE users ADD COLUMN push_event_enabled INTEGER DEFAULT 1"); } catch (e) {}
    const b01 = (v) => (v === false || v === 0 || v === '0') ? 0 : 1;
    const sets = [], args = [];
    if ('digest' in body) { sets.push('push_digest_enabled=?'); args.push(b01(body.digest)); }
    if ('comment' in body) { sets.push('push_comment_enabled=?'); args.push(b01(body.comment)); }
    if ('event' in body) { sets.push('push_event_enabled=?'); args.push(b01(body.event)); }
    if (sets.length) { args.push(userId); await db.execute({ sql: `UPDATE users SET ${sets.join(', ')} WHERE id=?`, args }); }
    return res.status(200).json({ ok: true });
  }
  if (kind === 'broadcast') {
    // 이벤트/공지 전체 발송 = 전 기기 아웃바운드(write). 보안(2026-11-27): 운영자 OAuth 세션은
    //  '읽기 집계' 전용이라, 발송은 반드시 어드민 비밀번호 인증(requireAdmin)으로만. (운영자 계정 탈취 시 피싱푸시 방지)
    if (!requireAdmin(req, res)) return;
    const { serviceAccount, sendToDevices } = require('./_push');
    if (!serviceAccount()) return res.status(400).json({ error: 'FIREBASE_SERVICE_ACCOUNT 미설정' });
    const title = String(body.title || '').trim();
    const bd = String(body.body || '').trim();
    if (!title || !bd) return res.status(400).json({ error: '제목·내용은 필수' });
    const data = { kind: 'event' }; // 탭 집계 구분용
    // 공지 딥링크: noticeId 주면 탭 시 앱 안 공지 상세로 이동(applyPushNav kind:'notice')
    if (body.noticeId != null && String(body.noticeId).trim() !== '') { data.kind = 'notice'; data.noticeId = String(body.noticeId).trim(); }
    if (body.placeId != null && String(body.placeId).trim() !== '') data.placeId = String(body.placeId).trim();
    if (body.url && String(body.url).trim()) data.url = String(body.url).trim();
    // 이벤트·공지 알림 끈 로그인 유저 제외(push_event_enabled=0). 비로그인 토큰(user_id NULL)은 거를 수 없어 그대로 발송(한계).
    try { await db.execute("ALTER TABLE users ADD COLUMN push_event_enabled INTEGER DEFAULT 1"); } catch (e) {}
    const toks = (await db.execute(
      "SELECT pt.token AS token, pt.platform AS platform FROM push_tokens pt LEFT JOIN users u ON u.id = pt.user_id WHERE pt.enabled=1 AND (pt.user_id IS NULL OR COALESCE(u.push_event_enabled,1)=1)"
    )).rows.filter(r => r.token);
    if (!toks.length) return res.status(200).json({ sent: 0, failed: 0, devices: 0 });
    const r = await sendToDevices(toks, { title, body: bd, data }); // 안드=FCM / iOS=APNs 분기
    if (r.invalid && r.invalid.length) { // 무효 토큰 비활성화
      const ph = r.invalid.map(() => '?').join(',');
      try { await db.execute({ sql: `UPDATE push_tokens SET enabled=0 WHERE token IN (${ph})`, args: r.invalid }); } catch (e) {}
    }
    return res.status(200).json({ sent: r.sent, failed: r.failed, devices: toks.length });
  }
  return res.status(400).json({ error: 'unknown push action' });
}

// ===== 내 장소(집/회사/여행지) — 로그인 계정 기반. Phase1. docs/product/17-travel-pins.md =====
async function ensureUserPlacesTable(db) {
  try {
    await db.execute("CREATE TABLE IF NOT EXISTS user_places (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT, address TEXT, lat REAL, lng REAL, radius_km REAL DEFAULT 3, categories TEXT, alarm_enabled INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))");
  } catch (e) {}
  try { await db.execute("CREATE INDEX IF NOT EXISTS idx_user_places_user ON user_places(user_id)"); } catch (e) {}
}

function toUserPlace(row) {
  let cats = [];
  try { cats = row.categories ? JSON.parse(row.categories) : []; } catch (e) { cats = []; }
  return {
    id: row.id,
    kind: row.kind,                              // home | work | place
    name: row.name || '',
    address: row.address || '',
    lat: row.lat, lng: row.lng,
    radiusKm: Number(row.radius_km || 3),
    categories: Array.isArray(cats) ? cats : [],
    alarmEnabled: !!row.alarm_enabled,
  };
}

// 내 장소 CRUD (로그인 필수). GET=목록 / POST=저장(신규·수정) / DELETE=삭제
async function handleUserPlaces(req, res, db) {
  const session = readSession(req);
  const userId = (session && session.userId) ? session.userId : null;
  if (!userId) return res.status(401).json({ error: 'login_required' });
  await ensureUserPlacesTable(db);

  if (req.method === 'GET') {
    const r = await db.execute({
      // 집→회사→나머지(등록순) 정렬
      sql: "SELECT * FROM user_places WHERE user_id=? ORDER BY CASE kind WHEN 'home' THEN 0 WHEN 'work' THEN 1 ELSE 2 END, id ASC",
      args: [userId],
    });
    return res.status(200).json(r.rows.map(toUserPlace));
  }

  if (req.method === 'DELETE') {
    const id = Number(req.query.id);
    if (!id) return res.status(400).json({ error: 'id required' });
    await db.execute({ sql: "DELETE FROM user_places WHERE id=? AND user_id=?", args: [id, userId] });
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const kind = (['home', 'work', 'place'].indexOf(body.kind) >= 0) ? body.kind : null;
    if (!kind) return res.status(400).json({ error: 'kind required (home|work|place)' });
    const la = Number(body.lat), ln = Number(body.lng);
    if (!isFinite(la) || !isFinite(ln) || la < 33 || la > 39 || ln < 124 || ln > 132) {
      return res.status(400).json({ error: 'invalid coords' });
    }
    let radius = Number(body.radiusKm);
    if (!(radius >= 1 && radius <= 5)) radius = 3;
    const name = String(body.name || (kind === 'home' ? '집' : kind === 'work' ? '회사' : '')).trim().slice(0, 40);
    const address = String(body.address || '').trim().slice(0, 200);
    let cats = [];
    if (Array.isArray(body.categories)) cats = body.categories.filter(c => typeof c === 'string').slice(0, 12);
    const catsJson = JSON.stringify(cats);
    const alarm = (body.alarmEnabled === true || body.alarmEnabled === 1) ? 1 : 0;
    const id = Number(body.id);

    if (id) {
      // 수정(본인 소유만)
      const own = (await db.execute({ sql: "SELECT id FROM user_places WHERE id=? AND user_id=?", args: [id, userId] })).rows[0];
      if (!own) return res.status(404).json({ error: 'not found' });
      await db.execute({
        sql: "UPDATE user_places SET kind=?, name=?, address=?, lat=?, lng=?, radius_km=?, categories=?, alarm_enabled=?, updated_at=datetime('now') WHERE id=? AND user_id=?",
        args: [kind, name, address, la, ln, radius, catsJson, alarm, id, userId],
      });
      return res.status(200).json({ ok: true, id });
    }

    // 신규: 집/회사는 1개만(있으면 기존 것을 갱신)
    if (kind === 'home' || kind === 'work') {
      const ex = (await db.execute({ sql: "SELECT id FROM user_places WHERE user_id=? AND kind=? LIMIT 1", args: [userId, kind] })).rows[0];
      if (ex) {
        await db.execute({
          sql: "UPDATE user_places SET name=?, address=?, lat=?, lng=?, radius_km=?, categories=?, alarm_enabled=?, updated_at=datetime('now') WHERE id=?",
          args: [name, address, la, ln, radius, catsJson, alarm, ex.id],
        });
        return res.status(200).json({ ok: true, id: ex.id });
      }
    }
    // 최대 10개 제한
    const cnt = (await db.execute({ sql: "SELECT COUNT(*) AS n FROM user_places WHERE user_id=?", args: [userId] })).rows[0];
    if (Number(cnt.n || 0) >= 10) return res.status(400).json({ error: 'limit_reached' });
    const ins = await db.execute({
      sql: "INSERT INTO user_places (user_id, kind, name, address, lat, lng, radius_km, categories, alarm_enabled) VALUES (?,?,?,?,?,?,?,?,?)",
      args: [userId, kind, name, address, la, ln, radius, catsJson, alarm],
    });
    return res.status(200).json({ ok: true, id: Number(ins.lastInsertRowid) });
  }

  res.setHeader('Allow', 'GET, POST, DELETE');
  return res.status(405).json({ error: 'Method Not Allowed' });
}

async function ensureFavoritesTable(db) {
  try {
    await db.execute("CREATE TABLE IF NOT EXISTS user_favorites (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, place_id INTEGER NOT NULL, created_at TEXT DEFAULT (datetime('now')), UNIQUE(user_id, place_id))");
  } catch (e) {}
  try { await db.execute("CREATE INDEX IF NOT EXISTS idx_user_favorites_user ON user_favorites(user_id)"); } catch (e) {}
}

// 즐겨찾기 리치 카드/지도 핀용 캠페인 변환(app.js `campaigns`/`toCampaign`와 호환, PII는 제외)
function favToCampaign(row) {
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
    source: row.source || 'unknown',
    hidden: !!row.hidden,
  };
}

// 즐겨찾기(관심 매장) — 로그인 필수. GET=내 즐겨찾기 목록(매장+활성협찬수) / POST ?favorites=toggle=추가·해제
async function handleFavorites(req, res, db) {
  const session = readSession(req);
  const userId = (session && session.userId) ? session.userId : null;
  if (!userId) return res.status(401).json({ error: 'login_required' });
  await ensureFavoritesTable(db);

  if (req.method === 'GET') {
    // KST 오늘 — 활성 캠페인 판정(상시는 등록 45일 이내만 활성, 그 외 마감>=오늘)
    const kstToday = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const r = await db.execute({
      sql: `SELECT f.place_id AS place_id, f.created_at AS fav_at,
                   p.name, p.address, p.category, p.lat, p.lng,
                   (SELECT COUNT(*) FROM reviews rv WHERE rv.place_id = p.id AND COALESCE(rv.hidden,0)=0) AS review_count
            FROM user_favorites f JOIN places p ON p.id = f.place_id
            WHERE f.user_id = ? AND COALESCE(p.hidden,0)=0
            ORDER BY f.id DESC`,
      args: [userId],
    });
    const items = r.rows.map(row => ({
      placeId: row.place_id,
      name: row.name || '',
      address: row.address || '',
      category: row.category || '',
      lat: row.lat, lng: row.lng,
      activeCount: 0,
      reviewCount: Number(row.review_count || 0),
      favoritedAt: row.fav_at,
      campaigns: [],
    }));
    // 각 즐겨찾기 매장의 활성 캠페인(리치 카드/지도 핀용) — 한 번에 조회해 매장별로 묶음.
    //  활성 판정은 공개 앱과 동일(hidden=0 + (상시 45일 이내 OR deadline>=오늘)).
    if (items.length) {
      const ids = items.map(it => it.placeId);
      const ph = ids.map(() => '?').join(',');
      const cr = await db.execute({
        sql: `SELECT * FROM campaigns
                WHERE place_id IN (${ph}) AND COALESCE(hidden,0)=0
                  AND (((deadline='' OR deadline IS NULL) AND created_at >= datetime('now','-45 days')) OR deadline >= ?)`,
        args: [...ids, kstToday],
      });
      const byPlace = new Map();
      for (const c of cr.rows) {
        const cam = favToCampaign(c);
        let arr = byPlace.get(cam.placeId); if (!arr) { arr = []; byPlace.set(cam.placeId, arr); }
        arr.push(cam);
      }
      for (const it of items) { it.campaigns = byPlace.get(it.placeId) || []; it.activeCount = it.campaigns.length; }
    }
    return res.status(200).json(items);
  }

  if (req.method === 'POST') {
    const placeId = Number((req.body || {}).placeId);
    if (!placeId) return res.status(400).json({ error: 'placeId required' });
    const ex = (await db.execute({ sql: "SELECT id FROM user_favorites WHERE user_id=? AND place_id=?", args: [userId, placeId] })).rows[0];
    if (ex) {
      await db.execute({ sql: "DELETE FROM user_favorites WHERE id=?", args: [ex.id] });
      return res.status(200).json({ ok: true, favorited: false });
    }
    // 과도 저장 방지(최대 200개)
    const cnt = (await db.execute({ sql: "SELECT COUNT(*) AS n FROM user_favorites WHERE user_id=?", args: [userId] })).rows[0];
    if (Number(cnt.n || 0) >= 200) return res.status(400).json({ error: 'limit_reached' });
    // 존재하는 매장만
    const pl = (await db.execute({ sql: "SELECT id FROM places WHERE id=?", args: [placeId] })).rows[0];
    if (!pl) return res.status(404).json({ error: 'place not found' });
    await db.execute({ sql: "INSERT OR IGNORE INTO user_favorites (user_id, place_id) VALUES (?,?)", args: [userId, placeId] });
    return res.status(200).json({ ok: true, favorited: true });
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'Method Not Allowed' });
}

function toUser(row) {
  return {
    id: row.id,
    provider: row.provider,
    nickname: row.nickname || '',
    email: decField(row.email),
    urlPlatform: row.url_platform || '',
    urlId: row.url_id || '',
    signupSource: row.signup_source || '',   // 가입 유입경로
    heardFrom: row.heard_from || '',         // 유입경로 질문 응답(어떻게 알게 되셨어요?)
    heardFromText: row.heard_from_text || '',
    heardShown: row.heard_shown ? 1 : 0,     // 유입경로 화면이 떴는지(퍼널): shown+응답없음=이탈, 미shown=안뜸
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at || '',           // 최종접속 시각(UTC, 어드민에서 KST 변환) — 신규 접속부터
    lastVisitDate: row.last_visit_date || '',     // 최종접속 날짜(시각 없음) — last_seen_at 없는 기존 회원 폴백
    priorVisitDate: row.prior_visit_date || '',   // 오늘(KST) 이전의 가장 최근 방문일 — '이전방문 경과'(당일−직전 +N일) 계산용
    lastPlatform: row.last_platform || '',        // 마지막 접속 기기(ios/android/app/mweb/pcweb) — 신규 접속부터
    reportCount: Number(row.report_count || 0),   // 협찬 제보수(캠페인)
    reviewCount: Number(row.review_count || 0),   // 후기 등록수
    visitCount: Number(row.visit_count || 0)      // 접속수(1일 1회)
  };
}

module.exports = async function handler(req, res) {
  const db = getDb();

  // ⚠️ 개발 전용 미리보기 로그인 — dev.db(file:)일 때만 동작, 운영(libsql://)에선 완전 무효(404).
  // LAN(http) 프리뷰에서 OAuth 콜백이 운영도메인으로 가 로그인 불가한 문제 우회. non-Secure 쿠키(http용).
  if (req.query.devlogin !== undefined) {
    if (!String(process.env.TURSO_DATABASE_URL || '').startsWith('file:')) return res.status(404).json({ error: 'not found' });
    try { await db.execute("INSERT INTO users (provider, provider_user_id, nickname) VALUES ('dev','dev-preview','미리보기') ON CONFLICT(provider, provider_user_id) DO NOTHING"); } catch (e) {}
    const u = (await db.execute("SELECT id, nickname, provider FROM users WHERE provider='dev' AND provider_user_id='dev-preview'")).rows[0];
    const crypto = require('crypto');
    const payload = { userId: Number(u.id), nickname: u.nickname, provider: u.provider, exp: Date.now() + 30 * 24 * 3600 * 1000 };
    const p64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', process.env.SESSION_SECRET || '').update(p64).digest('base64url');
    res.setHeader('Set-Cookie', `mhm_session=${p64}.${sig}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}`);
    res.statusCode = 302; res.setHeader('Location', '/'); return res.end();
  }

  // 앱 푸시 토큰/관심위치 등록(공개, 기기 단위) — GET 전용 가드보다 먼저.
  if (req.method === 'POST' && req.query.push) {
    return handlePushPost(req, res, db, req.query.push);
  }

  // 내 장소(집/회사/여행지) CRUD — 로그인 계정 기반. GET/POST/DELETE 모두 여기서(GET 가드 이전).
  if (req.query.places !== undefined) {
    return handleUserPlaces(req, res, db);
  }

  // 즐겨찾기(관심 매장) — 로그인 계정 기반. GET=목록 / POST ?favorites=toggle=토글. (GET 가드 이전)
  if (req.query.favorites !== undefined) {
    return handleFavorites(req, res, db);
  }

  // 서이추 글쓰기(POST) — GET 가드 이전. 로그인+블로그 필요.
  if (req.method === 'POST' && req.query.seoichu !== undefined) {
    return handleSeoichuPost(req, res, db);
  }

  // 서이추 글 삭제(DELETE) — GET 가드 이전. 로그인+본인만.
  if (req.method === 'DELETE' && req.query.seoichu !== undefined) {
    return handleSeoichuDelete(req, res, db);
  }

  // 이웃찾기 댓글 작성(POST)/삭제(DELETE) — GET 가드 이전.
  if (req.method === 'POST' && req.query.comments !== undefined) {
    return handleSeoichuCommentAdd(req, res, db);
  }
  if (req.method === 'DELETE' && req.query.comments !== undefined) {
    return handleSeoichuCommentDelete(req, res, db);
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  // 이벤트 푸시 대상 기기수(관리자) — 발송 전 미리보기용
  if (req.query.push === 'count') {
    if (!requireAdminOrOperator(req, res)) return;  // 기기수 집계 — 운영자 대시보드 허용
    await ensurePushTables(db);
    const c = (await db.execute("SELECT COUNT(*) AS n FROM push_tokens WHERE enabled=1")).rows[0] || {};
    return res.status(200).json({ devices: Number(c.n || 0) });
  }

  // 알림 탭(앱 접근) 집계(관리자) — 최근 7일/오늘, 고유 유저 수·총 탭수, digest/event 구분
  if (req.query.push === 'openstats') {
    if (!requireAdminOrOperator(req, res)) return;  // 알림탭 집계 — 운영자 대시보드 허용
    await ensurePushTables(db);
    const row = async (sql) => (await db.execute(sql)).rows[0] || {};
    const n = (r, k) => Number(r[k] || 0);
    const w7 = await row("SELECT COUNT(*) taps, COUNT(DISTINCT user_id) users FROM push_opens WHERE created_at >= datetime('now','-7 days')");
    const today = await row("SELECT COUNT(*) taps, COUNT(DISTINCT user_id) users FROM push_opens WHERE date(created_at,'+9 hours') = date('now','+9 hours')");
    const dg = await row("SELECT COUNT(*) taps, COUNT(DISTINCT user_id) users FROM push_opens WHERE kind='digest' AND created_at >= datetime('now','-7 days')");
    const ev = await row("SELECT COUNT(*) taps, COUNT(DISTINCT user_id) users FROM push_opens WHERE kind='event' AND created_at >= datetime('now','-7 days')");
    return res.status(200).json({
      days: 7,
      taps7d: n(w7, 'taps'), users7d: n(w7, 'users'),
      tapsToday: n(today, 'taps'), usersToday: n(today, 'users'),
      digest: { taps: n(dg, 'taps'), users: n(dg, 'users') },
      event: { taps: n(ev, 'taps'), users: n(ev, 'users') },
    });
  }

  // 회원탈퇴 집계(관리자): 오늘/누적 탈퇴수 + 당일가입→당일탈퇴(onboarding 신호) + 최근목록 + 사유/제공자 분포.
  //  탈퇴는 users row를 hard delete → delete-account.js가 삭제 직전 deleted_users에 비식별 메타만 적재(PII 없음).
  if (req.query.withdrawals !== undefined) {
    if (!requireAdminOrOperator(req, res)) return;  // 탈퇴 집계(비식별) — 운영자 대시보드 허용
    try { await db.execute("SELECT 1 FROM deleted_users LIMIT 1"); } catch (e) {
      return res.status(200).json({ today: 0, total: 0, sameDayToday: 0, recent: [], reasons: [], providers: [] });
    }
    const rows = async (sql) => (await db.execute(sql)).rows || [];
    const one = async (sql) => (await db.execute(sql)).rows[0] || {};
    const n = (r, k) => Number(r[k] || 0);
    const t = await one("SELECT COUNT(*) c FROM deleted_users WHERE date(created_at,'+9 hours') = date('now','+9 hours')");
    const tot = await one("SELECT COUNT(*) c FROM deleted_users");
    const sd = await one("SELECT COUNT(*) c FROM deleted_users WHERE date(created_at,'+9 hours') = date('now','+9 hours') AND signup_date = date('now','+9 hours')");
    const recent = await rows("SELECT orig_user_id, provider, signup_source, last_platform, signup_date, reason, date(created_at,'+9 hours') AS deleted_date, time(created_at,'+9 hours') AS deleted_time FROM deleted_users ORDER BY id DESC LIMIT 20");
    const reasons = await rows("SELECT COALESCE(NULLIF(reason,''),'(미응답)') AS reason, COUNT(*) AS cnt FROM deleted_users GROUP BY reason ORDER BY cnt DESC");
    const providers = await rows("SELECT COALESCE(NULLIF(provider,''),'-') AS provider, COUNT(*) AS cnt FROM deleted_users GROUP BY provider ORDER BY cnt DESC");
    return res.status(200).json({
      today: n(t, 'c'), total: n(tot, 'c'), sameDayToday: n(sd, 'c'),
      recent: recent.map(x => ({
        origUserId: Number(x.orig_user_id || 0), provider: x.provider || '-', signupSource: x.signup_source || '',
        lastPlatform: x.last_platform || '', signupDate: x.signup_date || '', reason: x.reason || '',
        deletedAt: ((x.deleted_date || '') + ' ' + String(x.deleted_time || '').slice(0, 5)).trim(),
        sameDay: !!(x.signup_date && x.deleted_date && x.signup_date === x.deleted_date),
      })),
      reasons: reasons.map(x => ({ reason: x.reason, cnt: Number(x.cnt || 0) })),
      providers: providers.map(x => ({ provider: x.provider, cnt: Number(x.cnt || 0) })),
    });
  }

  // 대시보드 회원 '수'만 필요할 때: 전체 목록(상관 서브쿼리로 수 초) 대신 COUNT 1줄 → 즉시.
  if (req.query.count) {
    // count=members: 운영자 대시보드용 — 가입 회원 '수'만(PII 없음). 전체/오늘 신규.
    if (req.query.count === 'members') {
      if (!requireAdminOrOperator(req, res)) return;
      const c = (await db.execute("SELECT COUNT(*) AS total, SUM(CASE WHEN date(created_at,'+9 hours')=date('now','+9 hours') THEN 1 ELSE 0 END) AS today_new FROM users")).rows[0] || {};
      return res.status(200).json({ total: Number(c.total || 0), todayNew: Number(c.today_new || 0) });
    }
    if (!requireAdmin(req, res)) return;
    const c = (await db.execute("SELECT COUNT(*) AS n FROM users")).rows[0] || {};
    return res.status(200).json({ count: Number(c.n || 0) });
  }

  // 회원 세그먼트(관리자): 최근 활동일(last_seen_at·user_visits 중 늦은 쪽) 기준.
  //  활동=최근7일 AND 방문2일+(재방문 증명) / 잠재=최근7일이지만 1회방문 OR 8~29일 / 이탈=30일+.
  //  (1회만 방문한 최근 유저는 리텐션 미증명이라 활동 대신 잠재로) 활동신호 없으면 가입일 대체. 서버 집계라 PII 미전송.
  if (req.query.segments !== undefined) {
    if (!requireAdminOrOperator(req, res)) return;  // 회원 세그먼트 집계(PII 없음) — 운영자 대시보드 허용
    const r = (await db.execute(`
      WITH m AS (
        SELECT u.id,
          date(u.created_at,'+9 hours') AS signup_day,
          MAX(
            COALESCE(date(u.last_seen_at,'+9 hours'),'1970-01-01'),
            COALESCE((SELECT MAX(v.visit_date) FROM user_visits v WHERE v.user_id=u.id),'1970-01-01')
          ) AS last_active,
          (SELECT COUNT(*) FROM user_visits v WHERE v.user_id=u.id) AS visit_days
        FROM users u
      ),
      r AS (
        SELECT visit_days,
          CAST(julianday(date('now','+9 hours')) - julianday(CASE WHEN last_active='1970-01-01' THEN signup_day ELSE last_active END) AS INTEGER) AS rec,
          CAST(julianday(date('now','+9 hours')) - julianday(signup_day) AS INTEGER) AS s_ago
        FROM m
      )
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN rec <= 7 AND visit_days >= 2 THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN (rec <= 7 AND visit_days <= 1) OR (rec > 7 AND rec <= 29) THEN 1 ELSE 0 END) AS potential,
        SUM(CASE WHEN rec > 29 THEN 1 ELSE 0 END) AS churned,
        SUM(CASE WHEN s_ago <= 7 THEN 1 ELSE 0 END) AS new7,
        SUM(CASE WHEN visit_days <= 1 AND s_ago > 7 AND rec > 7 THEN 1 ELSE 0 END) AS oneshot
      FROM r`)).rows[0] || {};
    const n = k => Number(r[k] || 0);
    return res.status(200).json({
      total: n('total'), active: n('active'), potential: n('potential'),
      churned: n('churned'), new7: n('new7'), oneshot: n('oneshot'),
    });
  }

  if (req.query.leaderboard) {
    // 이 달의 후기왕 — 월별(KST) 후기 등록 수 랭킹 TOP10 (공개, PII 최소: 닉네임·프로필이미지만)
    if (req.query.leaderboard === 'reviews') {
      let month = String(req.query.month || '').trim();
      if (!/^\d{4}-\d{2}$/.test(month)) {
        const kst = new Date(Date.now() + 9 * 3600 * 1000);   // 기본: 이번 달(KST)
        month = kst.getUTCFullYear() + '-' + String(kst.getUTCMonth() + 1).padStart(2, '0');
      }
      if (month < '2026-11') {   // 서비스 시작월(2026-11) 이전은 노출 안 함(클라 월네비 하한과 동일)
        res.setHeader('Cache-Control', 'public, s-maxage=3600');
        return res.status(200).json([]);
      }
      let rows = [];
      try {
        rows = (await db.execute({
          sql: `SELECT u.id AS user_id, u.nickname AS nickname, u.profile_image AS profile_image, COUNT(*) AS count
                FROM reviews r JOIN users u ON u.id = r.user_id
                WHERE r.user_id IS NOT NULL AND COALESCE(r.hidden,0)=0
                  AND strftime('%Y-%m', r.created_at, '+9 hours') = ?
                GROUP BY r.user_id
                ORDER BY count DESC, MIN(r.created_at) ASC
                LIMIT 10`,
          args: [month]
        })).rows;
      } catch (e) { rows = []; }
      // max-age=0 → 브라우저/앱 웹뷰(WKWebView)는 매번 재검증(자기 캐시의 옛 랭킹을 재사용하지 않음 →
      // "앱 재시작해야 갱신되던" 문제 수정). s-maxage로 CDN만 짧게 캐시해 원본(reviews GROUP BY) 보호.
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
      return res.status(200).json(rows.map((x, i) => ({
        rank: i + 1,
        userId: x.user_id,
        nickname: x.nickname || '익명',
        profileImage: x.profile_image || '',
        count: Number(x.count) || 0
      })));
    }
    const result = await db.execute(`
      SELECT u.nickname AS nickname, COUNT(*) AS count
      FROM places p
      JOIN users u ON u.id = p.founder_user_id
      WHERE p.founder_user_id IS NOT NULL
      GROUP BY p.founder_user_id
      ORDER BY count DESC, MIN(p.created_at) ASC
      LIMIT 1
    `);
    const top = result.rows[0];
    if (!top) return res.status(200).json({ nickname: '', count: 0 });
    return res.status(200).json({ nickname: top.nickname || '', count: Number(top.count) });
  }

  // 이웃찾기 댓글 목록(공개) GET ?comments=1&postId= — 글 상세 펼칠 때 로드. 시간순(대화 흐름).
  if (req.query.comments !== undefined) {
    await ensureSeoichuCommentsTable(db);
    const postId = Number(req.query.postId);
    if (!postId) return res.status(400).json({ error: 'postId가 필요해요.' });
    let rows = [];
    try {
      rows = (await db.execute({
        sql: `SELECT c.id AS id, c.content AS content, c.created_at AS created_at, c.user_id AS user_id,
                     u.nickname AS nickname, u.provider AS provider,
                     u.url_platform AS url_platform, u.url_id AS url_id, u.profile_image AS profile_image
              FROM seoichu_comments c JOIN users u ON u.id = c.user_id
              WHERE c.post_id = ? AND COALESCE(c.hidden,0)=0
              ORDER BY c.created_at ASC, c.id ASC`,
        args: [postId]
      })).rows;
    } catch (e) { rows = []; }
    res.setHeader('Cache-Control', 'private, no-store'); // 실시간 + 작성자 삭제버튼 개인화라 공유캐시 금지
    return res.status(200).json(rows.map(x => ({
      id: x.id,
      userId: x.user_id,
      content: x.content,
      createdAt: x.created_at,
      nickname: x.nickname || '익명',
      provider: x.provider || '',
      urlPlatform: x.url_platform || '',
      urlId: x.url_id || '',
      profileImage: x.profile_image || ''
    })));
  }

  // 서이추 게시판 글 목록(공개) — 블로그 등록자가 쓴 글만. 프사·닉·작성시간·작성글·블로그.
  // GET ?seoichu=1&limit=&offset=. 커뮤니티 '서이추' 세그먼트.
  if (req.query.seoichu !== undefined) {
    await ensureSeoichuTable(db);
    await ensureSeoichuCommentsTable(db); // comment_count 서브쿼리용
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 30));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    let rows = [];
    try {
      rows = (await db.execute({
        sql: `SELECT s.id AS id, s.content AS content, s.created_at AS created_at, s.user_id AS user_id,
                     u.nickname AS nickname, u.provider AS provider,
                     u.url_platform AS url_platform, u.url_id AS url_id, u.profile_image AS profile_image,
                     (SELECT COUNT(*) FROM seoichu_comments c WHERE c.post_id = s.id AND COALESCE(c.hidden,0)=0) AS comment_count
              FROM seoichu_posts s JOIN users u ON u.id = s.user_id
              WHERE COALESCE(s.hidden,0)=0 AND u.url_id IS NOT NULL AND u.url_id <> '' AND u.url_platform IN ('블로그','인스타그램')
              ORDER BY s.created_at DESC, s.id DESC
              LIMIT ? OFFSET ?`,
        args: [limit, offset]
      })).rows;
    } catch (e) { rows = []; }
    // 댓글은 항상 전부 노출이라 각 글에 임베드(글 id들로 1회 조회 → post_id별 그룹핑, N+1 방지).
    // 댓글 객체도 글과 마찬가지로 userId만 노출해 클라에서 삭제버튼 판정(공유캐시 안전).
    const commentsByPost = {};
    const ids = rows.map(r => r.id);
    if (ids.length) {
      let crows = [];
      try {
        crows = (await db.execute({
          sql: `SELECT c.id AS id, c.post_id AS post_id, c.content AS content, c.created_at AS created_at, c.user_id AS user_id,
                       u.nickname AS nickname, u.provider AS provider, u.profile_image AS profile_image
                FROM seoichu_comments c JOIN users u ON u.id = c.user_id
                WHERE c.post_id IN (${ids.map(() => '?').join(',')}) AND COALESCE(c.hidden,0)=0
                ORDER BY c.created_at ASC, c.id ASC`,
          args: ids
        })).rows;
      } catch (e) { crows = []; }
      for (const c of crows) {
        (commentsByPost[c.post_id] = commentsByPost[c.post_id] || []).push({
          id: c.id,
          userId: c.user_id,
          content: c.content || '',
          createdAt: c.created_at || '',
          nickname: c.nickname || '익명',
          provider: c.provider || '',
          profileImage: c.profile_image || ''
        });
      }
    }
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    return res.status(200).json(rows.map(x => ({
      id: x.id,
      userId: x.user_id,  // 작성자 식별(클라에서 currentUser.id와 비교해 삭제버튼 노출 — 캐시 안전)
      nickname: x.nickname || '익명',
      provider: x.provider || '',
      urlPlatform: x.url_platform || '',
      urlId: x.url_id || '',
      profileImage: x.profile_image || '',
      content: x.content || '',
      createdAt: x.created_at || '',
      comments: commentsByPost[x.id] || [],
      commentCount: (commentsByPost[x.id] || []).length
    })));
  }

  // 전체 회원 목록(이메일 등 PII 포함)은 관리자만
  if (!requireAdmin(req, res)) return;
  // 집계용 테이블 보장(후기/접속 테이블이 아직 없을 수 있음)
  try { await db.execute("CREATE TABLE IF NOT EXISTS user_visits (user_id INTEGER NOT NULL, visit_date TEXT NOT NULL, UNIQUE(user_id, visit_date))"); } catch (e) {}
  try { await db.execute("ALTER TABLE users ADD COLUMN last_seen_at TEXT"); } catch (e) {}
  try { await db.execute("ALTER TABLE users ADD COLUMN last_platform TEXT"); } catch (e) {}
  try { await db.execute("ALTER TABLE users ADD COLUMN heard_from TEXT"); } catch (e) {}
  try { await db.execute("ALTER TABLE users ADD COLUMN heard_from_text TEXT"); } catch (e) {}
  try { await db.execute("ALTER TABLE users ADD COLUMN heard_shown INTEGER DEFAULT 0"); } catch (e) {}
  // 회원별 제보수/후기수 상관 서브쿼리(회원마다 campaigns/reviews 스캔)가 인덱스 없이 수 초 걸림 → 인덱스로 seek.
  try { await db.execute("CREATE INDEX IF NOT EXISTS idx_campaigns_user_id ON campaigns(user_id)"); } catch (e) {}
  try { await db.execute("CREATE INDEX IF NOT EXISTS idx_reviews_user_id ON reviews(user_id)"); } catch (e) {}
  const result = await db.execute(`
    SELECT u.*,
      (SELECT COUNT(*) FROM campaigns c WHERE c.user_id = u.id) AS report_count,
      (SELECT COUNT(*) FROM reviews r WHERE r.user_id = u.id) AS review_count,
      (SELECT COUNT(*) FROM user_visits v WHERE v.user_id = u.id) AS visit_count,
      (SELECT MAX(v.visit_date) FROM user_visits v WHERE v.user_id = u.id) AS last_visit_date,
      (SELECT MAX(v.visit_date) FROM user_visits v WHERE v.user_id = u.id AND v.visit_date < date('now','+9 hours')) AS prior_visit_date
    FROM users u ORDER BY u.id DESC`);
  return res.status(200).json(result.rows.map(toUser));
};
