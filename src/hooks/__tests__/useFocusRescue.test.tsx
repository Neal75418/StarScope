/**
 * useFocusRescue 搭配 React：ref cleanup 的時機、StrictMode 多跑的一輪、ref 引用穩定、選項跟著 render 更新。
 * 救援在 microtask 裡做，斷言前要先讓它跑（waitFor 或 settle）；「不該移」的斷言尤其要先等，否則一定會過。
 */
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useFocusRescue } from "../useFocusRescue";
import { lost, type FocusRescueOptions } from "../../lib/focusRescue";

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

function Row({ name, onDelete }: { name: string; onDelete: (name: string) => void }) {
  const ref = useFocusRescue<HTMLLIElement>();
  return (
    <li ref={ref} data-focus-row="item">
      {name}
      <button data-focus-key="delete" onClick={() => onDelete(name)}>
        Delete {name}
      </button>
    </li>
  );
}

function List({ initial }: { initial: string[] }) {
  const [items, setItems] = useState(initial);
  return (
    <section data-focus-region>
      <h2 tabIndex={-1} data-focus-landing>
        Items
      </h2>
      <ul>
        {items.map((name) => (
          <Row
            key={name}
            name={name}
            onDelete={(n) => setItems((all) => all.filter((x) => x !== n))}
          />
        ))}
      </ul>
    </section>
  );
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("useFocusRescue", () => {
  it("moves focus to the same button in the next row after a row is deleted", async () => {
    const user = userEvent.setup();
    render(<List initial={["a", "b", "c"]} />);

    await user.click(screen.getByRole("button", { name: "Delete a" }));

    expect(screen.queryByRole("button", { name: "Delete a" })).not.toBeInTheDocument();
    await settle();
    expect(screen.getByRole("button", { name: "Delete b" })).toHaveFocus();
  });

  it("moves focus to the heading after the last row is deleted", async () => {
    const user = userEvent.setup();
    render(<List initial={["a"]} />);

    await user.click(screen.getByRole("button", { name: "Delete a" }));
    await settle();

    expect(screen.getByRole("heading", { name: "Items" })).toHaveFocus();
  });

  it("leaves focus alone on the extra ref cleanup of StrictMode", async () => {
    function AutoFocused() {
      const ref = useFocusRescue<HTMLDivElement>({ to: ["@elsewhere"] });
      return (
        <div>
          <div ref={ref}>
            <input aria-label="Name" autoFocus />
          </div>
          <span tabIndex={-1} data-focus-name="elsewhere">
            Elsewhere
          </span>
        </div>
      );
    }
    render(
      <StrictMode>
        <AutoFocused />
      </StrictMode>
    );
    await settle();

    expect(screen.getByRole("textbox", { name: "Name" })).toHaveFocus();
  });

  it("does not treat a re-render as a removal", async () => {
    // 焦點留在被藏起來的元素上，救援也當成焦點掉了（lost() 為 true）：ref 的引用若每次 render 都換，React 會先跑舊的 cleanup，
    // 救援就把焦點移到落點。引擎也可能自己把這個焦點移回 body（jsdom 在下一次畫面更新時做，測試結束前不一定輪得到），
    // 所以不看焦點在哪，只看落點有沒有拿到焦點
    function Hideable({ hidden }: { hidden: boolean }) {
      const ref = useFocusRescue<HTMLDivElement>({ to: ["@elsewhere"] });
      return (
        <div>
          <div style={hidden ? { display: "none" } : undefined}>
            <div ref={ref}>
              <button>Inside</button>
            </div>
          </div>
          <span tabIndex={-1} data-focus-name="elsewhere">
            Elsewhere
          </span>
        </div>
      );
    }
    const { rerender } = render(<Hideable hidden={false} />);
    screen.getByRole("button", { name: "Inside" }).focus();
    // 前提：焦點真的在掛 ref 的元素裡，藏起來之後 lost() 也成立；少一個，換引用的 bug 也不會觸發救援
    expect(screen.getByRole("button", { name: "Inside" })).toHaveFocus();

    rerender(<Hideable hidden />);
    expect(lost()).toBe(true);
    await settle();

    expect(screen.getByText("Elsewhere")).not.toHaveFocus();
  });

  it("uses the options of the latest render", async () => {
    function Removable({ show, options }: { show: boolean; options: FocusRescueOptions }) {
      const ref = useFocusRescue<HTMLDivElement>(options);
      return (
        <div>
          {show && (
            <div ref={ref}>
              <button>Inside</button>
            </div>
          )}
          <span tabIndex={-1} data-focus-name="first">
            First
          </span>
          <span tabIndex={-1} data-focus-name="second">
            Second
          </span>
        </div>
      );
    }
    const { rerender } = render(<Removable show options={{ to: ["@first"] }} />);
    screen.getByRole("button", { name: "Inside" }).focus();

    rerender(<Removable show options={{ to: ["@second"] }} />);
    rerender(<Removable show={false} options={{ to: ["@second"] }} />);
    await settle();

    expect(screen.getByText("Second")).toHaveFocus();
  });
});
