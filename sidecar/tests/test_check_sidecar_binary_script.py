"""scripts/check_sidecar_binary.py：確認要包進安裝檔的 sidecar 資料夾是目標平台的完整 onedir，
macOS 上每個 Mach-O 都載入得進 tauri.conf.json 宣告的最低版本。

也要在 Windows runner 上把結果印得出來：主控台是 cp1252，印 ✅ 與中文會丟 UnicodeEncodeError，
失敗訊息會變成 \\u274c 這類跳脫字元。這裡以 PYTHONIOENCODING=cp1252 在任何平台重現。
"""

import json
import os
import re
import shutil
import struct
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "check_sidecar_binary.py"
TAURI_CONF = REPO / "src-tauri" / "tauri.conf.json"
ARM64 = 0x0100000C
X86_64 = 0x01000007
MACOS = 1
IOS = 2


def _packed(version: str) -> int:
    """Mach-O 裡的版本寫法：主版 16 bits、次版 8 bits、修訂 8 bits。"""
    major, minor, patch = (int(part) for part in version.split("."))
    return major << 16 | minor << 8 | patch


def _build_version(minos: str, platform: int = MACOS) -> bytes:
    return struct.pack("<6I", 0x32, 24, platform, _packed(minos), _packed("26.0.0"), 0)


def _version_min_macosx(minos: str) -> bytes:
    """10.14 以前的寫法，現在的 x86_64 依賴還有在用。"""
    return struct.pack("<4I", 0x24, 16, _packed(minos), _packed("26.0.0"))


def _macho(*commands: bytes, cpu: int = ARM64) -> bytes:
    # 前面放一個別的 load command（LC_UUID）：版本不一定排第一個
    commands = (struct.pack("<2I", 0x1B, 24) + b"\0" * 16, *commands)
    body = b"".join(commands)
    return struct.pack("<4s7I", b"\xcf\xfa\xed\xfe", cpu, 0, 6, len(commands), len(body), 0, 0) + body


def _universal(*slices: tuple[int, bytes]) -> bytes:
    """每個架構一份 Mach-O 接在一起，檔頭是 big endian 的目錄。"""
    offset = 4096
    table, body = b"", b""
    for cpu, content in slices:
        table += struct.pack(">5I", cpu, 0, offset + len(body), len(content), 12)
        body += content
    return (struct.pack(">2I", 0xCAFEBABE, len(slices)) + table).ljust(offset, b"\0") + body


DECLARED = json.loads(TAURI_CONF.read_text(encoding="utf-8"))["bundle"]["macOS"]["minimumSystemVersion"]
AT_DECLARED = ".".join((DECLARED.split(".") + ["0", "0"])[:3])
# 只高一個修訂號也載入不了：比到最後一位
ABOVE_DECLARED = AT_DECLARED.rpartition(".")[0] + "." + str(int(AT_DECLARED.rpartition(".")[2]) + 1)
MACHO_ARM64 = _macho(_build_version("11.0.0"))


def _run(folder: Path, target: str, *flags: str, script: Path = SCRIPT) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "PYTHONIOENCODING": "cp1252"}
    env.pop("PYTHONUTF8", None)
    return subprocess.run(
        [sys.executable, str(script), str(folder), target, *flags],
        capture_output=True, text=True, encoding="utf-8", env=env, timeout=30,
    )


def _sidecar(root: Path, header: bytes = MACHO_ARM64, exe_name: str = "starscope-sidecar") -> Path:
    folder = root / "sidecar"
    (folder / "_internal").mkdir(parents=True)
    (folder / "_internal" / "base_library.zip").write_bytes(b"zip")
    (folder / exe_name).write_bytes(header + b"\0" * 4096)
    return folder


def test_accepts_a_complete_onedir_on_a_cp1252_console(tmp_path):
    result = _run(_sidecar(tmp_path), "aarch64-apple-darwin")

    assert result.returncode == 0, result.stderr
    assert "✅" in result.stdout
    assert "Traceback" not in result.stderr


def test_rejects_a_folder_that_holds_only_the_readme(tmp_path):
    # 忘了 stage：repo 裡的 src-tauri/sidecar/ 只有 README
    folder = tmp_path / "sidecar"
    folder.mkdir()
    (folder / "README.md").write_text("說明")

    result = _run(folder, "aarch64-apple-darwin")

    assert result.returncode == 1
    assert "❌" in result.stderr  # 印得出來，不是跳脫成 backslash-u274c
    assert "starscope-sidecar" in result.stderr
    assert "Traceback" not in result.stderr


