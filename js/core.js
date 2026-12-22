// 순수 로직: 날짜 인식 · 사람 묶기 · 폴더 계획. (DOM/파일시스템에 의존하지 않아 Node에서도 테스트 가능)

export const OUT_NAME = "정리된 사진";
export const NO_FACE = "얼굴없음";
export const OTHERS = "기타인물";
export const UNREADABLE = "열수없음";
export const NO_DATE = "날짜미상";
export const DUPLICATE = "중복"; // 같은 사진이 여러 장일 때, 화질이 가장 좋은 한 장을 뺀 나머지
export const SOLO = "독사진"; // 인물 폴더 안: 그 사람 혼자 나온 사진
export const TOGETHER = "같이"; // 인물 폴더 안: 다른 사람과 함께 나온 사진
export const IMAGE_EXT = /\.(jpe?g|jpe|png|heic|heif|webp|bmp|tiff?)$/i;

// 코사인 유사도 기준. 서로 다른 사람이 섞이는 것보다 한 사람이 둘로 나뉘는 쪽이 고치기 쉬워서(같은 이름을 적으면 합쳐짐) 조금 엄격하게.
export const ASSIGN_T = 0.4; // 얼굴 → 기존 인물에 넣는 기준
export const MERGE_T = 0.5; // 인물 ↔ 인물을 하나로 합치는 기준
const MIN_YEAR = 1990; // 촬영정보·파일명·수정일의 하한(카메라 시계가 초기화된 1970·1980년대 값을 걸러낸다)
const STAMP_MIN_YEAR = 1975; // 사진 속 날짜는 필름 카메라 시절(stamp.js와 같은 하한)까지 인정
const DIM = 128;

// ── 날짜 인식 ─────────────────────────────────────────────
const FILENAME_DATE = /(?<!\d)((?:19|20)\d\d)[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?!\d)/;
const EXIF_DATE = /(\d{4})\D(\d{2})\D(\d{2})/;

function ymd(y, m, d, minYear = MIN_YEAR) {
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null; // 2월 31일 같은 값
  if (y < minYear || y > new Date().getFullYear() + 1) return null;
  return { y, m, d };
}

function fromExif(exif) {
  for (const raw of [exif?.DateTimeOriginal, exif?.CreateDate, exif?.ModifyDate]) {
    const m = EXIF_DATE.exec(String(raw ?? ""));
    if (m) {
      const r = ymd(+m[1], +m[2], +m[3]);
      if (r) return r;
    }
  }
  return null;
}

