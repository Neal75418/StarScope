/**
 * 選了某個 repo、圖上卻找不到它的時候：畫得出來的要看得到，畫不出來的要說是哪一個、為什麼。
 * 用真的 Recharts（只換掉要量版面的 ResponsiveContainer）：只有一天有值的線看不看得到，由它怎麼畫決定。
 */
import { cloneElement } from "react";
import type { ReactElement, ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Compare } from "../Compare";
import type { ChartDataPoint, ComparisonRepoData } from "../../api/types";
import { STORAGE_KEYS } from "../../constants/storage";
import { interpolate } from "../../i18n";
import { translations } from "../../i18n/translations";

vi.mock("recharts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("recharts")>()),
  ResponsiveContainer: ({
    children,
  }: {
    children: ReactElement<{ width: number; height: number }>;
  }) => cloneElement(children, { width: 600, height: 300 }),
}));

let mockRepos: ComparisonRepoData[];
let mockHasEarlierData: boolean;
vi.mock("../../hooks/useComparison", () => ({
  useComparison: () => ({
    data: {
      repos: mockRepos,
      time_range: "30d",
      skipped_archived: [],
      has_earlier_data: mockHasEarlierData,
    },
    load: { ready: true, failed: false, inProgress: false, retry: () => undefined },
  }),
}));
const mockTracked = vi.hoisted(() =>
  ["facebook/react", "vuejs/vue", "angular/angular"].map((full_name, i) => ({
    id: i + 1,
    full_name,
  }))
);
vi.mock("../../hooks/useReposQuery", () => ({
  useReposQuery: () => ({
    data: mockTracked,
    isError: false,
    isPending: false,
    errorUpdateCount: 0,
    fetchStatus: "idle",
    refetch: vi.fn(),
  }),
}));
vi.mock("../../hooks/useTrendEarlySignals", () => ({
  useTrendEarlySignals: () => ({
    signalsByRepoId: {},
    load: { ready: true, failed: false, inProgress: false, retry: () => undefined },
    reposWithBreakouts: new Set(),
  }),
}));
vi.mock("../../contexts/NavigationContext", () => ({
  useNavigation: () => ({
    navigateTo: vi.fn(),
    navigationState: null,
    consumeNavigationState: () => null,
  }),
}));
vi.mock("../../contexts/AppStatusContext", () => ({
  useAppStatus: () => ({ level: "online", showBanner: false, bannerMessage: null }),
}));
vi.mock("../../components/motion", () => ({
  AnimatedPage: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  FadeIn: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const t = translations.en.compare;
const COLORS = ["#2563eb", "#dc2626", "#16a34a"];

const days = ["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04"];
const point = (day: number, values: Partial<ChartDataPoint> = {}): ChartDataPoint => ({
  date: days[day],
  stars: 100 + day,
  forks: 10 + day,
  open_issues: 5 + day,
  ...values,
});
/** 回填的那一天：只有星數 */
const backfilled = (day: number) => point(day, { forks: null, open_issues: null });

function repo(id: 1 | 2 | 3, data_points: ChartDataPoint[]): ComparisonRepoData {
  return {
    repo_id: id,
    repo_name: mockTracked[id - 1].full_name,
    color: COLORS[id - 1],
    data_points,
    current_stars: 100,
    velocity: null,
    acceleration: null,
    trend: null,
    stars_delta_7d: null,
    stars_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
  };
}
const everyDay = repo(
  1,
  [0, 1, 2, 3].map((day) => point(day))
);

function show(...repos: ComparisonRepoData[]) {
  mockRepos = repos;
  localStorage.setItem(STORAGE_KEYS.COMPARE_REPOS, JSON.stringify(repos.map((r) => r.repo_id)));
  return render(<Compare />);
}

/** 這個 repo 在圖上看得到什麼。線要走過兩個以上的橫向位置才算：只有一個的長度是 0，什麼都看不到 */
function seen(container: HTMLElement, id: 1 | 2 | 3) {
  const stroke = `[stroke="${COLORS[id - 1]}"]`;
  const path = container.querySelector(`.recharts-curve${stroke}`)?.getAttribute("d") ?? "";
  const xs = new Set([...path.matchAll(/(-?[\d.]+),-?[\d.]+/g)].map((pair) => pair[1]));
  return {
    line: xs.size > 1,
    dots: container.querySelectorAll(`circle.recharts-dot${stroke}`).length,
  };
}

const press = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const noData = (...names: string[]) => interpolate(t.noLineNote, { repos: names.join("、") });
const noPercent = (...names: string[]) => interpolate(t.zeroBaseNote, { repos: names.join("、") });
/** 圖上方說明「沒有線」的句子，照出現的順序 */
const notes = () =>
  [...document.querySelectorAll(".compare-coverage-note")]
    .map((p) => p.textContent)
    .filter((text) => text !== interpolate(t.coverageNote, { days: "4" }));

beforeEach(() => {
  localStorage.clear();
  mockHasEarlierData = false;
});

describe("a repository with a value on only one day", () => {
  it.each([
    ["it was added today", [point(3)], "Stars"],
    // 回填的日子沒有 fork 數，今天是第一次抓取：有四天的資料，但這項指標只有一天
    [
      "the other days have no value for the metric",
      [backfilled(0), backfilled(1), backfilled(2), point(3)],
      "Forks",
    ],
  ])("is drawn as a dot when %s, as lines and as areas", async (_why, dataPoints, metric) => {
    const { container } = show(everyDay, repo(2, dataPoints));
    await press(metric);

    for (const chartType of ["Line", "Area"]) {
      await press(chartType);
      expect(seen(container, 2)).toEqual({ line: false, dots: 1 });
      // 有線的不加點：每天一點會蓋住線
      expect(seen(container, 1)).toEqual({ line: true, dots: 0 });
    }
    await userEvent.click(screen.getByLabelText(t.normalize));
    expect(seen(container, 2)).toEqual({ line: false, dots: 1 });
    expect(notes()).toEqual([]);
  });
});

describe("a repository with nothing to draw", () => {
  it("is named when it has no data in the range, with or without percentages", async () => {
    const { container } = show(everyDay, repo(2, []));

    expect(seen(container, 2)).toEqual({ line: false, dots: 0 });
    expect(notes()).toEqual([noData("vuejs/vue")]);

    await userEvent.click(screen.getByLabelText(t.normalize));
    expect(notes()).toEqual([noData("vuejs/vue")]);
  });

  it("is named only for the metrics it has no values for", async () => {
    show(everyDay, repo(2, [backfilled(0), backfilled(1)]));
    // 開著正規化時分不出是沒有值還是期初為 0（後端都回 null），兩種都說
    await press("Forks");
    expect(notes()).toEqual([noPercent("vuejs/vue")]);

    await userEvent.click(screen.getByLabelText(t.normalize));
    expect(notes()).toEqual([noData("vuejs/vue")]);

    await press("Stars");
    expect(notes()).toEqual([]);
  });

  it("is listed under its own reason when two have different ones", async () => {
    show(everyDay, repo(2, []), repo(3, [backfilled(0), backfilled(1)]));
    await press("Issues");

    expect(notes()).toEqual([noData("vuejs/vue"), noPercent("angular/angular")]);
  });

  it("is listed together with the others that have the same reason", async () => {
    const onlyBackfilled = [backfilled(0), backfilled(1)];
    show(everyDay, repo(2, onlyBackfilled), repo(3, onlyBackfilled));
    await press("Forks");
    expect(notes()).toEqual([noPercent("vuejs/vue", "angular/angular")]);

    await userEvent.click(screen.getByLabelText(t.normalize));
    expect(notes()).toEqual([noData("vuejs/vue", "angular/angular")]);
  });

  it("is not named one by one when no repository has data: the empty chart already says so", () => {
    show(repo(1, []), repo(2, []));

    expect(screen.getByText(t.noData)).toBeInTheDocument();
    expect(notes()).toEqual([]);
  });
});

describe("saying that longer ranges show the same chart", () => {
  const coverage = () => screen.queryByText(interpolate(t.coverageNote, { days: "4" }));

  it.each([
    ["nothing in the range", []],
    ["only one day in the range", [point(3)]],
    ["several days in the range", [point(2), point(3)]],
  ])("depends on whether there is earlier data, not on a repository having %s", (_what, points) => {
    const { unmount } = show(everyDay, repo(2, points));
    expect(coverage()).toBeInTheDocument();
    unmount();

    mockHasEarlierData = true;
    show(everyDay, repo(2, points));
    expect(coverage()).not.toBeInTheDocument();
  });
});
