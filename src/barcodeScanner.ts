import {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  HybridBinarizer,
  MultiFormatOneDReader,
  RGBLuminanceSource,
} from "@zxing/library";
import { scanCodabar, type CodabarOptions } from "./codabarDecoder.js";

/**
 * 모바일 웹 카메라 프레임에서 1D 바코드(Codabar·Code 39)를 읽는다.
 *
 * 엔진은 둘이다. 기기마다 하나로 정해진다.
 * - **내장(native)**: 브라우저의 BarcodeDetector. Android Chrome은 ML Kit로 돌아가 빠르고 정확하다.
 *   단, 여백 좁은 짧은 Codabar 라벨을 놓치는 일이 있어 내장이 못 읽은 프레임은 자체 Codabar
 *   디코더가 받친다.
 * - **호환(fallback)**: BarcodeDetector가 없거나 요청한 규격을 지원 안 하면(iOS 등) 쓴다.
 *   Codabar는 자체 디코더(codabarDecoder.ts), Code 39는 @zxing/library다.
 *
 * @zxing/library의 Codabar 리더는 쓰지 않는다 — 행 전체를 바코드로 보는 결함이 있어
 * 실제 카메라 사진에서 거의 읽지 못한다. 자세한 건 codabarDecoder.ts.
 */
export type BarcodeKindFormat = "CODABAR" | "CODE_39";

export interface DecodedBarcode {
  format: BarcodeKindFormat;
  /** 원시 값 — Codabar는 start/stop 문자가 붙어 있을 수 있다(stripCodabarGuards 참고) */
  text: string;
}

export type DecoderEngine = "native" | "fallback";

export interface BarcodeDecoderOptions {
  /** 읽을 규격. 기본은 둘 다 */
  formats?: BarcodeKindFormat[];
  /** 조준 상자가 화면 가로에서 차지하는 비율. 화면에 그리는 조준 상자와 같은 값을 써야 한다. 기본 0.88 */
  aimWidth?: number;
  /** 조준 상자의 가로:세로. 기본 3.4 */
  aimAspect?: number;
  /** 자체 Codabar 디코더 옵션(본문 허용 문자, start/stop 일치 등) */
  codabar?: CodabarOptions;
}

/**
 * Code 39용 디코딩 영역의 **가로 비율들**. 중앙 기준 동심 크롭이다.
 * 바코드를 얼마나 가까이 대는지 매번 달라, 폭을 줄여가며 틱마다 한 단계씩 시도한다.
 */
const SCAN_WIDTHS = [0.98, 0.76, 0.58, 0.44] as const;

/**
 * Code 39 디코딩에 넘기기 전 줄이는 상한. 1D 바코드는 가로 해상도만 의미가 있고,
 * 세로는 행을 훑는 비용에 비례하므로(TRY_HARDER면 행 수만큼 시도한다) 160줄로 자른다.
 */
const MAX_DECODE_W = 800;
const MAX_DECODE_H = 160;

/**
 * 자체 Codabar 디코더에 넘기는 가로 상한. 가로 1080px이면 여러 개가 찍힌 원거리 사진도
 * 대부분 읽는다. 조준 상자에 바코드 하나를 대는 실사용은 그보다 훨씬 쉽다.
 */
const MAX_CODABAR_W = 1080;

/** 호환 엔진의 Code 39 힌트. Codabar는 자체 디코더가 맡으니 여기서 뺀다. */
function buildCode39Hints(): Map<DecodeHintType, unknown> {
  const hints = new Map<DecodeHintType, unknown>();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.CODE_39]);
  hints.set(DecodeHintType.TRY_HARDER, true);
  return hints;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * object-cover로 잘라 보여줄 때 **화면에 실제로 보이는** 소스 영역.
 *
 * 세로로 긴 카메라 프레임(1080x1920)을 납작한 상자에 담으면 위아래가 잘린다. 잘린 부분까지
 * 읽으면 사용자는 조준 상자에 맞췄는데 엉뚱한 데를 읽는 상황이 된다 — 보이는 것과 읽는 것이
 * 같아야 조준이 의미를 갖는다.
 *
 * 보이는 영역은 표시 상자와 같은 종횡비를 가지며, 프레임 안에서 최대 크기로 가운데 정렬된다.
 */
function visibleRect(vw: number, vh: number, displayAspect?: number): Rect {
  if (!displayAspect || !Number.isFinite(displayAspect) || displayAspect <= 0) {
    return { x: 0, y: 0, w: vw, h: vh };
  }
  let w = vw;
  let h = vw / displayAspect;
  if (h > vh) {
    h = vh;
    w = vh * displayAspect;
  }
  return { x: (vw - w) / 2, y: (vh - h) / 2, w, h };
}

/** 보이는 영역 안의 조준 상자 */
function aimRect(visible: Rect, aimWidth: number, aimAspect: number): Rect {
  const w = visible.w * aimWidth;
  const h = Math.min(visible.h, w / aimAspect);
  return { x: visible.x + (visible.w - w) / 2, y: visible.y + (visible.h - h) / 2, w, h };
}

