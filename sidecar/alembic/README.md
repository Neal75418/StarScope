# 這個目錄不在啟動路徑上

`sidecar/alembic/` 只保留一份 2026-01 的初始 schema 作為歷史基準，**沒有任何程式碼
引用它**，`alembic upgrade` 也不會在任何流程中被執行。

實際的 schema 維護在 `db/database.py`：

- `create_all()` — 建立新表
- `ensure_columns()` — 拿 `Base.metadata` 跟使用者的資料庫比對，補上缺少的欄位

加欄位不需要在任何地方登記，非唯一索引也會對齊 model（缺的建立，同名但欄位不同的先
DROP 再建；新欄位、既有欄位都算；不支援 partial 與 expression index）。
只有這些差異**偵測得到**、會拋 `SchemaNeedsMigration` 讓啟動當場失敗：新欄位 NOT NULL
又沒有 server_default；新欄位帶外鍵、`unique=True`、唯一索引或被表級約束涵蓋（用文字寫的
CheckConstraint 除外）；同名的索引在資料庫裡是唯一、在 model 是非唯一。改型別、改名（新名字
被當成新欄位：補得上就補，補不上就拋錯；舊欄位留著）、刪欄位、在既有欄位上加唯一約束或
唯一索引、拿掉它們（上面那種同名索引除外）、需要回填資料——這些
**偵測不到**，會靜默留著差異，只能靠人判斷。
碰到任何一種就是正式引入 alembic 的時機，判準寫在
`.claude/rules/sidecar.md` 的「schema 變更」一節；server_default 不是常數的新欄位會讓啟動以另一種方式
失敗（表裡有資料時），也寫在那一節。

## 為什麼 alembic 在 requirements-dev.txt

它沒有任何執行期消費者：mypy 設了 `exclude = alembic/`，pytest 只跑 `tests/`，
PyInstaller 靠靜態 import 分析所以不會打包它。留在開發依賴只為了讓這個目錄裡的檔案在
編輯器裡解析得出來（`from alembic import op`），以及日後真的要引入時本機已經有它。
真的引入（啟動時跑 migration）時要搬回執行期的 requirements.txt，並跑 `scripts/update-constraints.sh`
重新產生 packaging.lock，打包環境才裝得到。

清理依賴時不要把它當成孤兒移除。
