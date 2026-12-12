"""push 前擋下要送出的 commit 裡新增的 GitHub token：.husky/pre-push 呼叫 scripts/check-staged-secrets.sh --pre-push。

cherry-pick、rebase、快轉 merge 都不經過 pre-commit 與 pre-merge-commit；被合併那邊先加 token、之後又刪掉時，
pre-merge-commit 比的 merge 結果裡也沒有 token。不管哪一種，加了 token 的那個 commit 在 push 時照樣會送出去。
在臨時 repo 裡把 hooksPath 指到複製進去的 .husky、拿另一個臨時的 bare repo 當遠端，真的跑 git push 讓 git 呼叫 hook。
git 給 hook 的 PATH 最前面是 git 自己的 exec-path（裡面也有 git），放在 PATH 前面的假 git 輪不到：模擬 git 出錯的幾條改成直接跑腳本、
自己餵 stdin。token 在執行期才組出來，理由同 test_check_staged_secrets。
"""

import os
import re
import shutil
import subprocess
import tempfile
from collections.abc import Callable
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "check-staged-secrets.sh"
REAL_GIT = shutil.which("git")
TOKEN = "gho" + "_" + ("Ab1" * 30)[:36]
FINE_GRAINED_TOKEN = "github" + "_pat_" + ("Ab1" * 10)[:22] + "_" + ("Cd2" * 30)[:59]
TOKEN_LINE = f"token = {TOKEN}\n"
ZERO = "0" * 40

STARTED = "🔍 檢查要送出的 commit 有沒有 GitHub token"
PASSED = "✅ 敏感資料檢查通過"
BLOCKED = "❌ 錯誤：這次要送出的 commit 裡有疑似 GitHub token"
FAILED = "❌ 錯誤：檢查要送出的 commit 時出錯"
NOT_A_COMMIT = "❌ 錯誤：下列要推的 ref 指向的不是 commit"
UNREADABLE = "❌ 錯誤：看不懂 git 給的這一行"
UNKNOWN_FILES = "找不出是哪個檔"
NAME_IS_A_TOKEN = "（檔名本身疑似 token，不印出）"
REWRITTEN = "問到的可能不是推送的目的地"
NOT_ASKED = "git ls-remote 問不到目的地現在有哪些 ref"
# 列出的每一行是「縮排、commit id、兩個空白、檔名」
LISTED_LINE = re.compile(r"^   ([0-9a-f]{7,40})  (.+)$")

Files = dict[str, str | bytes | None]
Listing = list[tuple[str, str]]


def _env(**extra: str) -> dict[str, str]:
    # 外層若是在 git hook 裡跑，GIT_DIR 等會讓指令跑到外層 repo；使用者的全域、系統設定也不能影響結果
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    env.update(extra)
    return env


def _git(cwd: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["git", *args], cwd=cwd, check=check, capture_output=True, text=True, env=_env())


def _rev(repo: Path, rev: str) -> str:
    return _git(repo, "rev-parse", "--verify", rev).stdout.strip()


def _remote(repo: Path) -> Path:
    return repo.parent / "remote.git"


def _remote_rev(repo: Path, ref: str) -> str:
    return _git(_remote(repo), "rev-parse", "-q", "--verify", ref, check=False).stdout.strip()


def _write(repo: Path, files: Files) -> None:
    for name, content in files.items():
        path = repo / name
        if content is None:
            path.unlink()
        elif isinstance(content, bytes):
            path.write_bytes(content)
        else:
            path.write_text(content, encoding="utf-8")


def _commit(repo: Path, message: str, files: Files) -> str:
    """寫檔、整個工作目錄 add 起來提交，回傳 commit id。不經過 hook：模擬別處做的、或用 --no-verify 提交的"""
    _write(repo, files)
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "--no-verify", "-m", message)
    return _rev(repo, "HEAD")


def _configure(work: Path) -> None:
    """測試用的提交者、不簽章、hooksPath 指到 work 裡的 .husky，不吃外面的 excludes 與 attributes"""
    with (work / ".git" / "config").open("a", encoding="utf-8") as config:
        config.write(
            "[user]\n\temail = test@example.com\n\tname = test\n[commit]\n\tgpgsign = false\n"
            f"[core]\n\thooksPath = {work / '.husky'}\n\texcludesFile = {os.devnull}\n\tattributesFile = {os.devnull}\n"
        )


def _new_repo(tmp_path: Path, *init_args: str) -> Path:
    work = tmp_path / "work"
    _git(tmp_path, "init", "-q", "--bare", *init_args, str(tmp_path / "remote.git"))
    _git(tmp_path, "init", "-q", "-b", "main", *init_args, str(work))
    (work / "scripts").mkdir()
    shutil.copy2(SCRIPT, work / "scripts")
    hooks = work / ".husky"
    hooks.mkdir()
    for hook in (REPO_ROOT / ".husky").iterdir():
        if hook.is_file():
            shutil.copy2(hook, hooks)
    _configure(work)
    with (work / ".git" / "config").open("a", encoding="utf-8") as config:
        config.write(f'[remote "origin"]\n\turl = {tmp_path / "remote.git"}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n')
    _commit(work, "base", {"base.txt": "base\n"})
    _git(work, "push", "-q", "--no-verify", "origin", "main")
    return work


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    return _new_repo(tmp_path)


