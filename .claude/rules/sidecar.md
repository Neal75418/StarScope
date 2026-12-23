---
paths:
  - "sidecar/**"
  - "scripts/update-constraints.sh"
  - "scripts/launchd/**"
---

# Python sidecar 的約定與陷阱

只在讀到 `sidecar/`、constraints 腳本、launchd plist 時載入。指令、venv、資料庫位置、時區規則、API 信封在根目錄
`CLAUDE.md`；啟停、看門、smoke test 在 `sidecar-lifecycle.md`。

## 依賴與測試環境

⚠️ **Python 依賴分三份宣告、兩份鎖**：
- `requirements.txt`：執行期依賴，只宣告範圍。CI 的 E2E 只裝它（跟打包同一份依賴，誤放到 dev 檔的執行期依賴會在那裡啟動失敗）。
- `requirements-dev.txt`：用 `-r` 帶進執行期依賴，再加測試與 lint 工具。本機 venv 與 CI 的後端測試裝這個。
- `packaging.in`：打包環境的輸入（執行期依賴＋pyinstaller）。
- `constraints.txt`：開發機 venv 的 pip freeze，test.yml 以 `-c constraints.txt` 安裝。鎖不到開發機沒裝的平台限定套件
  （Linux 的 SecretStorage 等）——只影響 test.yml 的測試與 E2E（Linux）。
- `packaging.lock`：`packaging.in` 在 constraints 的版本下用 uv 解出各平台適用的一份、每個套件附雜湊；打包環境
  （setup-sidecar）只用 `--require-hashes --only-binary :all:` 裝它，平台限定套件也鎖住。constraints 沒鎖的平台限定套件
  （cryptography、tzdata…）每次重產都取當下最新版，commit 前看一下鎖檔的 diff。

兩份鎖都不要手改。venv 要跟 constraints.txt 一致（`cd sidecar && .venv/bin/pip install -r requirements-dev.txt pyinstaller -c constraints.txt`，
以下稱「同步 venv」）。升級流程：同步 venv → `pip install -U <套件>` → 跑測試 → `scripts/update-constraints.sh` → commit
constraints.txt 與 packaging.lock，改了 requirements 檔的範圍就連它一起（venv 要裝 pyinstaller、本機要有 uv，缺了腳本會擋）。
packaging.lock 有變時，在該分支手動跑 `verify-sidecar.yml`：PR 上沒有任何 CI 會照 `--require-hashes --only-binary :all:` 裝它，
某個平台缺 wheel 要等到發版預演才看得到。
腳本寫入前會比對：venv 比 constraints 舊、少了套件或有比對不了的行時擋下並列出差異（`scripts/compare_constraints.py`），
真的要降版或拿掉套件才加 `--allow-downgrade`。`tests/test_constraints.py` 從 requirements-dev.txt 跟著 `-r` 走，守住每個
requirement 都有鎖且在範圍內；`tests/test_packaging_lock.py` 守住鎖檔的版本跟 constraints 一致、每個套件都有雜湊、
packaging.in 的每個套件都在裡面、只在鎖檔裡的套件都是開發機用不到的平台限定套件。

Dependabot 的 pip PR：每月一個 python group，加上 sqlalchemy、ruff、mypy 與各個 major 的獨立 PR。它們只改 constraints.txt
（範圍容不下新版時才把上限往上推）。
- 動到 packaging.lock 裡的套件時 CI 會紅（鎖檔沒跟上），照下面四步處理。
- sqlalchemy、ruff、mypy 的 minor PR 會讓 `test_dependabot` 紅（範圍被推成跨兩個 minor）：把範圍改回鎖在新的 minor
  （例如 `ruff>=0.17.0,<0.18.0`），sqlalchemy 另外送審，再照下面四步處理。
- 只動開發工具 patch 的 PR（不在鎖檔）是綠的，可以直接合；**合併後 pull 最新的 main 再同步 venv**（不要 checkout PR 的分支，
  它落後 main，在那裡裝會把別的套件降版）。

一次只處理一個 PR，開始前先確認它已經 rebase 到最新的 main（可以留言 `@dependabot rebase`）。**不要**用 `pip install -U`
（會裝到沒過 cooldown 的最新版，也跟 PR 內容不同）：
1. `gh pr checkout <n>`，同步 venv（裝 PR 鎖的版本）。裝不起來時，照 pip 錯誤訊息的要求把衝突的那一行改成兩邊都滿足的版本：
   Dependabot 對每個 pin 各自取最新版、不檢查彼此相容。寧可把較新的那一邊退回，也不要為了相容去裝還沒過 cooldown 的版本
