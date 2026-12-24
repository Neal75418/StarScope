/**
 * 送出中再按（連點、按住 Enter）不重送：重送的話第二次會說已經在、已經不在，跟第一次的「已加入」「已移除」一起跳出來。
 * 送出中的按鈕用 aria-disabled 而不是 disabled：停用正拿著焦點的按鈕，焦點會掉到 body。
 * 輸入框的 Enter 什麼時候算送出也在這裡：按住的重複與輸入法選字的那一下不算。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { InterestsSection } from "../InterestsSection";
import { createTestQueryClient } from "../../../lib/react-query";
import {
  addExclusion,
  createInterest,
  deleteInterest,
  getExclusions,
  getInterests,
  getTrendingTopics,
  removeExclusion,
} from "../../../api/client";
import { ApiError } from "../../../api/types";
import { translations } from "../../../i18n/translations";

vi.mock("../../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/client")>()),
  getInterests: vi.fn(),
  getExclusions: vi.fn(),
  createInterest: vi.fn(),
  deleteInterest: vi.fn(),
  addExclusion: vi.fn(),
  removeExclusion: vi.fn(),
  getTrendingTopics: vi.fn(),
  getTrendingProgress: vi.fn(),
  refreshTrendingTopics: vi.fn(),
}));

const copy = translations.en.settings.interests;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 按一下 Enter（按下再放開）：只送 keydown 的話，同一條測試裡的第二下會被當成按住不放的重複 */
function pressEnter(input: HTMLElement) {
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyUp(input, { key: "Enter" });
}

function renderSection() {
  const onToast = vi.fn();
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <InterestsSection onToast={onToast} />
    </QueryClientProvider>
  );
  return onToast;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getInterests).mockResolvedValue({
    interests: [{ id: 1, term: "tauri", kind: "topic", weight: 3 }],
  });
  vi.mocked(getExclusions).mockResolvedValue({ exclusions: [{ id: 7, term: "awesome" }] });
  vi.mocked(getTrendingTopics).mockResolvedValue({
    topics: [{ topic: "mcp", sample_count: 5, global_count: 400, heat: 12, already_added: false }],
    computed_at: "2026-11-01T00:00:00Z",
  });
});

type Write = "create" | "delete" | "addExclusion" | "removeExclusion";

const writes: Record<Write, () => ReturnType<typeof vi.fn>> = {
  create: () => vi.mocked(createInterest) as unknown as ReturnType<typeof vi.fn>,
  delete: () => vi.mocked(deleteInterest) as unknown as ReturnType<typeof vi.fn>,
  addExclusion: () => vi.mocked(addExclusion) as unknown as ReturnType<typeof vi.fn>,
  removeExclusion: () => vi.mocked(removeExclusion) as unknown as ReturnType<typeof vi.fn>,
};

const cases: {
  name: string;
  write: Write;
  /** 等清單讀到、需要的話把要送的詞填好；回傳送出中要標成不能按的那顆按鈕（用 Enter 送的案例不按它，只看它的狀態） */
  prepare: () => Promise<HTMLElement>;
  /** 送出一次（按按鈕，或在輸入框按 Enter） */
  press: (button: HTMLElement) => void;
  done: string;
}[] = [
  {
    name: "Add for an interest",
    write: "create",
    prepare: async () => {
      await screen.findByText("tauri");
      fireEvent.change(screen.getByTestId("interest-term-input"), { target: { value: "rust" } });
      return screen.getByTestId("interest-add-btn");
    },
    press: (button) => fireEvent.click(button),
    done: copy.toast.added,
  },
  {
    name: "Enter in the interest input",
    write: "create",
    prepare: async () => {
      await screen.findByText("tauri");
      fireEvent.change(screen.getByTestId("interest-term-input"), { target: { value: "rust" } });
      return screen.getByTestId("interest-add-btn");
    },
    press: () => pressEnter(screen.getByTestId("interest-term-input")),
    done: copy.toast.added,
  },
  {
    name: "+ for a trending topic",
    write: "create",
    prepare: async () => screen.findByTestId("trending-add-mcp"),
    press: (button) => fireEvent.click(button),
    done: copy.toast.added,
  },
  {
    name: "Remove for an interest",
    write: "delete",
    prepare: async () => screen.findByTestId("interest-remove-1"),
    press: (button) => fireEvent.click(button),
    done: copy.toast.removed,
  },
  {
    name: "Add for an excluded term",
    write: "addExclusion",
    prepare: async () => {
      await screen.findByText("awesome");
      fireEvent.change(screen.getByTestId("exclude-term-input"), { target: { value: "spam" } });
      return screen.getByTestId("exclude-add-btn");
    },
    press: (button) => fireEvent.click(button),
    done: copy.toast.added,
  },
  {
    name: "Enter in the excluded-term input",
    write: "addExclusion",
    prepare: async () => {
      await screen.findByText("awesome");
      fireEvent.change(screen.getByTestId("exclude-term-input"), { target: { value: "spam" } });
      return screen.getByTestId("exclude-add-btn");
    },
    press: () => pressEnter(screen.getByTestId("exclude-term-input")),
    done: copy.toast.added,
  },
  {
    name: "Remove for an excluded term",
    write: "removeExclusion",
    prepare: async () => screen.findByTestId("exclude-remove-7"),
    press: (button) => fireEvent.click(button),
    done: copy.toast.removed,
  },
];

