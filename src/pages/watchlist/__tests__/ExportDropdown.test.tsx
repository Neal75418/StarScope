import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ExportDropdown } from "../ExportDropdown";
import { saveExport } from "../../../utils/saveFile";
import { ApiError } from "../../../api/types";
import { API_ERROR_MESSAGES } from "../../../constants/api";
import { translations } from "../../../i18n/translations";

const en = translations.en;

vi.mock("../../../utils/saveFile", () => ({ saveExport: vi.fn() }));

// Mock API client
// 只換網址，其他 export 保留真身
vi.mock("../../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/client")>()),
  getExportWatchlistJsonUrl: () => "http://localhost:9966/api/repos/export?format=json",
  getExportWatchlistCsvUrl: () => "http://localhost:9966/api/repos/export?format=csv",
}));

// Mock i18n
vi.mock("../../../i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../i18n")>();
  const { translations } = await import("../../../i18n/translations");
  return { ...actual, useI18n: () => ({ t: translations.en, language: "en" }) };
});

const onSaved = vi.fn();
const onFailed = vi.fn();
const renderDropdown = () => render(<ExportDropdown onSaved={onSaved} onFailed={onFailed} />);

describe("ExportDropdown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(saveExport).mockResolvedValue("saved");
  });

  it("renders export button", () => {
    renderDropdown();
    expect(screen.getByTestId("export-btn")).toBeInTheDocument();
    expect(screen.getByText("Export")).toBeInTheDocument();
  });

  it("opens dropdown on click", () => {
    renderDropdown();
    expect(screen.queryByTestId("export-menu")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("export-btn"));
    expect(screen.getByTestId("export-menu")).toBeInTheDocument();
  });

  it("匯出經由 saveExport 取得內容並存檔，不再是 <a href download>", async () => {
    // <a href download> 是頁面導覽：不帶 X-Session-Secret，正式版的 sidecar 一律 403
    renderDropdown();
    fireEvent.click(screen.getByTestId("export-btn"));

    expect(screen.getByText("Export JSON").closest("a")).toBeNull();
    fireEvent.click(screen.getByText("Export JSON"));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith("Exported"));
    expect(saveExport).toHaveBeenCalledWith(
      "http://localhost:9966/api/repos/export?format=json",
      "starscope_watchlist.json"
    );
  });

  it("CSV 用 CSV 的網址與預設檔名", async () => {
    renderDropdown();
    fireEvent.click(screen.getByTestId("export-btn"));
    fireEvent.click(screen.getByText("Export CSV"));

    await waitFor(() =>
      expect(saveExport).toHaveBeenCalledWith(
        "http://localhost:9966/api/repos/export?format=csv",
        "starscope_watchlist.csv"
      )
    );
  });

  it("使用者取消存檔時不回報成功也不回報失敗", async () => {
    vi.mocked(saveExport).mockResolvedValue("cancelled");
    renderDropdown();
    fireEvent.click(screen.getByTestId("export-btn"));
    fireEvent.click(screen.getByText("Export JSON"));

    await waitFor(() => expect(saveExport).toHaveBeenCalled());
    await Promise.resolve();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it.each([
    [
      "取檔失敗：說沒有匯出、請再試一次，不顯示後端的原字",
      () => new ApiError(500, "Internal server error"),
      () => `${en.watchlist.export.failed.notDone} ${en.failure.retry}`,
    ],
    [
      "取檔等不到回應：請再試一次（只是讀取，沒有不確定的問題）",
      () => new ApiError(0, API_ERROR_MESSAGES.TIMED_OUT),
      () => en.watchlist.export.failed.timedOut,
    ],
    [
      "存檔失敗（Tauri 的檔案系統錯誤，英文、帶路徑）：說沒有存起來，不顯示原字",
      () => "/Users/someone/x.json: Permission denied (os error 13)",
      () => en.watchlist.export.failed.saveFailed,
    ],
  ])("%s", async (_what, error, message) => {
    vi.mocked(saveExport).mockRejectedValue(error());
    renderDropdown();
    fireEvent.click(screen.getByTestId("export-btn"));
    fireEvent.click(screen.getByText("Export JSON"));

    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(message()));
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("closes dropdown when clicking a link", () => {
    renderDropdown();
    fireEvent.click(screen.getByTestId("export-btn"));

    fireEvent.click(screen.getByText("Export JSON"));
    expect(screen.queryByTestId("export-menu")).not.toBeInTheDocument();
  });

  it("toggles dropdown on repeated button clicks", () => {
    renderDropdown();
    const btn = screen.getByTestId("export-btn");

    fireEvent.click(btn);
    expect(screen.getByTestId("export-menu")).toBeInTheDocument();

    fireEvent.click(btn);
    expect(screen.queryByTestId("export-menu")).not.toBeInTheDocument();
  });

  it("sets aria-expanded correctly", () => {
    renderDropdown();
    const btn = screen.getByTestId("export-btn");

    expect(btn).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(btn);
    expect(btn).toHaveAttribute("aria-expanded", "true");
  });

  it("holding Enter on the button opens the menu once and exports nothing", async () => {
    // 選單一打開焦點就移到第一項，按住的 Enter 接著會一直重複：重複的那幾下不能按到第一項
    const user = userEvent.setup();
    renderDropdown();
    screen.getByTestId("export-btn").focus();

    await user.keyboard("{Enter>4/}");

    expect(saveExport).not.toHaveBeenCalled();
    expect(screen.getByTestId("export-menu")).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem")[0]).toHaveFocus();
  });
});
