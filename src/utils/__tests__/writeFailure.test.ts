/**
 * writeFailure 的單元測試：describeWriteFailure 每一種原因各給哪一句、哪些不給重試鈕、
 * 怎麼認出連不上資料引擎與逾時。
 */

import { describe, it, expect } from "vitest";
import {
  causeOfFailure,
  describeWriteFailure,
  isEngineUnreachable,
  isRequestTimeout,
  retryWontHelp,
} from "../writeFailure";
import { ApiError } from "../../api/types";
import { API_ERROR_MESSAGES } from "../../constants/api";
import { getTranslations } from "../../i18n";

const t = getTranslations("en");
const describeFailure = (error: unknown) => describeWriteFailure(error, t, t.discovery.addFailed);

describe("describeWriteFailure", () => {
  it("says GitHub's quota is used up when GitHub rate-limits the request", () => {
    const error = new ApiError(429, "GitHub API rate limit exceeded.", "GITHUB_RATE_LIMIT");

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. GitHub's API quota is used up. Try again later."
    );
  });

  it("blames the pace, not GitHub, when the app's own limiter rejects the request", () => {
    const error = new ApiError(429, "Rate limit exceeded: 5 per 1 minute", "LOCAL_RATE_LIMIT");

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. Too many requests in a short time. Wait a moment and try again."
    );
  });

  it("does not promise that waiting helps when GitHub returns an error or is unreachable", () => {
    const error = new ApiError(502, "Upstream service unreachable");

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. GitHub returned an error or couldn't be reached. Try again later."
    );
  });

  it("sends the user to reconnect when GitHub rejects the saved sign-in", () => {
    // 授權失效時等再久也不會好：不能和暫時性的失敗用同一句「稍後再試」
    const error = new ApiError(
      502,
      "GitHub API error: GitHub API authentication failed - check token",
      "GITHUB_AUTH_FAILED"
    );

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. GitHub rejected the saved sign-in — it may have expired or been revoked. Reconnect GitHub in Settings."
    );
  });

  it("names both possible reasons when GitHub refuses the action", () => {
    // 後端判定不是限流的 403 多半是權限不足或被封鎖，但次級限流沒帶限流標頭、訊息也沒寫 secondary rate 時
    // 也會落在這裡：兩種都要講，不能只指向權限
    const error = new ApiError(502, "GitHub API error: GitHub API forbidden", "GITHUB_FORBIDDEN");

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. GitHub refused this action — it may be a permissions problem or too many requests in a short time. Try again in a minute; if it keeps happening, check the GitHub connection in Settings."
    );
  });

  it("says to connect GitHub first when there is no connection to write with", () => {
    // 要寫 GitHub 卻沒有 token：要先連結，不能只說再試一次
    const error = new ApiError(409, "GitHub is not connected", "GITHUB_NOT_CONNECTED");

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. GitHub isn't connected. Connect GitHub in Settings, then try again."
    );
  });

  it("says the stored token could not be read, not that GitHub isn't connected", () => {
    // 讀不到 Keyring 時帳號可能還連著：說要先連結的話，使用者會去重跑一次連結
    const error = new ApiError(
      503,
      "GitHub token could not be read from the keyring",
      "TOKEN_UNREADABLE"
    );

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. Couldn't read the GitHub token from the system's credential store (such as the macOS Keychain): it may be locked, or StarScope may not be allowed to access it. Unlock it or allow access, then try again."
    );
  });

  it("says the stored token could not be removed and how to fix it, when the keyring refused to delete it", () => {
    // Keyring 裡的 token 刪不掉，或確認不了刪掉沒有（被鎖住、沒有允許存取）：要當成 token 還在，
    // 解鎖或允許存取之後再試
    const error = new ApiError(
      503,
      "GitHub token could not be removed from the keyring",
      "TOKEN_NOT_DELETED"
    );

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. Couldn't remove the GitHub token from the system's credential store (such as the macOS Keychain): it may be locked, or StarScope may not be allowed to access it. Unlock it or allow access, then try again."
    );
  });

  it("says there is nowhere to keep the token, when the computer has no credential store", () => {
    // 重試不會好：要先有密碼儲存，而且資料引擎只在啟動時偵測一次，要重新開啟 app
    const error = new ApiError(
      503,
      "No credential store is available to keep the GitHub token in",
      "TOKEN_STORE_MISSING"
    );

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. StarScope couldn't find a credential store on this computer to keep the GitHub token in (on Linux, for example, GNOME Keyring). Install or turn one on, then quit StarScope and open it again."
    );
  });

  it("says to wait for a star sync that is running", () => {
    const error = new ApiError(409, "A star sync is running", "STAR_SYNC_RUNNING");

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. A star sync, or the last action on the pending list, is still running. Try again once it finishes."
    );
  });

  it("says what to clear first when another project still holds the name", () => {
    // 本機另一列（多半是 GitHub 上已經不在的舊專案）佔著名稱、讓不開：要先處理那一列，不能只說再試一次
    const error = new ApiError(
      409,
      "Another repository in your watchlist or archive still uses the name a/old",
      "NAME_HELD"
    );

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. Another project in your watchlist or archive still uses this name — most likely an old one GitHub no longer has. Stop tracking it if it is in your watchlist, then permanently delete it in Settings → Archived, and add this one again."
    );
  });

  it("says to change the search when GitHub rejects the query itself", () => {
    // GitHub 對查詢回 422（太長、AND／OR／NOT 超過五個、不存在的使用者、篩選值不對）：
    // 同樣的條件再搜多半也不會好，要改條件
    const error = new ApiError(400, "GitHub rejected the search query", "SEARCH_QUERY_REJECTED");

    expect(
      describeWriteFailure(error, t, {
        notDone: t.discovery.error.searchFailed,
        timedOut: t.discovery.error.searchTimedOut,
      })
    ).toBe(
      "The search didn't go through. GitHub didn't accept this search: the keywords may be over 256 characters, use more than five AND / OR / NOT, or include a qualifier GitHub can't use (such as user: followed by a name that doesn't exist). Change the search and try again."
    );
  });

  it("says to edit the interests when GitHub rejects every one of them as a search", () => {
    // 產生每日推薦時每個興趣都被 GitHub 拒收（例如關鍵字興趣寫了 user: 不存在的帳號）：
    // 當天不改興趣的話，再試也一樣
    const error = new ApiError(
      400,
      "GitHub rejected every interest as a search query",
      "INTERESTS_REJECTED"
    );

    expect(
      describeWriteFailure(error, t, {
        notDone: t.discovery.forYou.generateFailed,
        timedOut: t.discovery.forYou.generateTimedOut,
      })
    ).toBe(
      "Couldn't build today's feed. GitHub didn't accept your interests as searches (for example, user: followed by a name that doesn't exist). Edit your interests in Settings."
    );
  });

  it("says to reopen the app when the data engine refuses requests from this window", () => {
    // session secret 對不上，多半是連到另一個 app 的資料引擎：再試不會好，要重新開啟 app。
    // 沒拿到 secret 時也是這個代碼，那種再試就會好（重試鈕為什麼留著見 retryWontHelp）
    const error = new ApiError(403, "Forbidden: invalid session secret", "SESSION_REJECTED");

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. The data engine is refusing requests from this window. Quit StarScope and open it again."
    );
  });

  it("says the repository can't be found on GitHub when GitHub is the one that can't find it", () => {
    const error = new ApiError(404, "Resource not found: PUT star a/one", "GITHUB_NOT_FOUND");

    expect(describeFailure(error)).toBe(t.discovery.addFailed.goneFromGitHub);
  });

  it("does not blame GitHub for a 404 that did not come from GitHub", () => {
    // 本機找不到那一列也是 404，但不帶 GITHUB_NOT_FOUND
    const error = new ApiError(404, "Repository not found");

    expect(describeFailure(error)).toBe("Not added to your watchlist. Try again.");
  });

  it("treats a GitHub 404 as an ordinary failure when the caller has no sentence for it", () => {
    const error = new ApiError(404, "Resource not found", "GITHUB_NOT_FOUND");

    expect(
      describeWriteFailure(error, t, {
        notDone: "Not saved.",
        timedOut: "Unclear whether it saved.",
      })
    ).toBe("Not saved. Try again.");
  });

  it("does not claim it failed when the request timed out", () => {
    // 等不到回應時伺服器可能已經做完
    const error = new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT);

    expect(describeFailure(error)).toBe(t.discovery.addFailed.timedOut);
  });

  it("says the data engine can't be reached when the request never got through", () => {
    const error = new ApiError(0, "Network error: Failed to fetch");

    expect(describeFailure(error)).toBe(
      "Not added to your watchlist. The data engine can't be reached."
    );
  });

  it.each([
    ["a server error", new ApiError(500, "Internal Server Error")],
    ["a rejected input", new ApiError(400, "Invalid repository name")],
    ["a 403 without a code", new ApiError(403, "Forbidden: non-local request")],
    ["a cancelled request", new ApiError(0, API_ERROR_MESSAGES.CANCELLED)],
    ["something that is not an API error", new Error("boom")],
    ["a thrown string", "boom"],
  ])("falls back to a plain retry hint for %s", (_label, error) => {
    expect(describeFailure(error)).toBe("Not added to your watchlist. Try again.");
  });

  it("never shows the backend's raw message", () => {
    const error = new ApiError(502, "GitHub API error: 401 Bad credentials");

    expect(describeFailure(error)).not.toContain("Bad credentials");
  });

  it("joins the two sentences the way each language writes them", () => {
    // 中文句號後面不留空白
    const zh = getTranslations("zh-TW");
    const error = new ApiError(429, "GitHub API rate limit exceeded.", "GITHUB_RATE_LIMIT");

    expect(describeWriteFailure(error, zh, zh.discovery.addFailed)).toBe(
      "沒有加入追蹤清單。GitHub API 配額用完了，稍後再試。"
    );
    expect(describeWriteFailure(new Error("boom"), zh, zh.discovery.unstarFailed)).toBe(
      "沒有取消追蹤。請再試一次。"
    );
  });
});

