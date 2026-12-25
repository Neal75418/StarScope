/**
 * 逾時看自己的計時器有沒有觸發，不看 fetch 丟出的例外：計時器觸發之後 fetch 以什麼 reject 由執行環境決定，
 * 這裡一般的 Error、TypeError 與兩種 DOMException 各跑一次。逾時與呼叫端取消都不是連不上資料引擎，不觸發重探；
 * 兩個同時成立時算取消。doFetch 用 addRepo（寫入不重試、預設逾時）與 getRepos（可以帶呼叫端的 signal）走。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../sessionSecret", () => ({ getSessionSecret: async () => null }));
vi.mock("../sidecarConnection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sidecarConnection")>()),
  reportSidecarUnreachable: vi.fn(),
}));

import { addRepo, fetchExportFile, getRepos } from "../client";
import { reportSidecarUnreachable } from "../sidecarConnection";
import { API_ERROR_MESSAGES, DEFAULT_TIMEOUT_MS } from "../../constants/api";

const EXPORT_URL = "http://127.0.0.1:8008/api/export/watchlist.json";

/** 計時器觸發之後，fetch 可能丟出的各種例外 */
const rejections: [string, () => unknown][] = [
  ["a TypeError", () => new TypeError("Load failed")],
  ["a plain Error", () => new Error("The network connection was lost.")],
  ["an AbortError", () => new DOMException("Aborted", "AbortError")],
  ["a TimeoutError", () => new DOMException("signal timed out", "TimeoutError")],
];

/** fetch 一直掛著，直到測試自己決定怎麼結束；記下帶的 signal */
function hangingFetch() {
  let settle: { resolve: (value: Response) => void; reject: (reason: unknown) => void } | null =
    null;
  let signal: AbortSignal | null | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal;
      return new Promise<Response>((resolve, reject) => {
        settle = { resolve, reject };
      });
    })
  );
  const settled = () => {
    if (settle === null) throw new Error("fetch was never called");
    return settle;
  };
  return {
    resolve: (value: Response) => settled().resolve(value),
    reject: (reason: unknown) => settled().reject(reason),
    signal: () => signal,
  };
}

