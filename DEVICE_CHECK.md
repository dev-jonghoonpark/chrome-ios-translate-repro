# Simulator check: does Chrome iOS re-inject the translate script into the same document?

The Playwright repro (`README.md`) proved that re-injection causes the `Ak`/`Ck` infinite recursion. This document checks the remaining assumption: **"real Chrome iOS re-injects on pushState navigation"**. It does so by **building Chromium at the same version** as the shipping Chrome iOS and running it on the iOS simulator.

A person can follow it, or you can hand this file to Claude Code on another Mac and let it drive.

Written 2026-12-29. Re-check the version number on the day you run it (step 0).

> **Result of the 2026-12-30 run**: done on a v160 simulator build. pushState navigation stopped at logs `1 → 2` and did not re-inject. Scenario B (Show original → translate again) re-injected every time and threw `RangeError` (`Ak`/`Ck`). Results are in `README.md` and `results/simulator/`. Actual time: 4 minutes to fetch the source, 1 hour 30 minutes to build (Apple M2, 16 GB). The build folder was 3.2 GB.

---

## 0. Pick the version to match

To stay as close as possible to the shipping Chrome iOS, build the **current iOS Stable version tag**.

```bash
curl -s "https://chromiumdash.appspot.com/fetch_releases?channel=Stable&platform=iOS&num=1" \
  | python3 -c "import json,sys; print(json.load(sys.stdin)[0]['version'])"
# As of 2026-12-29: 160.0.8195.43
```

This value is used as `CR_TAG` below.

```bash
export CR_TAG=160.0.8195.43   # replace with the result above
```

## 1. Requirements

| Item | Requirement | Check |
|---|---|---|
| macOS | A version that can install Xcode 26 or later (macOS 15.6+; macOS 27.x is fine) | `sw_vers` |
| Xcode | **26.0 or later** (required since M142). The v160 build bots use Xcode 27-era tools → latest Xcode 27.x on Apple Silicon, Xcode 26.x on Intel (Xcode 27 is ARM-only). An iOS simulator runtime is also needed (Xcode › Settings › Components) | `xcodebuild -version`, `xcrun simctl list runtimes` |
| Disk | About **100 GB free** after installing Xcode. Estimated (not measured): ~30–40 GB for the iOS source without history + ~20–30 GB for a Release `chrome` build without symbols | `df -h /` |
| Memory | 16 GB or more (32 GB is comfortable) | |
| Node.js | 18 or later (for the repro page server) | `node -v` |
| This folder | The whole `chrome-ios-translate-repro/` (move it via a personal GitHub repo or AirDrop) | |

The path must not contain spaces. The examples below use `~/chromium`.

**Rules to save disk** (follow them to stay within 100 GB)

- Don't use `fetch --git-cache`. The cache alone takes about 30 GB.
- Don't use `setup-gn.py`. It creates four build folders and an Xcode project. Create a single folder with `gn gen` as in step 5.
- Build only the `chrome` target. `gn_all` also builds the tests and is several times larger.
- Keep `symbol_level = 0`.
- Stop if `df -h /` drops below 15 GB during the process. A full disk makes the build fail with misleading errors.

Spotlight indexing the build folder slows the build a lot. Add `~/chromium` under System Settings › Spotlight › Search Privacy.

## 2. Install depot_tools

```bash
mkdir -p ~/chromium && cd ~/chromium
git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git
export PATH="$HOME/chromium/depot_tools:$HOME/chromium/depot_tools/python-bin:$PATH"
gclient help > /dev/null   # on first run depot_tools downloads its own tools (there is no --version option)
```

To use it in new terminals too, add the `export` line to `~/.zprofile`.

## 3. Fetch the source (pinned to the Stable tag, no history)

`fetch ios` checks out `main`, so write a `.gclient` pinned to the tag yourself.

```bash
mkdir -p ~/chromium/ios && cd ~/chromium/ios
cat > .gclient <<EOF
solutions = [
  {
    "name": "src",
    "url": "https://chromium.googlesource.com/chromium/src.git@refs/tags/${CR_TAG}",
    "managed": False,
    "custom_deps": {},
    "custom_vars": {},
  },
]
target_os = ["ios"]
target_os_only = True
EOF

gclient sync --no-history -D     # 1–3 hours depending on the network
cd src && git log -1 --oneline   # check that this is the tag commit
```

## 4. Apply the log patch

This adds `[TRREPRO]` logs at five points on the re-injection path. Function behavior is unchanged.

