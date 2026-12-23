"""不衝突的 git merge 直接建 merge commit，git 跑的是 pre-merge-commit、不是 pre-commit：祕密檢查也要在那裡跑。

在臨時 repo 裡把 hooksPath 指到複製進去的 .husky（husky 的 .husky/_ 包裝層只是轉呼叫同名的檔，
沒有那個檔就放行），只放 hook 與祕密檢查腳本。token 在執行期才組出來，理由同 test_check_staged_secrets。
"""

import os
import pty
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
TOKEN = "gho" + "_" + ("Ab1" * 30)[:36]
FINE_GRAINED_TOKEN = "github" + "_pat_" + ("Ab1" * 10)[:22] + "_" + ("Cd2" * 30)[:59]


def _env() -> dict[str, str]:
    # 外層若是在 git hook 裡跑，GIT_DIR 等會讓指令跑到外層 repo；使用者的全域、系統設定也不能影響結果
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    return env


def _git(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["git", *args], cwd=repo, check=check, capture_output=True, text=True, env=_env())


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    _git(tmp_path, "init", "-q", "-b", "main")
    (tmp_path / "scripts").mkdir()
    shutil.copy2(REPO_ROOT / "scripts" / "check-staged-secrets.sh", tmp_path / "scripts")
    hooks = tmp_path / ".husky"
    hooks.mkdir()
    for hook in (REPO_ROOT / ".husky").iterdir():
        if hook.is_file():
            shutil.copy2(hook, hooks)
    with (tmp_path / ".git" / "config").open("a", encoding="utf-8") as config:
        config.write(
            "[user]\n\temail = test@example.com\n\tname = test\n[commit]\n\tgpgsign = false\n"
            f"[core]\n\thooksPath = {hooks}\n\texcludesFile = {os.devnull}\n\tattributesFile = {os.devnull}\n"
        )
    (tmp_path / "base.txt").write_text("base\n", encoding="utf-8")
    _git(tmp_path, "add", "-A")
    _git(tmp_path, "commit", "-q", "--no-verify", "-m", "base")
    return tmp_path


def _commit_on(repo: Path, branch: str, name: str, text: str, *, new_branch: bool = False) -> None:
    _git(repo, "switch", "-q", *(["-c"] if new_branch else []), branch)
    (repo / name).write_text(text, encoding="utf-8")
    _git(repo, "add", name)
    # 分支那邊的 commit 不經過 hook：模擬別處做的、或用 --no-verify 提交的
    _git(repo, "commit", "-q", "--no-verify", "-m", name)


def _merge_feature(repo: Path) -> tuple[subprocess.CompletedProcess[str], str]:
    """回傳 merge 的結果與 merge 之前 main 的位置"""
    _commit_on(repo, "main", "main-side.txt", "main side\n")  # main 也往前走：不會快轉，一定要建 merge commit
    before = _git(repo, "rev-parse", "HEAD").stdout
    return _git(repo, "merge", "--no-edit", "feature", check=False), before


def _printed_command(output: str) -> str:
    commands = [line.strip() for line in output.splitlines() if "--merged-commits" in line]
    assert len(commands) == 1, output
    return commands[0]


def _commits_listed_by_the_printed_command(repo: Path, output: str, locale: str | None = None,
                                           cwd: Path | None = None) -> list[str]:
    """跑 hook 說明裡印的那行指令（不是測試另外寫一份），回傳列出的 commit 標題"""
    env = _env()
    if locale:
        env["LC_ALL"] = locale
    listed = subprocess.run(["sh", "-c", _printed_command(output)], cwd=cwd or repo, check=True, capture_output=True,
                            text=True, env=env).stdout
    return [line.split(" ", 1)[1] for line in listed.splitlines()]


def _commit_all(repo: Path, message: str) -> None:
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "--no-verify", "-m", message)


