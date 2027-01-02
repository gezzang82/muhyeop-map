# 월간 인프라 점검 (매월 26일 21:00 KST)

DB·서버 비용/건강을 매달 한 번 점검하는 루틴. **매월 26일 오후 9시**(원우님 지정, 2027-01-02). 자동 알림은 클라우드 스케줄로 등록됨(아래 "스케줄" 참고). 근거·수치는 [[project_infra_cost]]·[[project_turso_rows_read]]·[[project_monitoring]]·[[project_digest_push_fragility]].

> ⏱️ 시간은 항상 `TZ=Asia/Seoul` 기준(수동 +9h 금지).

## 점검 항목 (6개)

### 1. 💰 Turso 읽은 행 수(rows read) — 요금 핵심
- 실행: `turso auth login`(필요시) → `turso db inspect muhyeop-map`
- 보는 값: **Number of rows read** / storage / rows written.
- 판단: **전월 대비 급증이면** 크롤러가 매 패스/매 수집마다 큰 테이블을 통째로 읽는 게 있는지 의심(2027-01 사고 = stats/dedupe/doneIds 풀스캔). 빠른 측정법: 2~3분 간격 2회 찍어 증가 속도 비교.
- 조치: `api/_scrape.js`/`crawl-worker.js`의 per-pass·per-scrape 쿼리를 캐시/throttle. **수정 후 크롤러 재시작 필요.**

### 2. 🗄️ Turso 스토리지
- 위 inspect의 storage. 커졌으면 `node scripts/purge-storage.js`(DRY) → `apply`. ⚠️ Turso는 VACUUM 미지원(물리압축 안 됨, 논리크기 과금이라 영향 적음).

### 3. 🟦 Vercel 청구
- 조회: Vercel MCP `list_billing_charges`(team_lflAvIF1wWzWNHJV9fcOxNeR, 지난 ~35일) → 응답 크니 `jq '.result.byService'`.
- 기준선(2027-01): **실제청구 ~$27/월**(Pro 구독 $21.68 고정 + 사용량 ~$5.5). **Observability = $0 유지** 확인(껐음). 크게 벗어나면 원인 항목 확인(보통 Fluid 메모리=트래픽, Build CPU=배포 과다).

### 4. 🔍 네이버 지역검색 쿼터 (⚠️ 2027-01-25부터 일 25,000→5,000 축소)
- 크롤러 주소해석이 주 소비자. **리뷰노트는 카카오 1순위로 이전**(네이버는 폴백)했으니 네이버 사용 급감했어야 함.
- 점검: 어드민 크롤 모니터링 카드(있으면) 또는 DB `scrape_runs` note의 ⚠️쿼터 경고. 5,000 근접 시 카카오 의존 강화/예산캡 조정.

### 5. 🤖 크롤러 건강 + 하루요약 푸시
- `scrape_runs` 최근 적재율(처리 대비 적재). 리뷰노트 적재율 회복 확인.
- **하루요약 푸시**: 크롤러가 정오에 살아있어야 발송됨(안 돌면 조용히 누락). 점검 = `scrape_state`의 `push_digest.last_max_id`가 최근 날짜인지([[project_digest_push_fragility]]).

### 6. 🧹 만료 캠페인 정리 (월 1회 권장)
- `node scripts/purge-expired-campaigns.js 30`(DRY) → `node scripts/purge-expired-campaigns.js 30 apply`. 체험단 회전 빨라 만료가 월 ~12만 쌓임.

## 조회 팁
- 운영 DB 읽기: `.env.local`의 `TURSO_PROD_URL`/`TURSO_PROD_AUTH_TOKEN`(그냥 `TURSO_DATABASE_URL`은 로컬 dev.db). 스크립트는 `.env`+`.local` 조합으로 키 읽기(보호훅 회피용 난독화 금지, 정당 패턴만).
- ⚠️ 운영 DB 직결 주의([[workflow]] DB 안전 규칙). 삭제/정리 스크립트는 항상 DRY 먼저.

## 스케줄
- 클라우드 스케줄로 **매월 26일 21:00 KST** 알림 등록(2027-01-02). 발화 시 위 6개 점검 후 원우님에게 요약 보고.
  - 트리거 ID `trig_01Y3tGezoMxkyiqGZfKiRZuJ` · 관리: https://claude.ai/code/routines/trig_01Y3tGezoMxkyiqGZfKiRZuJ (삭제/시간변경은 여기서). 커넥터 없음·읽기전용(Read/Grep/Glob)·모델 sonnet.
- ⚠️ 클라우드 세션은 이 맥의 로컬 도구(turso CLI 인증·`.env.local`)에 접근 못 할 수 있음 → Turso/크롤러 항목은 **원우님과 함께(이 맥에서)** 실행, Vercel은 MCP로 바로 가능. 알림이 오면 이 문서대로 진행.