/** 여러 개가 잡히면 조준 상자 가운데에 가장 가까운 것을 고른다 */
function nearest<T extends { cx: number; cy: number }>(items: T[], rect: Rect): T | null {
  const mx = rect.x + rect.w / 2;
  const my = rect.y + rect.h / 2;
  let best: T | null = null;
  let bestD = Infinity;
  for (const it of items) {
    const d = (it.cx - mx) ** 2 + (it.cy - my) ** 2;
    if (d < bestD) {
      bestD = d;
      best = it;
    }
  }
  return best;
}

/** BarcodeDetector는 아직 표준 DOM 타입에 없다 */
interface DetectedBarcodeLike {
  rawValue: string;
  format: string;
  boundingBox: DOMRectReadOnly;
}
interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcodeLike[]>;
}
interface BarcodeDetectorCtor {
  new (options: { formats: string[] }): BarcodeDetectorLike;
  getSupportedFormats(): Promise<string[]>;
}

const NATIVE_NAMES: Record<BarcodeKindFormat, string> = {
  CODABAR: "codabar",
  CODE_39: "code_39",
};
const NATIVE_FORMATS: Record<string, BarcodeKindFormat> = {
  codabar: "CODABAR",
  code_39: "CODE_39",
};

/**
 * 내장 BarcodeDetector를 만든다. OS가 아니라 **기능으로** 판단한다 — Android라도 Play 서비스가
 * 없거나 인앱 브라우저면 없을 수 있고, 요청한 규격을 다 지원해야만 쓴다.
 */
async function createNativeDetector(formats: BarcodeKindFormat[]): Promise<BarcodeDetectorLike | null> {
  const Ctor = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  if (!Ctor?.getSupportedFormats) return null;
  try {
    const names = formats.map((f) => NATIVE_NAMES[f]);
    const supported = await Ctor.getSupportedFormats();
    if (!names.every((n) => supported.includes(n))) return null;
    return new Ctor({ formats: names });
  } catch {
    return null;
  }
}

/**
 * 프레임 디코더. 못 읽으면 null — 프레임 대부분이 실패라 예외로 다루지 않는다.
 * 엔진 판별이 비동기라 첫 프레임은 판별이 끝날 때까지 기다린다.
 */