| # | Location | Meaning |
|---|---|---|
| 1 | `IOSLanguageDetectionTabHelper::DidFinishNavigation` | Navigation detected (`same_document=1` means pushState) |
| 2 | `TranslateManager::InitiateTranslation` | Decides whether to start translation after language detection |
| 3 | `IOSTranslateDriver::TranslatePage` | Runs the translation |
| 4 | `TranslateJavaScriptFeature::InjectTranslateScript` | **Injects the translate script** |
| 5 | `TranslateController::OnLoadJavascript` | **Requests the `el_main` download** |

```bash
python3 /path/to/chrome-ios-translate-repro/chromium/add_repro_logs.py ~/chromium/ios/src --check   # preview
python3 /path/to/chrome-ios-translate-repro/chromium/add_repro_logs.py ~/chromium/ios/src
cd ~/chromium/ios/src && git diff --stat   # check that only 5 files changed
```

If you get "function not found", the function was renamed in that version. Find the function with the same role in that file and add the log by hand. To undo, run `git checkout -- components/`.

## 5. Build (Release, simulator)

Build **Release (`is_debug=false`)** to stay close to the shipping build. A Debug build may stop somewhere else first because of DCHECKs.

```bash
cd ~/chromium/ios/src
gn gen out/Release-iphonesimulator --args='
  target_os = "ios"
  target_environment = "simulator"
  target_cpu = "arm64"
  is_debug = false
  is_component_build = false
  dcheck_always_on = false
  symbol_level = 0
  enable_remoting = false
  ios_enable_code_signing = false
'
autoninja -C out/Release-iphonesimulator chrome   # first build takes hours
ls out/Release-iphonesimulator/Chromium.app
```

- On an Intel Mac, change to `target_cpu = "x64"`.
- If `gn gen` fails because of an argument, fix or remove only the argument named in the error and retry. As a last resort you can use `ios/build/tools/setup-gn.py`. In that case add `symbol_level = 0` to `out/Release-iphonesimulator/args.gn` and build only that folder. Don't build the other folders it creates (`out/Debug-*`, `out/Release-iphoneos`); unbuilt, they take almost no space.

## 6. Run on the simulator (while watching logs)

```bash
# Prepare the simulator. Keep the device language as English (the default). The page must be Korean for translation to be offered.
xcrun simctl list devices available | grep -i iphone
xcrun simctl boot "iPhone 18 Pro"      # any device name from the list
open -a Simulator 2>/dev/null || open /Applications/Xcode.app/Contents/Applications/DeviceHub.app
#  └ Xcode 27 has no Simulator.app; DeviceHub.app takes its place.

APP=~/chromium/ios/src/out/Release-iphonesimulator/Chromium.app
BUNDLE_ID=$(plutil -extract CFBundleIdentifier raw "$APP/Info.plist")
xcrun simctl install booted "$APP"

# GOOGLE_API_KEY: personal builds have no API key, so the Translate menu is disabled.
#   Any value passes the key check (HasAPIKeyConfigured), and translation itself works.
#   simctl passes environment variables prefixed with SIMCTL_CHILD_ to the app.
# --stderr: LOG(ERROR) output goes to this file. --console-pty disconnects right after launch when run in the background.
SIMCTL_CHILD_GOOGLE_API_KEY=dummy xcrun simctl launch --terminate-running-process \
  --stderr=$HOME/chromium/trrepro.log booted "$BUNDLE_ID"
tail -f ~/chromium/trrepro.log | grep --line-buffered TRREPRO
```

- You can also read the system log: `xcrun simctl spawn booted log show --last 10m --style compact --predicate 'category == "chromium_logging"'`
- **Don't use `xcrun simctl openurl`.** It opens the default browser, Safari. If you see `◀ Chromium` at the top left of the status bar, you are in Safari. Safari has its own translation, which is easy to confuse. Type the URL into Chromium's address bar instead.

Start the repro page server in another terminal.

```bash
cd /path/to/chrome-ios-translate-repro && node serve.mjs 8080
```

## 7. Connect Web Inspector

1. In Chromium on the simulator, turn on **Settings › Content Settings › Web Inspector** and relaunch the app. The menu location may differ between versions. This toggle enables `web_view.inspectable` (`ios/web/web_state/web_view_internal_creation_util.mm`).
2. In Mac Safari › Settings › Advanced, turn on "Show features for web developers".
3. Open Safari › Develop › (simulator name) › the `localhost` page.
4. Turn on "Preserve Log" in the Network tab, and keep the Console tab open too.