function fromFilename(name) {
  const stem = name.replace(/\.[^.]*$/, "");
  const m = FILENAME_DATE.exec(stem);
  if (m) {
    const r = ymd(+m[1], +m[2], +m[3]);
    if (r) return r;
  }
  if (/^\d+$/.test(stem) && (stem.length === 10 || stem.length === 13)) {
    // 카카오톡 등의 1681526400000 형태
    const dt = new Date(stem.length === 13 ? +stem : +stem * 1000);
    return ymd(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
  }
  return null;
}

/** 사진 속에 찍힌 날짜 → 촬영정보(EXIF) → 파일명 → 파일 수정일 순서로 날짜를 정한다. source: stamp | exif | filename | modified | none
 *  (옛 필름 사진을 스캔하면 EXIF는 스캔한 날인 경우가 많아서, 사진 속에 날짜가 읽히면 그 날짜를 가장 먼저 쓴다) */
export function resolveDate(name, lastModified, exif, stamp) {
  let d = stamp ? ymd(stamp.y, stamp.m, stamp.d, STAMP_MIN_YEAR) : null;
  if (d) return { date: d, source: "stamp" };
  d = fromExif(exif);
  if (d) return { date: d, source: "exif" };
  d = fromFilename(name);
  if (d) return { date: d, source: "filename" };
  if (lastModified) {
    const dt = new Date(lastModified);
    d = ymd(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
    if (d) return { date: d, source: "modified" };
  }
  return { date: null, source: "none" };
}

// ── 사람 묶기 ─────────────────────────────────────────────
const tick = () => new Promise((r) => setTimeout(r));

function dot(a, ia, b, ib) {
  let s = 0;
  const oa = ia * DIM, ob = ib * DIM;
  for (let i = 0; i < DIM; i++) s += a[oa + i] * b[ob + i];
  return s;
}

function unitRow(v, i) {
  const o = i * DIM;
  let n = 0;
  for (let j = 0; j < DIM; j++) n += v[o + j] * v[o + j];
  n = Math.sqrt(n) + 1e-9;
  const out = new Float32Array(DIM);
  for (let j = 0; j < DIM; j++) out[j] = v[o + j] / n;
  return out;
}

/** 얼굴 특징벡터(정규화된 128차원) → 사람 번호.
 *  (1) 품질 좋은 얼굴부터 가장 닮은 사람에 넣고 없으면 새 사람 (2) 중심이 아주 닮은 사람끼리 합치기 (3) 전체 재배정 */
export async function clusterEmbeddings(emb, quality, n) {
  if (n === 0) return new Int32Array(0);
  let labels = new Int32Array(n).fill(-1);
  let sums = new Float32Array(n * DIM);
  const cents = new Float32Array(n * DIM);
  let k = 0;
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => quality[b] - quality[a]);

  let count = 0;
  for (const i of order) {
    let best = -1, bs = -2;
    for (let j = 0; j < k; j++) {
      const s = dot(cents, j, emb, i);
      if (s > bs) { bs = s; best = j; }
    }
    if (k && bs >= ASSIGN_T) {
      labels[i] = best;
      for (let t = 0; t < DIM; t++) sums[best * DIM + t] += emb[i * DIM + t];
      cents.set(unitRow(sums, best), best * DIM);
    } else {
      labels[i] = k;
      for (let t = 0; t < DIM; t++) { sums[k * DIM + t] = emb[i * DIM + t]; cents[k * DIM + t] = emb[i * DIM + t]; }
      k++;
    }
    if (++count % 100 === 0) await tick();
  }

  for (let round = 0; round < 3; round++) {
    const c = new Float32Array(k * DIM);
    for (let i = 0; i < k; i++) c.set(unitRow(sums, i), i * DIM);
    const parent = Array.from({ length: k }, (_, i) => i);
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    let merged = false;
    for (let a = 0; a < k; a++) {
      for (let b = a + 1; b < k; b++) {
        if (dot(c, a, c, b) >= MERGE_T) {
          const ra = find(a), rb = find(b);
          if (ra !== rb) { parent[rb] = ra; merged = true; }
        }
      }
      if (a % 50 === 0) await tick();
    }
    if (!merged) break;
    const remap = new Map();
    const roots = parent.map((_, i) => find(i));
    roots.forEach((r) => { if (!remap.has(r)) remap.set(r, remap.size); });
    labels = labels.map((l) => remap.get(roots[l]));
    k = remap.size;
    sums = new Float32Array(k * DIM);
    for (let i = 0; i < n; i++) for (let t = 0; t < DIM; t++) sums[labels[i] * DIM + t] += emb[i * DIM + t];
  }

  const c = new Float32Array(k * DIM);
  for (let i = 0; i < k; i++) c.set(unitRow(sums, i), i * DIM);
  const out = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let best = 0, bs = -2;
    for (let j = 0; j < k; j++) {
      const s = dot(c, j, emb, i);
      if (s > bs) { bs = s; best = j; }
    }
    out[i] = best;
    if (i % 200 === 0) await tick();
  }
  return out;
}

