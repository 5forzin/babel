import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.resolve(__dirname, "..", "build");
fs.mkdirSync(buildDir, { recursive: true });

// Faceted Spire polygons in 24x24 viewBox coordinates
const POLYGONS = [
  [
    [12, 2.2],
    [17.4, 6.6],
    [12, 9.8],
    [6.6, 6.6]
  ],
  [
    [5.2, 9.1],
    [12, 13.1],
    [18.8, 9.1],
    [20.4, 12.4],
    [12, 17.3],
    [3.6, 12.4]
  ],
  [
    [3.1, 15.1],
    [12, 20.2],
    [20.9, 15.1],
    [21.7, 17.4],
    [12, 22.4],
    [2.3, 17.4]
  ]
];

function pointInPoly(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function insideRoundedRect(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function renderPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;
  const pad = size * 0.16;
  const inner = size - pad * 2;
  const samples = 4; // 4x4 supersampling for razor-sharp anti-aliasing

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;
          if (!insideRoundedRect(px, py, size, radius)) continue;

          // Subtle obsidian surface + crisp border
          const vx = ((px - pad) / inner) * 24;
          const vy = ((py - pad) / inner) * 24;
          const inLogo = POLYGONS.some((poly) => pointInPoly(vx, vy, poly));

          if (inLogo) {
            rAcc += 255;
            gAcc += 255;
            bAcc += 255;
            aAcc += 255;
          } else {
            // #0D0E11 obsidian tile with subtle top specular lift
            const lift = Math.max(0, 1 - py / (size * 0.55)) * 12;
            rAcc += 13 + lift;
            gAcc += 14 + lift;
            bAcc += 17 + lift;
            aAcc += 255;
          }
        }
      }

      const denom = samples * samples;
      const idx = (y * size + x) * 4;
      const a = aAcc / denom;
      if (a > 0) {
        rgba[idx] = Math.round(rAcc / (aAcc / 255));
        rgba[idx + 1] = Math.round(gAcc / (aAcc / 255));
        rgba[idx + 2] = Math.round(bAcc / (aAcc / 255));
        rgba[idx + 3] = Math.round(a);
      }
    }
  }

  // Build PNG scanlines
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function buildIco(pngBuffers) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngBuffers.length, 4);

  const dirEntries = [];
  let offset = 6 + pngBuffers.length * 16;

  for (const { size, data } of pngBuffers) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += data.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngBuffers.map((p) => p.data)]);
}

const png256 = renderPng(256);
const png64 = renderPng(64);
const png48 = renderPng(48);
const png32 = renderPng(32);
const png16 = renderPng(16);

fs.writeFileSync(path.join(buildDir, "icon.png"), png256);
fs.writeFileSync(
  path.join(buildDir, "icon.ico"),
  buildIco([
    { size: 256, data: png256 },
    { size: 64, data: png64 },
    { size: 48, data: png48 },
    { size: 32, data: png32 },
    { size: 16, data: png16 }
  ])
);
console.log("[babel-icon] Generated build/icon.png and build/icon.ico");
