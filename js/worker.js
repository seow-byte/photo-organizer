// 얼굴 분석 워커: 사진 디코딩 + 촬영일 + 얼굴 검출(YuNet) + 정렬 + 특징 추출(SFace).
// 메인 화면이 멈추지 않도록 별도 스레드에서 돌고, 워커를 여러 개 띄워 병렬 처리한다.
import * as ort from "../vendor/ort/ort.wasm.min.mjs";
import * as exifrModule from "../vendor/exifr.full.esm.mjs";
import { readStamp } from "./stamp.js";

const exifr = exifrModule.default ?? exifrModule;
ort.env.wasm.wasmPaths = new URL("../vendor/ort/", import.meta.url).href; // 엔진(wasm)도 같은 페이지 안의 파일에서
ort.env.wasm.numThreads = 1; // 스레드 대신 워커 여러 개로 병렬화 (SharedArrayBuffer 불필요)
ort.env.logLevel = "error"; // 모델 변환기가 남긴 무해한 경고(Initializer … appears in graph inputs)를 숨김

const MAX_SIDE = 1600; // 얼굴 정렬용으로 사진을 이 크기까지 줄여서 쓴다
const DET_SIDE = 640; // 얼굴 '찾기'는 더 작은 크기로 (빠름)
const MIN_FACE_PX = 48; // 이보다 작은 얼굴(배경 행인 등)은 무시 — 작으면 인식이 부정확
const SCORE_T = 0.85;
const NMS_T = 0.3;
// SFace 정렬 기준점: 오른쪽 눈, 왼쪽 눈, 코, 오른쪽 입꼬리, 왼쪽 입꼬리 (112x112)
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];

let det, rec;
const canvasA = new OffscreenCanvas(1, 1);
const canvasD = new OffscreenCanvas(1, 1);
const canvasT = new OffscreenCanvas(80, 80);

// ── 얼굴 검출 (YuNet) ─────────────────────────────────────
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter);
}

function nms(cands) {
  cands.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const c of cands) if (keep.every((k) => iou(c, k) <= NMS_T)) keep.push(c);
  return keep;
}

async function detect(img, w, h) {
  const padW = DET_SIDE, padH = DET_SIDE, plane = padW * padH; // 이 모델은 640x640 고정 입력
  const x = new Float32Array(3 * plane); // 남는 부분은 0으로 채움
  const px = img.data;
  for (let y = 0; y < h; y++) {
    for (let c = 0; c < w; c++) {
      const i = (y * w + c) * 4, o = y * padW + c;
      x[o] = px[i + 2]; x[plane + o] = px[i + 1]; x[2 * plane + o] = px[i]; // B, G, R (OpenCV 순서)
    }
  }
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, padH, padW]) });
  const cands = [];
  for (const stride of [8, 16, 32]) {
    const cols = padW / stride, rows = padH / stride;
    const cls = out[`cls_${stride}`].data, obj = out[`obj_${stride}`].data;
    const bb = out[`bbox_${stride}`].data, kp = out[`kps_${stride}`].data;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const score = Math.sqrt(clamp01(cls[idx]) * clamp01(obj[idx]));
        if (score < SCORE_T) continue;
        const cx = (c + bb[idx * 4]) * stride, cy = (r + bb[idx * 4 + 1]) * stride;
        const bw = Math.exp(bb[idx * 4 + 2]) * stride, bh = Math.exp(bb[idx * 4 + 3]) * stride;
        const lm = [];
        for (let n = 0; n < 5; n++) lm.push([(kp[idx * 10 + 2 * n] + c) * stride, (kp[idx * 10 + 2 * n + 1] + r) * stride]);
        cands.push({ x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh, score, lm });
      }
    }
  }
  return nms(cands);
}

// ── 정렬 + 특징 추출 (SFace) ──────────────────────────────
/** 눈·코·입 5점을 기준 위치로 옮기는 유사변환(회전+확대+이동)을 최소제곱으로 구한다. */
function similarity(src) {
  const mean = (arr, k) => arr.reduce((s, p) => s + p[k], 0) / arr.length;
  const mx = mean(src, 0), my = mean(src, 1), dx = mean(TEMPLATE, 0), dy = mean(TEMPLATE, 1);
  let na = 0, nb = 0, den = 0;
  for (let i = 0; i < 5; i++) {
    const px = src[i][0] - mx, py = src[i][1] - my, qx = TEMPLATE[i][0] - dx, qy = TEMPLATE[i][1] - dy;
    na += px * qx + py * qy; nb += px * qy - py * qx; den += px * px + py * py;
  }
  return { a: na / den, b: nb / den, mx, my, dx, dy };
}

