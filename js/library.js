// 기억(IndexedDB): 사람들(이름·얼굴 중심), 이미 정리한 사진 목록, 폴더 핸들.
// 이 브라우저 안에만 저장되며 서버로 나가지 않는다. 저장이 막힌 환경(시크릿 창 등)에서는 기억 없이 동작한다.
import { bestFace } from "./core.js";

const DB_NAME = "photo-sorter-library";
const DIM = 128;
let dbPromise;

const db = () => (dbPromise ??= new Promise((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore("people", { keyPath: "id" });
    req.result.createObjectStore("files"); // key: 사진 경로
    req.result.createObjectStore("meta"); // key: 이름
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
}));

/** 한 트랜잭션 안에서 fn(stores)을 실행하고 끝날 때까지 기다린다 */
async function tx(names, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(names, mode);
    fn(...names.map((n) => t.objectStore(n)));
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
  });
}

export async function loadLibrary() {
  const lib = { people: [], files: new Map(), meta: {}, persistent: true };
  try {
    await tx(["people", "files", "meta"], "readonly", (people, files, meta) => {
      people.getAll().onsuccess = (e) => { lib.people = e.target.result.sort((a, b) => a.id - b.id); };
      files.openCursor().onsuccess = (e) => { const c = e.target.result; if (c) { lib.files.set(c.key, c.value); c.continue(); } };
      meta.openCursor().onsuccess = (e) => { const c = e.target.result; if (c) { lib.meta[c.key] = c.value; c.continue(); } };
    });
  } catch {
    lib.persistent = false;
  }
  lib.meta.lastId ??= lib.people.reduce((m, p) => Math.max(m, p.id), 0);
  lib.meta.nextIndex ??= lib.people.length + 1; // 다음 '인물NN' 번호
  return lib;
}

const timeout = (ms) => new Promise((resolve) => setTimeout(() => resolve("timeout"), ms));
// 저장소가 막히거나 응답이 없는 환경(시크릿 창, 호스팅 페이지의 샌드박스 등)에서도 앱은 기억 없이 계속 동작해야 한다
const safe = async (fn) => {
  try {
    if ((await Promise.race([fn(), timeout(4000)])) === "timeout") console.warn("기억 저장 응답 없음");
  } catch (e) { console.warn("기억 저장 실패", e); }
};

export const emptyLibrary = () => ({ people: [], files: new Map(), meta: { lastId: 0, nextIndex: 1 }, persistent: false });

/** 기억을 읽는다. 3초 안에 못 읽으면 빈 기억으로 시작한다. */
export async function openLibrary() {
  const lib = await Promise.race([loadLibrary().catch(() => null), timeout(3000)]);
  return lib && lib !== "timeout" ? lib : emptyLibrary();
}

export const saveMeta = (lib, key, value) => {
  lib.meta[key] = value;
  return safe(() => tx(["meta"], "readwrite", (m) => m.put(value, key)));
};

export const savePeople = (lib, people = lib.people) =>
  safe(() => tx(["people"], "readwrite", (p) => people.forEach((x) => p.put(x))));

/** records: [[경로, 기록], …] */
export function saveFiles(lib, records) {
  for (const [k, v] of records) lib.files.set(k, v);
  return safe(() => tx(["files"], "readwrite", (f) => records.forEach(([k, v]) => f.put(v, k))));
}

export async function clearFiles(lib) {
  lib.files.clear();
  await safe(() => tx(["files"], "readwrite", (f) => f.clear()));
}

/** 사람·정리 기록·폴더 기억을 모두 지운다 */
export async function forgetAll(lib) {
  lib.people = [];
  lib.files.clear();
  lib.meta = { lastId: 0, nextIndex: 1 };
  await safe(() => tx(["people", "files", "meta"], "readwrite", (p, f, m) => { p.clear(); f.clear(); m.clear(); }));
}

// ── 사람 기억 다루기 ──────────────────────────────────────
/** 기억된 사람들의 중심 벡터(단위벡터) k개 */
export function centroidsOf(people) {
  const out = new Float32Array(people.length * DIM);
  people.forEach((p, i) => {
    let n = 0;
    for (let t = 0; t < DIM; t++) n += p.sum[t] * p.sum[t];
    n = Math.sqrt(n) + 1e-9;
    for (let t = 0; t < DIM; t++) out[i * DIM + t] = p.sum[t] / n;
  });
  return out;
}

