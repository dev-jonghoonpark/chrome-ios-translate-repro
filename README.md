# Chrome iOS 번역 재주입 → `Ak`/`Ck` 무한 재귀 재현

Chrome for iOS가 Google 번역 스크립트를 페이지에 주입하는 방식을 Chromium 소스 그대로 흉내 내서, 최소 SPA에서 `RangeError: Maximum call stack size exceeded`를 재현합니다.

## 실행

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

## 흉내 낸 부분

| Chrome iOS (Chromium 소스) | 이 스크립트 |
|---|---|
| `translate_script.cc` `OnScriptFetchComplete`: 변수 선언 + `translate.js` + `installCallbacks` + `element.js`를 try/catch로 감싸 조립 | 같은 순서로 조립. API 키는 빈 문자열이지만 번역은 정상 동작 |
| `translate_ios.ts` `installCallbacks`: `customJavaScriptLoader`로 네이티브에 스크립트 로드 요청 | `__gCrWeb` 스텁 + `page.exposeFunction` |
| `translate_controller.mm` `OnLoadJavascript`/`OnScriptLoaded`: 네이티브에서 `el_main`을 받아 메인 프레임에서 실행 | Node에서 fetch 후 `addScriptTag`로 실행. 그래서 스택 URL이 페이지 주소로 찍힘 |
| `translate_java_script_feature.mm` `InjectTranslateScript`: revert 후 실행 | 같음 (`NO_REVERT=1`이면 revert 생략) |
| (추정) SPA 이동 → `IOSLanguageDetectionTabHelper::DidFinishNavigation`의 같은 문서 분기 → 언어 재감지 → 자동 번역 → 재주입 | `reinject` 시나리오에서 이동할 때마다 재주입 |

`vendor/translate.js`와 `vendor/translate_ios.ts`는 Chromium `main`에서 받은 원본입니다(BSD 라이선스). `translate.js`의 기준 커밋은 `20b14a5922a940f1e7b0f1491dec96b0d9b51bb0`입니다.

## 결과 (2026-12-29, WebKit 26.0 / Playwright 1.58.2)

`el_main` 버전: `translate_http.tr.en_US.zG1sT-91j`

| 시나리오 | `el_main` 로드 수 | 스택 오버플로 |
|---|---|---|
| once: 1회 주입 + SPA 이동 5회 | 1 | 0 |
| reinject: 이동마다 재주입, 5회 | 6 | 5 |
| reinject + `NO_REVERT=1`, 5회 | 6 | 5 |
| reinject, 10회 | 11 | 15 |

- 3회 연속 실행해도 결과가 같았습니다.
- 재귀는 보통 세 번째 이동(스크립트 네 번째 로드)부터 시작합니다. 재주입 전 revert 여부와는 관계없습니다.
- 스택 줄·열 번호가 실제 Chrome iOS 사용자 환경에서 보고되는 스택과 같습니다. 전체 출력은 `results/sample-output.txt`에 있습니다.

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

## 아직 확인하지 못한 것

- **실제 Chrome iOS가 pushState 이동 때 번역 스크립트를 다시 주입하는지.** 실기기가 없어서 확인하지 못했습니다. 코드에서 확인한 건 같은 문서 이동 때 언어 감지를 다시 돌린다는 데까지입니다. 그 뒤 `TranslateManager`가 `IOSTranslateDriver::TranslatePage`까지 가는지는 끝까지 추적하지 않았습니다.
- 함수 이름(`Ak`/`Ck`)과 줄 번호는 `el_main` 버전에 따라 바뀝니다.