def _push(
    repo: Path, *args: str, locale: str | None = None, extra_env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    # 腳本的暫存檔裡就是要送出的 diff（含 token）：每次給一個空的 TMPDIR，跑完（擋下或放行）都要是空的
    scratch = Path(tempfile.mkdtemp())
    env = _env(TMPDIR=str(scratch), **(extra_env or {}))
    if locale:
        env["LC_ALL"] = locale
    try:
        result = subprocess.run(["git", "push", *args], cwd=repo, capture_output=True, text=True, env=env)
        leftovers = sorted(p.name for p in scratch.iterdir())
    finally:
        shutil.rmtree(scratch)
    assert not leftovers, f"留下了暫存檔：{leftovers}"
    return result


def _output(result: subprocess.CompletedProcess[str]) -> str:
    return result.stdout + result.stderr


def _listed(repo: Path, output: str) -> Listing:
    """列出的「commit、檔名」；commit 換成完整的 id，順便確認印的是這個 repo 裡真的 commit"""
    pairs = [match.groups() for line in output.splitlines() if (match := LISTED_LINE.match(line))]
    return sorted((_rev(repo, f"{short}^{{commit}}"), name) for short, name in pairs)


def _assert_passed(result: subprocess.CompletedProcess[str]) -> None:
    output = _output(result)
    assert result.returncode == 0, output
    # 確認 hook 真的跑了：hook 不在或沒被呼叫時，push 一樣成功
    assert STARTED in output
    assert PASSED in output
    assert FAILED not in output


def _assert_blocked(repo: Path, result: subprocess.CompletedProcess[str], expected: Listing) -> None:
    output = _output(result)
    assert result.returncode != 0, output
    assert BLOCKED in output
    assert PASSED not in output
    # 擋下的理由要對：是找到 token，不是檢查出錯或 ref 不是 commit
    assert FAILED not in output
    assert NOT_A_COMMIT not in output
    # 命中的那行就是 token 本身：印出來等於再外洩一次
    assert TOKEN not in output
    assert FINE_GRAINED_TOKEN not in output
    # 只列加了 token 的那幾個 commit 與檔：照說明去改的就是列出來的
    assert _listed(repo, output) == sorted(expected)


def test_blocks_a_new_branch_that_adds_a_token(repo: Path):
    _git(repo, "switch", "-q", "-c", "feature")
    # token 也在 commit 標題裡：列的時候只印 commit id 與檔名，標題照印的話會印出 token
    leak = _commit(repo, f"add {TOKEN}", {"leak.txt": TOKEN_LINE})

    result = _push(repo, "origin", "feature")

    _assert_blocked(repo, result, [(leak, "leak.txt")])
    assert _remote_rev(repo, "refs/heads/feature") == ""
    # 說明怎麼處理：改寫還沒推的歷史（新分支沒有 upstream，git rebase -i 要給基準）；已經推到別處的話先撤銷 token
    output = _output(result)
    assert "git rebase -i <列出的 commit>^" in output
    # 一次推好幾個分支時，最早的那個可能在別的分支上：照著在目前的分支上 rebase 會把別的分支的 commit 帶進來
    assert "同一個分支上列出好幾個時用最早的那個，不同分支的各自改" in output
    assert "git rebase -i --root" in output
    assert "--rebase-merges" in output
    assert "先到 GitHub 撤銷那個 token" in output


def test_a_push_without_tokens_goes_through(repo: Path):
    clean = _commit(repo, "notes", {"notes.txt": "nothing secret\n"})

    _assert_passed(_push(repo, "origin", "main"))
    assert _remote_rev(repo, "refs/heads/main") == clean


def test_blocks_a_token_brought_in_by_cherry_pick(repo: Path):
    _git(repo, "switch", "-q", "-c", "leaky")
    _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")
    _commit(repo, "main work", {"work.txt": "work\n"})
    picked = _git(repo, "cherry-pick", "leaky", check=False)
    assert picked.returncode == 0, "前提：cherry-pick 不經過 pre-commit"

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(_rev(repo, "HEAD"), "leak.txt")])


def test_blocks_a_token_brought_in_by_rebase(repo: Path):
    _git(repo, "switch", "-q", "-c", "leaky")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")
    _commit(repo, "main work", {"work.txt": "work\n"})
    rebased = _git(repo, "rebase", "-q", "leaky", check=False)
    assert rebased.returncode == 0, "前提：rebase 不經過 pre-commit"

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(leak, "leak.txt")])


def test_blocks_a_token_brought_in_by_a_fast_forward_merge(repo: Path):
    _git(repo, "switch", "-q", "-c", "leaky")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")
    merged = _git(repo, "merge", "-q", "--ff-only", "leaky", check=False)
    assert merged.returncode == 0, "前提：快轉 merge 一支 hook 都不跑"

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(leak, "leak.txt")])


def test_blocks_a_token_that_a_later_commit_removed(repo: Path):
    # 兩個一起 push：刪掉 token 的那個 commit 沒問題，加 token 的那個照樣送出去
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _commit(repo, "remove", {"leak.txt": None})

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(leak, "leak.txt")])


def test_blocks_a_token_that_the_merged_branch_added_and_removed(repo: Path):
    # merge 結果裡沒有 token，pre-merge-commit 放行；被合併那邊加 token 的 commit 在 push 時照樣送出去
    _git(repo, "switch", "-q", "-c", "side")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _commit(repo, "remove", {"leak.txt": None})
    _git(repo, "switch", "-q", "main")
    _commit(repo, "main side", {"main-side.txt": "main side\n"})
    merged = _git(repo, "merge", "--no-edit", "side", check=False)
    assert merged.returncode == 0, "前提：merge 結果沒有 token，pre-merge-commit 放行"
    assert PASSED in _output(merged), "前提：pre-merge-commit 有跑"

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(leak, "leak.txt")])


def test_lists_the_merged_commit_not_the_merge_commit_that_brought_it_in(repo: Path):
    # merge commit 本身沒有多加 token（token 是被合併那邊的 commit 加的）：叫人改 merge commit 是改錯地方
    _git(repo, "switch", "-q", "-c", "side")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")
    _commit(repo, "main side", {"main-side.txt": "main side\n"})
    _git(repo, "merge", "-q", "--no-edit", "--no-verify", "side")

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(leak, "leak.txt")])


def _token_then_renamed(repo: Path) -> Listing:
    # 使用者關掉了改名偵測：沒有 -M 的話改名那個 commit 整份算新增，也會被列出來
    _git(repo, "config", "diff.renames", "false")
    added = _commit(repo, "token", {"old.txt": TOKEN_LINE})
    _git(repo, "mv", "old.txt", "leak.txt")
    _git(repo, "commit", "-q", "--no-verify", "-m", "rename")
    return [(added, "old.txt")]


def _renamed_a_file_holding_a_token_next_to_a_new_token(repo: Path) -> Listing:
    # 同一個 commit 改名了原本就有 token 的檔（順手多改一行）、又在別的檔加了 token：只列新加的那個檔。
    # 逐檔看的時候新舊路徑要一起給 git 才配得成對，只給新路徑的話整份算新增，改名的檔也會被列出來
    _git(repo, "config", "diff.renames", "false")
    body = "".join(f"line {i:02d} of the original file\n" for i in range(20))
    first = _commit(repo, "token", {"old.txt": body + TOKEN_LINE})
    _git(repo, "mv", "old.txt", "new.txt")
    second = _commit(repo, "rename", {"new.txt": body + TOKEN_LINE + "more\n", "fresh.txt": TOKEN_LINE})
    return [(first, "old.txt"), (second, "fresh.txt")]


def _renamed_first_then_a_new_token(repo: Path) -> Listing:
    # 檔名清單的第一筆是改名（R100 a.txt b.txt，排在 c.txt 前面）：清單前面混進別的東西的話，從第一筆起整個錯位
    body = "".join(f"line {i:02d} of a\n" for i in range(10))
    _commit(repo, "a", {"a.txt": body})
    _git(repo, "mv", "a.txt", "b.txt")
    added = _commit(repo, "rename and token", {"c.txt": TOKEN_LINE})
    return [(added, "c.txt")]


def _token_in_a_file_with_nul_then_an_unrelated_commit(repo: Path) -> Listing:
    blob = _commit(repo, "blob", {"blob.bin": b"a\0b\n" + TOKEN_LINE.encode()})
    _commit(repo, "cfg", {"cfg.txt": "weight_decay = 1\n"})
    return [(blob, "blob.bin")]


def _token_after_nul_on_the_same_line(repo: Path) -> Listing:
    # SQLite、pickle 這類 binary 檔的 token 前面幾乎一定有 NUL、中間沒有換行
    db = _commit(repo, "db", {"data.db": b"SQLite format 3\x00\x10\x00\x05" + TOKEN.encode() + b"\x00\x00"})
    return [(db, "data.db")]


