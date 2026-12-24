/**
 * 訊號焦點。摘要讀到了、沒有訊號時不能整塊消失：使用者會分不出是檢查過沒事、還沒檢查，還是這一塊壞了。
 * 沒有訊號時說上次檢查了幾個 repo、或還沒檢查過，快照不足 30 天時多說一句；摘要還沒讀到時什麼都不顯示。
 * 另外驗：按確認時帶上偵測時間、類型圖示不念、同一個 repo 的兩則念出來分得出來、確認之後鍵盤焦點落在哪裡。
 */
import { useState } from "react";
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { SignalSpotlight } from "../SignalSpotlight";
import type { EarlySignal, SignalSummary } from "../../../api/types";
import { translations } from "../../../i18n/translations";

const summary = (over: Partial<SignalSummary> = {}): SignalSummary => ({
  total_active: 0,
  by_type: {},
  by_severity: {},
  repos_with_signals: 0,
  snapshot_days_covered: 40,
  detection_ran: true,
  repos_checked: 90,
  ...over,
});

describe("SignalSpotlight 的空狀態", () => {
  it("沒有訊號時仍然說「檢查過了」，而不是整個消失", () => {
    render(<SignalSpotlight signals={[]} summary={summary()} onAcknowledge={vi.fn()} />);

    expect(screen.getByTestId("signal-spotlight-empty")).toBeInTheDocument();
    // 涵蓋範圍要講出來——「沒事」的可信度取決於檢查了多少東西。數字是上次偵測檢查了幾個，
    // 不是現在追蹤幾個：偵測之後才加入的還沒檢查過
    expect(screen.getByTestId("signal-spotlight-empty")).toHaveTextContent(
      "Last check covered 90 repos"
    );
  });

  it("上次只檢查了 1 個時用單數", () => {
    render(
      <SignalSpotlight
        signals={[]}
        summary={summary({ repos_checked: 1 })}
        onAcknowledge={vi.fn()}
      />
    );

    expect(screen.getByTestId("signal-spotlight-empty")).toHaveTextContent(
      "Last check covered 1 repo — nothing flagged"
    );
  });

  it("偵測還沒做完過時說還沒檢查，不說「上次檢查了 N 個」", () => {
    // 新安裝後加入第一批專案、還沒經過抓取全部 repo 的那幾種更新，或偵測每次都失敗：沒有訊號不代表檢查過了
    render(
      <SignalSpotlight
        signals={[]}
        summary={summary({ detection_ran: false })}
        onAcknowledge={vi.fn()}
      />
    );

    const el = screen.getByTestId("signal-spotlight-empty");
    expect(el).toHaveTextContent(translations.en.dashboard.signals.emptyNotChecked);
    expect(el).not.toHaveTextContent(/last check covered/i);
  });

  it("快照不足 30 天時說明突破偵測還沒到期", () => {
    // breakout 需要 stars_delta_30d，而那需要 30 天前的快照。少了這句，
    // 使用者無法分辨「這功能對我沒用」與「還沒到能判斷的時候」。
    render(
      <SignalSpotlight
        signals={[]}
        summary={summary({ snapshot_days_covered: 6 })}
        onAcknowledge={vi.fn()}
      />
    );

    const el = screen.getByTestId("signal-spotlight-empty");
    expect(el).toHaveTextContent("30");
    expect(el).toHaveTextContent("6");
  });

  it("快照足夠時不再提暖機，否則那句話會永遠掛著", () => {
    render(
      <SignalSpotlight
        signals={[]}
        summary={summary({ snapshot_days_covered: 30 })}
        onAcknowledge={vi.fn()}
      />
    );

    expect(screen.getByTestId("signal-spotlight-empty")).not.toHaveTextContent(
      /30 天快照|30 days of snapshots/
    );
  });

  it("摘要還沒載到時什麼都不說——不知道有沒有訊號，不能宣稱沒事", () => {
    const { container } = render(
      <SignalSpotlight signals={[]} summary={null} onAcknowledge={vi.fn()} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("有訊號時走原本的路徑，不顯示空狀態", () => {
    render(
      <SignalSpotlight
        signals={[]}
        summary={summary({ total_active: 3, by_type: { breakout: 3 } })}
        onAcknowledge={vi.fn()}
      />
    );
    expect(screen.queryByTestId("signal-spotlight-empty")).not.toBeInTheDocument();
    // 標題旁的總數（3）與類型 chip 的計數（也是 3）會各出現一次，
    // 所以用 getAllByText 而不是 getByText——後者會因為找到兩個而失敗
    expect(screen.getAllByText("3").length).toBeGreaterThan(0);
  });
});

describe("SignalSpotlight 的確認", () => {
  it("帶著清單上看到的偵測時間：id 會重用，後端靠它分出看到的是不是同一則", () => {
    const signal: EarlySignal = {
      id: 7,
      repo_id: 1,
      repo_name: "a/one",
      signal_type: "sudden_spike",
      severity: "low",
      description: "d",
      velocity_value: null,
      star_count: null,
      percentile_rank: null,
      baseline_value: null,
      context_title: null,
      detected_at: "2026-12-01T00:00:00.123456+00:00",
      expires_at: null,
      acknowledged: false,
      acknowledged_at: null,
    };
    const onAcknowledge = vi.fn();
    render(
      <SignalSpotlight
        signals={[signal]}
        summary={summary({ total_active: 1 })}
        onAcknowledge={onAcknowledge}
      />
    );

    fireEvent.click(
      screen.getByRole("button", { name: translations.en.dashboard.signals.acknowledge })
    );

    expect(onAcknowledge).toHaveBeenCalledWith(7, "2026-12-01T00:00:00.123456+00:00");
  });
});

describe("SignalSpotlight 的圖示", () => {
  it("類型圖示不念：旁邊已經有類型名稱與說明", () => {
    const signal: EarlySignal = {
      id: 1,
      repo_id: 1,
      repo_name: "a/one",
      signal_type: "sudden_spike",
      severity: "low",
      description: "d",
      velocity_value: null,
      star_count: null,
      percentile_rank: null,
      baseline_value: null,
      context_title: null,
      detected_at: "2026-12-01T00:00:00+00:00",
      expires_at: null,
      acknowledged: false,
      acknowledged_at: null,
    };
    render(
      <SignalSpotlight
        signals={[signal]}
        summary={summary({ total_active: 1, by_type: { sudden_spike: 1 } })}
        onAcknowledge={vi.fn()}
      />
    );

    // 類型摘要的 chip 與訊號列各一個
    const icons = screen.getAllByText("⚡");
    expect(icons).toHaveLength(2);
    for (const icon of icons) expect(icon).toHaveAttribute("aria-hidden", "true");
  });
});

describe("SignalSpotlight 按了確認之後的鍵盤焦點", () => {
  const base: EarlySignal = {
    id: 1,
    repo_id: 1,
    repo_name: "a/one",
    signal_type: "sudden_spike",
    severity: "low",
    description: "d",
    velocity_value: 120,
    star_count: 500,
    percentile_rank: null,
    baseline_value: 10,
    context_title: null,
    detected_at: "2026-12-01T00:00:00+00:00",
    expires_at: null,
    acknowledged: false,
    acknowledged_at: null,
  };
  const spike = base;
  const risingStar: EarlySignal = {
    ...base,
    id: 2,
    signal_type: "rising_star",
    velocity_value: 30,
  };
  const other: EarlySignal = { ...base, id: 3, repo_id: 2, repo_name: "b/two" };

  /** 儀表板的替身：按了確認，重讀回來那一則就不在清單上。staleTotal：摘要還沒重讀回來，仍說有幾則 */
  function Board({ initial, staleTotal }: { initial: EarlySignal[]; staleTotal?: number }) {
    const [signals, setSignals] = useState(initial);
    return (
      <SignalSpotlight
        signals={signals}
        summary={summary({ total_active: staleTotal ?? signals.length })}
        onAcknowledge={(id) => {
          void Promise.resolve().then(() => setSignals((list) => list.filter((s) => s.id !== id)));
        }}
      />
    );
  }

  /** 用鍵盤按確認：聚焦那一則的確認鈕、按 Enter，等那一則消失 */
  async function acknowledgeWithKeyboard(row: HTMLElement) {
    const user = userEvent.setup();
    const button = row.querySelector(".signal-ack-btn");
    if (!(button instanceof HTMLElement)) throw new Error("找不到確認鈕");
    button.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(row).not.toBeInTheDocument());
  }

  it("落到下一則本身，不落到它的確認鈕（再按一次 Enter 就確認掉那一則）", async () => {
    render(<Board initial={[spike, other]} />);

    await acknowledgeWithKeyboard(screen.getByRole("group", { name: /a\/one/ }));

    await waitFor(() => expect(screen.getByRole("group", { name: /b\/two/ })).toHaveFocus());
  });

  it("都確認完之後落到區塊標題", async () => {
    render(<Board initial={[spike]} />);

    await acknowledgeWithKeyboard(screen.getByRole("group", { name: /a\/one/ }));

    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: translations.en.dashboard.signals.title })
      ).toHaveFocus()
    );
  });

  it("清單上的都確認完了、摘要還沒跟上（仍說有訊號）時也落到區塊標題", async () => {
    render(<Board initial={[spike]} staleTotal={1} />);

    await acknowledgeWithKeyboard(screen.getByRole("group", { name: /a\/one/ }));

    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: translations.en.dashboard.signals.title })
      ).toHaveFocus()
    );
    expect(screen.queryByTestId("signal-spotlight-empty")).toBeNull();
  });

  it("同一個 repo 的兩則不同類型訊號，念出來的名稱分得出來", () => {
    render(<Board initial={[spike, risingStar]} />);

    const names: string[] = [];
    screen.getAllByRole("group", {
      name: (name) => {
        names.push(name);
        return true;
      },
    });

    expect(names).toHaveLength(2);
    expect(names[0]).toContain("a/one");
    expect(names[1]).toContain("a/one");
    expect(names[0]).not.toBe(names[1]);
  });
});
