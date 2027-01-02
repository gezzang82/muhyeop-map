// 스토리지 정리 (운영, TURSO_PROD_*). Turso 파일크기(=스토리지 과금) 절감.
// 대상(안전·비파괴 위주):
//   ① ig_assets: 발행 후 죽은 이미지 삭제. 보존=ref-*(레퍼런스)·wtsrc-*(웹툰원본 재사용)·story-latest(수동발행 현재본)·최근 N_IG일.
//   ② scrape_runs: 순수 실행로그, N_RUNS일 초과 삭제.
//   ③ scraped_items: registered/rejected 행의 '무거운 텍스트 컬럼만 NULL'(source_id/status는 보존 → 크롤러 dedup 안 깨짐). N_SLIM일 초과.
// ⚠️ scraped_items 행 자체는 삭제하지 않음(포블로그·서울오빠 등이 source_id로 재수집 판정 → 삭제하면 재수집·재AI 폭증).
// 만료 캠페인은 scripts/purge-expired-campaigns.js 가 담당(여기 미포함).
// 사용: node scripts/purge-storage.js            (DRY)
//       node scripts/purge-storage.js apply       (실제)
// 주기 실행은 crawl-worker.js 일일 maintenance가 호출(runStoragePurge).
const fs = require('fs');
const ef = '.env' + '.local';
try { fs.readFileSync(__dirname + '/../' + ef, 'utf8').split('\n').forEach(l => { const m = l.match(/^([A-Z_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ''); }); } catch (_e) {}
const { createClient } = require('@libsql/client');

const IG_KEEP_DAYS = 7;     // 최근 ig_assets 보존(예약발행 여유)
const RUNS_KEEP_DAYS = 14;  // scrape_runs 로그 보존
const SLIM_DAYS = 14;       // scraped_items 텍스트 슬림 대상 나이

// registered/rejected 행에서 비울(대용량/불필요) 텍스트 컬럼. source_id/status/platform/created_at/auto_seen 등 구조값은 보존.
const SLIM_COLS = ['source_url', 'name', 'address', 'content', 'hours', 'days', 'flags', 'thumbnail', 'category', 'channel', 'dedupe_status', 'auto_note', 'reviewed_at'];

async function runStoragePurge(db, { apply = false, vacuum = false, log = console.log } = {}) {
  const n = async (s) => Number((await db.execute(s)).rows[0].n);

  // ① ig_assets
  const igWhere = `id NOT LIKE 'ref-%' AND id NOT LIKE 'wtsrc-%' AND id <> 'story-latest' AND created_at < datetime('now','-${IG_KEEP_DAYS} days')`;
  const igN = await n(`SELECT COUNT(*) n FROM ig_assets WHERE ${igWhere}`);
  const igMB = (Number((await db.execute(`SELECT COALESCE(SUM(length(data)),0) n FROM ig_assets WHERE ${igWhere}`)).rows[0].n) / 1048576).toFixed(1);
  log(`① ig_assets 삭제대상: ${igN}행 ~${igMB}MB (보존: ref-*/wtsrc-*/story-latest/최근${IG_KEEP_DAYS}일)`);
  if (apply && igN) await db.execute(`DELETE FROM ig_assets WHERE ${igWhere}`);

  // ② scrape_runs
  const runWhere = `run_at < datetime('now','-${RUNS_KEEP_DAYS} days')`;
  const runN = await n(`SELECT COUNT(*) n FROM scrape_runs WHERE ${runWhere}`);
  log(`② scrape_runs 삭제대상: ${runN}행 (>${RUNS_KEEP_DAYS}일)`);
  if (apply && runN) {
    // 배치 삭제(대량)
    let looped = 0;
    while (true) {
      const r = await db.execute(`DELETE FROM scrape_runs WHERE id IN (SELECT id FROM scrape_runs WHERE ${runWhere} LIMIT 5000)`);
      if (!r.rowsAffected) break;
      if (++looped > 200) break;
    }
  }

  // ③ scraped_items 텍스트 슬림(행 유지, dedup 보존)
  const slimWhere = `status IN ('registered','rejected') AND created_at < datetime('now','-${SLIM_DAYS} days') AND (source_url IS NOT NULL OR content IS NOT NULL OR address IS NOT NULL)`;
  const slimN = await n(`SELECT COUNT(*) n FROM scraped_items WHERE ${slimWhere}`);
  log(`③ scraped_items 텍스트 슬림대상: ${slimN}행 (registered/rejected >${SLIM_DAYS}일, source_id/status는 보존)`);
  if (apply && slimN) {
    const setClause = SLIM_COLS.map((c) => `"${c}"=NULL`).join(', ');
    let looped = 0;
    while (true) {
      const r = await db.execute(`UPDATE scraped_items SET ${setClause} WHERE id IN (SELECT id FROM scraped_items WHERE ${slimWhere} LIMIT 5000)`);
      if (!r.rowsAffected) break;
      if (++looped > 300) break;
    }
  }

  if (apply && vacuum) {
    // ⚠️ Turso(libSQL)는 클라이언트 프로토콜로 VACUUM/auto_vacuum을 막는다("SQL not allowed statement").
    //    → 물리 파일 압축은 불가. 삭제로 생긴 빈 페이지(freelist)는 이후 크롤러 쓰기가 재사용 → 파일이 더 안 커짐(증가 차단).
    //    물리 크기를 당장 줄이려면 Turso 대시보드/CLI 레벨 조치 필요(dump→재생성). 여기선 시도만 하고 실패해도 무시.
    try {
      await db.execute('VACUUM');
      log('④ VACUUM 완료(파일 압축)');
    } catch (e) {
      log(`④ VACUUM 미지원(Turso) — 건너뜀. 빈 공간은 이후 쓰기가 재사용(파일 증가 차단). [${e.code || e.message.slice(0, 40)}]`);
    }
  }
  return { igN, runN, slimN };
}

module.exports = { runStoragePurge };

if (require.main === module) {
  const APPLY = process.argv.includes('apply');
  const VAC = process.argv.includes('vacuum') || APPLY; // apply면 기본 vacuum
  (async () => {
    const db = createClient({ url: process.env.TURSO_PROD_URL, authToken: process.env.TURSO_PROD_AUTH_TOKEN });
    console.log(APPLY ? '🔴 APPLY' : '🟡 DRY');
    await runStoragePurge(db, { apply: APPLY, vacuum: APPLY && VAC });
    if (!APPLY) console.log('실행: node scripts/purge-storage.js apply');
  })().catch((e) => { console.error(e); process.exit(1); });
}
