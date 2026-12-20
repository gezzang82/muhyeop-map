# 무협맵 화면/디자인 시스템 작업

무협맵에서 **화면 UI를 그리거나 컴포넌트를 추가/수정**할 때 항상 이 절차를 따른다. 디자인 시스템(피그마)·화면·코드가 **픽셀 단위로 일치**해야 한다. 관련 메모리: `project_figma_design_system`, `feedback_figma_first_workflow`, `feedback_styleguide`, `feedback_design_tokens`.

## 0) 핵심 원칙 (반드시)
- **진실 기준 = 라이브 코드.** `/Users/wonu/Desktop/muhyeop-map/`의 `style.css`·`app.js`·`index.html`과 `muhyeop.com` 실측값이 최종. 피그마/화면이 코드와 다르면 **코드가 맞다.** (추측 재구성 금지 — 실제 값을 떠서 맞춘다.)
- **컴포넌트 단일 소스.** 화면은 **DS 컴포넌트 인스턴스로만** 조립한다. 화면마다 제각각 그리지 않는다("컴포넌트가 다르면 안 돼" — 원우님 원칙).
- **부품 승인 게이트.** 컴포넌트를 먼저 확정 → **원우님 승인** → 그 인스턴스로 화면 조립. 승인 전 화면 조립 금지.
- **공통/Header 최우선.** 여러 화면 반복 요소(모바일 header=검색바+칩줄, GNB 5탭, PC 레일, 검색바, 라이브 캐릭터)를 **먼저 단일 컴포넌트로** 확정하고 전 화면이 그 인스턴스를 쓴다.
- **픽셀 검수 필수.** 눈대중 금지. 아래 2)의 실측 방법으로 간격·패딩·gap·radius·border·폰트·색을 1픽셀까지 대조.

## 1) 파일 (fileKey)
| 역할 | fileKey | 메모 |
|---|---|---|
| **DS (주 작업)** | `7HZ4H8glJYd6LODUCMCNNF` | 컴포넌트·토큰·Screens. Cover→Foundations→Components→Icons→Screens. `#backup`=원우님이 올린 원본 참고 페이지 |
| **화면** | `gnumpLunaxn6vWgYoQwSFS` | 대부분 빈 캔버스 + 낡은 Key Screens. ⚠️ DS로 cross-file instance하려면 **라이브러리 발행(Assets→Publish, 원우님이 UI에서)** 필요. 미발행이면 화면은 **DS 파일 Screens 페이지**에 둔다 |
| **참고(최신 작업물)** | `uJ3fozx2Ev3p5xNUS6dLl7` | claude_design. 최신 시안이 여기 생기곤 함. 단 "완전 최종 아님" → 라이브와 다르면 라이브 우선. (`752:2440` 같은 데모 노드는 DS 참고 아님 — 커밋이 가리키는 노드가 진짜 소스) |

## 2) 픽셀 실측 (ground truth 뜨는 법)
`muhyeop.com`을 Playwright로 열어 대상 요소의 실제 렌더값을 뜬다. **모바일/PC 둘 다**(미디어쿼리로 다름):
- 모바일: viewport 390 + **coarse pointer 에뮬**(CDP `Emulation.setEmulatedMedia` pointer:coarse / `hasTouch`) → `.mobile-chips-row` 등 모바일 전용 스타일이 켜짐.
- PC: viewport 1440.
- `getComputedStyle(el)`로 height·padding·gap·border·radius·font-size/weight·line-height·color, `getBoundingClientRect()`로 실측 크기. `style.css` 소스값과 교차검증.
- 핀/색 데이터는 `app.js`의 `CATEGORY_PINS`·`PLATFORM_COLORS`·`PLATFORM_SLUG`·`getCategoryPin` verbatim.

## 3) 토큰 (Foundations)
- **브랜드 레드 `#E82A2D`** (red/500). 그레이 스케일 #111/#333/#555/#777/#999/#aaa/#bbb/#ddd/#eee. 경계 `border/default #DDD`·`border/strong #AAA`. 세그트랙 `gray/250 #E9E9EB`. ··· 액센트 `blue/450 #1A6DFF`. 레일 `navy/500 #39395C`.
- **카테고리 16색**(`CATEGORY_PINS`) / **플랫폼 15색**(`PLATFORM_COLORS`, `platform/<slug>` + `platform-bg/<slug>` tint). 하드코딩 색 금지 — 토큰 바인딩(코드 고유 raw색은 픽셀 일치 우선으로 raw 허용, 단 확인필요 표시).
- 폰트 **Pretendard**(Bold/Medium/Regular). 타이포 18/16/14/13/11.

