"""應用程式的版號寫在七個地方，發版那筆要一起改；這裡逐處比對。

讀者各不相同：設定頁「關於」讀 package.json，「系統診斷」讀 sidecar 的 APP_VERSION，漏改其中一處就同時顯示
兩個版號，發版流程沒有別的地方擋。安裝檔名讀 tauri.conf.json，漏改要等打 tag、四個平台編完，
scripts/release_assets.py 比對 tag 時才擋下。Cargo.toml 的版號 app 不讀（tauri.conf.json 有寫就以它為準），
兩個 lock 裡本專案自己的那一筆跟著宣告檔改；這幾處一併比對，發版那筆才不會只改一半。

CHANGELOG 也在發版那筆收成新段落、補上比較連結，所以最上面一個已發佈的段落與連結都要對上目前的版號。
比較連結的範圍寫錯時照樣打得開（GitHub 比的是別的範圍），點開之前看不出來。
CHANGELOG 這三條的失敗訊息只列出各邊寫了什麼、出處在哪，不寫「應該是」：錯的也可能是拿來對照的那一邊
（tauri.conf.json 或段落標題）。
"""

import json
import re
import tomllib
from pathlib import Path
from typing import Any

from constants import APP_VERSION

REPO = Path(__file__).resolve().parents[2]
# 已發佈的段落；[Unreleased] 不符合
RELEASED_HEADING = re.compile(r"^## \[(\d+\.\d+\.\d+)\]", re.MULTILINE)


def _json(relative: str) -> Any:
    return json.loads((REPO / relative).read_text(encoding="utf-8"))


def _toml(relative: str) -> Any:
    return tomllib.loads((REPO / relative).read_text(encoding="utf-8"))


# CHANGELOG 的檢查以它為準：安裝檔名與 tag 比對都讀它。沒寫時是 None，由第一條列出來，不在收集測試時就中斷
VERSION = _json("src-tauri/tauri.conf.json").get("version")
CHANGELOG = (REPO / "CHANGELOG.md").read_text(encoding="utf-8")


def _version_spots() -> dict[str, str | None]:
    """發版時要改的每一處，對到它現在寫的版號。"""
    package_lock = _json("package-lock.json")
    return {
        "package.json": _json("package.json")["version"],
        "package-lock.json 的 version": package_lock["version"],
        'package-lock.json 的 packages[""]': package_lock["packages"][""]["version"],
        "src-tauri/tauri.conf.json": VERSION,
        "src-tauri/Cargo.toml": _toml("src-tauri/Cargo.toml")["package"]["version"],
        # 找不到這一筆時顯示 None，跟其他處一起列出來
        "src-tauri/Cargo.lock 的 starscope": next(
            (p["version"] for p in _toml("src-tauri/Cargo.lock")["package"] if p["name"] == "starscope"), None
        ),
        "sidecar/constants.py 的 APP_VERSION": APP_VERSION,
    }


def _compare_range(label: str) -> str:
    """CHANGELOG 裡 `[label]: .../compare/<範圍>` 連結的範圍；找不到這種寫法的連結時回一段說明，供失敗訊息使用。"""
    match = re.search(rf"^\[{re.escape(label)}\]: \S+/compare/(\S+)$", CHANGELOG, re.MULTILINE)
    return match.group(1) if match else f"（找不到 [{label}]: …/compare/… 這種寫法的連結）"


def test_every_spot_holds_the_same_version():
    spots = _version_spots()
    assert len(set(spots.values())) == 1, "\n".join(f"{where}: {version}" for where, version in spots.items())


def test_the_latest_changelog_section_is_the_current_version():
    latest = RELEASED_HEADING.findall(CHANGELOG)[0]
    assert latest == VERSION, f"CHANGELOG 最上面一個 `## [x.y.z]` 標題是 {latest}，tauri.conf.json 的版號是 {VERSION}"


def test_the_unreleased_link_compares_from_the_current_version():
    actual = _compare_range("Unreleased")
    assert actual == f"v{VERSION}...HEAD", f"[Unreleased] 連結比的是 {actual}，tauri.conf.json 的版號是 {VERSION}"


def test_the_current_version_link_compares_from_the_previous_release():
    released = RELEASED_HEADING.findall(CHANGELOG)
    assert VERSION in released, f"CHANGELOG 沒有 [{VERSION}] 段落（tauri.conf.json 的版號）"
    previous = released[released.index(VERSION) + 1]
    actual = _compare_range(VERSION)
    assert actual == f"v{previous}...v{VERSION}", (
        f"[{VERSION}] 連結比的是 {actual}，CHANGELOG 裡 {VERSION} 的下一個已發佈段落是 {previous}"
    )
