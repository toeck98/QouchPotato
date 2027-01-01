import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppsRow } from "../src/AppsRow";

const PUBLIC = path.join(import.meta.dirname, "..", "public");
const svgs = ["logo.svg", ...readdirSync(path.join(PUBLIC, "apps")).map((file) => `apps/${file}`)];

describe("logos", () => {
  // In an <img> an SVG is strict XML: a single mistake and nothing is shown.
  it.each(svgs)("%s is an image a browser can show", (file) => {
    const doc = new DOMParser().parseFromString(readFileSync(path.join(PUBLIC, file), "utf8"), "image/svg+xml");
    expect(doc.querySelector("parsererror")?.textContent).toBeUndefined();
    expect(doc.documentElement.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(doc.documentElement.localName).toBe("svg");
  });

  it("exist for every app tile", () => {
    const { container } = render(<AppsRow activeApp="launcher" compact onLaunch={() => {}} onRowFocus={() => {}} />);
    const files = [...container.querySelectorAll("img")].map((img) => img.getAttribute("src") ?? "");
    expect(files).toContain("/apps/jellyfin.svg");
    for (const file of files) expect(existsSync(path.join(PUBLIC, file)), file).toBe(true);
  });
});
