"""
應用程式常數。
不是每個門檻都在這裡：只有一個服務用的，有些放在那個服務裡（例如 services/anomaly_detector.py）。
"""

from enum import StrEnum

# 應用程式版本
APP_VERSION = "1.2.0"

# 沒設過時的抓取間隔（分鐘）：排程器用它，設定頁也顯示它，要是設定頁可選的值之一（app_settings 的 ALLOWED_FETCH_INTERVALS）
DEFAULT_FETCH_INTERVAL_MINUTES = 60

# 警報設定
ALERT_COOLDOWN_SECONDS = 3600  # 重複警報間隔 1 小時
# 冷卻的寬限：定時檢查的間隔常常剛好一小時，上一輪的寫入一定比它開跑晚一點；不留寬限的話下一輪準時開跑時
# 那一組多半還在冷卻內，一直成立的條件變成兩小時才提醒一次。寬限要蓋過一輪檢查從開跑到寫入的時間；
# 背景收集器的警報檢查排在同步與抓取之後，前後兩輪抓取的耗時差也要蓋過
ALERT_COOLDOWN_GRACE_SECONDS = 300

# GET /api/repos 的 per_page 上限（自己的端點，不是 GitHub 的每頁上限）
MAX_REPOS_PER_PAGE = 100

# 推薦引擎每一批寫入幾筆相似度
RECOMMENDER_FLUSH_SIZE = 500

# 快照保留天數（DB 設定缺失時的預設值）
DEFAULT_SNAPSHOT_RETENTION_DAYS = 90
# 設定頁能設的快照保留天數範圍：API 只收這個範圍；快照清理讀到範圍外的值時那一輪不清
MIN_SNAPSHOT_RETENTION_DAYS = 30
MAX_SNAPSHOT_RETENTION_DAYS = 730

# GitHub 連結狀態檢查逾時（比一般 API 短，因為只是 health check）
GITHUB_STATUS_CHECK_TIMEOUT_SECONDS = 10.0

# 情境訊號清理
CONTEXT_SIGNAL_MAX_AGE_DAYS = 90  # 這麼多天沒再抓到的訊號會被清掉（看 fetched_at，不是發表時間）
CONTEXT_SIGNAL_MAX_PER_REPO = 100

# 警報查詢上限
MAX_ALERTS_PER_QUERY = 500

# GitHub 設定
GITHUB_API_TIMEOUT_SECONDS = 30.0
GITHUB_TOKEN_ENV_VAR = "GITHUB_TOKEN"
# GitHub REST 改連的網址（只給 e2e 連本機的假 GitHub 用），見 services/github.resolve_github_api_base
GITHUB_API_BASE_ENV_VAR = "STARSCOPE_GITHUB_API_BASE"

# 驗證（用 re.fullmatch 比對：$ 會放過結尾的換行）
# 帳號比 GitHub 現在的註冊規則寬：既有帳號有帶底線、用連字號結尾、連續兩個連字號的
GITHUB_USERNAME_PATTERN = r"[a-zA-Z0-9_-]+"
GITHUB_REPO_NAME_PATTERN = r"[a-zA-Z0-9._-]+"
MAX_REPO_NAME_LENGTH = 100
MAX_OWNER_LENGTH = 39

# Context Signal 設定（僅 HN）
HN_API_TIMEOUT_SECONDS = 15.0
CONTEXT_FETCH_INTERVAL_MINUTES = 30

# Badge 顯示門檻
MIN_HN_SCORE_FOR_BADGE = 50
RECENT_THRESHOLD_DAYS = 7

# 趨勢計算門檻
# 用於 analyzer.py calculate_trend() 判斷趨勢方向
TREND_VELOCITY_UPWARD_THRESHOLD = 0.5       # 上升趨勢必須 velocity 高於此值（不含等於）
TREND_VELOCITY_DOWNWARD_THRESHOLD = -0.5    # velocity 低於此值（不含等於）就算下降趨勢
TREND_ACCELERATION_DECLINE_THRESHOLD = -0.1 # 上升趨勢另外必須 acceleration 高於此值（不含等於；缺值時不檢查）
TREND_STRONG_DECLINE_THRESHOLD = -0.3       # acceleration 低於此值（不含等於）也算下降趨勢（velocity 缺值時除外）


