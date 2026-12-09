"""
Pytest fixtures for StarScope tests.
"""

import atexit
import os
import shutil
import sys
import tempfile

# 沒拿到 STARSCOPE_DATA_DIR 就指到暫存目錄，而且要在 import db.database 之前：它在 import 時就
# 固定資料庫路徑，預設是真實資料所在的 ~/.starscope（安裝版、開發模式、collector 共用）。
# APScheduler 的 jobstore 用的是真的 DATABASE_URL：沒 mock 排程器就跑 lifespan 的話會把排程寫進去，測排程器本身、
# 自己跑 lifespan 的測試也會在這裡建資料庫檔（tests/test_suite_isolation.py 守住）
# 開發者 shell 裡要是 export 了改連假 GitHub 的網址，整個 session 的 GitHubService 都會被改連（還會丟掉 token）：
# 同樣要在 import services.github 之前清掉
os.environ.pop("STARSCOPE_GITHUB_API_BASE", None)
# main.py 在 import 時呼叫 load_dotenv()：從 main.py 所在目錄往上找第一個 .env（設了 trace function 時改從 cwd 找），
# 把裡面不存在的 key 補進環境變數。開發者的 .env 會讓測試走的路徑跟沒有 .env 的 CI 不同（DEBUG 為 true 時不寫 log 檔），
# 所以測試一律不讀：python-dotenv 看到這個變數就什麼都不做，子行程繼承下去也一樣。收集階段就可能 import main
# （tests/test_client_lifespan_inert.py），要在任何 import 之前設（tests/test_suite_isolation.py 守住）
os.environ["PYTHON_DOTENV_DISABLED"] = "1"
# GITHUB_TOKEN 設成空字串佔位（不是刪掉）：python-dotenv 1.2 以前不認上面那個變數（requirements.txt 的下限是 1.0），
# 那時 load_dotenv() 照樣會把不存在的 key 補回來，沒有 sidecar/.env 時找到的是 repo 根目錄那份放著真 token 的；
# 已經在環境變數裡的 key（空字串也算）它不覆蓋。shell 裡 export 的 token 也一併蓋掉，這個行程的測試看不到
os.environ["GITHUB_TOKEN"] = ""

if "STARSCOPE_DATA_DIR" not in os.environ:
    _data_dir = tempfile.mkdtemp(prefix="starscope-tests-")
    os.environ["STARSCOPE_DATA_DIR"] = _data_dir
    atexit.register(lambda: shutil.rmtree(_data_dir, ignore_errors=True))

import gc
import sqlite3
import tracemalloc
from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any, Generator, Sequence
from unittest.mock import AsyncMock, patch

import pytest
from constants import SignalType
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker, Session
from sqlalchemy.pool import StaticPool

# Add parent directory to path for imports
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from db.models import Base
from db.database import get_db, set_sqlite_pragma
from db.soft_delete import install_archive_filter

# 正式環境在 init_db() 註冊，但測試不走 init_db——不在這裡裝的話，測試看到的是
# 沒有封存過濾的行為，等於整組滲漏測試都在測一個不存在的預設
install_archive_filter()


def _sqlite_connections_left_open() -> list[sqlite3.Connection]:
    """回收得掉的先回收，剩下還開著的 sqlite3 連線。

    看型別本身（不用 isinstance：spec 成 Connection 的 mock 也會過）。關掉的連線讀 total_changes 會丟 ProgrammingError；
    別的執行緒開的不會，照樣算開著
    """
    gc.collect()
    left_open = []
    for obj in gc.get_objects():
        if issubclass(type(obj), sqlite3.Connection):
            try:
                obj.total_changes
            except sqlite3.ProgrammingError:
                continue
            left_open.append(obj)
    return left_open


@pytest.fixture(scope="session", autouse=True)
def no_sqlite_connection_left_open() -> Generator[None, None, None]:
    """整次執行結束時還開著的 SQLite 連線讓這次執行失敗（紅在最後一條測試的收尾，不一定是它留下的）。

    pytest.ini 的 error::ResourceWarning 要等連線被回收才發得出來：到結束都還有人引用著的看不到。例如用 client 的測試，
    FastAPI 以模組層級的 lru_cache 記住 override_get_db，連帶留住那個測試的 session 與 engine，連線只能靠 test_engine
    收尾的 dispose() 關掉。檢查時 function 到 module 範圍的 fixture 都收完了；session 範圍的彼此間不保證（autouse 的照名字
    排），session fixture 要是自己開連線，可能在這裡之後才關
    """
    yield
    left_open = _sqlite_connections_left_open()
    if not left_open:
        return
    tracebacks = None
    if tracemalloc.is_tracing():
        tracebacks = [tracemalloc.get_object_traceback(connection) for connection in left_open[:3]]
    pytest.fail(
        f"整次執行結束時還有 {len(left_open)} 個 SQLite 連線開著，而且還有人引用著（沒被回收，pytest.ini 的 ResourceWarning "
        f"看不到）。不一定是這條測試留下的。{_where_they_were_opened(tracebacks)}",
        pytrace=False,
    )