2. `.venv/bin/pip check`，跑測試
3. `../scripts/update-constraints.sh`：以 venv 為準重寫 constraints 並重產 packaging.lock。第 1 步做完仍被擋、而且列出的套件已經
   沒有人依賴（`pip show <套件>` 的 Required-by 是空的，多半是別的套件升級後不再需要它）：先 `pip uninstall` 它，再加
   `--allow-downgrade`
4. 看過 constraints 與鎖檔的 diff（照第 1 步改過 pin 時，constraints 跟 PR 不同是預期的），推到同一個 PR；鎖檔有變就在該分支
   手動跑 `verify-sidecar.yml`（Dependabot 的分支在同一個 repo，可以直接觸發）

⚠️ conftest 的 GitHub 憑證與外網隔離**別拿掉**（`client` 測試打的端點——刪除 repo 會到 GitHub 取消 star、查 rate limit——走
`get_github_service()`，照 Keychain → 資料庫 → 環境變數解析 token；沒有隔離的話本機測試會拿真 token 打 GitHub）：
- conftest 開頭、任何 import 之前設 `PYTHON_DOTENV_DISABLED=1`：`main.py` import 時的 `load_dotenv()` 從 `main.py` 所在目錄
  往上找第一個 `.env`（設了 trace function 時改從 cwd 找），沒有 `sidecar/.env` 時找到的是 repo 根目錄那份放著真 token 的；
  收集階段就可能 import main。第二道：`GITHUB_TOKEN` 設成**空字串佔位而不是刪掉**（python-dotenv 1.2 以前不認那個開關，
  `load_dotenv()` 會補回不存在的 key、不覆蓋已存在的）
- session autouse fixture `isolate_github_credentials`：keyring 換成 null
- `block_real_network`：httpx 的真 transport 一律拋錯（MockTransport、TestClient 不受影響）。它只擋流量：錯誤一樣被 lifespan
  吞掉、全套照樣綠，只在 captured log 留一行「測試不能連外網」——漏 mock 不會因此浮上來

conftest 沒拿到 `STARSCOPE_DATA_DIR` 時會自己指到暫存目錄（`tests/test_suite_isolation.py` 守住）：預設的 `~/.starscope`
是真實資料，而 APScheduler 的 jobstore 用的是真的 `DATABASE_URL`：沒 mock 排程器就跑 lifespan 的話會把排程寫進去，
測排程器本身、自己跑 lifespan 的測試也會在資料目錄建資料庫檔。client 測試的 lifespan 由 conftest 的 `inert_lifespan`
擋下（patch 打在 `main` 上：main 在模組層級用名稱 import 排程器的函式）

測試自己 `create_engine` 的要在收尾時 `dispose()`：`pytest.ini` 把沒關的連線當成錯誤，紅的是回收剛好發生的那條測試、
不一定是漏的那條；查法見 `pytest.ini` 的註解。

## schema 變更：不走 alembic

`sidecar/alembic/` 存在，但**不在啟動路徑上**——那個目錄只有一份 2026-01 的初始 schema，沒有任何程式碼引用它。實際機制是
`init_db()` 的兩步：`create_all()` 建新表，`ensure_columns()` 直接拿 `Base.metadata` 跟使用者的資料庫比對、少什麼補什麼——
**加欄位不需要登記在任何地方**（以前是手工清單：漏登記時開發者的空資料庫一切正常，只有既有使用者會炸「no such column」，
本機重現不出來，所以改成從 model 推導）。

**它只做兩件事：加「可為空（或有常數 server_default）的欄位」、把非唯一索引對齊 model**（缺的建立，同名但欄位不同的先 DROP 再建；
新欄位與既有欄位都算；不支援 partial 與 expression index）。偵測得到的差異——新欄位 NOT NULL 又沒有 server_default、
新欄位帶外鍵／`unique=True`／唯一索引／表級約束（用文字寫的 CheckConstraint 除外）、同名的索引在資料庫裡是唯一而 model 是非唯一——
會拋 `SchemaNeedsMigration` 讓啟動當場失敗；其他差異**偵測不到**，會靜默留著，不要指望啟動失敗來提醒你（改名的新名字會被當成
新欄位：補得上就補，補不上就拋錯；舊欄位留著）。新欄位的 server_default 不是常數（例如 `func.now()`）時是另一種：表裡有資料就
啟動失敗（SQLite 丟 `OperationalError`），表是空的卻補得上，所以空的資料庫測不出來。

