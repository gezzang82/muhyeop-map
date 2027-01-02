#!/usr/bin/env node
/**
 * 로컬 크롤 워커 — 컴퓨터가 켜져 있는 동안 계속 수집 + AI 자동등록.
 *
 * Vercel(하루 1회·300초)의 한계를 우회한다. 서버 코드(api/_scrape·_autopilot)를 그대로
 * 재사용해 운영 Turso DB에 직접 반영하므로, Vercel 크론과 동일한 결과를 무제한으로 낸다.
 * 커서/auto_seen 기반이라 크론과 겹쳐 돌아도 안전(중복 적재는 UNIQUE로 무시).
 *
 * 실행:  node scripts/crawl-worker.js            (서울, 기본)
 *        node scripts/crawl-worker.js 서울,경기,부산,인천
 *        node scripts/crawl-worker.js 서울 45     (지역, 패스간 최소 대기초)
 * 멈춤:  Ctrl+C
 *
 * ⚠️ 운영 DB에 실제 등록한다(테스트 아님). .env.local 필요:
 *    TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, NAVER_SEARCH_CLIENT_ID/SECRET(지오코딩),
 *    OPENAI_API_KEY(신규매장 AI 판정 — 없으면 신규매장은 전부 검수큐로 빠짐, 오등록은 없음)
 */

const fs = require('fs');
const path = require('path');
const { createClient } = require('@libsql/client');

// .env.local 로드 — 숫자 포함 키 + 멀티라인 큰따옴표 값 지원.
// ⚠️ 2026-10-15 버그수정: 예전 정규식 `^([A-Z_]+)=`은 ①숫자 포함 키(APNS_KEY_P8의 끝 '8')를
//    아예 매칭 못 하고 ②멀티라인 .p8를 첫 줄만 읽어서, process.env.APNS_KEY_P8이 비어
//    apnsJwt() 실패 → iOS 하루요약 발송이 조용히 실패했음(안드 FCM은 단일줄 JSON이라 정상).
const envPath = path.join(__dirname, '..', '.env.local');
{
  const lines = fs.readFileSync(envPath, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Z0-9_]+)=(.*)$/);
    if (!m) continue;
    let val = m[2];
    if (val.startsWith('"') && !(val.length > 1 && val.endsWith('"'))) {
      // 닫는 따옴표가 있는 줄까지 이어붙여 멀티라인 값 복원(실제 개행 보존)
      const parts = [val.slice(1)];
      while (++i < lines.length) {
        if (lines[i].endsWith('"')) { parts.push(lines[i].slice(0, -1)); break; }
        parts.push(lines[i]);
      }
      val = parts.join('\n');
    } else {
      val = val.replace(/^["']|["']$/g, '');
    }
    process.env[m[1]] = val;
  }
}

const { runScrape, loadDedupe, SEOUL_AREA2, AREA2_BY_REGION } = require('../api/_scrape');
const { runAutopilot } = require('../api/_autopilot');
const { refreshStatsCache } = require('../api/_stats');
const { runStoragePurge } = require('./purge-storage');
const { notifyDailyDigest, notifyReengage, serviceAccount } = require('../api/_push');
// 인스타 발행은 서버(Vercel Cron, /api/campaigns?action=igcron)가 전담 — 크롤러는 수집만.

// 지역별 수집 단위(하위지역). '전체' 목록은 하위지역을 다 담지 않아 누락되므로 하위지역별로 순회한다.
//  서울=17개 하위지역, 경기=7개, 인천=경기>인천/부천/부평(collectIds가 매핑, mode=jeonche), 부산=전체(하위지역 미정의).
function subdistrictsFor(region) {
  if (region === '서울') return SEOUL_AREA2.map((a2) => ({ region, mode: a2 }));
  if (region === '경기') return AREA2_BY_REGION['경기'].map((a2) => ({ region, mode: a2 }));
  return [{ region, mode: 'jeonche' }]; // 인천(매핑됨)·부산 등
}