/** photos: [{faceIds:[]}], 얼굴 배열(facePhoto, quality, labels) → 사람 번호를 '사진 많이 나온 순'으로 다시 매긴다 */
export function buildPeople(photos, facePhoto, quality, labels) {
  const groups = new Map();
  labels.forEach((lab, f) => {
    if (!groups.has(lab)) groups.set(lab, new Set());
    groups.get(lab).add(facePhoto[f]);
  });
  const order = [...groups.keys()].sort((a, b) => groups.get(b).size - groups.get(a).size || a - b);
  const remap = new Map(order.map((g, i) => [g, i]));
  const facePerson = Int32Array.from(labels, (l) => remap.get(l));
  const personPhotos = order.map((g) => groups.get(g));
  return { facePerson, personPhotos };
}

export function bestFace(facePerson, quality, person) {
  let best = -1;
  for (let f = 0; f < facePerson.length; f++) {
    if (facePerson[f] === person && (best < 0 || quality[f] > quality[best])) best = f;
  }
  return best;
}

// ── 폴더 계획 ─────────────────────────────────────────────
export const peopleOver = (personPhotos, minPhotos) =>
  personPhotos.map((s, i) => [i, s.size]).filter(([, n]) => n >= minPhotos).map(([i]) => i);

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i; // Windows가 폴더·파일 이름으로 못 쓰게 막는 이름
export function sanitize(name) {
  const clean = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").trim().replace(/[. ]+$/, "").slice(0, 60);
  return RESERVED.test(clean) ? clean.replace(/^[^.]*/, "$&_") : clean; // CON → CON_, con.x → con_.x
}

/** 사람 번호 → 폴더 이름. 같은 이름을 적은 사람들은 같은 폴더로 합쳐진다. */
export function personFolders(personPhotos, names, minPhotos) {
  const people = peopleOver(personPhotos, minPhotos);
  const width = Math.max(2, String(people.length).length);
  const spelling = new Map();
  const out = new Map();
  people.forEach((p, i) => {
    const name = sanitize(names?.[p] ?? "") || `인물${String(i + 1).padStart(width, "0")}`;
    const key = name.toLowerCase();
    if (!spelling.has(key)) spelling.set(key, name);
    out.set(p, spelling.get(key));
  });
  return out;
}

/** 날짜 폴더 이름. unit: year(2023) | month(2023-05) | day(2023-05-03) */
export function dateFolder(d, unit = "year") {
  const p2 = (n) => String(n).padStart(2, "0");
  return unit === "day" ? `${d.y}-${p2(d.m)}-${p2(d.d)}` : unit === "month" ? `${d.y}-${p2(d.m)}` : String(d.y);
}

/** 사진마다 들어갈 폴더(경로 조각 배열의 배열).
 *  인물 폴더가 만들어지는 사람이 한 명뿐이면 [이름, '독사진', 연도], 둘 이상이면 각자의 [이름, '같이', 연도].
 *  (배경의 행인처럼 폴더가 없는 사람은 세지 않고, 같은 이름으로 합친 사람은 한 명으로 센다) */
export function destinations(photos, facePerson, folders, unit = "year") {
  return photos.map((ph) => {
    if (ph.dupOf != null) return [[DUPLICATE]];
    const year = ph.date ? dateFolder(ph.date, unit) : NO_DATE;
    if (!ph.faceIds.length) return [[ph.error ? UNREADABLE : NO_FACE, year]];
    const names = new Set();
    for (const f of ph.faceIds) if (folders.has(facePerson[f])) names.add(folders.get(facePerson[f]));
    if (!names.size) return [[OTHERS, year]];
    const kind = names.size === 1 ? SOLO : TOGETHER;
    return [...names].sort().map((n) => [n, kind, year]);
  });
}

