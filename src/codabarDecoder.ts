/**
 * Codabar(NW-7) 자체 디코더. BarcodeDetector가 없는 기기(iOS 등)의 폴백이다.
 *
 * 왜 직접 만드나: @zxing/library(0.21.3)의 CodaBarReader는 Java ZXing의 포팅이 아니다.
 * 한 행의 **첫 검은 픽셀부터 마지막 검은 픽셀까지 전부를** 바코드로 보고, 막대 굵기
 * 기준값도 누적 평균을 잘못 써서 구한다. 같은 행에 바코드 아닌 무늬(테두리·글자 등)가
 * 하나만 걸려도 실패한다.
 *
 * 여기서는 Java ZXing의 방식을 따른다 — 시작 문자(A~D)를 찾고, 문자마다 막대·공백을
 * 따로 굵다/가늘다로 가른 뒤, 전체 굵기 분포로 한 번 더 검증한다. 그 위에 카메라 촬영
 * 조건에 맞춘 것 몇 가지를 더했다.
 * - 행마다 국소 최소·최대로 이진화한다. 배경색·그늘 때문에 전역 임계값은 빗나간다.
 * - 경계 위치를 보간해 소수점 폭을 쓴다. 멀리서 찍어 모듈이 3px 안팎이어도 판정이 선다.
 * - 여백이 좁은 라벨(가는 막대 3개 정도)도 읽도록 표준의 quiet zone 조건을 완화했다.
 *   대신 여러 행이 같은 값을 내야 인정해서 오인식을 막는다.
 *
 * DOM에 의존하지 않는다 — 휘도 배열만 받는다. Node에서도 그대로 돌릴 수 있다.
 */

const ALPHABET = "0123456789-$:/.+ABCD";
/** 7요소(막대·공백 교대) 패턴, 1 = 굵음. 첫 요소가 최상위 비트. Java ZXing과 같은 표다. */
const CHARACTER_ENCODINGS = [
  0x003, 0x006, 0x009, 0x060, 0x012, 0x042, 0x021, 0x024, 0x030, 0x048, // 0-9
  0x00c, 0x018, 0x045, 0x051, 0x054, 0x015, 0x01a, 0x029, 0x00b, 0x00e, // -$:/.+ABCD
];
const START_END = "ABCD";

export interface CodabarHit {
  /** start/stop 문자를 포함한 원시 값 — "A12345A" */
  text: string;
  /** 바코드 중심(입력 휘도 배열 좌표) */
  x: number;
  y: number;
  /** 같은 값을 낸 행 수 — 클수록 확실하다 */
  rows: number;
}

export interface CodabarOptions {
  /** 몇 행마다 한 번 읽을지 */
  rowStep?: number;
  /** 같은 값을 낸 행이 이 수 이상이어야 인정 */
  minRows?: number;
  /** start/stop을 뺀 본문 최소 길이 */
  minBodyLength?: number;
  /** 본문 허용 문자. 숫자만 쓰는 라벨이면 `/^[0-9]+$/`로 좁혀 두면 오인식이 크게 준다. */
  bodyPattern?: RegExp;
  /**
   * start와 stop 문자가 같아야 인정(예: A…A). 잘린 바코드의 중간이 우연히 C·D 같은
   * 문자로 읽혀 "A32000C"처럼 짧은 오인식이 되는 것을 막는다. 쓰는 라벨이 A…B처럼
   * 서로 다른 문자를 쓰면 false로 둔다.
   */
  matchingGuards?: boolean;
}

const DEFAULTS: Required<CodabarOptions> = {
  rowStep: 3,
  minRows: 2,
  minBodyLength: 3,
  bodyPattern: /^[0-9\-$:/.+]+$/,
  matchingGuards: false,
};

/** 국소 대비가 이보다 작으면 무늬가 없는 곳(흰 바탕 등)으로 본다 */
const MIN_CONTRAST = 28;

/**
 * 한 행을 이진화해 막대·공백 폭(소수점) 배열로 바꾼다. 첫 요소는 항상 공백이다.
 * 임계값은 창 안의 (최소+최대)/2 — 창은 굵은 막대보다 충분히 넓어야 한다.
 */
function rowToRuns(v: Float32Array, win: number, minBuf: Float32Array, maxBuf: Float32Array): number[] {
  const n = v.length;
  slidingExtrema(v, win, minBuf, maxBuf);

  const runs: number[] = [];
  let black = false;
  let lastEdge = 0;
  for (let i = 0; i < n; i++) {
    const lo = minBuf[i];
    const hi = maxBuf[i];
    const t = (lo + hi) / 2;
    const isBlack = hi - lo >= MIN_CONTRAST && v[i] < t;
    if (isBlack !== black) {
      // 직전 픽셀과 이 픽셀 사이에서 임계값을 지나는 지점을 보간한다
      let edge = i;
      if (i > 0) {
        const a = v[i - 1];
        const b = v[i];
        if (a !== b) edge = i - 1 + Math.min(1, Math.max(0, (t - a) / (b - a)));
      }
      runs.push(edge - lastEdge);
      lastEdge = edge;
      black = isBlack;
    }
  }
  runs.push(n - lastEdge);
  return runs;
}

