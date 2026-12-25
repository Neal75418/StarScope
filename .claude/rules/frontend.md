---
paths:
  - "src/**"
  - "e2e/**"
  - "playwright.config.ts"
---

# 前端架構模式

只在讀到 `src/`、`e2e/`、`playwright.config.ts` 時載入。跨層的規則（時區、API 信封、`<a download>`、CSP `blob:`、
`window.confirm`）在根目錄 `CLAUDE.md`；sidecar 啟停的前端閘門在 `sidecar-lifecycle.md`。

## 測試

- ⚠️ **單元測試沒有載入 CSS**（vitest 預設把 CSS 匯入換成空字串）：`toHaveClass("negative")` 對「有對應規則」與「規則根本不存在」完全無法區分，顏色／版面類的回歸測試
  只守得到 class 名那一層。要驗實際外觀得在瀏覽器量 `getComputedStyle()`
- E2E selector：**斷言目標**一律用 `data-testid`（class 名會隨改版消失，測試會變成假綠）；單純要框出一塊範圍再往裡面找時可以用
  class（`page.locator(".alert-rule-form")`）——這種用法壞掉時會直接找不到元素而紅，不會靜默通過
- ⚠️ **新增 E2E spec 時，同時跑的話一支寫的資料會影響另一支（不同瀏覽器跑的同一支也算）、又沒辦法用專屬名稱隔開的，
  要把其中一邊加進 `playwright.config.ts` 的 `DB_MUTATING_SPECS`**（例子見該檔 projects 的說明）——那組 spec 只在 chromium 串行跑
- 所有 E2E 都用專屬 port 8009/1421 與獨立 DB，`reuseExistingServer: false` 是刻意的：否則會接管你正在跑的真實 sidecar，把當天
  feed 提前消耗掉，而 `seen_repos` 是永久的（推薦過的 repo 不會再出現）
- Context Provider 包裹順序：`WatchlistProvider` 在 `I18nContext` 和 `ThemeContext` 內部，也在 `ToastProvider` 內部（它呼叫
  `useToast()`，在 Provider 外會拋錯）。⚠️ `ToastProvider` 要在 `I18nContext` 內：toast 的關閉鈕用 `useI18n`，而容器掛在
  ErrorBoundary 外——放錯時平常沒 toast 看不出來，第一個 toast 跳出就整個視窗白屏。單元測試用全域 i18n mock 抓不到，
  由 `src/__tests__/AppToast.test.tsx` 用真的 App 跳一次 toast 守住
- 測 toast 有沒有出現在畫面上：包真的 `ToastProvider`、看畫面上的文字，不要 mock `useToast`（mock 只驗得到「有呼叫」，
  訊息沒有容器顯示時照樣綠）；包 `WatchlistProvider` 的 wrapper 一定要一起包 `ToastProvider`
- 重構 hooks 時需同步更新測試 mocks
  （例：`useWatchlist` → `useWatchlistState` + `useWatchlistActions`）；測試單一檔案用 `npx vitest run path/to/file.test.tsx`
- ⚠️ **React Query 以 setTimeout(0) 才通知元件**：`act()` 之後立刻斷言「沒出錯／沒變化」會空過，先在 act 裡等一拍
  （`await act(() => new Promise((r) => setTimeout(r, 20)))`）。`createTestQueryClient()` 的 gcTime 0、retry false、staleTime 0
  也會遮住「清掉快取」「hook 自己設的 retry」「新鮮期內也要重讀」這類行為，要釘它們就用 `new QueryClient()` 或帶正式 staleTime 的 client

## React Query 資料層

- **QueryClient 設定**（`lib/react-query.ts`）— staleTime 5min、gcTime 30min、
  查詢不重試（讀取的重試交給 `apiCall`，見下一條；個別查詢不要再加 retry）；**queryKeys 工廠**——型別安全的
  query key 生成器，避免魔術字串；**測試工具** `createTestQueryClient()` 提供零快取零重試的 QueryClient