describe.each(cases)("InterestsSection: $name while it is still being sent", (c) => {
  it("does not send it again, and says it was done once", async () => {
    const pending = deferred<never>();
    writes[c.write]().mockReturnValue(pending.promise);
    const onToast = renderSection();
    const button = await c.prepare();

    // 連點的兩下之間畫面會更新：各包一個 act，第一下送出的請求也在這時開始
    await act(async () => c.press(button));
    await act(async () => c.press(button));
    expect(writes[c.write]()).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(undefined as never);
      await pending.promise;
    });
    expect(onToast.mock.calls).toEqual([[c.done, "success"]]);
  });

  it("marks the button as unavailable without disabling it, and makes it available again when done", async () => {
    const pending = deferred<never>();
    writes[c.write]().mockReturnValue(pending.promise);
    renderSection();
    const button = await c.prepare();
    expect(button).toHaveAttribute("aria-disabled", "false");

    await act(async () => c.press(button));
    // disabled 的話，拿著焦點的按鈕會把焦點丟掉
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute("aria-disabled", "true");

    await act(async () => {
      pending.resolve(undefined as never);
      await pending.promise;
    });
    // 移除成功時那一列會在清單重讀後消失；這裡清單照舊（mock 回同一份），按鈕還在
    expect(button).toHaveAttribute("aria-disabled", "false");
  });

  it("can be sent again after it failed", async () => {
    writes[c.write]().mockRejectedValueOnce(new ApiError(500, "Internal server error"));
    renderSection();
    const button = await c.prepare();

    await act(async () => {
      c.press(button);
    });
    // 同一顆按鈕直接再按（新增的話，失敗時輸入也留著）
    await act(async () => {
      c.press(button);
    });
    expect(writes[c.write]()).toHaveBeenCalledTimes(2);
  });
});

const typedInputs: {
  name: string;
  write: Write;
  /** 清單讀到的標誌 */
  listed: string;
  input: string;
  button: string;
  sent: string;
}[] = [
  {
    name: "interest",
    write: "create",
    listed: "tauri",
    input: "interest-term-input",
    button: "interest-add-btn",
    sent: "rust",
  },
  {
    name: "excluded term",
    write: "addExclusion",
    listed: "awesome",
    input: "exclude-term-input",
    button: "exclude-add-btn",
    sent: "spam",
  },
];

const outcomes: { name: string; settle: (pending: ReturnType<typeof deferred<never>>) => void }[] =
  [
    { name: "added", settle: (pending) => pending.resolve(undefined as never) },
    {
      name: "already there",
      settle: (pending) => pending.reject(new ApiError(409, "already exists")),
    },
  ];

describe.each(typedInputs)(
  "InterestsSection: typing another $name while one is being sent",
  (c) => {
    it.each(outcomes)("keeps what was typed when the first one comes back $name", async (o) => {
      const pending = deferred<never>();
      writes[c.write]().mockReturnValue(pending.promise);
      renderSection();
      await screen.findByText(c.listed);
      const input = screen.getByTestId<HTMLInputElement>(c.input);
      fireEvent.change(input, { target: { value: c.sent } });
      await act(async () => fireEvent.click(screen.getByTestId(c.button)));

      // 送出中按鈕不能按，輸入框照樣能打：打的是還沒送出的
      fireEvent.change(input, { target: { value: "go" } });
      await act(async () => {
        o.settle(pending);
        await pending.promise.catch(() => undefined);
      });

      expect(input.value).toBe("go");
    });

    it("clears what was sent once it is added, spaces around it included", async () => {
      // 送出的是去掉前後空白的詞，輸入框裡的還帶著
      writes[c.write]().mockResolvedValue(undefined);
      renderSection();
      await screen.findByText(c.listed);
      const input = screen.getByTestId<HTMLInputElement>(c.input);
      fireEvent.change(input, { target: { value: `  ${c.sent}  ` } });
      await act(async () => fireEvent.click(screen.getByTestId(c.button)));

      expect(writes[c.write]()).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("");
    });
  }
);

