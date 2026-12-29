# 시뮬레이터 확인 지시서: Chrome iOS가 SPA 이동 때 번역 스크립트를 다시 주입하는가

Playwright 재현(`README.md`)에서는 "재주입되면 `Ak`/`Ck` 무한 재귀가 난다"까지 증명했습니다. 이 문서에서는 남은 가정인 **"실제 Chrome iOS가 pushState 이동 때 재주입한다"**를 확인합니다. 배포 중인 Chrome iOS와 **같은 버전의 Chromium을 직접 빌드**해서 iOS 시뮬레이터로 돌립니다.

사람이 따라 해도 되고, 다른 Mac의 Claude Code에 이 파일을 주고 진행시켜도 됩니다.

작성일 2026-12-29. 버전 번호는 진행하는 날 기준으로 다시 확인하세요(0단계).

---

## 0. 맞출 버전 정하기

배포 중인 Chrome iOS와 최대한 같아야 하므로 **현재 iOS Stable 버전 태그**로 빌드합니다.

```bash
curl -s "https://chromiumdash.appspot.com/fetch_releases?channel=Stable&platform=iOS&num=1" \
  | python3 -c "import json,sys; print(json.load(sys.stdin)[0]['version'])"
# 2026-12-29 기준: 160.0.8195.43
```

아래에서는 이 값을 `CR_TAG`로 씁니다.

```bash
export CR_TAG=160.0.8195.43   # 위 결과로 바꾸기
```

## 1. 준비물

| 항목 | 요구 사항 | 확인 명령 |
|---|---|---|
| macOS | Xcode 26 이상을 설치할 수 있는 버전 (macOS 15.6 이상, macOS 27.x면 충분) | `sw_vers` |
| Xcode | **26.0 이상** (M142부터 강제). v160 빌드 봇은 Xcode 27 시대 도구를 씀 → Apple Silicon이면 최신 Xcode 27.x, Intel이면 Xcode 26.x (Xcode 27은 ARM 전용). iOS 시뮬레이터 런타임도 필요 (Xcode › Settings › Components) | `xcodebuild -version`, `xcrun simctl list runtimes` |
| 디스크 | 여유 **100GB 정도** (Xcode 설치 후 기준). 히스토리 없는 iOS 소스 약 30~40GB + 심볼 없는 Release `chrome` 빌드 약 20~30GB로 추정, 실측 아님 | `df -h /` |
| 메모리 | 16GB 이상 (32GB면 여유) | |
| Node.js | 18 이상 (재현 페이지 서버용) | `node -v` |
| 이 폴더 | `chrome-ios-translate-repro/` 전체 (개인 GitHub 레포나 AirDrop으로 옮기기) | |

경로에 공백이 없어야 합니다. 아래 예시는 `~/chromium`을 씁니다.

**디스크를 아끼는 규칙** (100GB 안에서 끝내려면 꼭 지키기)

- `fetch --git-cache`를 쓰지 않습니다. 캐시만 약 30GB를 따로 씁니다.
- `setup-gn.py`를 쓰지 않습니다. 빌드 폴더 4개와 Xcode 프로젝트를 만듭니다. 5장처럼 `gn gen`으로 폴더 하나만 만듭니다.
- 빌드 타깃은 `chrome`만 씁니다. `gn_all`은 테스트까지 빌드해서 몇 배로 커집니다.
- `symbol_level = 0`을 유지합니다.
- 진행 중에 `df -h /`가 15GB 아래로 내려가면 멈춥니다. 디스크가 가득 차면 빌드가 엉뚱한 에러로 실패합니다.

Spotlight가 빌드 폴더를 인덱싱하면 빌드가 크게 느려집니다. System Settings › Spotlight › Search Privacy에 `~/chromium`을 추가해 두세요.

## 2. depot_tools 설치

```bash
mkdir -p ~/chromium && cd ~/chromium
git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git
export PATH="$HOME/chromium/depot_tools:$HOME/chromium/depot_tools/python-bin:$PATH"
gclient --version   # 처음 실행 때 depot_tools가 자체 도구를 내려받음
```

새 터미널에서도 쓰려면 이 `export` 줄을 `~/.zprofile`에 추가합니다.

## 3. 소스 받기 (Stable 태그 고정, 히스토리 없이)

`fetch ios`는 `main`을 받기 때문에, 태그를 고정한 `.gclient`를 직접 만듭니다.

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