- ⚠️ **`apiCall` 的重試看 method**：GET 重試 `MAX_RETRIES` 次，其他方法預設不重試——寫入逾時時伺服器可能還在做
  （client 斷線不會取消 handler），重送會讓同一件事並行；回 5xx 時可能已經做了一部分，重送會重做。新增「用 POST 帶參數的唯讀查詢」要明確傳
  `{ retries: MAX_RETRIES }`，忘了的話讀取的容錯會無聲變差；跑得久的寫入另給 `timeoutMs`（見 `constants/api.ts`）
- **追蹤清單頁的寫入走 `WatchlistContext` actions**（addRepo / confirmRemove / fetchRepo / refreshAll / recalculateAll），
  成功後自動 invalidate cache。其他頁（探索頁的加入、取消追蹤、批次加入，設定頁各區塊）可以直接呼叫 API 或用自己的
  `useMutation`；會改到追蹤名單的，照下一條用 `invalidateTrackedRepos(qc)` 重取
- ⚠️ **追蹤名單可能變動的操作（加入、取消追蹤、復原、刪除封存、同步、匯入）之後用 `invalidateTrackedRepos(qc)` 重取**
  （`lib/react-query.ts`），不要只 invalidate `queryKeys.repos.all`：警報規則看不看得到跟著 repo 走（後端把綁在封存 repo 上的
  規則當成不存在），規則快取沒一起重取的話，對過期的規則切換／編輯／刪除會 404，復原的 repo 的規則也不會回來
- ⚠️ **分類篩選用每個 repo 自己的 `category_ids`**（`GET /api/repos` 回傳時就帶著），不另查分類成員（那支端點預設只回 100 筆）。
  分類樹放在 React Query（`hooks/useCategoryQueries.ts`，key 在 `queryKeys.repos` 底下），追蹤名單或分類歸屬一變就跟著
  `invalidateTrackedRepos` 重讀——不要放回 Context 或 local state（以前那樣，設定頁、探索頁的入口碰不到，側欄數量就停在舊值）。
  `invalidateTrackedRepos` 先 cancel 分類查詢再 invalidate，順序不能換：還在第一次載入時 invalidate 只會併進寫入前的請求。
  刪除分類要 `invalidateTrackedRepos`（categories 沒有 AUTOINCREMENT，新分類會重用 id，留著舊的 `category_ids` 會串到新分類）
- 背景星標同步（sidecar 啟動時、launchd 收集器）與背景抓取（排程、收集器）都不會通知前端：`useBackgroundStarSync`
  （WatchlistProvider 掛著）每分鐘讀一次同步狀態，`last_sync_at`、`last_snapshot_at`（最新快照的寫入時間）、
  `last_context_signal_at`（最新情境訊號〔HN、新版本〕的寫入時間：由另外的排程寫，快照時間不會跟著變；upsert 每次都更新，
  內容沒變也會觸發一輪）或 `last_signal_detection_at`（早期訊號最近一次偵測完成的時間：一輪抓取裡每個 repo 都剛抓過時
  快照時間不變、只有偵測做完；每次做完都換新時間，沒有新訊號也會觸發一輪）或 `last_snapshot_cleanup_at`
  （每天清理真的刪掉舊快照的時間：刪的是最舊的，最新快照的寫入時間不變）變了才重讀追蹤名單、儀表板與 diagnostics。
  最新警報的觸發時間不比：儀表板的警報由鈴鐺每分鐘輪詢重讀。同步狀態的 key 也在 `repos.all` 底下，它呼叫 `invalidateTrackedRepos` 要帶
  `exceptSyncStatus`：抓取（排程、收集器、全部重新整理）逐筆寫快照的那幾秒裡，重讀自己會讀到新的值、又觸發一次，
  一路連到寫完。已知成本：app 自己寫快照或同步時間的操作（全部重新整理、單一 repo 重新整理、加入 repo、設定頁手動同步）
  之後用預設的 `invalidateTrackedRepos` 會讀到自己剛寫的值，watcher 當成背景變化再重讀一輪——只多花請求、不影響正確性，不是 bug