/** 날짜별 정리: 사람은 보지 않고 날짜 폴더 하나에만 넣는다. 중복·열 수 없는 파일은 각자의 폴더로. */
export function destinationsByDate(photos, unit = "year") {
  return photos.map((ph) => {
    if (ph.dupOf != null) return [[DUPLICATE]];
    // 사진을 열지 못했어도(예: 브라우저가 못 여는 TIFF) 촬영정보·파일명에서 날짜를 읽었으면 그 날짜 폴더로 — 중복 찾기를 켜고 끄는 것과 상관없이 같은 곳에 간다
    if (ph.error && (!ph.date || ph.dateSource === "modified" || ph.dateSource === "none")) return [[UNREADABLE]];
    return [[ph.date ? dateFolder(ph.date, unit) : NO_DATE]];
  });
}

// ── 정리 공통(폴더/ZIP 둘 다 사용) ────────────────────────
export function makePlan({ photos, facePerson, personPhotos, names, minPhotos }) {
  const folders = personFolders(personPhotos, names, minPhotos);
  return { folders, dests: destinations(photos, facePerson, folders) };
}

export function newResult(photos, folders) {
  return {
    done: 0, skipped: 0, failed: 0, photos: photos.length, people: new Set(folders.values()).size,
    byTop: {}, dateSources: {}, kinds: { [SOLO]: 0, [TOGETHER]: 0 }, zips: [], okIdx: [], cancelled: false,
  };
}

/** 사진 한 장을 결과 통계에 반영 (독사진/같이는 사진 수 기준, 폴더별은 저장되는 복사본 수 기준) */
export function tally(res, photo, dests) {
  const lost = photo.error && (!photo.date || photo.dateSource === "modified" || photo.dateSource === "none"); // 열 수 없고 믿을 만한 날짜도 없는 파일
  if (photo.dupOf == null && !lost) res.dateSources[photo.dateSource] = (res.dateSources[photo.dateSource] ?? 0) + 1; // 중복·열 수 없는 파일은 날짜 안내에 세지 않는다
  if (dests[0].length === 3) res.kinds[dests[0][1]]++;
  for (const parts of dests) res.byTop[parts[0]] = (res.byTop[parts[0]] ?? 0) + 1;
}

const SOURCE_LABEL = { stamp: "사진 속 날짜", exif: "촬영정보", filename: "파일명", modified: "파일수정일", none: "없음" };
const dateText = (d) => (d ? `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}` : "");
export const REPORT_NAME = "정리_리포트.csv";
export const REPORT_HEADER = ["원본 경로", "날짜", "날짜 출처", "분류 폴더", "상태", "중복(남긴 사진)", "읽기 오류"];
const pathOf = (e) => [...e.path, e.name].join("/");

export function reportRow(entries, i, photos, dests, status) {
  const photo = photos[i];
  const kept = photo.dupOfPath ?? (photo.dupOf != null ? pathOf(entries[photo.dupOf]) : "");
  return [pathOf(entries[i]), dateText(photo.date), SOURCE_LABEL[photo.dateSource], dests.map((p) => p.join("/")).join(" | "), status, kept, photo.error];
}

/** 엑셀에서 한글이 깨지지 않게 BOM을 붙인 CSV 문자열 */
export function reportCsv(rows, previous = "") {
  const q = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const line = (r) => r.map(q).join(",");
  if (previous.trim()) return "\ufeff" + previous.replace(/^\ufeff/, "").trimEnd() + "\r\n" + rows.map(line).join("\r\n"); // 이전 실행의 기록 뒤에 이어 붙인다
  return "\ufeff" + [REPORT_HEADER, ...rows].map(line).join("\r\n");
}

// ── 중복 사진 찾기 ────────────────────────────────────────
// 같은 사진을 크기를 줄이거나 다시 압축해 저장한 사본도 잡고, 연속 촬영한 비슷한 사진은 잡지 않도록 엄격하게 본다.
// 1) 8x8 평균 해시로 후보를 빠르게 거르고 2) 32x32 흑백 지문의 평균 차이(MAD)로 확인한다.
const HASH_DIST = 12; // 64비트 중 다른 비트 수 상한(후보 거르기용이라 넉넉하게)
// 지문 평균 차이(0~255) 상한. 실제 사진으로 재 보면 같은 사진의 사본(축소·재압축)은 0.3~0.6, 연속 촬영은 10 이상이라 엄격하게 잡았다
const MAD_MAX = 2.5;
const AR_TOL = 1.02; // 가로세로 비율 차이 2% 이내만 비교

