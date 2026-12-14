# mobile-barcode

모바일 웹(브라우저) 카메라로 **Codabar(NW-7)** 와 **Code 39** 1D 바코드를 읽는 TypeScript 모듈입니다.

## 왜 만들었나

- `html5-qrcode`에는 Codabar 리더가 없습니다.
- `@zxing/library`(0.21.3)의 `CodaBarReader`는 한 행의 첫 검은 픽셀부터 마지막 검은 픽셀까지를 전부 바코드로 봅니다. 그래서 같은 행에 테두리나 글자가 하나만 걸려도 실패하고, 실제 카메라 사진은 거의 읽지 못합니다.

이 모듈은 아래 순서로 엔진을 고릅니다. OS로 나누지 않고 **기능 감지**로 판단합니다.

| 엔진 | 언제 | Codabar | Code 39 |
|---|---|---|---|
| 내장(`native`) | `BarcodeDetector`가 있고 요청한 규격을 모두 지원할 때 (주로 Android Chrome, ML Kit) | BarcodeDetector → 못 읽으면 자체 디코더 | BarcodeDetector |
| 호환(`fallback`) | 그 밖의 경우 (iOS 등) | 자체 디코더 | `@zxing/library` |

내장 엔진은 표준대로 quiet zone(바코드 좌우 여백)을 엄격히 봐서 여백이 좁은 짧은 Codabar 라벨을 놓칩니다. 그래서 내장 엔진이 못 읽은 프레임은 자체 Codabar 디코더로 한 번 더 읽습니다.

## 구성

| 파일 | 내용 |
|---|---|
| `src/barcodeScanner.ts` | `createBarcodeDecoder()` — 비디오 프레임 디코더(엔진 선택, 조준 상자 영역만 읽기) |
| `src/codabarDecoder.ts` | `scanCodabar()` — 자체 Codabar 디코더. DOM 없이 휘도 배열만 받아 Node에서도 동작 |
| `src/camera.ts` | 후면 카메라 열기(권한 선요청, 고해상도·연속 초점 후보) |

## 설치

```bash
npm install
npm run build      # dist/ 생성
npm test           # 자체 Codabar 디코더 합성 테스트 (Node 22.6+ 타입 스트리핑 사용)
```

ESM 소스이며 Vite·webpack 같은 번들러에서 쓰는 것을 전제로 합니다.

## 성능 비교

```bash
npm run bench      # 자체 Codabar 디코더와 @zxing/library를 같은 합성 이미지로 비교
```

조건마다 무작위 8자리 Codabar(`A________A`) 100장을 900x60 합성 이미지로 만들어 두 디코더에 똑같이 넣습니다. 시드가 고정이라 매번 같은 결과가 나옵니다.

| 조건 | mobile-barcode | @zxing/library 0.21.3 |
|---|---|---|
| 깨끗한 이미지(기준) | 100% | 100% |
| 같은 행에 테두리나 글자 | 100% | 0% |
| 좁은 여백(가는 막대 3개) | 100% | 100% |
| 작은 모듈 2.5px와 흐림 | 100% | 100% |
| 조명 그라데이션 50% | 100% | 0% |
| 강한 센서 잡음(σ=18) | 100% | 0% |
| 실촬영 유사 종합 | 100% | 0% |

두 디코더 모두 오인식(틀린 값)은 0건입니다. 합성 이미지 결과라서 실제 카메라의 초점, 흔들림, 반사는 반영하지 않습니다.

## 사용법

```ts
import { createBarcodeDecoder, openBackCamera, stripCodabarGuards } from "mobile-barcode";

const video = document.querySelector("video")!;
video.srcObject = await openBackCamera();
await video.play();

const decoder = createBarcodeDecoder({
  formats: ["CODABAR", "CODE_39"],
  aimWidth: 0.88, // 화면에 그리는 조준 상자와 같은 값을 쓸 것
  aimAspect: 3.4,
  codabar: { bodyPattern: /^[0-9]+$/, matchingGuards: true }, // 숫자만·A…A 라벨이면 오인식이 크게 준다
});
await decoder.ready;
console.log("engine:", decoder.engine); // "native" | "fallback"

let running = true;
async function loop() {
  if (!running) return;
  // object-cover로 보여 준다면, 보이는 영역만 읽도록 표시 상자의 가로/세로 비를 넘긴다
  const box = video.getBoundingClientRect();
  const hit = await decoder.decodeVideoFrame(video, box.width / box.height);
  if (hit) {
    running = false;
    console.log(hit.format, stripCodabarGuards(hit.text, hit.format)); // "A12345A" → "12345"
    return;
  }
  requestAnimationFrame(loop);
}
loop();
```