- **`onlineManager` 由 `api/sidecarConnection.ts` 獨佔**：預設的 `networkMode: 'online'` 在這裡代表「sidecar 連得上」，
  不是瀏覽器有網路。連不上時查詢暫停、連上後自動接著跑；別處不要 `onlineManager.setEventListener`、
  不要給查詢加 `networkMode: 'always'`。在 Tauri 裡探測還要過 Rust 狀態的閘門（`gateOpen`）：新增的探測入口一律走
  `probe()`，不要直接打 health
- 寫入（mutations 預設 `networkMode: 'always'`）在 sidecar 連不上時立刻失敗，不排隊：每個寫入都要在畫面上說明失敗
- ⚠️ 查詢暫停時 `isLoading` 是 false（`isPending` 才是 true）：所以這次開 app 還沒連上過 sidecar 之前，
  `App.tsx` 不渲染頁面，否則頁面會畫出「你還沒有追蹤任何儲存庫」之類的空狀態
- ⚠️ 要 `reset()` 另一個 mutation 之前先問 `queryClient.isMutating({ mutationKey })`，不要看渲染當下的 `isPending`：
  React Query 以 setTimeout(0) 才通知畫面；對還在跑的 mutation 呼叫 `reset()`，會讓那次請求的結果（包括失敗）不再回到畫面。
  用 `lib/react-query.ts` 的 `resetUnlessRunning`，mutationKey 用 `useInstanceMutationKey` 產生（帶這個元件實例的 useId）：
  離開頁面再回來時，舊實例的請求還在 cache 裡跑，只看共用的 key 會把它算進去，新實例自己的舊結果就清不掉
- ⚠️ **`@tanstack/query-core` 的 `mutationFn` 會收到 `(variables, context)` 兩個參數**（版本查 `package-lock.json`，別寫死在這裡）——直接把單參數的 client 函式當
  `mutationFn` 傳入會多收 context。務必包成箭頭函式：`(id) => deleteInterest(id)`
- **讀取狀態一律用 `loadStatus(query)`**（`lib/react-query.ts`），回傳 `{ready, failed, inProgress, retry}`：讀到了（`ready`）
  才談空不空、才顯示值；讀不到用 `<LoadError>`（說明＋重試鈕），已經讀到的內容留在畫面上；一個區塊靠好幾個查詢時用
  `combineLoadStatus`。⚠️ 不要只看 `isError`：還沒有資料時一重試 React Query 就把 error 清掉，錯誤訊息會在重試期間消失
- ⚠️ 頁面層不要用 `isLoading` 當整頁的閘門：還沒有資料時按重試，`isLoading` 又是 true，整頁被換掉（草稿、焦點、錯誤列都不見）。
  載入中由區塊自己顯示。Dashboard 的整頁閘門看 `load`（`combineLoadStatus`）：還沒全部讀到、也沒失敗過才顯示骨架，失敗過就整頁說讀不到
  （重試中、斷線暫停時都留著）；只看 `isLoading` 或 error 的話，斷線時重試會掉成空頁面或引導卡。新頁面仍由區塊各自顯示，不要照抄整頁閘門
- 包在 hook／Context 裡的查詢要把 `LoadStatus` 往外傳（`useAlertRuleData` 的 `rulesLoad`／`dataLoad`、
  `WatchlistState.reposLoad`）；追蹤清單的查詢錯誤不進 `state.error`（那個橫幅只給操作失敗用）

## 對話框、提示與失敗訊息

- 新對話框：`createPortal` 到 `document.body`、沿用 `.dialog-overlay`／`.dialog`，掛 `useFocusTrap`＋`useEscapeKey`＋
  `useOverlayDismiss`；初始焦點用 effect 設（排在 `useFocusTrap` 之後，見 `CategoryEditModal`、`AddRepoDialog`），不用 `autoFocus` 屬性
  （它比 trap 記下先前的焦點早，關閉後焦點回不去）。
  自己設焦點時 trap 要寫 `useFocusTrap(isOpen, false)`（不給 `false` 它會先聚焦框內第一個可聚焦的元素）；`.dialog` 上掛
  `onKeyDown={(e) => e.stopPropagation()}`（頁面的快捷鍵才收不到框內的按鍵；Esc 與 Tab 的處理掛在 capture 階段就是以此為前提）；
  頁面層掛在 document 的快捷鍵另外要在有 `[aria-modal="true"]` 時不動作：點了框內的文字，焦點會落在框外（遮罩或 body），
  按鍵不經過 `.dialog`（見 `Discovery` 的「/」）；`role="dialog"`、`aria-modal`、`aria-labelledby` 照 `CategoryEditModal`
