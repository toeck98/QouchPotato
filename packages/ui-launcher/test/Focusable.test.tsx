import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FocusContext, setFocus, useFocusable } from "@noriginmedia/norigin-spatial-navigation";
import { useEffect, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Focusable } from "../src/Focusable";
import { mockLayout } from "./support/layout";

let restoreLayout: (() => void) | null = null;
afterEach(() => {
  restoreLayout?.();
  restoreLayout = null;
});

function Grid({ children }: { children: ReactNode }) {
  const { ref, focusKey } = useFocusable({ focusKey: "GRID", trackChildren: true });
  return (
    <FocusContext.Provider value={focusKey}>
      <div ref={ref}>{children}</div>
    </FocusContext.Provider>
  );
}

function InitialFocus({ target }: { target: string }) {
  useEffect(() => {
    void setFocus(target); // async in norigin v4 – must not be returned as effect cleanup
  }, [target]);
  return null;
}

const press = (key: string, keyCode: number) => fireEvent.keyDown(window, { key, code: key, keyCode });

describe("Launcher Focusable", () => {
  it("renders an accessible button that triggers onPress on click", () => {
    const onPress = vi.fn();
    render(
      <Focusable focusKey="F_CLICK" label="YouTube TV" onPress={onPress} className="tile">
        <span>YT</span>
      </Focusable>,
    );
    const button = screen.getByRole("button", { name: "YouTube TV" });
    expect(button).toHaveClass("focusable", "tile");
    expect(button).not.toHaveClass("is-focused");
    fireEvent.click(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("draws the focus ring when focused and triggers onPress with the remote's OK (Enter) key", async () => {
    const onPress = vi.fn();
    render(
      <Grid>
        <Focusable focusKey="F_OK" label="OK target" onPress={onPress}>
          x
        </Focusable>
        <InitialFocus target="F_OK" />
      </Grid>,
    );
    const button = screen.getByRole("button", { name: "OK target" });
    await waitFor(() => expect(button).toHaveClass("is-focused"));
    press("Enter", 13);
    await waitFor(() => expect(onPress).toHaveBeenCalledTimes(1));
  });

  it("Enter does nothing for an element without onPress", async () => {
    render(
      <Grid>
        <Focusable focusKey="F_NOOP" label="noop">
          x
        </Focusable>
        <InitialFocus target="F_NOOP" />
      </Grid>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "noop" })).toHaveClass("is-focused"));
    expect(() => press("Enter", 13)).not.toThrow();
  });

  it("moves focus spatially with the D-pad arrow keys (2×2 grid)", async () => {
    restoreLayout = mockLayout({
      A: { x: 0, y: 0, w: 100, h: 100 },
      B: { x: 120, y: 0, w: 100, h: 100 },
      C: { x: 0, y: 120, w: 100, h: 100 },
      D: { x: 120, y: 120, w: 100, h: 100 },
    });
    const pressed = vi.fn();
    render(
      <Grid>
        {["A", "B", "C", "D"].map((k) => (
          <Focusable key={k} focusKey={`F_${k}`} label={k} onPress={() => pressed(k)}>
            {k}
          </Focusable>
        ))}
        <InitialFocus target="F_A" />
      </Grid>,
    );
    const focused = () => document.querySelector(".is-focused")?.getAttribute("aria-label");
    await waitFor(() => expect(focused()).toBe("A"));

    press("ArrowRight", 39);
    await waitFor(() => expect(focused()).toBe("B"));
    press("ArrowDown", 40);
    await waitFor(() => expect(focused()).toBe("D"));
    press("ArrowLeft", 37);
    await waitFor(() => expect(focused()).toBe("C"));
    press("ArrowUp", 38);
    await waitFor(() => expect(focused()).toBe("A"));

    press("ArrowLeft", 37); // edge of the grid: focus stays
    await new Promise((r) => setTimeout(r, 20));
    expect(focused()).toBe("A");

    press("Enter", 13);
    await waitFor(() => expect(pressed).toHaveBeenCalledWith("A"));
    expect(pressed).toHaveBeenCalledTimes(1);
  });
});
