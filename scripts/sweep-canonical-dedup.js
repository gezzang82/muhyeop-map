// 카카오 정식명 기반 소급 정규화 + 중복매장 병합 (운영 TURSO_PROD_*).
// 목적: 플랫폼마다 상호를 다르게 줘(학원 중간삽입·점 접미·공백) 좌표는 같은데 이름이 달라 쪼개진
//       중복 매장을, 카카오 정식명(네이버와 별개 쿼터·정식명 일치 확인됨)으로 통일 후 병합.
//       생존 레코드 이름을 카카오 정식명으로 맞춰 '미래 신규 등록(insertPlace도 카카오 정식명)'과 일치 → 재발 방지.
// 방식: 좌표 ≤50m 클러스터 → (normKey 동일) OR (어간≥5자 동일)인 것만 같은 매장으로 묶음(다른 브랜드 보호).
//       그룹별 생존=캠페인+후기+추천 많은 쪽. 카카오 정식명(≤50m·어간공유 게이트) 있으면 생존 이름 교정.
//       캠페인/후기/추천/신고 이관 후 중복 삭제. 멱등.
// 사용: node scripts/sweep-canonical-dedup.js            (DRY, 변경 안 함)
//       node scripts/sweep-canonical-dedup.js apply       (실제 적용)
//       node scripts/sweep-canonical-dedup.js apply 300   (최대 300그룹만 — 배치)
const fs = require('fs');
const env = fs.readFileSync(__dirname + '/../.env.local', 'utf8');
const get = (k) => (env.match(new RegExp('^' + k + '=(.*)$', 'm')) || [])[1]?.replace(/^["']|["']$/g, '').trim();
const { createClient } = require('@libsql/client');
const APPLY = process.argv[2] === 'apply';
const LIMIT = Number(process.argv[3]) || Infinity;
const KEY = get('KAKAO_CLIENT_ID');
const db = createClient({ url: get('TURSO_PROD_URL'), authToken: get('TURSO_PROD_AUTH_TOKEN') });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hav = (a, b, c, d) => { const R = 6371000, t = (x) => x * Math.PI / 180; const dL = t(c - a), dO = t(d - b); const h = Math.sin(dL / 2) ** 2 + Math.cos(t(a)) * Math.cos(t(c)) * Math.sin(dO / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
const normKey = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
const stemKey = (s) => normKey(s).replace(/학원|스튜디오/g, '').replace(/지점$|점$/, '');

// 카카오 정식명: 좌표 ≤50m 매치의 place_name. 어간 공유(엉뚱한 옆가게 방지) 게이트.
async function kakaoCanon(name, lat, lng, groupStem) {
  if (!KEY) return null;
  try {
    const r = await fetch(`https://dapi.kakao.com/v2/local/search/keyword.json?query=${encodeURIComponent(name)}&size=5`, { headers: { Authorization: `KakaoAK ${KEY}` } });
    if (!r.ok) return null;
    const docs = (await r.json()).documents || [];
    for (const it of docs) {
      const nx = Number(it.x), ny = Number(it.y);
      if (!(nx > 124 && nx < 132 && ny > 33 && ny < 39.5)) continue;
      const d = hav(lat, lng, ny, nx);
      if (d > 50) continue;
      const nm = String(it.place_name || '').trim();
      if (!nm) continue;
      const ks = stemKey(nm);
      // 어간 공유 검증: 그룹 어간과 포함관계(≥4자) — 전혀 다른 POI면 스킵
      const sh = ks.length <= groupStem.length ? ks : groupStem, lo = ks.length <= groupStem.length ? groupStem : ks;
      if (!(sh.length >= 4 && lo.includes(sh))) return null;
      return { name: nm, dist: Math.round(d) };
    }
  } catch (e) {}
  return null;
}

(async () => {
  const places = (await db.execute("SELECT id,name,lat,lng FROM places WHERE COALESCE(hidden,0)=0 AND lat IS NOT NULL AND lng IS NOT NULL")).rows;
  const cc = {}, rc = {}, rec = {};
  for (const [tbl, map] of [['campaigns', cc], ['reviews', rc], ['place_recommends', rec]]) {
    try { (await db.execute(`SELECT place_id,COUNT(*) n FROM ${tbl} GROUP BY place_id`)).rows.forEach((r) => map[r.place_id] = Number(r.n || 0)); } catch (e) {}
  }
  const score = (p) => (cc[p.id] || 0) + (rc[p.id] || 0) + (rec[p.id] || 0);

  // 좌표 그리드(~55m) + 9이웃 유니온파인드로 ≤50m 클러스터
  const B = 0.0005;
  const bk = (p) => `${Math.round(p.lat / B)}_${Math.round(p.lng / B)}`;
  const buckets = {}; places.forEach((p) => { (buckets[bk(p)] = buckets[bk(p)] || []).push(p); });
  const parent = {}; const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  places.forEach((p) => parent[p.id] = p.id);
  const union = (a, b) => { parent[find(a)] = find(b); };
  for (const p of places) {
    const [gx, gy] = bk(p).split('_').map(Number);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const nb = buckets[`${gx + dx}_${gy + dy}`]; if (!nb) continue;
      for (const q of nb) {
        if (q.id <= p.id) continue;
        if (hav(p.lat, p.lng, q.lat, q.lng) > 50) continue;
        // 같은 매장 판정: normKey 동일 OR (어간≥5자 동일)
        const pn = normKey(p.name), qn = normKey(q.name);
        if (pn === qn || (stemKey(p.name).length >= 5 && stemKey(p.name) === stemKey(q.name))) union(p.id, q.id);
      }
    }
  }
  // 클러스터 모으기
  const byRoot = {}; for (const p of places) { const r = find(p.id); (byRoot[r] = byRoot[r] || []).push(p); }
  let groups = Object.values(byRoot).filter((g) => g.length >= 2);
  groups.forEach((g) => g.sort((a, b) => score(b) - score(a) || a.id - b.id));
  groups.sort((a, b) => b.length - a.length);

  console.log(`${APPLY ? '🔧 APPLY' : '👀 DRY'} | 병합 그룹 ${groups.length} · 삭제될 중복 ${groups.reduce((s, g) => s + g.length - 1, 0)}개${LIMIT < Infinity ? ` (최대 ${LIMIT}그룹)` : ''}\n`);

  let done = 0, renamed = 0, movedC = 0, delP = 0;
  for (const g of groups) {
    if (done >= LIMIT) break;
    done++;
    const keep = g[0], drops = g.slice(1);
    const gStem = stemKey(keep.name);
    // 변형(이름 제각각)이면 카카오 정식명 조회해 생존 이름 통일. 완전동일명 그룹은 조회 생략(이미 통일됨).
    const allSame = g.every((p) => normKey(p.name) === normKey(keep.name));
    let canonName = null;
    if (!allSame) { const c = await kakaoCanon(keep.name, keep.lat, keep.lng, gStem); if (c) canonName = c.name; await sleep(60); }
    const willRename = canonName && normKey(canonName) !== normKey(keep.name);
    console.log(`● KEEP [${keep.id}] "${keep.name}"${willRename ? ` → 정식명 "${canonName}"` : ''} (협${cc[keep.id]||0}/후${rc[keep.id]||0}/추${rec[keep.id]||0})`);
    for (const d of drops) console.log(`   ↳ 삭제 [${d.id}] "${d.name}" (협${cc[d.id]||0}) → 협 이관`);

    if (APPLY) {
      for (const d of drops) {
        const r = await db.execute({ sql: "UPDATE campaigns SET place_id=? WHERE place_id=?", args: [keep.id, d.id] }); movedC += r.rowsAffected || 0;
        await db.execute({ sql: "UPDATE reviews SET place_id=? WHERE place_id=?", args: [keep.id, d.id] }).catch(() => {});
        await db.execute({ sql: "UPDATE reports SET place_id=? WHERE place_id=?", args: [keep.id, d.id] }).catch(() => {});
        await db.execute({ sql: "UPDATE OR IGNORE place_recommends SET place_id=? WHERE place_id=?", args: [keep.id, d.id] }).catch(() => {});
        await db.execute({ sql: "DELETE FROM place_recommends WHERE place_id=?", args: [d.id] }).catch(() => {});
        await db.execute({ sql: "DELETE FROM places WHERE id=?", args: [d.id] }); delP++;
      }
      if (willRename) { await db.execute({ sql: "UPDATE places SET name=? WHERE id=?", args: [canonName, keep.id] }); renamed++; }
    }
  }
  console.log(`\n${APPLY ? '✅ 완료' : '(DRY)'}: 그룹 ${done} · 이름교정 ${renamed} · 캠페인 이관 ${movedC} · 매장 삭제 ${delP}`);
  if (!APPLY) console.log('적용: node scripts/sweep-canonical-dedup.js apply');
  process.exit(0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
