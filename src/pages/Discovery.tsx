/**
 * Discovery 頁面，搜尋與探索 GitHub repo，支援關鍵字＋時間區間＋語言篩選。
 */

import { useState, useCallback, useMemo, useRef, useEffect } from "react";
import type { Dispatch, SetStateAction } from "react";
import { interpolate, useI18n } from "../i18n";
import { useDiscovery } from "../hooks/useDiscovery";
import { useSelectionMode } from "../hooks/useSelectionMode";
import { useViewMode } from "../hooks/useViewMode";
import { useWatchlistState, useWatchlistActions } from "../contexts/WatchlistContext";
import { useToast } from "../components/Toast";
import { AnimatedPage } from "../components/motion";
import { PageTitle } from "../components/PageTitle";
import { LoadError } from "../components/LoadError";
import { normalizeRepoName } from "../utils/format";
import {
  describeWriteFailure,
  failureTone,
  isGoneLocally,
  isRequestTimeout,
} from "../utils/writeFailure";
import { keepRefetchingAfterTimeout } from "../lib/react-query";
import { addRepo, unstarRepo, DiscoveryRepo } from "../api/client";
import { ApiError } from "../api/types";
import { ERROR_CODES } from "../constants/errorCodes";
import type { PersonalizedRecommendation, FeedItem as FeedItemType } from "../api/types";
import {
  DiscoverySearchBar,
  TrendingFilters,
  TrendingPeriod,
  ActiveFilters,
  DiscoveryFilters,
  DiscoveryResults,
  RecommendedForYou,
  BatchAddBar,
  ForYouFeed,
} from "../components/discovery";