function popcount(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** 32x32 지문 → {hi, lo: 64비트 평균 해시, mean, std} */
function describe(sig) {
  const blocks = new Float32Array(64);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) blocks[(y >> 2) * 8 + (x >> 2)] += sig[y * 32 + x] / 16;
  let m = 0;
  for (const b of blocks) m += b / 64;
  let hi = 0, lo = 0;
  for (let i = 0; i < 64; i++) if (blocks[i] > m) { if (i < 32) hi |= 1 << i; else lo |= 1 << (i - 32); }
  let mean = 0, sq = 0;
  for (let i = 0; i < 1024; i++) { mean += sig[i]; sq += sig[i] * sig[i]; }
  mean /= 1024;
  return { hi, lo, mean, std: Math.sqrt(Math.max(0, sq / 1024 - mean * mean)) };
}

/** a가 b보다 화질이 좋은가: 해상도 → 파일 크기 → 촬영정보 유무 → (완전히 같은 파일이면) 더 오래된 것 → 더 짧은 이름 → 앞선 순서 */
function better(a, b, i, j) {
  const pa = (a.w || 0) * (a.h || 0), pb = (b.w || 0) * (b.h || 0);
  if (pa !== pb) return pa > pb;
  if ((a.bytes || 0) !== (b.bytes || 0)) return (a.bytes || 0) > (b.bytes || 0);
  const ea = a.dateSource === "exif", eb = b.dateSource === "exif";
  if (ea !== eb) return ea;
  if ((a.mtime || 0) !== (b.mtime || 0)) return (a.mtime || Infinity) < (b.mtime || Infinity);
  if ((a.nameLen || 0) !== (b.nameLen || 0)) return (a.nameLen || 0) < (b.nameLen || 0);
  return i < j;
}

/** 두 사진이 같은 사진(크기·압축만 다른 사본 포함)인가 */
function sameImage(pa, pb, A, B) {
  // 거의 단색인 사진(흰 화면 캡처 등)은 지문으로는 서로 구분이 안 된다 → 파일이 똑같을 때만 중복으로 본다
  if (Math.min(A.std, B.std) < 4) {
    if (pa.w !== pb.w || pa.h !== pb.h || pa.bytes !== pb.bytes) return false;
    for (let k = 0; k < 1024; k++) if (pa.sig[k] !== pb.sig[k]) return false;
    return true;
  }
  const d = A.mean - B.mean;
  if (Math.abs(d) > 25) return false; // 밝기가 크게 다르면 다른 사진
  // 대비가 낮을수록 더 엄격하게
  const limit = Math.max(1, Math.min(MAD_MAX, 0.06 * Math.min(A.std, B.std)));
  let sum = 0;
  for (let k = 0; k < 1024 && sum <= limit * 1024; k++) sum += Math.abs(pa.sig[k] - pb.sig[k] - d);
  return sum / 1024 <= limit;
}

const DATE_RANK = { stamp: 3, exif: 2 }; // 중복본끼리 날짜를 주고받을 때의 믿을 만한 정도(파일명·수정일은 주고받지 않는다)

/** 같은 사진 묶음마다 화질 가장 좋은 한 장만 남기고 나머지에 dupOf(남긴 사진 번호)를 표시한다. 반환: 중복으로 표시한 장수.
 *  locked: 앞쪽 locked장은 이전에 이미 정리해 둔 사진이다. 중복으로 빼지 않고, 같은 묶음에 있으면 새 사진 쪽이 중복이 된다. */