def test_a_merge_that_brings_in_a_token_is_blocked(repo: Path):
    # 分支之前的歷史裡有個 token 早就清掉了：目前分支已經有的 commit 不能列進來
    _commit_on(repo, "main", "old.txt", f"token = {TOKEN}\n")
    _commit_on(repo, "main", "old.txt", "cleaned\n")
    _commit_on(repo, "feature", "leak.txt", f"token = {TOKEN}\n", new_branch=True)

    result, before = _merge_feature(repo)

    output = result.stdout + result.stderr
    assert result.returncode != 0
    # 只有祕密檢查擋下時會印這句（merge 成功時 git 的 diffstat 也會列出 leak.txt）
    assert "❌ 錯誤：下列檔案新增的內容裡有疑似 GitHub token" in output
    assert "leak.txt" in output
    assert TOKEN not in output
    # 照 pre-commit 的「移除後重新 git add」做的話 token 還在被合併的 commit 裡：要說 merge 該怎麼處理
    assert "token 已經在被合併那邊的 commit 裡" in output
    assert "git merge --abort" in output
    assert _git(repo, "rev-parse", "HEAD").stdout == before
    # 說明裡的指令照做得到：擋下之後列得出加進 token 的 commit（在子目錄裡照貼也行），merge --abort 回得去
    (repo / "sub").mkdir()
    assert _commits_listed_by_the_printed_command(repo, output, cwd=repo / "sub") == ["leak.txt"]
    _git(repo, "merge", "--abort")
    assert not (repo / "leak.txt").exists()


def test_the_rewrite_steps_are_the_same_as_when_a_push_is_blocked():
    # 兩邊要使用者做的是同一件事：改寫還沒推的歷史。新分支沒有 upstream，git rebase -i 不給基準就跑不起來
    def steps(path: str) -> list[str]:
        lines = [line.strip() for line in (REPO_ROOT / path).read_text(encoding="utf-8").splitlines()]
        first = [i for i, line in enumerate(lines) if "git rebase -i <列出的 commit>^" in line]
        assert len(first) == 1, path
        return lines[first[0]:first[0] + 2]

    merge_steps = steps(".husky/pre-merge-commit")

    assert merge_steps == steps("scripts/check-staged-secrets.sh")
    assert "git rebase -i --root" in merge_steps[0]
    assert "--rebase-merges" in merge_steps[1]


def test_a_commit_title_that_holds_a_token_is_not_printed(repo: Path):
    # 標題沒有人擋（hook 只看改動的內容）：照印等於印出 token。說得出是哪個 commit、在哪裡看得到標題
    _commit_on(repo, "feature", "leak.txt", f"token = {TOKEN}\n", new_branch=True)
    _git(repo, "commit", "-q", "--amend", "--no-verify", "-m", f"use {TOKEN}")
    short = _git(repo, "rev-parse", "--short", "HEAD").stdout.strip()

    result, _ = _merge_feature(repo)

    output = result.stdout + result.stderr
    listed = subprocess.run(["sh", "-c", _printed_command(output)], cwd=repo, check=True, capture_output=True, text=True,
                            env=_env())
    assert listed.stdout == f"{short} （標題裡有疑似 token，不印出；用 git show -s {short} 自己看（會印出標題））\n"
    assert TOKEN not in output + listed.stderr
    assert TOKEN in _git(repo, "show", "-s", short).stdout


def _token_then_renamed_on_the_merged_branch(repo: Path) -> None:
    # 使用者關掉了改名偵測：沒有 -M 的話改名那個 commit 整份算新增，也會被列出來
    _git(repo, "config", "diff.renames", "false")
    _commit_on(repo, "feature", "old.txt", f"token = {TOKEN}\n", new_branch=True)
    _git(repo, "mv", "old.txt", "leak.txt")
    _git(repo, "commit", "-q", "--no-verify", "-m", "rename")


