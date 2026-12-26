/**
 * 匯入的每一列與結果：等不到回應的那筆是「不確定」，不是失敗；說明是 app 自己的句子，整句顯示。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { ImportSection } from "../ImportSection";
import { translations } from "../../../i18n/translations";
import type { ImportResult, ParsedRepo } from "../../../utils/importHelpers";

const t = translations.en;
const importState = vi.hoisted(() => ({
  parsedRepos: [] as ParsedRepo[],
  result: null as ImportResult | null,
  isImporting: false,
}));

vi.mock("../../../hooks/useImport", () => ({
  useImport: () => ({
    parsedRepos: importState.parsedRepos,
    isImporting: importState.isImporting,
    result: importState.result,
    parseError: null,
    parseFile: vi.fn(),
    parseText: vi.fn(),
    startImport: vi.fn(),
    reset: vi.fn(),
  }),
}));

const repo = (fullName: string, status: ParsedRepo["status"], error?: string): ParsedRepo => {
  const [owner, name] = fullName.split("/");
  return { owner, name, fullName, status, error };
};

describe("ImportSection", () => {
  beforeEach(() => {
    importState.parsedRepos = [];
    importState.result = null;
    importState.isImporting = false;
  });

  it("puts one 'or' between uploading a file and pasting text", () => {
    const { container } = render(<ImportSection />);
    const { uploadFile, pasteText, or } = t.settings.import;
    const order = [...container.querySelectorAll(".import-label, .import-divider")];
    expect(order.map((el) => el.textContent)).toEqual([uploadFile, or, pasteText]);
  });

  it("marks Start Import unavailable without disabling it while importing", () => {
    importState.parsedRepos = [repo("owner/one", "pending")];
    importState.isImporting = true;
    const { rerender } = render(<ImportSection />);

    const button = screen.getByRole("button", { name: t.settings.import.importing });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();

    importState.isImporting = false;
    rerender(<ImportSection />);
    expect(screen.getByRole("button", { name: t.settings.import.startImport })).toHaveAttribute(
      "aria-disabled",
      "false"
    );
  });

  it("marks a timed-out repo as unclear, not failed, and shows the whole sentence", () => {
    importState.parsedRepos = [repo("owner/slow", "uncertain", t.discovery.addFailed.timedOut)];
    render(<ImportSection />);

    expect(screen.getByLabelText(t.settings.import.statusUncertain)).toBeInTheDocument();
    expect(screen.queryByLabelText(t.settings.import.statusError)).not.toBeInTheDocument();
    // 在地化的說明可能超過 100 字元（英文的 timedOut 就是）：不截斷
    const note = screen.getByText(t.discovery.addFailed.timedOut);
    expect(note).toHaveClass("import-item-warning");
    expect(note).not.toHaveClass("import-item-error");
  });

  it("names each row's status symbol as an image", () => {
    // 沒有 role 的 span 不允許有名稱：報讀軟體可能不理 aria-label、直接念 ✓ ✗ 這些字元
    importState.parsedRepos = [repo("owner/ok", "success"), repo("owner/bad", "error")];
    render(<ImportSection />);

    expect(screen.getByRole("img", { name: t.settings.import.statusSuccess })).toHaveTextContent(
      "✓"
    );
    expect(screen.getByRole("img", { name: t.settings.import.statusError })).toHaveTextContent("✗");
  });

  it("says in words that a large import is large, where the warning sign is shown", () => {
    // 畫面上只有一個警告符號，沒有別的字說明為什麼：符號本身要有名稱
    importState.parsedRepos = Array.from({ length: 101 }, (_, i) => repo(`owner/r${i}`, "pending"));
    render(<ImportSection />);

    expect(screen.getByRole("img", { name: t.settings.import.largeImport })).toHaveTextContent(
      "⚠️"
    );
  });

  it("shows no warning sign for an import of 100 or fewer", () => {
    importState.parsedRepos = Array.from({ length: 100 }, (_, i) => repo(`owner/r${i}`, "pending"));
    render(<ImportSection />);

    expect(
      screen.queryByRole("img", { name: t.settings.import.largeImport })
    ).not.toBeInTheDocument();
  });

  it("counts unclear repos on their own, only when there are any", () => {
    importState.result = { total: 3, success: 1, skipped: 0, failed: 1, uncertain: 1 };
    const { unmount } = render(<ImportSection />);

    const stats = screen.getByRole("status");
    expect(within(stats).getByText(t.settings.import.uncertain)).toBeInTheDocument();
    unmount();

    importState.result = { total: 2, success: 1, skipped: 0, failed: 1, uncertain: 0 };
    render(<ImportSection />);
    expect(
      within(screen.getByRole("status")).queryByText(t.settings.import.uncertain)
    ).not.toBeInTheDocument();
  });
});
