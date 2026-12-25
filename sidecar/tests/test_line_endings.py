"""sh 腳本與 git hook 在每個平台 checkout 出來都要是 LF（.gitattributes）。

Windows 上 core.autocrlf=true 會把沒標 eol 的文字檔轉成 CRLF；在 WSL、Linux container 這類讀同一份 checkout 的
sh 會把行尾的 \\r 當成指令的一部分而失敗。哪些檔是 sh 腳本由內容推出來（副檔名 .sh、第一行是 sh 系的 shebang，
或放在 .husky/ 第一層：husky 的 hook 可以不寫 shebang），不手列清單。
"""

import re
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
HOOK_DIR = ".husky"
SHELL_SHEBANG = re.compile(rb"#!\s*(?:/usr/bin/env\s+)?(?:\S*/)?(?:ba|z|da|k)?sh\b")


def _git(*args: str) -> str:
    return subprocess.run(["git", "-C", str(REPO), *args], check=True, capture_output=True, text=True).stdout


def _is_shell_script(name: str, first_line: bytes) -> bool:
    is_hook = name.startswith(f"{HOOK_DIR}/") and name.count("/") == 1
    return name.endswith(".sh") or is_hook or bool(SHELL_SHEBANG.match(first_line))


def _tracked_shell_scripts() -> list[str]:
    if not (REPO / ".git").exists():
        pytest.skip("不在 git 工作目錄裡（例如 git archive 的複本），沒有 ls-files 與 check-attr 可用")
    scripts = []
    for name in filter(None, _git("ls-files", "-z").split("\0")):
        path = REPO / name
        if not path.is_file():
            continue
        with path.open("rb") as file:
            first_line = file.readline()
        if _is_shell_script(name, first_line):
            scripts.append(name)
    return scripts


def test_shell_scripts_check_out_with_lf_line_endings():
    scripts = _tracked_shell_scripts()
    # 推導寫錯而清單變少時，下面的檢查會空過：先點名幾個一定要在的。這四個都有兩種認法（shebang，加上 .sh 或 .husky），
    # 兩種都壞掉這裡才會紅；只壞其中一種由下面幾條守
    assert {"start-dev.sh", "scripts/check-staged-secrets.sh", ".husky/pre-commit", ".husky/pre-merge-commit"} <= set(
        scripts
    )

    # sh 腳本用 $(cat …) 讀的版本號檔也要 LF：帶著 \r 就變成另一個字串
    checked = [*scripts, ".python-version"]
    fields = _git("check-attr", "-z", "eol", "--", *checked).split("\0")
    # -z 的輸出是「路徑、屬性、值」三個一組
    values = dict(zip(fields[0::3], fields[2::3], strict=False))
    not_lf = sorted(name for name in checked if values.get(name) != "lf")

    assert not not_lf, f".gitattributes 沒把這些檔標成 eol=lf：{not_lf}"


def test_the_shebang_pattern_tells_shell_scripts_from_others():
    assert SHELL_SHEBANG.match(b"#!/bin/sh\n")
    assert SHELL_SHEBANG.match(b"#!/usr/bin/env bash\n")
    assert SHELL_SHEBANG.match(b"#!/usr/bin/env sh\n")
    assert SHELL_SHEBANG.match(b"#!/bin/zsh\n")
    assert not SHELL_SHEBANG.match(b"#!/usr/bin/env python3\n")
    assert not SHELL_SHEBANG.match(b"#!/usr/bin/env node\n")
    assert not SHELL_SHEBANG.match(b"import os\n")


def test_hooks_without_a_shebang_still_count_as_shell_scripts():
    """husky 的 hook 可以不寫 shebang；.husky/_/ 底下是 husky 自己產生的檔，不算。"""
    assert _is_shell_script(".husky/post-merge", b"npm test\n")
    assert not _is_shell_script(".husky/_/h", b"npm test\n")
    assert not _is_shell_script("scripts/notes.txt", b"npm test\n")


def test_the_sh_extension_is_enough_without_a_shebang():
    """給別的腳本 source 的 .sh 可以不寫 shebang。現有的 .sh 都有，只靠副檔名認出來的情況由這條守住。"""
    assert _is_shell_script("scripts/env.sh", b"export A=1\n")


def test_scripts_without_the_extension_are_recognised_by_their_shebang():
    """現有的 sh 腳本都有 .sh 或在 .husky：沒有副檔名、只靠 shebang 認出來的情況由這條守住。"""
    assert _is_shell_script("scripts/release", b"#!/usr/bin/env bash\n")
    assert not _is_shell_script("scripts/tool", b"#!/usr/bin/env python3\n")
