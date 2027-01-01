// ===== 무협맵 app.js =====

// 데이터 구조: 장소(Places) + 캠페인(Campaigns)
// 실제 데이터는 loadInitialData()가 /api/places, /api/campaigns에서 받아와 채운다.
let places = [];
let campaigns = [];
let banners = [];
let adBanners = { home: { mode: 'random', items: [] }, feed: { mode: 'random', items: [] } };  // 광고 구좌(구좌별 mode+items). /api/banners?ad=1
// 홈 운영자 광고구좌 재렌더 가드(refreshAuthUI). 낙관적 캐시(mh_bi_auth.op)로 첫 렌더가 이미 맞으면 auth 확정 후 중복 재렌더 안 함.
let _adSlotOperatorRendered = (function () { try { return !!(JSON.parse(localStorage.getItem('mh_bi_auth') || 'null') || {}).op; } catch (e) { return false; } })();

// 지도 경량화(뷰포트 로딩, 2026-09-01): 공개 앱은 캠페인을 화면(bbox)에 보이는 것만 받아 `campaigns`에 누적.
let totalActiveCount = 0;      // 전역 활성 캠페인 수(서버 count) — 총 협찬수 표시용
let recentReviews = [];        // 최근 등록 후기(서버 ?reviews=recent) — 라이브버블용(placeName/nickname 포함)
const _loadedTiles = new Set();       // 이미 받은 bbox 타일 키(재요청 방지)
const _loadedCampaignIds = new Set(); // 이미 담은 캠페인 id(중복 병합 방지)
const _loadedPlaceCampaigns = new Set(); // ?placeId= 상세 폴백을 이미 시도한 매장(중복 요청 방지)
const _campInFlight = new Set();      // 진행 중인 bbox 요청(동일 bbox 중복 방지)

let _dataLoadPromise = null;
function loadInitialData() {
  if (!_dataLoadPromise) {
    _dataLoadPromise = (async () => {
      // 사이트 방문 집계(비차단, 페이지 로드 1회). 실패 무시 — 지도 로딩엔 영향 없음.
      // 어드민(admin.js도 loadInitialData 사용)에서는 집계 제외 — 관리자 새로고침이 PV에 안 잡히게.
      const isAdminPage = /^\/admin/.test(location.pathname);
      // 운영자 본인 접속 제외(기기 단위, IP 무관): muhyeop.com/?notrack=1 을 한 번 방문하면
      // 이 기기에서 방문(PV/UV)·체류시간·유입경로 집계를 영구 중단(localStorage). 서버 IP 제외는 유동IP/폰/이탈시점
      // IP차이로 새는 경우가 있어(특히 체류 beacon은 이탈 시점에 전송), 기기 단위가 확실.
      try { if (/[?&]notrack=1/.test(location.search)) localStorage.setItem('mh_notrack', '1'); } catch (e) {}
      let _noTrack = false; try { _noTrack = localStorage.getItem('mh_notrack') === '1'; } catch (e) {}
      if (!isAdminPage && !_noTrack) {
        // 접속 환경: 앱(Capacitor WebView) / 모바일웹 / PC웹
        const _detectPlatform = () => {
          try {
            if (window.Capacitor && (window.Capacitor.isNativePlatform ? window.Capacitor.isNativePlatform() : true)) {
              // 네이티브 앱: iOS/안드 구분(Capacitor.getPlatform). 미상이면 'app'으로 폴백(구버전 호환)
              const gp = (window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || '';
              return gp === 'ios' ? 'ios' : gp === 'android' ? 'android' : 'app';
            }
          } catch (e) {}
          return /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '') ? 'mweb' : 'pcweb';
        };
        // 공유 링크 채널 태그: muhyeop.com/?ref=kakao 처럼 붙여 공유하면 그 채널로 정확 집계(카톡 등 referrer 미전달 대응).
        //  세션에 저장해 내부 이동/재접속에도 유지. utm_source도 인정.
        let _src = '';
        try {
          const _p = new URLSearchParams(location.search);
          _src = _p.get('ref') || _p.get('utm_source') || sessionStorage.getItem('mh_src') || '';
          // 태그 없이 들어온 경우: 최초 referrer를 채널로 분류해 세션에 저장(가입 유입경로 추적용)
          if (!_src && document.referrer) _src = classifyRefClient(document.referrer);
          if (_src) sessionStorage.setItem('mh_src', _src);
        } catch (e) {}
        fetch('/api/places?visit=1', {
          method: 'POST', keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ref: document.referrer || '', src: _src, platform: _detectPlatform() })
        }).catch(() => {});
        // 핀 보기 모드(카테고리/플랫폼) 집계: 부팅 시 현재(복원된) 모드 1회 — 유저가 어느 모드로 매장을 찾나(서버가 IP+일자 중복제거).
        try { fetch('/api/places?visit=pinmode&mode=' + encodeURIComponent(_pinViewMode), { method: 'POST', keepalive: true }).catch(() => {}); } catch (e) {}
        // 체류시간 측정: 로드~이탈. 화면이 숨겨지거나(앱 전환·탭 전환) 페이지가 사라질 때 머문 초를 1회 beacon 전송.
        // 근사치(첫 이탈 기준) — 정확한 세션시간보단 "머무는지/튕기는지" 방향 지표용. 서버가 일별 평균으로 집계.
        const _dwellT0 = Date.now();
        let _dwellSent = false;
        const _sendDwell = () => {
          if (_dwellSent) return; _dwellSent = true;
          const sec = Math.min(1800, Math.round((Date.now() - _dwellT0) / 1000));
          if (sec < 1) return;
          const url = '/api/places?visit=dwell', payload = JSON.stringify({ dwell: sec });
          try {
            if (navigator.sendBeacon) navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
            else fetch(url, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: payload }).catch(() => {});
          } catch (e) {}
        };
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') _sendDwell(); });
        window.addEventListener('pagehide', _sendDwell);
      }
      if (isAdminPage) {
        // 어드민: 통계용으로 매장 전체 필요(뷰포트 로딩 미적용).
        // ⚠️ 캠페인은 '활성(?active=1)'만 로드 — 전량(무파라미터)은 28만+행이라 서버가 메모리 초과(OOM)로
        //   500 났음(2026-11-06). 대시보드 통계는 ?stats=1(서버집계), 조회탭은 페이지네이션(?admin=1&page=)이라
        //   전역 campaigns는 리포트/수정의 .find(id)에만 쓰여 활성분으로 충분(만료건 edit은 드물어 graceful).
        // 배너는 ?admin=1(별도 캐시키·미캐시)로 조회 — 공개 GET은 CDN 캐시라 쿠키 무관하게 캐시된 공개응답을
        // 주므로 어드민 목록에서 숨김 배너 누락/편집 직후 stale이 생김([[api-db]] banners 캐시 주의).
        const [placesRes, campaignsRes, bannersRes] = await Promise.all([
          fetch('/api/places'), fetch('/api/campaigns?active=1'), fetch('/api/banners?admin=1')
        ]);
        if (!placesRes.ok || !campaignsRes.ok) {
          throw new Error(`데이터 로드 실패: places ${placesRes.status}, campaigns ${campaignsRes.status}`);
        }
        places = await placesRes.json();
        campaigns = await campaignsRes.json();
        banners = bannersRes.ok ? await bannersRes.json().catch(() => []) : [];
        if (!Array.isArray(places) || !Array.isArray(campaigns)) throw new Error('데이터 형식 오류(배열 아님)');
      } else {
        // 공개 앱(뷰포트 로딩): 매장 전량 + 배너 + 총수(count) + 최근(recent, 버블). 캠페인은 지도 이동 시 bbox로 채움.
        campaigns = []; // 프리페치가 push하기 전에 먼저 초기화(경쟁 시 덮어쓰기 방지)
        // 첫 화면 캠페인을 매장/배너 로드와 '병렬'로 프리페치 → 지도 뜨자마자 핀 표시(첫 핀 지연 제거).
        const prefetchP = _fetchCampaignTiles(_initialViewBounds());
        const [placesRes, bannersRes, countRes, recentRes, adRes] = await Promise.all([
          fetch('/api/places?map=1'), fetch('/api/banners'),
          fetch('/api/campaigns?count=active'), fetch('/api/places?reviews=recent&limit=24'),
          fetch('/api/banners?ad=1')
        ]);
        // 매장 실패는 치명적(부팅 핸들러가 #mapError 노출). count/recent/배너/광고는 비필수(기본값).
        if (!placesRes.ok) throw new Error(`데이터 로드 실패: places ${placesRes.status}`);
        places = await placesRes.json();
        if (!Array.isArray(places)) throw new Error('데이터 형식 오류(배열 아님)');
        banners = bannersRes.ok ? await bannersRes.json().catch(() => []) : [];
        adBanners = adRes.ok ? (await adRes.json().catch(() => ({})) || {}) : {};
        totalActiveCount = countRes.ok ? ((await countRes.json().catch(() => ({}))).count || 0) : 0;
        recentReviews = recentRes.ok ? (await recentRes.json().catch(() => []) || []) : [];
        await prefetchP; // 캠페인 시딩 완료 보장 후 아래 invalidateActiveCache
      }
      invalidateActiveCache();
      // 즐겨찾기 모드 중에 홈 데이터 로드가 끝나 places가 통째로 교체됐으면 병합분이 사라짐 → 재병합+재렌더.
      //  (로딩 중 즐겨찾기 진입 시 지도 핀/리스트가 일부만 남던 레이스 방지)
      if (_favMode && _favItems && _favItems.length) { _mergeFavIntoPlaces(); renderMarkers(); renderSidebar(); }
      initCommunityDot();  // 커뮤니티 새글 점(후기·서이추) — fire-and-forget
    })();
    // 실패 시 메모를 풀어 다음 호출(다시 시도)이 재요청하도록 함
    _dataLoadPromise.catch(() => { _dataLoadPromise = null; });
  }
  return _dataLoadPromise;
}

let currentChannelFilter = '전체';
let currentCategoryFilter = ''; // '' = 전체 카테고리, 그 외 = 해당 카테고리만
// 핀 보기 모드: 'category'(카테고리 컬러핀, 기본) | 'platform'(대표 플랫폼 뱃지핀). 세그먼트 토글로 전환.
//  채널칩(블로그/클립 등)은 UI에서 제거됨(currentChannelFilter/filterChannel 로직은 재사용 대비 코드에 남김).
let _pinViewMode = (function () { try { const m = localStorage.getItem('mh_pin_view'); return (m === 'platform' || m === 'category') ? m : 'category'; } catch (_) { return 'category'; } })();
let currentPlatformFilter = '전체'; // '전체' = 전체 플랫폼, 그 외 = 해당 플랫폼 활성 매장만
let pcTabActive = 'campaigns'; // 'campaigns' | 'report'

let map;

// iOS Safari 초기 뷰포트 높이(dvh) 오계산 대응 — 실제 innerHeight를 --app-height에 채워 셸/시트 높이를 화면에 맞춤.
//  증상: 네이버 블로그 등에서 열면 하단에 크림색 여백, '나갔다 들어오면' 정상(=재진입 시 Safari가 높이 재계산).
//  앱(native-app, Capacitor WebView)은 dvh가 정상이라 미설정(→CSS는 dvh 폴백) — 앱 레이아웃 불변.
(function () {
  function setAppHeight() {
    if (document.documentElement.classList.contains('native-app')) return; // 앱은 dvh 사용
    // 키보드가 뷰포트를 줄일 때 셸이 튀지 않게 innerHeight 사용(visualViewport.height는 키보드 반영돼 제외)
    var h = window.innerHeight;
    if (h) document.documentElement.style.setProperty('--app-height', Math.round(h) + 'px');
    // 화면 복귀·회전 시 네이버 지도 리프레시(재진입 시 크기 재계산)
    if (map && window.naver && naver.maps && naver.maps.Event) {
      try { naver.maps.Event.trigger(map, 'resize'); } catch (e) {}
    }
  }
  window.__setAppHeight = setAppHeight;
  window.addEventListener('resize', setAppHeight);
  window.addEventListener('orientationchange', function () { setAppHeight(); setTimeout(setAppHeight, 300); });
  window.addEventListener('pageshow', setAppHeight);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    setAppHeight();
    // 앱을 백그라운드에 뒀다 자정 넘겨 복귀하면 어제 마감 캠페인이 활성으로 남아있음
    // → 활성 캐시 무효화 + 재렌더로 만료분을 즉시 반영(핀 색·사이드바 갱신).
    if (typeof map !== 'undefined' && map) {
      invalidateActiveCache();
      try { renderMarkers(); renderSidebar(); } catch (e) {}
    }
  });
  if (window.visualViewport) window.visualViewport.addEventListener('resize', setAppHeight);
  setAppHeight();
  setTimeout(setAppHeight, 200);
  setTimeout(setAppHeight, 800);
})();

// 바텀시트 최대확장(expanded-full) 시 상단이 칩스 줄을 덮지 않게 — 칩스 실제 하단을 측정해 --sheet-top-max에 반영.
// getBoundingClientRect가 상단 세이프에어리어까지 반영하므로 전 해상도/노치에서 자동으로 맞음(측정 실패 시 CSS 폴백).
function setSheetTopMax() {
  try {
    const chips = document.querySelector('.mobile-chips-row');
    if (!chips) return;
    const b = chips.getBoundingClientRect().bottom;
    if (b > 0) document.documentElement.style.setProperty('--sheet-top-max', Math.round(b + 12) + 'px');
  } catch (e) {}
}
window.addEventListener('load', setSheetTopMax);
window.addEventListener('resize', setSheetTopMax);
window.addEventListener('orientationchange', function () { setSheetTopMax(); setTimeout(setSheetTopMax, 300); });

let markers = [];
let markerCluster = null;
let openInfoWindow = null;
let openPcCardPlaceId = null;
let _suppressPcZoomClose = false;  // focusPlace의 프로그램적 setZoom이 유발하는 zoom_changed로 PC 카드가 닫히지 않게 잠깐 억제
let openPcCardPlace = null;
let pcCardPanTimer = null;
let markerMap = {}; // placeId → { marker, infoWindow }
let selectedMarkerId = null;

// 모달 상태
let modalSelectedPlaceId = null;
let modalIsNewPlace = true;
let modalSelectedLat = null;
let modalSelectedLng = null;
let modalSelectedAddress = "";

// ===== 상수 =====
// 카테고리별 지도 핀: 색상 + 화이트 아이콘 (viewBox 0 0 30 30 기준)
const CATEGORY_PINS = {
  '음식점':    { color: '#E82A2D', icon: '<path d="M11 21.6667V15.5667C10.4 15.4111 9.91667 15.0944 9.55 14.6167C9.18333 14.1389 9 13.6 9 13V8.33333H10.3333V12.3333H11V8.33333H12.3333V12.3333H13V8.33333H14.3333V13C14.3333 13.6 14.15 14.1389 13.7833 14.6167C13.4167 15.0944 12.9333 15.4111 12.3333 15.5667V21.6667H11ZM17.6667 21.6667V15.3167C17.0667 15.1167 16.5833 14.6972 16.2167 14.0583C15.85 13.4194 15.6667 12.6944 15.6667 11.8833C15.6667 10.8944 15.9278 10.0556 16.45 9.36667C16.9722 8.67778 17.6 8.33333 18.3333 8.33333C19.0667 8.33333 19.6944 8.68056 20.2167 9.375C20.7389 10.0694 21 10.9111 21 11.9C21 12.7111 20.8167 13.4333 20.45 14.0667C20.0833 14.7 19.6 15.1167 19 15.3167V21.6667H17.6667Z" fill="#fff"/>' },
  '카페':      { color: '#C07C58', icon: '<path d="M9.66667 21V19.6667H20.3333V21H9.66667ZM12.3333 18.3333C11.6 18.3333 10.9722 18.0722 10.45 17.55C9.92778 17.0278 9.66667 16.4 9.66667 15.6667V9H20.3333C20.7 9 21.0139 9.13056 21.275 9.39167C21.5361 9.65278 21.6667 9.96667 21.6667 10.3333V12.3333C21.6667 12.7 21.5361 13.0139 21.275 13.275C21.0139 13.5361 20.7 13.6667 20.3333 13.6667H19V15.6667C19 16.4 18.7389 17.0278 18.2167 17.55C17.6944 18.0722 17.0667 18.3333 16.3333 18.3333H12.3333ZM19 12.3333H20.3333V10.3333H19V12.3333Z" fill="#fff"/>' },
  '뷰티':      { color: '#FFB619', icon: '<path d="M18.3333 21.6667C18.1444 21.6667 17.9861 21.6028 17.8583 21.475C17.7306 21.3472 17.6667 21.1889 17.6667 21C17.6667 20.8111 17.7306 20.6528 17.8583 20.525C17.9861 20.3972 18.1444 20.3333 18.3333 20.3333H20.3333V19H18.3333C18.1444 19 17.9861 18.9361 17.8583 18.8083C17.7306 18.6806 17.6667 18.5222 17.6667 18.3333C17.6667 18.1444 17.7306 17.9861 17.8583 17.8583C17.9861 17.7306 18.1444 17.6667 18.3333 17.6667H20.3333V16.3333H18.3333C18.1444 16.3333 17.9861 16.2694 17.8583 16.1417C17.7306 16.0139 17.6667 15.8556 17.6667 15.6667C17.6667 15.4778 17.7306 15.3194 17.8583 15.1917C17.9861 15.0639 18.1444 15 18.3333 15H20.3333V13.6667H18.3333C18.1444 13.6667 17.9861 13.6028 17.8583 13.475C17.7306 13.3472 17.6667 13.1889 17.6667 13C17.6667 12.8111 17.7306 12.6528 17.8583 12.525C17.9861 12.3972 18.1444 12.3333 18.3333 12.3333H20.3333V11H18.3333C18.1444 11 17.9861 10.9361 17.8583 10.8083C17.7306 10.6806 17.6667 10.5222 17.6667 10.3333C17.6667 10.1444 17.7306 9.98611 17.8583 9.85833C17.9861 9.73056 18.1444 9.66667 18.3333 9.66667H21C21.3667 9.66667 21.6806 9.79722 21.9417 10.0583C22.2028 10.3194 22.3333 10.6333 22.3333 11V20.3333C22.3333 20.7 22.2028 21.0139 21.9417 21.275C21.6806 21.5361 21.3667 21.6667 21 21.6667H18.3333ZM10.3333 21.6667L7.66667 14.3333L11 12.3333V8.33333H13.6667V12.3333L17 14.3333L14.3333 21.6667H10.3333Z" fill="#fff"/>' },
  '헤어':      { color: '#45C04D', icon: '<path d="M19.6667 21L15 16.3333L13.4333 17.9C13.5222 18.0667 13.5833 18.2444 13.6167 18.4333C13.65 18.6222 13.6667 18.8111 13.6667 19C13.6667 19.7333 13.4056 20.3611 12.8833 20.8833C12.3611 21.4056 11.7333 21.6667 11 21.6667C10.2667 21.6667 9.63889 21.4056 9.11667 20.8833C8.59444 20.3611 8.33333 19.7333 8.33333 19C8.33333 18.2667 8.59444 17.6389 9.11667 17.1167C9.63889 16.5944 10.2667 16.3333 11 16.3333C11.1889 16.3333 11.3778 16.35 11.5667 16.3833C11.7556 16.4167 11.9333 16.4778 12.1 16.5667L13.6667 15L12.1 13.4333C11.9333 13.5222 11.7556 13.5833 11.5667 13.6167C11.3778 13.65 11.1889 13.6667 11 13.6667C10.2667 13.6667 9.63889 13.4056 9.11667 12.8833C8.59444 12.3611 8.33333 11.7333 8.33333 11C8.33333 10.2667 8.59444 9.63889 9.11667 9.11667C9.63889 8.59444 10.2667 8.33333 11 8.33333C11.7333 8.33333 12.3611 8.59444 12.8833 9.11667C13.4056 9.63889 13.6667 10.2667 13.6667 11C13.6667 11.1889 13.65 11.3778 13.6167 11.5667C13.5833 11.7556 13.5222 11.9333 13.4333 12.1L21.6667 20.3333V21H19.6667ZM17 14.3333L15.6667 13L19.6667 9H21.6667V9.66667L17 14.3333ZM11.9417 11.9417C12.2028 11.6806 12.3333 11.3667 12.3333 11C12.3333 10.6333 12.2028 10.3194 11.9417 10.0583C11.6806 9.79722 11.3667 9.66667 11 9.66667C10.6333 9.66667 10.3194 9.79722 10.0583 10.0583C9.79722 10.3194 9.66667 10.6333 9.66667 11C9.66667 11.3667 9.79722 11.6806 10.0583 11.9417C10.3194 12.2028 10.6333 12.3333 11 12.3333C11.3667 12.3333 11.6806 12.2028 11.9417 11.9417ZM15.2333 15.2333C15.3 15.1667 15.3333 15.0889 15.3333 15C15.3333 14.9111 15.3 14.8333 15.2333 14.7667C15.1667 14.7 15.0889 14.6667 15 14.6667C14.9111 14.6667 14.8333 14.7 14.7667 14.7667C14.7 14.8333 14.6667 14.9111 14.6667 15C14.6667 15.0889 14.7 15.1667 14.7667 15.2333C14.8333 15.3 14.9111 15.3333 15 15.3333C15.0889 15.3333 15.1667 15.3 15.2333 15.2333ZM11.9417 19.9417C12.2028 19.6806 12.3333 19.3667 12.3333 19C12.3333 18.6333 12.2028 18.3194 11.9417 18.0583C11.6806 17.7972 11.3667 17.6667 11 17.6667C10.6333 17.6667 10.3194 17.7972 10.0583 18.0583C9.79722 18.3194 9.66667 18.6333 9.66667 19C9.66667 19.3667 9.79722 19.6806 10.0583 19.9417C10.3194 20.2028 10.6333 20.3333 11 20.3333C11.3667 20.3333 11.6806 20.2028 11.9417 19.9417Z" fill="#fff"/>' },
  '숙박/여가': { color: '#B063CC', icon: '<path d="M8.33333 19.6667V15.6667C8.33333 15.3667 8.39444 15.0944 8.51667 14.85C8.63889 14.6056 8.8 14.3889 9 14.2V12.3333C9 11.7778 9.19444 11.3056 9.58333 10.9167C9.97222 10.5278 10.4444 10.3333 11 10.3333H13.6667C13.9222 10.3333 14.1611 10.3806 14.3833 10.475C14.6056 10.5694 14.8111 10.7 15 10.8667C15.1889 10.7 15.3944 10.5694 15.6167 10.475C15.8389 10.3806 16.0778 10.3333 16.3333 10.3333H19C19.5556 10.3333 20.0278 10.5278 20.4167 10.9167C20.8056 11.3056 21 11.7778 21 12.3333V14.2C21.2 14.3889 21.3611 14.6056 21.4833 14.85C21.6056 15.0944 21.6667 15.3667 21.6667 15.6667V19.6667H20.3333V18.3333H9.66667V19.6667H8.33333ZM15.6667 13.6667H19.6667V12.3333C19.6667 12.1444 19.6028 11.9861 19.475 11.8583C19.3472 11.7306 19.1889 11.6667 19 11.6667H16.3333C16.1444 11.6667 15.9861 11.7306 15.8583 11.8583C15.7306 11.9861 15.6667 12.1444 15.6667 12.3333V13.6667ZM10.3333 13.6667H14.3333V12.3333C14.3333 12.1444 14.2694 11.9861 14.1417 11.8583C14.0139 11.7306 13.8556 11.6667 13.6667 11.6667H11C10.8111 11.6667 10.6528 11.7306 10.525 11.8583C10.3972 11.9861 10.3333 12.1444 10.3333 12.3333V13.6667Z" fill="#fff"/>' },
  '문화':      { color: '#2A76E8', icon: '<path d="M13.1333 17.6667L15 16.2667L16.8333 17.6667L16.1333 15.4L18 13.9333H15.7333L15 11.6667L14.2667 13.9333H12L13.8333 15.4L13.1333 17.6667ZM9.66667 20.3333C9.3 20.3333 8.98611 20.2028 8.725 19.9417C8.46389 19.6806 8.33333 19.3667 8.33333 19V16.75C8.33333 16.6278 8.37222 16.5222 8.45 16.4333C8.52778 16.3444 8.62778 16.2889 8.75 16.2667C9.01667 16.1778 9.23611 16.0167 9.40833 15.7833C9.58056 15.55 9.66667 15.2889 9.66667 15C9.66667 14.7111 9.58056 14.45 9.40833 14.2167C9.23611 13.9833 9.01667 13.8222 8.75 13.7333C8.62778 13.7111 8.52778 13.6556 8.45 13.5667C8.37222 13.4778 8.33333 13.3722 8.33333 13.25V11C8.33333 10.6333 8.46389 10.3194 8.725 10.0583C8.98611 9.79722 9.3 9.66667 9.66667 9.66667H20.3333C20.7 9.66667 21.0139 9.79722 21.275 10.0583C21.5361 10.3194 21.6667 10.6333 21.6667 11V13.25C21.6667 13.3722 21.6278 13.4778 21.55 13.5667C21.4722 13.6556 21.3722 13.7111 21.25 13.7333C20.9833 13.8222 20.7639 13.9833 20.5917 14.2167C20.4194 14.45 20.3333 14.7111 20.3333 15C20.3333 15.2889 20.4194 15.55 20.5917 15.7833C20.7639 16.0167 20.9833 16.1778 21.25 16.2667C21.3722 16.2889 21.4722 16.3444 21.55 16.4333C21.6278 16.5222 21.6667 16.6278 21.6667 16.75V19C21.6667 19.3667 21.5361 19.6806 21.275 19.9417C21.0139 20.2028 20.7 20.3333 20.3333 20.3333H9.66667Z" fill="#fff"/>' },
  '사진관':    { color: '#1AA0E3', icon: '<path d="M13 9L11.78 10.3333H9.66667C8.93333 10.3333 8.33333 10.9333 8.33333 11.6667V19.6667C8.33333 20.4 8.93333 21 9.66667 21H20.3333C21.0667 21 21.6667 20.4 21.6667 19.6667V11.6667C21.6667 10.9333 21.0667 10.3333 20.3333 10.3333H18.22L17 9H13ZM15 19C13.16 19 11.6667 17.5067 11.6667 15.6667C11.6667 13.8267 13.16 12.3333 15 12.3333C16.84 12.3333 18.3333 13.8267 18.3333 15.6667C18.3333 17.5067 16.84 19 15 19Z" fill="#fff"/><path d="M15 18.3333L15.8333 16.5L17.6667 15.6667L15.8333 14.8333L15 13L14.1667 14.8333L12.3333 15.6667L14.1667 16.5L15 18.3333Z" fill="#fff"/>' },
  '의류':      { color: '#14B8A6', icon: '<g transform="translate(7 7)"><path d="M14.3998 12.1333L8.66651 7.83328V7.22661C9.76651 6.89994 10.5332 5.77994 10.2865 4.52661C10.1132 3.65328 9.41985 2.92661 8.54651 2.72661C7.02651 2.37994 5.66651 3.53328 5.66651 4.99994H6.99985C6.99985 4.44661 7.44651 3.99994 7.99985 3.99994C8.55318 3.99994 8.99985 4.44661 8.99985 4.99994C8.99985 5.55994 8.53985 6.01328 7.97985 5.99994C7.61985 5.99328 7.33318 6.29994 7.33318 6.65994V7.83328L1.59985 12.1333C1.08651 12.5199 1.35985 13.3333 1.99985 13.3333H7.99985H13.9998C14.6398 13.3333 14.9132 12.5199 14.3998 12.1333ZM3.99985 11.9999L7.99985 8.99994L11.9998 11.9999H3.99985Z" fill="#fff"/></g>' },
  '안경/잡화': { color: '#E84393', icon: '<path d="M10.3333 21.6667C9.96667 21.6667 9.65278 21.5361 9.39167 21.275C9.13056 21.0139 9 20.7 9 20.3333V12.3333C9 11.9667 9.13056 11.6528 9.39167 11.3917C9.65278 11.1306 9.96667 11 10.3333 11H11.6667C11.6667 10.0778 11.9917 9.29167 12.6417 8.64167C13.2917 7.99167 14.0778 7.66667 15 7.66667C15.9222 7.66667 16.7083 7.99167 17.3583 8.64167C18.0083 9.29167 18.3333 10.0778 18.3333 11H19.6667C20.0333 11 20.3472 11.1306 20.6083 11.3917C20.8694 11.6528 21 11.9667 21 12.3333V20.3333C21 20.7 20.8694 21.0139 20.6083 21.275C20.3472 21.5361 20.0333 21.6667 19.6667 21.6667H10.3333ZM17.3583 15.3583C18.0083 14.7083 18.3333 13.9222 18.3333 13H17C17 13.5556 16.8056 14.0278 16.4167 14.4167C16.0278 14.8056 15.5556 15 15 15C14.4444 15 13.9722 14.8056 13.5833 14.4167C13.1944 14.0278 13 13.5556 13 13H11.6667C11.6667 13.9222 11.9917 14.7083 12.6417 15.3583C13.2917 16.0083 14.0778 16.3333 15 16.3333C15.9222 16.3333 16.7083 16.0083 17.3583 15.3583ZM13 11H17C17 10.4444 16.8056 9.97222 16.4167 9.58333C16.0278 9.19444 15.5556 9 15 9C14.4444 9 13.9722 9.19444 13.5833 9.58333C13.1944 9.97222 13 10.4444 13 11Z" fill="#fff"/>' },
  '운동':      { color: '#E77844', icon: '<path d="M12 10C12.5523 10 13 10.4477 13 11V14H17V11C17 10.4477 17.4477 10 18 10H19C19.5523 10 20 10.4477 20 11V12H21C21.5523 12 22 12.4477 22 13V14H23C23.5523 14 24 14.4477 24 15C24 15.5523 23.5523 16 23 16H22V17C22 17.5523 21.5523 18 21 18H20V19C20 19.5523 19.5523 20 19 20H18C17.4477 20 17 19.5523 17 19V16H13V19C13 19.5523 12.5523 20 12 20H11C10.4477 20 10 19.5523 10 19V18H9C8.44772 18 8 17.5523 8 17V16H7C6.44772 16 6 15.5523 6 15C6 14.4477 6.44772 14 7 14H8V13C8 12.4477 8.44772 12 9 12H10V11C10 10.4477 10.4477 10 11 10H12Z" fill="#fff"/>' },
  '반려동물':  { color: '#97846B', icon: '<path d="M12.6092 15.7773C14.0066 13.6816 15.4043 13.6815 16.8016 15.7773C17.5003 17.1748 19.5965 17.874 19.5965 19.2715C19.5965 22.0664 16.8011 22.0669 14.7049 21.3682C12.6089 22.0668 10.5126 22.0662 10.5125 19.2715C10.5125 17.874 11.9105 17.1748 12.6092 15.7773ZM18.8387 14.4004C19.328 13.3512 20.3771 12.8046 21.1815 13.1797C21.9856 13.555 22.241 14.7097 21.7518 15.7588C21.2625 16.8079 20.2134 17.3546 19.409 16.9795C18.6047 16.6044 18.3496 15.4496 18.8387 14.4004ZM8.92856 12.4805C9.8028 12.073 10.908 12.5927 11.3973 13.6416C11.8866 14.6908 11.5744 15.8726 10.7 16.2803C9.82569 16.688 8.72056 16.1674 8.2313 15.1182C7.7421 14.069 8.05423 12.8882 8.92856 12.4805ZM15.8133 11.1338C16.1329 9.94098 17.1471 9.17608 18.079 9.42578C19.0107 9.67548 19.5067 10.8445 19.1874 12.0371C18.8678 13.2298 17.8536 13.9947 16.9217 13.7451C15.9899 13.4954 15.4939 12.3265 15.8133 11.1338ZM13.3075 9C14.2722 9 15.0545 10.0014 15.0545 11.2363C15.0545 12.4712 14.2722 13.4727 13.3075 13.4727C12.3428 13.4725 11.5604 12.4711 11.5604 11.2363C11.5604 10.0015 12.3428 9.00015 13.3075 9Z" fill="#fff"/>' },
  '자동차':    { color: '#8EB500', icon: '<path fill-rule="evenodd" clip-rule="evenodd" d="M10.1 9.71173L8.7 13.9117C8.29497 14.2708 8.0442 14.7723 8 15.3117V19.5117H9.4V20.9117H11.5V19.5117H18.5V20.9117H20.6V19.5117H22V15.3117C21.9558 14.7723 21.705 14.2708 21.3 13.9117L19.9 9.71173C19.7629 9.46889 19.5564 9.27252 19.307 9.1478C19.0575 9.02309 18.7765 8.97571 18.5 9.01173H11.5C11.2235 8.97571 10.9425 9.02309 10.693 9.1478C10.4436 9.27252 10.2371 9.46889 10.1 9.71173ZM11.5 10.4117H18.5L19.55 13.9117H10.45L11.5 10.4117ZM10.1 15.3117C9.82152 15.3117 9.55445 15.4224 9.35754 15.6193C9.16062 15.8162 9.05 16.0833 9.05 16.3617C9.05 16.6402 9.16062 16.9073 9.35754 17.1042C9.55445 17.3011 9.82152 17.4117 10.1 17.4117C10.3785 17.4117 10.6455 17.3011 10.8425 17.1042C11.0394 16.9073 11.15 16.6402 11.15 16.3617C11.15 16.0833 11.0394 15.8162 10.8425 15.6193C10.6455 15.4224 10.3785 15.3117 10.1 15.3117ZM19.9 15.3117C19.6215 15.3117 19.3545 15.4224 19.1575 15.6193C18.9606 15.8162 18.85 16.0833 18.85 16.3617C18.85 16.6402 18.9606 16.9073 19.1575 17.1042C19.3545 17.3011 19.6215 17.4117 19.9 17.4117C20.1785 17.4117 20.4455 17.3011 20.6425 17.1042C20.8394 16.9073 20.95 16.6402 20.95 16.3617C20.95 16.0833 20.8394 15.8162 20.6425 15.6193C20.4455 15.4224 20.1785 15.3117 19.9 15.3117Z" fill="#fff"/>' },
  '꽃집':      { color: '#FF941A', icon: '<path d="M14.9004 7C15.5816 7.00017 16.1674 7.40182 16.4385 7.98047C16.6676 7.86541 16.9263 7.7998 17.2002 7.7998C18.139 7.79991 18.9004 8.5612 18.9004 9.5C18.9004 9.7264 18.8547 9.9421 18.7744 10.1396C19.3777 10.4007 19.7998 11.001 19.7998 11.7002C19.7997 12.3818 19.3976 12.9673 18.8184 13.2383C18.9336 13.4676 19 13.7259 19 14C19 14.9389 18.2387 15.7002 17.2998 15.7002C17.0067 15.7002 16.7309 15.6258 16.4902 15.4951C16.2488 16.1399 15.6294 16.5994 14.9004 16.5996C14.2184 16.5996 13.6312 16.1977 13.3604 15.6182C13.1313 15.7331 12.8733 15.7998 12.5996 15.7998C11.6609 15.7996 10.9004 15.0384 10.9004 14.0996C10.9004 13.8734 10.9441 13.6574 11.0244 13.46C10.4219 13.1987 10.0002 12.599 10 11.9004C10 11.1867 10.4401 10.5763 11.0635 10.3242C10.9596 10.1043 10.9004 9.85895 10.9004 9.59961C10.9005 8.661 11.661 7.90061 12.5996 7.90039C12.8589 7.90039 13.1043 7.95964 13.3242 8.06348C13.5763 7.44015 14.1867 7 14.9004 7ZM14.8994 9.89941C13.7953 9.89969 12.8998 10.7953 12.8994 11.8994C12.8994 13.0038 13.7951 13.8991 14.8994 13.8994C16.004 13.8994 16.8994 13.004 16.8994 11.8994C16.8991 10.7951 16.0038 9.89941 14.8994 9.89941ZM14.8994 10.7002C15.5619 10.7002 16.0993 11.237 16.0996 11.8994C16.0996 12.5622 15.5622 13.0996 14.8994 13.0996C14.2369 13.0993 13.7002 12.562 13.7002 11.8994C13.7005 11.2371 14.2371 10.7005 14.8994 10.7002Z" fill="#fff"/><path d="M14.8999 17.1001V22.1001" stroke="#fff" stroke-linecap="round"/><path d="M14.4017 21.0021C10.6127 21.2376 8.71813 19.5891 9.03389 16.9985C12.823 16.763 14.9328 18.176 14.4017 21.0021ZM15.4021 21.0021C19.3287 21.2376 21.292 19.5891 20.9648 16.9985C17.0382 16.763 14.7476 18.176 15.4021 21.0021Z" fill="#fff"/>' },
  '파티룸':    { color: '#5AA1A0', icon: '<path d="M15 13.6666C13.6 11.9333 13.7333 10.0666 15 8.33325C16.2666 10.0666 16.4 11.9333 15 13.6666Z" stroke="#fff" stroke-width="0.766667" stroke-linejoin="round"/><path d="M14.6 13.6666C12.7333 13.7999 11.8 12.7333 11.8 10.9999C13.4667 10.9333 14.6 11.8666 14.6 13.6666ZM15.4 13.6666C17.2667 13.7999 18.2 12.7333 18.2 10.9999C16.5333 10.9333 15.4 11.8666 15.4 13.6666Z" stroke="#fff" stroke-width="0.766667" stroke-linejoin="round"/><path fill-rule="evenodd" clip-rule="evenodd" d="M8.33331 12.6667C8.33331 12.2667 8.73331 12.0667 9.06665 12.2667C10.6 13.2667 12.4 13.8 15 13.8C17.6 13.8 19.4 13.2667 20.9333 12.2667C21.2666 12.0667 21.6666 12.2667 21.6666 12.6667V16.4667C21.6666 19.1334 20.1333 21 17.8 21C16.6666 21 15.8 20.5334 15 19.6667C14.2 20.5334 13.3333 21 12.2 21C9.86665 21 8.33331 19.1334 8.33331 16.4667V12.6667ZM12 15.8667C11.2 15.8667 10.5333 16.2667 10.5333 16.7334C10.5333 17.2 11.2 17.6 12 17.6C12.8 17.6 13.4666 17.2 13.4666 16.7334C13.4666 16.2667 12.8 15.8667 12 15.8667ZM18 15.8667C17.2 15.8667 16.5333 16.2667 16.5333 16.7334C16.5333 17.2 17.2 17.6 18 17.6C18.8 17.6 19.4666 17.2 19.4666 16.7334C19.4666 16.2667 18.8 15.8667 18 15.8667Z" fill="#fff"/>' },
  '운세':      { color: '#696AAB', icon: '<path d="M19.667 20.2754C20.0205 20.2755 20.3594 20.416 20.6094 20.666C20.8593 20.916 20.9999 21.2549 21 21.6084H9C9.00009 21.2549 9.14065 20.916 9.39062 20.666C9.6406 20.416 9.9795 20.2755 10.333 20.2754H19.667ZM18.5996 18.6084C19.0663 18.6084 19.4668 19.0089 19.4668 19.4756V19.6084H10.5332V19.4756C10.5332 19.0089 10.9337 18.6084 11.4004 18.6084H18.5996ZM15.001 8C16.138 8.00018 17.2495 8.34259 18.1895 8.98242C19.1292 9.62234 19.8554 10.5302 20.2725 11.5879C20.6895 12.6459 20.7789 13.8057 20.5283 14.915C20.2777 16.0243 19.6984 17.0325 18.8672 17.8086H11.1338C10.3025 17.0326 9.72425 16.0243 9.47363 14.915C9.22302 13.8056 9.31141 12.646 9.72852 11.5879C10.1456 10.5301 10.8716 9.62232 11.8115 8.98242C12.7517 8.34256 13.8637 8 15.001 8ZM14.0645 9.75781C13.9624 9.5014 13.6715 9.37569 13.415 9.47754C12.3601 9.89771 11.503 10.7019 11.0156 11.7275C10.8975 11.9767 11.0031 12.2749 11.252 12.3936C11.501 12.5116 11.7993 12.406 11.918 12.1572C12.297 11.3595 12.9646 10.7341 13.7852 10.4072C14.0412 10.305 14.1662 10.0141 14.0645 9.75781ZM15 9.17578C14.7241 9.17605 14.5 9.39981 14.5 9.67578C14.5001 9.95164 14.7242 10.1755 15 10.1758H15.5332C15.809 10.1755 16.0331 9.95165 16.0332 9.67578C16.0332 9.3998 15.8091 9.17604 15.5332 9.17578H15Z" fill="#fff"/>' },
  '기타':      { color: '#8E8E8E', icon: '<circle cx="10" cy="15" r="1.5" fill="#fff"/><circle cx="15" cy="15" r="1.5" fill="#fff"/><circle cx="20" cy="15" r="1.5" fill="#fff"/>' }
};
const DEFAULT_PIN = { color: '#8E8E8E', icon: '<circle cx="15" cy="15" r="2.2" fill="#fff"/>' };

// 음식점 세부 핀 글리프(치킨·피자·고기·분식·술집) — 색은 음식점 red(#E82A2D) 유지, glyph만 교체.
// 1차 롤아웃 5종만 전용 글리프(한식/중식/일식/양식 등은 음식점 기본 글리프 폴백). food_subtype는 서버에서 내려줌.
const FOOD_PINS = {
  '치킨': '<path d="M19.5013 18.0326C19.7387 17.8189 20.0235 17.7001 20.3557 17.795C20.8307 17.9137 21.1875 18.3653 21.1163 18.864C21.0449 19.3863 20.5932 19.6946 20.0233 19.5997C20.0945 19.8609 20.0238 20.0986 19.8576 20.3123C19.5252 20.7397 18.9552 20.8818 18.5041 20.502C18.1004 20.1696 18.0526 19.6234 18.4562 19.1485L17.3881 18.1274C17.8866 17.8661 18.2186 17.486 18.4323 16.9875L19.5013 18.0326ZM13.1925 8.84417C15.1147 8.87019 15.8938 9.80572 16.3354 11.5461C16.699 13.0265 16.8293 13.7277 17.6086 14.8965C18.2319 15.8057 18.3354 16.3256 17.8419 16.949C17.3224 17.6242 16.5953 18.0133 15.9201 17.7796C15.3746 17.5978 14.8545 17.1042 14.0752 16.7405C13.1143 16.2732 12.2054 16.1431 11.1665 15.7536C10.1015 15.364 9.47773 14.8704 9.24395 13.9352C9.03625 13.182 9.14029 12.2471 9.42595 11.4939C10.0494 9.88343 11.66 8.76624 13.1925 8.84417Z" fill="#fff"/>',
  '피자': '<path d="M12.5281 10.8091C14.8776 11.7894 17.2278 13.9454 18.5984 16.1019C17.6195 15.5137 16.6403 15.7104 16.0529 16.6906C15.6614 17.4748 15.6613 18.2593 16.0529 18.8473L11.1575 20.2197C10.1789 20.4154 9.59146 19.6313 9.7869 18.8473L9.98344 18.0629C11.5497 18.6508 13.3114 17.8666 13.703 16.2984C14.0946 14.9261 13.116 13.5538 11.5497 13.1616L12.1368 11.397C12.1368 11.0052 12.3324 10.8094 12.5281 10.8091ZM17.209 17.105C17.4722 16.8089 17.8013 16.6774 18.1464 16.8257C18.5572 17.1386 18.5898 17.6975 18.3267 17.9937C18.0142 18.4051 17.5212 18.6026 17.0117 18.5201C16.8146 18.0263 16.7813 17.5867 17.209 17.105ZM11.1575 14.3382C12.1365 14.3382 12.724 15.122 12.3324 15.9062C12.1366 16.8864 11.3537 17.2784 10.3748 16.8863L11.1575 14.3382ZM13.3125 8.65327C13.5288 8.22128 14.0546 8.04588 14.4866 8.26191C17.3772 9.70915 20.2754 12.3919 21.7412 15.5371C21.9449 15.9749 21.7551 16.495 21.3174 16.6992C20.8796 16.9031 20.3596 16.7138 20.1553 16.2762C18.8802 13.5403 16.2953 11.125 13.7039 9.82734C13.2719 9.61107 13.0965 9.08531 13.3125 8.65327Z" fill="#fff"/>',
  '고기': '<path fill-rule="evenodd" clip-rule="evenodd" d="M12.4096 12.1941C12.5782 10.1279 14.0952 8.72289 16.4551 8.88819C18.3093 8.97084 19.5735 9.71469 20.4163 11.2024C21.4277 12.938 21.3434 14.9216 20.2477 16.9877C18.8993 19.4672 16.5394 21.0376 13.5053 21.1202C11.2297 21.2029 9.37547 20.2111 8.95406 18.3101C8.61696 16.9051 9.37548 15.748 10.8925 15.0869C12.1567 14.5083 12.3253 13.7645 12.4096 12.1941ZM17.975 12.6812C17.975 13.3812 17.5113 13.8625 16.9075 13.8625C16.3038 13.8625 15.875 13.3637 15.875 12.725C15.875 12.0687 16.2862 11.6312 16.8812 11.6312C17.5025 11.6312 17.975 12.0687 17.975 12.6812ZM14.6062 14.6937C14.8104 14.4896 15.0146 14.4896 15.2187 14.6937L17.0563 16.5312C17.2604 16.7354 17.2604 16.9396 17.0563 17.1437C16.8521 17.3479 16.6479 17.3479 16.4437 17.1437L14.6062 15.3062C14.4021 15.1021 14.4021 14.8979 14.6062 14.6937ZM12.9875 15.9187C13.1917 15.7146 13.3958 15.7146 13.6 15.9187L15.4812 17.8C15.6854 18.0041 15.6854 18.2084 15.4812 18.4125C15.2771 18.6166 15.0729 18.6166 14.8687 18.4125L12.9875 16.5312C12.7833 16.3271 12.7833 16.1229 12.9875 15.9187ZM11.3687 17.1437C11.5729 16.9396 11.7771 16.9396 11.9812 17.1437L13.1187 18.2812C13.3229 18.4854 13.3229 18.6896 13.1187 18.8937C12.9146 19.0979 12.7104 19.0979 12.5062 18.8937L11.3687 17.7562C11.1646 17.5521 11.1646 17.3479 11.3687 17.1437Z" fill="#fff"/>',
  '분식': '<g><path d="M19.9877 9.75C20.6158 9.7501 21.1249 10.2592 21.125 10.8873V12.1127C21.1249 12.7408 20.6158 13.2499 19.9877 13.25H15.875V21.125H14.125V13.25H10.0123C9.38424 13.2499 8.8751 12.7408 8.875 12.1127V10.8873C8.8751 10.2592 9.38424 9.7501 10.0123 9.75H19.9877Z" fill="#fff"/><path d="M12.375 12.375L12.375 14.5625C12.375 14.5625 12.375 16.75 15 16.75" stroke="#fff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M17.625 12.375V14.5625C17.625 14.5625 17.625 16.75 15 16.75" stroke="#fff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></g>',
  '술집': '<path d="M20.25 10.9167V9.75H9.75V10.9167L14.4167 16.1667V19.0834H11.5V20.25H18.5V19.0834H15.5833V16.1667L20.25 10.9167ZM12.3342 12.0833L11.3017 10.9167H18.7041L17.6659 12.0833H12.3342Z" fill="#fff"/>'
};
// cat+세부에 맞는 {color, icon} — 음식점 세부가 있고 전용 글리프가 준비됐으면 그걸, 아니면 카테고리 기본.
function pinParts(cat, foodSubtype) {
  const base = CATEGORY_PINS[cat] || DEFAULT_PIN;
  if (cat === '음식점' && foodSubtype && FOOD_PINS[foodSubtype]) return { color: base.color, icon: FOOD_PINS[foodSubtype] };
  return base;
}

// referrer URL → 유입 채널(가입 유입경로용, 서버 classifyReferrer와 동일 계열)
function classifyRefClient(ref) {
  try {
    const h = new URL(ref).hostname.toLowerCase();
    if (!h || h.includes('muhyeop')) return ''; // 내부이동/빈값
    if (h.includes('naver')) return 'naver';
    if (h.includes('kakao') || h.includes('kko')) return 'kakao';
    if (h.includes('instagram')) return 'instagram';
    if (h.includes('threads')) return 'threads';
    if (h.includes('google')) return 'google';
    if (h.includes('facebook') || h.startsWith('fb.') || h.includes('.fb.')) return 'facebook';
    if (h.includes('daangn') || h.includes('karrot')) return 'daangn';
    if (h.includes('youtube') || h.includes('youtu.be')) return 'youtube';
    if (h.includes('tiktok')) return 'tiktok';
    if (h.includes('chatgpt') || h.includes('openai')) return 'chatgpt'; // ChatGPT(chatgpt.com·chat.openai.com) 통합
    if (h.includes('perplexity')) return 'perplexity';
    if (h.includes('claude')) return 'claude';
    return h.replace(/^www\./, '').slice(0, 24);
  } catch (e) { return ''; }
}
// 가입 유입경로: 세션에 저장된 최초 유입소스(?ref 태그 또는 분류된 referrer)
// 앱(Capacitor)은 referrer·?ref가 없어 mh_src가 비므로, 최소 'app'으로 폴백(가입경로 미확인 방지). 웹은 빈값 유지.
function getSignupSrc() { try { return sessionStorage.getItem('mh_src') || (isNativeApp() ? 'app' : ''); } catch (e) { return (typeof isNativeApp === 'function' && isNativeApp()) ? 'app' : ''; } }
// 카카오/네이버 로그인: 유입소스(src)를 실어 이동(신규 가입 시 users.signup_source에 기록)
function oauthLogin(provider) {
  const redirectTo = encodeURIComponent(location.pathname + location.search);
  const url = `/api/auth/login?provider=${provider}&redirectTo=${redirectTo}&src=${encodeURIComponent(getSignupSrc())}`;
  // OAuth 리다이렉트까지 몇 초 걸려 '멈춘 느낌'이 나던 것 → 탭 즉시 로딩 스피너(스피너 먼저 페인트 후 이동)
  showCenterLoading();
  requestAnimationFrame(function () { location.href = url; });
  return false;
}

// ===== 앱(Capacitor WebView) 인앱 브라우저 =====
// 앱에서는 외부 링크를 시스템 Safari로 튕기지 않고 앱 내부(iOS SFSafariViewController)에서 연다.
function isNativeApp() {
  return !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
}
// 접속 기기 판정(전역) — 방문집계 _detectPlatform과 동일 규칙. ios/android/app(구버전앱)/mweb/pcweb.
function detectPlatform() {
  try {
    if (window.Capacitor && (window.Capacitor.isNativePlatform ? window.Capacitor.isNativePlatform() : false)) {
      const gp = (window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || '';
      return gp === 'ios' ? 'ios' : gp === 'android' ? 'android' : 'app';
    }
  } catch (e) {}
  return /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '') ? 'mweb' : 'pcweb';
}
// 모바일 레이아웃 판정 — '뷰포트 너비'가 아니라 '기기(터치/마우스)' 기준.
// 데스크톱(마우스)은 창을 아무리 좁혀도 PC 유지, 폰/태블릿(터치)은 항상 모바일, 네이티브 앱(터치 웹뷰)도 모바일.
// CSS(style.css)의 `@media (hover: none) and (pointer: coarse)` 와 반드시 동일 기준이어야 함.
function isMobileView() {
  if (isNativeApp()) return true;
  try { if (window.matchMedia('(hover: none) and (pointer: coarse)').matches) return true; } catch (e) {}
  // ⚠️ 폴더블(갤럭시 Z 플립 등) 오보고 방어(2026-11-25): 일부 기기/삼성 브라우저가 위 쿼리를
  //  pointer:fine/hover:hover로 잘못 보고해 '폰인데 PC 레이아웃'으로 뜨던 유저 제보 → 뷰포트 폭(+터치)으로 2차 판정.
  try {
    const w = window.innerWidth || document.documentElement.clientWidth || 0;
    const touch = ('ontouchstart' in window) || (navigator.maxTouchPoints || 0) > 0;
    if (w && w <= 640) return true;            // 명백한 폰 폭
    if (touch && w && w <= 820) return true;   // 터치 + 좁은 폭(폴더블 펼침 등) → 모바일
  } catch (e) {}
  return (window.innerWidth || 0) <= 640; // 폴백(matchMedia 미지원 환경)
}
function openExternal(url) {
  if (!url) return;
  const P = (window.Capacitor && window.Capacitor.Plugins) || {};
  const plat = (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || '';
  const sysBrowser = () => { if (P.Browser) P.Browser.open({ url, presentationStyle: 'popover' }).catch(() => window.open(url, '_blank', 'noopener')); else window.open(url, '_blank', 'noopener'); };
  // 캠페인 신청 사이트 로그인 유지(2026-12-30): iOS 자체 WKWebView 인앱브라우저는 ITP(7일 정리)+격리 저장소라
  //  네이버/플랫폼 로그인이 주기적으로 풀려 재로그인(ID/PW)이 잦았음(디너의여왕 등 — "네이버 아이콘만 눌러도
  //  바로 로그인"되던 SSO 통과가 깨짐). → iOS에선 '시스템 사파리(SFSafariVC)'로 열어 로그인을 유지한다.
  //  단 레뷰(revu.net)만 자체 브라우저 유지 — 사파리로 열면 revu:// 앱스킴 "열겠습니까?" 팝업이 떠서.
  //  (안드로이드는 기존 자체 브라우저 유지 — 문제 미보고·범위 최소화)
  let useCustom = isNativeApp() && P.CustomBrowser && P.CustomBrowser.open;
  if (useCustom && plat === 'ios') {
    let isRevu = false;
    try { isRevu = /(^|\.)revu\.net$/i.test(new URL(url).hostname); } catch (e) {}
    if (!isRevu) useCustom = false;   // iOS 비(非)레뷰 → 시스템 사파리로 (로그인 유지)
  }
  if (useCustom) {
    // 커스텀 인앱브라우저: 앱 스킴(revu:// 등)을 조용히 무시(팝업/에러 없이 웹페이지 유지). http(s)만 로드.
    // (플러그인 없는 구버전 바이너리에선 Browser(SFSafariVC)로 폴백 — app.js는 OTA라 호환 필수)
    P.CustomBrowser.open({ url }).catch(sysBrowser);
  } else if (isNativeApp()) {
    sysBrowser();
  } else {
    window.open(url, '_blank', 'noopener');
  }
}
// 앱에서 다른 도메인으로 향하는 링크 클릭을 가로채 인앱 브라우저로 연다(제보자·캠페인·후기 링크 공통).
if (isNativeApp()) {
  // 앱에서만 세이프에어리어 대응(지도 풀블리드 + 상단 UI를 노치 아래로). CSS `.native-app`로 분기.
  document.documentElement.classList.add('native-app');
  // 안드로이드 전용 분기(마커 그림자 경량화 등). 네이티브 인셋 주입 전에도 첫 렌더부터 적용되게 여기서 선반영.
  try { if (window.Capacitor && Capacitor.getPlatform && Capacitor.getPlatform() === 'android') document.documentElement.classList.add('native-android'); } catch (e) {}
  // 안드로이드 WebView는 env(safe-area-inset-*)를 안 채워줌 → 네이티브가 --and-sat/--and-sab(CSS px) 주입.
  // 초기 로드 타이밍상 네이티브의 첫 주입이 유실될 수 있어 로드 후 재요청(iOS엔 이 인터페이스 없음 → 무영향).
  try {
    const reqInsets = () => { try { window.MuhyeopNativeUI && window.MuhyeopNativeUI.requestInsets && window.MuhyeopNativeUI.requestInsets(); } catch (e) {} };
    reqInsets();
    window.addEventListener('load', reqInsets);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reqInsets(); });
  } catch (e) {}
  document.addEventListener('click', function (e) {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href) && href.indexOf(location.host) === -1) {
      e.preventDefault();
      openExternal(href);
    }
  }, true);
}
// 캠페인 없는(회색) 핀은 이 줌 이상에서만 노출 (네이버 스케일 50m ≈ zoom 17, 60m와 가장 가까운 단계)
const GRAY_PIN_MIN_ZOOM = 17;
let _grayPinVisible = null;

const PLATFORM_COLORS = {
  '레뷰': '#1D9E75', '리뷰노트': '#185FA5', '미블': '#854F0B',
  '강남맛집': '#993556', '디너의여왕': '#E05C00',
  '서울오빠': '#E8173A', '리뷰플레이스': '#5B3EC8',
  '포블로그': '#0066CC', '링블': '#00A86B', '체험뷰': '#FF6B00',
  '오마이블로그': '#EE2E24', '구구다스': '#00A98F', '아싸뷰': '#7A4FD6', '놀러와': '#0E8FA8',
  '기타': '#666666'
};

// 플랫폼명(DB campaigns.platform, 한글) → 핀 에셋 slug. 활성 데이터 플랫폼 15종.
//  매핑에 없는 플랫폼은 플랫폼 핀 대신 기존 카테고리 핀으로 폴백(getPlacePin).
const PLATFORM_SLUG = {
  '리뷰노트': 'reviewnote', '레뷰': 'revu', '강남맛집': 'gangnam', '디너의여왕': 'dinnerqueen',
  '미블': 'mrblog', '아싸뷰': 'assaview', '포포몬': 'popomon', '포블로그': 'foblog',
  '구구다스': 'gooddas', '오마이블로그': 'ohmyblog', '피클리': 'pickly', '링블': 'ringble',
  '라미라미': 'ramirami', '놀러와': 'nollawa', '서울오빠': 'seouloba'
};

function getCategoryPin(cat, foodSubtype) {
  const p = pinParts(cat, foodSubtype);
  return `<svg class="map-pin-svg" width="34" height="34" viewBox="0 0 30 30" fill="none" xmlns="http://www.w3.org/2000/svg">`
    + `<circle cx="15" cy="15" r="14" fill="#fff"/>`
    + `<circle cx="15" cy="15" r="14.5" stroke="#000" stroke-opacity="0.08"/>`
    + `<circle cx="15" cy="15" r="12" fill="${p.color}"/>`
    + p.icon
    + `</svg>`;
}

// 선택된 핀: 물방울(teardrop) 형태로 확대 + 흰 테두리 (기존 카테고리 아이콘 재사용)
function getCategoryPinSelected(cat, foodSubtype) {
  const p = pinParts(cat, foodSubtype);
  return `<svg class="map-pin-svg" width="48" height="48" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">`
    + `<path d="M24 3.55675C28.5005 3.55684 32.8171 5.38047 36 8.63194H35.999C38.8639 11.5548 40.3793 14.8561 40.7793 18.3009C41.1758 21.7042 40.4635 25.0858 39.1445 28.212C36.533 34.4156 31.3755 40.005 26.457 43.631C25.7434 44.1586 24.8842 44.4444 24 44.4444C23.1152 44.4444 22.255 44.1583 21.541 43.63V43.629C16.6229 40.0028 11.4656 34.4127 8.85254 28.212C7.53549 25.0857 6.8255 21.7044 7.21973 18.2999V18.2989C7.61974 14.8559 9.13549 11.5565 12 8.63194L12.001 8.63097C15.1946 5.37825 19.5047 3.55254 24 3.55675Z" fill="${p.color}" stroke="#fff" stroke-width="1.77778"/>`
    + `<g transform="translate(3 1) scale(1.4)">${p.icon}</g>`
    + `</svg>`;
}

// 활성 캠페인 없지만 지도에 남는 매장 = 후기 있는 매장(지도 경량화 v2). 회색(#BABABA) 핀으로 '진행 협찬 없음+후기 있음'을
// 구분하되, dim 없이 정상 노출(후기라는 가치가 있으므로). 죽은 매장(활성·후기 둘 다 없음)은 아예 로드 안 됨.
function getGrayPin(cat, foodSubtype) {
  const p = pinParts(cat, foodSubtype);
  return `<svg class="map-pin-svg" width="34" height="34" viewBox="0 0 30 30" fill="none" xmlns="http://www.w3.org/2000/svg">`
    + `<circle cx="15" cy="15" r="14" fill="#fff"/>`
    + `<circle cx="15" cy="15" r="14.5" stroke="#000" stroke-opacity="0.08"/>`
    + `<circle cx="15" cy="15" r="12" fill="#BABABA"/>`
    + `<g opacity="0.5">${p.icon}</g>`
    + `</svg>`;
}
function getGrayPinSelected(cat, foodSubtype) {
  const p = pinParts(cat, foodSubtype);
  return `<svg class="map-pin-svg" width="48" height="48" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">`
    + `<path d="M24 3.55675C28.5005 3.55684 32.8171 5.38047 36 8.63194H35.999C38.8639 11.5548 40.3793 14.8561 40.7793 18.3009C41.1758 21.7042 40.4635 25.0858 39.1445 28.212C36.533 34.4156 31.3755 40.005 26.457 43.631C25.7434 44.1586 24.8842 44.4444 24 44.4444C23.1152 44.4444 22.255 44.1583 21.541 43.63V43.629C16.6229 40.0028 11.4656 34.4127 8.85254 28.212C7.53549 25.0857 6.8255 21.7044 7.21973 18.2999V18.2989C7.61974 14.8559 9.13549 11.5565 12 8.63194L12.001 8.63097C15.1946 5.37825 19.5047 3.55254 24 3.55675Z" fill="#BABABA" stroke="#fff" stroke-width="1.77778"/>`
    + `<g transform="translate(3 1) scale(1.4)" opacity="0.5">${p.icon}</g>`
    + `</svg>`;
}
// 매장 상태에 맞는 핀 HTML (활성 캠페인 있으면 카테고리 컬러, 없으면 회색).
// 지도 경량화 v2: places는 '활성 OR 후기'만이라, 후기 없는 매장(place.hasReview=false)은 정의상 활성.
// → 캠페인 bbox 로드 전에도 컬러로 그려 '회색→컬러' 깜빡임 제거(화면 이동 시). 후기 매장만 로드 후 컬러 확정.
function getPlacePin(place, selected) {
  // 채널 필터 중엔 실제 활성(그 채널)만 컬러 — '후기없음=활성' 지름길은 미필터(전체)일 때만(깜빡임 방지용).
  //  즐겨찾기 모드(_favMode)에선 이 지름길 제외: 즐겨찾기는 merge로 활성 캠페인을 이미 다 확보하므로
  //  타일 로드 대기가 없고, 마감된 즐겨찾기 매장(후기 없고 활성 없음)이 지름길에 걸려 컬러핀이 되던 것 방지(= 마감=회색핀).
  const active = hasActiveCampaign(place.id) || (!_favMode && currentChannelFilter === '전체' && place.hasReview === false);
  const fs = place.foodSubtype || '';
  // 플랫폼 보기 모드: 활성 매장의 대표 플랫폼(마감 임박) 뱃지 핀. 에셋(PLATFORM_SLUG) 있을 때만.
  //  캠페인 미로드(bbox 대기)로 플랫폼을 아직 못 구하면 카테고리 핀으로 폴백 → 로드 후 재렌더 시 플랫폼 핀으로 전환.
  if (_pinViewMode === 'platform' && active) {
    const plat = getPlacePlatform(place);
    const slug = plat && PLATFORM_SLUG[plat];
    if (slug) {
      return selected
        ? `<img class="map-pin-svg map-pin-plat-sel" src="image/pin_plat_${slug}_sel.png" width="48" height="48" alt="">`
        : `<img class="map-pin-svg" src="image/pin_plat_${slug}.png" width="34" height="34" alt="">`;
    }
  }
  if (selected) return active ? getCategoryPinSelected(place.category, fs) : getGrayPinSelected(place.category, fs);
  return active ? getCategoryPin(place.category, fs) : getGrayPin(place.category, fs);
}
// 매장의 대표 플랫폼 1개 = 활성 캠페인 중 마감 임박(deadline 가장 이른 것; 상시/빈값은 Infinity라 맨 뒤). 활성 없으면 null.
function getPlacePlatform(place) {
  const act = getActiveCampaigns(place.id);
  if (!act.length) return null;
  let best = act[0], bestD = deadlineToUTC(best.deadline);
  for (let i = 1; i < act.length; i++) {
    const d = deadlineToUTC(act[i].deadline);
    if (d < bestD) { bestD = d; best = act[i]; }
  }
  return best.platform;
}
// 추천 매장 핀 위 '👍 추천' 말풍선 배지(Figma 2477-66222, 그라데이션 애니메이션). recCount>0(지도 ?map=1/?id= 응답)일 때만.
function recPinBadge(place) {
  return (place && place.recCount > 0) ? '<span class="map-pin-rec"><span class="rec-thumb">👍</span>추천</span>' : '';
}

function setSelectedMarker(placeId) {
  if (selectedMarkerId === placeId) return;
  clearSelectedMarker();
  const entry = markerMap[placeId];
  const place = places.find(p => p.id === placeId);
  if (!entry || !place) return;
  entry.marker.setIcon({
    content: `<div class="map-pin map-pin-selected">${getPlacePin(place, true)}</div>`,   // 선택(열린) 핀은 👍 배지 생략 — 이미 상세에서 추천 정보 노출
    anchor: new naver.maps.Point(24, 45)
  });
  entry.marker.setZIndex(1000);
  selectedMarkerId = placeId;
}

// PC 사이드바 리스트 항목 호버 → 해당 매장 핀 강조(살짝 확대+그림자). PC 전용, 개별 핀(markerMap)만.
//  setIcon 재렌더 없이 핀 DOM에 클래스만 토글(호버는 빈번하므로 가볍게). 선택된 핀과는 겹치지 않게 스킵.
let _hoverPinId = null;
function _pinEl(placeId) {
  const entry = markerMap[placeId];
  const el = entry && entry.marker && entry.marker.getElement && entry.marker.getElement();
  return el ? el.querySelector('.map-pin') : null;
}
function setHoverPin(placeId) {
  if (isMobileView() || _hoverPinId === placeId || placeId === selectedMarkerId) return;
  clearHoverPin();
  const pin = _pinEl(placeId);
  if (!pin) return;
  pin.classList.add('map-pin--hover');
  try { markerMap[placeId].marker.setZIndex(500); } catch (e) {}
  _hoverPinId = placeId;
}
function clearHoverPin() {
  if (_hoverPinId == null) return;
  const pin = _pinEl(_hoverPinId);
  if (pin) pin.classList.remove('map-pin--hover');
  try { if (_hoverPinId !== selectedMarkerId) markerMap[_hoverPinId].marker.setZIndex(0); } catch (e) {}
  _hoverPinId = null;
}
function clearSelectedMarker() {
  if (selectedMarkerId == null) return;
  const entry = markerMap[selectedMarkerId];
  const place = places.find(p => p.id === selectedMarkerId);
  if (entry && place) {
    entry.marker.setIcon({
      content: `<div class="map-pin">${getPlacePin(place, false)}${recPinBadge(place)}</div>`,   // 선택 해제 시 추천 배지도 함께 복원(렌더 경로와 동일)
      anchor: new naver.maps.Point(17, 17)
    });
    entry.marker.setZIndex(place.recCount > 0 ? 60 : 0);   // 추천 핀은 이웃보다 위(렌더 경로와 동일)
  }
  selectedMarkerId = null;
}
function getPlatformColor(p) { return PLATFORM_COLORS[p] || '#666666'; }

// 브라우저 로컬 시간대와 무관하게 한국시간(KST) 기준 "오늘"을 계산한다.
function getKSTDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const obj = {};
  parts.forEach(p => { obj[p.type] = p.value; });
  return { y: +obj.year, m: +obj.month, d: +obj.day };
}
function getKSTTodayUTC() {
  const { y, m, d } = getKSTDateParts();
  return Date.UTC(y, m - 1, d);
}
function deadlineToUTC(deadline) {
  if (!deadline) return Infinity;
  const [y, m, d] = deadline.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function getDeadlineText(deadline) {
  if (!deadline) return null;
  const today = getKSTTodayUTC();
  const diff = Math.round((deadlineToUTC(deadline) - today) / 86400000);
  if (diff < 0) return null;
  if (diff === 0) return { text: 'D-DAY', urgent: true };
  if (diff <= 2) return { text: `D-${diff}`, urgent: true };
  return { text: `D-${diff}`, urgent: false };
}

// 활성 캠페인 캐시: placeId -> 활성 캠페인[] 를 1회만 구성해 재사용.
// 렌더(마커/사이드바)마다 매장×캠페인을 반복 스캔하던 것을 캠페인 1회 순회로 줄임.
// 캐시는 명시적으로만 무효화(데이터 로드/제보/채널필터 변경) — 핫패스에서 날짜 재계산을 피하기 위함.
let _activeByPlace = null;
let _activeByPlaceDay = null; // 캐시를 만든 KST 날짜(UTC ms). 자정 넘겨 날짜가 바뀌면 자동 재계산.
function invalidateActiveCache() { _activeByPlace = null; }
function getActiveByPlaceMap() {
  const today = getKSTTodayUTC();
  // 앱을 켜둔 채 자정을 넘기면 어제 마감 캠페인이 계속 활성으로 남던 문제 → 날짜 바뀌면 캐시 폐기.
  if (_activeByPlace && _activeByPlaceDay === today) return _activeByPlace;
  _activeByPlaceDay = today;
  const m = new Map();
  for (const c of campaigns) {
    if (c.hidden) continue;
    if (deadlineToUTC(c.deadline) < today) continue;
    if (currentChannelFilter !== '전체' && !(c.channels || []).includes(currentChannelFilter)) continue;
    let arr = m.get(c.placeId);
    if (!arr) { arr = []; m.set(c.placeId, arr); }
    arr.push(c);
  }
  _activeByPlace = m;
  return m;
}
function getActiveCampaigns(placeId) {
  return getActiveByPlaceMap().get(placeId) || [];
}

// 채널 필터 — 독립 축(보기모드 카테고리/플랫폼과 무관). getActiveByPlaceMap이 채널 비매칭 캠페인을 제외하므로
//  채널 변경 시 활성캐시 무효화만 하면 마커/사이드바(hasActiveCampaign 경유)에 자동 AND로 반영됨.
function filterChannel(channel) {
  resetMapSearch();  // 칩 선택 시 검색 핀·FAB 제거 + 검색어 리셋(카테고리/플랫폼 필터와 동일)
  currentChannelFilter = channel;
  invalidateActiveCache();
  updateChannelChip();
  renderAll();
}
// 채널 칩(PC·모바일 공통) 라벨/아이콘/드롭다운 active 갱신. '전체'=라벨 "채널"+캐럿, 그 외=채널 아이콘+캐럿(라벨 숨김).
function updateChannelChip() {
  const ch = currentChannelFilter;
  const isAll = (ch === '전체');
  document.querySelectorAll('.filter-chip[data-channel-chip]').forEach(btn => {
    const ic = btn.querySelector('.ch-chip-ic');
    const lb = btn.querySelector('.ch-chip-label');
    const cr = btn.querySelector('.cat-chip-caret');
    if (isAll) {
      // 미선택: "채널 ⌄"(텍스트+캐럿) — 드롭다운 어포던스 유지
      if (ic) { ic.hidden = true; ic.removeAttribute('src'); }
      if (lb) lb.hidden = false;
      if (cr) cr.style.display = '';   // SVG는 .hidden 반영이 불안정 → style.display로 토글
    } else if (CHANNEL_ICONS[ch]) {
      // 선택: 아이콘 + 캐럿(라벨만 숨김) — 드롭다운 어포던스 유지
      if (ic) { ic.src = CHANNEL_ICONS[ch]; ic.alt = ch; ic.hidden = false; }
      if (lb) lb.hidden = true;
      if (cr) cr.style.display = '';
    }
  });
  document.querySelectorAll('#channelDropdown .ch-dropdown-item').forEach(it => it.classList.toggle('active', it.dataset.channel === ch));
}

// ===== 카테고리 필터 (칩 → 바텀시트, 제보폼 카테고리 시트 재사용) =====
function matchesCategoryFilter(place) {
  if (!currentCategoryFilter) return true;
  return (place.category || '기타') === currentCategoryFilter;
}
// 플랫폼 필터(플랫폼 보기 모드): '전체'면 통과, 아니면 그 매장 활성 캠페인 중 해당 플랫폼이 있는 매장만.
//  카테고리 필터와 독립적으로 AND(모드 전환 시 반대 필터는 '전체'로 리셋되므로 양쪽 상시 AND해도 중립).
function matchesPlatformFilter(place) {
  if (currentPlatformFilter === '전체') return true;
  return getActiveCampaigns(place.id).some(c => c.platform === currentPlatformFilter);
}
// 매장명 키워드 필터 — 지역+키워드 검색("경주 순대국")에서 설정. 지도/사이드바가 이 키워드를 매장명에 포함한 매장만 표시.
//  카테고리에 없는 메뉴/상호(순대국·노티드 등)를 지역과 함께 찾을 때 사용. 새 검색/카테고리칩 선택 시 해제.
let _nameFilter = '';
function matchesNameFilter(place) {
  if (!_nameFilter) return true;
  return String(place.name || '').replace(/\s/g, '').toLowerCase().includes(_nameFilter);
}
// 지역(행정구역) 필터 — 지역+카테고리/지역+키워드 검색에서 설정. 매장 주소가 그 시/군/구(또는 시/도)에 속한 것만 표시.
//  뷰포트가 사각형이라 "인천 카페"에서 인접 서울·경기 카페가 핀으로 새던 것 방지(행정경계로 제한). 지오코딩 addressElements에서 키 추출.
let _regionFilter = '';
// 전남+광주 통합(2026-07-01): 주소가 "전남광주통합특별시 ○구/○시". 통합특별시 안에서 구=옛 광주, 시/군=옛 전남.
const GWANGJU_GU = ['동구', '서구', '남구', '북구', '광산구'];
function _isGwangjuGuAddr(addr) {  // addr = 공백 제거된 주소
  return GWANGJU_GU.some(g => addr.includes('전남광주통합특별시' + g) || addr.includes('전남광주' + g));
}
function matchesRegionFilter(place) {
  if (!_regionFilter) return true;
  const addr = String(place.address || '').replace(/\s/g, '');
  // 통합특별시를 시/도 단위로 검색("전남"/"광주광역시")하면 네이버가 둘 다 같은 SIDO로 반환 → 쿼리 의도로 분리
  if (_regionFilter === '__GWANGJU__') return /^광주/.test(addr) || _isGwangjuGuAddr(addr);
  if (_regionFilter === '__JEONNAM__') return (/^전남/.test(addr) || /^전라남도/.test(addr) || addr.includes('전남광주')) && !_isGwangjuGuAddr(addr);
  return addr.includes(_regionFilter);
}
// 지역+카테고리 검색("인천 카페")의 카테고리 필터 — 칩(currentCategoryFilter) 대신 '내부 필터'로.
//  → 검색창엔 "인천 카페" 유지, 카테고리 칩은 '전체'로 두고 내부적으로만 카페 매장만 표시(지역+키워드와 동일한 UX).
let _searchCatFilter = '';
function matchesSearchCatFilter(place) {
  if (!_searchCatFilter) return true;
  return (place.category || '기타') === _searchCatFilter;
}
// 지오코딩 결과에서 매칭키 추출: 시/군/구(SIGUGU) 우선(없으면 시/도 SIDO 약칭). 예: 인천→"인천", 부평구→"부평구".
//  queryStr = 사용자가 입력한 지역부(통합특별시 광주/전남 의도 구분용).
function regionMatchKey(it, queryStr) {
  const els = (it && it.addressElements) || [];
  const pick = (type) => {
    const e = els.find(x => Array.isArray(x.types) && x.types.includes(type));
    return e ? (e.shortName || e.longName || '') : '';
  };
  const sigugu = pick('SIGUGUN');  // 부평구·부천시·강남구 — 그대로 매칭(주소에 그대로 등장). ※네이버 타입명은 SIGUGUN
  const sido = pick('SIDO').replace(/\s/g, '');
  // ⚠️ 전남+광주 통합: "전남"·"전라남도"·"광주광역시"가 전부 SIDO="전남광주통합특별시"(SIGUGUN 없음)로 옴
  //    → 통째 매칭하면 광주+전남이 섞임. 쿼리에 '광주'만 있으면 광주(자치구), 그 외/전남이면 전남(시군, 광주 제외).
  if (/전남광주/.test(sido) && !sigugu) {
    const q = String(queryStr || '').replace(/\s/g, '');
    if (/광주/.test(q) && !/전남|전라/.test(q)) return '__GWANGJU__';
    return '__JEONNAM__';
  }
  if (sigugu) return sigugu.replace(/\s/g, '');
  // 시/도만: 어미 제거해 약칭 stem으로(인천광역시→인천, 전북특별자치도→전북, 경기도→경기) — 주소 표기 변형에 견고
  return sido.replace(/(특별자치도|특별자치시|특별시|광역시|도|시)$/, '');
}
// PC/모바일 카테고리 칩 라벨·활성상태 갱신(아이콘 없이 텍스트만)
function updateCategoryChip() {
  const cat = currentCategoryFilter;
  document.querySelectorAll('.filter-chip[data-category-chip]').forEach(btn => {
    const labelEl = btn.querySelector('.cat-chip-label');
    if (labelEl) labelEl.textContent = cat || '카테고리';
    btn.classList.toggle('active', !!cat);
  });
}
// 카테고리 칩 클릭 → 바텀시트 오픈(숨은 select #filterCategory 재사용)
function openCategoryFilter() {
  const sel = document.getElementById('filterCategory');
  if (sel) sel.value = currentCategoryFilter || '전체';
  openSelectSheet('filterCategory', '카테고리');
}
// 바텀시트에서 카테고리 선택됨(pickSelectItem에서 호출)
function applyCategoryFilter(value) {
  resetMapSearch();  // 칩스(카테고리) 누르면 검색 핀·FAB 제거 + 검색어 리셋
  currentCategoryFilter = (value === '전체') ? '' : value;
  updateCategoryChip();        // (구) 드롭다운 트리거 칩 — 현재 미사용, 호출만 유지
  updateCategoryChipActive();  // 인라인 카테고리 칩 active 갱신
  renderAll();
}

// ===== 핀 보기 모드(세그먼트 토글) + 인라인 카테고리/플랫폼 칩 (Figma 2482:67959) =====
const PIN_CATEGORY_CHIPS = ['전체','음식점','카페','뷰티','운동','헤어','문화','숙박/여가','안경/잡화','운세','사진관','반려동물','의류','자동차','꽃집','파티룸','기타'];
const PIN_PLATFORM_CHIPS = ['전체','리뷰노트','강남맛집','디너의여왕','포포몬','레뷰','미블','서울오빠','포블로그','오마이블로그','아싸뷰','놀러와','링블','라미라미','구구다스','피클리'];
// PC 칩 줄은 한 줄: 노출 칩 + '···' 더보기(나머지는 팝오버). 모바일은 전체 가로 스크롤(그대로).
// 카테고리는 명시적 노출 리스트(운동 제외 — 폭 맞춤). 나머지(운동 먼저)는 원래 순서 유지해 팝오버로.
const PC_CAT_VISIBLE = ['전체','음식점','카페','뷰티','헤어','문화','숙박/여가'];
const PC_CAT_REST = PIN_CATEGORY_CHIPS.filter(c => !PC_CAT_VISIBLE.includes(c)); // 운동·안경/잡화·운세·…·기타
const PC_CHIP_VISIBLE = 8; // 플랫폼 노출 개수(앞 8개)

// 카테고리 칩 아이콘 = 배경 원 없는 플랫 컬러 글리프(image/ic_cat_<slug>.png). '전체' 등 미매핑은 아이콘 없음.
const CAT_ICON_SLUG = {
  '음식점': 'food', '카페': 'cafe', '뷰티': 'beauty', '헤어': 'hair', '운동': 'fitness', '문화': 'culture',
  '숙박/여가': 'hotel', '안경/잡화': 'bag', '운세': 'fortune', '사진관': 'camera', '반려동물': 'pet',
  '의류': 'clothes', '자동차': 'car', '꽃집': 'flower', '파티룸': 'party', '기타': 'etc'
};
function catChipIconHtml(cat) {
  const slug = CAT_ICON_SLUG[cat];
  if (!slug) return '';
  return `<img class="cat-chip-ic" src="image/ic_cat_${slug}.png" width="20" height="20" alt="">`;
}
function _filterChipHtml(kind, val, active) {
  if (kind === 'cat') {
    return `<button type="button" class="filter-chip${active ? ' active' : ''}" data-category-filter="${val}" onclick="applyCategoryFilter('${val}')">${catChipIconHtml(val)}${val}</button>`;
  }
  return `<button type="button" class="filter-chip${active ? ' active' : ''}" data-platform-filter="${val}" onclick="applyPlatformFilter('${val}')">${val}</button>`;
}
// 나머지(팝오버) 항목에 현재 필터가 들어있는지 → '···' 버튼 active 톤
function chipMoreHasActive(kind) {
  if (kind === 'cat') return !!currentCategoryFilter && PC_CAT_REST.includes(currentCategoryFilter);
  return currentPlatformFilter !== '전체' && PIN_PLATFORM_CHIPS.slice(PC_CHIP_VISIBLE).includes(currentPlatformFilter);
}
// PC '···' 더보기 버튼(네이버 지도식 원형 흰 칩 + 파란 점3개). 칩 줄 맨 끝.
function chipMoreBtnHtml(kind) {
  const act = chipMoreHasActive(kind) ? ' active' : '';
  return `<button type="button" class="chip-more-btn${act}" aria-label="더보기" onclick="toggleChipMorePopover(event)">`
    + `<svg width="20" height="20" viewBox="0 0 20 20" fill="none"><circle cx="4.5" cy="10" r="1.6" fill="#1a6dff"/><circle cx="10" cy="10" r="1.6" fill="#1a6dff"/><circle cx="15.5" cy="10" r="1.6" fill="#1a6dff"/></svg>`
    + `</button>`;
}
// 칩줄 채우기: PC=앞 PC_CHIP_VISIBLE개 + '···' / 모바일=전체(가로 스크롤). 단일 소스.
function buildFilterChips() {
  const curCat = currentCategoryFilter || '전체';
  const catAll = PIN_CATEGORY_CHIPS.map(c => _filterChipHtml('cat', c, c === curCat)).join('');
  const platAll = PIN_PLATFORM_CHIPS.map(p => _filterChipHtml('plat', p, p === currentPlatformFilter)).join('');
  // 모바일: 전체 칩 가로 스크롤(기존 그대로)
  document.querySelectorAll('.mobile-chips-row .chips-group--category').forEach(g => { g.innerHTML = catAll; });
  document.querySelectorAll('.mobile-chips-row .chips-group--platform').forEach(g => { g.innerHTML = platAll; });
  // PC: 노출 칩 + '···' 더보기(나머지는 팝오버). 카테고리는 명시 리스트(운동 제외), 플랫폼은 앞 8개.
  const catVis = PC_CAT_VISIBLE.map(c => _filterChipHtml('cat', c, c === curCat)).join('') + chipMoreBtnHtml('cat');
  const platVis = PIN_PLATFORM_CHIPS.slice(0, PC_CHIP_VISIBLE).map(p => _filterChipHtml('plat', p, p === currentPlatformFilter)).join('') + chipMoreBtnHtml('plat');
  document.querySelectorAll('.pc-chips-row .chips-group--category').forEach(g => { g.innerHTML = catVis; });
  document.querySelectorAll('.pc-chips-row .chips-group--platform').forEach(g => { g.innerHTML = platVis; });
  // 마지막 선택한 보기 모드 복원: 세그먼트 active + 칩 묶음 표시를 _pinViewMode에 맞춤(필터값은 부팅 시 기본값이라 추가 처리 불필요)
  document.querySelectorAll('.pin-view-seg-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === _pinViewMode));
  document.querySelectorAll('.chips-group--category').forEach(g => { g.hidden = (_pinViewMode !== 'category'); });
  document.querySelectorAll('.chips-group--platform').forEach(g => { g.hidden = (_pinViewMode !== 'platform'); });
}
// '···' 버튼 active 톤 갱신(팝오버 안 항목이 현재 필터면)
function updateChipMoreBtnActive() {
  const ca = chipMoreHasActive('cat'), pa = chipMoreHasActive('plat');
  document.querySelectorAll('.pc-chips-row .chips-group--category .chip-more-btn').forEach(b => b.classList.toggle('active', ca));
  document.querySelectorAll('.pc-chips-row .chips-group--platform .chip-more-btn').forEach(b => b.classList.toggle('active', pa));
}
function updateCategoryChipActive() {
  const cur = currentCategoryFilter || '전체';
  document.querySelectorAll('.filter-chip[data-category-filter]').forEach(b => b.classList.toggle('active', b.dataset.categoryFilter === cur));
  updateChipMoreBtnActive();
}
function updatePlatformChipActive() {
  document.querySelectorAll('.filter-chip[data-platform-filter]').forEach(b => b.classList.toggle('active', b.dataset.platformFilter === currentPlatformFilter));
  updateChipMoreBtnActive();
}
// ===== '···' 더보기 팝오버(나머지 칩 2열 그리드) =====
// 현재 보기 모드(_pinViewMode)의 나머지 항목을 2열 그리드로 채움. 셀=아이콘+라벨(카테고리)/텍스트(플랫폼), 행 사이 구분선.
function renderChipMorePopover() {
  const pop = document.getElementById('chipMorePopover');
  if (!pop) return;
  let items, cells;
  if (_pinViewMode === 'category') {
    items = PC_CAT_REST;
    const curCat = currentCategoryFilter || '전체';
    const lrStart = items.length % 2 === 0 ? items.length - 2 : items.length - 1;  // 마지막 행(2열) 시작 인덱스
    cells = items.map((c, i) => `<button type="button" class="chip-more-item${c === curCat ? ' active' : ''}${i >= lrStart ? ' chip-more-item--lastrow' : ''}" data-category-filter="${c}" onclick="pickChipMore('cat','${c}')">${catChipIconHtml(c)}<span>${c}</span></button>`).join('');
  } else {
    items = PIN_PLATFORM_CHIPS.slice(PC_CHIP_VISIBLE);
    const lrStart = items.length % 2 === 0 ? items.length - 2 : items.length - 1;
    cells = items.map((p, i) => `<button type="button" class="chip-more-item${p === currentPlatformFilter ? ' active' : ''}${i >= lrStart ? ' chip-more-item--lastrow' : ''}" data-platform-filter="${p}" onclick="pickChipMore('plat','${p}')"><span>${p}</span></button>`).join('');
  }
  pop.innerHTML = cells;
}
function toggleChipMorePopover(e) {
  if (e) e.stopPropagation();
  const pop = document.getElementById('chipMorePopover');
  if (!pop) return;
  if (pop.hidden) openChipMorePopover(); else closeChipMorePopover();
}
let _chipMoreMapLsnrs = [];   // 지도 이벤트 리스너 핸들(열릴 때 등록, 닫을 때 해제)
function openChipMorePopover() {
  const pop = document.getElementById('chipMorePopover');
  if (!pop) return;
  renderChipMorePopover();
  pop.hidden = false;
  // 현재 모드의 '···' 버튼 기준 우측정렬: 박스 오른쪽 끝을 버튼 오른쪽 끝에 붙이고 왼쪽으로 펼침.
  //  offsetWidth 측정 의존 대신 position:fixed + right로 직접 핀(측정 타이밍 무관·정확). left<8(화면밖) 방지 가드 유지.
  const grp = document.querySelector(`.pc-chips-row .chips-group--${_pinViewMode}`);
  const btn = grp ? grp.querySelector('.chip-more-btn') : null;
  if (btn) {
    const r = btn.getBoundingClientRect();
    const w = pop.offsetWidth || 280;
    let rightPx = window.innerWidth - r.right;          // 박스 오른쪽 끝 = 버튼 오른쪽 끝
    if (r.right - w < 8) rightPx = window.innerWidth - (8 + w);   // 왼쪽이 화면 밖이면 8px 안으로
    pop.style.left = 'auto';
    pop.style.right = rightPx + 'px';
    pop.style.top = (r.bottom + 8) + 'px';
  }
  document.querySelectorAll('.pc-chips-row .chip-more-btn').forEach(b => b.classList.add('open'));
  setTimeout(() => document.addEventListener('click', _closeChipMoreOutside), 0);
  // 네이버 지도 캔버스 클릭/드래그/줌은 document로 전파 안 됨 → 지도 이벤트에도 닫기 걸기
  try {
    if (window.map && window.naver && naver.maps) {
      ['click', 'dragstart', 'zoom_changed'].forEach(ev => {
        _chipMoreMapLsnrs.push(naver.maps.Event.addListener(map, ev, closeChipMorePopover));
      });
    }
  } catch (e) {}
}
function closeChipMorePopover() {
  const pop = document.getElementById('chipMorePopover');
  if (pop) pop.hidden = true;
  document.querySelectorAll('.pc-chips-row .chip-more-btn').forEach(b => b.classList.remove('open'));
  document.removeEventListener('click', _closeChipMoreOutside);
  if (_chipMoreMapLsnrs.length) {
    _chipMoreMapLsnrs.forEach(l => { try { naver.maps.Event.removeListener(l); } catch (e) {} });
    _chipMoreMapLsnrs = [];
  }
}
function _closeChipMoreOutside(e) {
  if (e.target.closest && (e.target.closest('#chipMorePopover') || e.target.closest('.chip-more-btn'))) return;
  closeChipMorePopover();
}
function pickChipMore(kind, val) {
  if (kind === 'cat') applyCategoryFilter(val); else applyPlatformFilter(val);
  closeChipMorePopover();
}
// 플랫폼 칩 선택 → 그 플랫폼 활성 매장만 (카테고리 필터의 플랫폼 버전)
function applyPlatformFilter(value) {
  resetMapSearch();
  currentPlatformFilter = value;  // '전체' 또는 플랫폼명
  updatePlatformChipActive();
  invalidateActiveCache();
  renderAll();
}
// 세그먼트 토글: 보기 모드 전환 + 반대 필터 '전체' 리셋 + 칩 묶음 show/hide + 재렌더
function setPinViewMode(mode) {
  closeChipMorePopover();   // 토글 클릭 자체가 항상 '···' 팝오버를 닫음(같은 모드 재클릭·early-return 경로 포함해 맨 먼저)
  if (mode !== 'category' && mode !== 'platform') return;
  _pinViewMode = mode;
  try { localStorage.setItem('mh_pin_view', mode); } catch (_) {}  // 마지막 선택 보기 모드 기억(재접속 시 복원)
  if (mode === 'platform') { currentCategoryFilter = ''; updateCategoryChip(); updateCategoryChipActive(); }
  else { currentPlatformFilter = '전체'; updatePlatformChipActive(); }
  document.querySelectorAll('.pin-view-seg-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  document.querySelectorAll('.chips-group--category').forEach(g => { g.hidden = (mode !== 'category'); });
  document.querySelectorAll('.chips-group--platform').forEach(g => { g.hidden = (mode !== 'platform'); });
  invalidateActiveCache();
  renderAll();
}

// ===== PC: 카테고리 칩 아래 드롭다운(모바일은 openCategoryFilter=바텀시트) =====
function toggleCategoryDropdown(e) {
  if (e) e.stopPropagation();
  const dd = document.getElementById('catDropdown');
  if (!dd) return;
  if (dd.hidden) {
    const cur = currentCategoryFilter || '전체';
    dd.querySelectorAll('.cat-dropdown-item').forEach(it => it.classList.toggle('active', it.dataset.cat === cur));
    // position:fixed라 칩 위치를 재서 top/left 지정(오버플로우 클립 회피)
    const chip = document.querySelector('.pc-chips-row .filter-chip--category');
    if (chip) { const r = chip.getBoundingClientRect(); dd.style.top = (r.bottom + 8) + 'px'; dd.style.left = r.left + 'px'; }
    dd.hidden = false;
    document.querySelector('.pc-chips-row .filter-chip--category')?.classList.add('dropdown-open');
    setTimeout(() => document.addEventListener('click', _closeCatDropdownOutside), 0);
  } else {
    closeCategoryDropdown();
  }
}
function closeCategoryDropdown() {
  const dd = document.getElementById('catDropdown');
  if (dd) dd.hidden = true;
  document.querySelector('.pc-chips-row .filter-chip--category')?.classList.remove('dropdown-open');
  document.removeEventListener('click', _closeCatDropdownOutside);
}
function _closeCatDropdownOutside(e) {
  if (e.target.closest && e.target.closest('.cat-chip-wrap')) return;
  closeCategoryDropdown();
}
function pickCategoryDropdown(cat) {
  applyCategoryFilter(cat === '전체' ? '' : cat);
  closeCategoryDropdown();
}

// ===== 채널 필터: PC=칩 아래 드롭다운 / 모바일=바텀시트(숨은 select #filterChannel 재사용) =====
function openChannelFilter() {
  const sel = document.getElementById('filterChannel');
  if (sel) sel.value = currentChannelFilter || '전체';
  openSelectSheet('filterChannel', '채널');
}
let _chDropMapLsnrs = [];   // 지도 이벤트 리스너(열릴 때 등록, 닫을 때 해제) — 네이버 지도 클릭은 document로 전파 안 됨
function toggleChannelDropdown(e) {
  if (e) e.stopPropagation();
  const dd = document.getElementById('channelDropdown');
  if (!dd) return;
  if (dd.hidden) {
    const cur = currentChannelFilter || '전체';
    dd.querySelectorAll('.ch-dropdown-item').forEach(it => it.classList.toggle('active', it.dataset.channel === cur));
    // position:fixed라 칩 위치를 재서 top/left 지정(pc-chips-row overflow 클립 회피)
    const chip = document.querySelector('.pc-chips-row .filter-chip--channel');
    if (chip) { const r = chip.getBoundingClientRect(); dd.style.top = (r.bottom + 8) + 'px'; dd.style.left = r.left + 'px'; }
    dd.hidden = false;
    chip?.classList.add('dropdown-open');
    setTimeout(() => document.addEventListener('click', _closeChannelDropdownOutside), 0);
    try {
      if (window.map && window.naver && naver.maps) {
        ['click', 'dragstart', 'zoom_changed'].forEach(ev => {
          _chDropMapLsnrs.push(naver.maps.Event.addListener(map, ev, closeChannelDropdown));
        });
      }
    } catch (err) {}
  } else {
    closeChannelDropdown();
  }
}
function closeChannelDropdown() {
  const dd = document.getElementById('channelDropdown');
  if (dd) dd.hidden = true;
  document.querySelector('.pc-chips-row .filter-chip--channel')?.classList.remove('dropdown-open');
  document.removeEventListener('click', _closeChannelDropdownOutside);
  if (_chDropMapLsnrs.length) {
    _chDropMapLsnrs.forEach(l => { try { naver.maps.Event.removeListener(l); } catch (e) {} });
    _chDropMapLsnrs = [];
  }
}
function _closeChannelDropdownOutside(e) {
  if (e.target.closest && e.target.closest('.ch-chip-wrap')) return;
  closeChannelDropdown();
}
function pickChannelDropdown(channel) {
  filterChannel(channel);
  closeChannelDropdown();
}

function hasActiveCampaign(placeId) {
  // O(1): 활성 맵만 확인. (예전 places.find(2만 선형스캔)는 저줌·넓은뷰에서 뷰당 수천회 호출돼 큰 병목이었음.
  //  활성 맵은 공개 데이터라 숨김 캠페인/숨김 매장 소속을 이미 제외 → 별도 place.hidden 조회 불필요.)
  const arr = getActiveByPlaceMap().get(placeId);
  return !!arr && arr.length > 0;
}

// ===== 조회/클릭수 트래킹 (표시는 나중, 데이터는 지금부터 누적) =====
const _trackedViews = new Set();
function trackCampaignView(id) {
  if (!id || _trackedViews.has(id)) return; // 세션당 캠페인 1회 (서버는 IP+일자로 추가 중복 제거)
  _trackedViews.add(id);
  fetch(`/api/campaigns?track=view&id=${id}`, { method: 'POST', keepalive: true }).catch(() => {});
}
function trackPlaceCampaignViews(place) {
  if (!place) return;
  getActiveCampaigns(place.id).forEach(c => trackCampaignView(c.id));
}
function trackCampaignClick(id) {
  if (!id) return;
  fetch(`/api/campaigns?track=click&id=${id}`, { method: 'POST', keepalive: true }).catch(() => {});
}

function trackReviewClick(id) {
  if (!id) return;
  fetch(`/api/places?reviews=track&id=${id}`, { method: 'POST', keepalive: true }).catch(() => {});
}

// 파트너(플랫폼) 신청 링크 노출 스위치.
// false(오픈 전): 링크 버튼을 전부 숨김 — Referer로 우리 URL이 파트너 플랫폼에 노출되는 것 방지.
// true: 캠페인의 실제 신청 링크(c.link)를 노출 → 클릭 시 해당 플랫폼 상세로 이동. (2026-07-31 켬)
const LINKS_ENABLED = true;
function campaignLink(c) {
  if (!LINKS_ENABLED) return null;
  return c && c.link ? c.link : null;
}

// 앱 다운로드 카드(지도 좌하단, PC) 노출 스위치.
// QR(muhyeop.com)·앱스토어 아이콘 채워 노출(2026-07-31 켬). 안드로이드 아이콘은 출시 전까지 숨김.
const APP_DOWNLOAD_ENABLED = true;
function initAppDownloadCard() {
  const el = document.getElementById('pcAppDownload');
  if (el) el.style.display = APP_DOWNLOAD_ENABLED ? '' : 'none';
}

// 링크 방어: 프로토콜(https://) 없이 저장된 외부 URL(어드민/엑셀 업로드 등)도 항상 절대 URL로 만들어
// 앱 인앱 브라우저 인터셉터가 놓치지 않고 웹뷰로 열도록 함. 앱 입력은 이미 https를 붙이지만 이중 방어.
function httpUrl(u) {
  if (!u) return u;
  return /^https?:\/\//i.test(u) ? u : 'https://' + String(u).replace(/^\/+/, '');
}

function hasPlatformAlready(placeId, platform) {
  const today = getKSTTodayUTC();
  return campaigns.some(c => c.placeId === placeId && !c.hidden && c.platform === platform && deadlineToUTC(c.deadline) >= today);
}

// ===== 지도 초기화 =====
// 마지막(직전 방문에서 확인된) 내 위치 캐시. 재방문 시 서울 기본값 대신 이 좌표로 바로 시작해
// "서울 → 내 위치 점프" 플래시를 없앰(첫 방문만 서울). localStorage 접근은 실패할 수 있어 try/catch.
const MAP_CENTER_KEY = 'mh_last_center';
function getSavedMapCenter() {
  try {
    const s = JSON.parse(localStorage.getItem(MAP_CENTER_KEY) || 'null');
    if (s && typeof s.lat === 'number' && typeof s.lng === 'number'
        && s.lat >= 33 && s.lat <= 39 && s.lng >= 124 && s.lng <= 132) return s;
  } catch (e) {}
  return null;
}
function saveMapCenter(lat, lng) {
  try { localStorage.setItem(MAP_CENTER_KEY, JSON.stringify({ lat, lng })); } catch (e) {}
}

function initAutumnLeaves() {
  // 가을 낙엽 시즌 이벤트: 2026-09-27 23:59(KST=UTC+9, 즉 14:59 UTC)까지만 노출.
  // 이후엔 스크립트가 남아 있어도 자동으로 실행을 멈춘다(재배포 불필요). 완전 제거는 별도 요청 시.
  if (Date.now() > Date.UTC(2026, 8, 27, 14, 59, 59, 999)) return;
  const mapEl = document.getElementById('map');
  if (!mapEl || mapEl.querySelector('.autumn-leaves')) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const isMobile = isMobileView();
  // 안드로이드 앱은 저사양 기기 대비 '가볍게'(개수 축소 + CSS로 그림자/3D flutter 비활성, style.css .native-android)
  const isAndroidApp = document.documentElement.classList.contains('native-android');
  const leafCount = isAndroidApp ? 8 : (isMobile ? 12 : 20);
  if (!leafCount) return;

  const palettes = [
    ['#f7b733', '#d96b18', '#873515'],
    ['#e85d2a', '#a5361b', '#f4a13a'],
    ['#f2c94c', '#d08b1e', '#8a5a10'],
    ['#c85b2c', '#7d3219', '#e09b3d'],
    ['#e26f33', '#b74324', '#6e3218']
  ];
  function leafSvg(type, id, palette) {
    const [a, b, c] = palette;
    const defs = `<defs>
      <linearGradient id="leafGrad${id}" x1="18%" y1="6%" x2="76%" y2="92%">
        <stop offset="0" stop-color="${a}"/><stop offset="0.54" stop-color="${b}"/><stop offset="1" stop-color="${c}"/>
      </linearGradient>
      <radialGradient id="leafSpot${id}" cx="35%" cy="30%" r="65%">
        <stop offset="0" stop-color="#fff3b0" stop-opacity=".34"/><stop offset=".52" stop-color="#fff3b0" stop-opacity=".08"/><stop offset="1" stop-color="#5a260d" stop-opacity=".18"/>
      </radialGradient>
    </defs>`;
    if (type === 1) {
      return `<svg viewBox="0 0 48 54" aria-hidden="true">${defs}
        <path d="M24 3.5l4.2 12.1 9.9-8.3-1.2 12.6 9.4-1.8-7.4 8.6 7.8 5.2-11.2 2.7 2.4 10.7-9.8-5.6-4.1 11.6-3.8-11.8-10 5.3 2.6-10.4-11.1-3.1 7.8-5-7.3-8.8 9.5 2-1.4-12.4 10 8.1L24 3.5z" fill="url(#leafGrad${id})"/>
        <path d="M24 3.5l4.2 12.1 9.9-8.3-1.2 12.6 9.4-1.8-7.4 8.6 7.8 5.2-11.2 2.7 2.4 10.7-13.3-7.5L24 3.5z" fill="url(#leafSpot${id})"/>
        <path d="M24 11v34M24 25l-11-11M24 26.6l12.6-13M24 32.2L10.5 39M24 32.2l13.8 6.7M23.8 44.2l-3 7.1" fill="none" stroke="#673313" stroke-opacity=".48" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>`;
    }
    if (type === 2) {
      return `<svg viewBox="0 0 48 54" aria-hidden="true">${defs}
        <path d="M24 49c-2.1-10.2-8.7-13.8-15.4-18.9C3.4 26.1 1.8 20.3 5 15.6c4-5.9 12.9-4.5 19 5.1 6.1-9.6 15-11 19-5.1 3.2 4.7 1.6 10.5-3.6 14.5C32.7 35.2 26.1 38.8 24 49z" fill="url(#leafGrad${id})"/>
        <path d="M24 49c2.1-10.2 8.7-13.8 15.4-18.9 5.2-4 6.8-9.8 3.6-14.5-4-5.9-12.9-4.5-19 5.1V49z" fill="url(#leafSpot${id})"/>
        <path d="M24 21.8v27M24 28.2L8.5 17.5M24 28.2l15.5-10.7M24 34.7l-13.6-2M24 34.7l13.6-2M24 39.8l-7.9 3.2M24 39.8l7.9 3.2" fill="none" stroke="#704116" stroke-opacity=".42" stroke-width="1.35" stroke-linecap="round"/>
      </svg>`;
    }
    return `<svg viewBox="0 0 46 56" aria-hidden="true">${defs}
      <path d="M23 3.6c5.8 4 8.7 8.8 7.7 13.4 5.7-.7 10.2 2.6 9.7 7.8-.3 3.3-3.2 5.8-7.3 6 3.3 4.4 2.1 9.7-2.8 11.8-2.7 1.2-5.2.7-7.3-1.2-2.1 1.9-4.6 2.4-7.3 1.2-4.9-2.1-6.1-7.4-2.8-11.8-4.1-.2-7-2.7-7.3-6-.5-5.2 4-8.5 9.7-7.8-1-4.6 1.9-9.4 7.7-13.4z" fill="url(#leafGrad${id})"/>
      <path d="M23 3.6c5.8 4 8.7 8.8 7.7 13.4 5.7-.7 10.2 2.6 9.7 7.8-.3 3.3-3.2 5.8-7.3 6 3.3 4.4 2.1 9.7-2.8 11.8-2.7 1.2-5.2.7-7.3-1.2V3.6z" fill="url(#leafSpot${id})"/>
      <path d="M23 11v38M23 23l-9.2-6.7M23 23.7l9.2-6.7M23 31.6l-12.8.8M23 31.6l12.8.8M23 38.8l-7.3 6M23 38.8l7.3 6" fill="none" stroke="#5f3216" stroke-opacity=".48" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
  }
  const layer = document.createElement('div');
  layer.className = 'autumn-leaves';
  layer.setAttribute('aria-hidden', 'true');

  for (let i = 0; i < leafCount; i += 1) {
    const leaf = document.createElement('span');
    const palette = palettes[i % palettes.length];
    const size = 22 + Math.round(Math.random() * (isMobile ? 12 : 18));
    const duration = 10 + Math.random() * 10;
    const delay = -Math.random() * duration;
    const drift = Math.round((Math.random() - 0.5) * (isMobile ? 170 : 280));
    const sway = 18 + Math.round(Math.random() * (isMobile ? 34 : 56));
    leaf.className = 'autumn-leaf';
    leaf.style.setProperty('--leaf-left', `${Math.round(Math.random() * 100)}%`);
    leaf.style.setProperty('--leaf-size', `${size}px`);
    leaf.style.setProperty('--leaf-duration', `${duration.toFixed(2)}s`);
    leaf.style.setProperty('--leaf-delay', `${delay.toFixed(2)}s`);
    leaf.style.setProperty('--leaf-sway-duration', `${(2.5 + Math.random() * 2.2).toFixed(2)}s`);
    leaf.style.setProperty('--leaf-flutter-duration', `${(1.7 + Math.random() * 1.5).toFixed(2)}s`);
    leaf.style.setProperty('--leaf-drift', `${drift}px`);
    leaf.style.setProperty('--leaf-sway', `${sway}px`);
    leaf.style.setProperty('--leaf-opacity', `${(0.5 + Math.random() * 0.34).toFixed(2)}`);
    leaf.style.setProperty('--leaf-scale', `${(0.82 + Math.random() * 0.32).toFixed(2)}`);
    leaf.style.setProperty('--leaf-rotate-start', `${Math.round(Math.random() * 120 - 60)}deg`);
    leaf.style.setProperty('--leaf-rotate-end', `${Math.round(220 + Math.random() * 360)}deg`);
    leaf.innerHTML = `<span class="autumn-leaf-sprite">${leafSvg(i % 3, i, palette)}</span>`;
    layer.appendChild(leaf);
  }

  mapEl.appendChild(layer);
}

function initMap() {
  const saved = getSavedMapCenter(); // 재방문이면 마지막 내 위치, 첫 방문이면 null(→서울)
  map = new naver.maps.Map('map', {
    center: new naver.maps.LatLng(saved ? saved.lat : 37.5563, saved ? saved.lng : 126.9980),
    // 첫 방문 기본 줌: 광역(11)은 뷰포트가 너무 넓어 캠페인 타일이 ~100개 떠 초기 버퍼링이 심함 →
    //  구(區) 단위(13)로 타일 ~8개로 급감(2026-11-05, 초기 로딩 경량화). 재방문은 마지막 위치 zoom 15.
    zoom: saved ? 15 : 13,
    mapTypeControl: false,
    scaleControl: false,
    logoControl: true,
    logoControlOptions: { position: naver.maps.Position.BOTTOM_LEFT },
    mapDataControl: false,
    scrollWheel: false
  });
  initAutumnLeaves();

  // 마우스휠 줌 속도 조절: SDK 기본값(1 notch = 1 zoom)이 너무 빠르므로
  // ~2 notch당 1 zoom으로 조절 (naver.com 지도와 유사한 감도)
  let _wheelAccum = 0;
  document.getElementById('map').addEventListener('wheel', function(e) {
    if (document.getElementById('modalOverlay').classList.contains('open') ||
        document.getElementById('aboutOverlay').classList.contains('open') ||
        document.getElementById('reportOverlay').classList.contains('open')) {
      return;
    }
    e.preventDefault();
    let delta = e.deltaY;
    if (e.deltaMode === 1) delta *= 30;
    else if (e.deltaMode === 2) delta *= 300;
    _wheelAccum += delta;
    const step = 200;
    while (Math.abs(_wheelAccum) >= step) {
      map.setZoom(map.getZoom() + (_wheelAccum > 0 ? -1 : 1), true);
      _wheelAccum -= Math.sign(_wheelAccum) * step;
    }
  }, { passive: false });

  // PC: 사이드패널(제보/신고/소개/내정보)이 열려 지도가 어두워진 상태에서
  // 지도 영역을 클릭하면 패널을 닫고 자연스럽게 협찬찾기(지도)로 복귀
  document.getElementById('map').addEventListener('click', function(e) {
    if (isMobileView()) return;
    // PC 카드(매장 상세) 내부 클릭(신고하기 등)은 '지도 클릭'으로 보지 않음 — 방금 연 패널이 바로 닫히던 버그 방지
    if (e.target.closest('#pcCard')) return;
    const b = document.body.classList;
    if (b.contains('pc-report-mode') || b.contains('pc-reportissue-mode') ||
        b.contains('pc-about-mode') || b.contains('pc-myinfo-mode')) {
      switchPcTab('campaigns');
    }
  });

  // 모바일: 네이버 로고를 바텀시트 위로 올림
  if (isMobileView()) {
    const liftNaverLogo = () => {
      const mapDiv = document.getElementById('map');
      const logoA = [...mapDiv.querySelectorAll('a')].find(a => {
        const r = a.getBoundingClientRect();
        return r.x < 80 && r.y > 100 && r.width > 0;
      });
      const logoContainer = logoA?.parentElement?.parentElement;
      if (logoContainer && logoContainer.style.bottom === '0px') {
        // 앱은 콜랩스 바텀시트가 세이프에어리어만큼 더 높으므로 로고도 그만큼 더 올려야 가려지지 않음(웹은 env=0)
        logoContainer.style.bottom = 'calc(86px + env(safe-area-inset-bottom))';
      } else if (!logoContainer) {
        setTimeout(liftNaverLogo, 300);
      }
    };
    setTimeout(liftNaverLogo, 500);
  }

  naver.maps.Event.addListener(map, 'click', () => {
    closePcCard();
    if (openInfoWindow) { openInfoWindow.close(); openInfoWindow = null; }
    // 모바일: 지도 터치 시 사이드바 닫기
    if (isMobileView()) {
      const sidebar = document.getElementById('sidebar');
      sidebar.classList.remove('expanded');
      sidebar.classList.remove('expanded-full');
      const list = document.getElementById('campaignList');
      if (list) list.scrollTop = 0;
      const arrow = document.getElementById('sidebarArrow');
      if (arrow) arrow.textContent = '︿';
    }
  });

  // 지도를 드래그(이동)하면 열려 있는 팝업/시트 닫기
  naver.maps.Event.addListener(map, 'dragstart', () => {
    closePcCard();
    if (openInfoWindow) { openInfoWindow.close(); openInfoWindow = null; }
    const sheet = document.getElementById('mobileSheet');
    if (isMobileView() && sheet && sheet.classList.contains('show')) {
      closeMobileSheet(false);   // 지도 탐색 중 → 리스트 자동 재펼침 안 함(peek로)
    }
  });

  naver.maps.Event.addListener(map, 'zoom_changed', () => {
    if (!isMobileView() && !_suppressPcZoomClose) closePcCard();
  });

  // idle(지도 멈춤) 처리 — PC는 '고정 + 새로고침' 모델: 지도를 움직여도 리스트는 그대로 두고,
  // 현재 뷰와 달라지면 새로고침 버튼만 강조(stale). 모바일은 기존대로 뷰 따라 자동 갱신.
  //  · 저줌(캠페인 미로드): 리스트가 의미 없어 항상 '확대 안내'로 자동 동기화
  //  · 저줌→고줌 첫 진입: 1회 자동 렌더(안 그러면 줌인해도 빈 리스트)
  //  · 그 외 고줌 이동: 리스트 고정, (사용자 조작이고 카드팬이 아니면) stale 표시만
  let _sbDebounce;
  naver.maps.Event.addListener(map, 'idle', () => {
    clearTimeout(_sbDebounce);
    _sbDebounce = setTimeout(maybeRenderSidebarForView, 120);
  });
  // 사용자가 직접 지도를 드래그하면(탐색 의도) 카드팬 제외를 풀어, 다음 idle에서 stale 표시가 뜨게 한다.
  // (프로그램 panTo/setZoom은 dragstart를 안 쏘므로, 카드 오픈용 자동이동엔 영향 없음)
  naver.maps.Event.addListener(map, 'dragstart', () => { _sbSkipStale = false; });

  // 지도 밖 영역 클릭 시 PC 카드 닫기
  document.addEventListener('click', (e) => {
    if (!openPcCardPlaceId) return;
    if (e.target.closest('.map-pin')) return;
    if (e.target.closest('#pcCard')) return;
    if (e.target.closest('.rc-sheet-overlay, .rc-sheet-panel, .rc-gate-panel')) return;   // 추천/게이트 팝업(PC) 클릭은 카드 닫기 아님(시트 자체 onclick이 처리)
    if (e.target.closest('#map') && !e.target.closest('.mobile-search-bar') && !e.target.closest('.btn-my-location')) return;
    closePcCard();
  });

  renderAll();
  initSidebarScrollExpand();
  initSidebarSwipeToDismiss();
  initSheetSwipeToDismiss();
  // 사용자가 검색창 포커스/검색/지도 드래그를 시작하면 늦게 오는 초기 위치이동을 취소(검색 중 지도 튐 방지)
  ['regionSearchMobileOverlay', 'regionSearchPC', 'regionSearch'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('focus', () => { _suppressInitialLocation = true; });
  });
  try { naver.maps.Event.addListener(map, 'dragstart', () => { _suppressInitialLocation = true; }); } catch (e) {}
  // 첫 화면을 현재 위치 기준으로(전국 데이터 확보로 재활성화). 거부/실패/해외면 서울 기본 유지.
  // 첫 방문(저장 위치 없음)엔 GPS가 곧 내 위치로 옮기므로, 그 전까진 캠페인 뷰 로딩을 보류해 중간 서울뷰
  //  타일 로드를 아낀다(초기 버퍼링 완화). GPS 지연/거부 대비 1.8s 폴백: 아직 보류 중이면 풀고 현재뷰 로드.
  if (!saved) {
    _awaitingInitialLocation = true;
    setTimeout(() => { if (_awaitingInitialLocation) { _awaitingInitialLocation = false; loadCampaignsForView(); } }, 1800);
  }
  tryInitialLocation();
  showBannerPopup();
}

// 내 위치 표시 마커 (사용자 SVG + 큰 원 pulse 애니메이션)
let myLocationMarker = null;
function showMyLocationMarker(lat, lng) {
  const pos = new naver.maps.LatLng(lat, lng);
  if (myLocationMarker) { myLocationMarker.setPosition(pos); return; }
  myLocationMarker = new naver.maps.Marker({
    position: pos,
    map,
    zIndex: 1000,
    clickable: false,
    icon: {
      content: '<div class="my-loc-marker"><span class="my-loc-ripple"></span><img src="image/ic_my_local_24.svg" width="24" height="24" alt="내 위치" draggable="false"></div>',
      anchor: new naver.maps.Point(12, 12)
    }
  });
}

// 검색 결과 위치 핀 (image/ic_pin_28.svg) — 검색할 때마다 위치 갱신, 다른 검색/선택 시 제거
// store 인자가 있으면(매장명 검색) 핀 위에 '후기 등록' 말풍선 노출 → 없는 매장도 후기 등록(3번째 진입점)
let searchPinMarker = null;
let _searchPinStore = null;
function showSearchPin(lat, lng, store) {
  // 매 검색마다 재생성 → 바운스 드롭 인터랙션이 다시 재생됨
  clearSearchPin();
  _searchPinStore = store ? { name: store.name, address: store.address || '', lat: lat, lng: lng, category: store.category || '' } : null;
  // 말풍선엔 매장명만. 후기 등록: 모바일=하단 플로팅 버튼(기존 유지), PC=핀 아래 버튼.
  const bubble = store
    ? `<div class="search-pin-bubble"><span class="spb-name">${rvEsc(store.name)}</span></div>`
    : '';
  const pcReview = (store && !isMobileView())
    ? `<button class="search-pin-review-pc" onclick="searchPinReview()"><svg width="16" height="16" viewBox="16 12 24 24" fill="none"><path d="M20.5089 32.5206L20.502 32.5137C19.3677 32.4459 18.463 31.5412 18.3952 30.4069L18.389 30.4006L18.3883 30.2839L18.3835 29.5527C18.3835 29.5482 18.3835 29.5433 18.3835 29.5389L18.3517 24.0754L26.8335 32.5572L20.5089 32.5206ZM37.0742 18.0739C38.2457 19.2455 38.2456 21.145 37.0742 22.3166L27.8818 31.509L19.3965 23.0237L28.5889 13.8313C29.7605 12.6598 31.66 12.6598 32.8315 13.8313L37.0742 18.0739Z" fill="#376BCB"/></svg><span>후기 등록</span></button>`
    : '';
  // 하단 FAB는 모바일에서만(PC는 핀 아래 버튼으로 대체)
  toggleSearchPinFab(!!store && isMobileView());
  searchPinMarker = new naver.maps.Marker({
    position: new naver.maps.LatLng(lat, lng),
    map,
    zIndex: 900,
    clickable: false,
    icon: {
      content: `<div class="search-pin">${bubble}<span class="search-pin-ring"></span><img src="image/ic_pin_28.svg" width="28" height="28" alt="검색 위치" draggable="false">${pcReview}</div>`,
      anchor: new naver.maps.Point(14, 25)
    }
  });
}
function searchPinReview() {
  if (!_searchPinStore) return;
  if (!currentUser) { openLoginSheet(); return; }
  openReviewRegisterForPlace(_searchPinStore);
}
function clearSearchPin() {
  if (searchPinMarker) { searchPinMarker.setMap(null); searchPinMarker = null; }
  _searchPinStore = null;
  toggleSearchPinFab(false);
}
// 하단 '후기 등록' 플로팅 버튼 — 미등록 매장 검색 시 아래서 위로 슬라이드업, 핀 해제 시 숨김.
function toggleSearchPinFab(on) {
  const fab = document.getElementById('searchPinReviewFab');
  if (!fab) return;
  if (on) {
    fab.hidden = false;
    fab.classList.remove('show'); void fab.offsetWidth;  // 애니메이션 재시작
    fab.classList.add('show');
  } else {
    fab.hidden = true;
    fab.classList.remove('show');
  }
}
// 지도 검색창(모바일/PC/히든 프록시) 검색어 비우기
let _suppressSearchResetOnInput = false;  // 프로그램적 검색어 비우기(핀 선택 등) 땐 input 리스너의 지도 리셋 억제
function clearSearchInput() {
  _suppressSearchResetOnInput = true;
  ['regionSearch', 'regionSearchPC', 'regionSearchMobile', 'regionSearchMobileTop', 'regionSearchMobileOverlay'].forEach(id => {
    const el = document.getElementById(id);
    if (el && el.value !== '') { el.value = ''; el.dispatchEvent(new Event('input')); }  // input 이벤트로 .btn-input-clear(X) 숨김 동기화(핀 선택 등 프로그램적 리셋 대응)
  });
  _suppressSearchResetOnInput = false;
}
// 검색창을 '사용자가' 비우면(네이티브 X·백스페이스) 검색필터 해제 + 전체 재렌더('제자리로'). 프로그램적 클리어는 억제됨.
function initMapSearchReset() {
  ['regionSearch', 'regionSearchPC', 'regionSearchMobile', 'regionSearchMobileTop', 'regionSearchMobileOverlay'].forEach(id => {
    const el = document.getElementById(id);
    if (!el || el._mapResetBound) return;
    el._mapResetBound = true;
    el.addEventListener('input', () => {
      if (_suppressSearchResetOnInput) return;
      if (el.value.trim() !== '') return;
      // 검색창을 비우면: 검색필터 + 검색핀 + 선택마커 해제 후 '현재 위치 그대로' 재렌더(지도 이동 안 함, 원우씨 요청 2026-11-22).
      //  매장명 정확일치는 필터 없이 선택마커만 남으므로 필터 유무와 무관하게 정리.
      const had = _nameFilter || _regionFilter || _searchCatFilter || searchPinMarker || selectedMarkerId != null;
      if (!had) return;
      _nameFilter = ''; _regionFilter = ''; _searchCatFilter = '';
      clearSearchPin();
      clearSelectedMarker();  // 상세 카드가 열려있으면 renderAll이 다시 선택(1330~)하므로 '닫힌 채 남은 선택'만 해제됨
      _sbSkipStale = false;   // 검색 후 사이드바 프리즈 해제 → 현재 뷰(및 이후 지도 이동)를 다시 추적
      renderAll();
    });
  });
}
// 검색 상태 초기화: 검색 핀+후기등록 FAB 제거 + 검색창 검색어 리셋 (핀 선택·바텀시트·칩스·GNB 등에서 호출)
function resetMapSearch() {
  _nameFilter = ''; _regionFilter = ''; _searchCatFilter = '';  // 검색필터 해제(카테고리칩 선택·검색 리셋 시)
  clearSearchPin();
  clearSearchInput();
}

// 최초 진입 시 내 위치로 지도 중심 이동 (권한 거부/실패 시 기본 위치 유지)
// 첫 화면을 현재 위치 기준으로. 앱/웹 통합(getGeoPosition), 국내 밖이면 서울 기본 유지.
// 거부/실패해도 조용히 서울 유지. 전국 데이터가 쌓여 서울 고정이던 이유는 해소됨.
// 사용자가 이미 검색/지도조작을 시작했으면(_suppressInitialLocation) 늦게 온 위치로 재중심하지 않음(검색 중 튐 방지).
let _suppressInitialLocation = false;
// 첫 방문 콜드스타트: GPS가 곧 내 위치로 옮기므로, 확정 전까진 캠페인 뷰 로딩을 보류(중간 서울뷰 타일 낭비 방지).
//  tryInitialLocation 성공/실패/타임아웃에서 해제. 재방문(저장 위치)·프리페치엔 영향 없음.
let _awaitingInitialLocation = false;
function tryInitialLocation() {
  getGeoPosition().then(({ lat, lng }) => {
    if (_suppressInitialLocation) { _awaitingInitialLocation = false; loadCampaignsForView(); return; } // 사용자가 그새 조작 → 현재뷰 로드
    const inKorea = lat >= 33 && lat <= 39 && lng >= 124 && lng <= 132;
    if (!inKorea) { _awaitingInitialLocation = false; loadCampaignsForView(); return; } // 해외 → 서울 기본뷰 로드
    _awaitingInitialLocation = false; // 내 위치로 이동 → 이동 후 idle에서 그 위치 타일을 로드(중간 서울뷰 스킵)
    saveMapCenter(lat, lng); // 다음 방문 때 이 좌표로 바로 시작(서울 플래시 제거)
    map.setCenter(new naver.maps.LatLng(lat, lng));
    map.setZoom(15);
    showMyLocationMarker(lat, lng);
    renderMarkers();
    renderSidebar();
  }).catch(() => { _awaitingInitialLocation = false; loadCampaignsForView(); }); // GPS 실패 → 현재뷰 로드
}

// ===== 공지/이벤트 배너 팝업 (여러 개면 캐러셀) =====
// 활성 배너 전체를 순서(sort_order asc, API 정렬)대로 반환
function getActiveBanners() {
  const today = getKSTTodayUTC();
  return banners.filter(b => !b.hidden && deadlineToUTC(b.startDate) <= today && today <= deadlineToUTC(b.endDate));
}

let _bannerSlides = [];   // 현재 표시 중인 활성 배너 목록
let _bannerIdx = 0;       // 현재 슬라이드 인덱스
let _bannerShown = false; // 이번 로드에서 이미 노출했는지(중복 호출 가드 — 조기 노출 후 재호출 방지)
let _bannerAuto = null;   // 자동 스와이프 타이머(5초)

// 5초마다 다음 슬라이드로 자동 이동, 마지막이면 처음(1번)으로 순환. 배너 2개 이상일 때만.
// 수동 조작(점 클릭/스와이프) 시 재호출해 5초 카운트다운을 리셋한다.
function startBannerAuto() {
  clearInterval(_bannerAuto); _bannerAuto = null;
  const n = _bannerSlides.length;
  if (n < 2) return;
  _bannerAuto = setInterval(() => { setBannerSlide((_bannerIdx + 1) % n); }, 5000);
}

// force=true: 메뉴 '이벤트·공지'에서 수동 호출 — 중복/'오늘 그만 보기' 가드를 무시하고 재노출
// 내부 링크 '커뮤니티 후기 피드'로 이동 — 이벤트 팝업 배너 클릭 / 이벤트 푸시 탭 공용(link_url·url = 'app:community-reviews').
function gotoCommunityReviews() {
  // PC와 모바일은 커뮤니티 진입 경로가 다름: PC=좌측 레일(switchPcTab), 모바일=하단 GNB(switchTab).
  //  예전엔 모바일 switchTab만 불러 PC 팝업 '후기 보러가기'가 무반응이었음(2026-11-07 수정).
  try {
    if (!isMobileView() && typeof switchPcTab === 'function') switchPcTab('community');
    else if (typeof switchTab === 'function') switchTab('community', { silent: true });  // 프로그램 전환이라 GNB 집계 제외
  } catch (e) {}
  try { if (typeof setCommunitySeg === 'function') setCommunitySeg('feed'); } catch (e) {}              // 후기 피드 세그먼트
}
// 내부 링크 '커뮤니티 수다방'으로 이동 (link_url = 'app:community-seoichu').
function gotoCommunitySeoichu() {
  try {
    if (!isMobileView() && typeof switchPcTab === 'function') switchPcTab('community');
    else if (typeof switchTab === 'function') switchTab('community', { silent: true });  // 프로그램 전환이라 GNB 집계 제외
  } catch (e) {}
  try { if (typeof setCommunitySeg === 'function') setCommunitySeg('seoichu'); } catch (e) {}          // 수다방 세그먼트
}
function showBannerPopup(force) {
  if (!force && _bannerShown) return; // 이미 띄웠으면(조기 노출 등) 중복 렌더/슬라이드 리셋 방지
  const active = getActiveBanners();
  if (!active.length) { if (force && typeof showToast === 'function') showToast('등록된 공지·이벤트가 없어요.'); return; }
  if (!force) {
    const dismissedDate = localStorage.getItem('bannerDismissedDate');
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());
    if (dismissedDate === todayStr) return;
  }

  _bannerShown = true;
  _bannerSlides = active;
  _bannerIdx = 0;

  const overlay = document.getElementById('bannerPopupOverlay');
  const track = document.getElementById('bannerTrack');
  const dots = document.getElementById('bannerDots');
  // 슬라이드(이미지) 렌더
  track.innerHTML = active.map(b => `<img class="banner-slide" src="${b.imageUrl}" alt="공지/이벤트" draggable="false">`).join('');
  Array.from(track.querySelectorAll('.banner-slide')).forEach((img, i) => {
    const b = active[i];
    const clickable = !!(b.noticeId || b.linkUrl);
    img.style.cursor = clickable ? 'pointer' : 'default';
    // 연결된 공지(noticeId) 있으면 팝업 닫고 이벤트·공지 상세로, 없으면 기존처럼 외부 링크
    img.onclick = () => {
      if (_bannerDragged) return;
      try { fetch('/api/banners?track=click&id=' + b.id, { method: 'POST', keepalive: true }).catch(function () {}); } catch (e) {} // 팝업 클릭 집계(운영자 IP 서버제외)
      if (b.noticeId) { closeBannerPopup(); openNoticeDetail(b.noticeId); }
      else if (b.linkUrl === 'app:community-reviews') { closeBannerPopup(); gotoCommunityReviews(); }  // 내부 링크: 커뮤니티 후기 피드
      else if (b.linkUrl === 'app:reviewking') { closeBannerPopup(); gotoCommunityReviews(); setTimeout(openReviewKing, 60); }  // 내부 링크: 커뮤니티 후기로 전환 후 후기왕 오버레이(닫으면 back=후기 피드)
      else if (b.linkUrl === 'app:community-seoichu') { closeBannerPopup(); gotoCommunitySeoichu(); }  // 내부 링크: 커뮤니티 수다방
      else if (b.linkUrl) openExternal(b.linkUrl);
    };
  });
  // 점 인디케이터 (배너 2개 이상일 때만)
  if (active.length > 1) {
    dots.innerHTML = active.map((_, i) => `<button class="banner-dot" data-i="${i}" aria-label="배너 ${i + 1}"></button>`).join('');
    dots.style.display = 'flex';
    Array.from(dots.querySelectorAll('.banner-dot')).forEach(d => {
      d.onclick = () => goBannerSlide(parseInt(d.dataset.i, 10));
    });
  } else {
    dots.innerHTML = '';
    dots.style.display = 'none';
  }
  setBannerSlide(0);
  attachBannerSwipe();
  startBannerAuto(); // 5초 자동 스와이프 시작
  overlay.classList.add('show');
}

function setBannerSlide(i) {
  const track = document.getElementById('bannerTrack');
  const dots = document.getElementById('bannerDots');
  const n = _bannerSlides.length;
  _bannerIdx = Math.max(0, Math.min(n - 1, i));
  track.style.transform = `translateX(${-_bannerIdx * 100}%)`;
  if (dots) Array.from(dots.querySelectorAll('.banner-dot')).forEach((d, di) => d.classList.toggle('active', di === _bannerIdx));
}
function goBannerSlide(i) { setBannerSlide(i); startBannerAuto(); } // 수동 이동 후 5초 타이머 리셋

// 스와이프(터치·드래그)로 슬라이드 이동
let _bannerDragged = false;
function attachBannerSwipe() {
  const carousel = document.getElementById('bannerCarousel');
  if (carousel._swipeBound) return;
  carousel._swipeBound = true;
  let startX = 0, dragging = false;
  const onDown = (x) => { startX = x; dragging = true; _bannerDragged = false; };
  const onMove = (x) => { if (dragging && Math.abs(x - startX) > 8) _bannerDragged = true; };
  const onUp = (x) => {
    if (!dragging) return; dragging = false;
    const dx = x - startX;
    if (Math.abs(dx) > 40) { setBannerSlide(_bannerIdx + (dx < 0 ? 1 : -1)); startBannerAuto(); } // 스와이프 후 타이머 리셋
    setTimeout(() => { _bannerDragged = false; }, 0);
  };
  carousel.addEventListener('touchstart', e => onDown(e.touches[0].clientX), { passive: true });
  carousel.addEventListener('touchmove', e => onMove(e.touches[0].clientX), { passive: true });
  carousel.addEventListener('touchend', e => onUp((e.changedTouches[0] || {}).clientX || startX));
  carousel.addEventListener('mousedown', e => onDown(e.clientX));
  carousel.addEventListener('mousemove', e => onMove(e.clientX));
  window.addEventListener('mouseup', e => { if (dragging) onUp(e.clientX); });
}

function closeBannerPopup() {
  clearInterval(_bannerAuto); _bannerAuto = null; // 자동 스와이프 정지
  document.getElementById('bannerPopupOverlay').classList.remove('show');
  // 이벤트 팝업을 닫은 직후 = 알림 소프트 프롬프트 띄우기 좋은 순간(iOS 토큰 확보). 배너 탭→공지로 간 경우엔
  //  오버레이가 떠 있어 maybePromptPush가 알아서 스킵하고 다음 기회로 미룬다.
  setTimeout(function () { try { maybePromptPush(); } catch (e) {} }, 800);
}

function dismissBannerToday() {
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());
  localStorage.setItem('bannerDismissedDate', todayStr);
  closeBannerPopup();
}

// 좌표가 거의 같은 장소(한 건물에 여러 매장 입점 등)는 마커가 완전히 겹치므로
// 같은 그룹끼리 작은 원형으로 살짝 흩어서(jitter) 항상 클릭 가능하게 한다
function getJitteredPositions(activePlaces) {
  const OVERLAP_THRESHOLD_M = 8;
  const SPREAD_RADIUS_M = 15;
  const result = {};
  const used = new Set();

  activePlaces.forEach(place => {
    if (used.has(place.id)) return;
    const group = activePlaces.filter(p => {
      const dLat = (p.lat - place.lat) * 111000;
      const dLng = (p.lng - place.lng) * 88000;
      return Math.sqrt(dLat * dLat + dLng * dLng) < OVERLAP_THRESHOLD_M;
    });
    group.forEach(p => used.add(p.id));

    if (group.length === 1) {
      result[place.id] = { lat: place.lat, lng: place.lng };
      return;
    }

    const centerLat = group.reduce((s, p) => s + p.lat, 0) / group.length;
    const centerLng = group.reduce((s, p) => s + p.lng, 0) / group.length;
    group.forEach((p, i) => {
      const angle = (2 * Math.PI * i) / group.length;
      result[p.id] = {
        lat: centerLat + (SPREAD_RADIUS_M / 111000) * Math.cos(angle),
        lng: centerLng + (SPREAD_RADIUS_M / 88000) * Math.sin(angle)
      };
    });
  });

  return result;
}

// ===== 마커 렌더 =====
// 현재 지도 뷰포트 + 여유 마진 범위. 뷰포트 렌더링용. 초기화 전이면 null(→전체 렌더 폴백).
function viewBoundsWithMargin(margin) {
  if (!map || !map.getBounds) return null;
  const b = map.getBounds();
  if (!b || !b.getSW || !b.getNE) return null;
  const sw = b.getSW(), ne = b.getNE();
  const lm = (ne.lat() - sw.lat()) * margin, gm = (ne.lng() - sw.lng()) * margin;
  return { minLat: sw.lat() - lm, maxLat: ne.lat() + lm, minLng: sw.lng() - gm, maxLng: ne.lng() + gm };
}

// ===== 뷰포트(bbox) 캠페인 로딩 — 화면에 보이는 매장의 활성 캠페인만 받아 `campaigns`에 누적 =====
const CAMPAIGN_MIN_ZOOM = 11; // 이 미만(전국·광역 뷰)에선 캠페인 로드 안 함(bbox가 너무 커짐) → 클러스터만.
                              // 11=도시 단위(첫 방문 기본줌과 일치 → 랜딩에서 그 지역 협찬 로드). 그 이하 줌아웃은 클러스터만.
const CAMPAIGN_TILE = 0.05;   // 로드 추적/캐시 정렬용 격자(도). 뷰를 이 격자에 스냅해 CDN 캐시 적중률↑.
function _campaignTilesFor(vb) {
  const keys = [];
  for (let la = Math.floor(vb.minLat / CAMPAIGN_TILE); la <= Math.floor(vb.maxLat / CAMPAIGN_TILE); la++)
    for (let lo = Math.floor(vb.minLng / CAMPAIGN_TILE); lo <= Math.floor(vb.maxLng / CAMPAIGN_TILE); lo++)
      keys.push(la + ':' + lo);
  return keys;
}
// 뷰(vb)의 캠페인 타일을 받아 campaigns에 병합. map이 있으면 재렌더, 없으면(초기 프리페치) 데이터만 시딩.
async function _fetchCampaignTiles(vb) {
  if (!vb) return;
  const keys = _campaignTilesFor(vb);
  if (keys.every(k => _loadedTiles.has(k))) return; // 이미 다 받은 영역 → 요청 안 함(팬해도 재요청 X)
  const s = Math.floor(vb.minLat / CAMPAIGN_TILE) * CAMPAIGN_TILE, n = (Math.floor(vb.maxLat / CAMPAIGN_TILE) + 1) * CAMPAIGN_TILE;
  const w = Math.floor(vb.minLng / CAMPAIGN_TILE) * CAMPAIGN_TILE, e = (Math.floor(vb.maxLng / CAMPAIGN_TILE) + 1) * CAMPAIGN_TILE;
  const bboxKey = `${w.toFixed(4)},${s.toFixed(4)},${e.toFixed(4)},${n.toFixed(4)}`;
  if (_campInFlight.has(bboxKey)) return; // 같은 bbox 요청 진행 중(초기 호출+첫 idle 중복 방지)
  _campInFlight.add(bboxKey);
  try {
    const res = await fetch(`/api/campaigns?active=1&bbox=${bboxKey}`);
    if (!res.ok) return;
    const arr = await res.json();
    if (!Array.isArray(arr)) return;
    for (const c of arr) { if (!_loadedCampaignIds.has(c.id)) { _loadedCampaignIds.add(c.id); campaigns.push(c); } }
    keys.forEach(k => _loadedTiles.add(k)); // 빈 영역도 로드 표시(재요청 방지)
    // 로드 완료 → 재렌더(전체매장 클러스터 → 활성 핀 전환). map 없으면(프리페치) 시딩만 → 초기 렌더가 반영.
    // 지도 핀(renderMarkers)은 항상 갱신하되, 리스트는 '고정+새로고침' 규칙을 따른다(새 영역 타일 로드가 프리즈를 깨지 않게).
    invalidateActiveCache();
    if (map) { renderMarkers(); maybeRenderSidebarForView(); }
  } catch (e) {} finally { _campInFlight.delete(bboxKey); }
}
async function loadCampaignsForView() {
  if (_awaitingInitialLocation) return; // 초기 GPS 위치 확정 전 보류(중간 서울뷰 타일 로드 방지)
  if (!map || typeof map.getZoom !== 'function' || map.getZoom() < CAMPAIGN_MIN_ZOOM) return;
  await _fetchCampaignTiles(viewBoundsWithMargin(0.4));
}
// 지도 생성 전, 초기 중심/줌으로 첫 화면 캠페인을 places 로드와 병렬 프리페치(첫 핀 지연 제거).
// map.getBounds()를 못 쓰므로 화면 크기·줌으로 뷰를 계산(여백 넉넉히 = 실제 뷰의 상위집합이라 커버리지 안전).
function _initialViewBounds() {
  const saved = getSavedMapCenter();
  const lat = saved ? saved.lat : 37.5563, lng = saved ? saved.lng : 126.9980;
  const zoom = saved ? 15 : 13; // initMap 첫 방문 기본 줌과 일치(13) — 프리페치 타일 수 급감
  if (zoom < CAMPAIGN_MIN_ZOOM) return null;
  const degPerPx = 360 / (256 * Math.pow(2, zoom));
  const el = document.getElementById('map');
  const w = (el && el.clientWidth) || window.innerWidth || 390;
  const h = (el && el.clientHeight) || window.innerHeight || 700;
  const halfLng = (w / 2) * degPerPx * 1.4; // 1.4 = 렌더와 동일한 0.4 여백 포함
  const halfLat = (h / 2) * degPerPx * 1.4;
  return { minLat: lat - halfLat, maxLat: lat + halfLat, minLng: lng - halfLng, maxLng: lng + halfLng };
}

// 특정 매장의 활성 캠페인이 아직 안 받아졌으면 서버에서 받아 병합(상세 폴백). 화면 밖 매장을 focus로 열 때.
async function ensurePlaceCampaigns(placeId) {
  if (getActiveCampaigns(placeId).length) return;      // 이미 있음
  if (_loadedPlaceCampaigns.has(placeId)) return;       // 이미 시도(빈 결과 포함)
  _loadedPlaceCampaigns.add(placeId);
  try {
    const res = await fetch(`/api/campaigns?active=1&placeId=${placeId}`);
    if (!res.ok) return;
    const arr = await res.json();
    if (!Array.isArray(arr)) return;
    let added = 0;
    for (const c of arr) { if (!_loadedCampaignIds.has(c.id)) { _loadedCampaignIds.add(c.id); campaigns.push(c); added++; } }
    if (added > 0) invalidateActiveCache();
  } catch (e) {}
}

function renderMarkers() {
  if (markerCluster) { markerCluster.setMap(null); markerCluster = null; }
  markers.forEach(m => m.setMap(null));
  markers = [];
  markerMap = {};
  selectedMarkerId = null;

  // 내 장소 모드(PC): 지도에 매장(음식점 등 카테고리) 핀은 미노출 — 내 장소 핀/반경만 보이게
  if (document.body.classList.contains('pc-myplaces-mode')) return;

  // 매장 중심: 진행 중 캠페인 있는(컬러) 핀은 항상 노출.
  // 캠페인 없는(회색) 핀은 많이 확대(네이버 스케일 20m ≈ zoom 19)했을 때만 노출해 저줌 클러터 방지.
  const showGrayPins = map.getZoom() >= GRAY_PIN_MIN_ZOOM;
  _grayPinVisible = showGrayPins;
  // 뷰포트 렌더링: 화면(+마진)에 들어오는 매장만 마커 생성. 매장 1만+에서 전체 생성/클러스터링이 느려
  // 보이는 범위만 그린다(지도 이동/줌 멈추면 idle에서 재렌더). 실사용 줌(시/동)에서 1만→수백으로 급감.
  const vb = viewBoundsWithMargin(0.4);
  const inView = (lat, lng) => !vb || (lat >= vb.minLat && lat <= vb.maxLat && lng >= vb.minLng && lng <= vb.maxLng);
  // 뷰포트 로딩:
  //  - 고줌(zoom≥CAMPAIGN_MIN_ZOOM, 개별핀 구간): 처음부터 활성 핀만 표시(캠페인 로드되면 컬러 핀이 뜸).
  //    로딩 중엔 전체 매장(비활성 포함)을 보였다 숨기지 않는다 → dim으로 시작/종료핀 깜빡임 방지.
  //  - 저줌(전국·광역, 캠페인 미로드): 전체 매장을 클러스터로만 표시(빈 화면 방지, 개별 dim 핀 아님).
  // 지도 경량화 v2: places는 이미 '활성 OR 후기' 매장만(죽은 매장 제외 로드)이라, 뷰 안이면 모두 표시.
  //  - 활성 캠페인 매장 → 컬러핀 / 후기만 있는 매장 → 회색핀(dim 없이 정상 노출). 저줌은 클러스터.
  //  - 채널 필터 중(전체 아님)엔 그 채널 활성 매장만 표시(필터로 걸러진 건 숨김).
  const filtering = currentChannelFilter !== '전체';
  // 즐겨찾기 모드(PC·모바일): 뷰포트·채널·카테고리 필터와 무관하게 내 즐겨찾기 매장 핀만(개수 적어 부담 없음).
  const visiblePlaces = (_favMode)
    ? (currentUser ? places.filter(place => !place.hidden && isFavorited(place.id)) : [])
    : places.filter(place => !place.hidden && inView(place.lat, place.lng) &&
        matchesCategoryFilter(place) && matchesPlatformFilter(place) && matchesNameFilter(place) && matchesRegionFilter(place) && matchesSearchCatFilter(place) &&
        (!filtering || hasActiveCampaign(place.id)));

  // 지도 이동/줌이 멈출 때 뷰포트 기준 재렌더 (리스너 1회, 디바운스). 회색핀 임계 처리도 여기서 같이 됨.
  if (!renderMarkers._idleBound) {
    renderMarkers._idleBound = true;
    let _t;
    naver.maps.Event.addListener(map, 'idle', () => { clearTimeout(_t); _t = setTimeout(() => { renderMarkers(); loadCampaignsForView(); updateMyPlaceEdges(); }, 120); });
    loadCampaignsForView(); // 초기 뷰 캠페인 로드(첫 렌더 시 1회; 이후 idle에서 갱신)
  }

  // ===== 자체 격자(grid) 클러스터링 — supercluster류 방식 =====
  // 병목이던 네이버 MarkerClustering(점마다 DOM 마커를 만든 뒤 뭉침)을 대체. 화면 픽셀 기준 ~72px 셀로
  // 매장을 묶어 셀 단위로만 마커를 만든다: 셀에 2개↑ → 클러스터 1개(정확한 개수)·클릭 시 확대 / 1개 → 개별 핀.
  // 점마다 DOM을 만들지 않으므로 저줌에서 매장이 수천이어도 생성되는 마커 DOM은 '보이는 셀 수'(수백)로 상한.
  // → 줌아웃 시 수천 DOM을 destroy/재생성하던 폭증이 사라짐. 개수는 셀 내 합산이라 정확.
  const z = map.getZoom();
  // 이 줌을 초과하면 클러스터 없이 매장별 개별핀(셀 키를 매장ID로) → 검색 focus/상세오픈이 항상 개별핀을 잡음.
  // (구 네이버 MarkerClustering의 maxZoom:14 동작 복원. 저줌에서만 격자로 뭉쳐 성능 확보, 고줌은 개별핀.)
  const CLUSTER_MAX_ZOOM = 14;
  const cellDeg = 72 * 360 / (256 * Math.pow(2, z)); // 화면 ~72px를 도(°)로(경도 기준, 국내 위·경도 공용 근사)
  const cells = new Map();
  for (const place of visiblePlaces) {
    const key = (z > CLUSTER_MAX_ZOOM) ? ('p' + place.id) : (Math.floor(place.lng / cellDeg) + ':' + Math.floor(place.lat / cellDeg));
    let c = cells.get(key);
    if (!c) { c = { list: [], sumLat: 0, sumLng: 0 }; cells.set(key, c); }
    c.list.push(place); c.sumLat += place.lat; c.sumLng += place.lng;
  }

  // 단독(셀 1개) 매장만 지터 계산(겹침 분산은 개별 핀에서만 필요)
  const singletons = [];
  cells.forEach(c => { if (c.list.length === 1) singletons.push(c.list[0]); });
  const jitteredPositions = getJitteredPositions(singletons);

  cells.forEach(c => {
    if (c.list.length === 1) {
      const place = c.list[0];
      const icon = getPlacePin(place, false);
      const pos = jitteredPositions[place.id];
      place.displayLat = pos.lat;
      place.displayLng = pos.lng;
      const marker = new naver.maps.Marker({
        position: new naver.maps.LatLng(pos.lat, pos.lng),
        map,
        icon: { content: `<div class="map-pin">${icon}${recPinBadge(place)}</div>`, anchor: new naver.maps.Point(17, 17) },
        // 추천 핀은 이웃 핀보다 위로(겹칠 때 배지만 떠 보이지 않게 핀 전체가 상위에 노출)
        zIndex: place.recCount > 0 ? 60 : undefined
      });
      naver.maps.Event.addListener(marker, 'click', () => {
        if (isMobileView()) openMobileSheet(place); else openPcCard(place);
      });
      markers.push(marker);
      markerMap[place.id] = { marker };
    } else {
      const lat = c.sumLat / c.list.length, lng = c.sumLng / c.list.length;
      const cm = new naver.maps.Marker({
        position: new naver.maps.LatLng(lat, lng),
        map,
        icon: {
          content: `<div class="cluster-marker"><span class="cluster-count">${c.list.length}</span></div>`,
          size: new naver.maps.Size(44, 44),
          anchor: new naver.maps.Point(22, 22)
        }
      });
      const targetZoom = Math.min(z + 3, 21);
      naver.maps.Event.addListener(cm, 'click', () => { map.setCenter(new naver.maps.LatLng(lat, lng)); map.setZoom(targetZoom, true); });
      markers.push(cm);
    }
  });

  // 재렌더로 마커가 새로 생성되므로 선택 하이라이트 복원. PC=카드 / 모바일=바텀시트(열려있을 때).
  // (모바일은 시트 열 때 핀을 중앙으로 pan → idle 재렌더가 발생하는데, 복원이 없어 1~2초 뒤 선택이 풀리던 버그)
  if (openPcCardPlaceId && markerMap[openPcCardPlaceId]) setSelectedMarker(openPcCardPlaceId);
  else if (_detailPlaceId != null && markerMap[_detailPlaceId] && document.getElementById('mobileSheet') && document.getElementById('mobileSheet').classList.contains('show')) setSelectedMarker(_detailPlaceId);
}

// ===== 인포윈도우 =====
function createInfoContent(place) {
  const active = getActiveCampaigns(place.id);
  const ALL_DAYS = ['월','화','수','목','금','토','일'];

  // 첫 후기 pill(Figma 2550:67786): 흰박스+테두리, [첫 후기 라벨 · 뱃지 · 작성자(파랑)] + [방문하기 ›]
  const founderInner = `
      <div class="iw-founder-main">
        <span class="iw-founder-label">첫 후기</span>
        <div class="iw-founder-name-group">
          <img src="image/ic_workspace_premium_24.svg" width="24" height="24" alt="" class="iw-founder-icon-img">
          <span class="iw-founder-name">${place.founderNickname}</span>
        </div>
      </div>
      ${place.founderUrl ? `<div class="iw-founder-visit"><span>방문하기</span><svg class="iw-founder-chevron" width="5" height="9" viewBox="0 0 5 9" fill="none"><path d="M0.6 0.8L4 4.5L0.6 8.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg></div>` : ''}`;
  const founderHtml = (place.founderNickname && place.founderKind === 'review')
    ? (place.founderUrl
        ? `<a class="iw-founder" href="${httpUrl(place.founderUrl)}" target="_blank">${founderInner}</a>`
        : `<div class="iw-founder">${founderInner}</div>`)
    : '';

  const campaignsHtml = active.length > 0
    ? active.map((c, i) => {
        const color = getPlatformColor(c.platform);
        const dl = getDeadlineText(c.deadline);
        const rightBtnHtml = dl
          ? `<span class="iw-dday ${dl.urgent ? 'urgent' : ''}">${dl.text}</span>`
          : '';
        const chIconsHtml = (c.channels || []).map(ch =>
          CHANNEL_ICONS[ch] ? `<img src="${CHANNEL_ICONS[ch]}" width="20" height="20" alt="${ch}" style="border-radius:4px;display:block;">` : ''
        ).join('');

        let daysHtml = '';
        if (c.operatingDays && c.operatingDays.length > 0) {
          const daysFormatted = ALL_DAYS.map(d => {
            const isActive = c.operatingDays.includes(d);
            return `<span style="color:${isActive ? '#000' : '#aaa'}">${d}</span>`;
          }).join(' ');
          const holidayBadge = c.excludeHoliday ? ` <span style="color:#000">/ 공휴일 불가</span>` : '';
          daysHtml = `
            <div class="iw-info-row">
              <div class="iw-info-label-group">
                <img src="image/ic_calendar_20.svg" width="20" height="20" alt="">
                <span class="iw-info-label">요일</span>
              </div>
              <span class="iw-info-value">${daysFormatted}${holidayBadge}</span>
            </div>`;
        }

        const hoursHtml = c.operatingHours ? `
          <div class="iw-info-row">
            <div class="iw-info-label-group">
              <img src="image/ic_clock_20.svg" width="20" height="20" alt="">
              <span class="iw-info-label">시간</span>
            </div>
            <span class="iw-info-value">${c.operatingHours}</span>
          </div>` : '';

        const reporterUrl = c.reporterBlog || c.reporterInstagram || c.reporterUrl || '';
        const reporterHtml = c.reporterNickname ? `
          <div class="iw-info-row">
            <div class="iw-info-label-group">
              <img src="image/ic_account_20.svg" width="20" height="20" alt="">
              <span class="iw-info-label">제보</span>
            </div>
            ${reporterUrl
              ? `<div class="iw-reporter-group"><a class="iw-reporter-link" href="${httpUrl(reporterUrl)}" target="_blank" onclick="trackCampaignClick(${c.id})">${c.reporterNickname}</a><img src="image/ic_chevron_right_gray.svg" style="display:block;flex-shrink:0;" alt=""></div>`
              : `<span class="iw-info-value">${c.reporterNickname}</span>`}
          </div>` : '';

        const divider = i > 0 ? '<div class="iw-divider"></div>' : '';
        // "{플랫폼} 상세보기" CTA 박스(bg#eee·r8) — 플랫폼 원형 로고(있으면)+텍스트
        const slug = PLATFORM_SLUG[c.platform];
        const platIc = slug ? `<img class="iw-apply-ic" src="image/pin_plat_${slug}.png" width="24" height="24" alt="">` : '';
        const _link = campaignLink(c);
        const applyHtml = _link
          ? `<a class="iw-apply-box" href="${httpUrl(_link)}" target="_blank" onclick="trackCampaignClick(${c.id})">${platIc}<span class="iw-apply-text">${c.platform} 상세보기</span></a>`
          : `<div class="iw-apply-box iw-apply-box--none">${platIc}<span class="iw-apply-text">${c.platform}</span></div>`;
        const infoRows = (daysHtml || hoursHtml) ? `<div class="iw-info-rows">${daysHtml}${hoursHtml}</div>` : '';

        return `
          ${divider}
          <div class="iw-campaign">
            <div class="iw-campaign-header">
              <div class="iw-ch-icons">${chIconsHtml}</div>
              ${rightBtnHtml}
            </div>
            <p class="iw-content">${c.content}</p>
            ${infoRows}
            ${applyHtml}
          </div>`;
      }).join('')
    : '';

  return `
    <div class="info-window">
      <button class="pc-card-close" onclick="closePcCard()">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M3 3L13 13M13 3L3 13" stroke="#1a1a1a" stroke-width="1.5" stroke-linecap="round"/>
        </svg>
      </button>
      <div class="iw-head">
        ${placeThumbHtml(place, 'iw-thumb')}
        <div class="iw-head-body">
          <div class="iw-head-info">
            <div class="iw-name-row">
              <div class="iw-name-text-group">
                <span class="iw-name">${place.name}</span>
                ${favStarHtml(place.id)}
              </div>
            </div>
            <div class="iw-address iw-name-link" onclick="openNaverMapByPlace(${place.id})" title="네이버지도에서 보기">
              <span>${place.address}</span>
              <img src="image/ic_link_16.svg" width="16" height="16" class="iw-name-link-icon" alt="네이버지도에서 보기">
            </div>
          </div>
          <div class="iw-actions">
            <span class="iw-action" onclick="sharePlace(${place.id})"><img src="image/ic_share_16.svg" width="16" height="16" alt="">공유</span>
            <span class="iw-action-dot"></span>
            <span class="iw-action" onclick="openReportModalForPlace(${place.id})"><img src="image/ic_siren_18.svg" width="18" height="18" alt="">신고하기</span>
          </div>
        </div>
      </div>
      ${founderHtml ? `<div class="iw-meta-founder">${founderHtml}</div>` : ''}
      ${detailTabsHtml(place)}
      <div class="rv-line"></div>
      <div class="rv-tab-body" id="rvTabBody">
        <div class="rv-pane rv-pane-campaign"${_defaultDetailTab(place) === 'campaign' ? '' : ' style="display:none"'}>${active.length ? `<div class="iw-campaigns-wrap">${campaignsHtml}</div>` : (_campaignPaneLoadingFor === place.id ? cmCenterSpinner() : campaignEmptyHtml(place))}</div>
        <div class="rv-pane rv-pane-review"${_defaultDetailTab(place) === 'review' ? '' : ' style="display:none"'}></div>
      </div>
    </div>`;
}

function createMobileDetailContent(place) {
  const active = getActiveCampaigns(place.id);

  // 최초제보
  // 첫 후기 pill(Figma 2550:67786): 흰박스+테두리, [첫 후기 라벨 · 뱃지 · 작성자(파랑)] + [방문하기 ›]
  const founderInner = `
      <div class="detail-founder-main">
        <span class="detail-founder-label">첫 후기</span>
        <div class="detail-founder-name-group">
          <img src="image/ic_workspace_premium_24.svg" width="24" height="24" alt="" class="detail-founder-icon-img">
          <span class="detail-founder-link">${place.founderNickname}</span>
        </div>
      </div>
      ${place.founderUrl ? `<div class="detail-founder-visit"><span>방문하기</span><svg class="detail-founder-chevron" width="5" height="9" viewBox="0 0 5 9" fill="none"><path d="M0.6 0.8L4 4.5L0.6 8.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg></div>` : ''}`;
  const founderHtml = (place.founderNickname && place.founderKind === 'review')
    ? (place.founderUrl
        ? `<a class="detail-founder" href="${httpUrl(place.founderUrl)}" target="_blank">${founderInner}</a>`
        : `<div class="detail-founder">${founderInner}</div>`)
    : '';

  // 캠페인 카드
  const ALL_DAYS = ['월','화','수','목','금','토','일'];
  const WEEKEND = new Set(['토','일']);

  const campaignsHtml = active.map((c, i) => {
    const color = getPlatformColor(c.platform);
    const dl = getDeadlineText(c.deadline);
    const rightBtnHtml = dl
      ? `<span class="detail-dday ${dl.urgent ? 'urgent' : ''}">${dl.text}</span>`
      : '';
    const chIconsHtml = (c.channels || []).map(ch =>
      CHANNEL_ICONS[ch] ? `<img src="${CHANNEL_ICONS[ch]}" width="20" height="20" alt="${ch}" style="border-radius:4px;display:block;">` : ''
    ).join('');

    // 요일 렌더
    let daysHtml = '';
    if (c.operatingDays && c.operatingDays.length > 0) {
      const daysFormatted = ALL_DAYS
        .map(d => {
          const active = c.operatingDays.includes(d);
          return `<span class="${active ? 'day-active' : 'day-dim'}">${d}</span>`;
        })
        .join(' ');
      const holidayBadge = c.excludeHoliday ? ` <span class="holiday-badge-active">/ 공휴일 불가</span>` : '';
      daysHtml = `
        <div class="detail-info-row">
          <div class="detail-info-label-group">
            <img src="image/ic_calendar_20.svg" width="20" height="20" alt="" class="detail-info-icon">
            <span class="detail-info-label">요일</span>
          </div>
          <span class="detail-info-value">${daysFormatted}${holidayBadge}</span>
        </div>`;
    }

    const hoursHtml = c.operatingHours ? `
      <div class="detail-info-row">
        <div class="detail-info-label-group">
          <img src="image/ic_clock_20.svg" width="20" height="20" alt="" class="detail-info-icon">
          <span class="detail-info-label">시간</span>
        </div>
        <span class="detail-info-value">${c.operatingHours}</span>
      </div>` : '';

    const reporterUrl = c.reporterBlog || c.reporterInstagram || c.reporterUrl || '';
    const reporterHtml = c.reporterNickname ? `
      <div class="detail-info-row">
        <div class="detail-info-label-group">
          <img src="image/ic_account_20.svg" width="20" height="20" alt="" class="detail-info-icon">
          <span class="detail-info-label">제보</span>
        </div>
        ${reporterUrl
          ? `<div class="detail-reporter-group"><a class="detail-info-reporter-link" href="${httpUrl(reporterUrl)}" target="_blank" onclick="trackCampaignClick(${c.id})">${c.reporterNickname}</a><img src="image/ic_chevron_right_gray.svg" class="detail-reporter-chevron" alt=""></div>`
          : `<span class="detail-info-value">${c.reporterNickname}</span>`}
      </div>` : '';

    const divider = i > 0 ? '<div class="detail-divider"></div>' : '';
    // "{플랫폼} 상세보기" CTA 박스(bg#eee·r8) — 플랫폼 원형 로고(있으면)+텍스트. 링크 없으면 비클릭.
    const slug = PLATFORM_SLUG[c.platform];
    const platIc = slug ? `<img class="detail-apply-ic" src="image/pin_plat_${slug}.png" width="24" height="24" alt="">` : '';
    const _link = campaignLink(c);
    const applyHtml = _link
      ? `<a class="detail-apply-box" href="${httpUrl(_link)}" target="_blank" onclick="trackCampaignClick(${c.id})">${platIc}<span class="detail-apply-text">${c.platform} 상세보기</span></a>`
      : `<div class="detail-apply-box detail-apply-box--none">${platIc}<span class="detail-apply-text">${c.platform}</span></div>`;
    const infoRows = (daysHtml || hoursHtml) ? `<div class="detail-info-rows">${daysHtml}${hoursHtml}</div>` : '';

    return `
      ${divider}
      <div class="detail-campaign">
        <div class="detail-campaign-header">
          <div class="detail-ch-icons">${chIconsHtml}</div>
          ${rightBtnHtml}
        </div>
        <p class="detail-content">${c.content}</p>
        ${infoRows}
        ${applyHtml}
      </div>`;
  }).join('');

  return `
    <div class="detail-fixed">
      <div class="detail-head">
        ${placeThumbHtml(place, 'detail-thumb')}
        <div class="detail-head-body">
          <div class="detail-head-info">
            <div class="detail-name-row">
              <div class="detail-name-text-group">
                <span class="detail-name">${place.name}</span>
                ${favStarHtml(place.id)}
              </div>
            </div>
            <div class="detail-address detail-name-link" onclick="openNaverMapByPlace(${place.id})">
              <span>${place.address}</span>
              <img src="image/ic_link_16.svg" width="16" height="16" class="detail-name-link-icon" alt="네이버지도에서 보기">
            </div>
          </div>
          <div class="detail-actions">
            <span class="detail-action" onclick="sharePlace(${place.id})"><img src="image/ic_share_16.svg" width="16" height="16" alt="">공유</span>
            <span class="detail-action-dot"></span>
            <span class="detail-action" onclick="openReportModalForPlace(${place.id})"><img src="image/ic_siren_18.svg" width="18" height="18" alt="">신고하기</span>
          </div>
        </div>
      </div>
      ${founderHtml ? `<div class="detail-meta-founder">${founderHtml}</div>` : ''}
      ${detailTabsHtml(place)}
      <div class="rv-line"></div>
    </div>
    <div class="detail-scroll">
      <div class="rv-tab-body" id="rvTabBody">
        <div class="rv-pane rv-pane-campaign"${_defaultDetailTab(place) === 'campaign' ? '' : ' style="display:none"'}>${active.length ? `<div class="detail-campaigns-wrap">${campaignsHtml}</div>` : (_campaignPaneLoadingFor === place.id ? cmCenterSpinner() : campaignEmptyHtml(place))}</div>
        <div class="rv-pane rv-pane-review"${_defaultDetailTab(place) === 'review' ? '' : ' style="display:none"'}></div>
      </div>
    </div>`;
}

// ===== 후기(리뷰) 탭 + 리스트 + 등록 =====
let _detailPlaceId = null, _detailTab = 'campaign', _reviewSort = 'latest', _reviewLoaded = false;
let _reviewFormPlaceId = null, _reviewValidated = false;
let _reviewFormNewPlace = null;   // 없는 매장 후기 등록 시 {name,address,lat,lng,naverCategory}
let _reviewAfterSubmit = null;    // 등록 성공 후 콜백(커뮤니티 새로고침 등)

function rvEsc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function rvHeart() { return '<img class="rv-heart-off" src="image/ic_good_def.svg" width="16" height="14" alt=""><img class="rv-heart-on" src="image/ic_good_sel.svg" width="16" height="14" alt="">'; }
function fmtReviewDate(s) { const m = String(s || '').match(/(\d{4})[-.](\d{1,2})[-.](\d{1,2})/); return m ? `${m[1].slice(2)}.${m[2].padStart(2, '0')}.${m[3].padStart(2, '0')}` : ''; }

// 라이브버블(후기 등록 알림) 클릭 등에서 상세를 '후기 탭'으로 강제로 열 때 사용(1회성). initDetailTabs가 소비 후 리셋.
let _forceReviewTab = false;
// 커뮤니티 '매장보기'(피드 hasActive=1): 캠페인이 아직 로드 안 됐어도 '바로 캠페인 탭'으로 열기 위한 1회성 강제.
//  (후기탭 먼저 떴다 캠페인탭으로 바뀌던 깜빡임 제거) — initDetailTabs가 탭 결정에 1회 소비.
let _forceCampaignTab = false;
// 위 강제로 캠페인 탭을 열었는데 캠페인이 아직 메모리에 없을 때 → 캠페인 pane에 '협찬 없음' 대신 로딩 스피너.
//  focusPlace 백그라운드가 캠페인 확보 후 refreshOpenDetailCampaignPane이 실제 내용(또는 empty)으로 교체하며 해제.
//  ⚠️ placeId로 관리(boolean 아님): 연속으로 다른 매장을 열면 이전 매장의 늦은 캠페인 콜백이 현재 매장 로딩을
//  꺼버려 '협찬 없어요'가 깜빡이던 레이스 → 로딩 중인 매장 id가 일치할 때만 스피너/해제.
let _campaignPaneLoadingFor = null;
// 검색·버블로 캠페인 로드 전 상세가 열려 '활성 캠페인 0'으로 판단돼 후기가 기본 탭이 된 경우 true.
// (버블 강제 후기와 구분) 캠페인이 백그라운드로 도착하면 refreshOpenDetailCampaignPane가 캠페인 탭으로 되돌린다.
let _detailReviewByAbsence = false;
function _defaultDetailTab(place) {
  if (_forceReviewTab) return 'review';
  if (_forceCampaignTab) return 'campaign';          // 피드 hasActive → 바로 캠페인 탭(캠페인 미로드여도)
  return getActiveCampaigns(place.id).length ? 'campaign' : 'review';
}
// 매장 상세 공유 — /p/{id}(서버렌더 SEO 페이지, OG 제목·설명·썸네일 리치) 링크를
//  native share(모바일·앱)로, 없으면 클립보드 복사. 홈 URL 공유 시 미리보기가 뭉개지던 문제 해소.
async function sharePlace(placeId) {
  const p = (typeof places !== 'undefined') ? places.find(x => x.id === placeId) : null;
  const name = p ? p.name : '무협맵';
  const url = `https://muhyeop.com/p/${placeId}`;
  if (navigator.share) {
    try { await navigator.share({ title: name, text: `${name} · 무협맵에서 협찬·후기 보기`, url }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; /* 사용자 취소면 종료, 그 외엔 복사 폴백 */ }
  }
  try { await navigator.clipboard.writeText(url); showToast('링크를 복사했어요'); }
  catch (e) { showToast(url); }
}
function detailTabsHtml(place) {
  const def = _defaultDetailTab(place);
  // 매장 추천 = 전체 공개(2026-12-05). 우측 슬롯 = 추천(CTA/집계), 후기 등록은 후기 탭 안(빈 상태 버튼/게이트).
  //  (롤백하려면 const op = isOperatorOptimistic()로 되돌려 운영자만 노출)
  const op = true;
  const inner = op
    ? `<div class="rc-slot" data-place="${place.id}">${_recData[place.id] ? recSlotHtml(place.id) : recSlotInitHtml(place)}</div><div class="rc-panel" data-place="${place.id}" hidden></div>`   // _recData 전엔 지도의 recCount로 CTA/집계 즉시 결정(지연·깜빡임 제거), loadRecommend가 실제값으로 교체
    : recRegBtnHtml(place.id);
  return `<div class="rv-tabs-row">
      <div class="rv-tabs">
        <button class="rv-tab${def === 'campaign' ? ' active' : ''}" data-tab="campaign" onclick="switchDetailTab(${place.id},'campaign')">캠페인</button>
        <button class="rv-tab${def === 'review' ? ' active' : ''}" data-tab="review" onclick="switchDetailTab(${place.id},'review')">후기<span class="rv-tab-cnt"></span></button>
      </div>
      ${inner}
    </div>`;
}
// 후기 등록 버튼(탭 행 우측 — 후기 탭일 때 / 일반 유저 고정)
function recRegBtnHtml(pid) {
  return `<button class="rv-register-btn" onclick="openReviewForm(${pid})"><img src="image/ic_naver_blog_20.png" width="20" height="20" alt="">후기 등록<img src="image/ic_chevron_right_gray.svg" width="8" height="8" alt="" class="rv-reg-chev"></button>`;
}
// 탭 행 우측 슬롯 내용 — 캠페인/후기 탭 '동일'하게 추천(집계/CTA). (후기 등록 버튼은 후기 탭 리스트 안으로)
function recSlotHtml(pid) {
  const d = _recData[pid];
  if (d && d.count > 0) return `<button class="rc-agg" onclick="toggleRecPanel(${pid})">${recAvatarsHtml(d.avatars, d.count)}<span class="rc-agg-txt"><b>${d.count}명</b>이 추천</span><img class="rc-caret${_recExpanded[pid] ? ' up' : ''}" src="image/ic_arrow_01.svg" width="9" height="5" alt=""></button>`;
  return recCtaHtml(pid);
}
// 상세 최초 렌더: _recData 로드 전엔 지도(?map=1/?id=)의 place.recCount로 CTA/집계를 즉시 결정(지연·깜빡임 제거).
//  loadRecommend 응답이 오면 updateDetailSlot이 실제 아바타·mine 상태로 교체. recCount 없으면(0명) CTA.
function recSlotInitHtml(place) {
  const n = Number(place && place.recCount) || 0;
  if (n > 0) return `<button class="rc-agg" onclick="toggleRecPanel(${place.id})">${recAvatarsHtml(null, n)}<span class="rc-agg-txt"><b>${n}명</b>이 추천</span><img class="rc-caret" src="image/ic_arrow_01.svg" width="9" height="5" alt=""></button>`;
  return recCtaHtml(place.id);
}
// 슬롯 갱신(집계/CTA) + 집계 패널 재배치(현재 보이는 pane 기준).
function updateDetailSlot(pid) {
  document.querySelectorAll(`.rc-slot[data-place="${pid}"]`).forEach(slot => { slot.innerHTML = recSlotHtml(pid); });
  renderRecPanel(pid);
}

// ===== 매장 추천(place_recommends) — 후기 등록 리뷰어만 추천, 좋았던 점 태그. 설계: docs/product/21 =====
const REC_TAG_MAP = {
  '음식점': ['맛있어요', '양 많아요', '친절해요', '또 가고 싶어요', '사진 맛집', '가성비 좋아요', '분위기 좋아요', '재료 신선해요'],
  '카페': ['음료 맛있어요', '디저트 맛있어요', '친절해요', '오래 있기 좋아요', '가성비 좋아요', '분위기 좋아요', '또 가고 싶어요', '사진 찍기 좋아요'],
  '뷰티': ['실력 좋아요', '꼼꼼해요', '친절해요', '깨끗해요', '관리 세심해요', '효과 좋아요', '또 가고 싶어요', '가성비 좋아요'],
  '헤어': ['실력 좋아요', '스타일 잘 나와요', '친절해요', '상담 자세해요', '깨끗해요', '또 가고 싶어요', '가성비 좋아요', '손이 빨라요'],
  '사진관': ['보정 자연스러워요', '포즈 잘 잡아줘요', '친절해요', '결과물 만족', '깨끗해요', '또 가고 싶어요', '가성비 좋아요', '사진 잘 나와요'],
  '숙박/여가': ['깨끗해요', '뷰 좋아요', '친절해요', '편히 쉬었어요', '조용해요', '또 가고 싶어요', '가성비 좋아요', '사진 찍기 좋아요'],
  '문화': ['볼거리 많아요', '알차요', '친절해요', '체험 재밌어요', '설명 좋아요', '또 가고 싶어요', '가성비 좋아요', '사진 찍기 좋아요'],
  '의류': ['옷 예뻐요', '핏 좋아요', '친절해요', '품질 좋아요', '종류 많아요', '또 가고 싶어요', '가성비 좋아요', '깨끗해요'],
  '안경/잡화': ['상담 꼼꼼해요', '종류 많아요', '친절해요', '추천 잘해줘요', '착용감 좋아요', '또 가고 싶어요', '가성비 좋아요', '깨끗해요'],
  '운동': ['시설 좋아요', '강사 꼼꼼해요', '친절해요', '수업 알차요', '자세 교정 잘해줘요', '또 가고 싶어요', '가성비 좋아요', '깨끗해요'],
};
const REC_TAGS_DEFAULT = ['친절해요', '깨끗해요', '또 가고 싶어요', '가성비 좋아요', '분위기 좋아요', '추천해요'];
function recTagsForCategory(cat) { return REC_TAG_MAP[cat] || REC_TAGS_DEFAULT; }

let _recData = {};       // placeId -> {count, tags:[{tag,count}], mine:{recommended,tags}}
let _recExpanded = {};   // placeId -> bool (집계 펼침)

async function loadRecommend(place) {
  if (!place) return;   // 매장 추천 전체 공개(2026-12-05)
  const pid = place.id;
  try {
    const d = await fetch(`/api/places?recommend=place&placeId=${pid}`, { credentials: 'same-origin' }).then(r => r.json());
    if (!d || typeof d.count !== 'number') return;
    _recData[pid] = d;
    updateDetailSlot(pid);   // 현재 탭(캠페인=추천 / 후기=후기등록)에 맞춰 슬롯·패널 갱신
  } catch (e) {}
}
// 먼저 추천한 순 최대 3명의 프로필 아바타(회색 placeholder 아님 — 실제 프로필, 없으면 앱 표준 기본 아바타)
function recAvatarsHtml(avatars, count) {
  const list = (Array.isArray(avatars) && avatars.length) ? avatars.slice(0, 3)
    : Array.from({ length: Math.max(1, Math.min(3, count || 1)) }, () => null);
  const s = list.map(src => `<span class="rc-ava"><img src="${src || 'image/img_profile_login.png?v=2'}" alt="" onerror="this.onerror=null;this.src='image/img_profile_login.png?v=2'"></span>`).join('');
  return `<span class="rc-avas">${s}</span>`;
}
// 추천 CTA(추천 전) — Figma 2368:75553: 👍 이 매장을 추천해요 + 꺽쇠(검정·Regular)
function recCtaHtml(pid) {
  return `<button class="rc-cta" onclick="openRecommendSheet(${pid})">👍 이 매장을 추천해요<img class="rc-cta-chev" src="image/ic_chevron_right_gray.svg" width="8" height="8" alt=""></button>`;
}
function toggleRecPanel(pid) {
  _recExpanded[pid] = !_recExpanded[pid];
  // ⚠️ 슬롯 전체 재렌더(updateDetailSlot)는 '클릭된 버튼'을 DOM에서 떼어내 → PC 바깥클릭 핸들러가
  //  e.target.closest('#pcCard')에 안 걸려 카드를 닫아버림. 캐럿만 제자리 토글 + 패널만 갱신.
  document.querySelectorAll(`.rc-slot[data-place="${pid}"] .rc-caret`).forEach(c => c.classList.toggle('up', !!_recExpanded[pid]));
  renderRecPanel(pid);
}
// 집계 패널(레이어) — Figma 2368:76815: 리스트 위로 뜨는 흰 카드(테두리+그림자). 두 탭(캠페인/후기) 모두 펼침일 때.
function renderRecPanel(pid) {
  const d = _recData[pid];
  document.querySelectorAll(`.rc-panel[data-place="${pid}"]`).forEach(panel => {
    // pane은 모바일에선 .detail-scroll(패널은 .detail-fixed)에 있어 형제 parent로 못 찾음 → 공통 조상까지 올라가 탐색(PC·모바일 공용).
    let root = panel.parentElement; while (root && !root.querySelector('.rv-pane-campaign')) root = root.parentElement;
    const campPane = root ? root.querySelector('.rv-pane-campaign') : null;
    const revPane = root ? root.querySelector('.rv-pane-review') : null;
    const activePane = (_detailTab === 'review') ? revPane : campPane;   // 패널이 덮을 '현재 보이는' pane
    if (!_recExpanded[pid] || !d || !d.count) {
      panel.hidden = true; panel.innerHTML = '';
      if (campPane) campPane.style.minHeight = ''; if (revPane) revPane.style.minHeight = '';   // 접힘 → 확보 공간 해제(양 pane)
      return;
    }
    const mine = d.mine && d.mine.recommended;
    const tagHtml = (d.tags || []).map(t => `<span class="rc-tagcount">${rvEsc(t.tag)} ${t.count}</span>`).join('');
    const btn = mine
      ? `<button class="rc-panel-btn" onclick="openRecommendSheet(${pid})">👍 추천 매장 수정하기</button>`   // 내가 추천한 상태(Figma 2368:77084)
      : `<button class="rc-panel-btn" onclick="openRecommendSheet(${pid})">👍 나도 이 매장을 추천하기</button>`;   // 다른 유저만 추천한 상태(Figma 2368:76829)
    panel.hidden = false;
    panel.innerHTML = `<div class="rc-panel-in">
      <div class="rc-panel-head">
        <p class="rc-panel-title">리뷰어 ${d.count}명이 추천했어요</p>
        <p class="rc-panel-sub">이런 점이 좋았대요</p>
      </div>
      <div class="rc-tagcounts">${tagHtml}</div>
      ${btn}
    </div>`;
    // 패널은 absolute overlay(리스트 위로 뜸)라 그 자체로는 카드/시트 높이를 못 키움 →
    //  보이는 pane에 패널 높이만큼 min-height 예약 → 카드가 패널을 '덮는 만큼'만 자람(스택 아님).
    //  PC·모바일 공용. (패널은 .rc-panel-in max-height 380으로 캡돼 과도한 성장 없음)
    //  +16: 박스 아래 여백(카드 바닥에 너무 붙지 않게)
    if (activePane) requestAnimationFrame(() => { const h = panel.offsetHeight; if (h) activePane.style.minHeight = (h + 16) + 'px'; });
  });
}

// ---- 추천 바텀시트 ↔ 매장상세 시트 핸드오프(겹치지 않게 교대) ----
//  모바일 상세 시트에서 추천/게이트를 열 때 상세를 내리고, 닫으면(취소) 다시 올린다. 배치(블로그 모달)·PC는 무관.
let _recReturnDetail = false;
function _lowerDetailSheetForRec() {
  const sheet = document.getElementById('mobileSheet');
  if (isMobileView() && sheet && sheet.classList.contains('show')) {
    _recReturnDetail = true;
    sheet.classList.remove('show');
    const ov = document.getElementById('mobileSheetOverlay'); if (ov) ov.classList.remove('show');
  }
}
function _raiseDetailSheetAfterRec() {
  if (!_recReturnDetail) return;
  _recReturnDetail = false;
  const sheet = document.getElementById('mobileSheet');
  if (sheet) sheet.classList.add('show');
  const ov = document.getElementById('mobileSheetOverlay'); if (ov) ov.classList.add('show');
}

// ---- 추천 태그 바텀시트 ----
let _recSheetPid = null;     // 매장상세 추천 대상(배치면 null)
let _recSheetBatchIdx = null; // 블로그 불러오기 배치 행 인덱스(배치면 설정)
let _recSheetSel = new Set();
let _recSheetTags = [];
function openRecommendSheet(pid, opts) {
  opts = opts || {};
  const isBatch = (opts.batchIdx != null);
  if (!isBatch && !currentUser) { if (typeof openLoginSheet === 'function') openLoginSheet(); return; }
  // ⚠️ 데이터 레이스: 첫 탭 땐 _recData(hasReview)가 아직 로드 전이라 게이트 판정을 못 해 태그시트가 잘못 떴음
  //  → 미로드면 먼저 확보(loadRecommend) 후 재호출(1회). 그래야 후기 미등록이면 '게이트'가 정확히 뜸.
  if (!isBatch && (!_recData[pid] || !_recData[pid].mine) && !opts._retried) {
    loadRecommend(places.find(p => p.id === pid) || { id: pid }).then(() => openRecommendSheet(pid, Object.assign({}, opts, { _retried: true })));
    return;
  }
  let category = opts.category, preTags = [], editing = false;
  if (isBatch) {
    _recSheetBatchIdx = opts.batchIdx; _recSheetPid = null;
    const it = _biItems[opts.batchIdx];
    preTags = (it && it._recTags) || [];
    editing = preTags.length > 0;
    if (!category && it && it._store) category = it._store.category;
  } else {
    _recSheetBatchIdx = null; _recSheetPid = pid;
    const place = places.find(p => p.id === pid);
    if (!place) return;
    category = place.category;
    const d = _recData[pid] || {};
    if (d.mine && d.mine.recommended) { editing = true; preTags = d.mine.tags || []; }
    else if (d.mine && d.mine.hasReview === false) { openRecommendGate(pid); return; }  // 후기 미등록 → 태그시트 대신 게이트 먼저
  }
  _recSheetTags = recTagsForCategory(category);
  _recSheetSel = new Set(preTags.filter(t => _recSheetTags.includes(t)));
  // 미선택 pre-tag가 현재 세트에 없으면(카테고리 변경 등) 그냥 무시
  const listEl = document.getElementById('recSheetChips');
  if (listEl) listEl.innerHTML = _recSheetTags.map(t => recChipHtml(t)).join('');
  const sub = document.getElementById('recSheetSub');
  if (sub) sub.textContent = '추천 포인트를 하나 이상 골라주세요';
  const btn = document.getElementById('recSheetSubmit');
  if (btn) btn.textContent = editing ? '수정하기' : '추천하기';
  // 하단 좌측 버튼은 '취소'(닫기)로 통일(추천 취소로 오인 클릭 방지). '추천 취소'(삭제)는 버튼 위 텍스트 링크로 분리.
  const removeLink = document.getElementById('recSheetRemove');
  if (removeLink) removeLink.hidden = !(editing && !isBatch);   // 추천 취소(삭제)는 매장상세 수정 상태에서만
  recSheetSyncBtn();
  if (!isBatch) _lowerDetailSheetForRec();   // 상세 시트에서 열렸으면 상세를 내리고(겹침 방지)
  const ov = document.getElementById('recSheetOverlay');
  const panel = document.getElementById('recSheetPanel');
  // ⚠️ 시트 패널이 숨은 모달 안에 있어(absolute inset:0가 모달 기준) 화면 밖/뒤에 열리는 문제 →
  //  셀렉트시트와 동일하게 열 때 document.body로 끌어올림(그래야 뷰포트 기준으로 보임·눌림).
  if (ov && ov.parentElement !== document.body) document.body.appendChild(ov);
  if (panel && panel.parentElement !== document.body) document.body.appendChild(panel);
  if (ov) ov.classList.add('show');
  if (panel) { panel.style.display = ''; requestAnimationFrame(() => panel.classList.add('show')); }
}
function recChipHtml(tag) {
  const on = _recSheetSel.has(tag);
  // 체크는 Figma 2368:76091대로 모든 칩에 14px SVG(색=currentColor → 미선택 #e2e2e2·선택 #e82a2d).
  return `<button class="rc-chip${on ? ' on' : ''}" onclick="recSheetToggleChip(this,'${rvEsc(tag).replace(/'/g, "\\'")}')"><svg class="rc-chip-check" width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M2.6 7.3L5.5 10.2L11.4 4.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>${rvEsc(tag)}</button>`;
}
function recSheetToggleChip(btn, tag) {
  if (_recSheetSel.has(tag)) _recSheetSel.delete(tag); else _recSheetSel.add(tag);
  btn.classList.toggle('on', _recSheetSel.has(tag));   // 체크는 항상 유지, on 클래스로 색만 전환
  recSheetSyncBtn();
}
function recSheetSyncBtn() {
  const btn = document.getElementById('recSheetSubmit');
  if (btn) btn.disabled = _recSheetSel.size === 0;
}
function closeRecommendSheet(keepLowered) {
  const panel = document.getElementById('recSheetPanel');
  const ov = document.getElementById('recSheetOverlay');
  if (panel) panel.classList.remove('show');
  setTimeout(() => {
    if (ov) ov.classList.remove('show');
    if (panel) panel.style.display = 'none';
    if (!keepLowered) _raiseDetailSheetAfterRec();   // 추천 시트 내려간 뒤 상세를 다시 올림(교대)
  }, 280);
}
async function submitRecommend() {
  const tags = [..._recSheetSel];
  if (!tags.length) return;
  // 배치 모드: POST 안 하고 아이템에 저장(커밋 때 함께 저장) + 그 행 체크 ON 고정
  if (_recSheetBatchIdx != null) {
    const i = _recSheetBatchIdx, it = _biItems[i];
    if (it) { it._recTags = tags; it._checked = true; }
    closeRecommendSheet();
    const _sb = document.getElementById('biResultScroll');       // biRenderResult가 scrollTop=0으로 리셋 → 추천 후 재렌더에선 위치 보존
    const _sy = _sb ? _sb.scrollTop : 0;
    biRenderResult();
    if (_sb) _sb.scrollTop = _sy;
    if (typeof biUpdateCta === 'function') biUpdateCta();
    return;
  }
  const pid = _recSheetPid;
  const btn = document.getElementById('recSheetSubmit');
  const wasRecommended = _recData[pid] && _recData[pid].mine && _recData[pid].mine.recommended;
  if (btn) btn.disabled = true;
  let res;
  try {
    res = await fetch('/api/places?recommend=save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ placeId: pid, tags })
    });
  } catch (e) { res = null; }
  if (btn) btn.disabled = false;
  if (!res) { showToast('추천에 실패했어요. 잠시 후 다시 시도해주세요.'); return; }
  if (res.status === 401) { closeRecommendSheet(); if (typeof openLoginSheet === 'function') openLoginSheet(); return; }
  if (res.status === 403) { closeRecommendSheet(true); openRecommendGate(pid); return; }  // 상세 올리지 말고 게이트로 바로 전환(깜빡임 방지)
  if (!res.ok) { showToast('추천에 실패했어요.'); return; }
  closeRecommendSheet();
  await loadRecommend(places.find(p => p.id === pid) || { id: pid });
  showToast(wasRecommended ? '추천 내용을 수정했어요' : '이 매장을 추천했어요 👍');
}
async function cancelRecommend() {
  const pid = _recSheetPid;
  if (!pid) return;
  try {
    await fetch(`/api/places?recommend=1&placeId=${pid}`, { method: 'DELETE', credentials: 'same-origin' });
  } catch (e) {}
  closeRecommendSheet();
  _recExpanded[pid] = false;
  await loadRecommend(places.find(p => p.id === pid) || { id: pid });
  showToast('추천을 취소했어요');
}
// 후기 미등록자 게이트 — 후기 작성으로 유도(Figma 2368:76138 전용 바텀시트).
//  showAlert(textContent)는 줄내림·볼드·Figma 타이포가 안 돼 전용 시트로 분리.
let _recGatePid = null;
function openRecommendGate(pid) {
  _recGatePid = pid;
  _lowerDetailSheetForRec();   // 상세 시트에서 열렸으면 내리고(겹침 방지)
  const ov = document.getElementById('recGateOverlay');
  const panel = document.getElementById('recGatePanel');
  // 숨은 모달 탈출 — recSheet와 동일하게 body로 끌어올림
  if (ov && ov.parentElement !== document.body) document.body.appendChild(ov);
  if (panel && panel.parentElement !== document.body) document.body.appendChild(panel);
  if (ov) ov.classList.add('show');
  if (panel) { panel.style.display = ''; requestAnimationFrame(() => panel.classList.add('show')); }
}
function closeRecGate(keepLowered) {
  const ov = document.getElementById('recGateOverlay');
  const panel = document.getElementById('recGatePanel');
  if (panel) panel.classList.remove('show');
  setTimeout(() => {
    if (ov) ov.classList.remove('show');
    if (panel) panel.style.display = 'none';
    if (!keepLowered) _raiseDetailSheetAfterRec();
  }, 280);
}
function recGateConfirm() {
  const pid = _recGatePid;
  // 상세는 내려둔 채 후기 등록으로 이동. 복원 플래그(_recReturnDetail)는 유지 →
  //  후기 등록화면을 닫으면(back/등록완료) closeReviewForm이 상세(모집 중 협찬)를 다시 올림.
  closeRecGate(true);   // keepLowered: 게이트 닫아도 상세는 안 올림(후기폼이 덮으므로)
  if (typeof openReviewForm === 'function') openReviewForm(pid);
}
// 후기 탭 라벨에 건수 표시(Figma 1243-10777): "후기 N". 0/미상이면 숫자 없이 "후기"만(없으면 표시안함).
//  열린 상세(모바일 시트/PC 카드) 모두 갱신 — 동시에 하나만 열리므로 전역 셀렉터로 안전.
function updateReviewTabCount(n) {
  const txt = (Number(n) > 0) ? ' ' + Number(n) : '';
  document.querySelectorAll('.rv-tab[data-tab="review"] .rv-tab-cnt').forEach(el => { el.textContent = txt; });
}
// 캠페인 탭으로 열려 후기를 아직 안 받은 경우에도 건수만 미리 확보(hasReview인 매장만 1회 요청, 없으면 요청 안 함).
const _reviewCountCache = {};
async function ensureReviewTabCount(place) {
  if (!place) return;
  if (!place.hasReview) { updateReviewTabCount(0); return; }        // 후기 없는 매장 → 숫자 미표시
  if (_reviewCountCache[place.id] != null) { updateReviewTabCount(_reviewCountCache[place.id]); return; }
  try {
    const list = await fetch(`/api/places?reviews=list&placeId=${place.id}&sort=latest`).then(r => r.json());
    const n = Array.isArray(list) ? list.length : 0;
    _reviewCountCache[place.id] = n;
    if (_detailPlaceId === place.id) updateReviewTabCount(n);       // 그 사이 다른 매장 열렸으면 무시
  } catch (e) {}
}

function campaignEmptyHtml(place) {
  return `<div class="rv-empty">
      <p class="rv-empty-text"><b>${rvEsc(place.name)}</b>에는<br>진행 중인 협찬이 없어요.</p>
    </div>`;
}

// 상세 콘텐츠 주입 직후 호출 (기본 탭 결정 + 후기 탭이면 로드)
function initDetailTabs(place) {
  _detailPlaceId = place.id;
  _reviewLoaded = false;
  _reviewSort = 'latest';
  const forced = _forceReviewTab;
  const def = _defaultDetailTab(place);
  _forceReviewTab = false; // 1회성 소비: 다음 상세 열림엔 다시 기본 로직
  _forceCampaignTab = false; // 탭 결정에 1회 소비(_campaignPaneLoading은 캠페인 도착 시 해제)
  // 후기가 기본이 된 이유가 '버블 강제'가 아니라 '아직 캠페인 미로드(활성 0)'였는지 기록.
  _detailReviewByAbsence = (def === 'review' && !forced);
  _detailTab = def;
  if (def === 'review') { _reviewLoaded = true; loadReviews(place.id); }
  else ensureReviewTabCount(place);   // 캠페인 탭으로 열려도 후기 건수는 탭에 바로 표시(hasReview 매장만 조회)
  _recExpanded[place.id] = false;     // 매번 접힌 상태로 시작
  loadRecommend(place);               // 추천 슬롯(집계/CTA) 채우기
  // PC 인포윈도우: 팝업 내부 휠 스크롤이 지도 줌으로 새는 것 방지 (휠 전파 차단 → 내부 스크롤만)
  const tb = document.getElementById('rvTabBody');
  if (tb) tb.addEventListener('wheel', (e) => { e.stopPropagation(); }, { passive: true });
}

function switchDetailTab(placeId, tab) {
  _detailTab = tab;
  const body = document.getElementById('rvTabBody');
  if (!body) return;
  const camp = body.querySelector('.rv-pane-campaign');
  const rev = body.querySelector('.rv-pane-review');
  if (camp) camp.style.display = tab === 'campaign' ? '' : 'none';
  if (rev) rev.style.display = tab === 'review' ? '' : 'none';
  document.querySelectorAll('.rv-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  updateDetailSlot(placeId);   // 추천 슬롯 갱신 + 패널 접기(매장 추천 전체 공개)
  if (tab === 'review' && !_reviewLoaded) { _reviewLoaded = true; loadReviews(placeId); }
}

// 후기 로딩 로티(bodymovin, image/loading.json). 앱 초기 로딩과 동일 방식.
let _rvLoadingAnim = null;
function showReviewLoading(pane) {
  hideReviewLoading();
  pane.innerHTML = '<div class="rv-loading"><div class="rv-loading-anim" id="rvLoadingAnim"></div></div>';
  const el = document.getElementById('rvLoadingAnim');
  if (el && window.lottie) {
    _rvLoadingAnim = window.lottie.loadAnimation({
      container: el, renderer: 'svg', loop: true, autoplay: true,
      path: 'image/loading-review.json'
    });
  }
}
function hideReviewLoading() {
  if (_rvLoadingAnim) { try { _rvLoadingAnim.destroy(); } catch (e) {} _rvLoadingAnim = null; }
}
async function loadReviews(placeId, sort) {
  const pane = document.querySelector('#rvTabBody .rv-pane-review');
  if (!pane) return;
  if (sort) _reviewSort = sort;
  showReviewLoading(pane);
  try {
    const list = await fetch(`/api/places?reviews=list&placeId=${placeId}&sort=${_reviewSort === 'likes' ? 'likes' : 'latest'}`).then(r => r.json());
    hideReviewLoading();
    const arr = Array.isArray(list) ? list : [];
    _reviewCountCache[placeId] = arr.length;
    updateReviewTabCount(arr.length);               // 후기 탭 라벨 건수 동기화(없으면 미표시)
    pane.innerHTML = renderReviewPane(placeId, arr);
  } catch (e) {
    hideReviewLoading();
    pane.innerHTML = '<div class="rv-loading">후기를 불러오지 못했어요.</div>';
  }
}

function renderReviewPane(placeId, list) {
  const place = places.find(p => p.id === placeId);
  if (!list.length) {
    return `<div class="rv-empty">
        <p class="rv-empty-text">현재 <b>${rvEsc(place ? place.name : '')}</b> 후기가 없어요.</p>
        <button class="rv-empty-btn" onclick="openReviewForm(${placeId})">후기 등록하기</button>
      </div>`;
  }
  const sortLabel = _reviewSort === 'likes' ? '좋아요 순' : '최신 순';
  // 운영자: 탭 행 슬롯은 항상 '추천'이라, 후기 등록 진입은 후기 0개 빈 상태 버튼 또는 추천 게이트로만(리스트 상단 버튼 없음).
  return `<div class="rv-list-head">
      <span class="rv-count">총 ${list.length}건</span>
      <div class="rv-sort-wrap">
        <button class="rv-sort" onclick="event.stopPropagation();toggleSortMenu(this)">
          <span class="rv-sort-label">${sortLabel}</span>
          <img class="rv-sort-caret" src="image/ic_arrow_01.svg" width="9" height="5" alt="">
        </button>
        <div class="rv-sort-menu">
          <button class="rv-sort-opt${_reviewSort !== 'likes' ? ' active' : ''}" onclick="setReviewSort(${placeId},'latest')">최신 순</button>
          <button class="rv-sort-opt${_reviewSort === 'likes' ? ' active' : ''}" onclick="setReviewSort(${placeId},'likes')">좋아요 순</button>
        </div>
      </div>
    </div>
    <div class="rv-cards">${list.map(r => reviewCardHtml(r, false)).join('')}</div>`;
}

// 정렬 드롭다운 열고닫기 (바깥 클릭 시 닫힘)
function toggleSortMenu(btn) {
  const wrap = btn.closest('.rv-sort-wrap');
  if (!wrap) return;
  const willOpen = !wrap.classList.contains('open');
  document.querySelectorAll('.rv-sort-wrap.open').forEach(w => w.classList.remove('open'));
  if (willOpen) {
    wrap.classList.add('open');
    setTimeout(() => {
      const onDoc = (e) => {
        if (!wrap.contains(e.target)) { wrap.classList.remove('open'); document.removeEventListener('click', onDoc); }
      };
      document.addEventListener('click', onDoc);
    }, 0);
  }
}
function setReviewSort(placeId, sort) {
  document.querySelectorAll('.rv-sort-wrap.open').forEach(w => w.classList.remove('open'));
  if (_reviewSort === sort) return;
  loadReviews(placeId, sort);
}

// 후기 등록(created_at, UTC 'YYYY-MM-DD HH:MM:SS') 후 24시간 이내인지 — 썸네일 'N'(NEW) 뱃지용.
function reviewIsNew(createdAt) {
  if (!createdAt) return false;
  const ms = Date.parse(String(createdAt).replace(' ', 'T') + 'Z');  // SQLite UTC 문자열 → UTC로 파싱
  if (isNaN(ms)) return false;
  const diff = Date.now() - ms;
  return diff >= -60000 && diff < 24 * 3600 * 1000;  // 미래값 방지 + 24h 이내
}
function reviewCardHtml(r, isPreview, showStore) {
  const date = fmtReviewDate(r.postDate) || fmtReviewDate(r.createdAt);
  // 본인이 올린 후기에만 삭제 뱃지(썸네일 우하단) 노출
  const delBadge = (!isPreview && r.mine)
    ? `<button class="rv-del" onclick="event.stopPropagation();deleteMyReview(${r.id})" aria-label="후기 삭제"><img src="image/ic_trash_16.svg" width="16" height="16" alt=""></button>`
    : '';
  const thumbInner = r.thumbnail
    ? `<img src="${rvEsc(r.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add('rv-thumb-empty');this.remove()">`
    : '';
  // 등록(created_at) 후 24시간 이내면 썸네일 우상단에 빨간 'N'(NEW) 뱃지. 피드는 no-store라 재로드마다 재평가=자동 소멸.
  const newBadge = (!isPreview && reviewIsNew(r.createdAt)) ? '<span class="rv-thumb-new" aria-label="새 후기">N</span>' : '';
  const thumb = `<div class="rv-thumb${r.thumbnail ? '' : ' rv-thumb-empty'}">${thumbInner}${delBadge}${newBadge}</div>`;
  const founderMedal = r.isFounder ? `<img class="rv-card-medal" src="image/ic_workspace_premium_24.svg" width="20" height="20" alt="첫 후기">` : '';
  const authorCls = r.isFounder ? 'rv-card-author rv-card-author--founder' : 'rv-card-author';
  const byline = `<span class="rv-card-byline">${founderMedal}<span class="${authorCls}">${rvEsc(r.author)}</span>${date ? `<span class="rv-card-dot"></span><span class="rv-card-date">${date}</span>` : ''}</span>`;
  const meta = isPreview
    ? byline
    : `${byline}
       <button class="rv-like${r.liked ? ' liked' : ''}" onclick="event.stopPropagation();toggleReviewLike(${r.id}, this)">${rvHeart()}<span class="rv-like-count">${r.likeCount || 0}</span></button>`;
  const clickAttr = isPreview ? '' : ` onclick="trackReviewClick(${r.id});openExternal('${rvEsc(r.url)}')"`;
  const bodyRow = `${thumb}
      <div class="rv-card-body">
        <p class="rv-card-title">${rvEsc(r.title)}</p>
        <p class="rv-card-excerpt">${rvEsc(r.excerpt)}</p>
        <div class="rv-card-meta">${meta}</div>
      </div>`;
  // 커뮤니티 후기/내 후기 카드엔 매장명 헤더(탭 시 홈 지도의 그 매장 상세로 이동). 매장 상세 후기탭·미리보기엔 미노출
  if (showStore && r.placeId && r.placeName) {
    const campTag = r.hasActive ? '<span class="rv-card-store-tag">진행중</span>' : '';  // 그 매장 활성 캠페인 있으면 표시(데이터는 피드에 이미 포함, 추가 비용 0)
    const storeHeader = `<button class="rv-card-store" onclick="event.stopPropagation();openReviewPlace(${r.placeId}, ${r.hasActive ? 1 : 0})"><span class="rv-card-store-name">${rvEsc(r.placeName)}</span>${campTag}<span class="rv-card-store-view">매장보기</span><svg class="rv-card-store-arrow" width="5" height="9" viewBox="0 0 5 9" fill="none"><path d="M0.5 0.5L4.5 4.5L0.5 8.5" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;
    return `<div class="rv-card rv-card--store"${clickAttr}>${storeHeader}<div class="rv-card-row">${bodyRow}</div></div>`;
  }
  return `<div class="rv-card"${clickAttr}>${bodyRow}</div>`;
}

// 커뮤니티 후기 카드의 매장명 탭 → 홈(지도)으로 전환 후 그 매장 상세 열기(모바일 GNB / PC 탭 각각)
async function openReviewPlace(placeId, hasActive) {
  if (!placeId) return;
  // 홈 전환 + 상세 오픈. focusPlace가 캠페인을 백그라운드로 확보해 캠페인 탭으로 보정(refreshOpenDetailCampaignPane)
  //  하므로 여기서 캠페인을 await하지 않는다 → 매장보기 탭이 '두 번 눌러야' 열리던 지연 제거(즉시 반응).
  const go = () => {
    // 피드가 '활성 캠페인 있음'이라 알려줬으면(hasActive) 캠페인 미로드여도 '바로 캠페인 탭'으로 열고 pane은 로딩 표시
    //  → 후기탭 먼저 떴다 캠페인탭으로 바뀌던 깜빡임 제거. 캠페인 없으면 기본(후기탭).
    if (hasActive) { _forceCampaignTab = true; _campaignPaneLoadingFor = placeId; }
    try {
      if (document.body.classList.contains('pc-community-mode')) {
        if (typeof switchPcTab === 'function') switchPcTab('campaigns');  // PC 홈(지도) 탭 = 'campaigns'
      } else if (typeof switchTab === 'function') {
        switchTab('home', { silent: true });
      }
    } catch (e) {}
    try { if (typeof focusPlace === 'function') focusPlace(placeId); } catch (e) {}
  };
  // 매장이 메모리에 있으면(대부분) 즉시 오픈. 없으면(방금 올린 후기·죽은 매장) by-id 확보가 '필수'(focusPlace는
  //  places.find 미스 시 조용히 return) → 이 경우만 1회 네트워크 대기 후 오픈.
  if (typeof places !== 'undefined' && !places.find(p => p.id === placeId)) {
    try {
      const r = await fetch('/api/places?id=' + placeId).then(x => x.ok ? x.json() : null);
      if (r && r.id != null && !places.find(p => p.id === r.id)) {
        places.push(r);
        if (typeof invalidateActiveCache === 'function') invalidateActiveCache();
      }
    } catch (e) {}
  }
  go();
}

function toggleReviewSort(placeId) {
  _reviewSort = _reviewSort === 'likes' ? 'latest' : 'likes';
  loadReviews(placeId, _reviewSort);
}

async function toggleReviewLike(reviewId, btnEl) {
  if (!currentUser) { openLoginSheet(); return; }
  if (btnEl._liking) return; // 연타 방지
  const cntEl = btnEl.querySelector('.rv-like-count');
  const wasLiked = btnEl.classList.contains('liked');
  const prevCount = parseInt(cntEl?.textContent || '0', 10) || 0;
  // 낙관적 업데이트: 서버 응답 기다리지 않고 즉시 반영 (느린 왕복 체감 제거)
  btnEl.classList.toggle('liked', !wasLiked);
  if (cntEl) cntEl.textContent = Math.max(0, prevCount + (wasLiked ? -1 : 1));
  btnEl._liking = true;
  try {
    const res = await fetch(`/api/places?reviews=like&id=${reviewId}`, { method: 'POST' });
    if (res.status === 401) { // 롤백 후 로그인 유도
      btnEl.classList.toggle('liked', wasLiked);
      if (cntEl) cntEl.textContent = prevCount;
      openLoginSheet(); return;
    }
    const data = await res.json();
    // 서버 확정값으로 정합화
    btnEl.classList.toggle('liked', !!data.liked);
    if (cntEl && data.likeCount != null) cntEl.textContent = data.likeCount;
  } catch (e) { // 실패 시 롤백
    btnEl.classList.toggle('liked', wasLiked);
    if (cntEl) cntEl.textContent = prevCount;
  } finally {
    btnEl._liking = false;
  }
}

// 본인이 올린 후기 삭제 (mine 플래그가 true인 카드에서만 호출됨, 서버도 본인/관리자만 허용)
async function deleteMyReview(reviewId) {
  showAlert('후기를 삭제할까요?', '삭제하면 되돌릴 수 없어요.', {
    twoButton: true, cancelText: '취소', confirmText: '삭제',
    onConfirm: async () => {
      try {
        const res = await fetch(`/api/places?reviews=1&id=${reviewId}`, { method: 'DELETE' });
        if (!res.ok) { showToast('삭제에 실패했어요.'); return; }
        showToast('후기를 삭제했어요.');
        if (_detailPlaceId != null) loadReviews(_detailPlaceId);
        // 커뮤니티 후기 피드 / 내 후기 화면에서 삭제한 경우도 목록 갱신
        const cmv = document.getElementById('tabView-community');
        if (cmv && !cmv.hidden && (_cmSeg === 'feed' || _cmSeg === 'myreviews')) renderCommunity(true);
        const mro = document.getElementById('myReviewsOverlay');
        if (mro && mro.classList.contains('open')) renderMyReviews();
      } catch (e) { showToast('삭제 중 오류가 발생했어요.'); }
    }
  });
}

function openReportForPlace(placeId) {
  if (typeof openModal !== 'function') return;
  openModal(); // 모바일: 오버레이+resetModal / PC: report 탭+resetModal (같은 #modalOverlay/#step1 재사용)
  const place = places.find(p => p.id === placeId);
  if (!place) return;
  // step1을 이 매장이 검색·선택된 상태로 구성해 시작(매장 검색 단계 생략).
  document.getElementById('inputName').value = place.name;
  lastSearchQuery = place.name;
  lastNaverResults = [];
  placeResultsVisibleCount = PLACE_RESULTS_PAGE_SIZE;
  selectExistingPlace(placeId); // modalSelected* 세팅 + 결과 리스트에 선택 상태로 렌더
}

// ===== 후기 등록 폼 =====
// 후기 폼 필드 에러 표시/해제 (제보 폼과 동일한 field-error 패턴: 입력행 아래 메시지 + 빨간 테두리)
function rvSetError(msg) {
  const err = document.getElementById('reviewFormError');
  const input = document.getElementById('reviewUrl');
  if (msg) { err.textContent = msg; err.classList.add('show'); if (input) input.classList.add('input-error'); }
  else { err.textContent = ''; err.classList.remove('show'); if (input) input.classList.remove('input-error'); }
}
// 공통 폼 초기화 + 오픈
function rvOpenFormBase() {
  _reviewValidated = false;
  document.getElementById('reviewUrl').value = '';
  document.getElementById('reviewPreview').innerHTML = '';
  const sb = document.getElementById('reviewSubmitBtn'); if (sb) { sb.disabled = false; sb.style.display = ''; }
  rvSetError('');
  document.getElementById('reviewFormOverlay').classList.add('open');
}
// 매장 상세(기존 매장)에서 후기 등록 — 매장 이미 선택됨, 매장명 검색 숨김
function openReviewForm(placeId) {
  if (!currentUser) { openLoginSheet(); return; }
  _reviewFormPlaceId = placeId;
  _reviewFormNewPlace = null;
  _reviewAfterSubmit = null;
  document.getElementById('rvStoreGroup').hidden = true;
  rvShowUrlStep(true);                                   // 기존 매장 → URL 바로
  rvOpenFormBase();
}
// 커뮤니티 '후기등록' 버튼 — 매장명 검색부터(URL은 선택 후 노출)
function openReviewRegister(afterSubmit) {
  if (!currentUser) { openLoginSheet(); return; }
  _reviewFormPlaceId = null;
  _reviewFormNewPlace = null;
  _reviewAfterSubmit = afterSubmit || null;
  document.getElementById('rvStoreGroup').hidden = false;
  document.getElementById('rvStoreSearch').value = '';
  document.getElementById('rvStoreResults').innerHTML = '';
  rvShowUrlStep(false);                                  // 매장 선택 전엔 URL 숨김
  rvOpenFormBase();
}
// 홈 검색핀 말풍선 '후기등록' — 매장 미리 선택(신규 매장 후보)
function openReviewRegisterForPlace(place, afterSubmit) {
  if (!currentUser) { openLoginSheet(); return; }
  _reviewFormPlaceId = place.id || null;
  _reviewFormNewPlace = place.id ? null : { name: place.name, address: place.address || '', lat: place.lat, lng: place.lng, naverCategory: place.category || '' };
  _reviewAfterSubmit = afterSubmit || null;
  document.getElementById('rvStoreGroup').hidden = false;
  document.getElementById('rvStoreSearch').value = place.name || '';
  rvRenderSelected({ name: place.name, address: place.address || '' });
  rvShowUrlStep(true);                                   // 선택된 상태 → URL 노출
  rvOpenFormBase();
}
function closeReviewForm() {
  // 추천 게이트 경유로 열렸으면(상세가 내려가 있음) 닫을 때 상세 복원 — 아니면 no-op(_recReturnDetail=false).
  closeSheetSlide('reviewFormOverlay', () => { resetModalScroll('reviewFormOverlay'); _raiseDetailSheetAfterRec(); });
}
// URL/힌트/등록버튼은 매장 선택 후에만 노출(디자인). off면 등록 footer도 숨김.
function rvShowUrlStep(on) {
  const g = document.getElementById('reviewUrlGroup'); if (g) g.hidden = !on;
  const h = document.getElementById('reviewUrlHint'); if (h) h.hidden = !on;
  const ov = document.getElementById('reviewFormOverlay'); if (ov) ov.classList.toggle('rv-url-off', !on);
  if (!on) {
    _reviewValidated = false;
    const u = document.getElementById('reviewUrl'); if (u) u.value = '';
    document.getElementById('reviewPreview').innerHTML = '';
    rvSetError('');
  }
}
// 선택된 매장 = 연파랑 박스 + 파란 체크(디자인 1758:50009)
function rvRenderSelected(store) {
  const box = document.getElementById('rvStoreResults');
  if (!box) return;
  box.innerHTML = `<div class="rv-selected-box">
    <div class="rv-selected-text">
      <p class="rv-selected-name">${rvEsc(store.name)}</p>
      <p class="rv-selected-addr">${rvEsc(store.address || '')}</p>
    </div>
    <svg class="rv-selected-check" width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M5 12.5L10 17.5L19 7" stroke="#006cff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </div>`;
}
// 제보하기와 동일: 우리 DB 매장(in-memory places) 우선 → 네이버 결과 → 더보기(10개 단위) 페이지네이션
let _rvNaverResults = [], _rvQuery = '', _rvVisibleCount = 10;
const RV_PAGE_SIZE = 10;
async function rvSearchStores() {
  const q = document.getElementById('rvStoreSearch').value.trim();
  const box = document.getElementById('rvStoreResults');
  _reviewFormPlaceId = null; _reviewFormNewPlace = null;
  rvShowUrlStep(false);
  if (!q) { box.innerHTML = ''; return; }
  _rvQuery = q; _rvNaverResults = []; _rvVisibleCount = RV_PAGE_SIZE;
  box.innerHTML = '<div class="search-hint">검색 중…</div>';
  // 우리 DB 전체(죽은 매장 포함) + 네이버(신규 매장) 병렬 조회.
  // DB를 먼저 보므로 네이버 쿼터가 죽어도(search-place 502) 등록된 매장은 검색됨 — 메인 검색과 동일 원칙.
  const [dbRows, naverRows] = await Promise.all([
    fetch('/api/places?q=' + encodeURIComponent(q)).then(r => r.ok ? r.json() : []).catch(() => []),
    fetch('/api/search-place?query=' + encodeURIComponent(q)).then(r => r.ok ? r.json() : []).catch(() => [])
  ]);
  if (Array.isArray(dbRows)) {
    for (const r of dbRows) if (r && r.id != null && !places.some(p => p.id === r.id)) places.push(r);
  }
  _rvNaverResults = Array.isArray(naverRows) ? naverRows : [];
  rvRenderResults();
}
// DB 매장(기존) + 네이버(신규) 통합 렌더(.place-result-item), 더보기 포함
function rvRenderResults() {
  const box = document.getElementById('rvStoreResults');
  if (!box) return;
  const normalize = s => String(s || '').replace(/\s/g, '').toLowerCase();
  const nq = normalize(_rvQuery);
  const existing = (typeof places !== 'undefined' ? places : []).filter(p => {
    const np = normalize(p.name); return nq && (np.includes(nq) || nq.includes(np));
  });
  // 같은 매장이 DB(existing)와 네이버 양쪽에 있으면 네이버 쪽 중복 제거(이름 일치).
  const existNames = new Set(existing.map(p => normalize(p.name)));
  const naver = (Array.isArray(_rvNaverResults) ? _rvNaverResults : []).filter(item => !existNames.has(normalize(item.name)));
  const combined = [
    ...existing.map(p => ({ type: 'existing', place: p })),
    ...naver.map((item, i) => ({ type: 'naver', item, index: i }))
  ];
  if (!combined.length) { box.innerHTML = `<div class="search-hint error">검색 결과가 없어요. 지역을 함께 입력해보세요 (예: ${rvEsc(_rvQuery)} 강남)</div>`; return; }
  const rows = combined.slice(0, _rvVisibleCount).map(e => {
    if (e.type === 'existing') {
      const p = e.place;
      return `<div class="place-result-item" onclick="rvPickExisting(${p.id})"><div class="place-result-info"><div class="place-result-name">${rvEsc(p.name)}</div><div class="place-result-addr">${rvEsc(p.address || '')}</div></div><span class="place-result-check">✓</span></div>`;
    }
    const addr = e.item.roadAddress || e.item.address || '';
    return `<div class="place-result-item" onclick="rvPickNaver(${e.index})"><div class="place-result-info"><div class="place-result-name">${rvEsc(e.item.name)}</div><div class="place-result-addr">${rvEsc(addr)}</div></div><span class="place-result-check">✓</span></div>`;
  }).join('');
  const more = combined.length > _rvVisibleCount
    ? `<div class="place-result-more-wrap"><div class="place-result-more" onclick="rvLoadMore()">더보기</div></div>` : '';
  // 네이버는 최대 5개만 반환 → 흔한 이름은 특정 지점이 묻힘. 지역 붙여 검색 유도(예: 몽상 구로).
  const hint = `<div class="search-hint rv-region-hint">찾는 지점이 없으면 지역을 함께 입력해보세요 (예: ${rvEsc(_rvQuery)} 강남)</div>`;
  box.innerHTML = rows + more + hint;
}
function rvLoadMore() { _rvVisibleCount += RV_PAGE_SIZE; rvRenderResults(); }
// 기존 DB 매장 선택 → placeId(기존, 좌표 지오코딩 불필요) + 선택 박스 + URL
function rvPickExisting(placeId) {
  const p = (typeof places !== 'undefined' ? places : []).find(x => x.id === placeId);
  if (!p) return;
  _reviewFormPlaceId = placeId; _reviewFormNewPlace = null;
  rvRenderSelected({ name: p.name, address: p.address || '' });
  rvShowUrlStep(true);
  setTimeout(() => { const u = document.getElementById('reviewUrl'); if (u) u.focus(); }, 0);
}
// 네이버 결과 선택 → 주소 지오코딩 → 신규 매장 후보(newPlace) + 선택 박스 + URL
async function rvPickNaver(index) {
  const it = (Array.isArray(_rvNaverResults) ? _rvNaverResults : [])[index];
  if (!it) return;
  const box = document.getElementById('rvStoreResults');
  box.innerHTML = '<div class="search-hint">위치 확인 중…</div>';
  const addr = it.roadAddress || it.address || it.name;
  try {
    const coord = await new Promise((resolve) => {
      if (!(naver && naver.maps && naver.maps.Service)) return resolve(null);
      naver.maps.Service.geocode({ query: addr }, (status, response) => {
        if (status === naver.maps.Service.Status.OK && response.v2.addresses && response.v2.addresses[0]) {
          const a = response.v2.addresses[0];
          resolve({ lat: Number(a.y), lng: Number(a.x) });
        } else resolve(null);
      });
    });
    if (!coord) { rvRenderResults(); rvSetError('위치를 확인하지 못했어요. 다른 매장을 선택해주세요.'); return; }
    _reviewFormPlaceId = null;
    _reviewFormNewPlace = { name: it.name, address: addr, lat: coord.lat, lng: coord.lng, naverCategory: it.category || '' };
    rvRenderSelected({ name: it.name, address: addr });
    rvShowUrlStep(true);
    setTimeout(() => { const u = document.getElementById('reviewUrl'); if (u) u.focus(); }, 0);
  } catch (e) { rvRenderResults(); }
}
// validate/create에 보낼 매장 식별 payload
function rvStorePayload() {
  if (_reviewFormPlaceId) return { placeId: _reviewFormPlaceId };
  if (_reviewFormNewPlace) return { newPlace: _reviewFormNewPlace, placeName: _reviewFormNewPlace.name };
  return null;
}
async function validateReviewUrl() {
  const store = rvStorePayload();
  if (!store) { rvSetError('매장을 먼저 선택해주세요.'); return; }
  const url = document.getElementById('reviewUrl').value.trim();
  const preview = document.getElementById('reviewPreview');
  rvSetError('');
  if (!url) { rvSetError('URL을 입력해주세요.'); return; }
  preview.innerHTML = '<div class="rv-loading">검증 중…</div>';
  _reviewValidated = false;
  try {
    const res = await fetch('/api/places?reviews=validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ url }, { placeId: store.placeId, placeName: store.placeName }))
    });
    const data = await res.json();
    if (!data.ok) { preview.innerHTML = ''; rvSetError(data.reason || data.error || '검증에 실패했어요.'); return; }
    const previewAuthor = (currentUser && currentUser.nickname) || data.data.author;
    preview.innerHTML = `<p class="rv-preview-label">이 후기로 등록할까요?</p>` + reviewCardHtml(Object.assign({ likeCount: 0, liked: false, createdAt: '' }, data.data, { author: previewAuthor }), true);
    _reviewValidated = true;
  } catch (e) { preview.innerHTML = ''; rvSetError('검증 중 오류가 발생했어요.'); }
}
async function submitReview() {
  const store = rvStorePayload();
  if (!store) { rvSetError('매장을 먼저 선택해주세요.'); return; }
  if (!_reviewValidated) { validateReviewUrl(); return; }
  const url = document.getElementById('reviewUrl').value.trim();
  const btn = document.getElementById('reviewSubmitBtn');
  btn.disabled = true;
  try {
    const res = await fetch('/api/places?reviews=create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ url }, store.placeId ? { placeId: store.placeId } : { newPlace: store.newPlace }))
    });
    if (res.status === 401) { btn.disabled = false; openLoginSheet(); return; }
    const data = await res.json();
    if (!res.ok) { rvSetError(data.error || data.reason || '등록에 실패했어요.'); btn.disabled = false; return; }
    closeReviewForm();
    showToast('후기가 등록되었어요!');
    // 후기 등록 직후 그 매장 핀을 지도에 즉시 노출(지도 `?map=1` CDN 캐시 최대 1h 기다리지 않게 — 제보 등록과 동일 패턴).
    //  신규 매장은 store.newPlace 좌표로 추가, 기존 매장은 메모리에 있으면 hasReview만 세팅. 없으면 캐시 갱신 때 자연 노출.
    try {
      const pid = data.placeId || store.placeId;
      if (pid) {
        let p = places.find(x => x.id === pid);
        if (!p && store.newPlace && isFinite(Number(store.newPlace.lat)) && isFinite(Number(store.newPlace.lng))) {
          p = { id: pid, name: store.newPlace.name, address: store.newPlace.address || '', lat: Number(store.newPlace.lat), lng: Number(store.newPlace.lng), category: store.newPlace.category || store.newPlace.naverCategory || '기타', hidden: false };
          places.push(p);
        }
        if (p) { p.hasReview = true; invalidateActiveCache(); if (typeof renderAll === 'function') renderAll(); }
        delete _reviewCountCache[pid];   // 새 후기 반영 위해 탭 건수 캐시 무효화(열려있으면 아래 loadReviews가 갱신)
      }
    } catch (e) {}
    if (_reviewFormPlaceId && _detailPlaceId === _reviewFormPlaceId) {
      _reviewLoaded = true;
      switchDetailTab(_reviewFormPlaceId, 'review');
      loadReviews(_reviewFormPlaceId);
    }
    if (typeof _reviewAfterSubmit === 'function') { try { _reviewAfterSubmit(); } catch (e) {} }
    // 후기 등록 직후 '이 매장 추천' 유도(단건 등록 전용 — 블로그 배치는 자체 인라인 추천). 후기 썼으니 게이트 없이 바로.
    //  이미 추천한 매장이면 생략. 추천 유도를 띄웠으면 앱 평점 요청은 이번엔 건너뜀(시트 2개 겹침 방지).
    const recPid = data.placeId || store.placeId;
    // 방금 후기를 썼으니 추천 자격 생김 → _recData가 이미 로드돼 있으면 hasReview stale(false) 때문에
    //  추천 시 게이트로 잘못 빠지지 않게 true로 갱신(없으면 openRecommendSheet가 서버에서 fresh 로드).
    if (recPid && _recData[recPid]) { _recData[recPid].mine = Object.assign({}, _recData[recPid].mine, { hasReview: true }); }
    const alreadyRec = !!(recPid && _recData[recPid] && _recData[recPid].mine && _recData[recPid].mine.recommended);
    if (recPid && !alreadyRec && typeof openRecommendSheet === 'function') {
      setTimeout(function () {
        showAlert('방금 다녀온 곳, 추천해볼래요?', '좋았던 점만 콕 골라주면 다른 리뷰어에게 도움이 돼요 👍', {
          header: '매장 추천', twoButton: true, cancelText: '나중에', confirmText: '👍 추천하기',
          onConfirm: function () { openRecommendSheet(recPid); }
        });
      }, 700);
    } else {
      // 후기 등록 완료(만족도 최고 순간) → 앱 평점 요청(1회성·앱만·스누즈). 토스트·폼닫힘 뒤에 뜨도록 지연.
      setTimeout(function () { try { maybePromptAppRate(); } catch (e) {} }, 1300);
    }
  } catch (e) { rvSetError('등록 중 오류가 발생했어요.'); btn.disabled = false; }
}

// ===== 사이드바 렌더 =====
const CHANNEL_ICONS = {
  '블로그': 'image/ic_naver_blog_20.png',
  '클립': 'image/ic_clip_20.png',
  '인스타그램': 'image/ic_instagram_20.png',
  '릴스': 'image/ic_reels_20.png',
  '유튜브': 'image/ic_youtube_20.png',
};

// 같은 마감일(D-day) 그룹 안에서 섞어 노출하기 위한 장소별 안정 난수.
// 페이지 로드마다 새로 생성 → 방문할 때마다 순서가 바뀌되, 세션 중엔 고정(지도 이동에도 안 튐).
// 배치 등록(강남맛집 N건 → 디너의여왕 N건)으로 같은 플랫폼이 뭉치는 것을 방지.
const _placeShuffleKey = new Map();
function placeShuffleKey(id) {
  if (!_placeShuffleKey.has(id)) _placeShuffleKey.set(id, Math.random());
  return _placeShuffleKey.get(id);
}

// 장소별 활성 캠페인 중 가장 이른 마감일(상시·모집없음=Infinity). 홈/즐겨찾기 사이드바 정렬 공용.
function earliestDeadlineOf(p) {
  return getActiveCampaigns(p.id).reduce((min, c) => {
    const d = deadlineToUTC(c.deadline);
    return d < min ? d : min;
  }, Infinity);
}

// 매장 대표 썸네일 HTML — place.thumbnail(향후 백엔드: 활성 캠페인/후기 썸네일) 있으면 핫링크(no-referrer),
//  없거나 로드 실패 시 카테고리 기본 타일(image/thumb_cat_<slug>.svg)로 폴백. cls로 크기 지정.
function placeThumbHtml(place, cls) {
  const slug = CAT_ICON_SLUG[place.category] || 'etc';
  const fallback = `image/thumb_cat_${slug}.svg`;
  const url = place.thumbnail || fallback;
  return `<div class="${cls}"><img src="${url}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${fallback}'"></div>`;
}

// 사이드바 카드 1개(홈·즐겨찾기 공용) — 썸네일·매장명·채널아이콘·★·주소·캠페인 행(없으면 '모집 없음').
function sidebarItemHtml(place) {
  const active = getActiveCampaigns(place.id);
  // 채널 아이콘 (중복 제거, 16px)
  const channels = [...new Set(active.flatMap(c => c.channels))];
  const channelIconsHtml = channels.map(ch =>
    CHANNEL_ICONS[ch] ? `<img src="${CHANNEL_ICONS[ch]}" width="16" height="16" alt="${ch}">` : ''
  ).join('');
  // 캠페인 행들
  // 즐겨찾기 모드 + 운영자(개짜장) 미리보기 한정: 각 협찬 행에 '신청 ›'(원본 플랫폼 신청 페이지로 바로 이동).
  //  AI 비서가 즐겨찾기 화면을 읽을 때 신청 링크를 행마다 명확히 집게 하는 목적(테스트 단계라 운영자만).
  const showApply = _favMode && isOperator();
  const campaignsHtml = active.map(c => {
    const color = getPlatformColor(c.platform);
    const dl = getDeadlineText(c.deadline);
    const ddayHtml = dl ? `<span class="sb-dday ${dl.urgent ? 'urgent' : ''}">${dl.text}</span>` : '';
    // 플랫폼 원형 아이콘(에셋 있으면) → 없으면 기존 텍스트 태그 폴백
    const slug = PLATFORM_SLUG[c.platform];
    const platHtml = slug
      ? `<img class="sb-plat-ic" src="image/pin_plat_${slug}.png" width="24" height="24" alt="${c.platform}">`
      : `<span class="sb-platform-tag" style="background:${color}29;color:${color}">${c.platform}</span>`;
    const applyHtml = (showApply && c.link)
      ? `<a class="sb-apply" href="${String(c.link).replace(/"/g, '%22')}" onclick="event.stopPropagation(); openExternal(this.href); return false;">신청<svg class="sb-apply-arrow" width="6" height="10" viewBox="0 0 6 10" fill="none" aria-hidden="true"><path d="M1 1L5 5L1 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></a>`
      : '';
    return `
      <div class="sb-campaign${applyHtml ? ' has-apply' : ''}">
        ${platHtml}
        <span class="sb-content">${c.content}</span>
        ${ddayHtml}
        ${applyHtml}
      </div>`;
  }).join('');
  // 활성 캠페인 없는 즐겨찾기 매장 → '모집 없음'
  const bodyHtml = active.length ? campaignsHtml : '<div class="sb-campaign"><span class="sb-noactive">모집 없음</span></div>';
  return `
    <div class="sb-item" data-pid="${place.id}" onclick="focusPlace(${place.id})">
      <div class="sb-inner">
        ${placeThumbHtml(place, 'sb-thumb')}
        <div class="sb-body">
          <div class="sb-row-name">
            <span class="sb-name">${place.name}</span>
            <div class="sb-channels">${channelIconsHtml}</div>
            ${favStarHtml(place.id)}
          </div>
          <div class="sb-address">${place.address}</div>
          ${bodyHtml}
        </div>
      </div>
    </div>`;
}

// 운영자(개짜장) 식별 — 공개 전 기능을 본인에게만 미리보기 노출할 때 쓰는 공용 가드.
function isOperator() {
  return !!(currentUser && (currentUser.id === 12 || currentUser.nickname === '개짜장'));
}
// auth 확정(/api/auth/me 왕복) 전에도 운영자 광고구좌를 리스트와 '동시에' 뜨게 하는 낙관적 판정.
//  확정 후엔 실제값, 그 전엔 지난 방문에 저장한 캐시(mh_bi_auth.op) 사용 → refreshAuthUI가 확정값으로 보정(불일치 시 재렌더).
function isOperatorOptimistic() {
  if (_authChecked || isOperator()) return isOperator();
  try { return !!(biAuthCache() || {}).op; } catch (e) { return false; }
}
// 광고 구좌 배너. 어드민 '배너 설정'에서 등록·관리(ad_banners) + 구좌별 노출방식(ad_slot_config.mode):
//  random=접속마다 1개 랜덤(세션 고정) / single=1개 고정 / multiple=정렬 순서대로 플립 자동순환.
let _adPick = {};   // random: 세션 내 구좌별 고정
let _adFlip = {};   // multiple: 구좌별 {idx, timer}
let _adFlipOrder = {};  // multiple: 구좌별 셔플된 순서(세션 고정). 배너 구성(id 목록)이 바뀌면 재셔플.
// 플립 순환 순서를 '랜덤형'으로 — 세션마다 한 번 셔플(세션 중엔 고정이라 재렌더에도 안 튐).
function flipItems(slot) {
  const { items } = adSlotData(slot);
  const sig = items.map(b => b.id).join(',');
  const cached = _adFlipOrder[slot];
  if (cached && cached.sig === sig) return cached.items;
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  _adFlipOrder[slot] = { sig, items: arr };
  return arr;
}
function adSlotData(slot) {  // 신규 {mode,items} + 구버전 배열 하위호환
  const s = (adBanners && adBanners[slot]) || {};
  if (Array.isArray(s)) return { mode: 'random', items: s };
  return { mode: s.mode || 'random', items: s.items || [] };
}
function pickAdBanner(slot) {
  const { items } = adSlotData(slot);
  if (!items.length) return null;
  if (_adPick[slot] && items.some(b => b.id === _adPick[slot].id)) return _adPick[slot];
  _adPick[slot] = items[Math.floor(Math.random() * items.length)];
  return _adPick[slot];
}
function _adOnclick(b) { return `trackAdClick(${b.id})` + (b.linkUrl ? `;openExternal('${String(b.linkUrl).replace(/'/g, "\\'")}')` : ''); }
function _adDivHtml(slot, cls, b, extraCls) {
  if (!b || !b.imageUrl) return '';
  return `<div class="${cls}${extraCls ? ' ' + extraCls : ''}" data-slot="${slot}" data-ad-id="${b.id}" onclick="${_adOnclick(b)}"><img class="ad-slot-full" src="${b.imageUrl}" alt="광고" loading="lazy"></div>`;
}
const AD_FLAP_N = 10;        // 복수형: 가로 배너 분할 수(세로 조각)
const AD_FLAP_STAGGER = 48;  // 조각 간 지연(좌→우 순차)
// 레이어 reveal(collapse 방식): 정지 땐 통이미지(bg) 1장만 — 3D 조각 레이어가 0개라 좌측 1px seam·끝날 때 미세 확대가 원천 불가.
//  순환 시작 때만 현재 배너를 N조각(.ad-flap-top 오버레이)으로 만들어 좌→우로 좌우(rotateY) 넘겨 밑의 다음 배너(bg)를 드러내고, 끝나면 조각을 제거(통이미지로 복귀). 회전 조각엔 그림자로 입체감.
function _adFlapHtml(slot, cls, cur) {
  return `<div class="${cls} ad-flap-outer" data-slot="${slot}" data-ad-id="${cur.id}" onclick="${_adOnclick(cur)}"><div class="ad-flap-wrap"><img class="ad-flap-bg" src="${cur.imageUrl}" alt=""></div></div>`;
}
function adSlotBannerHtml(slot, cls) {
  const { mode, items } = adSlotData(slot);
  if (!items.length) return '';
  setTimeout(observeAdSlots, 0);   // 렌더 직후 DOM에 삽입된 광고 요소를 노출 관찰 대상으로 등록
  if (mode === 'multiple' && items.length > 1) {
    const order = flipItems(slot);            // 랜덤 셔플된 순서(세션 고정)로 순환
    const st = _adFlip[slot] || (_adFlip[slot] = { idx: 0, timer: null });
    if (st.idx >= order.length) st.idx = 0;
    setTimeout(() => ensureAdFlip(slot), 0);   // 캐스케이드 순환 타이머 확보(이미 돌면 무시)
    return _adFlapHtml(slot, cls, order[st.idx]);
  }
  if (mode === 'single') return _adDivHtml(slot, cls, items[0]);   // 1개 고정
  return _adDivHtml(slot, cls, pickAdBanner(slot));                // random
}
function ensureAdFlip(slot) {
  const st = _adFlip[slot]; if (!st || st.timer) return;
  st.timer = setInterval(() => {
    const items = flipItems(slot);   // 셔플된 순서로 순환(랜덤형)
    if (!items || items.length < 2) { clearInterval(st.timer); st.timer = null; return; }
    const outer = document.querySelector('.ad-flap-outer[data-slot="' + slot + '"]');
    if (!outer) return;
    const wrap = outer.querySelector('.ad-flap-wrap'), bg = outer.querySelector('.ad-flap-bg');
    if (!wrap || !bg) return;
    if (wrap.querySelector('.ad-flap-top')) return;   // 이전 사이클 전환 진행 중이면 이번 틱은 건너뜀
    if (st.idx >= items.length) st.idx = 0;
    const N = AD_FLAP_N, next = (st.idx + 1) % items.length, nextB = items[next], curSrc = items[st.idx].imageUrl;
    // 현재 배너를 N조각 오버레이로 만들어 bg 위에 올림(정지 땐 없던 레이어를 전환 때만 생성)
    let cols = '';
    for (let i = 0; i < N; i++) cols += `<span class="ad-flap" style="width:${100 / N}%;--i:${i}"><img class="ad-flap-img" src="${curSrc}" alt=""><span class="ad-flap-shade"></span></span>`;
    const top = document.createElement('div');
    top.className = 'ad-flap-top'; top.style.setProperty('--adn', N); top.innerHTML = cols;
    wrap.appendChild(top);
    bg.src = nextB.imageUrl;   // 밑에 다음 배너를 깔고(위 조각이 아직 덮어 안 보임) 위 조각을 좌→우로 날려(rotateY) next를 드러냄
    const flaps = top.querySelectorAll('.ad-flap');
    flaps.forEach((f, i) => setTimeout(() => { if (document.body.contains(f)) f.classList.add('ad-flap-go'); }, i * AD_FLAP_STAGGER));
    // 전부 날아간 뒤: 조각 오버레이를 통째로 제거 → bg(next) 통이미지 1장만 남아 정지(3D 레이어 0개=seam·확대 없음)
    setTimeout(() => {
      top.remove();
      if (document.body.contains(outer)) { outer.setAttribute('onclick', _adOnclick(nextB)); outer.setAttribute('data-ad-id', nextB.id); }
      st.idx = next;
      if (_adSlotVisible[slot]) trackAdView(nextB.id);   // 뷰포트 안에서 플립됐을 때만 새 배너 노출 집계
    }, flaps.length * AD_FLAP_STAGGER + 240);
  }, 3800);
}
// 홈 '모집 중인 체험' 리스트 광고 구좌. 커뮤니티 후기 피드 광고 구좌.
function adSlotHomeHtml() { return adSlotBannerHtml('home', 'ad-slot'); }
function adSlotFeedHtml() { return adSlotBannerHtml('feed', 'ad-slot-feed'); }
// 광고 배너 클릭 집계(배너 id별 누적, fire-and-forget, 운영자 집IP는 서버에서 제외).
function trackAdClick(id) {
  try { fetch('/api/banners?ad=click&id=' + encodeURIComponent(id), { method: 'POST', keepalive: true }).catch(function () {}); } catch (e) {}
}
// 광고 배너 노출 집계(CTR용). 세션당 배너별 1회만 전송(_adViewed) → view_count=유니크 세션 노출. 운영자 집IP는 서버 제외.
const _adViewed = new Set();
const _adSlotVisible = {};   // slot → 현재 뷰포트 안인지(플립이 뷰 안일 때만 새 배너 노출 집계)
function trackAdView(id) {
  id = Number(id);
  if (!id || _adViewed.has(id)) return;
  _adViewed.add(id);
  try { fetch('/api/banners?ad=view&id=' + encodeURIComponent(id), { method: 'POST', keepalive: true }).catch(function () {}); } catch (e) {}
}
let _adViewObserver = null;
function observeAdSlots() {
  if (!('IntersectionObserver' in window)) return;
  if (!_adViewObserver) {
    _adViewObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        const el = en.target, slot = el.getAttribute('data-slot');
        if (slot) _adSlotVisible[slot] = en.isIntersecting;
        if (en.isIntersecting) trackAdView(el.getAttribute('data-ad-id'));  // 보이는 순간 현재 배너 노출 1회
      });
    }, { threshold: 0.5 });  // 50% 이상 보일 때 노출로 집계
  }
  _adViewObserver.disconnect();
  document.querySelectorAll('.ad-slot[data-ad-id], .ad-slot-feed[data-ad-id], .ad-flap-outer[data-ad-id]').forEach(function (el) { _adViewObserver.observe(el); });
}
function renderSidebar() {
  const list = document.getElementById('campaignList');
  const countEl = document.getElementById('campaignCount');
  // PC 즐겨찾기 모드: 지도·사이드바를 내 즐겨찾기로 스코프(stale/뷰포트 로직과 독립).
  if (_favMode) { renderFavSidebar(list, countEl); return; }
  // 어떤 경로로든 리스트를 그리면 현재 뷰와 동기화된 상태 → stale 해제.
  setSidebarStale(false);

  // 저줌(전국·광역)에선 캠페인을 뷰포트로 안 받아 목록이 어차피 비어 '확대 안내'만 뜬다.
  //  → 2만+ 매장을 훑는 비싼 뷰포트 필터를 아예 건너뛰어 전국뷰(완전 아웃) 버벅임을 막는다(이 필터가 병목).
  if (map && typeof map.getZoom === 'function' && map.getZoom() < CAMPAIGN_MIN_ZOOM) {
    _sbRenderedBounds = null;
    countEl.textContent = totalActiveCount ? totalActiveCount.toLocaleString() : '';
    list.innerHTML = `
      <div class="empty-state">
        <img src="image/img_list_80.png" alt="" class="empty-img">
        <p>지도를 확대하면<br>이 지역의 협찬이 보여요.</p>
      </div>`;
    return;
  }

  // 뷰포트 필터: naver hasLatLng + LatLng 객체 할당(매장마다)은 무거워 → 경계값 숫자 비교로 경량화.
  const b = (map && map.getBounds) ? map.getBounds() : null;
  let visiblePlaces = places;
  if (b && b.getSW && b.getNE) {
    const sw = b.getSW(), ne = b.getNE();
    const minLat = sw.lat(), maxLat = ne.lat(), minLng = sw.lng(), maxLng = ne.lng();
    visiblePlaces = places.filter(p => p.lat >= minLat && p.lat <= maxLat && p.lng >= minLng && p.lng <= maxLng);
    _sbRenderedBounds = { minLat, maxLat, minLng, maxLng };   // 이 경계로 리스트를 그림 → 이후 지도 이동 감지 기준
  } else {
    _sbRenderedBounds = null;
  }

  // 마감임박순: 장소별 활성 캠페인 중 가장 이른 마감일 오름차순(상시=Infinity는 맨 아래).
  // 마감일 동률이면 세션마다 무작위로 섞어 노출(같은 플랫폼 배치가 뭉치지 않게, 고정 편중 방지).
  const activePlaces = visiblePlaces.filter(p => hasActiveCampaign(p.id) && matchesCategoryFilter(p) && matchesPlatformFilter(p) && matchesNameFilter(p) && matchesRegionFilter(p) && matchesSearchCatFilter(p));
  // 가장 이른 마감일을 장소별로 1회만 계산(메모) → sort 비교마다 재계산(O(N log N)회) 방지.
  const _ed = new Map();
  for (const p of activePlaces) _ed.set(p.id, earliestDeadlineOf(p));
  activePlaces.sort((a, b) => {
    const da = _ed.get(a.id), db = _ed.get(b.id);
    if (da !== db) return da - db;
    return placeShuffleKey(a.id) - placeShuffleKey(b.id);
  });
  countEl.textContent = activePlaces.length;

  if (activePlaces.length === 0) {
    // 캠페인 타일이 이 뷰로 아직 로드 전(초기/팬 직후)이면 '없어요' 대신 로딩 표시 → 빈 상태 깜빡임 방지.
    // 타일을 다 받았는데도 0이면 진짜 빈 지역 → 안내 문구 노출.
    const vb = viewBoundsWithMargin(0.4);
    const tilesLoaded = vb ? _campaignTilesFor(vb).every(k => _loadedTiles.has(k)) : true;
    if (!tilesLoaded) {
      list.innerHTML = '<div class="sidebar-loading"></div>';
      return;
    }
    list.innerHTML = `
      <div class="empty-state">
        <img src="image/img_list_80.png" alt="" class="empty-img">
        <p>이 지역엔 모집 중인 협찬이 없어요.<br>지도를 옮겨 다른 지역을 둘러보세요.</p>
      </div>`;
    return;
  }

  const noticeHtml = '<div class="sidebar-notice">모집 일정·조건·내용은 변경될 수 있어요. 신청 전 <strong>해당 플랫폼에서 최신 정보를 꼭 확인</strong>해 주세요.</div>';
  // 광고 구좌: '모집 중인 체험' 리스트 3번째 항목 아래에 배너 1개. 3개 미만이면 미노출.
  //  실유저 공개(2026-11-14) — 기존 운영자(isOperatorOptimistic) 전용 미리보기 게이트 해제. PC·모바일 공통 노출.
  const showAd = true;
  const itemsHtml = activePlaces.map((p, i) => {
    const h = sidebarItemHtml(p);
    return (showAd && i === 2) ? h + adSlotHomeHtml() : h;
  }).join('');
  list.innerHTML = noticeHtml + itemsHtml;
  updateSidebarListFade();
}

// 바텀시트 리스트: 스크롤 위치에 따라 위/아래 화이트 페이드(마스크)를 조건부 적용.
// 맨 위면 위 페이드 없음, 맨 아래면 아래 페이드 없음 → 스크롤 가능한 방향에만 페이드가 생김.
let _lastFadeGradient = null;
function updateSidebarListFade() {
  const list = document.getElementById('campaignList');
  if (!list) return;
  if (!isMobileView()) {
    if (_lastFadeGradient !== '') { list.style.webkitMaskImage = ''; list.style.maskImage = ''; _lastFadeGradient = ''; }
    return;
  }
  const atTop = list.scrollTop <= 4;
  const topStop = atTop ? '0px' : '16px';
  // 상단 페이드만 유지(스크롤 내려가면 위가 흐려짐). 하단 페이드는 제거(원우님 요청) → 바닥은 #000 100%로 불투명.
  const g = `linear-gradient(to bottom, transparent 0, #000 ${topStop}, #000 100%)`;
  // 값이 실제로 바뀔 때만(맨위/맨아래 경계 넘을 때) 설정. 중간 스크롤 중엔 g가 동일 → 마스크 재설정 안 함
  // → 마스크 걸린 스크롤 컨테이너의 매 프레임 재합성(드르륵) 제거.
  if (g === _lastFadeGradient) return;
  _lastFadeGradient = g;
  list.style.webkitMaskImage = g;
  list.style.maskImage = g;
}

// 현재위치 조회 통합: 앱은 Capacitor Geolocation(네이티브), 웹은 navigator.geolocation.
// 둘 다 {lat, lng}로 resolve → 이후 지도 이동 동작은 웹/앱 동일.
function getGeoPosition() {
  // enableHighAccuracy:true → 안드로이드가 GPS(FINE)를 사용해 정확도↑(아이폰 수준). false면 네트워크(WiFi·기지국)
  //  위치라 안드로이드에서 수백 m~km 오차가 났음. maximumAge를 짧게 둬 오래된 저정밀 캐시 재사용도 방지.
  const geoOpts = { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 };
  const G = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Geolocation;
  if (isNativeApp() && G) {
    return G.getCurrentPosition(geoOpts)
      .then(p => ({ lat: p.coords.latitude, lng: p.coords.longitude }));
  }
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('geolocation unavailable')); return; }
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      err => reject(err),
      geoOpts
    );
  });
}
// 지도 가운데 로딩 스피너(GPS 획득 등 몇 초 걸리는 작업 중). 중복 호출 안전.
function showCenterLoading() {
  if (document.getElementById('centerLoading')) return;
  const el = document.createElement('div');
  el.id = 'centerLoading';
  el.className = 'center-loading';
  el.innerHTML = '<div class="center-loading-box"><span class="center-loading-spinner"></span></div>';
  document.body.appendChild(el);
}
function hideCenterLoading() {
  const el = document.getElementById('centerLoading');
  if (el) el.remove();
}
// 신규 가입 유입경로 판정 전, 메인 지도 클릭을 막는 블록 오버레이(흰 배경+스피너). heard(z2000)보다 위(2500)라
//  판정 시 반드시 hideSignupGateBlock으로 제거해야 heard가 보인다(제거+openHeardFrom은 같은 동기 블록이라 깜빡임 없음).
function showSignupGateBlock() {
  if (document.getElementById('signupGateBlock')) return;
  const el = document.createElement('div');
  el.id = 'signupGateBlock';
  el.style.cssText = 'position:fixed;inset:0;z-index:2500;background:#fff;display:flex;align-items:center;justify-content:center';
  el.innerHTML = '<div class="center-loading-box"><span class="center-loading-spinner"></span></div>';
  document.body.appendChild(el);
}
function hideSignupGateBlock() {
  const el = document.getElementById('signupGateBlock');
  if (el) el.remove();
}
function moveToMyLocation() {
  _suppressInitialLocation = true;  // 사용자 위치이동 시작 → 늦게 오는 초기 위치이동과 충돌 방지
  resetMapSearch();  // 현재 위치 누르면 검색 핀·FAB 제거 + 검색어 리셋
  const btn = document.querySelector('.btn-my-location');
  if (btn) { btn.style.opacity = '0.4'; btn.disabled = true; }
  showCenterLoading();  // GPS 획득이 몇 초 걸려 무반응처럼 보이던 것 → 가운데 로딩 표시(정확도 우선, 고정밀 대기)
  const restore = () => { if (btn) { btn.style.opacity = ''; btn.disabled = false; } hideCenterLoading(); };
  getGeoPosition().then(({ lat, lng }) => {   // 고정밀(GPS) — 정확한 위치 1회
    map.setCenter(new naver.maps.LatLng(lat, lng));
    map.setZoom(15);
    showMyLocationMarker(lat, lng);
    restore();
    renderSidebar();
  }).catch(() => { showToast('위치 권한을 허용해주세요'); restore(); });
}

// 백그라운드로 캠페인을 확보한 뒤, 현재 열린 상세(같은 매장)의 '캠페인 pane'만 조용히 교체.
// 후기 pane/활성 탭/스크롤 위치는 건드리지 않아 후기 탭을 보고 있어도 깜빡임이 없음.
function refreshOpenDetailCampaignPane(place) {
  if (_detailPlaceId !== place.id) return;                 // 이미 다른 상세로 넘어감
  // ⚠️ 상세 캠페인 pane이 아직 없으면(시트/카드 오픈 전) 로딩 플래그를 건드리지 않고 그대로 둔다.
  //  (예전엔 여기서 _campaignPaneLoading을 먼저 꺼버려, 정작 pane 생성 시 로딩 대신 '협찬 없음'이 떴다 바뀌던 버그)
  // ⚠️ #rvTabBody id가 PC(인포윈도우/카드)·모바일 시트 양쪽에 중복이라 document.querySelector가 엉뚱한 걸
  //  집을 수 있음 → 열린 상세 컨테이너(모바일=#mobileSheetContent / PC=#pcCard) 안에서만 pane을 찾는다.
  const _root = isMobileView() ? document.getElementById('mobileSheetContent') : document.getElementById('pcCard');
  const livePane = (_root && _root.querySelector('.rv-pane-campaign')) || document.querySelector('#rvTabBody .rv-pane-campaign');
  if (!livePane) return;
  const hasActive = getActiveCampaigns(place.id).length;
  // ⚠️ 캠페인이 아직 메모리에 없으면(0) 아무것도 하지 않는다 → 로딩 스피너/현재 pane 그대로 유지.
  //  (예전엔 캠페인 로드 전 ensurePlaceCampaigns가 skip(loaded)로 즉시 resolve→이 함수가 0인 채 '협찬 없어요'로
  //   바꾸고 로딩을 꺼버림→ 이후 bbox/재ensure로 캠페인 도착 시 다시 캠페인으로 바뀌어 '없어요→캠페인' 깜빡임.)
  //  hasActive>0일 때만 실제 캠페인으로 교체 + 로딩 해제. hasActive=1 매장은 캠페인이 반드시 오므로(서버 일치) 안전.
  if (!hasActive) return;
  if (_campaignPaneLoadingFor === place.id) _campaignPaneLoadingFor = null;  // 캠페인 도착 → 로딩 해제
  const html = (isMobileView()) ? createMobileDetailContent(place) : createInfoContent(place);
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  const freshPane = tmp.querySelector('.rv-pane-campaign');
  // 내용이 같으면 교체 안 함 — 불필요한 innerHTML 교체가 '상세보기' 버튼 DOM을 새로 만들어
  //  열자마자 탭할 때 첫 탭이 유실되던(두 번 눌러야 열리던) 문제 방지.
  if (freshPane && livePane.innerHTML !== freshPane.innerHTML) livePane.innerHTML = freshPane.innerHTML;
  // 캠페인 로드 전에 열려 후기가 기본이 됐던 상세라면(버블 강제 아님), 사용자가 아직 캠페인 탭으로
  // 바꾸지 않았을 때만 캠페인 탭으로 되돌린다(검색으로 화면 밖 매장을 열면 후기부터 뜨던 문제).
  if (_detailReviewByAbsence && _detailTab === 'review') switchDetailTab(place.id, 'campaign');
  _detailReviewByAbsence = false;
}

// PC 사이드바 리스트 '고정 + 새로고침' 상태.
//  - _sbRenderedBounds: 리스트가 마지막으로 렌더된 지도 경계(이후 지도가 움직이면 현재 뷰와 비교해 stale 판정)
//  - _sidebarStale: 지도가 움직여 리스트와 현재 뷰가 달라짐(새로고침 버튼 강조)
//  - _sbSkipStale: 카드 열기용 지도 자동이동(핀↔카드 붙이기)은 stale로 치지 않음(매장 열 때마다 버튼 깜빡임 방지)
let _sbRenderedBounds = null;
let _sidebarStale = false;
let _sbSkipStale = false;
// 지역 검색으로 지도를 옮긴 직후 시간창(ms): 이 동안은 '고정+새로고침(stale)' 대신 사이드바를 자동 갱신한다.
//  (손 패닝은 기존대로 고정; 검색은 유저가 명시적으로 그 지역을 보려는 의도라 리스트가 따라와야 함 — 유저 피드백 2026-11-10)
let _sbSearchMoveUntil = 0;
let _searchLoadingTimer = null;   // 검색 로딩 스피너 안전 해제 타이머

function setSidebarStale(on) {
  _sidebarStale = !!on;
  const btn = document.getElementById('refreshBtn');
  if (btn) btn.classList.toggle('stale', _sidebarStale);
}

// 현재 지도 뷰가 리스트 렌더 당시 경계와 달라졌는지(작은 떨림은 무시)
function _sidebarViewChanged() {
  const b = (map && map.getBounds) ? map.getBounds() : null;
  if (!b || !b.getSW || !_sbRenderedBounds) return false;
  const sw = b.getSW(), ne = b.getNE(), r = _sbRenderedBounds, e = 1e-5;
  return Math.abs(sw.lat() - r.minLat) > e || Math.abs(ne.lat() - r.maxLat) > e
      || Math.abs(sw.lng() - r.minLng) > e || Math.abs(ne.lng() - r.maxLng) > e;
}

// 지도 이동/타일 로드 후 사이드바 '고정 + 새로고침' 규칙을 한 곳에서 적용.
//  · 모바일: 기존대로 현재 뷰로 자동 렌더
//  · 저줌(캠페인 미로드): 항상 '확대 안내'로 동기화
//  · 저줌→고줌 첫 진입: 1회 자동 렌더
//  · 그 외 고줌: 리스트 고정. 사용자 조작으로 뷰가 바뀌었고 카드팬이 아니면 새로고침 버튼만 강조(stale)
// idle 핸들러와 캠페인 타일 로더(_fetchCampaignTiles) 양쪽에서 호출 → 한쪽만 렌더해 프리즈가 깨지지 않게.
// 모바일: 리스트에서 상세를 연 동안엔 리스트를 프리즈(지도 이동으로 재렌더되지 않게) → 닫을 때 스크롤 위치 복원 가능.
let _mobileListReturn = null;   // {full, scrollTop} — 확장 리스트에서 상세를 연 경우만. 복원 대기 중엔 프리즈.
function maybeRenderSidebarForView() {
  const searching = Date.now() < _sbSearchMoveUntil;  // 지역 검색 직후 시간창
  if (searching) hideCenterLoading();                 // B: 지도 멈춤(idle) = 검색 완료 → 로딩 스피너 해제
  if (isMobileView()) { if (_mobileListReturn) return; renderSidebar(); return; }
  const below = map && map.getZoom && map.getZoom() < CAMPAIGN_MIN_ZOOM;
  if (below) { renderSidebar(); return; }          // 저줌: 항상 '확대 안내'로 동기화(고정 안 함)
  // A: 지역/매장 검색으로 지도를 옮긴 직후 시간창엔 '고정+새로고침' 대신 자동 갱신 → 좌측 리스트가 '현재(이동한) 뷰'를 따라옴.
  //  ⚠️ _sbSkipStale(카드-팬 프리즈)보다 '먼저' 검사: 매장명 검색은 focusPlace가 _sbSkipStale=true를 세우는데,
  //     그 프리즈가 먼저 return하면 사이드바가 검색 전 리스트에 묶여버림(원우씨 제보 2026-11-22) → 검색창일 땐 프리즈 무시하고 현재 뷰 렌더.
  //  손 패닝/핀클릭 카드-팬은 시간창이 없어 아래 기존 고정 로직대로.
  if (searching) { renderSidebar(); return; }
  if (_sbSkipStale) return;                        // 카드 오픈용 자동이동 중: 완전 고정(렌더·stale 둘 다 안 함)
  // 보던 리스트(내용 있음)가 있는데 지도가 다른 지역으로 이동 → 고정 + 새로고침 버튼 강조.
  // 리스트가 비었거나(지역 진입/빈 지역) 같은 뷰면 → 그대로 렌더(진입 직후 자동 채움, 빈 리스트에 갇히지 않음).
  const list = document.getElementById('campaignList');
  const hasItems = !!(list && list.querySelector('.sb-item'));
  if (hasItems && _sidebarViewChanged()) setSidebarStale(true);
  else renderSidebar();
}

async function focusPlace(placeId, zoom) {
  const place = places.find(p => p.id === placeId);
  if (!place) return;

  // 앱 콜드스타트에 매장(검색·버블·매장보기)으로 이동하면, 뒤늦게 완료되는 초기 GPS 위치이동(tryInitialLocation)이
  //  이 매장 위치를 '현재 위치'로 덮어써 지도가 되돌아가던 문제 → 매장 이동 시 그 초기 위치이동을 취소.
  _suppressInitialLocation = true;

  // PC: 매장을 여는 지도 자동이동(카드↔핀 붙이기)은 리스트 고정 유지 + stale로 치지 않음.
  //  또 setZoom이 유발하는 zoom_changed가 '방금 연 PC 카드'를 닫지 않게 잠깐 억제(커뮤니티 등 줌차 큰 데서
  //  올 때 줌 애니가 카드 오픈(200ms) 이후 끝나며 closePcCard가 호출돼 카드가 깜빡 닫히던 문제).
  if (!isMobileView()) { _sbSkipStale = true; _suppressPcZoomClose = true; setTimeout(() => { _suppressPcZoomClose = false; }, 700); }

  map.setCenter(new naver.maps.LatLng(place.displayLat ?? place.lat, place.displayLng ?? place.lng));
  map.setZoom(zoom || 16);
  // 현재 기준으로 우선 렌더(마커 없으면 회색핀이라도 만들어 아래 상세 오픈의 setSelectedMarker가 선택).
  if (!markerMap[placeId]) renderMarkers();

  if (isMobileView()) {
    // 모바일: 바텀시트 열고 사이드바 닫기
    const sidebar = document.getElementById('sidebar');
    const _list = document.getElementById('campaignList');
    // 확장된 리스트에서 탭한 경우만: 스크롤·확장상태 저장 → 상세 닫을 때 그 자리로 복원(+그동안 리스트 프리즈).
    if (sidebar.classList.contains('expanded')) {
      _mobileListReturn = { full: sidebar.classList.contains('expanded-full'), scrollTop: _list ? _list.scrollTop : 0 };
    } else {
      _mobileListReturn = null;
    }
    sidebar.classList.remove('expanded');
    sidebar.classList.remove('expanded-full');
    const arrow = document.getElementById('sidebarArrow');
    if (arrow) arrow.textContent = '︿';
    setTimeout(() => openMobileSheet(place), 150);
    // 리스트에서 연 게 아니면 기존대로 스크롤 리셋(핀/검색 등). 리스트에서 열었으면 보존(프리즈+복원).
    if (!_mobileListReturn) {
      setTimeout(() => { const l = document.getElementById('campaignList'); if (l) l.scrollTop = 0; }, 350);
    }
  } else {
    // PC: 팝업 카드 열기
    setTimeout(() => openPcCard(place), 200);
  }

  // 뷰포트 로딩: 화면 밖 매장이면 캠페인이 아직 없을 수 있음. 예전엔 이 네트워크를 await한 뒤에야
  // 시트를 열어 후기 말풍선 클릭 시 한참 걸렸음 → 시트는 즉시 열고, 캠페인은 백그라운드로 확보 후
  // 캠페인 pane만 채운다(후기 탭은 캠페인이 필요 없어 즉시 표시됨).
  ensurePlaceCampaigns(placeId).then(() => {
    if (!markerMap[placeId]) renderMarkers();      // 확보된 활성 캠페인으로 컬러핀 반영
    refreshOpenDetailCampaignPane(place);
  });
}

function panToCard(place) {
  const latlng = new naver.maps.LatLng(place.displayLat ?? place.lat, place.displayLng ?? place.lng);
  const proj = map.getProjection();
  const mapWidth = document.getElementById('map').offsetWidth;
  // 핀을 지도 정중앙에 두고, 카드는 핀 기준 좌측에 고정 간격(370px)으로 따라붙음(카드가 핀 옆에 붙어 보이게).
  // 화면이 좁아져 카드가 좌측 최소 여백(20px)에 닿으면 핀도 같이 좌측으로 밀림
  const CARD_LEFT_MIN = 20;
  const PIN_OFFSET = 370;
  const cardLeft = Math.max(CARD_LEFT_MIN, Math.round(mapWidth / 2 - PIN_OFFSET));
  document.getElementById('pcCard').style.left = cardLeft + 'px';

  const pinTargetX = cardLeft + PIN_OFFSET;
  const deltaX = Math.round(mapWidth / 2) - pinTargetX;
  if (proj && deltaX !== 0) {
    const off = proj.fromCoordToOffset(latlng);
    off.x += deltaX;
    map.panTo(proj.fromOffsetToCoord(off));
  } else {
    map.panTo(latlng);
  }
}

function openPcCard(place) {
  clearSearchPin();  // 핀 상세 열 때는 검색 핀·FAB만 제거 — 검색어("구월동 카페")·검색필터는 유지
  if (openPcCardPlaceId === place.id) { closePcCard(); return; }
  // 핀 직접 클릭 경로: 카드↔핀 붙이기용 지도 자동이동(panToCard)을 stale로 치지 않음(리스트 고정 유지).
  if (!isMobileView()) _sbSkipStale = true;
  openPcCardPlaceId = place.id;
  openPcCardPlace = place;
  document.getElementById('pcCardContent').innerHTML = createInfoContent(place);
  initDetailTabs(place);
  document.getElementById('pcCard').classList.add('visible');
  setSelectedMarker(place.id);
  panToCard(place);
  trackPlaceCampaignViews(place);
  // 팬 직후 이 매장 타일 캠페인이 아직 로드 안 됐을 수 있음(활성 0 → 후기 우선/캠페인 없음).
  // 확보되면 캠페인 pane 채우고 캠페인 탭으로 되돌림(focusPlace와 동일 처리).
  ensurePlaceCampaigns(place.id).then(() => {
    if (!markerMap[place.id]) renderMarkers();
    refreshOpenDetailCampaignPane(place);
  });
}

function closePcCard() {
  if (!openPcCardPlaceId) return;
  openPcCardPlaceId = null;
  openPcCardPlace = null;
  document.getElementById('pcCard').classList.remove('visible');
  clearSelectedMarker();
  // 카드 닫기는 리스트를 강제로 갱신하지 않는다(고정 유지). 카드 열기용 자동이동 제외만 해제.
  // 현재 뷰로 보려면 사용자가 새로고침 버튼을 누른다(카드팬은 stale로 치지 않으므로 여기서도 표시 안 함).
  _sbSkipStale = false;
}

function renderAll() {
  renderMarkers();
  renderSidebar();
}

// IME 미완성/깨진 검색어 정리: 끝에 붙은 단독 호환자모(완성형에 안 합쳐진 낱자 ㄱ~ㅎ·ㅏ~ㅣ) 제거.
//  '대구ㅜ'→'대구', 'ㅍ'→''(→검색 스킵). 모바일 조합 중 엔터/blur로 들어온 깨진 검색어를 복구해
//  헛 0건·엉뚱한 결과 방지(검색 0건 로그의 상당수가 이 깨진 입력이었음, docs/product/22 P1).
function cleanSearchQuery(q) {
  return String(q || '').trim().replace(/[㄰-㆏]+$/, '').trim();
}

// ===== 지역 검색 =====
async function searchRegion() {
  _suppressInitialLocation = true;  // 검색 시작 → 늦게 오는 초기 위치이동 취소(검색 중 지도 튐 방지)
  const query = cleanSearchQuery(document.getElementById('regionSearch').value);
  if (!query) return;   // 빈값/자모만('ㅍ') → 검색·집계 둘 다 스킵
  // 검색 시작 → ①가운데 로딩 스피너(지오코딩+타일 로드 동안 '멈춘 듯' 보이던 것 해소) ②사이드바 자동갱신 시간창 세팅
  //  (유저 피드백 2026-11-10: 지역 바꿔 검색해도 좌측 목록이 안 바뀌고, 기다리는 동안 로딩 표시가 없음)
  _sbSearchMoveUntil = Date.now() + 4000;
  showCenterLoading();
  clearTimeout(_searchLoadingTimer);
  _searchLoadingTimer = setTimeout(hideCenterLoading, 3000);  // 안전 해제(지도 idle 없이 끝나는 경로 대비)
  // 검색창 사용 집계(fire-and-forget, 운영자 집IP는 서버에서 제외): 일별 횟수 + 최근 검색어
  try { fetch('/api/places?visit=search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, body: JSON.stringify({ q: query.slice(0, 60) }) }).catch(function () {}); } catch (e) {}
  _nameFilter = ''; _regionFilter = ''; _searchCatFilter = '';  // 새 검색마다 검색필터 초기화(지역+카테고리/키워드 성공 시 아래에서 다시 설정)

  const normalize = s => s.replace(/\s/g, '').toLowerCase();
  const nq = normalize(query);
  const q2 = query.replace(/\s/g, '');
  // 지역명·주소접미(동·읍·면·리·로·길·가 / 구·시·군 / 주요상권)면 그 위치로 이동(네이버 geocode/지역검색).
  //  역명은 아래에서 네이버 지역검색 '카테고리(지하철·전철…)'로 감지 — 패턴 대신 네이버가 진짜 역인지 판단.
  const KNOWN_AREAS = new Set(['홍대', '강남', '성수', '이태원', '건대', '신촌', '잠실', '명동', '연남', '망원', '압구정', '청담', '을지로', '종로', '서면', '동성로', '해운대', '광안리', '판교', '가로수길', '경리단길']);
  // 광역시·도 이름(시/구/군 접미 없이도 지역): '대전'·'서울'·'경기' 등 → 그 위치로 지도 이동
  const KNOWN_REGIONS = new Set(['서울', '부산', '대구', '인천', '광주', '대전', '울산', '세종', '경기', '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주', '충청', '전라']);
  const isRegionLike = q2.length <= 8 && (/(동|읍|면|리|로|길|가|거리)$/.test(q2) || (/(구|시|군|도)$/.test(q2) && q2.length >= 3) || KNOWN_AREAS.has(q2) || KNOWN_REGIONS.has(q2));
  if (isRegionLike) { clearSearchPin(); geocodeRegion(query); return; }

  // 랜드마크·명소·역(경복궁·남산·OO대교·OO대학교 등)은 동명 상호보다 '위치'를 우선(예: 경복궁 → 상호 아닌 서울 경복궁).
  //  접미사 게이트로 네이버 1회 조회 → 카테고리가 '여행,명소'·교통·대학일 때만 이동(음식점 등 상호면 false → 아래 매장검색).
  const LANDMARK_SUFFIX = /(역|궁|릉|대교|대학교|공원|수목원|식물원|해수욕장|해변|계곡|폭포|산)$/;
  if (LANDMARK_SUFFIX.test(q2) && q2.length <= 10 && await tryLandmarkByNaver(query)) return;

  // 등록된 매장명과 정확히 일치하는 매장 찾기
  const placeMatches = places.filter(p => normalize(p.name) === nq);
  if (placeMatches.length === 1) {
    // 정확 일치 1곳 → 상세(캠페인+후기 탭) 오픈 + 핀 선택.
    // 종료(비활성) 매장은 회색핀이 뜨는 줌까지 확대해 핀도 선택되게 하고, 상세는 후기 탭 기본.
    clearSearchPin();
    const p = placeMatches[0];
    const ended = getActiveCampaigns(p.id).length === 0;
    focusPlace(p.id, ended ? GRAY_PIN_MIN_ZOOM : 16);
    return;
  }
  if (placeMatches.length > 1) {
    // 같은 이름 매장이 여러 곳(예: '온담' 서울·인천) → 주소가 적힌 선택 목록 팝업.
    // + DB에 없는 네이버 '미등록' 지점도 병합(동명 DB매장이 네이버 전용 지점을 가리지 않게).
    showPlacePicker(placeMatches, query, await naverUnregistered(query, placeMatches));
    return;
  }

  // 지역+카테고리("전라북도 숙소"·"성수 카페") → 지역 범위로 이동 + 카테고리 필터(지도에 핀 표시, 리스트 없음).
  //   매장명 정확일치 다음 우선. 지역부가 지오코딩돼야 발동(아니면 아래 일반 검색으로 폴백).
  if (await tryRegionCategorySearch(query)) return;

  // 지역+매장명 키워드("경주 순대국"·"역삼 스타벅스") → 지역 이동 + 이름필터(지도에 해당 핀, 리스트 없음).
  //   카테고리에 없는 메뉴/상호용. 지역부 지오코딩 + 키워드 매장 존재 시만 발동(아니면 일반 검색으로).
  if (await tryRegionNameKeyword(query)) return;

  // 짧은 한글 검색어(시/군/동 등 지역명 가능성)는 매장 부분일치 리스트보다 먼저 '지역 이동' 시도.
  //  '군산'처럼 시/구/군 접미 없는 시·군명 대응(200+개라 목록 대신 지오코딩으로 판별). 매장명은 지오코딩이 안 돼 아래 매장검색으로 넘어감.
  if (q2.length >= 2 && q2.length <= 5 && /^[가-힣]+$/.test(q2)) {
    if (await tryRegionByGeocode(query)) return;
  }

  // (역·명소 등 랜드마크는 위에서 exact 매칭 전에 tryLandmarkByNaver로 처리됨)

  // 1-2. 부분 일치 — 이름 일부만 입력해도 후보 매장을 보여줌(2글자 이상). 관련도순 정렬 + 상한 40.
  //   정렬: 이름이 검색어로 '시작' 우선 → 활성 캠페인 우선 → 이름순.
  if (nq.length >= 2) {
    // 죽은 매장(지도셋=활성·후기 에 없는)도 후보에 넣으려면 서버 DB 검색을 먼저 병합.
    //  예전엔 in-memory(지도셋)만 봐서 '르카페'(비활성·후기없음)가 '디헤르카페'(활성)에 가려 picker에서 빠지던 버그.
    await mergeServerPlaces(query);
    let partial = places.filter(p => normalize(p.name).includes(nq));
    if (partial.length) {
      partial = partial.sort((a, b) => {
        const sa = normalize(a.name).startsWith(nq) ? 0 : 1, sb = normalize(b.name).startsWith(nq) ? 0 : 1;
        if (sa !== sb) return sa - sb;
        // 활성 우선: 캠페인 타일 미로드 매장도 서버 activeCount로 판정(인메모리 OR 서버).
        const aa = (hasActiveCampaign(a.id) || (a.activeCount || 0) > 0) ? 0 : 1;
        const ab = (hasActiveCampaign(b.id) || (b.activeCount || 0) > 0) ? 0 : 1;
        if (aa !== ab) return aa - ab;
        return a.name.localeCompare(b.name);
      }).slice(0, 40);
      if (partial.length === 1) {
        clearSearchPin();
        const p = partial[0];
        await ensurePlaceCampaigns(p.id);
        const ended = getActiveCampaigns(p.id).length === 0;
        focusPlace(p.id, ended ? GRAY_PIN_MIN_ZOOM : 16);
        return;
      }
      // DB 매장 + 네이버 '미등록' 지점 병합 picker(동명 DB매장이 네이버 전용 지점을 가리지 않게).
      showPlacePicker(partial, query, await naverUnregistered(query, partial));
      return;
    }
    // DB 병합 후에도 이름 매칭 전혀 없음 → 지역/주소 검색
    geocodeRegion(query);
    return;
  }

  // nq<2 등 예외 폴백: 서버 매장검색(→없으면 지역 geocode)
  searchPlacesOnServer(query);
}

// 네이버 지역검색 최상위 결과가 '교통(역)·여행,명소(고궁·산·공원·수목원 등)·대학'이면 그 위치로 이동+핀 → true.
//  상호(음식점 등)면 false(→매장 검색 계속). '여행,명소' 상위카테고리로 매칭해 '수산물' 같은 부분문자열 오매칭 방지.
async function tryLandmarkByNaver(query) {
  try {
    const items = await fetch('/api/search-place?query=' + encodeURIComponent(query)).then(r => (r.ok ? r.json() : []));
    const list = Array.isArray(items) ? items : [];
    const LANDMARK_CAT = /지하철|전철|기차|철도|경전철|버스\s*터미널|공항|고속\s*버스|시외\s*버스|여행,?\s*명소|관광,?\s*명소|국립공원|도립공원|군립공원|대학교/;
    // top1만 보면 '설악산' 검색 시 #1이 설악케이블카(레저)라 놓침 → 상위 5개 중 '명소' 카테고리 첫 결과 채택
    //  (#2 설악산국립공원·#3 설악산소공원 = 여행,명소). 동명 상호(음식점 등)가 1위를 차지해도 진짜 명소를 집음.
    const top = list.slice(0, 5).find(it => LANDMARK_CAT.test(it && it.category || ''));
    if (top) {
      const addr = top.roadAddress || top.address;
      if (addr) {
        clearSearchPin();
        await new Promise(res => naver.maps.Service.geocode({ query: addr }, (status, response) => {
          const it = response?.v2?.addresses?.[0];
          if (status === naver.maps.Service.Status.OK && it) {
            map.setCenter(new naver.maps.LatLng(parseFloat(it.y), parseFloat(it.x)));
            map.setZoom(15);
            showSearchPin(parseFloat(it.y), parseFloat(it.x));
          }
          res();
        }));
        return true;
      }
    }
  } catch (e) {}
  return false;
}

// 서버 매장 검색(전체 비숨김) — 지도 경량화 v2로 죽은 매장은 클라 메모리에 없어, 이름 검색을 서버로.
// 결과를 places에 병합해 마커/상세/후기 진입이 되게 함(검색으로 찾은 죽은 매장에 후기 등록 가능).
// 서버 DB에서 매장명 검색(전체 비숨김, 죽은 매장 포함) → in-memory places에 병합(dedupe). 병합한 rows 반환.
// 지도 경량화 v2로 활성·후기 매장만 메모리에 있어, 죽은 매장 검색/후기등록을 위해 서버 검색분을 합친다.
async function mergeServerPlaces(query) {
  let rows = [];
  try { rows = await fetch('/api/places?q=' + encodeURIComponent(query)).then(r => (r.ok ? r.json() : [])); } catch (e) {}
  rows = Array.isArray(rows) ? rows : [];
  let added = false;
  for (const r of rows) {
    if (!r || r.id == null) continue;
    const existing = places.find(p => p.id === r.id);
    // 서버 계산 활성수(activeCount)는 캠페인 타일 미로드 매장도 정확 → 기존 매장에도 갱신(picker 뱃지/정렬용).
    if (existing) { if (r.activeCount != null) existing.activeCount = r.activeCount; }
    else { places.push(r); added = true; }
  }
  if (added) { invalidateActiveCache(); if (typeof map !== 'undefined' && map) renderMarkers(); }
  return rows;
}
async function searchPlacesOnServer(query) {
  const normalize = s => s.replace(/\s/g, '').toLowerCase();
  const nq = normalize(query);
  const rows = await mergeServerPlaces(query);
  const matches = rows.filter(p => normalize(p.name).includes(nq));
  if (matches.length === 1) {
    clearSearchPin();
    const p = matches[0];
    await ensurePlaceCampaigns(p.id);
    const ended = getActiveCampaigns(p.id).length === 0;
    focusPlace(p.id, ended ? GRAY_PIN_MIN_ZOOM : 16);
    return;
  }
  if (matches.length > 1) { showPlacePicker(matches, query); return; }
  geocodeRegion(query); // 등록 매장 아님 → 지역/주소 검색
}

// 지오코딩 결과 주소의 행정단위로 적절한 줌 산출(도/광역시=넓게, 동/리=확대). 시 단위도 CAMPAIGN_MIN_ZOOM(11) 이상이라 캠페인 로드됨.
function regionZoom(item) {
  const s = (item && (item.roadAddress || item.jibunAddress)) || '';
  if (/(광역시|특별시|특별자치시|특별자치도|도)$/.test(s)) return 11; // 도·광역시 = 전체
  if (/(동|가|리)$/.test(s)) return 14;   // 동/리 = 동네
  if (/(읍|면|구)$/.test(s)) return 13;   // 읍/면/구
  if (/시$/.test(s)) return 12;           // 시
  return 13;
}

// 짧은 한글 검색어를 네이버 지오코딩으로 해석 → 행정구역(일산·군산·성수 등)이면 그 위치로 이동+핀 → true.
//   매장명(백소정·온담 등)은 지오코딩이 count 0이라 false → 아래 매장 검색으로 넘어감.
function tryRegionByGeocode(query) {
  return new Promise(resolve => {
    try {
      naver.maps.Service.geocode({ query: query }, function(status, response) {
        const it = response?.v2?.addresses?.[0];
        if (status === naver.maps.Service.Status.OK && it) {
          const y = parseFloat(it.y), x = parseFloat(it.x);
          if (y >= 33 && y <= 39 && x >= 124 && x <= 132) { // 한국 좌표 범위 안일 때만
            clearSearchPin();
            map.setCenter(new naver.maps.LatLng(y, x));
            map.setZoom(regionZoom(it));
            showSearchPin(y, x);
            resolve(true); return;
          }
        }
        resolve(false);
      });
    } catch (e) { resolve(false); }
  });
}

// ===== 지역 + 카테고리 검색("전라북도 숙소"·"성수 카페") =====
// 검색어에 카테고리 키워드가 있으면 → (지역부가 지오코딩되면) 그 지역 범위로 지도 이동 + 카테고리 필터.
//  결과를 '리스트'로 안 띄우고 지도에 '핀/클러스터'로 보여줌. 지역부 없으면(카테고리만) 현재 지도에 필터만.
// 키워드는 긴 것 우선(게스트하우스→하우스 같은 부분충돌 방지). 카테고리 정규명은 CATEGORY_PINS 키와 일치.
const SEARCH_CATEGORY_KEYWORDS = [
  ['게스트하우스', '숙박/여가'], ['풀빌라', '숙박/여가'], ['펜션', '숙박/여가'], ['리조트', '숙박/여가'], ['호텔', '숙박/여가'], ['모텔', '숙박/여가'], ['숙소', '숙박/여가'], ['숙박', '숙박/여가'], ['놀거리', '숙박/여가'], ['여가', '숙박/여가'],
  ['레스토랑', '음식점'], ['맛집', '음식점'], ['식당', '음식점'], ['밥집', '음식점'], ['음식점', '음식점'],
  ['베이커리', '카페'], ['디저트', '카페'], ['커피', '카페'], ['카페', '카페'],
  ['에스테틱', '뷰티'], ['왁싱', '뷰티'], ['속눈썹', '뷰티'], ['네일', '뷰티'], ['태닝', '뷰티'], ['피부', '뷰티'], ['마사지', '뷰티'], ['입술', '뷰티'], ['뷰티', '뷰티'],  // 마사지·입술(반영구) = 실검색 많은데 무반응이던 것 추가(2026-11-20, 로그검증 P2 보강)
  ['미용실', '헤어'], ['헤어', '헤어'], ['염색', '헤어'], ['펌', '헤어'], ['파마', '헤어'],
  ['프로필사진', '사진관'], ['셀프사진', '사진관'], ['사진관', '사진관'], ['스튜디오', '사진관'], ['사진', '사진관'],
  ['원데이클래스', '문화'], ['클래스', '문화'], ['전시', '문화'], ['공연', '문화'], ['문화', '문화'],
  ['옷가게', '의류'], ['맞춤정장', '의류'], ['맞춤', '의류'], ['정장', '의류'], ['양복', '의류'], ['의류', '의류'], ['패션', '의류'],  // '맞춤' 단독(6회 검색)도 의류로(기존 '맞춤정장'만 걸려 무반응이던 것, 2026-11-20)
  ['선글라스', '안경/잡화'], ['액세서리', '안경/잡화'], ['안경', '안경/잡화'], ['잡화', '안경/잡화'],
  ['필라테스', '운동'], ['크로스핏', '운동'], ['클라이밍', '운동'], ['헬스', '운동'], ['복싱', '운동'], ['골프', '운동'], ['요가', '운동'], ['수영', '운동'], ['운동', '운동'],
];
function detectSearchCategory(query) {
  const s = String(query || '');
  for (const [kw, cat] of SEARCH_CATEGORY_KEYWORDS) if (s.includes(kw)) return { kw, cat };
  return null;
}
// 지역 범위 줌: 도(道)는 넓게(전체가 보이게), 광역시/시/구/동은 좁혀서.
function regionExtentZoom(it) {
  const s = (it && (it.roadAddress || it.jibunAddress)) || '';
  if (/(특별자치도|도)$/.test(s)) return 9;                 // 도 = 전체 범위
  if (/(광역시|특별시|특별자치시)$/.test(s)) return 11;      // 광역시/특별시
  return regionZoom(it);
}
async function tryRegionCategorySearch(query) {
  const hit = detectSearchCategory(query);
  if (!hit) return false;
  const regionPart = String(query).split(hit.kw).join(' ').replace(/\s+/g, ' ').trim();
  if (!regionPart) {
    // 카테고리만 입력(예: "숙소") → 현재 보고 있는 지도에 그 카테고리만 핀 표시
    applyCategoryFilter(hit.cat);
    showToast(`현재 지도에서 '${hit.cat}'만 표시했어요`);
    return true;
  }
  // 지역부가 한국 좌표로 지오코딩될 때만 발동(아니면 false → 일반 매장검색으로)
  return await new Promise(resolve => {
    try {
      naver.maps.Service.geocode({ query: regionPart }, function(status, response) {
        const it = response?.v2?.addresses?.[0];
        if (status === naver.maps.Service.Status.OK && it) {
          const y = parseFloat(it.y), x = parseFloat(it.x);
          if (y >= 33 && y <= 39 && x >= 124 && x <= 132) {
            const z = regionExtentZoom(it);
            clearSearchPin();  // 검색 핀만 제거(검색어는 유지 — "인천 순대국"과 동일 UX)
            // 카테고리를 '칩'이 아닌 '내부 필터'로: 검색창엔 "인천 카페" 유지, 카테고리 칩은 전체.
            _searchCatFilter = hit.cat;
            _regionFilter = regionMatchKey(it, regionPart);  // 행정구역 밖(뷰포트에 걸친 인접 지역) 핀 제외
            _nameFilter = '';
            currentCategoryFilter = '';  // 카테고리 칩 = 전체
            updateCategoryChip(); updateCategoryChipActive();
            map.setCenter(new naver.maps.LatLng(y, x));
            map.setZoom(z);
            renderAll();
            showToast(`'${regionPart}' · '${hit.cat}' 협찬을 지도에 표시했어요${z < CAMPAIGN_MIN_ZOOM ? '<br>확대하면 협찬 핀이 자세히 보여요' : ''}`);
            resolve(true); return;
          }
        }
        resolve(false);
      });
    } catch (e) { resolve(false); }
  });
}

// ===== 지역 + 매장명 키워드 검색("경주 순대국"·"역삼 스타벅스") =====
// 카테고리에 없는 메뉴/상호도 지역과 함께 찾기. 마지막 토큰=키워드, 앞=지역.
//  지역부가 지오코딩되고 + 그 키워드를 매장명에 포함한 매장이 (서버 전체 기준) 존재할 때만 발동.
//  → 지역 이동 + 이름필터(matchesNameFilter) 적용해 지도에 해당 핀만 표시(리스트 없음). 아니면 false(일반 검색으로).
async function tryRegionNameKeyword(query) {
  const parts = String(query).trim().split(/\s+/);
  if (parts.length < 2) return false;                 // 공백 구분 2토큰 이상만(지역+키워드)
  const keywordRaw = parts[parts.length - 1];
  const regionStr = parts.slice(0, -1).join(' ');
  const keyword = keywordRaw.replace(/\s/g, '').toLowerCase();
  if (keyword.length < 2) return false;
  // 지역부가 한국 좌표로 지오코딩돼야 발동
  const geo = await new Promise(resolve => {
    try {
      naver.maps.Service.geocode({ query: regionStr }, function(status, response) {
        const it = response?.v2?.addresses?.[0];
        if (status === naver.maps.Service.Status.OK && it) {
          const y = parseFloat(it.y), x = parseFloat(it.x);
          if (y >= 33 && y <= 39 && x >= 124 && x <= 132) return resolve(it);
        }
        resolve(null);
      });
    } catch (e) { resolve(null); }
  });
  if (!geo) return false;
  // 키워드로 서버 매장검색 병합(죽은 매장 포함) → 지역 내 이름매칭 핀이 보이게
  await mergeServerPlaces(keywordRaw);
  const anyMatch = places.some(p => !p.hidden && String(p.name || '').replace(/\s/g, '').toLowerCase().includes(keyword));
  if (!anyMatch) return false;                        // 전국적으로 매칭 0 → 일반 폴백에 맡김
  _nameFilter = keyword;
  _regionFilter = regionMatchKey(geo, regionStr);      // 행정구역 밖(뷰포트에 걸친 인접 지역) 핀 제외
  currentCategoryFilter = '';                          // 이름필터 모드에선 카테고리 필터 해제(혼선 방지)
  updateCategoryChip(); updateCategoryChipActive();
  clearSearchPin();
  const z = regionExtentZoom(geo);
  map.setCenter(new naver.maps.LatLng(parseFloat(geo.y), parseFloat(geo.x)));
  map.setZoom(z);
  renderAll();
  showToast(`'${regionStr}'에서 '${keywordRaw}' 매장을 지도에 표시했어요${z < CAMPAIGN_MIN_ZOOM ? '<br>확대하면 더 자세히 보여요' : ''}`);
  return true;
}

// 주소/지역명 → 지도 이동(등록 매장이 아닐 때). (구 searchRegion 내부 trySearch 분리)
function geocodeRegion(query) {
  const alreadyPrefixed = /^(서울|경기|인천|부산|대구|광주|대전|울산|세종|강원|충북|충남|충청|전북|전남|전라|경북|경남|제주)/.test(query);
  // 지오코딩 시도 순서: 원본 → (비프리픽스면)'서울 '+원본
  const attempts = [query];
  if (!alreadyPrefixed) attempts.push('서울 ' + query);
  // 도로명(로/길)인데 번지가 없어 실패하는 경우: ' 1'을 붙여 그 도로 시작점으로 이동(NCP는 도로명+번지만 해석).
  //  '구리시 안골로'→'구리시 안골로 1'(=경기 구리시 안골로 1). P3(docs/product/22). '거리/가'는 번지형이 아니라 POI 폴백이 담당.
  if (/(로|길)$/.test(query.replace(/\s/g, ''))) {
    attempts.push(query + ' 1');
    if (!alreadyPrefixed) attempts.push('서울 ' + query + ' 1');
  }
  function run(i) {
    if (i >= attempts.length) { searchRegionViaLocalSearch(query); return; }  // 전부 실패 → 네이버 지역검색(역·상권 등) 폴백
    naver.maps.Service.geocode({ query: attempts[i] }, function(status, response) {
      const items = response?.v2?.addresses;
      if (status === naver.maps.Service.Status.OK && items?.length) {
        map.setCenter(new naver.maps.LatLng(parseFloat(items[0].y), parseFloat(items[0].x)));
        map.setZoom(regionZoom(items[0]));
        showSearchPin(parseFloat(items[0].y), parseFloat(items[0].x));
      } else { run(i + 1); }
    });
  }
  run(0);
}

// 네이버 지역검색 중 DB(dbList)에 없는 '미등록' 지점만 추려 반환.
//  동명 DB매장이 picker를 선점해 네이버 전용 지점(예: DB에 없는 '몽상' 구로점)이 숨겨지던 것 방지.
//  ⚠️ 네이버 지역검색은 display=5 하드제한이라 흔한 이름은 특정 지점이 5위 밖으로 밀림 → 지역 붙이기 힌트로 보완.
async function naverUnregistered(query, dbList) {
  let items = [];
  try { items = await fetch('/api/search-place?query=' + encodeURIComponent(query)).then(r => (r.ok ? r.json() : [])); } catch (e) {}
  items = Array.isArray(items) ? items : [];
  const norm = s => String(s || '').replace(/\s/g, '').toLowerCase();
  const dbNames = new Set((dbList || []).map(p => norm(p.name)));
  return items.filter(it => it && it.name && !dbNames.has(norm(it.name))).slice(0, 10);
}
// 같은 이름 매장이 여러 곳일 때 주소로 구분해 고르는 선택 팝업.
//  naverItems: DB에 없는 '미등록' 네이버 지점(있으면 함께 노출). + '지역 붙여 검색' 힌트로 흔한 이름 보완.
function showPlacePicker(matches, query, naverItems) {
  hideCenterLoading();  // 피커는 지도 이동이 없어 idle이 안 와 스피너가 안 꺼짐 → 여기서 해제
  const list = document.getElementById('placePickerList');
  const titleEl = document.getElementById('placePickerTitle');
  if (!list || !titleEl) return;
  const nv = Array.isArray(naverItems) ? naverItems : [];
  _naverPickerItems = nv;  // pickNaverResult(i)가 참조(네이버 미등록 지점 클릭 시)
  titleEl.textContent = `'${query}' ${matches.length + nv.length}곳`;
  const dbHtml = matches.map(p => {
    // 캠페인 타일 미로드(전국 흩어진 검색결과)면 인메모리는 0이라, 서버가 준 활성수(activeCount)로 폴백.
    const active = getActiveCampaigns(p.id).length || (p.activeCount || 0);
    const badge = active > 0 ? `<span class="place-picker-badge">협찬 ${active}</span>` : '<span class="place-picker-badge ended">모집 없음</span>';
    return `<button class="place-picker-item" onclick="pickSearchedPlace(${p.id})">
        <span class="place-picker-item-top"><span class="place-picker-name">${rvEsc(p.name)}</span>${badge}</span>
        <span class="place-picker-addr">${rvEsc(p.address || '')}</span>
      </button>`;
  }).join('');
  const nvHtml = nv.map((it, i) => {
    const addr = it.roadAddress || it.address || '';
    return `<button class="place-picker-item" onclick="pickNaverResult(${i})">
        <span class="place-picker-item-top"><span class="place-picker-name">${rvEsc(it.name)}</span><span class="place-picker-badge ended">미등록</span></span>
        <span class="place-picker-addr">${rvEsc(addr)}</span>
      </button>`;
  }).join('');
  const hint = `<p class="place-picker-hint">찾는 지점이 없으면 지역을 붙여 검색해보세요 (예: ${rvEsc(query)} 강남)</p>`;
  list.innerHTML = dbHtml + nvHtml + hint;
  document.getElementById('placePickerOverlay').classList.add('show');
}

function closePlacePicker() {
  document.getElementById('placePickerOverlay').classList.remove('show');
}

function pickSearchedPlace(id) {
  closePlacePicker();
  const p = places.find(x => x.id === id);
  if (!p) return;
  clearSearchPin();
  // 활성 판정에 서버 activeCount 폴백(캠페인 미로드 활성매장이 '마감' 줌으로 열리던 것 방지). 상세 오픈 후 ensurePlaceCampaigns가 채움.
  const ended = (getActiveCampaigns(p.id).length || (p.activeCount || 0)) === 0;
  focusPlace(p.id, ended ? GRAY_PIN_MIN_ZOOM : 16);
}

async function searchRegionViaLocalSearch(query) {
  try {
    const res = await fetch('/api/search-place?query=' + encodeURIComponent(query));
    const items = res.ok ? await res.json() : [];
    if (!items.length) {
      // 결과 0건 집계(수요는 있는데 못 찾은 검색어 = 데이터/지역 공백 신호). 운영자 집IP는 서버에서 제외.
      try { fetch('/api/places?visit=search&zero=1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, body: JSON.stringify({ q: String(query || '').slice(0, 60) }) }).catch(function () {}); } catch (e) {}
      hideCenterLoading();  // 결과 없음 → 지도 이동 없으니 스피너 해제
      showToast('검색 결과가 없어요.<br>주소로 검색해보세요 (예: 강남구, 성수동)');
      return;
    }
    // '울릉도'·'남이섬'(명소단독) + '창녕 관룡사'·'경주 불국사'(지역+명소)처럼 질의가 섬/명소/사찰이면 →
    //  POI 피커(관음도·주차장·대웅전…) 대신 그 '지역'으로 이동해 우리 캠페인을 보여줌.
    //  (명소명은 주소 지오코딩이 안 돼 여기까지 옴. 지역 접두사가 붙어도 되게 'query가 결과명으로 끝나면' 매칭)
    const norm = s => String(s || '').replace(/\s/g, '').toLowerCase();
    const DEST_CAT = /여행,?\s*명소|관광|섬|해수욕장|해변|국가어항|공원|관광단지|사찰|사원|궁궐|절,사찰/;
    const qn0 = norm(query);
    // top1만 보지 않고 상위 5개 중 '명소 카테고리 + 질의가 그 이름으로 끝나는' 첫 결과 채택
    //  (동명 상호가 1위여도 진짜 명소를 집음). 지역 접두사('창녕 관룡사')가 붙어도 endsWith로 매칭.
    const dest = items.slice(0, 5).find(it => {
      const rn = norm(it && it.name); return rn.length >= 2 && (qn0 === rn || qn0.endsWith(rn)) && DEST_CAT.test(it.category || '');
    });
    if (dest) { focusRegionResult(dest); return; }
    // 지점 여러 개(예: '스타벅스') → items[0] 임의 선택 대신 선택 목록으로. 선택 시 지오코딩→핀+후기등록 FAB.
    if (items.length > 1) { showNaverPicker(items, query); return; }
    focusNaverResult(items[0]);
  } catch (e) {
    showToast('검색 결과가 없어요.<br>주소로 검색해보세요 (예: 강남구, 성수동)');
  }
}
// 섬/명소 명소를 '지역'처럼: 그 위치로 이동(지역 줌) → 주변 캠페인 핀이 보이게(특정 매장 핀/후기FAB 없음).
//  울릉도·남이섬 등 주소 지오코딩이 안 되는 섬/명소를 검색하면 그 지역 체험단을 지도에서 바로 보게 함.
function focusRegionResult(it) {
  const goTo = (lat, lng) => {
    clearSearchPin();
    map.setCenter(new naver.maps.LatLng(lat, lng));
    map.setZoom(12);  // 섬/명소 전역이 보이는 줌(명소 중심점과 매장이 떨어져 있어도 커버, ≥CAMPAIGN_MIN_ZOOM이라 캠페인 로드됨)
    if (typeof loadCampaignsForView === 'function') loadCampaignsForView();
  };
  // 네이버 지역검색 좌표(WGS84×1e7) 직접 사용 — 섬 주소는 지오코딩이 안 돼 좌표를 우선(한국범위 검증).
  const lng = Number(it.mapx) / 1e7, lat = Number(it.mapy) / 1e7;
  if (isFinite(lat) && isFinite(lng) && lat > 33 && lat < 39.5 && lng > 124 && lng < 132) { goTo(lat, lng); return; }
  // 좌표 없음/이상 → 주소 지오코딩 폴백
  const addr = it.roadAddress || it.address || it.name;
  naver.maps.Service.geocode({ query: addr }, function (status, response) {
    const item = response?.v2?.addresses?.[0];
    if (status === naver.maps.Service.Status.OK && item) goTo(parseFloat(item.y), parseFloat(item.x));
    else showToast('위치를 확인하지 못했어요.');
  });
}
// 네이버 검색 결과 1건 → 주소 지오코딩 후 핀+말풍선(매장명)+하단 후기등록 FAB(없는 매장 등록 진입).
function focusNaverResult(it) {
  const addr = it.roadAddress || it.address || it.name;
  naver.maps.Service.geocode({ query: addr }, function(status, response) {
    const item = response?.v2?.addresses?.[0];
    if (status === naver.maps.Service.Status.OK && item) {
      map.setCenter(new naver.maps.LatLng(parseFloat(item.y), parseFloat(item.x)));
      map.setZoom(16);
      showSearchPin(parseFloat(item.y), parseFloat(item.x), { name: it.name, address: addr, category: it.category || '' });
    } else {
      showToast('위치를 확인하지 못했어요.');
    }
  });
}
// 미등록 매장 다지점 선택 목록 — 등록 매장 picker(#placePickerOverlay) UI 재사용. '미등록' 배지 + 지역 붙이기 힌트.
let _naverPickerItems = [];
function showNaverPicker(items, query) {
  _naverPickerItems = items;
  const list = document.getElementById('placePickerList');
  const titleEl = document.getElementById('placePickerTitle');
  if (!list || !titleEl) return;
  titleEl.textContent = `'${query}' ${items.length}곳`;
  list.innerHTML = items.map((it, i) => {
    const addr = it.roadAddress || it.address || '';
    return `<button class="place-picker-item" onclick="pickNaverResult(${i})">
        <span class="place-picker-item-top"><span class="place-picker-name">${rvEsc(it.name)}</span><span class="place-picker-badge ended">미등록</span></span>
        <span class="place-picker-addr">${rvEsc(addr)}</span>
      </button>`;
  }).join('') + `<p class="place-picker-hint">찾는 지점이 없으면 지역을 붙여 검색해보세요 (예: ${rvEsc(query)} 강남)</p>`;
  document.getElementById('placePickerOverlay').classList.add('show');
}
function pickNaverResult(i) {
  const it = _naverPickerItems[i];
  if (!it) return;
  closePlacePicker();
  focusNaverResult(it);
}

function searchRegionMobile() {
  const el = document.getElementById('regionSearchMobile');
  document.getElementById('regionSearch').value = el.value;
  searchRegion();
}

function searchRegionMobileTop() {
  const el = document.getElementById('regionSearchMobileTop');
  document.getElementById('regionSearch').value = el.value;
  searchRegion();
  el.blur();
}

function searchRegionMobileOverlay() {
  const el = document.getElementById('regionSearchMobileOverlay');
  document.getElementById('regionSearch').value = el.value;
  searchRegion();
  el.blur();
  setTimeout(() => el.blur(), 0);
}

// 네이버 로고 표시/숨김
function setNaverLogoVisible(visible) {
  const logo = document.querySelector('#map .naver_logo, #map [class*="logo"]');
  if (logo) logo.style.visibility = visible ? '' : 'hidden';
}

// ===== 바텀시트 토글 (모바일) =====
let _sidebarSwipeAt = 0; // 스와이프로 열고/닫은 시각. 직후(~350ms) 따라오는 click만 무시

// 접힘 → 펼침 (스와이프 업 / 필요 시 재사용). 탭 펼치기와 동일 동작
// 사이드바 높이 확장을 'height 트랜지션' 대신 'transform 슬라이드(FLIP)'로 애니메이션.
// height 애니메이션은 매 프레임 리스트 전체를 재레이아웃해 저사양 안드로이드에서 심하게 버벅임.
// 목표 높이로 즉시 점프(transition:none) → 원래 높이처럼 아래로 밀어둔 뒤(translateY) → transform만 0으로 애니메이션.
function animateSidebarHeightChange(sidebar, applyTarget) {
  const h0 = sidebar.offsetHeight;          // 변경 전 높이
  sidebar.style.transition = 'none';
  sidebar.style.willChange = 'transform';   // 레이어 선승격 → 슬라이드로 드러나는 리스트 리페인트 방지
  applyTarget();                            // 클래스 교체 → height가 목표로 즉시 점프
  const h1 = sidebar.offsetHeight;          // 목표 높이
  const delta = h1 - h0;
  if (delta <= 0) { sidebar.style.transition = ''; sidebar.style.transform = ''; sidebar.style.willChange = ''; return; }
  sidebar.style.transform = `translateY(${delta}px)`; // 시각적으로 아직 원래 높이처럼 보이게 아래로 밀어둠
  // 리플로우 확정 후 다음 프레임에 transform만 애니메이션(GPU 합성, 리스트 재레이아웃 없음)
  requestAnimationFrame(() => {
    sidebar.style.transition = 'transform 0.35s cubic-bezier(0.4, 0, 0.2, 1)';
    sidebar.style.transform = 'translateY(0)';
    setTimeout(() => { sidebar.style.transition = ''; sidebar.style.transform = ''; sidebar.style.willChange = ''; }, 370);
  });
}

// 목록은 지도 idle마다 renderSidebar로 최신 유지되므로 확장 시 재빌드 불필요(재빌드가 확장 애니메이션과
// 겹쳐 버벅임의 주원인이었음). 혹시 아직 한 번도 안 그려졌을 때만(초기 등) 렌더.
function ensureSidebarList() {
  const list = document.getElementById('campaignList');
  if (list && !list.querySelector('.sb-item') && !list.querySelector('.empty-state')) renderSidebar();
}

function expandSidebar() {
  const sidebar = document.getElementById('sidebar');
  if (!isMobileView() || sidebar.classList.contains('expanded')) return;
  sidebar.style.transform = ''; sidebar.style.transition = '';
  // 닫힘 페이드가 도중이었을 수 있으니 리스트 불투명도 복원
  const listEl = document.getElementById('campaignList');
  if (listEl) { listEl.style.transition = ''; listEl.style.opacity = ''; }
  const arrow = document.getElementById('sidebarArrow');
  if (arrow) arrow.textContent = '﹀';
  setNaverLogoVisible(false);
  setSheetTopMax();
  animateSidebarHeightChange(sidebar, () => { sidebar.classList.add('expanded'); ensureSidebarList(); });
  setTimeout(updateSidebarListFade, 400);
}

function toggleBottomSheet(e) {
  if (!isMobileView()) return;
  if (Date.now() - _sidebarSwipeAt < 350) return; // 스와이프 직후 따라온 click → 탭 무시
  const sidebar = document.getElementById('sidebar');
  // 헤더 영역 클릭 시에만 토글 (리스트 스크롤은 방해 안 함)
  if (e.target.closest('.sidebar-list') || e.target.closest('.sidebar-card')) return;
  resetMapSearch();  // 바텀시트(헤더) 누르면 검색 핀·FAB 제거 + 검색어 리셋
  const willExpand = !sidebar.classList.contains('expanded');
  const arrow = document.getElementById('sidebarArrow');
  if (willExpand) {
    // 스와이프 dismiss 후 남아있는 inline transform 초기화
    sidebar.style.transform = ''; sidebar.style.transition = '';
    if (arrow) arrow.textContent = '﹀';
    setNaverLogoVisible(false);
    setSheetTopMax();
    // 여는 애니메이션은 transform 기반(FLIP)으로 — height 트랜지션은 저사양에서 버벅임
    animateSidebarHeightChange(sidebar, () => { sidebar.classList.add('expanded'); ensureSidebarList(); });
  } else {
    // 닫기(클릭): 기존 CSS height 트랜지션 유지(빈 시트라 가벼움)
    sidebar.classList.remove('expanded');
    sidebar.classList.remove('expanded-full');
    if (arrow) arrow.textContent = '︿';
    setNaverLogoVisible(true);
    setTimeout(() => {
      const list = document.getElementById('campaignList');
      if (list) list.scrollTop = 0;
    }, 350);
  }
  setTimeout(updateSidebarListFade, 400); // 높이 트랜지션(0.35s) 후 페이드 재계산
}

// 리스트 스크롤 시 바텀시트 높이 자동 확장/축소
function initSidebarScrollExpand() {
  const list = document.getElementById('campaignList');
  if (!list) return;
  let _fadeRaf = 0;
  list.addEventListener('scroll', () => {
    // 페이드(mask) 갱신은 프레임당 1회로 스로틀 → scroll 이벤트 폭주 시 과도한 스타일 계산 방지
    if (!_fadeRaf) _fadeRaf = requestAnimationFrame(() => { _fadeRaf = 0; updateSidebarListFade(); });
    if (!isMobileView()) return;
    const sidebar = document.getElementById('sidebar');
    if (!sidebar.classList.contains('expanded')) return;
    // 한번 full 확장되면 닫기 전까지 유지 (scrollTop=0 돼도 축소 안 함)
    if (list.scrollTop > 10 && !sidebar.classList.contains('expanded-full')) {
      // 스크롤 '도중'이라 CSS height 트랜지션(0.35s)을 돌리면 매 프레임 리스트 재레이아웃+스크롤
      // 관성이 겹쳐 심하게 버벅임 → 트랜지션을 억제해 즉시 전체높이로(스크롤 위치는 유지).
      setSheetTopMax();
      sidebar.style.transition = 'none';
      sidebar.classList.add('expanded-full');
      requestAnimationFrame(() => {
        sidebar.style.transition = ''; // 닫기 애니메이션용 트랜지션 복원
        // 콘텐츠가 전체높이보다 짧으면(몇 건) 스크롤 여지가 사라지는데, scroll 이벤트가 안 떠
        // 페이드 마스크가 '스크롤됨(상단 16px 페이드)' 상태로 굳어 맨 위 안내문구가 반쯤 가려짐
        // → 맨 위로 되돌리고 페이드 재계산(리스트가 길면 scrollTop 유지, 페이드만 갱신).
        if (list.scrollHeight <= list.clientHeight + 4) list.scrollTop = 0;
        updateSidebarListFade();
      });
    }
  }, { passive: true });
}

// ===== 매장 검색 (장소명 → 기존 등록 + 네이버 검색 통합) =====
let modalSelectedResultKey = null;
let lastNaverResults = [];
let lastSearchQuery = '';
let placeResultsVisibleCount = 10;
const PLACE_RESULTS_PAGE_SIZE = 10;

function renderActivePlaceCampaigns(placeId) {
  const today = getKSTTodayUTC();
  const active = campaigns.filter(c => c.placeId === placeId && !c.hidden && deadlineToUTC(c.deadline) >= today);
  if (!active.length) {
    return '<div class="place-campaign-preview"><div class="place-campaign-preview-empty">현재 진행중인 협찬이 없어요. 새 협찬을 등록해주세요.</div></div>';
  }
  const itemsHtml = active.map(c => {
    const color = getPlatformColor(c.platform);
    return `
      <div class="place-campaign-preview-item">
        <span class="place-campaign-tag" style="background:${color}29;color:${color}">${c.platform}</span>
        <span class="place-campaign-content">${c.content}</span>
      </div>`;
  }).join('');
  return `
    <div class="place-campaign-preview">
      <div class="place-campaign-preview-label">진행중인 협찬 ${active.length}건</div>
      <div class="place-campaign-preview-items">${itemsHtml}</div>
    </div>`;
}

function searchPlaceUnified() {
  const q = document.getElementById('inputName').value.trim();
  const listEl = document.getElementById('placeResultsList');
  if (!q) { showFieldError('inputName'); return; }
  clearFieldError('inputName');
  document.getElementById('inputName').blur();

  modalSelectedPlaceId = null;
  modalIsNewPlace = true;
  modalSelectedAddress = ''; modalSelectedLat = null; modalSelectedLng = null;
  modalSelectedResultKey = null;
  lastNaverResults = [];
  lastSearchQuery = q;
  placeResultsVisibleCount = PLACE_RESULTS_PAGE_SIZE;

  listEl.innerHTML = '<div class="search-hint">검색 중...</div>';

  fetch('/api/search-place?query=' + encodeURIComponent(q))
    .then(res => res.ok ? res.json() : [])
    .catch(() => [])
    .then(items => {
      lastNaverResults = items;
      renderPlaceResults();
    });
}

function loadMorePlaceResults() {
  placeResultsVisibleCount += PLACE_RESULTS_PAGE_SIZE;
  renderPlaceResults();
}

function renderPlaceResults() {
  const listEl = document.getElementById('placeResultsList');
  const normalize = s => s.replace(/\s/g, '').toLowerCase();
  const nq = normalize(lastSearchQuery);
  const existingMatches = places.filter(p => {
    const np = normalize(p.name);
    return np.includes(nq) || nq.includes(np);
  });

  const combined = [
    ...existingMatches.map(p => ({ type: 'existing', place: p })),
    ...lastNaverResults.map((item, i) => ({ type: 'naver', item, index: i }))
  ];
  const visibleEntries = combined.slice(0, placeResultsVisibleCount);

  const rowsHtml = visibleEntries.map(entry => {
    if (entry.type === 'existing') {
      const p = entry.place;
      const key = `existing:${p.id}`;
      const selected = modalSelectedResultKey === key;
      const rowHtml = `
        <div class="place-result-item ${selected ? 'selected' : ''}" onclick="selectExistingPlace(${p.id})">
          <div class="place-result-info">
            <div class="place-result-name">${p.name}</div>
            <div class="place-result-addr">${p.address}</div>
          </div>
          <span class="place-result-check ${selected ? 'selected' : ''}">✓</span>
        </div>`;
      return selected ? rowHtml + renderActivePlaceCampaigns(p.id) : rowHtml;
    }
    const { item, index } = entry;
    const key = `naver:${index}`;
    const selected = modalSelectedResultKey === key;
    const addr = (item.roadAddress || item.address).replace(/'/g, "\\'");
    const name = item.name.replace(/'/g, "\\'");
    return `
      <div class="place-result-item ${selected ? 'selected' : ''}" onclick="selectNaverPlace(${index}, '${name}', '${addr}')">
        <div class="place-result-info">
          <div class="place-result-name">${item.name}</div>
          <div class="place-result-addr">${item.roadAddress || item.address}</div>
        </div>
        <span class="place-result-check ${selected ? 'selected' : ''}">✓</span>
      </div>`;
  }).join('');

  if (!rowsHtml) {
    listEl.innerHTML = '<div class="search-hint error">검색 결과가 없어요. 매장명을 다시 확인해주세요.</div>';
    fixIosScrollReflow();
    return;
  }
  const moreButtonHtml = combined.length > placeResultsVisibleCount
    ? `<div class="place-result-more-wrap"><div class="place-result-more" onclick="loadMorePlaceResults()">더보기</div></div>`
    : '';
  listEl.innerHTML = rowsHtml + moreButtonHtml;
  fixIosScrollReflow();
}

// iOS Safari: -webkit-overflow-scrolling:touch 컨테이너에 동적으로 콘텐츠를
// 주입하면 스크롤 가능 영역이 재계산되지 않아 터치 스크롤이 안 먹는 버그 우회
function fixIosScrollReflow() {
  const body = document.getElementById('step1Body');
  if (!body) return;
  body.style.webkitOverflowScrolling = 'auto';
  requestAnimationFrame(() => { body.style.webkitOverflowScrolling = 'touch'; });
}

function selectExistingPlace(placeId) {
  const place = places.find(p => p.id === placeId);
  if (!place) return;
  const key = `existing:${placeId}`;

  if (modalSelectedResultKey === key) {
    modalSelectedPlaceId = null;
    modalIsNewPlace = true;
    modalSelectedAddress = ''; modalSelectedLat = null; modalSelectedLng = null;
    modalSelectedResultKey = null;
    renderPlaceResults();
    return;
  }

  modalSelectedPlaceId = placeId;
  modalIsNewPlace = false;
  modalSelectedAddress = place.address;
  modalSelectedLat = place.lat;
  modalSelectedLng = place.lng;
  modalSelectedResultKey = key;
  document.getElementById('inputName').value = place.name;
  clearFieldError('inputName');
  renderPlaceResults();
}

function isSimilarPlaceName(a, b) {
  const na = String(a || '').replace(/\s/g, '').toLowerCase();
  const nb = String(b || '').replace(/\s/g, '').toLowerCase();
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

function selectNaverPlace(index, name, address) {
  const key = `naver:${index}`;

  if (modalSelectedResultKey === key) {
    modalSelectedPlaceId = null;
    modalIsNewPlace = true;
    modalSelectedAddress = ''; modalSelectedLat = null; modalSelectedLng = null;
    modalSelectedResultKey = null;
    renderPlaceResults();
    return;
  }

  document.getElementById('inputName').value = name;
  clearFieldError('inputName');

  naver.maps.Service.geocode({ query: address }, function(status, response) {
    if (status !== naver.maps.Service.Status.OK || !response.v2.addresses?.length) {
      showToast('주소를 확인할 수 없어요. 다른 매장을 선택해주세요.');
      return;
    }
    const item = response.v2.addresses[0];
    const finalAddr = item.roadAddress || item.jibunAddress;
    const lat = parseFloat(item.y), lng = parseFloat(item.x);

    // 가까운 좌표(50m 이내) + 매장명까지 비슷해야 같은 장소로 판단
    // (코엑스/백화점처럼 한 건물에 여러 매장이 있으면 주소 geocoding이 건물 단위로 뭉쳐서 좌표만으론 구분 불가)
    const sameAddr = places.find(p => {
      const dLat = (p.lat - lat) * 111000;
      const dLng = (p.lng - lng) * 88000;
      const closeEnough = Math.sqrt(dLat * dLat + dLng * dLng) < 50;
      return closeEnough && isSimilarPlaceName(p.name, name);
    });
    if (sameAddr) {
      selectExistingPlace(sameAddr.id);
      showToast(`이미 등록된 장소예요: ${sameAddr.name}`);
      return;
    }

    modalSelectedPlaceId = null;
    modalIsNewPlace = true;
    modalSelectedAddress = finalAddr;
    modalSelectedLat = lat;
    modalSelectedLng = lng;
    modalSelectedResultKey = key;
    renderPlaceResults();
  });
}

// ===== 개인정보처리방침 / 이용약관 =====
const POLICY_CONTENT = {
  privacy: {
    title: '개인정보처리방침',
    body: `
      <p>무협맵(이하 '서비스')은 「개인정보 보호법」 및 「위치정보의 보호 및 이용 등에 관한 법률」을 준수하며, 이용자의 개인정보를 보호하기 위해 다음과 같이 처리방침을 둡니다. 본 방침은 서비스의 웹 및 모바일 앱(App Store·Google Play 등을 통해 배포되는 iOS·Android 앱)에 동일하게 적용됩니다.</p>
      <div class="about-section">
        <div class="about-section-title">1. 수집하는 개인정보 항목</div>
        <p class="about-desc">서비스는 필요한 최소한의 정보만 수집합니다.</p>
        <p class="about-desc">· 간편로그인 시(카카오·네이버·애플): 소셜 계정 식별자, 닉네임, 이메일, 프로필 사진(카카오·네이버, 선택 동의) (애플 로그인은 이용자 선택에 따라 비공개 이메일 전달(Private Relay) 주소일 수 있음)<br>
        · 프로필 등록 시: 블로그·인스타그램 주소, 프로필 사진<br>
        · 협찬 제보·신고 시: 닉네임, 블로그·인스타그램 링크 (로그인 사용자는 가입 시 이메일이 연계됨)<br>
        · 후기 등록 시: 네이버 블로그 게시글 URL, 블로그 필명, 게시물 제목·썸네일·발췌·게시일, 후기 좋아요 기록<br>
        · 위치정보: 이용자 단말기의 현재 위치 ('내 주변 협찬' 표시 목적)<br>
        · 내 장소·앱 알림 설정 시: 앱 푸시 토큰(Android: FCM / iOS: APNs)·기기 식별자, 내 장소(집·회사·여행지 등 장소명·주소·좌표·알림 반경·카테고리)<br>
        · 자동 수집: 접속 IP, 서비스 이용기록(협찬 조회·외부 링크 클릭)<br>
        · 이벤트 운영 시: 당첨자 휴대전화번호(경품 발송 목적)</p>
        <p class="about-desc">※ 비회원도 제보할 수 있으며, 이 경우 이메일은 수집하지 않습니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">2. 수집 및 이용 목적</div>
        <p class="about-desc">회원 식별 및 서비스 제공, 제보·신고·후기 내용 확인 및 노출·운영, 부정 이용 방지, 통계 분석을 통한 서비스 개선, 이벤트·참여 기회 제공 및 경품 발송(해당 시)을 위해 이용합니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">3. 위치정보의 처리</div>
        <p class="about-desc">'내 주변 협찬' 표시를 위해 단말기의 현재 위치를 일회성으로 이용하며, 해당 위치정보는 서버에 저장하지 않습니다. 이용자는 브라우저·기기 설정에서 위치 권한을 거부할 수 있고, 거부 시 내 주변 관련 기능만 제한됩니다. 다만 이용자가 앱에서 '내 장소'(집·회사·여행지 등)를 저장하거나 알림을 켜는 경우, 해당 장소의 장소명·주소·좌표·알림 반경·카테고리를 서버에 저장하며, 내 장소를 삭제하거나 알림을 끄거나 회원 탈퇴 시 삭제합니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">4. 보유 및 이용 기간</div>
        <p class="about-desc">· 회원 정보: 회원 탈퇴 시 지체 없이 파기<br>
        · 제보·신고 내용: 서비스 운영을 위해 보관하되, 탈퇴 시 작성자 계정과의 연결을 해제(닉네임 표기만 유지)<br>
        · 후기: 서비스 노출을 위해 보관하되, 이용자가 직접 삭제하거나 탈퇴 시 작성자 계정과의 연결을 해제<br>
        · 접속기록·IP·이용기록: 부정 이용 방지 및 통계 목적으로 1년간 보관 후 파기<br>
        · 위치정보(현재 위치): 저장하지 않음<br>
        · 내 장소 정보(장소명·주소·좌표·반경·카테고리), 앱 푸시 토큰(FCM/APNs): 내 장소 삭제·알림 해제 또는 회원 탈퇴 시까지 보유(삭제·해제 시 삭제)<br>
        · 프로필 사진: 변경·삭제 또는 회원 탈퇴 시까지 보유<br>
        · 이벤트 당첨자 연락처: 경품 발송 완료 후 즉시 파기<br>
        · 단, 관계 법령상 보존 의무가 있는 경우 해당 기간 동안 보관</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">5. 제3자 제공 및 처리위탁</div>
        <p class="about-desc">서비스는 원칙적으로 개인정보를 외부에 제공하지 않습니다. 간편로그인은 카카오·네이버·애플 인증을 이용하며 해당 사업자의 개인정보 처리에는 각 사의 방침이 적용됩니다. 또한 서비스 운영을 위해 클라우드 인프라(Vercel, Turso 등)에 데이터가 저장·처리되며, 앱 푸시 알림 발송을 위해 Google(Firebase Cloud Messaging, Android)·Apple(Apple Push Notification service, iOS)에 푸시 토큰이 전달됩니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">6. 외부 링크에 대한 책임</div>
        <p class="about-desc">서비스에 게시된 블로그·인스타그램 등 외부 링크는 외부 사이트로 연결됩니다. 외부 사이트의 콘텐츠 및 개인정보 처리에는 본 방침이 적용되지 않으며, 이에 대해 서비스는 책임지지 않습니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">7. 이용자의 권리</div>
        <p class="about-desc">이용자는 언제든 자신의 개인정보에 대한 열람·정정·삭제·처리정지를 요청할 수 있으며, 회원 탈퇴를 통해 직접 삭제할 수 있습니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">8. 개인정보 보호책임자</div>
        <p class="about-desc">개인정보 보호책임자: 무협맵 운영팀. 개인정보 관련 문의 및 권리 행사는 서비스 내 안내 채널을 통해 접수할 수 있습니다. (정식 오픈 시 책임자 성명·연락처를 기재합니다.)</p>
      </div>
      <div class="about-legal">
        <p>본 방침은 운영상·법령상 필요에 따라 변경될 수 있으며, 변경 시 서비스 내 공지합니다.</p>
      </div>`
  },
  operation: {
    title: '운영정책',
    body: `
      <p>시행일: 2026-06-19</p>
      <p>본 운영정책은 무협맵(이하 '서비스') 내 장소·협찬 정보의 등록, 중복 처리, 신고 및 분쟁 처리 기준을 정합니다. 이용약관의 하위 정책으로, 이용약관과 충돌하는 내용이 있을 경우 이용약관이 우선합니다.</p>
      <div class="about-section">
        <div class="about-section-title">1. 서비스의 성격</div>
        <p class="about-desc">무협맵은 여러 협찬 플랫폼(레뷰, 리뷰노트, 미블 등)에 흩어진 협찬 모집 정보를 지도 위에서 한눈에 볼 수 있도록 큐레이션하는 서비스입니다. 서비스는 협찬 캠페인의 운영 주체가 아니며, 신청·당첨·이행 등 협찬 진행은 각 플랫폼 및 업체와 이용자 간에 별도로 이루어집니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">2. 장소(Place) 등록 기준</div>
        <p class="about-desc">1. 장소는 실제로 존재하는 매장/공간이어야 하며, 허위 장소 등록은 금지됩니다.<br>
        2. 장소 등록 시 장소명, 주소(도로명주소 기준 지오코딩 좌표), 카테고리를 필수로 입력합니다.<br>
        3. 동일 장소가 이미 등록되어 있는 경우: 이름 유사도(포함관계) 기준으로 "이미 등록된 장소" 목록을 안내하고, 선택한 주소 좌표가 기존 장소와 50m 이내이면 중복 등록 경고를 표시합니다.<br>
        4. 주소 검색은 건물(도로명주소) 단위까지만 식별되며, 층/호 등 상세 단위는 구분하지 않습니다. 같은 건물에 입점한 서로 다른 매장은 경고 확인 후 별개 장소로 등록할 수 있습니다.<br>
        5. 한 번 등록된 장소의 이름·주소는 임의로 변경되지 않으며, 동일 장소에 대한 추가 협찬 제보는 기존 장소에 캠페인으로 귀속됩니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">3. 협찬(Campaign) 등록 기준</div>
        <p class="about-desc">1. 협찬 등록 시 채널(블로그/클립/인스타그램/유튜브 등 복수 선택 가능), 모집 플랫폼, 협찬 내용, 모집 마감일을 필수로 입력합니다.<br>
        2. 협찬 신청 링크는 선택 입력 사항입니다. 로그인이 필요하거나 신뢰하기 어려운 링크는 등록을 보류할 수 있습니다.<br>
        3. 마감일이 지난 협찬은 지도 핀 및 목록에서 자동으로 비노출됩니다.<br>
        4. 동일 장소에 복수의 협찬이 동시에 진행 중인 경우 모두 노출됩니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">4. 최초 제보자(Founder) 표시</div>
        <p class="about-desc">1. 특정 장소를 최초로 등록한 이용자는 해당 장소에 "최초 제보자"로 영구 표시됩니다(닉네임 및 선택적으로 입력한 SNS/블로그 링크).<br>
        2. 최초 제보자 표시는 변경·이전되지 않으며, 동일 장소에 추가되는 협찬 제보자는 별도로 표시되지 않습니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">5. 신고 및 비노출 처리</div>
        <p class="about-desc">1. 다음에 해당하는 정보는 신고 대상입니다: 허위 장소, 종료된 협찬을 마감일 변경 없이 방치, 부적절한 콘텐츠, 타인의 권리를 침해하는 정보.<br>
        2. 신고가 누적되어 일정 기준을 초과하는 경우 서비스 운영자가 사전 통지 없이 해당 정보를 비노출 처리할 수 있습니다.<br>
        3. 비노출 처리에 이의가 있는 경우 고객센터를 통해 소명할 수 있으며, 소명이 합리적인 경우 재노출됩니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">6. 정보 오류 정정</div>
        <p class="about-desc">1. 등록된 정보(주소, 영업 종료 여부, 협찬 내용 등)가 실제와 다른 경우 누구나 정정을 제보할 수 있습니다.<br>
        2. 정정 제보가 다수 접수되거나 명백한 오류(예: 폐업 확인)가 확인되면 운영자가 직접 수정·비노출 처리할 수 있습니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">7. 정책의 변경</div>
        <p class="about-desc">운영정책은 서비스 운영 방식 변경에 따라 수정될 수 있으며, 변경 시 서비스 내 공지를 통해 안내합니다.</p>
      </div>`
  },
  terms: {
    title: '이용약관',
    body: `
      <div class="about-section">
        <div class="about-section-title">제1조 (목적)</div>
        <p class="about-desc">본 약관은 무협맵(이하 '서비스')이 제공하는 협찬 정보 탐색 서비스의 이용 조건 및 절차를 규정함을 목적으로 합니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">제2조 (서비스의 성격)</div>
        <p class="about-desc">서비스는 여러 플랫폼에 흩어진 협찬 정보를 지도 위에서 탐색할 수 있도록 돕는 정보 제공 서비스이며, 협찬의 신청·진행·이행에 직접 관여하지 않습니다. 서비스는 웹 및 모바일 앱(App Store·Google Play 등을 통해 배포되는 iOS·Android 앱) 형태로 제공되며, 별도로 정하지 않는 한 본 약관이 동일하게 적용됩니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">제3조 (위치기반 서비스)</div>
        <p class="about-desc">서비스는 '내 주변 협찬' 등 위치기반 기능을 제공합니다. 위치정보는 이용자 단말기에서 일회성으로 이용되며 서버에 저장되지 않고, 이용자는 기기 설정에서 위치 권한을 거부할 수 있습니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">제4조 (이용자의 의무)</div>
        <p class="about-desc">이용자는 협찬 정보 제보 시 사실에 기반한 정확한 정보를 등록해야 하며, 허위 정보 등록 시 서비스 이용이 제한될 수 있습니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">제5조 (게시물·후기 및 외부 링크)</div>
        <p class="about-desc">서비스에 게시된 협찬 정보는 이용자의 제보를 기반으로 합니다. 또한 이용자는 방문 후기를 자신이 작성한 네이버 블로그 등 외부 게시물의 링크·요약(제목·썸네일·발췌) 형태로 등록할 수 있으며, 후기의 내용·저작권에 대한 책임은 작성자에게 있습니다. 게시물·후기에 포함된 블로그·인스타그램 등 외부 링크는 외부 사이트로 연결되며, 외부 사이트의 콘텐츠·운영에 대해 서비스는 책임지지 않습니다. 서비스는 허위·부적절하거나 타인의 권리를 침해하는 게시물·후기를 사전 통지 없이 숨김 또는 삭제할 수 있습니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">제6조 (이벤트 및 보상)</div>
        <p class="about-desc">서비스는 제보왕·포인트 등 이벤트 및 보상 제도를 운영할 수 있으며, 세부 기준은 운영정책 또는 별도 공지에 따릅니다. 허위·부정 제보는 보상에서 제외·차감될 수 있습니다. 경품 수령 등은 이용자 본인 계정을 통해서만 확인하며, 서비스는 외부 연락을 통한 개인정보·금전 요구를 하지 않으니 사칭에 유의하시기 바랍니다.</p>
      </div>
      <div class="about-section">
        <div class="about-section-title">제7조 (책임의 제한)</div>
        <p class="about-desc">서비스에 게시된 협찬 정보의 정확성·최신성에 대해 서비스는 보증하지 않으며, 협찬 신청 및 진행과 관련한 권리와 책임은 각 플랫폼 및 업체에 있습니다.</p>
      </div>
      <div class="about-legal">
        <p>본 약관은 서비스 운영상 필요에 따라 변경될 수 있으며, 변경 시 서비스 내 공지합니다.</p>
      </div>`
  }
};

function openPolicy(type) {
  const data = POLICY_CONTENT[type];
  if (!data) return;
  if (isPcMyInfo()) pcMyCloseSubs('policyOverlay');  // PC MY: 오른쪽 상세에 약관만
  document.getElementById('policyTitle').textContent = data.title;        // PC 정적 헤더
  document.getElementById('policyStickyTitle').textContent = data.title;  // 모바일 스크롤 시 sticky 헤더
  document.getElementById('policyStickyHeader').classList.remove('show');
  const body = document.getElementById('policyBody');
  // 모바일: 제보하기처럼 큰 타이틀(scroll-header)이 본문 위에서 스크롤되어 사라지고 sticky가 등장
  body.innerHTML = `<div class="modal-scroll-header" id="policyScrollHeader"><button class="mlset-back" onclick="closePolicy()" aria-label="뒤로"><svg width="11" height="20" viewBox="0 0 11 20" fill="none"><path d="M10 1L1 10L10 19" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button><h2>${data.title}</h2></div>` + data.body;
  const ov = document.getElementById('policyOverlay');
  ov.classList.add('open');
  void ov.offsetHeight;   // display:none→flex 반영 후에 리셋해야 브라우저의 스크롤 복원을 막음
  body.scrollTop = 0;
  bindMobileScrollHeader('policyBody', 'policyScrollHeader', 'policyStickyHeader');
}
function closePolicy() {
  closeSheetSlide('policyOverlay', () => resetModalScroll('policyOverlay'));
}

// ===== 우측 슬라이드 메뉴 =====
function openSideMenu() {
  document.getElementById('sideMenuOverlay').classList.add('open');
}
function closeSideMenu() {
  document.getElementById('sideMenuOverlay').classList.remove('open');
}

// ===== 하단 GNB 탭 전환 (Phase 1 뼈대, 모바일 전용) =====
// home = 기존 지도 화면 유지, 그 외 = tab-view 오버레이(현재 placeholder).
// body.tab-active 클래스로 홈 외 탭에서 지도 크롬(상단검색/캐릭터/현재위치/시트) 숨김.
// 탭 선택 시 가벼운 햅틱. 네이티브 앱(Capacitor Haptics) 우선 → 안드 웹은 navigator.vibrate 폴백.
// iOS 웹(WKWebView)은 웹 진동 API 미지원이라 Haptics 플러그인이 앱에 추가되면 그때부터 동작(앱 재빌드 필요).
function hapticTap() {
  try {
    const H = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Haptics;
    const plat = (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || '';
    if (plat === 'android') {
      // 안드는 impact LIGHT가 약해 체감 안 됨 → 짧은 진동 1회(웹뷰 Vibration, 권한 있음).
      if (navigator.vibrate) { navigator.vibrate(35); return; }
      if (H && H.vibrate) { H.vibrate({ duration: 35 }); return; }
      return;
    }
    if (H && typeof H.impact === 'function') { H.impact({ style: 'LIGHT' }); return; }
    if (navigator.vibrate) navigator.vibrate(15);
  } catch (e) {}
}
const GNB_TABS = ['home', 'places', 'favorites', 'community', 'my'];

// ===== GNB 커뮤니티 '새글' 알림 점 (후기·서이추 추가 시 표시, 커뮤니티 열람 시 제거) =====
// 서버 ?community=latest(최신 유저글 시각) vs localStorage '마지막 본 시각' 비교. 모바일(#communityDot)+PC(#communityDotPc) 동시 토글.
let _communityLatestAt = 0;
function getCommunitySeenAt() { try { return Number(localStorage.getItem('communitySeenAt')) || 0; } catch (e) { return 0; } }
function updateCommunityDot() {
  const on = _communityLatestAt > 0 && _communityLatestAt > getCommunitySeenAt();
  ['communityDot', 'communityDotPc'].forEach(id => { const el = document.getElementById(id); if (el) el.hidden = !on; });
}
function markCommunitySeen() {
  try { localStorage.setItem('communitySeenAt', String(Math.max(_communityLatestAt, Date.now()))); } catch (e) {}
  updateCommunityDot();
}
async function initCommunityDot() {
  try { const r = await fetch('/api/places?community=latest').then(x => x.ok ? x.json() : null); _communityLatestAt = (r && Number(r.latestAt)) || 0; } catch (e) {}
  updateCommunityDot();
}

function switchTab(tab, opts) {
  if (GNB_TABS.indexOf(tab) < 0) tab = 'home';
  // opts.silent=프로그램 전환(예: 댓글 푸시 탭) → 햅틱·GNB 클릭 집계 제외(실제 GNB 탭만 집계·뻥튀기 방지).
  const silent = !!(opts && opts.silent);
  if (!silent) {
    hapticTap();
    // GNB 탭 클릭수 집계(fire-and-forget) — 어느 메뉴를 많이 쓰나(어드민 대시보드). 운영자 IP는 서버에서 제외.
    try { fetch('/api/places?visit=gnb&tab=' + encodeURIComponent(tab), { method: 'POST', keepalive: true }).catch(function () {}); } catch (e) {}
  }
  resetMapSearch();  // 하단 GNB 누르면 검색 핀·FAB 제거 + 검색어 리셋
  document.querySelectorAll('.gnb-tab').forEach(function (b) {
    b.classList.toggle('active', b.getAttribute('data-tab') === tab);
  });
  GNB_TABS.forEach(function (t) {
    if (t === 'home') return;
    const v = document.getElementById('tabView-' + t);
    if (v) v.hidden = (t !== tab);
  });
  // 홈/즐겨찾기는 '지도 모드'(전체화면 tabView 아님) → tab-active를 켜지 않아 지도+바텀시트가 보임.
  document.body.classList.toggle('tab-active', tab !== 'home' && tab !== 'favorites');
  // 즐겨찾기 모드(지도+바텀시트 스코프) 진입/해제 — 다른 탭으로 가면 반드시 해제.
  if (tab === 'favorites') { enterFavMode(); }
  else if (_favMode) { exitFavMode(); }
  if (tab === 'places') {
    renderMyPlaces();
    // 제보/신고와 동일: 스크롤 시 컴팩트 sticky 헤더 노출 (스크롤러는 #mlScroll)
    bindMobileScrollHeader('mlScroll', 'mlScrollHeader', 'mlStickyHeader');
    const sh = document.getElementById('mlStickyHeader'); if (sh) sh.classList.remove('show');
    const sc = document.getElementById('mlScroll'); if (sc) sc.scrollTop = 0;
  }
  if (tab === 'community') {
    bindMobileScrollHeader('cmScroll', 'cmScrollHeader', 'cmStickyHeader');
    // 이미 렌더됐으면(홈 갔다 재진입) 스크롤·세그먼트·목록 그대로 유지 — 재렌더/스크롤리셋 안 함(#2)
    if (!_cmRendered) {
      const sh = document.getElementById('cmStickyHeader'); if (sh) sh.classList.remove('show');
      const sc = document.getElementById('cmScroll'); if (sc) sc.scrollTop = 0;
      openCommunity();
    }
    markCommunitySeen();  // 커뮤니티 열람 → GNB 새글 점 제거(봤음 기록)
    trackCmSeg(_cmSeg);   // 진입 시 현재 보는 세그(기본=수다방) 조회 1
  }
  if (tab === 'my') {
    // MY 탭: 기존 '메뉴'를 흡수(로그인/내정보/신고/소개/약관 등). 제보하기는 제외(후기+매장등록으로 대체 방향).
    // 다른 서브화면과 동일하게 전체 콘텐츠가 스크롤되고, 큰 'MY'(scroll-header)가 사라지면 compact sticky 등장.
    renderMyPage();
    loadMyStats();  // 기여통계는 MY 열 때만 지연 로드(me?stats=1) → 로드 후 재렌더

    const sticky = document.getElementById('myStickyHeader'); if (sticky) sticky.classList.remove('show');
    const sc = document.getElementById('myScroll'); if (sc) sc.scrollTop = 0;
    bindMobileScrollHeader('myScroll', 'myScrollHeader', 'myStickyHeader');
  }
}

// ===== 즐겨찾기(관심 매장) =====
// 로그인 계정 기반. _favorites = 내가 저장한 placeId Set. 매장상세 ★ 토글 + PC 즐겨찾기 '모드'(지도+사이드바 스코프).
// API: GET /api/users?favorites=1 (목록+활성캠페인) / POST ?favorites=toggle {placeId} (추가·해제). [[api-db]]
let _favorites = new Set();
let _favItems = [];   // 즐겨찾기 목록 마지막 스냅샷(places/campaigns 병합 소스)
let _favMode = false; // PC 즐겨찾기 모드(지도·사이드바를 내 즐겨찾기로 스코프) 여부
let _favLoading = false;
let _preFavView = null; // 즐겨찾기 진입 직전 지도 뷰(center/zoom) — 나갈 때 복원(전국 줌아웃 유지+버벅임 방지)
let _favBusy = new Set(); // 토글 처리 중인 placeId(연타/경합 방지 잠금)
let _favMergedPlaceIds = new Set(); // 즐겨찾기 모드에서 places에 새로 push한 매장id(종료/죽은 매장 포함) — 홈 복귀 시 언머지

function _favEsc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function isFavorited(placeId) { return _favorites.has(Number(placeId)); }

// 로그인 유저의 즐겨찾기 placeId 집합을 서버에서 로드(비로그인은 비움). refreshAuthUI에서 호출.
async function loadFavorites() {
  if (!currentUser) { _favorites = new Set(); return; }
  try {
    const res = await fetch('/api/users?favorites=1', { credentials: 'same-origin' });
    if (!res.ok) return;
    const arr = await res.json();
    if (Array.isArray(arr)) { _favItems = arr; _favorites = new Set(arr.map(f => Number(f.placeId))); }
  } catch (e) {}
}

// 매장상세(모바일 시트·PC 카드)의 ★ 버튼 — 즐겨찾기 상태면 금색 채움, 아니면 회색 아웃라인.
function favStarHtml(placeId) {
  const on = isFavorited(placeId);
  return `<button class="fav-star${on ? ' on' : ''}" data-place="${placeId}" aria-label="즐겨찾기" aria-pressed="${on ? 'true' : 'false'}" onclick="event.stopPropagation(); toggleFavorite(${placeId}, this);"><span class="fav-star-icons" aria-hidden="true"><img class="fav-star-off" src="image/ic_fav.svg" width="20" height="20" alt=""><img class="fav-star-on" src="image/ic_fav_on.svg" width="20" height="20" alt=""></span></button>`;
}

// 화면에 떠 있는 해당 매장 ★ 버튼들(모바일/PC 공존 가능) 상태 동기화
function updateFavStars(placeId) {
  const on = isFavorited(placeId);
  document.querySelectorAll('.fav-star[data-place="' + Number(placeId) + '"]').forEach(b => {
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

// Only the initiating button moves; login sync, server reconciliation and rollback stay instant.
function animateFavStar(btn, on) {
  if (!btn || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const icons = btn.querySelector('.fav-star-icons');
  if (!icons) return;
  icons.getAnimations().forEach(a => a.cancel());
  // 별 팝 — ON은 크게 튀는 오버슈트(바운스), OFF는 담백.
  icons.animate(
    on ? [
      { transform: 'scale(1)', offset: 0 },
      { transform: 'scale(0.6)', offset: 0.15 },
      { transform: 'scale(1.4)', offset: 0.5 },
      { transform: 'scale(0.9)', offset: 0.72 },
      { transform: 'scale(1)', offset: 1 },
    ] : [
      { transform: 'scale(1)', offset: 0 },
      { transform: 'scale(0.8)', offset: 0.4 },
      { transform: 'scale(1)', offset: 1 },
    ],
    { duration: on ? 440 : 180, easing: 'cubic-bezier(0.34, 1.4, 0.5, 1)', fill: 'none' }
  );
  if (!on) return;                 // 반짝 버스트는 ON(찜 추가)에만
  // 링 펄스 + 방사형 반짝 파티클(주입 후 자동 제거). transform/opacity만 사용.
  const burst = document.createElement('span');
  burst.className = 'fav-burst';
  const ring = document.createElement('i');
  ring.className = 'fav-burst-ring';
  burst.appendChild(ring);
  const N = 6;
  for (let i = 0; i < N; i++) {
    const p = document.createElement('i');
    p.className = 'fav-burst-p';
    p.style.transform = 'rotate(' + (i * (360 / N)) + 'deg)';
    burst.appendChild(p);
  }
  btn.appendChild(burst);
  setTimeout(() => burst.remove(), 650);
}

async function toggleFavorite(placeId, btn) {
  placeId = Number(placeId);
  if (!currentUser) {
    showToast('로그인하면 관심 매장을 저장할 수 있어요');
    if (typeof openLoginSheet === 'function') { try { openLoginSheet(); } catch (e) {} }
    return;
  }
  // 연타/경합 방지: 같은 매장 토글이 처리 중이면 무시(서버 응답 올 때까지 잠금).
  if (_favBusy.has(placeId)) return;
  _favBusy.add(placeId);
  const setBusy = (b) => document.querySelectorAll('.fav-star[data-place="' + placeId + '"]').forEach(el => el.classList.toggle('busy', b));
  setBusy(true);
  const wasOn = isFavorited(placeId);
  // Enable crossfade only for this user action, never for bulk synchronization.
  if (btn) {
    btn.classList.add('just-toggled');
    clearTimeout(btn._favMotionTimer);
    btn._favMotionTimer = setTimeout(() => btn.classList.remove('just-toggled'), 300);
  }
  if (wasOn) _favorites.delete(placeId); else _favorites.add(placeId);  // 낙관적
  updateFavStars(placeId);
  animateFavStar(btn, !wasOn);
  // 즐겨찾기 모드: OFF면 리스트·지도 핀에서 '즉시' 제거(서버 응답 안 기다림). 지연 제거로 생기던
  //  "몇 초 뒤 사라짐 + 그 사이 재ON 시 유지" 혼란 방지.
  if (_favMode) { renderMarkers(); renderSidebar(); }
  try {
    const res = await fetch('/api/users?favorites=toggle', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ placeId }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || 'fail');
    // 서버 확정값이 낙관값과 다르면(드문 경합) 보정.
    const serverOn = !!d.favorited;
    if (serverOn !== _favorites.has(placeId)) {
      if (serverOn) _favorites.add(placeId); else _favorites.delete(placeId);
      updateFavStars(placeId);
      if (_favMode) { renderMarkers(); renderSidebar(); }
    }
    showToast(serverOn ? '즐겨찾기에 추가했어요' : '즐겨찾기에서 뺐어요');
  } catch (e) {
    if (wasOn) _favorites.add(placeId); else _favorites.delete(placeId);  // 롤백
    updateFavStars(placeId);
    if (_favMode) { renderMarkers(); renderSidebar(); }  // 롤백 반영
    showToast(e.message === 'limit_reached' ? '즐겨찾기는 최대 200개까지예요' : '잠시 후 다시 시도해주세요');
  } finally {
    _favBusy.delete(placeId);
    setBusy(false);
  }
}

// 즐겨찾기 목록(활성 캠페인 포함)을 서버에서 받아 places/campaigns in-memory에 병합.
//  지도 핀·사이드바 카드가 모두 in-memory 기준으로 그려지므로, 화면 밖 즐겨찾기도 이걸로 확보.
async function loadFavoritesFull() {
  if (!currentUser) { _favItems = []; _favorites = new Set(); return; }
  let arr = [];
  try {
    const res = await fetch('/api/users?favorites=1', { credentials: 'same-origin' });
    if (!res.ok) return;
    arr = await res.json();
    if (!Array.isArray(arr)) arr = [];
  } catch (e) { return; }
  _favItems = arr;
  _favorites = new Set(arr.map(f => Number(f.placeId)));
  // ⚠️ 즐겨찾기 모드일 때만 병합: 백그라운드 fetch가 끝나기 전 홈으로 나가면(exitFavMode가 이미 정리함)
  //  여기서 다시 places를 오염시켜 '마감 즐겨찾기 매장'이 홈에 재등장하던 레이스 방지(2026-11-20).
  if (_favMode) _mergeFavIntoPlaces();
}

// _favItems(즐겨찾기 전체)를 in-memory places/campaigns에 병합(멱등). 화면 밖·캠페인 없는 즐겨찾기도 지도 핀·리스트에서 확보.
function _mergeFavIntoPlaces() {
  for (const f of _favItems) {
    const pid = Number(f.placeId);
    if (!places.find(p => p.id === pid)) {
      places.push({ id: pid, name: f.name, address: f.address, category: f.category || '', lat: f.lat, lng: f.lng, hasReview: (f.reviewCount || 0) > 0 });
      _favMergedPlaceIds.add(pid); // 홈 복귀 시 걷어낼 후보(원래 places엔 없던=활성/후기 아닌 종료 매장)
    }
    (f.campaigns || []).forEach(c => {
      if (!_loadedCampaignIds.has(c.id)) { _loadedCampaignIds.add(c.id); campaigns.push(c); }
    });
  }
  invalidateActiveCache();
}

// 즐겨찾기 모드 진입: 지도+사이드바(PC 좌측패널/모바일 바텀시트)를 내 즐겨찾기로 스코프.
function setSidebarTitle(favMode) {
  const el = document.querySelector('.sidebar-title');
  if (el) el.textContent = favMode ? '즐겨찾기' : '모집 중인 협찬';
}
async function enterFavMode() {
  // 진입 직전(아직 fav 아님) 지도 뷰 저장 → 나갈 때 복원(fitMapToFavorites 줌아웃이 홈까지 유지되던 것 방지)
  if (!_favMode && map) { try { const c = map.getCenter(); _preFavView = { lat: c.lat(), lng: c.lng(), zoom: map.getZoom() }; } catch (e) { _preFavView = null; } }
  _favMode = true;
  document.body.classList.add('fav-mode');   // 즐겨찾기 모드: 라이브 캐릭터·PC 앱다운로드 숨김(CSS)
  setSidebarTitle(true);
  if (_favItems.length) {
    // 이미 로그인 때 받아둔 전체 목록 즉시 병합 → 리스트·지도 핀을 느린 재호출 대기 없이 바로 전부 표시
    _mergeFavIntoPlaces();
    renderMarkers(); renderSidebar();
    fitMapToFavorites();
    // 백그라운드로 최신 캠페인/목록 반영(조용히 재렌더)
    loadFavoritesFull().then(() => { if (_favMode) { renderMarkers(); renderSidebar(); } });
  } else {
    // 최초(목록 미로드): 로딩 표시 후 받아옴
    _favLoading = true;
    renderMarkers(); renderSidebar();
    await loadFavoritesFull();
    _favLoading = false;
    if (!_favMode) return;              // 로드 중 다른 탭으로 이동했으면 중단
    renderMarkers(); renderSidebar();
    fitMapToFavorites();
  }
}

// 즐겨찾기 모드 진입 시 지도를 내 즐겨찾기 매장 전체 범위로 맞춤.
//  - 지도가 직전 위치/줌 그대로면 다른 지역 즐겨찾기 핀이 화면 밖이라 안 보임 → 전체 bounds로 fit.
//  - 0개=스킵, 1개=그 지점으로 이동(적당 줌). PC 좌측 즐겨찾기 패널(≈360px)에 안 가리게 좌측 패딩 크게.
function fitMapToFavorites() {
  if (!map || !window.naver || !naver.maps) return;
  const pts = [];
  _favorites.forEach(id => {
    const p = places.find(x => x.id === id);
    if (p && !p.hidden && isFinite(p.lat) && isFinite(p.lng)) pts.push(p);
  });
  if (!pts.length) return;
  try {
    if (pts.length === 1) { map.setCenter(new naver.maps.LatLng(pts[0].lat, pts[0].lng)); map.setZoom(14); return; }
    // 즐겨찾기가 전국에 흩어져 있으면(span 큼) 전체 fit은 zoom<11로 빠져 ① 협찬 미로드 ② 2만 매장
    //  클러스터링으로 버벅임 → 현재 보던 위치에서 가장 가까운 즐겨찾기 중심 + zoom 13(멀리 건 리스트에서 탭).
    let minLat = pts[0].lat, maxLat = pts[0].lat, minLng = pts[0].lng, maxLng = pts[0].lng;
    for (const p of pts) { minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat); minLng = Math.min(minLng, p.lng); maxLng = Math.max(maxLng, p.lng); }
    if ((maxLat - minLat) > 0.35 || (maxLng - minLng) > 0.35) {
      let rlat = pts[0].lat, rlng = pts[0].lng;
      try { const c = map.getCenter(); rlat = c.lat(); rlng = c.lng(); } catch (e) {}
      let best = pts[0], bestD = Infinity;
      for (const p of pts) { const d = (p.lat - rlat) ** 2 + (p.lng - rlng) ** 2; if (d < bestD) { bestD = d; best = p; } }
      map.setCenter(new naver.maps.LatLng(best.lat, best.lng)); map.setZoom(13);
      return;
    }
    let b = new naver.maps.LatLngBounds(
      new naver.maps.LatLng(pts[0].lat, pts[0].lng),
      new naver.maps.LatLng(pts[0].lat, pts[0].lng)
    );
    for (const p of pts) b = b.extend(new naver.maps.LatLng(p.lat, p.lng));
    // PC는 좌측 패널(≈360px)이 지도를 덮으므로 좌측 패딩을 크게(핀이 패널 뒤로 숨지 않게).
    // 객체 패딩은 naver 버전에 따라 미지원일 수 있어 실패 시 숫자 패딩으로 폴백(그래도 전체는 보임).
    const pad = isMobileView() ? { top: 80, right: 40, bottom: 140, left: 40 } : { top: 80, right: 60, bottom: 80, left: 400 };
    try { map.fitBounds(b, pad); }
    catch (e2) { map.fitBounds(b, 60); }
  } catch (e) {}
}
function exitFavMode() {
  if (!_favMode) return;
  _favMode = false;
  document.body.classList.remove('fav-mode');
  setSidebarTitle(false);
  // 진입 직전 뷰로 복원 → 홈이 전국 줌아웃 상태로 뜨며 2만 매장 클러스터링으로 버벅이던 것 방지.
  if (_preFavView && map) { try { map.setCenter(new naver.maps.LatLng(_preFavView.lat, _preFavView.lng)); map.setZoom(_preFavView.zoom); } catch (e) {} }
  _preFavView = null;
  // 즐겨찾기로 끌어온 매장 중 '홈 자격 없는 것'(활성 캠페인·후기 모두 없는 종료/죽은 매장)을 홈 복귀 시 제거.
  //  places 불변식='활성 캠페인 OR 후기'를 복원 → 안 하면 종료된 즐겨찾기 매장이 홈 지도에 핀으로 남음(renderMarkers 홈 분기가
  //  채널필터 '전체'일 때 hasActiveCampaign 검사를 단락시켜 불변식에 의존하기 때문). 후기/활성 있는 즐겨찾기는 홈 콘텐츠라 유지.
  //  재진입 때 _mergeFavIntoPlaces가 _favItems에서 다시 병합하므로 제거해도 안전.
  if (_favMergedPlaceIds.size) {
    const drop = new Set();
    _favMergedPlaceIds.forEach(id => { const p = places.find(pp => pp.id === id); if (p && !p.hasReview && !hasActiveCampaign(id)) drop.add(id); });
    if (drop.size) { for (let i = places.length - 1; i >= 0; i--) if (drop.has(places[i].id)) places.splice(i, 1); }
    _favMergedPlaceIds.clear();
  }
  renderMarkers(); renderSidebar();
}

// 즐겨찾기 모드 사이드바 — 로그인 안내 / 로딩 / 빈 / 내 즐겨찾기 전체(마감임박순, 모집없음은 맨 아래)
// 즐겨찾기 전용 카드(Figma 2554:59395): [썸네일56 + 매장명›/주소 + ★금색] + 테두리박스(활성 캠페인 전부: 채널+content+D-day + "{플랫폼} 신청하기" CTA). 홈 카드와 다른 '펼침형' 레이아웃.
function favItemHtml(place) {
  const active = getActiveCampaigns(place.id);
  const chevron = `<svg class="fav-name-arrow" width="5" height="9" viewBox="0 0 5 9" fill="none"><path d="M0.6 0.8L4 4.5L0.6 8.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  let boxHtml;
  if (active.length) {
    boxHtml = active.map((c, i) => {
      const dl = getDeadlineText(c.deadline);
      const ddayHtml = dl ? `<span class="fav-dday ${dl.urgent ? 'urgent' : ''}">${dl.text}</span>` : '';
      const chIconsHtml = (c.channels || []).map(ch => CHANNEL_ICONS[ch] ? `<img src="${CHANNEL_ICONS[ch]}" width="20" height="20" alt="${ch}">` : '').join('');
      const slug = PLATFORM_SLUG[c.platform];
      const platIc = slug ? `<img class="fav-apply-ic" src="image/pin_plat_${slug}.png" width="24" height="24" alt="">` : '';
      const _link = campaignLink(c);
      const applyHtml = _link
        ? `<a class="fav-apply-box" href="${httpUrl(_link)}" target="_blank" onclick="event.stopPropagation();trackCampaignClick(${c.id})">${platIc}<span class="fav-apply-text">${c.platform} 신청하기</span></a>`
        : `<div class="fav-apply-box fav-apply-box--none">${platIc}<span class="fav-apply-text">${c.platform}</span></div>`;
      const divider = i > 0 ? '<div class="fav-camp-divider"></div>' : '';
      return `${divider}<div class="fav-camp">
        <div class="fav-camp-head">
          ${chIconsHtml ? `<span class="fav-ch-icons">${chIconsHtml}</span>` : ''}
          <span class="fav-camp-title">${c.content}</span>
          ${ddayHtml}
        </div>
        ${applyHtml}
      </div>`;
    }).join('');
  } else {
    boxHtml = `<div class="fav-camp-empty">현재 모집 중인 캠페인이 없습니다.</div>`;
  }
  return `<div class="fav-card">
    <div class="fav-head" onclick="focusPlace(${place.id})">
      ${placeThumbHtml(place, 'fav-thumb')}
      <div class="fav-head-body">
        <div class="fav-name-row">
          <span class="fav-name">${place.name}</span>
          ${chevron}
          ${favStarHtml(place.id)}
        </div>
        <div class="fav-address">${place.address || ''}</div>
      </div>
    </div>
    <div class="fav-camp-box-wrap"><div class="fav-camp-box">${boxHtml}</div></div>
  </div>`;
}

function renderFavSidebar(list, countEl) {
  _sbRenderedBounds = null;   // 즐겨찾기 모드는 뷰포트 무관 → stale/뷰변경 판정 비활성
  if (!currentUser) {
    countEl.textContent = '';
    list.innerHTML = `
      <div class="empty-state">
        <img src="image/img_list_80.png" alt="" class="empty-img">
        <p>로그인하고 관심 매장을 저장해보세요.<br>매장 상세에서 ★을 누르면 여기 모여요.</p>
        <button class="fav-login-btn" onclick="(typeof openLoginSheet==='function')&&openLoginSheet()">로그인</button>
      </div>`;
    return;
  }
  if (_favLoading && !_favItems.length) {
    countEl.textContent = '';
    list.innerHTML = '<div class="sidebar-loading"></div>';
    return;
  }
  // 리스트는 '이미 로그인 때 받아둔 전체 즐겨찾기(_favItems)' 기준으로 그린다.
  //  - 지도 경량화로 캠페인 없는 즐겨찾기는 places에 없어, places.find로 그리면 loadFavoritesFull(느린 재호출) 완료 전까지
  //    리스트에서 빠져 보임 → _favItems로 바로 전부 표시(캠페인 정보는 있으면 places 항목으로 보강).
  const favPlaces = [];
  const _seen = new Set();
  for (const f of _favItems) {
    const id = Number(f.placeId);
    if (_seen.has(id)) continue; _seen.add(id);
    const p = places.find(x => x.id === id) || { id, name: f.name, address: f.address, category: f.category || '', lat: f.lat, lng: f.lng, hasReview: (f.reviewCount || 0) > 0 };
    if (!p.hidden) favPlaces.push(p);
  }
  countEl.textContent = favPlaces.length;
  if (!favPlaces.length) {
    list.innerHTML = `
      <div class="empty-state">
        <img src="image/img_list_80.png" alt="" class="empty-img">
        <p>아직 즐겨찾기한 매장이 없어요.<br>매장 상세에서 ★을 눌러 저장해보세요.</p>
      </div>`;
    return;
  }
  // 정렬: ①모집 없음(활성 0)은 항상 맨 아래 ②그 안에서 마감임박순(상시=Infinity는 뒤) ③동률은 세션 셔플.
  const _ed = new Map();
  for (const p of favPlaces) _ed.set(p.id, earliestDeadlineOf(p));
  favPlaces.sort((a, b) => {
    const aAct = hasActiveCampaign(a.id), bAct = hasActiveCampaign(b.id);
    if (aAct !== bAct) return aAct ? -1 : 1;
    const da = _ed.get(a.id), db = _ed.get(b.id);
    if (da !== db) return da - db;
    return placeShuffleKey(a.id) - placeShuffleKey(b.id);
  });
  // 운영자(개짜장) 미리보기 한정: 즐겨찾기 상단에 AI 비서 신청 안내 배너(테스트 단계).
  const guideHtml = isOperator()
    ? `<div class="fav-ai-guide"><span class="fav-ai-guide-dot" aria-hidden="true">•</span><span class="fav-ai-guide-txt">✨ AI 비서(피클·뮤즈)에게 <b>“무협맵 즐겨찾기 신청해줘”</b>라고 해보세요 — 한 번에 신청돼요</span></div>`
    : '';
  list.innerHTML = guideHtml + favPlaces.map(favItemHtml).join('');
  updateSidebarListFade();
}

// ===== 커뮤니티 탭 =====
// 서이추-first(활성화) + 후기-boost(품질). 단일 메인 + 세그먼트([서이추][후기][내 후기]).
//  - 서이추: 프로필(블로그/인스타 링크 보유 회원) 카드 → 이웃추가 CTA. 허들 0(후기 불필요), 후기 쓴 사람 우대.
//  - 후기: 전체 후기 피드(매소리 포스트잇). - 내 후기: 로그인 본인 후기만.
// 설계/결정: docs/product/17-travel-pins.md · 06-decision-log(2026-10-02).
let _cmSeg = 'seoichu';
let _cmRendered = false;      // 커뮤니티 1회 렌더 여부 — 홈↔커뮤니티 전환 시 재렌더/스크롤리셋 없이 상태 유지(#2)
let _cmRenderedAuthPending = false;  // 마지막 커뮤니티 렌더가 auth 미확정(_authChecked=false) 상태였는지 — refreshAuthUI가 그때만 1회 재렌더(확정 후 열었으면 중복 재렌더/로딩 2번 방지)
let _cmFeedSort = 'latest';   // 후기 정렬 기본=최신순: 'likes'(좋아요 순) | 'latest'(최신 순)
let _cmFeedRegion = '전체';    // 후기 지역 필터(시/도). '전체'=필터 없음
const CM_REGIONS = ['전체', '서울', '경기', '인천', '부산', '대구', '광주', '대전', '울산', '세종', '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주'];
let _cmFeedMine = false;     // 후기 '내 후기' 필터
let _cmReqSeq = 0;           // 비동기 레이스 가드

// ===== 무한 스크롤(20개씩, 하단 도달 시 자동 append) — 이웃찾기·후기·내 후기 공용 (결정 2026-10-03) =====
const CM_PAGE_SIZE = 20;
let _cmInfinite = null, _myRevInfinite = null;  // 활성 컨트롤러(재렌더 시 destroy)
// sentinelEl이 보이면 loadPage(offset)를 호출. loadPage는 append 후 '받은 개수'를 반환(에러는 -1).
// 20개 미만이면 끝. 짧은 목록이면 재관찰로 연속 로드. destroy()로 해제.
function createInfiniteScroll(rootEl, sentinelEl, loadPage, opts) {
  const centerSpinner = !!(opts && opts.centerSpinner);  // 첫 페이지는 중앙 스피너가 담당 → 하단 센티넬 스피너 중복 방지
  let offset = 0, loading = false, hasMore = true, dead = false;
  async function next() {
    if (loading || !hasMore || dead) return;
    loading = true;
    if (!(centerSpinner && offset === 0)) sentinelEl.classList.add('loading');
    let count = -1;
    try { count = await loadPage(offset); } catch (e) { count = -1; }
    loading = false;
    if (dead) return;
    sentinelEl.classList.remove('loading');
    if (count < 0) return;                 // 에러 — 다음 교차 때 재시도
    offset += count;
    if (count < CM_PAGE_SIZE) { hasMore = false; return; }
    io.unobserve(sentinelEl); io.observe(sentinelEl);  // 짧은 목록: 아직 보이면 재발화
  }
  const io = new IntersectionObserver((entries) => {
    if (entries.some(e => e.isIntersecting)) next();
  }, { root: rootEl, rootMargin: '200px' });
  io.observe(sentinelEl);
  next();  // 첫 페이지 즉시(loading 플래그로 IO 초기콜백과 중복 방지)
  return { destroy() { dead = true; io.disconnect(); } };
}

function openCommunity() {
  // (펼침 애니는 최초 1회만 — 예전엔 진입 때마다 재생해 거슬린다는 피드백. blogImportCardHtml이 localStorage로 1회 가드)
  bindCmTopBtn();
  bindCmPullRefresh();
  updateCommunitySegUI();
  renderCommunity();
  _cmRendered = true;   // 이후 홈↔커뮤니티 재진입 시 상태 유지(#2)
}
// 당겨서 새로고침(#3a): #cmScroll 최상단에서 아래로 당기면 renderCommunity(true)로 새로 불러옴
let _cmPullBound = false;
function bindCmPullRefresh() {
  if (_cmPullBound) return;
  const sc = document.getElementById('cmScroll');
  const inner = sc && sc.querySelector('.cm-inner');
  const ind = document.getElementById('cmPullIndicator');
  if (!sc || !inner || !ind) return;
  const THRESHOLD = 64, MAX = 90;
  let startY = 0, startX = 0, pulling = false, dist = 0, refreshing = false, locked = 0;
  sc.addEventListener('touchstart', (e) => {
    if (refreshing || sc.scrollTop > 0 || e.touches.length !== 1) { pulling = false; return; }
    // 지역탭(.cm-region-tabs) 가로 스와이프는 당김으로 가로채지 않음(가로 스크롤 먹통 방지)
    if (e.target.closest && e.target.closest('.cm-region-tabs')) { pulling = false; return; }
    startY = e.touches[0].clientY; startX = e.touches[0].clientX; pulling = true; dist = 0; locked = 0;
  }, { passive: true });
  sc.addEventListener('touchmove', (e) => {
    if (!pulling) return;
    const dy = e.touches[0].clientY - startY;
    const dx = e.touches[0].clientX - startX;
    // 첫 유의미 이동에서 제스처 방향 확정 — 가로 제스처면 당김 취소(가로 스크롤 양보)
    if (!locked && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) locked = (Math.abs(dx) > Math.abs(dy)) ? 'x' : 'y';
    if (locked === 'x') { if (dist > 0) { inner.style.transform = ''; ind.classList.remove('show', 'ready'); } pulling = false; dist = 0; return; }
    if (dy <= 0) { // 위로 스크롤이면 당김 취소
      if (dist > 0) { inner.style.transform = ''; ind.classList.remove('show', 'ready'); }
      pulling = false; dist = 0; return;
    }
    dist = Math.min(MAX, dy * 0.5);  // 저항감
    inner.style.transform = `translateY(${dist}px)`;
    inner.style.transition = 'none';
    ind.classList.add('show');
    ind.classList.toggle('ready', dist >= THRESHOLD);
    if (e.cancelable) e.preventDefault();  // 네이티브 바운스 억제
  }, { passive: false });
  const end = () => {
    if (!pulling) return;
    pulling = false;
    const ready = dist >= THRESHOLD;
    inner.style.transition = 'transform .2s ease-out';
    if (ready) {
      refreshing = true;
      inner.style.transform = 'translateY(40px)';
      ind.classList.add('show', 'ready', 'spin');
      renderCommunity(true);
      setTimeout(() => {
        inner.style.transition = 'transform .25s ease-out';
        inner.style.transform = '';
        ind.classList.remove('show', 'ready', 'spin');
        refreshing = false;
      }, 650);
    } else {
      inner.style.transform = '';
      ind.classList.remove('show', 'ready');
    }
    dist = 0;
  };
  sc.addEventListener('touchend', end, { passive: true });
  sc.addEventListener('touchcancel', end, { passive: true });
  _cmPullBound = true;
}
// 우하단 플로팅: 이웃찾기=스크롤 투 탑(↑), 후기=후기작성(연필 FAB)
let _cmTopBound = false;
function bindCmTopBtn() {
  if (_cmTopBound) return;
  const sc = document.getElementById('cmScroll');
  const btn = document.getElementById('cmTopBtn');
  if (!sc || !btn) return;
  sc.addEventListener('scroll', function () { btn.hidden = (_cmSeg !== 'seoichu') || sc.scrollTop < 300; }, { passive: true });
  _cmTopBound = true;
}
function cmScrollTop() {
  const sc = document.getElementById('cmScroll');
  if (sc) sc.scrollTo({ top: 0, behavior: 'smooth' });
}
// 커뮤니티 세그먼트 조회 집계(수다방/후기/내후기 중 뭘 보나) — fire-and-forget, 운영자 집IP는 서버에서 제외.
function trackCmSeg(seg) {
  if (!['seoichu', 'feed', 'myreviews'].includes(seg)) return;
  try { fetch('/api/places?visit=cmseg&seg=' + encodeURIComponent(seg), { method: 'POST', keepalive: true }).catch(function () {}); } catch (e) {}
}
function setCommunitySeg(seg) {
  if (seg === _cmSeg) return;
  _cmSeg = seg;
  trackCmSeg(seg);   // 세그 전환 = 그 세그 조회 1
  updateCommunitySegUI();
  renderCommunity();
  const sc = document.getElementById('cmScroll'); if (sc) { sc.scrollTop = 0; }
  const top = document.getElementById('cmTopBtn'); if (top) top.hidden = true;
}
function updateCommunitySegUI() {
  document.querySelectorAll('#cmSeg .cm-seg-btn').forEach(b =>
    b.classList.toggle('active', b.getAttribute('data-seg') === _cmSeg));
  const isReview = (_cmSeg === 'feed' || _cmSeg === 'myreviews');  // 후기 계열 세그먼트
  const chips = document.getElementById('cmChips'); if (chips) chips.hidden = true;  // 카테고리 칩 폐지(정렬로 대체)
  // '내 후기'(본인 후기)는 로그인 시에만. **PC·모바일 모두 상단 타이틀 행 우측 링크(cmMyRevLink)로 통일**(Figma 1775-3032).
  //  PC=클릭 시 myreviews 세그먼트 인라인 전환(활성 시 강조) / 모바일=오버레이. 세그먼트 버튼(cm-seg-myrev)은 PC에서 CSS로 숨김.
  const myRev = document.querySelector('#cmSeg .cm-seg-myrev');
  if (myRev) { myRev.hidden = !(currentUser && isReview); myRev.classList.toggle('on', _cmSeg === 'myreviews'); }  // (레거시; PC에선 CSS display:none)
  const link = document.getElementById('cmMyRevLink');
  if (link) {
    if (isMobileView()) { link.hidden = !(_cmSeg === 'feed' && !!currentUser); link.classList.remove('on'); }   // 모바일: 후기탭+로그인(오버레이)
    else { link.hidden = !(!!currentUser && isReview); link.classList.toggle('on', _cmSeg === 'myreviews'); }    // PC: 후기/내후기+로그인, 내후기 보는 중이면 강조
  }
  // 이 달의 후기왕 진입 링크: 후기 세그먼트에서 전체 공개(2026-11-19, 운영자 미리보기 게이트 해제)
  const rkLink = document.getElementById('cmReviewKingLink'); if (rkLink) rkLink.hidden = !(_cmSeg === 'feed');
  const fab = document.getElementById('cmWriteFab'); if (fab) fab.hidden = !isReview;        // 후기작성 FAB는 후기/내후기에서
  const top = document.getElementById('cmTopBtn'); if (top && isReview) top.hidden = true;   // 후기 계열에선 탑버튼 안 씀
}
function cmCenterSpinner() { return '<div class="cm-center-loading"><span class="cm-center-spinner"></span></div>'; }
async function renderCommunity(fresh) {
  const body = document.getElementById('cmBody');
  if (!body) return;
  _cmRenderedAuthPending = !_authChecked;  // 이 렌더가 auth 확정 전이면 refreshAuthUI가 나중에 1회 재렌더
  const seq = ++_cmReqSeq;
  const bust = fresh ? ('&_=' + Date.now()) : '';   // 등록 직후엔 엣지/브라우저 캐시 우회(첫 페이지에만)
  if (_cmInfinite) { _cmInfinite.destroy(); _cmInfinite = null; }
  const root = document.getElementById('cmScroll');

  if (_cmSeg === 'seoichu') {
    body.innerHTML = cmInfoBannerHtml() + seoichuComposeHtml()
      + '<div class="cm-sc-list" id="cmList">' + cmCenterSpinner() + '</div><div class="cm-infinite" id="cmSentinel"></div>';
    const listEl = document.getElementById('cmList');
    const sentinel = document.getElementById('cmSentinel');
    _cmInfinite = createInfiniteScroll(root, sentinel, async (offset) => {
      const b = offset === 0 ? bust : '';
      const list = await fetch(`/api/users?seoichu=1&limit=${CM_PAGE_SIZE}&offset=${offset}${b}`).then(r => r.ok ? r.json() : []);
      if (seq !== _cmReqSeq) return -1;  // stale
      const posts = Array.isArray(list) ? list : [];
      if (offset === 0 && !posts.length) {
        listEl.innerHTML = '<div class="cm-empty"><p class="cm-empty-title">아직 인사가 없어요</p><p class="cm-empty-desc">첫 인사를 남겨보세요. 이웃을 맺고 함께 소통해요.</p></div>';
        return 0;
      }
      if (offset === 0) listEl.innerHTML = '';   // 첫 페이지: 로딩 스피너 제거
      listEl.insertAdjacentHTML('beforeend', posts.map(seoichuPostHtml).join(''));
      return posts.length;
    }, { centerSpinner: true });
    showSeoichuCommentBar(false);  // 입력바는 평소 숨김 — 글의 '댓글 N' 탭 시 등장(openSeoichuCommentInput)
    return;
  }

  showSeoichuCommentBar(false);  // 후기 세그먼트에선 댓글 입력바 숨김
  // 후기 피드 — feed(전체) / myreviews(내 후기=mine)
  const mine = (_cmSeg === 'myreviews');
  if (mine && !currentUser) {
    body.innerHTML = cmFeedInfoHtml(mine) + cmEmptyHtml('로그인이 필요해요', '내가 등록한 후기를 모아볼 수 있어요.', true);
    return;
  }
  body.innerHTML = cmFeedInfoHtml(mine) + (mine ? '' : blogImportCardHtml()) + (mine ? '' : cmRegionTabsHtml()) + cmFeedTopHtml(0)
    + '<div class="rv-cards" id="cmList">' + cmCenterSpinner() + '</div><div class="cm-infinite" id="cmSentinel"></div>';
  const listEl = document.getElementById('cmList');
  const sentinel = document.getElementById('cmSentinel');
  cmStickyWatch();  // 지역탭이 상단에 붙으면 bg #fff + 탭 아래 shadow 토글
  _cmInfinite = createInfiniteScroll(root, sentinel, async (offset) => {
    const b = offset === 0 ? bust : '';
    const rg = (!mine && _cmFeedRegion && _cmFeedRegion !== '전체') ? `&region=${encodeURIComponent(_cmFeedRegion)}` : '';
    const qs = `/api/places?reviews=feed&limit=${CM_PAGE_SIZE}&offset=${offset}&sort=${_cmFeedSort}${mine ? '&mine=1' : ''}${rg}${b}`;
    const data = await fetch(qs).then(r => r.ok ? r.json() : { total: 0, items: [] });
    if (seq !== _cmReqSeq) return -1;  // stale
    const items = (data && data.items) || [];
    if (offset === 0) {
      const cnt = document.querySelector('#cmBody .rv-count');
      if (cnt) cnt.textContent = `총 ${Number((data && data.total) || 0).toLocaleString()}건`;
      if (!items.length) {
        listEl.innerHTML = mine
          ? cmEmptyHtml('아직 등록한 후기가 없어요', '다녀온 곳의 블로그 후기를 등록해보세요.')
          : cmEmptyHtml('아직 후기가 없어요', '첫 후기를 남겨보세요.');
        return 0;
      }
      listEl.innerHTML = '';   // 첫 페이지: 로딩 스피너 제거
    }
    // 광고 구좌: 첫 페이지 3번째 후기 카드 뒤에 배너. 하늘정원 배너는 공개(피드 전용, 모바일만 — PC 미노출). 클릭 집계 배선됨.
    //  지역탭 '전체'일 때만 노출(특정 지역탭에선 미노출 — 원우님 요청 2026-11-12).
    const showAd = offset === 0 && !mine && isMobileView() && _cmFeedRegion === '전체';
    const cardsHtml = items.map((r, i) => {
      const card = reviewCardHtml(r, false, true);
      return (showAd && i === 2) ? card + adSlotFeedHtml() : card;
    }).join('');
    listEl.insertAdjacentHTML('beforeend', cardsHtml);
    return items.length;
  }, { centerSpinner: true });
}
function cmEmptyHtml(title, desc, login) {
  return `<div class="cm-empty">
    <p class="cm-empty-title">${rvEsc(title)}</p>
    <p class="cm-empty-desc">${rvEsc(desc)}</p>
    ${login ? '<button class="cm-empty-btn" onclick="openLoginSheet()">로그인</button>' : ''}
  </div>`;
}
// ===== 블로그 글 불러오기(후기 자동매칭) =====
// 후기 피드 상단 진입 카드 → 로딩 → 결과 리스트 → (필요시)매장선택 시트 → 완료(체크+컨페티).
// 백엔드: GET ?blogimport=list / POST ?blogimport=commit (api/places.js).
let _biItems = [];        // 결과 아이템(매장없음 제외). {title,link,date,store,region,match,confidence,_placeId,_store,_checked}
let _biStoreIdx = -1;     // 매장선택 시트 대상 아이템 index
let _biStorePick = null;  // 시트에서 고른 매장 {placeId,name,address}
let _biStoreRows = [];    // 매장검색 결과(인덱스로 선택)
let _biStoreTimer = null;
let _biLoadTimer = null, _biLoadN = 0, _biLoadStart = 0;
let _biDone = false;  // 서버 배치 응답: 더 불러올(과거) 미등록 글이 없음 → '이어서 더 불러오기' 숨김
let _biParts = [], _biConfettiRaf = null;
let _biEntryRevealed = false;  // 진입카드 '펼쳐지며 등장' 애니 1회성(커뮤니티 열 때마다 리셋, me 재렌더 시 중복재생 방지)

// 후기 피드 상단 진입 카드 — currentUser.urlPlatform로 A/B/C 분기. 로그아웃/미확정이면 미노출.
// Figma 2003:59955(진입카드_변형_mockups)/1999:9294 정밀 반영: 모든 변형 공통 구조(네이버블로그 b 아이콘 인라인
// + 타이틀 '블로그 글 불러오기' + Beta 배지). A만 파인프린트, 버튼색/문구만 변형별로 다름.
// 로그인/SNS 힌트 캐시 — /api/auth/me 응답 전에도 진입카드를 즉시 그려 '늦게 뜨는' 현상 방지(낙관적 렌더)
function biAuthCache() { try { return JSON.parse(localStorage.getItem('mh_bi_auth') || 'null'); } catch (e) { return null; } }
function biSaveAuthCache() { try { localStorage.setItem('mh_bi_auth', JSON.stringify({ in: !!currentUser, plat: currentUser ? (currentUser.urlPlatform || '') : '', op: isOperator() })); } catch (e) {} }
function blogImportCardHtml() {
  let plat;
  if (currentUser) { plat = currentUser.urlPlatform || ''; }       // 확정: 세션 유저
  else if (!_authChecked) {                                        // me 응답 전: 캐시로 낙관적 렌더
    const c = biAuthCache();
    if (!c || !c.in) return '';                                    // 캐시 없음/로그아웃 캐시 → 미노출
    plat = c.plat || '';
  } else { return ''; }                                            // me 확정됐는데 비로그인 → 미노출
  // 펼침 애니는 '처음 한 번만'(기기 영구) — 매 진입마다 재생돼 거슬린다는 피드백.
  //  세션(_biEntryRevealed) + localStorage(앱 재실행에도 1회) 둘 다 체크.
  let revealed = _biEntryRevealed;
  try { if (localStorage.getItem('mh_bi_revealed')) revealed = true; } catch (e) {}
  const reveal = revealed ? '' : ' bi-entry-reveal';
  _biEntryRevealed = true;
  try { localStorage.setItem('mh_bi_revealed', '1'); } catch (e) {}
  const head = (desc, note) => `<div class="bi-entry-head">
      <div class="bi-entry-titlerow">
        <img class="bi-entry-blogicon" src="image/ic_naver_blog_20.png" width="16" height="16" alt="">
        <span class="bi-entry-title">블로그 글 불러오기</span>
        <span class="bi-entry-beta"><img class="bi-entry-beta-txt" src="image/badge_beta_text.svg" width="24" height="9" alt="Beta"></span>
      </div>
      <p class="bi-entry-desc">${desc}</p>
      ${note ? `<p class="bi-entry-note">${note}</p>` : ''}
    </div>`;
  if (plat === '블로그') {  // A: 네이버 블로그 등록자
    return `<div class="bi-entry${reveal}">
      ${head('그동안 네이버 블로그에 쓴 체험단 후기를 자동으로 찾아 한 번에 등록해요', '* 최신 글부터 쭉 찾아요. 이미 등록된 글은 자동 제외돼요.')}
      <button class="bi-entry-btn bi-entry-btn-primary" onclick="openBlogImport()">내 블로그 글 불러오기</button>
    </div>`;
  }
  if (plat === '인스타그램') {  // C: 인스타만 등록(보조링크 없는 최신본)
    return `<div class="bi-entry${reveal}">
      ${head('자동 불러오기는 지금 네이버 블로그만 지원해요. 블로그도 쓰신다면 등록해보세요')}
      <button class="bi-entry-btn bi-entry-btn-primary" onclick="openProfileSheet()">네이버 블로그 등록하기</button>
    </div>`;
  }
  // B: SNS 미등록(안내형, 아웃라인 버튼)
  return `<div class="bi-entry${reveal}">
    ${head('네이버 블로그를 등록하면 그동안 쓴 체험단 후기를 자동으로 불러와 등록할 수 있어요')}
    <button class="bi-entry-btn bi-entry-btn-outline" onclick="openProfileSheet()">네이버 블로그 등록하기</button>
  </div>`;
}

function biShowStep(step) {
  ['Loading', 'Result', 'Complete'].forEach(s => {
    const el = document.getElementById('bi' + s);
    if (el) el.hidden = (s.toLowerCase() !== step);
  });
}
function openBlogImport() {   // 버튼 하나 — 항상 전체(최신→과거) 스캔. 이미 등록된 글은 서버가 AI 전에 제외.
  if (!currentUser) { openLoginSheet(); return; }
  const ov = document.getElementById('blogImportOverlay');
  if (!ov) return;
  biShowStep('loading');
  ov.classList.add('open');
  biStartLoad();
}
function closeBlogImport() {
  if (_biLoadTimer) { clearInterval(_biLoadTimer); _biLoadTimer = null; }
  biStopConfetti();
  const ov = document.getElementById('blogImportOverlay');
  if (ov) ov.classList.remove('open');
}
function biStartLoad() {
  const label = document.getElementById('biLoadCount');
  _biLoadStart = Date.now();
  if (_biLoadTimer) clearInterval(_biLoadTimer);
  const base = '최신 글부터 찾는 중이에요';
  let dots = 0;
  if (label) label.textContent = base;
  _biLoadTimer = setInterval(() => {               // 숫자 대신 점 애니메이션(가짜 카운트 오해 방지)
    dots = (dots + 1) % 4;
    if (label) label.textContent = base + '.'.repeat(dots);
  }, 450);
  fetch('/api/places?blogimport=list')   // 서버가 미등록 글 최신 30개씩 배치 반환
    .then(async r => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error('fail'), { body: j, status: r.status });
      return j;
    })
    .then(data => biFinishLoad(data))
    .catch(err => biHandleError(err));
}
function biFinishLoad(data) {
  _biDone = !!(data && data.done);   // 더 과거 미등록 글 없음
  const all = (data && Array.isArray(data.items)) ? data.items : [];
  // 매장없음(confidence==='none')은 목록에서 제외(2026-11-07 결정)
  _biItems = all.filter(it => it && it.confidence !== 'none').map(it => ({
    title: it.title || '', link: it.link || '', date: it.date || '',
    store: it.store || '', region: it.region || '',
    match: it.match || null, confidence: it.confidence,
    _placeId: it.match ? it.match.placeId : null,
    _store: it.match ? { name: it.match.name, address: it.match.address, category: it.match.category || '' } : null,  // category도 보존 → 추천 태그가 매장상세와 동일
    _checked: it.confidence === 'auto'
  }));
  const wait = Math.max(0, 1500 - (Date.now() - _biLoadStart));  // 로딩이 너무 깜빡 지나가지 않게 최소 노출
  setTimeout(() => {
    if (_biLoadTimer) { clearInterval(_biLoadTimer); _biLoadTimer = null; }
    biRenderResult(false);
  }, wait);
}
function biHandleError(err) {
  if (_biLoadTimer) { clearInterval(_biLoadTimer); _biLoadTimer = null; }
  const body = err && err.body;
  if (body && body.needBlog) {  // 비(非) 네이버블로그 유저
    closeBlogImport();
    showToast('네이버 블로그를 먼저 등록해주세요.');
    openProfileSheet();
    return;
  }
  _biItems = [];
  biRenderResult(true);
}
function biRenderResult(errored) {
  biShowStep('result');
  // 헤더: 기존 서브화면 패턴(스크롤 시 컴팩트 sticky 고정, 세이프에어리어 내장) — 내 후기 화면과 동일
  const scrollBody = document.getElementById('biResultScroll');
  if (scrollBody) scrollBody.scrollTop = 0;
  const stickyH = document.getElementById('biStickyHeader'); if (stickyH) stickyH.classList.remove('show');
  bindMobileScrollHeader('biResultScroll', 'biScrollHeader', 'biStickyHeader');
  const scroll = document.getElementById('biResultContent');
  const cta = document.getElementById('biCtaWrap');
  const commitBtn = document.getElementById('biCommitBtn');
  const closeBtn = document.getElementById('biCloseBtn');
  if (!scroll) return;
  if (!_biItems.length) {  // 빈 상태(글 0 / 전부 기등록 / 에러)
    if (cta) cta.style.display = '';            // 하단 고정 푸터 유지
    if (commitBtn) commitBtn.hidden = true;     // 빨강 '등록하기' 숨김
    if (closeBtn) closeBtn.hidden = false;      // 라인(검정 텍스트) '닫기'를 하단 고정으로
    scroll.innerHTML = `<div class="bi-empty">
      <p class="bi-empty-title">${errored ? '불러오지 못했어요' : (_biDone ? '모두 불러왔어요' : '새로 등록할 후기를 못 찾았어요')}</p>
      <p class="bi-empty-desc">${errored ? '잠시 후 다시 시도해주세요.' : (_biDone ? '블로그의 체험단 후기를 전부 확인했어요.<br>새 글을 쓰면 다시 불러올 수 있어요.' : '이 구간에서 새로 등록할 체험단 후기를 찾지 못했어요.')}</p>
      ${errored ? '' : '<p class="bi-empty-desc"><a class="bi-note-link" onclick="closeBlogImport();openReviewRegister()">후기 직접 등록하기</a></p>'}
    </div>`;
    return;
  }
  if (commitBtn) commitBtn.hidden = false;
  if (closeBtn) closeBtn.hidden = true;
  if (cta) cta.style.display = '';
  const autoN = _biItems.filter(i => i.confidence === 'auto').length;
  const confirmN = _biItems.filter(i => i.confidence === 'confirm').length;
  const summary = `<div class="bi-summary">
    <div class="bi-summary-row">
      <img class="bi-summary-ic" src="image/ic_check_blue.svg" width="24" height="24" alt="">
      <p class="bi-summary-title">블로그 글 <b>${_biItems.length}개</b>를 불러왔어요</p>
    </div>
    <div class="bi-chips">
      <span class="bi-chip bi-chip-auto">자동매칭 ${autoN}</span>
      <span class="bi-chip bi-chip-confirm">확인 필요 ${confirmN}</span>
    </div>
  </div>`;
  scroll.innerHTML = summary + '<div class="bi-list">' + _biItems.map((it, i) => biRowHtml(it, i)).join('') + '</div>'
    + `<p class="bi-note">최신 글부터 30개씩 찾아요.${_biDone ? ' 이게 마지막이에요.' : " 등록하면 '이어서 더 불러오기'로 그 다음 과거 글을 찾아요."}</p>`;
  biUpdateCta();
  biSyncSelectAll();
}
function biFmtDate(d) {
  if (!d) return '';
  const t = Date.parse(d);   // RSS pubDate("17 Aug 2026") 등 파싱 → YYYY.MM.DD
  if (isNaN(t)) return String(d);
  const dt = new Date(t), p = n => String(n).padStart(2, '0');
  return dt.getFullYear() + '.' + p(dt.getMonth() + 1) + '.' + p(dt.getDate());
}
function biRowHtml(it, i) {
  const st = it._store;
  const badge = it.confidence === 'auto'
    ? '<span class="bi-row-badge bi-badge-auto">자동 매칭</span>'
    : '<span class="bi-row-badge bi-badge-confirm">확인 필요</span>';
  // confirm(지역 불일치)은 제안 매장이 있어도 사용자가 직접 확인(_userPicked)하기 전엔 amber 경고 박스.
  const needChange = (it.confidence === 'confirm' && !it._userPicked);
  const resolved = !!(it._placeId && st) && !needChange;   // auto 또는 사용자가 고른 confirm → 매칭(빨강) 박스
  // 매장 정보 컬럼(핀 + 이름 / 들여쓴 주소) — Figma 2003:60036/60037
  const storeCol = (pinSrc, name, addr) => `<div class="bi-store-col">
        <div class="bi-store-nmrow"><img class="bi-store-pin" src="${pinSrc}" width="20" height="20" alt=""><span class="bi-store-name">${rvEsc(name)}</span></div>
        <p class="bi-store-addr">${rvEsc(addr || '')}</p>
      </div>`;
  // 매장 후보(auto 또는 confirm 제안)가 있으면 추천 버튼 — 박스 '안'에 들어감(Figma 2368:75959). 매장없음만 버튼 없음.
  // 블로그 배치 추천 버튼 — 매장 추천 전체 공개(2026-12-05).
  const recBtn = (it._placeId && st)
    ? (it._recTags && it._recTags.length
        ? `<button class="bi-rec-btn done" onclick="biOpenRec(${i})">👍 추천 완료</button>`
        : `<button class="bi-rec-btn" onclick="biOpenRec(${i})">👍 이 매장을 추천해요</button>`)
    : '';
  let storeBox = '';
  if (needChange) {  // 확인 필요(미확정): amber 박스 + 변경 버튼 + 안내 + (운영자)추천 버튼 (Figma 2001:59309 / 75959)
    storeBox = `<div class="bi-store-box bi-store-box-warn">
      <div class="bi-store-head">
        ${storeCol('image/ic_pin_amber.svg', st ? st.name : (it.store || '매장 미매칭'), st ? st.address : '')}
        <button class="bi-change-btn" onclick="biOpenStore(${i})">변경</button>
      </div>
      <p class="bi-store-hint">지역이 달라 매장 확인이 필요해요</p>
      ${recBtn}
    </div>`;
  } else if (resolved) {  // 자동매칭 / 확정됨: 매칭 박스(빨강 핀) + (운영자)추천 버튼 아랫줄 (Figma 2001:59292 / 75959)
    storeBox = `<div class="bi-store-box bi-store-box-ok">
      <div class="bi-store-head">
        ${storeCol('image/ic_pin_matched.svg', st.name, st.address)}
        ${it.confidence === 'confirm' ? `<button class="bi-change-btn" onclick="biOpenStore(${i})">변경</button>` : ''}
      </div>
      ${recBtn}
    </div>`;
  }
  return `<div class="bi-row${it._checked ? ' on' : ''}" data-i="${i}">
    <label class="bi-check"><input type="checkbox"${it._checked ? ' checked' : ''} onchange="biToggleItem(${i}, this.checked)"><span class="bi-check-box"></span></label>
    <div class="bi-row-main">
      <div class="bi-row-titleblock">
        <div class="bi-row-top"><p class="bi-row-title">${rvEsc(it.title)}</p>${badge}<button class="bi-skip-btn" onclick="biSkipItem(${i})" title="이 글 제외(다시 안 뜸)">제외</button></div>
        <p class="bi-row-date">${rvEsc(biFmtDate(it.date))}</p>
      </div>
      ${storeBox}
    </div>
  </div>`;
}
function biToggleItem(i, checked) {
  if (!_biItems[i]) return;
  _biItems[i]._checked = !!checked;
  const row = document.querySelector('.bi-row[data-i="' + i + '"]');
  if (row) row.classList.toggle('on', !!checked);
  biUpdateCta(); biSyncSelectAll();
}
// 배치 인라인 추천 — 태그 바텀시트를 배치 모드로 열기(선택 저장은 submitRecommend 배치 분기)
function biOpenRec(i) { openRecommendSheet(null, { batchIdx: i }); }
// 글 제외 — 폐점/매칭 불가 등으로 등록 못 하는 글을 목록에서 빼고 서버에 기록(다시 불러와도 안 뜸).
async function biSkipItem(i) {
  const it = _biItems[i];
  if (!it) return;
  try {
    await fetch('/api/places?blogimport=skip', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: it.link }) });
  } catch (e) {}
  _biItems.splice(i, 1);     // 목록에서 제거
  biRenderResult();          // 인덱스 재계산 재렌더(빈 목록이면 빈 상태)
  showToast('이 글을 제외했어요. 다시 불러와도 안 나와요.');
}
function biToggleAll() {
  const allOn = _biItems.length && _biItems.every(i => i._checked);
  const next = !allOn;
  _biItems.forEach(i => { i._checked = next; });
  biRenderResult(false);
}
function biCheckedCommittable() { return _biItems.filter(i => i._checked && i._placeId); }
function biUpdateCta() {
  const n = biCheckedCommittable().length;
  const btn = document.getElementById('biCommitBtn');
  if (btn) { btn.textContent = `선택한 ${n}개 후기 등록하기`; btn.disabled = n === 0; }
}
function biSyncSelectAll() {
  const btn = document.getElementById('biSelectAll');
  if (!btn) return;
  const allOn = _biItems.length && _biItems.every(i => i._checked);
  btn.textContent = allOn ? '전체 해제' : '전체 선택';
  btn.classList.toggle('on', !!allOn);
}
// 매장 직접 선택 바텀시트
function biOpenStore(i) {
  _biStoreIdx = i; _biStorePick = null; _biStoreRows = [];
  const ov = document.getElementById('biStoreOverlay');
  const input = document.getElementById('biStoreSearch');
  const results = document.getElementById('biStoreResults');
  const confirm = document.getElementById('biStoreConfirm');
  const it = _biItems[i];
  if (input) input.value = (it && (it.store || (it._store && it._store.name) || '')) || '';
  if (results) results.innerHTML = '';
  if (confirm) confirm.disabled = true;
  if (ov) ov.classList.add('open');
  biStoreSwipeInit();
  if (input && input.value.trim()) biStoreSearch();  // 블로그 매장명으로 초기 검색
}
// 상단 핸들을 아래로 끌면 시트가 내려가 닫힘(탭도 닫힘). 중간에서 놓으면 제자리 복귀.
function biStoreSwipeInit() {
  const sheet = document.querySelector('#biStoreOverlay .bi-store-sheet');
  const handle = document.getElementById('biStoreHandle');
  if (!sheet || !handle || handle._biSwipe) return;
  handle._biSwipe = true;
  let startY = 0, cur = 0, dragging = false;
  const reset = () => { sheet.style.transition = ''; sheet.style.transform = ''; };
  const onStart = (e) => { dragging = true; startY = (e.touches ? e.touches[0].clientY : e.clientY); cur = 0; sheet.style.transition = 'none'; };
  const onMove = (e) => { if (!dragging) return; const y = (e.touches ? e.touches[0].clientY : e.clientY); cur = Math.max(0, y - startY); sheet.style.transform = 'translateY(' + cur + 'px)'; };
  const onEnd = () => { if (!dragging) return; dragging = false; sheet.style.transition = ''; if (cur > 110 || cur < 6) { sheet.style.transform = ''; closeBiStore(); } else { sheet.style.transform = 'translateY(0)'; } };
  handle.addEventListener('touchstart', onStart, { passive: true });
  handle.addEventListener('touchmove', onMove, { passive: true });
  handle.addEventListener('touchend', onEnd);
  handle.addEventListener('mousedown', onStart);
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onEnd);
}
function closeBiStore() {
  const ov = document.getElementById('biStoreOverlay');
  if (ov) ov.classList.remove('open');
  const sheet = document.querySelector('#biStoreOverlay .bi-store-sheet');
  if (sheet) { sheet.style.transition = ''; sheet.style.transform = ''; }  // 다음 열림 위해 드래그 변형 초기화
}
function biStoreSearchDebounced() {
  if (_biStoreTimer) clearTimeout(_biStoreTimer);
  _biStoreTimer = setTimeout(biStoreSearch, 350);
}
async function biStoreSearch() {
  const input = document.getElementById('biStoreSearch');
  const box = document.getElementById('biStoreResults');
  if (!input || !box) return;
  const q = input.value.trim();
  if (!q) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="search-hint">검색 중…</div>';
  const _seq = (biStoreSearch._seq = (biStoreSearch._seq || 0) + 1);  // 최신 요청만 반영(디바운스 레이스 방지)
  // 우리 DB + 네이버 검색 병합 — DB에 없는 매장(예: 옥된장 산본점)도 네이버에서 찾아 '신규 등록' 가능
  let dbRows = [], nvRows = [];
  try {
    [dbRows, nvRows] = await Promise.all([
      fetch('/api/places?q=' + encodeURIComponent(q)).then(r => r.ok ? r.json() : []).catch(() => []),
      fetch('/api/search-place?query=' + encodeURIComponent(q)).then(r => r.ok ? r.json() : []).catch(() => [])
    ]);
  } catch (e) {}
  if (_seq !== biStoreSearch._seq) return;  // 더 최신 검색이 들어왔으면 폐기
  dbRows = Array.isArray(dbRows) ? dbRows : [];
  nvRows = Array.isArray(nvRows) ? nvRows : [];
  const norm = s => String(s || '').replace(/\s/g, '').toLowerCase();
  const dbNames = new Set(dbRows.map(p => norm(p.name)));
  const naverNew = nvRows.filter(it => it && it.name && !dbNames.has(norm(it.name))).slice(0, 10);
  _biStoreRows = [
    ...dbRows.slice(0, 20).map(p => ({ _t: 'db', id: p.id, name: p.name, address: p.address || '' })),
    ...naverNew.map(it => ({ _t: 'naver', name: it.name, address: it.roadAddress || it.address || '', naverCategory: it.category || '' }))
  ];
  if (!_biStoreRows.length) { box.innerHTML = `<div class="search-hint error">검색 결과가 없어요. 지역을 함께 입력해보세요 (예: ${rvEsc(q)} 강남)</div>`; return; }
  // 네이버는 최대 5개만 반환 → 흔한 이름은 특정 지점이 묻힘. 지역 붙여 검색 유도(예: 몽상 구로).
  const biHint = `<div class="search-hint rv-region-hint">찾는 지점이 없으면 지역을 함께 입력해보세요 (예: ${rvEsc(q)} 강남)</div>`;
  box.innerHTML = _biStoreRows.map((p, idx) => `<button class="bi-store-item" data-idx="${idx}" onclick="biPickStore(${idx})">
      <div class="bi-store-item-txt"><p class="bi-store-item-name">${rvEsc(p.name)}${p._t === 'naver' ? ' <span class="bi-store-new">신규</span>' : ''}</p><p class="bi-store-item-addr">${rvEsc(p.address || '')}</p></div>
      <svg class="bi-store-item-check" width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M5 12.5L10 17.5L19 7" stroke="#006cff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>`).join('') + biHint;
}
function biMarkStorePick(idx) {
  document.querySelectorAll('#biStoreResults .bi-store-item').forEach(el => el.classList.toggle('on', Number(el.getAttribute('data-idx')) === idx));
  const c = document.getElementById('biStoreConfirm'); if (c) c.disabled = false;
}
function biPickStore(idx) {
  const p = _biStoreRows[idx];
  if (!p) return;
  if (p._t === 'naver') {
    // 네이버 신규 매장 → 좌표 지오코딩 후 선택(등록은 '선택' 눌렀을 때 생성)
    if (typeof naver === 'undefined' || !naver.maps || !naver.maps.Service) { showToast('지도 로딩 후 다시 시도해주세요.'); return; }
    const c = document.getElementById('biStoreConfirm'); if (c) c.disabled = true;
    _biStorePick = null;
    naver.maps.Service.geocode({ query: p.address || p.name }, function (status, response) {
      if (status !== naver.maps.Service.Status.OK || !response.v2.addresses || !response.v2.addresses.length) { showToast('주소를 확인할 수 없어요. 다른 매장을 선택해주세요.'); return; }
      const a = response.v2.addresses[0];
      _biStorePick = { placeId: null, _isNew: true, name: p.name, address: a.roadAddress || a.jibunAddress || p.address, lat: parseFloat(a.y), lng: parseFloat(a.x), naverCategory: p.naverCategory || '' };
      biMarkStorePick(idx);
    });
    return;
  }
  _biStorePick = { placeId: p.id, name: p.name, address: p.address || '' };
  biMarkStorePick(idx);
}
async function biConfirmStore() {
  if (!_biStorePick || _biStoreIdx < 0) return;
  const it = _biItems[_biStoreIdx];
  let placeId = _biStorePick.placeId;
  // 네이버 신규 매장이면 먼저 생성해 placeId 확보(카테고리는 네이버 기준으로 서버가 매핑)
  if (_biStorePick._isNew && !placeId) {
    const c = document.getElementById('biStoreConfirm');
    if (c) { c.disabled = true; c.textContent = '등록 중…'; }
    let np = null;
    try {
      np = await fetch('/api/places', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: _biStorePick.name, address: _biStorePick.address,
          lat: _biStorePick.lat, lng: _biStorePick.lng,
          naverCategory: _biStorePick.naverCategory || '',
          founderNickname: (currentUser && currentUser.nickname) || ''
        })
      }).then(r => r.ok ? r.json() : null);
    } catch (e) {}
    if (c) c.textContent = '선택';
    if (!np || !np.id) { showToast('매장 등록에 실패했어요. 잠시 후 다시 시도해주세요.'); if (c) c.disabled = false; return; }
    placeId = np.id;
    try { if (!places.find(p => p.id === np.id)) places.push(np); } catch (e) {}
  }
  if (it) {
    it._placeId = placeId;
    it._store = { name: _biStorePick.name, address: _biStorePick.address, category: (_biStorePick.category || '') };  // category 보존(추천 태그용)
    it._userPicked = true;   // 사용자가 직접 확인/선택 → 매칭(빨강) 박스로 전환
    it._checked = true;
  }
  closeBiStore();
  biRenderResult(false);
}
async function biCommit() {
  const items = biCheckedCommittable();
  if (!items.length) return;
  const btn = document.getElementById('biCommitBtn');
  if (btn) { btn.disabled = true; btn.textContent = '등록 중…'; }
  let res = null;
  try {
    res = await fetch('/api/places?blogimport=commit', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: items.map(it => ({ link: it.link, placeId: it._placeId })) })
    }).then(r => r.json().catch(() => ({})));
  } catch (e) { res = null; }
  if (!res) { showToast('등록에 실패했어요. 잠시 후 다시 시도해주세요.'); if (btn) { btn.disabled = false; biUpdateCta(); } return; }
  // 후기 등록 성공 후, 추천 선택한 매장에 추천 저장(후기가 생겨 자격 통과). 베스트에포트.
  const recItems = items.filter(it => it._recTags && it._recTags.length && it._placeId);
  for (const it of recItems) {
    try {
      await fetch('/api/places?recommend=save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ placeId: it._placeId, tags: it._recTags })
      });
    } catch (e) {}
  }
  biShowComplete(res);
}
function biShowComplete(res) {
  const registered = Number((res && res.registered) || 0);
  const skipped = Number((res && res.skipped) || 0);
  const failed = Number((res && res.failed) || 0);
  const title = document.getElementById('biCompleteTitle');
  const pill = document.getElementById('biCompletePill');
  if (title) title.textContent = `후기 ${registered}개가 등록됐어요!`;
  if (pill) pill.textContent = `등록 ${registered} · 건너뜀 ${skipped + failed}`;
  const cont = document.getElementById('biContinueBtn');
  if (cont) cont.hidden = _biDone;   // 이번 배치가 마지막이 아니면 '이어서 더 불러오기' 노출
  biShowStep('complete');
  biPlaySuccess();
}
// 등록 후 그 다음(더 과거) 배치 이어서 불러오기 — 서버가 방금 등록분을 existingUrls로 제외해 다음 30개 반환
function biContinue() {
  biStopConfetti();
  biShowStep('loading');
  biStartLoad();
}
// 체크 드로우인 + 컨페티 버스트 (success-animation.html 프로토타입 이식)
function biPlaySuccess() {
  const stage = document.getElementById('biComplete');
  if (!stage) return;
  stage.classList.remove('bi-play'); void stage.offsetWidth; stage.classList.add('bi-play');
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion:reduce)').matches;
  if (reduce) return;
  setTimeout(() => {
    const wrap = document.querySelector('#biComplete .bi-check-wrap');
    if (!wrap) return;
    const r = wrap.getBoundingClientRect();
    biConfettiBurst(r.left + r.width / 2, r.top + r.height / 2);
  }, 420);
}
function biConfettiBurst(cx, cy) {
  const canvas = document.getElementById('biConfetti');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const COLORS = ['#22b24a', '#e82a2d', '#ffc63a', '#3a8dff', '#ff77c2', '#7c5cff', '#19c3b2', '#ff9f43'];
  const rect = canvas.getBoundingClientRect();
  const ox = cx - rect.left, oy = cy - rect.top;
  for (let i = 0; i < 150; i++) {
    const ang = Math.random() * Math.PI * 2, spd = 5 + Math.random() * 13, up = 3 + Math.random() * 5;
    _biParts.push({
      x: ox, y: oy, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd - up,
      g: 0.26 + Math.random() * 0.12, w: 6 + Math.random() * 7, h: 9 + Math.random() * 9,
      rot: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.5,
      color: COLORS[(Math.random() * COLORS.length) | 0], streamer: Math.random() < 0.28,
      life: 0, max: 70 + (Math.random() * 40 | 0)
    });
  }
  if (!_biConfettiRaf) _biConfettiRaf = requestAnimationFrame(() => biConfettiTick(ctx, W, H));
}
function biConfettiTick(ctx, W, H) {
  ctx.clearRect(0, 0, W, H);
  for (let i = _biParts.length - 1; i >= 0; i--) {
    const p = _biParts[i];
    p.life++; p.vx *= 0.99; p.vy += p.g; p.vy *= 0.995; p.x += p.vx; p.y += p.vy; p.rot += p.vr;
    const t = p.life / p.max, alpha = t < 0.7 ? 1 : Math.max(0, 1 - (t - 0.7) / 0.3);
    if (p.life >= p.max || p.y > H + 40) { _biParts.splice(i, 1); continue; }
    ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot); ctx.globalAlpha = alpha; ctx.fillStyle = p.color;
    const flip = Math.cos(p.life * 0.18);
    if (p.streamer) ctx.fillRect(-1.5, -p.h * flip, 3, p.h * 2 * Math.abs(flip) + 2);
    else ctx.fillRect(-p.w / 2, -(p.h / 2) * flip, p.w, p.h * Math.abs(flip) + 1);
    ctx.restore();
  }
  if (_biParts.length) _biConfettiRaf = requestAnimationFrame(() => biConfettiTick(ctx, W, H));
  else { _biConfettiRaf = null; ctx.clearRect(0, 0, W, H); }
}
function biStopConfetti() {
  if (_biConfettiRaf) { cancelAnimationFrame(_biConfettiRaf); _biConfettiRaf = null; }
  _biParts = [];
  const canvas = document.getElementById('biConfetti');
  if (canvas) { const ctx = canvas.getContext('2d'); if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height); }
}
function biGoHome() {
  closeBlogImport();
  try {
    if (isMobileView() && typeof switchTab === 'function') switchTab('home', { silent: true });
    else if (typeof switchPcTab === 'function') switchPcTab('home');
  } catch (e) {}
}
function biGoMyReviews() {
  closeBlogImport();
  gotoCommunityReviews();
  try { renderCommunity(true); } catch (e) {}
}

// SNS(블로그/인스타) 아이콘·링크 헬퍼
function snsIconSrc(platform) { return platform === '인스타그램' ? 'image/ic_instagram_20.png' : 'image/ic_naver_blog_20.png'; }
function snsLinkText(platform, id) { return (URL_PLATFORM_DOMAINS[platform] || 'blog.naver.com/') + id; }
function snsFullUrl(platform, id) { return 'https://' + (URL_PLATFORM_DOMAINS[platform] || 'blog.naver.com/') + id; }
function hasSns(u) { return u && u.urlId && (u.urlPlatform === '블로그' || u.urlPlatform === '인스타그램'); }

// 이웃찾기 상단 안내 배너(캐릭터 + 문구)
function cmInfoBannerHtml() {
  return `<div class="cm-info-banner">
    <img class="cm-info-char" src="image/img_community_01.png" alt="" width="104" height="104">
    <span class="cm-info-dot"></span>
    <p class="cm-info-text">체험단 이웃들과 매일매일 소통해요!</p>
  </div>`;
}

// 후기 안내 배너(캐릭터 없음). mine=내 후기 세그먼트
function cmFeedInfoHtml(mine) {
  if (!mine) return '';  // 후기 피드 상단 안내바 숨김(2026-11-07) — '내 후기'에서만 안내 노출
  return `<div class="cm-info-banner cm-info-plain"><span class="cm-info-dot"></span><p class="cm-info-text">내가 등록한 블로그 체험 후기예요.</p></div>`;
}
// 후기 총건수 + 정렬 — 지도 상세 후기 pane과 동일 컴포넌트(rv-list-head/rv-sort) 재사용.
function cmFeedTopHtml(total) {
  const label = _cmFeedSort === 'likes' ? '좋아요 순' : '최신 순';
  return `<div class="rv-list-head">
    <span class="rv-count">총 ${Number(total).toLocaleString()}건</span>
    <div class="rv-sort-wrap">
      <button class="rv-sort" onclick="event.stopPropagation();toggleSortMenu(this)">
        <span class="rv-sort-label">${label}</span>
        <img class="rv-sort-caret" src="image/ic_arrow_01.svg" width="9" height="5" alt="">
      </button>
      <div class="rv-sort-menu">
        <button class="rv-sort-opt${_cmFeedSort !== 'likes' ? ' active' : ''}" onclick="setCmSort('latest')">최신 순</button>
        <button class="rv-sort-opt${_cmFeedSort === 'likes' ? ' active' : ''}" onclick="setCmSort('likes')">좋아요 순</button>
      </div>
    </div>
  </div>`;
}
function setCmSort(s) {
  document.querySelectorAll('.rv-sort-wrap.open').forEach(w => w.classList.remove('open'));
  if (s === _cmFeedSort) return;
  _cmFeedSort = s;
  renderCommunity();
}
// 후기 지역 필터 탭(전체·서울·경기·…). 가로 스크롤, 활성=볼드+밑줄바.
// 후기 피드: auth 확정 후 리스트 재fetch 없이 진입카드/내후기 링크만 갱신(불필요한 재로딩 방지)
function cmRefreshAuthChrome() {
  const body = document.getElementById('cmBody');
  if (!body) return;
  const want = blogImportCardHtml();            // 현재 로그인/플랫폼 기준 진입카드(로그아웃이면 '')
  const cur = body.querySelector('.bi-entry');
  if (cur && want) { const d = document.createElement('div'); d.innerHTML = want; cur.replaceWith(d.firstElementChild); }
  else if (cur && !want) { cur.remove(); }
  else if (!cur && want) { const tabs = body.querySelector('.cm-region-tabs'); if (tabs) { const d = document.createElement('div'); d.innerHTML = want; tabs.parentNode.insertBefore(d.firstElementChild, tabs); } }
  const link = document.getElementById('cmMyRevLink');   // feed(auth 확정): 모바일·PC 모두 로그인 시 상단 '내 후기' 노출
  if (link) { link.hidden = !currentUser; link.classList.remove('on'); }
  const rkLink = document.getElementById('cmReviewKingLink');   // 전체 공개(2026-11-19): 후기 세그먼트면 노출
  if (rkLink) rkLink.hidden = !(_cmSeg === 'feed');
}
// 수다방(seoichu): auth 확정 시 리스트는 유지(공개라 재fetch 불필요)하고 compose 영역만 갱신 →
//  콜드스타트에 수다방이 '통째 재렌더'돼 로딩 스피너가 2번 돌던 문제 방지.
function cmRefreshSeoichuChrome() {
  const body = document.getElementById('cmBody');
  if (!body) return;
  const want = seoichuComposeHtml();           // '' 또는 .cm-compose
  const cur = body.querySelector('.cm-compose');
  const list = body.querySelector('.cm-sc-list');
  if (cur && want) { const d = document.createElement('div'); d.innerHTML = want; cur.replaceWith(d.firstElementChild); }
  else if (cur && !want) { cur.remove(); }
  else if (!cur && want && list) { const d = document.createElement('div'); d.innerHTML = want; list.parentNode.insertBefore(d.firstElementChild, list); }
}
// 지역탭이 스크롤로 상단에 '붙었는지' 감지 → .cm-region-stuck 토글(붙으면 bg #fff + 탭 아래 shadow)
function cmStickyWatch() {
  const scroller = document.getElementById('cmScroll');
  if (!scroller) return;
  if (scroller._cmStickyH) { scroller.removeEventListener('scroll', scroller._cmStickyH); scroller._cmStickyH = null; }
  const h = () => {
    const sh = document.getElementById('cmStickyHeader');
    const t = document.querySelector('.cm-region-tabs');
    if (!t) { if (sh) sh.classList.remove('cm-sticky-noshadow'); return; }
    const offset = parseFloat(getComputedStyle(t).top) || 0;   // sticky top(모바일 56+safe / PC 0)
    const stuck = t.getBoundingClientRect().top <= scroller.getBoundingClientRect().top + offset + 1;
    t.classList.toggle('cm-region-stuck', stuck);
    if (sh) sh.classList.toggle('cm-sticky-noshadow', stuck);  // 탭 붙으면 헤더 그림자 제거(탭 그림자만)
  };
  scroller._cmStickyH = h;
  scroller.addEventListener('scroll', h, { passive: true });
  h();
}
function cmRegionTabsHtml() {
  return `<div class="cm-region-tabs">${CM_REGIONS.map(r =>
    `<button class="cm-region-tab${r === _cmFeedRegion ? ' on' : ''}" onclick="setCmRegion('${r}')">${r}</button>`).join('')}</div>`;
}
function setCmRegion(r) {
  if (r === _cmFeedRegion) return;
  // 지역탭은 가로 스크롤인데 renderCommunity가 탭 DOM을 새로 그려 scrollLeft가 0으로 리셋됨
  //  (스와이프해서 '전남' 누르면 탭 줄이 맨 앞으로 돌아가던 버그) → 현재 스크롤 위치를 저장했다 복원.
  const prev = document.querySelector('.cm-region-tabs');
  const sl = prev ? prev.scrollLeft : 0;
  _cmFeedRegion = r;
  renderCommunity();
  const restore = () => { const now = document.querySelector('.cm-region-tabs'); if (now) now.scrollLeft = sl; };
  restore();
  requestAnimationFrame(restore);  // 레이아웃 반영 후 한 번 더(브라우저 스크롤 복원 방지)
}
// '내 후기' — 후기 화면 링크 → 별도 서브화면(백버튼). 후기 카드/정렬은 기존 컴포넌트 재사용.
let _myRevSort = 'latest';
// 상단 '내 후기' 링크 클릭 — 모바일=오버레이, PC=myreviews 세그먼트 인라인 전환(Figma 1775-3032 PC 배치)
function cmMyRevLinkClick() {
  if (isMobileView()) openMyReviews();
  else { if (!currentUser) { openLoginSheet(); return; } setCommunitySeg('myreviews'); }
}
function openMyReviews() {
  if (!currentUser) { openLoginSheet(); return; }
  syncMobileModalHeader('#myReviewsOverlay');
  bindMobileScrollHeader('myRevBody', 'myRevScrollHeader', 'myRevStickyHeader');
  const sticky = document.getElementById('myRevStickyHeader'); if (sticky) sticky.classList.remove('show');
  const body = document.getElementById('myRevBody'); if (body) body.scrollTop = 0;
  document.getElementById('myReviewsOverlay').classList.add('open');
  renderMyReviews();
}
function closeMyReviews() {
  if (_myRevInfinite) { _myRevInfinite.destroy(); _myRevInfinite = null; }
  closeSheetSlide('myReviewsOverlay', () => resetModalScroll('myReviewsOverlay'));
}
function renderMyReviews() {
  const el = document.getElementById('myRevContent');
  if (!el) return;
  if (_myRevInfinite) { _myRevInfinite.destroy(); _myRevInfinite = null; }
  const root = document.getElementById('myRevBody');
  const label = _myRevSort === 'likes' ? '좋아요 순' : '최신 순';
  const top = `<div class="rv-list-head">
    <span class="rv-count">총 0건</span>
    <div class="rv-sort-wrap">
      <button class="rv-sort" onclick="event.stopPropagation();toggleSortMenu(this)"><span class="rv-sort-label">${label}</span><img class="rv-sort-caret" src="image/ic_arrow_01.svg" width="9" height="5" alt=""></button>
      <div class="rv-sort-menu">
        <button class="rv-sort-opt${_myRevSort !== 'likes' ? ' active' : ''}" onclick="setMyRevSort('latest')">최신 순</button>
        <button class="rv-sort-opt${_myRevSort === 'likes' ? ' active' : ''}" onclick="setMyRevSort('likes')">좋아요 순</button>
      </div>
    </div>
  </div>`;
  el.innerHTML = top + '<div class="rv-cards" id="myRevList"></div><div class="cm-infinite" id="myRevSentinel"></div>';
  const listEl = document.getElementById('myRevList');
  const sentinel = document.getElementById('myRevSentinel');
  const sort = _myRevSort;  // 이 렌더 기준 정렬 캡처(정렬 변경 시 재렌더로 새 컨트롤러)
  _myRevInfinite = createInfiniteScroll(root, sentinel, async (offset) => {
    const b = offset === 0 ? ('&_=' + Date.now()) : '';
    const data = await fetch(`/api/places?reviews=feed&mine=1&limit=${CM_PAGE_SIZE}&offset=${offset}&sort=${sort}${b}`, { cache: 'no-store' }).then(r => r.ok ? r.json() : { total: 0, items: [] });
    if (sort !== _myRevSort) return -1;  // stale(정렬 바뀜)
    const items = (data && data.items) || [];
    if (offset === 0) {
      const cnt = el.querySelector('.rv-count');
      if (cnt) cnt.textContent = `총 ${Number((data && data.total) || 0).toLocaleString()}건`;
      if (!items.length) {
        listEl.innerHTML = '<div class="cm-empty"><p class="cm-empty-title">아직 등록한 후기가 없어요</p><p class="cm-empty-desc">다녀온 곳의 블로그 후기를 등록해보세요.</p></div>';
        return 0;
      }
      listEl.innerHTML = '';   // 첫 페이지: 로딩 스피너 제거
    }
    listEl.insertAdjacentHTML('beforeend', items.map(r => reviewCardHtml(r, false, true)).join(''));
    return items.length;
  });
}
function setMyRevSort(s) {
  document.querySelectorAll('.rv-sort-wrap.open').forEach(w => w.classList.remove('open'));
  if (s === _myRevSort) return;
  _myRevSort = s;
  renderMyReviews();
}

// ===== 이 달의 후기왕(월간 후기 랭킹) — 운영자 미리보기(공개 전). Figma 2175-73905 =====
// 공개 전환: 진입 링크(updateCommunitySegUI/cmRefreshAuthChrome의 isOperator 가드)만 풀면 전체 공개.
// API: GET /api/users?leaderboard=reviews&month=YYYY-MM → [{rank,userId,nickname,profileImage,count}] 상위 10.
let _rkMonth = '';       // 현재 보는 월 'YYYY-MM'
let _rkLoadSeq = 0;
const RK_START_MONTH = '2026-11';   // 서비스 시작 월 — 이전 달로는 못 내려감(월네비 하한)
function rkCurrentMonth() {
  const k = new Date(Date.now() + 9 * 3600 * 1000);  // KST
  return k.getUTCFullYear() + '-' + String(k.getUTCMonth() + 1).padStart(2, '0');
}
function rkMonthLabel(ym) { const p = ym.split('-'); return p[0] + '. ' + p[1]; }
function openReviewKing() {
  try { fetch('/api/places?visit=reviewking', { method: 'POST', keepalive: true }).catch(function () {}); } catch (e) {}  // 진입 클릭 집계(운영자 IP는 서버에서 제외)
  _rkMonth = rkCurrentMonth();
  const ov = document.getElementById('reviewKingOverlay');
  if (!ov) return;
  syncMobileModalHeader('#reviewKingOverlay');
  bindMobileScrollHeader('rkBody', 'rkScrollHeader', 'rkStickyHeader');
  const sticky = document.getElementById('rkStickyHeader'); if (sticky) sticky.classList.remove('show');
  const body = document.getElementById('rkBody'); if (body) body.scrollTop = 0;
  ov.classList.add('open');
  renderReviewKing();
}
function closeReviewKing() {
  closeSheetSlide('reviewKingOverlay', () => resetModalScroll('reviewKingOverlay'));
}
function rkShiftMonth(delta) {
  // -1 이전달 / +1 다음달. 상한=현재월(미래 X), 하한=서비스 시작월 2026-11(이전 X).
  const p = _rkMonth.split('-').map(Number);
  const d = new Date(Date.UTC(p[0], p[1] - 1 + delta, 1));
  const next = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
  if (next > rkCurrentMonth()) return;   // 미래 차단
  if (next < RK_START_MONTH) return;     // 서비스 시작 이전 차단
  _rkMonth = next;
  renderReviewKing();
}
// profile_image 있으면 그 이미지, 없으면 앱 표준 기본 프로필(후기 카드·MY 등과 동일 default avatar)
function rkAvatar(profileImage, cls) {
  const src = profileImage || 'image/img_profile_login.png?v=2';
  return `<div class="${cls}"><img src="${rvEsc(src)}" alt="" onerror="this.src='image/img_profile_login.png?v=2'"></div>`;
}
function rkColHtml(r, cls) {
  return `<div class="rk-col ${cls}">
    <div class="rk-ava-wrap">${rkAvatar(r.profileImage, 'rk-ava')}<img class="rk-ava-badge" src="image/rk_avatar_star.svg?v=2" width="18" height="18" alt=""></div>
    <div class="rk-col-text">
      <p class="rk-col-name">${rvEsc(r.nickname)}</p>
      <p class="rk-col-count">${Number(r.count).toLocaleString()}건</p>
    </div>
  </div>`;
}
function rkBoardHtml(top3) {
  const r1 = top3[0], r2 = top3[1], r3 = top3[2];
  return `<div class="rk-stage">
    ${r2 ? '<div class="rk-pod rk-pod2"><img src="image/rk_podium_2.svg" width="148" height="176" alt=""></div>' : ''}
    ${r3 ? '<div class="rk-pod rk-pod3"><img src="image/rk_podium_3.svg" width="148" height="176" alt=""></div>' : ''}
    <div class="rk-pod rk-pod1"><img src="image/rk_podium_1.svg" width="154" height="232" alt=""></div>
    ${r2 ? '<img class="rk-stars rk-stars2" src="image/rk_stars_23.svg" width="54" height="18" alt="">' : ''}
    ${r3 ? '<img class="rk-stars rk-stars3" src="image/rk_stars_23.svg" width="54" height="18" alt="">' : ''}
    <img class="rk-stars rk-stars1" src="image/rk_stars_1.svg" width="56" height="18" alt="">
    <div class="rk-num rk-num1">1</div>
    ${r2 ? '<div class="rk-num rk-num2">2</div>' : ''}
    ${r3 ? '<div class="rk-num rk-num3">3</div>' : ''}
    ${rkColHtml(r1, 'rk-col1')}
    ${r2 ? rkColHtml(r2, 'rk-col2') : ''}
    ${r3 ? rkColHtml(r3, 'rk-col3') : ''}
    <div class="rk-updated"><span class="rk-updated-ico"></span>방금 업데이트</div>
  </div>`;
}
function rkRowHtml(r) {
  return `<div class="rk-row">
    <div class="rk-row-lead">
      <div class="rk-row-rank"><img src="image/ic_trophy_16.svg" width="16" height="16" alt=""><span>${r.rank}</span></div>
      ${rkAvatar(r.profileImage, 'rk-row-ava')}
    </div>
    <p class="rk-row-name">${rvEsc(r.nickname)}</p>
    <p class="rk-row-count">${Number(r.count).toLocaleString()}건</p>
  </div>`;
}
async function renderReviewKing() {
  const board = document.getElementById('rkBoard');
  const list = document.getElementById('rkList');
  const label = document.getElementById('rkMonthLabel');
  const nextBtn = document.getElementById('rkNavNext');
  const prevBtn = document.getElementById('rkNavPrev');
  if (!board || !list) return;
  if (label) label.textContent = rkMonthLabel(_rkMonth);
  if (nextBtn) { const atCur = _rkMonth >= rkCurrentMonth(); nextBtn.classList.toggle('rk-nav-disabled', atCur); nextBtn.disabled = atCur; }
  if (prevBtn) { const atStart = _rkMonth <= RK_START_MONTH; prevBtn.classList.toggle('rk-nav-disabled', atStart); prevBtn.disabled = atStart; }  // 2026-11 하한
  const seq = ++_rkLoadSeq;
  board.innerHTML = cmCenterSpinner();
  list.innerHTML = '';
  let items = [];
  try { items = await fetch(`/api/users?leaderboard=reviews&month=${_rkMonth}`, { cache: 'no-store' }).then(r => r.ok ? r.json() : []); }  // 웹뷰 HTTP 캐시 미사용(열 때마다 최신 랭킹) — CDN(s-maxage=60)은 서버에서 보호
  catch (e) { items = []; }
  if (seq !== _rkLoadSeq) return;   // stale(월 전환 연타)
  if (!Array.isArray(items)) items = [];
  if (!items.length) {
    board.innerHTML = '<div class="rk-empty"><p class="rk-empty-title">아직 후기왕이 없어요</p><p class="rk-empty-desc">이 달에 등록된 후기가 아직 없어요.</p></div>';
    list.innerHTML = '';
    requestAnimationFrame(rkPositionSunburst);
    return;
  }
  board.innerHTML = rkBoardHtml(items.slice(0, 3));
  list.innerHTML = items.slice(3).map(rkRowHtml).join('');
  requestAnimationFrame(rkPositionSunburst);   // sunburst 원점/회전축을 1위 아바타 정중앙에 정렬
}
// sunburst 원점(=회전축=1위 아바타 정중앙)을 실측 위치에 정렬. 클립 중심에 img를 둬 클립 중심=원점=회전축.
//  빈 상태(아바타 없음)엔 상단 중앙 기본값. 세이프에어리어/화면폭에 무관하게 실측이라 정확.
function rkPositionSunburst() {
  const body = document.getElementById('rkBody');
  const sun = document.getElementById('rkSunburst');
  if (!body || !sun) return;
  const ava = body.querySelector('.rk-col1 .rk-ava');
  const bodyRect = body.getBoundingClientRect();
  let cx, cy;
  if (ava) {
    const r = ava.getBoundingClientRect();
    cx = (r.left - bodyRect.left) + r.width / 2;
    cy = (r.top - bodyRect.top) + body.scrollTop + r.height / 2;
  } else {
    cx = body.clientWidth / 2; cy = 150;   // 빈 상태 기본
  }
  const W = sun.offsetWidth || 440, H = sun.offsetHeight || 560;
  sun.style.left = Math.round(cx - W / 2) + 'px';
  sun.style.top = Math.round(cy - H / 2) + 'px';
}

// ===== 운영자 대시보드 (앱 내부, isOperator 전용). Figma DASHBOARD 2183-15. =====
// 서브헤더는 무협맵 공통 패턴(후기왕과 동일), 섹션은 피그마 디자인. 데이터는 집계 엔드포인트(운영자 세션 허용분)만.
let _odData = null;
let _odVisitPeriod = 'day';      // 방문 추이 토글
let _odClickTab = 'daily';       // 캠페인 조회·클릭 탭
let _odRankMonth = '';           // 이벤트 후기 랭킹 월(YYYY-MM)
let _odLoadSeq = 0;
let _odRefreshing = false;

function odCurrentMonth() {
  const k = new Date(Date.now() + 9 * 3600 * 1000);
  return k.getUTCFullYear() + '-' + String(k.getUTCMonth() + 1).padStart(2, '0');
}
function openOperatorDash() {
  if (!isOperator() || !isMobileView()) return;   // 운영자 + 모바일 전용(PC는 어드민)
  const ov = document.getElementById('opDashOverlay');
  if (!ov) return;
  _odVisitPeriod = 'day'; _odClickTab = 'daily'; _odRankMonth = odCurrentMonth();
  bindMobileScrollHeader('odBody', 'odScrollHeader', 'odStickyHeader');
  const sticky = document.getElementById('odStickyHeader'); if (sticky) sticky.classList.remove('show');
  const body = document.getElementById('odBody'); if (body) body.scrollTop = 0;
  ov.classList.add('open');
  odBindTipOutside();   // 차트 바깥 탭 → 말풍선 닫힘(1회 바인드)
  loadOperatorDash();
}
function closeOperatorDash() {
  closeSheetSlide('opDashOverlay', () => resetModalScroll('opDashOverlay'));
}
// 새로고침: 전체 stat 재fetch + 재렌더(기존 내용 유지한 채 아이콘만 회전). 연타 가드.
async function odRefresh() {
  if (_odRefreshing) return;
  _odRefreshing = true;
  document.querySelectorAll('.od-refresh').forEach(b => b.classList.add('spinning'));
  try { await loadOperatorDash(true); } finally {
    _odRefreshing = false;
    document.querySelectorAll('.od-refresh').forEach(b => b.classList.remove('spinning'));
  }
}
async function loadOperatorDash(silent) {
  const seq = ++_odLoadSeq;
  const content = document.getElementById('odContent');
  if (content && !silent) content.innerHTML = '<div class="od-loading">' + cmCenterSpinner() + '</div>';
  const j = (u) => fetch(u, { cache: 'no-store', credentials: 'same-origin' }).then(r => r.ok ? r.json() : null).catch(() => null);
  const [visit, camp, click, members, pushOpen, pushCount, withdraw, segs, appstore, playstore, rank] = await Promise.all([
    j('/api/places?visit=stats&period=' + _odVisitPeriod),
    j('/api/campaigns?stats=1'),
    j('/api/campaigns?clickstats=1'),
    j('/api/users?count=members'),
    j('/api/users?push=openstats'),
    j('/api/users?push=count'),
    j('/api/users?withdrawals=stats'),
    j('/api/users?segments=1'),
    j('/api/places?appstore=1'),
    j('/api/places?playstore=1'),
    j('/api/users?leaderboard=reviews&month=' + _odRankMonth),
  ]);
  if (seq !== _odLoadSeq) return;
  _odData = { visit: visit || {}, camp: camp || {}, click: click || {}, members: members || {}, pushOpen: pushOpen || {}, pushCount: pushCount || {}, withdraw: withdraw || {}, segs: segs || {}, appstore: appstore || {}, playstore: playstore || {}, rank: Array.isArray(rank) ? rank : [] };
  renderOperatorDash();
}

// ── 공통 포맷/빌더 ──
function odNum(n) { return Number(n || 0).toLocaleString(); }
function odMan(n) { n = Number(n || 0); return n >= 10000 ? (Math.round(n / 1000) / 10).toLocaleString() + '만' : n.toLocaleString(); }
function odDwell(sec) { sec = Math.max(0, Math.round(Number(sec || 0))); const m = Math.floor(sec / 60); return m + 'm' + String(sec % 60).padStart(2, '0') + 's'; }
function odSum(obj) { return Object.values(obj || {}).reduce((a, b) => a + Number(b || 0), 0); }
function odPct(a, b) { b = Number(b || 0); return b > 0 ? (Math.round(Number(a || 0) / b * 1000) / 10) : 0; }
// Material baseline 아이콘(24 viewBox, currentColor). 이모지 금지(디자인 지침).
const OD_ICONS = {
  retention: '<path d="M12 4V1L8 5l4 4V6a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z"/>',
  members: '<path d="M16 11c1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3 1.34 3 3 3zm-8 0c1.66 0 3-1.34 3-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/>',
  visit: '<path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zm0 12a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9zm0-7a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z"/>',
  campaign: '<path d="M18 11v2h4v-2h-4zm-1.5 7.6l2.4 1.8 1.2-1.6-2.4-1.8-1.2 1.6zM20.1 4.2L18.9 2.6l-2.4 1.8 1.2 1.6 2.4-1.8zM4 9c-1.1 0-2 .9-2 2v2c0 1.1.9 2 2 2h1v4h2v-4h1l5 3V6L8 9H4zm11.5 3c0-1.33-.58-2.53-1.5-3.35v6.69c.92-.81 1.5-2.01 1.5-3.34z"/>',
  review: '<path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-7 9h-2V9h2v2zm0-4h-2V5h2v2z"/>',
  forum: '<path d="M22 6c0-1.1-.9-2-2-2H4c-1.1 0-2 .9-2 2v16l4-4h14c1.1 0 2-.9 2-2V6zm-2 0v10H5.17L4 17.17V6h16z"/><path d="M6 9h12v2H6zm0-3h12v2H6z" opacity=".5"/>',
  send: '<path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/>',
  bell: '<path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C8.13 5.36 6.5 7.92 6.5 11v5l-2 2v1h15v-1l-2-2z"/>',
  schedule: '<path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/>',
  globe: '<path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93C7.05 19.44 4 16.08 4 12c0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/>',
  devices: '<path d="M4 6h18V4H4c-1.1 0-2 .9-2 2v11H0v3h14v-3H4V6zm19 2h-6c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h6c.55 0 1-.45 1-1V9c0-.55-.45-1-1-1zm-1 9h-4v-7h4v7z"/>',
  grid: '<path d="M3 3h8v8H3V3zm10 0h8v8h-8V3zM3 13h8v8H3v-8zm10 0h8v8h-8v-8z"/>',
  search: '<path d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 1 0-.7.7l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14z"/>',
  star: '<path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/>',
  trophy: '<path d="M19 5h-2V3H7v2H5c-1.1 0-2 .9-2 2v1c0 2.55 1.92 4.63 4.39 4.94A5.01 5.01 0 0 0 11 15.9V19H7v2h10v-2h-4v-3.1a5.01 5.01 0 0 0 3.61-2.96C19.08 12.63 21 10.55 21 8V7c0-1.1-.9-2-2-2zM5 8V7h2v3.82C5.84 10.4 5 9.3 5 8zm14 0c0 1.3-.84 2.4-2 2.82V7h2v1z"/>',
  phone: '<path d="M17 1.01L7 1c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-1.99-2-1.99zM17 19H7V5h10v14z"/>',
  android: '<path d="M6 18c0 .55.45 1 1 1h1v3.5a1.5 1.5 0 0 0 3 0V19h2v3.5a1.5 1.5 0 0 0 3 0V19h1c.55 0 1-.45 1-1V8H6v10zM3.5 8a1.5 1.5 0 0 0-1.5 1.5v7a1.5 1.5 0 0 0 3 0v-7A1.5 1.5 0 0 0 3.5 8zm17 0A1.5 1.5 0 0 0 19 9.5v7a1.5 1.5 0 0 0 3 0v-7A1.5 1.5 0 0 0 20.5 8zm-4.97-5.84l1.3-1.3a.25.25 0 0 0-.35-.35l-1.48 1.48A5.98 5.98 0 0 0 12 1.5c-.96 0-1.86.22-2.68.6L7.84.62a.25.25 0 0 0-.35.35l1.3 1.3A5.99 5.99 0 0 0 6 7h12c0-1.99-.97-3.75-2.47-4.84zM10 5H9V4h1v1zm5 0h-1V4h1v1z"/>',
  install: '<path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-7 15l-5-5h3V8h4v5h3l-5 5z"/>',
};
function odIcon(name) { return '<img class="od-ic" src="image/odicon/' + name + '.png" alt="" loading="lazy">'; }  // 3D 아이콘(image-2.6 생성, 흰배경)
function odSecHead(icon, title, sub) {
  return '<div class="od-sec"><div class="od-sec-title"><span class="od-sec-ico">' + odIcon(icon) + '</span><span>' + title + '</span></div><p class="od-sec-sub">' + sub + '</p></div>';
}
function odCardHead(icon, tint, title, sub, right) {
  return '<div class="od-chead"><span class="od-chead-ico">' + odIcon(icon) + '</span>'
    + '<div class="od-chead-txt"><p class="od-chead-title">' + title + '</p><p class="od-chead-sub">' + sub + '</p></div>'
    + (right || '') + '</div>';
}
function odDelta(text, up) { return '<span class="od-delta ' + (up === false ? 'down' : 'up') + '">' + (up === false ? '▼' : '▲') + ' ' + text + '</span>'; }
// 스파크라인 — 방문(UV) 추이 백드롭. 바 탭 시 말풍선(날짜·방문수). series=[{label,uv}]
function odSpark(series, color, unit) {
  // 값은 s.val 우선(가입 등), 없으면 s.uv(방문). unit은 툴팁 라벨('방문'/'가입'…).
  const v = (series || []).map(s => ({ label: s.label || '', val: Number(s.val != null ? s.val : (s.uv || 0)) }));
  const max = Math.max(1, ...v.map(x => x.val));
  return '<div class="od-spark" data-unit="' + rvEsc(unit || '방문') + '">' + v.map((x, i) => '<span class="od-spk-col" onclick="odSparkTap(this,' + i + ')" data-lab="' + rvEsc(x.label) + '" data-val="' + x.val + '"><span class="od-spk-fill" style="height:' + Math.max(8, Math.round(x.val / max * 100)) + '%;background:' + color + '"></span></span>').join('') + '</div>';
}
// ── 차트 탭 → 말풍선 툴팁 공통(모바일 터치) ──
let _odTipBound = false;
function odBindTipOutside() {
  if (_odTipBound) return;
  _odTipBound = true;
  document.addEventListener('click', e => { if (!e.target.closest('.od-vbar, .od-spk-col')) odCloseTips(); });
}
function odCloseTips() {
  document.querySelectorAll('.od-vchart[data-tipi], .od-spark[data-tipi]').forEach(h => {
    h.removeAttribute('data-tipi');
    const t = h.querySelector('.od-vtip'); if (t) t.remove();
    h.querySelectorAll('.active').forEach(b => b.classList.remove('active'));
  });
}
// host(position:relative) 기준, 막대 가로중심(centerX)·막대 상단(barTopY)에 말풍선. 좌우 clamp + 꼬리 위치.
function odShowTip(host, centerX, barTopY, html) {
  let tip = host.querySelector('.od-vtip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'od-vtip'; host.appendChild(tip); }
  tip.innerHTML = html;
  tip.style.visibility = 'hidden';
  const hw = host.clientWidth, tw = tip.offsetWidth, th = tip.offsetHeight;
  let left = Math.max(0, Math.min(centerX - tw / 2, hw - tw));
  tip.style.left = Math.round(left) + 'px';
  tip.style.top = Math.round(barTopY - th - 8) + 'px';   // 막대 위로(오버플로 visible이라 카드 영역 밖도 OK)
  tip.style.setProperty('--tail-x', Math.max(10, Math.min(tw - 10, centerX - left)) + 'px');
  tip.style.visibility = 'visible';
}
// 방문추이 막대 탭(PV+UV 둘 다)
function odVisitBarTap(el, i) {
  const host = el.closest('.od-vchart'); if (!host) return;
  if (host.getAttribute('data-tipi') === String(i)) { odCloseTips(); return; }  // 같은 막대 재탭 → 닫힘
  odCloseTips();
  const s = (_odData && _odData.visit && _odData.visit.series) || [], d = s[i] || {};
  el.classList.add('active'); host.setAttribute('data-tipi', String(i));
  const hr = host.getBoundingClientRect();
  const col = el.querySelector('.od-vbar-col') || el, cr = col.getBoundingClientRect();
  odShowTip(host, (cr.left - hr.left) + cr.width / 2, cr.top - hr.top,
    '<span class="od-vtip-lab">' + rvEsc(d.label || '') + '</span>'
    + '<span class="od-vtip-v"><i style="background:#C9C7F2"></i>PV ' + odNum(d.pv) + '</span>'
    + '<span class="od-vtip-v"><i style="background:#1A1A2E;outline:1px solid #6b6b86"></i>UV ' + odNum(d.uv) + '</span>');
}
// 스파크라인 바 탭(방문 UV)
function odSparkTap(el, i) {
  const host = el.closest('.od-spark'); if (!host) return;
  if (host.getAttribute('data-tipi') === String(i)) { odCloseTips(); return; }
  odCloseTips();
  el.classList.add('active'); host.setAttribute('data-tipi', String(i));
  const hr = host.getBoundingClientRect();
  const fill = el.querySelector('.od-spk-fill') || el, fr = fill.getBoundingClientRect();
  const unit = host.getAttribute('data-unit') || '방문';
  odShowTip(host, (fr.left - hr.left) + fr.width / 2, fr.top - hr.top,
    '<span class="od-vtip-lab">' + rvEsc(el.getAttribute('data-lab') || '') + '</span>'
    + '<span class="od-vtip-v">' + rvEsc(unit) + ' ' + odNum(el.getAttribute('data-val')) + '</span>');
}
function odHBar(label, value, color, max, valueText) {
  const pct = Math.max(2, Math.round(Number(value || 0) / Math.max(1, max) * 100));
  return '<div class="od-hbar"><span class="od-hbar-label">' + rvEsc(label) + '</span><span class="od-hbar-track"><span class="od-hbar-fill" style="width:' + pct + '%;background:' + color + '"></span></span><span class="od-hbar-val">' + (valueText != null ? valueText : odNum(value)) + '</span></div>';
}

function renderOperatorDash() {
  const content = document.getElementById('odContent');
  if (!content || !_odData) return;
  const d = _odData;
  content.innerHTML = [
    odRenderCore(d), odRenderGrowth(d), odRenderMember(d), odRenderContent(d), odRenderPush(d), odRenderCampPerf(d),
    odRenderVisitInflow(d), odRenderBehavior(d), odRenderApp(d), odRenderRanking(d)
  ].join('');
}

// ① 핵심 지표 — 카드별 일/주/월 탭(지표별 spark{day,week,month}에서 선택 기간만 렌더, 재fetch 없음)
const OD_CORE = {
  ret: { key: 'retention', unit: '재방문', color: '#1A1A2E' },
  mem: { key: 'signup', unit: '가입', color: '#7B61FF' },
  vis: { key: 'uv', unit: '방문', color: '#2E90FA' },
};
let _odCorePer = { ret: 'day', mem: 'day', vis: 'day' };
function odCoreSeries(k) {
  const spk = (_odData && _odData.visit && _odData.visit.spark) || {};
  const byPer = spk[OD_CORE[k].key];
  if (!byPer) return (_odData && _odData.visit && _odData.visit.series) || [];   // 폴백(구 캐시: spark 없음)
  if (Array.isArray(byPer)) return byPer;                                        // 구 shape(배열) 하위호환
  return byPer[_odCorePer[k]] || byPer.day || [];
}
function odCoreSparkHtml(k) { return odSpark(odCoreSeries(k), OD_CORE[k].color, OD_CORE[k].unit); }
function odCoreToggles(k) {
  return '<div class="od-vtoggles">' + [['day', '일'], ['week', '주'], ['month', '월']]
    .map(([p, l]) => '<button class="od-vtoggle' + (_odCorePer[k] === p ? ' active' : '') + '" onclick="odSetCorePeriod(\'' + k + '\',\'' + p + '\')">' + l + '</button>').join('') + '</div>';
}
function odSetCorePeriod(k, p) {
  if (_odCorePer[k] === p) return;
  _odCorePer[k] = p;
  const host = document.getElementById('odSpark_' + k);
  if (!host) return;
  host.innerHTML = odCoreSparkHtml(k);   // 그 카드 스파크라인만 교체(전 기간 이미 로드됨)
  const card = host.closest('.od-card');
  if (card) card.querySelectorAll('.od-vtoggle').forEach(b => b.classList.toggle('active', b.textContent.trim() === ({ day: '일', week: '주', month: '월' }[p])));
}
// ① 핵심 지표
function odRenderCore(d) {
  const v = d.visit || {};
  const ret = Number(v.todayMemberReturning || 0), yret = Number(v.yesterdayMemberReturning || 0);
  const rate = odPct(ret, v.todayUv);
  const m = d.members || {}, sg = d.segs || {};
  const c = d.camp || {}, dd = c.dday || {};

  const campCard = '<div class="od-card">'
    + odCardHead('campaign', '#F5862E', '캠페인', '모집 중 · 전체 · 오늘 마감', '')
    + '<div class="od-trio"><div class="od-trio-i"><b class="od-big" style="color:#F5862E">' + odNum(c.active) + '</b><span>모집 중</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + odNum(c.total) + '</b><span>전체</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + odNum(dd[0]) + '</b><span>오늘 마감</span></div></div>'
    + '</div>';
  const hero = '<div class="od-card od-hero">'
    + odCardHead('retention', '#E82A2D', '오늘 재방문 회원 · 리텐션', '기존 회원 (당일 가입자 제외)', odCoreToggles('ret'))
    + '<p class="od-hero-num"><b>' + odNum(ret) + '</b><span class="od-unit">명</span><span class="od-hero-rate">· 재방문율 ' + rate + '%</span></p>'
    + '<div id="odSpark_ret">' + odCoreSparkHtml('ret') + '</div>'
    + '<div class="od-hero-foot"><span>14일 전</span><span>어제 ' + odNum(yret) + '명</span></div>'
    + '</div>';
  const member = '<div class="od-card">'
    + odCardHead('members', '#7B61FF', '회원', '가입자 + 신규 추이', odCoreToggles('mem'))
    + '<div class="od-trio"><div class="od-trio-i"><b class="od-big od-purple">' + odNum(m.todayNew) + '</b><span>오늘 가입</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + odNum(m.total) + '</b><span>가입 회원(누적)</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + odNum(sg.new7) + '</b><span>이번 주</span></div></div>'
    + '<div id="odSpark_mem">' + odCoreSparkHtml('mem') + '</div>'
    + '</div>';
  const visit = '<div class="od-card">'
    + odCardHead('visit', '#2E90FA', '방문', '오늘 · 평균 체류', odCoreToggles('vis'))
    + '<div class="od-trio"><div class="od-trio-i"><b class="od-big od-blue">' + odNum(v.todayUv) + '</b><span>오늘 UV</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + odNum(v.todayPv) + '</b><span>오늘 PV</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + odDwell(v.todayDwell) + '</b><span>평균 체류</span></div></div>'
    + '<div id="odSpark_vis">' + odCoreSparkHtml('vis') + '</div>'
    + '<p class="od-card-foot">누적 방문(PV) ' + odNum(v.totalPv) + '</p>'
    + '</div>';
  return odSecHead('core', '핵심 지표', '가장 중요한 지표부터') + campCard + hero + member + visit;
}

// ①-b 성장 & 리텐션 — 증가율(전주 대비) + 누적 회원 추이 + 리텐션 요약(WAU/재방문) (2026-12-01)
function odRenderGrowth(d) {
  const sp = (d.visit && d.visit.spark) || {};
  const w = (sp.signup && sp.signup.week) || [];     // [{label,val}] 오래된→최신(마지막=진행중 주)
  const rs = (d.visit && d.visit.retentionSummary) || {};
  const m = d.members || {};
  const total = Number(rs.members || m.total || 0);
  const wau = odPct(rs.active7, total), retRate = odPct(rs.everReturned, total);
  // 누적 회원 역산: 최신주=전체회원, 뒤로 가며 그 다음주 가입분 차감
  let cumSeries = [];
  if (w.length && total) {
    const cum = new Array(w.length); cum[w.length - 1] = total;
    for (let i = w.length - 2; i >= 0; i--) cum[i] = cum[i + 1] - Number(w[i + 1].val || 0);
    cumSeries = w.map((x, i) => ({ label: x.label, val: Math.max(0, cum[i]) }));
  }
  // 최근 '완성주'(마지막은 진행중이라 제외) 전주 대비 증가율
  let gTxt = '', gUp = true, gVal = 0;
  if (w.length >= 3) {
    const cur = Number(w[w.length - 2].val || 0), prev = Number(w[w.length - 3].val || 0);
    gVal = cur;
    if (prev > 0) { const g = Math.round((cur - prev) / prev * 100); gUp = g >= 0; gTxt = (g >= 0 ? '+' : '') + g + '%'; }
  }
  const trio = '<div class="od-trio">'
    + '<div class="od-trio-i"><b class="od-big od-purple">' + odNum(total) + '</b><span>누적 회원</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + wau + '%</b><span>주간활동 WAU</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + retRate + '%</b><span>재방문</span></div></div>';
  const gline = gTxt ? '<p class="od-card-foot" style="margin-top:12px">증가율 = 전주 대비. 최근 완성주 가입 <b>' + odNum(gVal) + '명</b> · '
    + '<b style="color:' + (gUp ? '#1F9D57' : '#E82A2D') + '">' + gTxt + '</b> <span style="opacity:.6">(맨 끝 주 진행 중)</span></p>' : '';
  const cumChart = cumSeries.length ? '<p class="od-card-foot" style="margin:12px 0 4px">누적 회원 추이(주)</p>' + odSpark(cumSeries, '#7B61FF', '누적 회원') : '';
  const card = '<div class="od-card">'
    + odCardHead('members', '#7B61FF', '성장 & 리텐션', '증가율 · 누적 회원 · 재방문', '')
    + trio + gline + cumChart + '</div>';
  return odSecHead('members', '성장 & 리텐션', '얼마나 빨리 크고, 얼마나 붙어있나') + card;
}

// ② 콘텐츠 & 활동
function odRenderContent(d) {
  const c = d.camp || {}, v = d.visit || {};
  const row = (icon, tint, title, sub, big, foot, footCls) =>
    '<div class="od-row"><span class="od-row-ico">' + odIcon(icon) + '</span>'
    + '<div class="od-row-txt"><p class="od-row-title">' + title + '</p><p class="od-row-sub">' + sub + '</p></div>'
    + '<div class="od-row-right"><b class="od-row-big">' + big + '</b><span class="od-row-foot ' + (footCls || '') + '">' + foot + '</span></div></div>';
  const card = '<div class="od-card od-rows">'
    + row('review', '#2E90FA', '후기', '블로그 불러오기 ' + odNum(c.reviewBlogimportCount) + '건', odNum(c.reviewCount), '오늘 +' + odNum(c.reviewTodayCount), 'up')
    + '<div class="od-row-line"></div>'
    + row('forum', '#F5862E', '수다방', '세그 조회 ' + odNum(odSum(v.cmSegTotal)) + '회', odNum(v.seoichuCount), '오늘 +' + odNum(odSum(v.cmSegToday)), 'up')
    + '</div>';
  return odSecHead('grid', '콘텐츠 & 활동', '후기 · 수다방') + card;
}

// ③ 푸시 · 알림
function odRenderPush(d) {
  const pc = d.pushCount || {}, po = d.pushOpen || {};
  const dg = po.digest || {}, ev = po.event || {};
  const form = '<div class="od-card od-push-form">'
    + odCardHead('send', '#E82A2D', '이벤트 푸시', '알림 허용 기기 전체 발송', '<span class="od-pill">대상 ' + odNum(pc.devices) + '기기</span>')
    + '<input id="odPushTitle" class="od-input" type="text" placeholder="제목 (예: 🎉 무협맵 새 이벤트!)" maxlength="60">'
    + '<textarea id="odPushBody" class="od-input od-textarea" rows="4" placeholder="내용 (알림 본문)" maxlength="300"></textarea>'
    + '<input id="odPushTarget" class="od-input" type="text" placeholder="(선택) 탭 이동 — 매장 ID 또는 https:// 링크">'
    + '<div class="od-push-foot"><span class="od-push-hint">제목과 내용을 입력하세요</span><button class="od-send-btn" onclick="odSendEventPush()">발송</button></div>'
    + '</div>';
  const tapRow = (badge, txt) => '<div class="od-tap-row"><span class="od-tap-badge">' + badge + '</span><span class="od-tap-txt">' + txt + '</span></div>';
  const subRow = (label, txt) => '<div class="od-tap-row od-tap-sub"><span class="od-tap-sublabel">└ ' + label + '</span><span class="od-tap-txt">' + txt + '</span></div>';
  const taps = '<div class="od-card">'
    + odCardHead('bell', '#7B61FF', '알림 탭 (앱 접근)', '최근 7일 · 안드 · 본인 이후부터', '')
    + tapRow('최근 7일', '유저 ' + odNum(po.users7d) + '명 · ' + odNum(po.taps7d) + '회')
    + tapRow('오늘', '유저 ' + odNum(po.usersToday) + '명 · ' + odNum(po.tapsToday) + '회')
    + subRow('하루요약', '유저 ' + odNum(dg.users) + '명 · ' + odNum(dg.taps) + '회')
    + subRow('이벤트', '유저 ' + odNum(ev.users) + '명 · ' + odNum(ev.taps) + '회')
    + '</div>';
  return odSecHead('send', '푸시 · 알림', '이벤트 발송 · 앱 복귀 전환') + form + taps;
}
// 이벤트 푸시 발송 — 발송은 어드민 인증(requireAdmin) 필요. 운영자 세션은 집계만 열려 있어 401이면 안내.
async function odSendEventPush() {
  const title = (document.getElementById('odPushTitle') || {}).value || '';
  const body = (document.getElementById('odPushBody') || {}).value || '';
  const target = ((document.getElementById('odPushTarget') || {}).value || '').trim();
  if (!title.trim() || !body.trim()) { showToast('제목과 내용을 입력하세요'); return; }
  showAlert('전체 발송할까요?', '알림 허용 기기 전체에 즉시 발송돼요.', {
    twoButton: true, header: '이벤트 푸시', confirmText: '발송', cancelText: '취소', align: 'left',
    onConfirm: async () => {
      const b = { title: title.trim(), body: body.trim() };
      if (target) { if (/^https?:\/\//i.test(target)) b.url = target; else b.placeId = target; }
      try {
        const r = await fetch('/api/users?push=broadcast', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(b) });
        if (r.status === 401) { showToast('발송 권한은 어드민 로그인이 필요해요'); return; }
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { showToast(j.error || '발송 실패'); return; }
        showToast((j.devices || 0) + '기기로 발송했어요');
        ['odPushTitle', 'odPushBody', 'odPushTarget'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
      } catch (e) { showToast('발송 실패'); }
    }
  });
}

// ④ 캠페인 성과
function odRenderCampPerf(d) {
  const dd = (d.camp && d.camp.dday) || {};
  const tiles = [];
  for (let i = 0; i <= 7; i++) {
    const lab = i === 0 ? 'D-DAY' : 'D-' + i;
    tiles.push('<div class="od-dtile' + (i === 0 ? ' od-dtile-today' : '') + '"><span class="od-dtile-lab">' + lab + '</span><b class="od-dtile-num">' + odNum(dd[i]) + '</b></div>');
  }
  const dcard = '<div class="od-card">'
    + odCardHead('schedule', '#F5862E', '마감 임박', 'D-DAY ~ D-7 모집중 캠페인', '')
    + '<div class="od-dtiles">' + tiles.join('') + '</div></div>';
  const tabs = [['daily', '일별'], ['regions', '지역'], ['categories', '카테고리'], ['platforms', '플랫폼']]
    .map(([k, l]) => '<button class="od-tab' + (_odClickTab === k ? ' active' : '') + '" onclick="odSetClickTab(\'' + k + '\')">' + l + '</button>').join('');
  const ccard = '<div class="od-card od-click-card"><div class="od-tabs">' + tabs + '</div><div id="odClickTable">' + odClickTableHtml() + '</div></div>';
  return odSecHead('schedule', '캠페인 성과', '조회·클릭·전환 — 일별·지역·카테고리·플랫폼') + dcard + ccard;
}
function odSetClickTab(tab) { _odClickTab = tab; renderOperatorDash(); const t = document.getElementById('odClickTable'); if (t) t.innerHTML = odClickTableHtml(); }
function odClickTableHtml() {
  const c = _odData && _odData.click || {};
  const tab = _odClickTab;
  const col = { daily: ['날짜', 'date'], regions: ['지역', 'region'], categories: ['카테고리', 'category'], platforms: ['플랫폼', 'platform'] }[tab];
  const rows = (c[tab] || []).slice(0, 6);
  const head = '<div class="od-trow od-thead"><span class="od-tc1">' + col[0] + '</span><span>조회</span><span>클릭</span><span>전환</span></div>';
  if (!rows.length) return head + '<div class="od-tempty">데이터가 아직 없어요</div>';
  const body = rows.map(r => {
    const conv = odPct(r.clicks, r.views);
    return '<div class="od-trow"><span class="od-tc1">' + rvEsc(r[col[1]] || '-') + '</span><span class="od-tview">' + odNum(r.views) + '</span><span class="od-tclick">' + odNum(r.clicks) + '</span><span class="od-tconv">' + conv + '%</span></div>';
  }).join('');
  return head + body;
}

// ⑤ 방문 & 유입
function odRenderVisitInflow(d) {
  const v = d.visit || {};
  const toggles = [['day', '일'], ['week', '주'], ['month', '월']]
    .map(([k, l]) => '<button class="od-vtoggle' + (_odVisitPeriod === k ? ' active' : '') + '" onclick="odSetVisitPeriod(\'' + k + '\')">' + l + '</button>').join('');
  const chartCard = '<div class="od-card od-chart-card">'
    + odCardHead('visit', '#2E90FA', '방문 추이', '최근 14일 · 일/주/월', '<div class="od-vtoggles">' + toggles + '</div>')
    + '<div class="od-legend"><span><i style="background:#1A1A2E"></i>UV</span><span><i style="background:#C9C7F2"></i>PV</span></div>'
    + '<div id="odVisitChart">' + odVisitChartHtml() + '</div></div>';
  // 유입경로
  const REF_COLOR = { '직접·앱': '#9AA0AA', 'direct': '#9AA0AA', '네이버': '#03C75A', 'naver': '#03C75A', '카카오': '#F5C600', 'kakao': '#F5C600', 'threads': '#1A1A1A', '스레드': '#1A1A1A', '구글': '#4285F4', 'google': '#4285F4', '인스타': '#C13584', 'instagram': '#C13584', '당근': '#FF7E36' };
  const refs = (v.referrers || []).slice(0, 5);
  const refMax = Math.max(1, ...refs.map(r => r.cnt));
  const refCard = '<div class="od-card">'
    + odCardHead('globe', '#1D9E75', '유입경로 (누적)', '채널별 방문 비중', '')
    + refs.map(r => odHBar(r.ref, r.cnt, REF_COLOR[r.ref] || '#9AA0AA', refMax)).join('')
    + '</div>';
  // 접속 환경
  const PLAT_LABEL = { mweb: '모바일웹', app: '앱', pcweb: 'PC웹' };
  const PLAT_COLOR = { mweb: '#2E90FA', app: '#E82A2D', pcweb: '#7B61FF' };
  const plats = (v.todayPlatforms || []).slice(0, 4);
  const platMax = Math.max(1, ...plats.map(p => p.cnt));
  const platCard = '<div class="od-card">'
    + odCardHead('devices', '#7B61FF', '접속 환경', '오늘 · 앱/모바일웹/PC웹', '')
    + plats.map(p => odHBar(PLAT_LABEL[p.platform] || p.platform, p.cnt, PLAT_COLOR[p.platform] || '#9AA0AA', platMax)).join('')
    + '</div>';
  return odSecHead('visit', '방문 & 유입', '추이 · 유입경로 · 접속 환경') + chartCard + refCard + platCard;
}
function odSetVisitPeriod(p) {
  if (_odVisitPeriod === p) return;
  _odVisitPeriod = p;
  // 토글 액티브 갱신 + 차트만 교체(스크롤 유지). series만 다시 받아옴.
  document.querySelectorAll('.od-vtoggle').forEach(b => b.classList.toggle('active', b.textContent.trim() === ({ day: '일', week: '주', month: '월' }[p])));
  fetch('/api/places?visit=stats&period=' + p, { cache: 'no-store', credentials: 'same-origin' }).then(r => r.ok ? r.json() : null).then(j => {
    if (j && _odData) { _odData.visit.series = j.series; _odData.visit.period = j.period; const el = document.getElementById('odVisitChart'); if (el) el.innerHTML = odVisitChartHtml(); }
  }).catch(() => {});
}
function odVisitChartHtml() {
  const s = (_odData && _odData.visit && _odData.visit.series) || [];
  if (!s.length) return '<div class="od-tempty">데이터가 아직 없어요</div>';
  const maxPv = Math.max(1, ...s.map(r => Number(r.pv || 0)));
  const bars = s.map((r, i) => {
    const pv = Number(r.pv || 0), uv = Number(r.uv || 0);
    const h = Math.max(4, Math.round(pv / maxPv * 100));
    const uvH = pv > 0 ? Math.round(uv / maxPv * 100) : 0;
    return '<div class="od-vbar" onclick="odVisitBarTap(this,' + i + ')"><span class="od-vbar-col" style="height:' + h + '%"><span class="od-vbar-uv" style="height:' + Math.min(100, Math.round(uvH / Math.max(1, h) * 100)) + '%"></span></span></div>';
  }).join('');
  const first = s[0] ? s[0].label : '', last = s[s.length - 1] ? s[s.length - 1].label : '';
  return '<div class="od-vchart">' + bars + '</div><div class="od-vchart-foot"><span>' + rvEsc(first) + '</span><span>' + rvEsc(last) + '</span></div>';
}

// ⑥ 사용자 행동
function odRenderBehavior(d) {
  const v = d.visit || {};
  // GNB
  const GNB = [['home', '홈', '#E82A2D'], ['community', '커뮤니티', '#2E90FA'], ['places', '내 장소', '#1D9E75'], ['my', 'MY', '#7B61FF']];
  const gt = v.gnbTotal || {};
  const gnbMax = Math.max(1, ...GNB.map(([k]) => Number(gt[k] || 0)));
  const gnbCard = '<div class="od-card">'
    + odCardHead('grid', '#F5862E', 'GNB 탭 클릭', '누적 · 어느 메뉴를 많이 쓰나', '')
    + GNB.map(([k, l, c]) => odHBar(l, gt[k] || 0, c, gnbMax)).join('')
    + '</div>';
  // 커뮤니티 세그먼트
  const SEG = [['seoichu', '수다방', '#2E90FA'], ['feed', '후기', '#1D9E75'], ['myreviews', '내 후기', '#7B61FF']];
  const ct = v.cmSegTotal || {};
  const segMax = Math.max(1, ...SEG.map(([k]) => Number(ct[k] || 0)));
  const segCard = '<div class="od-card">'
    + odCardHead('forum', '#2E90FA', '커뮤니티 세그먼트', '수다방 / 후기 / 내 후기 조회', '')
    + SEG.map(([k, l, c]) => odHBar(l, ct[k] || 0, c, segMax)).join('')
    + '</div>';
  // 지도 검색
  const zeroRate = odPct(v.searchZeroTotal, v.searchTotal);
  const tags = (v.recentSearches || []).slice(0, 8).map(t => '<span class="od-tag">' + rvEsc(t.term) + (t.cnt > 1 ? ' <i>×' + t.cnt + '</i>' : '') + '</span>').join('');
  const ztags = (v.recentZeroSearches || []).slice(0, 4).map(t => '<span class="od-tag od-tag-zero">' + rvEsc(t.term) + (t.cnt > 1 ? ' <i>×' + t.cnt + '</i>' : '') + '</span>').join('');
  const searchCard = '<div class="od-card">'
    + odCardHead('search', '#1D9E75', '지도 검색 사용', '누적 · 오늘 · 최근 검색어', '')
    + '<div class="od-trio od-trio-tight"><div class="od-trio-i"><b class="od-big">' + odNum(v.searchTotal) + '</b><span>누적 검색</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + odNum(v.searchToday) + '</b><span>오늘</span></div>'
    + '<div class="od-trio-i"><b class="od-big od-red">' + zeroRate + '%</b><span>결과 0건율</span></div></div>'
    + (tags || ztags ? '<p class="od-tags-label">최근 검색어</p><div class="od-tags">' + tags + ztags + '</div>' : '')
    + '</div>';
  return odSecHead('grid', '사용자 행동', 'GNB · 커뮤니티 세그 · 지도 검색') + gnbCard + segCard + searchCard;
}

// ⑦ 앱
function odRenderApp(d) {
  const v = d.visit || {}, sd = v.storeDownloads || {}, as = d.appstore || {};
  const ios = sd.ios || {}, play = sd.play || {};
  const half = '<div class="od-halfrow">'
    + '<div class="od-card od-half">' + odCardHead('phone', '#8B8B96', 'iOS 누적 다운로드', '', '')
    + '<b class="od-big od-big-lg">' + (ios.total != null ? odNum(ios.total) : '—') + '</b><p class="od-card-foot">' + (ios.asOf ? ios.asOf + ' 기준' : '준비중') + '</p></div>'
    + '<div class="od-card od-half">' + odCardHead('android', '#1D9E75', 'Android 순 설치', '', '')
    + '<b class="od-big od-big-lg">' + (play.total != null ? odNum(play.total) : '—') + '</b><p class="od-card-foot">' + (play.active != null ? '활성기기 ' + odNum(play.active) + ' · ' : '') + (play.asOf || '준비중') + '</p></div>'
    + '</div>';
  const ps = d.playstore || {};
  const starSvg = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/></svg>';
  const starsFor = (r) => [1, 2, 3, 4, 5].map(i => '<span class="od-star' + (i <= Math.round(Number(r) || 0) ? ' on' : '') + '">' + starSvg + '</span>').join('');  // 평점 별점은 색 토글되는 작은 플랫 별(3D 아이콘 아님)
  const rating = Number(as.rating || 0);
  const ratingCard = '<div class="od-card">'
    + odCardHead('star', '#F5A623', '앱스토어 평점', 'iOS App Store', '')
    + '<div class="od-rating"><b class="od-rating-num">' + (rating ? rating.toFixed(1) : '—') + '</b><span class="od-rating-of">/ 5</span><span class="od-stars">' + starsFor(rating) + '</span></div>'
    + '<p class="od-card-foot">리뷰 ' + odNum(as.ratingCount) + '개' + (as.version ? ' · v' + rvEsc(as.version) : '') + '</p></div>';
  const pRating = Number(ps.reviewAvg || 0);
  const pFoot = ps.needsApiEnable ? 'Android Developer API 활성화 필요'
    : ps.needsPlayAuth ? 'SA 키 연동 시 표시'
    : (ps.reviewCount ? '최근 ' + odNum(ps.reviewCount) + '건 평균' : '최근 리뷰 없음');
  const playRatingCard = '<div class="od-card">'
    + odCardHead('android', '#1D9E75', '스토어 평점', 'Google Play(최근)', '')
    + '<div class="od-rating"><b class="od-rating-num">' + (pRating ? pRating.toFixed(1) : '—') + '</b><span class="od-rating-of">/ 5</span><span class="od-stars">' + starsFor(pRating) + '</span></div>'
    + '<p class="od-card-foot">' + pFoot + '</p></div>';
  const ratingRow = '<div class="od-halfrow">' + ratingCard.replace('od-card"', 'od-card od-half"') + playRatingCard.replace('od-card"', 'od-card od-half"') + '</div>';
  // 최근 스토어 리뷰(본문) — Play(최근 7일) + iOS, 최신순 best-effort
  const allRevs = [].concat((ps.reviews || []).map(r => Object.assign({ store: 'Play' }, r)))
    .concat((as.reviews || []).map(r => Object.assign({ store: 'iOS' }, r)));
  const revRow = (r) => '<div class="od-srev"><div class="od-srev-top"><span class="od-srev-badge ' + (r.store === 'Play' ? 'play' : 'ios') + '">' + r.store + '</span>'
    + '<span class="od-srev-stars">' + '★'.repeat(Math.max(0, Math.min(5, Math.round(Number(r.rating) || 0)))) + '</span>'
    + '<span class="od-srev-author">' + rvEsc(r.author || '익명') + '</span>' + (r.date ? '<span class="od-srev-date">' + rvEsc(r.date) + '</span>' : '') + '</div>'
    + (r.title ? '<b class="od-srev-title">' + rvEsc(r.title) + '</b>' : '')
    + '<p class="od-srev-body">' + rvEsc(r.content || '') + '</p>'
    + (r.reply ? '<p class="od-srev-reply">↳ 개발자 답글: ' + rvEsc(r.reply) + '</p>' : '') + '</div>';
  const pNote = ps.needsApiEnable ? 'Play 리뷰는 GCP에서 Android Developer API 활성화 후 표시돼요.'
    : ps.needsPlayAuth ? 'Play 리뷰는 서비스계정 키 연동 시 표시돼요.'
    : '아직 리뷰가 없어요.';
  const revBody = allRevs.length ? allRevs.slice(0, 10).map(revRow).join('')
    : '<p class="od-srev-empty">' + pNote + '</p>';
  const reviewsCard = '<div class="od-card"><div class="od-srev-wrap">' + odCardHead('star', '#F5A623', '최근 스토어 리뷰', 'Google Play(최근 7일) · iOS', '') + '<div class="od-srev-list">' + revBody + '</div></div></div>';
  const it = v.appInstallTotal || {}, id = v.appInstallToday || {};
  const installConv = odPct(it.install, it.show), installConvToday = odPct(id.install, id.show);
  const installCard = '<div class="od-card">'
    + odCardHead('install', '#2E90FA', '앱 설치 팝업', '모바일웹 · 누적 · 오늘', '')
    + '<div class="od-trio od-trio-tight"><div class="od-trio-i"><b class="od-big">' + odNum(it.show) + '</b><span>노출 · 오늘 ' + odNum(id.show) + '</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + odNum(it.install) + '</b><span>설치 유도 · 오늘 ' + odNum(id.install) + '</span></div>'
    + '<div class="od-trio-i"><b class="od-big od-green">' + installConv + '%</b><span>전환율 · 오늘 ' + installConvToday + '%</span></div></div></div>';
  return odSecHead('phone', '앱', '다운로드 · 평점 · 리뷰 · 설치 유도') + half + ratingRow + reviewsCard + installCard;
}

// ⑧ 회원
function odRenderMember(d) {
  const sg = d.segs || {}, w = d.withdraw || {};
  const segMax = Math.max(1, Number(sg.active || 0), Number(sg.potential || 0), Number(sg.churned || 0));
  const segCard = '<div class="od-card">'
    + odCardHead('members', '#7B61FF', '회원 세그먼트', '최근 로그인 활동 기준', '')
    + odHBar('활동', sg.active || 0, '#1D9E75', segMax)
    + odHBar('잠재', sg.potential || 0, '#F5A623', segMax)
    + odHBar('이탈', sg.churned || 0, '#9AA0AA', segMax)
    + '</div>';
  const reasons = (w.reasons || []).filter(r => r.reason && r.reason !== '(미응답)').slice(0, 6)
    .map(r => '<span class="od-tag">' + rvEsc(r.reason) + ' ' + r.cnt + '</span>').join('');
  const wCard = '<div class="od-card">'
    + odCardHead('members', '#E82A2D', '회원 탈퇴', '당일가입→당일탈퇴 신호 · 배포 이후', '')
    + '<div class="od-trio od-trio-tight"><div class="od-trio-i"><b class="od-big od-red">' + odNum(w.today) + '</b><span>오늘</span></div>'
    + '<div class="od-trio-i"><b class="od-big">' + odNum(w.total) + '</b><span>누적</span></div>'
    + '<div class="od-trio-i"><b class="od-big od-red">' + odNum(w.sameDayToday) + '</b><span>당일→당일</span></div></div>'
    + (reasons ? '<p class="od-tags-label">사유 분포</p><div class="od-tags">' + reasons + '</div>' : '')
    + '</div>';
  return odSecHead('members', '회원', '세그먼트 · 탈퇴') + segCard + wCard;
}

// ⑨ 이벤트 후기 랭킹
function odRenderRanking(d) {
  const [y, mo] = (_odRankMonth || odCurrentMonth()).split('-').map(Number);
  const first = _odRankMonth + '-01';
  const last = _odRankMonth + '-' + String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0');
  const rows = (d.rank || []).filter(r => Number(r.userId) !== 12).slice(0, 10);   // 운영자 제외
  const card = '<div class="od-card od-rank-card">'
    + '<div class="od-rank-range"><input class="od-date" id="odRankFrom" type="date" value="' + first + '"><span class="od-range-dash">–</span><input class="od-date" id="odRankTo" type="date" value="' + last + '"><button class="od-range-btn" onclick="odRunRanking()">조회</button></div>'
    + '<p class="od-rank-head">📝 후기 수 TOP</p>'
    + '<div id="odRankList">' + odRankRowsHtml(rows) + '</div></div>';
  return odSecHead('trophy', '이벤트 후기 랭킹', '스벅 쿠폰 · 운영자 제외') + card;
}
function odRankRowsHtml(rows) {
  if (!rows || !rows.length) return '<div class="od-tempty">이 달엔 후기 기록이 아직 없어요</div>';
  return rows.map((r, i) => {
    const rank = i + 1;
    const medal = rank === 1 ? 'g' : rank === 2 ? 's' : rank === 3 ? 'b' : '';
    const initial = (r.nickname || '?').trim().slice(0, 1);
    return '<div class="od-rank-row"><span class="od-rank-no od-rank-' + (medal || 'n') + '">' + rank + '</span>'
      + '<span class="od-rank-ava">' + rvEsc(initial) + '</span>'
      + '<span class="od-rank-name">' + rvEsc(r.nickname || '') + '</span>'
      + '<span class="od-rank-cnt' + (rank <= 3 ? ' top' : '') + '">' + odNum(r.count) + '건</span></div>';
  }).join('');
}
// 조회: 시작일의 '월'로 후기왕 랭킹(월 단위 집계) 재조회. 월 경계 내 범위만 유효(API가 월 단위).
function odRunRanking() {
  const from = (document.getElementById('odRankFrom') || {}).value || '';
  const m = from.slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(m)) { showToast('시작일을 선택하세요'); return; }
  if (m < '2026-11') { showToast('2026-11 이후만 조회할 수 있어요'); return; }
  _odRankMonth = m;
  const list = document.getElementById('odRankList');
  if (list) list.innerHTML = cmCenterSpinner();
  fetch('/api/users?leaderboard=reviews&month=' + m, { cache: 'no-store', credentials: 'same-origin' })
    .then(r => r.ok ? r.json() : []).then(j => {
      if (_odData) _odData.rank = Array.isArray(j) ? j : [];
      const rows = (_odData.rank || []).filter(r => Number(r.userId) !== 12).slice(0, 10);
      if (list) list.innerHTML = odRankRowsHtml(rows);
    }).catch(() => { if (list) list.innerHTML = odRankRowsHtml([]); });
}

// 글쓰기 영역: 로그인 + SNS(블로그/인스타) 등록자만. 아니면 안내 CTA.
function seoichuComposeHtml() {
  // auth 확정 전(_authChecked=false)엔 로그인 CTA를 그리지 않음 — 로그인 상태인데 로그아웃 레이아웃이
  // 먼저 떴다가 바뀌는 깜빡임 방지. 높이만 예약하고, refreshAuthUI가 확정 후 재렌더한다.
  if (!currentUser && !_authChecked) {
    // auth 확정 전: 빈 compose 박스가 크게 보여 → 아무것도 안 그림(확정 후 refreshAuthUI가 재렌더).
    // 로그인 CTA 깜빡임도, 큰 빈 박스도 둘 다 방지. compose는 확정 후 등장(작은 레이아웃 시프트만).
    return '';
  }
  if (!currentUser) {
    return `<div class="cm-compose cm-compose-cta">
      <p class="cm-compose-msg">로그인하고 SNS를 등록하면 인사를 남길 수 있어요.</p>
      <button class="cm-compose-btn" onclick="openLoginSheet()">로그인</button>
    </div>`;
  }
  if (!hasSns(currentUser)) {
    return `<div class="cm-compose cm-compose-cta">
      <p class="cm-compose-msg">SNS(블로그·인스타)를 등록하면 인사를 남길 수 있어요.</p>
      <button class="cm-compose-btn" onclick="openProfileSheet()">SNS 등록</button>
    </div>`;
  }
  return `<div class="cm-compose">
    <textarea id="cmSeoichuInput" class="cm-compose-input" maxlength="100" rows="2" oninput="cmComposeInput(this)" onkeydown="if(event.key==='Enter'&&!event.isComposing){event.preventDefault();}" placeholder="인사를 남겨보세요.&#10;예) 이웃 환영해요! 함께 소통해요)"></textarea>
    <div class="cm-compose-divider"></div>
    <div class="cm-compose-foot">
      <span class="cm-compose-blog"><img src="${snsIconSrc(currentUser.urlPlatform)}" width="16" height="16" alt="">${rvEsc(snsLinkText(currentUser.urlPlatform, currentUser.urlId))}</span>
      <button class="cm-compose-btn" onclick="submitSeoichu()">등록</button>
    </div>
  </div>`;
}
// 입력 줄 수에 따라 textarea 높이 자동 확장(길면 줄바꿈 wrap으로 박스가 늘어남)
function cmAutoGrow(ta) {
  if (!ta) return;
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 'px';
}
// 글쓰기 입력: 줄바꿈(붙여넣기 포함) 제거 + 자동 높이. 엔터 키 입력은 onkeydown에서 차단.
function cmComposeInput(ta) {
  if (!ta) return;
  if (ta.value.indexOf('\n') >= 0) {
    const pos = ta.selectionStart;
    ta.value = ta.value.replace(/\s*\n\s*/g, ' ');
    try { ta.setSelectionRange(pos, pos); } catch (e) {}
  }
  cmAutoGrow(ta);
}
async function submitSeoichu() {
  const ta = document.getElementById('cmSeoichuInput');
  if (!ta) return;
  const content = (ta.value || '').trim();
  if (!content) { showToast('내용을 입력해주세요.'); return; }
  const btn = document.querySelector('.cm-compose .cm-compose-btn');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/users?seoichu=post', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { showToast(j.error || '등록에 실패했어요.'); if (j.needBlog) openProfileSheet(); return; }
    ta.value = '';
    renderCommunity(true);  // 캐시 우회로 새로고침(내 글 맨 위)
  } catch (e) { showToast('등록에 실패했어요.'); }
  finally { if (btn) btn.disabled = false; }
}
// 이웃찾기 글 카드: 아바타 · 닉 · SNS 링크 / 내용 + 시간·댓글수 + 댓글목록 (블로그·인스타 공통).
// 시간은 (Figma 1984:83418 개편) 닉네임 옆이 아니라 내용 아래 메타행으로 이동, 그 우측에 '💬 댓글 N'.
function seoichuPostHtml(p) {
  const full = snsFullUrl(p.urlPlatform, p.urlId);
  const avatar = p.profileImage || 'image/img_profile_login.png?v=2';
  const mine = !!(currentUser && currentUser.id != null && p.userId === currentUser.id);  // 내 글만 삭제버튼
  const trashBtn = mine
    ? `<button class="cm-sc-trash" onclick="deleteSeoichu(${p.id})" aria-label="삭제"><img src="image/ic_trash_16_gray.svg" width="16" height="16" alt=""></button>`
    : '';
  const cnt = Number(p.commentCount != null ? p.commentCount : (p.comments ? p.comments.length : 0)) || 0;
  return `<div class="cm-sc-post" data-post-id="${p.id}">
    <div class="cm-sc-head">
      <span class="cm-sc-avatar"><img src="${rvEsc(avatar)}" alt="" width="40" height="40" onerror="this.onerror=null;this.src='image/img_profile_login.png?v=2'"></span>
      <div class="cm-sc-head-text">
        <div class="cm-sc-nick-row"><span class="cm-sc-nick">${rvEsc(p.nickname)}</span>${trashBtn}</div>
        <div class="cm-sc-linkrow"><img class="cm-sc-plat" src="${snsIconSrc(p.urlPlatform)}" width="12" height="12" alt=""><span class="cm-sc-linktext">${rvEsc(snsLinkText(p.urlPlatform, p.urlId))}</span></div>
      </div>
      <button class="cm-sc-cta" onclick="openExternal('${rvEsc(full)}')">방문하기</button>
    </div>
    <div class="cm-sc-divider"></div>
    <p class="cm-sc-content">${rvEsc(p.content)}</p>
    <div class="cm-sc-meta">
      <span class="cm-sc-time">${cmTimeAgo(p.createdAt)}</span>
      <button class="cm-sc-cmt-count" onclick="openSeoichuCommentInput(${p.id})" aria-label="댓글 달기">${cmCommentIcon()}<span class="cm-sc-cmt-n">댓글 ${cnt}</span></button>
    </div>
    <div class="cm-sc-comments" onclick="openSeoichuCommentInput(${p.id})">${seoichuCommentListHtml(p.comments)}</div>
  </div>`;
}
// 댓글 말풍선 아이콘 — Figma ic_comm_14(node 1984:83606) export한 image/ic_comm_14.svg. 16px 회색 말풍선.
function cmCommentIcon() {
  return `<img class="cm-sc-cmt-ico" src="image/ic_comm_14.svg?v=1" width="16" height="16" alt="" aria-hidden="true">`;
}
// 글 카드 안 댓글 리스트(항상 전부 노출, 연회색 박스). 비어있으면 박스 자체를 안 그림.
function seoichuCommentListHtml(comments) {
  const arr = Array.isArray(comments) ? comments : [];
  if (!arr.length) return '';
  return arr.map(seoichuCommentItemHtml).join('');
}
// 댓글 1개: 아바타(20) + [닉 + 내댓글이면 🗑 + 시간] / 내용.
function seoichuCommentItemHtml(c) {
  const avatar = c.profileImage || 'image/img_profile_login.png?v=2';
  const mine = !!(currentUser && currentUser.id != null && c.userId === currentUser.id);
  const trash = mine
    ? `<button class="cm-sc-cmt-trash" onclick="event.stopPropagation(); deleteSeoichuComment(${c.id})" aria-label="댓글 삭제"><img src="image/ic_trash_16_gray.svg" width="16" height="16" alt=""></button>`
    : '';
  return `<div class="cm-sc-comment" data-cid="${c.id}">
    <div class="cm-sc-cmt-top">
      <span class="cm-sc-cmt-avatar"><img src="${rvEsc(avatar)}" alt="" width="20" height="20" onerror="this.onerror=null;this.src='image/img_profile_login.png?v=2'"></span>
      <div class="cm-sc-cmt-nickrow"><span class="cm-sc-cmt-nick">${rvEsc(c.nickname)}</span>${trash}<span class="cm-sc-cmt-time">${cmTimeAgo(c.createdAt)}</span></div>
    </div>
    <p class="cm-sc-cmt-text">${rvEsc(c.content)}</p>
  </div>`;
}

// ===== 이웃찾기 댓글 입력(키보드 위 바텀 입력바) =====
// 댓글 리스트는 각 글 아래 항상 전부 노출(펼침 아님). 입력바는 평소 숨김 → 글의 '💬 댓글 N'(또는 댓글영역)을
// 탭하면 그 글(postId)을 대상으로 지정(하이라이트)하고 입력바가 등장+포커스. 탭 바깥(blur) 시 닫힘(결정 2026-11-05).
// 제출 시 그 글 댓글만 서버에서 다시 받아 갱신.
let _scCommentTarget = null;   // 현재 댓글 대상 글 id
let _scHideTimer = null;       // blur→닫기 지연 타이머(다른 글 재탭·제출 시 취소)
function showSeoichuCommentBar(show) {
  const bar = document.getElementById('scCmtBar');
  const sc = document.getElementById('cmScroll');
  if (!bar) return;
  // PC(pc-community-mode)는 뷰포트 고정 바를 쓰지 않음(모바일 Figma 전용) — 댓글은 PC에서도 읽기만.
  const on = !!show && _cmSeg === 'seoichu' && !!currentUser && !document.body.classList.contains('pc-community-mode');
  bar.hidden = !on;
  if (sc) sc.classList.toggle('sc-has-bar', on);
  if (!on) {
    _scCommentTarget = null;
    document.querySelectorAll('.cm-sc-post.sc-target').forEach(el => el.classList.remove('sc-target'));
    const ta = document.getElementById('scCmtInput'); if (ta) { ta.value = ''; ta.style.height = 'auto'; }  // 닫을 때 미전송 입력 비움
  }
}
// textarea 포커스/블러 — blur 시 150ms 뒤 닫되, 등록버튼 클릭·다른 글 재탭·포커스 복귀면 취소.
function scBarFocus() { if (_scHideTimer) { clearTimeout(_scHideTimer); _scHideTimer = null; } }
function scBarBlur() { if (_scHideTimer) clearTimeout(_scHideTimer); _scHideTimer = setTimeout(function () { showSeoichuCommentBar(false); }, 150); }
function setSeoichuCommentTarget(postId) {
  _scCommentTarget = postId;
  document.querySelectorAll('.cm-sc-post.sc-target').forEach(el => el.classList.remove('sc-target'));
  const card = document.querySelector('.cm-sc-post[data-post-id="' + postId + '"]');
  if (card) card.classList.add('sc-target');
}
// 글의 댓글 영역/카운트 클릭 → 비로그인은 로그인 유도.
// 모바일=바텀 docked 입력바 등장+포커스 / PC(pc-community-mode)=그 글 댓글블록 안 인라인 입력창(결정 2026-11-05 A안).
function openSeoichuCommentInput(postId) {
  if (!currentUser) { openLoginSheet(); return; }
  if (document.body.classList.contains('pc-community-mode')) { openPcInlineComment(postId); return; }
  if (_scHideTimer) { clearTimeout(_scHideTimer); _scHideTimer = null; }  // 다른 글 재탭 시 blur 닫기 취소
  setSeoichuCommentTarget(postId);
  showSeoichuCommentBar(true);
  const ta = document.getElementById('scCmtInput');
  if (ta) { try { ta.focus(); } catch (e) {} }
}
// PC 전용: 그 글 댓글블록(.cm-sc-comments) 맨 끝에 인라인 입력창을 띄움(한 번에 하나만). 댓글 없으면 블록이 입력창만으로 노출.
function openPcInlineComment(postId) {
  // 다른 글에 열린 인라인은 닫음(한 번에 하나)
  document.querySelectorAll('.cm-sc-inline').forEach(el => {
    const pc = el.closest('.cm-sc-post');
    if (!pc || pc.getAttribute('data-post-id') !== String(postId)) el.remove();
  });
  document.querySelectorAll('.cm-sc-post.sc-target').forEach(el => el.classList.remove('sc-target'));
  const postCard = document.querySelector('.cm-sc-post[data-post-id="' + postId + '"]');
  if (!postCard) return;
  postCard.classList.add('sc-target');
  const box = postCard.querySelector('.cm-sc-comments');
  if (!box) return;
  let inline = box.querySelector('.cm-sc-inline');
  if (!inline) {
    inline = document.createElement('div');
    inline.className = 'cm-sc-inline';
    inline.innerHTML = '<textarea class="cm-sc-inline-input" rows="1" maxlength="300" placeholder="댓글을 입력해주세요." oninput="scCommentInput(this)" onkeydown="if(event.key===\'Enter\'&&!event.isComposing&&!event.shiftKey){event.preventDefault();submitPcInlineComment(' + postId + ', this);}"></textarea>'
      + '<button class="cm-sc-inline-submit" onclick="submitPcInlineComment(' + postId + ', this)">등록</button>';
    box.appendChild(inline);
  }
  const ta = inline.querySelector('.cm-sc-inline-input');
  if (ta) { try { ta.focus(); } catch (e) {} }
}
// 입력바 textarea: 줄바꿈 제거(서버도 1줄 정규화) + 높이 자동 확장(한 줄→두 줄+).
function scCommentInput(ta) {
  if (!ta) return;
  if (ta.value.indexOf('\n') >= 0) {
    const pos = ta.selectionStart;
    ta.value = ta.value.replace(/\s*\n\s*/g, ' ');
    try { ta.setSelectionRange(pos, pos); } catch (e) {}
  }
  cmAutoGrow(ta);
}
// 댓글 등록 공통 POST(모바일 바텀바·PC 인라인 공용). {ok,error} 반환.
async function _postSeoichuComment(postId, content) {
  try {
    const res = await fetch('/api/users?comments=add&postId=' + postId, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ content }) });
    const j = await res.json().catch(() => ({}));
    return { ok: res.ok, error: j.error };
  } catch (e) { return { ok: false, error: '댓글 등록에 실패했어요.' }; }
}
// 모바일 바텀바 제출
async function submitSeoichuComment() {
  if (!currentUser) { openLoginSheet(); return; }
  if (_scHideTimer) { clearTimeout(_scHideTimer); _scHideTimer = null; }  // 등록버튼 클릭 시 blur 닫기 취소
  const postId = _scCommentTarget;
  if (!postId) { showToast('댓글 달 글을 선택해주세요.'); return; }
  const ta = document.getElementById('scCmtInput');
  if (!ta) return;
  const content = (ta.value || '').trim();
  if (!content) { showToast('댓글을 입력해주세요.'); return; }
  const btn = document.getElementById('scCmtSubmit');
  if (btn) btn.disabled = true;
  const r = await _postSeoichuComment(postId, content);
  if (btn) btn.disabled = false;
  if (!r.ok) { showToast(r.error || '댓글 등록에 실패했어요.'); return; }
  ta.value = ''; cmAutoGrow(ta);
  await reloadSeoichuPostComments(postId);
  // 등록 후 입력바 닫기(사용자 피드백): 포커스 유지 대신 blur→키보드 내림 + 바 숨김 + 대상 해제.
  if (_scHideTimer) { clearTimeout(_scHideTimer); _scHideTimer = null; }
  try { ta.blur(); } catch (e) {}
  _scCommentTarget = null;
  document.querySelectorAll('.cm-sc-post.sc-target').forEach(function (el) { el.classList.remove('sc-target'); });
  showSeoichuCommentBar(false);
}
// PC 인라인 제출 — 그 글 인라인 입력창. 성공 시 목록·카운트 갱신 + 비움, 입력창은 열린 채 유지(연속 작성).
async function submitPcInlineComment(postId, el) {
  if (!currentUser) { openLoginSheet(); return; }
  const inline = el && el.closest ? el.closest('.cm-sc-inline') : null;
  const ta = inline ? inline.querySelector('.cm-sc-inline-input') : null;
  if (!ta) return;
  const content = (ta.value || '').trim();
  if (!content) { showToast('댓글을 입력해주세요.'); return; }
  const btn = inline.querySelector('.cm-sc-inline-submit');
  if (btn) btn.disabled = true;
  const r = await _postSeoichuComment(postId, content);
  if (!r.ok) { if (btn) btn.disabled = false; showToast(r.error || '댓글 등록에 실패했어요.'); return; }
  await reloadSeoichuPostComments(postId);
  // 등록 후 인라인 입력창 닫기(모바일과 통일) — reload가 보존·재삽입한 인라인을 제거 + 대상 해제.
  const card = document.querySelector('.cm-sc-post[data-post-id="' + postId + '"]');
  if (card) {
    const inlineNow = card.querySelector('.cm-sc-inline');
    if (inlineNow) inlineNow.remove();
    card.classList.remove('sc-target');
  }
}
function deleteSeoichuComment(cid) {
  showAlert('댓글을 삭제할까요?', '삭제하면 되돌릴 수 없어요.', {
    twoButton: true, cancelText: '취소', confirmText: '삭제',
    onConfirm: async () => {
      const card = document.querySelector('.cm-sc-comment[data-cid="' + cid + '"]');
      const postCard = card ? card.closest('.cm-sc-post') : null;
      const postId = postCard ? Number(postCard.getAttribute('data-post-id')) : null;
      try {
        const res = await fetch('/api/users?comments=1&id=' + cid, { method: 'DELETE', credentials: 'same-origin' });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) { showToast(j.error || '삭제에 실패했어요.'); return; }
        if (postId) await reloadSeoichuPostComments(postId);
      } catch (e) { showToast('삭제 중 오류가 발생했어요.'); }
    }
  });
}
// 한 글의 댓글만 서버에서 다시 받아(공개 GET) 그 카드의 댓글목록 + 카운트를 갱신.
async function reloadSeoichuPostComments(postId) {
  const postCard = document.querySelector('.cm-sc-post[data-post-id="' + postId + '"]');
  if (!postCard) return;
  let list = [];
  try {
    list = await fetch('/api/users?comments=1&postId=' + postId, { credentials: 'same-origin', cache: 'no-store' }).then(r => r.ok ? r.json() : []);
  } catch (e) { list = []; }
  const arr = Array.isArray(list) ? list : [];
  const box = postCard.querySelector('.cm-sc-comments');
  if (box) {
    const inline = box.querySelector('.cm-sc-inline');   // PC 인라인 입력창은 재삽입해 보존(열린 채 유지)
    if (inline) inline.remove();
    box.innerHTML = seoichuCommentListHtml(arr);
    if (inline) box.appendChild(inline);
  }
  const nEl = postCard.querySelector('.cm-sc-cmt-n');
  if (nEl) nEl.textContent = '댓글 ' + arr.length;
}
// 이웃찾기 내 글 삭제 — 후기 삭제와 동일한 확인 시트(showAlert 2버튼) 후 DELETE, 목록 새로고침(캐시 우회)
function deleteSeoichu(id) {
  showAlert('글을 삭제할까요?', '삭제하면 되돌릴 수 없어요.', {
    twoButton: true, cancelText: '취소', confirmText: '삭제',
    onConfirm: async () => {
      try {
        const res = await fetch('/api/users?seoichu=1&id=' + id, { method: 'DELETE' });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) { showToast(j.error || '삭제에 실패했어요.'); return; }
        showToast('글을 삭제했어요.');
        renderCommunity(true);
      } catch (e) { showToast('삭제 중 오류가 발생했어요.'); }
    }
  });
}
// 상대 시간(UTC 저장값 → KST 기준 방금/N분/N시간/N일 전, 그 이상은 날짜)
function cmTimeAgo(utc) {
  if (!utc) return '';
  const t = Date.parse(String(utc).replace(' ', 'T') + 'Z');
  if (isNaN(t)) return '';
  const diff = Date.now() - t;
  if (diff < 60000) return '방금';
  if (diff < 3600000) return Math.floor(diff / 60000) + '분 전';
  if (diff < 86400000) return Math.floor(diff / 3600000) + '시간 전';
  if (diff < 7 * 86400000) return Math.floor(diff / 86400000) + '일 전';
  const d = new Date(t + 9 * 3600000);
  return `${d.getUTCMonth() + 1}.${d.getUTCDate()}`;
}
// MY 탭 데이터 렌더. 로그인 전·후 동일 레이아웃, 내용만 스왑(Figma 1728-44131 로그인후 / 1731-45047 로그인전).
function renderMyPage() {
  const loggedIn = !!currentUser;
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  const show = (id, on) => { const el = document.getElementById(id); if (el) el.hidden = !on; };
  const logoutBtn = document.getElementById('myLogout');
  if (logoutBtn) logoutBtn.style.display = loggedIn ? '' : 'none';
  const avatar = document.getElementById('myAvatarImg');
  const stickyAvatar = document.getElementById('myStickyAvatar');
  const avatarSrc = loggedIn ? (currentUser.profileImage || 'image/img_profile_login.png?v=2') : 'image/img_profile_logout.png';
  if (stickyAvatar) stickyAvatar.src = avatarSrc;
  show('myAvatarCam', loggedIn);  // 카메라 배지는 로그인 시만(클릭=사진 변경)
  if (loggedIn) {
    if (avatar) avatar.src = avatarSrc;
    set('myNick', currentUser.nickname || '');
    const prov = document.getElementById('myProvider'); if (prov) { prov.src = providerIconSrc(currentUser.provider); prov.hidden = false; }
    const d = mypageDaysSince(currentUser.createdAt);
    set('myDays', d > 0 ? `무협맵을 만난지 ${d}일째 되는 날이에요.` : '무협맵에 오신 걸 환영해요.');
    show('myDays', true); show('myLoginLink', false);
    set('myEmail', currentUser.email || '미등록');
    const p = currentUser.urlPlatform, uid = currentUser.urlId;
    set('mySns', (p && uid && URL_PLATFORM_DOMAINS[p]) ? (URL_PLATFORM_DOMAINS[p] + uid) : '미등록');
    set('myReviewCnt', currentUser.reviewCount || 0);
    set('myHelpfulCnt', currentUser.helpfulCount || 0);
  } else {
    if (avatar) avatar.src = 'image/img_profile_logout.png';
    set('myNick', '로그인하고 시작해보세요.');
    show('myProvider', false);
    show('myDays', false); show('myLoginLink', true);
    set('myEmail', '-'); set('mySns', '-'); set('myReviewCnt', '-'); set('myHelpfulCnt', '-');
  }
  show('myOperatorDashLink', isOperator() && isMobileView());   // 운영자(개짜장) + 모바일에서만 '운영자 대시보드' 메뉴 노출(PC는 어드민 사용)
}
// 가입일(UTC)부터 오늘까지 KST 기준 일수(가입 첫날=1일째).
function mypageDaysSince(createdAt) {
  if (!createdAt) return 0;
  const t = Date.parse(String(createdAt).replace(' ', 'T') + 'Z');
  if (isNaN(t)) return 0;
  const createdKstDay = Math.floor((t + 9 * 3600 * 1000) / 86400000);
  const nowKstDay = Math.floor((Date.now() + 9 * 3600 * 1000) / 86400000);
  return (nowKstDay - createdKstDay) + 1;
}
// 알림설정 (MY → 알림설정). 모바일 시트. 토글 3종(내 장소 신규협찬/커뮤니티/이벤트·공지)은 서버 발송 게이트에
//  배선됨(onAlarmToggle → users.push_digest_enabled/push_comment_enabled/push_event_enabled). OS 권한 배너도 노출.
function openMyAlarmSetting() {
  if (isPcMyInfo()) pcMyCloseSubs('alarmOverlay');  // PC MY: 오른쪽 상세에 알림설정만
  syncMobileModalHeader('#alarmOverlay');
  bindMobileScrollHeader('alarmBody', 'alarmScrollHeader', 'alarmStickyHeader');
  const sticky = document.getElementById('alarmStickyHeader'); if (sticky) sticky.classList.remove('show');
  const body = document.getElementById('alarmBody'); if (body) body.scrollTop = 0;
  ['alarmAll', 'alarmNewCampaign', 'alarmCommunity', 'alarmEvent'].forEach(id => { const cb = document.getElementById(id); if (cb) cb.checked = getAlarmPref(id); });
  const charCb = document.getElementById('charShow'); if (charCb) charCb.checked = getMapCharOn();  // 지도 알림 캐릭터 표시
  refreshAlarmPermBanner();
  applyAlarmGate();
  document.getElementById('alarmOverlay').classList.add('open');
}
function closeMyAlarmSetting() {
  closeSheetSlide('alarmOverlay', () => resetModalScroll('alarmOverlay'));
}
// OS(기기) 알림 권한이 꺼져 있으면 상단 배너 노출(앱 전용). 권한 허용/웹이면 숨김 — 평소엔 안 거슬리게.
async function refreshAlarmPermBanner() {
  const banner = document.getElementById('alarmPermBanner'); if (!banner) return;
  const P = pushPlugin();
  if (!isNativeApp() || !P) { banner.style.display = 'none'; return; }
  try {
    const perm = await P.checkPermissions();
    banner.style.display = (perm && perm.receive === 'granted') ? 'none' : '';
  } catch (e) { banner.style.display = 'none'; }
}
// 배너 '설정에서 켜기': 권한 요청 → 여전히 거부면 기기 설정 안내(iOS는 한번 거부 시 앱에서 재요청 불가)
async function openAlarmPermSettings() {
  const P = pushPlugin(); if (!P) return;
  try {
    let perm = await P.checkPermissions();
    if (perm.receive !== 'granted') perm = await P.requestPermissions();
    if (perm && perm.receive === 'granted') { await P.register(); refreshAlarmPermBanner(); }
    else { showToast('휴대폰 설정 > 무협맵 > 알림에서 켜주세요.'); }
  } catch (e) {}
}
// '전체 알림 받기' OFF면 하위 토글(내 장소 신규협찬·커뮤니티·이벤트·공지)을 dim+비활성(게이트).
function applyAlarmGate() {
  const all = document.getElementById('alarmAll'); if (!all) return;
  const on = all.checked;
  ['alarmNewCampaign', 'alarmCommunity', 'alarmEvent'].forEach(id => {
    const cb = document.getElementById(id); if (!cb) return;
    cb.disabled = !on;
    const row = cb.closest('.alarm-row');
    if (row) row.classList.toggle('alarm-row-disabled', !on);
  });
}
// 알림설정 토글 상태를 localStorage에 저장 — master 상태를 내 장소 벨 게이트가 읽고, 서버에도 반영(onAlarmToggle).
function getAlarmPref(key) { try { return localStorage.getItem('mh_' + key) !== '0'; } catch (e) { return true; } } // 기본 ON
function setAlarmPref(key, on) { try { localStorage.setItem('mh_' + key, on ? '1' : '0'); } catch (e) {} }
// 내 장소 '신규 협찬' 알림이 실효 상태인지 = 전체 알림 ON && 내 장소 신규협찬 ON
function isMyPlaceAlarmActive() { return getAlarmPref('alarmAll') && getAlarmPref('alarmNewCampaign'); }
// 토글 변경: 상태 저장 + 하위 게이트 재적용 + 내 장소 벨 즉시 반영 + 서버 발송 게이트 반영.
function onAlarmToggle() {
  ['alarmAll', 'alarmNewCampaign', 'alarmCommunity', 'alarmEvent'].forEach(id => { const cb = document.getElementById(id); if (cb) setAlarmPref(id, cb.checked); });
  applyAlarmGate();
  if (typeof renderMlItems === 'function') renderMlItems();
  // 서버 발송 게이트 반영(로그인 유저만, 실패 무시). 각 효력 = 전체 알림 ON && 해당 하위 토글 ON.
  //  digest=하루요약(내 장소 신규협찬, users.push_digest_enabled) / comment=수다방 댓글(push_comment_enabled) /
  //  event=이벤트·공지 브로드캐스트(push_event_enabled). 전체 알림 OFF면 셋 다 0으로 내려가 발송 차단.
  if (currentUser) {
    const all = getAlarmPref('alarmAll');
    const body = {
      digest: (all && getAlarmPref('alarmNewCampaign')) ? 1 : 0,
      comment: (all && getAlarmPref('alarmCommunity')) ? 1 : 0,
      event: (all && getAlarmPref('alarmEvent')) ? 1 : 0,
    };
    fetch('/api/users?push=notifpref', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
  }
}

// ===== 이벤트·공지 피드 (MY → 이벤트·공지). 한 테이블(type) 피드형 + 상단 필터(전체/공지/이벤트) =====
let _notices = null;         // 목록 캐시(세션)
let _noticeFilter = 'all';   // all | notice | event
function noticeDateFmt(s) {
  s = String(s || '');
  // published_at은 UTC(datetime('now')) → KST 날짜로 변환(안 하면 자정 근처 하루 밀림). 날짜만(10자)이면 그대로.
  if (s.length > 10) { const d = new Date(s.replace(' ', 'T') + 'Z'); if (!isNaN(d)) return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '.'); }
  return s.slice(0, 10).replace(/-/g, '.');
}
function noticeTypeLabel(t) { return t === 'event' ? '이벤트' : '공지'; }

async function openNoticeFeed() {
  if (isPcMyInfo()) pcMyCloseSubs('noticeOverlay');  // PC MY: 오른쪽 상세에 이벤트·공지만
  syncMobileModalHeader('#noticeOverlay');
  bindMobileScrollHeader('noticeBody', 'noticeScrollHeader', 'noticeStickyHeader');
  const sticky = document.getElementById('noticeStickyHeader'); if (sticky) sticky.classList.remove('show');
  const body = document.getElementById('noticeBody'); if (body) body.scrollTop = 0;
  document.getElementById('noticeOverlay').classList.add('open');
  const feed = document.getElementById('noticeFeed');
  if (_notices === null) {
    if (feed) feed.innerHTML = '<div class="notice-empty">불러오는 중…</div>';
    try { const r = await fetch('/api/notices', { credentials: 'same-origin' }); _notices = r.ok ? await r.json() : []; }
    catch (e) { _notices = []; }
  }
  renderNoticeFeed();
}
function closeNoticeFeed() { closeSheetSlide('noticeOverlay', () => resetModalScroll('noticeOverlay')); }
function setNoticeFilter(f) {
  _noticeFilter = f;
  document.querySelectorAll('#noticeFilter .notice-chip').forEach(c => c.classList.toggle('active', c.dataset.nf === f));
  renderNoticeFeed();
}
function renderNoticeFeed() {
  const feed = document.getElementById('noticeFeed'); if (!feed) return;
  const list = (_notices || []).filter(n => _noticeFilter === 'all' || n.type === _noticeFilter);
  if (!list.length) { feed.innerHTML = '<div class="notice-empty">등록된 소식이 없어요.</div>'; return; }
  feed.innerHTML = list.map(n => {
    const excerpt = ntExcerpt(n.body);
    const img = n.imageUrl ? `<div class="notice-card-img"><img src="${n.imageUrl}" alt="" draggable="false"></div>` : '';
    return `<button class="notice-card" onclick="openNoticeDetail(${n.id})">${img}<div class="notice-card-main">`
      + `<div class="notice-card-top"><span class="notice-badge nb-${n.type}">${noticeTypeLabel(n.type)}</span><span class="notice-card-date">${noticeDateFmt(n.publishedAt)}</span></div>`
      + `<div class="notice-card-title">${mlEsc(n.title)}</div>`
      + (excerpt ? `<div class="notice-card-excerpt">${excerpt}</div>` : '')
      + `</div></button>`;
  }).join('');
}
async function openNoticeDetail(id) {
  try { fetch('/api/notices?track=click&id=' + id, { method: 'POST', keepalive: true }).catch(function () {}); } catch (e) {} // 공지 열람 집계(운영자 IP 서버제외)
  if (isPcMyInfo()) pcMyCloseSubs('noticeDetailOverlay');  // PC MY: 피드 위에 상세를 오른쪽 상세로 교체
  syncMobileModalHeader('#noticeDetailOverlay');
  bindMobileScrollHeader('noticeDtBody', 'noticeDtScrollHeader', 'noticeDtStickyHeader');
  const sticky = document.getElementById('noticeDtStickyHeader'); if (sticky) sticky.classList.remove('show');
  const body = document.getElementById('noticeDtBody'); if (body) body.scrollTop = 0;
  const box = document.getElementById('noticeDetail'); if (box) box.innerHTML = '<div class="notice-empty">불러오는 중…</div>';
  document.getElementById('noticeDetailOverlay').classList.add('open');
  let n = (_notices || []).find(x => x.id === id);
  if (!n) { try { const r = await fetch('/api/notices?id=' + id, { credentials: 'same-origin' }); if (r.ok) n = await r.json(); } catch (e) {} }
  if (!n) { if (box) box.innerHTML = '<div class="notice-empty">소식을 불러오지 못했어요.</div>'; return; }
  const period = (n.type === 'event' && (n.periodStart || n.periodEnd)) ? `<div class="notice-dt-period">기간 ${noticeDateFmt(n.periodStart)} ~ ${noticeDateFmt(n.periodEnd)}</div>` : '';
  const img = n.imageUrl ? `<img class="notice-dt-img" src="${n.imageUrl}" alt="" draggable="false">` : '';
  const cta = n.linkUrl ? `<a class="notice-dt-cta" href="${n.linkUrl}" target="_blank" rel="noopener">자세히 보기</a>` : '';
  if (box) box.innerHTML = `<div class="notice-dt-top"><span class="notice-badge nb-${n.type}">${noticeTypeLabel(n.type)}</span><span class="notice-card-date">${noticeDateFmt(n.publishedAt)}</span></div>`
    + `<h2 class="notice-dt-title">${mlEsc(n.title)}</h2>${period}${img}`
    + `<hr class="notice-dt-hr">`
    + `<div class="notice-dt-body">${ntRenderBody(n.body)}</div>${cta}`;
}
function closeNoticeDetail() {
  // PC MY: 상세 닫으면 오른쪽 상세 영역에 피드로 복귀
  if (isPcMyInfo()) { document.getElementById('noticeDetailOverlay').classList.remove('open'); openNoticeFeed(); return; }
  closeSheetSlide('noticeDetailOverlay', () => resetModalScroll('noticeDetailOverlay'));
}
window.switchTab = switchTab;
window.openMyAlarmSetting = openMyAlarmSetting;

// ===== 내 장소(집/회사/여행지) — Phase1 ① (목록/등록/수정/삭제) =====
const ML_CATS = ['음식점', '카페', '뷰티', '헤어', '숙박/여가', '문화', '사진관', '의류', '안경/잡화', '운동', '반려동물', '자동차', '꽃집', '파티룸', '운세', '기타'];
// Figma 디자인 아이콘(ic_home_24/ic_company_24/ic_pin_24/alarm) 실제 path — currentColor로 색 제어
const ML_KIND_ICON = {
  home: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M10.8379 5.83037C11.5332 5.33389 12.4668 5.33389 13.1621 5.83037L18.1621 9.40166C18.6877 9.77709 19 10.3837 19 11.0296V17.0003C18.9998 18.1047 18.1045 19.0003 17 19.0003H7C5.89553 19.0003 5.00015 18.1047 5 17.0003V11.0296C5 10.3837 5.3123 9.77709 5.83789 9.40166L10.8379 5.83037ZM11 15.0003C10.4477 15.0003 10 15.448 10 16.0003V18.0003H14V16.0003C14 15.448 13.5523 15.0003 13 15.0003H11Z" fill="currentColor"/></svg>',
  work: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M17 5C18.1046 5 19 5.89543 19 7V19H5V7C5 5.89543 5.89543 5 7 5H17ZM11 15C10.4477 15 10 15.4477 10 16V18H14V16C14 15.4477 13.5523 15 13 15H11ZM8 11V13H10V11H8ZM11 11V13H13V11H11ZM14 11V13H16V11H14ZM8 8V10H10V8H8ZM11 8V10H13V8H11ZM14 8V10H16V8H14Z" fill="currentColor"/></svg>',
  place: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M12 4C15.866 4 19 7.13401 19 11C19 16.7272 13.2727 20.5449 12 20.5449C10.7273 20.5449 5.00004 16.7272 5 11C5 7.13401 8.13401 4 12 4ZM15.166 8.98926C14.8623 8.68582 14.3701 8.68582 14.0664 8.98926L11.3164 11.7393L10.2168 10.6396C9.91306 10.3359 9.42093 10.3359 9.11719 10.6396C8.8136 10.9434 8.81351 11.4346 9.11719 11.7383L10.7666 13.3877C11.0703 13.6914 11.5634 13.6924 11.8672 13.3887L15.167 10.0889C15.4704 9.78517 15.4694 9.29291 15.166 8.98926Z" fill="currentColor"/></svg>',
};
// Figma Vector 6 — 얇은 chevron(>) . currentColor
const ML_CHEVRON = '<svg width="6" height="10" viewBox="0 0 5 9" fill="none"><path d="M0.5 0.5L4.5 4.5L0.5 8.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
function mlBellSvg(on) {
  return on
    ? '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M14.9023 18.75C14.569 20.0435 13.3976 21 12 21C10.6024 21 9.43095 20.0435 9.09766 18.75H14.9023ZM12 3C12.8284 3 13.5 3.67157 13.5 4.5C13.5 4.56288 13.4948 4.6247 13.4873 4.68555C16.0816 5.34717 18 7.69965 18 10.5V15L18.1533 15.0078C18.9097 15.0846 19.5 15.7233 19.5 16.5C19.5 17.3284 18.8284 18 18 18H6C5.17157 18 4.5 17.3284 4.5 16.5C4.5 15.6716 5.17157 15 6 15V10.5C6 7.69998 7.91788 5.34749 10.5117 4.68555C10.5042 4.62474 10.5 4.56284 10.5 4.5C10.5 3.67157 11.1716 3 12 3Z" fill="currentColor"/></svg>'
    : '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M14.9023 18.75C14.5691 20.0435 13.3976 20.9999 12 21C10.6024 21 9.43097 20.0435 9.09766 18.75H14.9023ZM18.3799 3.53027C18.6728 3.23763 19.1476 3.23746 19.4404 3.53027C19.7331 3.82309 19.733 4.29795 19.4404 4.59082L4.59083 19.4404C4.29797 19.7332 3.82314 19.7331 3.53028 19.4404C3.23743 19.1476 3.23751 18.6728 3.53028 18.3799L18.3799 3.53027ZM17.6563 8.49512C17.8785 9.12211 18 9.79686 18 10.5V15L18.1533 15.0078C18.9097 15.0847 19.5 15.7234 19.5 16.5C19.5 17.3284 18.8284 17.9999 18 18H8.15235L17.6563 8.49512ZM12 3C12.8284 3.00007 13.5 3.67161 13.5 4.5C13.5 4.56288 13.4948 4.6247 13.4873 4.68555C14.4073 4.9202 15.2419 5.36814 15.9365 5.97266L4.68555 17.2236C4.56719 17.0091 4.50001 16.7624 4.50001 16.5C4.50001 15.6716 5.17158 15 6.00001 15V10.5C6.00001 7.69998 7.91788 5.34749 10.5117 4.68555C10.5042 4.62474 10.5 4.56284 10.5 4.5C10.5 3.67157 11.1716 3 12 3Z" fill="currentColor"/></svg>';
}
function mlEsc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
// 공지 본문 링크/이미지 URL 소독 (http(s) 또는 data:image 만 허용 — javascript: 등 차단)
function mlSafeUrl(u) { u = String(u == null ? '' : u).trim(); if (/^https?:\/\//i.test(u)) return u; if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i.test(u)) return u; return ''; }
// 공지 본문 markdown-lite → 안전 HTML (관리자 작성 전용: 먼저 전체 이스케이프 후, 허용 패턴만 태그로 치환)
function mlMarkdown(src) {
  const lines = mlEsc(String(src == null ? '' : src)).split('\n');
  const inline = (t) => t
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => { const u = mlSafeUrl(url); return u ? `<img class="nt-img" src="${u}" alt="${alt}">` : ''; })
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, txt, url) => { const u = mlSafeUrl(url); return u ? `<a href="${u}" target="_blank" rel="noopener">${txt}</a>` : txt; })
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  const out = []; let para = []; let list = null;
  const flushPara = () => { if (para.length) { out.push('<p class="nt-p">' + para.join('<br>') + '</p>'); para = []; } };
  const closeList = () => { if (list) { out.push('</' + list + '>'); list = null; } };
  for (const line of lines) {
    let m;
    if ((m = /^###\s+(.+)$/.exec(line))) { flushPara(); closeList(); out.push('<h5 class="nt-h3">' + inline(m[1]) + '</h5>'); continue; }
    if ((m = /^##\s+(.+)$/.exec(line))) { flushPara(); closeList(); out.push('<h4 class="nt-h2">' + inline(m[1]) + '</h4>'); continue; }
    if ((m = /^#\s+(.+)$/.exec(line))) { flushPara(); closeList(); out.push('<h3 class="nt-h1">' + inline(m[1]) + '</h3>'); continue; }
    if ((m = /^\s*[-*]\s+(.+)$/.exec(line))) { flushPara(); if (list !== 'ul') { closeList(); out.push('<ul class="nt-ul">'); list = 'ul'; } out.push('<li>' + inline(m[1]) + '</li>'); continue; }
    if ((m = /^\s*\d+\.\s+(.+)$/.exec(line))) { flushPara(); if (list !== 'ol') { closeList(); out.push('<ol class="nt-ol">'); list = 'ol'; } out.push('<li>' + inline(m[1]) + '</li>'); continue; }
    if ((m = /^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/.exec(line))) { flushPara(); closeList(); const u = mlSafeUrl(m[2]); if (u) out.push(`<img class="nt-img" src="${u}" alt="${m[1]}">`); continue; }
    if (line.trim() === '') { flushPara(); closeList(); continue; }
    closeList(); para.push(inline(line));
  }
  flushPara(); closeList();
  return out.join('');
}
// 공지 피드 스니펫용: markdown 토큰 제거한 평문 60자
function mlStripMd(src) {
  return mlEsc(String(src == null ? '' : src)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*#>`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60));
}
// 공지 본문 HTML 소독 — 위지윅 에디터 산출물을 안전한 태그/속성 화이트리스트로 (XSS 방어, 렌더 측 필수)
const NT_ALLOW_TAGS = { A: 1, B: 1, STRONG: 1, I: 1, EM: 1, S: 1, STRIKE: 1, DEL: 1, U: 1, UL: 1, OL: 1, LI: 1, IMG: 1, BR: 1, P: 1, DIV: 1, SPAN: 1, H1: 1, H2: 1, H3: 1, H4: 1, FONT: 1 };
function ntSanitizeStyle(style) {
  const out = [];
  String(style || '').split(';').forEach(part => {
    const i = part.indexOf(':'); if (i < 0) return;
    const prop = part.slice(0, i).trim().toLowerCase(); const v = part.slice(i + 1).trim();
    if (/url\(|expression|javascript:|@import/i.test(v)) return;
    if (prop === 'color' && /^(#[0-9a-f]{3,8}|rgba?\([\d\s,.%]+\)|[a-z]+)$/i.test(v)) out.push('color:' + v);
    else if (prop === 'background-color' && /^(#[0-9a-f]{3,8}|rgba?\([\d\s,.%]+\)|[a-z]+)$/i.test(v)) out.push('background-color:' + v);
    else if (prop === 'font-size' && /^([\d.]+(px|em|rem|%)|xx?-small|small|medium|large|x-large|xx-large|smaller|larger)$/i.test(v)) out.push('font-size:' + v);
    else if (prop === 'font-weight' && /^(bold|bolder|normal|[1-9]00)$/i.test(v)) out.push('font-weight:' + v);
    else if (prop === 'text-decoration' && /^(underline|line-through|none)$/i.test(v)) out.push('text-decoration:' + v);
    else if (prop === 'text-align' && /^(left|center|right)$/i.test(v)) out.push('text-align:' + v);
    else if (prop === 'width' && /^(\d{1,3}%|\d{1,4}px)$/i.test(v)) out.push('width:' + v);
    else if (prop === 'height' && /^(auto|\d{1,4}px)$/i.test(v)) out.push('height:' + v);
  });
  return out.join(';');
}
function ntSanitize(html) {
  let tpl; try { tpl = document.createElement('template'); tpl.innerHTML = String(html == null ? '' : html); } catch (e) { return ''; }
  tpl.content.querySelectorAll('script,style,iframe,object,embed,link,meta,svg,math,form,input,button').forEach(e => e.remove());
  let changed = true, guard = 0;
  while (changed && guard++ < 50) {
    changed = false;
    tpl.content.querySelectorAll('*').forEach(el => {
      if (!NT_ALLOW_TAGS[el.tagName]) { const p = el.parentNode; if (!p) return; while (el.firstChild) p.insertBefore(el.firstChild, el); p.removeChild(el); changed = true; }
    });
  }
  tpl.content.querySelectorAll('*').forEach(el => {
    const tag = el.tagName;
    Array.from(el.attributes).forEach(a => {
      const name = a.name.toLowerCase(); const val = a.value;
      if (name.indexOf('on') === 0) { el.removeAttribute(a.name); return; }
      if (name === 'href') { if (tag !== 'A' || !/^https?:\/\//i.test(val.trim())) el.removeAttribute(a.name); return; }
      if (name === 'src') { if (tag !== 'IMG' || !(/^https?:\/\//i.test(val.trim()) || /^data:image\//i.test(val.trim()))) el.removeAttribute(a.name); return; }
      if (name === 'color' && tag === 'FONT') { if (!/^#?[0-9a-z]+$/i.test(val)) el.removeAttribute(a.name); return; }
      if (name === 'size' && tag === 'FONT') { if (!/^[1-7]$/.test(val)) el.removeAttribute(a.name); return; }
      if (name === 'style') { const s = ntSanitizeStyle(val); if (s) el.setAttribute('style', s); else el.removeAttribute('style'); return; }
      if (name === 'alt') return;
      el.removeAttribute(a.name);
    });
    if (tag === 'A' && el.getAttribute('href')) { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener nofollow'); }
    if (tag === 'IMG') { if (!el.getAttribute('src')) el.remove(); else { el.setAttribute('loading', 'lazy'); el.classList.add('nt-img'); } }
  });
  return tpl.innerHTML;
}
// 공지 본문이 HTML(위지윅)이면 소독 렌더, 아니면 마크다운/평문 폴백
function ntRenderBody(body) { return /<[a-z!/][\s\S]*>/i.test(String(body || '')) ? ntSanitize(body) : mlMarkdown(body); }
// 피드 스니펫: HTML이면 태그 제거 평문, 아니면 마크다운 평문
function ntExcerpt(body) {
  body = String(body || '');
  if (/<[a-z!/][\s\S]*>/i.test(body)) { let d; try { d = document.createElement('div'); d.innerHTML = ntSanitize(body); } catch (e) { return ''; } return mlEsc((d.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)); }
  return mlStripMd(body);
}
// dev/LAN 호스트 여부(운영 muhyeop.com이 아니면 dev 미리보기 로그인 버튼 노출)
function mlIsDevHost() { const h = location.hostname; return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || (h.indexOf('muhyeop.com') < 0 && h !== ''); }
function mlKindLabel(p) { return p.kind === 'home' ? '집' : p.kind === 'work' ? '회사' : (p.name || '장소'); }

let _myPlaces = [];
// 홈 지도용 내 장소 마커(집/회사/여행지). 클러스터링/줌 게이트와 무관하게 항상 표시(축소해도 보임).
const ML_MAP_ICON = { home: 'image/ml_map_home.svg', work: 'image/ml_map_company.svg', place: 'image/ml_map_place.svg' };
let _myPlaceMarkers = [];
let _selMyMarker = null;
let _myMarkerDeselectBound = false;
// 내 장소 아이콘 글리프(흰색, 30뷰박스 cx15 기준 — 카테고리 아이콘과 동일 좌표계)
const ML_PIN_GLYPH = {
  home: '<path d="M13.7764 8.94709C14.4969 8.38971 15.5031 8.38971 16.2236 8.94709L20.2236 12.0428C20.713 12.4215 20.9999 13.0051 21 13.6238V18.9998C21 20.1044 20.1046 20.9998 19 20.9998H11C9.89543 20.9998 9 20.1044 9 18.9998V13.6238C9.00012 13.0051 9.28698 12.4215 9.77637 12.0428L13.7764 8.94709ZM14 16.9998C13.4478 16.9998 13.0001 17.4476 13 17.9998V19.9998H17V17.9998C16.9999 17.4476 16.5522 16.9998 16 16.9998H14Z" fill="white"/>',
  work: '<path d="M19 9C20.1046 9 21 9.89543 21 11V21H9V11C9 9.89543 9.89543 9 11 9H19ZM14 17C13.4477 17 13 17.4477 13 18V20H17V18C17 17.4477 16.5523 17 16 17H14ZM11 14V16H13V14H11ZM14 14V16H16V14H14ZM17 14V16H19V14H17ZM11 11V13H13V11H11ZM14 11V13H16V11H14ZM17 11V13H19V11H17Z" fill="white"/>',
  place: '<path d="M15 8.18178C18.3137 8.18178 21 10.8681 21 14.1818C21 19.0908 16.0909 22.3634 15 22.3634C13.9091 22.3634 9.00004 19.0908 9 14.1818C9 10.8681 11.6863 8.18178 15 8.18178ZM17.7139 12.4572C17.4535 12.1972 17.0307 12.197 16.7705 12.4572L14.4141 14.8146L13.4717 13.8722C13.2113 13.6119 12.7887 13.6119 12.5283 13.8722C12.2683 14.1325 12.2683 14.5543 12.5283 14.8146L13.9424 16.2296C14.2027 16.4898 14.6254 16.4897 14.8857 16.2296L17.7139 13.4005C17.9742 13.1402 17.9742 12.7175 17.7139 12.4572Z" fill="white"/>',
};
// 선택된 내 장소 핀: 물방울(teardrop) 48px — 카테고리 선택 핀과 동일 형태
function getMyPinSelected(kind) {
  const icon = ML_PIN_GLYPH[kind] || ML_PIN_GLYPH.place;
  return `<svg class="map-pin-svg" width="48" height="48" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">`
    + `<path d="M24 3.55675C28.5005 3.55684 32.8171 5.38047 36 8.63194H35.999C38.8639 11.5548 40.3793 14.8561 40.7793 18.3009C41.1758 21.7042 40.4635 25.0858 39.1445 28.212C36.533 34.4156 31.3755 40.005 26.457 43.631C25.7434 44.1586 24.8842 44.4444 24 44.4444C23.1152 44.4444 22.255 44.1583 21.541 43.63V43.629C16.6229 40.0028 11.4656 34.4127 8.85254 28.212C7.53549 25.0857 6.8255 21.7044 7.21973 18.2999V18.2989C7.61974 14.8559 9.13549 11.5565 12 8.63194L12.001 8.63097C15.1946 5.37825 19.5047 3.55254 24 3.55675Z" fill="#39395C" stroke="#fff" stroke-width="1.77778"/>`
    + `<g transform="translate(3 1) scale(1.4)">${icon}</g>`
    + `</svg>`;
}
function myPinContent(kind, selected, name) {
  if (selected) {
    // 여행지(place)는 선택 시 장소명 말풍선 노출(집/회사는 없음)
    const bubble = (kind === 'place' && name) ? `<span class="ml-pin-name">${mlEsc(name)}</span>` : '';
    return `<div class="map-pin map-pin-selected ml-named-pin">${bubble}${getMyPinSelected(kind)}</div>`;
  }
  const icon = ML_MAP_ICON[kind] || ML_MAP_ICON.place;
  return `<div class="map-pin"><img class="map-pin-svg" src="${icon}" width="34" height="34" alt=""></div>`;
}
function deselectMyPlaceMarker() {
  if (_selMyMarker) {
    try { _selMyMarker.setIcon({ content: myPinContent(_selMyMarker._mlKind, false), anchor: new naver.maps.Point(17, 17) }); } catch (e) {}
    _selMyMarker = null;
  }
}
function selectMyPlaceMarker(mk) {
  if (_selMyMarker && _selMyMarker !== mk) deselectMyPlaceMarker();
  try { mk.setIcon({ content: myPinContent(mk._mlKind, true, mk._mlName), anchor: new naver.maps.Point(24, 45) }); } catch (e) {}
  _selMyMarker = mk;
}
// 선택 시 그 위치로 확대(주변 협찬 확인). 반경 클수록 살짝 덜 확대.
function focusMyPlaceData(la, ln, r) {
  let z = 15; if (r >= 4) z = 14; else if (r <= 1) z = 16;
  try {
    const c = new naver.maps.LatLng(la, ln);
    if (typeof map.morph === 'function') map.morph(c, z); else { map.setCenter(c); map.setZoom(z); }
  } catch (e) { try { map.setCenter(new naver.maps.LatLng(la, ln)); } catch (e2) {} }
}
function focusMyPlace(mk) { focusMyPlaceData(mk._mlLat, mk._mlLng, mk._mlRadius || 3); }
function focusMyPlaceByIndex(i) { const p = _myPlacesForMap[i]; if (p) focusMyPlaceData(p.lat, p.lng, p.radiusKm || 3); }
window.focusMyPlaceByIndex = focusMyPlaceByIndex;

// ===== 화면 밖 내 장소 엣지 인디케이터 (일정 거리 안일 때만; 멀리 이탈하면 숨김) =====
let _myPlacesForMap = [];
let _mlEdgeLayer = null, _mlEdgeBound = false;
function ensureEdgeLayer() {
  const mapEl = document.getElementById('map'); if (!mapEl) return null;
  if (!_mlEdgeLayer || !mapEl.contains(_mlEdgeLayer)) {
    _mlEdgeLayer = document.createElement('div');
    _mlEdgeLayer.id = 'mlEdgeLayer'; _mlEdgeLayer.className = 'ml-edge-layer';
    mapEl.appendChild(_mlEdgeLayer);
  }
  return _mlEdgeLayer;
}
function mlClampToRect(cx, cy, x, y, minX, maxX, minY, maxY) {
  const dx = x - cx, dy = y - cy; let t = 1;
  if (dx > 0) t = Math.min(t, (maxX - cx) / dx); else if (dx < 0) t = Math.min(t, (minX - cx) / dx);
  if (dy > 0) t = Math.min(t, (maxY - cy) / dy); else if (dy < 0) t = Math.min(t, (minY - cy) / dy);
  if (!isFinite(t) || t < 0) t = 0;
  return { x: cx + dx * t, y: cy + dy * t };
}
function updateMyPlaceEdges() {
  const layer = ensureEdgeLayer(); if (!layer) return;
  // 로그인 + 저장장소 있을 때 · 확대 상태에서만(줌아웃 미표시). 모바일·PC(홈) 공통.
  if (!currentUser || !_myPlacesForMap.length || typeof map === 'undefined' || !map) { layer.innerHTML = ''; return; }
  let bounds, size, zoom; try { bounds = map.getBounds(); size = map.getSize(); zoom = map.getZoom(); } catch (e) { layer.innerHTML = ''; return; }
  if (zoom < 12) { layer.innerHTML = ''; return; }   // 줌아웃(광역/전국)에선 표시 안 함
  const ne = bounds.getNE(), sw = bounds.getSW();
  const neLat = ne.lat(), neLng = ne.lng(), swLat = sw.lat(), swLng = sw.lng();
  const W = size.width, H = size.height, cx = W / 2, cy = H / 2;
  // 상단 검색·칩 / 하단 시트·GNB 회피 — 하드코딩 대신 실제 요소 위치를 측정(측정 실패 시 상수 폴백).
  // 모바일: 상단 .mobile-chips-row / 하단 바텀시트 .sidebar. PC(홈): 좌측 사이드바는 맵 밖이라 무관, 맵 위 .pc-map-top만 회피+하단 소폭.
  const iSide = 16;
  let iTop = 132, iBottom = 150;
  try {
    const mapRect = document.getElementById('map').getBoundingClientRect();
    if (isMobileView()) {
      const chips = document.querySelector('.mobile-chips-row');
      if (chips) { const r = chips.getBoundingClientRect(); if (r.height) iTop = (r.bottom - mapRect.top) + 12; }
      const sheet = document.querySelector('.sidebar');
      if (sheet) { const r = sheet.getBoundingClientRect(); if (r.height) iBottom = (mapRect.bottom - r.top) + 12; }
    } else {
      const top = document.querySelector('.pc-map-top');
      if (top) { const r = top.getBoundingClientRect(); iTop = (r.height ? (r.bottom - mapRect.top) : 20) + 12; } else { iTop = 24; }
      iBottom = 24;
    }
  } catch (e) {}
  const maxDist = Math.hypot(W, H) * 1.6;         // 화면(뷰포트) 상대 거리 — 가장자리 밖 약 1화면까지 유지(줌 따라 자동)
  const minX = iSide, maxX = W - iSide, minY = iTop, maxY = H - iBottom;
  let html = '';
  _myPlacesForMap.forEach((p, i) => {
    if (!p.lat || !p.lng) return;
    const x = (p.lng - swLng) / (neLng - swLng) * W;
    const y = (neLat - p.lat) / (neLat - swLat) * H;
    if (x >= 0 && x <= W && y >= 0 && y <= H) return;   // 화면 안 → 일반 핀으로 보임
    if (Math.hypot(x - cx, y - cy) > maxDist) return;   // 멀리 이탈 → 숨김
    const cl = mlClampToRect(cx, cy, x, y, minX, maxX, minY, maxY);
    // 닿은 변 판정
    const atL = cl.x <= minX + 0.5, atR = cl.x >= maxX - 0.5, atT = cl.y <= minY + 0.5, atB = cl.y >= maxY - 0.5;
    // 장소 방향을 가리키는 화살표 방향(가장 뚜렷한 축)
    let dir;
    if ((atL || atR) && (atT || atB)) dir = Math.abs(x - cx) > Math.abs(y - cy) ? (atL ? 'left' : 'right') : (atT ? 'up' : 'down');
    else if (atL) dir = 'left'; else if (atR) dir = 'right'; else if (atT) dir = 'up'; else dir = 'down';
    // 칩을 안쪽으로 정렬(잘림 방지)
    let tx = '-50%', ty = '-50%';
    if (atL) tx = '0'; else if (atR) tx = '-100%';
    if (atT) ty = '0'; else if (atB) ty = '-100%';
    const ico = ML_KIND_ICON[p.kind] || ML_KIND_ICON.place;
    const label = p.kind === 'home' ? '집' : p.kind === 'work' ? '회사' : (p.name || '장소');
    html += `<button class="ml-edge-chip dir-${dir}" style="left:${Math.round(cl.x)}px;top:${Math.round(cl.y)}px;transform:translate(${tx},${ty})" onclick="focusMyPlaceByIndex(${i})"><span class="ml-edge-bg"></span><span class="ml-edge-ico">${ico}</span><span class="ml-edge-label">${mlEsc(label)}</span></button>`;
  });
  layer.innerHTML = html;
}
async function loadMyPlaceMarkers() {
  if (typeof naver === 'undefined' || !naver.maps || typeof map === 'undefined' || !map) return;
  _myPlaceMarkers.forEach(m => { try { m.setMap(null); } catch (e) {} });
  _myPlaceMarkers = []; _selMyMarker = null;
  if (!currentUser) { _myPlacesForMap = []; updateMyPlaceEdges(); return; }
  let places = [];
  try { const r = await fetch('/api/users?places=1', { credentials: 'same-origin' }); if (!r.ok) return; places = await r.json(); } catch (e) { return; }
  _myPlacesForMap = places;
  places.forEach(p => {
    if (!p.lat || !p.lng) return;
    try {
      const mk = new naver.maps.Marker({
        position: new naver.maps.LatLng(p.lat, p.lng), map: map,
        icon: { content: myPinContent(p.kind, false), anchor: new naver.maps.Point(17, 17) },
        zIndex: 1000,
      });
      mk._mlKind = p.kind; mk._mlLat = p.lat; mk._mlLng = p.lng; mk._mlRadius = p.radiusKm || 3; mk._mlName = p.name || '';
      naver.maps.Event.addListener(mk, 'click', () => { selectMyPlaceMarker(mk); focusMyPlace(mk); });
      _myPlaceMarkers.push(mk);
    } catch (e) {}
  });
  // 지도 빈 곳/다른 곳 클릭 시 선택 해제(카테고리 핀과 동일 거동)
  if (!_myMarkerDeselectBound) { _myMarkerDeselectBound = true; try { naver.maps.Event.addListener(map, 'click', deselectMyPlaceMarker); } catch (e) {} }
  updateMyPlaceEdges();
}
async function renderMyPlaces() {
  const items = document.getElementById('mlItems');
  const note = document.getElementById('mlNote');
  if (!items) return;
  const info = document.querySelector('#tabView-places .ml-info');
  const tv = document.getElementById('tabView-places');
  // 인증 확인 전엔 아무것도 그리지 않음 — 로그인 유저가 열 때 로그인 CTA가 잠깐 떴다 사라지는 깜빡임 방지
  if (!currentUser && !_authChecked) return;
  if (!currentUser) {
    // 로그인 전: 안내/노트 숨기고 캐릭터 empty-state만 (Figma 1750-46580). ml-noauth로 스크롤 없이 중앙 고정.
    if (tv) tv.classList.add('ml-noauth');
    if (info) info.style.display = 'none';
    if (note) note.style.display = 'none';
    const devBtn = mlIsDevHost()
      ? '<button class="ml-login-dev" onclick="location.href=\'/api/users?devlogin=1\'">🔧 미리보기 로그인 (dev)</button>'
      : '';
    items.innerHTML = '<div class="ml-login">'
      + '<img class="ml-login-img" src="image/img_my_local_pin.png" alt="" width="200" height="200">'
      + '<div class="ml-login-cta">'
      + '<div class="ml-login-texts">'
      + '<p class="ml-login-text">내 장소를 저장하고<br>협찬을 놓치지 마세요.</p>'
      + '<p class="ml-login-sub">집·회사·자주 가는 동네 주변의 모집 중인 협찬과<br>새 소식을 한눈에 확인할 수 있어요.</p>'
      + '</div>'
      + '<button class="ml-login-btn" onclick="openLoginSheet()">간편 로그인</button></div>'
      + devBtn + '</div>';
    return;
  }
  if (tv) tv.classList.remove('ml-noauth');
  if (info) info.style.display = '';
  if (note) note.style.display = '';
  try {
    const res = await fetch('/api/users?places=1', { credentials: 'same-origin' });
    if (!res.ok) throw new Error('load');
    _myPlaces = await res.json();
  } catch (e) { _myPlaces = []; }
  renderMlItems();
  mlFetchCounts();
}
function mlAddRowHtml(kind, label) {
  return `<button class="ml-addrow" onclick="openMlSetting('${kind}')">
    <span class="ml-addrow-ico">${ML_KIND_ICON[kind]}</span>
    <span class="ml-addrow-textwrap"><span class="ml-addrow-label">${label}</span><span class="ml-addrow-chev">${ML_CHEVRON}</span></span></button>`;
}
function mlCardHtml(p) {
  const catList = (p.categories && p.categories.length) ? p.categories : ['전체'];
  const catsHtml = catList.map(c => `<span class="ml-cat-tag">${mlEsc(c)}</span>`).join('');
  const cnt = (p._count != null) ? p._count : '–';
  return `<div class="ml-card" data-mlid="${p.id}" onclick="openMlSetting('${p.kind}', ${p.id})">
    <div class="ml-card-main">
      <div class="ml-card-name"><span class="ml-card-ico">${ML_KIND_ICON[p.kind] || ML_KIND_ICON.place}</span>${mlEsc(mlKindLabel(p))}<span class="chev">${ML_CHEVRON}</span></div>
      ${p.address ? `<div class="ml-card-addr">${mlEsc(p.address)}</div>` : ''}
      <div class="ml-card-meta" id="mlMeta-${p.id}">모집 중 <b><span class="ml-count">${cnt}</span>건</b> · 반경 ${p.radiusKm || 3}km</div>
      <div class="ml-card-cats">${catsHtml}</div>
    </div>
    <button class="ml-card-bell${p.alarmEnabled ? ' on' : ''}${isMyPlaceAlarmActive() ? '' : ' ml-card-bell-off'}" onclick="event.stopPropagation();mlToggleBell(${p.id})" aria-label="알림">${mlBellSvg(!!p.alarmEnabled)}</button>
  </div>`;
}
// 장소 반경 → bbox(대략). 1°lat≈111km, lng는 위도 보정.
function mlBbox(lat, lng, r) {
  const dLat = r / 111;
  const dLng = r / (111 * Math.max(0.1, Math.cos(lat * Math.PI / 180)));
  return [lng - dLng, lat - dLat, lng + dLng, lat + dLat];
}
// 각 장소 반경 내 활성 캠페인 수(모집 N건)를 병렬 조회해 카드에 채움.
async function mlFetchCounts() {
  await Promise.all(_myPlaces.map(async p => {
    if (!p.lat || !p.lng) return;
    const [w, s, e, n] = mlBbox(p.lat, p.lng, p.radiusKm || 3);
    try {
      const res = await fetch(`/api/campaigns?count=active&bbox=${w},${s},${e},${n}`, { credentials: 'same-origin' });
      if (!res.ok) return;
      const j = await res.json();
      p._count = Number(j.count || 0);
      const el = document.getElementById('mlMeta-' + p.id);
      if (el) { const b = el.querySelector('.ml-count'); if (b) b.textContent = p._count; }
    } catch (e) {}
  }));
}
function renderMlItems() {
  const items = document.getElementById('mlItems');
  const home = _myPlaces.find(p => p.kind === 'home');
  const work = _myPlaces.find(p => p.kind === 'work');
  const places = _myPlaces.filter(p => p.kind === 'place');
  let h = '';
  h += home ? mlCardHtml(home) : mlAddRowHtml('home', '집 추가');
  h += work ? mlCardHtml(work) : mlAddRowHtml('work', '회사 추가');
  places.forEach(p => { h += mlCardHtml(p); });
  h += mlAddRowHtml('place', '장소 추가');
  items.innerHTML = h;
}

// ===== PC 내 장소 — 좌측 레일 옆 패널에 모바일 내장소(#tabView-places) 재사용 노출 =====
// (설계 1769-51903의 플로팅 설정 카드는 후속 정교화. 지금은 리스트+추가/수정 플로우를 PC에서 동작시킴)
async function openPcMyPlaces() {
  if (isMobileView()) return;
  const ov = document.getElementById('mlSettingOverlay'); if (ov && !ov.hidden) ov.hidden = true;  // stale 설정 오버레이 정리
  try { renderMarkers(); } catch (e) {}  // 홈에서 그려둔 매장 핀 제거(renderMarkers 가드가 pc-myplaces-mode면 미생성)
  await renderMyPlaces();  // #mlItems 렌더(집/회사/여행지/추가행) + 모집수/벨 (완료 후 _myPlaces 채워짐)
  // 재진입 시 리스트 스크롤 맨 위로(홈 갔다 오면 display:none→flex 복원으로 이전 스크롤이 남던 것 방지).
  // 즉시 + 다음 프레임(브라우저 스크롤 복원 이후)에 한 번 더 → 복원이 리셋을 덮지 않게.
  const resetMlScroll = () => { const b = document.querySelector('#tabView-places .ml-body'); if (b) b.scrollTop = 0; };
  resetMlScroll();
  requestAnimationFrame(resetMlScroll);
  pcPlaceShowDefault();    // 우측 3번째 컬럼 기본 상태(로고 빈 상태)
}
function closePcMyPlaces() {
  const ov = document.getElementById('mlSettingOverlay');
  if (ov) ov.classList.remove('open');  // 열려있던 설정 오버레이 닫기
  closePcPlaceSetting();                 // PC 설정 패널/지도 핀·원 정리(탭 이탈)
}

// ===== PC 집/장소 설정 (3번째 컬럼 패널 + 메인 지도 중앙 핀/반경 원/역지오코딩) =====
let _pcPlaceCircle = null, _pcPlaceIdle = null, _pcPlaceGeoTimer = null;
function pcPlaceRenderCats() {
  const box = document.getElementById('pcPlaceCats'); if (!box || !_mlDraft) return;
  const allOn = !(_mlDraft.categories && _mlDraft.categories.length);
  let h = `<button class="ml-cat-chip${allOn ? ' on' : ''}" onclick="pcPlaceToggleCat('전체')">전체</button>`;
  h += ML_CATS.map(c => `<button class="ml-cat-chip${_mlDraft.categories.indexOf(c) >= 0 ? ' on' : ''}" onclick="pcPlaceToggleCat('${mlEsc(c)}')">${mlEsc(c)}</button>`).join('');
  box.innerHTML = h;
}
function pcPlaceToggleCat(c) {
  if (!_mlDraft) return;
  if (c === '전체') { _mlDraft.categories = []; }
  else { const i = _mlDraft.categories.indexOf(c); if (i >= 0) _mlDraft.categories.splice(i, 1); else _mlDraft.categories.push(c); }
  pcPlaceRenderCats();
}
function pcPlaceOnRadius(v) {
  if (!_mlDraft) return;
  v = Math.round(Number(v) * 10) / 10; // 0.1 단위(모바일 mlOnRadius와 동일)
  _mlDraft.radiusKm = v;
  const val = document.getElementById('pcPlaceRadVal'); if (val) val.textContent = v + 'km';
  const el = document.getElementById('pcPlaceRadius');
  if (el) { const pct = (v - 1) / 4 * 100; el.style.background = `linear-gradient(90deg,#e82a2d 0%,#e82a2d ${pct}%,#ededee ${pct}%)`; }
  pcPlaceUpdateCircle();
}
function pcPlaceUpdateCircle() {
  if (typeof map === 'undefined' || !map || typeof naver === 'undefined' || !naver.maps.Circle) return;
  const c = map.getCenter();
  const radiusM = ((_mlDraft && _mlDraft.radiusKm) || 3) * 1000;
  if (!_pcPlaceCircle) _pcPlaceCircle = new naver.maps.Circle({ map: map, center: c, radius: radiusM, strokeColor: '#E82A2D', strokeOpacity: 0.5, strokeWeight: 1, fillColor: '#E82A2D', fillOpacity: 0.08 });
  else { _pcPlaceCircle.setMap(map); _pcPlaceCircle.setCenter(c); _pcPlaceCircle.setRadius(radiusM); }
}
function pcPlaceFitRadius() {
  try { if (_pcPlaceCircle) map.fitBounds(_pcPlaceCircle.getBounds(), 20); } catch (e) {}
}
function pcPlaceLiveAddr() {
  if (typeof naver === 'undefined' || !naver.maps.Service || !_mlDraft) return;
  const c = map.getCenter();
  _mlDraft.lat = c.lat(); _mlDraft.lng = c.lng();
  naver.maps.Service.reverseGeocode({ coords: c, orders: 'legalcode,admcode,roadaddr,addr' }, (status, response) => {
    let dong = '';
    if (status === naver.maps.Service.Status.OK) {
      try { const reg = response.v2.results[0].region; dong = [reg.area1 && reg.area1.name, reg.area2 && reg.area2.name, reg.area3 && reg.area3.name].filter(Boolean).join(' '); } catch (e) {}
      if (!dong) { try { dong = response.v2.address.jibunAddress || response.v2.address.roadAddress || ''; } catch (e) {} }
    }
    _mlDraft.address = dong;
    const el = document.getElementById('pcPlaceAddr'); if (el) el.textContent = dong || '선택한 위치';
  });
}
function openPcPlaceSetting(kind, id) {
  const editing = _myPlaces.find(p => p.id === id) || null;
  _mlDraft = editing
    ? { id: editing.id, kind: editing.kind, name: editing.name, address: editing.address, lat: editing.lat, lng: editing.lng, radiusKm: editing.radiusKm || 3, categories: (editing.categories || []).slice(), alarmEnabled: !!editing.alarmEnabled }
    : { kind: kind, name: kind === 'home' ? '집' : kind === 'work' ? '회사' : '', address: '', lat: null, lng: null, radiusKm: 3, categories: [], alarmEnabled: true };
  const kLabel = kind === 'home' ? '집' : kind === 'work' ? '회사' : '장소';
  document.getElementById('pcPlaceTitle').textContent = kLabel + ' 설정';
  document.getElementById('pcPlaceAddrIco').innerHTML = ML_KIND_ICON[kind] || ML_KIND_ICON.place;
  document.getElementById('pcPlaceAddr').textContent = _mlDraft.address || '지도를 움직여 위치를 맞춰주세요';
  const nf = document.getElementById('pcPlaceNameField'); nf.hidden = (kind !== 'place');
  const nameEl = document.getElementById('pcPlaceName'); nameEl.value = (kind === 'place') ? (_mlDraft.name || '') : ''; nameEl.classList.remove('input-error');
  document.getElementById('pcPlaceRadius').value = _mlDraft.radiusKm;
  pcPlaceOnRadius(_mlDraft.radiusKm);
  document.getElementById('pcPlaceAlarm').checked = _mlDraft.alarmEnabled;
  document.getElementById('pcPlaceDel').hidden = !editing;
  document.getElementById('pcPlaceSaveBtn').textContent = editing ? '수정' : '저장';
  pcPlaceRenderCats();
  // 선택: 빈 상태(로고) 숨기고 설정 폼+지도 노출(CSS는 pc-place-editing 기준) + 선택 행 하이라이트
  const form = document.getElementById('pcPlaceForm'); if (form) form.hidden = false;
  pcPlaceSelectRow(editing ? editing.id : null);
  document.body.classList.add('pc-place-editing');
  pcPlaceToggleMyMarkers(false);  // 설정 중엔 저장된 내 장소 핀 숨김(중앙 핀+반경만)
  if (editing && editing.lat != null) { try { map.setCenter(new naver.maps.LatLng(editing.lat, editing.lng)); } catch (e) {} }
  setTimeout(() => {
    try { naver.maps.Event.trigger(map, 'resize'); } catch (e) {}
    pcPlaceUpdateCircle(); pcPlaceFitRadius(); pcPlaceLiveAddr();
  }, 80);
  if (!_pcPlaceIdle) {
    _pcPlaceIdle = naver.maps.Event.addListener(map, 'idle', () => {
      if (!document.body.classList.contains('pc-place-editing')) return;
      pcPlaceUpdateCircle();
      clearTimeout(_pcPlaceGeoTimer); _pcPlaceGeoTimer = setTimeout(pcPlaceLiveAddr, 150);
    });
  }
}
// 내 장소 선택 전 기본 상태 = 로고 워터마크(CSS가 `pc-place-editing` 없을 때 #pcPlaceEmpty 노출/지도·설정 숨김).
// 폼 닫고 편집모드 해제 + 원/선택 정리만 하면 CSS가 빈 상태를 그림.
function pcPlaceShowDefault() {
  const form = document.getElementById('pcPlaceForm'); if (form) form.hidden = true;
  document.body.classList.remove('pc-place-editing');
  if (_pcPlaceCircle) { try { _pcPlaceCircle.setMap(null); } catch (e) {} }
  pcPlaceClearSelected();
  pcPlaceToggleMyMarkers(true);  // 설정 종료: 저장된 내 장소 핀 복원
}
// 설정 중엔 지금 잡는 장소의 중앙 핀+반경만 보이게, 저장된 내 장소 핀(집 등)은 숨김(결정: 숨김)
function pcPlaceToggleMyMarkers(show) {
  if (!Array.isArray(_myPlaceMarkers)) return;
  _myPlaceMarkers.forEach(m => { try { m.setMap(show ? map : null); } catch (e) {} });
}
// 탭 이탈 등 완전 닫기 — 기본 상태와 동일 처리(빈 상태는 pc-myplaces-mode 벗어나면 CSS로 자동 숨김)
function closePcPlaceSetting() { pcPlaceShowDefault(); }
// 선택 행 하이라이트(디자인 1769-51903: 연한 회색 full-bleed)
function pcPlaceClearSelected() {
  document.querySelectorAll('#mlItems .ml-card.pc-selected').forEach(el => el.classList.remove('pc-selected'));
}
function pcPlaceSelectRow(id) {
  pcPlaceClearSelected();
  if (id == null) return;
  const el = document.querySelector('#mlItems .ml-card[data-mlid="' + id + '"]');
  if (el) el.classList.add('pc-selected');
}
async function pcPlaceSave() {
  if (!_mlDraft || _mlDraft.lat == null) { showToast('지도에서 위치를 먼저 맞춰주세요'); return; }
  if (_mlDraft.kind === 'place') {
    const nm = (document.getElementById('pcPlaceName').value || '').trim();
    if (!nm) { document.getElementById('pcPlaceName').classList.add('input-error'); showToast('장소명을 입력해주세요.'); return; }
    if (nm.length > 8) { document.getElementById('pcPlaceName').classList.add('input-error'); showToast('장소명은 8자 이내로 입력해주세요.'); return; }
    _mlDraft.name = nm;
  }
  _mlDraft.alarmEnabled = document.getElementById('pcPlaceAlarm').checked;
  const isNew = !_mlDraft.id; // id 없으면 신규 추가, 있으면 수정
  const wantAlarm = _mlDraft.alarmEnabled;
  const btn = document.getElementById('pcPlaceSaveBtn'); if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/users?places=save', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(_mlDraft) });
    if (btn) btn.disabled = false;
    if (!res.ok) { const e = await res.json().catch(() => ({})); showToast(e.error === 'limit_reached' ? '내 장소는 최대 10개까지예요' : '저장에 실패했어요'); return; }
    await renderMyPlaces();
    loadMyPlaceMarkers();
    pcPlaceShowDefault();  // 폼 닫고 기본 상태(안내문구)로 복귀
    showToast(isNew ? '내 장소가 추가되었어요' : '변경사항을 저장했어요');
    if (wantAlarm && isNativeApp()) { const ok = await ensurePushForMyPlaceAlarm(); if (!ok) showToast('알림을 받으려면 휴대폰 설정에서 무협맵 알림을 켜주세요'); }
  } catch (e) { if (btn) btn.disabled = false; showToast('저장에 실패했어요'); }
}
function pcPlaceDelete() {
  if (!_mlDraft || !_mlDraft.id) return;
  const id = _mlDraft.id;
  showAlert('이 장소를 삭제할까요?', '저장한 반경·카테고리·알림 설정이 사라져요.', { twoButton: true, cancelText: '취소', confirmText: '삭제하기', header: '장소 삭제', align: 'left',
    onConfirm: async () => { try { await fetch('/api/users?places=1&id=' + id, { method: 'DELETE', credentials: 'same-origin' }); await renderMyPlaces(); loadMyPlaceMarkers(); pcPlaceShowDefault(); } catch (e) {} } });
}

// ----- 설정(등록/수정) 화면 -----
let _mlDraft = null;      // { id?, kind, name, address, lat, lng, radiusKm, categories[], alarmEnabled }
let _mlMap = null;
let _mlConfirmed = false; // 위치 선택(리버스지오코딩) 완료 여부
let _mlEntryStep = 1;     // 진입점(1=신규 지도선택 / 2=편집 정보화면) — 뒤로/닫기 분기용
function openMlSetting(kind, id) {
  if (!isMobileView()) { openPcPlaceSetting(kind, id); return; }  // PC는 3번째 컬럼 설정 패널
  const editing = _myPlaces.find(p => p.id === id) || null;
  _mlDraft = editing
    ? { id: editing.id, kind: editing.kind, name: editing.name, address: editing.address, lat: editing.lat, lng: editing.lng, radiusKm: editing.radiusKm || 3, categories: (editing.categories || []).slice(), alarmEnabled: !!editing.alarmEnabled }
    : { kind: kind, name: kind === 'home' ? '집' : kind === 'work' ? '회사' : '', address: '', lat: null, lng: null, radiusKm: 3, categories: [], alarmEnabled: true };
  _mlConfirmed = !!(editing && editing.lat);
  const kLabel = kind === 'home' ? '집' : kind === 'work' ? '회사' : '장소';
  document.getElementById('mlSetTitle').textContent = kLabel + ' 설정';
  document.getElementById('mlSetStickyTitle').textContent = kLabel + ' 설정';
  document.getElementById('mlSetSelectBtn').textContent = kind === 'place' ? '이 위치로 선택' : `이 위치를 ${kLabel}으로 선택`;
  const icon = ML_KIND_ICON[kind] || ML_KIND_ICON.place;
  document.getElementById('mlSetAddrIco').innerHTML = icon;
  document.getElementById('mlSetAddrIco2').innerHTML = icon;
  document.getElementById('mlSetPinIco').innerHTML = icon;
  document.getElementById('mlSetAddrText').textContent = _mlDraft.address || '지도를 움직여 위치를 맞춰주세요';
  document.getElementById('mlSetAddrText2').textContent = _mlDraft.address || '선택한 위치';
  // 장소명 입력: 여행지(place)만 노출
  const nameField = document.getElementById('mlSetNameField');
  nameField.hidden = (kind !== 'place');
  document.getElementById('mlSetName').value = (kind === 'place') ? (_mlDraft.name || '') : '';
  mlClearNameError();
  document.getElementById('mlSetRadius').value = _mlDraft.radiusKm;
  mlOnRadius(_mlDraft.radiusKm);
  document.getElementById('mlSetAlarm').checked = _mlDraft.alarmEnabled;
  document.getElementById('mlSetDelete').hidden = !editing;
  const saveBtn = document.querySelector('.ml-set-save');
  if (saveBtn) { saveBtn.textContent = editing ? '수정' : '저장'; saveBtn.disabled = false; }
  const s1search = document.getElementById('mlStep1Search'); if (s1search) s1search.value = '';
  mlRenderCats();
  document.getElementById('mlSettingOverlay').hidden = false;
  // 중심 좌표: 편집중이면 저장위치, 아니면 현재 지도 중심(또는 서울)
  let center;
  try { center = (_mlDraft.lat) ? new naver.maps.LatLng(_mlDraft.lat, _mlDraft.lng) : (map ? map.getCenter() : new naver.maps.LatLng(37.5665, 126.978)); }
  catch (e) { center = new naver.maps.LatLng(37.5665, 126.978); }
  mlInitSetMap(center);
  // 편집(위치 있음)이면 바로 정보(step2)가 진입점, 신규면 지도선택(step1)이 진입점
  _mlEntryStep = (editing && editing.lat) ? 2 : 1;
  mlShowStep(_mlEntryStep);
}
// step1 X(닫기): 편집에서 '변경'으로 들어온 경우(진입점 step2)면 step2로 복귀, 신규면 전체 닫기
function mlStep1Close() { if (_mlEntryStep === 2) mlShowStep(2); else closeMlSetting(); }
// step2 뒤로(‹): 편집 진입(step2가 루트)이면 전체 닫기, 신규(step1→step2)면 step1로
function mlStep2Back() { if (_mlEntryStep === 2) closeMlSetting(); else mlShowStep(1); }
// 단계 전환 — 지도 1개(#mlMapWrap)를 해당 step 슬롯으로 이동 + 드래그 가능여부 토글 + 리레이아웃
function mlShowStep(n) {
  const wrap = document.getElementById('mlMapWrap');
  const slot = document.getElementById(n === 1 ? 'mlStep1Mapslot' : 'mlStep2Mapslot');
  if (wrap && slot && wrap.parentElement !== slot) slot.appendChild(wrap);
  document.getElementById('mlStep1').hidden = (n !== 1);
  document.getElementById('mlStep2').hidden = (n !== 2);
  document.body.classList.toggle('mlset-step2-mode', n === 2);
  // step1: 하단 패널 높이를 CSS 변수로 → 현재위치 버튼이 패널 위로 뜨게
  if (n === 1) {
    const panel = document.querySelector('#mlStep1 .mlset-s1-card');
    const s1 = document.getElementById('mlStep1');
    if (panel && s1) s1.style.setProperty('--mlset-panel-h', panel.offsetHeight + 'px');
  }
  // step2: 전체 스크롤 + 스크롤 시 컴팩트 sticky 헤더(제보/신고와 동일)
  if (n === 2) {
    const sc = document.getElementById('mlSetS2Scroll'); if (sc) sc.scrollTop = 0;
    const sticky = document.getElementById('mlSetS2Sticky'); if (sticky) sticky.classList.remove('show');
    bindMobileScrollHeader('mlSetS2Scroll', 'mlSetS2ScrollHeader', 'mlSetS2Sticky');
  }
  if (_mlMap) {
    try { _mlMap.setOptions({ draggable: n === 1, pinchZoom: n === 1, scrollWheel: n === 1, disableKineticPan: n !== 1, disableDoubleClickZoom: n !== 1, disableDoubleTapZoom: n !== 1 }); } catch (e) {}
  }
  setTimeout(() => {
    try {
      naver.maps.Event.trigger(_mlMap, 'resize');
      if (_mlDraft && _mlDraft.lat) _mlMap.setCenter(new naver.maps.LatLng(_mlDraft.lat, _mlDraft.lng));
    } catch (e) {}
    mlPositionNaverLogo(n === 1);
    mlUpdateRadiusCircle(); // step2 반경 원 표시+줌맞춤 / step1 숨김
    setTimeout(() => { mlPositionNaverLogo(n === 1); mlUpdateRadiusCircle(); }, 250); // 네이버 resize 재배치 뒤 한 번 더
  }, 60);
}
function mlBackToStep1() { mlShowStep(1); }
// 네이버 로고(지도 좌하단 고정 컨트롤)를 step1 하단 패널 위로 올림. step2(미리보기)에선 원위치(하단).
function mlPositionNaverLogo(lift) {
  try {
    const img = document.querySelector('#mlSetMap img[src*="naver-logo"]');
    if (!img) return;
    let el = img;
    for (let i = 0; i < 5; i++) {
      el = el.parentElement;
      if (!el || el.id === 'mlSetMap') { el = null; break; }
      if (getComputedStyle(el).position === 'absolute') break;
    }
    if (!el) return;
    // step1: 지도가 패널 라운드선까지라 하단이 곧 패널 위 → 작은 오프셋이면 패널 위로 노출. step2 미리보기: 하단.
    el.style.setProperty('top', 'auto', 'important');
    el.style.setProperty('bottom', (lift ? 26 : 6) + 'px', 'important');
  } catch (e) {}
}
// step1 검색 — 지역/주소는 geocode, 매장/역 등은 지역검색(POI) 폴백 → 피커 지도 재중심
function mlStep1DoSearch() {
  const inp = document.getElementById('mlStep1Search');
  const q = ((inp && inp.value) || '').trim();
  if (!q || !_mlMap || !naver.maps.Service) return;
  // 검색 실행 시 키보드를 내린다 — 안 그러면 키패드가 하단 버튼('이 위치로' 등)을 가려 못 누름
  if (inp) inp.blur();
  try { const KB = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Keyboard; if (KB && KB.hide) KB.hide(); } catch (e) {}
  const recenter = (y, x, z) => { try { _mlMap.setCenter(new naver.maps.LatLng(y, x)); _mlMap.setZoom(z); } catch (e) {} };
  naver.maps.Service.geocode({ query: q }, (status, resp) => {
    const it = resp && resp.v2 && resp.v2.addresses && resp.v2.addresses[0];
    if (status === naver.maps.Service.Status.OK && it) {
      const y = parseFloat(it.y), x = parseFloat(it.x);
      if (y >= 33 && y <= 39 && x >= 124 && x <= 132) { recenter(y, x, 15); return; }
    }
    // 폴백: 네이버 지역검색(POI/역/매장) → 그 주소 geocode
    fetch('/api/search-place?query=' + encodeURIComponent(q)).then(r => (r.ok ? r.json() : [])).then(items => {
      const top = Array.isArray(items) ? items[0] : null;
      const addr = top && (top.roadAddress || top.address);
      if (addr) naver.maps.Service.geocode({ query: addr }, (s2, r2) => {
        const a = r2 && r2.v2 && r2.v2.addresses && r2.v2.addresses[0];
        if (s2 === naver.maps.Service.Status.OK && a) recenter(parseFloat(a.y), parseFloat(a.x), 16);
      });
      else if (typeof showToast === 'function') showToast('검색 결과가 없어요');
    }).catch(() => {});
  });
}
function closeMlSetting() {
  const ov = document.getElementById('mlSettingOverlay');
  const done = () => { ov.hidden = true; ov.classList.remove('mlset-closing'); document.body.classList.remove('mlset-step2-mode'); };
  if (!isMobileView() || ov.hidden) { done(); return; }
  ov.classList.add('mlset-closing');
  setTimeout(done, 250);
}
let _mlIdleBound = false, _mlLiveTimer = null;
function mlInitSetMap(center) {
  const el = document.getElementById('mlSetMap');
  if (!el || typeof naver === 'undefined' || !naver.maps) return;
  if (!_mlMap) {
    _mlMap = new naver.maps.Map(el, { center: center, zoom: 15, mapDataControl: false, scaleControl: false, logoControl: true, logoControlOptions: { position: naver.maps.Position.BOTTOM_LEFT }, mapTypeControl: false, zoomControl: false });
  } else {
    _mlMap.setCenter(center);
  }
  // 지도 이동 멈출 때마다(step1에서만) 중심 주소를 실시간 갱신 — 디바운스로 과호출 방지
  if (!_mlIdleBound) {
    _mlIdleBound = true;
    naver.maps.Event.addListener(_mlMap, 'idle', () => {
      const s1 = document.getElementById('mlStep1');
      if (!s1 || s1.hidden || document.getElementById('mlSettingOverlay').hidden) return;
      mlPositionNaverLogo(true); // 패널 위로 유지(resize/이동 후 재적용)
      clearTimeout(_mlLiveTimer);
      _mlLiveTimer = setTimeout(mlLiveUpdateAddr, 400);
    });
  }
  // 숨김 컨테이너에서 만들어졌을 수 있어 표시 후 리레이아웃
  setTimeout(() => { try { naver.maps.Event.trigger(_mlMap, 'resize'); _mlMap.setCenter(center); } catch (e) {} }, 60);
}
function mlOnRadius(v) {
  v = Math.round(Number(v) * 10) / 10; // 0.1 단위
  _mlDraft.radiusKm = v;
  document.getElementById('mlSetRadiusVal').textContent = v + 'km';
  // 슬라이더 왼쪽 빨강 채움(1~5 → 0~100%)
  const el = document.getElementById('mlSetRadius');
  if (el) { const pct = (v - 1) / 4 * 100; el.style.background = `linear-gradient(90deg, #e82a2d 0%, #e82a2d ${pct}%, #ededee ${pct}%)`; }
  mlUpdateRadiusCircle();
}
// step2 미리보기 지도에 '협찬 볼 반경'을 빨간 원으로 표시 + 그 원이 꽉 차도록 줌 자동조절
let _mlCircle = null, _mlFitTimer = null;
// 지오 반경 원(naver.maps.Circle) + fitBounds로 미리보기에 맞춰 줌. 얇고 연한 빨강.
function mlUpdateRadiusCircle() {
  if (!_mlMap || typeof naver === 'undefined' || !naver.maps || !naver.maps.Circle) return;
  const step2 = document.getElementById('mlStep2');
  const show = step2 && !step2.hidden && _mlDraft && _mlDraft.lat != null;
  if (!show) { if (_mlCircle) _mlCircle.setMap(null); return; }
  const center = new naver.maps.LatLng(_mlDraft.lat, _mlDraft.lng);
  const radiusM = (_mlDraft.radiusKm || 3) * 1000;
  if (!_mlCircle) {
    _mlCircle = new naver.maps.Circle({ map: _mlMap, center: center, radius: radiusM, strokeColor: '#E82A2D', strokeOpacity: 0.5, strokeWeight: 1, fillColor: '#E82A2D', fillOpacity: 0.06 });
  } else {
    _mlCircle.setMap(_mlMap); _mlCircle.setCenter(center); _mlCircle.setRadius(radiusM);
  }
  // 반경이 미리보기에 꽉 차도록 줌 맞춤(드래그 중 과도한 재줌 방지로 디바운스)
  clearTimeout(_mlFitTimer);
  _mlFitTimer = setTimeout(() => { try { _mlMap.fitBounds(_mlCircle.getBounds(), 12); } catch (e) {} }, 110);
}
// 카테고리: '전체'(=필터 없음) + 개별. 전체 선택 시 개별 해제, 개별 선택 시 전체 자동 해제.
function mlRenderCats() {
  const box = document.getElementById('mlSetCats');
  const allOn = !(_mlDraft.categories && _mlDraft.categories.length);
  let h = `<button class="ml-cat-chip${allOn ? ' on' : ''}" onclick="mlToggleCat('전체')">전체</button>`;
  h += ML_CATS.map(c =>
    `<button class="ml-cat-chip${_mlDraft.categories.indexOf(c) >= 0 ? ' on' : ''}" onclick="mlToggleCat('${mlEsc(c)}')">${mlEsc(c)}</button>`
  ).join('');
  box.innerHTML = h;
}
function mlToggleCat(c) {
  if (c === '전체') { _mlDraft.categories = []; mlRenderCats(); return; }
  const i = _mlDraft.categories.indexOf(c);
  if (i >= 0) _mlDraft.categories.splice(i, 1); else _mlDraft.categories.push(c);
  mlRenderCats();
}
function mlUpdateSaveState() {
  const btn = document.querySelector('.ml-set-save');
  if (btn) btn.disabled = !_mlConfirmed;
}
function mlReverseGeocode(cb) {
  if (!_mlMap || !naver.maps.Service) { cb(null); return; }
  const c = _mlMap.getCenter(); // 지도가 패널 라운드까지만 → 중심=핀 위치. 픽셀 변환 불필요
  naver.maps.Service.reverseGeocode({ coords: c, orders: 'legalcode,admcode,roadaddr,addr' }, (status, response) => {
    if (status !== naver.maps.Service.Status.OK) { cb({ lat: c.lat(), lng: c.lng(), address: '' }); return; }
    let dong = '';
    try {
      const reg = response.v2.results[0].region;
      dong = [reg.area1 && reg.area1.name, reg.area2 && reg.area2.name, reg.area3 && reg.area3.name].filter(Boolean).join(' ');
    } catch (e) {}
    if (!dong) { try { dong = response.v2.address.jibunAddress || response.v2.address.roadAddress || ''; } catch (e) {} }
    cb({ lat: c.lat(), lng: c.lng(), address: dong });
  });
}
// step1 지도 이동 시 버튼 위 주소 실시간 갱신(확정 전 미리보기)
function mlLiveUpdateAddr() {
  mlReverseGeocode(r => {
    if (!r) return;
    const el = document.getElementById('mlSetAddrText');
    if (el) el.textContent = r.address || '선택한 위치';
  });
}
function mlConfirmLocation() {
  mlReverseGeocode(r => {
    if (!r) return;
    _mlDraft.lat = r.lat; _mlDraft.lng = r.lng; _mlDraft.address = r.address;
    const addr = r.address || '선택한 위치';
    document.getElementById('mlSetAddrText').textContent = addr;
    document.getElementById('mlSetAddrText2').textContent = addr;
    _mlConfirmed = true;
    mlShowStep(2); // 정보 입력 단계로
  });
}
function mlSettingMyLocation() {
  if (!_mlMap) return;
  const secure = (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1');
  if (!navigator.geolocation || !secure) {
    if (typeof showToast === 'function') showToast(secure ? '이 브라우저에서 위치를 쓸 수 없어요' : '현재 위치는 배포(https)에서 동작해요');
    return;
  }
  navigator.geolocation.getCurrentPosition(pos => {
    try { _mlMap.setCenter(new naver.maps.LatLng(pos.coords.latitude, pos.coords.longitude)); } catch (e) {}
  }, () => {
    if (typeof showToast === 'function') showToast('위치 권한을 허용해주세요');
  }, { enableHighAccuracy: true, timeout: 8000 });
}
// 장소명 인라인 에러(입력행 아래 빨간 메시지 + 빨간 테두리) — 제보/후기 field-error 패턴 재사용
function mlSetNameError(msg) {
  const err = document.getElementById('mlNameError');
  const input = document.getElementById('mlSetName');
  if (err) { err.textContent = msg; err.classList.add('show'); }
  if (input) { input.classList.add('input-error'); input.focus(); }
}
function mlClearNameError() {
  const err = document.getElementById('mlNameError');
  const input = document.getElementById('mlSetName');
  if (err) { err.textContent = ''; err.classList.remove('show'); }
  if (input) input.classList.remove('input-error');
}
async function mlSave() {
  if (!_mlConfirmed || !_mlDraft.lat) { if (typeof showToast === 'function') showToast('지도에서 위치를 먼저 선택해주세요'); return; }
  // 여행지(place)는 장소명 필수(최대 8자) — 입력행 아래 빨간 노티(제보/후기와 동일 field-error 패턴)
  if (_mlDraft.kind === 'place') {
    const nm = (document.getElementById('mlSetName').value || '').trim();
    if (!nm) { mlSetNameError('장소명을 입력해주세요.'); return; }
    if (nm.length > 8) { mlSetNameError('장소명은 8자 이내로 입력해주세요.'); return; }
    _mlDraft.name = nm;
  }
  _mlDraft.alarmEnabled = document.getElementById('mlSetAlarm').checked;
  const isNew = !_mlDraft.id; // id 없으면 신규 추가, 있으면 수정
  const wantAlarm = _mlDraft.alarmEnabled; // 저장 후 권한/토큰 확보 판단용(닫기 후 _mlDraft 참조 방지)
  const btn = document.querySelector('.ml-set-save');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/users?places=save', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(_mlDraft),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      if (typeof showToast === 'function') showToast(e.error === 'limit_reached' ? '내 장소는 최대 10개까지예요' : '저장에 실패했어요');
      if (btn) btn.disabled = false;
      return;
    }
    closeMlSetting();
    await renderMyPlaces();
    loadMyPlaceMarkers();
    if (typeof showToast === 'function') showToast(isNew ? '내 장소가 추가되었어요' : '변경사항을 저장했어요');
    // 알림 켠 채 저장 → 앱이면 권한+토큰 확보(없으면 안내)
    if (wantAlarm && isNativeApp()) { const ok = await ensurePushForMyPlaceAlarm(); if (!ok && typeof showToast === 'function') showToast('알림을 받으려면 휴대폰 설정에서 무협맵 알림을 켜주세요'); }
  } catch (e) { if (btn) btn.disabled = false; if (typeof showToast === 'function') showToast('저장에 실패했어요'); }
}
function mlDelete() {
  if (!_mlDraft || !_mlDraft.id) return;
  const id = _mlDraft.id;
  // 회원탈퇴와 동일 UI(범용 확인 팝업)로 삭제 확인
  showAlert('이 장소를 삭제할까요?', '저장한 반경·카테고리·알림 설정이 사라져요.', {
    twoButton: true, cancelText: '취소', confirmText: '삭제하기', header: '장소 삭제', align: 'left',
    onConfirm: async () => {
      try {
        await fetch('/api/users?places=1&id=' + id, { method: 'DELETE', credentials: 'same-origin' });
        closeMlSetting();
        await renderMyPlaces();
        loadMyPlaceMarkers();
      } catch (e) {}
    },
  });
}
async function mlToggleBell(id) {
  if (!isMyPlaceAlarmActive()) { if (typeof showToast === 'function') showToast("MY > 알림설정에서 '내 장소 신규 협찬' 알림을 먼저 켜주세요."); return; }
  const p = _myPlaces.find(x => x.id === id);
  if (!p) return;
  p.alarmEnabled = !p.alarmEnabled;
  renderMlItems();
  try {
    await fetch('/api/users?places=save', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: p.id, kind: p.kind, name: p.name, address: p.address, lat: p.lat, lng: p.lng, radiusKm: p.radiusKm, categories: p.categories, alarmEnabled: p.alarmEnabled }),
    });
  } catch (e) {}
}
window.openMlSetting = openMlSetting;
window.closeMlSetting = closeMlSetting;
window.mlConfirmLocation = mlConfirmLocation;
window.mlBackToStep1 = mlBackToStep1;
window.mlStep1Close = mlStep1Close;
window.mlStep2Back = mlStep2Back;
window.mlClearNameError = mlClearNameError;
window.mlStep1DoSearch = mlStep1DoSearch;
// 해상도/방향 변화 시 step1 핀·패널·로고 재정렬(반응형)
let _mlResizeTimer = null;
window.addEventListener('resize', () => {
  const s1 = document.getElementById('mlStep1');
  if (!s1 || s1.hidden) return;
  clearTimeout(_mlResizeTimer);
  _mlResizeTimer = setTimeout(() => {
    const panel = s1.querySelector('.mlset-s1-card');
    if (panel) s1.style.setProperty('--mlset-panel-h', panel.offsetHeight + 'px');
    try { naver.maps.Event.trigger(_mlMap, 'resize'); } catch (e) {}
    mlPositionNaverLogo(true);
  }, 200);
});
window.mlSettingMyLocation = mlSettingMyLocation;
window.mlOnRadius = mlOnRadius;
window.mlToggleCat = mlToggleCat;
window.mlSave = mlSave;
window.mlDelete = mlDelete;
window.mlToggleBell = mlToggleBell;

// ===== 간편로그인 =====
let currentUser = null;
let _authChecked = false; // /api/auth/me 응답 수신 여부 — 확인 전엔 로그인 CTA를 그리지 않아 깜빡임 방지
let _myStatsLoaded = false; // 기여통계(제보/후기/도움돼요/접속일)는 MY·회원정보 열 때만 me?stats=1로 로드(비용↓). 세션 갱신 시 리셋.
// MY/회원정보 열 때 기여통계만 지연 로드 — 매 페이지 로드 me가 COUNT 4개를 안 돌리게 분리(Vercel/Turso 비용 절감).
async function loadMyStats(force) {
  if (!currentUser) return;
  if (_myStatsLoaded && !force) return;
  try {
    const data = await fetch('/api/auth/me?stats=1&platform=' + detectPlatform()).then(r => r.ok ? r.json() : null);
    if (data && data.user) {
      currentUser.reportCount = data.user.reportCount || 0;
      currentUser.reviewCount = data.user.reviewCount || 0;
      currentUser.helpfulCount = data.user.helpfulCount || 0;
      currentUser.visitCount = data.user.visitCount || 0;
      _myStatsLoaded = true;
      try { renderMyPage(); } catch (e) {}
      try { if (document.getElementById('profileOverlay') && document.getElementById('profileOverlay').classList.contains('open')) populateProfileFields(); } catch (e) {}
    }
  } catch (e) {}
}

async function refreshAuthUI() {
  try {
    const res = await fetch('/api/auth/me?platform=' + detectPlatform() + '&deviceId=' + encodeURIComponent(getPushDeviceId()));  // deviceId → 로그인 접속 시 그 기기의 고아 FCM 토큰을 내 계정에 귀속(하루요약 도달)
    const data = await res.json();
    currentUser = data.user || null;
  } catch (e) {
    currentUser = null;
  }
  _authChecked = true;
  biSaveAuthCache();  // 다음 방문 때 진입카드 즉시 렌더용 힌트 저장(로그인/SNS 플랫폼)
  _myStatsLoaded = false;  // 세션 갱신 → 기여통계 재로드 대상(다음 MY/회원정보 열 때 me?stats=1).
  // 즐겨찾기 상태 로드(로그인 유저) → 열려있는 상세 ★ 반영. PC 즐겨찾기 모드 중이면 목록도 갱신.
  await loadFavorites();
  _favorites.forEach(pid => updateFavStars(pid));
  if (_favMode) { renderMarkers(); renderSidebar(); }
  // 홈 '모집 중인 체험' 리스트의 운영자 전용 광고 구좌(isOperator)는 currentUser 확정 뒤에야 판정됨.
  //  부팅 땐 renderAll()이 refreshAuthUI()보다 먼저 돌아(auth 미확정) 구좌가 빠진 채 굳어 탭 전환 전까지 안 보이던 문제
  //  → 운영자 상태가 처음 확정되거나 바뀔 때만 홈 리스트 1회 재렌더(비운영자/무변화 땐 스킵 = 불필요한 스크롤 리셋 방지).
  const _opChanged = isOperator() !== _adSlotOperatorRendered;
  if (!_favMode && typeof renderSidebar === 'function' && _opChanged) {
    _adSlotOperatorRendered = isOperator();
    renderSidebar();
  }
  // 첫 설치(운영자 캐시 없음)로 상세가 비운영자 레이아웃으로 열렸다가 auth가 운영자로 확정되면, 열린 상세를 다시 렌더(추천 슬롯 노출).
  if (_opChanged && isOperator() && _detailPlaceId != null) {
    const _dp = places.find(p => p.id === _detailPlaceId);
    if (_dp) {
      if (document.getElementById('mobileSheet') && document.getElementById('mobileSheet').classList.contains('show')) {
        document.getElementById('mobileSheetContent').innerHTML = createMobileDetailContent(_dp); initDetailTabs(_dp); loadRecommend(_dp);
      } else if (document.getElementById('pcCard') && document.getElementById('pcCard').classList.contains('visible')) {
        document.getElementById('pcCardContent').innerHTML = createInfoContent(_dp); initDetailTabs(_dp); loadRecommend(_dp);
      }
    }
  }
  const loggedIn = !!currentUser;
  // 로그인 상태에 따라 갱신되는 탭들 먼저 처리 — 아래 PC/사이드메뉴/마커 로직 중 하나가 실패해도 항상 반영되도록 앞에 둠
  renderMyPage();       // MY 탭
  renderMyPlaces();     // 내 장소 탭(로그아웃 시 로그인 CTA로 전환)
  // 커뮤니티 탭이 열려 있으면 로그인 상태 반영해 재렌더 — 첫 진입 시 auth 확정 전 렌더되어
  // '로그인하고 SNS 등록' 프롬프트가 로그인 상태인데도 남던 문제(기본 세그먼트 seoichu 포함).
  const _cmv = document.getElementById('tabView-community');
  // 커뮤니티 열림 판정: 모바일=`!hidden`, PC=`pc-community-mode` 클래스(PC는 hidden 속성이 아니라 CSS로 표시 →
  //  예전엔 PC에서 이 조건이 늘 false라 auth 확정 후 커뮤니티 재렌더가 안 돼 '블로그 글 불러오기' 카드가 미노출로 남던 버그).
  const _cmOpen = _cmv && (!_cmv.hidden || document.body.classList.contains('pc-community-mode'));
  // auth 미확정 상태로 렌더된 경우에만 1회 재렌더(확정 후 열었으면 이미 정확 → 재렌더 안 함 = 수다방 최초 2번 로딩 방지)
  if (_cmOpen && _cmRenderedAuthPending) {
    _cmRenderedAuthPending = false;
    // 후기 피드 리스트는 쿠키 기반이라 첫 fetch에 이미 정확 → auth 확정됐다고 통째로 재fetch하면
    // 리스트가 '떴다가 몇 초 뒤 다시 로딩'됨. 후기 세그는 리스트 유지하고 진입카드/링크만 갱신.
    if (_cmSeg === 'feed') cmRefreshAuthChrome();
    else if (_cmSeg === 'seoichu') cmRefreshSeoichuChrome();  // 수다방: 리스트 유지, compose만 갱신(로딩 2번 방지)
    else renderCommunity(true);   // 내 후기(myreviews, 로그인 의존)만 통째 재렌더
  }
  // PC 하단 MY 영역 (로그인 전: 간편로그인 안내 / 로그인 후: 아바타+닉네임+로그아웃)
  const pcMyGuest = document.getElementById('pcNavMyGuest');
  const pcMyUser = document.getElementById('pcNavMyUser');
  const pcMyName = document.getElementById('pcNavMyName');
  if (pcMyGuest) pcMyGuest.style.display = loggedIn ? 'none' : 'flex';
  if (pcMyUser) pcMyUser.style.display = loggedIn ? 'flex' : 'none';
  if (pcMyName && loggedIn) {
    const nick = currentUser.nickname || '';
    const shown = nick.length >= 4 ? nick.slice(0, 3) + '...' : nick;
    pcMyName.textContent = `${shown}님`;
  }
  // 모바일 사이드 메뉴
  const sideLoginCard = document.getElementById('sideMenuLoginCard');
  const sideUser = document.getElementById('sideMenuUser');
  if (sideLoginCard) sideLoginCard.style.display = loggedIn ? 'none' : '';
  if (sideUser) sideUser.style.display = loggedIn ? 'flex' : 'none';
  if (loggedIn) {
    const sideName = document.getElementById('sideMenuUserName');
    if (sideName) sideName.textContent = currentUser.nickname || '';
    const sideProviderIcon = document.getElementById('sideMenuProviderIcon');
    if (sideProviderIcon) {
      sideProviderIcon.src = providerIconSrc(currentUser.provider);
    }
  }
  // PC MY 패널이 열려 있으면 로그인 상태 변화 반영(메뉴 패널 재렌더 + 회원정보관리 열려 있으면 재채움)
  if (document.body.classList.contains('pc-myinfo-mode')) {
    renderMyPage();
    if (loggedIn) loadMyStats();  // PC MY 상주패널 — 기여통계 지연 로드
    if (document.getElementById('profileOverlay')?.classList.contains('open')) {
      showProfileMode(loggedIn ? 'in' : 'out');
      if (loggedIn) populateProfileFields();
    }
  }
  // 홈 지도에 내 장소(집/회사/여행지) 마커 갱신 (로그인/로그아웃 반영)
  loadMyPlaceMarkers();
  maybePromptNickname();
}

// 네이버 별명 미설정자는 네이버가 아이디를 마스킹("stra****")해서 내려줌 → 닉네임 설정 유도.
function isMaskedNick(n) { return /\*\*\*\*/.test(String(n || '')); }
function maybePromptNickname() {
  if (!currentUser || !isMaskedNick(currentUser.nickname)) return;
  const key = 'nickPrompted_' + currentUser.id;
  try { if (localStorage.getItem(key) === '1') return; localStorage.setItem(key, '1'); } catch (e) {}
  showAlert('닉네임을 설정해주세요', '지금 닉네임이 임시로 되어 있어요. 설정하면 후기·커뮤니티에 보여요.',
    { twoButton: true, confirmText: '설정하기', cancelText: '나중에', onConfirm: openProfileSheet });
}

// 로그인 provider별 아이콘 (카카오/네이버/애플) — 닉네임 앞 표시용
function providerIconSrc(provider) {
  if (provider === 'kakao') return 'image/ic_login_kakao_16.svg';
  if (provider === 'apple') return 'image/ic_login_apple_16.svg';
  return 'image/ic_login_naver_16.svg';
}

function openLoginSheet() {
  // Apple 로그인: 네이티브 앱(플러그인)에선 플러그인, 웹(PC/모바일웹)에선 서버 OAuth로 노출.
  //  네이티브인데 플러그인이 없는 구버전 앱에서만 숨김(그 앱은 애플 로그인 수단이 없음).
  const appleBtn = document.getElementById('loginAppleBtn');
  if (appleBtn) {
    const hasPlugin = !!(window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SignInWithApple);
    const canApple = hasPlugin || !isNativeApp();
    appleBtn.style.display = canApple ? 'flex' : 'none';
  }
  document.getElementById('loginOverlay').classList.add('open');
}

// Apple 로그인: 앱=플러그인(identityToken), 웹=서버 OAuth 리다이렉트
async function appleSignIn() {
  const plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SignInWithApple;
  if (!plugin) {
    // 웹: 서버 Apple OAuth로 이동(login.js가 authorize로 302). 로그인 후 원래 위치로 복귀.
    const redirectTo = encodeURIComponent(location.pathname + location.search);
    location.href = '/api/auth/login?provider=apple&redirectTo=' + redirectTo + '&src=' + encodeURIComponent(getSignupSrc());
    return;
  }
  try {
    const result = await plugin.authorize({
      clientId: 'com.muhyeop.app',
      redirectURI: 'https://muhyeop.com/api/auth/callback',
      scopes: 'email name'
    });
    const r = (result && result.response) || result || {};
    const identityToken = r.identityToken;
    if (!identityToken) { showAlert('Apple 로그인 실패', '다시 시도해주세요.'); return; }
    showCenterLoading();   // 인증 후 서버 처리·반영까지 '멈춘 느낌' 방지
    const nickname = [r.givenName, r.familyName].filter(Boolean).join('');
    const resp = await fetch('/api/auth/callback', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'apple', identityToken, nickname })
    }).then(x => x.json());
    if (resp && resp.ok) {
      const url = new URL(window.location.href);
      if (resp.isNewUser) url.searchParams.set('signup', '1');
      window.location.href = url.toString();  // OAuth 리다이렉트처럼 새로고침해 로그인 반영
    } else {
      hideCenterLoading();
      showAlert('Apple 로그인 실패', '다시 시도해주세요.');
    }
  } catch (e) {
    hideCenterLoading();
    // 사용자가 취소한 경우 등은 조용히 무시
  }
}
function closeLoginSheet() {
  closeSheetSlide('loginOverlay');
}

// 이메일 형식 검증 (빈 값은 선택이라 호출 전에 분기)
function isValidEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); }

function openSignupInfoSheet() {
  // 한 번 노출하면 자동으로 다시 띄우지 않음 (건너뛰면 '내 정보'에서 직접 등록)
  try { localStorage.setItem('snsRegisterPrompted', '1'); } catch (e) {}
  // 네이버는 OAuth 이메일을 미리 채워서 보여주고, 카카오는 빈 칸(직접 입력)
  document.getElementById('signupEmail').value = currentUser?.email || '';
  document.getElementById('signupUrlPlatform').value = '';
  syncSelectTrigger('signupUrlPlatform');
  updateUrlPlatform('', 'signup');
  document.getElementById('signupUrlId').value = '';
  document.getElementById('signupInfoOverlay').classList.add('open');
}
function closeSignupInfoSheet() {
  document.getElementById('signupInfoOverlay').classList.remove('open');
}
function skipSignupInfo() {
  closeSignupInfoSheet();
  openSignupDone();
}
async function confirmSignupInfo() {
  const urlPlatform = document.getElementById('signupUrlPlatform').value;
  const urlId = document.getElementById('signupUrlId').value.trim();
  const email = document.getElementById('signupEmail').value.trim();
  if (email && !isValidEmail(email)) { showAlert('이메일을 확인해주세요', '올바른 이메일 형식을 입력해주세요.'); return; }
  if ((urlPlatform && urlId) || email) {
    try {
      await fetch('/api/auth/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urlPlatform, urlId, email })
      });
      await refreshAuthUI();
    } catch (e) {}
  }
  closeSignupInfoSheet();
  openSignupDone();
}
function openSignupDone() {
  document.getElementById('signupDoneOverlay').classList.add('open');
}
function closeSignupDone() {
  document.getElementById('signupDoneOverlay').classList.remove('open');
  // 온보딩 종료(가입 완료) → 재방문 엔진 유도: '내 장소 알림' 1회(앱). done 오버레이 페이드아웃 뒤 노출.
  setTimeout(function () { try { maybePromptMyPlaceAlarm(); } catch (e) {} }, 350);
}

/* ── 유입경로 질문(어떻게 알게 되셨어요?) — 신규 가입 온보딩 1회, SNS 등록 시트보다 먼저 ── */
let _heardSelected = '';   // 선택된 코드
let _heardThenSns = false; // 질문 끝나고 SNS 등록 시트로 이어갈지

// OS 분기 셀(8번): iOS=App Store / 안드=Play 스토어 / 웹=없음(스토어 유입 없음 → 칸 제거, 오른쪽 칸 비움)
function heardStoreCell() {
  const plat = detectPlatform();
  if (plat === 'ios') return { code: 'store', label: 'App Store', icon: 'image/heard_appstore_32.png', store: true };
  if (plat === 'android') return { code: 'store', label: 'Play 스토어', icon: 'image/heard_playstore_32.svg' };  // 타일형 Play 앱아이콘(App Store 파란 타일과 동일 무게감)
  // 웹(pcweb/mweb): 스토어에서 온 게 아니므로 이 칸 자체를 뺀다(Figma 2278-75143). 3열 그리드라 마지막 줄 오른쪽 칸이 빈 채로 남음(지인소개·기타만).
  return null;
}
function heardItems() {
  // Figma 2267-75053(업데이트): 라벨은 전부 한 줄(괄호 서브카피 삭제) → justify-center로 아이콘 자동 정렬
  return [
    { code: 'naver', label: '네이버', icon: 'image/heard_naver_32.png' },
    { code: 'threads', label: '스레드', icon: 'image/heard_threads_32.png' },
    { code: 'kakao', label: '카카오', icon: 'image/heard_kakao_32.png' },
    { code: 'instagram', label: '인스타그램', icon: 'image/heard_instagram_32.png' },
    { code: 'google', label: '구글 검색', icon: 'image/heard_google_32.png', bordered: true },
    { code: 'daangn', label: '당근', icon: 'image/heard_daangn_32.png', bordered: true },
    { code: 'muse', label: 'Muse', icon: 'image/heard_muse_32.png' },
    { code: 'pickle', label: '피클', icon: 'image/heard_pickle_32.png' },
    { code: 'chatgpt', label: 'GPT', icon: 'image/heard_gpt_32.png' },
    { code: 'referral', label: '지인소개', icon: 'image/heard_referral_32.svg' },
    heardStoreCell(),
    { code: 'etc', label: '기타', icon: 'image/heard_etc_32.svg' }
  ].filter(Boolean);   // 웹은 스토어 셀이 null → 8칸(마지막 줄 2칸·오른쪽 빈 칸)
}
function renderHeardGrid() {
  const grid = document.getElementById('heardGrid');
  if (!grid) return;
  grid.innerHTML = heardItems().map(function (it) {
    const cls = 'heard-cell-ic' + (it.bordered ? ' bordered' : '') + (it.store ? ' store' : '');
    const inner = it.iconSvg ? it.iconSvg : `<img class="heard-cell-ic-inner" src="${it.icon}" alt="">`;
    const ic = `<span class="${cls}">${inner}</span>`;
    const lbl = `<div class="heard-cell-label"><div class="l">${it.label}</div></div>`;
    return `<div class="heard-cell" data-code="${it.code}" onclick="selectHeard('${it.code}')">${ic}${lbl}</div>`;
  }).join('');
}
function selectHeard(code) {
  _heardSelected = code;
  document.querySelectorAll('#heardGrid .heard-cell').forEach(function (c) {
    c.classList.toggle('selected', c.dataset.code === code);
  });
  const etc = document.getElementById('heardEtcWrap');
  if (etc) etc.style.display = code === 'etc' ? 'flex' : 'none';
  const btn = document.getElementById('heardNextBtn');
  if (btn) btn.disabled = false;
}
function openHeardFrom(thenSns) {
  _heardThenSns = !!thenSns;
  _heardSelected = '';
  renderHeardGrid();
  const etc = document.getElementById('heardEtcWrap'); if (etc) etc.style.display = 'none';
  const inp = document.getElementById('heardEtcInput'); if (inp) inp.value = '';
  const btn = document.getElementById('heardNextBtn'); if (btn) btn.disabled = true;
  document.getElementById('heardFromOverlay').classList.add('open');
  // 노출 로깅(퍼널): 화면 떴음을 서버에 1비트 기록 → '떴지만 미응답(이탈)' vs '아예 안 뜸' 구분(어드민). 로그인 유저만, fire-and-forget.
  if (currentUser) { try { fetch('/api/auth/profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ heardShown: true }) }); } catch (e) {} }
}
function closeHeardFrom() {
  document.getElementById('heardFromOverlay').classList.remove('open');
}
async function submitHeardFrom() {
  if (!_heardSelected) return;
  try { localStorage.setItem('mh_heard_asked', '1'); localStorage.removeItem('mh_heard_pending'); } catch (e) {}
  const text = _heardSelected === 'etc' ? (document.getElementById('heardEtcInput').value || '').trim() : '';
  try {
    await fetch('/api/auth/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ heardFrom: _heardSelected, heardFromText: text })
    });
    if (currentUser) currentUser.heardFrom = _heardSelected;
  } catch (e) {}
  closeHeardFrom();
  // 끝나면 SNS 등록 시트로(필요할 때만), 아니면 종료
  if (_heardThenSns) openSignupInfoSheet();
  _heardThenSns = false;
}
// 노출 게이트: 신규 로그인 + 아직 미응답이면 항상 노출(2026-11-29 원우씨 결정 '모두에게 띄우기').
//  예전엔 유입채널 미상(앱/빈값)만 물었으나, referrer는 오인식될 수 있어(스레드→네이버검색 등) 자기응답으로
//  교정+최대수집하려 채널 제한(src==='app'||'') 제거. referrer 분류(signup_source)는 참고값으로만 유지.
//  (신규가입 1회성은 boot의 mh_heard_pending=?signup=1 가드가 담당 → 기존 유저엔 영향 없음)
function _shouldAskHeard() {
  if (!currentUser) return false;
  if (currentUser.heardFrom) return false;
  try { if (localStorage.getItem('mh_heard_asked')) return false; } catch (e) {}
  return true;
}

// 로그아웃 버튼 → 회원탈퇴처럼 확인 바텀시트 먼저 노출
function logout() {
  document.getElementById('logoutConfirmOverlay').classList.add('open');
}
function closeLogoutConfirm() {
  document.getElementById('logoutConfirmOverlay').classList.remove('open');
}
async function confirmLogout() {
  closeLogoutConfirm();
  await doLogout();
}
async function doLogout() {
  try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (e) {}
  currentUser = null;
  // 로그아웃 후 홈으로 이동 + 전체 새로고침(비로그인 상태로 깨끗하게 초기화). replace로 뒤로가기 시 로그인 상태 복귀 방지.
  window.location.replace('/');
}

function formatJoinDate(raw) {
  if (!raw) return '-';
  const d = new Date(String(raw).replace(' ', 'T') + (String(raw).includes('T') || String(raw).length <= 10 ? '' : 'Z'));
  if (isNaN(d.getTime())) return '-';
  return `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`;
}

// 로그인 사용자의 내 정보 필드 채우기 (로그인 전/후 공용)
function populateProfileFields() {
  if (!currentUser) return;
  const icon = document.getElementById('myinfoProviderIcon');
  if (icon) icon.src = providerIconSrc(currentUser.provider);
  const nick = document.getElementById('myinfoNick');
  if (nick) nick.textContent = currentUser.nickname || '';
  const joined = document.getElementById('myinfoJoined');
  if (joined) joined.textContent = formatJoinDate(currentUser.createdAt);
  const setStat = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = Number(v || 0).toLocaleString(); };
  setStat('myinfoVisitCount', currentUser.visitCount);
  setStat('myinfoReportCount', currentUser.reportCount);
  setStat('myinfoReviewCount', currentUser.reviewCount);
  setStat('myinfoHelpfulCount', currentUser.helpfulCount);
  const emailEl = document.getElementById('profileEmail');
  if (emailEl) emailEl.value = currentUser.email || '';
  const sel = document.getElementById('profileUrlPlatform');
  sel.value = currentUser.urlPlatform || '';
  syncSelectTrigger('profileUrlPlatform');
  updateUrlPlatform(currentUser.urlPlatform || '', 'profile', true);
  document.getElementById('profileUrlId').value = currentUser.urlId || '';
  // 프로필 사진 미리보기 초기화(변경 전 상태)
  _pendingProfileImage = undefined;
  const pimg = document.getElementById('profilePhotoImg');
  if (pimg) pimg.src = currentUser.profileImage || 'image/img_profile_login.png?v=2';
  const pnick = document.getElementById('profileNickname');
  if (pnick) pnick.textContent = currentUser.nickname || '';
  const pnickInput = document.getElementById('profileNicknameInput');
  if (pnickInput) pnickInput.value = isMaskedNick(currentUser.nickname) ? '' : (currentUser.nickname || '');
  const pinput = document.getElementById('profilePhotoInput');
  if (pinput) pinput.value = '';
}
// 프로필 사진 변경 상태: undefined=변경없음 / ''=기본으로 / dataURI=새 이미지
let _pendingProfileImage = undefined;
// 정사각 center-crop(cover) — 찌부 없이 중앙을 정사각으로 잘라 256px JPEG 데이터URI로. src=objectURL/dataURL 모두 처리.
function cropSrcToSquareDataURL(src, size) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const s = Math.min(img.naturalWidth, img.naturalHeight);
      const sx = (img.naturalWidth - s) / 2, sy = (img.naturalHeight - s) / 2;
      const c = document.createElement('canvas'); c.width = size; c.height = size;
      c.getContext('2d').drawImage(img, sx, sy, s, s, 0, 0, size, size);
      try { resolve(c.toDataURL('image/jpeg', 0.82)); } catch (e) { reject(e); }
    };
    img.onerror = () => reject(new Error('이미지를 불러오지 못했어요.'));
    img.src = src;
  });
}
function cropImageToSquareDataURL(file, size) {
  const url = URL.createObjectURL(file);
  return cropSrcToSquareDataURL(url, size).finally(() => URL.revokeObjectURL(url));
}
function applyPickedProfileImage(dataUrl) {
  _pendingProfileImage = dataUrl;
  const pimg = document.getElementById('profilePhotoImg'); if (pimg) pimg.src = dataUrl;
}
// 사진 선택 공통: 네이티브(Capacitor Camera) 있으면 '사진 라이브러리'만(3옵션 시트 없이), 없으면 파일선택(accept=image/*) 폴백.
// 선택·크롭된 256px dataURL(JPEG) 또는 null(취소/실패) 반환. ⚠️ 라이브러리-only는 @capacitor/camera 설치된 네이티브 빌드에서만.
function choosePhotoDataURL() {
  return new Promise(async (resolve) => {
    const Cam = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Camera;
    const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
    if (Cam && isNative) {
      try {
        const photo = await Cam.getPhoto({ source: 'PHOTOS', resultType: 'dataUrl', quality: 90 });
        const raw = photo && (photo.dataUrl || (photo.base64String ? 'data:image/jpeg;base64,' + photo.base64String : ''));
        if (!raw) return resolve(null);
        return resolve(await cropSrcToSquareDataURL(raw, 256));
      } catch (err) {
        if (/cancel/i.test(String((err && err.message) || ''))) return resolve(null); // 사용자가 취소
        // 그 외 오류 → 파일선택 폴백
      }
    }
    const inp = document.getElementById('profilePhotoInput');
    if (!inp) return resolve(null);
    const onChange = async () => {
      inp.removeEventListener('change', onChange);
      const file = inp.files && inp.files[0];
      inp.value = '';
      if (!file) return resolve(null);
      if (!/^image\//.test(file.type)) { showToast('이미지 파일만 등록할 수 있어요.'); return resolve(null); }
      try { resolve(await cropImageToSquareDataURL(file, 256)); }
      catch (e) { showToast('이미지를 처리하지 못했어요.'); resolve(null); }
    };
    inp.addEventListener('change', onChange);
    inp.click();
  });
}
// 회원정보관리 폼: 선택 → 미리보기만(실제 저장은 '저장' 버튼)
async function pickProfilePhoto() {
  const dataUrl = await choosePhotoDataURL();
  if (dataUrl != null) applyPickedProfileImage(dataUrl);
}
// MY 페이지: 선택 → 즉시 저장(회원정보관리로 이동하지 않음). profileImage만 전송(서버가 부분 업데이트).
async function pickMyPagePhoto() {
  if (!currentUser) { if (typeof openLoginSheet === 'function') openLoginSheet(); return; }
  const dataUrl = await choosePhotoDataURL();
  if (dataUrl == null) return;
  try {
    const res = await fetch('/api/auth/profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profileImage: dataUrl }) });
    if (!res.ok) { const j = await res.json().catch(() => ({})); showToast(j.error || '사진 저장에 실패했어요.'); return; }
    currentUser.profileImage = dataUrl;
    renderMyPage();
    showToast('프로필 사진을 변경했어요.');
  } catch (e) { showToast('사진 저장에 실패했어요.'); }
}
// 로그인 전/후 뷰 토글
function showProfileMode(mode) {
  const inEl = document.getElementById('profileLoggedIn');
  const outEl = document.getElementById('profileLoggedOut');
  if (inEl) inEl.style.display = mode === 'in' ? '' : 'none';
  if (outEl) outEl.style.display = mode === 'out' ? '' : 'none';
}

// 모바일 내 정보 바텀시트 (비로그인 시 로그인 시트로 우회)
// PC에서는 좌측 "내 정보" 탭 패널로 라우팅
function openProfileSheet() {
  if (!isMobileView()) {
    // PC: MY 탭의 오른쪽 상세 영역에 회원정보관리를 연다(패널은 상주)
    if (!document.body.classList.contains('pc-myinfo-mode')) switchPcTab('myinfo');
    pcMyCloseSubs('profileOverlay');
    const loggedIn = !!currentUser;
    showProfileMode(loggedIn ? 'in' : 'out');
    if (loggedIn) populateProfileFields();
    const pBody = document.getElementById('profileBody'); if (pBody) pBody.scrollTop = 0;
    document.getElementById('profileOverlay').classList.add('open');
    if (loggedIn) loadMyStats();  // 기여통계 지연 로드 → 완료 시 populateProfileFields 재채움
    return;
  }
  if (!currentUser) { openLoginSheet(); return; }
  showProfileMode('in');
  populateProfileFields();
  loadMyStats();  // 기여통계 지연 로드(me?stats=1) → 완료 시 재채움
  syncMobileModalHeader('#profileOverlay');
  bindMobileScrollHeader('profileBody', 'profileScrollHeader', 'profileStickyHeader');
  document.getElementById('profileStickyHeader').classList.remove('show');
  const pBody = document.getElementById('profileBody');
  if (pBody) pBody.scrollTop = 0;
  document.getElementById('profileOverlay').classList.add('open');
}

// PC MY 서브화면 오버레이들(오른쪽 상세 영역에 교체 노출)
var PC_MY_SUBS = ['profileOverlay', 'reportOverlay', 'alarmOverlay', 'aboutOverlay', 'noticeOverlay', 'noticeDetailOverlay', 'policyOverlay'];
// 지정한 것만 남기고 나머지 MY 서브화면을 닫음(한 번에 하나만 오른쪽에 노출) — PC MY 전용
function pcMyCloseSubs(keepId) {
  PC_MY_SUBS.forEach(function (id) {
    if (id !== keepId) { const el = document.getElementById(id); if (el) el.classList.remove('open'); }
  });
}
// 현재 PC MY(myinfo) 모드인가 — 메뉴 핸들러가 오른쪽 상세로 라우팅할지 판단
function isPcMyInfo() { return !isMobileView() && document.body.classList.contains('pc-myinfo-mode'); }
// PC MY 진입: MY 메뉴 패널 렌더 + 서브화면 모두 닫아 빈 상태(로고)로 시작
function openPcMyInfo() {
  renderMyPage();
  pcMyCloseSubs(null);
  const sc = document.getElementById('myScroll'); if (sc) sc.scrollTop = 0;
}
// (레거시) PC 좌측 내 정보 패널 — 현재 미사용, 회원정보관리는 openProfileSheet가 오른쪽 상세로 연다
function openMyInfoPanel() {
  const loggedIn = !!currentUser;
  showProfileMode(loggedIn ? 'in' : 'out');
  if (loggedIn) populateProfileFields();
  const pBody = document.getElementById('profileBody');
  if (pBody) pBody.scrollTop = 0;
  document.getElementById('profileOverlay').classList.add('open');
}
// 닫기(back): 모바일 full-screen 시트를 우측으로 슬라이드 아웃 후 숨김. PC/비오픈은 즉시.
function closeSheetSlide(overlayId, after) {
  const ov = document.getElementById(overlayId);
  if (!ov) { if (after) after(); return; }
  if (!isMobileView() || !ov.classList.contains('open')) {
    ov.classList.remove('open'); if (after) after(); return;
  }
  ov.classList.add('sheet-closing');
  setTimeout(() => { ov.classList.remove('sheet-closing'); ov.classList.remove('open'); if (after) after(); }, 250);
}
function closeProfileSheet() {
  closeSheetSlide('profileOverlay', () => resetModalScroll('profileOverlay'));
}

// 버튼 안에 로딩 로티(흰 점 3개, 후기 로딩과 동일 애니)를 넣고 텍스트를 숨김. 완료 시 복원.
function setButtonLoading(btn, loading) {
  if (!btn) return;
  if (loading) {
    if (btn.dataset.loading === '1') return;
    btn.dataset.loading = '1';
    btn.disabled = true;
    btn.classList.add('btn-loading');
    const c = document.createElement('span');
    c.className = 'btn-lottie';
    btn.appendChild(c);
    if (window.lottie) {
      btn._lottieAnim = window.lottie.loadAnimation({
        container: c, renderer: 'svg', loop: true, autoplay: true,
        path: 'image/loading-review.json'
      });
    }
  } else {
    if (btn.dataset.loading !== '1') return;
    btn.dataset.loading = '';
    btn.disabled = false;
    btn.classList.remove('btn-loading');
    if (btn._lottieAnim) { try { btn._lottieAnim.destroy(); } catch (e) {} btn._lottieAnim = null; }
    const c = btn.querySelector('.btn-lottie');
    if (c) c.remove();
  }
}

async function saveProfile() {
  const urlPlatform = document.getElementById('profileUrlPlatform').value;
  const urlId = document.getElementById('profileUrlId').value.trim();
  const email = document.getElementById('profileEmail')?.value.trim() || '';
  if (email && !isValidEmail(email)) { showAlert('이메일을 확인해주세요', '올바른 이메일 형식을 입력해주세요.'); return; }
  const nickname = document.getElementById('profileNicknameInput')?.value.trim() || '';
  if (!nickname) { showAlert('닉네임을 입력해주세요', '닉네임은 비워둘 수 없어요.'); return; }
  const btn = document.querySelector('#profileOverlay .btn-submit');
  setButtonLoading(btn, true);
  try {
    const payload = { urlPlatform, urlId, email, nickname };
    if (_pendingProfileImage !== undefined) payload.profileImage = _pendingProfileImage;  // 변경된 경우만 전송
    const res = await fetch('/api/auth/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      showAlert('저장 중 오류가 발생했어요.', j.error || '잠시 후 다시 시도해주세요.'); return;
    }
    _pendingProfileImage = undefined;
    await refreshAuthUI();
    // PC 내 정보 패널 모드에서는 패널을 닫지 않고 유지 (refreshAuthUI가 갱신)
    if (!document.body.classList.contains('pc-myinfo-mode')) closeProfileSheet();
    showToast('프로필을 저장했어요.');
  } catch (e) {
    showAlert('저장 중 오류가 발생했어요.', '잠시 후 다시 시도해주세요.');
  } finally {
    setButtonLoading(btn, false);
  }
}

function deleteAccount() {
  openWithdrawConfirm();
}

let _withdrawReason = '';
function resetWithdrawReason() {
  _withdrawReason = '';
  document.querySelectorAll('#withdrawReasonChips .wd-reason-chip.selected').forEach(el => el.classList.remove('selected'));
}
function pickWithdrawReason(el) {
  const r = el.getAttribute('data-reason');
  const already = el.classList.contains('selected');
  document.querySelectorAll('#withdrawReasonChips .wd-reason-chip.selected').forEach(x => x.classList.remove('selected'));
  if (already) { _withdrawReason = ''; return; } // 다시 누르면 해제
  el.classList.add('selected');
  _withdrawReason = r;
}

function openWithdrawConfirm() {
  resetWithdrawReason();
  document.getElementById('withdrawConfirmOverlay').classList.add('open');
}
function closeWithdrawConfirm() {
  document.getElementById('withdrawConfirmOverlay').classList.remove('open');
}

let _withdrawing = false;
async function confirmWithdraw() {
  if (_withdrawing) return;
  _withdrawing = true;
  showCenterLoading();   // 탈퇴 처리 1~2초간 로딩(현재위치와 동일) + 재탭 방지
  try {
    const res = await fetch('/api/auth/delete-account', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: _withdrawReason || '' }),
    });
    if (!res.ok) {
      hideCenterLoading();
      _withdrawing = false;
      closeWithdrawConfirm();
      showToast('탈퇴 처리 중 오류가 발생했어요. 다시 시도해주세요.');
      return;
    }
    currentUser = null;
    refreshAuthUI();
    hideCenterLoading();
    closeWithdrawConfirm();
    document.getElementById('withdrawDoneOverlay').classList.add('open');
    // 성공 시 _withdrawing 리셋 안 함 → 뒤늦게 큐잉된 재탭이 confirmWithdraw를 재실행해 완료팝업이 두 번 뜨던 것 방지(곧 finishWithdraw로 이탈)
  } catch (e) {
    hideCenterLoading();
    _withdrawing = false;
    closeWithdrawConfirm();
    showToast('탈퇴 처리 중 오류가 발생했어요. 다시 시도해주세요.');
  }
}

function finishWithdraw() {
  document.getElementById('withdrawDoneOverlay').classList.remove('open');
  location.href = '/';
}

// ===== 공통 알림 팝업 (PC 중앙 카드 / 모바일 바텀시트) =====
let _alertOnConfirm = null;
function showAlert(main, sub, opts) {
  opts = opts || {};
  const hd = document.getElementById('alertPopupHeader');
  if (hd) hd.textContent = opts.header || '알림';
  document.getElementById('alertPopupOverlay').classList.toggle('align-left', opts.align === 'left');
  document.getElementById('alertPopupMain').textContent = main || '';
  document.getElementById('alertPopupSub').textContent = sub || '';
  const cancel = document.getElementById('alertPopupCancel');
  const confirmBtn = document.getElementById('alertPopupConfirm');
  cancel.style.display = opts.twoButton ? '' : 'none';
  cancel.textContent = opts.cancelText || '취소';
  confirmBtn.textContent = opts.confirmText || '확인';
  _alertOnConfirm = opts.onConfirm || null;
  document.getElementById('alertPopupOverlay').classList.add('open');
}
function closeAlertPopup() {
  document.getElementById('alertPopupOverlay').classList.remove('open');
  _alertOnConfirm = null;
}
function alertPopupConfirm() {
  const cb = _alertOnConfirm;
  document.getElementById('alertPopupOverlay').classList.remove('open');
  _alertOnConfirm = null;
  if (cb) cb();
}

// ===== 모달 =====
function openAbout() {
  if (!isMobileView()) {
    // PC MY에서 진입 시 오른쪽 상세 영역에 소개를 연다(MY 유지)
    if (isPcMyInfo()) {
      pcMyCloseSubs('aboutOverlay');
      const aBody = document.getElementById('aboutBody'); if (aBody) aBody.scrollTop = 0;
      document.getElementById('aboutOverlay').classList.add('open');
      return;
    }
    switchPcTab('about');
    return;
  }
  // 다른 서브화면과 동일한 스크롤 UI: 큰 타이틀(scroll-header) 스크롤되어 사라지고 compact sticky 등장
  syncMobileModalHeader('#aboutOverlay');
  bindMobileScrollHeader('aboutBody', 'aboutScrollHeader', 'aboutStickyHeader');
  const sticky = document.getElementById('aboutStickyHeader'); if (sticky) sticky.classList.remove('show');
  const body = document.getElementById('aboutBody'); if (body) body.scrollTop = 0;
  document.getElementById('aboutOverlay').classList.add('open');
}
function closeAbout() {
  closeSheetSlide('aboutOverlay', () => {
    resetModalScroll('aboutOverlay');
    if (!isMobileView() && pcTabActive === 'about') switchPcTab('campaigns');
  });
}

// ===== 신고 모달 =====
let reportTargetType = 'campaign';      // 'place' | 'campaign' | 'review'
let reportSelectedId = null;            // 선택된 대상 id (타입별: place/campaign/review)
let reportSelectedPlaceId = null;       // review 타입에서 후기 목록을 불러올 매장 선택용
let _reportReviews = [];                // review 타입: 선택 매장의 후기 목록 캐시
let reportSelectedReason = null;
let reportContextPlaceId = null;        // 매장에서 신고 진입 시 그 매장 맥락 유지(대상 유형 고르면 이 매장으로 자동 스코프)

function openReportModal() {
  if (!isMobileView()) {
    // PC MY에서 진입 시 오른쪽 상세 영역에 신고하기를 연다(MY 유지)
    if (isPcMyInfo()) {
      pcMyCloseSubs('reportOverlay');
      resetReportModal();
      const rBody = document.getElementById('reportBody'); if (rBody) rBody.scrollTop = 0;
      document.getElementById('reportOverlay').classList.add('open');
      return;
    }
    switchPcTab('reportissue');
    return;
  }
  resetReportModal();
  syncMobileModalHeader('#reportOverlay');
  bindMobileScrollHeader('reportBody', 'reportScrollHeader', 'reportStickyHeader');
  document.getElementById('reportOverlay').classList.add('open');
}
// 매장 단위 신고 진입점: 대상 유형은 '미선택'으로 열어 넘겨짚지 않고, 그 매장 맥락만 기억한다.
// 사용자가 대상(매장/캠페인/후기)을 고르면 applyReportContext()가 이 매장으로 자동 스코프한다.
function openReportModalForPlace(placeId) {
  openReportModal();            // resetReportModal 포함 → 대상 미선택 + 검색칸 빈 상태
  reportContextPlaceId = placeId;
}
function closeReportModal() {
  closeSheetSlide('reportOverlay', () => {
    resetModalScroll('reportOverlay');
    if (!isMobileView() && pcTabActive === 'reportissue') switchPcTab('campaigns');
  });
}
function resetReportModal() {
  reportSelectedId = null;
  reportSelectedPlaceId = null;
  _reportReviews = [];
  reportSelectedReason = null;
  reportContextPlaceId = null;
  setReportTargetType('campaign', false); // 기본 유형 캠페인(검색 즉시 작동)이되 트리거는 '선택하세요'
  document.getElementById('reportSearchInput').value = '';
  document.getElementById('reportResultsList').innerHTML = '';
  document.getElementById('reportDetail').value = '';
  document.getElementById('reportReasonSelect').selectedIndex = 0;
  syncSelectTrigger('reportReasonSelect');
  clearFieldError('reportTarget');
  clearFieldError('reportReason');
  document.querySelectorAll('#reportOverlay .btn-input-clear').forEach(b => b.classList.remove('show'));
  document.getElementById('reportStickyHeader').classList.remove('show');
  const reportBody = document.getElementById('reportBody');
  if (reportBody) reportBody.scrollTop = 0;
}

// 모바일 공통: 모달 body 스크롤 시 .modal-scroll-header가 사라지면 sticky 헤더 노출
function bindMobileScrollHeader(bodyId, scrollHeaderId, stickyHeaderId) {
  const body = document.getElementById(bodyId);
  const scrollHeader = document.getElementById(scrollHeaderId);
  const stickyHeader = document.getElementById(stickyHeaderId);
  if (!body || !scrollHeader || !stickyHeader) return;
  const handler = () => {
    if (!isMobileView()) return;
    const threshold = scrollHeader.offsetTop + scrollHeader.offsetHeight;
    stickyHeader.classList.toggle('show', body.scrollTop > threshold);
  };
  if (body._mobileScrollHeaderHandler) {
    body.removeEventListener('scroll', body._mobileScrollHeaderHandler);
  }
  body._mobileScrollHeaderHandler = handler;
  body.addEventListener('scroll', handler, { passive: true });
}

// 모달 닫을 때 스크롤 위치 초기화(다음에 다시 열면 항상 맨 위부터). 페이드아웃 후 리셋해 닫히는 중 튐 방지.
function resetModalScroll(overlayId) {
  setTimeout(() => {
    const ov = document.getElementById(overlayId);
    if (!ov) return;
    ov.querySelectorAll('.modal-body, .signup-content, .detail-scroll').forEach(el => { el.scrollTop = 0; });
    ov.querySelectorAll('.modal-sticky-header').forEach(el => el.classList.remove('show'));
  }, 350);
}

// 모바일 공통: 정적 .modal-header는 모바일에서 숨기고 .modal-scroll-header로 대체
function syncMobileModalHeader(modalSelector) {
  const mh = document.querySelector(modalSelector + ' .modal-header');
  if (mh) mh.style.display = isMobileView() ? 'none' : 'flex';
}

// 대상 유형별 신고 이유
const REPORT_REASONS = {
  campaign: ['캠페인 정보 변경', '협찬 종료', '허위 정보', '기타'],
  place: ['폐업/운영 종료', '위치·정보 오류', '중복 등록', '기타'],
  review: ['허위·과장 후기', '광고/스팸', '부적절한 내용', '관련 없는 후기', '기타']
};
function populateReportReasons(type) {
  const sel = document.getElementById('reportReasonSelect');
  if (!sel) return;
  const reasons = REPORT_REASONS[type] || REPORT_REASONS.campaign;
  sel.innerHTML = '<option value="">선택하세요</option>' + reasons.map(r => `<option value="${r}">${r}</option>`).join('');
  sel.selectedIndex = 0;
  reportSelectedReason = null;
  syncSelectTrigger('reportReasonSelect');
  clearFieldError('reportReason');
}

// 신고 대상 유형 변경 (매장/캠페인/후기)
let reportTypeChosen = false; // 신고 대상 유형을 실제로 선택했는지(false면 트리거에 '선택하세요')
const REPORT_TYPE_LABEL = { place: '매장', campaign: '캠페인', review: '후기' };
function syncReportTypeTrigger() {
  const val = document.getElementById('reportTargetTypeSelectValue');
  if (!val) return;
  if (reportTypeChosen) { val.textContent = REPORT_TYPE_LABEL[reportTargetType] || '선택하세요'; val.classList.add('selected'); }
  else { val.textContent = '선택하세요'; val.classList.remove('selected'); }
}
function setReportTargetType(type, chosen) {
  reportTargetType = ['place', 'campaign', 'review'].includes(type) ? type : 'campaign';
  const sel = document.getElementById('reportTargetTypeSelect');
  if (sel) sel.value = reportTargetType;
  reportTypeChosen = !!chosen;
  syncReportTypeTrigger();
  updateReportTargetLabel();
  populateReportReasons(reportTargetType);
}
function updateReportTargetLabel() {
  // 신고 대상 유형을 고른 뒤 라벨을 '신고할 캠페인/매장/후기'로. 미선택 시 '신고할 대상'.
  const label = document.getElementById('reportTargetLabel');
  if (!label || !label.firstChild) return;
  const map = { place: '신고할 매장', campaign: '신고할 캠페인', review: '신고할 후기' };
  label.firstChild.nodeValue = (reportTypeChosen ? (map[reportTargetType] || '신고할 대상') : '신고할 대상') + ' ';
}
function selectReportTargetType(select) {
  setReportTargetType(select.value, true);   // 사용자가 직접 선택 → chosen(트리거에 유형 표시)
  reportSelectedId = null; reportSelectedPlaceId = null; _reportReviews = [];
  document.getElementById('reportResultsList').innerHTML = '';
  clearFieldError('reportTarget');
  // 매장에서 신고 진입했으면, 고른 유형을 그 매장으로 자동 스코프(다시 검색 불필요)
  if (reportContextPlaceId) { applyReportContext(); return; }
  renderReportResults();
}

// 매장 맥락(reportContextPlaceId)을 현재 선택한 대상 유형에 맞게 적용
function applyReportContext() {
  const place = places.find(p => p.id === reportContextPlaceId);
  const searchEl = document.getElementById('reportSearchInput');
  if (!place) { renderReportResults(); return; }
  searchEl.value = place.name;
  syncReportClearBtn();   // 코드가 자동 입력한 값에도 지우기(×) 버튼을 노출
  if (reportTargetType === 'place') {
    reportSelectedId = place.id;          // 매장 신고: 그 매장 자동 선택
    renderReportResults();
  } else if (reportTargetType === 'review') {
    pickReportPlaceForReview(place.id);   // 후기 신고: 그 매장 후기 목록 바로 로드
  } else {
    // 캠페인 신고: 그 매장의 진행 중 캠페인 목록. 1건뿐이면 자동 선택.
    const today = getKSTTodayUTC();
    const active = campaigns.filter(c => !c.hidden && c.placeId === place.id && deadlineToUTC(c.deadline) >= today);
    if (active.length === 1) reportSelectedId = active[0].id;
    renderReportResults();
  }
}

function searchReportTarget() {
  reportSelectedId = null;
  if (reportTargetType === 'review') { reportSelectedPlaceId = null; _reportReviews = []; }
  clearFieldError('reportTarget');
  renderReportResults();
}

function reportResultItem(id, name, metaHtml, selected) {
  return `<div class="place-result-item ${selected ? 'selected' : ''}" onclick="selectReportTarget(${id})">
      <div class="place-result-info">
        <div class="place-result-name">${rvEsc(name)}</div>
        ${metaHtml ? `<div class="place-result-meta">${metaHtml}</div>` : ''}
      </div>
      <span class="place-result-check ${selected ? 'selected' : ''}">✓</span>
    </div>`;
}

function renderReportResults() {
  const listEl = document.getElementById('reportResultsList');
  if (!reportTypeChosen) { listEl.innerHTML = '<div class="search-hint">신고 대상을 먼저 선택하세요.</div>'; return; }
  const q = document.getElementById('reportSearchInput').value.trim();
  if (reportTargetType === 'place') return renderReportPlaces(q, listEl);
  if (reportTargetType === 'review') return renderReportReviews(q, listEl);
  return renderReportCampaigns(q, listEl);
}

// 캠페인 신고: 매장명 검색 → 진행 중 캠페인 목록 (마감 제외)
function renderReportCampaigns(q, listEl) {
  if (!q) { listEl.innerHTML = ''; return; }
  const normalize = s => s.replace(/\s/g, '').toLowerCase();
  const nq = normalize(q);
  if (reportSelectedId) {
    const c = campaigns.find(c => c.id === reportSelectedId);
    const place = c ? places.find(p => p.id === c.placeId) : null;
    if (c && place) { listEl.innerHTML = reportResultItem(c.id, place.name, `${reportPlatformTag(c.platform)}<span class="place-result-addr">${rvEsc(c.content)}</span>`, true); return; }
  }
  const today = getKSTTodayUTC();
  const nameMatched = campaigns.filter(c => { if (c.hidden) return false; const p = places.find(p => p.id === c.placeId); return p && normalize(p.name).includes(nq); });
  const matches = nameMatched.filter(c => deadlineToUTC(c.deadline) >= today);
  if (!matches.length) {
    listEl.innerHTML = nameMatched.length
      ? '<div class="search-hint">진행 중인 협찬이 없어 신고할 대상이 없어요.</div>'
      : '<div class="search-hint error">검색 결과가 없어요. 매장명을 다시 확인해주세요.</div>';
    return;
  }
  listEl.innerHTML = matches.map(c => { const p = places.find(p => p.id === c.placeId); return reportResultItem(c.id, p.name, `${reportPlatformTag(c.platform)}<span class="place-result-addr">${rvEsc(c.content)}</span>`, reportSelectedId === c.id); }).join('');
}

// 매장 신고: 매장명 검색 → 매장 선택
function renderReportPlaces(q, listEl) {
  if (!q) { listEl.innerHTML = ''; return; }
  const nq = q.replace(/\s/g, '').toLowerCase();
  const matches = places.filter(p => !p.hidden && p.name.replace(/\s/g, '').toLowerCase().includes(nq)).slice(0, 20);
  if (!matches.length) { listEl.innerHTML = '<div class="search-hint error">검색 결과가 없어요. 매장명을 다시 확인해주세요.</div>'; return; }
  listEl.innerHTML = matches.map(p => reportResultItem(p.id, p.name, `<span class="place-result-addr">${rvEsc(p.address || '')}</span>`, reportSelectedId === p.id)).join('');
}

// 후기 신고: 매장명 검색 → 매장 선택 → 그 매장 후기 목록 → 후기 선택
function renderReportReviews(q, listEl) {
  if (reportSelectedPlaceId) {
    // 매장은 검색칸의 X(전체삭제)로 다시 선택 (별도 백링크 없음)
    if (!_reportReviews.length) { listEl.innerHTML = '<div class="search-hint">등록된 후기가 없어요.</div>'; return; }
    listEl.innerHTML = _reportReviews.map(rv => reportResultItem(rv.id, rv.title, `<span class="place-result-addr">${rvEsc(rv.author || '')}</span>`, reportSelectedId === rv.id)).join('');
    return;
  }
  if (!q) { listEl.innerHTML = ''; return; }
  const nq = q.replace(/\s/g, '').toLowerCase();
  const matches = places.filter(p => !p.hidden && p.name.replace(/\s/g, '').toLowerCase().includes(nq)).slice(0, 20);
  if (!matches.length) { listEl.innerHTML = '<div class="search-hint error">검색 결과가 없어요. 매장명을 다시 확인해주세요.</div>'; return; }
  listEl.innerHTML = '<div class="search-hint">후기를 신고할 매장을 선택하세요.</div>' + matches.map(p =>
    `<div class="place-result-item" onclick="pickReportPlaceForReview(${p.id})"><div class="place-result-info"><div class="place-result-name">${rvEsc(p.name)}</div></div><span class="place-result-check">›</span></div>`).join('');
}
async function pickReportPlaceForReview(placeId) {
  reportSelectedPlaceId = placeId; reportSelectedId = null; _reportReviews = [];
  const listEl = document.getElementById('reportResultsList');
  listEl.innerHTML = '<div class="search-hint">불러오는 중…</div>';
  try {
    const list = await fetch(`/api/places?reviews=list&placeId=${placeId}`).then(r => r.json());
    _reportReviews = Array.isArray(list) ? list : [];
  } catch (e) { _reportReviews = []; }
  renderReportResults();
}
// 신고 검색칸의 지우기(×) 버튼을 현재 값에 맞게 노출/숨김 (프로그램적 값 설정 후 호출)
function syncReportClearBtn() {
  const input = document.getElementById('reportSearchInput');
  if (!input) return;
  const wrap = input.closest('.input-wrap');
  const btn = wrap ? wrap.querySelector('.btn-input-clear') : null;
  if (btn) btn.classList.toggle('show', input.value.length > 0);
}

function reportPlatformTag(platform) {
  if (!platform) return '';
  const color = getPlatformColor(platform);
  return `<span class="report-platform-tag" style="background:${color}29;color:${color}">${platform}</span>`;
}

function selectReportTarget(id) {
  reportSelectedId = reportSelectedId === id ? null : id;
  clearFieldError('reportTarget');
  renderReportResults();
}

function selectReportReason(select) {
  reportSelectedReason = select.value;
  clearFieldError('reportReason');
}

function submitReport() {
  let valid = true;
  if (!reportSelectedId) { showFieldError('reportTarget'); valid = false; }
  if (!reportSelectedReason) { showFieldError('reportReason'); valid = false; }
  if (!valid) return;

  const detail = document.getElementById('reportDetail').value.trim();
  const body = { targetType: reportTargetType, reason: reportSelectedReason, detail };
  if (reportTargetType === 'place') body.placeId = reportSelectedId;
  else if (reportTargetType === 'review') body.reviewId = reportSelectedId;
  else body.campaignId = reportSelectedId;
  fetch('/api/reports', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
    .then(res => res.ok ? res.json() : Promise.reject())
    .then(() => {
      closeReportModal();
      showToast('신고가 접수되었어요. 확인 후 처리할게요.');
    })
    .catch(() => showToast('신고 접수에 실패했어요. 다시 시도해주세요.'));
}

// ===== PC 탭 전환 =====
function switchPcTab(tab) {
  if (isMobileView()) return;

  // 내 장소를 떠나기 전(아직 보이는 상태) 리스트 스크롤 리셋 → 재진입 시 display:none→flex 복원이 이전 스크롤을 되살리지 못하게(복원값=0)
  if (pcTabActive === 'myplaces' && tab !== 'myplaces') {
    const b = document.querySelector('#tabView-places .ml-body'); if (b) b.scrollTop = 0;
  }

  pcTabActive = tab;
  // 좌측 레일 active (홈/내장소/즐겨찾기/커뮤니티/MY)
  document.getElementById('tabCampaigns')?.classList.toggle('active', tab === 'campaigns');
  document.getElementById('tabMyPlaces')?.classList.toggle('active', tab === 'myplaces');
  document.getElementById('tabFavorites')?.classList.toggle('active', tab === 'favorites');
  document.getElementById('tabCommunity')?.classList.toggle('active', tab === 'community');
  document.getElementById('tabMyInfo')?.classList.toggle('active', tab === 'myinfo');
  document.body.classList.toggle('pc-favorites-mode', tab === 'favorites');
  document.body.classList.toggle('pc-report-mode', tab === 'report');
  document.body.classList.toggle('pc-reportissue-mode', tab === 'reportissue');
  document.body.classList.toggle('pc-about-mode', tab === 'about');
  document.body.classList.toggle('pc-myinfo-mode', tab === 'myinfo');
  document.body.classList.toggle('pc-myplaces-mode', tab === 'myplaces');
  document.body.classList.toggle('pc-community-mode', tab === 'community');

  // 내 장소 PC (좌측 리스트 패널 + 지도 + 플로팅 설정 카드)
  if (tab === 'myplaces') { openPcMyPlaces(); } else { closePcMyPlaces(); }

  // 즐겨찾기 모드(지도+사이드바 스코프) 진입/해제 — 홈과 같은 지도 레이아웃을 쓰되 내 즐겨찾기로 스코프.
  setSidebarTitle(tab === 'favorites');
  if (tab === 'favorites') { enterFavMode(); }
  else if (_favMode) { exitFavMode(); }

  // 커뮤니티 PC (전체폭 콘텐츠 — 모바일 #tabView-community 재사용, 이웃찾기=masonry/후기=grid는 CSS)
  if (tab === 'community') {
    // 모바일과 동일: 이미 렌더됐으면(다른 탭 갔다 재진입) 스크롤·세그먼트·목록 그대로 유지 — 재렌더/스크롤리셋 안 함
    if (!_cmRendered) {
      openCommunity();
      const sc = document.getElementById('cmScroll'); if (sc) sc.scrollTop = 0;
    }
    markCommunitySeen();  // 커뮤니티 열람 → 새글 점 제거(PC)
    trackCmSeg(_cmSeg);   // 진입 시 현재 보는 세그 조회 1
  }

  if (tab === 'report') {
    document.getElementById('modalOverlay').classList.add('open');
    resetModal();
  } else {
    document.getElementById('modalOverlay').classList.remove('open');
  }

  if (tab === 'reportissue') {
    document.getElementById('reportOverlay').classList.add('open');
    resetReportModal();
  } else {
    document.getElementById('reportOverlay').classList.remove('open');
  }

  if (tab === 'about') {
    document.getElementById('aboutOverlay').classList.add('open');
  } else {
    document.getElementById('aboutOverlay').classList.remove('open');
  }

  if (tab === 'myinfo') {
    openPcMyInfo();
  } else {
    // 현재 탭이 여는 서브 오버레이(신고하기=reportOverlay, 안내=aboutOverlay)는 닫지 않음
    // — 위 reportissue/about 블록이 방금 연 .open을 pcMyCloseSubs가 다시 지우던 버그 방지
    pcMyCloseSubs(tab === 'reportissue' ? 'reportOverlay' : tab === 'about' ? 'aboutOverlay' : null);
  }

  // 협찬찾기로 복귀 시 "모집 중인 협찬" 리스트 스크롤을 맨 위로
  // (사이드바가 display:none→flex로 다시 보일 때 브라우저가 직전 스크롤을 복원하는 것 방지)
  if (tab === 'campaigns') {
    const list = document.getElementById('campaignList');
    if (list) { void list.offsetHeight; list.scrollTop = 0; }
  }

  setTimeout(function() { window.dispatchEvent(new Event('resize')); }, 50);
}

function searchRegionPC() {
  const el = document.getElementById('regionSearchPC');
  if (!el || !el.value.trim()) return;
  document.getElementById('regionSearch').value = el.value;
  searchRegion();
}

function openModal() {
  if (!isMobileView()) {
    switchPcTab('report');
    return;
  }
  document.getElementById('modalOverlay').classList.add('open');
  resetModal();
}

function closeModal() {
  document.getElementById('modalOverlay').classList.remove('open');
  resetModalScroll('modalOverlay');
  if (!isMobileView() && pcTabActive === 'report') {
    pcTabActive = 'campaigns';
    document.body.classList.remove('pc-report-mode');
    document.getElementById('tabCampaigns')?.classList.add('active');
    document.getElementById('tabReport')?.classList.remove('active');
  }
}

function initDeadlineSelects() {
  const yearSel = document.getElementById('inputDeadlineYear');
  if (!yearSel || yearSel.options.length) return;
  const monthSel = document.getElementById('inputDeadlineMonth');
  const daySel = document.getElementById('inputDeadlineDay');
  const { y: curY } = getKSTDateParts();
  yearSel.innerHTML = `<option value="">선택</option>` + Array.from({ length: 3 }, (_, i) => curY + i).map(y => `<option value="${y}">${y}</option>`).join('');
  monthSel.innerHTML = `<option value="">선택</option>` + Array.from({ length: 12 }, (_, i) => i + 1).map(m => `<option value="${m}">${m}</option>`).join('');
  daySel.innerHTML = `<option value="">선택</option>` + Array.from({ length: 31 }, (_, i) => i + 1).map(d => `<option value="${d}">${d}</option>`).join('');
}

function resetModal() {
  clearAllFieldErrors();
  initDeadlineSelects();
  ['inputDeadlineYear', 'inputDeadlineMonth', 'inputDeadlineDay'].forEach(id => {
    const sel = document.getElementById(id);
    if (sel) sel.value = '';
    const valueEl = document.getElementById(id + 'Value');
    if (valueEl) { valueEl.textContent = '-'; valueEl.classList.remove('selected'); }
  });
  modalSelectedPlaceId = null; modalIsNewPlace = true;
  modalSelectedLat = null; modalSelectedLng = null; modalSelectedAddress = '';
  modalSelectedResultKey = null; lastNaverResults = [];
  lastSearchQuery = ''; placeResultsVisibleCount = PLACE_RESULTS_PAGE_SIZE;
  document.getElementById('step1').style.display = 'flex';
  document.getElementById('step2').style.display = 'none';
  ['inputName','inputContent','inputHours','inputNickname']
    .forEach(id => { const el = document.getElementById(id); if(el) el.value = ''; });
  document.getElementById('inputCategory').value = '';
  syncSelectTrigger('inputCategory');
  document.getElementById('inputUrlPlatform').value = '';
  syncSelectTrigger('inputUrlPlatform');
  updateUrlPlatform('');
  document.querySelectorAll('.channel-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('inputPlatform').value = '';
  syncSelectTrigger('inputPlatform');
  const holiday = document.getElementById('holidayExclude');
  if (holiday) { holiday.classList.remove('active'); }
  document.getElementById('modalStickyHeader').classList.remove('show');
  // 모바일: modal-header 숨기기 (step1-scroll-header가 대체)
  const _mh = document.querySelector('#modalOverlay .modal-header');
  if (_mh) _mh.style.display = isMobileView() ? 'none' : 'flex';
  updateStepDots(1);
  const step1Body = document.getElementById('step1Body');
  if (step1Body) {
    step1Body.removeEventListener('scroll', handleStep1Scroll);
    step1Body.addEventListener('scroll', handleStep1Scroll, { passive: true });
    step1Body.scrollTop = 0;
  }
  document.getElementById('placeResultsList').innerHTML = '';
  document.querySelectorAll('.day-btn').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('#modalOverlay .btn-input-clear').forEach(b => b.classList.remove('show'));
  syncFounderSection();
}

// 로그인 상태에 따라 '내 이름 남기기' 영역 동기화 (모달 열 때 + step2 진입 시 재평가)
// 로그인→로그아웃 후 step2로 넘어가도 잔여 로그인 정보가 남지 않도록 정리
function syncFounderSection() {
  const nicknameEl = document.getElementById('inputNickname');
  const urlTrigger = document.getElementById('inputUrlPlatformTrigger');
  const urlIdEl = document.getElementById('inputUrlId');
  const lockedHint = document.getElementById('inputLockedHint');
  const guestHint = document.getElementById('inputGuestHint');
  if (currentUser) {
    if (nicknameEl) { nicknameEl.value = currentUser.nickname || ''; nicknameEl.readOnly = true; }
    if (guestHint) guestHint.style.display = 'none';
    if (currentUser.urlPlatform && currentUser.urlId) {
      // 로그인 + SNS 등록: 파란 요약 카드로 표시 (입력 필드 숨김)
      const sel = document.getElementById('inputUrlPlatform');
      if (sel) { sel.value = currentUser.urlPlatform; syncSelectTrigger('inputUrlPlatform'); }
      if (urlIdEl) urlIdEl.value = currentUser.urlId;
      showFounderSummary(currentUser);
    } else {
      hideFounderSummary();
      if (urlTrigger) urlTrigger.classList.remove('locked');
      if (urlIdEl) urlIdEl.readOnly = false;
      if (lockedHint) lockedHint.style.display = 'none';
    }
  } else {
    // 비로그인: 요약 카드 숨기고 입력 필드 노출. 직전이 로그인 UI였다면 잔여값 정리
    const wasLoggedInUI = nicknameEl && nicknameEl.readOnly;
    hideFounderSummary();
    if (nicknameEl) { if (wasLoggedInUI) nicknameEl.value = ''; nicknameEl.readOnly = false; }
    if (wasLoggedInUI) {
      const sel = document.getElementById('inputUrlPlatform');
      if (sel) { sel.value = ''; syncSelectTrigger('inputUrlPlatform'); }
      updateUrlPlatform('', 'input');
    }
    if (urlTrigger) urlTrigger.classList.remove('locked');
    if (urlIdEl) urlIdEl.readOnly = false;
    if (lockedHint) lockedHint.style.display = 'none';
    if (guestHint) guestHint.style.display = 'flex';
  }
}

function showFounderSummary(user) {
  const card = document.getElementById('founderSummaryCard');
  const fields = document.getElementById('founderInputFields');
  const nick = document.getElementById('founderSummaryNick');
  const sns = document.getElementById('founderSummarySns');
  const icon = document.getElementById('founderSummaryIcon');
  const url = document.getElementById('founderSummaryUrl');
  if (nick) nick.textContent = user.nickname || '';
  const domain = URL_PLATFORM_DOMAINS[user.urlPlatform] || '';
  const ic = URL_PLATFORM_ICONS[user.urlPlatform];
  if (sns) {
    if (domain && user.urlId) {
      if (url) url.textContent = domain + user.urlId;
      if (icon) { if (ic) { icon.src = ic; icon.style.display = 'block'; } else icon.style.display = 'none'; }
      sns.style.display = 'flex';
    } else {
      sns.style.display = 'none';
    }
  }
  if (card) card.style.display = 'flex';
  if (fields) fields.style.display = 'none';
}

function hideFounderSummary() {
  const card = document.getElementById('founderSummaryCard');
  const fields = document.getElementById('founderInputFields');
  if (card) card.style.display = 'none';
  if (fields) fields.style.display = '';
}

function updateStepDots(step) {
  [document.getElementById('stepDots'), document.getElementById('stickyStepDots')].forEach(container => {
    if (!container) return;
    const dots = container.querySelectorAll('.step-dot');
    dots.forEach((d, i) => {
      d.classList.remove('active', 'done');
      if (i === step - 1) {
        d.classList.add('active');
        d.textContent = i + 1;
      } else if (i < step - 1) {
        d.classList.add('done');
        d.textContent = '✓';
      } else {
        d.textContent = i + 1;
      }
    });
  });
}

function showFieldError(fieldId) {
  const el = document.getElementById(fieldId === 'channel' ? 'channelError' : fieldId + 'Error');
  if (el) el.classList.add('show');
  const input = document.getElementById(fieldId === 'channel' ? null : fieldId + 'Trigger') ||
                document.getElementById(fieldId === 'reportTarget' ? 'reportSearchInput' : fieldId);
  if (input) input.classList.add('input-error');
}

function clearFieldError(fieldId) {
  const el = document.getElementById(fieldId === 'channel' ? 'channelError' : fieldId + 'Error');
  if (el) el.classList.remove('show');
  const trigger = document.getElementById(fieldId + 'Trigger');
  const input = document.getElementById(fieldId === 'reportTarget' ? 'reportSearchInput' : fieldId);
  if (trigger) trigger.classList.remove('input-error');
  if (input) input.classList.remove('input-error');
}

function clearAllFieldErrors() {
  document.querySelectorAll('.field-error-msg').forEach(el => el.classList.remove('show'));
  document.querySelectorAll('.input-error').forEach(el => el.classList.remove('input-error'));
}

function goStep2() {
  const nameVal = document.getElementById('inputName').value.trim();
  if (!nameVal) {
    document.getElementById('inputNameError').textContent = '매장명을 입력해주세요.';
    showFieldError('inputName');
    return;
  }
  if (!modalSelectedLat) {
    document.getElementById('inputNameError').textContent = '검색 결과에서 매장을 선택해주세요.';
    showFieldError('inputName');
    return;
  }

  document.getElementById('step1').style.display = 'none';
  document.getElementById('step2').style.display = 'flex';
  updateStepDots(2);
  // step1에서 로그인/로그아웃이 바뀌었을 수 있으므로 '내 이름 남기기' 재동기화
  syncFounderSection();

  // step1 → step2: 스크롤 리스너 교체
  const _s1b = document.getElementById('step1Body');
  if (_s1b) _s1b.removeEventListener('scroll', handleStep1Scroll);
  const step2Body = document.getElementById('step2Body');
  step2Body.removeEventListener('scroll', handleStep2Scroll);
  step2Body.addEventListener('scroll', handleStep2Scroll, { passive: true });
  step2Body.scrollTop = 0;
  document.getElementById('modalStickyHeader').classList.remove('show');

  const name = document.getElementById('inputName').value.trim();
  const catField = document.getElementById('newPlaceCategoryField');

  if (!modalIsNewPlace) {
    catField.style.display = 'block';
    const place = places.find(p => p.id === modalSelectedPlaceId);
    document.getElementById('inputCategory').value = place.category || '';
    syncSelectTrigger('inputCategory');
    document.getElementById('founderSection').style.display = 'flex';
    document.getElementById('founderSectionTitle').textContent = '내 이름 남기기';
    document.getElementById('founderSectionDesc').textContent = '이 캠페인의 제보자로 표시돼요';
    document.getElementById('selectedPlaceBadge').innerHTML =
      `<div class="selected-place-badge"><div class="badge-icon"></div><span class="badge-text"><strong>${place.name}</strong>에 새 캠페인 추가</span></div>`;
  } else {
    catField.style.display = 'block';
    document.getElementById('founderSection').style.display = 'flex';
    document.getElementById('founderSectionTitle').textContent = '내 이름 남기기';
    document.getElementById('founderSectionDesc').textContent = '새 장소 최초 제보자로 영구 등록돼요';
    document.getElementById('selectedPlaceBadge').innerHTML =
      `<div class="selected-place-badge"><div class="badge-icon"></div><span class="badge-text"><strong>${name}</strong> 새로 등록</span></div>`;
  }
}

function goStep1() {
  document.getElementById('step2').style.display = 'none';
  document.getElementById('step1').style.display = 'block';
  const _mh = document.querySelector('#modalOverlay .modal-header');
  if (_mh) _mh.style.display = isMobileView() ? 'none' : 'flex';
  document.getElementById('modalStickyHeader').classList.remove('show');
  updateStepDots(1);
  // step2 → step1: 스크롤 리스너 교체
  const step2Body = document.getElementById('step2Body');
  step2Body.removeEventListener('scroll', handleStep2Scroll);
  const step1Body = document.getElementById('step1Body');
  if (step1Body) {
    step1Body.removeEventListener('scroll', handleStep1Scroll);
    step1Body.addEventListener('scroll', handleStep1Scroll, { passive: true });
    step1Body.scrollTop = 0;
  }
}

function toggleOptional() {
  const fields = document.getElementById('optionalFields');
  const hidden = fields.style.display === 'none';
  fields.style.display = hidden ? 'block' : 'none';
  document.getElementById('optionalToggleText').textContent = hidden ? '▴ 선택 정보 접기' : '▾ 선택 정보 추가하기';
}

function toggleDay(btn) {
  btn.classList.toggle('active');
  // ALL 버튼 상태 업데이트
  const allBtn = document.querySelector('.day-btn-all');
  if (allBtn) {
    const dayBtns = [...document.querySelectorAll('.day-btn:not(.day-btn-all)')];
    allBtn.classList.toggle('active', dayBtns.every(b => b.classList.contains('active')));
  }
}

function toggleAllDays(btn) {
  const isActive = btn.classList.contains('active');
  document.querySelectorAll('.day-btn:not(.day-btn-all)').forEach(b => {
    b.classList.toggle('active', !isActive);
  });
  btn.classList.toggle('active', !isActive);
}

function toggleChannel(btn) {
  btn.classList.toggle('active');
}

function toggleHoliday(row) {
  const checkbox = row.querySelector('.holiday-checkbox');
  if (checkbox) checkbox.classList.toggle('active');
}

function handleStep1Scroll() {
  if (!isMobileView()) return;
  const body = document.getElementById('step1Body');
  const header = document.getElementById('modalStickyHeader');
  const scrollHeader = document.getElementById('step1ScrollHeader');
  if (!body || !header || !scrollHeader) return;
  const threshold = scrollHeader.offsetTop + scrollHeader.offsetHeight;
  if (body.scrollTop > threshold) {
    header.classList.add('show');
  } else {
    header.classList.remove('show');
  }
}

function handleStep2Scroll() {
  if (!isMobileView()) return;
  const body = document.getElementById('step2Body');
  const header = document.getElementById('modalStickyHeader');
  const scrollHeader = document.getElementById('step2ScrollHeader');
  if (!body || !header || !scrollHeader) return;
  // step2ScrollHeader 하단이 스크롤 아웃되면 sticky 표시
  const threshold = scrollHeader.offsetTop + scrollHeader.offsetHeight;
  if (body.scrollTop > threshold) {
    header.classList.add('show');
  } else {
    header.classList.remove('show');
  }
}

// ===== 제보 제출 =====
let _submittingCampaign = false;
async function submitCampaign() {
  if (_submittingCampaign) return;

  const channels = [...document.querySelectorAll('.channel-btn.active')].map(b => b.dataset.channel);
  const platform = document.getElementById('inputPlatform').value;
  const content = document.getElementById('inputContent').value.trim();
  const dY = document.getElementById('inputDeadlineYear').value;
  const dM = document.getElementById('inputDeadlineMonth').value;
  const dD = document.getElementById('inputDeadlineDay').value;
  const deadline = (dY && dM && dD) ? `${dY}-${String(dM).padStart(2, '0')}-${String(dD).padStart(2, '0')}` : '';
  const link = '';

  const category = document.getElementById('inputCategory').value;

  let valid = true;
  if (!channels.length) { showFieldError('channel'); valid = false; }
  if (!category) { showFieldError('inputCategory'); valid = false; }
  if (!platform) {
    document.getElementById('inputPlatformError').textContent = '플랫폼을 선택해주세요.';
    showFieldError('inputPlatform'); valid = false;
  } else if (!modalIsNewPlace && hasPlatformAlready(modalSelectedPlaceId, platform)) {
    document.getElementById('inputPlatformError').textContent = `이미 ${platform}로 등록된 협찬이 있어요. 다른 플랫폼을 선택해주세요.`;
    showFieldError('inputPlatform'); valid = false;
  }
  if (!content) { showFieldError('inputContent'); valid = false; }
  if (!deadline) {
    const de = document.getElementById('inputDeadlineError');
    if (de) de.textContent = '모집 마감일을 선택해주세요.';
    showFieldError('inputDeadline');
    ['inputDeadlineYearTrigger', 'inputDeadlineMonthTrigger', 'inputDeadlineDayTrigger'].forEach(id => document.getElementById(id)?.classList.add('input-error'));
    valid = false;
  } else {
    // 과거 마감일 차단: 이미 지난 날짜면 등록 불가(만료 캠페인 제보 방지). KST 기준 문자열 비교.
    const todayStr = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    if (deadline < todayStr) {
      const de = document.getElementById('inputDeadlineError');
      if (de) de.textContent = '마감일이 이미 지났어요. 진행 중인 협찬만 등록할 수 있어요.';
      showFieldError('inputDeadline');
      ['inputDeadlineYearTrigger', 'inputDeadlineMonthTrigger', 'inputDeadlineDayTrigger'].forEach(id => document.getElementById(id)?.classList.add('input-error'));
      valid = false;
    }
  }
  if (!valid) return;

  _submittingCampaign = true;
  const submitBtn = document.querySelector('.btn-submit');
  if (submitBtn) submitBtn.disabled = true;

  const reporterUrl = buildReporterUrl();
  const reporterNickname = document.getElementById('inputNickname').value.trim();

  let placeId;
  try {
  if (modalIsNewPlace) {
    const newPlace = await fetch('/api/places', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: document.getElementById('inputName').value.trim(),
        address: modalSelectedAddress,
        lat: modalSelectedLat, lng: modalSelectedLng,
        category,
        founderNickname: reporterNickname,
        founderUrl: reporterUrl
      })
    }).then(r => r.json());
    places.push(newPlace);
    placeId = newPlace.id;
  } else {
    placeId = modalSelectedPlaceId;
    await fetch(`/api/places?id=${placeId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category })
    });
    const place = places.find(p => p.id === placeId);
    if (place) {
      place.category = category;
      // 최초제보자가 없던 매장(어드민 시딩 등)이면 이 제보자를 최초제보자로 즉시 반영 (서버도 동일 조건으로 지정)
      if (!place.founderNickname || !place.founderNickname.trim()) {
        place.founderNickname = reporterNickname;
        place.founderUrl = reporterUrl;
      }
    }
  }

  const newCampaign = await fetch('/api/campaigns', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      placeId, channels, platform, content, deadline, link,
      operatingDays: [...document.querySelectorAll('.day-btn.active')].map(b => b.textContent),
      excludeHoliday: document.getElementById('holidayExclude')?.classList.contains('active') ?? false,
      operatingHours: document.getElementById('inputHours').value.trim(),
      reporterNickname, reporterUrl, source: 'user'
    })
  }).then(r => r.json());
  campaigns.push(newCampaign);
  if (newCampaign && newCampaign.id != null) _loadedCampaignIds.add(newCampaign.id); // 뷰포트 bbox 재요청 시 중복 방지
  totalActiveCount++; // 총 협찬수 즉시 반영(공개 앱; 서버 count 재조회 대신 낙관적 증가)
  invalidateActiveCache();
  updateStatCount();

  closeModal();
  renderAll();

  const place = places.find(p => p.id === placeId);
  map.setCenter(new naver.maps.LatLng(place.displayLat ?? place.lat, place.displayLng ?? place.lng));
  map.setZoom(16);
  showToast(`${place.name} 제보 완료!`);
  maybePromptSnsRegister();
  } finally {
    _submittingCampaign = false;
    if (submitBtn) submitBtn.disabled = false;
  }
}

// 제보 완료 후 SNS 미등록자에게 등록 유도 (메뉴에 묻지 않고 행동 흐름에)
function maybePromptSnsRegister() {
  if (!currentUser) {
    setTimeout(() => showAlert(
      '제보 완료! 간편 로그인하면 더 편해져요',
      '로그인 후 SNS 계정을 등록하면 다음 제보부터 자동입력되고, 내 블로그가 핀에 연결돼요.',
      { twoButton: true, confirmText: '로그인하기', cancelText: '다음에', onConfirm: openLoginSheet }
    ), 700);
  } else if (!(currentUser.urlPlatform && currentUser.urlId) && !_snsRegisterPrompted()) {
    setTimeout(() => showAlert(
      'SNS 계정을 등록해보세요',
      '등록하면 다음 제보부터 자동입력되고, 내 블로그가 핀에 연결돼요.',
      { twoButton: true, confirmText: '등록하기', cancelText: '다음에', onConfirm: openProfileSheet }
    ), 700);
  }
}

// 가입 안내(SNS 등록 권유)를 이미 한 번 노출했는지 — 건너뛴 사용자는 다시 권유하지 않음
function _snsRegisterPrompted() {
  try { return !!localStorage.getItem('snsRegisterPrompted'); } catch (e) { return false; }
}

// ===== 토스트 =====
let _toastTimer = null;
function showToast(msg) {
  let toast = document.querySelector('.toast');
  if (!toast) { toast = document.createElement('div'); toast.className = 'toast'; document.body.appendChild(toast); }
  toast.classList.remove('toast-tappable'); toast.onclick = null;  // 탭 토스트 잔여상태 정리(공용 엘리먼트)
  toast.innerHTML = msg;
  toast.classList.add('show');
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => { toast.classList.remove('show'); _toastTimer = null; }, 3000);
}
// 포그라운드로 도착한 이벤트 푸시 → 조용히 점프하지 않고 '탭 가능한 인앱 토스트'로(기존 .toast 재사용). 탭하면 nav 이동.
function showPushToast(title, body, nav) {
  let toast = document.querySelector('.toast');
  if (!toast) { toast = document.createElement('div'); toast.className = 'toast'; document.body.appendChild(toast); }
  const head = title ? `<b>${rvEsc(title)}</b><br>` : '';
  toast.innerHTML = `${head}${rvEsc(body || '')} <span style="opacity:.75">· 탭하여 보기</span>`;
  toast.classList.add('show', 'toast-tappable');
  const close = () => { toast.classList.remove('show', 'toast-tappable'); toast.onclick = null; };
  toast.onclick = () => { close(); try { applyPushNav(nav); } catch (e) {} };
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => { close(); _toastTimer = null; }, 6000);  // 이벤트 토스트는 조금 더 오래(6s)
}

// ===== 실시간 제보 알림 =====
// 실시간 활동 알림: 최근 '등록된 후기'(유저 실제 활동) 기반. 캠페인 자동수집분은 '제보'가 아니라 알림에서 제외(진정성).
//  서버 ?reviews=recent(매장명·닉네임 조인)를 사용. 후기가 없으면 빈 풀 → 말풍선 미표시.
function buildLiveMessagePool() {
  const src = (recentReviews && recentReviews.length) ? recentReviews : [];
  const pool = src.map(r => (r.placeName ? { nick: r.nickname || '익명', place: r.placeName, placeId: r.placeId, createdAt: r.createdAt || '' } : null))
    .filter(Boolean).slice(0, 10);
  // 셔플 (Fisher-Yates) — 매번 같은 순서로 도는 느낌 방지
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool;
}
let _liveMessages = [];
let _liveIdx = 0;
let _liveBubbleTimer = null;
const _chFramesPC = ['image/img_ch_01.png','image/img_ch_02.png','image/img_ch_03.png','image/img_ch_04.png','image/img_ch_05.png'];
const _chFramesMobile = ['image/img_ch_m_01.png','image/img_ch_m_02.png','image/img_ch_m_03.png','image/img_ch_m_04.png','image/img_ch_m_05.png'];
// 캐릭터는 PC/모바일 동일 이미지(img_ch_01~05) 사용. (모바일 전용 프레임 _chFramesMobile은 미사용)
function getChFrames() { return _chFramesPC; }

function playCharacterAnim() {
  const el = document.getElementById('liveCharacter');
  if (!el) return;
  const frames = getChFrames();
  let f = 0;
  const tick = setInterval(() => {
    el.src = frames[f % frames.length];
    f++;
    if (f >= frames.length * 2) { // 2회 순환 후 마지막 프레임 고정
      clearInterval(tick);
      el.src = frames[0];
    }
  }, 100);
}

function getEulReul(word) {
  const last = word[word.length - 1];
  const code = last ? last.charCodeAt(0) : 0;
  if (code >= 0xAC00 && code <= 0xD7A3) {
    return (code - 0xAC00) % 28 === 0 ? '를' : '을';
  }
  return '를';
}

let _liveBubblePlaceId = null;
function showLiveBubble(data) {
  if (!getMapCharOn()) return;  // 지도 알림 캐릭터 OFF면 말풍선도 안 띄움(예약된 콜백 포함 가드)
  const bubble = document.getElementById('liveBubble');
  const text = document.getElementById('liveBubbleText');
  if (!bubble || !text) return;
  if (_liveBubbleTimer) clearTimeout(_liveBubbleTimer);
  bubble.classList.remove('show');
  setTimeout(() => {
    // 매장명 16자 초과 시 … 처리
    const dispName = data.place.length > 16 ? data.place.slice(0, 16) + '…' : data.place;
    text.innerHTML = `${data.nick}님이 <strong>${dispName}</strong> 후기를<br>등록했어요!`;
    _liveBubblePlaceId = data.placeId;
    bubble.classList.add('show');
    playCharacterAnim();
    _liveBubbleTimer = setTimeout(() => bubble.classList.remove('show'), 5000);
  }, 100);
}

function clickLiveBubble() {
  // 라이브버블은 '후기 등록' 알림이므로, 매장을 열 때 후기 탭으로 바로 (활성 캠페인 있어도 후기 우선).
  if (_liveBubblePlaceId != null) { _forceReviewTab = true; focusPlace(_liveBubblePlaceId); }
}

// 제보왕(리더보드) 배너 노출 여부 — 베타 이벤트 시작 시 true로 변경
const LEADERBOARD_ENABLED = false;
async function renderLeaderboard() {
  if (!LEADERBOARD_ENABLED) {
    ['leaderboardBannerMobile', 'leaderboardBannerPC'].forEach(id => document.getElementById(id)?.classList.remove('show'));
    return;
  }
  try {
    const res = await fetch('/api/users?leaderboard=1');
    const data = await res.json();
    const show = data.count > 0;
    [
      ['leaderboardBannerMobile', 'leaderboardNicknameMobile', 'leaderboardCountMobile'],
      ['leaderboardBannerPC', 'leaderboardNicknamePC', 'leaderboardCountPC']
    ].forEach(([bannerId, nicknameId, countId]) => {
      const banner = document.getElementById(bannerId);
      if (!banner) return;
      banner.classList.toggle('show', show);
      if (show) {
        document.getElementById(nicknameId).textContent = data.nickname;
        document.getElementById(countId).textContent = data.count;
      }
    });
  } catch (e) {}
}

// 지도 알림 캐릭터 표시 on/off (MY > 알림설정 > '지도 알림 캐릭터'). 기본 ON. 끄면 캐릭터·말풍선 숨기고 스케줄 중단.
function getMapCharOn() { try { return localStorage.getItem('mh_hide_live') !== '1'; } catch (e) { return true; } }
function onMapCharToggle() {
  const cb = document.getElementById('charShow');
  const on = cb ? cb.checked : true;
  try { if (on) localStorage.removeItem('mh_hide_live'); else localStorage.setItem('mh_hide_live', '1'); } catch (e) {}
  const bubble = document.getElementById('liveBubble'); if (bubble) bubble.classList.remove('show');
  startLiveAlerts();  // on=재시작 / off=숨기고 종료(내부 getMapCharOn 체크)
}
let _liveInterval = null;
function startLiveAlerts() {
  if (_liveInterval) { clearInterval(_liveInterval); _liveInterval = null; }  // 중복 스케줄 방지(토글 재시작 포함)
  const alertEl = document.getElementById('liveAlert');
  if (!getMapCharOn()) { if (alertEl) alertEl.style.display = 'none'; return; }  // 꺼짐: 캐릭터 숨기고 종료
  if (alertEl) alertEl.style.display = '';
  const charEl = document.getElementById('liveCharacter');
  if (charEl) charEl.src = getChFrames()[0];
  _liveMessages = buildLiveMessagePool();
  if (_liveMessages.length === 0) return;
  const delays = [4000, 12000, 22000, 34000, 48000, 64000, 82000];
  delays.forEach((delay, i) => {
    setTimeout(() => {
      showLiveBubble(_liveMessages[i % _liveMessages.length]);
    }, delay);
  });
  _liveInterval = setInterval(() => {
    _liveIdx = (_liveIdx + 1) % _liveMessages.length;
    showLiveBubble(_liveMessages[_liveIdx]);
  }, 90000);
}

// ===== 네이버지도 열기 =====
// 매장 id로 호출 (인포윈도우/상세시트 매장명 클릭 → 네이버지도 연결). 좌표가 있으면 정확한 위치로 연결
function openNaverMapByPlace(placeId) {
  const p = places.find(x => x.id === placeId);
  if (p) openNaverMap(p.name, p.address, p.lat, p.lng);
}
function openNaverMap(name, address, lat, lng) {
  // 검색어는 매장명만 사용 — 주소(지번/건물/호수 등 상세 토큰)를 붙이면 네이버 장소검색이
  // 그 토큰까지 매칭하려다 결과가 0건이 되는 경우가 있음. 매장명에 지점명이 포함돼 특정도 충분.
  // 동명 매장 정확도는 모바일 앱 딥링크의 좌표(nmap://place)로 해결.
  const query = encodeURIComponent(name);
  const webUrl = `https://map.naver.com/p/search/${query}`;

  // 앱(Capacitor 웹뷰): nmap:// 딥링크·window.open이 안 먹으므로 인앱 브라우저로 네이버지도 웹을 연다.
  if (isNativeApp()) { openExternal(webUrl); return; }

  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  if (isMobile) {
    // 앱 딥링크 시도: 좌표가 있으면 정확한 위치에 마커(place), 없으면 검색(search)
    const appUrl = (lat != null && lng != null)
      ? `nmap://place?lat=${lat}&lng=${lng}&name=${encodeURIComponent(name)}&appname=muhyeop-map`
      : `nmap://search?query=${query}&appname=muhyeop-map`;
    const start = Date.now();
    window.location.href = appUrl;
    // 앱이 없으면 (300ms 내 화면 전환 없으면) 웹으로 fallback
    setTimeout(() => {
      if (Date.now() - start < 1500) {
        window.open(webUrl, '_blank', 'noopener');
      }
    }, 300);
  } else {
    window.open(webUrl, '_blank', 'noopener');
  }
}

// ===== 모바일 바텀시트 =====
function openMobileSheet(place) {
  clearSearchPin();  // 핀 상세 열 때는 검색 핀·FAB만 제거 — 검색어("구월동 카페")·검색필터는 유지
  // 검색 키패드가 떠 있으면 먼저 닫아 바텀시트가 올바른 위치에 뜨도록
  if (document.activeElement && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
  const sheet = document.getElementById('mobileSheet');
  const overlay = document.getElementById('mobileSheetOverlay');
  const content = document.getElementById('mobileSheetContent');
  content.innerHTML = createMobileDetailContent(place);
  initDetailTabs(place);
  sheet.style.transform = '';
  overlay.classList.add('show');
  setSelectedMarker(place.id);
  trackPlaceCampaignViews(place);
  // 팬 직후 이 매장 타일 캠페인이 아직 로드 안 됐을 수 있음 → 확보 후 캠페인 pane 채우고 캠페인 탭으로.
  ensurePlaceCampaigns(place.id).then(() => {
    if (!markerMap[place.id]) renderMarkers();
    refreshOpenDetailCampaignPane(place);
  });
  // 무거운 상세 내용을 먼저 레이아웃/페인트시킨 뒤(시트는 아직 화면 밖 translateY(100%)),
  // 다음 프레임에 슬라이드를 시작 → 애니메이션 첫 프레임이 innerHTML 렌더/강제리플로우/panTo와
  // 경합하지 않아 저사양 안드로이드 웹뷰의 초반 버벅임이 줄어듦. iOS는 원래 매끄러워 영향 미미.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      sheet.classList.add('show');
      // 핀을 '보이는 지도 영역(상단 검색+필터 아래 ~ 시트 상단 위)'의 세로 중앙으로 이동.
      // offsetHeight 읽기=강제 리플로우이므로 슬라이드 시작 프레임에 몰지 않고 여기서(내용은 이미 레이아웃됨).
      const proj = map.getProjection();
      if (proj) {
        const vpH = window.innerHeight;
        const sheetTop = vpH - sheet.offsetHeight;
        const topUI = document.querySelector('.mobile-map-overlay');
        const topBound = topUI ? topUI.getBoundingClientRect().bottom : 120;
        const visibleCenterY = (topBound + sheetTop) / 2;
        const off = proj.fromCoordToOffset(new naver.maps.LatLng(place.displayLat ?? place.lat, place.displayLng ?? place.lng));
        off.y += (vpH / 2 - visibleCenterY); // 지도 중앙에서 이만큼 위로 올려 보이는 영역 중앙에 배치
        map.panTo(proj.fromOffsetToCoord(off));
      }
    });
  });
  // 사이드바 오프스크린으로 내리기
  const sidebar = document.getElementById('sidebar');
  if (sidebar) {
    sidebar.style.transition = 'transform 0.3s ease';
    sidebar.style.transform = 'translateY(100%)';
    setTimeout(() => { sidebar.style.transition = ''; }, 300);
  }
}

function closeMobileSheet(restoreList = true) {
  const sheet = document.getElementById('mobileSheet');
  sheet.style.transform = '';
  sheet.classList.remove('show');
  document.getElementById('mobileSheetOverlay').classList.remove('show');
  clearSelectedMarker();
  const sidebar = document.getElementById('sidebar');
  // restoreList=false(지도 드래그로 닫기 등)면 프리즈만 풀고 리스트는 peek. 배경탭·스와이프 닫기는 복원.
  const restore = restoreList ? _mobileListReturn : null; _mobileListReturn = null;   // 항상 소비(프리즈 해제)
  if (!sidebar) return;
  if (restore && isMobileView()) {
    // 확장 리스트에서 열었던 경우: 저장한 확장상태로 다시 펼치고 스크롤 위치 복원(리스트는 프리즈라 내용 동일).
    sidebar.classList.add('expanded');
    if (restore.full) sidebar.classList.add('expanded-full');
    const arrow = document.getElementById('sidebarArrow'); if (arrow) arrow.textContent = '﹀';
    if (typeof setNaverLogoVisible === 'function') setNaverLogoVisible(false);
    if (typeof setSheetTopMax === 'function') setSheetTopMax();
    if (typeof ensureSidebarList === 'function') ensureSidebarList();
    sidebar.style.transition = 'transform 0.3s ease';
    sidebar.style.transform = '';
    const list = document.getElementById('campaignList');
    if (list) list.scrollTop = restore.scrollTop;
    requestAnimationFrame(() => { if (list) list.scrollTop = restore.scrollTop; });
    setTimeout(() => { sidebar.style.transition = ''; if (list) list.scrollTop = restore.scrollTop; }, 320);
  } else {
    // 그 외: 기존대로 78px(peek) 복귀
    sidebar.style.transition = 'transform 0.3s ease';
    sidebar.style.transform = '';
    setTimeout(() => { sidebar.style.transition = ''; }, 300);
  }
}

// ===== 모집중인협찬 사이드바 스와이프 다운으로 닫기 =====
function initSidebarSwipeToDismiss() {
  const sidebar = document.getElementById('sidebar');
  const header = sidebar.querySelector('.sidebar-header');

  let startY = 0;
  let currentY = 0;
  let dragging = false;
  let dragMode = null; // 'collapse'(펼침→아래로 닫기) | 'expand'(접힘→위로 열기)
  let startTime = 0;   // 플릭(속도) 판정용

  // 접힘(peek) 높이 = 78px + 하단 세이프에어리어(앱 홈 인디케이터, 웹은 0).
  // 드래그 클램프/닫기 목표 위치를 이 값으로 맞춰야 닫을 때 '더 내려갔다 튀어 올라옴'이 없음.
  function peekH() { return 78 + (parseFloat(getComputedStyle(sidebar).paddingBottom) || 0); }

  function startDrag(y) {
    if (!isMobileView()) return false;
    startY = y; currentY = y; dragging = true; startTime = Date.now();
    if (sidebar.classList.contains('expanded')) {
      dragMode = 'collapse';
      sidebar.style.transition = 'none';
    } else {
      dragMode = 'expand'; // 접힘 상태: 위로 쓸어 올려 펼치기 (임계값 방식)
    }
    return true;
  }

  function moveDrag(y) {
    if (!dragging) return;
    currentY = y;
    if (dragMode !== 'collapse') return; // 펼치기 모드는 라이브 변형 없이 임계값만 판단
    const delta = currentY - startY;
    if (delta < 0) return;
    // peek 위치보다 더 내려가지 않게 클램프 → 놓을 때 다시 위로 튀는 오버슈트 방지
    const maxDelta = Math.max(0, sidebar.offsetHeight - peekH());
    sidebar.style.transform = `translateY(${Math.min(delta, maxDelta)}px)`;
  }

  function endDrag() {
    if (!dragging) return;
    dragging = false;
    const delta = currentY - startY;
    if (dragMode === 'expand') {
      // 위로 20px 이상 쓸면 펼치기 (뒤따르는 click 무시)
      if (delta < -20) { _sidebarSwipeAt = Date.now(); expandSidebar(); }
      return;
    }
    // 닫기 판정: 충분히 내렸거나(80px+) 빠르게 아래로 플릭(속도)하면 닫기
    const velocity = delta / Math.max(1, Date.now() - startTime); // px/ms (양수=아래로)
    if (delta > 80 || (delta > 20 && velocity > 0.4)) {
      _sidebarSwipeAt = Date.now(); // 스와이프로 닫음 → 직후 click 무시
      // peek(헤더 바) 상태로 복귀 — transform만 애니메이션(GPU 가속)해 부드럽게, 끝나면 height를 한 프레임에 교체
      const arrow = document.getElementById('sidebarArrow');
      if (arrow) arrow.textContent = '︿';
      setNaverLogoVisible(true);
      // 닫힘 목표 = peek 높이(78+세이프에어리어)만 남기고 내림. 하드코딩 78이면 앱에서 더 내려갔다 튀어 올라옴.
      const slideTo = Math.max(0, sidebar.offsetHeight - peekH());
      sidebar.style.transition = 'transform 0.3s cubic-bezier(0.2, 0.8, 0.2, 1)';
      sidebar.style.transform = `translateY(${slideTo}px)`;
      // 리스트 내용은 내려가는 '끝 즈음'(딜레이 후 짧게) 페이드아웃 → 마지막에 툭 사라지지 않게
      const listFade = document.getElementById('campaignList');
      if (listFade) { listFade.style.transition = 'opacity 0.18s ease 0.1s'; listFade.style.opacity = '0'; }
      setTimeout(() => {
        // 같은 화면 위치에서 height 축소 + transform 리셋을 원자적으로 교체 → 점프 없음
        sidebar.style.transition = 'none';
        sidebar.classList.remove('expanded');
        sidebar.classList.remove('expanded-full');
        sidebar.style.transform = '';
        const list = document.getElementById('campaignList');
        if (list) { list.scrollTop = 0; list.style.transition = ''; list.style.opacity = ''; }
        requestAnimationFrame(() => { sidebar.style.transition = ''; });
      }, 300);
    } else if (Math.abs(delta) > 6) {
      // 실제로 조금 드래그하다 놓음 → transform 스냅백 애니메이션 후 CSS(height) 트랜지션 복원
      sidebar.style.transition = 'transform 0.25s cubic-bezier(0.2, 0.8, 0.2, 1)';
      sidebar.style.transform = '';
      setTimeout(() => { sidebar.style.transition = ''; }, 250);
    } else {
      // 사실상 탭 → 인라인 트랜지션 즉시 제거해, 뒤따르는 click(toggle)이 CSS height 트랜지션으로 부드럽게 닫히게
      sidebar.style.transition = '';
      sidebar.style.transform = '';
    }
  }

  // 헤더 영역
  header.addEventListener('touchstart', (e) => startDrag(e.touches[0].clientY), { passive: true });
  header.addEventListener('touchmove', (e) => {
    moveDrag(e.touches[0].clientY);
    // 드래그 중엔 앱 WebView의 오버스크롤(러버밴드=팅김) 차단
    if (dragging) e.preventDefault();
  }, { passive: false });
  header.addEventListener('touchend', endDrag);

  // 리스트 영역: 맨 위에서 아래로 당길 때만 닫기
  const list = document.getElementById('campaignList');
  list.addEventListener('touchstart', (e) => {
    startY = e.touches[0].clientY;
    currentY = startY;
    dragging = false;
    dragMode = null;
  }, { passive: true });
  list.addEventListener('touchmove', (e) => {
    const y = e.touches[0].clientY;
    const delta = y - startY;
    // 맨 위에서 아래로 당길 때만 dismiss 처리
    if (list.scrollTop <= 0 && delta > 0 && sidebar.classList.contains('expanded')) {
      if (!dragging) {
        dragging = true;
        dragMode = 'collapse';
        startTime = Date.now();
        sidebar.style.transition = 'none';
      }
      e.preventDefault();
      currentY = y;
      const maxDelta = Math.max(0, sidebar.offsetHeight - peekH());
      sidebar.style.transform = `translateY(${Math.min(delta, maxDelta)}px)`;
    }
  }, { passive: false });
  list.addEventListener('touchend', endDrag);
}

// ===== 바텀시트 스와이프 다운으로 닫기 =====
function initSheetSwipeToDismiss() {
  const sheet = document.getElementById('mobileSheet');
  const handle = sheet.querySelector('.mobile-sheet-handle');
  const content = document.getElementById('mobileSheetContent');

  let startY = 0;
  let currentY = 0;
  let dragging = false;

  function onTouchStart(e) {
    // 탭/버튼/링크/입력 등 인터랙티브 요소 위에서는 드래그 시작 안 함
    // (탭 탭(tap)이 미세 드래그로 잡혀 click이 취소되는 문제 방지)
    if (e.target.closest('button, a, input, textarea, select, .rv-tab, .rv-register-btn, .rv-like, .detail-report-link, .detail-name-link')) { dragging = false; return; }
    // 리스트가 스크롤돼 있으면 시트 드래그 안 함(리스트 스크롤 우선). 실제 스크롤 요소는 .detail-scroll.
    const scroller = e.target.closest('.detail-scroll');
    if (scroller && scroller.scrollTop > 0) { dragging = false; return; }
    startY = e.touches[0].clientY;
    dragging = true;
    sheet.style.transition = 'none'; // 드래그 중 애니메이션 끔
  }

  function onTouchMove(e) {
    if (!dragging) return;
    currentY = e.touches[0].clientY;
    const delta = currentY - startY;
    if (delta < 0) return; // 위로 당기는 건 무시
    sheet.style.transform = `translateY(${delta}px)`;
  }

  function onTouchEnd() {
    if (!dragging) return;
    dragging = false;
    const delta = currentY - startY;
    if (delta > 80) {
      sheet.style.transition = 'transform 0.3s ease';
      sheet.style.transform = 'translateY(100%)';
      setTimeout(() => {
        sheet.style.transition = 'none';
        sheet.style.transform = '';
        closeMobileSheet();   // 숨김 + 사이드바 복원(리스트에서 열었으면 재펼침+스크롤)
        requestAnimationFrame(() => { sheet.style.transition = ''; });
      }, 300);
    } else {
      sheet.style.transition = 'transform 0.25s ease';
      sheet.style.transform = '';
    }
  }

  sheet.addEventListener('touchstart', onTouchStart, { passive: true });
  sheet.addEventListener('touchmove', onTouchMove, { passive: true });
  sheet.addEventListener('touchend', onTouchEnd);
}

// 지도 영역 터치 시 검색창 포커스 해제 및 키보드 닫기
document.addEventListener('click', (e) => {
  if (!e.target.closest('#map')) return;
  if (e.target.closest('.mobile-header-search') || e.target.closest('.pc-search-wrap')) return;
  const active = document.activeElement;
  if (active && (active.id === 'regionSearchMobileOverlay' || active.id === 'regionSearchPC')) {
    active.blur();
  }
});

// 텍스트 필드 clear 버튼 설정
function setupClearButtons() {
  // 모바일 오버레이 검색창 (flex 컨테이너 내부에 버튼 추가)
  const searchInput = document.getElementById('regionSearchMobileOverlay');
  if (searchInput) {
    const btn = createClearBtn();
    searchInput.parentElement.appendChild(btn);
    bindClearBtn(btn, searchInput);
    // 검색창 포커스 시 바텀시트 닫기
    searchInput.addEventListener('focus', () => {
      const sidebar = document.getElementById('sidebar');
      if (sidebar && sidebar.classList.contains('expanded')) {
        sidebar.classList.remove('expanded', 'expanded-full');
        const arrow = document.getElementById('sidebarArrow');
        if (arrow) arrow.textContent = '︿';
        setTimeout(() => {
          const list = document.getElementById('campaignList');
          if (list) list.scrollTop = 0;
        }, 350);
      }
    });
  }

  // PC 지도 검색창
  const pcSearchInput = document.getElementById('regionSearchPC');
  if (pcSearchInput) {
    const btn = createClearBtn();
    pcSearchInput.parentElement.appendChild(btn);
    bindClearBtn(btn, pcSearchInput);
    // 검색창 포커스 시 열려 있던 PC 상세 카드 닫기(모바일 검색창이 바텀시트를 닫는 것과 동일 UX)
    pcSearchInput.addEventListener('focus', () => { closePcCard(); });
  }

  // 내 장소 step1 지도검색창 (홈과 동일한 선택/클리어 동작)
  const mlSearchInput = document.getElementById('mlStep1Search');
  if (mlSearchInput) {
    const btn = createClearBtn();
    mlSearchInput.parentElement.appendChild(btn);
    bindClearBtn(btn, mlSearchInput);
  }

  // 모달 폼 텍스트 입력 (input-wrap으로 감싸서 절대 위치)
  // 어드민 페이지(#adminApp)에서는 클리어 버튼 스타일(style.css)이 없어 적용하지 않음
  if (!document.getElementById('adminApp')) {
    document.querySelectorAll('.form-group input[type="text"], .form-group input[type="url"]').forEach(input => {
      const wrap = document.createElement('div');
      wrap.className = 'input-wrap';
      input.parentNode.insertBefore(wrap, input);
      wrap.appendChild(input);
      const btn = createClearBtn();
      wrap.appendChild(btn);
      bindClearBtn(btn, input);
    });
  }
}

function createClearBtn() {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-input-clear';
  btn.innerHTML = '<img src="image/ic_text_clear_20.svg" width="20" height="20" alt="지우기">';
  return btn;
}

function bindClearBtn(btn, input) {
  input.addEventListener('input', () => {
    btn.classList.toggle('show', input.value.length > 0);
  });
  btn.addEventListener('mousedown', (e) => e.preventDefault()); // blur 방지
  btn.addEventListener('click', () => {
    input.value = '';
    input.dispatchEvent(new Event('input'));
    input.focus();
    btn.classList.remove('show');
  });
}

function updateStatCount() {
  const statCountEl = document.getElementById('pcStatCount');
  if (!statCountEl) return;
  // 뷰포트 로딩(공개 앱)에선 campaigns가 보이는 것만이라 서버 총수(totalActiveCount)를 사용.
  // 어드민은 전량 로드라 totalActiveCount=0 → campaigns 집계로 폴백(마감·숨김 제외, 빈 마감일=상시 포함).
  const today = getKSTTodayUTC();
  const activeCount = totalActiveCount || campaigns.filter(c => !c.hidden && deadlineToUTC(c.deadline) >= today).length;
  statCountEl.textContent = activeCount.toLocaleString();
}

// PC 리스트 항목 호버 → 지도 핀 강조(위임: 컨테이너는 유지되고 항목만 재렌더되므로 1회 바인드로 충분)
function initSidebarHover() {
  const list = document.getElementById('campaignList');
  if (!list) return;
  list.addEventListener('mouseover', function (e) {
    const it = e.target.closest && e.target.closest('.sb-item');
    if (it && it.dataset.pid) setHoverPin(Number(it.dataset.pid));
  });
  list.addEventListener('mouseleave', clearHoverPin);
}
document.addEventListener('DOMContentLoaded', buildFilterChips);
document.addEventListener('DOMContentLoaded', setupClearButtons);
document.addEventListener('DOMContentLoaded', initMapSearchReset);
document.addEventListener('DOMContentLoaded', initSidebarHover);
document.addEventListener('DOMContentLoaded', initAppDownloadCard);

// ===== 초기 로딩 애니메이션 =====
let _loadingAnim = null;
function initAppLoading() {
  const el = document.getElementById('appLoadingAnim');
  if (el && window.lottie && !_loadingAnim) {
    _loadingAnim = window.lottie.loadAnimation({
      container: el, renderer: 'svg', loop: true, autoplay: true,
      path: 'image/loading.json'
    });
  }
}
// 스플래시(모바일 전용): 화면에 뜬 뒤 로고 애니메이션을 처음부터 재생 → 애니메이션 후 페이드아웃해 뒤의 로딩을 노출. PC는 미노출.
// 앱: 네이티브 스플래시(launchAutoHide:false)가 웹뷰를 덮는 동안 애니가 다 재생돼버리지 않도록,
//     웹 스플래시가 그려진 뒤 네이티브 스플래시를 내리고 그 직후 애니메이션을 시작한다(화면 보일 때 처음부터 재생).
function initSplash() {
  const SP = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SplashScreen;
  const splash = document.getElementById('appSplash');
  const isMobile = isMobileView();
  if (!splash || !isMobile) {
    if (splash) splash.remove();
    if (isNativeApp() && SP) SP.hide().catch(() => {}); // PC/스플래시 없음: 네이티브 스플래시 즉시 숨김
    return;
  }
  const logo = document.getElementById('splashLogo');
  const startAnim = () => {
    requestAnimationFrame(() => requestAnimationFrame(() => { if (logo) logo.classList.add('play'); }));
    // 스플래시를 '앱 준비됨'과 연동해 내린다: 애니가 어색하지 않게 최소 MIN_MS는 보이되,
    // 지도+핀이 준비되면(부팅 핸들러가 window.__appReady=true) 그 즉시 내려 초기 로딩 체감을 줄인다.
    // 준비가 늦어도 SAFETY_MS엔 강제로 내려 스플래시가 무한정 붙지 않게 한다(빈 지도 플래시 방지엔 준비신호 우선).
    const MIN_MS = 1400, SAFETY_MS = 3000, t0 = Date.now();
    const doHide = () => {
      if (splash._hiding) return; splash._hiding = true;
      splash.classList.add('hide');
      setTimeout(() => { if (splash.parentNode) splash.remove(); }, 450);
    };
    const hideRespectingMin = () => { setTimeout(doHide, Math.max(0, MIN_MS - (Date.now() - t0))); };
    if (window.__appReady) hideRespectingMin();
    else {
      window.__onAppReady = hideRespectingMin;
      setTimeout(() => { if (!splash._hiding) hideRespectingMin(); }, SAFETY_MS);
    }
  };
  if (isNativeApp() && SP) {
    setTimeout(() => SP.hide().catch(() => {}), 4000); // 안전장치: 무슨 일이 있어도 4s 내 네이티브 스플래시 숨김
    requestAnimationFrame(() => {
      SP.hide({ fadeOutDuration: 250 }).catch(() => {});
      setTimeout(startAnim, 280);
    });
  } else {
    startAnim();
  }
}
// 사용자 표기 버전(MY 하단). 스토어 versionName(iOS/안드)과 동기화 — 릴리스 때 여기와 아래 플랫폼별 LATEST를 같이 올림.
// 빌드번호(iOS CURRENT_PROJECT_VERSION·안드 versionCode)와 웹 캐시버전(app.js?v=)은 별개(사용자 비노출).
const APP_VERSION = '1.1.8';
// 스토어 최신 버전(플랫폼마다 승인 시점이 달라 분리). 설치버전 < 해당 플랫폼 값이면 MY에 '앱 업데이트' 버튼.
// 플랫폼이 다른데 하나로 묶으면 아직 승인 안 된 스토어로도 업데이트를 유도하게 됨 → iOS/안드 각각 라이브된 버전만 올릴 것.
const LATEST_APP_VERSION_ANDROID = '1.1.7'; // 2026-11-29 Play 라이브(세션유지 + WebView 캐시 미사용 근본수정)
const LATEST_APP_VERSION_IOS = '1.1.8';     // 2026-12-30 App Store 라이브(네이버 OAuth 재로그인 수정 — 메인 웹뷰 외부쿠키 영속)
// ===== 안드로이드 하드웨어 백버튼 처리 (네이티브 MainActivity가 호출, 2026-11-12) =====
// Capacitor 8 기본 BridgeActivity는 백을 WebView로 안 보내고 Activity를 바로 종료(=앱 꺼짐, kon님 제보).
// MainActivity의 OnBackPressedCallback이 매 백마다 window.__androidBack()을 evaluateJavascript로 호출하고,
// 반환이 'false'일 때만 소비(앱 유지), 그 외('true'·'null'=구버전·예외)면 네이티브가 moveTaskToBack(홈으로).
//  ① 열린 오버레이/시트가 있으면 최상단만 닫음(바텀시트/모달 공통 close) ② 없으면 홈 아닌 탭→홈
//  ③ 홈 루트면 공통 확인 바텀시트(showAlert)로 '앱 종료' 확인 → '종료' 시 네이티브 exitApp.
// ⚠️ 네이티브 빌드(@capacitor/app 불필요, MainActivity 직접)가 있어야 호출됨 — 구버전 바이너리에선 미호출(무해).
function _closeTopOverlayForBack() {
  const open = (id, cls) => { const el = document.getElementById(id); return !!(el && el.classList.contains(cls)); };
  const shown = (id) => { const el = document.getElementById(id); return !!(el && !el.hidden); };
  // 위에 뜬(모달성 강한) 것부터 — 공통 바텀시트/모달의 기존 close 함수 재사용
  if (open('alertPopupOverlay', 'open')) { closeAlertPopup(); return true; } // 종료확인 등 공통 알림시트 = 취소
  if (open('recGateOverlay', 'show')) { closeRecGate(); return true; } // 추천 게이트 바텀시트
  if (open('recSheetOverlay', 'show')) { closeRecommendSheet(); return true; } // 추천 태그 바텀시트
  if (open('biStoreOverlay', 'open')) { closeBiStore(); return true; }
  if (open('blogImportOverlay', 'open')) { closeBlogImport(); return true; }
  if (open('selectSheetPanel', 'show')) { closeSelectSheet(); return true; }
  if (shown('scCmtBar')) { showSeoichuCommentBar(false); return true; }
  if (open('noticeDetailOverlay', 'open')) { closeNoticeDetail(); return true; }
  if (open('opDashOverlay', 'open')) { closeOperatorDash(); return true; }  // 운영자 대시보드 = 닫기(back) → 밑의 MY
  if (open('reviewKingOverlay', 'open')) { closeReviewKing(); return true; }  // 후기왕 오버레이 = 닫기(back) → 밑의 커뮤니티 후기
  if (open('profileOverlay', 'open')) { closeProfileSheet(); return true; }
  if (open('reviewFormOverlay', 'open')) { closeReviewForm(); return true; }  // 후기 등록 풀스크린 = 닫기(back) → 상세 복원
  if (open('modalOverlay', 'open')) { closeModal(); return true; }
  if (open('bannerPopupOverlay', 'show')) { closeBannerPopup(); return true; }
  if (open('mobileSheet', 'show')) { closeMobileSheet(); return true; }
  if (shown('catDropdown')) { closeCategoryDropdown(); return true; }
  return false;
}
// JS→네이티브 종료(홈으로, 상태보존). MainActivity의 MuhyeopNativeUI.exitApp()이 moveTaskToBack 수행.
function _androidExitApp() {
  try { if (window.MuhyeopNativeUI && window.MuhyeopNativeUI.exitApp) window.MuhyeopNativeUI.exitApp(); } catch (e) {}
}
window.__androidBack = function () {
  try {
    if (_closeTopOverlayForBack()) return false;               // 오버레이/시트 닫음 → 종료 안 함
    const activeEl = document.querySelector('.gnb-tab.active');
    const activeTab = activeEl ? activeEl.getAttribute('data-tab') : 'home';
    if (activeTab && activeTab !== 'home') { switchTab('home'); return false; } // 홈 아닌 탭 → 홈(뒤로)
    // 홈 루트: 공통 확인 바텀시트로 종료 확인(kon님 요청 "종료 alert", 공통 UI 재사용)
    showAlert('앱을 종료할까요?', '', { twoButton: true, header: '앱 종료', confirmText: '종료하기', cancelText: '취소', align: 'left', onConfirm: _androidExitApp });
    return false;
  } catch (e) { return true; }                                  // 예외 → 기본 동작(종료)
};

// 네이티브 설치버전: undefined=미확인 / ''=웹·@capacitor/app 없는 구버전앱(버전 신뢰 불가) / 'x.y.z'=확인됨
let _nativeAppVer = undefined;
async function getNativeAppVer() {
  if (_nativeAppVer !== undefined) return _nativeAppVer;
  _nativeAppVer = '';
  try {
    const Cap = window.Capacitor;
    if (Cap && Cap.isNativePlatform && Cap.isNativePlatform()) {
      const A = Cap.Plugins && Cap.Plugins.App; // @capacitor/app (다음 빌드부터 탑재)
      if (A && A.getInfo) { const info = await A.getInfo(); _nativeAppVer = (info && info.version) || ''; }
    }
  } catch (e) { _nativeAppVer = ''; }
  return _nativeAppVer;
}
function cmpAppVer(a, b) { // a<b → -1, a>b → 1, 같음 → 0
  const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d < 0 ? -1 : 1; }
  return 0;
}
function openAppStore() {
  let plat = (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || '';
  if (plat !== 'ios' && plat !== 'android') { // 웹(모바일웹 포함): UA로 기기 판별
    const ua = navigator.userAgent || '';
    if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in document)) plat = 'ios';
    else if (/Android/i.test(ua)) plat = 'android';
  }
  const url = plat === 'ios' ? 'https://apps.apple.com/app/id6794363402'
    : 'https://play.google.com/store/apps/details?id=com.muhyeop.app';
  if (typeof openExternal === 'function') openExternal(url); else window.open(url, '_blank', 'noopener');
}

// ===== 모바일웹 앱 설치 안내 팝업(Figma 1824-54280) — mweb 전용 =====
const APP_INSTALL_SNOOZE = 7 * 24 * 3600 * 1000; // 닫으면 7일간 재노출 안 함
function aipTrack(action) { try { fetch('/api/places?visit=appinstall&action=' + action, { method: 'POST', keepalive: true }).catch(function () {}); } catch (e) {} }
// 모바일웹 앱 다운로드 넛지 배너(좌하단). 상시 원(아이콘) + 최초 1회 펼쳤다 접힘, 디바이스별 스토어 뱃지. mweb 전용.
//  트리거: 설치 팝업에서 '모바일웹으로 볼게요'(dismiss) 누른 뒤 / 팝업이 이미 스누즈된 재방문일 때(= maybeShowAppInstall).
//  펼침은 '스플래시가 끝난 뒤' 시작(스플래시 도중 이미 열려있던 문제 방지). 1회성(_appDlDone).
let _appDlDone = false;
function appDlBannerGo() { aipTrack('install'); openAppStore(); }
function initAppDlBanner() {
  if (_appDlDone) return;
  try { if (typeof detectPlatform === 'function' && detectPlatform() !== 'mweb') return; } catch (e) { return; } // 모바일웹만(앱·PC 제외)
  const el = document.getElementById('appDlBanner'); if (!el) return;
  _appDlDone = true;
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in document);
  const badge = document.getElementById('appDlBadge');
  if (badge) {
    badge.src = isIOS ? 'image/ic_appstore_20.svg' : 'image/ic_googleplay_20.svg';
    badge.alt = isIOS ? 'App Store' : 'Google Play';
    // 블랙 pill 위에서 앱스토어(검정 애플)는 안 보여 → 흰색 반전. 구글플레이(컬러)는 그대로.
    badge.style.filter = isIOS ? 'brightness(0) invert(1)' : '';
  }
  el.style.display = 'flex'; // 원(아이콘)으로 노출
  // 스플래시가 사라진 뒤 펼침(최대 ~4.5s 폴백) → 3.2s 유지 → 접힘(이후 계속 원 유지, 탭은 항상 가능)
  let n = 0;
  (function waitSplash() {
    if (!document.getElementById('appSplash') || n > 30) {
      setTimeout(function () { el.classList.add('appdl-open'); setTimeout(function () { el.classList.remove('appdl-open'); }, 3200); }, 650);
    } else { n++; setTimeout(waitSplash, 150); }
  })();
}
function appInstallGo() { aipTrack('install'); try { localStorage.setItem('appInstallDismissed', String(Date.now())); } catch (e) {} const el = document.getElementById('appInstallPopup'); if (el) el.style.display = 'none'; openAppStore(); }
function dismissAppInstall() { aipTrack('dismiss'); const el = document.getElementById('appInstallPopup'); if (el) { el.style.display = 'none'; el.setAttribute('aria-hidden', 'true'); } try { localStorage.setItem('appInstallDismissed', String(Date.now())); } catch (e) {} initAppDlBanner(); /* '모바일웹으로 볼게요' 선택 → 좌하단 다운로드 넛지 배너 등장 */ }
function maybeShowAppInstall() {
  try {
    if (typeof detectPlatform === 'function' && detectPlatform() !== 'mweb') return; // 모바일웹만(앱·PC 제외)
    const last = Number(localStorage.getItem('appInstallDismissed') || 0);
    if (last && (Date.now() - last) < APP_INSTALL_SNOOZE) { initAppDlBanner(); return; } // 재방문(팝업 스누즈 중) → 팝업 없이 배너만
    const el = document.getElementById('appInstallPopup'); if (!el) return;
    const show = () => { el.style.display = 'flex'; el.setAttribute('aria-hidden', 'false'); aipTrack('show'); };
    const bn = document.getElementById('bannerPopupOverlay');
    if (bn && bn.classList.contains('show')) { // 이벤트 팝업과 동시 노출 방지 → 닫힌 뒤에 노출
      const iv = setInterval(() => { if (!bn.classList.contains('show')) { clearInterval(iv); show(); } }, 500);
      setTimeout(() => clearInterval(iv), 60000);
    } else { show(); }
  } catch (e) {}
}
// MY 하단: 네이티브 버전을 알면 최신=버전표시 / 낮으면 '앱 업데이트' 버튼, 모르면(웹·구버전앱) 둘 다 숨김.
async function renderAppVersionUI() {
  const row = document.getElementById('mypageVersion');
  const btn = document.getElementById('mypageUpdateBtn');
  const num = document.querySelector('.mypage-version-num');
  // 버전 표시는 네이티브 앱 전용 — 웹(모바일웹·PC)에선 숨김(앱 버전 개념이 무의미).
  if (typeof isNativeApp === 'function' && !isNativeApp()) {
    if (row) row.style.display = 'none';
    if (btn) btn.style.display = 'none';
    return;
  }
  const ver = await getNativeAppVer();  // '' = @capacitor/app 미탑재(설치버전 모름) → APP_VERSION 폴백
  const plat = (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || '';
  const latest = plat === 'android' ? LATEST_APP_VERSION_ANDROID : LATEST_APP_VERSION_IOS;
  // 설치버전을 '정확히' 알고(네이티브=@capacitor/app) 최신보다 낮을 때만 업데이트 버튼
  if (ver && cmpAppVer(ver, latest) < 0) {
    if (row) row.style.display = 'none';
    if (btn) btn.style.display = '';
    return;
  }
  // 그 외엔 버전 표시 — 네이티브 설치버전이 있으면 그걸, 없으면(현재 @capacitor/app 미탑재) APP_VERSION 폴백
  if (num) num.textContent = ver || APP_VERSION;
  if (row) row.style.display = '';
  if (btn) btn.style.display = 'none';
}
document.addEventListener('DOMContentLoaded', renderAppVersionUI);
document.addEventListener('DOMContentLoaded', initSplash);
// 지도 로딩/인증 실패 시 지도 영역에 안내 화면 노출
function showMapError() {
  const err = document.getElementById('mapError');
  if (!err) return;
  // 부모 DIV의 스태킹 컨텍스트에 갇히면 z-index가 커도 사이드바/캐릭터를 못 덮음 → body 최상위로 옮겨 화면 전체를 덮게 함
  if (err.parentElement !== document.body) document.body.appendChild(err);
  err.hidden = false;
}
function hideAppLoading() {
  const el = document.getElementById('appLoading');
  if (!el || el._hidden) return;
  el._hidden = true; // 멱등 — idle 리스너/안전타임아웃에서 여러 번 불려도 1회만 실행
  el.classList.add('hide');
  setTimeout(() => { el.style.display = 'none'; if (_loadingAnim) { _loadingAnim.destroy(); _loadingAnim = null; } }, 400);
}
document.addEventListener('DOMContentLoaded', initAppLoading);

// 안드로이드 앱 전용: 전체화면 흰 배경 모달이 열리면 상단 상태바를 흰색(어두운 아이콘)으로,
// 지도로 돌아오면 검정으로 전환. iOS/웹엔 window.MuhyeopNativeUI가 없어 자동 무시됨.
function initAndroidStatusBar() {
  const WHITE_MODALS = ['modalOverlay', 'reportOverlay', 'aboutOverlay', 'policyOverlay',
    'profileOverlay', 'reviewFormOverlay', 'signupInfoOverlay', 'signupDoneOverlay',
    'withdrawConfirmOverlay', 'withdrawDoneOverlay', 'logoutConfirmOverlay'];
  let tries = 0;
  (function waitForBridge() {
    const iface = window.MuhyeopNativeUI;
    if (iface && typeof iface.setStatusBar === 'function') { setup(iface); return; }
    if (tries++ > 20) return; // 최대 ~2초 대기 후 포기(비안드로이드)
    setTimeout(waitForBridge, 100);
  })();
  function setup(iface) {
    let last = null;
    const update = () => {
      const white = WHITE_MODALS.some(id => {
        const el = document.getElementById(id);
        return el && el.classList.contains('open');
      });
      if (white === last) return;
      last = white;
      try { iface.setStatusBar(white); } catch (e) {}
    };
    const obs = new MutationObserver(update);
    WHITE_MODALS.forEach(id => {
      const el = document.getElementById(id);
      if (el) obs.observe(el, { attributes: true, attributeFilter: ['class'] });
    });
    update();
  }
}
document.addEventListener('DOMContentLoaded', initAndroidStatusBar);

// ===== 키보드 (네이티브 전용, @capacitor/keyboard) =====
// iOS WKWebView는 키보드가 뜨면 웹뷰(스크롤뷰)를 통째로 위로 밀어 상단 검색바/헤더가 상태바와 겹치고 지도가 튄다.
// capacitor.config.json의 Keyboard.resize='none'(키보드가 레이아웃을 안 밀고 '덮기만')과 짝 →
// 하단 입력(모달/시트)이 키보드에 가리므로, 포커스된 입력을 가장 가까운 스크롤 컨테이너에서 키보드 위로 스크롤해 보이게 한다.
// resize='none'은 바이너리(빌드)에 구워지지만, 아래 스크롤 보조는 웹(app.js)이라 배포만으로 튜닝 가능. 웹/구버전앱은 no-op.
function keyboardScrollableAncestor(el) {
  let n = el && el.parentElement;
  while (n && n !== document.body) {
    const s = getComputedStyle(n);
    if (/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 1) return n;
    n = n.parentElement;
  }
  return null;
}
function scrollInputAboveKeyboard(el, kbHeight) {
  try {
    const margin = 20; // 입력칸과 키보드 사이 여유
    const visibleBottom = window.innerHeight - (kbHeight || 0) - margin;
    const rect = el.getBoundingClientRect();
    if (rect.bottom <= visibleBottom) return; // 이미 보임
    const delta = rect.bottom - visibleBottom;
    const sc = keyboardScrollableAncestor(el);
    if (sc) sc.scrollTop += delta;
    else window.scrollBy(0, delta);
  } catch (e) {}
}
function initNativeKeyboard() {
  if (!isNativeApp()) return;
  const KB = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Keyboard;
  if (!KB) return; // 플러그인 없는 구버전 앱: no-op
  try { if (KB.setScroll) KB.setScroll({ isDisabled: true }); } catch (e) {} // 웹뷰 자체 자동스크롤(밀림) 차단
  let kbH = 0;
  try {
    KB.addListener('keyboardWillShow', function (info) {
      kbH = (info && info.keyboardHeight) || 0;
      // 키보드 위 고정 입력바(이웃찾기 댓글바 등)가 키보드에 가리지 않게 인셋을 노출
      try { document.documentElement.style.setProperty('--kb-inset', kbH + 'px'); document.documentElement.classList.add('kb-open'); } catch (e) {}
      const el = document.activeElement;
      if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) setTimeout(function () { scrollInputAboveKeyboard(el, kbH); }, 50);
    });
  } catch (e) {}
  // 이미 키보드가 떠있는 상태에서 다른 입력으로 포커스 이동 시에도 보정
  document.addEventListener('focusin', function (e) {
    const el = e.target;
    if (kbH > 0 && el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) setTimeout(function () { scrollInputAboveKeyboard(el, kbH); }, 50);
  });
  try { KB.addListener('keyboardWillHide', function () { kbH = 0; try { document.documentElement.style.setProperty('--kb-inset', '0px'); document.documentElement.classList.remove('kb-open'); } catch (e) {} }); } catch (e) {}
}

document.addEventListener('gesturestart', function(e) { e.preventDefault(); });
document.addEventListener('gesturechange', function(e) { e.preventDefault(); });
document.addEventListener('touchmove', function(e) {
  if (e.touches.length > 1 && !e.target.closest('#map')) e.preventDefault();
}, { passive: false });

// 이미지/링크/텍스트 끌어당기기(드래그) 방지 — CSS user-select와 함께 앱 느낌 유지
document.addEventListener('dragstart', function(e) { e.preventDefault(); });
// 길게 누름/우클릭 컨텍스트 메뉴 방지 (입력창은 붙여넣기 위해 예외)
document.addEventListener('contextmenu', function(e) {
  if (!e.target.closest('input, textarea, [contenteditable="true"]')) e.preventDefault();
});

// ===== 앱 푸시 알림 (FCM via @capacitor/push-notifications) =====
// 기기 FCM 토큰을 서버에 등록(?push=register)하고, 알림 탭 시 해당 매장을 연다.
// 관심위치는 enableAreaAlert()로 저장(?push=prefs). 네이티브 앱(플러그인 포함 APK)에서만 동작 — 웹/구버전 앱은 no-op.
function pushPlugin() { return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.PushNotifications) || null; }
function getPushDeviceId() {
  let id = null;
  try { id = localStorage.getItem('mh_device_id'); } catch (e) {}
  if (!id) { id = 'dev_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); try { localStorage.setItem('mh_device_id', id); } catch (e) {} }
  return id;
}
function pushPlatform() { try { return (window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || 'android'; } catch (e) { return 'android'; } }
async function registerPushToken(token) {
  try {
    await fetch('/api/users?push=register', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: token, platform: pushPlatform(), deviceId: getPushDeviceId() }) });
  } catch (e) {}
}
let _pushInited = false;
let _pushActionAttached = false;
let _pendingPushNav = null;   // 지도 준비 전에 들어온 탭 의도 보관(콜드스타트)
let _pushNavReady = false;    // 지도+데이터 준비 완료 여부

// 푸시 탭 1건을 실제로 처리: placeId 있으면 매장 상세, 없으면 관심지역으로 이동 + 안내.
function applyPushNav(nav) {
  if (!nav) return;
  // 수다방 댓글 푸시 → 커뮤니티로 전환하고 그 글로 이동(지도/위치 이동 아님, 아래 매장 로직 스킵).
  if (nav.kind === 'comment' && nav.postId != null && nav.postId !== '') {
    openCommunityPost(nav.postId);
    return;
  }
  // 이벤트·공지 푸시 → 앱 안 공지 상세로 바로 이동(지도/위치 로직 스킵, 배너 팝업→공지와 동일).
  if (nav.kind === 'notice' && nav.noticeId != null && nav.noticeId !== '' && typeof openNoticeDetail === 'function') {
    openNoticeDetail(Number(nav.noticeId));
    return;
  }
  // 후기 독려 이벤트 푸시 → 커뮤니티 후기 피드로(배너 내부링크와 동일 스킴).
  if (nav.url === 'app:community-reviews') { gotoCommunityReviews(); return; }
  // 새해 등 이벤트 푸시 → 커뮤니티 수다방으로(배너 내부링크 app:community-seoichu와 동일 스킴).
  if (nav.url === 'app:community-seoichu') { gotoCommunitySeoichu(); return; }
  // 푸시로 특정 매장/위치로 이동할 땐, 콜드스타트의 '현재 위치로 이동'(tryInitialLocation)이
  //  늦게 resolve돼 지도를 내 위치로 되돌리는 걸 막는다(시트=여의도인데 지도=내위치 미스매치 방지).
  _suppressInitialLocation = true;
  try {
    if (nav.url && /^https?:\/\//.test(nav.url)) { openExternal(nav.url); return; } // 이벤트 푸시 외부링크
    if (nav.placeId != null && nav.placeId !== '') {
      // 매장이 아직 지도에 로드 안 됐어도 지도가 그 매장 위치로 가도록, nav 좌표로 선이동(있으면).
      const pla = Number(nav.lat), pln = Number(nav.lng);
      if (isFinite(pla) && isFinite(pln)) { try { map.setCenter(new naver.maps.LatLng(pla, pln)); map.setZoom(16); } catch (e) {} }
      focusPlace(Number(nav.placeId));
      return;
    }
    const la = Number(nav.lat), ln = Number(nav.lng);
    if (isFinite(la) && isFinite(ln)) {
      map.setCenter(new naver.maps.LatLng(la, ln));
      map.setZoom(15);
      if (typeof loadCampaignsForView === 'function') loadCampaignsForView();
      showToast('이 근처에 새로 올라온 협찬을 확인해보세요 🔔');
    }
  } catch (e) {}
}
// 지도/데이터 준비 완료 시 호출 → 대기 중이던 탭 의도가 있으면 그때 처리(콜드스타트 레이스 해소).
function drainPendingPushNav() {
  _pushNavReady = true;
  if (_pendingPushNav) { const n = _pendingPushNav; _pendingPushNav = null; applyPushNav(n); }
}
// 댓글 푸시 탭 → 커뮤니티 탭 전환 + 수다방 세그먼트 강제 + 그 글로 스크롤·하이라이트(가능하면).
function openCommunityPost(postId) {
  try {
    switchTab('community', { silent: true });   // 프로그램 전환이라 GNB 클릭 집계는 제외(뻥튀기 방지)
    if (_cmSeg !== 'seoichu') setCommunitySeg('seoichu');  // 후기 보고 있었으면 수다방으로
    _scrollToSeoichuPost(String(postId), 0);
  } catch (e) {}
}
// 첫 페이지 로드가 비동기(무한스크롤)라 글 DOM이 아직 없을 수 있어 몇 번 폴링하며 기다렸다 스크롤+하이라이트.
// 첫 페이지에 없으면(오래된 글) ~3s 후 포기 → 수다방 상단에 머묾(폴백).
function _scrollToSeoichuPost(pid, tries) {
  const el = document.querySelector('.cm-sc-post[data-post-id="' + pid + '"]');
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('sc-flash');
    setTimeout(() => el.classList.remove('sc-flash'), 1800);
    return;
  }
  if (tries >= 10) return;
  setTimeout(() => _scrollToSeoichuPost(pid, tries + 1), 300);
}
// 탭 리스너는 가능한 한 일찍 등록(앱이 죽은 상태에서 푸시 탭으로 켜질 때의 런치 액션도 잡기 위해).
// 지도가 아직 준비 전이면 의도만 큐에 담아두고 drainPendingPushNav에서 처리한다.
function attachPushActionListener() {
  if (_pushActionAttached) return;
  const P = pushPlugin(); if (!P) return; // 네이티브 아님/구버전: no-op
  _pushActionAttached = true;
  // 트레이 알림 탭(백그라운드/종료 상태에서 켜짐)
  P.addListener('pushNotificationActionPerformed', function (a) {
    const d = (a && a.notification && a.notification.data) || {};
    const nav = { placeId: d.placeId, lat: d.lat, lng: d.lng, url: d.url, kind: d.kind, postId: d.postId };
    // 알림 '탭'(앱 접근) 집계 — 로그인 유저면 세션 user_id 귀속. kind=digest|event|comment (payload)
    try {
      fetch('/api/users?push=open', { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ placeId: d.placeId != null ? Number(d.placeId) : null, kind: d.kind || '', deviceId: getPushDeviceId() }) }).catch(() => {});
    } catch (e) {}
    if (_pushNavReady && typeof map !== 'undefined' && map) applyPushNav(nav);
    else _pendingPushNav = nav; // 지도 준비 전 → 대기
  });
  // 앱을 켜놓은 상태(포그라운드) 도착 → OS 트레이에 안 남아 탭할 게 없으므로 바로 이동
  P.addListener('pushNotificationReceived', function (n) {
    const d = (n && n.data) || {};
    const nav = { placeId: d.placeId, lat: d.lat, lng: d.lng, url: d.url, kind: d.kind, postId: d.postId };
    // 이벤트 브로드캐스트는 포그라운드에서 조용히 점프하면 뜬금없음(특정 매장 이동과 달라서) → 탭 가능한 토스트로.
    if (d.kind === 'event') { showPushToast(n && n.title, n && n.body, nav); return; }
    // 그 외(하루요약 placeId·댓글 등)는 기존대로 포그라운드 즉시 이동
    if (_pushNavReady && typeof map !== 'undefined' && map) applyPushNav(nav);
    else _pendingPushNav = nav;
  });
}

async function initPush() {
  if (!isNativeApp() || _pushInited) return;
  const P = pushPlugin(); if (!P) return; // 플러그인 없는 구버전 앱: no-op
  _pushInited = true;
  try {
    attachPushActionListener(); // (이미 일찍 등록됐으면 no-op)
    P.addListener('registration', function (t) { if (t && t.value) registerPushToken(t.value); });
    P.addListener('registrationError', function () {});
    // 앱에서만 보이는 '이 지역 알림' 메뉴 노출
    const item = document.getElementById('sideMenuAlertItem'); if (item) item.style.display = '';
    // 이미 권한 허용된 기기면 조용히 토큰 갱신 등록(맥락 요청은 enableAreaAlert에서)
    const perm = await P.checkPermissions();
    if (perm && perm.receive === 'granted') await P.register();
  } catch (e) {}
}
// iOS는 OS 알림 권한을 '명시 요청'해야 토큰이 잡힌다(안드는 자동 허용 → 앱만 켜도 토큰 등록). 그래서
//  내 장소/이 지역 알림을 안 쓴 iOS 유저는 평생 토큰이 없어 푸시 도달이 극소수였음(실측 iOS 21 vs 안드 238).
//  → 좋은 순간(이벤트 팝업 닫은 직후 등)에 '소프트 프리프롬프트'를 1회만 띄우고, 동의한 사람만 OS 권한을 요청
//    (OS 원샷 팝업을 무관심 유저에게 낭비하지 않는 iOS 권장 패턴). '나중에'/닫기는 다시 안 물음.
function _pushPromptBlocked() {
  const sel = ['#bannerPopupOverlay.show', '#alertPopupOverlay.open', '#noticeOverlay.open', '#noticeDetailOverlay.open', '.modal-overlay.open', '.mobile-sheet.show'];
  try { return sel.some(s => document.querySelector(s)); } catch (e) { return false; }
}

// ===== 앱 평점 요청(인앱 소프트 시트 → 스토어 리뷰 페이지 딥링크, 2026-11-30) =====
// 스토어 랭킹의 핵심 레버가 '리뷰 수'인데 인앱 평점요청이 없어 리뷰가 소수에 머묾(iOS 4개) → 만족도 높은 순간
//  (후기 등록 완료 직후)에 1회성 소프트 시트로 별점 유도. 네이티브 앱만(스토어 리뷰 대상), 거부 시 30일 스누즈,
//  총 3회까지만 노출. app.js OTA라 배포만으로 적용(스토어 심사 불필요). Tier2(진짜 인앱리뷰 API)는 다음 네이티브 빌드.
function _storeReviewUrl() {
  const plat = detectPlatform();
  const ua = navigator.userAgent || '';
  if (plat === 'ios' || /iPhone|iPad|iPod/i.test(ua)) return 'itms-apps://apps.apple.com/kr/app/id6794363402?action=write-review';
  if (plat === 'android' || /Android/i.test(ua)) return 'market://details?id=com.muhyeop.app';
  return '';
}
function maybePromptAppRate() {
  try {
    if (!isNativeApp()) return;                                   // 스토어 리뷰 대상(앱)만, 웹 no-op
    if (localStorage.getItem('mh_rate_done') === '1') return;     // 이미 별점 남김/영구 사양
    if (_pushPromptBlocked()) return;                             // 다른 시트/모달 떠 있으면 다음 기회
    const snooze = Number(localStorage.getItem('mh_rate_snooze') || 0);
    if (snooze && Date.now() < snooze) return;                   // 거부 후 30일 스누즈
    const cnt = Number(localStorage.getItem('mh_rate_count') || 0);
    if (cnt >= 3) { localStorage.setItem('mh_rate_done', '1'); return; }  // 3회 노출했으면 그만
    const url = _storeReviewUrl(); if (!url) return;
    localStorage.setItem('mh_rate_count', String(cnt + 1));
    // '다음에'(취소)는 콜백이 없어 오버레이만 닫히므로, 스누즈를 미리 깔아둔다. '별점 남기기'(확인) 시 done=1로 덮음(이후 영구 스킵).
    try { localStorage.setItem('mh_rate_snooze', String(Date.now() + 30 * 86400000)); } catch (e) {}
    showAlert('앱이 도움이 됐다면 별점 부탁드려요 🙏', '별점 하나가 더 많은 리뷰어에게 무협맵을 알려줘요.', {
      header: '별점 남기기', twoButton: true, confirmText: '별점 남기기', cancelText: '다음에',
      onConfirm: function () {
        try { localStorage.setItem('mh_rate_done', '1'); } catch (e) {}
        try { window.location.href = url; } catch (e) {}
      }
    });
  } catch (e) {}
}

// ===== 내 장소 알림 유도(가입 온보딩 마지막, 2026-12-01) =====
// 재방문 엔진(하루요약 '내 장소 알림')의 대상이 ~70명뿐 → 가입 완료 직후 1회 '집·회사 등록' 유도로 대상 확대.
//  앱 전용(푸시는 앱만), 1회성(mh_place_nudge_done), 이미 내 장소 있으면 스킵. '등록하기'→집 설정(저장 시
//  ensurePushForMyPlaceAlarm가 OS권한+토큰 귀속까지 처리). closeSignupDone(온보딩 종료)에서 호출.
function maybePromptMyPlaceAlarm() {
  try {
    if (!isNativeApp()) return;                                  // 푸시 대상(앱)만
    if (!currentUser) return;
    if (localStorage.getItem('mh_place_nudge_done') === '1') return;
    if (_myPlaces && _myPlaces.length) { localStorage.setItem('mh_place_nudge_done', '1'); return; } // 이미 등록함
    if (_pushPromptBlocked()) return;
    localStorage.setItem('mh_place_nudge_done', '1');           // 1회성(수락/거부 무관)
    showAlert('집·회사를 등록해보세요 🔔', '주변에 새 협찬이 뜨면 알림으로 알려드려요. 놓치지 않고 바로 신청할 수 있어요.', {
      header: '내 장소 알림', twoButton: true, confirmText: '등록하기', cancelText: '나중에',
      onConfirm: function () { try { openMlSetting('home'); } catch (e) {} }
    });
  } catch (e) {}
}
async function maybePromptPush() {
  if (!isNativeApp()) return;               // 앱 전용(웹 no-op)
  const P = pushPlugin(); if (!P) return;   // 구버전 플러그인 없음
  try { if (localStorage.getItem('mh_push_asked') === '1') return; } catch (e) {}
  let perm; try { perm = await P.checkPermissions(); } catch (e) { return; }
  if (!perm) return;
  // 이미 허용(안드 대부분, initPush가 토큰 등록)·거부(OS가 재요청 안 받음)면 더 안 물음.
  if (perm.receive === 'granted' || perm.receive === 'denied') { try { localStorage.setItem('mh_push_asked', '1'); } catch (e) {} return; }
  // perm.receive === 'prompt' : 다른 오버레이가 떠 있으면 플래그 안 세우고 다음 기회로.
  if (_pushPromptBlocked()) return;
  try { localStorage.setItem('mh_push_asked', '1'); } catch (e) {}  // 1회성
  showAlert('새 협찬·공지 알림 받을까요?', '내 주변에 새로 올라온 체험단 협찬과 중요 공지를 바로 알려드려요.', {
    header: '알림 받기', twoButton: true, cancelText: '나중에', confirmText: '알림 받기',
    onConfirm: async () => {
      try { const p = await P.requestPermissions(); if (p && p.receive === 'granted') await P.register(); } catch (e) {}
    }
  });
}
// 내 장소 알림 ON 저장 시: 네이티브면 OS 알림 권한 맥락요청 + FCM 토큰 등록(로그인 상태라 user_id 귀속).
//  발송 대상은 서버가 user_places.alarm_enabled로 직접 조회 → 여기선 '권한+토큰'만 확보. 반환=권한 허용 여부.
async function ensurePushForMyPlaceAlarm() {
  const P = pushPlugin();
  if (!isNativeApp() || !P) return false; // 웹/구버전 앱: 알림설정은 저장되나 푸시 수신은 앱 전용
  try {
    let perm = await P.checkPermissions();
    if (perm.receive !== 'granted') perm = await P.requestPermissions();
    if (!perm || perm.receive !== 'granted') return false;
    await P.register(); // registration 리스너 → registerPushToken(?push=register, 세션 user_id 귀속)
    return true;
  } catch (e) { return false; }
}
// 맥락에서 권한 요청 + 현재 지도 중심을 관심위치로 저장
async function enableAreaAlert(radiusKm) {
  const P = pushPlugin();
  if (!isNativeApp() || !P) { alert('알림은 무협맵 앱에서만 받을 수 있어요.'); return false; }
  try {
    let perm = await P.checkPermissions();
    if (perm.receive !== 'granted') perm = await P.requestPermissions();
    if (!perm || perm.receive !== 'granted') { alert('알림 권한이 꺼져 있어요. 휴대폰 설정에서 무협맵 알림을 켜주세요.'); return false; }
    await P.register(); // 토큰 발급 → registration 리스너가 서버 등록
    const c = map.getCenter();
    await fetch('/api/users?push=prefs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: getPushDeviceId(), lat: c.lat(), lng: c.lng(), radiusKm: radiusKm || 5 }) });
    return true;
  } catch (e) { return false; }
}
// 사이드메뉴 '이 지역 알림' 클릭
async function enableAreaAlertUI() {
  const ok = await enableAreaAlert(5);
  if (ok) alert('이 지역에 새 협찬이 뜨면 알림으로 알려드릴게요 🔔\n(지도를 관심 동네로 옮긴 뒤 다시 누르면 그 지역으로 바뀝니다)');
}

window.addEventListener('load', async function() {
  initAppLoading();
  if (!document.getElementById('map')) { hideAppLoading(); return; }
  // 네이버 지도 스크립트가 로드되지 않은 경우(차단/네트워크 실패 등) 안내 화면 노출
  if (typeof naver === 'undefined' || !naver.maps) {
    showMapError();
    hideAppLoading();
    return;
  }
  // 지도(타일)를 데이터 다운로드/파싱과 '병렬'로 초기화 → 초기 로딩 체감 단축.
  // (기존엔 loadInitialData 완료 후에야 initMap이 불려 타일 로딩이 5MB 파싱 뒤로 밀렸다: 저사양 Android에서 특히 길었음.)
  // initMap은 places 데이터가 없어도 지도 생성/타일 로딩이 되며, 핀은 데이터 도착 후 renderAll로 그린다.
  initMap();
  // 이벤트 팝업은 무거운 매장/캠페인 로드(loadInitialData ~5MB 파싱+타일 프리페치)를 기다리지 않고
  // 작은 /api/banners만 먼저 받아 즉시 노출(체감 지연 제거). loadInitialData도 배너를 다시 채우지만
  // _bannerShown 가드로 중복 노출 안 함.
  // ⚠️ 어드민 페이지에선 실행 금지 — 공개 /api/banners는 '숨김 제외' 목록이라, loadInitialData가
  //   ?admin=1로 받은 '전체(숨김 포함)' banners를 이 fetch가 덮어쓰면 어드민 배너 목록에서 과거
  //   숨김/종료 배너가 사라진다(어드민은 이벤트 팝업을 띄우지도 않음).
  if (!/^\/admin/.test(location.pathname)) {
    fetch('/api/banners').then(r => r.ok ? r.json() : []).then(b => {
      if (Array.isArray(b) && b.length) { banners = b; showBannerPopup(); }
    }).catch(() => {});
  }
  attachPushActionListener(); // 콜드스타트 런치 탭을 놓치지 않게 최대한 일찍 등록(데이터 로드 전)
  setTimeout(function() { window.dispatchEvent(new Event('resize')); }, 100);
  // 데이터가 늦어도 지도는 보이게 하는 안전 타임아웃(스피너 무한대 방지)
  setTimeout(hideAppLoading, 3500);
  // 첫 핀이 실제로 그려진 뒤(데이터 준비됨 + idle) 스피너 종료 → 빈 지도로 오해 방지.
  let _dataReady = false;
  naver.maps.Event.addListener(map, 'idle', function() { if (_dataReady) hideAppLoading(); });

  try {
    await loadInitialData();
  } catch (e) {
    // 매장 데이터를 못 불러옴(서버 일시 장애 등) → 빈 지도 대신 안내 화면 + 다시 시도.
    showMapError();
    hideAppLoading();
    return;
  }
  // 데이터 도착: 핀·통계·배너·라이브버블 갱신 + 스피너 종료
  _dataReady = true;
  updateStatCount();
  renderAll();
  drainPendingPushNav(); // 지도+데이터 준비 완료 → 대기 중이던 푸시 탭 처리(콜드스타트)
  // SEO 랜딩(/p/:id)의 '지도에서 보기' → /?place=ID 딥링크: 구글 검색으로 들어온 유저를 '그 매장 상세'로 직행시킨다.
  //  (예전엔 SEO 페이지 CTA가 홈 /으로만 가 매장 컨텍스트를 잃었음 → 할 수 있는 게 없던 문제). openReviewPlace가
  //  메모리에 없는 매장은 ?id=로 확보하고 focusPlace(초기 GPS 이동 억제 포함)까지 처리. 딥링크 땐 이벤트팝업/앱설치는 억제(매장 상세가 바로 보이게).
  let _deepPlace = 0;
  try { _deepPlace = parseInt(new URLSearchParams(location.search).get('place') || '', 10) || 0; } catch (e) {}
  if (_deepPlace && typeof openReviewPlace === 'function') { try { openReviewPlace(_deepPlace); } catch (e) {} }
  // 신규 가입(?signup=1)이면 유입경로 판정 전까지 메인을 클릭 못 하게 블록 오버레이로 덮는다(로그인→메인 잠깐 노출→유입경로 뜨던 '클릭 가능한 갭' 제거). 배너/앱설치도 판정 뒤로 보류(스택 방지).
  const _signupBoot = new URL(location.href).searchParams.get('signup') === '1';
  if (_signupBoot) {
    showSignupGateBlock();
  } else if (!_deepPlace) {
    showBannerPopup();
    maybeShowAppInstall(); // 모바일웹이면 앱 설치 팝업(이벤트 팝업 뒤에 노출)
  }
  startLiveAlerts();
  hideAppLoading();
  // 스플래시(브랜드 애니)와 연동: 앱 준비됨을 알려 최소 노출시간만 채우고 즉시 내리게 함(초기 로딩 체감 단축).
  window.__appReady = true;
  if (typeof window.__onAppReady === 'function') { window.__onAppReady(); window.__onAppReady = null; }
  // 로그인 상태/가입안내는 지도 표시를 막지 않도록 백그라운드에서 처리(핀 노출 이후 UI만 갱신)
  refreshAuthUI().then(function() {
    const url = new URL(location.href);
    const isSignup = url.searchParams.get('signup') === '1';
    if (isSignup) {
      url.searchParams.delete('signup');
      history.replaceState(null, '', url.toString());
      // ?signup=1은 1회성(소비 후 사라짐)이라, 가입 직후 화면을 못 보거나(구버전/강제종료) 답 안 하고 끈 경우
      // 다시는 안 떴다 → '물어보려던 의도'를 localStorage에 영속해 답할 때까지 다음 실행에도 재노출(mh_heard_pending).
      // + 신규가입(=새 계정)이면 기기의 온보딩 1회 플래그를 리셋: 탈퇴→같은 기기 재가입이나 공용기기 새 계정도 온보딩이 다시 뜨게.
      try {
        localStorage.setItem('mh_heard_pending', '1');
        localStorage.removeItem('mh_heard_asked');
        localStorage.removeItem('snsRegisterPrompted');
      } catch (e) {}
    }
    // SNS 미등록 + 아직 한 번도 안내 안 받은 로그인 사용자에게만 SNS 시트 노출
    const needSns = currentUser && !(currentUser.urlPlatform && currentUser.urlId) && !_snsRegisterPrompted();
    let heardPending = false;
    try { heardPending = localStorage.getItem('mh_heard_pending') === '1'; } catch (e) {}
    if (heardPending) {
      // 유입경로 질문을 가장 먼저(1탭이라 가볍다) → 끝나면 SNS 등록 시트로 이어감.
      if (_shouldAskHeard()) {
        openHeardFrom(needSns);
      } else {
        // 더 이상 물어볼 필요 없음(이미 답함/유입채널 이미 앎) → pending 정리하고 필요 시 SNS만
        try { localStorage.removeItem('mh_heard_pending'); } catch (e) {}
        if (isSignup && needSns) openSignupInfoSheet();
      }
    } else if (isSignup && needSns) {
      openSignupInfoSheet();
    }
    // 판정 완료: 신규가입 블록 해제(heard/SNS가 떴으면 그 밑에서 제거돼 heard가 노출, 없으면 메인 노출) + 보류했던 배너/앱설치 노출
    hideSignupGateBlock();
    if (_signupBoot) { showBannerPopup(); maybeShowAppInstall(); }
  }).catch(function() { hideSignupGateBlock(); if (_signupBoot) { showBannerPopup(); maybeShowAppInstall(); } });
  renderLeaderboard();
  if (LEADERBOARD_ENABLED) setInterval(renderLeaderboard, 60000);
  initPush(); // 앱 푸시 초기화(네이티브만, 백그라운드)
  // 부팅 폴백: 이벤트 팝업이 없는(오늘 그만 보기 등) 유저도 알림 소프트 프롬프트를 받도록 한 번 시도.
  //  팝업/시트가 떠 있으면 maybePromptPush가 스킵(플래그 안 세움) → closeBannerPopup 등 다음 기회에 뜸.
  setTimeout(function () { try { maybePromptPush(); } catch (e) {} }, 5000);
  initNativeKeyboard(); // 키보드 올라올 때 웹뷰 밀림 방지 + 포커스 입력 키보드 위로 스크롤(네이티브만)
});

let _prevIsMobile = isMobileView();
window.addEventListener('resize', function() {
  const isMobile = isMobileView();

  if (!_prevIsMobile && isMobile) {
    // PC → 모바일: pc-report-mode 해제
    if (document.body.classList.contains('pc-report-mode')) {
      document.body.classList.remove('pc-report-mode');
      document.getElementById('modalOverlay').classList.remove('open');
      document.getElementById('tabCampaigns')?.classList.add('active');
      document.getElementById('tabReport')?.classList.remove('active');
      document.getElementById('sidebar').style.display = '';
      pcTabActive = 'campaigns';
    }
    // PC → 모바일: pc-myinfo-mode 해제 (좌측 패널 닫고 협찬찾기로 복귀)
    if (document.body.classList.contains('pc-myinfo-mode')) {
      document.body.classList.remove('pc-myinfo-mode');
      pcMyCloseSubs(null);
      document.getElementById('tabCampaigns')?.classList.add('active');
      document.getElementById('tabMyInfo')?.classList.remove('active');
      pcTabActive = 'campaigns';
    }
    // PC → 모바일: pc-community-mode 해제
    if (document.body.classList.contains('pc-community-mode')) {
      document.body.classList.remove('pc-community-mode');
      document.getElementById('tabCampaigns')?.classList.add('active');
      document.getElementById('tabCommunity')?.classList.remove('active');
      pcTabActive = 'campaigns';
    }
  }

  if (_prevIsMobile && !isMobile) {
    // 모바일 → PC: 모바일에서 열어둔 모달이 있으면 PC 모드 스타일로 전환 (입력 중인 폼은 유지)
    if (document.getElementById('modalOverlay')?.classList.contains('open')) {
      pcTabActive = 'report';
      document.body.classList.add('pc-report-mode');
      document.getElementById('tabCampaigns')?.classList.remove('active');
      document.getElementById('tabReport')?.classList.add('active');
    } else if (document.getElementById('reportOverlay')?.classList.contains('open')) {
      pcTabActive = 'reportissue';
      document.body.classList.add('pc-reportissue-mode');
      document.getElementById('tabCampaigns')?.classList.remove('active');
      document.getElementById('tabReportIssue')?.classList.add('active');
    } else if (document.getElementById('aboutOverlay')?.classList.contains('open')) {
      pcTabActive = 'about';
      document.body.classList.add('pc-about-mode');
      document.getElementById('tabCampaigns')?.classList.remove('active');
      document.getElementById('tabAbout')?.classList.add('active');
    }
  }

  _prevIsMobile = isMobile;

  if (openPcCardPlace && !isMobileView()) {
    panToCard(openPcCardPlace);
  }
});

// ===== 내 링크 (플랫폼 + 아이디) =====
// 임의 URL을 그대로 저장하지 않고, 도메인을 화이트리스트로 고정해 악성 링크 등록을 막는다
const URL_PLATFORM_DOMAINS = { '블로그': 'blog.naver.com/', '인스타그램': 'instagram.com/' };
const URL_PLATFORM_ICONS = { '블로그': 'image/ic_naver_blog_20.png', '인스타그램': 'image/ic_instagram_20.png' };

function updateUrlPlatform(platform, prefix = 'input', keepId = false) {
  const rowEl = document.getElementById(`${prefix}UrlIdRow`);
  const prefixEl = document.getElementById(`${prefix}UrlDomainPrefix`);
  const idInput = document.getElementById(`${prefix}UrlId`);
  const iconEl = document.getElementById(`${prefix}UrlPlatformIcon`);
  if (!rowEl || !prefixEl || !idInput || !iconEl) return;
  const domain = URL_PLATFORM_DOMAINS[platform] || '';

  rowEl.style.display = domain ? 'flex' : 'none';
  prefixEl.textContent = domain;
  if (!keepId) idInput.value = '';

  // 바텀시트 닫힘 애니메이션(300ms) 끝난 뒤 입력칸이 화면에 들어오도록 스크롤
  if (domain) {
    setTimeout(() => rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' }), 320);
  }

  const icon = URL_PLATFORM_ICONS[platform];
  if (icon) { iconEl.src = icon; iconEl.style.display = 'block'; }
  else { iconEl.removeAttribute('src'); iconEl.style.display = 'none'; }
}

function buildUrlFromInputs(prefix = 'input') {
  const platform = document.getElementById(`${prefix}UrlPlatform`).value;
  const id = document.getElementById(`${prefix}UrlId`).value.trim().toLowerCase(); // 블로그·인스타 ID는 소문자만 유효
  const domain = URL_PLATFORM_DOMAINS[platform];
  if (!domain || !id) return '';
  return `https://${domain}${id}`;
}

function buildReporterUrl() {
  return buildUrlFromInputs('input');
}

// ===== 커스텀 셀렉트 바텀시트 =====
let _selectSheetTarget = null;

function openSelectSheet(selectId, title) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  _selectSheetTarget = selectId;

  // 셀렉트가 속한 모달로 바텀시트를 이동시켜 해당 모달 영역 안에 정확히 표시되도록 함
  const hostModal = sel.closest('.modal, .signup-page');
  const sheetOverlay = document.getElementById('selectSheetOverlay');
  const sheetPanel = document.getElementById('selectSheetPanel');
  if (hostModal && !hostModal.contains(sheetPanel)) {
    hostModal.appendChild(sheetOverlay);
    hostModal.appendChild(sheetPanel);
  } else if (!hostModal && sheetPanel.parentElement !== document.body) {
    // 모달 밖(예: 지도 카테고리 필터)에서 열 때: 이전에 모달로 옮겨졌던 패널을 body로 되돌려 화면에 보이게 함
    document.body.appendChild(sheetOverlay);
    document.body.appendChild(sheetPanel);
  }

  document.getElementById('selectSheetTitle').textContent = title;

  const list = document.getElementById('selectSheetList');
  list.innerHTML = [...sel.options].map(opt => {
    const isActive = opt.value && opt.value === sel.value;
    return `<div class="select-sheet-item${isActive ? ' active' : ''}" onclick="pickSelectItem('${selectId}', '${opt.value.replace(/'/g, "\\'")}', '${opt.textContent.replace(/'/g, "\\'")}')">
      ${opt.textContent}
    </div>`;
  }).filter((_, i) => sel.options[i].value !== '').join(''); // 빈 placeholder 제외

  const panel = document.getElementById('selectSheetPanel');
  panel.style.display = '';
  list.scrollTop = 0; // 열 때 항상 맨 위로(이전 스크롤 위치 남아 '전체'가 안 보이던 문제)
  document.getElementById('selectSheetOverlay').classList.add('show');
  requestAnimationFrame(() => { panel.classList.add('show'); list.scrollTop = 0; });
}

function closeSelectSheet() {
  const panel = document.getElementById('selectSheetPanel');
  panel.classList.remove('show');
  // PC 모드 등 일부 환경에서 transform 닫힘이 시각적으로 반영되지 않는 경우가 있어
  // 트랜지션이 끝나면 display:none으로 확실히 화면에서 제거한다
  setTimeout(() => {
    document.getElementById('selectSheetOverlay').classList.remove('show');
    panel.style.display = 'none';
  }, 300);
  _selectSheetTarget = null;
}

function pickSelectItem(selectId, value, label) {
  const sel = document.getElementById(selectId);
  if (sel) sel.value = value;

  // 지도 카테고리 필터: 값 세팅 후 필터 적용하고 시트 닫기(이 select는 트리거 Value 엘리먼트가 없음)
  if (selectId === 'filterCategory') {
    applyCategoryFilter(value);
    closeSelectSheet();
    return;
  }

  // 지도 채널 필터(모바일 바텀시트)
  if (selectId === 'filterChannel') {
    filterChannel(value);
    closeSelectSheet();
    return;
  }

  const valueEl = document.getElementById(selectId + 'Value');
  if (valueEl) {
    valueEl.textContent = label;
    valueEl.classList.add('selected');
  }

  if (selectId.endsWith('UrlPlatform')) updateUrlPlatform(value, selectId.replace('UrlPlatform', ''));

  // 오류 메시지 클리어
  if (selectId === 'inputPlatform') {
    if (!modalIsNewPlace && hasPlatformAlready(modalSelectedPlaceId, value)) {
      document.getElementById('inputPlatformError').textContent = `이미 ${value}로 등록된 협찬이 있어요. 다른 플랫폼을 선택해주세요.`;
      showFieldError('inputPlatform');
    } else {
      clearFieldError('inputPlatform');
    }
  } else if (selectId.startsWith('inputDeadline')) {
    clearFieldError('inputDeadline');
    ['inputDeadlineYearTrigger', 'inputDeadlineMonthTrigger', 'inputDeadlineDayTrigger'].forEach(id => document.getElementById(id)?.classList.remove('input-error'));
  } else {
    clearFieldError(selectId);
  }

  closeSelectSheet();
  sel.dispatchEvent(new Event('change'));
}

function syncSelectTrigger(selectId) {
  const sel = document.getElementById(selectId);
  const valueEl = document.getElementById(selectId + 'Value');
  if (!sel || !valueEl) return;
  const val = sel.value;
  if (val) {
    const opt = [...sel.options].find(o => o.value === val);
    valueEl.textContent = opt ? opt.textContent : val;
    valueEl.classList.add('selected');
  } else {
    valueEl.textContent = '선택하세요';
    valueEl.classList.remove('selected');
  }
}