const regions = (process.argv[2] || '서울').split(',').map((s) => s.trim()).filter(Boolean);
const minWaitSec = Math.max(10, parseInt(process.argv[3], 10) || 30);
const IDLE_WAIT_SEC = 1800; // 새로 긁을 게 없을 때 대기(30분) — 유휴 패스의 DB 읽기 절감. 크롤 소스는 하루 단위 갱신이라 무해.

// ⚠️ 크롤러는 항상 '운영'을 대상으로 한다. dev DB 분리(2026-09-24) 이후 TURSO_DATABASE_URL=file:./dev.db 이므로,
//    운영 백업 크리덴셜(TURSO_PROD_*)이 있으면 그걸 우선한다(없을 때만 TURSO_DATABASE_URL 폴백).
const CRAWL_DB_URL = process.env.TURSO_PROD_URL || process.env.TURSO_DATABASE_URL;
const CRAWL_DB_TOKEN = process.env.TURSO_PROD_AUTH_TOKEN || process.env.TURSO_AUTH_TOKEN;
if (String(CRAWL_DB_URL || '').startsWith('file:')) {
  console.error('[crawl-worker] ⚠️ 운영이 아닌 로컬 dev.db를 가리킵니다. .env.local에 TURSO_PROD_URL/TURSO_PROD_AUTH_TOKEN 설정 필요.');
}
const db = createClient({ url: CRAWL_DB_URL, authToken: CRAWL_DB_TOKEN });
let _lastPopomonMs = 0; // 포포몬 reconcile은 ~4천 전수열거(~230s·DB읽기 많음)라 매 패스 금지 → 3시간 1회로 게이트(재시작 직후 1회 실행)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 19); // KST HH:MM:SS

let stopping = false;
process.on('SIGINT', () => { console.log('\n중단 요청 — 이번 패스 끝나고 종료합니다…'); stopping = true; });

// 크래시 방어: 미처리 프로미스 거부/예외로 프로세스가 죽는 것 방지(루프 try/catch의 사각지대).
// Node는 unhandledRejection/uncaughtException 시 기본적으로 프로세스를 종료하는데, 이 핸들러가
// 로그만 남기고 계속 돌게 한다 → 어쩌다 난 오류로 크롤러가 통째로 멈추는 일 없음. 원인은 파일에 기록.
const LOG_PATH = path.join(__dirname, '..', 'crawl-worker.log');
function logCrash(tag, e) {
  const when = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  const line = `[${when} KST] ${tag}: ${(e && e.stack) || e}\n`;
  try { fs.appendFileSync(LOG_PATH, line); } catch (_) {}
  console.error(`  ⚠️ [${ts()}] ${tag}: ${(e && e.message) || e} — 로그 기록 후 계속 진행`);
}
process.on('unhandledRejection', (reason) => logCrash('unhandledRejection', reason));
process.on('uncaughtException', (err) => logCrash('uncaughtException', err));

// ⚡ 무거운 per-pass 전체스캔(dedupe=places+campaigns, apPlaces=places) 캐시. 활성 시 30초마다 패스가 도는데
//   매 패스 이 둘을 풀스캔하면 Turso rows-read가 폭증(수십만 행×수백 패스/일 = 월 수십억 → 요금 급증의 주원인).
//   기존 '패스 내 stale 허용' 모델(insertPlace 쓰기시점 좌표+이름 가드가 중복매장 차단)을 '세션 내 HEAVY_TTL'로 확장.
//   autopilot이 등록한 매장은 apPlaces 배열에 push되어 TTL 내에도 최신 유지. TTL 경과 시 DB에서 재동기화.
let _dedupeCache = null, _apPlacesCache = null, _heavyAt = 0;
const HEAVY_TTL = 10 * 60 * 1000; // 10분

