#!/usr/bin/env python3
"""Insert [TRREPRO] LOG(ERROR) lines at the top of the iOS translate functions
involved in the suspected re-injection path.

Usage:  python3 add_repro_logs.py <chromium src dir>      # apply
        python3 add_repro_logs.py <chromium src dir> --check   # dry run

Idempotent (skips files that already contain the marker). Each log is inserted
right after the opening brace of the named function, so it survives small
signature changes between milestones. Revert with `git checkout -- <files>`.
"""
import re
import sys
from pathlib import Path

MARK = "[TRREPRO]"

# (file, "Class::Function", log statement body)
POINTS = [
    (
        "components/language/ios/browser/ios_language_detection_tab_helper.mm",
        "IOSLanguageDetectionTabHelper::DidFinishNavigation",
        'LOG(ERROR) << "[TRREPRO] 1 LanguageDetection DidFinishNavigation same_document="\n'
        '             << navigation_context->IsSameDocument() << " url=" << navigation_context->GetUrl();',
    ),
    (
        "components/translate/core/browser/translate_manager.cc",
        "TranslateManager::InitiateTranslation",
        'LOG(ERROR) << "[TRREPRO] 2 TranslateManager::InitiateTranslation page_lang=" << page_lang;',
    ),
    (
        "components/translate/ios/browser/ios_translate_driver.mm",
        "IOSTranslateDriver::TranslatePage",
        'LOG(ERROR) << "[TRREPRO] 3 IOSTranslateDriver::TranslatePage seq=" << page_seq_no;',
    ),
    (
        "components/translate/ios/browser/translate_java_script_feature.mm",
        "TranslateJavaScriptFeature::InjectTranslateScript",
        'LOG(ERROR) << "[TRREPRO] 4 InjectTranslateScript bytes=" << script.size();',
    ),
    (
        # Only exists in newer milestones (native el_main loader).
        "components/translate/ios/browser/translate_controller.mm",
        "TranslateController::OnLoadJavascript",
        'LOG(ERROR) << "[TRREPRO] 5 OnLoadJavascript (el_main fetch requested)";',
    ),
]


def insert_after_brace(text: str, qualified: str, stmt: str) -> str | None:
    m = re.search(r"\n[^\n;]*\b" + re.escape(qualified) + r"\(", text)
    if not m:
        return None
    brace = text.index("{", m.end())
    nl = text.index("\n", brace)
    return text[: nl + 1] + "  " + stmt + "\n" + text[nl + 1 :]


def main() -> None:
    src = Path(sys.argv[1]).expanduser()
    check = "--check" in sys.argv
    by_file: dict[str, list[tuple[str, str]]] = {}
    for rel, fn, stmt in POINTS:
        by_file.setdefault(rel, []).append((fn, stmt))

    for rel, items in by_file.items():
        path = src / rel
        if not path.exists():
            print(f"missing file: {rel}")
            continue
        text = path.read_text()
        if MARK in text:
            print(f"skip (already patched): {rel}")
            continue
        for fn, stmt in items:
            new = insert_after_brace(text, fn, stmt)
            if new is None:
                print(f"function not found (ok on older milestones): {fn}")
                continue
            text = new
            print(f"{'would patch' if check else 'patched'}: {fn}")
        if MARK not in text:
            continue
        if '"base/logging.h"' not in text:
            first = min(i for i in (text.find("#include"), text.find("#import")) if i >= 0)
            text = text[:first] + '#include "base/logging.h"\n' + text[first:]
        if not check:
            path.write_text(text)


if __name__ == "__main__":
    main()