gclient sync --no-history -D     # 네트워크에 따라 1~3시간
cd src && git log -1 --oneline   # 태그 커밋인지 확인
```

## 4. 로그 패치 적용

재주입 경로의 다섯 지점에 `[TRREPRO]` 로그를 넣습니다. 함수 동작은 바꾸지 않습니다.

| # | 위치 | 의미 |
|---|---|---|
| 1 | `IOSLanguageDetectionTabHelper::DidFinishNavigation` | 이동 감지 (`same_document=1`이면 pushState) |
| 2 | `TranslateManager::InitiateTranslation` | 언어 감지 후 번역 시작 판단 |
| 3 | `IOSTranslateDriver::TranslatePage` | 번역 실행 |
| 4 | `TranslateJavaScriptFeature::InjectTranslateScript` | **번역 스크립트 주입** |
| 5 | `TranslateController::OnLoadJavascript` | **`el_main` 다운로드 요청** |

```bash
python3 /path/to/chrome-ios-translate-repro/chromium/add_repro_logs.py ~/chromium/ios/src --check   # 미리 보기
python3 /path/to/chrome-ios-translate-repro/chromium/add_repro_logs.py ~/chromium/ios/src
cd ~/chromium/ios/src && git diff --stat   # 5개 파일만 바뀌었는지 확인
```

"function not found"가 나오면 그 버전에서 함수 이름이 바뀐 것입니다. 해당 파일에서 같은 역할을 하는 함수를 찾아 직접 넣으세요. 되돌릴 때는 `git checkout -- components/`입니다.

## 5. 빌드 (Release, 시뮬레이터)

배포판과 최대한 가깝게 **Release(`is_debug=false`)**로 빌드합니다. Debug 빌드는 DCHECK 때문에 다른 곳에서 먼저 멈출 수 있습니다.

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
autoninja -C out/Release-iphonesimulator chrome   # 첫 빌드 수 시간
ls out/Release-iphonesimulator/Chromium.app
```

- Intel Mac이라면 `target_cpu = "x64"`로 바꿉니다.
- `gn gen`이 인자 문제로 실패하면 에러 메시지에 나온 인자만 고치거나 빼고 다시 시도하세요. 최후 수단으로 `ios/build/tools/setup-gn.py`를 쓸 수 있습니다. 이때는 `out/Release-iphonesimulator/args.gn`에 `symbol_level = 0`을 추가하고, 그 폴더만 빌드하세요. 함께 생기는 나머지 폴더(`out/Debug-*`, `out/Release-iphoneos`)는 빌드하지 않습니다. 빌드하지 않으면 거의 용량을 차지하지 않습니다.

## 6. 시뮬레이터 실행 (로그를 보면서)

```bash
# 시뮬레이터 준비. 기기 언어는 영어(기본값) 그대로 둡니다. 페이지가 한국어여야 번역이 제안됩니다.
xcrun simctl list devices available | grep -i iphone
xcrun simctl boot "iPhone 17"          # 목록에 있는 기기 이름 아무거나
open -a Simulator

# 설치 후 stdout/stderr를 붙여서 실행
APP=~/chromium/ios/src/out/Release-iphonesimulator/Chromium.app
BUNDLE_ID=$(plutil -extract CFBundleIdentifier raw "$APP/Info.plist")
xcrun simctl install booted "$APP"
xcrun simctl launch --console-pty --terminate-running-process booted "$BUNDLE_ID" 2>&1 \
  | tee ~/chromium/trrepro.log | grep --line-buffered TRREPRO
```

`--console-pty`로 `[TRREPRO]` 로그가 보이지 않으면 다른 터미널에서 시스템 로그를 봅니다.

```bash
xcrun simctl spawn booted log stream --level debug --predicate 'eventMessage CONTAINS "TRREPRO"'
```

재현 페이지 서버는 또 다른 터미널에서 띄웁니다.

```bash
cd /path/to/chrome-ios-translate-repro && node serve.mjs 8080
```

## 7. Web Inspector 연결

1. 시뮬레이터의 Chromium에서 **Settings › Content Settings › Web Inspector**를 켜고 앱을 다시 실행합니다. 메뉴 위치는 버전마다 다를 수 있습니다. 이 토글이 `web_view.inspectable`을 켭니다(`ios/web/web_state/web_view_internal_creation_util.mm`).
2. Mac Safari › Settings › Advanced에서 "Show features for web developers"를 켭니다.
3. Safari › Develop › (시뮬레이터 이름) › `localhost` 페이지를 엽니다.
4. Network 탭에서 "Preserve Log"를 켜고, Console 탭도 열어 둡니다.