def _token_in_a_file_marked_binary(repo: Path) -> Listing:
    _commit(repo, ".gitattributes", {".gitattributes": "secret.dat binary\n"})
    secret = _commit(repo, "secret", {"secret.dat": TOKEN_LINE})
    return [(secret, "secret.dat")]


def _token_in_a_file_with_textconv(repo: Path) -> Listing:
    _git(repo, "config", "diff.hide.textconv", "sh -c 'echo hidden'")
    _commit(repo, ".gitattributes", {".gitattributes": "*.enc diff=hide\n"})
    secret = _commit(repo, "secret", {"s.enc": TOKEN_LINE})
    return [(secret, "s.enc")]


def _token_with_an_external_diff_tool(repo: Path) -> Listing:
    _git(repo, "config", "diff.external", "true")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    return [(leak, "leak.txt")]


def _token_with_color_always(repo: Path) -> Listing:
    _git(repo, "config", "color.ui", "always")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    return [(leak, "leak.txt")]


def _fine_grained_token(repo: Path) -> Listing:
    pat = _commit(repo, "pat", {"pat.txt": f"token = {FINE_GRAINED_TOKEN}\n"})
    return [(pat, "pat.txt")]


def _big5_on_the_token_line(repo: Path) -> Listing:
    big5 = _commit(repo, "big5", {"big5.txt": "備註".encode("big5") + f" token = {TOKEN}\n".encode()})
    return [(big5, "big5.txt")]


def _file_names_that_need_care(repo: Path) -> Listing:
    # 非 ASCII 與含空白的檔名照原樣列；以 : 開頭的是 pathspec magic、含 [ ] 的是萬用字元，逐檔看的時候要當字面路徑
    names = _commit(repo, "names", {"筆記.txt": TOKEN_LINE, "my notes.txt": TOKEN_LINE, ":magic.txt": TOKEN_LINE,
                                    "a.txt": TOKEN_LINE, "[ab].txt": "nothing here\n"})
    return [(names, "筆記.txt"), (names, "my notes.txt"), (names, ":magic.txt"), (names, "a.txt")]


@pytest.mark.parametrize(
    "setup",
    [_token_then_renamed, _renamed_a_file_holding_a_token_next_to_a_new_token, _renamed_first_then_a_new_token,
     _token_in_a_file_with_nul_then_an_unrelated_commit, _token_after_nul_on_the_same_line,
     _token_in_a_file_marked_binary, _token_in_a_file_with_textconv, _token_with_an_external_diff_tool,
     _token_with_color_always, _fine_grained_token, _big5_on_the_token_line, _file_names_that_need_care],
    ids=["renamed-after-the-token", "renamed-next-to-a-new-token", "renamed-first", "file-with-nul",
         "after-nul-same-line", "binary-attribute", "textconv", "external-diff", "color-always", "fine-grained",
         "big5-on-the-token-line", "file-names"],
)
def test_lists_exactly_the_commits_and_files_that_add_a_token(repo: Path, setup: Callable[[Path], Listing]):
    # pre-commit 擋得到的形狀，push 時也要擋、而且只列加 token 的 commit 與檔。
    # 使用者的終端機是 UTF-8 locale：token 跟無效 UTF-8 位元組同一行時，在那底下比 regex 會比不到
    expected = setup(repo)

    result = _push(repo, "origin", "main", locale="C.UTF-8")

    _assert_blocked(repo, result, expected)


def test_lists_a_merge_commit_that_added_the_token_itself(repo: Path):
    _git(repo, "switch", "-q", "-c", "side")
    _commit(repo, "side", {"side.txt": "side\n"})
    _git(repo, "switch", "-q", "main")
    _commit(repo, "main side", {"main-side.txt": "main side\n"})
    _git(repo, "merge", "-q", "--no-ff", "--no-commit", "side")
    merge = _commit(repo, "merge side", {"leak.txt": TOKEN_LINE})

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(merge, "leak.txt")])


def test_a_merge_commit_that_kept_both_sides_of_a_conflict_is_not_listed(repo: Path):
    # 解衝突時兩邊都留下：token 是 side 的 commit 加的。照預設的 dense-combined 看，從 side 來的 token 行也是 + 開頭
    _commit(repo, "c.txt", {"c.txt": "x\n"})
    _git(repo, "switch", "-q", "-c", "side")
    side = _commit(repo, "side token", {"c.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")
    _commit(repo, "main A", {"c.txt": "A\n"})
    assert _git(repo, "merge", "-q", "side", check=False).returncode != 0, "前提：要有衝突"
    _commit(repo, "merge side", {"c.txt": "A\n" + TOKEN_LINE})

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(side, "c.txt")])


def test_lists_the_file_of_a_merge_commit_that_took_the_token_side_of_a_binary_conflict(repo: Path):
    # binary 檔衝突時 git 自動 merge 留的是目前分支的版本，改用對方含 token 的版本也算這個 merge commit 新增的
    # （多列一個，加 token 的那個 commit 照樣列得出來）。逐檔看的時候也要照 remerge-diff 列檔：預設的 dense-combined
    # 只列跟每個 parent 都不同的檔，跟對方一樣的這個檔不在裡面
    _commit(repo, "bin", {"bin.dat": b"x\0\n"})
    _git(repo, "switch", "-q", "-c", "side")
    theirs = b"x\0" + TOKEN_LINE.encode()
    side = _commit(repo, "side token", {"bin.dat": theirs})
    _git(repo, "switch", "-q", "main")
    _commit(repo, "main bin", {"bin.dat": b"y\0\n"})
    assert _git(repo, "merge", "-q", "side", check=False).returncode != 0, "前提：要有衝突"
    merge = _commit(repo, "merge side", {"bin.dat": theirs})

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(side, "bin.dat"), (merge, "bin.dat")])


def _octopus(repo: Path, own: Files) -> tuple[str, str]:
    """main 一次合併兩個分支（其中一個加了 token），回傳加 token 的 commit 與 octopus merge commit"""
    _git(repo, "switch", "-q", "-c", "clean")
    _commit(repo, "notes", {"notes.txt": "nothing secret\n"})
    _git(repo, "switch", "-q", "-c", "leaky", "main")
    leak = _commit(repo, "leaky token", {"leak.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")
    _commit(repo, "main side", {"main-side.txt": "main side\n"})
    _git(repo, "merge", "-q", "--no-ff", "--no-commit", "clean", "leaky")
    octopus = _commit(repo, "octopus", own)
    assert len(_git(repo, "show", "-s", "--format=%P", "HEAD").stdout.split()) == 3, "前提：octopus merge"
    return leak, octopus


def _octopus_adds_a_token(repo: Path) -> Files:
    return {"own.txt": TOKEN_LINE}


def _octopus_also_renames_a_file_holding_a_token(repo: Path) -> Files:
    # 同時把原本就有 token 的檔改名（使用者關掉了改名偵測）：列 octopus 的檔名時也要偵測改名，不然改名的檔整份算新增、也被列出來
    _git(repo, "config", "diff.renames", "false")
    body = "".join(f"line {i:02d} of the original file\n" for i in range(10))
    _commit(repo, "old token", {"old.txt": body + TOKEN_LINE})
    _git(repo, "push", "-q", "--no-verify", "origin", "main")
    return {"old.txt": None, "new.txt": body + TOKEN_LINE, "own.txt": TOKEN_LINE}


@pytest.mark.parametrize("own", [_octopus_adds_a_token, _octopus_also_renames_a_file_holding_a_token],
                         ids=["adds-a-token", "also-renames"])
def test_lists_an_octopus_merge_commit_only_when_it_added_the_token(repo: Path, own: Callable[[Path], Files]):
    # git 不給 octopus 做 remerge-diff：跟每個 parent 各比一次，每個都比得到新增的 token 才算它加的
    leak, octopus = _octopus(repo, own(repo))

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(leak, "leak.txt"), (octopus, "own.txt")])