### 조준 상자

디코더는 프레임 전체가 아니라 **화면에 보이는 영역 가운데의 조준 상자**만 읽습니다.

- 너비는 보이는 영역 가로의 `aimWidth` 비율이고, 가로:세로 비는 `aimAspect`입니다.
- 화면에 그리는 조준 상자도 같은 값으로 그려야 사용자가 맞춘 위치와 실제로 읽는 위치가 일치합니다.
- 상자 안에 바코드가 여러 개면 가운데에 가장 가까운 것을 돌려줍니다.

### 자체 Codabar 디코더 옵션 (`CodabarOptions`)

| 옵션 | 기본값 | 설명 |
|---|---|---|
| `rowStep` | `3` | 몇 행마다 한 번 읽을지 |
| `minRows` | `2` | 같은 값을 낸 행이 이 수 이상이어야 인정 |
| `minBodyLength` | `3` | start/stop을 뺀 본문 최소 길이 |
| `bodyPattern` | Codabar 데이터 문자 전체 | 본문 허용 문자. 숫자만 쓰면 `/^[0-9]+$/` 권장 |
| `matchingGuards` | `false` | start/stop 문자가 같아야 인정(A…A 라벨이면 `true` 권장) |

`scanCodabar(lum, width, height, options)`를 직접 호출하면 사진이나 캔버스에서도 쓸 수 있습니다.

## 샘플로 테스트하기

실제 라벨을 휴대폰으로 찍은 Codabar 사진입니다. 구현한 화면을 띄운 뒤 PC 모니터에 이 이미지를 크게 띄우고 휴대폰 카메라로 비춰 보세요. 아래 값이 나오면 정상입니다.

| 샘플 | 기대값 (`text`) | 본문 (`stripCodabarGuards`) |
|---|---|---|
| ![Codabar 14737](https://raw.githubusercontent.com/serpiko-git/mobile-barcode/main/samples/codabar-14737.png) | `A14737A` | `14737` |
| ![Codabar 8874](https://raw.githubusercontent.com/serpiko-git/mobile-barcode/main/samples/codabar-8874.png) | `A8874A` | `8874` |

모니터에 띄울 때는 바코드가 조준 상자 가로의 절반 이상을 채우도록 가까이 대세요. 이미지 파일을 직접 읽어 보려면 휘도 배열로 바꿔 `scanCodabar()`에 넘기면 됩니다.

```ts
import { scanCodabar } from "mobile-barcode";

const img = new Image();
img.src = "samples/codabar-14737.png";
await img.decode();
const canvas = document.createElement("canvas");
canvas.width = img.width;
canvas.height = img.height;
const ctx = canvas.getContext("2d")!;
ctx.drawImage(img, 0, 0);
const { data } = ctx.getImageData(0, 0, img.width, img.height);
const lum = new Uint8ClampedArray(img.width * img.height);
for (let i = 0; i < lum.length; i++) lum[i] = (data[i * 4] + 2 * data[i * 4 + 1] + data[i * 4 + 2]) / 4;
console.log(scanCodabar(lum, img.width, img.height)[0]?.text); // "A14737A"
```

## 결과 값

- `format`: `"CODABAR"` 또는 `"CODE_39"`
- `text`: 원시 값입니다. Codabar는 start/stop 문자(A~D)가 붙어 올 수 있으니 본문만 필요하면 `stripCodabarGuards()`를 쓰세요. Code 39의 `*`는 두 엔진 모두 떼고 줍니다.

## 라이선스

[MIT](LICENSE)
