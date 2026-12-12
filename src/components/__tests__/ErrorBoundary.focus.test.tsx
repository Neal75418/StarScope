/**
 * 按「重試」從錯誤畫面恢復時，整個錯誤畫面換成頁面：焦點若在按鈕上，落到頁面的標題。
 * 兩個錯誤畫面都要走：平常的那個（照語言設定）與拿不到語言設定時的備用（這裡固定英文）。
 */
import { lazy, Suspense, type ReactNode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ErrorBoundary } from "../ErrorBoundary";
import { PageTitle } from "../PageTitle";
import { I18nContext, translations } from "../../i18n";
import { STORAGE_KEYS } from "../../constants/storage";
import { logger } from "../../utils/logger";

vi.mock("../../i18n", async (importOriginal) => await importOriginal());

let broken = true;
function Page({ children }: { children: ReactNode }) {
  if (broken) throw new Error("boom");
  return <>{children}</>;
}

/** 頁面的 chunk 還沒載完：resolve 之前停在 Suspense 的載入畫面 */
function slowTitle() {
  let resolve!: () => void;
  const ready = new Promise<void>((r) => {
    resolve = r;
  });
  const Title = lazy(async () => {
    await ready;
    return { default: () => <PageTitle>Dashboard</PageTitle> };
  });
  return { Title, resolve };
}

const inZh = (ui: ReactNode) => (
  <I18nContext.Provider
    value={{ language: "zh-TW", setLanguage: () => {}, t: translations["zh-TW"] }}
  >
    {ui}
  </I18nContext.Provider>
);
const FALLBACKS = [
  ["the error screen", "重試", inZh],
  ["the backup error screen", "Try Again", (ui: ReactNode) => ui],
] as const;

function renderBroken(wrap: (ui: ReactNode) => ReactNode, page: ReactNode) {
  return render(
    wrap(
      <main data-focus-region>
        <ErrorBoundary>
          <Suspense fallback={<p>Loading page</p>}>
            <Page>{page}</Page>
          </Suspense>
        </ErrorBoundary>
      </main>
    )
  );
}

beforeEach(() => {
  broken = true;
  localStorage.setItem(STORAGE_KEYS.LANGUAGE, "en");
  // 錯誤畫面本身的紀錄（React 與 ErrorBoundary 都會記）不是這裡要看的
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(logger, "error").mockImplementation(() => {});
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("ErrorBoundary focus after Try Again", () => {
  it.each(FALLBACKS)("moves focus from %s to the page title", async (_name, label, wrap) => {
    renderBroken(wrap, <PageTitle>Dashboard</PageTitle>);
    const retry = screen.getByRole("button", { name: label });
    retry.focus();

    broken = false;
    fireEvent.click(retry);
    await act(async () => {});

    expect(screen.getByTestId("page-title")).toHaveFocus();
  });

  it.each(FALLBACKS)(
    "moves focus from %s to the page title once the page has loaded",
    async (_name, label, wrap) => {
      const warn = vi.spyOn(logger, "warn");
      const { Title, resolve } = slowTitle();
      renderBroken(wrap, <Title />);
      const retry = screen.getByRole("button", { name: label });
      retry.focus();

      broken = false;
      fireEvent.click(retry);
      await act(async () => {});
      expect(screen.getByText("Loading page")).toBeInTheDocument();
      expect(document.body).toHaveFocus();
      // 標題還沒掛上不算找不到落點
      expect(warn).not.toHaveBeenCalled();

      await act(async () => resolve());

      expect(screen.getByTestId("page-title")).toHaveFocus();
    }
  );
});
