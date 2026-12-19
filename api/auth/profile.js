const { getDb } = require('../_db');
const { readSession, createSessionCookie } = require('./_session');
const { encField } = require('../_crypto'); // 이메일 필드 레벨 암호화(at-rest)

const URL_PLATFORM_DOMAINS = { '블로그': 'blog.naver.com/', '인스타그램': 'instagram.com/' };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// SNS 아이디 정규화: 공유 URL을 통째로 붙여넣어도(쿼리파라미터 ?igsh=/?mdxt= 포함) 순수 핸들만 저장.
//  링크는 'instagram.com/'+id 로 만들어지므로 도메인 프리픽스·@·쿼리/해시·하위경로를 제거해야 깨끗함.
function normalizeSnsId(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  s = s.replace(/^m?\.?instagram\.com\//i, '')
       .replace(/^(m\.)?blog\.naver\.com\//i, '')
       .replace(/^naver\.me\//i, '');
  s = s.replace(/^@+/, '');          // 선행 @
  s = s.split(/[?#]/)[0];            // 쿼리/해시 이후 제거(공유 추적파라미터)
  s = s.split('/')[0];              // 첫 경로 세그먼트만(블로그 하위경로 제거)
  s = s.trim().toLowerCase();        // 인스타/네이버블로그 ID는 소문자
  const m = s.match(/^[a-z0-9._-]+/); // 유효 핸들 문자만(인스타 . _ · 블로그 - _)
  return (m ? m[0] : '').slice(0, 60);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const session = readSession(req);
  if (!session) {
    res.status(401).json({ error: '로그인이 필요합니다.' });
    return;
  }

  const body = req.body || {};
  // 전달된 필드만 갱신(부분 업데이트) — MY 페이지에서 profileImage만 보내도 SNS/이메일이 지워지지 않게.
  const hasUrl = Object.prototype.hasOwnProperty.call(body, 'urlPlatform') || Object.prototype.hasOwnProperty.call(body, 'urlId');
  const hasEmail = Object.prototype.hasOwnProperty.call(body, 'email');
  const hasImage = Object.prototype.hasOwnProperty.call(body, 'profileImage');
  const hasNick = Object.prototype.hasOwnProperty.call(body, 'nickname');
  // 유입경로 질문(어떻게 알게 되셨어요?) — signup_source(가입경로)와 별도 컬럼
  const hasHeard = Object.prototype.hasOwnProperty.call(body, 'heardFrom');
  // 유입경로 화면 '노출' 로깅(퍼널): openHeardFrom 시 {heardShown:true} 핑 → 떴지만 미응답(이탈) 구분용
  const hasHeardShown = Object.prototype.hasOwnProperty.call(body, 'heardShown');
  const HEARD_CODES = ['naver', 'threads', 'kakao', 'instagram', 'google', 'daangn', 'muse', 'pickle', 'chatgpt', 'referral', 'store', 'etc'];

  let finalPlatform = '', finalId = '', finalEmail = '', finalImage = '', finalNick = '', finalHeard = '', finalHeardText = '';
  if (hasHeard) {
    finalHeard = String(body.heardFrom || '').trim();
    if (finalHeard && !HEARD_CODES.includes(finalHeard)) { res.status(400).json({ error: '잘못된 값입니다.' }); return; }
    finalHeardText = finalHeard === 'etc' ? String(body.heardFromText || '').trim().slice(0, 60) : '';
  }
  if (hasNick) {
    finalNick = String(body.nickname || '').replace(/\s+/g, ' ').trim().slice(0, 20);
    if (!finalNick) { res.status(400).json({ error: '닉네임을 입력해주세요.' }); return; }
  }
  if (hasUrl) {
    const { urlPlatform, urlId } = body;
    if (urlPlatform && !URL_PLATFORM_DOMAINS[urlPlatform]) {
      res.status(400).json({ error: '지원하지 않는 링크 플랫폼입니다.' });
      return;
    }
    // 공유 URL 통째 붙여넣기(쿼리파라미터 포함)·@·도메인 프리픽스를 제거해 순수 핸들만 저장
    finalId = urlPlatform && urlId ? normalizeSnsId(urlId) : '';
    // 정규화 후 빈 값이면 플랫폼도 비움(짝 유지)
    finalPlatform = finalId ? urlPlatform : '';
  }
  if (hasEmail) {
    finalEmail = String(body.email || '').trim();
    if (finalEmail && !EMAIL_RE.test(finalEmail)) {
      res.status(400).json({ error: '이메일 형식이 올바르지 않습니다.' });
      return;
    }
  }
  // 프로필 이미지(선택): 데이터 URI만, 리사이즈된 작은 이미지 전제(≤300KB). 빈 문자열이면 제거.
  if (hasImage) {
    finalImage = String(body.profileImage || '');
    if (finalImage && !/^data:image\/(png|jpeg|jpg|webp);base64,/.test(finalImage)) {
      res.status(400).json({ error: '이미지 형식이 올바르지 않습니다.' });
      return;
    }
    if (finalImage.length > 300000) {
      res.status(400).json({ error: '이미지 용량이 너무 커요.' });
      return;
    }
  }

  const db = getDb();
  try {
    await db.execute("ALTER TABLE users ADD COLUMN url_platform TEXT DEFAULT ''");
  } catch (e) {}
  try {
    await db.execute("ALTER TABLE users ADD COLUMN url_id TEXT DEFAULT ''");
  } catch (e) {}
  try { await db.execute("ALTER TABLE users ADD COLUMN profile_image TEXT"); } catch (e) {}
  if (hasHeard || hasHeardShown) {
    try { await db.execute("ALTER TABLE users ADD COLUMN heard_from TEXT"); } catch (e) {}
    try { await db.execute("ALTER TABLE users ADD COLUMN heard_from_text TEXT"); } catch (e) {}
    try { await db.execute("ALTER TABLE users ADD COLUMN heard_shown INTEGER DEFAULT 0"); } catch (e) {}
  }

  const sets = [], args = [];
  if (hasUrl) { sets.push('url_platform = ?', 'url_id = ?'); args.push(finalPlatform, finalId); }
  if (hasEmail) { sets.push('email = ?'); args.push(encField(finalEmail)); } // at-rest 암호화(빈값이면 encField가 '' 반환)
  if (hasImage) { sets.push('profile_image = ?'); args.push(finalImage); }
  if (hasNick) { sets.push('nickname = ?'); args.push(finalNick); }
  if (hasHeard) { sets.push('heard_from = ?', 'heard_from_text = ?'); args.push(finalHeard, finalHeardText); }
  if (hasHeardShown && body.heardShown) { sets.push('heard_shown = 1'); }   // 화면 떴음(1만 기록, 리셋 안 함)
  if (sets.length) {
    args.push(session.userId);
    await db.execute({ sql: `UPDATE users SET ${sets.join(', ')} WHERE id = ?`, args });
  }

  // 닉네임 변경 시, 작성자 닉네임 스냅샷도 함께 갱신 → '첫 후기' 뱃지(places.founder_nickname)·
  //  후기 author가 과거 닉네임으로 남아 현재 닉네임과 어긋나던 문제 방지(조회는 라이브 조인이 우선이나
  //  어드민 제보자검색·r.author 폴백까지 일치시키려 스냅샷도 동기화). 본인 소유 행만 갱신(바운디드).
  if (hasNick) {
    try { await db.execute({ sql: "UPDATE places SET founder_nickname = ? WHERE founder_user_id = ? AND founder_kind = 'review'", args: [finalNick, session.userId] }); } catch (e) {}
    try { await db.execute({ sql: "UPDATE reviews SET author = ? WHERE user_id = ?", args: [finalNick, session.userId] }); } catch (e) {}
  }

  // email은 users 테이블에만 저장(위 UPDATE). 세션 쿠키에는 담지 않음 → 제보/신고 시 userId로 DB 조회
  res.setHeader('Set-Cookie', createSessionCookie({
    userId: session.userId, nickname: hasNick ? finalNick : session.nickname, provider: session.provider
  }));
  const out = { ok: true };
  if (hasUrl) { out.urlPlatform = finalPlatform; out.urlId = finalId; }
  if (hasEmail) out.email = finalEmail;
  if (hasImage) out.profileImage = finalImage;
  if (hasNick) out.nickname = finalNick;
  if (hasHeard) out.heardFrom = finalHeard;
  res.status(200).json(out);
};