⚠️ **下列任一成立就該正式引入 alembic，不要憑感覺**：

- 改欄位型別、改名、刪欄位
- 在**既有欄位**上加唯一約束或唯一索引（非唯一索引 `ensure_columns()` 會補；唯一的偵測不到：有 upsert 的表會在
  `ON CONFLICT` 炸，沒有的會靜默收下重複資料），或拿掉它們（只有同名索引由唯一改成非唯一會讓啟動失敗；其他拿法偵測不到，
  資料庫裡那個唯一索引還在、繼續擋重複值）
- 需要回填或轉換既有資料
- 需要辨識並拒絕不相容的資料庫

引入時 alembic 會自帶版本表，所以**現在不要先發明一個手工維護的 schema 版本號**。`AppSettingKey.LAST_OPENED_APP_VERSION`
記的是「上次開啟這個 DB 的 app 版本」，用途是診斷（外部使用者沒有遙測），不是遷移依據。

**schema 變更必須維持加法**：安裝版、背景收集器與開發模式可能跑不同版本的程式碼（收集器固定在發佈版本、每小時都會寫入），
卻共用 `~/.starscope` 同一個資料庫。
`ensure_columns()` 只新增欄位、把非唯一索引對齊 model，舊版程式會忽略它不認識的欄位與資料表，所以加法變更兩邊都能用；
改名、刪欄位、改型別會讓其中一邊壞掉；非唯一索引要改欄位就換名字，同名不同欄位會被兩邊的 `ensure_columns()` 輪流 DROP 再 CREATE。
同一個資料庫也存著 APScheduler 的排程：job 的 id 與函式只能新增，不能改名或刪除——另一個版本還原不了的 job 會被刪掉。
只靠新版寫入才成立的資料條件（例如只有 Python 端 `default=`、沒有 `server_default` 的欄位），舊版寫入的資料列不會滿足。

## endpoint 沒有 await 就寫 `def`

Session 是同步的：`async def` 裡的查詢跑在 event loop 上，連線池用完時 checkout 會卡住整個 loop，
佔著連線的請求又等 loop 來收尾 get_db，形成死鎖。症狀是前端整排停在 Loading，連 preflight 都不回，要等 30 秒 pool timeout 才鬆開。
測試的 `StaticPool` 看不到這個問題；`tests/test_endpoint_concurrency.py` 守住。
有 await 的 endpoint（如 `feed/generate`）、啟動同步、排程 job 仍在 loop 上做 DB，靠 engine 用 `NullPool`
（`create_app_engine`）不排隊撐住。⚠️ 別改回有上限的連線池：連線佔用數跟著進行中的請求數走，加大池子也擋不住。
正式用的 engine 要設 `hide_parameters=True`：SQLAlchemy 的錯誤字串預設附上 SQL 參數的值，會跟著寫進 log（理由見
`create_app_engine`；`tests/test_db_errors_hide_values.py` 兩個 engine 各一條）

## 封存的 repo：查別張表要 join Repo

取消追蹤＝封存（`unstarred_at` 有值），資料全留、復原後整組回來；一般畫面上它要跟永久刪除一樣看不到、不算進任何數字。
`db/soft_delete.py` 讓每個 SELECT 自動排除封存的 `Repo`，但**只管得到查詢裡出現的 Repo**：查別張表（RepoCategory、AlertRule、
TriggeredAlert、RepoSnapshot、Signal、ContextSignal、EarlySignal…）沒有 `.join(X.repo)` 的話，封存 repo 的資料會被列出或
算進數字，關聯則載入成 None、拿來用就 500。

- outer join 時封存條件落在 ON 子句（封存的 repo 以 NULL 出現），要自己過濾（例：`routers/alerts.py` 的 `_visible_rules`）；
  要看得到封存的列用 `include_archived()`
- ⚠️ `tests/test_archived_repos_hidden.py` 逐一比對每個 GET 端點在「封存」與「永久刪除」下的回應，必須一樣；回應會跟著封存變的
  端點要列進 `CHANGES_WHEN_ARCHIVED`（雙向比對，新端點沒列會紅）
- ⚠️ AlertRule、TriggeredAlert、RepoCategory、SimilarRepo 的刪除只靠 DB 的 `ON DELETE CASCADE`：自己建 engine 要掛
  `set_sqlite_pragma`（開 foreign_keys），否則刪不乾淨——conftest 的 test engine 已掛

