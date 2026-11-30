// Generates the app icon (SVG, PNG, ICO) and the header skull mark from one
// source. Run with: node scripts/make-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(root, 'assets');
const pub = path.join(root, 'public');
fs.mkdirSync(assets, { recursive: true });

const DEFS = `
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1c2447"/><stop offset="1" stop-color="#080a14"/>
    </linearGradient>
    <linearGradient id="gold" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fff3cf"/><stop offset=".45" stop-color="#f6c453"/><stop offset="1" stop-color="#b9822a"/>
    </linearGradient>
    <radialGradient id="glow" cx=".5" cy=".5" r=".5">
      <stop offset="0" stop-color="#f6c453" stop-opacity=".45"/><stop offset="1" stop-color="#f6c453" stop-opacity="0"/>
    </radialGradient>
  </defs>`;

const SKULL = `
  <g>
    <path d="M256 92C170 92 110 150 110 226c0 42 18 76 46 98l6 42c2 18 16 30 34 30h120c18 0 32-12 34-30l6-42c28-22 46-56 46-98 0-76-60-134-146-134z" fill="url(#gold)"/>
    <ellipse cx="198" cy="236" rx="36" ry="42" transform="rotate(8 198 236)" fill="#0c0f1d"/>
    <ellipse cx="314" cy="236" rx="36" ry="42" transform="rotate(-8 314 236)" fill="#0c0f1d"/>
    <circle cx="190" cy="222" r="9" fill="#ffe9ad" opacity=".95"/>
    <circle cx="306" cy="222" r="9" fill="#ffe9ad" opacity=".95"/>
    <path d="M256 282c-6 0-10 4-12 10l-9 22c-2 6 2 10 8 10h26c6 0 10-4 8-10l-9-22c-2-6-6-10-12-10z" fill="#0c0f1d"/>
    <rect x="196" y="332" width="120" height="40" rx="13" fill="#0c0f1d"/>
    <g fill="url(#gold)">
      <rect x="199" y="337" width="18" height="30" rx="5"/>
      <rect x="223" y="337" width="18" height="30" rx="5"/>
      <rect x="247" y="337" width="18" height="30" rx="5"/>
      <rect x="271" y="337" width="18" height="30" rx="5"/>
      <rect x="295" y="337" width="18" height="30" rx="5"/>
    </g>
    <path d="M304 112l-14 30 18 12-12 26" fill="none" stroke="#0c0f1d" stroke-opacity=".7" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M160 160c18-30 48-50 86-54" fill="none" stroke="#fff6dc" stroke-opacity=".55" stroke-width="10" stroke-linecap="round"/>
  </g>`;

const APP_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">${DEFS}
  <rect width="512" height="512" rx="114" fill="url(#bg)"/>
  <rect x="10" y="10" width="492" height="492" rx="106" fill="none" stroke="#f6c453" stroke-opacity=".35" stroke-width="4"/>
  <circle cx="256" cy="256" r="210" fill="url(#glow)"/>${SKULL}
</svg>`;

// Same skull, no background, for the header mark.
const MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="70 72 372 340" width="186" height="170">${DEFS}${SKULL}</svg>`;

const render = (svg, width) => new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng();

function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map(({ size, data }) => {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

fs.writeFileSync(path.join(assets, 'icon.svg'), APP_SVG);
fs.writeFileSync(path.join(pub, 'icon.svg'), APP_SVG);
fs.writeFileSync(path.join(pub, 'skull.svg'), MARK_SVG);
fs.writeFileSync(path.join(assets, 'icon.png'), render(APP_SVG, 512));
const sizes = [16, 24, 32, 48, 64, 128, 256];
fs.writeFileSync(path.join(assets, 'icon.ico'), buildIco(sizes.map((size) => ({ size, data: render(APP_SVG, size) }))));
console.log('Wrote assets/icon.svg, assets/icon.png, assets/icon.ico, public/icon.svg, public/skull.svg');