def test_an_octopus_merge_commit_that_only_brought_in_a_token_is_not_listed(repo: Path):
    leak, _ = _octopus(repo, {})

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(leak, "leak.txt")])


def test_lists_a_root_commit_even_when_root_diffs_are_hidden(repo: Path):
    # 推一個沒有共同歷史的分支時，token 可能在它的 root commit 裡；使用者設了 log.showRoot=false 時 git show 不給它的 diff
    _git(repo, "config", "log.showRoot", "false")
    _git(repo, "switch", "-q", "--orphan", "orphan")  # 追蹤中的檔會一起清掉
    root = _commit(repo, "orphan root", {"leak.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")  # hook 與腳本是 main 上追蹤的檔，切到 orphan 時從工作目錄清掉了

    result = _push(repo, "origin", "orphan")

    _assert_blocked(repo, result, [(root, "leak.txt")])


@pytest.mark.skipif(shutil.which("ssh-keygen") is None, reason="要用 ssh-keygen 簽 commit")
def test_shown_signatures_do_not_change_the_listing(repo: Path, tmp_path_factory: pytest.TempPathFactory):
    # 使用者設了 log.showSignature、commit 有簽章時，git show 會多印簽章檢查的結果：混進檔名清單的話列出的檔名會錯；
    # 沒設 allowedSignersFile 時每個簽過的 commit 在 stderr 多一行 error:
    key = tmp_path_factory.mktemp("key") / "signing"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True, capture_output=True)
    _git(repo, "config", "gpg.format", "ssh")
    _git(repo, "config", "user.signingkey", str(key))
    _git(repo, "config", "commit.gpgsign", "true")
    _git(repo, "switch", "-q", "-c", "side")
    leak = _commit(repo, "side token", {"leak.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")
    _commit(repo, "main side", {"main-side.txt": "main side\n"})
    _git(repo, "merge", "-q", "--no-ff", "--no-commit", "side")
    merge = _commit(repo, "merge side", {"own.txt": TOKEN_LINE})
    _git(repo, "config", "log.showSignature", "true")
    assert _git(repo, "show", "-s", "--format=%P", "HEAD").stdout.split()[0] == "No", "前提：git show 會多印簽章檢查的結果"

    result = _push(repo, "origin", "main")

    _assert_blocked(repo, result, [(leak, "leak.txt"), (merge, "own.txt")])
    # 比設定名稱、不比 error:：翻譯版的 git 會把 error: 譯掉，設定名稱留原文
    assert "allowedSignersFile" not in _output(result)


def test_pushing_several_refs_checks_each_of_them(repo: Path):
    _commit(repo, "notes", {"notes.txt": "nothing secret\n"})
    _git(repo, "switch", "-q", "-c", "leaky")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")
    base = _remote_rev(repo, "refs/heads/main")

    result = _push(repo, "origin", "main", "leaky")

    # hook 擋下時整次 push 都不送，乾淨的 main 也沒推上去
    _assert_blocked(repo, result, [(leak, "leak.txt")])
    assert _remote_rev(repo, "refs/heads/main") == base
    assert _remote_rev(repo, "refs/heads/leaky") == ""


def test_a_commit_pushed_under_two_refs_is_listed_once(repo: Path):
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "tag", "v1")

    result = _push(repo, "origin", "main", "v1")

    _assert_blocked(repo, result, [(leak, "leak.txt")])


def test_deleting_a_branch_is_not_checked(repo: Path):
    # 刪除時 git 給的 local sha 全是 0：沒有要送出的 commit，遠端那個分支上的 token 也不是這次送的
    _git(repo, "switch", "-q", "-c", "leaky")
    _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "push", "-q", "--no-verify", "origin", "leaky")
    _git(repo, "switch", "-q", "main")

    _assert_passed(_push(repo, "origin", "--delete", "leaky"))
    assert _remote_rev(repo, "refs/heads/leaky") == ""


def _old_token_already_on_origin(repo: Path) -> str:
    """main 的歷史裡有個 token 早就清掉了、也已經在 origin 上（hook 出現之前推的，或推的時候用了 --no-verify）"""
    old = _commit(repo, "old token", {"old.txt": TOKEN_LINE})
    _commit(repo, "cleanup", {"old.txt": None})
    _git(repo, "push", "-q", "--no-verify", "origin", "main")
    return old


def test_commits_the_remote_already_has_are_not_checked_again(repo: Path):
    # 遠端已經有的 commit 擋了也沒用：token 早就送出去了，要撤銷；每次 push 都擋的話什麼都推不了
    _old_token_already_on_origin(repo)
    _git(repo, "switch", "-q", "-c", "feature")
    _commit(repo, "feature", {"feature.txt": "feature\n"})

    _assert_passed(_push(repo, "origin", "feature"))
    _git(repo, "switch", "-q", "main")
    _commit(repo, "more", {"more.txt": "more\n"})
    _assert_passed(_push(repo, "origin", "main"))


def _empty_repo(tmp_path: Path, name: str) -> Path:
    path = tmp_path / name
    _git(tmp_path, "init", "-q", "--bare", str(path))
    return path


def test_an_empty_remote_gets_the_whole_history_checked(repo: Path, tmp_path: Path):
    # 第一次推到一個新的遠端：它什麼都沒有，整段歷史都會送過去，origin 早就有的 token 也一樣
    old = _old_token_already_on_origin(repo)
    backup = _empty_repo(tmp_path, "backup.git")
    _git(repo, "remote", "add", "backup", str(backup))

    result = _push(repo, "backup", "main")

    _assert_blocked(repo, result, [(old, "old.txt")])
    assert _git(backup, "rev-parse", "-q", "--verify", "refs/heads/main", check=False).stdout == ""


def test_a_remote_moved_to_an_empty_repo_gets_the_whole_history_checked(repo: Path, tmp_path: Path):
    # set-url 換到新的空 repo（搬家、把私有的 clone 推成新的公開 repo）：refs/remotes/origin/* 還是舊 repo 的，
    # 新 repo 什麼都沒有，整段歷史都會送過去
    old = _old_token_already_on_origin(repo)
    moved = _empty_repo(tmp_path, "moved.git")
    _git(repo, "remote", "set-url", "origin", str(moved))
    assert _rev(repo, "refs/remotes/origin/main") == _rev(repo, "main"), "前提：remote-tracking ref 還在"

    _assert_blocked(repo, _push(repo, "origin", "main"), [(old, "old.txt")])