describe("retryWontHelp", () => {
  // 重試鈕要跟說明對得上：說明叫使用者改搜尋條件或興趣的那兩種不給重試鈕，其餘的都給
  const asksToChangeConditions = (error: unknown) => {
    const message = describeFailure(error);
    return (
      message.includes(t.failure.searchQueryRejected) ||
      message.includes(t.failure.interestsRejected)
    );
  };

  it.each([
    ["a search GitHub does not accept", new ApiError(400, "x", "SEARCH_QUERY_REJECTED")],
    ["every interest rejected by GitHub", new ApiError(400, "x", "INTERESTS_REJECTED")],
    ["the same code on another status", new ApiError(409, "x", "SEARCH_QUERY_REJECTED")],
    ["a bad request without a code", new ApiError(400, "Bad request")],
    ["GitHub's rate limit", new ApiError(429, "x", "GITHUB_RATE_LIMIT")],
    ["GitHub being unavailable", new ApiError(502, "x")],
    ["a window the engine does not recognise", new ApiError(403, "x", "SESSION_REJECTED")],
    ["something that is not an API error", new TypeError("boom")],
  ])(
    "offers a retry exactly unless the message asks to change the conditions: %s",
    (_case, error) => {
      expect(retryWontHelp(error)).toBe(asksToChangeConditions(error));
    }
  );

  it("does not offer a retry for the two kinds that ask to change the conditions", () => {
    expect(retryWontHelp(new ApiError(400, "x", "SEARCH_QUERY_REJECTED"))).toBe(true);
    expect(retryWontHelp(new ApiError(400, "x", "INTERESTS_REJECTED"))).toBe(true);
  });
});