export async function markDuplicates(photos, locked = 0) {
  const ids = [];
  const info = new Map();
  photos.forEach((p, i) => {
    if (p.sig && p.w && p.h) { ids.push(i); info.set(i, { ...describe(p.sig), ar: p.w / p.h }); }
  });
  ids.sort((a, b) => info.get(a).ar - info.get(b).ar);

  const parent = new Map(ids.map((i) => [i, i]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (let a = 0; a < ids.length; a++) {
    const i = ids[a], A = info.get(i);
    for (let b = a + 1; b < ids.length; b++) {
      const j = ids[b], B = info.get(j);
      if (B.ar > A.ar * AR_TOL) break; // 비율 순으로 정렬돼 있어서 여기서 끝
      if (popcount(A.hi ^ B.hi) + popcount(A.lo ^ B.lo) > HASH_DIST) continue;
      if (sameImage(photos[i], photos[j], A, B)) {
        const ri = find(i), rj = find(j);
        if (ri !== rj) parent.set(rj, ri);
      }
    }
    if (a % 200 === 0) await tick();
  }

  const groups = new Map();
  for (const i of ids) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(i);
  }
  let dups = 0;
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const pool = g.some((i) => i < locked) ? g.filter((i) => i < locked) : g;
    const best = pool.reduce((x, y) => (better(photos[y], photos[x], y, x) ? y : x));
    // 남긴 사진보다 믿을 만한 날짜(사진 속 날짜 > 촬영정보)를 가진 중복본이 있으면 그 날짜를 가져온다. 이미 더 믿을 만한 날짜가 있으면 건드리지 않는다.
    const rank = (i) => DATE_RANK[photos[i].dateSource] ?? 0;
    const top = g.reduce((x, y) => (rank(y) > rank(x) ? y : x));
    if (best >= locked && rank(top) > rank(best)) {
      photos[best].date = photos[top].date;
      photos[best].dateSource = photos[top].dateSource;
    }
    for (const i of g) if (i !== best && i >= locked) { photos[i].dupOf = best; dups++; }
  }
  return dups;
}

// ── 기억된 사람 · AI 자동 병합 ────────────────────────────
// 같은 사진에 함께 찍힌 두 얼굴은 같은 사람일 수 없다(cannot-link). 이 단서가 있으면, 사람이 "같은 이름을 적어서" 합쳐 주던
// 애매한 구간의 사람들도 안전하게 알아서 합칠 수 있다. 기준은 OpenCV가 권장하는 '같은 사람' 유사도(0.363)를 따랐다.
export const AUTO_MERGE_T = 0.363;
const AUTO_MERGE_BIG_T = 0.42; // 사진이 4장 이상인 두 사람끼리는 더 엄격하게

/** 기억된 사람(중심 벡터 k개, 단위벡터)과 얼굴 n개를 비교. label: 가장 닮은 사람(기준 미달이면 -1), sim: 그 유사도 */
export function matchKnown(emb, n, cents, k, thr = ASSIGN_T) {
  const label = new Int32Array(n).fill(-1), sim = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let best = -1, bs = -2;
    for (let j = 0; j < k; j++) {
      const s = dot(cents, j, emb, i);
      if (s > bs) { bs = s; best = j; }
    }
    sim[i] = bs;
    if (bs >= thr) label[i] = best;
  }
  return { label, sim };
}