def test_rejects_the_wrong_architecture(tmp_path):
    # Intel 版在 arm64 runner 上打包時，架構會是 arm64
    result = _run(_sidecar(tmp_path, header=MACHO_ARM64), "x86_64-apple-darwin")

    assert result.returncode == 1
    assert "x86_64" in result.stderr


def test_rejects_a_text_file_in_place_of_the_executable(tmp_path):
    result = _run(_sidecar(tmp_path, header=b"#!/bin/bash\n"), "aarch64-apple-darwin")

    assert result.returncode == 1
    assert "unknown" in result.stderr


def test_rejects_a_onedir_without_its_libraries(tmp_path):
    folder = _sidecar(tmp_path)
    (folder / "_internal" / "base_library.zip").unlink()
    (folder / "_internal").rmdir()

    result = _run(folder, "aarch64-apple-darwin")

    assert result.returncode == 1
    assert "_internal" in result.stderr


@pytest.mark.skipif(os.name == "nt", reason="建立 symlink 要權限")
def test_rejects_a_symlink_left_in_the_folder(tmp_path):
    # Tauri 會把指向資料夾的 symlink 默默丟掉：必須先由 stage_sidecar.py 攤平
    folder = _sidecar(tmp_path)
    (folder / "_internal" / "Current").symlink_to(".")

    result = _run(folder, "aarch64-apple-darwin")

    assert result.returncode == 1
    assert "還有 symlink" in result.stderr  # 路徑本身就含 symlink 這個字（tmp_path 以測試名命名）


def test_expects_the_windows_executable_name(tmp_path):
    pe = b"MZ" + b"\0" * 0x3A + struct.pack("<I", 0x40) + b"PE\0\0" + struct.pack("<H", 0x8664)
    result = _run(_sidecar(tmp_path, header=pe, exe_name="starscope-sidecar.exe"), "x86_64-pc-windows-msvc")

    assert result.returncode == 0, result.stderr


def _with_library(root: Path, content: bytes, name: str = "parser.so") -> Path:
    folder = _sidecar(root)
    (folder / "_internal" / "httptools").mkdir()
    (folder / "_internal" / "httptools" / name).write_bytes(content)
    return folder


@pytest.mark.parametrize("command", [_build_version, _version_min_macosx], ids=["build_version", "version_min"])
def test_rejects_a_library_that_needs_a_newer_macos_than_declared(tmp_path, command):
    # 依賴升版會默默墊高最低版本：app 裝得起來、系統也讓它打開，但資料引擎載入不了這個檔
    result = _run(_with_library(tmp_path, _macho(command(ABOVE_DECLARED))), "aarch64-apple-darwin")

    assert result.returncode == 1
    assert "parser.so" in result.stderr
    assert ABOVE_DECLARED in result.stderr
    assert DECLARED in result.stderr


@pytest.mark.parametrize("command", [_build_version, _version_min_macosx], ids=["build_version", "version_min"])
def test_accepts_a_library_built_for_exactly_the_declared_macos(tmp_path, command):
    result = _run(_with_library(tmp_path, _macho(command(AT_DECLARED))), "aarch64-apple-darwin")

    assert result.returncode == 0, result.stderr


def test_checks_the_executable_as_well_as_its_libraries(tmp_path):
    result = _run(_sidecar(tmp_path, header=_macho(_build_version(ABOVE_DECLARED))), "aarch64-apple-darwin")

    assert result.returncode == 1
    assert ABOVE_DECLARED in result.stderr


def test_lists_every_library_that_needs_a_newer_macos(tmp_path):
    folder = _with_library(tmp_path, _macho(_build_version(ABOVE_DECLARED)))
    (folder / "_internal" / "_ssl.dylib").write_bytes(_macho(_build_version("99.0.0")))

    result = _run(folder, "aarch64-apple-darwin")

    assert result.returncode == 1
    assert "parser.so" in result.stderr
    assert "_ssl.dylib" in result.stderr
    assert "99.0.0" in result.stderr


@pytest.mark.parametrize("newer", [ARM64, X86_64], ids=["arm64", "x86_64"])
def test_checks_every_architecture_of_a_universal_library(tmp_path, newer):
    library = _universal(*(
        (cpu, _macho(_build_version(ABOVE_DECLARED if cpu == newer else "11.0.0"), cpu=cpu)) for cpu in (X86_64, ARM64)
    ))

    result = _run(_with_library(tmp_path, library), "aarch64-apple-darwin")

    assert result.returncode == 1
    assert ABOVE_DECLARED in result.stderr


