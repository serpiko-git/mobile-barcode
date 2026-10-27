import { test } from "node:test";
import assert from "node:assert/strict";
import { scanCodabar } from "../src/codabarDecoder.ts";

// 7요소 패턴(1 = 굵음). codabarDecoder.ts와 같은 표.
const ALPHABET = "0123456789-$:/.+ABCD";
const ENC = [
  0x003, 0x006, 0x009, 0x060, 0x012, 0x042, 0x021, 0x024, 0x030, 0x048,
  0x00c, 0x018, 0x045, 0x051, 0x054, 0x015, 0x01a, 0x029, 0x00b, 0x00e,
];

/** 텍스트를 Codabar 막대 이미지(휘도 배열)로 그린다. 0 = 검정, 255 = 흰색 */
function render(text: string, narrow = 3, wide = 8, quiet = 30, height = 40) {
  const widths: number[] = [];
  for (const ch of text) {
    const p = ENC[ALPHABET.indexOf(ch)];
    for (let j = 6; j >= 0; j--) widths.push((p >> j) & 1 ? wide : narrow);
    widths.push(narrow); // 문자 사이 간격
  }
  widths.pop();
  const width = quiet * 2 + widths.reduce((a, b) => a + b, 0);
  const row = new Uint8ClampedArray(width).fill(255);
  let x = quiet;
  widths.forEach((w, i) => {
    if (i % 2 === 0) row.fill(0, x, x + w);
    x += w;
  });
  const lum = new Uint8ClampedArray(width * height);
  for (let y = 0; y < height; y++) lum.set(row, y * width);
  return { lum, width, height };
}

test("합성 Codabar를 읽는다", () => {
  const { lum, width, height } = render("A12345A");
  const hits = scanCodabar(lum, width, height);
  assert.equal(hits[0]?.text, "A12345A");
});

test("뒤집힌 바코드도 읽는다", () => {
  const { lum, width, height } = render("A67890A");
  for (let y = 0; y < height; y++) lum.subarray(y * width, (y + 1) * width).reverse();
  assert.equal(scanCodabar(lum, width, height)[0]?.text, "A67890A");
});

test("matchingGuards면 start/stop이 다른 값은 버린다", () => {
  const { lum, width, height } = render("A1234B");
  assert.equal(scanCodabar(lum, width, height)[0]?.text, "A1234B");
  assert.equal(scanCodabar(lum, width, height, { matchingGuards: true }).length, 0);
});

test("bodyPattern에 안 맞는 본문은 버린다", () => {
  const { lum, width, height } = render("A12-34A");
  assert.equal(scanCodabar(lum, width, height, { bodyPattern: /^[0-9]+$/ }).length, 0);
});

test("빈 이미지는 결과가 없다", () => {
  const lum = new Uint8ClampedArray(300 * 40).fill(255);
  assert.equal(scanCodabar(lum, 300, 40).length, 0);
});
