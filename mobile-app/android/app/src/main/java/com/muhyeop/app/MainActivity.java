package com.muhyeop.app;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.FrameLayout;

import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private View statusBarBg;
    private WindowInsetsControllerCompat insetsController;
    private int lastTopCss = 0;
    private int lastBotCss = 0;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CustomBrowserPlugin.class);  // 커스텀 인앱브라우저(앱-스킴 조용히 차단) — super 전 등록
        super.onCreate(savedInstanceState);

        final ViewGroup decor = (ViewGroup) getWindow().getDecorView();

        // 상단 상태바(시계) 영역에만 배경 뷰를 얹는다. (하단 내비게이션은 흰색 windowBackground 유지)
        statusBarBg = new View(this);
        statusBarBg.setBackgroundColor(Color.BLACK);
        statusBarBg.setClickable(false);
        statusBarBg.setFocusable(false);
        decor.addView(statusBarBg, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, 0));

        ViewCompat.setOnApplyWindowInsetsListener(decor, (v, insets) -> {
            int topInset = insets.getInsets(WindowInsetsCompat.Type.statusBars()).top;
            int botInset = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom;
            ViewGroup.LayoutParams lp = statusBarBg.getLayoutParams();
            if (lp.height != topInset) {
                lp.height = topInset;
                statusBarBg.setLayoutParams(lp);
            }
            // 웹(muhyeop.com)은 안드로이드 WebView에서 env(safe-area-inset-*)를 못 받으므로,
            // 실제 상태바/내비바 높이를 CSS px로 환산해 CSS 변수(--and-sat/--and-sab)로 주입한다.
            float density = getResources().getDisplayMetrics().density;
            lastTopCss = Math.round(topInset / density);
            lastBotCss = Math.round(botInset / density);
            pushInsetsToWeb();
            // 키보드(IME) 인셋을 소비해 웹뷰로 안 내려가게 한다 → 키보드가 떠도 웹뷰가 리사이즈되지 않음(키보드가 '덮기만').
            // 하단 고정 버튼(position:absolute bottom:0)이 키보드 따라 올라오던 문제 방지(iOS resize:none과 동일 거동).
            return new WindowInsetsCompat.Builder(insets)
                .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
                .build();
        });

        insetsController = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        applyStatusBar(false); // 기본(지도): 상단 검정 + 흰 아이콘
        // Capacitor SystemBars가 onCreate 이후 main thread에 setStyle을 post하므로 그 뒤에 한번 더 덮어씀
        decor.post(() -> applyStatusBar(false));

        // 웹에서 전체화면 흰 모달 열림/닫힘 시 상단 바 색을 전환할 수 있게 인터페이스 노출
        getBridge().getWebView().addJavascriptInterface(this, "MuhyeopNativeUI");

        // iOS WKWebView처럼 안드 WebView도 no-store·app.js?v를 무시하고 구버전 index.html/app.js를 캐시에서
        //  물 수 있어(warm 세션) 신기능(유입경로 화면 등)이 미반영되던 것 방지 → 캐시 미사용(항상 네트워크 로드).
        //  SPA라 전체 네비게이션이 드물어 체감 부담 적고, OAuth 재진입 등 모든 로드가 최신 코드를 받는다(2026-11-29).
        try { getBridge().getWebView().getSettings().setCacheMode(android.webkit.WebSettings.LOAD_NO_CACHE); } catch (Exception e) {}

        // 하드웨어 백버튼: Capacitor 8 기본은 백을 WebView로 안 보내고 Activity를 바로 종료(=앱 꺼짐, kon님 제보).
        //  매 백마다 웹의 window.__androidBack()을 호출 → 'false'면 웹이 처리(오버레이 닫기·홈 이동)해 앱 유지,
        //  그 외('true'·'null'=구버전 app.js/예외)면 moveTaskToBack(홈으로, 상태 보존·웜 재개).
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = (getBridge() != null) ? getBridge().getWebView() : null;
                if (wv == null) { moveTaskToBack(true); return; }
                wv.evaluateJavascript("(window.__androidBack && window.__androidBack())", value -> {
                    if (!"false".equals(value)) moveTaskToBack(true);
                });
            }
        });
    }

    // white=true: 상단 흰색 + 어두운 아이콘(흰 배경 모달 화면). false: 상단 검정 + 흰 아이콘(지도)
    private void applyStatusBar(boolean white) {
        if (statusBarBg != null) {
            statusBarBg.setBackgroundColor(white ? Color.WHITE : Color.BLACK);
        }
        if (insetsController != null) {
            insetsController.setAppearanceLightStatusBars(white);   // 흰 배경 → 어두운 아이콘
            insetsController.setAppearanceLightNavigationBars(true); // 하단은 항상 흰색 → 어두운 제스처바
        }
    }

    @JavascriptInterface
    public void setStatusBar(final boolean white) {
        runOnUiThread(() -> applyStatusBar(white));
    }

    // 웹의 종료 확인 바텀시트(showAlert)에서 '종료' 선택 시 호출 — 앱을 홈으로 내림(상태 보존·웜 재개).
    @JavascriptInterface
    public void exitApp() {
        runOnUiThread(() -> moveTaskToBack(true));
    }

    // 저장된 인셋값(CSS px)을 WebView에 CSS 변수로 밀어넣는다.
    private void pushInsetsToWeb() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        final String js = "(function(){try{var d=document.documentElement;"
            + "d.style.setProperty('--and-sat','" + lastTopCss + "px');"
            + "d.style.setProperty('--and-sab','" + lastBotCss + "px');"
            + "d.classList.add('native-android');}catch(e){}})();";
        final android.webkit.WebView wv = getBridge().getWebView();
        wv.post(() -> wv.evaluateJavascript(js, null));
    }

    // 웹이 로드 후(app.js)에 다시 인셋 주입을 요청할 수 있게 노출(초기 로드 타이밍 보정).
    @JavascriptInterface
    public void requestInsets() {
        runOnUiThread(this::pushInsetsToWeb);
    }
}
