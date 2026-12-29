# Chrome iOS translate re-injection → `Ak`/`Ck` infinite recursion repro

When Chrome for iOS translates the same document again, it re-injects the whole Google Translate script. One example is "Show original" followed by translating again. After the second injection, the Google Translate library (`el_main`) throws `RangeError: Maximum call stack size exceeded`.

- Reproduced on the iOS simulator with a local build of Chromium iOS v160 (current Stable). See "Simulator results" below.
- A Playwright WebKit repro script is also included. It mimics the same injection flow, so you can reproduce the error without building Chromium.

Upstream issue: https://issues.chromium.org/issues/546919943

## Cause (code + simulator)

- On iOS, `TranslateController::InjectTranslateScript` and `TranslateJavaScriptFeature::InjectTranslateScript` revert and then re-execute the whole script every time `TranslatePage` is called. They do not check whether the script was already injected.
- On desktop, `components/translate/content/renderer/translate_agent.cc` (`TranslateAgent::TranslateFrame`) executes the script only when `IsTranslateLibAvailable()` is false.
- After re-injection, the new `el_main` runs into global state created by the first load. The stack shows the new script (Script Element 13) calling `Ak`/`Ck` from the first `el_main` (Script Element 5), which then call each other without end.

At first I assumed the trigger was "re-injection on SPA (pushState) navigation". The simulator showed **that assumption was wrong.** A same-document navigation does re-run language detection and `TranslateManager::InitiateTranslation`. But because the page is already translated, `FilterIsTranslatePossible` (`IsPageTranslated()`) stops it there, so nothing is re-injected.

## Simulator results (2026-12-30, Chromium 160.0.8195.43)

I built Chromium with five `[TRREPRO]` log lines added (`chromium/add_repro_logs.py`). The procedure is in `DEVICE_CHECK.md`.

| # | Log point | Initial translate | ~24 pushState navigations | 6 × Show original → translate again |
|---|---|---|---|---|
| 1 | `IOSLanguageDetectionTabHelper::DidFinishNavigation` | ✅ | ✅ every time, `same_document=1` | — |
| 2 | `TranslateManager::InitiateTranslation` | ✅ `ko` | ✅ every time | — |
| 3 | `IOSTranslateDriver::TranslatePage` | 1 | ❌ 0 | ✅ 6 (same `seq` as the initial translate) |
| 4 | `TranslateJavaScriptFeature::InjectTranslateScript` | 1 | ❌ 0 | ✅ 6 |
| 5 | `TranslateController::OnLoadJavascript` (`el_main` fetch) | 1 | ❌ 0 | ✅ 6 |
| | Console `RangeError` | 0 | not captured (no re-injection logged) | **6** |

How injections are counted: the initial translate is injection #1 and throws no error. Each of the 6 re-translations that followed (injections #2–#7) threw a `RangeError`, 6 in total (`results/simulator/trrepro-run2-*.log`). The number of errors per re-translation is not fixed, and not every error arrives right after an injection. The pushState column comes from a separate run without Web Inspector. The console was not checked at all in that run. In it, 7 re-translations after the navigations produced 8 injections in total (`trrepro-run1-*.log`).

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

- The page still looks correctly translated.
- A `window.onerror` handler on the page also received this error, with the page URL as `source` (`results/simulator/page-window-onerror.png`, `trrepro-run3-window-onerror.log`). The handler is in `site/index.html`.
- Line numbers and function names match the Playwright repro. Column numbers differ by 1 (377→378) because the tools count columns differently.
- Logs, screenshots, the log patch diff, and environment details are in `results/simulator/`.
- Personal builds have no Google API key, so the Translate menu is disabled. I set the `GOOGLE_API_KEY` environment variable to an arbitrary value at launch just to pass the key check. Translation itself worked normally.

## Playwright repro

```bash
npm install
npx playwright install webkit
node repro.mjs both 5        # compare the once / reinject scenarios
NO_REVERT=1 node repro.mjs reinject 5
STACK_LINES=20 node repro.mjs reinject 5
```

- Progress goes to stderr, and the result summary goes to stdout.
- It connects to the real `translate.googleapis.com`. The only text translated is the Korean dummy text in `site/index.html`.
- Playwright is pinned to 1.58.2. On macOS 14, 1.59+ downloads a frozen WebKit build whose protocol doesn't match, which fails with `Unknown setting: PushAPIEnabled`.
- The `reinject` scenario re-injects between SPA navigations, because when I wrote the script I assumed SPA navigation was the cause. In real Chrome iOS the trigger is "translate again", not navigation, but the injection flow is the same, so the result is the same.

### What is mimicked

| Chrome iOS (Chromium source) | This script |
|---|---|
| `translate_script.cc` `OnScriptFetchComplete`: assembles variable declarations + `translate.js` + `installCallbacks` + `element.js`, wrapped in try/catch | Assembled in the same order. The API key is an empty string, but translation works |
| `translate_ios.ts` `installCallbacks`: asks native code to load scripts via `customJavaScriptLoader` | `__gCrWeb` stub + `page.exposeFunction` |
| `translate_controller.mm` `OnLoadJavascript`/`OnScriptLoaded`: native code fetches `el_main` and runs it in the main frame | Fetched in Node and run with `addScriptTag`, so the stack URL is the page URL |
| `translate_java_script_feature.mm` `InjectTranslateScript`: reverts, then executes, without checking for a previous injection | Same (`NO_REVERT=1` skips the revert) |

`vendor/translate.js` and `vendor/translate_ios.ts` are unmodified copies from Chromium `main` (BSD license). `translate.js` is from commit `20b14a5922a940f1e7b0f1491dec96b0d9b51bb0`.

### Results (2026-12-29, WebKit 26.0 / Playwright 1.58.2)

`el_main` version: `translate_http.tr.en_US.zG1sT-91j`

| Scenario | `el_main` loads | Stack overflows |
|---|---|---|
| once: 1 injection + 5 SPA navigations | 1 | 0 |
| reinject: re-inject on every navigation, 5× | 6 | 5 |
| reinject + `NO_REVERT=1`, 5× | 6 | 5 |
| reinject, 10× | 11 | 15 |

- Three consecutive runs gave the same results.
- In Playwright, the recursion usually started at the fourth script load. On the simulator it started at the second injection. In this Playwright repro, the recursion also occurred with the revert skipped (`NO_REVERT=1`). That differs from the desktop repro in comment #9 of the upstream issue, and I have not checked why.
- Full output is in `results/sample-output.txt`.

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

## Open items

- Not checked on a physical device. Verified on the simulator and a Chromium build; the remaining differences are listed in section 10 of `DEVICE_CHECK.md`.
- I did not check whether, in real-world use, any path other than "translate again" calls `TranslatePage` again in the same document. Candidates include changing the target language and auto-translate settings.
- Function names (`Ak`/`Ck`) and line numbers change with each `el_main` version.
