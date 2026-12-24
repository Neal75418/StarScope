"""確認要包進安裝檔的 sidecar 資料夾是目標平台的完整 onedir。

PyInstaller 只產出執行中架構的 binary：Intel 版在 arm64 runner 上打包，架構就是錯的，
而 Tauri 照樣產出安裝檔。資料夾不完整（忘了 stage、只剩 repo 的 README、少了 _internal）
或留著 symlink（Tauri 會把指向資料夾的默默丟掉）時也一樣。setup-sidecar 的 smoke test 跑的是
PyInstaller 的產物，不是 Tauri 實際取用的那一份，所以包進安裝檔之前在這裡另外檢查。

macOS 上另外讀每個 Mach-O 標的最低版本，高於 tauri.conf.json 宣告的就失敗：依賴的 wheel 升版會默默墊高它，
而系統只看 app 宣告的版本，舊 macOS 上裝得起來、打得開，資料引擎卻載入不了。在本機打包、只在本機跑的加
--this-machine-only 跳過這一項：Homebrew 的 Python 只支援到它編的那一版 macOS。

宣告的版本另外受畫面限制：打包後的 JS 用到 Safari 15.4（macOS 12.3）才有的 API，更舊的追蹤清單與搜尋會壞。
tauri.conf.json 的值不能只照這裡量到的往下調。

用法：python scripts/check_sidecar_binary.py <sidecar 資料夾> <target triple> [--this-machine-only]
"""

from __future__ import annotations  # 開發機的系統 python3 可能是 3.9

import io
import json
import struct
import sys
from pathlib import Path

EXECUTABLE = "starscope-sidecar"
TAURI_CONF = Path(__file__).resolve().parents[1] / "src-tauri" / "tauri.conf.json"
THIS_MACHINE_ONLY = "--this-machine-only"

# target triple → (格式, 架構)
EXPECTED = {
    "x86_64-apple-darwin": ("Mach-O", "x86_64"),
    "aarch64-apple-darwin": ("Mach-O", "arm64"),
    "x86_64-unknown-linux-gnu": ("ELF", "x86_64"),
    "x86_64-pc-windows-msvc": ("PE", "x86_64"),
}

_MACHO_CPU = {0x01000007: "x86_64", 0x0100000C: "arm64"}
_ELF_MACHINE = {0x3E: "x86_64", 0xB7: "arm64"}
_PE_MACHINE = {0x8664: "x86_64", 0xAA64: "arm64"}

_MACHO_64 = b"\xcf\xfa\xed\xfe"  # 64-bit，little endian
_UNIVERSAL = b"\xca\xfe\xba\xbe"
# 其餘的 Mach-O：32-bit、big endian、64-bit 目錄的 universal。不讀它們的內容，遇到就當讀不出版本
_OTHER_MACHO = (b"\xce\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xfe\xed\xfa\xce", b"\xca\xfe\xba\xbf")

# 標最低 macOS 版本的 load command，有兩種寫法
_LC_VERSION_MIN_MACOSX = 0x24
_LC_BUILD_VERSION = 0x32
_PLATFORM_MACOS = 1


def identify(data: bytes) -> tuple[str, str]:
    """從檔頭判斷 (格式, 架構)；認不出來回 ("unknown", "unknown")。"""
    if data[:4] == b"\xcf\xfa\xed\xfe":  # 64-bit Mach-O，little endian
        (cpu,) = struct.unpack_from("<I", data, 4)
        return "Mach-O", _MACHO_CPU.get(cpu, f"cpu 0x{cpu:x}")
    if data[:4] == b"\xca\xfe\xba\xbe":
        return "Mach-O", "universal"
    if data[:4] == b"\x7fELF":
        (machine,) = struct.unpack_from("<H", data, 18)
        return "ELF", _ELF_MACHINE.get(machine, f"machine 0x{machine:x}")
    if data[:2] == b"MZ" and len(data) >= 0x40:
        (pe_offset,) = struct.unpack_from("<I", data, 0x3C)
        if data[pe_offset:pe_offset + 4] == b"PE\0\0":
            (machine,) = struct.unpack_from("<H", data, pe_offset + 4)
            return "PE", _PE_MACHINE.get(machine, f"machine 0x{machine:x}")
    return "unknown", "unknown"


def _version(packed: int) -> tuple[int, int, int]:
    return packed >> 16, packed >> 8 & 0xFF, packed & 0xFF


