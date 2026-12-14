import zxing from "@zxing/library";
import { scanCodabar } from "../src/codabarDecoder.ts";

const { BarcodeFormat, BinaryBitmap, DecodeHintType, HybridBinarizer, MultiFormatOneDReader, RGBLuminanceSource } = zxing;

const ALPHABET = "0123456789-$:/.+ABCD";
const ENC = [
  0x003, 0x006, 0x009, 0x060, 0x012, 0x042, 0x021, 0x024, 0x030, 0x048,
  0x00c, 0x018, 0x045, 0x051, 0x054, 0x015, 0x01a, 0x029, 0x00b, 0x00e,
];

// 시드를 고정해야 실행할 때마다 같은 이미지로 비교된다
let seed = 1;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());

interface Condition {
  narrow: number;
  ratio: number;
  quiet: number;
  noise: number;
  blur: number;
  gradient: number;
  border: boolean;
}

const W = 900;
const H = 60;

function render(text: string, c: Condition) {
  const widths: number[] = [];
  for (const ch of text) {
    const p = ENC[ALPHABET.indexOf(ch)];
    for (let j = 6; j >= 0; j--) widths.push((p >> j) & 1 ? c.narrow * c.ratio : c.narrow);
    widths.push(c.narrow);
  }
  widths.pop();
  const total = widths.reduce((a, b) => a + b, 0);
  const x0 = (W - total) / 2;

  const ideal = new Float32Array(W).fill(230);
  if (c.border) {
    for (let x = 40; x < 46; x++) ideal[x] = 30;
    for (let x = W - 60; x < W - 52; x++) ideal[x] = 30;
  }
  const margin = c.quiet * c.narrow;
  for (let x = 0; x < W; x++) {
    if (x < x0 - margin || x > x0 + total + margin) ideal[x] = Math.min(ideal[x], 170);
  }
  // 막대 경계가 픽셀 중간에 걸리면 덮은 비율만큼 섞는다
  let x = x0;
  widths.forEach((w, i) => {
    if (i % 2 === 0) {
      for (let p = 0; p < W; p++) {
        const cov = Math.max(0, Math.min(p + 1, x + w) - Math.max(p, x));
        if (cov > 0) ideal[p] = ideal[p] * (1 - cov) + 20 * cov;
      }
    }
    x += w;
  });

  let row = ideal;
  for (let r = 0; r < c.blur; r++) {
    const o = new Float32Array(W);
    for (let p = 0; p < W; p++) o[p] = (row[Math.max(0, p - 1)] + row[p] + row[Math.min(W - 1, p + 1)]) / 3;
    row = o;
  }

  const lum = new Uint8ClampedArray(W * H);
  for (let y = 0; y < H; y++) {
    for (let p = 0; p < W; p++) lum[y * W + p] = row[p] * (1 - c.gradient * (p / W)) + gauss() * c.noise;
  }
  return lum;
}

const hints = new Map();
hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.CODABAR]);
hints.set(DecodeHintType.TRY_HARDER, true);
const reader = new MultiFormatOneDReader(hints);

function readZxing(lum: Uint8ClampedArray): string | null {
  try {
    return reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, W, H))), hints).getText();
  } catch {
    return null;
  }
}

const base: Condition = { narrow: 4, ratio: 2.5, quiet: 10, noise: 4, blur: 0, gradient: 0, border: false };
const cases: [string, Partial<Condition>][] = [
  ["깨끗한 이미지(기준)", {}],
  ["같은 행에 테두리나 글자", { border: true }],
  ["좁은 여백(가는 막대 3개)", { quiet: 3 }],
  ["작은 모듈 2.5px와 흐림", { narrow: 2.5, blur: 2 }],
  ["조명 그라데이션 50%", { gradient: 0.5 }],
  ["강한 센서 잡음(σ=18)", { noise: 18 }],
  ["실촬영 유사 종합", { border: true, quiet: 3, narrow: 3, blur: 1, gradient: 0.4, noise: 12 }],
];
const N = 100;

const rows = cases.map(([name, partial]) => {
  const c = { ...base, ...partial };
  let ours = 0, oursWrong = 0, theirs = 0, theirsWrong = 0;
  for (let i = 0; i < N; i++) {
    const body = Array.from({ length: 8 }, () => Math.floor(rnd() * 10)).join("");
    const text = `A${body}A`;
    const lum = render(text, c);

    const o = scanCodabar(lum, W, H, { bodyPattern: /^[0-9]+$/, matchingGuards: true })[0]?.text;
    if (o === text) ours++;
    else if (o) oursWrong++;

    // zxing은 start/stop 문자를 뗀 값을 줄 수도 있다
    const z = readZxing(lum);
    if (z === text || z === body) theirs++;
    else if (z) theirsWrong++;
  }
  return {
    조건: name,
    "mobile-barcode": `${(ours / N) * 100}%`,
    "오인식(자체)": oursWrong,
    "@zxing/library": `${(theirs / N) * 100}%`,
    "오인식(zxing)": theirsWrong,
  };
});

console.log(`조건마다 무작위 8자리 Codabar(A________A) ${N}장, ${W}x${H} 합성 이미지`);
console.table(rows);