/** 묶음(labels, 0..k-1) 중 중심이 닮았고 같은 사진에 함께 나온 적이 없는 것들을 합친다. 반환: {labels(다시 0부터), merged: 합쳐진 수} */
export async function autoMerge(labels, facePhoto, emb, n) {
  const k = n ? Math.max(...labels) + 1 : 0;
  const sums = new Float32Array(k * DIM), sets = Array.from({ length: k }, () => new Set());
  for (let f = 0; f < n; f++) {
    const l = labels[f];
    sets[l].add(facePhoto[f]);
    for (let t = 0; t < DIM; t++) sums[l * DIM + t] += emb[f * DIM + t];
  }
  const cents = new Float32Array(k * DIM);
  for (let i = 0; i < k; i++) cents.set(unitRow(sums, i), i * DIM);

  const pairs = [];
  for (let a = 0; a < k; a++) {
    for (let b = a + 1; b < k; b++) {
      const s = dot(cents, a, cents, b);
      if (s < AUTO_MERGE_T) continue;
      if (Math.min(sets[a].size, sets[b].size) >= 4 && s < AUTO_MERGE_BIG_T) continue;
      pairs.push([s, a, b]);
    }
    if (a % 100 === 0) await tick();
  }
  pairs.sort((x, y) => y[0] - x[0]);

  const parent = Array.from({ length: k }, (_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  let merged = 0;
  for (const [, a, b] of pairs) {
    const ra = find(a), rb = find(b);
    if (ra === rb) continue;
    const [big, small] = sets[ra].size >= sets[rb].size ? [ra, rb] : [rb, ra];
    if ([...sets[small]].some((p) => sets[big].has(p))) continue; // 같은 사진에 함께 나왔으면 다른 사람
    for (const p of sets[small]) sets[big].add(p);
    parent[small] = big;
    merged++;
  }
  const remap = new Map();
  const out = new Int32Array(n);
  for (let f = 0; f < n; f++) {
    const r = find(labels[f]);
    if (!remap.has(r)) remap.set(r, remap.size);
    out[f] = remap.get(r);
  }
  return { labels: out, merged };
}

/** 이번에 만든 묶음(g)별 폴더 이름.
 *  - g < knownCount: 기억된 사람 → 항상 그 사람의 폴더
 *  - 그 외(새로 찾은 사람): 사진이 minPhotos장 이상일 때만 폴더를 만든다. 이름을 안 적으면 인물NN(nextIndex부터).
 *  같은 이름을 적은 사람들(기억된 사람의 폴더 이름 포함)은 한 폴더로 합쳐진다.
 *  반환: {folders: Map(g → 폴더 이름), created: [{g, name, custom, mergeInto}]  mergeInto = 기억된 사람의 g (이름이 같아 합쳐진 경우)} */
export function groupFolders({ personPhotos, known, names, minPhotos, nextIndex }) {
  const spelling = new Map(), folders = new Map(), owner = new Map(), created = [];
  known.forEach((p, g) => {
    spelling.set(p.folder.toLowerCase(), p.folder);
    owner.set(p.folder.toLowerCase(), g);
    if (personPhotos[g]?.size) folders.set(g, p.folder);
  });
  let idx = nextIndex;
  for (let g = known.length; g < personPhotos.length; g++) {
    if (personPhotos[g].size < minPhotos) continue;
    const custom = sanitize(names?.[g] ?? "");
    const name = custom || `인물${String(idx++).padStart(2, "0")}`;
    const key = name.toLowerCase();
    if (!spelling.has(key)) spelling.set(key, name);
    folders.set(g, spelling.get(key));
    created.push({ g, name: spelling.get(key), custom: !!custom, mergeInto: owner.get(key) });
    if (!owner.has(key)) owner.set(key, g);
  }
  return { folders, created };
}

/** 묶음 번호를 '사진이 많이 나온 순'으로 다시 매긴다 (인물01이 가장 자주 나온 사람이 되도록) */
export function rankByPhotos(labels, facePhoto) {
  const groups = new Map();
  labels.forEach((l, f) => {
    if (!groups.has(l)) groups.set(l, new Set());
    groups.get(l).add(facePhoto[f]);
  });
  const order = [...groups.keys()].sort((a, b) => groups.get(b).size - groups.get(a).size || a - b);
  const remap = new Map(order.map((g, i) => [g, i]));
  return Int32Array.from(labels, (l) => remap.get(l));
}