def _renamed_on_the_current_branch_while_the_token_went_in(repo: Path) -> None:
    (repo / "a.txt").write_text("one\ntwo\nthree\nfour\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    _git(repo, "commit", "-q", "--no-verify", "-m", "a.txt")
    _commit_on(repo, "feature", "a.txt", f"one\ntwo\nthree\nfour\ntoken = {TOKEN}\n", new_branch=True)
    _git(repo, "switch", "-q", "main")
    _git(repo, "mv", "a.txt", "b.txt")
    _git(repo, "commit", "-q", "--no-verify", "-m", "rename")


def _token_in_a_file_with_nul_then_an_unrelated_commit(repo: Path) -> None:
    # blob.bin 含 NUL，被當成 binary 跳過的話就列不出來；最後一個 commit 的 weight_decay 裡有 ght_，長得像 token 前綴
    # （gho_、ghp_…），比對太寬（gh 後面接任一個字母、又不看長度）就會誤列。只列出它的話，說明會叫人 amend 它，
    # token 留在前一個 commit
    _commit_on(repo, "feature", "blob.bin", f"a\0b\ntoken = {TOKEN}\n", new_branch=True)
    _commit_on(repo, "feature", "cfg.txt", "weight_decay = 1\n")


def _token_in_a_file_marked_binary(repo: Path) -> None:
    (repo / ".gitattributes").write_text("secret.dat binary\n", encoding="utf-8")
    _git(repo, "add", ".gitattributes")
    _git(repo, "commit", "-q", "--no-verify", "-m", ".gitattributes")
    _commit_on(repo, "feature", "secret.dat", f"token = {TOKEN}\n", new_branch=True)


def _fine_grained_token(repo: Path) -> None:
    _commit_on(repo, "feature", "pat.txt", f"token = {FINE_GRAINED_TOKEN}\n", new_branch=True)


def _big5_on_the_token_line(repo: Path) -> None:
    # token 跟 Big5 位元組在同一行，使用者的終端機是 UTF-8 locale：照樣要列得出來。腳本用 LC_ALL=C 的 grep 逐位元組比對；
    # 改用 git log -G 的話，macOS 的 git 在 UTF-8 locale 下比不到這種 token
    _git(repo, "switch", "-q", "-c", "feature")
    (repo / "big5.txt").write_bytes("備註".encode("big5") + f" token = {TOKEN}\n".encode())
    _git(repo, "add", "big5.txt")
    _git(repo, "commit", "-q", "--no-verify", "-m", "big5.txt")


def _token_in_a_file_with_textconv(repo: Path) -> None:
    (repo / ".gitattributes").write_text("*.enc diff=hide\n", encoding="utf-8")
    _git(repo, "config", "diff.hide.textconv", "sh -c 'echo hidden'")
    _git(repo, "add", ".gitattributes")
    _git(repo, "commit", "-q", "--no-verify", "-m", ".gitattributes")
    _commit_on(repo, "feature", "s.enc", f"token = {TOKEN}\n", new_branch=True)


@pytest.mark.parametrize(
    ("setup", "token_commit"),
    [(_token_then_renamed_on_the_merged_branch, "old.txt"),
     (_renamed_on_the_current_branch_while_the_token_went_in, "a.txt"),
     (_token_in_a_file_with_nul_then_an_unrelated_commit, "blob.bin"),
     (_token_in_a_file_marked_binary, "secret.dat"),
     (_token_in_a_file_with_textconv, "s.enc"),
     (_fine_grained_token, "pat.txt"),
     (_big5_on_the_token_line, "big5.txt")],
    ids=["renamed-after-the-token", "renamed-on-main", "file-with-nul", "binary-attribute", "textconv", "fine-grained",
         "big5-on-the-token-line"],
)
def test_the_printed_command_finds_only_the_token_commit(repo: Path, setup, token_commit: str):
    # 腳本擋得到的這幾種，說明印的指令都要列得出加 token 的那個 commit，而且只列它（照說明去改的就是列出來的）。
    # 說明若印一行 git log，每一種都要另外補：改名（拿 merge 結果的檔名過濾會列成改名的 commit 或列不出來）、
    # binary 檔與 textconv（git log -G 預設跳過 binary、比的是 textconv 之後的內容）、跟 token 同一行的非 UTF-8 位元組
    # （macOS 的 git 在 UTF-8 locale 下比不到）
    setup(repo)

    result, _ = _merge_feature(repo)

    assert result.returncode != 0
    listed = _commits_listed_by_the_printed_command(repo, result.stdout + result.stderr, locale="C.UTF-8")
    assert listed == [token_commit]


def test_the_printed_command_checks_every_branch_of_an_octopus_merge(repo: Path):
    # 一次合併多個分支時 MERGE_HEAD 有好幾行，token 在哪一個都要列得出來
    _commit_on(repo, "clean", "notes.txt", "nothing secret\n", new_branch=True)
    _git(repo, "switch", "-q", "main")
    _commit_on(repo, "leaky", "leak.txt", f"token = {TOKEN}\n", new_branch=True)
    _commit_on(repo, "main", "main-side.txt", "main side\n")

    result = _git(repo, "merge", "--no-edit", "clean", "leaky", check=False)

    assert result.returncode != 0
    assert _commits_listed_by_the_printed_command(repo, result.stdout + result.stderr) == ["leak.txt"]


def test_lists_a_merge_commit_that_added_the_token_itself(repo: Path):
    # 被合併那邊有個 merge commit 自己加了 token（一般 commit 都沒有）：要列出那個 merge commit
    _commit_on(repo, "side", "side.txt", "side\n", new_branch=True)
    _git(repo, "switch", "-q", "-c", "feature", "main")
    _commit_on(repo, "feature", "feature.txt", "feature\n")
    _git(repo, "merge", "-q", "--no-ff", "--no-commit", "side")
    (repo / "leak.txt").write_text(f"token = {TOKEN}\n", encoding="utf-8")
    _commit_all(repo, "merge side")

    result, _ = _merge_feature(repo)

    assert result.returncode != 0
    assert _commits_listed_by_the_printed_command(repo, result.stdout + result.stderr) == ["merge side"]
    # 列出的是 merge commit 而且不是最後一個時，git rebase -i 的清單裡沒有它，要加 --rebase-merges 才改得到
    assert "--rebase-merges" in result.stdout + result.stderr


@pytest.mark.parametrize(
    ("octopus_writes", "expected"),
    [({"own.txt": f"token = {TOKEN}\n"}, ["leaky token", "octopus"]),
     ({"own.bin": f"a\0b\ntoken = {TOKEN}\n"}, ["leaky token", "octopus"]),
     ({".gitattributes": "*.enc diff=hide\n", "own.enc": f"token = {TOKEN}\n"}, ["leaky token", "octopus"]),
     ({}, ["leaky token"]),
     ({"leak.txt": f"token = {TOKEN}\nmore\n"}, ["leaky token"]),
     ({"leak.txt": None, "moved.txt": f"token = {TOKEN}\n"}, ["leaky token"])],
    ids=["octopus-added-a-token", "octopus-added-a-token-in-a-file-with-nul", "octopus-added-a-token-in-a-textconv-file",
         "token-only-from-a-parent", "octopus-edited-next-to-a-token-from-a-parent",
         "octopus-renamed-a-file-with-a-token-from-a-parent"],
)
def test_an_octopus_merge_commit_is_listed_only_when_it_added_the_token(repo: Path,
                                                                         octopus_writes: dict[str, str | None],
                                                                         expected: list[str]):
    # 被合併那邊有個一次合併兩個分支的 merge commit（octopus）。它自己加的 token 要列得出來，含 NUL 的檔、有 textconv 的檔
    # 也要：git 不給 octopus 做 remerge-diff（只印一行警告、沒有 diff），只靠那個會漏掉。parent 帶進來的 token 是 parent 的
    # commit 加的，不能算到 octopus 頭上：octopus 在同一段多改一行、或把有 token 的檔改名（使用者關掉了改名偵測）時也不算
    _git(repo, "config", "diff.renames", "false")
    _git(repo, "config", "diff.hide.textconv", "sh -c 'echo hidden'")
    _commit_on(repo, "clean", "notes.txt", "nothing secret\n", new_branch=True)
    _git(repo, "switch", "-q", "main")
    _commit_on(repo, "leaky", "leak.txt", f"token = {TOKEN}\n", new_branch=True)
    _git(repo, "commit", "-q", "--amend", "--no-verify", "-m", "leaky token")
    _git(repo, "switch", "-q", "-c", "feature", "main")
    _commit_on(repo, "feature", "feature.txt", "feature\n")
    _git(repo, "merge", "-q", "--no-ff", "--no-commit", "clean", "leaky")
    for name, text in octopus_writes.items():
        if text is None:
            (repo / name).unlink()
        else:
            (repo / name).write_text(text, encoding="utf-8")
    _commit_all(repo, "octopus")
    assert len(_git(repo, "show", "-s", "--format=%P", "HEAD").stdout.split()) == 3, "前提：octopus merge"

    result, _ = _merge_feature(repo)

    assert result.returncode != 0
    assert sorted(_commits_listed_by_the_printed_command(repo, result.stdout + result.stderr)) == expected


def test_a_merge_commit_that_kept_both_sides_of_a_conflict_is_not_listed(repo: Path):
    # 被合併那邊解衝突時兩邊都留下：token 是 side 的 commit 加的，merge commit 沒有多加。
    # 照預設的 dense-combined 看，從 side 來的 token 行也是 + 開頭，會把這個 merge commit 列進來、叫人改錯 commit
    (repo / "c.txt").write_text("x\n", encoding="utf-8")
    _commit_all(repo, "c.txt")
    _git(repo, "switch", "-q", "-c", "side")
    (repo / "c.txt").write_text(f"token = {TOKEN}\n", encoding="utf-8")
    _commit_all(repo, "side token")
    _git(repo, "switch", "-q", "-c", "feature", "main")
    (repo / "c.txt").write_text("A\n", encoding="utf-8")
    _commit_all(repo, "feature A")
    assert _git(repo, "merge", "-q", "side", check=False).returncode != 0, "前提：要有衝突"
    (repo / "c.txt").write_text(f"A\ntoken = {TOKEN}\n", encoding="utf-8")
    _commit_all(repo, "merge side")

    result, _ = _merge_feature(repo)

    assert result.returncode != 0
    assert _commits_listed_by_the_printed_command(repo, result.stdout + result.stderr) == ["side token"]


def test_a_merge_commit_joining_two_branches_that_each_added_a_token_is_not_listed(repo: Path):
    # 兩邊的 token 都是各自的 commit 加的，merge commit 沒有多加：逐個 parent 比的話，跟一邊比都會看到另一邊的 token
    _commit_on(repo, "a", "a.txt", f"token = {TOKEN}\n", new_branch=True)
    _git(repo, "commit", "-q", "--amend", "--no-verify", "-m", "a token")
    _git(repo, "switch", "-q", "-c", "feature", "main")
    _commit_on(repo, "feature", "b.txt", f"token = {TOKEN}\n")
    _git(repo, "commit", "-q", "--amend", "--no-verify", "-m", "b token")
    _git(repo, "merge", "-q", "--no-ff", "--no-verify", "-m", "merge a", "a")

    result, _ = _merge_feature(repo)

    assert result.returncode != 0
    assert sorted(_commits_listed_by_the_printed_command(repo, result.stdout + result.stderr)) == ["a token", "b token"]


@pytest.mark.skipif(shutil.which("ssh-keygen") is None, reason="要用 ssh-keygen 簽 commit")
def test_shown_signatures_do_not_change_the_listing(repo: Path, tmp_path_factory):
    # 使用者設了 log.showSignature、commit 有簽章時，git show／git log 會多印簽章檢查的結果：混進 parent 清單的話
    # 一般的 merge commit 會被當成 octopus、拿 No、signature 這些字去 git diff 而整個中止；混進輸出的話多一行不是 commit 的；
    # 沒設 allowedSignersFile 時每個簽過的 commit 在 stderr 多一行 error:
    key = tmp_path_factory.mktemp("key") / "signing"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True, capture_output=True)
    _git(repo, "config", "gpg.format", "ssh")
    _git(repo, "config", "user.signingkey", str(key))
    (repo / "c.txt").write_text("x\n", encoding="utf-8")
    _commit_all(repo, "c.txt")
    _git(repo, "switch", "-q", "-c", "side")
    (repo / "c.txt").write_text(f"token = {TOKEN}\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "--no-verify", "-S", "-m", "side token")  # 會被列出的這個也簽：列的時候不能多印簽章
    _git(repo, "switch", "-q", "-c", "feature", "main")
    (repo / "c.txt").write_text("A\n", encoding="utf-8")
    _commit_all(repo, "feature A")
    assert _git(repo, "merge", "-q", "side", check=False).returncode != 0, "前提：要有衝突"
    (repo / "c.txt").write_text(f"A\ntoken = {TOKEN}\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "--no-verify", "-S", "-m", "merge side")
    _git(repo, "config", "log.showSignature", "true")
    assert _git(repo, "show", "-s", "--format=%P", "HEAD").stdout.split()[0] == "No", "前提：git show 會多印簽章檢查的結果"
    assert _git(repo, "log", "-1", "--format=%s", "side").stdout.split()[0] == "No", "前提：git log 也會多印"

    result, _ = _merge_feature(repo)

    assert result.returncode != 0
    assert _commits_listed_by_the_printed_command(repo, result.stdout + result.stderr) == ["side token"]
    listed = subprocess.run(["sh", "-c", _printed_command(result.stdout + result.stderr)], cwd=repo, check=True,
                            capture_output=True, text=True, env=_env())
    # 比設定名稱、不比 error:：翻譯版的 git 會把 error: 譯掉，設定名稱留原文
    assert "allowedSignersFile" not in listed.stderr


def test_lists_a_root_commit_even_when_root_diffs_are_hidden(repo: Path):
    # 合併沒有共同歷史的分支時，token 可能在對方的 root commit 裡；使用者設了 log.showRoot=false 時 git show 不給它的 diff
    _git(repo, "config", "log.showRoot", "false")
    _git(repo, "switch", "-q", "--orphan", "feature")  # 追蹤中的檔會一起清掉
    (repo / "leak.txt").write_text(f"token = {TOKEN}\n", encoding="utf-8")
    _commit_all(repo, "orphan root")
    _commit_on(repo, "main", "main-side.txt", "main side\n")

    result = _git(repo, "merge", "--no-edit", "--allow-unrelated-histories", "feature", check=False)

    assert result.returncode != 0
    assert _commits_listed_by_the_printed_command(repo, result.stdout + result.stderr) == ["orphan root"]


def test_says_so_when_no_merged_commit_adds_a_token(repo: Path):
    _commit_on(repo, "clean", "notes.txt", "nothing secret\n", new_branch=True)
    _commit_on(repo, "main", "main-side.txt", "main side\n")
    _git(repo, "merge", "-q", "--no-ff", "--no-commit", "clean")  # --no-commit：不跑 hook，MERGE_HEAD 留著

    listed = subprocess.run(["scripts/check-staged-secrets.sh", "--merged-commits"], cwd=repo, capture_output=True,
                            text=True, env=_env())

    assert listed.returncode == 0
    assert listed.stdout == ""
    assert "沒有找到新增 token 的 commit" in listed.stderr
    assert len(listed.stderr.splitlines()) == 1, listed.stderr


def test_listing_looks_past_git_replace(repo: Path):
    # git replace 把加 token 的 commit 換成沒改動的版本：照換上的看，會列成下一個 commit（它相對換上的版本「加了」token），
    # 照說明去改的就改錯了；push 送出去的是原本的那個
    _commit_on(repo, "feature", "leak.txt", f"token = {TOKEN}\n", new_branch=True)
    leak = _git(repo, "rev-parse", "HEAD").stdout.strip()
    _commit_on(repo, "feature", "more.txt", "more\n")
    clean = _git(repo, "commit-tree", "-p", f"{leak}^", "-m", "replaced", f"{leak}^^{{tree}}").stdout.strip()
    _git(repo, "replace", leak, clean)
    _commit_on(repo, "main", "main-side.txt", "main side\n")
    _git(repo, "merge", "-q", "--no-ff", "--no-commit", "feature")  # --no-commit：不跑 hook，MERGE_HEAD 留著

    listed = subprocess.run(["scripts/check-staged-secrets.sh", "--merged-commits"], cwd=repo, capture_output=True,
                            text=True, env=_env())

    assert listed.returncode == 0, listed.stderr
    assert [line.split(" ", 1)[1] for line in listed.stdout.splitlines()] == ["leak.txt"]


def test_listing_on_a_terminal_does_not_open_a_pager_per_commit(repo: Path, tmp_path_factory):
    # 輸出是終端機時 git log 會開 pager。使用者自己設了 LESS（例如 LESS=R）、沒有 git 預設給 less 的 F 與 X 的話，
    # 找到幾個 commit 就要按幾次 q，按完剛顯示的那行還不見
    _commit_on(repo, "feature", "one.txt", f"token = {TOKEN}\n", new_branch=True)
    _commit_on(repo, "feature", "two.txt", f"token = {TOKEN}\n")
    _commit_on(repo, "main", "main-side.txt", "main side\n")
    _git(repo, "merge", "-q", "--no-ff", "--no-commit", "feature")
    marker = tmp_path_factory.mktemp("pager") / "opened"
    leader, follower = pty.openpty()
    try:
        listed = subprocess.run(["scripts/check-staged-secrets.sh", "--merged-commits"], cwd=repo,
                                stdout=follower, stderr=subprocess.PIPE, text=True,
                                env={**_env(), "GIT_PAGER": f"touch '{marker}'; cat"}, timeout=30)
    finally:
        os.close(follower)
        os.close(leader)

    assert listed.returncode == 0, listed.stderr
    assert not marker.exists()


def test_listing_commits_without_a_merge_in_progress_says_so(repo: Path):
    result = subprocess.run(["scripts/check-staged-secrets.sh", "--merged-commits"], cwd=repo, capture_output=True,
                            text=True, env=_env())

    assert result.returncode == 2
    assert "沒有進行中的 merge" in result.stderr


def test_a_merge_without_tokens_goes_through(repo: Path):
    _commit_on(repo, "feature", "notes.txt", "nothing secret\n", new_branch=True)

    result, before = _merge_feature(repo)

    assert result.returncode == 0, result.stdout + result.stderr
    assert _git(repo, "rev-parse", "HEAD^1").stdout == before
    assert _git(repo, "rev-list", "--count", "--merges", "HEAD").stdout.strip() == "1"


def test_a_token_already_on_the_branch_does_not_block_merging_other_changes(repo: Path):
    # 只看 merge 帶進來的新增行：目前分支本來就有的不算（擋了也修不到，修補是另外一個 commit）。
    # token 只在 main 上、不在共同祖先裡：跟 merge-base 比的話這筆會被當成新增
    _commit_on(repo, "feature", "notes.txt", "nothing secret\n", new_branch=True)
    _commit_on(repo, "main", "old-leak.txt", f"token = {TOKEN}\n")

    result, _ = _merge_feature(repo)

    assert result.returncode == 0, result.stdout + result.stderr
