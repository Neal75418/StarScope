/**
 * 按「重試」之後焦點在哪。恢復時整個錯誤畫面換成頁面：焦點若在按鈕上，移到頁面的標題。
 * 又失敗時 React 把錯誤畫面拆掉重建，按下去的按鈕不在了：焦點移到新的錯誤畫面的標題。
 * 兩個錯誤畫面都要走：平常的那個（文字來自 I18nContext）與沒有 I18nContext 時的備用（自己讀語言設定，這裡設成英文）。
 */
import { lazy, Suspense, useState, type ReactNode } from "react";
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

/** 先正常畫出 children，之後（例如清單量到高度、讀到資料才畫的那一塊）才出錯 */
let breakNow = () => {};
function BreaksAfterShown({ children }: { children: ReactNode }) {
  const [failed, setFailed] = useState(false);
  breakNow = () => setFailed(true);
  if (failed) throw new Error("boom later");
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

  it.each(FALLBACKS)(
    "puts focus on the title of %s every time Try Again fails, then on the page title",
    async (_name, label, wrap) => {
      const warn = vi.spyOn(logger, "warn");
      renderBroken(wrap, <PageTitle>Dashboard</PageTitle>);

      for (let i = 0; i < 3; i++) {
        const retry = screen.getByRole("button", { name: label });
        retry.focus();
        fireEvent.click(retry);
        await act(async () => {});

        // 錯誤畫面是重建的：按下去的按鈕真的不在了
        expect(retry).not.toBeInTheDocument();
        expect(screen.getByRole("heading", { level: 2 })).toHaveFocus();
      }
      expect(warn).not.toHaveBeenCalled();

      const retry = screen.getByRole("button", { name: label });
      retry.focus();
      broken = false;
      fireEvent.click(retry);
      await act(async () => {});

      expect(screen.getByTestId("page-title")).toHaveFocus();
    }
  );

  it.each(FALLBACKS)(
    "puts focus on the title of %s when the page shows up first and then breaks again",
    async (_name, label, wrap) => {
      // 重試之後頁面先掛上、標題接走焦點，之後才出錯：不見的是拿著焦點的頁面標題
      const warn = vi.spyOn(logger, "warn");
      renderBroken(
        wrap,
        <BreaksAfterShown>
          <PageTitle>Dashboard</PageTitle>
        </BreaksAfterShown>
      );
      broken = false;

      for (let i = 0; i < 2; i++) {
        const retry = screen.getByRole("button", { name: label });
        retry.focus();
        fireEvent.click(retry);
        await act(async () => {});
        expect(screen.getByTestId("page-title")).toHaveFocus();
        await act(async () => breakNow());

        expect(screen.getByRole("heading", { level: 2 })).toHaveFocus();
      }
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it.each(FALLBACKS)(
    "puts focus on the title of %s when the page breaks again before its title shows",
    async (_name, label, wrap) => {
      // 還在載入的頁面沒有標題：焦點先在 body 上等，等到的是錯誤畫面的標題
      renderBroken(
        wrap,
        <BreaksAfterShown>
          <p>Loading repositories</p>
        </BreaksAfterShown>
      );
      const retry = screen.getByRole("button", { name: label });
      retry.focus();
      broken = false;
      fireEvent.click(retry);
      await act(async () => {});
      expect(screen.getByText("Loading repositories")).toBeInTheDocument();
      expect(document.body).toHaveFocus();

      await act(async () => breakNow());

      expect(screen.getByRole("heading", { level: 2 })).toHaveFocus();
    }
  );

  it.each(FALLBACKS)(
    "leaves focus alone when Try Again fails on %s and focus was on nothing",
    async (_name, label, wrap) => {
      // macOS 的 WebKit 滑鼠點按鈕不給焦點：移過去的話標題可能冒出外框
      renderBroken(wrap, <PageTitle>Dashboard</PageTitle>);

      fireEvent.click(screen.getByRole("button", { name: label }));
      await act(async () => {});

      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
      expect(document.body).toHaveFocus();
    }
  );
});
