# Chrome iOS 번역 재주입 → `Ak`/`Ck` 무한 재귀 재현

Chrome for iOS는 같은 문서에서 번역을 다시 실행할 때 Google 번역 스크립트 전체를 다시 주입합니다. 예를 들어 "원문 보기" 후 다시 번역하는 경우입니다. 이렇게 두 번째로 주입되면 Google 번역 라이브러리(`el_main`) 안에서 `RangeError: Maximum call stack size exceeded`가 납니다.

- Chromium iOS v160(현재 Stable)을 직접 빌드해 iOS 시뮬레이터에서 재현했습니다. 자세한 결과는 아래 "시뮬레이터 확인 결과"에 있습니다.
- Playwright WebKit 재현 스크립트도 있습니다. 같은 주입 방식을 흉내 내서 Chromium을 빌드하지 않고도 재현할 수 있습니다.

## 원인 (코드 + 시뮬레이터 확인)

- iOS의 `TranslateController::InjectTranslateScript`와 `TranslateJavaScriptFeature::InjectTranslateScript`는 `TranslatePage`가 호출될 때마다 revert한 뒤 스크립트 전체를 다시 실행합니다. 이미 주입됐는지는 확인하지 않습니다.
- 데스크톱의 `components/translate/content/renderer/translate_agent.cc`(`TranslateAgent::TranslateFrame`)는 `IsTranslateLibAvailable()`가 false일 때만 스크립트를 실행합니다.
- 다시 주입되면 새 `el_main`이 첫 번째 로드 때 만든 전역 상태를 사용합니다. 스택에서도 새 스크립트(Script Element 13)가 첫 번째 `el_main`(Script Element 5)의 `Ak`/`Ck`를 호출하면서 서로를 무한히 부르는 모습이 보입니다.

처음에는 원인을 "SPA(pushState) 이동 때 재주입"으로 추정했습니다. 하지만 시뮬레이터에서 확인해 보니 **이 추정은 틀렸습니다.** 같은 문서 안에서 이동하면 언어 감지와 `TranslateManager::InitiateTranslation`까지는 다시 실행됩니다. 그러나 페이지가 이미 번역된 상태라서 `FilterIsTranslatePossible`(`IsPageTranslated()`)이 그 뒤를 막습니다. 그래서 재주입되지 않습니다.

## 시뮬레이터 확인 결과 (2026-12-30, Chromium 160.0.8195.43)

Chromium 소스에 `[TRREPRO]` 로그 5개를 넣어 빌드했습니다(`chromium/add_repro_logs.py`). 절차는 `DEVICE_CHECK.md`에 있습니다.

| # | 로그 지점 | 처음 번역 | pushState 이동 약 24회 | 원문 보기 → 다시 번역 6회 |
|---|---|---|---|---|
| 1 | `IOSLanguageDetectionTabHelper::DidFinishNavigation` | ✅ | ✅ 매번 `same_document=1` | — |
| 2 | `TranslateManager::InitiateTranslation` | ✅ `ko` | ✅ 매번 | — |
| 3 | `IOSTranslateDriver::TranslatePage` | 1회 | ❌ 0회 | ✅ 6회 (처음 번역과 같은 `seq`) |
| 4 | `TranslateJavaScriptFeature::InjectTranslateScript` | 1회 | ❌ 0회 | ✅ 6회 |
| 5 | `TranslateController::OnLoadJavascript` (`el_main` 요청) | 1회 | ❌ 0회 | ✅ 6회 |
| | Console `RangeError` | 0 | 확인 안 함 (재주입 로그 없음) | **6** |

주입은 이렇게 셉니다. 처음 번역이 1번째 주입이고, 이때는 에러가 없습니다. 그 뒤 다시 번역한 6번(2~7번째 주입)에서는 매번 `RangeError`가 났고, 모두 6회였습니다(`results/simulator/trrepro-run2-*.log`). 한 번 다시 번역할 때 나는 에러 수는 일정하지 않습니다. 아래 `window.onerror` 실행에서는 3번 다시 번역해 5회가 났습니다. pushState 열은 Web Inspector 없이 따로 실행한 결과입니다. 그 실행에서는 Console을 전혀 확인하지 않았습니다. 이동 뒤 이어서 7번 다시 번역해 모두 8번 주입됐습니다(`trrepro-run1-*.log`).

```
RangeError: Maximum call stack size exceeded.
  (anonymous) — Script Element 13:196:250
  (anonymous) — Script Element 13:199
  (anonymous) — Script Element 13:206
  Ck — Script Element 5:236:378
  Ak — Script Element 5:236
  Ck — Script Element 5:236:404
  Ak — Script Element 5:236
  ...
```