def test_a_push_url_pointing_elsewhere_gets_checked_against_where_it_pushes(repo: Path, tmp_path: Path):
    # fetch 一個 repo、push 到另一個（remote.origin.pushurl）：要看的是 push 的那個有什麼
    old = _old_token_already_on_origin(repo)
    _git(repo, "config", "remote.origin.pushurl", str(_empty_repo(tmp_path, "mirror.git")))

    _assert_blocked(repo, _push(repo, "origin", "main"), [(old, "old.txt")])


def test_a_stale_remote_tracking_ref_does_not_hide_commits(repo: Path):
    # 遠端刪了分支 x，本機的 origin/x 還在：把 x 推成新的分支 y 時，x 上的 commit 會再送一次
    _git(repo, "switch", "-q", "-c", "x")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "push", "-q", "--no-verify", "origin", "x")
    _git(_remote(repo), "update-ref", "-d", "refs/heads/x")
    assert _rev(repo, "refs/remotes/origin/x") == leak, "前提：remote-tracking ref 還在"

    result = _push(repo, "origin", "x:refs/heads/y")

    _assert_blocked(repo, result, [(leak, "leak.txt")])
    assert _remote_rev(repo, "refs/heads/y") == ""


def test_a_push_to_a_url_excludes_what_the_destination_already_has(repo: Path):
    # git push <URL> 時沒有對應的 remote-tracking ref：目的地有什麼要問目的地。
    # 新分支從 main 長出來，main 上早就推過的舊 token 不重看；新加的照樣擋
    _old_token_already_on_origin(repo)
    url = str(_remote(repo))
    _git(repo, "switch", "-q", "-c", "feature")
    _commit(repo, "feature", {"feature.txt": "feature\n"})

    result = _push(repo, url, "feature")
    _assert_passed(result)
    # 一般的 URL ls-remote 不會改寫、也問得到：問的就是目的地，兩種說明都不印
    assert REWRITTEN not in _output(result)
    assert NOT_ASKED not in _output(result)
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _assert_blocked(repo, _push(repo, url, "feature"), [(leak, "leak.txt")])


def _fetch_through_a_mirror(repo: Path, mirror: Path) -> None:
    """fetch 走鏡像、push 回正本（origin）：url.<鏡像>.insteadOf 把正本的 URL 換到鏡像，再加恆等的 pushInsteadOf。
    git 給 hook 的是正本的 URL；ls-remote 拿這個 URL 時會再套一次 insteadOf，問到的是鏡像"""
    canon = str(_remote(repo))
    _git(repo, "config", f"url.{mirror}.insteadOf", canon)
    _git(repo, "config", f"url.{canon}.pushInsteadOf", canon)
    assert _git(repo, "ls-remote", "--get-url", canon).stdout.strip() == str(mirror), "前提：ls-remote 會把 URL 換到鏡像"


@pytest.mark.parametrize("target", ["remote-name", "url"])
def test_commits_only_a_mirror_has_are_checked_when_ls_remote_would_ask_the_mirror(
    repo: Path, tmp_path: Path, target: str
):
    # 鏡像上的內部分支有個加了又刪的 token，正本沒有這個分支：把它推到正本時，鏡像有不代表正本有。
    # 不管是用遠端名稱還是用 URL 推，git 給 hook 的都是正本的 URL
    mirror = _empty_repo(tmp_path, "mirror.git")
    _git(repo, "push", "-q", "--no-verify", str(mirror), "main")
    _git(repo, "switch", "-q", "-c", "internal")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _commit(repo, "cleanup", {"leak.txt": None})
    _git(repo, "push", "-q", "--no-verify", str(mirror), "internal")
    _fetch_through_a_mirror(repo, mirror)

    result = _push(repo, "origin" if target == "remote-name" else str(_remote(repo)), "internal")

    _assert_blocked(repo, result, [(leak, "leak.txt")])
    # 說明為什麼這次要看的比較多：是 URL 會改寫，不是問不到
    assert REWRITTEN in _output(result)
    assert NOT_ASKED not in _output(result)
    assert _remote_rev(repo, "refs/heads/internal") == ""


def test_updating_a_branch_when_ls_remote_would_ask_the_mirror_checks_only_the_new_commits(repo: Path, tmp_path: Path):
    # 同樣 fetch 走鏡像，鏡像還停在 base（落後）：問不到正本有什麼，但 git 給的 remote sha 是從正本那邊拿到的，一定在正本上。
    # 更新正本既有的 main 時，main 上早就推過的舊 token 不重看；新加的照樣擋，也只列新加的
    mirror = _empty_repo(tmp_path, "mirror.git")
    _git(repo, "push", "-q", "--no-verify", str(mirror), "main")
    _old_token_already_on_origin(repo)
    _fetch_through_a_mirror(repo, mirror)
    _commit(repo, "more", {"more.txt": "more\n"})

    result = _push(repo, "origin", "main")

    _assert_passed(result)
    assert REWRITTEN in _output(result)
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _assert_blocked(repo, _push(repo, "origin", "main"), [(leak, "leak.txt")])


def test_a_branch_deleted_in_the_same_push_still_excludes_its_commits_when_ls_remote_would_ask_the_mirror(repo: Path, tmp_path: Path):
    # 同樣 fetch 走鏡像、問不到正本有什麼。同一次推送刪掉的分支，git 給的那一行也帶著它在正本上現在的位置：
    # 從它開出來的新分支只看新的 commit，它上面早就推過的舊 token 不重看
    mirror = _empty_repo(tmp_path, "mirror.git")
    _git(repo, "push", "-q", "--no-verify", str(mirror), "main")
    _git(repo, "switch", "-q", "-c", "old")
    _commit(repo, "old token", {"old.txt": TOKEN_LINE})
    _commit(repo, "cleanup", {"old.txt": None})
    _git(repo, "push", "-q", "--no-verify", "origin", "old")
    _fetch_through_a_mirror(repo, mirror)
    _git(repo, "switch", "-q", "-c", "renamed")
    _commit(repo, "more", {"more.txt": "more\n"})

    result = _push(repo, "origin", ":old", "renamed")

    _assert_passed(result)
    assert REWRITTEN in _output(result)
    assert _remote_rev(repo, "refs/heads/old") == ""

def test_a_branch_hidden_from_fetch_is_excluded_through_its_remote_sha(repo: Path):
    # 目的地設了 uploadpack.hideRefs：ls-remote（fetch 那一側）看不到這個分支，push 那一側看得到，git 給的 remote sha
    # 就是它現在的位置。更新它時，它上面早就推過的舊 token 不重看
    _git(repo, "switch", "-q", "-c", "hidden")
    _commit(repo, "old token", {"old.txt": TOKEN_LINE})
    _commit(repo, "cleanup", {"old.txt": None})
    _git(repo, "push", "-q", "--no-verify", "origin", "hidden")
    _git(_remote(repo), "config", "uploadpack.hideRefs", "refs/heads/hidden")
    assert "refs/heads/hidden" not in _git(repo, "ls-remote", "origin").stdout, "前提：ls-remote 看不到這個分支"
    _commit(repo, "more", {"more.txt": "more\n"})

    _assert_passed(_push(repo, "origin", "hidden"))