/** 단조 덱으로 창(±win) 최소·최대를 O(n)에 구한다 */
function slidingExtrema(v: Float32Array, win: number, outMin: Float32Array, outMax: Float32Array) {
  const n = v.length;
  const qMin = new Int32Array(n);
  const qMax = new Int32Array(n);
  let h1 = 0, t1 = 0, h2 = 0, t2 = 0;
  let next = 0;
  for (let i = 0; i < n; i++) {
    const right = Math.min(n - 1, i + win);
    while (next <= right) {
      while (t1 > h1 && v[qMin[t1 - 1]] >= v[next]) t1--;
      qMin[t1++] = next;
      while (t2 > h2 && v[qMax[t2 - 1]] <= v[next]) t2--;
      qMax[t2++] = next;
      next++;
    }
    const left = i - win;
    while (qMin[h1] < left) h1++;
    while (qMax[h2] < left) h2++;
    outMin[i] = v[qMin[h1]];
    outMax[i] = v[qMax[h2]];
  }
}

/** runs[pos..pos+6]을 한 문자로 읽는다. 막대·공백 각각 문자 안의 최대·최소 중간값으로 가른다. */
function toNarrowWide(runs: number[], pos: number): number {
  if (pos + 7 > runs.length) return -1;
  let maxBar = 0, minBar = Infinity, maxSpace = 0, minSpace = Infinity;
  for (let j = 0; j < 7; j++) {
    const r = runs[pos + j];
    if ((j & 1) === 0) {
      if (r > maxBar) maxBar = r;
      if (r < minBar) minBar = r;
    } else {
      if (r > maxSpace) maxSpace = r;
      if (r < minSpace) minSpace = r;
    }
  }
  const tBar = (maxBar + minBar) / 2;
  const tSpace = (maxSpace + minSpace) / 2;
  let pattern = 0;
  for (let j = 0; j < 7; j++) {
    pattern <<= 1;
    if (runs[pos + j] > ((j & 1) === 0 ? tBar : tSpace)) pattern |= 1;
  }
  return CHARACTER_ENCODINGS.indexOf(pattern);
}

/**
 * 읽어 낸 문자들의 굵기가 전체적으로 일관된지 본다(Java ZXing validatePattern).
 * 가는 것은 "가는 평균과 굵은 평균의 중간"보다 작아야 하고, 굵은 것은 그 중간 이상이면서
 * 굵은 평균의 2배를 넘지 않아야 한다. 문자 사이 간격(8번째 요소)은 보지 않는다.
 */
function validate(runs: number[], start: number, chars: number[]): boolean {
  const sizes = [0, 0, 0, 0];
  const counts = [0, 0, 0, 0];
  let pos = start;
  for (const c of chars) {
    let pattern = CHARACTER_ENCODINGS[c];
    for (let j = 6; j >= 0; j--) {
      const cat = (j & 1) + (pattern & 1) * 2; // 0 가는막대, 1 가는공백, 2 굵은막대, 3 굵은공백
      sizes[cat] += runs[pos + j];
      counts[cat]++;
      pattern >>= 1;
    }
    pos += 8;
  }
  const mins = [0, 0, 0, 0];
  const maxes = [0, 0, 0, 0];
  for (let i = 0; i < 2; i++) {
    if (counts[i] === 0 || counts[i + 2] === 0) return false;
    const narrow = sizes[i] / counts[i];
    const wide = sizes[i + 2] / counts[i + 2];
    // 굵은/가는 비율이 1.5 미만이면 애초에 구분이 안 된 것이다 (규격은 2~3)
    if (wide < narrow * 1.5) return false;
    mins[i + 2] = (narrow + wide) / 2;
    maxes[i] = mins[i + 2];
    maxes[i + 2] = wide * 2 + 1.5;
  }
  pos = start;
  for (const c of chars) {
    let pattern = CHARACTER_ENCODINGS[c];
    for (let j = 6; j >= 0; j--) {
      const cat = (j & 1) + (pattern & 1) * 2;
      const size = runs[pos + j];
      if (size < mins[cat] || size > maxes[cat]) return false;
      pattern >>= 1;
    }
    pos += 8;
  }
  return true;
}

/** 7요소의 가는 막대·공백 평균 — quiet zone을 "가는 폭 몇 개"로 재기 위한 단위 */
function narrowUnit(runs: number[], pos: number, c: number): number {
  let pattern = CHARACTER_ENCODINGS[c];
  let sum = 0, cnt = 0;
  for (let j = 6; j >= 0; j--) {
    if ((pattern & 1) === 0) {
      sum += runs[pos + j];
      cnt++;
    }
    pattern >>= 1;
  }
  return cnt ? sum / cnt : 0;
}

/** 여백이 가는 폭의 이 배수 이상이어야 시작/끝으로 인정. 표준은 10배지만 여백 좁은 라벨이 흔하다. */
const QUIET_ZONE_NARROW = 2;