/** 사진에서 112x112 정렬된 얼굴을 잘라낸다. 반환: RGBA 픽셀, SFace 입력(RGB 평면 float 0~255) */
function alignCrop(img, lm) {
  const { a, b, mx, my, dx, dy } = similarity(lm);
  const n2 = a * a + b * b;
  const S = 112, W = img.width, H = img.height, src = img.data;
  const rgba = new Uint8ClampedArray(S * S * 4), planar = new Float32Array(3 * S * S);
  const px = (x, y, c) => (x < 0 || y < 0 || x >= W || y >= H ? 0 : src[(y * W + x) * 4 + c]);
  for (let v = 0; v < S; v++) {
    for (let u = 0; u < S; u++) {
      const wx = u - dx, wy = v - dy; // 목표 → 원본 (역변환)
      const sx = (a * wx + b * wy) / n2 + mx, sy = (-b * wx + a * wy) / n2 + my;
      const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
      for (let c = 0; c < 3; c++) {
        const val = (px(x0, y0, c) * (1 - fx) + px(x0 + 1, y0, c) * fx) * (1 - fy) + (px(x0, y0 + 1, c) * (1 - fx) + px(x0 + 1, y0 + 1, c) * fx) * fy;
        planar[c * S * S + v * S + u] = val;
        rgba[(v * S + u) * 4 + c] = val;
      }
      rgba[(v * S + u) * 4 + 3] = 255;
    }
  }
  return { rgba, planar };
}

async function embed(planar) {
  const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor("float32", planar, [1, 3, 112, 112]) });
  const v = Float32Array.from(out[rec.outputNames[0]].data);
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) + 1e-9;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

async function thumbBlob(rgba) {
  const big = new OffscreenCanvas(112, 112);
  big.getContext("2d").putImageData(new ImageData(rgba, 112, 112), 0, 0);
  const ctx = canvasT.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(big, 0, 0, 80, 80);
  return canvasT.convertToBlob({ type: "image/jpeg", quality: 0.88 });
}

// ── 중복 사진 지문: 32x32 흑백 축소본. 크기·압축이 달라도 같은 사진이면 거의 같다 ──
const canvasMid = new OffscreenCanvas(128, 128);
const canvasSig = new OffscreenCanvas(32, 32);

