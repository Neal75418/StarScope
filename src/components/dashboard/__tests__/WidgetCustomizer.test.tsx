/**
 * WidgetCustomizer 元件測試。
 */

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { WidgetCustomizer, WidgetVisibility, loadWidgetVisibility } from "../WidgetCustomizer";

vi.mock("../../../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const defaultVisibility: WidgetVisibility = {
  statsGrid: true,
  signalSpotlight: true,
  weeklySummary: true,
  portfolioHistory: true,
  velocityChart: true,
  languageDistribution: true,
  categorySummary: true,
  recentActivity: true,
};

describe("WidgetCustomizer", () => {
  it("opens dropdown on button click", () => {
    render(<WidgetCustomizer visibility={defaultVisibility} onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("group")).toBeInTheDocument();
  });

  it("renders checkboxes for each widget", () => {
    render(<WidgetCustomizer visibility={defaultVisibility} onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button"));
    // 對 defaultVisibility 的鍵數，不寫死數字：這條要守的是「每個 widget 都有開關」，
    // 而不是「目前剛好有 N 個 widget」。寫死的話每次增刪 widget 都得改測試，
    // 卻擋不住「某個 widget 沒有開關」這件真正該擋的事。
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(Object.keys(defaultVisibility).length);
    expect(checkboxes[0]).toBeChecked();
  });

  it("calls onChange when checkbox toggled", () => {
    const onChange = vi.fn();
    render(<WidgetCustomizer visibility={defaultVisibility} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button"));
    const firstCheckbox = screen.getAllByRole("checkbox")[0];
    fireEvent.click(firstCheckbox);

    expect(onChange).toHaveBeenCalledTimes(1);
    // 不綁特定 widget：斷言剛好排第一的那個（例如 portfolioHealth）的話，清單增刪或重排就會弄壞這條；
    // 斷言「剛好一個鍵翻轉、其餘不動」就不會。
    const newVisibility = onChange.mock.calls[0][0] as WidgetVisibility;
    const changed = (Object.keys(defaultVisibility) as (keyof WidgetVisibility)[]).filter(
      (k) => newVisibility[k] !== defaultVisibility[k]
    );
    expect(changed).toHaveLength(1);
    expect(newVisibility[changed[0]]).toBe(!defaultVisibility[changed[0]]);
  });

  it("uses role='group' not role='menu'", () => {
    render(<WidgetCustomizer visibility={defaultVisibility} onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("group")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("sets aria-expanded on trigger button", () => {
    render(<WidgetCustomizer visibility={defaultVisibility} onChange={vi.fn()} />);
    const btn = screen.getByRole("button");

    expect(btn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(btn);
    expect(btn).toHaveAttribute("aria-expanded", "true");
  });

  it("closes on ESC key", async () => {
    render(<WidgetCustomizer visibility={defaultVisibility} onChange={vi.fn()} />);
    const btn = screen.getByRole("button");

    fireEvent.click(btn);
    expect(screen.getByRole("group")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  it("returns focus to its button when closed with Escape from a checkbox", () => {
    // 勾選框跟著選單拿掉：不交回的話焦點掉到 body
    render(<WidgetCustomizer visibility={defaultVisibility} onChange={vi.fn()} />);
    const btn = screen.getByRole("button");
    fireEvent.click(btn);
    screen.getAllByRole("checkbox")[0].focus();

    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });

    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(btn).toHaveFocus();
  });

  it("does not pull focus back to its button when closed by a click outside", () => {
    // 按到外面時瀏覽器接著會照按到的地方決定焦點：拉回按鈕的話會蓋掉
    render(
      <div>
        <button type="button">Outside</button>
        <WidgetCustomizer visibility={defaultVisibility} onChange={vi.fn()} />
      </div>
    );
    const btn = screen.getByRole("button", { name: "Customize Dashboard" });
    fireEvent.click(btn);
    screen.getAllByRole("checkbox")[0].focus();

    fireEvent.mouseDown(screen.getByRole("button", { name: "Outside" }));

    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(btn).not.toHaveFocus();
  });

  it("換過 storage key，舊偏好不影響新版面", () => {
    // 寫在沒有版本號的舊 key 底下的偏好不能被讀進來：它的 widget 組成跟目前的版面對不上。
    // 這條只認這一把舊 key：版面再大改、STORAGE_KEY 忘了換下一版，這裡看不出來。
    // 先清空：前面「calls onChange when checkbox toggled」那條測試會透過真的
    // saveWidgetVisibility 把切換後的值寫進目前的 key，不清掉會撞見上一條測試的殘留。
    localStorage.clear();
    localStorage.setItem("starscope-dashboard-widgets", JSON.stringify({ recentActivity: true }));
    expect(loadWidgetVisibility().recentActivity).toBe(false);
  });

  it("只收認得的小工具、而且存的是開或關的", () => {
    localStorage.clear();
    const defaults = loadWidgetVisibility();
    localStorage.setItem(
      "starscope-dashboard-widgets-v2",
      JSON.stringify({ statsGrid: "no", weeklySummary: null, velocityChart: true, gone: true })
    );
    expect(loadWidgetVisibility()).toEqual({ ...defaults, velocityChart: true });
  });

  it.each([
    ["字串", JSON.stringify("statsGrid")],
    ["陣列", JSON.stringify([true])],
    ["null", "null"],
  ])("存的整個不是物件（%s）時用預設值", (_kind, saved) => {
    localStorage.clear();
    const defaults = loadWidgetVisibility();
    localStorage.setItem("starscope-dashboard-widgets-v2", saved);
    expect(loadWidgetVisibility()).toEqual(defaults);
  });

  it("statsGrid 預設關閉——四張卡的數字有了新去處，但排不排這一排仍是使用者的判斷", () => {
    localStorage.clear();
    expect(loadWidgetVisibility().statsGrid).toBe(false);
  });
});