interface RowHit {
  text: string;
  /** runs 기준 좌우 끝 위치(픽셀) */
  left: number;
  right: number;
}

/** 한 행의 runs에서 Codabar를 모두 찾는다. runs[0]은 공백이다. */
function decodeRuns(runs: number[], opts: Required<CodabarOptions>): RowHit[] {
  const hits: RowHit[] = [];
  // 각 run의 시작 픽셀 위치(누적합)
  const offsets = new Float64Array(runs.length + 1);
  for (let i = 0; i < runs.length; i++) offsets[i + 1] = offsets[i] + runs[i];

  // 홀수 인덱스가 막대다. 시작 문자 후보를 전부 훑는다.
  for (let i = 1; i + 7 < runs.length; i += 2) {
    const first = toNarrowWide(runs, i);
    if (first < 0 || !START_END.includes(ALPHABET[first])) continue;
    if (runs[i - 1] < narrowUnit(runs, i, first) * QUIET_ZONE_NARROW) continue;

    const chars = [first];
    let pos = i + 8;
    let ended = false;
    while (pos + 7 <= runs.length) {
      const c = toNarrowWide(runs, pos);
      if (c < 0) break;
      chars.push(c);
      pos += 8;
      if (START_END.includes(ALPHABET[c])) {
        ended = true;
        break;
      }
      // 문자 사이 간격이 문자 폭만큼 벌어졌으면 바코드가 끊긴 것이다
      if (runs[pos - 1] > narrowUnit(runs, pos - 8, c) * QUIET_ZONE_NARROW * 2) break;
    }
    if (!ended) continue;

    const last = chars[chars.length - 1];
    if (opts.matchingGuards && last !== first) continue;
    // 끝 문자 뒤 여백. 프레임 가장자리에 붙었다고 여백으로 쳐 주지 않는다 — 상자 밖으로
    // 잘린 바코드를 끝난 것으로 오해하면 앞부분만 읽은 엉뚱한 값이 나온다.
    if (pos - 1 >= runs.length) continue;
    if (runs[pos - 1] < narrowUnit(runs, pos - 8, last) * QUIET_ZONE_NARROW) continue;

    const body = chars.slice(1, -1).map((c) => ALPHABET[c]).join("");
    if (body.length < opts.minBodyLength || !opts.bodyPattern.test(body)) continue;
    if (!validate(runs, i, chars)) continue;

    hits.push({
      text: chars.map((c) => ALPHABET[c]).join(""),
      left: offsets[i],
      right: offsets[pos - 1],
    });
    // 이 바코드 뒤부터 이어서 찾는다 (한 행에 라벨이 여러 개일 수 있다)
    i = pos - 2;
  }
  return hits;
}

/**
 * 휘도 배열 전체를 rowStep 행마다 훑어 Codabar를 찾는다. 같은 값을 낸 행을 묶어,
 * minRows 이상 모인 것만 돌려준다. 뒤집힌 라벨도 읽는다.
 */
export function scanCodabar(
  lum: ArrayLike<number>,
  width: number,
  height: number,
  options: CodabarOptions = {},
): CodabarHit[] {
  const opts = { ...DEFAULTS, ...options };
  // 창은 가장 굵은 요소보다 넓어야 한다. 가로의 1/20이면 바코드가 화면의 15%만 차도 충분하다.
  const win = Math.max(12, Math.round(width / 20));
  const row = new Float32Array(width);
  const rev = new Float32Array(width);
  const minBuf = new Float32Array(width);
  const maxBuf = new Float32Array(width);

  const groups = new Map<string, { sx: number; sy: number; n: number }>();
  const add = (text: string, x: number, y: number) => {
    const g = groups.get(text);
    if (g) {
      g.sx += x;
      g.sy += y;
      g.n++;
    } else groups.set(text, { sx: x, sy: y, n: 1 });
  };

  for (let y = 0; y < height; y += opts.rowStep) {
    const base = y * width;
    // 가로 3탭 평활 — 센서 잡음으로 생기는 1px짜리 가짜 경계를 없앤다
    for (let x = 0; x < width; x++) {
      const a = lum[base + Math.max(0, x - 1)];
      const b = lum[base + x];
      const c = lum[base + Math.min(width - 1, x + 1)];
      row[x] = (a + 2 * b + c) / 4;
    }
    const runs = rowToRuns(row, win, minBuf, maxBuf);
    for (const h of decodeRuns(runs, opts)) add(h.text, (h.left + h.right) / 2, y);

    // 뒤집힌 라벨: 행을 거꾸로 읽는다
    for (let x = 0; x < width; x++) rev[x] = row[width - 1 - x];
    const rruns = rowToRuns(rev, win, minBuf, maxBuf);
    for (const h of decodeRuns(rruns, opts)) add(h.text, width - (h.left + h.right) / 2, y);
  }

  const out: CodabarHit[] = [];
  for (const [text, g] of groups) {
    if (g.n >= opts.minRows) out.push({ text, x: g.sx / g.n, y: g.sy / g.n, rows: g.n });
  }
  return out.sort((a, b) => b.rows - a.rows);
}
