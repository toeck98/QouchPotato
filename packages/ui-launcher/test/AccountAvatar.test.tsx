import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AccountChips } from "../src/AccountChips";
import { ProfilePickerOverlay } from "../src/ProfilePickerOverlay";
import type { DaemonApi } from "../src/useDaemon";

const account = (id: string, name: string, avatar_url?: string) => ({
  id,
  user_id: `u-${id}`,
  name,
  color: "#3366ff",
  trailers_enabled: true,
  has_pin: false,
  ...(avatar_url ? { avatar_url } : {}),
});
const accounts = (url: string) => [account("alice", "Alice", url), account("bob", "Bob")];

describe.each([
  ["AccountChips", (url: string) => <AccountChips accounts={accounts(url)} active={null} onSelect={vi.fn()} />],
  [
    "ProfilePickerOverlay",
    (url: string) => (
      <ProfilePickerOverlay
        accounts={accounts(url)}
        activeId={null}
        client={{} as DaemonApi["client"]}
        onClose={vi.fn()}
      />
    ),
  ],
])("profile pictures in %s", (_name, view) => {
  const tile = (name: string) => screen.getByRole("button", { name });

  it("shows the picture, else the initial on the account colour", () => {
    render(view("/img/v1/a"));
    expect(tile("Alice").querySelector("img")).toHaveAttribute("src", "/img/v1/a");
    expect(tile("Bob").querySelector("img")).toBeNull();
    expect(tile("Bob").querySelector("[aria-hidden]")).toHaveTextContent("B");
    expect(tile("Bob").querySelector("[aria-hidden]")).toHaveStyle({ backgroundColor: "#3366ff" });
  });

  it("falls back to the initial if loading fails and tries a renewed URL again", () => {
    const { rerender } = render(view("/img/v1/a"));
    fireEvent.error(tile("Alice").querySelector("img") as HTMLImageElement);
    expect(tile("Alice").querySelector("img")).toBeNull();
    expect(tile("Alice").querySelector("[aria-hidden]")).toHaveTextContent("A");

    rerender(view("/img/v1/b"));
    expect(tile("Alice").querySelector("img")).toHaveAttribute("src", "/img/v1/b");
  });
});
