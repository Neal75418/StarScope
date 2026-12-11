/**
 * 匯入區塊的按鈕按下之後被拿掉（全部匯入成功時的「開始匯入」、「取消」、「繼續匯入」），鍵盤焦點落到哪裡。
 * 解析與匯入狀態用真的 useImport，打 API 的匯入流程與追蹤清單換成假的。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ImportSection } from "../ImportSection";
import type { ParsedRepo } from "../../../utils/importHelpers";

const { executeImportFlow, listedRepos } = vi.hoisted(() => ({
  executeImportFlow: vi.fn(),
  listedRepos: [] as { full_name: string }[],
}));

vi.mock("../../../utils/importExecutorHelpers", () => ({ executeImportFlow }));
vi.mock("../../../contexts/WatchlistContext", () => ({
  useWatchlistActions: () => ({ invalidateRepos: vi.fn() }),
  useWatchlistState: () => ({ repos: listedRepos }),
}));

type User = ReturnType<typeof userEvent.setup>;

/** 用鍵盤按一個按鈕：給它焦點再按 Enter */
async function press(user: User, button: HTMLElement) {
  button.focus();
  await user.keyboard("{Enter}");
}

const textBox = () => screen.getByRole("textbox", { name: "Paste Text" });

async function parseTwoRepos(user: User) {
  render(<ImportSection />);
  await user.type(textBox(), "facebook/react{Enter}vercel/next.js");
  await press(user, screen.getByRole("button", { name: "Parse" }));
  await screen.findByRole("button", { name: "Start Import" });
}

describe("ImportSection focus when an import button goes away", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeImportFlow.mockImplementation(
      async (
        repos: ParsedRepo[],
        _controller: AbortController,
        updateRepo: (fullName: string, updates: Partial<ParsedRepo>) => void
      ) => {
        for (const repo of repos) updateRepo(repo.fullName, { status: "success" });
        return { success: repos.length, skipped: 0, failed: 0, uncertain: 0 };
      }
    );
  });

  it("moves to the result once every repository is imported", async () => {
    const user = userEvent.setup();
    await parseTwoRepos(user);

    await press(user, screen.getByRole("button", { name: "Start Import" }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveFocus());
    expect(screen.getByRole("status")).toHaveTextContent("Import Complete");
    expect(executeImportFlow).toHaveBeenCalledTimes(1);
  });

  it("moves back to the text box once Import More is pressed", async () => {
    const user = userEvent.setup();
    await parseTwoRepos(user);
    await press(user, screen.getByRole("button", { name: "Start Import" }));

    await press(user, await screen.findByRole("button", { name: "Import More" }));

    await waitFor(() => expect(textBox()).toHaveFocus());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("moves back to the text box once the parsed list is cancelled", async () => {
    const user = userEvent.setup();
    await parseTwoRepos(user);

    await press(user, screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(textBox()).toHaveFocus());
    expect(screen.queryByRole("button", { name: "Start Import" })).not.toBeInTheDocument();
  });
});