def _git_version() -> tuple[int, int]:
    found = re.search(r"(\d+)\.(\d+)", subprocess.run(["git", "--version"], capture_output=True, text=True).stdout)
    assert found, "看不懂 git --version 的輸出"
    return int(found[1]), int(found[2])


# hook 裡的 git 起 fetch 子程序時 GIT_TRACE 記的那一行（lazy fetch 是 git -c fetch.negotiationAlgorithm=noop fetch …）
STARTED_A_FETCH = re.compile(r"run_command: git( -c \S+)* fetch ")
NEEDS_GIT_NO_LAZY_FETCH = pytest.mark.skipif(
    _git_version() < (2, 45), reason="GIT_NO_LAZY_FETCH 從 git 2.45 起才有，更舊的 git 照樣 lazy fetch"
)


def _partial_clone(repo: Path, tmp_path: Path) -> Path:
    """用 --filter=blob:none 從 origin clone 一份（origin 是它的 promisor 遠端），hook 與設定同 repo"""
    remote = _remote(repo)
    _git(remote, "config", "uploadpack.allowFilter", "true")
    partial = tmp_path / "partial"
    _git(tmp_path, "clone", "-q", "-b", "main", "--filter=blob:none", f"file://{remote}", str(partial))
    _configure(partial)
    assert _git(partial, "config", "remote.origin.promisor").stdout.strip() == "true", "前提：partial clone"
    return partial


@NEEDS_GIT_NO_LAZY_FETCH
@pytest.mark.parametrize("target", ["origin", "backup"], ids=["to-the-promisor", "to-another-remote"])
def test_a_partial_clone_does_not_lazily_ask_its_promisor_for_what_the_destination_has(
    repo: Path, tmp_path: Path, target: str
):
    # --filter=blob:none clone 的 repo 裡，本機沒有的物件預設會去 promisor 遠端（origin）抓、一次一個：
    # 目的地的 ref 上千個就是上千次。目的地不是 promisor、又有 promisor 也沒有的 commit 時抓不到，還會印出 fatal:
    partial = _partial_clone(repo, tmp_path)
    # clone 之後別人推到 origin 的分支，partial 沒 fetch
    _git(repo, "switch", "-q", "-c", "theirs")
    _commit(repo, "theirs", {"theirs.txt": "theirs\n"})
    _git(repo, "push", "-q", "--no-verify", "origin", "theirs")
    # backup 不是 promisor，有 origin 也沒有的 commit
    backup = _empty_repo(tmp_path, "backup.git")
    _git(repo, "push", "-q", "--no-verify", str(backup), "main")
    _git(repo, "switch", "-q", "-c", "only-on-backup", "main")
    _commit(repo, "only on backup", {"backup.txt": "backup\n"})
    _git(repo, "push", "-q", "--no-verify", str(backup), "only-on-backup")
    _git(partial, "remote", "add", "backup", str(backup))
    _commit(partial, "notes", {"notes.txt": "nothing secret\n"})
    trace = tmp_path / "trace"

    # LC_ALL=C：翻譯版的 git 會把 fatal: 譯掉
    result = _push(partial, target, "main", locale="C", extra_env={"GIT_TRACE": str(trace)})

    _assert_passed(result)
    assert "fatal:" not in _output(result)
    assert not STARTED_A_FETCH.search(trace.read_text(encoding="utf-8", errors="replace"))


@NEEDS_GIT_NO_LAZY_FETCH
def test_a_partial_clone_still_reads_the_files_of_the_commits_it_pushes(repo: Path, tmp_path: Path):
    # 不抓只限於問本機有沒有目的地的 sha：要推的 commit 是從 promisor fetch 來的話檔案內容不在本機，比 diff 時還是要抓
    partial = _partial_clone(repo, tmp_path)
    _git(repo, "switch", "-q", "-c", "theirs")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "push", "-q", "--no-verify", "origin", "theirs")
    _git(partial, "fetch", "-q", "origin", "theirs")
    missing = _git(partial, "--no-lazy-fetch", "cat-file", "-e", f"{leak}:leak.txt", check=False)
    assert missing.returncode != 0, "前提：leak.txt 的內容不在本機"
    _git(partial, "remote", "add", "backup", str(_empty_repo(tmp_path, "backup.git")))

    _assert_blocked(partial, _push(partial, "backup", "origin/theirs:refs/heads/theirs"), [(leak, "leak.txt")])


def test_a_destination_with_many_refs_is_excluded_through_stdin(repo: Path):
    # 目的地的 ref 一個個當成 rev-list 的參數的話，上萬個 tag 會超過參數長度上限（macOS 的 ARG_MAX 是 1 MB）
    remote = _remote(repo)
    head = _rev(repo, "main")
    refs = "".join(f"{head} refs/tags/t{i:05d}\n" for i in range(50000))
    # 直接寫 packed-refs：一個個建 ref 要一分鐘以上
    (remote / "packed-refs").write_text(f"# pack-refs with: peeled fully-peeled sorted \n{refs}", encoding="utf-8")
    assert len(_git(repo, "ls-remote", "--tags", "origin").stdout.splitlines()) == 50000, "前提：目的地有上萬個 ref"
    _commit(repo, "notes", {"notes.txt": "nothing secret\n"})
    # 腳本逐一確認目的地的 sha 本機有沒有：物件沒打包的話，查同一個鬆散物件 5 萬次就要 9 秒左右
    _git(repo, "repack", "-q", "-a", "-d")

    _assert_passed(_push(repo, "origin", "main"))


def test_a_source_with_spaces_is_still_checked(repo: Path):
    # git 把 refspec 的來源原樣當成 local ref 給 hook：從左邊切欄位的話 :/fix 0 的 0 會被當成 local sha（全 0＝刪除）
    leak = _commit(repo, "fix 0 leak", {"leak.txt": TOKEN_LINE})

    _assert_blocked(repo, _push(repo, "origin", ":/fix 0:refs/heads/x"), [(leak, "leak.txt")])
    _assert_blocked(repo, _push(repo, "origin", "main^{/fix 0}:refs/heads/y"), [(leak, "leak.txt")])


def test_a_commit_hidden_by_git_replace_is_still_checked(repo: Path):
    # git replace 把加 token 的 commit 換成沒改動的版本：git push 送出去的還是原本那個
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _commit(repo, "remove", {"leak.txt": None})
    clean = _git(repo, "commit-tree", "-p", f"{leak}^", "-m", "replaced", f"{leak}^^{{tree}}").stdout.strip()
    _git(repo, "replace", leak, clean)

    _assert_blocked(repo, _push(repo, "origin", "main"), [(leak, "leak.txt")])


