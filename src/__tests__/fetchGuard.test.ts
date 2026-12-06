/**
 * 測試環境的網路擋板（src/test/setup.ts）：沒有 mock 的請求不能送到真的伺服器，有人呼叫就讓測試紅。
 * 開發時 127.0.0.1:8008 上跑著真的 sidecar：擋板拿掉、被測試的還原動作換回真的 fetch、或只在測試進行中有效，
 * 都會有請求漏出去。這裡起一個本機的 HTTP 伺服器數它收到幾個請求，擋板有效時一個都不會到。
 *
 * 「呼叫了就紅」由 it.fails 驗：擋板讓那條測試失敗，it.fails 才會通過；失敗訊息由 onTestFailed 記下，
 * 下一條測試確認訊息帶著被擋下的 URL（同一個檔的測試依序執行）。擋下時的回傳與丟錯也記下來，由下一條確認：
 * 在 it.fails 裡斷言的話，斷言失敗也算那條通過。
 * setup 的 afterAll 那道檢查沒有測試守：它在檔案的最後才跑，要另外起一個 vitest 才看得到它讓檔案紅
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "vitest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let server: Server;
let base = "";
const received: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    received.push(req.url ?? "");
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("the fetch guard in the test setup", () => {
  let failure = "";
  const recordFailure = ({ onTestFailed }: TestContext) => {
    failure = "";
    onTestFailed(({ task }) => {
      failure = (task.result?.errors ?? []).map((e) => e.message).join("\n");
    });
  };

  let blockedOutcome = "";

  it.fails("fails a test that calls fetch without a mock", async (context) => {
    recordFailure(context);
    blockedOutcome = await fetch(`${base}/direct`, { method: "POST" }).then(
      () => "resolved",
      (error: unknown) => (error instanceof TypeError ? "TypeError" : String(error))
    );
  });

  it("names the blocked request, fails it like an unreachable server, and never sends it", () => {
    expect(failure).toContain(`POST ${base}/direct`);
    expect(blockedOutcome).toBe("TypeError");
    expect(received).toEqual([]);
  });

  it.fails("fails a test that calls fetch with a Request object", async (context) => {
    recordFailure(context);
    await fetch(new Request(`${base}/request-object`, { method: "PUT" })).catch(() => {});
  });

  it("names the Request object by its method and URL and never sends it", () => {
    expect(failure).toContain(`PUT ${base}/request-object`);
    expect(received).toEqual([]);
  });

  let xhrError: unknown;
  let webSocketError: unknown;

  it.fails("fails a test that opens an XMLHttpRequest or a WebSocket", (context) => {
    recordFailure(context);
    try {
      xhrError = new XMLHttpRequest();
    } catch (error) {
      xhrError = error;
    }
    try {
      webSocketError = new WebSocket(`${base.replace("http://", "ws://")}/socket`);
    } catch (error) {
      webSocketError = error;
    }
  });

  it("throws when they are created and names them", () => {
    expect(xhrError).toBeInstanceOf(TypeError);
    expect(webSocketError).toBeInstanceOf(TypeError);
    expect(failure).toContain("XMLHttpRequest");
    expect(failure).toContain(`WebSocket ${base.replace("http://", "ws://")}/socket`);
    expect(received).toEqual([]);
  });

  it.fails(
    "keeps blocking after a test restores the globals and spies it touched",
    async (context) => {
      recordFailure(context);
      vi.stubGlobal("fetch", vi.fn());
      vi.unstubAllGlobals();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
      vi.restoreAllMocks();
      await fetch(`${base}/after-restore`).catch(() => {});
    }
  );

  it("names the request sent after the restore and never sends it", () => {
    expect(failure).toContain(`GET ${base}/after-restore`);
    expect(received).toEqual([]);
  });

  let lateRequest: Promise<unknown> = Promise.resolve();

  it("sends a request after this test has ended", ({ onTestFinished }) => {
    // onTestFinished 排在 afterEach 之後：像 effect 用計時器延後、測試結束之後才發出的請求
    onTestFinished(() => {
      lateRequest = fetch(`${base}/late`).catch(() => {});
    });
  });

  it.fails("blocks that late request and fails the test it lands in", async (context) => {
    recordFailure(context);
    await lateRequest;
  });

  it("names the late request and never sends it", () => {
    expect(failure).toContain(`GET ${base}/late`);
    expect(received).toEqual([]);
  });
});