# ==================== 類型常數 ====================

class SignalType(StrEnum):
    """Signal 類型常數。"""
    STARS_DELTA_1D = "stars_delta_1d"  # 單日 star 變化量，七日資料出現前的替代窗口
    STARS_DELTA_7D = "stars_delta_7d"
    STARS_DELTA_30D = "stars_delta_30d"
    VELOCITY = "velocity"  # 每日 star 數
    ACCELERATION = "acceleration"  # velocity 的變化率
    TREND = "trend"  # -1, 0, 1（下降、穩定、上升）
    FORKS_DELTA_7D = "forks_delta_7d"
    FORKS_DELTA_30D = "forks_delta_30d"
    ISSUES_DELTA_7D = "issues_delta_7d"
    ISSUES_DELTA_30D = "issues_delta_30d"


class AlertOperator(StrEnum):
    """警報運算子常數。"""
    GT = ">"
    LT = "<"
    GTE = ">="
    LTE = "<="
    EQ = "=="


class ContextSignalType(StrEnum):
    """Context Signal 類型常數。"""
    HACKER_NEWS = "hacker_news"
    RELEASE = "release"


# release notes 裡出現這些字時標記出來，讓「這禮拜有 14 個新版本」變成
# 「這兩個你今天該點進去」。字串刻意保守：寧可漏標也不要每一則都標，
# 全部都亮起來的標記等於沒有標記。
RELEASE_NOTE_TAGS: dict[str, tuple[str, ...]] = {
    # 「breaking」單獨出現太浮濫（"breaking down"、"record breaking"），要求它接著變更語意
    "breaking": ("breaking change", "breaking:", "backwards incompatible",
                 "backward incompatible", "incompatible change"),
    # 「security」同理：後面要接 fix、advisory 這類字，或寫出 CVE 編號才算，單一個字不算
    "security": ("security fix", "security advisory", "security release",
                 "security update", "security patch", "cve-"),
    "deprecation": ("deprecated", "deprecation"),
}

# 抓取新版本的間隔。發版不像 star 數那樣持續變動，30 分鐘一次只是白燒配額；
# 三小時一次即使剛好錯過也只延遲半天不到，而使用者本來就不是即時在等這個。
RELEASE_FETCH_INTERVAL_MINUTES = 180


class EarlySignalType(StrEnum):
    """Early Signal 類型常數。"""
    RISING_STAR = "rising_star"      # 高 velocity + 低 star 數
    SUDDEN_SPIKE = "sudden_spike"    # 最新兩筆快照之間的日均增量遠高於之前的平均
    BREAKOUT = "breakout"            # 前幾週停滯或下滑，本週 velocity 達到門檻
    VIRAL_HN = "viral_hn"            # Hacker News 熱門


class EarlySignalSeverity(StrEnum):
    """Early Signal 嚴重等級。"""
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"


# 「自上次以來」摘要（services/digest.py）。門檻依真實資料 30 天的頻率訂：
# 98 個 repo 每天約 4 個 release，帶這兩種標記的 30 天共 10 次；HN ≥ 50 分 30 天 7 次
DIGEST_HIGHLIGHT_RELEASE_TAGS = frozenset({"breaking", "security"})
DIGEST_HIGHLIGHT_SEVERITIES = frozenset({EarlySignalSeverity.HIGH, EarlySignalSeverity.MEDIUM})
DIGEST_HN_HIGHLIGHT_MIN_SCORE = 50
DIGEST_OTHER_LIMIT = 50
DIGEST_INITIAL_WINDOW_DAYS = 3
# 新加入追蹤的 repo 會補抓回舊 HN 討論與最新 release（可能是幾年前的）；早於加入追蹤這麼多天的
# 是加入前的歷史，不列入摘要。留緩衝是因為剛好在 star 之前發生的事，常常就是 star 的原因
DIGEST_PRE_TRACKING_GRACE_DAYS = 3


class TimeRange(StrEnum):
    """comparison 的時間範圍選項。charts 不收 all，另有自己的 ChartTimeRange（見 routers/charts.py）。"""
    WEEK = "7d"
    MONTH = "30d"
    QUARTER = "90d"
    ALL = "all"