def test_a_file_name_that_is_a_token_is_not_printed(repo: Path):
    # 檔名也會送出去（diff 的 +++ 那行以 + 開頭，這種 commit 會被擋）；照印檔名等於印出 token
    named = _commit(repo, "name", {f"backup-{TOKEN}.txt": "nothing secret\n"})

    _assert_blocked(repo, _push(repo, "origin", "main"), [(named, NAME_IS_A_TOKEN)])


def test_works_in_a_sha256_repository(tmp_path: Path):
    # SHA-256 的 repo 裡 git 給的 sha 是 64 個字
    work = _new_repo(tmp_path, "--object-format=sha256")
    leak = _commit(work, "leak", {"leak.txt": TOKEN_LINE})
    assert len(leak) == 64, "前提：SHA-256 的 repo"

    _assert_blocked(work, _push(work, "origin", "main"), [(leak, "leak.txt")])
    _commit(work, "remove", {"leak.txt": None})
    _git(work, "push", "-q", "--no-verify", "origin", "main")
    _commit(work, "notes", {"notes.txt": "nothing secret\n"})
    _assert_passed(_push(work, "origin", "main"))


def test_force_pushing_a_rewritten_branch(repo: Path):
    # token 已經推上去（撤銷之後）改寫歷史拿掉它：force push 送出的新 commit 沒有 token，要放行
    _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "push", "-q", "--no-verify", "origin", "main")
    _git(repo, "reset", "-q", "--hard", "HEAD~1")
    _commit(repo, "clean", {"clean.txt": "clean\n"})

    _assert_passed(_push(repo, "--force", "origin", "main"))
    _git(repo, "reset", "-q", "--hard", "HEAD~1")
    again = _commit(repo, "again", {"again.txt": TOKEN_LINE})
    _assert_blocked(repo, _push(repo, "--force", "origin", "main"), [(again, "again.txt")])


def test_force_pushing_over_commits_this_clone_has_not_fetched(repo: Path, tmp_path: Path):
    # 別人推了新的 commit、自己沒 fetch：git 給的 remote sha 在本機不存在，拿它來排除的話 git 會出錯
    other = tmp_path / "other"
    _git(tmp_path, "clone", "-q", "-b", "main", str(_remote(repo)), str(other))
    _git(other, "config", "user.email", "other@example.com")
    _git(other, "config", "user.name", "other")
    _commit(other, "theirs", {"theirs.txt": "theirs\n"})
    _git(other, "push", "-q", "origin", "main")
    theirs = _rev(other, "HEAD")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})

    _assert_blocked(repo, _push(repo, "--force", "origin", "main"), [(leak, "leak.txt")])
    assert _remote_rev(repo, "refs/heads/main") == theirs
    _git(repo, "reset", "-q", "--hard", "HEAD~1")
    _commit(repo, "clean", {"clean.txt": "clean\n"})
    _assert_passed(_push(repo, "--force", "origin", "main"))


@pytest.mark.parametrize("annotated", [False, True], ids=["lightweight", "annotated"])
def test_blocks_a_tag_on_a_commit_that_adds_a_token(repo: Path, annotated: bool):
    _git(repo, "switch", "-q", "-c", "leaky")
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "switch", "-q", "main")
    _git(repo, "tag", *(["-a", "-m", "release"] if annotated else []), "v1", leak)

    _assert_blocked(repo, _push(repo, "origin", "v1"), [(leak, "leak.txt")])


def test_a_tag_on_a_commit_the_remote_already_has_goes_through(repo: Path):
    _git(repo, "tag", "-a", "-m", "release", "v0", "main")

    _assert_passed(_push(repo, "origin", "v0"))


def test_blocks_a_tag_that_does_not_point_at_a_commit(repo: Path):
    # tag 指向 tree 或 blob 時 rev-list 什麼都不給、也不出錯：看不到裡面的內容，不能當成沒有 token
    _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _git(repo, "tag", "tree-tag", "HEAD^{tree}")

    result = _push(repo, "origin", "tree-tag")

    output = _output(result)
    assert result.returncode != 0, output
    assert NOT_A_COMMIT in output
    assert "refs/tags/tree-tag" in output
    assert TOKEN not in output


def test_a_ref_name_that_is_a_token_is_not_printed(repo: Path):
    _git(repo, "tag", f"tree-{TOKEN}", "HEAD^{tree}")

    result = _push(repo, "origin", f"tree-{TOKEN}")

    output = _output(result)
    assert result.returncode != 0, output
    assert NOT_A_COMMIT in output
    assert "   （ref 名稱疑似 token，不印出；用 git for-each-ref 自己看（會印出名稱））\n" in output
    assert TOKEN not in output


@pytest.fixture
def fake_bin(tmp_path_factory: pytest.TempPathFactory) -> Callable[[str, str], Path]:
    """在 PATH 最前面放假的指令，模擬 git、grep 自己出錯（只在直接跑腳本時有效，見檔頭）"""
    bin_dir = tmp_path_factory.mktemp("fake-bin")

    def make(name: str, body: str) -> Path:
        tool = bin_dir / name
        tool.write_text("#!/bin/sh\n" + body, encoding="utf-8")
        tool.chmod(0o755)
        return bin_dir

    return make


def _run_script(repo: Path, stdin: str, *args: str, path_prefix: Path | None = None) -> subprocess.CompletedProcess[str]:
    scratch = Path(tempfile.mkdtemp())
    env = _env(TMPDIR=str(scratch))
    if path_prefix:
        env["PATH"] = f"{path_prefix}{os.pathsep}{env['PATH']}"
    try:
        result = subprocess.run(["bash", str(SCRIPT), "--pre-push", *args], cwd=repo, input=stdin,
                                capture_output=True, text=True, env=env)
        leftovers = sorted(p.name for p in scratch.iterdir())
    finally:
        shutil.rmtree(scratch)
    assert not leftovers, f"腳本留下了暫存檔：{leftovers}"
    return result


def _url(repo: Path) -> str:
    """git 推到 origin 時給 pre-push hook 的第二個參數"""
    return str(_remote(repo))


def _pushing_main(repo: Path) -> str:
    """git 推 main 到 origin 時給 pre-push hook 的那一行"""
    return f"refs/heads/main {_rev(repo, 'HEAD')} refs/heads/main {_rev(repo, 'origin/main')}\n"


def _fails_on(subcommand: str, action: str) -> str:
    return f'case " $* " in *" {subcommand} "*) {action} ;; esac\nexec "{REAL_GIT}" "$@"\n'


@pytest.mark.parametrize(
    ("tool", "body"),
    [pytest.param("git", _fails_on("rev-list", "exit 128"), id="rev-list-fails"),
     pytest.param("git", _fails_on("show", "exit 128"), id="show-fails"),
     pytest.param("git", _fails_on("--name-status", "exit 128"), id="listing-files-fails"),
     pytest.param("grep", "exit 2\n", id="grep-fails")],
)
def test_blocks_and_says_so_when_the_check_itself_fails(repo: Path, fake_bin, tool: str, body: str):
    # git 或 grep 自己出錯時要擋下並說明，不能當成「沒找到」而放行
    _commit(repo, "leak", {"leak.txt": TOKEN_LINE})

    result = _run_script(repo, _pushing_main(repo), _url(repo), path_prefix=fake_bin(tool, body))

    assert result.returncode != 0
    assert FAILED in result.stderr
    assert TOKEN not in result.stdout + result.stderr


