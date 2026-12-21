# 背景收集器的 launchd 設定

`com.nealchen.starscope.collector.plist` 讓 launchd 每小時跑一次 `sidecar/run_jobs.py`，做什麼見它的 docstring。

它跑的是另一份固定在發佈版本的 clone（`~/.local/share/starscope-collector`），不是開發用的 repo。repo 裡還沒提交的改動、
升依賴時改到一半的 venv，才不會被每小時那一輪拿去寫 `~/.starscope` 的真實資料。開發模式的 app 仍然跑 repo 的程式、用同一份資料。

## 建立

```bash
REPO=<開發用 repo 的絕對路徑>
TAG=<最新的發佈 tag，例如 v1.2.0>
git clone --branch "$TAG" "$REPO" ~/.local/share/starscope-collector
cd ~/.local/share/starscope-collector/sidecar
python$(cat ../.python-version) -m venv .venv
.venv/bin/pip install --require-hashes --only-binary :all: -r packaging.lock
mkdir -p ~/.starscope
cp "$REPO/scripts/launchd/com.nealchen.starscope.collector.plist" ~/Library/LaunchAgents/
launchctl bootout gui/$(id -u)/com.nealchen.starscope.collector 2>/dev/null
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.nealchen.starscope.collector.plist
```

- Python 版本讀 clone 裡的 `.python-version`：那個版本的程式與 `packaging.lock` 都是照這一版準備的。
- 依賴照發版打包的方式裝：`packaging.lock` 每個套件都帶雜湊，裝到的版本跟安裝檔裡的一樣。
- `mkdir`：日誌寫在 `~/.starscope/jobs.log`，沒開過 app 的電腦還沒有這個資料夾。
- plist 從開發用的 repo 複製：clone 裡的是那個版本當時的 plist，路徑可能不同。`REPO` 要寫絕對路徑，複製時已經 `cd` 到別處。
- 先 bootout：舊的 job 還載入著的話（例如 clone 搬家或刪掉之後重建），bootstrap 會失敗。
- `RunAtLoad` 會在載入當下先跑一輪，看 `~/.starscope/jobs.log` 最後一行的心跳是不是 `ok`。

## 發版後更新

```bash
REPO=<開發用 repo 的絕對路徑>
TAG=<新的發佈 tag>
launchctl bootout gui/$(id -u)/com.nealchen.starscope.collector
cd ~/.local/share/starscope-collector
git fetch --tags origin
git checkout "$TAG"
cd sidecar && rm -rf .venv && python$(cat ../.python-version) -m venv .venv
.venv/bin/pip install --require-hashes --only-binary :all: -r packaging.lock
cp "$REPO/scripts/launchd/com.nealchen.starscope.collector.plist" ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.nealchen.starscope.collector.plist
```

- 先停再換：換到一半剛好碰上一輪的話，那一輪會用一半新、一半舊的程式。
- 停的時候正在跑的那一輪會被中止，挑心跳剛寫完的時候做。每一輪的間隔從載入那一刻算起，不對齊整點。
- 中途哪一步失敗，收集器都會停著，直到 bootstrap 或下次登入（登入時 launchd 會自己載入 LaunchAgents 裡的 plist）：
  修好再載入，或 checkout 回原本的 tag 重建。
- venv 整個重建：只在舊的上面裝新版的話，新版不再需要的套件會留在裡面。
- plist 也重新複製：範本改過的話（例如加了環境變數），不複製就套不上。
- 載入後一樣看 `jobs.log` 的心跳。