// 按住 Enter 時 keydown 會一直重複。沒做成時輸入會留著（這裡是立刻 500），不擋的話，送完之後的重複又會再送一次、
// 再跳一次說明。送出中的重送由 useInFlight 擋，不是這裡要看的
describe.each(typedInputs)("InterestsSection: holding Enter in the $name input", (c) => {
  async function ready() {
    writes[c.write]().mockRejectedValue(new ApiError(500, "Internal server error"));
    renderSection();
    await screen.findByText(c.listed);
    const input = screen.getByTestId<HTMLInputElement>(c.input);
    fireEvent.change(input, { target: { value: c.sent } });
    input.focus();
    return input;
  }

  it("sends it once for one press", async () => {
    const user = userEvent.setup();
    await ready();

    await user.keyboard("{Enter}");

    expect(writes[c.write]()).toHaveBeenCalledTimes(1);
  });

  it("sends it once while Enter is held", async () => {
    const user = userEvent.setup();
    await ready();

    await user.keyboard("{Enter>5/}");

    expect(writes[c.write]()).toHaveBeenCalledTimes(1);
  });

  it("sends it once while Enter is held on a platform that does not mark the repeats", async () => {
    // 舊版 WebKitGTK 按住時每一下的 repeat 都是 false。每一下之間等上一次的失敗回來：
    // 同一個 tick 連送的話，後面兩下先被 useInFlight 擋掉，handler 看不看重複都是 1 次
    const input = await ready();

    for (let i = 0; i < 3; i++) {
      fireEvent.keyDown(input, { key: "Enter" });
      await act(async () => {});
    }
    fireEvent.keyUp(input, { key: "Enter" });

    expect(writes[c.write]()).toHaveBeenCalledTimes(1);
  });
});

describe.each(typedInputs)(
  "InterestsSection: choosing a word with an input method in the $name input",
  (c) => {
    it("does not send it with the Enter that chooses the word, and sends it with the next Enter", async () => {
      writes[c.write]().mockResolvedValue(undefined);
      renderSection();
      await screen.findByText(c.listed);
      const input = screen.getByTestId<HTMLInputElement>(c.input);
      fireEvent.change(input, { target: { value: c.sent } });

      // macOS 的 WebKit 結束組字那一下：排在 compositionend 之後，isComposing 已經是 false，只剩 keyCode 認得出來
      // （見 isImeKeydown）。放開的那一下可能被輸入法吞掉，這裡不送
      await act(async () =>
        fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: false })
      );
      expect(writes[c.write]()).not.toHaveBeenCalled();
      expect(input.value).toBe(c.sent);

      await act(async () => pressEnter(input));
      expect(writes[c.write]()).toHaveBeenCalledTimes(1);
    });

    it("does not send it with an Enter pressed while the word is still being composed", async () => {
      // Chromium 的順序：組字中的 keydown 帶 isComposing
      renderSection();
      await screen.findByText(c.listed);
      const input = screen.getByTestId<HTMLInputElement>(c.input);
      fireEvent.change(input, { target: { value: c.sent } });

      await act(async () => fireEvent.keyDown(input, { key: "Enter", isComposing: true }));

      expect(writes[c.write]()).not.toHaveBeenCalled();
    });
  }
);

describe.each(typedInputs)("InterestsSection: other keys in the $name input", (c) => {
  it("does not send it while the word is still being typed", async () => {
    renderSection();
    await screen.findByText(c.listed);
    const input = screen.getByTestId<HTMLInputElement>(c.input);
    fireEvent.change(input, { target: { value: c.sent } });

    await act(async () => fireEvent.keyDown(input, { key: "a" }));

    expect(writes[c.write]()).not.toHaveBeenCalled();
  });
});