토글을 찾을 수 없으면 **진단용 임시 패치**를 씁니다. `ChromeWebClient::EnableWebInspector`가 항상 `true`를 반환하게 바꾸고 다시 빌드합니다. 번역 동작에는 영향이 없지만, 결과를 정리할 때 이 패치를 썼다고 적어 두세요.

## 8. 확인 절차

1. Chromium에서 `http://localhost:8080/`을 엽니다. 제목이 "안녕하세요"인 한국어 페이지입니다.
2. 번역을 켭니다. 주소창의 번역 아이콘이나 `⋯` 메뉴의 "Translate"에서 English를 고릅니다. 제목이 "Hello"로 바뀌면 됩니다.
3. 여기서 한 번 기록합니다. `[TRREPRO]` 로그, Network 탭의 `el_main` 요청 수(`translate_http`가 들어간 JS)를 남깁니다.
4. 상단 링크(상품 목록 → 장바구니 → 홈)를 **천천히** 눌러 **6번 이상** 이동합니다. 이동마다 2~3초씩 기다리세요.
5. 다음을 기록합니다.
   - 이동마다 나오는 `[TRREPRO]` 로그 순서
   - `el_main` 요청 횟수
   - Console의 `RangeError: Maximum call stack size exceeded`와 그 스택(`Ak`/`Ck` 같은 함수 이름, 줄·열 번호)
6. **대조군**: 새 탭에서 같은 페이지를 열고, 번역을 켜지 **않은** 채 똑같이 이동합니다. 4~5번 로그가 없어야 정상입니다.

## 9. 결과 판정

| 관찰 | 결론 |
|---|---|
| 이동마다 `1(same_document=1) → 2 → 3 → 4 → 5`가 찍히고, `el_main`이 이동 수만큼 다시 요청되고, 3~4번째 이동부터 `RangeError` | **가설 확정.** 이슈 초안의 "확인하지 못함"을 이 결과로 바꿉니다 |
| `1`은 찍히는데 `2` 이후가 없음 | 언어 감지 후 자동 번역으로 이어지지 않음 → 이 경로는 아님. 다른 재주입 원인을 찾아야 함 |
| `2`, `3`은 찍히지만 `4`가 없음 | 드라이버 단에서 막힘. `IsPageValid` 등 조건을 확인 |
| `4`는 찍히지만 `RangeError`가 없음 | 재주입은 확정. 재귀 조건(횟수, 타이밍)을 더 봐야 함. 10번 이상 이동해 보기 |
| 처음 번역 자체가 안 됨 | 환경 문제(10장 참고). 가설 판단 불가 |

## 10. 배포 Chrome iOS와 남는 차이 (결과에 같이 적을 것)

| 차이 | 영향 | 줄이는 방법 |
|---|---|---|
| 브랜드: Chromium이고 Google 내부 코드(`ios_internal`)가 없음 | 번역 경로는 오픈소스 쪽에 있어서 영향이 작을 것으로 봄 | 없음 |
| 서버 실험 설정(Finch/field trial)이 없음 | 기능 플래그 기본값만 적용됨 | 번역 관련 기능 차이가 의심되면 `--enable-features=...`로 켜서 비교 |
| Google API 키 없음 | element 라이브러리는 빈 키로도 번역됨(Playwright에서 확인). 다른 Google 서비스 호출은 실패할 수 있음 | 필요하면 [API 키 설정](https://www.chromium.org/developers/how-tos/api-keys) 후 `args.gn`에 추가 |
| 언어 감지 모델 | 공식 빌드는 서버에서 모델을 받음. 로컬 빌드에서 못 받으면 감지 결과가 다를 수 있음 | 로그 `2`의 `page_lang`이 `ko`인지 확인 |
| 실기기가 아닌 시뮬레이터 | WebKit은 같은 iOS 버전이면 동일. 성능·타이밍만 다름 | 사용자가 많은 최신 iOS 버전의 런타임 사용 |
| 로그 패치 | 로그만 추가하고 동작은 그대로 | `git diff`를 결과에 첨부 |

## 11. 남길 결과물

- `~/chromium/trrepro.log` (또는 `log stream` 출력)에서 `[TRREPRO]` 줄만 뽑은 것
- Network 탭 스크린샷 (`el_main` 반복 요청)
- Console의 `RangeError` 스택 전체
- `git -C ~/chromium/ios/src diff` (로그 패치)
- 환경 정보: macOS, Xcode, 시뮬레이터 기기와 iOS 버전, `CR_TAG`

이 결과를 crbug 이슈에 "확인된 코드 경로"로 적고 로그를 첨부하면 됩니다.
