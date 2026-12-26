"""匯出日誌的範圍，與遮掉的 GitHub 帳號與 token：多數 API 請求都寫兩行 log，匯出要涵蓋夠長的時間。"""

import httpx
import pytest

import routers.app_settings as app_settings
import services.log_export as log_export

# 一行 100 位元組（含換行）：好算截斷點
LINE_BYTES = 100


def _line(n: int) -> str:
    text = f"2026-12-04 10:00:00 | INFO     | starscope.x | 第 {n:05d} 行 "
    return text + "x" * (LINE_BYTES - 1 - len(text.encode("utf-8"))) + "\n"


def _lines(first: int, last: int) -> str:
    return "".join(_line(n) for n in range(first, last + 1))


@pytest.fixture
def log_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(app_settings, "get_app_data_dir", lambda: tmp_path)
    return tmp_path


def _export(client) -> str:
    body = client.get("/api/settings/logs").json()["data"]
    assert body["success"] is True
    logs: str = body["logs"]
    return logs


class TestHowMuchIsExported:
    def test_more_than_the_last_200_lines(self, client, log_dir):
        (log_dir / "starscope.log").write_text(_lines(1, 500), encoding="utf-8")
        assert _export(client) == _lines(1, 500)

    def test_a_long_log_is_cut_at_a_line_start(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES + 50)
        (log_dir / "starscope.log").write_text(_lines(1, 30), encoding="utf-8")
        # 截斷處落在第 20 行中間：那一行不完整，不要
        assert _export(client) == _lines(21, 30)

    def test_a_cut_right_at_a_line_start_keeps_that_line(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES)
        (log_dir / "starscope.log").write_text(_lines(1, 30), encoding="utf-8")
        assert _export(client) == _lines(21, 30)

    def test_right_after_a_rotation_the_previous_file_fills_up(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES + 50)
        (log_dir / "starscope.log.1").write_text(_lines(1, 27), encoding="utf-8")
        (log_dir / "starscope.log").write_text(_lines(28, 30), encoding="utf-8")
        assert _export(client) == _lines(21, 30)

    def test_a_current_file_over_the_limit_does_not_reach_into_the_previous_one(
        self, client, log_dir, monkeypatch
    ):
        # 目前的檔被截斷時，前一個檔的結尾與截出來的開頭中間隔著被丟掉的那段：接上去會像是連續的。
        # 截斷處落在一行很長的 log 裡，丟掉的部分剛好兩行長，用剩的額度補得進前一個檔的兩行
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 5 * LINE_BYTES)
        long_line = "2026-12-04 10:00:00 | ERROR    | starscope.x | " + "y" * 600 + "\n"
        (log_dir / "starscope.log.1").write_text(_lines(1, 5), encoding="utf-8")
        (log_dir / "starscope.log").write_text(long_line + _lines(6, 8), encoding="utf-8")
        assert _export(client) == _lines(6, 8)

    def test_a_log_exactly_at_the_limit_is_exported_whole(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 30 * LINE_BYTES)
        (log_dir / "starscope.log").write_text(_lines(1, 30), encoding="utf-8")
        assert _export(client) == _lines(1, 30)

    def test_a_last_line_longer_than_the_limit_gives_nothing_rather_than_half_a_line(
        self, client, log_dir, monkeypatch
    ):
        # 寫到一半的那一行還沒有換行
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES)
        (log_dir / "starscope.log").write_text("y" * (30 * LINE_BYTES), encoding="utf-8")
        assert _export(client) == ""

    def test_without_a_previous_file_only_the_current_one(self, client, log_dir, monkeypatch):
        monkeypatch.setattr(log_export, "RECENT_LOG_MAX_BYTES", 10 * LINE_BYTES)
        (log_dir / "starscope.log").write_text(_lines(1, 3), encoding="utf-8")
        assert _export(client) == _lines(1, 3)


class TestGitHubAccount:
    def test_the_account_in_the_connected_line_is_masked(self, client, log_dir):
        # 1.1.1 與更早的版本連結成功時寫的一行
        line = "2026-11-01 09:00:00 | INFO     | services.github_auth | [GitHub 驗證] GitHub 已成功連結，帳號: @octo-cat\n"
        (log_dir / "starscope.log").write_text(line, encoding="utf-8")
        assert _export(client) == line.replace("octo-cat", "***")

    def test_an_account_with_an_underscore_is_masked_whole(self, client, log_dir):
        # 企業管理的帳號（Enterprise Managed Users）是 handle_shortcode
        line = "2026-11-01 09:00:00 | INFO     | services.github_auth | [GitHub 驗證] GitHub 已成功連結，帳號: @octo_acme\n"
        (log_dir / "starscope.log").write_text(line, encoding="utf-8")
        assert _export(client) == line.replace("octo_acme", "***")

    def test_repo_names_are_left_alone(self, client, log_dir):
        # 追蹤自己的 repo 時擁有者就是帳號，但遮了就看不出是哪個 repo 出錯
        line = "2026-11-01 09:00:00 | WARNING  | services.snapshot | [快照] octo-cat/dotfiles 抓取失敗\n"
        (log_dir / "starscope.log").write_text(line, encoding="utf-8")
        assert _export(client) == line


