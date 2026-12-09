"""app 程式 import 的第三方套件都要在 requirements.txt 的依賴閉包裡。

安裝版由 CI 打包（setup-sidecar），只裝 packaging.lock（由 packaging.in 產生：requirements.txt 加上 PyInstaller 與它帶進來的
依賴）；CI 的 e2e 只裝 requirements.txt。本機 venv 與 CI 的後端測試裝了 requirements-dev.txt，本機打包
（scripts/run-packaged-app.sh）用的也是這個 venv，跟安裝版的環境不同。import 了只在 dev 依賴裡的套件（pytest、mypy 這類），
本機與後端測試都照樣綠，e2e 也只擋得住它走得到的路徑；沒走到的那條路會跟著安裝版出貨，使用者走到才 ImportError。

比的是 requirements.txt 的閉包，不是已安裝的集合：從每個列出的套件往下展開 `importlib.metadata.requires`，照
environment marker 評估，extra 只展開 requirements 有寫的（例如 uvicorn[standard]）。CI 的後端測試裝了 dev 依賴，
已安裝的集合比閉包大，拿它比就擋不住。

掃描範圍從結構推導、不手列：sidecar 自己的模組是根目錄的 .py 與有 __init__.py 的頂層目錄，扣掉 tests（測試不出貨）；
掃的就是這些模組的 .py，目錄往下遞迴，點開頭的目錄與 __pycache__ 不進。沒有 __init__.py 的目錄（alembic、scripts、
在 sidecar/ 底下打包時產生的 build 與 dist、venv）不是 sidecar 的模組，也不掃。app 程式 import 了它們或 tests 時，
那個頂層名照第三方檢查，要閉包裡有發行版提供同名的頂層模組才會過。函式裡、`if sys.platform == ...`、
`if TYPE_CHECKING:` 底下的 import 都算。

平台限定的 import 如果是標準庫，不需要例外：`sys.stdlib_module_names` 列的是所有平台的標準庫。第三方套件的 marker 照跑
測試的平台評估，兩個方向的結果不同：只在別的平台裝的，在這個平台上 import 會紅（不在這個平台的閉包裡）；只在這個平台
裝的（例如 uvicorn[standard] 帶的 uvloop，Windows 不裝），程式無條件 import 它時這裡照樣綠，壞的是別的平台的安裝版。

只認 import 敘述：字串形式的動態 import（`importlib.import_module("x")`、`__import__("x")`）偵測不到。
"""

import ast
import os
import sys
from importlib.metadata import PackageNotFoundError, packages_distributions, requires
from pathlib import Path

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

from tests.test_constraints import _requirements

SIDECAR = Path(__file__).resolve().parents[1]


def _packages() -> list[Path]:
    """sidecar 自己的 package：有 __init__.py 的頂層目錄，扣掉 tests（測試不出貨）。"""
    return sorted(p for p in SIDECAR.iterdir() if (p / "__init__.py").is_file() and p.name != "tests")


def _local_modules() -> set[str]:
    """sidecar 自己會出貨的頂層模組：根目錄的 .py 與 package。"""
    return {p.stem for p in SIDECAR.glob("*.py")} | {p.name for p in _packages()}


def _app_files() -> list[Path]:
    """根目錄的 .py，加上每個 package 底下（遞迴）的 .py。"""
    files = list(SIDECAR.glob("*.py"))
    for package in _packages():
        for dirpath, dirnames, filenames in os.walk(package):
            dirnames[:] = [d for d in dirnames if not d.startswith(".") and d != "__pycache__"]
            files += [Path(dirpath) / filename for filename in filenames if filename.endswith(".py")]
    return sorted(files)


def _imports(path: Path) -> list[tuple[int, str]]:
    """這個檔案每個絕對 import 的頂層模組名與行號；相對 import 一定是 sidecar 自己的。"""
    found: list[tuple[int, str]] = []
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"), str(path))):
        if isinstance(node, ast.Import):
            found += [(node.lineno, alias.name.split(".")[0]) for alias in node.names]
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            found.append((node.lineno, node.module.split(".")[0]))
    return found


def _applies(requirement: Requirement, extras: frozenset[str]) -> bool:
    """在跑測試的平台上、要了這些 extra 時，這條依賴要不要裝。"""
    marker = requirement.marker
    return marker is None or any(marker.evaluate({"extra": extra}) for extra in ("", *extras))


def _runtime_closure() -> set[str]:
    """requirements.txt 的依賴閉包（正規化過的發行版名稱）。"""
    closure: set[str] = set()
    expanded: set[tuple[str, frozenset[str]]] = set()
    pending = [(requirement, frozenset[str]()) for requirement in _requirements(SIDECAR / "requirements.txt")]
    while pending:
        requirement, parent_extras = pending.pop()
        if not _applies(requirement, parent_extras):
            continue
        name = canonicalize_name(requirement.name)
        extras = frozenset(canonicalize_name(extra) for extra in requirement.extras)
        closure.add(name)
        if (name, extras) in expanded:
            continue
        expanded.add((name, extras))
        try:
            declared = requires(name) or []
        except PackageNotFoundError:
            raise AssertionError(f"requirements.txt 的閉包裡有 {name}，venv 卻沒裝：先同步 venv") from None
        pending += [(Requirement(line), extras) for line in declared]
    return closure


def test_every_third_party_import_is_a_runtime_dependency():
    closure = _runtime_closure()
    # 前提：閉包有往下展開、而且 dev 工具不在裡面。展開漏了的話用到間接依賴的 import 會誤報；dev 工具
    # 跑進閉包（例如把 keyring[test] 這種沒要的 extra 也展開）的話，這條測試擋不住它要擋的事。
    # 比的是這個平台上要裝的那幾條：marker 不成立的（例如只在 Windows 裝的）本來就不在閉包裡
    listed = {canonicalize_name(r.name) for r in _requirements(SIDECAR / "requirements.txt")
              if _applies(r, frozenset())}
    assert closure > listed, "閉包沒有往下展開"
    assert "pytest" not in closure, "dev 工具跑進了執行期的閉包"

    providers = packages_distributions()
    local = _local_modules()
    checked: set[str] = set()
    offenders: list[str] = []
    for path in _app_files():
        for lineno, module in _imports(path):
            if module in sys.stdlib_module_names or module in local:
                continue
            checked.add(module)
            dists = {canonicalize_name(dist) for dist in providers.get(module, [])}
            if not dists & closure:
                where = f"{path.relative_to(SIDECAR)}:{lineno}"
                offenders.append(f"{where} import {module}（發行版：{', '.join(sorted(dists)) or '沒有已安裝的發行版提供它'}）")

    # 前提：真的掃到了第三方 import，不是一個檔都沒讀到之後空跑變綠
    assert "fastapi" in checked
    assert not offenders, "這些 import 的套件不在 requirements.txt 的依賴閉包裡，安裝版沒有它們：\n" + "\n".join(offenders)
