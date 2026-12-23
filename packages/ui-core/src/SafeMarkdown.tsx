import { Fragment, type ReactNode } from "react";

/**
 * Minimal, injection-proof Markdown renderer for release notes.
 *
 * Supported: `#`/`##`/`###` headings, unordered / ordered lists, paragraphs, `code`, **bold**, *italic* and
 * `[text](url)` links. Everything else – raw HTML, images, nested constructs – is rendered as inert text:
 * the output consists exclusively of React elements and text nodes (no HTML string is ever interpreted), images
 * never produce an `<img>`, and links are only emitted for `https://github.com/…` (anything else shows its label).
 */

export type InlineNode =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; children: InlineNode[] }
  | { type: "italic"; children: InlineNode[] }
  | { type: "link"; label: string; href: string };

export type BlockNode =
  | { type: "heading"; level: 1 | 2 | 3; children: InlineNode[] }
  | { type: "paragraph"; children: InlineNode[] }
  | { type: "list"; ordered: boolean; items: InlineNode[][] };

/** Parsed `https://github.com/…` URL, or `null` for every other (or malformed) target. */
export function safeGithubUrl(raw: string): string | null {
  const value = raw.trim();
  // Must literally start with the scheme: rejects protocol-relative `//…`, `http:`, `javascript:`, `data:`, …
  const hasControlOrSpace = [...value].some((c) => c.charCodeAt(0) <= 0x20 || c.charCodeAt(0) === 0x7f);
  if (!/^https:\/\//i.test(value) || hasControlOrSpace) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return null;
  if (url.username !== "" || url.password !== "" || url.port !== "") return null;
  return url.href;
}

const MAX_INLINE_DEPTH = 4;
// Targets may contain one level of balanced parentheses (`javascript:alert(1)`, Wikipedia-style URLs).
const LINK_RE = /\[([^\]\n]*)\]\(((?:[^()\s]|\([^()\s]*\))*)\)/y;
const IMAGE_RE = /!\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/y;

function matchAt(re: RegExp, text: string, index: number): RegExpExecArray | null {
  re.lastIndex = index;
  return re.exec(text);
}

/** Inline parser: single left-to-right scan, unmatched markers stay literal text. */
export function parseInline(text: string, depth = 0): InlineNode[] {
  const out: InlineNode[] = [];
  let buffer = "";
  const flush = (): void => {
    if (buffer) out.push({ type: "text", text: buffer });
    buffer = "";
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ type: "code", text: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    } else if (ch === "!" && text[i + 1] === "[") {
      const image = matchAt(IMAGE_RE, text, i);
      if (image) {
        // Images are never rendered: keep the source as inert text.
        buffer += image[0];
        i += image[0].length;
        continue;
      }
    } else if (ch === "[") {
      const link = matchAt(LINK_RE, text, i);
      if (link) {
        flush();
        const label = link[1] ?? "";
        const href = safeGithubUrl(link[2] ?? "");
        out.push(href && label ? { type: "link", label, href } : { type: "text", text: label });
        i += link[0].length;
        continue;
      }
    } else if (ch === "*" && depth < MAX_INLINE_DEPTH) {
      if (text.startsWith("**", i)) {
        const end = text.indexOf("**", i + 2);
        if (end > i + 2) {
          flush();
          out.push({ type: "bold", children: parseInline(text.slice(i + 2, end), depth + 1) });
          i = end + 2;
          continue;
        }
      } else {
        const end = text.indexOf("*", i + 1);
        if (end > i + 1) {
          flush();
          out.push({ type: "italic", children: parseInline(text.slice(i + 1, end), depth + 1) });
          i = end + 1;
          continue;
        }
      }
    }
    buffer += ch;
    i++;
  }
  flush();
  return out;
}

const HEADING_RE = /^(#{1,3})\s+(.*)$/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*\d{1,9}[.)]\s+(.*)$/;

export function parseMarkdown(source: string): BlockNode[] {
  const blocks: BlockNode[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: InlineNode[][] } | null = null;
  const flushParagraph = (): void => {
    if (paragraph.length) blocks.push({ type: "paragraph", children: parseInline(paragraph.join(" ")) });
    paragraph = [];
  };
  const flushList = (): void => {
    if (list) blocks.push({ type: "list", ...list });
    list = null;
  };
  for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
    if (line.trim() === "") {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = HEADING_RE.exec(line.trim());
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({
        type: "heading",
        level: (heading[1] as string).length as 1 | 2 | 3,
        children: parseInline((heading[2] as string).trim()),
      });
      continue;
    }
    const ul = UL_RE.exec(line);
    const ol = ul ? null : OL_RE.exec(line);
    const item = ul ?? ol;
    if (item) {
      flushParagraph();
      const ordered = ol !== null;
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, items: [] };
      list.items.push(parseInline((item[1] as string).trim()));
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushList();
  return blocks;
}

function renderInline(nodes: InlineNode[]): ReactNode {
  return nodes.map((n, i) => {
    const key = `${n.type}-${i}`;
    switch (n.type) {
      case "text":
        return <Fragment key={key}>{n.text}</Fragment>;
      case "code":
        return (
          <code key={key} className="rounded bg-white/10 px-[0.35em] py-[0.05em] font-mono text-[0.92em]">
            {n.text}
          </code>
        );
      case "bold":
        return <strong key={key}>{renderInline(n.children)}</strong>;
      case "italic":
        return <em key={key}>{renderInline(n.children)}</em>;
      case "link":
        return (
          <a
            key={key}
            href={n.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-indigo-300 underline underline-offset-2"
          >
            {n.label}
          </a>
        );
      default:
        return null;
    }
  });
}

/** Markdown headings render one level below the page headings (`#` → `h4`, …). */
const HEADING_TAGS = { 1: "h4", 2: "h5", 3: "h6" } as const;

export interface SafeMarkdownProps {
  source: string;
  className?: string;
}

export function SafeMarkdown({ source, className }: SafeMarkdownProps) {
  const blocks = parseMarkdown(source);
  return (
    <div data-testid="safe-markdown" className={className}>
      {blocks.map((b, i) => {
        const key = `${b.type}-${i}`;
        if (b.type === "heading") {
          const Tag = HEADING_TAGS[b.level];
          return (
            <Tag key={key} className="mt-[0.8em] font-bold first:mt-0">
              {renderInline(b.children)}
            </Tag>
          );
        }
        if (b.type === "list") {
          const List = b.ordered ? "ol" : "ul";
          return (
            <List key={key} className={`my-[0.4em] pl-[1.4em] ${b.ordered ? "list-decimal" : "list-disc"}`}>
              {b.items.map((item, j) => (
                <li key={`item-${j}`}>{renderInline(item)}</li>
              ))}
            </List>
          );
        }
        return (
          <p key={key} className="my-[0.4em]">
            {renderInline(b.children)}
          </p>
        );
      })}
    </div>
  );
}