function signature(src) {
  const mid = canvasMid.getContext("2d"), sig = canvasSig.getContext("2d", { willReadFrequently: true });
  mid.imageSmoothingQuality = sig.imageSmoothingQuality = "high";
  mid.drawImage(src, 0, 0, 128, 128); // 한 번에 확 줄이면 크기별 차이가 커져서 두 단계로
  sig.drawImage(canvasMid, 0, 0, 32, 32);
  const px = sig.getImageData(0, 0, 32, 32).data;
  const out = new Uint8Array(1024);
  for (let i = 0; i < 1024; i++) out[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  return out;
}

// ── 사진 한 장 ────────────────────────────────────────────
const EXIF_OPTS = { pick: ["DateTimeOriginal", "CreateDate", "ModifyDate"], reviveValues: false, translateValues: false };
const hasDate = (t) => t && (t.DateTimeOriginal || t.CreateDate || t.ModifyDate);

async function readExif(file) {
  try {
    const t = await exifr.parse(file, EXIF_OPTS);
    if (hasDate(t)) return t;
  } catch { /* 아래 보조 경로로 */ }
  if (!/\.(heic|heif)$/i.test(file.name)) return null;
  // 일부 HEIC는 표준과 조금 달라 exifr이 못 읽는다 → 파일 안에서 EXIF(TIFF 머리글)를 직접 찾아 읽는다
  const buf = new Uint8Array(await file.arrayBuffer());
  for (let i = 0, tries = 0; i < buf.length - 8 && tries < 8; i++) {
    const mm = buf[i] === 0x4d && buf[i + 1] === 0x4d && buf[i + 2] === 0 && buf[i + 3] === 0x2a;
    const ii = buf[i] === 0x49 && buf[i + 1] === 0x49 && buf[i + 2] === 0x2a && buf[i + 3] === 0;
    if (!mm && !ii) continue;
    tries++;
    try {
      const t = await exifr.parse(buf.slice(i, i + 65536), EXIF_OPTS);
      if (hasDate(t)) return t;
    } catch { /* 다음 후보 */ }
  }
  return null;
}

/** faces: 얼굴 찾기, sig: 중복 비교용 지문, stamp: 사진 속 날짜 읽기. 셋 다 필요 없으면(날짜별 정리 + 중복 끄기) 사진을 열지 않고 촬영정보만 읽는다. */
async function analyze({ file, image, stamp, faces: wantFaces = true, sig: wantSig = true }) {
  if (wantFaces && !det) throw new Error("얼굴 인식 모델이 준비되지 않았어요");
  const res = { exif: await readExif(file), faces: [], error: "" };
  if (!wantFaces && !wantSig && !stamp) return res;
  try {
    const bmp = await createImageBitmap(image ?? file, { imageOrientation: "from-image" });
    const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const aw = Math.max(1, Math.round(bmp.width * k)), ah = Math.max(1, Math.round(bmp.height * k));
    canvasA.width = aw; canvasA.height = ah;
    const ca = canvasA.getContext("2d", { willReadFrequently: true });
    ca.imageSmoothingQuality = "high";
    ca.drawImage(bmp, 0, 0, aw, ah);
    res.dim = [bmp.width, bmp.height]; // 원본 크기(화질 비교용)
    bmp.close();
    if (wantSig) res.sig = signature(canvasA); // 중복 사진 찾기용 지문
    const full = wantFaces || stamp ? ca.getImageData(0, 0, aw, ah) : null;
    if (stamp) { // 사진 속에 찍힌 날짜(필름 카메라 날짜 인쇄 등)
      try { const r = readStamp(full); if (r) res.stamp = { y: r.y, m: r.m, d: r.d, raw: r.raw }; } catch { /* 못 읽으면 다른 날짜를 쓴다 */ }
    }

    if (!wantFaces) return res; // 날짜별 정리: 얼굴은 찾지 않는다
    const ds = Math.min(1, DET_SIDE / Math.max(aw, ah));
    const dw = Math.max(1, Math.round(aw * ds)), dh = Math.max(1, Math.round(ah * ds));
    canvasD.width = dw; canvasD.height = dh;
    const cd = canvasD.getContext("2d", { willReadFrequently: true });
    cd.imageSmoothingQuality = "high";
    cd.drawImage(canvasA, 0, 0, dw, dh);
    const faces = await detect(cd.getImageData(0, 0, dw, dh), dw, dh);

    for (const f of faces) {
      const w = f.w / ds, h = f.h / ds;
      if (w < MIN_FACE_PX || h < MIN_FACE_PX) continue;
      const lm = f.lm.map(([x, y]) => [x / ds, y / ds]);
      const { rgba, planar } = alignCrop(full, lm);
      res.faces.push({ emb: await embed(planar), thumb: await thumbBlob(rgba), quality: f.score * Math.min(w, h), box: [f.x / ds, f.y / ds, w, h, f.score], lm });
    }
  } catch (e) {
    res.error = `${e?.name ?? "Error"}: ${e?.message ?? e}`;
  }
  return res;
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "init") {
      const opts = { executionProviders: ["wasm"], graphOptimizationLevel: "all", logSeverityLevel: 3 };
      if (data.det && data.rec) [det, rec] = await Promise.all([ort.InferenceSession.create(data.det, opts), ort.InferenceSession.create(data.rec, opts)]);
      self.postMessage({ type: "ready" }); // 날짜별 정리는 모델 없이 시작한다
    } else if (data.type === "job") {
      self.postMessage({ type: "result", id: data.id, ...(await analyze(data)) });
    }
  } catch (e) {
    self.postMessage({ type: "fatal", id: data.id, error: `${e?.name}: ${e?.message ?? e}` });
  }
};
