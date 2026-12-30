// Renders every icon from assets/logo/*.svg: `node scripts/gen-icons.mjs`. Needs nothing but Node.js.
//
// Only the SVG subset the two logos use is understood: <g transform="translate() scale()">, <rect rx>, <ellipse>
// (with rotate()), <circle>, <path> (M L H V Q T Z, absolute and relative) and round-capped strokes. Anything else
// in a logo is an error, so it cannot silently go missing from the icons.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = (p) => path.join(root, p);

const logo = readFileSync(at("assets/logo/logo.svg"), "utf8");
const small = readFileSync(at("assets/logo/logo-small.svg"), "utf8");
/** Square background up to the edges, motif inside the inner 80 %: iOS and Android cut the corners. */
const bleed = logo
  .replace('rx="26" ', "")
  .replace('<g transform="translate(0 11)">', '<g transform="translate(9 18.35) scale(0.85)">');

/** Samples per pixel and axis. */
const SS = 8;
/** Line segments per curve / half turn. */
const STEPS = 48;

const arc = (cx, cy, rx, ry, from, to) =>
  Array.from({ length: STEPS + 1 }, (_, i) => {
    const a = from + ((to - from) * i) / STEPS;
    return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)];
  });

function rect({ x = 0, y = 0, width, height, rx = 0 }) {
  const [l, t, r, b, c] = [x, y, x + width, y + height, rx].map(Number);
  const q = Math.PI / 2;
  return [
    [
      ...arc(r - c, t + c, c, c, -q, 0),
      ...arc(r - c, b - c, c, c, 0, q),
      ...arc(l + c, b - c, c, c, q, 2 * q),
      ...arc(l + c, t + c, c, c, 2 * q, 3 * q),
    ],
  ];
}

function ellipse({ cx, cy, rx, ry, r, transform }) {
  const points = arc(Number(cx), Number(cy), Number(rx ?? r), Number(ry ?? r), 0, 2 * Math.PI);
  if (!transform) return [points];
  const m = /^rotate\((\S+) (\S+) (\S+)\)$/.exec(transform);
  if (!m) throw new Error(`unsupported transform: ${transform}`);
  const [deg, ox, oy] = m.slice(1).map(Number);
  const [sin, cos] = [Math.sin((deg * Math.PI) / 180), Math.cos((deg * Math.PI) / 180)];
  return [points.map(([x, y]) => [ox + (x - ox) * cos - (y - oy) * sin, oy + (x - ox) * sin + (y - oy) * cos])];
}

/** Path data → list of polylines. */
function pathData(d) {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d*\.)?\d+/g);
  const lines = [];
  let line;
  let [x, y] = [0, 0];
  let control;
  let command;
  let i = 0;
  const next = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i])) command = tokens[i++];
    const op = command.toUpperCase();
    const [dx, dy] = command === op ? [0, 0] : [x, y];
    let smooth;
    if (op === "Z") {
      [x, y] = line[0];
      line.push([x, y]);
    } else if (op === "M") {
      [x, y] = [dx + next(), dy + next()];
      line = [[x, y]];
      lines.push(line);
    } else if (op === "Q" || op === "T") {
      const [px, py] =
        op === "Q" ? [dx + next(), dy + next()] : control ? [2 * x - control[0], 2 * y - control[1]] : [x, y];
      const [ex, ey] = [(command === op ? 0 : x) + next(), (command === op ? 0 : y) + next()];
      for (let s = 1; s <= STEPS; s++) {
        const t = s / STEPS;
        const u = 1 - t;
        line.push([u * u * x + 2 * u * t * px + t * t * ex, u * u * y + 2 * u * t * py + t * t * ey]);
      }
      [x, y] = [ex, ey];
      smooth = [px, py];
    } else {
      if (op === "H") x = dx + next();
      else if (op === "V") y = dy + next();
      else if (op === "L") [x, y] = [dx + next(), dy + next()];
      else throw new Error(`unsupported path command: ${command}`);
      line.push([x, y]);
    }
    control = smooth;
  }
  return lines;
}