## 本機防護與 middleware 順序

- `SessionAuthMiddleware`：只在 Tauri 注入 secret 時生效（正式版）；手動啟動的 sidecar（start-dev.sh、e2e）整個放行；
  擋不住同一使用者的程式（macOS 量過讀得到 sidecar 的環境變數，範圍見 `session_auth.py` 的 docstring）
- `LocalRequestGuardMiddleware`：不分模式，Host 必須是 loopback、帶 Origin 就必須在 `ALLOWED_ORIGINS`
- ⚠️ `add_middleware` 後加的在外層：`CORSMiddleware` 必須**最後** add。沒接住的例外由 `UnhandledErrorMiddleware`
  轉成 500 才會經過 CORS。順序錯了，內層的 403／500 不帶 CORS header，前端只顯示「Network error」
  （`tests/test_cors_on_error_responses.py` 守住）
- ⚠️ 第二層擋不住跨站 GET（`<img src>` 不帶 Origin）⇒ **GET 端點不能改資料、不能寫 GitHub**
- ⚠️ 改 Tauri 平台或 scheme 時同步 `get_allowed_origins()`：漏一個＝那個平台每個請求 403（Windows 是 `http://tauri.localhost`）

## 服務間依賴

查法：`grep -rn "from services\." sidecar/services/`。⚠️ **頂層 grep 抓不全**——`scheduler.py` 與 `github.py` 有函式內
延遲 import 用來迴避循環依賴，不掃函式體會漏掉。`scheduler.py` 是排程樞紐，匯入 **9 個** service（alerts、anomaly_detector、
backup、context_fetcher、feed_generator、github、release_fetcher、settings、snapshot）：改 alerts 或 anomaly_detector 都會碰到它。

## 無頭收集器（不開 App 也收資料）

`sidecar/run_jobs.py` 由 launchd 每小時跑一次（plist 在 `scripts/launchd/`，裝在 `~/Library/LaunchAgents/`）。**做什麼、
為什麼安全、離線怎麼辦，都寫在它的 docstring 裡**——不在這裡複述。跑的是 `~/.local/share/starscope-collector` 那份固定在
發佈版本的 clone，不是這個 repo：改 repo 的 sidecar 不會影響收集器；發版後照 `scripts/launchd/README.md` 更新那份。

- 生死看心跳：`~/.starscope/jobs.log` 裡每輪一行 `[collector] <開始時間> <結果> in Ns`（丟出例外時是 `… FAILED after Ns: …`）。
  停止更新＝launchd 斷了（最常見原因：那份 clone 搬家或刪掉，plist 裡的絕對路徑失效）
- 與開著的 App 併發安全的關鍵是「skip 查 DB 的 fetched_at」，不是行程內的鎖
- ⚠️ dev 模式下改 `sidecar/` 的檔案會觸發 uvicorn 熱重載＝重跑啟動序列（star 同步＋抓取）。重載風暴可能把 star 同步殺在半路
  留下鎖——鎖有 10 分鐘 TTL 會自癒，看到「already_running」先看時間再懷疑卡死
- collector 的日誌（INFO 以上）跟心跳寫在同一個 jobs.log：`run_jobs.main()` 呼叫 `setup_logging(level="INFO", log_dir=None)`，
  只寫 stdout，不寫 App 的 `starscope.log`（兩個行程各自輪替同一個檔會互相干擾）。DEBUG 看不到（例如新版本在間隔內跳過那一行）。
  這一輪自己寫的行帶 `[collector]`，job 寫的照舊是 `[排程] [job_id]`：看「`[collector] 收集開始`」後面接的 job_id
- ⚠️ jobs.log 沒有輪替：一輪 20 幾行、跟追蹤幾個 repo 無關。**不要加逐 repo 的 INFO**；逐 repo 的只記發生時才有的事（抓取失敗、觸發警報、改名）
- GitHub 限流到什麼時候記在 DB（帶 token、不帶 token 兩個鍵），App 與 collector 的背景工作都看它（`services/github.py` 的
  `note_core_rate_limit`、`core_rate_limited_until`）；只記在行程記憶體的狀態（例如 `GitHubService.token_rejected`）擋不住
  另一個行程。被限流跳過時的 log 是 INFO（collector 的也在 jobs.log）；抓取或抓新版本被擋時心跳也帶 `GitHub rate limited until …`，
  星標同步被擋時到什麼時候看 `[Star 同步] GitHub 限流中，… 之前不在背景同步` 那一行
