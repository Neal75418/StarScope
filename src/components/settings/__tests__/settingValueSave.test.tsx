/**
 * 三個「設定值」區塊（定時更新、快照保留、訊號門檻）存檔成功後，畫面顯示存進去的值：用伺服器回的值，不靠存完再讀一次。
 * 靠存完再讀一次的話，那次重讀失敗時，提示說已更新，區塊卻說沒有更新成功、顯示存檔前的值，看起來像沒存起來。
 *
 * 存檔失敗時說沒存成，改好的值留著，可以再按一次。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import * as client from "../../../api/client";
import { queryKeys } from "../../../lib/react-query";
import { ApiError } from "../../../api/types";
import { ScheduledRefreshSection } from "../ScheduledRefreshSection";
import { SnapshotRetentionSection } from "../SnapshotRetentionSection";
import { SignalThresholdsSection } from "../SignalThresholdsSection";

vi.mock("../../../api/client");

type Mock = ReturnType<typeof vi.fn>;
type OnToast = (message: string, type?: "success" | "error") => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const thresholds = {
  rising_star_min_velocity: 25,
  sudden_spike_multiplier: 3,
  breakout_velocity_threshold: 2,
  viral_hn_min_score: 100,
};

/** 門檻的第一欄（Rising Star） */
const risingStarField = () => screen.getByLabelText<HTMLInputElement>(/Rising Star/);

const sections: {
  name: string;
  ui: (onToast: OnToast) => ReactElement;
  load: () => Mock;
  /** 這個設定在快取裡的 key */
  key: readonly unknown[];
  save: () => Mock;
  stored: unknown;
  saved: unknown;
  /** 改成要存的值 */
  edit: () => void;
  /** 第一個設定值的輸入元件 */
  control: () => HTMLInputElement | HTMLSelectElement;
  storedValue: string;
  savedValue: string;
  /** 沒存成時的提示 */
  notSaved: string;
}[] = [
  {
    name: "ScheduledRefreshSection",
    ui: (onToast) => <ScheduledRefreshSection onToast={onToast} />,
    load: () => vi.mocked(client.getFetchInterval) as unknown as Mock,
    key: queryKeys.settings.fetchInterval(),
    save: () => vi.mocked(client.updateFetchInterval) as unknown as Mock,
    stored: { interval_minutes: 360 },
    saved: { interval_minutes: 720 },
    edit: () => fireEvent.change(screen.getByRole("combobox"), { target: { value: "720" } }),
    control: () => screen.getByRole("combobox"),
    storedValue: "360",
    savedValue: "720",
    notSaved: "Failed to update refresh interval",
  },
  {
    name: "SnapshotRetentionSection",
    ui: (onToast) => <SnapshotRetentionSection onToast={onToast} />,
    load: () => vi.mocked(client.getSnapshotRetention) as unknown as Mock,
    key: queryKeys.settings.snapshotRetention(),
    save: () => vi.mocked(client.updateSnapshotRetention) as unknown as Mock,
    stored: { retention_days: 180 },
    saved: { retention_days: 365 },
    edit: () => fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "365" } }),
    control: () => screen.getByRole("spinbutton"),
    storedValue: "180",
    savedValue: "365",
    notSaved: "Failed to update retention setting",
  },
  {
    name: "SignalThresholdsSection",
    ui: (onToast) => <SignalThresholdsSection onToast={onToast} />,
    load: () => vi.mocked(client.getSignalThresholds) as unknown as Mock,
    key: queryKeys.settings.signalThresholds(),
    save: () => vi.mocked(client.updateSignalThresholds) as unknown as Mock,
    stored: thresholds,
    saved: { ...thresholds, rising_star_min_velocity: 40 },
    edit: () => fireEvent.change(risingStarField(), { target: { value: "40" } }),
    control: risingStarField,
    storedValue: "25",
    savedValue: "40",
    notSaved: "Failed to update thresholds",
  },
];

function renderSection(ui: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
  return queryClient;
}

