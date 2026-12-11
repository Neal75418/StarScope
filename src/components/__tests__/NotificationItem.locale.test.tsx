/**
 * 通知列念出來的觸發時間跟著介面語言，不跟執行環境的語系。兩種介面語言各試一次：執行環境的語系不管是哪一種，
 * 沒帶介面語言的話至少有一種會念錯。
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { NotificationItem } from "../notification-center/NotificationItem";
import { formatDateTimeToMinute } from "../../utils/format";

const ui = vi.hoisted(() => ({ language: "en" as "en" | "zh-TW" }));

vi.mock("../../i18n", async () => {
  const { translations } =
    await vi.importActual<typeof import("../../i18n/translations")>("../../i18n/translations");
  return {
    useI18n: () => ({ t: translations[ui.language], language: ui.language }),
    interpolate: (s: string) => s,
  };
});

const timestamp = "2026-11-25T09:05:00+00:00";

describe("NotificationItem trigger time", () => {
  it("is written differently in the two interface languages", () => {
    // 兩種寫法一樣的話，下面兩條分不出有沒有帶介面語言
    expect(formatDateTimeToMinute(timestamp, "en")).not.toBe(
      formatDateTimeToMinute(timestamp, "zh-TW")
    );
  });

  it.each(["en", "zh-TW"] as const)("reads the time in the interface language (%s)", (language) => {
    ui.language = language;
    render(
      <NotificationItem
        notification={{
          id: "alert-1",
          type: "alert",
          title: "Star spike",
          message: "facebook/react",
          timestamp,
          read: false,
        }}
        onMarkAsRead={vi.fn()}
        onClear={vi.fn()}
        onNavigate={vi.fn()}
      />
    );

    expect(screen.getByRole("group")).toHaveAccessibleName(
      expect.stringContaining(formatDateTimeToMinute(timestamp, language))
    );
  });
});