def _where_they_were_opened(tracebacks: Sequence[Sequence[Any] | None] | None) -> str:
    """錯誤訊息裡講連線開在哪的那段。

    tracebacks：前幾個連線開啟時的堆疊（tracemalloc 記的 frame，由外往內；開在開始追蹤之前的是 None）；沒在追蹤時整個是 None
    """
    if tracebacks is None:
        return "找開在哪：PYTHONTRACEMALLOC=60 .venv/bin/python -m pytest <測試檔>，這裡會列出開啟時的堆疊（層數太少會看不到測試檔那一層）"
    # 略過 site-packages 裡的層（SQLAlchemy 開的連線，上面還有十幾層套件裡的）與 <frozen runpy> 這類沒有原始檔的層。
    # 標準函式庫的層（例如 contextlib.py）會留著
    stacks = []
    for frames in tracebacks:
        ours = [f"  {frame.filename}:{frame.lineno}" for frame in frames or ()
                if "site-packages" not in frame.filename and not frame.filename.startswith("<")]
        stacks.append("\n".join(ours) or "  （看不到套件以外的層：開在開始追蹤之前，或 PYTHONTRACEMALLOC 的層數太少）")
    return "前幾個開在哪（由外往內）：\n" + "\n\n".join(stacks)


@pytest.fixture(scope="session", autouse=True)
def isolate_github_credentials() -> Generator[None, None, None]:
    """讓測試碰不到開發者的 GitHub 憑證：Keychain 換成 null backend（GITHUB_TOKEN 環境變數在這個檔開頭就佔位成空字串）。

    client 測試打的端點（刪除 repo 會到 GitHub 取消 star、查 rate limit）走 get_github_service()，它照
    Keychain → 資料庫 → 環境變數解析 token：不隔離的話會拿開發機的真 token 打 GitHub；忘了 mock 的寫入路徑
    （儲存、刪除 token）則會直接改動開發者的 Keychain。
    null backend 對所有操作都回 None：寫入後的讀回驗證會失敗，而不是悄悄寫進真的 Keychain。
    """
    import keyring
    from keyring.backends.null import Keyring as NullKeyring

    previous_backend = keyring.get_keyring()
    keyring.set_keyring(NullKeyring())
    try:
        yield
    finally:
        keyring.set_keyring(previous_backend)


@pytest.fixture
def no_credential_store() -> Generator[None, None, None]:
    """這台電腦沒有任何可用的密碼儲存（例如沒有 Secret Service 的 Linux）：keyring 找不到能用的 backend 時選的就是
    fail.Keyring，每個操作都丟 NoKeyringError。換上真的 backend，結束時換回 null backend"""
    import keyring
    from keyring.backends.fail import Keyring as FailKeyring

    previous_backend = keyring.get_keyring()
    keyring.set_keyring(FailKeyring())
    try:
        yield
    finally:
        keyring.set_keyring(previous_backend)


@pytest.fixture(scope="session", autouse=True)
def block_real_network() -> Generator[None, None, None]:
    """httpx 的真 transport 一律拋錯，測試裡的 httpx 請求連不到外網。

    沒有它，只要某條路徑漏了 mock（例如 lifespan 的 star 同步被某個 fixture 放行），
    測試就會真的打到 api.github.com。擋下的錯誤一樣會被呼叫端吞掉、全套照樣綠，
    只在 captured log 留一行「測試不能連外網」——它擋的是流量，不負責讓漏 mock 浮上來。
    MockTransport 與 TestClient 用的是別的 transport，不受影響；httpx 以外的連線
    （例如 run_jobs.py 的 socket 探測）不歸它管。
    """
    import httpx

    def _refuse(request: httpx.Request) -> None:
        raise RuntimeError(f"測試不能連外網：{request.method} {request.url}")

    def _sync(_self, request, *_args, **_kwargs):
        _refuse(request)

    async def _async(_self, request, *_args, **_kwargs):
        _refuse(request)

    original_sync = httpx.HTTPTransport.handle_request
    original_async = httpx.AsyncHTTPTransport.handle_async_request
    httpx.HTTPTransport.handle_request = _sync  # type: ignore[assignment]
    httpx.AsyncHTTPTransport.handle_async_request = _async  # type: ignore[assignment]
    try:
        yield
    finally:
        httpx.HTTPTransport.handle_request = original_sync  # type: ignore[method-assign]
        httpx.AsyncHTTPTransport.handle_async_request = original_async  # type: ignore[method-assign]


