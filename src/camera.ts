/**
 * 모바일 카메라 열기 도우미.
 *
 * 브라우저는 권한을 받기 전엔 `enumerateDevices()`의 label을 비워서 돌려준다. 그래서 먼저
 * 짧게 스트림을 열었다 닫아 권한을 받고, 그다음 후면 카메라를 label로 골라낸다.
 */

/** 권한 팝업을 미리 띄워 둔다. 이후 enumerateDevices()가 label을 채워 준다. */
export async function warmUpCameraPermission(): Promise<void> {
  if (!navigator.mediaDevices?.getUserMedia) return;
  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" } },
    });
  } catch {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: true,
    });
  } finally {
    stream?.getTracks().forEach((t) => t.stop());
  }
}

/** 기기마다 다른 후면 카메라 이름을 잡는다 */
export function isBackCameraLabel(label: string): boolean {
  return /back|rear|environment|후면|뒤|trás|arrière/i.test(label);
}

/**
 * getUserMedia에 차례로 넣어 볼 후보 목록. 앞에서부터 시도해 처음 열리는 것을 쓰면 된다.
 *
 * 해상도를 명시적으로 올린다 — 기본값은 보통 640x480이라 바코드를 조금만 멀리 잡아도
 * 모듈이 뭉갠다. focusMode continuous는 표준 타입에 없어 캐스팅한다.
 */
export async function buildVideoConstraintCandidates(): Promise<MediaStreamConstraints[]> {
  await warmUpCameraPermission();

  const quality: MediaTrackConstraints = {
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    advanced: [{ focusMode: "continuous" }] as unknown as MediaTrackConstraintSet[],
  };

  const list: MediaStreamConstraints[] = [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === "videoinput");
    const back = cams.find((c) => isBackCameraLabel(c.label));
    if (back) list.push({ video: { ...quality, deviceId: { exact: back.deviceId } } });
    for (const cam of cams) {
      if (!back || cam.deviceId !== back.deviceId) {
        list.push({ video: { ...quality, deviceId: { exact: cam.deviceId } } });
      }
    }
  } catch {
    /* 목록 조회 실패 시 facingMode 폴백 */
  }

  list.push(
    { video: { ...quality, facingMode: { ideal: "environment" } } },
    { video: { facingMode: { ideal: "environment" } } },
    { video: true },
  );
  return list;
}

/** 후보를 차례로 시도해 처음 열리는 스트림을 돌려준다 */
export async function openBackCamera(): Promise<MediaStream> {
  let lastError: unknown = null;
  for (const constraints of await buildVideoConstraintCandidates()) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: false, ...constraints });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("카메라를 열 수 없습니다.");
}
