/**
 * 這是整頁唯一「你可以不看」的地方：宣稱沒事之前要先確定檢查跑得起來，
 * 失敗時更不能落到「沒事」。
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { DigestPanel } from "../DigestPanel";
import type { DigestItem, DigestResponse } from "../../../api/client";
import { safeOpenUrl } from "../../../utils/url";
import type { LoadStatus } from "../../../lib/react-query";

vi.mock("../../../utils/url", () => ({ safeOpenUrl: vi.fn() }));

const repo = { id: 1, full_name: "tauri-apps/tauri", url: "https://github.com/tauri-apps/tauri" };

function item(
  key: string,
  tier: "highlight" | "other",
  over: Partial<DigestItem> = {}
): DigestItem {
  return {
    key,
    tier,
    kind: "release",
    repo,
    occurred_at: new Date().toISOString(),
    url: "https://example.com/" + key,
    title: key,
    tags: [],
    ...over,
  } as DigestItem;
}

function digest(items: DigestItem[], over: Partial<DigestResponse> = {}): DigestResponse {
  return {
    items,
    other_total: items.filter((i) => i.tier === "other").length,
    cursor: { context_signal_id: 1, early_signal_id: 0, triggered_alert_id: 0 },
    last_seen_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    releases_checked: true,
    ...over,
  };
}

const ready: LoadStatus = { ready: true, failed: false, inProgress: false, retry: () => {} };

const base = {
  load: ready,
  appendFailed: false,
  totalRepos: 98,
  hasAlertRules: true,
  signalsChecked: true as boolean | null,
  updatedLabel: "5m",
  isRefreshing: false,
  onRefresh: () => {},
};

describe("DigestPanel", () => {
  it("while loading it never says nothing happened", () => {
    // 斷線時第一次讀取是暫停的：一樣是讀取中，不能落成一行空白
    const loading: LoadStatus = { ready: false, failed: false, inProgress: true, retry: () => {} };
    render(<DigestPanel {...base} digest={undefined} load={loading} />);
    const panel = screen.getByTestId("digest-panel");
    expect(panel).not.toHaveTextContent(/nothing worth/i);
    expect(panel).toHaveAttribute("aria-busy", "true");
    expect(panel.querySelector(".skeleton")).not.toBeNull();
  });

  it("a failed load shows the failure and a retry, not 'nothing'", () => {
    const retry = vi.fn();
    const failed: LoadStatus = { ready: false, failed: true, inProgress: false, retry };
    render(<DigestPanel {...base} digest={undefined} load={failed} />);

    const panel = screen.getByTestId("digest-panel");
    expect(panel).toHaveTextContent(/couldn't load/i);
    expect(panel).not.toHaveTextContent(/nothing worth/i);
    expect(panel).toHaveAttribute("aria-busy", "false");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalled();
  });

  it("keeps the failure and the retry button while retrying", () => {
    // 只看 isError 的話一重試就換成骨架、按鈕消失（焦點掉到 body）
    const retrying: LoadStatus = { ready: false, failed: true, inProgress: true, retry: () => {} };
    render(<DigestPanel {...base} digest={undefined} load={retrying} />);

    const panel = screen.getByTestId("digest-panel");
    expect(panel).toHaveTextContent(/couldn't load/i);
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(panel.querySelector(".skeleton")).toBeNull();
    expect(panel).toHaveAttribute("aria-busy", "true");
  });

  it("before releases were ever fetched it says it is still checking", () => {
    render(<DigestPanel {...base} digest={digest([], { releases_checked: false })} />);
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/still checking/i);
    expect(screen.getByTestId("digest-panel")).not.toHaveTextContent(/nothing worth/i);
  });

  it("before signals were ever checked it says so, not that nothing happened", () => {
    // 早期訊號也是摘要的項目：新安裝時追蹤清單空著，那一輪不偵測，版本抓取卻照樣記下時間；之後加入的專案還沒檢查過
    render(<DigestPanel {...base} signalsChecked={false} digest={digest([])} />);
    const panel = screen.getByTestId("digest-panel");
    expect(panel).toHaveTextContent(/signals haven't been checked yet/i);
    expect(panel).not.toHaveTextContent(/nothing worth/i);
  });

  it("lists what it has even before signals were ever checked", () => {
    render(
      <DigestPanel
        {...base}
        signalsChecked={false}
        digest={digest([item("v2.0.0", "highlight")])}
      />
    );
    const panel = screen.getByTestId("digest-panel");
    expect(panel).toHaveTextContent(/1 new since your last visit/i);
    expect(panel).not.toHaveTextContent(/signals haven't been checked yet/i);
  });

  it("before releases were ever fetched it says that first, even when signals weren't checked either", () => {
    render(
      <DigestPanel
        {...base}
        signalsChecked={false}
        digest={digest([], { releases_checked: false })}
      />
    );
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/still checking/i);
  });

  it("while it isn't known whether signals were checked, it says neither nothing happened nor that they weren't", () => {
    render(<DigestPanel {...base} signalsChecked={null} digest={digest([])} />);
    const panel = screen.getByTestId("digest-panel");
    expect(panel).not.toHaveTextContent(/nothing worth/i);
    expect(panel).not.toHaveTextContent(/signals haven't been checked yet/i);
  });

  it("still lists what it has while it isn't known whether signals were checked", () => {
    render(
      <DigestPanel {...base} signalsChecked={null} digest={digest([item("v2.0.0", "highlight")])} />
    );
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/1 new since your last visit/i);
  });

  it("empty: says so, with when you last looked", () => {
    render(<DigestPanel {...base} digest={digest([])} />);
    const panel = screen.getByTestId("digest-panel");
    expect(panel).toHaveTextContent(/nothing worth your attention/i);
    expect(panel).toHaveTextContent(/3d/);
    expect(panel).not.toHaveTextContent(/no alert rules/i);
  });

  it("empty without alert rules says that too", () => {
    render(<DigestPanel {...base} hasAlertRules={false} digest={digest([])} />);
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/no alert rules/i);
  });

  it("highlights are listed; others are collapsed with a count", () => {
    render(
      <DigestPanel
        {...base}
        digest={digest([
          item("release:1", "highlight", { tags: ["security"] } as Partial<DigestItem>),
          item("release:2", "other"),
          item("release:3", "other"),
        ])}
      />
    );

    expect(screen.getAllByTestId("digest-item")).toHaveLength(1);
    const toggle = screen.getByTestId("digest-others-toggle");
    expect(toggle).toHaveTextContent("2");
    fireEvent.click(toggle);
    expect(screen.getAllByTestId("digest-item")).toHaveLength(3);
  });

  it("says how many others were cut off", () => {
    render(
      <DigestPanel {...base} digest={digest([item("release:2", "other")], { other_total: 60 })} />
    );
    fireEvent.click(screen.getByTestId("digest-others-toggle"));
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/59 more/i);
  });

  it("clicking a release opens its page; a signal opens the repo on GitHub", () => {
    render(
      <DigestPanel
        {...base}
        digest={digest([
          item("release:1", "highlight", { tags: ["breaking"] } as Partial<DigestItem>),
          item("signal:1", "highlight", {
            kind: "signal",
            url: null,
            signal: {
              id: 1,
              repo_id: 1,
              repo_name: repo.full_name,
              signal_type: "breakout",
              severity: "high",
              description: "d",
              velocity_value: 30,
              star_count: 1,
              percentile_rank: null,
              baseline_value: 10,
              context_title: null,
              detected_at: "2026-09-25T00:00:00",
              expires_at: null,
              acknowledged: false,
              acknowledged_at: null,
            },
          } as Partial<DigestItem>),
        ])}
      />
    );

    const [release, signal] = screen.getAllByTestId("digest-item");
    fireEvent.click(release.querySelector("a") as HTMLAnchorElement);
    fireEvent.click(signal.querySelector("a") as HTMLAnchorElement);
    expect(safeOpenUrl).toHaveBeenNthCalledWith(1, "https://example.com/release:1");
    expect(safeOpenUrl).toHaveBeenNthCalledWith(2, repo.url);
  });

  it("a failed append is visible", () => {
    render(<DigestPanel {...base} appendFailed digest={digest([])} />);
    expect(screen.getByTestId("digest-panel")).toHaveTextContent(/next time/i);
  });

  it("keeps the tracking count, freshness and the refresh button", () => {
    const onRefresh = vi.fn();
    render(<DigestPanel {...base} onRefresh={onRefresh} digest={digest([])} />);
    const panel = screen.getByTestId("digest-panel");
    expect(panel).toHaveTextContent("98");
    expect(panel).toHaveTextContent("5m");
    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));
    expect(onRefresh).toHaveBeenCalled();
  });
});