CLASSIC = "ghp_" + "A1b2" * 9
OAUTH = "gho_" + "C3d4" * 9
FINE_GRAINED = "github_pat_" + "E" * 22 + "_" + "f5" * 29 + "G"
# GitHub App 的 token 後半段是 JWT，夾著 . 與 -
APP_INSTALLATION = "ghs_123456_" + "eyJ" + "a1B2" * 8 + "." + "c3-D4_" * 20 + "." + "e5F6-g7" * 8
# 2021 年 4 月以前發的 token 沒有固定開頭
OLD_STYLE = "0a1b2c3d4e" * 4


class TestGitHubToken:
    """1.2.0 與更早的版本：環境變數的 token 夾著空白或換行時，httpx 的錯誤帶著整個 Authorization 標頭，寫進了日誌。
    之後的版本不再寫，但 log 檔裡以前的行還在。"""

    @pytest.mark.parametrize("token", [CLASSIC, OAUTH, FINE_GRAINED, OLD_STYLE])
    # 值裡有單引號時，Python 改用雙引號印：b"Bearer …"
    @pytest.mark.parametrize("stray", [" ", "\n", "\r\n", "' "])
    def test_the_header_error_loses_the_token(self, client, log_dir, token, stray):
        prefix = "2026-12-20 09:00:00 | WARNING  | services.release_fetcher | [版本] 抓取 octo-cat/hello 最新版本失敗: "
        header = f"Bearer {token}{stray}".encode()
        before = f"{prefix}Illegal header value {header!r}\n"
        after = "2026-12-20 09:00:01 | INFO     | services.scheduler | [排程] 抓取完成\n"
        assert token in before
        (log_dir / "starscope.log").write_text(before + after, encoding="utf-8")
        assert _export(client) == f"{prefix}Illegal header value ***\n{after}"

    def test_a_token_broken_by_a_newline_leaves_neither_half(self, client, log_dir):
        header = f"Bearer {OLD_STYLE[:15]}\n{OLD_STYLE[15:]}".encode()
        (log_dir / "starscope.log").write_text(f"httpx.LocalProtocolError: Illegal header value {header!r}\n", encoding="utf-8")
        assert _export(client) == "httpx.LocalProtocolError: Illegal header value ***\n"

    def test_an_error_cut_short_is_masked_too(self, client, log_dir):
        # 連續失敗的警告只留錯誤的前 200 個字元，結尾的引號可能不在
        prefix = "[排程] octo-cat/hello 已連續失敗 3 次，最近原因: LocalProtocolError: Illegal header value "
        (log_dir / "starscope.log").write_text(f"{prefix}b'Bearer {OLD_STYLE}\n", encoding="utf-8")
        assert _export(client) == f"{prefix}***\n"

    @pytest.mark.parametrize("stray", [" ", "\n"])
    def test_a_token_wrapped_in_double_quotes_is_masked(self, client, log_dir, stray):
        # 有的地方記的是 repr(錯誤)：值裡有雙引號時，開頭的單引號前面會多一個反斜線（b\'Bearer …）
        header = f'Bearer "{OLD_STYLE}"{stray}'.encode()
        error = repr(httpx.LocalProtocolError(f"Illegal header value {header!r}"))
        assert "b\\'Bearer" in error
        prefix = "[GitHub API] GET /api/repos 連不上上游: "
        (log_dir / "starscope.log").write_text(f"{prefix}{error}\n", encoding="utf-8")
        assert _export(client) == f"{prefix}LocalProtocolError('Illegal header value ***\n"

    @pytest.mark.parametrize(
        "token",
        [CLASSIC, OAUTH, FINE_GRAINED, APP_INSTALLATION, "ghu_" + "a" * 36, "ghs_" + "a" * 36, "ghr_" + "a" * 36],
    )
    def test_a_token_anywhere_else_is_masked(self, client, log_dir, token):
        line = "httpx.ConnectError: headers={{'Authorization': 'Bearer {}'}}\n"
        (log_dir / "starscope.log").write_text(line.format(token), encoding="utf-8")
        assert _export(client) == line.format("***")

    def test_a_token_right_after_an_escaped_newline_is_masked(self, client, log_dir):
        # 錯誤訊息裡的換行印成 \n，token 前面緊接著字母 n
        (log_dir / "starscope.log").write_text(f"讀到 'x\\n{CLASSIC}'\n", encoding="utf-8")
        assert _export(client) == "讀到 'x\\n***'\n"

    def test_ordinary_lines_are_left_alone(self, client, log_dir):
        lines = (
            "[快照] octo-cat/ghp_tools 抓取失敗\n"
            "[版本] octo-cat/github_pat_helper 抓取完成\n"
            f"[啟動] 版本 commit {OLD_STYLE}\n"
        )
        (log_dir / "starscope.log").write_text(lines, encoding="utf-8")
        assert _export(client) == lines