const keyOf = (e) => [...e.path, e.name].join("/");
export { keyOf };

/** 이번 묶음의 결과를 기억에 반영: 새 사람을 만들고, 아는 사람은 얼굴 중심과 사진 수를 갱신한다.
 *  b: {knownCount, folders: Map(g→폴더), created, personPhotos, facePerson, sim, emb, n, thumbs, quality}
 *  반환: {created: 새로 만든 사람 수, people: 바뀐 사람들} */
export function commitPeople(lib, b) {
  const byFolder = new Map(lib.people.map((p) => [p.folder.toLowerCase(), p]));
  const personOfGroup = new Map();
  const changed = new Set();
  let created = 0;
  for (const [g, folder] of b.folders) {
    let person = byFolder.get(folder.toLowerCase());
    if (!person) {
      const info = b.created.find((c) => c.g === g);
      const face = bestFace(b.facePerson, b.quality, g);
      person = {
        id: ++lib.meta.lastId, name: info?.custom ? folder : null, folder, sum: new Float32Array(DIM), count: 0, photos: 0,
        thumb: face >= 0 ? b.thumbs[face] : null, createdAt: Date.now(),
      };
      lib.people.push(person);
      byFolder.set(folder.toLowerCase(), person);
      if (!info?.custom) lib.meta.nextIndex++;
      created++;
    }
    personOfGroup.set(g, person);
    changed.add(person);
    if (!b.noCount) person.photos += b.personPhotos[g].size; // ZIP으로 받은 경우엔 정리된 폴더가 남지 않으니 사진 수를 올리지 않는다
  }
  for (let f = 0; f < b.n; f++) {
    const g = b.facePerson[f], person = personOfGroup.get(g);
    if (!person) continue;
    if (b.okPhotos && !b.okPhotos.has(b.facePhoto[f])) continue; // 아직 폴더에 정리되지 않은 사진(실패·중지)의 얼굴은 다음에 다시 처리할 때 반영한다
    if (g < b.knownCount && b.sim[f] < 0.45) continue; // 아는 사람과 애매하게 닮은 얼굴은 중심을 흐리지 않게 반영하지 않는다
    for (let t = 0; t < DIM; t++) person.sum[t] += b.emb[f * DIM + t];
    person.count++;
  }
  return { created, people: [...changed] };
}

/** 이 사진의 얼굴이 이미 저장된 사람의 사진 수·얼굴 중심에 반영됐는지 (날짜별로 다시 정리한 뒤 사람별로 돌아왔을 때 두 번 세지 않으려고) */
export const wasCounted = (r) => !!r && (r.counted ?? (r.by ?? "person") === "person");

/** 정리한 사진 목록 기록. 같은 경로가 다시 오면 건너뛰는 데 쓰고, 남긴 사진의 지문은 다음에 중복 비교하는 데 쓴다. */
export function fileRecords(entries, photos, okIdx, by = "person", prevFiles = null) {
  const ok = okIdx ? new Set(okIdx) : null; // 복사·이동에 실패한 사진은 기록하지 않아서 다음에 다시 시도한다
  return entries.flatMap((e, i) => {
    if (ok && !ok.has(i)) return [];
    const p = photos[i], kept = p.dupOf == null && !p.error;
    return [[keyOf(e), { size: e.size, mtime: e.lastModified, w: p.w, h: p.h, bytes: p.bytes, kept, sig: kept ? p.sig : null, by, counted: by === "person" || wasCounted(prevFiles?.get(keyOf(e))) }]]; // by: 사람별/날짜별 중 어느 방식으로 정리했는지, counted: 사람 정보에 반영됐는지
  });
}

/** 사람 한 명을 기억에서 지운다 (다른 사람과 합칠 때) */
export function deletePerson(lib, person) {
  lib.people = lib.people.filter((p) => p !== person);
  return safe(() => tx(["people"], "readwrite", (p) => p.delete(person.id)));
}