describe("isEngineUnreachable", () => {
  it("is true when the request never reached the engine", () => {
    expect(isEngineUnreachable(new ApiError(0, "Network error: Load failed"))).toBe(true);
  });

  // 前四種引擎連得到：回了錯誤，或只是慢。最後一種不是 ApiError，訊息開頭一樣也不算連不上
  it.each([
    ["a timeout", new ApiError(0, "Request timed out")],
    ["a server error", new ApiError(500, "Internal server error")],
    ["a 503", new ApiError(503, "Service unavailable")],
    ["a client error", new ApiError(400, "Bad request")],
    ["a plain error", new Error("Network error: Load failed")],
  ])("is false for %s", (_label, error) => {
    expect(isEngineUnreachable(error)).toBe(false);
  });
});

describe("isRequestTimeout", () => {
  it("is true only for the client-side timeout", () => {
    expect(isRequestTimeout(new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT))).toBe(true);
    expect(isRequestTimeout(new ApiError(0, "Network error: Failed to fetch"))).toBe(false);
    expect(isRequestTimeout(new ApiError(504, API_ERROR_MESSAGES.TIMED_OUT))).toBe(false);
    expect(isRequestTimeout(new Error(API_ERROR_MESSAGES.TIMED_OUT))).toBe(false);
  });
});

describe("causeOfFailure", () => {
  it("gives the reason and next step for a failure the backend tells apart", () => {
    const error = new ApiError(502, "GitHub authentication failed", "GITHUB_AUTH_FAILED");

    expect(causeOfFailure(error, t)).toBe(t.failure.githubAuth);
  });

  it("has nothing to say about a server error it can't tell apart", () => {
    expect(causeOfFailure(new ApiError(500, "Internal error"), t)).toBeNull();
  });

  it("has nothing to say about an error that did not come from the server", () => {
    expect(causeOfFailure(new Error("boom"), t)).toBeNull();
  });
});