/** SVG text → painted shapes in viewBox coordinates. */
function parse(svg) {
  const view = Number(/viewBox="0 0 (\d+) \1"/.exec(svg)[1]);
  const shapes = [];
  let group = { tx: 0, ty: 0, scale: 1 };
  // Comments and the title match first and have no tag, so nothing inside them is taken for an element.
  for (const [, tag, body] of svg.matchAll(/<!--[\s\S]*?-->|<title>[^<]*<\/title>|<(\/?\w+)([^>]*)>/g)) {
    if (!tag) continue;
    const a = Object.fromEntries([...body.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (tag === "svg" || tag === "/svg") continue;
    if (tag === "g") {
      const m = /^translate\((\S+) (\S+)\)(?: scale\((\S+)\))?$/.exec(a.transform);
      if (!m) throw new Error(`unsupported transform: ${a.transform}`);
      group = { tx: Number(m[1]), ty: Number(m[2]), scale: Number(m[3] ?? 1) };
      continue;
    }
    if (tag === "/g") {
      group = { tx: 0, ty: 0, scale: 1 };
      continue;
    }
    let lines;
    if (tag === "rect") lines = rect({ ...a, width: Number(a.width), height: Number(a.height) });
    else if (tag === "ellipse" || tag === "circle") lines = ellipse(a);
    else if (tag === "path") lines = pathData(a.d);
    else throw new Error(`unsupported element: <${tag}>`);
    const { tx, ty, scale } = group;
    const placed = lines.map((l) => l.map(([x, y]) => [tx + x * scale, ty + y * scale]));
    const fill = a.fill ?? "#000";
    if (fill !== "none") shapes.push({ color: fill, lines: placed });
    if (a.stroke) shapes.push({ color: a.stroke, lines: placed, width: Number(a["stroke-width"]) * scale });
  }
  return { view, shapes };
}

/** Even-odd scanline fill of all polygons of a shape into the sample mask. */
function fillMask(mask, n, lines) {
  for (let row = 0; row < n; row++) {
    const y = row + 0.5;
    const xs = [];
    for (const l of lines) {
      for (let i = 0; i < l.length; i++) {
        const [x1, y1] = l[i];
        const [x2, y2] = l[(i + 1) % l.length];
        if (y1 <= y !== y2 <= y) xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
      }
    }
    xs.sort((p, q) => p - q);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const from = Math.max(0, Math.ceil(xs[i] - 0.5));
      const to = Math.min(n, Math.ceil(xs[i + 1] - 0.5));
      if (to > from) mask.fill(1, row * n + from, row * n + to);
    }
  }
}

/** Every sample within half the stroke width of a segment (which gives round caps and joins). */
function strokeMask(mask, n, lines, radius) {
  for (const l of lines) {
    for (let i = 0; i + 1 < l.length; i++) {
      const [[x1, y1], [x2, y2]] = [l[i], l[i + 1]];
      const [vx, vy] = [x2 - x1, y2 - y1];
      const length = vx * vx + vy * vy;
      const clamp = (v) => Math.min(n, Math.max(0, v));
      for (
        let row = clamp(Math.floor(Math.min(y1, y2) - radius));
        row < clamp(Math.ceil(Math.max(y1, y2) + radius));
        row++
      ) {
        for (
          let col = clamp(Math.floor(Math.min(x1, x2) - radius));
          col < clamp(Math.ceil(Math.max(x1, x2) + radius));
          col++
        ) {
          const [px, py] = [col + 0.5 - x1, row + 0.5 - y1];
          const t = length === 0 ? 0 : Math.min(1, Math.max(0, (px * vx + py * vy) / length));
          if ((px - t * vx) ** 2 + (py - t * vy) ** 2 <= radius * radius) mask[row * n + col] = 1;
        }
      }
    }
  }
}

const rgb = (color) => {
  const hex = color.slice(1);
  const long = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  return [0, 2, 4].map((i) => Number.parseInt(long.slice(i, i + 2), 16));
};

/** RGBA pixels (not premultiplied) of one SVG at size × size. */
function rasterize(svg, size) {
  const { view, shapes } = parse(svg);
  const n = size * SS;
  const factor = n / view;
  const samples = new Uint8Array(n * n * 4);
  const mask = new Uint8Array(n * n);
  for (const shape of shapes) {
    const lines = shape.lines.map((l) => l.map(([x, y]) => [x * factor, y * factor]));
    mask.fill(0);
    if (shape.width) strokeMask(mask, n, lines, (shape.width * factor) / 2);
    else fillMask(mask, n, lines);
    const [r, g, b] = rgb(shape.color);
    for (let i = 0; i < mask.length; i++) if (mask[i]) samples.set([r, g, b, 255], i * 4);
  }
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0];
      let covered = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const s = ((y * SS + sy) * n + x * SS + sx) * 4;
          if (!samples[s + 3]) continue;
          covered++;
          for (let c = 0; c < 3; c++) sum[c] += samples[s + c];
        }
      }
      if (covered === 0) continue;
      const alpha = Math.round((covered * 255) / (SS * SS));
      out.set([...sum.map((v) => Math.round(v / covered)), alpha], (y * size + x) * 4);
    }
  }
  return out;
}

function png(svg, size) {
  const rgba = rasterize(svg, size);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6], 8); // 8 bit RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size); // every row starts with filter type 0
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 32-bit DIB as ICO entries expect it: bottom-up BGRA followed by an (unused, all zero) AND mask. */
function dib(svg, size) {
  const rgba = rasterize(svg, size);
  const maskStride = Math.ceil(size / 32) * 4;
  const out = Buffer.alloc(40 + size * size * 4 + maskStride * size);
  out.writeUInt32LE(40, 0);
  out.writeInt32LE(size, 4);
  out.writeInt32LE(size * 2, 8); // colour rows + mask rows
  out.writeUInt16LE(1, 12);
  out.writeUInt16LE(32, 14);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4;
      out.set([rgba[s + 2], rgba[s + 1], rgba[s], rgba[s + 3]], 40 + ((size - 1 - y) * size + x) * 4);
    }
  }
  return out;
}

/** Multi-size .ico: BMP entries for the small sizes, PNG for 256 px. */
function ico(sizes) {
  const images = sizes.map((size) => {
    const svg = size <= 32 ? small : logo;
    return { size, data: size === 256 ? png(svg, size) : dib(svg, size) };
  });
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, data }, i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size % 256, entry); // 0 means 256
    header.writeUInt8(size % 256, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(data.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...images.map((image) => image.data)]);
}

function write(file, data) {
  mkdirSync(path.dirname(at(file)), { recursive: true });
  writeFileSync(at(file), data);
  console.log(file);
}

write("packaging/windows/qouchpotato.ico", ico([16, 24, 32, 48, 64, 256]));
write("packages/ui-launcher/public/favicon.ico", ico([16, 32, 48]));
write("packages/ui-launcher/public/logo.svg", logo);
write("packages/ui-remote/public/icon.svg", logo);
write("packages/ui-remote/public/apple-touch-icon.png", png(bleed, 180));
for (const size of [192, 512]) {
  write(`packages/ui-remote/public/icon-${size}.png`, png(logo, size));
  write(`packages/ui-remote/public/icon-maskable-${size}.png`, png(bleed, size));
}
write("custom_components/qouchpotato/brand/icon.png", png(logo, 256));
write("custom_components/qouchpotato/brand/icon@2x.png", png(logo, 512));
