// 워커 풀: 모델을 한 번만 내려받아 워커 여러 개에 나눠 주고, 사진을 병렬로 분석시킨다.

// 모델 파일(OpenCV Zoo의 YuNet·SFace ONNX). 호스팅 환경의 파일당 크기 제한(32MiB)을 넘는 SFace는 두 조각으로 나눠 두었고, 읽을 때 이어 붙인다.
const MODELS = {
  det: ["../models/yunet.bin"],
  rec: ["../models/sface-1.bin", "../models/sface-2.bin"],
};

async function fetchOne(url, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`모델을 불러오지 못했어요 (${res.status})`);
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onBytes?.(value.length);
  }
  const out = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

async function fetchBytes(paths, onBytes) {
  const parts = [];
  for (const rel of paths) parts.push(await fetchOne(new URL(rel, import.meta.url), onBytes));
  if (parts.length === 1) return parts[0].buffer;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out.buffer;
}

const MODEL_TOTAL = 232589 + 38696353; // 진행률 계산용(두 모델의 전체 크기)

export class Pool {
  constructor(size = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) >> 1))) {
    this.size = size;
    this.workers = [];
    this.ready = false;
    this.faces = false; // 얼굴 모델이 워커에 올라가 있는지
  }

  /** onProgress(0~1): 모델 내려받기 + 워커 준비. faces=false(날짜별 정리)면 얼굴 모델(약 39MB)을 내려받지 않는다.
   *  나중에 faces=true로 다시 부르면 그때 모델을 받아 같은 워커에 넣는다. */
  async init(onProgress, faces = true) {
    const needModels = faces && !this.faces;
    if (this.ready && !needModels) return;
    let got = 0, det = null, rec = null;
    const report = (n) => { got += n; onProgress?.(0.9 * Math.min(1, got / MODEL_TOTAL)); };
    if (needModels) [det, rec] = await Promise.all(["det", "rec"].map((k) => fetchBytes(MODELS[k], report)));
    if (!this.workers.length) this.workers = Array.from({ length: this.size }, () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }));
    let ready = 0;
    await Promise.all(this.workers.map((w) => new Promise((resolve, reject) => {
      w.onmessage = ({ data }) => {
        if (data.type === "ready") { onProgress?.(0.9 + 0.1 * ++ready / this.size); resolve(); }
        else if (data.type === "fatal") reject(new Error(data.error));
      };
      w.onerror = (e) => reject(new Error(e.message || "워커를 시작하지 못했어요"));
      w.postMessage({ type: "init", det: det?.slice(0), rec: rec?.slice(0) });
    })));
    this.ready = true;
    if (needModels) this.faces = true;
  }

  /** 사진 한 장을 분석. 반환: {exif, faces:[{emb,thumb,quality}], error} */
  _run(worker, job) {
    return new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.type === "result") resolve(data);
        else if (data.type === "fatal") reject(new Error(data.error));
      };
      worker.onerror = (e) => reject(new Error(e.message || "분석 중 오류"));
      worker.postMessage({ type: "job", id: 0, ...job });
    });
  }

  /** items를 워커 수만큼 동시에 처리. getJob(item) → {file, image?}, onResult(index, result). shouldStop()이 true면 새 작업을 멈춘다. */
  async mapAll(items, getJob, onResult, shouldStop) {
    let next = 0;
    await Promise.all(this.workers.map(async (w) => {
      while (!shouldStop() && next < items.length) {
        const i = next++;
        let res;
        try {
          res = await this._run(w, await getJob(items[i]));
        } catch (e) {
          res = { exif: null, faces: [], error: String(e.message ?? e) };
        }
        onResult(i, res);
      }
    }));
  }

  terminate() {
    this.workers.forEach((w) => w.terminate());
    this.workers = [];
    this.ready = false;
    this.faces = false;
  }
}
