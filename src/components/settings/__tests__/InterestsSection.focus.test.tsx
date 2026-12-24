/**
 * 移除興趣或排除詞之後那一列消失，鍵盤焦點移到哪裡。清單由假的「伺服器」那一份供給：
 * 移除只改伺服器上的，重讀回來那一列才消失，跟正式環境一樣。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { InterestsSection } from "../InterestsSection";
import { createTestQueryClient } from "../../../lib/react-query";
import {
  deleteInterest,
  getExclusions,
  getInterests,
  getTrendingTopics,
  removeExclusion,
} from "../../../api/client";
import type { Interest, InterestKind } from "../../../api/types";
import { translations } from "../../../i18n/translations";

vi.mock("../../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/client")>()),
  getInterests: vi.fn(),
  getExclusions: vi.fn(),
  deleteInterest: vi.fn(),
  removeExclusion: vi.fn(),
  getTrendingTopics: vi.fn(),
}));

const copy = translations.en.settings.interests;

const server = {
  interests: [] as Interest[],
  exclusions: [] as { id: number; term: string }[],
};

const interest = (id: number, term: string, kind: InterestKind = "topic"): Interest => ({
  id,
  term,
  kind,
  weight: 3,
});

const kindLabels: Record<InterestKind, string> = {
  topic: copy.kindTopic,
  language: copy.kindLanguage,
  keyword: copy.kindKeyword,
};

/** 興趣列念出來的名稱：詞、類型、權重 */
const interestName = (term: string, kind: InterestKind) =>
  `${term} ${kindLabels[kind]} · ${copy.weight3}`;

function renderSection() {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <InterestsSection onToast={vi.fn()} />
    </QueryClientProvider>
  );
}

/** 用鍵盤移除：聚焦移除鈕、按 Enter，等那一列消失 */
async function removeWithKeyboard(testId: string) {
  const user = userEvent.setup();
  (await screen.findByTestId(testId)).focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(screen.queryByTestId(testId)).toBeNull());
}

beforeEach(() => {
  vi.resetAllMocks();
  server.interests = [interest(1, "tauri"), interest(2, "rust")];
  server.exclusions = [
    { id: 7, term: "awesome" },
    { id: 8, term: "list" },
  ];
  vi.mocked(getInterests).mockImplementation(async () => ({ interests: server.interests }));
  vi.mocked(getExclusions).mockImplementation(async () => ({ exclusions: server.exclusions }));
  vi.mocked(deleteInterest).mockImplementation(async (id) => {
    server.interests = server.interests.filter((i) => i.id !== id);
  });
  vi.mocked(removeExclusion).mockImplementation(async (id) => {
    server.exclusions = server.exclusions.filter((e) => e.id !== id);
  });
  vi.mocked(getTrendingTopics).mockResolvedValue({ topics: [], computed_at: null });
});

describe("InterestsSection focus after a row is removed", () => {
  it("moves to the next interest itself", async () => {
    // 焦點不移到下一列的移除鈕：再按一次 Enter 就移除那一個
    renderSection();

    await removeWithKeyboard("interest-remove-1");

    await waitFor(() =>
      expect(screen.getByRole("group", { name: interestName("rust", "topic") })).toHaveFocus()
    );
  });

  it("tells apart two interests with the same term and different kinds, before and after one is removed", async () => {
    // 同一個詞可以用不同類型各加一次：移除其中一個之後焦點移到另一個，念的名稱要聽得出不是剛剛移除的那一個
    server.interests = [interest(1, "rust", "language"), interest(2, "rust", "topic")];
    renderSection();

    expect(
      await screen.findByRole("group", { name: interestName("rust", "language") })
    ).toBeInTheDocument();
    expect(screen.getByRole("group", { name: interestName("rust", "topic") })).toBeInTheDocument();

    await removeWithKeyboard("interest-remove-1");

    await waitFor(() =>
      expect(screen.getByRole("group", { name: interestName("rust", "topic") })).toHaveFocus()
    );
  });

  it("moves to the section heading after the last interest is removed", async () => {
    server.interests = [interest(1, "tauri")];
    renderSection();

    await removeWithKeyboard("interest-remove-1");

    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 2, name: copy.title })).toHaveFocus()
    );
  });

  it("moves to the previous excluded term when the last one in the list is removed", async () => {
    renderSection();

    await removeWithKeyboard("exclude-remove-8");

    await waitFor(() => expect(screen.getByRole("group", { name: "awesome" })).toHaveFocus());
  });

  it("moves to the excluded terms heading, not the section heading, after the last excluded term is removed", async () => {
    server.exclusions = [{ id: 7, term: "awesome" }];
    renderSection();

    await removeWithKeyboard("exclude-remove-7");

    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 3, name: copy.exclusionsTitle })).toHaveFocus()
    );
  });
});