/** 讓還在路上的讀取有機會回來、寫進畫面 */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe.each(sections)("$name after saving", (s) => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("says it was not saved and keeps the new value for another try when saving fails", async () => {
    s.load().mockResolvedValue(s.stored);
    s.save().mockRejectedValueOnce(new ApiError(500, "boom")).mockResolvedValue(s.saved);
    const onToast = vi.fn();
    renderSection(s.ui(onToast));
    await waitFor(() => expect(s.control().value).toBe(s.storedValue));

    s.edit();
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    await waitFor(() => expect(onToast).toHaveBeenCalled());
    await settle();

    expect(onToast.mock.calls).toEqual([[s.notSaved, "error"]]);
    expect(s.control().value).toBe(s.savedValue);

    fireEvent.click(save);
    await waitFor(() => expect(onToast).toHaveBeenLastCalledWith(expect.any(String), "success"));
    expect(s.save()).toHaveBeenCalledTimes(2);
  });

  it("shows the saved value, and no failure, when reading the setting again would fail", async () => {
    s.load().mockResolvedValueOnce(s.stored).mockRejectedValue(new ApiError(500, "boom"));
    s.save().mockResolvedValue(s.saved);
    const onToast = vi.fn();
    renderSection(s.ui(onToast));
    await waitFor(() => expect(s.control().value).toBe(s.storedValue));

    s.edit();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith(expect.any(String), "success"));
    await settle();

    expect(s.control().value).toBe(s.savedValue);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("has the saved value in place by the time it says it was saved", async () => {
    // 先清掉草稿、說已更新，之後才寫進新值的話，中間那一刻欄位顯示的是存檔前的值
    s.load().mockResolvedValue(s.stored);
    s.save().mockResolvedValue(s.saved);
    const cachedWhenSaid: unknown[] = [];
    // 說已更新時才讀快取：那時 queryClient 早就建好了
    const onToast = vi.fn(() => {
      cachedWhenSaid.push(queryClient.getQueryData(s.key));
    });
    const queryClient = renderSection(s.ui(onToast));
    await waitFor(() => expect(s.control().value).toBe(s.storedValue));

    s.edit();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onToast).toHaveBeenCalled());

    expect(cachedWhenSaid).toEqual([s.saved]);
  });

  it("keeps the saved value when a read that started before saving comes back afterwards", async () => {
    const lateRead = deferred<unknown>();
    s.load().mockResolvedValueOnce(s.stored).mockReturnValueOnce(lateRead.promise);
    s.load().mockResolvedValue(s.stored);
    s.save().mockResolvedValue(s.saved);
    const onToast = vi.fn();
    const queryClient = renderSection(s.ui(onToast));
    await waitFor(() => expect(s.control().value).toBe(s.storedValue));

    // 存檔之前就開始的讀取（例如重新連上時的重讀）：讀到的是存檔前的值
    act(() => {
      void queryClient.refetchQueries();
    });
    await waitFor(() => expect(s.load()).toHaveBeenCalledTimes(2));

    s.edit();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith(expect.any(String), "success"));

    lateRead.resolve(s.stored);
    await settle();

    expect(s.control().value).toBe(s.savedValue);
  });
});

describe("ScheduledRefreshSection before saving", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("hides the arrow in front of the chosen interval from screen readers", async () => {
    vi.mocked(client.getFetchInterval).mockResolvedValue({ interval_minutes: 360 });
    renderSection(<ScheduledRefreshSection onToast={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("combobox")).toHaveValue("360"));

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "720" } });

    const arrow = screen.getByText("→");
    expect(arrow).toHaveAttribute("aria-hidden", "true");
    expect(arrow.parentElement).toHaveTextContent("→ Every 12 hours");
  });
});

describe("SignalThresholdsSection after resetting to defaults", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the defaults it saved, and no failure, when reading the setting again would fail", async () => {
    const defaults = { ...thresholds, rising_star_min_velocity: 10 };
    vi.mocked(client.getSignalThresholds)
      .mockResolvedValueOnce(thresholds)
      .mockRejectedValue(new ApiError(500, "boom"));
    vi.mocked(client.updateSignalThresholds).mockResolvedValue(defaults);
    const onToast = vi.fn();
    renderSection(<SignalThresholdsSection onToast={onToast} />);
    const field = risingStarField;
    await waitFor(() => expect(field().value).toBe("25"));

    fireEvent.click(screen.getByRole("button", { name: "Reset to Defaults" }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith(expect.any(String), "success"));
    await settle();

    expect(field().value).toBe("10");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
