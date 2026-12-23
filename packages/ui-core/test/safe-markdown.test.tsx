import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { parseMarkdown, SafeMarkdown, safeGithubUrl } from "../src/index.js";

function renderMd(source: string) {
  return render(<SafeMarkdown source={source} />);
}

describe("SafeMarkdown: formatting", () => {
  it("renders headings, paragraphs, lists, bold, italic and inline code", () => {
    const { container } = renderMd(
      [
        "# Neu in 0.3.0",
        "## Features",
        "### Details",
        "",
        "Ein **fetter** und *kursiver* Text mit `code()`.",
        "",
        "- Eins",
        "- Zwei",
        "",
        "1. Erst",
        "2. Dann",
      ].join("\n"),
    );
    expect(screen.getByRole("heading", { name: "Neu in 0.3.0", level: 4 })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Features", level: 5 })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Details", level: 6 })).toBeTruthy();
    expect(container.querySelector("strong")?.textContent).toBe("fetter");
    expect(container.querySelector("em")?.textContent).toBe("kursiver");
    expect(container.querySelector("code")?.textContent).toBe("code()");
    expect(container.querySelectorAll("ul > li")).toHaveLength(2);
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
    expect(container.querySelectorAll("p")).toHaveLength(1);
  });

  it("joins soft-wrapped lines and keeps unmatched markers literal", () => {
    expect(parseMarkdown("a\nb *c")).toEqual([{ type: "paragraph", children: [{ type: "text", text: "a b *c" }] }]);
  });

  it("renders https://github.com links with safe attributes", () => {
    renderMd("Siehe [Release](https://github.com/toeck98/QouchPotato/releases/tag/v0.3.0).");
    const a = screen.getByRole("link", { name: "Release" });
    expect(a.getAttribute("href")).toBe("https://github.com/toeck98/QouchPotato/releases/tag/v0.3.0");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("accepts the github.com host case-insensitively", () => {
    expect(safeGithubUrl("HTTPS://GitHub.COM/x/y")).toBe("https://github.com/x/y");
  });
});

describe("SafeMarkdown: injection", () => {
  it("renders raw HTML as inert text", () => {
    const { container } = renderMd('<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<b>hi</b>');
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it("never renders images, not even from a github.com URL", () => {
    const { container } = renderMd("![img](https://github.com/a.png)\n\n![x](https://evil.example/a.png)");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain("![img](https://github.com/a.png)");
  });

  it.each([
    ["javascript:", "javascript:alert(1)"],
    ["JaVaScRiPt:", "JaVaScRiPt:alert(1)"],
    ["data:", "data:text/html,<b>x</b>"],
    ["vbscript:", "vbscript:msgbox(1)"],
    ["http github", "http://github.com/a/b"],
    ["foreign host", "https://evil.com/a"],
    ["lookalike suffix", "https://github.com.evil.com/a"],
    ["userinfo trick", "https://github.com@evil.com/a"],
    ["protocol-relative", "//github.com/a"],
    ["relative", "/a/b"],
  ])("renders a %s link as plain label text", (_name, url) => {
    const { container } = renderMd(`[Klick mich](${url})`);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("Klick mich");
  });

  it("does not interpret markdown inside code spans and has no raw-HTML sink", () => {
    const { container } = renderMd("`<b>**x**</b>`");
    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("<b>**x**</b>");
  });

  it("copes with pathological input without hanging", () => {
    const evil = `${"*".repeat(5000)}${"[".repeat(5000)}${"`".repeat(5001)}`;
    const { container } = renderMd(evil);
    expect(container.textContent?.length).toBeGreaterThan(0);
  });
});