If you can't find the toggle, use a **temporary diagnostic patch**: make `ChromeWebClient::EnableWebInspector` always return `true` and rebuild. It doesn't affect translation, but note in your results that you used it.

## 8. Procedure

1. Open `http://localhost:8080/` in Chromium. It is a Korean page titled "안녕하세요".
2. Turn on translation: pick English from the translate icon in the address bar or `⋯` › "Translate". The title should change to "Hello".
3. Record once here: the `[TRREPRO]` logs and the number of `el_main` requests in the Network tab (JS whose URL contains `translate_http`).
4. Click the top links (상품 목록 → 장바구니 → 홈) **slowly**, navigating **6 times or more**. Wait 2–3 seconds after each.
5. Record:
   - The order of `[TRREPRO]` logs for each navigation
   - The number of `el_main` requests
   - Any `RangeError: Maximum call stack size exceeded` in the Console and its stack (function names such as `Ak`/`Ck`, line and column numbers)
6. **Control**: open the same page in a new tab and navigate the same way **without** turning on translation. Logs 4–5 should not appear.
7. **Scenario B: translate again in the same document**: open the page in a new tab and, without navigating, repeat "translate → Show original → translate again" **5 times or more**, waiting 2–3 seconds each time. Record the same items as in step 5.
   - Why this scenario: `TranslateManager::FilterIsTranslatePossible` doesn't start a translation when `IsPageTranslated()` is `true`, and `LanguageState` isn't reset on same-document navigations. So pushState navigation (step 4) may stop at log 2. Desktop (`translate_agent.cc`) checks for a previous injection with `IsTranslateLibAvailable()`, but iOS's `TranslateController::InjectTranslateScript` has no such check. So if `TranslatePage` is called again in the same document, the script is expected to be re-injected too.

## 9. Interpreting results

| Observation | Conclusion |
|---|---|
| Each navigation logs `1(same_document=1) → 2 → 3 → 4 → 5`, `el_main` is re-requested once per navigation, and `RangeError` appears from the 3rd–4th navigation on | **Hypothesis confirmed.** Replace "not confirmed" in the issue draft with this result |
| `1` is logged but nothing from `2` on | The language detection result doesn't reach `InitiateTranslation` (e.g. `notranslate`, detection failure) |
| `1 → 2` are logged but nothing from `3` on | A filter such as `FilterIsTranslatePossible` (already translated) stops it → not the pushState path. Decide from scenario B |
| Scenario B logs `3 → 4 → 5` every time, `el_main` is requested repeatedly, `RangeError` appears | **Same-document re-injection confirmed.** The cause is the missing "already injected" check in the iOS injection step (unlike desktop) |
| `2` and `3` are logged but not `4` | Blocked in the driver. Check conditions such as `IsPageValid` |
| `4` is logged but no `RangeError` | Re-injection confirmed. The recursion conditions (count, timing) need more work. Try 10+ navigations |
| The initial translation itself fails | Environment problem (see section 10). The hypothesis can't be judged |

## 10. Remaining differences from shipping Chrome iOS (include these in your results)

| Difference | Impact | Mitigation |
|---|---|---|
| Branding: Chromium, without Google-internal code (`ios_internal`) | The translate path is in open source, so the impact is expected to be small | None |
| No server experiment config (Finch/field trials) | Only feature flag defaults apply | If a translate-related feature difference is suspected, enable it with `--enable-features=...` and compare |
| No Google API key | The element library translates with an empty key (confirmed in Playwright). Other Google service calls may fail | If needed, [set up API keys](https://www.chromium.org/developers/how-tos/api-keys) and add them to `args.gn` |
| Language detection model | Official builds download the model from a server. If a local build can't, detection results may differ | Check that `page_lang` in log `2` is `ko` |
| Simulator, not a physical device | WebKit is the same for the same iOS version. Only performance and timing differ | Use the runtime for the latest iOS version with the most users |
| Log patch | Only adds logs; behavior unchanged | Attach the `git diff` to your results |

## 11. Artifacts to keep

- The `[TRREPRO]` lines extracted from `~/chromium/trrepro.log` (or `log stream` output)
- A Network tab screenshot (repeated `el_main` requests)
- The full `RangeError` stack from the Console
- `git -C ~/chromium/ios/src diff` (the log patch)
- Environment: macOS, Xcode, simulator device and iOS version, `CR_TAG`

Put these results in the crbug issue as the "confirmed code path" and attach the logs.