def minimum_macos(data: bytes) -> tuple[int, int, int]:
    """這個 Mach-O 標的最低 macOS 版本；universal 取各架構裡最高的。讀不出來丟 ValueError 或 struct.error。"""
    if data[:4] == _UNIVERSAL:
        (count,) = struct.unpack_from(">I", data, 4)
        slices = [struct.unpack_from(">2I", data, 16 + 20 * i) for i in range(count)]
        return max(minimum_macos(data[offset:offset + size]) for offset, size in slices)
    if data[:4] != _MACHO_64:
        raise ValueError("只讀得懂 64-bit little endian 的 Mach-O")
    (count,) = struct.unpack_from("<I", data, 16)
    offset = 32
    for _ in range(count):
        command, size, first, second = struct.unpack_from("<4I", data, offset)
        if command == _LC_VERSION_MIN_MACOSX:
            return _version(first)
        if command == _LC_BUILD_VERSION and first == _PLATFORM_MACOS:
            return _version(second)
        offset += size
    raise ValueError("沒有標最低 macOS 版本")


def _check_minimum_macos(folder: Path) -> str | None:
    """資料夾裡每個 Mach-O 都載入得進 tauri.conf.json 宣告的最低 macOS 時回 None，否則列出載入不了的。"""
    macos = json.loads(TAURI_CONF.read_text(encoding="utf-8"))["bundle"]["macOS"]
    declared = macos.get("minimumSystemVersion")
    if not declared:
        return f"{TAURI_CONF} 沒有宣告 bundle.macOS.minimumSystemVersion"
    limit = tuple(int(part) for part in declared.split("."))
    limit += (0,) * (3 - len(limit))
    problems = []
    for path in sorted(p for p in folder.rglob("*") if p.is_file()):
        with path.open("rb") as f:
            if f.read(4) not in (_MACHO_64, _UNIVERSAL, *_OTHER_MACHO):
                continue
        try:
            version = minimum_macos(path.read_bytes())
        except (ValueError, struct.error):
            problems.append(f"{path.relative_to(folder)}：讀不出要哪一版 macOS")
            continue
        if version > limit:
            problems.append(f"{path.relative_to(folder)}：要 macOS {'.'.join(map(str, version))}")
    if problems:
        return f"tauri.conf.json 宣告的最低版本是 macOS {declared}，{folder} 裡這些檔案不符合：\n  " + "\n  ".join(problems)
    return None


def check(folder: Path, target: str, *, this_machine_only: bool = False) -> str | None:
    """通過回 None，否則回失敗原因。this_machine_only：只在本機跑的包，不檢查最低 macOS 版本。"""
    if target not in EXPECTED:
        return f"不認得的 target：{target}"
    if not folder.is_dir():
        return f"找不到 sidecar 資料夾：{folder}"
    exe = folder / (EXECUTABLE + (".exe" if EXPECTED[target][0] == "PE" else ""))
    if not exe.is_file():
        return f"{folder} 裡沒有 {exe.name}（忘了用 scripts/stage_sidecar.py 放進來？）"
    with exe.open("rb") as f:
        header = f.read(4096)
    actual = identify(header)
    if actual != EXPECTED[target]:
        return f"{exe} 是 {actual[0]} {actual[1]}，但 {target} 需要 {EXPECTED[target][0]} {EXPECTED[target][1]}"
    if not (folder / "_internal").is_dir():
        return f"{folder} 裡沒有 _internal/：不是完整的 onedir"
    links = [p for p in folder.rglob("*") if p.is_symlink()]
    if links:
        return f"{folder} 裡還有 symlink（Tauri 會默默丟掉指向資料夾的）：{links[0]}"
    if EXPECTED[target][0] == "Mach-O" and not this_machine_only:
        return _check_minimum_macos(folder)
    return None


if __name__ == "__main__":
    # Windows runner 的主控台是 cp1252：印 ✅／❌ 與中文時 stdout 丟 UnicodeEncodeError、
    # stderr 變成 \uXXXX。統一改用 UTF-8
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(encoding="utf-8")
    flags = sys.argv[3:]
    if len(sys.argv) < 3 or flags not in ([], [THIS_MACHINE_ONLY]):
        sys.exit(f"用法: {sys.argv[0]} <sidecar 資料夾> <target triple> [{THIS_MACHINE_ONLY}]")
    problem = check(Path(sys.argv[1]), sys.argv[2], this_machine_only=bool(flags))
    if problem:
        sys.exit(f"❌ {problem}")
    print(f"✅ {sys.argv[1]} 是 {sys.argv[2]} 的完整 sidecar")