def test_accepts_a_universal_library_whose_architectures_are_all_old_enough(tmp_path):
    library = _universal(
        (X86_64, _macho(_version_min_macosx("10.13.0"), cpu=X86_64)), (ARM64, _macho(_build_version("11.0.0"))),
    )

    result = _run(_with_library(tmp_path, library), "aarch64-apple-darwin")

    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("content", [
    _macho(),
    _macho(_build_version("11.0.0", platform=IOS)),
    _macho(_build_version("11.0.0"))[:40],
    _macho(struct.pack("<2I", 0x1B, 0), _build_version("11.0.0")),
    _universal((ARM64, _macho(_build_version("11.0.0"))))[:4096],
    _universal(),
    # 只換檔頭的記號、後面照 64-bit 排得出版本：不看記號就會讀出 11.0
    b"\xce\xfa\xed\xfe" + MACHO_ARM64[4:],
    b"\xfe\xed\xfa\xcf" + MACHO_ARM64[4:],
    b"\xfe\xed\xfa\xce" + MACHO_ARM64[4:],
    b"\xca\xfe\xba\xbf" + MACHO_ARM64[4:],
], ids=[
    "no_version", "other_platform", "truncated", "zero_sized_command", "truncated_universal", "empty_universal",
    "32_bit", "big_endian", "32_bit_big_endian", "universal_64",
])
def test_rejects_a_mach_o_it_cannot_read_a_macos_version_from(tmp_path, content):
    # 略過的話，看不懂的檔就等於沒檢查
    result = _run(_with_library(tmp_path, content, name="odd.so"), "aarch64-apple-darwin")

    assert result.returncode == 1
    assert "odd.so" in result.stderr
    assert "Traceback" not in result.stderr


def test_does_not_look_for_mach_o_on_other_platforms(tmp_path):
    elf = b"\x7fELF" + b"\0" * 14 + struct.pack("<H", 0x3E)
    folder = _sidecar(tmp_path, header=elf)
    (folder / "_internal" / "odd.bin").write_bytes(_macho())

    result = _run(folder, "x86_64-unknown-linux-gnu")

    assert result.returncode == 0, result.stderr


def test_a_package_for_this_machine_only_may_need_a_newer_macos(tmp_path):
    # Homebrew 的 Python 只支援到它編的那一版 macOS：scripts/run-packaged-app.sh 在本機打的包過不了這項檢查
    folder = _with_library(tmp_path, _macho(_build_version("99.0.0")))

    result = _run(folder, "aarch64-apple-darwin", "--this-machine-only")

    assert result.returncode == 0, result.stderr


def test_an_unknown_flag_does_not_turn_the_check_off(tmp_path):
    result = _run(_with_library(tmp_path, _macho(_build_version("99.0.0"))), "aarch64-apple-darwin", "--this-machine")

    assert result.returncode == 1
    assert "用法" in result.stderr


def test_the_declared_macos_is_the_one_the_frontend_is_built_for():
    # macOS 12.3 內建 Safari 15.4。build.target 比它新的話，打包後的 JS 用到那一版沒有的寫法，build 不會說。
    # 宣告也不能照 sidecar 的檔案（只要求 macOS 11）往下調：追蹤清單用到 Object.hasOwn（react-window）、
    # 搜尋用到 AbortSignal.throwIfAborted，Safari 15.4 才有，沒有的話追蹤清單變成錯誤畫面、搜尋每次失敗
    safari_targets = re.findall(r'"safari([\d.]+)"', (REPO / "vite.config.ts").read_text(encoding="utf-8"))

    assert (DECLARED, safari_targets) == ("12.3", ["15.4"])


@pytest.mark.parametrize("macos", [{}, {"minimumSystemVersion": None}], ids=["missing", "null"])
def test_rejects_a_config_that_declares_no_minimum_macos(tmp_path, macos):
    # 沒宣告時 Tauri 當成 10.13（null 則整個不寫進 Info.plist）：系統會讓裝不動的人打開
    script = tmp_path / "scripts" / SCRIPT.name
    script.parent.mkdir()
    shutil.copy2(SCRIPT, script)
    (tmp_path / "src-tauri").mkdir()
    (tmp_path / "src-tauri" / "tauri.conf.json").write_text(json.dumps({"bundle": {"macOS": macos}}))

    result = _run(_sidecar(tmp_path), "aarch64-apple-darwin", script=script)

    assert result.returncode == 1
    assert "minimumSystemVersion" in result.stderr
    assert "Traceback" not in result.stderr
