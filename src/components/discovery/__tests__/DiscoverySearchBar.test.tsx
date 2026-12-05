import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { DiscoverySearchBar } from "../DiscoverySearchBar";

describe("DiscoverySearchBar", () => {
  const mockOnSearch = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders search input and button", () => {
    render(<DiscoverySearchBar onSearch={mockOnSearch} />);
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(screen.getByRole("button")).toBeInTheDocument();
  });

  it("shows initialQuery in the input", () => {
    render(<DiscoverySearchBar onSearch={mockOnSearch} initialQuery="react" />);
    expect(screen.getByRole("textbox")).toHaveValue("react");
  });

  it("calls onSearch with trimmed query on submit", async () => {
    const user = userEvent.setup();
    render(<DiscoverySearchBar onSearch={mockOnSearch} />);

    await user.type(screen.getByRole("textbox"), "  react  ");
    await user.click(screen.getByRole("button"));

    expect(mockOnSearch).toHaveBeenCalledWith("react");
  });

  it("does not call onSearch when query is empty", async () => {
    const user = userEvent.setup();
    render(<DiscoverySearchBar onSearch={mockOnSearch} />);

    // Button should be disabled when input is empty
    expect(screen.getByRole("button")).toBeDisabled();

    // Type whitespace only
    await user.type(screen.getByRole("textbox"), "   ");
    expect(screen.getByRole("button")).toBeDisabled();
  });

  it("makes the field read-only and marks both unavailable when loading, without disabling them", () => {
    const { rerender } = render(
      <DiscoverySearchBar onSearch={mockOnSearch} loading={true} initialQuery="react" />
    );
    // 按 Enter 或搜尋鈕之後焦點在它們上面：原生 disabled 會把焦點丟到 body
    const textbox = screen.getByRole("textbox");
    expect(textbox).toHaveProperty("readOnly", true);
    expect(textbox).toHaveAttribute("aria-disabled", "true");
    expect(textbox).not.toBeDisabled();
    expect(screen.getByRole("button")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button")).not.toBeDisabled();

    rerender(<DiscoverySearchBar onSearch={mockOnSearch} loading={false} initialQuery="react" />);
    expect(textbox).toHaveProperty("readOnly", false);
    expect(textbox).toHaveAttribute("aria-disabled", "false");
    expect(screen.getByRole("button")).toHaveAttribute("aria-disabled", "false");
  });

  it("does not search again while loading", async () => {
    const user = userEvent.setup();
    render(<DiscoverySearchBar onSearch={mockOnSearch} loading={true} initialQuery="react" />);

    await user.type(screen.getByRole("textbox"), "{Enter}");
    await user.click(screen.getByRole("button"));

    expect(mockOnSearch).not.toHaveBeenCalled();
  });

  it("syncs internal state when initialQuery prop changes", async () => {
    const { rerender } = render(
      <DiscoverySearchBar onSearch={mockOnSearch} initialQuery="react" />
    );
    expect(screen.getByRole("textbox")).toHaveValue("react");

    // Parent resets keyword (e.g. via "Clear All")
    rerender(<DiscoverySearchBar onSearch={mockOnSearch} initialQuery="" />);
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it("allows typing after initialQuery sync", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<DiscoverySearchBar onSearch={mockOnSearch} initialQuery="old" />);

    // Parent resets
    rerender(<DiscoverySearchBar onSearch={mockOnSearch} initialQuery="" />);
    expect(screen.getByRole("textbox")).toHaveValue("");

    // User types new query
    await user.type(screen.getByRole("textbox"), "vue");
    await user.click(screen.getByRole("button"));
    expect(mockOnSearch).toHaveBeenCalledWith("vue");
  });

  it("submits on Enter key", async () => {
    const user = userEvent.setup();
    render(<DiscoverySearchBar onSearch={mockOnSearch} />);

    await user.type(screen.getByRole("textbox"), "rust{Enter}");
    expect(mockOnSearch).toHaveBeenCalledWith("rust");
  });
});