def test_git_failing_on_a_clean_push_still_blocks(repo: Path, fake_bin):
    # 沒有 token 的 push 在 git 出錯時也一樣擋：不能因為「本來就沒有」而放行
    _commit(repo, "notes", {"notes.txt": "nothing secret\n"})

    result = _run_script(repo, _pushing_main(repo), _url(repo), path_prefix=fake_bin("git", _fails_on("show", "exit 128")))

    assert result.returncode != 0
    assert FAILED in result.stderr


def test_still_blocks_when_the_files_cannot_be_named(repo: Path, fake_bin):
    # 判斷出 commit 加了 token、逐檔列的時候卻一個都列不出來：照樣擋，說明找不出是哪個檔
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})

    result = _run_script(repo, _pushing_main(repo), _url(repo),
                         path_prefix=fake_bin("git", _fails_on("--name-status", "exit 0")))

    assert result.returncode != 0
    assert BLOCKED in result.stdout
    assert UNKNOWN_FILES in result.stdout
    assert f"   {leak[:7]}" in result.stdout
    assert "leak.txt" not in result.stdout


def test_a_push_that_only_deletes_refs_has_nothing_to_check(repo: Path):
    result = _run_script(repo, f"(delete) {ZERO} refs/heads/gone {_rev(repo, 'HEAD')}\n", _url(repo))

    assert result.returncode == 0, result.stderr
    assert result.stdout == ""


def test_the_remote_shas_still_exclude_when_the_destination_cannot_be_asked(repo: Path, tmp_path: Path):
    # ls-remote 問不到目的地有哪些 ref：只用每一行的 remote sha 排除、照樣檢查，不擋成檢查出錯。
    # 目的地早就有的舊 token 不重看，新加的照樣擋
    _old_token_already_on_origin(repo)
    _commit(repo, "notes", {"notes.txt": "nothing secret\n"})
    missing = str(tmp_path / "missing.git")

    result = _run_script(repo, _pushing_main(repo), missing)

    assert result.returncode == 0, result.stderr
    assert NOT_ASKED in result.stdout
    assert REWRITTEN not in result.stdout
    assert FAILED not in result.stderr
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    result = _run_script(repo, _pushing_main(repo), missing)
    assert result.returncode == 1, result.stderr
    assert BLOCKED in result.stdout
    assert FAILED not in result.stderr
    assert _listed(repo, result.stdout) == [(leak, "leak.txt")]


def test_a_push_only_destination_is_still_checked(repo: Path, tmp_path: Path):
    # 只開 push、不開 fetch 的目的地：hook 跑的時候 git 已經連上目的地，ls-remote 卻一定問不到。
    # 照樣用 remote sha 檢查，乾淨的放行、有 token 的擋下，不必 --no-verify 把整個檢查關掉
    destination = _empty_repo(tmp_path, "push-only.git")
    service = tmp_path / "push_only.sh"
    service.write_text(
        '#!/bin/sh\nif [ "$1" = git-receive-pack ]; then exec git receive-pack "$2"; fi\necho "refused: $1" >&2\nexit 1\n',
        encoding="utf-8",
    )
    service.chmod(0o755)
    _git(repo, "config", "protocol.ext.allow", "always")
    _git(repo, "remote", "add", "push-only", f"ext::{service} %S {destination}")
    _git(repo, "push", "-q", "--no-verify", "push-only", "main")
    assert _git(repo, "ls-remote", "push-only", check=False).returncode != 0, "前提：ls-remote 問不到這個目的地"
    _commit(repo, "notes", {"notes.txt": "nothing secret\n"})

    result = _push(repo, "push-only", "main")

    _assert_passed(result)
    assert NOT_ASKED in _output(result)
    leak = _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    _commit(repo, "cleanup", {"leak.txt": None})
    _assert_blocked(repo, _push(repo, "push-only", "main"), [(leak, "leak.txt")])


def _not_hex(sha: str) -> str:
    return sha[:-1] + "g"


def _too_short(sha: str) -> str:
    return sha[:-1]


def _too_long(sha: str) -> str:
    return sha + "0"


@pytest.mark.parametrize(
    ("side", "corrupt"),
    [pytest.param("local", _not_hex, id="local-not-hex"), pytest.param("local", _too_short, id="local-too-short"),
     pytest.param("remote", _not_hex, id="remote-not-hex"), pytest.param("remote", _too_long, id="remote-too-long")],
)
def test_blocks_a_line_it_cannot_read(repo: Path, side: str, corrupt: Callable[[str], str]):
    # git 給的 sha 一定是 40 或 64 個小寫十六進位字：不是的話就是切錯了欄位或格式變了，不能當成沒事
    _commit(repo, "leak", {"leak.txt": TOKEN_LINE})
    local, remote = _rev(repo, "HEAD"), _rev(repo, "origin/main")
    if side == "local":
        local = corrupt(local)
    else:
        remote = corrupt(remote)
    line = f"refs/heads/main {local} refs/heads/main {remote}"

    result = _run_script(repo, line + "\n", _url(repo))

    assert result.returncode == 1, result.stderr
    assert UNREADABLE in result.stdout
    assert f"   {line}\n" in result.stdout
    assert BLOCKED not in result.stdout
    assert NOT_A_COMMIT not in result.stdout
    assert FAILED not in result.stderr


def test_a_line_it_cannot_read_is_not_printed_when_it_holds_a_token(repo: Path):
    line = f"refs/heads/{TOKEN} {_not_hex(_rev(repo, 'HEAD'))} refs/heads/main {_rev(repo, 'origin/main')}"

    result = _run_script(repo, line + "\n", _url(repo))

    assert result.returncode == 1, result.stderr
    assert UNREADABLE in result.stdout
    assert "   （這一行裡有疑似 token，不印出）\n" in result.stdout
    assert TOKEN not in result.stdout + result.stderr


def test_blocks_a_line_it_cannot_read_when_the_destination_is_not_asked(repo: Path):
    # 交給腳本的是遠端名稱：ls-remote 會把它換成那個遠端的 URL，不問目的地。每一行都看不懂時，照樣說看不懂，不是檢查出錯
    line = f"refs/heads/main {_not_hex(_rev(repo, 'HEAD'))} refs/heads/main {_rev(repo, 'origin/main')}"

    result = _run_script(repo, line + "\n", "origin")

    assert result.returncode == 1, result.stderr
    assert REWRITTEN in result.stdout
    assert UNREADABLE in result.stdout
    assert FAILED not in result.stderr


def test_needs_the_push_url(repo: Path):
    # 腳本拿這個 URL 問目的地有什麼：hook 沒交過來時直接說，不拿別的代替
    result = _run_script(repo, _pushing_main(repo))

    assert result.returncode == 2
    assert "--pre-push" in result.stderr