- 只在滑過時出現的按鈕，同一條規則要一併寫 `:focus-within`，不然 Tab 到時是隱形的；藏的方式不用 `display: none`
  （對話框開著時它是藏著的，display: none 的元素接不住焦點，關閉時焦點就還不回來）。前者由
  `src/__tests__/hoverRevealedControls.test.ts` 擋
- 寫入失敗的 toast 用 `describeWriteFailure(err, t, copy)`（`utils/writeFailure.ts`）：依後端的狀態碼與 `code` 給原因；
  逾時要說「不確定有沒有完成」，這時用 warning 不用 error；任何失敗後都重讀
  受影響的資料，逾時再用 `keepRefetchingAfterTimeout` 定期重讀一陣子，範例見 `CategorySidebar` 與 `useCategoryTree`；
  後端的原始 `detail` 不上畫面。
  ⚠️ 它只會說「沒做成」：結果其實是使用者要的錯誤（例如加入時的 `ALREADY_TRACKED`、
  取消追蹤時不帶 `GITHUB_NOT_FOUND` 的 404）要由呼叫端先攔下、改用 info toast，見 `Discovery.tsx` 的 `reportAddFailure`／
  `handleFeedUnstar`——不攔的話「已經在追蹤清單」會被說成「沒有加入追蹤清單。請再試一次。」。成功時本來就不提示的動作（通知的標已讀、清除）攔下後也不提示，見 `useNotificationActions` 的 `isAlertGone`。其他寫入（重複建立的 409、
  刪除已經不在的 404）要逐個端點看後端的意思：同一個 404 也可能是「當成不存在」（綁在封存 repo 上的警報規則），
  那不是使用者要的結果
- toast：錯誤與警告 10 秒、其餘 4 秒；滑鼠或鍵盤看得到的焦點（`:focus-visible`）停在上面、視窗看不到時不倒數；同類型同一句只留最新一則

## 輪詢與計時器（兩個 hook，別選錯）

`hooks/useSmartInterval.ts` 匯出兩個，差別在**暫停的條件**，不是實作細節：

- `useSmartInterval(ms)` — 給 React Query 的 `refetchInterval`。隱藏**或離線**時暫停。
- `useVisibleInterval(cb, ms | false)` — 給顯示用計時器（相對時間、倒數）。**只看可見性**，
  因為倒數與網路無關，離線時該繼續走。恢復可見時會先補跑一次再重啟計時——
  隱藏期間畫面上的值已經過期，只重啟計時的話使用者會盯著一個舊值直到下一次 tick。

⚠️ 唯一刻意不套的地方是 `api/sidecarConnection.ts` 的 health 探測：它**必須**在頁面隱藏時繼續跑，
否則偵測不到 sidecar 復活，橫幅會一直掛著。該處有註解說明，不要「順手修正」。

## For You Feed 資料層

- `useFeed()` 的 `stats` 尚未載到時是 `null`，**不要用 0 佔位**——那會被讀成「真的是 0 次」
- **自動產生機制**：只在 GET /feed 的 `has_interests` 為 true、`generated` 為 false（後端記下這一天用目前的興趣與排除字詞
  產生過、每個興趣都搜過時是 true，見 `feed_generator.generate_feed`）、`interests_rejected` 為 false（同一天用同一組搜過、
  每個興趣都被 GitHub 拒收時是 true，這時 `generated` 是 false）、今日 feed 是空的、沒有在重讀（`fetchStatus` 不是 idle
  時快取裡的值可能是改興趣之前的，含斷線暫停）、且這次掛載裡這一天還沒產生過（看產生 mutation 的 `variables` 與它回的
  `feed_date`：快取是前一天的空推薦時，送出的是前一天、後端產生的是今天）時才 `generateFeed`。沒有興趣時不產生
  （只會回 0，還計入本機 6 次／分鐘限流）。因連不上資料引擎而失敗時，`useSidecarPhase()` 從非 up 變回 up 才再產生一次。
  真的空時不給重試鈕，依 `has_interests` 說去新增興趣或今天沒有新的；讀不到給 `load.retry`，產生失敗給 `generate.retry`（每個興趣都被 GitHub 拒收時不給：說明叫使用者到設定頁改興趣，見 `retryWontHelp`）。
  後端每個興趣都沒搜到時拋錯（見 `_explain_unsearched`），不回 0
