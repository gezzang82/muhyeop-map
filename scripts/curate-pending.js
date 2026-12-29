// 승인대기(scraped_items status='pending') 정리 (운영 TURSO_PROD_*). DRY 기본 / 'apply' 실제.
// 규칙:
//  (A) 마감 지난(만료) 건 → status='rejected' (어차피 공개화면에 안 뜸, 죽은 대기건 청소).
//  (B) 마감 유효/상시 건 → auto_seen=0 리셋 → 오토파일럿이 다음 패스에 '재평가'.
//      _geocode에 카카오 지오코딩이 추가돼(2026-12-29) 좌표변환 실패분이 재해석·재등록되고,
//      채널없음·카테고리·중복의심 등 진짜 사람 검토건은 오토파일럿이 다시 보류(auto_seen=1)로 재triage.
//  ⚠️ (B)는 크롤러가 새 _geocode를 require해야 효과 → 크롤러 재시작 필요. 오토파일럿 페일세이프(저신뢰 보류)로 안전.
// 사용: node scripts/curate-pending.js        (DRY)
//       node scripts/curate-pending.js apply   (실제)
const fs = require('fs');
const env = fs.readFileSync(__dirname + '/../.env.local', 'utf8');
const get = (k) => (env.match(new RegExp('^' + k + '=(.*)$', 'm')) || [])[1]?.replace(/^["']|["']$/g, '').trim();
const { createClient } = require('@libsql/client');
const APPLY = process.argv[2] === 'apply';
const db = createClient({ url: get('TURSO_PROD_URL'), authToken: get('TURSO_PROD_AUTH_TOKEN') });
const todayKST = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

(async () => {
  const rows = (await db.execute("SELECT id, deadline FROM scraped_items WHERE status='pending'")).rows;
  const expired = [], active = [];
  for (const r of rows) {
    const dl = String(r.deadline || '').trim();
    if (dl && dl < todayKST) expired.push(r.id); else active.push(r.id);
  }
  console.log(`${APPLY ? '🔧 APPLY' : '👀 DRY'} | 승인대기 ${rows.length}`);
  console.log(`  (A) 만료 → 반려: ${expired.length}건`);
  console.log(`  (B) 유효/상시 → auto_seen 리셋(오토파일럿 재처리): ${active.length}건`);

  if (APPLY) {
    const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };
    let rej = 0, rst = 0;
    for (const ids of chunk(expired, 200)) {
      const ph = ids.map(() => '?').join(',');
      const r = await db.execute({ sql: `UPDATE scraped_items SET status='rejected', reviewed_at=datetime('now','+9 hours') WHERE id IN (${ph}) AND status='pending'`, args: ids });
      rej += r.rowsAffected || 0;
    }
    for (const ids of chunk(active, 200)) {
      const ph = ids.map(() => '?').join(',');
      const r = await db.execute({ sql: `UPDATE scraped_items SET auto_seen=0, auto_note=NULL WHERE id IN (${ph}) AND status='pending'`, args: ids });
      rst += r.rowsAffected || 0;
    }
    console.log(`\n✅ 완료: 반려 ${rej} · 재처리대기(auto_seen=0) ${rst}`);
    console.log('   → 크롤러 재시작하면 오토파일럿이 카카오 지오코딩으로 유효건 재평가(좌표실패 복구·재등록, 나머지 재보류).');
  } else {
    console.log('\n적용: node scripts/curate-pending.js apply');
  }
  process.exit(0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