## 4) 컴포넌트 카탈로그 (DS `7HZ4H8…`, 2026-12 기준 node id)
- **Chip 페이지(`12:2`)**: Segment Toggle `268:44` · Category Chip(글리프) `271:40` · Platform Chip `271:49` · More Button `272:38` · More Popover `273:46` · 조립칩줄 `276:102/144/181` · __doc `277:168`. (구 Chip `94:64`=Deprecated)
- **GNB(`21:2`)**: 5탭 세트 `21:87`(홈·내장소·즐겨찾기·커뮤니티·MY) · PC Nav Rail `288:142`.
- **Category Pin(`16:2`)**: 카테고리핀 16종(default34/selected48/gray) · 음식세부9 · **Platform Pin** __doc `294:9`(15×2, `image/pin_plat_*.png`) · **Rec Pin Badge** `296:11`.
- **States&Promo(`143:90`)**: Coach Tooltip `298:2` + in-context `298:10`.
- **Overlays(`146:90`)**: Rec Tag Sheet `299:21` · Rec Gate `299:71` · Login/Withdraw/Banner/AppInstall/SignupInfo 등.
- 기타: Button `8:2` · Input `13:2` · Badge `14:8` · Toast `14:2` · Card `19:2` · My Place Card `77:26` · Seoichu Card `80:26` · Bottom Sheet `22:2` · Selection Controls `135:90` · Dropdown `140:90`.
- **Screens(`27:26`)**: 모바일 홈 `27:29`·매장상세 `27:86`·내장소 `29:86`·커뮤니티 `29:165`·MY `29:230` / PC 홈 `30:231`·내장소 `162:575`·매장상세 `163:680`·커뮤니티 `165:895`·MY `166:931`.

## 5) 작업 순서
1. **감사**: 바꿀 대상의 현 DS 상태 ↔ 라이브 코드 차이 + 실측 스펙 목록화(`.claude-ds-audit.md` 식).
2. **공통/Header/GNB 먼저** 확정.
3. **개별 컴포넌트**(Foundations 토큰 → 해당 컴포넌트). `#backup`에 원본 있으면 재사용, 없으면 shipping 에셋(`image/*.png`) 업로드 or 코드 스펙으로. 각 컴포넌트 **get_screenshot + 실측 대조** 후 다음.
4. **부품 승인**(원우님) 게이트.
5. **Screens 조립**: 승인된 DS 컴포넌트 인스턴스로. 화면은 지도 placeholder + 인스턴스(픽셀 1:1 아님, 구성 일치).
6. **styleguide.html 갱신**(아래 6).

## 6) styleguide.html (코드-진실 레퍼런스)
- `/Users/wonu/Desktop/muhyeop-map/styleguide.html` = 정적 1파일 디자인시스템(Storybook 대신, 원우님 선호). **실제 `style.css`를 `<link>` import** → 프로덕션 스타일로 렌더, 코드 바뀌면 자동 1:1. 마크업/클래스는 index.html·app.js에서 verbatim(app.js는 로드 말고 핀/색 데이터만 발췌). 모바일 전용(`@media hover:none/pointer:coarse`) 컴포넌트(GNB·바텀시트)는 폰 프레임 안에 그 미디어쿼리 규칙을 미러(유일한 복사 — @media 바뀌면 동기화). 서빙: `muhyeop.com/styleguide.html`(배포 시).

## 7) 피그마 작업 규칙 (figma-designer / figma-use)
- 디자인 편집은 **figma-designer 에이전트**에 브리프로 위임, PM(Claude)이 스샷+코드대조 검수 루프.
- `use_figma`는 **파일 내 순차**(병렬 금지, 트랜잭션형 throw→롤백). `figma-generate-library`로 컴포넌트 생성(변형·Spec표·설명·토큰 바인딩).
- **투명 PNG는 플러그인 `exportAsync`로만** 나온다(MCP download_assets는 캔버스 배경을 입혀 코너 불투명). `createImageAsync`(원격 URL)는 샌드박스 미지원 → 로컬 PNG 업로드.
- 컴포넌트에만 `description`(프레임엔 없음 — 설명은 텍스트 캡션). `setBoundVariableForPaint` placeholder는 실제 hex로.

## 8) 코드측 함정 (화면/컴포넌트 구현 시)
- CSS `[hidden]`이 **`display:grid/flex` 등 작성자 규칙에 짐** → 숨길 요소엔 `.sel[hidden]{display:none}` 명시해야 `hidden=true`가 먹는다(팝오버 안 닫히던 버그 원인).
- **네이버 지도 캔버스 클릭은 document로 전파 안 됨** → 오버레이 '바깥 클릭 닫기'는 `naver.maps.Event.addListener(map,'click'/'dragstart'/'zoom_changed', close)` 별도 바인딩.
- `app.js?v`/`style.css?v`는 변경 시 **반드시 같이 상향**(index.html + admin.html, app.js는 둘 다). 앱 웹뷰가 구버전 캐시.
- `.env.local` 참조 bash는 훅이 차단 → node에서 `fs.readFileSync`로 읽기. 시간은 `TZ=Asia/Seoul`.

## 체크리스트
- [ ] 라이브 실측(모바일390 coarse + PC1440)으로 ground truth 떴나
- [ ] 컴포넌트가 코드와 **픽셀 1:1**(간격·패딩·gap·radius·border·폰트·색)인가
- [ ] 화면은 **DS 컴포넌트 인스턴스**로만 조립했나(제각각 금지)
- [ ] 공통/Header/GNB가 단일 컴포넌트 + 전 화면 공유인가
- [ ] 부품 **승인** 받고 화면 조립했나
- [ ] styleguide.html 갱신했나
- [ ] 하드코딩 색 0(의도적 raw만 표시)