export function Discovery() {
  const { t } = useI18n();
  const toast = useToast();
  const discovery = useDiscovery();
  const { setKeyword, setPeriod, filters: discoveryFilters, reset: resetDiscovery } = discovery;
  const selection = useSelectionMode();
  const { viewMode, setViewMode } = useViewMode();
  const { repos: watchlist, reposLoad: watchlistLoad } = useWatchlistState();
  const { invalidateRepos } = useWatchlistActions();

  const searchInputRef = useRef<HTMLInputElement>(null);
  // 正在加入的儲存庫，兩區分開記：搜尋結果用 GitHub id、推薦區用本機 id。兩種 id 會剛好同號，
  // 記在一起的話另一區同號的卡片也顯示加入中、按了沒作用
  const [addingResultIds, setAddingResultIds] = useState<Set<number>>(new Set());
  const [addingRecIds, setAddingRecIds] = useState<Set<number>>(new Set());
  // 追蹤本地新增的 repo 以即時反映 UI：卡片上的名稱 → GitHub id（不知道時是 null）
  const [locallyAdded, setLocallyAdded] = useState<Map<string, number | null>>(new Map());
  const rememberAdded = useCallback((fullName: string, githubId: number | null) => {
    setLocallyAdded((prev) => new Map(prev).set(normalizeRepoName(fullName), githubId));
  }, []);
  // 使用者是否曾主動點擊 Trending period 按鈕（決定是否切到搜尋結果視圖）
  const [userBrowsedTrending, setUserBrowsedTrending] = useState(false);

  // 鍵盤快捷鍵：「/」聚焦搜尋框
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // 對話框開著時不動作：點了框內的文字，焦點會落在框外（遮罩或 body），按鍵不經過對話框、一路傳到這裡
      if (document.querySelector('[aria-modal="true"]')) return;
      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  // 建立 watchlist full_name 的 Set 以快速查找（含本地新增的）
  const watchlistFullNames = useMemo(
    () =>
      new Set([...watchlist.map((r) => normalizeRepoName(r.full_name)), ...locallyAdded.keys()]),
    [watchlist, locallyAdded]
  );

  // 本地記下的名字只撐到追蹤清單重讀到它為止，之後以清單為準：否則別處把它移出清單之後
  // （背景同步、逾時後才做完的取消追蹤），這裡還一直顯示已追蹤，再按取消又查不到 id。
  // 記下名字時也要比一次：清單可能在加入的回應回來之前就讀到它了，之後的重讀是同一個陣列。
  // 名稱或 GitHub id 有一個對上就算讀到了：從名稱過期的卡片加入時，清單裡是新名稱，只比名稱永遠收不掉
  useEffect(() => {
    const caughtUpNames = new Set(watchlist.map((r) => normalizeRepoName(r.full_name)));
    const caughtUpIds = new Set(watchlist.map((r) => r.github_id));
    setLocallyAdded((prev) => {
      const stillAhead = [...prev].filter(
        ([name, githubId]) =>
          !caughtUpNames.has(name) && (githubId == null || !caughtUpIds.has(githubId))
      );
      return stillAhead.length === prev.size ? prev : new Map(stillAhead);
    });
  }, [watchlist, locallyAdded]);

  // GitHub id：名稱會對不上。搜尋結果是 GitHub 上現在的名稱，本機那一列可能還沒抓到改名；
  // 每日的「為你推薦」卡片停在推薦產生時的名稱，之後改名的話本機那一列反而是新名稱。
  // 只比名稱會把已追蹤的當成沒追蹤、取消追蹤時也找不到它
  const watchlistGithubIds = useMemo(
    () => new Set(watchlist.flatMap((r) => (r.github_id == null ? [] : [r.github_id]))),
    [watchlist]
  );
  const watchlistIdByGithubId = useMemo(
    () =>
      new Map(
        watchlist.flatMap((r) => (r.github_id == null ? [] : [[r.github_id, r.id] as const]))
      ),
    [watchlist]
  );

  // full_name -> 本機 repo id。取消追蹤要打本機 id：先用 GitHub id 找（watchlistIdByGithubId），找不到才用名稱。
  // 剛加入但 watchlist 尚未重取時兩個都查不到，那時取消會被略過——下一次重取就有了。
  const watchlistIdByName = useMemo(
    () => new Map(watchlist.map((r) => [normalizeRepoName(r.full_name), r.id])),
    [watchlist]
  );

  // 搜尋結果卡片上的速度與趨勢：同樣先用 GitHub id 找，找不到才用名稱
  const watchlistSignalsByGithubId = useMemo(
    () =>
      new Map(
        watchlist.flatMap((r) =>
          r.github_id == null
            ? []
            : [[r.github_id, { velocity: r.velocity, trend: r.trend }] as const]
        )
      ),
    [watchlist]
  );
  const watchlistSignalMap = useMemo(
    () =>
      new Map(
        watchlist.map((r) => [
          normalizeRepoName(r.full_name),
          { velocity: r.velocity, trend: r.trend },
        ])
      ),
    [watchlist]
  );

  // 取得時間區間的顯示文字
  const getPeriodLabel = useCallback(
    (period: TrendingPeriod): string => {
      switch (period) {
        case "daily":
          return t.discovery.trending.today;
        case "weekly":
          return t.discovery.trending.thisWeek;
        case "monthly":
          return t.discovery.trending.thisMonth;
        case "yearly":
          return t.discovery.trending.thisYear;
      }
    },
    [t.discovery.trending]
  );

  const handleSearch = useCallback(
    (keyword: string) => {
      setKeyword(keyword);
    },
    [setKeyword]
  );

  // 使用者主動點擊 Trending period 按鈕：視為 active search，切到 DiscoveryResults
  const handleSelectPeriod = useCallback(
    (period: TrendingPeriod) => {
      setUserBrowsedTrending(true);
      setPeriod(period);
    },
    [setPeriod]
  );

  // Clear All／Reset：回到 For You feed 預設畫面
  const handleResetDiscovery = useCallback(() => {
    setUserBrowsedTrending(false);
    resetDiscovery();
  }, [resetDiscovery]);

  // 加入、取消追蹤沒做成（或本來就是那個狀態）時的提示跟卡片分開顯示（toast），前面寫是哪一個儲存庫：
  // 連著兩個失敗時分得出來，也不會被 toast 的「同類型同一句只留一則」合併成一則
  const aboutRepo = useCallback(
    (fullName: string, message: string) =>
      interpolate(t.toast.aboutRepo, { name: fullName, message }),
    [t]
  );

  // 加入失敗的共同處理。回傳「結果是不是使用者要的」：後端說已經在追蹤清單時不算失敗
  const reportAddFailure = useCallback(
    (err: unknown, fullName: string, githubId: number | null): boolean => {
      // 有些失敗代表清單其實已經變了（別處加過、逾時後伺服器做完了）：一律重讀
      invalidateRepos();
      if (err instanceof ApiError && err.code === ERROR_CODES.ALREADY_TRACKED) {
        rememberAdded(fullName, githubId);
        toast.info(aboutRepo(fullName, t.discovery.addFailed.alreadyTracked));
        return true;
      }
      // 逾時的提示說清單會自己更新：伺服器可能晚一點才做完，接下來一陣子定期重讀
      if (isRequestTimeout(err)) keepRefetchingAfterTimeout(invalidateRepos);
      // 逾時只是不確定有沒有加入：warning，不是 error
      toast.addToast(
        failureTone(err),
        aboutRepo(fullName, describeWriteFailure(err, t, t.discovery.addFailed))
      );
      return false;
    },
    [invalidateRepos, toast, t, rememberAdded, aboutRepo]
  );

  // 將 repo 加入 watchlist（共用邏輯）。githubId 是卡片上的 GitHub id（推薦區的是本機 id，傳 null）；
  // setAddingIds 是那一區記「正在加入」的 state，id 是那一區卡片用的 id
  const doAddToWatchlist = useCallback(
    async (
      owner: string,
      name: string,
      fullName: string,
      githubId: number | null,
      setAddingIds: Dispatch<SetStateAction<Set<number>>>,
      id: number
    ) => {
      setAddingIds((prev) => new Set(prev).add(id));
      try {
        const added = await addRepo({ owner, name });
        rememberAdded(fullName, added?.github_id ?? githubId);
        // 同 handleFeedAdd：只重讀本機清單，不重抓每一個 repo
        invalidateRepos();
        toast.success(t.toast.repoAdded);
      } catch (err) {
        reportAddFailure(err, fullName, githubId);
      } finally {
        setAddingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [toast, t.toast.repoAdded, invalidateRepos, reportAddFailure, rememberAdded]
  );

  // 搜尋結果加入 watchlist
  const handleAddToWatchlist = useCallback(
    async (repo: DiscoveryRepo) => {
      await doAddToWatchlist(
        repo.owner,
        repo.name,
        repo.full_name,
        repo.id,
        setAddingResultIds,
        repo.id
      );
    },
    [doAddToWatchlist]
  );

  // 推薦結果加入 watchlist
  const handleRecAddToWatchlist = useCallback(
    async (rec: PersonalizedRecommendation) => {
      const [owner, name] = rec.full_name.split("/");
      if (owner && name) {
        // 推薦區的名稱來自本機同一張表，跟追蹤清單一致，用名稱就收得掉
        await doAddToWatchlist(owner, name, rec.full_name, null, setAddingRecIds, rec.repo_id);
      }
    },
    [doAddToWatchlist]
  );

  // For You feed 加入 watchlist；回傳是否成功，供呼叫端決定是否送出 starred feedback
  const handleFeedAdd = useCallback(
    async (item: FeedItemType): Promise<boolean> => {
      try {
        const added = await addRepo({ owner: item.owner, name: item.name });
        rememberAdded(item.full_name, added?.github_id ?? item.github_id);
        // 只讓清單重讀本機，不要 refreshAll——那支會對每個追蹤中的 repo 各打一次
        // GitHub，追蹤上百個時畫面要等它全部跑完才更新。新增的初始快照 POST /repos
        // 已經建好了，沒有東西需要重抓。
        invalidateRepos();
        toast.success(t.toast.repoAdded);
        return true;
      } catch (err) {
        return reportAddFailure(err, item.full_name, item.github_id);
      }
    },
    [toast, t.toast.repoAdded, invalidateRepos, reportAddFailure, rememberAdded]
  );

  const handleFeedUnstar = useCallback(
    async (item: FeedItemType): Promise<boolean> => {
      const key = normalizeRepoName(item.full_name);
      // 先用 GitHub id：卡片上的舊名可能已經是另一個追蹤中的 repo，先用名稱找會對它取消 star
      const repoId = watchlistIdByGithubId.get(item.github_id) ?? watchlistIdByName.get(key);
      if (repoId === undefined) {
        // 通常是「剛加入、watchlist 還沒重取」的短暫空窗：請求沒有送出，重取之後再按就行
        toast.error(
          aboutRepo(
            item.full_name,
            interpolate(t.failure.withCause, {
              outcome: t.discovery.unstarFailed.notDone,
              cause: t.failure.retry,
            })
          )
        );
        return false;
      }
      try {
        await unstarRepo(repoId);
        setLocallyAdded((prev) => {
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
        // 同上：本機那一列已經改好，重抓整份清單只是讓使用者多等
        invalidateRepos();
        toast.success(t.toast.repoRemoved);
        return true;
      } catch (err) {
        invalidateRepos();
        // 不帶 GITHUB_NOT_FOUND 的 404＝本機已經沒有這一列（連按兩次、或背景同步先封存了）：
        // 它已經不在追蹤清單，結果就是使用者要的
        if (isGoneLocally(err)) {
          toast.info(aboutRepo(item.full_name, t.discovery.unstarFailed.alreadyRemoved));
          return true;
        }
        if (isRequestTimeout(err)) keepRefetchingAfterTimeout(invalidateRepos);
        toast.addToast(
          failureTone(err),
          aboutRepo(item.full_name, describeWriteFailure(err, t, t.discovery.unstarFailed))
        );
        return false;
      }
    },
    [watchlistIdByGithubId, watchlistIdByName, toast, t, invalidateRepos, aboutRepo]
  );

  // 是否「仍在」瀏覽使用者主動點選的 trending：以 period 目前是否還有值作為衍生條件，
  // 而非單純依賴 userBrowsedTrending 這個持久旗標——這樣無論是按 Clear all、還是用
  // ActiveFilters 個別的「×」移除 period chip（discovery.removePeriod），只要 period
  // 被清空，這裡就會自動跟著變回 false，不會有旗標與實際條件脫鉤、卡在 DiscoveryResults 回不去 feed 的問題。
  const isBrowsingTrending = userBrowsedTrending && Boolean(discovery.period);

  // 是否有搜尋關鍵字、篩選條件、或使用者主動瀏覽 trending：決定顯示搜尋結果還是 For You feed
  const hasActiveSearch = useMemo(
    () =>
      discovery.keyword.trim() !== "" ||
      isBrowsingTrending ||
      Boolean(
        discoveryFilters.language ||
        discoveryFilters.topic ||
        discoveryFilters.minStars ||
        discoveryFilters.maxStars ||
        discoveryFilters.license ||
        discoveryFilters.hideArchived
      ),
    [discovery.keyword, discoveryFilters, isBrowsingTrending]
  );

  // Batch add：收集已選 repo 的 { id, owner, name }（id 給做完時從選取拿掉）
  const selectedReposForBatch = useMemo(
    () =>
      discovery.repos
        .filter((r) => selection.selectedIds.has(r.id))
        .map((r) => ({ id: r.id, owner: r.owner, name: r.name })),
    [discovery.repos, selection.selectedIds]
  );

  // 換了搜尋條件，選取只留下現在結果裡還有的：上一組的選取看不到也不會送出，留著的話回到那組條件時又冒出來，
  // 批次做完也會因為還有選取而停在選取模式。這組條件還沒讀到結果時不修剪：新條件（含切換介面語言）讀到之前
  // （讀取中、等連線恢復、讀不到）結果是空的，這時修剪會連新結果裡也有的一起清掉，讀不到之後重試成功也回不來。
  // 正在重讀時也不修剪：回到看過但過期的條件時，畫面上先是以前讀到的快取。回到推薦時清掉
  const resultIdSet = useMemo(() => new Set(discovery.repos.map((r) => r.id)), [discovery.repos]);
  const resultsLoaded =
    !discovery.status.load.inProgress && (discovery.status.load.ready || !hasActiveSearch);
  const { reconcile: reconcileSelection } = selection;
  useEffect(() => {
    if (resultsLoaded) reconcileSelection(resultIdSet);
  }, [resultIdSet, resultsLoaded, reconcileSelection]);

  // 排序/篩選切換時的動畫 key — loadMore 不會改變 key
  const resultsKey = useMemo(
    () =>
      JSON.stringify({
        q: discovery.keyword,
        p: discovery.period,
        f: discoveryFilters,
      }),
    [discovery.keyword, discovery.period, discoveryFilters]
  );

  return (
    <AnimatedPage className="page">
      <header className="page-header">
        <PageTitle>{t.discovery.title}</PageTitle>
        <p className="subtitle">{t.discovery.subtitle}</p>
      </header>

      {/* 追蹤清單一次都沒讀到：手上是空陣列，結果全部標成沒追蹤，要說清楚並給重試。讀到過、只是重讀失敗時
          不說：標記是上一次讀到的，跟追蹤清單頁顯示的一樣（那一頁會說沒有更新成功） */}
      {watchlistLoad.failed && !watchlistLoad.ready && (
        <LoadError
          testId="discovery-watchlist-load-error"
          message={t.discovery.watchlistLoadError}
          isRetrying={watchlistLoad.inProgress}
          onRetry={watchlistLoad.retry}
        />
      )}

      <RecommendedForYou
        watchlistFullNames={watchlistFullNames}
        onAddToWatchlist={handleRecAddToWatchlist}
        addingRepoIds={addingRecIds}
      />

      <DiscoverySearchBar
        inputRef={searchInputRef}
        onSearch={handleSearch}
        loading={discovery.loading}
        initialQuery={discovery.keyword}
      />

      <div className="discovery-toolbar">
        <TrendingFilters onSelectPeriod={handleSelectPeriod} activePeriod={discovery.period} />
      </div>

      {/* 僅在搜尋模式顯示：feed 模式下這些條件對 feed 無效，顯示出來會誤導成「feed 有被篩選」 */}
      {hasActiveSearch && (
        <ActiveFilters
          keyword={discovery.keyword || undefined}
          period={discovery.period ? getPeriodLabel(discovery.period) : undefined}
          language={discovery.filters.language}
          topic={discovery.filters.topic}
          minStars={discovery.filters.minStars}
          maxStars={discovery.filters.maxStars}
          license={discovery.filters.license}
          hideArchived={discovery.filters.hideArchived}
          onRemoveKeyword={discovery.removeKeyword}
          onRemovePeriod={discovery.removePeriod}
          onRemoveLanguage={discovery.removeLanguage}
          onRemoveTopic={discovery.removeTopic}
          onRemoveMinStars={discovery.removeMinStars}
          onRemoveMaxStars={discovery.removeMaxStars}
          onRemoveLicense={discovery.removeLicense}
          onRemoveHideArchived={discovery.removeHideArchived}
          onClearAll={handleResetDiscovery}
        />
      )}

      <DiscoveryFilters filters={discovery.filters} onFiltersChange={discovery.setFilters} />

      {hasActiveSearch ? (
        <DiscoveryResults
          repos={discovery.repos}
          totalCount={discovery.totalCount}
          hasMore={discovery.hasMore}
          loading={discovery.loading}
          status={discovery.status}
          watchlistFullNames={watchlistFullNames}
          watchlistGithubIds={watchlistGithubIds}
          watchlistSignalMap={watchlistSignalMap}
          watchlistSignalsByGithubId={watchlistSignalsByGithubId}
          onAddToWatchlist={handleAddToWatchlist}
          onLoadMore={discovery.loadMore}
          addingRepoIds={addingResultIds}
          hasSearched={discovery.hasSearched}
          isSelectionMode={selection.isActive}
          selectedIds={selection.selectedIds}
          onToggleSelection={selection.toggleSelection}
          onEnterSelectionMode={selection.enter}
          onExitSelectionMode={selection.exit}
          resultsKey={resultsKey}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
        />
      ) : (
        <ForYouFeed
          onAddToWatchlist={handleFeedAdd}
          onUnstar={handleFeedUnstar}
          watchlistFullNames={watchlistFullNames}
          watchlistGithubIds={watchlistGithubIds}
        />
      )}

      {selection.isActive && (
        <BatchAddBar selectedRepos={selectedReposForBatch} onDone={selection.finish} />
      )}
    </AnimatedPage>
  );
}