export function createBarcodeDecoder(options: BarcodeDecoderOptions = {}) {
  const formats = options.formats?.length ? options.formats : (["CODABAR", "CODE_39"] as BarcodeKindFormat[]);
  const wantCodabar = formats.includes("CODABAR");
  const wantCode39 = formats.includes("CODE_39");
  const aimWidth = options.aimWidth ?? 0.88;
  const aimAspect = options.aimAspect ?? 3.4;

  const hints = buildCode39Hints();
  const reader = new MultiFormatOneDReader(hints);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  let native: BarcodeDetectorLike | null = null;
  let engine: DecoderEngine | null = null;
  const ready = createNativeDetector(formats).then((d) => {
    native = d;
    engine = d ? "native" : "fallback";
  });

  /** 소스의 한 영역을 캔버스에 옮겨 휘도 배열로 뽑는다 */
  const readLuminance = (source: CanvasImageSource, r: Rect, dw: number, dh: number) => {
    if (!ctx) return null;
    canvas.width = dw;
    canvas.height = dh;
    ctx.drawImage(source, r.x, r.y, r.w, r.h, 0, 0, dw, dh);
    const { data } = ctx.getImageData(0, 0, dw, dh);
    const lum = new Uint8ClampedArray(dw * dh);
    for (let i = 0; i < lum.length; i++) {
      // 녹색에 가중치를 준 휘도 — zxing이 쓰는 것과 같은 근사식
      lum[i] = (data[i * 4] + 2 * data[i * 4 + 1] + data[i * 4 + 2]) / 4;
    }
    return lum;
  };

  const decodeCode39Region = (source: CanvasImageSource, r: Rect): DecodedBarcode | null => {
    if (r.w < 8 || r.h < 8) return null;
    // 가로는 비율을 지켜 줄이고, 세로는 가운데만 잘라 쓴다.
    // 세로로 눌러 담으면 바코드가 기울었을 때 막대가 서로 섞인다.
    const scale = Math.min(1, MAX_DECODE_W / r.w);
    const dw = Math.max(8, Math.round(r.w * scale));
    const dh = Math.max(8, Math.round(r.h * scale));
    const keepH = Math.min(dh, MAX_DECODE_H);
    const src = { x: r.x, y: r.y + (r.h * (dh - keepH)) / (2 * dh), w: r.w, h: (r.h * keepH) / dh };
    const lum = readLuminance(source, src, dw, keepH);
    if (!lum) return null;
    const bitmap = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, dw, keepH)));
    try {
      return { format: "CODE_39", text: reader.decode(bitmap, hints).getText() };
    } catch {
      return null;
    }
  };

  const decodeCodabar = (source: CanvasImageSource, aim: Rect): DecodedBarcode | null => {
    const scale = Math.min(1, MAX_CODABAR_W / aim.w);
    const dw = Math.round(aim.w * scale);
    const dh = Math.round(aim.h * scale);
    if (dw < 8 || dh < 8) return null;
    const lum = readLuminance(source, aim, dw, dh);
    if (!lum) return null;
    const hits = scanCodabar(lum, dw, dh, options.codabar).map((h) => ({ ...h, cx: h.x, cy: h.y }));
    const best = nearest(hits, { x: 0, y: 0, w: dw, h: dh });
    return best ? { format: "CODABAR", text: best.text } : null;
  };

  const decodeNative = async (
    detector: BarcodeDetectorLike,
    video: HTMLVideoElement,
    aim: Rect,
  ): Promise<DecodedBarcode | null> => {
    const found = await detector.detect(video);
    // 조준 상자 안에 중심이 있는 것만 — 화면 밖이나 옆 바코드를 읽지 않는다
    const inAim = found
      .filter((b) => NATIVE_FORMATS[b.format])
      .map((b) => ({
        b,
        cx: b.boundingBox.x + b.boundingBox.width / 2,
        cy: b.boundingBox.y + b.boundingBox.height / 2,
      }))
      .filter((c) => c.cx >= aim.x && c.cx <= aim.x + aim.w && c.cy >= aim.y && c.cy <= aim.y + aim.h);
    const best = nearest(inAim, aim);
    return best ? { format: NATIVE_FORMATS[best.b.format], text: best.b.rawValue } : null;
  };

  // Code 39는 틱마다 크롭 배율 한 단계씩 번갈아 돌린다. 네 틱이면 전 배율을 훑는다.
  let cursor = 0;

  return {
    /** 엔진 판별이 끝나면 풀린다 */
    ready,

    /** 쓰고 있는 엔진(진단 표시용). 판별 전엔 null */
    get engine() {
      return engine;
    },

    /**
     * 디코딩 상태를 처음으로 되돌린다.
     * 카메라 스트림은 건드리지 않는다 — 껐다 켜면 1초 가까이 멈춘다.
     */
    reset() {
      cursor = 0;
    },

    /**
     * @param displayAspect 화면에 보이는 영역의 가로/세로 비. object-cover로 잘라 보여줄 때
     *   **보이는 만큼만** 읽기 위한 값이다. 안 넘기면 프레임 전체를 기준으로 삼는다.
     */
    async decodeVideoFrame(video: HTMLVideoElement, displayAspect?: number): Promise<DecodedBarcode | null> {
      await ready;
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (!w || !h) return null;
      const visible = visibleRect(w, h, displayAspect);
      const aim = aimRect(visible, aimWidth, aimAspect);

      if (native) {
        try {
          const hit = await decodeNative(native, video, aim);
          if (hit) return hit;
          // 내장 인식은 표준대로 quiet zone을 엄격히 본다. 여백 좁은 짧은 Codabar는 놓치므로
          // 못 읽은 프레임만 자체 Codabar 디코더로 한 번 더 본다(Code 39는 내장 인식으로 충분하다).
          return wantCodabar ? decodeCodabar(video, aim) : null;
        } catch (err) {
          // 지원한다고 해 놓고 실제 호출이 실패하는 기기가 있다 — 이후로는 호환 엔진으로 간다
          console.warn("BarcodeDetector failed, switching to fallback:", err);
          native = null;
          engine = "fallback";
        }
      }

      if (wantCodabar) {
        const codabar = decodeCodabar(video, aim);
        if (codabar) return codabar;
      }
      if (!wantCode39) return null;

      const level = cursor;
      cursor = (cursor + 1) % SCAN_WIDTHS.length;
      const cw = Math.min(Math.round(visible.w * SCAN_WIDTHS[level]), visible.w);
      const ch = Math.min(Math.round(cw / aimAspect), visible.h);
      return decodeCode39Region(video, {
        x: visible.x + (visible.w - cw) / 2,
        y: visible.y + (visible.h - ch) / 2,
        w: cw,
        h: ch,
      });
    },
  };
}

export type BarcodeDecoder = ReturnType<typeof createBarcodeDecoder>;

/**
 * Codabar는 start/stop 문자(A~D)를 값에 포함해 돌려준다 — "A12345A".
 * 본문만 필요하면 벗겨낸다. 내장 엔진이 이미 떼고 주는 경우도 그대로 통과한다.
 * (Code 39의 `*` 구분자는 두 엔진 모두 떼고 준다)
 */
export function stripCodabarGuards(text: string, format: BarcodeKindFormat): string {
  if (format !== "CODABAR") return text;
  return /^[A-Da-d].*[A-Da-d]$/.test(text) && text.length > 2 ? text.slice(1, -1) : text;
}
