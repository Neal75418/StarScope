/**
 * ErrorBoundary 的 resetKey：值換了就收掉錯誤畫面。沒出錯時換值不能影響 children（App 每次換頁都會換它）。
 */
import { useEffect } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { ErrorBoundary } from "../ErrorBoundary";
import { STORAGE_KEYS } from "../../constants/storage";
import { logger } from "../../utils/logger";

vi.mock("../../i18n", async (importOriginal) => await importOriginal());

const ERROR_TITLE = "Something went wrong";

/** broken 裡的頁會出錯；掛上與卸載都記下來 */
const broken = new Set<string>();
const lifecycle: string[] = [];
function Page({ name }: { name: string }) {
  useEffect(() => {
    lifecycle.push("mount");
    return () => void lifecycle.push("unmount");
  }, []);
  if (broken.has(name)) throw new Error(`${name} broke`);
  return <p>{name}</p>;
}

const app = (name: string) => (
  <ErrorBoundary resetKey={name}>
    <Page name={name} />
  </ErrorBoundary>
);

/** 錯誤邊界接到錯誤的次數：每次記兩筆（錯誤與元件堆疊），只數第一筆 */
const caught = () =>
  vi
    .mocked(logger.error)
    .mock.calls.filter(([message]) => String(message).includes("捕捉到錯誤"))
    .map(([, error]) => (error as Error).message);

beforeEach(() => {
  broken.clear();
  lifecycle.length = 0;
  // 沒有包 I18nContext：畫面是備用的那個，語言照這個設定
  localStorage.setItem(STORAGE_KEYS.LANGUAGE, "en");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(logger, "error").mockImplementation(() => {});
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("ErrorBoundary resetKey", () => {
  it("keeps the children mounted when it changes and nothing is wrong", () => {
    const { rerender } = render(app("Trends"));

    rerender(app("Compare"));

    expect(screen.getByText("Compare")).toBeInTheDocument();
    expect(lifecycle).toEqual(["mount"]);
  });

  it("shows the children again when it changes after an error", () => {
    broken.add("Trends");
    const { rerender } = render(app("Trends"));
    expect(screen.getByRole("heading", { name: ERROR_TITLE })).toBeInTheDocument();

    rerender(app("Compare"));

    expect(screen.getByText("Compare")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: ERROR_TITLE })).toBeNull();
  });

  it("keeps the error screen when the parent renders again without changing it", () => {
    broken.add("Trends");
    const { rerender } = render(app("Trends"));
    const heading = screen.getByRole("heading", { name: ERROR_TITLE });
    broken.clear();

    rerender(app("Trends"));

    expect(screen.getByRole("heading", { name: ERROR_TITLE })).toBe(heading);
  });

  it("keeps the new children's own error, caught once, when they break as it changes", () => {
    broken.add("Compare");
    const { rerender } = render(app("Trends"));

    rerender(app("Compare"));

    expect(screen.getByRole("heading", { name: ERROR_TITLE })).toBeInTheDocument();
    expect(caught()).toEqual(["Compare broke"]);
  });

  it("replaces the error screen with the new children's error when they break too", () => {
    broken.add("Trends").add("Compare");
    const { rerender } = render(app("Trends"));

    rerender(app("Compare"));

    expect(screen.getByRole("heading", { name: ERROR_TITLE })).toBeInTheDocument();
    expect(caught()).toEqual(["Trends broke", "Compare broke"]);
  });
});