- 화면에서는 번역이 정상으로 보입니다.
- **에러가 페이지의 `window.onerror`까지 전달됩니다.** 번역 스크립트는 isolated world에서 실행되지만, 페이지(main world)에 단 `window.onerror`가 5건을 받았습니다. 처음 번역 1번과 다시 번역 3번을 하는 동안 받은 것이고, 5건 모두 `source`는 페이지 주소, `error.stack`에는 `Ck`/`Ak`가 들어 있었습니다. 그래서 사이트의 JS 에러 수집 도구에는 사이트 자체의 에러처럼 잡힙니다. WebKit의 `ScriptExecutionContext::reportException`이 world를 따지지 않고 문서의 `window`에 `error` 이벤트를 보내기 때문입니다. 자료는 `results/simulator/page-window-onerror.png`와 `trrepro-run3-window-onerror.log`에 있습니다. 확인용 핸들러는 `site/index.html`에 들어 있습니다.
- 줄 번호와 함수 이름은 Playwright 재현과 같습니다. 열 번호가 1씩 다른 것(377→378)은 도구마다 열을 세는 기준이 달라서입니다.
- 로그, 스크린샷, 로그 패치 diff, 환경 정보는 `results/simulator/`에 있습니다.
- 개인 빌드에는 Google API 키가 없어서 Translate 메뉴가 꺼져 있습니다. 실행할 때 `GOOGLE_API_KEY` 환경 변수에 아무 값이나 넣어 키 검사만 통과시켰고, 번역 자체는 정상으로 동작했습니다.

## Playwright 재현

```bash
npm install
npx playwright install webkit
node repro.mjs both 5        # once / reinject 두 시나리오 비교
NO_REVERT=1 node repro.mjs reinject 5
STACK_LINES=20 node repro.mjs reinject 5
```

- 진행 로그는 stderr, 결과 요약은 stdout으로 나갑니다.
- `translate.googleapis.com`에 실제로 접속합니다. 번역 대상은 `site/index.html`의 한국어 더미 문장뿐입니다.
- Playwright는 1.58.2로 고정했습니다. macOS 14에서는 1.59 이상이 고정(frozen) WebKit 빌드를 받는데, 이 빌드와 프로토콜이 맞지 않아 `Unknown setting: PushAPIEnabled` 에러가 납니다.
- `reinject` 시나리오는 SPA 이동 사이사이에 재주입합니다. 이 스크립트를 만들 때는 SPA 이동이 원인이라고 추정했기 때문입니다. 실제 Chrome iOS에서 재주입을 일으키는 건 이동이 아니라 "다시 번역"이지만, 주입 방식은 같아서 재현 결과도 같습니다.

### 흉내 낸 부분

| Chrome iOS (Chromium 소스) | 이 스크립트 |
|---|---|
| `translate_script.cc` `OnScriptFetchComplete`: 변수 선언 + `translate.js` + `installCallbacks` + `element.js`를 try/catch로 감싸 조립 | 같은 순서로 조립. API 키는 빈 문자열이지만 번역은 정상 동작 |
| `translate_ios.ts` `installCallbacks`: `customJavaScriptLoader`로 네이티브에 스크립트 로드 요청 | `__gCrWeb` 스텁 + `page.exposeFunction` |
| `translate_controller.mm` `OnLoadJavascript`/`OnScriptLoaded`: 네이티브에서 `el_main`을 받아 메인 프레임에서 실행 | Node에서 fetch 후 `addScriptTag`로 실행. 그래서 스택 URL이 페이지 주소로 찍힘 |
| `translate_java_script_feature.mm` `InjectTranslateScript`: revert 후 실행, 이미 주입됐는지 확인하지 않음 | 같음 (`NO_REVERT=1`이면 revert 생략) |

`vendor/translate.js`와 `vendor/translate_ios.ts`는 Chromium `main`에서 받은 원본입니다(BSD 라이선스). `translate.js`의 기준 커밋은 `20b14a5922a940f1e7b0f1491dec96b0d9b51bb0`입니다.

### 결과 (2026-12-29, WebKit 26.0 / Playwright 1.58.2)

`el_main` 버전: `translate_http.tr.en_US.zG1sT-91j`

| 시나리오 | `el_main` 로드 수 | 스택 오버플로 |
|---|---|---|
| once: 1회 주입 + SPA 이동 5회 | 1 | 0 |
| reinject: 이동마다 재주입, 5회 | 6 | 5 |
| reinject + `NO_REVERT=1`, 5회 | 6 | 5 |
| reinject, 10회 | 11 | 15 |

- 3회 연속 실행해도 결과가 같았습니다.
- Playwright에서는 재귀가 보통 스크립트 네 번째 로드부터 시작했습니다. 시뮬레이터에서는 두 번째 주입부터 났습니다. 재주입 전 revert 여부와는 관계없습니다.
- 전체 출력은 `results/sample-output.txt`에 있습니다.

```
RangeError: Maximum call stack size exceeded.
    at unknown (:196:249)
    at unknown (:199:39)
    at unknown (:206:51)
    at Ck (:236:377)
    at Ak (:236:70)
    at Ck (:236:403)
    at Ak (:236:70)
    ...
```

## 남은 것

- 실기기에서는 확인하지 않았습니다. 시뮬레이터와 Chromium 빌드로 확인했고, 남는 차이는 `DEVICE_CHECK.md` 10장에 정리했습니다.
- 실제 사용자 환경에서 "다시 번역" 말고 같은 문서에서 `TranslatePage`가 다시 불리는 다른 경로가 있는지는 확인하지 않았습니다. 대상 언어 변경, 자동 번역 설정 등이 그 후보입니다.
- 함수 이름(`Ak`/`Ck`)과 줄 번호는 `el_main` 버전에 따라 바뀝니다.