- 今天每個興趣都被 GitHub 拒收：讀到 `interests_rejected` 就由 `generate.failure` 給 `INTERESTS_REJECTED`（正在重讀時不給，可能剛改了
  興趣），不送產生；產生時才被拒收的，要重讀今日 feed（`onError` 失效 `feed.today`），不然快取 5 分鐘內回來又會送一次
- ⚠️ 產生的 mutation 刻意用**共用的** `GENERATE_FEED_KEY`，不用 `useInstanceMutationKey`：產生中離開探索頁再回來，新的掛載要把
  舊實例還在跑的那一個算進去，才不會再送一次（後端兩個一起把每個興趣搜一遍）。送出前同步問 `queryClient.isMutating`
  （擋 StrictMode 掛載時 effect 連跑兩次、重試連按）；effect 依賴 `useIsMutating`，別處的那一個做完時才會重新判斷
- `useFeed()` 分開回傳 `load`（今日 feed）、`rereadingEmpty` 與 `generate`（`inProgress`／`failure`／`retry`）：產生失敗時查詢仍成功
  回傳空清單，只看 `load` 會把 API 失敗說成「今天沒有新的推薦」。`generate.inProgress` 也涵蓋「讀到空清單、還沒產生過」、「產生完等
  今日 feed 重讀回來」（用 `refetch`：斷線時 `invalidateQueries` 碰到暫停的查詢會直接 resolve）與別的掛載送的還在跑；
  `rereadingEmpty`（空的今日 feed 正在重讀）時畫面也是骨架，才不會照舊快取先閃一下空狀態
- `useInterests()` 的寫入用 `mutateAsync` 回傳 Promise（呼叫端依實際結果決定 toast）；興趣與排除字詞的新增、移除（成功或失敗）
  都一併失效 `feed.today`：`has_interests`、`generated`、`interests_rejected` 在快取裡 5 分鐘內算新鮮。不另外猜要寫什麼進快取，
  重讀回來才算數

## 自上次以來摘要（Dashboard 段一）

- 「新」＝資料列 id 大於游標，不是時間：release／HN 是 upsert（重抓會刷新 `fetched_at`），`published_at` 可能早於得知的時間
- `POST /api/digest/seen` 帶 GET 回應的 cursor（不是當下最大 id）；後端只進不退，但刪除規則／repo／context 清理後會壓低
  （表沒有 AUTOINCREMENT，id 會重用）
- `queryKeys.digest` 刻意不在 `dashboard` 底下：Dashboard 重整會 invalidate 整棵，重抓只回新項目會蓋掉這批；重整改走 `appendNew`
- `useDigest` 只在 `canMarkSeen`（面板真的渲染）時送 seen，每個快取物件只送一次——重新掛載重送舊 cursor 會把壓低的游標抬回去
- 自動附加：diagnostics 的 `fetch_in_progress` 由 true 轉 false（抓取結束；給 `useDigest` 的是 `lastReadFetchInProgress`，讀不到時維持
  上一次的值，不是給畫面的 `isFetchInProgress`）；同步狀態的 `last_context_signal_at`、`last_signal_detection_at`、
  `last_triggered_alert_at` 任一個跟基準不同（HN 與新版本的排程、警報檢查都不持有抓取的鎖，抓取結束那一刻還沒寫；launchd
  收集器在另一個行程抓取與偵測，`fetch_in_progress` 看不到）；掛上後、讀到一份掛上之後才讀的同步狀態為止，`last_snapshot_at`
  也比（在別頁開始並結束的抓取）。基準是讀到畫面上這份摘要時快取裡的同步狀態（`readDigest`，Dashboard 與啟動頁的預抓都用），
  以 QueryClient 為 key 放模組層級，離開再回來不歸零；讀的時候還不知道同步狀態就不更新基準（沒有基準時，讀到同步狀態時補一次）。
