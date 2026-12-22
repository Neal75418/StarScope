/**
 * 對話框必須跳出被 transform 的祖先。
 *
 * 祖先帶著非 none 的 transform 時，子孫的 position:fixed 會改成相對於它定位：「全螢幕」遮罩變成
 * 整份文件那麼高（transform 一直留著時實測 4346px，視窗 720px），對話框被置中在文件正中央，
 * 瀏覽器聚焦時就把頁面捲過去。頁面容器 .animated-page 在進場動畫期間（App.css 的 page-enter）帶著 transform。
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ConfirmDialog } from "../ConfirmDialog";

vi.mock("../../i18n", () => ({
  useI18n: () => ({ t: { common: { confirm: "確定", cancel: "取消" } } }),
}));

describe("ConfirmDialog 的掛載位置", () => {
  it("renders outside a transformed ancestor", () => {
    const { container } = render(
      <div className="animated-page" style={{ transform: "translateY(0)" }}>
        <ConfirmDialog isOpen title="t" message="m" onConfirm={vi.fn()} onCancel={vi.fn()} />
      </div>
    );

    const dialog = screen.getByRole("alertdialog");
    expect(container.contains(dialog)).toBe(false);
    expect(document.body.contains(dialog)).toBe(true);
  });
});
