/**
 * useClickOutside 的單元測試：在外面按下滑鼠、或焦點移到外面時呼叫 handler
 */

import { useRef } from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { useClickOutside } from "../useClickOutside";

function Harness({
  onOutside,
  enabled = true,
}: {
  onOutside: (event: Event) => void;
  enabled?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useClickOutside(ref, onOutside, enabled);
  return (
    <>
      <div ref={ref}>
        <button>Inside</button>
      </div>
      <button>Outside</button>
    </>
  );
}

describe("useClickOutside", () => {
  it("calls the handler when the mouse is pressed outside", () => {
    const onOutside = vi.fn();
    render(<Harness onOutside={onOutside} />);

    fireEvent.mouseDown(screen.getByText("Outside"));

    expect(onOutside).toHaveBeenCalledTimes(1);
  });

  it("ignores a press inside", () => {
    const onOutside = vi.fn();
    render(<Harness onOutside={onOutside} />);

    fireEvent.mouseDown(screen.getByText("Inside"));

    expect(onOutside).not.toHaveBeenCalled();
  });

  it("calls the handler when focus moves outside, so tabbing away closes it too", () => {
    const onOutside = vi.fn();
    render(<Harness onOutside={onOutside} />);
    screen.getByText("Inside").focus();

    screen.getByText("Outside").focus();

    expect(onOutside).toHaveBeenCalledTimes(1);
    expect(onOutside.mock.calls[0][0].type).toBe("focusin");
  });

  it("ignores focus moving within", () => {
    const onOutside = vi.fn();
    render(<Harness onOutside={onOutside} />);

    screen.getByText("Inside").focus();

    expect(onOutside).not.toHaveBeenCalled();
  });

  it("stops listening once disabled", () => {
    const onOutside = vi.fn();
    const { rerender } = render(<Harness onOutside={onOutside} />);
    rerender(<Harness onOutside={onOutside} enabled={false} />);

    fireEvent.mouseDown(screen.getByText("Outside"));
    screen.getByText("Outside").focus();

    expect(onOutside).not.toHaveBeenCalled();
  });

  it("does nothing while disabled", () => {
    const onOutside = vi.fn();
    render(<Harness onOutside={onOutside} enabled={false} />);

    fireEvent.mouseDown(screen.getByText("Outside"));
    screen.getByText("Outside").focus();

    expect(onOutside).not.toHaveBeenCalled();
  });
});