- 啟動頁先等 sidecarConnection 連上（最多到 `STARTUP_GRACE_MS`）再給 digest 1 秒：發行版的 sidecar 啟動可能要幾十秒

## Watchlist Context + useReducer

資料層由 React Query 管理，Context 只負責 UI 狀態（`repos` 由 Provider 從 React Query 併入，reducer 不寫）；
`LoadingState` 用 Discriminated Unions 消除不可能狀態。Context 分兩層：`WatchlistStateContext`（只讀狀態）／
`WatchlistActionsContext`（業務邏輯），actions 的參照不跟著 state 換。selector hooks（`useSortedFilteredRepos()`、
`useLoadingRepo()`、`useIsRefreshing()`、`useIsRecalculating()`、`useIsInitializing()`）從 state 取出頁面要用的片段，底層是同一個
context：state 任何一處變了，用到它們的元件都會重新渲染，省下的只有 `useSortedFilteredRepos()` 裡 `useMemo` 包住的篩選與排序。
測試策略是 mock `useWatchlistState`、`useWatchlistActions`。

## React-Window 虛擬滾動（v2 API，陷阱多）

- **v2 使用 `rowComponent` prop，不是 v1 的 `children` render prop**（版本查 `package.json`，別寫死在這裡）
- `List` 的必填 props 是 `rowComponent`、`rowCount`、`rowHeight`、**`rowProps`**——`style` 是**選填**（型別定義裡有 `?`）。
  實務上 `style` 要給高度才捲得動，但漏掉 `rowProps` 才是唯一會讓 `tsc` 紅字的那個
- ⚠️ `rowComponent` **必須是模組層級的穩定引用**，資料一律走 `rowProps`。v2 內部是
  `useMemo(() => memo(rowComponent), [rowComponent])`——在元件內定義 row component 會讓每次 render 整張表重掛
- 列高：`RepoList` 用 `useDynamicRowHeight`（ResizeObserver 量每一列的 border box），列高跟著內容走；卡片間距是
  `.virtual-repo-item` 的上下 padding（量得到，margin 量不到；上方的 2px 給滑過時上浮的卡片）。快取以位置為 key，順序變了
  react-window 會在 rowProps 換了之後重新觀察、照新位置再量一次（RepoRow 要展開 `ariaAttributes`，react-window 靠 aria-posinset 對位置）。不要改回寫死的列高：
  有徽章且描述兩行的收合卡片、展開的圖表、HN 討論面板、回填列換行、重讀失敗多一列都會被裁掉。代價：高度一變會畫出一格
  位置錯的畫面（RO 的 setState 下一格才生效）；可視區上方的列改變高度時畫面不保持位置（捲回開過 HN 討論的列、批次徽章晚到、可視區上方展開中的 HN 討論跟著追蹤清單
  重讀後多了文章或「沒有更新成功」那一列）
- 圖表展開狀態由 `RepoList` 層級的 `expandedCharts: Set<number>` 管理：列被虛擬化卸載再掛回時圖表要保持展開，不能放回卡片自己的 state
- ⚠️ `List` 沒給 `rowKey` 時**預設拿 index 當 key**：列裡有元件 state（圖表的時間範圍、HN 討論面板）時，位置一變（排序、
  篩選、新增、刪除）state 就換給別的 repo。`RepoList` 傳模組層級的 `repoRowKey`（repo id）；它在 render 時被呼叫、不會自動 memo，
  引用要穩定
- **避免**：直接傳 `itemData` 到 `List`（改用 `rowProps`）；在 `RowComponent` 中用 inline arrow 當 memoized 子元件的 callback
  （會破壞 `RepoCard` 的 `memo`）——`onChartToggle` 因此設計成接受 `(repoId: number)` 參數
