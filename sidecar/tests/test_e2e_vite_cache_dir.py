"""e2e 的 vite 用自己的 cacheDir（vite.config.ts 依環境變數切換）。

vite 擋第二個 dev server 時只查 cacheDir/lock 底下的紀錄，依賴快取也放在 cacheDir：
e2e 漏帶變數的話，開著 app 時 e2e 的 vite 會被 app 的 lock 擋下；app 也帶的話兩邊又回到同一個目錄。
CI 只起 e2e 的 vite，漏帶也不會紅，所以每個起點都由這裡檢查。
"""

import json
import os
import re
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]


def _e2e_cache_env() -> str:
    """vite.config.ts 切換 cacheDir 的環境變數名稱；沒帶時是 undefined，也就是 vite 的預設目錄。"""
    config = (REPO_ROOT / "vite.config.ts").read_text(encoding="utf-8")
    match = re.search(r'^\s*cacheDir: process\.env\.(\w+) \? "([^"]+)" : undefined,$', config, re.MULTILINE)
    assert match is not None, 'vite.config.ts 找不到 `cacheDir: process.env.X ? "…" : undefined` 這個寫法'
    assert os.path.normpath(match.group(2)) != os.path.normpath("node_modules/.vite"), "e2e 的 cacheDir 跟 vite 的預設目錄相同"
    return match.group(1)


def _passes_env_to_npm_run_dev(command: str, env: str) -> bool:
    # 變數要跟 npm run dev 在同一個指令裡（中間只能有別的變數設定）：放在 ;、&&、| 前面的話只給了前一個指令，
    # 所以變數值裡也不能夾著這些符號
    return re.search(rf"\b{env}=1 (?:\w+=[^\s;&|<>()]* )*npm run dev\b", command) is not None


def _e2e_vite_starts() -> list[tuple[str, str]]:
    """每個起 e2e 用 vite 的地方：playwright 的 webServer 與各 workflow 裡跑 npm run dev 的步驟。"""
    starts = []
    config = (REPO_ROOT / "playwright.config.ts").read_text(encoding="utf-8")
    for entry in config.split("command:")[1:]:
        # 指令可能是好幾段字串接起來的：接好再看
        command = re.sub(r"`\s*\+\s*`", "", entry.split("reuseExistingServer", 1)[0])
        if "npm run dev" in command:
            starts.append(("playwright.config.ts webServer", command))
    workflows = REPO_ROOT / ".github" / "workflows"
    for workflow in sorted([*workflows.glob("*.yml"), *workflows.glob("*.yaml")]):
        document = yaml.safe_load(workflow.read_text(encoding="utf-8"))
        for job_name, job in document["jobs"].items():
            for step in job.get("steps", []):
                if "npm run dev" in step.get("run", ""):
                    starts.append((f"{workflow.name} {job_name}「{step.get('name', '?')}」", step["run"]))
    return starts


def test_every_e2e_vite_start_passes_the_cache_dir_variable():
    env = _e2e_cache_env()
    starts = _e2e_vite_starts()
    # 兩邊都至少要找到一個：找不到代表寫法變了，下面的檢查會空過
    assert any(where.startswith("playwright.config.ts") for where, _ in starts)
    assert any(not where.startswith("playwright.config.ts") for where, _ in starts)
    missing = [where for where, command in starts if not _passes_env_to_npm_run_dev(command, env)]
    assert missing == [], f"這些地方起 vite 時沒把 {env}=1 帶給 npm run dev：{missing}"


def test_app_dev_server_keeps_the_default_cache_dir():
    env = _e2e_cache_env()
    tauri = json.loads((REPO_ROOT / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
    package = json.loads((REPO_ROOT / "package.json").read_text(encoding="utf-8"))
    before_dev = tauri["build"]["beforeDevCommand"]
    # 從 beforeDevCommand 找出 app 實際跑的 script，不寫死 dev
    script = re.fullmatch(r"npm run ([\w:-]+)", before_dev)
    assert script is not None, f"beforeDevCommand 不是 npm run <script>：{before_dev}"
    assert env not in package["scripts"][script.group(1)]
