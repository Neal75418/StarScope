/**
 * Feed / Interests API client 測試。
 * 做法同 client.test.ts：mock global.fetch，看送出去的請求；回應用統一的 envelope {success, data, message}。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  getInterests,
  createInterest,
  deleteInterest,
  getExclusions,
  addExclusion,
  removeExclusion,
  getFeed,
  generateFeed,
  sendFeedFeedback,
} from "../client";
import { API_ENDPOINT } from "../../config";

// 全域 mock fetch（沿用 client.test.ts 的作法）
const mockFetch = vi.fn();
global.fetch = mockFetch;

function mockEnvelopeOnce(data: unknown) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    json: async () => ({ success: true, data, message: null }),
  });
}

/** 送出去的第一個請求：完整網址、method（沒帶就是 GET）、解析過的 body */
function sentRequest() {
  const [url, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
  return {
    url,
    method: opts.method ?? "GET",
    body: opts.body === undefined ? undefined : JSON.parse(opts.body as string),
  };
}

describe("interests client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("getInterests calls GET /interests", async () => {
    mockEnvelopeOnce({ interests: [] });
    const result = await getInterests();
    expect(result.interests).toEqual([]);
    expect(sentRequest()).toMatchObject({ url: `${API_ENDPOINT}/interests`, method: "GET" });
  });

  it("createInterest posts body", async () => {
    mockEnvelopeOnce({ id: 1, term: "tauri", kind: "topic", weight: 3 });
    const result = await createInterest({ term: "tauri", kind: "topic", weight: 3 });
    expect(result.term).toBe("tauri");
    expect(sentRequest()).toEqual({
      url: `${API_ENDPOINT}/interests`,
      method: "POST",
      body: { term: "tauri", kind: "topic", weight: 3 },
    });
  });

  it("deleteInterest calls DELETE with id", async () => {
    mockEnvelopeOnce({ deleted: 5 });
    await deleteInterest(5);
    expect(sentRequest()).toMatchObject({ url: `${API_ENDPOINT}/interests/5`, method: "DELETE" });
  });

  it("getExclusions calls GET /interests/exclusions", async () => {
    mockEnvelopeOnce({ exclusions: [] });
    const result = await getExclusions();
    expect(result.exclusions).toEqual([]);
    expect(sentRequest()).toMatchObject({
      url: `${API_ENDPOINT}/interests/exclusions`,
      method: "GET",
    });
  });

  it("addExclusion posts term", async () => {
    mockEnvelopeOnce({ id: 1, term: "crypto" });
    const result = await addExclusion("crypto");
    expect(result.term).toBe("crypto");
    expect(sentRequest()).toEqual({
      url: `${API_ENDPOINT}/interests/exclusions`,
      method: "POST",
      body: { term: "crypto" },
    });
  });

  it("removeExclusion calls DELETE with id", async () => {
    mockEnvelopeOnce({ deleted: 1 });
    await removeExclusion(1);
    expect(sentRequest()).toMatchObject({
      url: `${API_ENDPOINT}/interests/exclusions/1`,
      method: "DELETE",
    });
  });
});

describe("feed client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("getFeed calls GET /feed", async () => {
    mockEnvelopeOnce({ feed_date: "2026-08-01", items: [] });
    const result = await getFeed();
    expect(result.items).toEqual([]);
    expect(sentRequest()).toMatchObject({ url: `${API_ENDPOINT}/feed`, method: "GET" });
  });

  it("generateFeed posts to /feed/generate", async () => {
    mockEnvelopeOnce({ feed_date: "2026-08-01", generated: 12 });
    const result = await generateFeed();
    expect(result.generated).toBe(12);
    expect(sentRequest()).toMatchObject({ url: `${API_ENDPOINT}/feed/generate`, method: "POST" });
  });

  it("sendFeedFeedback posts action to item endpoint", async () => {
    mockEnvelopeOnce({ id: 3, feedback: "dismissed" });
    await sendFeedFeedback(3, "dismissed");
    expect(sentRequest()).toEqual({
      url: `${API_ENDPOINT}/feed/items/3/feedback`,
      method: "POST",
      body: { action: "dismissed" },
    });
  });
});