# Create in-memory SQLite database for tests
SQLALCHEMY_TEST_DATABASE_URL = "sqlite:///:memory:"


@pytest.fixture
def test_engine():
    """Create a test database engine."""
    engine = create_engine(
        SQLALCHEMY_TEST_DATABASE_URL,
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    # 跟正式的 engine 一樣每條連線都跑 set_sqlite_pragma，尤其是 foreign_keys=ON：
    # 少了它，刪除 repo 時靠 ON DELETE CASCADE 的表（例如 triggered_alerts）在測試裡不會連帶刪除，
    # 測試看到的刪除後狀態跟正式環境不同
    event.listen(engine, "connect", set_sqlite_pragma)
    Base.metadata.create_all(bind=engine)
    yield engine
    Base.metadata.drop_all(bind=engine)
    # StaticPool 的那條連線沒有人會關：不 dispose 的話要等 engine 被回收，sqlite3 在那時才發 ResourceWarning。
    # 請求有經過 get_db 的 client 測試等不到那時：FastAPI 以模組層級的 lru_cache 記住解析過的依賴函式，
    # 留住 override_get_db，連帶留住這個測試的 session 與 engine，快取沒滿就不會被回收，連線要到行程結束才釋放
    # （由 no_sqlite_connection_left_open 在整次執行結束時報）
    engine.dispose()


@pytest.fixture
def test_db(test_engine) -> Generator[Session, None, None]:
    """Create a test database session."""
    testing_session_local = sessionmaker(
        autocommit=False, autoflush=False, expire_on_commit=False, bind=test_engine
    )
    db = testing_session_local()
    try:
        yield db
    finally:
        db.close()


@pytest.fixture
def test_session_local(test_engine):
    """Create a session factory bound to the test engine."""
    return sessionmaker(autocommit=False, autoflush=False, expire_on_commit=False, bind=test_engine)


@pytest.fixture
def count_queries(test_engine):
    """回傳 context manager：區塊內送到測試資料庫的 SQL 敘述（list，離開區塊後仍可讀）。

    守 N+1 用：同一段操作在 1 筆與多筆資料下送出的敘述數要一樣。test_db 的 expire_on_commit 是 False，
    種資料時建立的物件留在 identity map 裡，多對一的 lazy load 會直接從那裡拿、不送 SQL：量之前先 expunge_all()
    """
    @contextmanager
    def _count() -> Generator[list[str], None, None]:
        statements: list[str] = []

        def _record(_conn, _cursor, statement, *_args) -> None:
            statements.append(statement)

        event.listen(test_engine, "before_cursor_execute", _record)
        try:
            yield statements
        finally:
            event.remove(test_engine, "before_cursor_execute", _record)

    return _count


@pytest.fixture
def inert_lifespan() -> Generator[SimpleNamespace, None, None]:
    """跑 main.app 的 lifespan 時不讓它在背景做事。

    - 排程器：真的啟動的話會把 job 寫進 DATABASE_URL 的 jobstore
    - 啟動時那一輪（star 同步、抓取）：用的 SessionLocal 是當下 patch 過的，會在測試進行中、跟測試共用同一條
      StaticPool 連線寫資料庫，紅哪一條看當下的時序
    main 在模組層級用名稱 import 排程器的函式，main 第一次被 import 時拿到什麼就一直用什麼：patch 要打在 main 上
    （只 patch services.scheduler 的話，main 先在別處被 import〔例如在函式裡 import main 的測試先跑〕時用的是真的）。
    star 同步在 _sync_then_fetch 裡才 import，patch 原模組；它要排在 main 的 patch 之後（那幾個會先 import main）：
    main 第一次被 import 時 routers.repos 用名稱 import 它，那時 patch 已經生效的話就永遠綁到 mock。
    回 SyncResult()：AsyncMock 的 skipped_reason 是 truthy，每次啟動都會記一行「star 同步略過」。
    啟動任務仍會呼叫 get_github_service()、讀一次設定，那在 TestClient 交出去之前就做完
    """
    from services.star_sync import SyncResult

    with patch("main.start_scheduler", return_value=None) as start_scheduler, \
         patch("main.stop_scheduler", new_callable=AsyncMock) as stop_scheduler, \
         patch("main.trigger_fetch_now", new_callable=AsyncMock) as trigger_fetch_now, \
         patch(
             "services.star_sync.sync_starred_repos", new_callable=AsyncMock, return_value=SyncResult()
         ) as sync_starred_repos:
        yield SimpleNamespace(
            start_scheduler=start_scheduler,
            stop_scheduler=stop_scheduler,
            trigger_fetch_now=trigger_fetch_now,
            sync_starred_repos=sync_starred_repos,
        )


@pytest.fixture
def client(test_db, test_session_local, inert_lifespan) -> Generator[TestClient, None, None]:
    """
    Create a test client with database override.
    Mocks the scheduler to prevent background tasks during tests.
    Also patches SessionLocal to use the test database for services that bypass DI.
    """
    # lifespan 在背景做的事由 inert_lifespan 擋下。SessionLocal 也 patch：settings.py 等繞過 DI 的服務才會用測試的資料庫
    with patch("main.init_db"), \
         patch("db.database.SessionLocal", test_session_local), \
         patch("services.settings.SessionLocal", test_session_local):
        from main import app

        def override_get_db():
            yield test_db

        app.dependency_overrides[get_db] = override_get_db
        # 預設的 Host "testserver" 會被 LocalRequestGuardMiddleware 擋掉
        with TestClient(app, base_url="http://127.0.0.1:8008") as test_client:
            yield test_client
        app.dependency_overrides.clear()


@pytest.fixture
def mock_repo(test_db):
    """Create a mock repository in the database."""
    from db.models import Repo
    from utils.time import utc_now

    repo = Repo(
        owner="testowner",
        name="testrepo",
        full_name="testowner/testrepo",
        url="https://github.com/testowner/testrepo",
        description="A test repository",
        github_id=12345,
        default_branch="main",
        language="Python",
        topics='["testing", "python"]',
        created_at=utc_now(),
        added_at=utc_now(),
        updated_at=utc_now(),
    )
    test_db.add(repo)
    test_db.commit()
    return repo


@pytest.fixture
def mock_repo_with_snapshots(test_db, mock_repo):
    """Create a mock repository with historical snapshots."""
    from datetime import timedelta
    from db.models import RepoSnapshot
    from utils.time import utc_now

    today = utc_now().date()
    snapshots = []

    # Create 31 days of snapshots with growing stars (including today)
    for i in range(30, -1, -1):
        snapshot = RepoSnapshot(
            repo_id=mock_repo.id,
            stars=1000 + (30 - i) * 50,  # Growing from 1000 to 2500
            forks=100 + (30 - i) * 5,
            watchers=50,
            open_issues=10,
            snapshot_date=today - timedelta(days=i),
            fetched_at=utc_now() - timedelta(days=i),
        )
        test_db.add(snapshot)
        snapshots.append(snapshot)

    test_db.commit()
    return mock_repo, snapshots


@pytest.fixture
def mock_repo_with_signals(test_db, mock_repo):
    """Create a mock repository with calculated signals."""
    from db.models import Signal
    from utils.time import utc_now

    signal = Signal(
        repo_id=mock_repo.id,
        signal_type=SignalType.VELOCITY,
        value=50.0,
        calculated_at=utc_now(),
    )
    test_db.add(signal)
    test_db.commit()
    return mock_repo, signal


@pytest.fixture
def mock_multiple_repos(test_db):
    """Create multiple mock repositories for comparison tests."""
    from db.models import Repo
    from utils.time import utc_now

    repos = []
    repo_data = [
        ("facebook", "react", "JavaScript"),
        ("vuejs", "vue", "TypeScript"),
        ("angular", "angular", "TypeScript"),
    ]

    for i, (owner, name, lang) in enumerate(repo_data):
        repo = Repo(
            owner=owner,
            name=name,
            full_name=f"{owner}/{name}",
            url=f"https://github.com/{owner}/{name}",
            description=f"The {name} framework",
            github_id=100001 + i,
            default_branch="main",
            language=lang,
            created_at=utc_now(),
            added_at=utc_now(),
            updated_at=utc_now(),
        )
        test_db.add(repo)
        repos.append(repo)

    test_db.commit()
    return repos


@pytest.fixture
def mock_category(test_db):
    """Create a mock category."""
    from db.models import Category
    from utils.time import utc_now

    category = Category(
        name="Frontend Frameworks",
        description="JavaScript/TypeScript UI frameworks",
        created_at=utc_now(),
    )
    test_db.add(category)
    test_db.commit()
    return category


@pytest.fixture
def mock_early_signal(test_db, mock_repo):
    """Create a mock early signal."""
    from db.models import EarlySignal
    from utils.time import utc_now

    signal = EarlySignal(
        repo_id=mock_repo.id,
        signal_type="rising_star",
        severity="high",
        description="Repository showing strong velocity growth",
        velocity_value=50.0,
        star_count=1000,
        percentile_rank=85.0,
        detected_at=utc_now(),
    )
    test_db.add(signal)
    test_db.commit()
    return mock_repo, signal


