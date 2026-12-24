/**
 * 追蹤清單工具列：按「多選」「取消」之後按鈕換掉，鍵盤焦點移到哪裡。
 */
import { useState } from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Toolbar } from "../Toolbar";
import { interpolate } from "../../../i18n";
import { translations } from "../../../i18n/translations";

const t = translations.en;

function SelectableToolbar() {
  const [isSelectionMode, setSelectionMode] = useState(false);
  return (
    <Toolbar
      onExportSaved={vi.fn()}
      onExportFailed={vi.fn()}
      onAddRepo={vi.fn()}
      onRefreshAll={vi.fn()}
      onRecalculateAll={vi.fn()}
      isRefreshing={false}
      isRecalculating={false}
      selectedCategoryId={null}
      displayedCount={3}
      totalCount={3}
      searchQuery=""
      onSearchChange={vi.fn()}
      sortKey="added_at"
      sortDirection="desc"
      onSortChange={vi.fn()}
      viewMode="list"
      onViewModeChange={vi.fn()}
      isSelectionMode={isSelectionMode}
      onEnterSelectionMode={() => setSelectionMode(true)}
      onExitSelectionMode={() => setSelectionMode(false)}
      onSelectAll={vi.fn()}
      selectedCount={0}
    />
  );
}

describe("Toolbar focus when selection mode starts and ends", () => {
  it("moves to the selected count after Select is pressed", async () => {
    // 焦點不移到「全選」：再按一下 Enter 就全選了
    const user = userEvent.setup();
    render(<SelectableToolbar />);
    screen.getByTestId("enter-selection-btn").focus();

    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(screen.getByText(interpolate(t.watchlist.batch.selected, { count: 0 }))).toHaveFocus()
    );
  });

  it("moves to Select after Cancel is pressed", async () => {
    const user = userEvent.setup();
    render(<SelectableToolbar />);
    screen.getByTestId("enter-selection-btn").focus();
    await user.keyboard("{Enter}");
    const cancel = await screen.findByTestId("cancel-selection-btn");
    cancel.focus();

    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(screen.getByRole("button", { name: t.watchlist.batch.select })).toHaveFocus()
    );
  });
});