async function pass() {
  let collected = 0, more = false, remaining = 0;
  if (!_dedupeCache || Date.now() - _heavyAt > HEAVY_TTL) {
    _dedupeCache = await loadDedupe(db);
    _apPlacesCache = (await db.execute('SELECT id, name, lat, lng FROM places')).rows.map((r) => ({ id: r.id, name: r.name, lat: r.lat, lng: r.lng }));
    _heavyAt = Date.now();
  }
  const dedupe = _dedupeCache;
  const apPlaces = _apPlacesCache;
  for (const region of regions) {
    if (stopping) break;
    // 하위지역별로 순회 수집('전체' 목록이 하위지역을 다 안 담아서 누락되던 것 해결)
    for (const t of subdistrictsFor(region)) {
      if (stopping) break;
      const s = await runScrape({ db, platform: 'dinnerqueen', mode: t.mode, limit: 250, region: t.region, dedupe });
      collected += s.staged || 0;
      if ((s.newCandidates || 0) > (s.processed || 0)) more = true; // 아직 못 긁은 신규 남음
      const label = t.mode === 'jeonche' ? t.region : `${t.region}>${t.mode}`;
      console.log(`  [${ts()}] 수집(${label}): 신규 ${s.newCandidates} · 처리 ${s.processed} · 적재 ${s.staged} · 중복 ${s.dupActive}`);
    }
    // 지역의 하위지역을 다 긁은 뒤 AI 검증·등록 1회
    const a = await runAutopilot({ db, places: apPlaces });
    remaining = a.remaining;
    console.log(`  [${ts()}] └ [${region}] AI검증: 자동등록 ${a.registered} · 검수 ${a.review} · 스킵 ${a.skipped} · 남은대기 ${a.remaining}`);
  }
  // 강남맛집 (목록 1회로 전국 방문형 수집 → 지역 순회 불필요)
  if (!stopping) {
    const g = await runScrape({ db, platform: '강남맛집', limit: 8000, dedupe }); // all 피드 전량(≈6.5천), 지역순회 불필요
    if ((g.newCandidates || 0) > (g.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(강남맛집): 방문형 ${g.newCandidates} · 처리 ${g.processed} · 적재 ${g.staged} · 중복 ${g.dupActive}`);
    const ga = await runAutopilot({ db, places: apPlaces });
    remaining = ga.remaining;
    console.log(`  [${ts()}] └ [강남맛집] AI검증: 자동등록 ${ga.registered} · 검수 ${ga.review} · 스킵 ${ga.skipped} · 남은대기 ${ga.remaining}`);
  }
  // 링블 (방문형 카테고리 832 목록 순회 → 상세 파싱, 전국 1회)
  if (!stopping) {
    const rb = await runScrape({ db, platform: '링블', limit: 400, dedupe });
    if ((rb.newCandidates || 0) > (rb.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(링블): 방문형 처리 ${rb.processed} · 적재 ${rb.staged} · 중복 ${rb.dupActive}`);
    const ra = await runAutopilot({ db, places: apPlaces });
    remaining = ra.remaining;
    console.log(`  [${ts()}] └ [링블] AI검증: 자동등록 ${ra.registered} · 검수 ${ra.review} · 스킵 ${ra.skipped} · 남은대기 ${ra.remaining}`);
  }
  // 포블로그 (V2 목록 전량 커서 수집 → 상세 파싱, 전국)
  if (!stopping) {
    const fb = await runScrape({ db, platform: '포블로그', limit: 120, dedupe });
    if ((fb.newCandidates || 0) > (fb.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(포블로그): 신규 ${fb.newCandidates} · 처리 ${fb.processed} · 적재 ${fb.staged} · 중복 ${fb.dupActive} · 제외 ${fb.excluded}`);
    const fa = await runAutopilot({ db, places: apPlaces });
    remaining = fa.remaining;
    console.log(`  [${ts()}] └ [포블로그] AI검증: 자동등록 ${fa.registered} · 검수 ${fa.review} · 스킵 ${fa.skipped} · 남은대기 ${fa.remaining}`);
  }
  // 서울오빠 (방문형 cat=377 목록 순회 → 상세 파싱, 전국)
  if (!stopping) {
    const so = await runScrape({ db, platform: '서울오빠', limit: 200, dedupe });
    if ((so.newCandidates || 0) > (so.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(서울오빠): 처리 ${so.processed} · 적재 ${so.staged} · 중복 ${so.dupActive} · 제외 ${so.excluded}`);
    const soa = await runAutopilot({ db, places: apPlaces });
    remaining = soa.remaining;
    console.log(`  [${ts()}] └ [서울오빠] AI검증: 자동등록 ${soa.registered} · 검수 ${soa.review} · 스킵 ${soa.skipped} · 남은대기 ${soa.remaining}`);
  }
  // 리뷰노트 (v2 공개 API를 시/도별 city= 필터로 순회 → 지역마다 페이지 커서, 방문형·지원채널만 도로명 해석)
  if (!stopping) {
    const RN_REGIONS = ['서울', '경기', '인천', '강원', '대전', '세종', '충남', '충북', '부산', '울산', '경남', '경북', '대구', '광주', '전남', '전북', '제주'];
    let rnStaged = 0, rnEndAll = true;
    for (const region of RN_REGIONS) {
      if (stopping) break;
      const rn = await runScrape({ db, platform: '리뷰노트', region, limit: 200, dedupe });
      rnStaged += rn.staged || 0;
      if (!rn.reachedEnd) rnEndAll = false;
      console.log(`  [${ts()}]   리뷰노트:${region} page ${rn.fromPage}~${rn.toPage} 적재 ${rn.staged} 좌표실패 ${rn.geoFail} 중복 ${rn.dupActive}${rn.reachedEnd ? ' (끝→1)' : ''}`);
    }
    if (!rnEndAll) more = true; // 아직 한 바퀴 안 끝난 지역 있음
    console.log(`  [${ts()}] 수집(리뷰노트 17개 시/도): 총 적재 ${rnStaged}`);
    const rna = await runAutopilot({ db, places: apPlaces });
    remaining = rna.remaining;
    console.log(`  [${ts()}] └ [리뷰노트] AI검증: 자동등록 ${rna.registered} · 검수 ${rna.review} · 스킵 ${rna.skipped} · 남은대기 ${rna.remaining}`);
  }
  // 오마이블로그 (공개 REST API, active 목록 전량 → 방문형 A/C만, 상세에서 전체주소, 전국 1회)
  if (!stopping) {
    const omb = await runScrape({ db, platform: '오마이블로그', limit: 400, dedupe });
    if ((omb.newCandidates || 0) > (omb.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(오마이블로그): 처리 ${omb.processed} · 적재 ${omb.staged} · 주소실패 ${omb.geoFail} · 중복 ${omb.dupActive} · 제외 ${omb.excluded}`);
    const oa = await runAutopilot({ db, places: apPlaces });
    remaining = oa.remaining;
    console.log(`  [${ts()}] └ [오마이블로그] AI검증: 자동등록 ${oa.registered} · 검수 ${oa.review} · 스킵 ${oa.skipped} · 남은대기 ${oa.remaining}`);
  }
  // 구구다스 (공개 목록 JSON + 상세 HTML: 매장주소·좌표·방문시간, 방문형=AMZ027.001, 부산/경남 위주·전국)
  if (!stopping) {
    const gd = await runScrape({ db, platform: '구구다스', limit: 400, dedupe });
    if ((gd.newCandidates || 0) > (gd.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(구구다스): 처리 ${gd.processed} · 적재 ${gd.staged} · 주소없음 ${gd.geoFail} · 중복 ${gd.dupActive} · 제외 ${gd.excluded}`);
    const ga = await runAutopilot({ db, places: apPlaces });
    remaining = ga.remaining;
    console.log(`  [${ts()}] └ [구구다스] AI검증: 자동등록 ${ga.registered} · 검수 ${ga.review} · 스킵 ${ga.skipped} · 남은대기 ${ga.remaining}`);
  }
  // 라미라미 (회원전용 로그인 필요=RAMIRAMI_ID/PW, 창업자 허락. 방문형만: 숙박/맛집/뷰티/여행/반려. 상세에서 방문주소→승인 시 지오코딩)
  if (!stopping) {
    if (!process.env.RAMIRAMI_ID || !process.env.RAMIRAMI_PW) {
      console.log(`  [${ts()}] 수집(라미라미): 건너뜀 — RAMIRAMI_ID/RAMIRAMI_PW 미설정(.env.local)`);
    } else {
      const rr = await runScrape({ db, platform: '라미라미', limit: 300, dedupe });
      if ((rr.newCandidates || 0) > (rr.processed || 0)) more = true;
      console.log(`  [${ts()}] 수집(라미라미): 처리 ${rr.processed} · 적재 ${rr.staged} · 마감지남 ${rr.expired} · 주소없음 ${rr.noAddr} · 중복 ${rr.dupActive} · 제외 ${rr.excluded}${rr.error ? ' · ' + rr.error : ''}`);
      const ra = await runAutopilot({ db, places: apPlaces });
      remaining = ra.remaining;
      console.log(`  [${ts()}] └ [라미라미] AI검증: 자동등록 ${ra.registered} · 검수 ${ra.review} · 스킵 ${ra.skipped} · 남은대기 ${ra.remaining}`);
    }
  }
  // 레뷰 (revu.net→api.weble.net. REVU_ID/PW 있으면 인증 전체카탈로그(~3천), 없으면 공개 큐레이션 ~40. 방문형만)
  if (!stopping) {
    const rv = await runScrape({ db, platform: '레뷰', limit: 4000, dedupe });
    if ((rv.newCandidates || 0) > (rv.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(레뷰·${rv.mode}${rv.total ? '/' + rv.total : ''}): 처리 ${rv.processed} · 적재 ${rv.staged} · 주소없음/배송형 ${rv.noAddr} · 마감지남 ${rv.expired} · 중복 ${rv.dupActive} · 제외 ${rv.excluded}`);
    const rva = await runAutopilot({ db, places: apPlaces });
    remaining = rva.remaining;
    console.log(`  [${ts()}] └ [레뷰] AI검증: 자동등록 ${rva.registered} · 검수 ${rva.review} · 스킵 ${rva.skipped} · 남은대기 ${rva.remaining}`);
  }
  // 포포몬 (popomon.com 무인증. 활성목록 reconcile ~4천 전수열거라 무거움 → 3시간 1회만, 저빈도 게이트)
  if (!stopping && Date.now() - _lastPopomonMs > 3 * 3600e3) {
    _lastPopomonMs = Date.now();
    const pm = await runScrape({ db, platform: '포포몬', limit: 400, dedupe });
    if ((pm.newCandidates || 0) > (pm.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(포포몬${pm.campCount ? '/' + pm.campCount : ''}): 처리 ${pm.processed} · 적재 ${pm.staged} · 주소없음 ${pm.noAddr} · 마감지남 ${pm.expired} · 중복 ${pm.dupActive} · 제외 ${pm.excluded}`);
    const pma = await runAutopilot({ db, places: apPlaces });
    remaining = pma.remaining;
    console.log(`  [${ts()}] └ [포포몬] AI검증: 자동등록 ${pma.registered} · 검수 ${pma.review} · 스킵 ${pma.skipped} · 남은대기 ${pma.remaining}`);
  }
  // 미블 (mrblog.net 네이버 간편로그인 계정 → 쿠키세션 MRBLOG_COOKIE 재사용, 만료 시 재복사. 방문형만: 상세 도로명→승인 시 지오코딩)
  if (!stopping) {
    if (!process.env.MRBLOG_COOKIE) {
      console.log(`  [${ts()}] 수집(미블): 건너뜀 — MRBLOG_COOKIE 미설정(.env.local)`);
    } else {
      const mb = await runScrape({ db, platform: '미블', limit: 400, dedupe });
      if ((mb.newCandidates || 0) > (mb.processed || 0)) more = true;
      console.log(`  [${ts()}] 수집(미블): 처리 ${mb.processed} · 적재 ${mb.staged} · 마감지남 ${mb.expired} · 주소없음 ${mb.noAddr} · 중복 ${mb.dupActive} · 제외 ${mb.excluded}${mb.error ? ' · ' + mb.error : ''}`);
      const mba = await runAutopilot({ db, places: apPlaces });
      remaining = mba.remaining;
      console.log(`  [${ts()}] └ [미블] AI검증: 자동등록 ${mba.registered} · 검수 ${mba.review} · 스킵 ${mba.skipped} · 남은대기 ${mba.remaining}`);
    }
  }
  // 아싸뷰 (assaview.co.kr 무인증. 방문형만, 상세에 매장주소·방문시간. content/이름이 소개팅·파티면 비매장 제외. 증분이라 가벼움)
  if (!stopping) {
    const av = await runScrape({ db, platform: '아싸뷰', limit: 400, dedupe });
    if ((av.newCandidates || 0) > (av.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(아싸뷰): 처리 ${av.processed} · 적재 ${av.staged} · 마감연장갱신 ${av.renewed || 0} · 주소없음 ${av.noAddr} · 마감지남 ${av.expired} · 중복 ${av.dupActive} · 제외 ${av.excluded}`);
    const ava = await runAutopilot({ db, places: apPlaces });
    remaining = ava.remaining;
    console.log(`  [${ts()}] └ [아싸뷰] AI검증: 자동등록 ${ava.registered} · 검수 ${ava.review} · 스킵 ${ava.skipped} · 남은대기 ${ava.remaining}`);
  }
  // 놀러와 (cometoplay.kr 무인증 PHP SSR. 방문형 지역목록→상세. 증분(doneIds)이라 초기 캐치업만 무겁고 steady-state는 신규 소량)
  if (!stopping) {
    const cp = await runScrape({ db, platform: '놀러와', limit: 400, dedupe });
    if ((cp.newCandidates || 0) > (cp.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(놀러와): 처리 ${cp.processed} · 적재 ${cp.staged} · 주소없음 ${cp.noAddr} · 마감지남 ${cp.expired} · 중복 ${cp.dupActive} · 제외 ${cp.excluded}`);
    const cpa = await runAutopilot({ db, places: apPlaces });
    remaining = cpa.remaining;
    console.log(`  [${ts()}] └ [놀러와] AI검증: 자동등록 ${cpa.registered} · 검수 ${cpa.review} · 스킵 ${cpa.skipped} · 남은대기 ${cpa.remaining}`);
  }
  // 피클리 (picklykorea.kr 무인증 공개 JSON API. 허락 기반. 전체 활성 ≈45건 한 번에, naver_blog만·배송형/샤오홍슈 제외. 좌표 내장)
  if (!stopping) {
    const pk = await runScrape({ db, platform: '피클리', limit: 100, dedupe });
    if ((pk.newCandidates || 0) > (pk.processed || 0)) more = true;
    console.log(`  [${ts()}] 수집(피클리): 활성 ${pk.active} · 처리 ${pk.processed} · 적재 ${pk.staged} · 마감갱신 ${pk.renewed} · 주소없음 ${pk.noAddr} · 중복 ${pk.dupActive} · 제외 ${pk.excluded}`);
    const pka = await runAutopilot({ db, places: apPlaces });
    remaining = pka.remaining;
    console.log(`  [${ts()}] └ [피클리] AI검증: 자동등록 ${pka.registered} · 검수 ${pka.review} · 스킵 ${pka.skipped} · 남은대기 ${pka.remaining}`);
  }
  // ⚠️ 판정큐 드레인(2026-11-25): runAutopilot는 1회당 MAX_PER_RUN(300)만 처리 → 강남맛집처럼
  //  한 번에 대량 적재되면 플랫폼별 1회 판정으로는 다 못 비워 백로그가 패스를 넘어 누적되던 문제.
  //  패스 끝에서 remaining이 0이 될 때까지(또는 더 처리할 게 없을 때까지) 반복해 큐를 비우고 끝낸다.
  let drainGuard = 0;
  while (!stopping && remaining > 0 && drainGuard++ < 40) {
    const d = await runAutopilot({ db, places: apPlaces });
    remaining = d.remaining;
    if (d.processed === 0) break; // 남았는데 처리 0 = 전부 auto_seen=1(검수큐) → 더 돌 필요 없음
    console.log(`  [${ts()}] └ 드레인#${drainGuard}: 자동등록 ${d.registered} · 검수 ${d.review} · 스킵 ${d.skipped} · 남은대기 ${d.remaining}`);
  }
  return { collected, more, remaining };
}

// 월 1회 자동 정리(2026-12-01, 스토리지 정리 2027-01 추가). 크롤러가 매일 쌓아 Turso 파일크기(=스토리지 과금)가 계속 커지므로 자동화.
//  scrape_state 'campaign_purge' last_max_id=YYYYMM로 '이번 달 이미 함' 가드(기기 꺼져 있어도 다음 달 1회).
//  ⓐ 스토리지 정리(runStoragePurge): ig_assets 발행후 죽은 이미지 삭제 + scrape_runs 로그 14일+ 삭제 + scraped_items registered/rejected 텍스트 슬림(행·source_id 보존=dedup 안전) + incremental vacuum(회수).
//  ⓑ 만료 캠페인: 마감 N일+ 지난 날짜형 OR 상시(빈값) 등록 N일+ 지난 것. 활성·상시유효 불변. campaign_events도 함께.
//  보존 PURGE_RETAIN_DAYS(기본 30·최소 14). 60일은 만료분이 계속 쌓여 테이블이 불어나 30일로 낮춤(만료분은 이용자에게 비노출). 안전가드: 삭제대상이 활성×5 넘으면 중단.
async function maybeMonthlyPurge(db) {
  const now = new Date(Date.now() + 9 * 3600000); // KST
  const ym = now.getUTCFullYear() * 100 + (now.getUTCMonth() + 1); // YYYYMM
  try {
    const cur = (await db.execute(`SELECT last_max_id FROM scrape_state WHERE platform='campaign_purge'`)).rows[0];
    if (cur && Number(cur.last_max_id) >= ym) return; // 이번 달 이미 실행
  } catch (e) { return; }
  // ⓐ 스토리지 정리(만료정리와 같은 월 1회 cadence). 실패해도 만료정리는 계속.
  try {
    const sp = await runStoragePurge(db, { apply: true, vacuum: false, log: () => {} });
    try { await db.execute('PRAGMA incremental_vacuum'); } catch (_e) {} // auto_vacuum=INCREMENTAL일 때만 회수(아니면 no-op)
    if (sp.igN || sp.runN || sp.slimN) console.log(`  [${ts()}] 🧹 스토리지 정리: ig이미지 ${sp.igN} · 실행로그 ${sp.runN} · 스테이징슬림 ${sp.slimN}`);
  } catch (e) { console.error(`  [${ts()}] 스토리지 정리 오류: ${e.message}`); }
  const DAYS = Math.max(14, parseInt(process.env.PURGE_RETAIN_DAYS, 10) || 30);
  const WHERE = `((deadline != '' AND deadline IS NOT NULL AND deadline < date('now','+9 hours','-${DAYS} day'))
    OR ((deadline='' OR deadline IS NULL) AND created_at < datetime('now','-${DAYS} days')))`;
  const ids = (await db.execute(`SELECT id FROM campaigns WHERE ${WHERE}`)).rows.map(r => Number(r.id));
  if (!ids.length) { // 지울 게 없어도 이번 달 가드는 세워 매 패스 재조회 방지
    await db.execute({ sql: `INSERT INTO scrape_state(platform,last_max_id,last_run_at) VALUES('campaign_purge',?,datetime('now')) ON CONFLICT(platform) DO UPDATE SET last_max_id=excluded.last_max_id, last_run_at=excluded.last_run_at`, args: [ym] });
    return;
  }
  const active = Number((await db.execute(`SELECT COUNT(*) n FROM campaigns WHERE COALESCE(hidden,0)=0 AND (deadline='' OR deadline IS NULL OR deadline>=date('now','+9 hours'))`)).rows[0].n);
  if (ids.length > active * 5) { console.error(`  [${ts()}] ⚠️ 월간 purge 중단: 삭제대상 ${ids.length} > 활성 ${active}×5 (기준 이상 — 수동 점검 필요)`); return; }
  const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
  let delC = 0, delE = 0;
  for (const part of chunk(ids, 2000)) {
    const ph = part.map(() => '?').join(',');
    const er = await db.execute({ sql: `DELETE FROM campaign_events WHERE campaign_id IN (${ph})`, args: part }); delE += er.rowsAffected || 0;
    const cr = await db.execute({ sql: `DELETE FROM campaigns WHERE id IN (${ph})`, args: part }); delC += cr.rowsAffected || 0;
  }
  await db.execute({ sql: `INSERT INTO scrape_state(platform,last_max_id,last_run_at) VALUES('campaign_purge',?,datetime('now')) ON CONFLICT(platform) DO UPDATE SET last_max_id=excluded.last_max_id, last_run_at=excluded.last_run_at`, args: [ym] });
  console.log(`  [${ts()}] 🗑 월간 만료정리: 캠페인 ${delC} · 이벤트 ${delE} 삭제 (보존 ${DAYS}일)`);
}

(async () => {
  console.log(`크롤 워커 시작 — 지역: ${regions.join(', ')} · 최소대기 ${minWaitSec}s (Ctrl+C로 종료)`);
  if (!process.env.OPENAI_API_KEY) console.log('⚠️  OPENAI_API_KEY 없음 → 신규매장은 자동등록 대신 검수큐로 갑니다(.env.local에 추가 권장).');
  while (!stopping) {
    try {
      const r = await pass();
      if (stopping) break;
      // 어드민 대시보드 통계를 미리 계산해 DB 캐시에 저장(콜드스타트에도 대시보드 즉시). 실패해도 무시.
      try { await refreshStatsCache(db, { minFreshMs: 20 * 60 * 1000 }); } catch (e) {} // 20분에 1회만 재계산(매 패스 풀스캔 방지)
      // 월 1회 만료 캠페인 자동 정리(내부 YYYYMM 가드). 실패해도 무시.
      try { await maybeMonthlyPurge(db); } catch (e) { console.error(`  [${ts()}] 월간 purge 오류: ${e.message}`); }
      // 하루 1회 요약 푸시(PUSH_SEND_ENABLED=1 + 서비스계정 있을 때만). 매 패스 체크하되 발송 시각/1일1회는 내부 가드. 실패해도 무시.
      if (process.env.PUSH_SEND_ENABLED === '1') {
        try { const dg = await notifyDailyDigest(db); if (dg.devices) console.log(`  [${ts()}] 하루요약 푸시: ${dg.devices}개 기기 (신규 후보 ${dg.candidates})`); } catch (e) { console.error(`  [${ts()}] 푸시 오류: ${e.message}`); }
        // 휴면 재engagement 푸시(저녁 1회, 이탈 7~13일 유저, 30일 캡, 홀드아웃 20%). 내부 가드로 시각/1일1회 처리.
        try { const re = await notifyReengage(db); if (re.pushed || re.held) console.log(`  [${ts()}] 휴면 재engage: ${re.pushed}명 발송 / ${re.held} 홀드아웃 (대상 ${re.targets})`); } catch (e) { console.error(`  [${ts()}] 재engage 오류: ${e.message}`); }
      }
      // (인스타/웹툰 발행은 서버 크론 전담 — 여기서 하지 않음)
      // 아직 긁을 게 남았으면 짧게, 다 따라잡았으면 길게 대기(불필요한 요청 방지)
      const wait = (r.more || r.remaining > 0) ? minWaitSec : IDLE_WAIT_SEC;
      console.log(`  다음 패스까지 ${wait}s 대기…\n`);
      for (let i = 0; i < wait && !stopping; i++) await sleep(1000);
    } catch (e) {
      console.error(`  [${ts()}] 오류: ${e.message} — 30s 후 재시도`);
      for (let i = 0; i < 30 && !stopping; i++) await sleep(1000);
    }
  }
  console.log('워커 종료.');
  process.exit(0);
})();