/** 已經拿到 header、內容還沒傳完的回應：讀內容（json()、arrayBuffer()）掛著，直到測試讓它失敗 */
function hangingBody(status = 200) {
  let fail: ((reason: unknown) => void) | null = null;
  const read = () =>
    new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
  const response = {
    ok: status < 400,
    status,
    headers: new Headers(),
    json: read,
    arrayBuffer: read,
  } as unknown as Response;
  return {
    response,
    fail: (reason: unknown) => {
      if (fail === null) throw new Error("the body was never read");
      fail(reason);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(reportSidecarUnreachable).mockClear();
});

describe("doFetch", () => {
  it.each(rejections)(
    "reports a timeout when fetch fails with %s after its own timer fired",
    async (_name, error) => {
      const fetch = hangingFetch();
      const outcome = addRepo({ owner: "a", name: "b" }).catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
      fetch.reject(error());

      expect(await outcome).toMatchObject({ status: 0, detail: API_ERROR_MESSAGES.TIMED_OUT });
      expect(reportSidecarUnreachable).not.toHaveBeenCalled();
      // 計時器到了要真的中止請求，不是只改說法
      expect(fetch.signal()?.aborted).toBe(true);
    }
  );

  it("still reports an unreachable engine when fetch fails before the timer fires", async () => {
    const fetch = hangingFetch();
    const outcome = addRepo({ owner: "a", name: "b" }).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
    fetch.reject(new TypeError("Load failed"));

    expect(await outcome).toMatchObject({
      status: 0,
      detail: `${API_ERROR_MESSAGES.NETWORK_ERROR}: Load failed`,
    });
    expect(reportSidecarUnreachable).toHaveBeenCalledTimes(1);
    expect(fetch.signal()?.aborted).toBe(false);
  });

  it.each(rejections)(
    "does not call it a timeout when fetch fails with %s before the timer fires",
    async (_name, error) => {
      const fetch = hangingFetch();
      const outcome = addRepo({ owner: "a", name: "b" }).catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
      fetch.reject(error());

      expect(await outcome).toMatchObject({
        status: 0,
        detail: expect.stringContaining(API_ERROR_MESSAGES.NETWORK_ERROR),
      });
      expect(reportSidecarUnreachable).toHaveBeenCalledTimes(1);
    }
  );

  it("reports a cancellation even when fetch fails with a plain Error, once the caller has aborted", async () => {
    const fetch = hangingFetch();
    const caller = new AbortController();
    const outcome = getRepos(caller.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);

    caller.abort();
    fetch.reject(new Error("The network connection was lost."));

    expect(await outcome).toMatchObject({ status: 0, detail: API_ERROR_MESSAGES.CANCELLED });
    expect(reportSidecarUnreachable).not.toHaveBeenCalled();
  });

  it("reports a cancellation when the caller aborted after the timer had also fired", async () => {
    // 呼叫端已經不要結果了：說成逾時會被當成「不確定有沒有做完」
    const fetch = hangingFetch();
    const caller = new AbortController();
    const outcome = getRepos(caller.signal).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    caller.abort();
    fetch.reject(new TypeError("Load failed"));

    expect(await outcome).toMatchObject({ status: 0, detail: API_ERROR_MESSAGES.CANCELLED });
    expect(reportSidecarUnreachable).not.toHaveBeenCalled();
  });

  // fetch 拿到 header 就 resolve，內容可能還在傳。只計時到那裡的話，內容卡住時沒有人會停下它，畫面一直在讀取
  describe("while the content is still arriving", () => {
    /** 拿到 header、內容掛著的一次請求 */
    async function readingBody(call: () => Promise<unknown>, status?: number) {
      const fetch = hangingFetch();
      const body = hangingBody(status);
      const outcome = call().catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);
      fetch.resolve(body.response);
      await vi.advanceTimersByTimeAsync(0);
      return { fetch, body, outcome };
    }
    const add = () => addRepo({ owner: "a", name: "b" });

    it("times out", async () => {
      const { fetch, body, outcome } = await readingBody(add);

      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
      expect(fetch.signal()?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch.signal()?.aborted).toBe(true);
      body.fail(new TypeError("Load failed"));

      expect(await outcome).toMatchObject({ status: 0, detail: API_ERROR_MESSAGES.TIMED_OUT });
      expect(reportSidecarUnreachable).not.toHaveBeenCalled();
    });

    it("reports an unreachable engine when the connection drops", async () => {
      const { body, outcome } = await readingBody(add);

      body.fail(new TypeError("Load failed"));

      expect(await outcome).toMatchObject({
        status: 0,
        detail: `${API_ERROR_MESSAGES.NETWORK_ERROR}: Load failed`,
      });
      expect(reportSidecarUnreachable).toHaveBeenCalledTimes(1);
    });

    it("reports a cancellation once the caller has aborted", async () => {
      const caller = new AbortController();
      const { fetch, body, outcome } = await readingBody(() => getRepos(caller.signal));

      caller.abort();
      expect(fetch.signal()?.aborted).toBe(true);
      body.fail(new DOMException("Aborted", "AbortError"));

      expect(await outcome).toMatchObject({ status: 0, detail: API_ERROR_MESSAGES.CANCELLED });
      expect(reportSidecarUnreachable).not.toHaveBeenCalled();
    });

    it("still says the engine refused when its explanation never arrives", async () => {
      // 狀態碼已經拿到了：伺服器確定沒做成，不是「不確定有沒有做完」的逾時
      const { fetch, body, outcome } = await readingBody(add, 500);

      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
      expect(fetch.signal()?.aborted).toBe(true);
      body.fail(new DOMException("Aborted", "AbortError"));

      expect(await outcome).toMatchObject({
        status: 500,
        detail: API_ERROR_MESSAGES.UNKNOWN_ERROR,
      });
      expect(reportSidecarUnreachable).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["Chromium", () => new SyntaxError("Unexpected token '<'")],
    [
      "WebKit",
      () => new DOMException("The string did not match the expected pattern.", "SyntaxError"),
    ],
  ])("does not blame the connection for content %s says is not JSON", async (_name, error) => {
    const fetch = hangingFetch();
    const outcome = addRepo({ owner: "a", name: "b" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    fetch.resolve({ ok: true, status: 200, json: () => Promise.reject(error()) } as Response);

    expect(await outcome).toMatchObject({
      status: 0,
      detail: expect.stringMatching(/^SyntaxError: /),
    });
    expect(reportSidecarUnreachable).not.toHaveBeenCalled();
  });

  it.each([
    ["an answer", () => new Response('{"success":true,"data":{"id":7}}'), { id: 7 }],
    [
      "a refusal",
      () => new Response('{"detail":"no"}', { status: 500 }),
      expect.objectContaining({ status: 500, detail: "no" }),
    ],
    ["an empty answer", () => new Response(null, { status: 204 }), null],
  ])("hands over %s and leaves no timer behind", async (_name, answer, result) => {
    const fetch = hangingFetch();
    const outcome = addRepo({ owner: "a", name: "b" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    fetch.resolve(answer());

    expect(await outcome).toEqual(result);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("fetchExportFile", () => {
  it.each(rejections)(
    "reports a timeout when fetch fails with %s after its own timer fired",
    async (_name, error) => {
      const fetch = hangingFetch();
      const outcome = fetchExportFile(EXPORT_URL).catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
      fetch.reject(error());

      expect(await outcome).toMatchObject({ status: 0, detail: API_ERROR_MESSAGES.TIMED_OUT });
      expect(reportSidecarUnreachable).not.toHaveBeenCalled();
      expect(fetch.signal()?.aborted).toBe(true);
    }
  );

  it.each(rejections)(
    "does not call it a timeout when fetch fails with %s before the timer fires",
    async (_name, error) => {
      const fetch = hangingFetch();
      const outcome = fetchExportFile(EXPORT_URL).catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
      fetch.reject(error());

      expect(await outcome).toMatchObject({
        status: 0,
        detail: expect.stringContaining(API_ERROR_MESSAGES.NETWORK_ERROR),
      });
      expect(reportSidecarUnreachable).toHaveBeenCalledTimes(1);
      expect(fetch.signal()?.aborted).toBe(false);
    }
  );

  it("keeps timing while the file's content is still arriving", async () => {
    // fetch 拿到 header 就 resolve：內容讀到一半卡住時也要算逾時，不是連不上
    const fetch = hangingFetch();
    const body = hangingBody();
    const outcome = fetchExportFile(EXPORT_URL).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    fetch.resolve(body.response);

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    body.fail(new TypeError("Load failed"));

    expect(await outcome).toMatchObject({ status: 0, detail: API_ERROR_MESSAGES.TIMED_OUT });
    expect(reportSidecarUnreachable).not.toHaveBeenCalled();
    expect(fetch.signal()?.aborted).toBe(true);
  });

  it("leaves no timer behind once the file is read", async () => {
    const fetch = hangingFetch();
    const outcome = fetchExportFile(EXPORT_URL);
    await vi.advanceTimersByTimeAsync(0);
    fetch.resolve(new Response("{}", { status: 200 }));

    await outcome;

    expect(vi.getTimerCount()).toBe(0);
  });
});
