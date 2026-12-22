// 한 번의 정리 과정 전체: 분석 → 중복 → 사람 찾기(기억 + AI 병합) → (확인) → 정리 → 기억 저장.
// 수동 실행과 자동 감시가 같은 코드를 쓴다. 화면과는 ui 콜백으로만 이어진다.
import * as core from "./core.js";
import * as fsio from "./fsio.js";
import { organizeToZip } from "./zip.js";
import { centroidsOf, commitPeople, fileRecords, keyOf, saveFiles, saveMeta, savePeople, wasCounted } from "./library.js";

let heicTo;
async function toJpeg(blob) {
  heicTo ??= (await import(new URL("../vendor/heic-to.min.js", import.meta.url).href)).heicTo;
  return heicTo({ blob, type: "image/jpeg", quality: 0.9 });
}

const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("시간 초과")), ms))]);

/** 워커에 보낼 작업. HEIC(아이폰): 브라우저가 직접 열 수 있으면 그대로 쓰고, 못 열면 여기서 JPEG로 바꿔 보낸다(날짜는 원본에서 읽음).
 *  변환기가 멈춰도 전체 분석이 기다리지 않도록 시간 제한을 둔다. */
async function getJob(entry, decode = true) {
  const file = await entry.getFile();
  entry.lastModified = file.lastModified;
  entry.size = file.size;
  if (!decode || !/\.(heic|heif)$/i.test(entry.name)) return { file }; // 사진을 열 필요가 없으면(촬영정보만 읽음) HEIC도 변환하지 않는다
  try { (await createImageBitmap(file)).close(); return { file }; } catch { /* 직접 못 열면 변환 */ }
  try { return { file, image: await withTimeout(toJpeg(file), 45_000) }; } catch { return { file }; }
}

const etaText = (sec) => (sec < 60 ? "  ·  1분 미만 남음" : `  ·  약 ${Math.ceil(sec / 60)}분 남음`);
const fmt = (n) => n.toLocaleString("ko-KR");

async function analyze({ pool, entries, ui, stamp, faces, sig }) {
  const photos = new Array(entries.length);
  let done = 0;
  const t0 = performance.now();
  const decode = faces || sig || stamp;
  await pool.mapAll(entries, async (e) => ({ ...(await getJob(e, decode)), stamp, faces, sig }), (i, res) => {
    const e = entries[i];
    const { date, source } = core.resolveDate(e.name, e.lastModified, res.exif, res.stamp);
    photos[i] = {
      date, dateSource: source, error: res.faces.length ? "" : res.error, faceIds: [], faces: res.faces,
      sig: res.sig, w: res.dim?.[0], h: res.dim?.[1], bytes: e.size, mtime: e.lastModified, nameLen: e.name.length,
    };
    done++;
    const sec = (performance.now() - t0) / 1000;
    const eta = done >= 10 && sec > 5 && done < entries.length ? etaText((sec / done) * (entries.length - done)) : "";
    ui.progress({ pct: (done / entries.length) * 100, status: `${fmt(done)} / ${fmt(entries.length)}장${eta}` });
    if (res.faces[0]) ui.face?.(res.faces[0].thumb);
  }, () => ui.cancelled());
  return ui.cancelled() ? null : photos;
}

/** 이전에 정리해 둔 사진(지문이 남은 것)을 앞에 붙여 중복을 비교한다. 이미 정리된 쪽이 항상 남는다. */
async function findDuplicates(photos, lib, entries) {
  const locked = [], paths = [];
  const batch = new Set(entries.map(keyOf)); // 이번에 다시 처리하는 파일(고쳐 저장했거나 같은 이름으로 다시 생긴 것)은 자기 옛 기록과 비교하지 않는다
  for (const [path, rec] of lib.files) if (rec.kept && rec.sig && !batch.has(path)) { locked.push({ sig: rec.sig, w: rec.w, h: rec.h, bytes: rec.bytes, mtime: rec.mtime }); paths.push(path); }
  const count = await core.markDuplicates([...locked, ...photos], locked.length);
  for (const p of photos) {
    if (p.dupOf == null) continue;
    if (p.dupOf < locked.length) { p.dupOfPath = paths[p.dupOf]; p.dupOf = -1; } else p.dupOf -= locked.length;
  }
  return count;
}

/** 얼굴 → 사람. 기억된 사람과 먼저 비교하고, 못 찾은 얼굴만 묶은 뒤 AI가 같은 사람끼리 자동으로 합친다.
 *  묶음 번호: 0..P-1 = 기억된 사람(lib.people 순서), P.. = 이번에 새로 찾은 사람(사진 많은 순) */
async function findPeople(photos, lib) {
  const emb = [], quality = [], thumbs = [], facePhoto = [];
  photos.forEach((p, i) => {
    if (p.dupOf == null) for (const f of p.faces) { p.faceIds.push(emb.length); emb.push(f.emb); quality.push(f.quality); thumbs.push(f.thumb); facePhoto.push(i); }
    delete p.faces;
  });
  const n = emb.length, P = lib.people.length;
  const flat = new Float32Array(n * 128);
  emb.forEach((e, i) => flat.set(e, i * 128));
  const q = Float32Array.from(quality), fp = Int32Array.from(facePhoto);

  const known = P ? core.matchKnown(flat, n, centroidsOf(lib.people), P) : { label: new Int32Array(n).fill(-1), sim: new Float32Array(n) };
  const unknown = [];
  for (let f = 0; f < n; f++) if (known.label[f] < 0) unknown.push(f);
  let merged = 0, uLabels = new Int32Array(0);
  if (unknown.length) {
    const uEmb = new Float32Array(unknown.length * 128);
    unknown.forEach((f, j) => uEmb.set(flat.subarray(f * 128, (f + 1) * 128), j * 128));
    const uQ = Float32Array.from(unknown, (f) => q[f]), uP = Int32Array.from(unknown, (f) => fp[f]);
    const raw = await core.clusterEmbeddings(uEmb, uQ, unknown.length);
    const am = await core.autoMerge(raw, uP, uEmb, unknown.length);
    merged = am.merged;
    uLabels = core.rankByPhotos(am.labels, uP);
  }
  const facePerson = Int32Array.from(known.label);
  unknown.forEach((f, j) => { facePerson[f] = P + uLabels[j]; });
  const groups = P + (uLabels.length ? Math.max(...uLabels) + 1 : 0);
  const personPhotos = Array.from({ length: groups }, () => new Set());
  for (let f = 0; f < n; f++) personPhotos[facePerson[f]].add(fp[f]);
  return { emb: flat, n, quality: q, thumbs, facePerson, facePhoto: fp, personPhotos, sim: known.sim, knownCount: P, merged };
}

/** 날짜별 정리용: 얼굴을 찾지 않으니 사람 정보는 비어 있다 */
function noPeople(photos) {
  photos.forEach((p) => { p.faceIds = []; delete p.faces; });
  return { emb: new Float32Array(0), n: 0, quality: new Float32Array(0), thumbs: [], facePerson: new Int32Array(0), facePhoto: new Int32Array(0), personPhotos: [], sim: new Float32Array(0), knownCount: 0, merged: 0 };
}

/**
 * ui: { progress({stage,pct,status,indet}), face(blob)?, cancelled(), askPeople(view, again)?, askSave(opts)? }
 * auto=true면 askPeople/askSave 없이 끝까지 간다(delivery/dest는 호출한 쪽이 정해 준다: 폴더 복사 또는 ZIP).
 * quick=true면 새로 찾은 사람의 폴더 이름만 한 번 묻고(askPeople) 저장 방식은 묻지 않는다.
 * 반환: {cancelled} 또는 {res, delivery, dest, stats}
 */
export async function processEntries({ entries, lib, settings, pool, ui, auto, quick, delivery, dest }) {
  ui.progress({ stage: "사진을 살펴보는 중", pct: 0, status: `0 / ${fmt(entries.length)}장` });
  const byDate = settings.groupBy === "date"; // 날짜별 정리: 사람은 찾지 않는다
  const photos = await analyze({ pool, entries, ui, stamp: settings.stamp, faces: !byDate, sig: settings.dedupe });
  if (!photos) return { cancelled: true };

  let dupCount = 0;
  if (settings.dedupe) {
    ui.progress({ stage: "중복 사진 찾는 중", indet: true, status: "" });
    dupCount = await findDuplicates(photos, lib, entries);
    if (ui.cancelled()) return { cancelled: true };
  }
  if (!byDate) ui.progress({ stage: "같은 사람끼리 묶는 중", indet: true, status: "" });
  const people = byDate ? noPeople(photos) : await findPeople(photos, lib);
  if (ui.cancelled()) return { cancelled: true };
  const minPhotos = settings.min;
  const newGroups = [];
  for (let g = people.knownCount; g < people.personPhotos.length; g++) if (people.personPhotos[g].size >= minPhotos) newGroups.push(g);
  const knownPresent = people.personPhotos.slice(0, people.knownCount).filter((s) => s.size).length;

  let names = {}, choice = { delivery, dest };
  const nameInfo = () => core.groupFolders({ personPhotos: people.personPhotos, known: lib.people, names: {}, minPhotos, nextIndex: lib.meta.nextIndex });
  if (quick && !auto && newGroups.length) {
    names = await ui.askPeople({ groups: newGroups, people, defaults: nameInfo().created, knownPresent, dupCount, quick: true }, false);
    if (names === null) return { cancelled: true }; // 이름 확인 화면에서 취소
  } else if (!auto && !quick) {
    for (let again = false; ; again = true) {
      if (newGroups.length) names = await ui.askPeople({ groups: newGroups, people, defaults: nameInfo().created, knownPresent, dupCount }, again);
      const c = await ui.askSave({ hasPeople: newGroups.length > 0, dupCount });
      if (c === null) return { cancelled: true }; // 저장 방식 화면에서 취소
      if (c !== "back") { choice = c; break; }
    }
  }

  const named = byDate ? { folders: new Map(), created: [] } : core.groupFolders({ personPhotos: people.personPhotos, known: lib.people, names, minPhotos, nextIndex: lib.meta.nextIndex });
  const dests = byDate ? core.destinationsByDate(photos, settings.dateUnit) : core.destinations(photos, people.facePerson, named.folders, settings.dateUnit);
  const plan = { folders: named.folders, dests };
  const common = {
    entries, photos, plan, shouldStop: () => ui.cancelled(),
    onProgress: (d, t) => ui.progress({ pct: (d / t) * 100, status: `${fmt(d)} / ${fmt(t)}장` }),
    onStage: (msg) => ui.progress({ stage: "ZIP 저장", indet: true, status: msg, final: true }), // 이 단계부터는 중지할 수 없다
  };
  const zip = choice.delivery === "zip" || choice.delivery === "zipPerson";
  ui.progress({ stage: zip ? "ZIP 파일을 만드는 중" : "폴더로 정리하는 중", pct: 0, status: `0 / ${fmt(entries.length)}장` });
  const res = zip
    ? await organizeToZip({ ...common, perPerson: choice.delivery === "zipPerson" })
    : await fsio.organizeToFolder({ ...common, dest: choice.dest, outName: core.OUT_NAME, mode: choice.delivery === "move" ? "move" : "copy" });

  // 원본을 옮겼다면, 사진이 모두 빠져나가 빈 하위 폴더는 치운다
  if (choice.delivery === "move" && res.okIdx.length) {
    try { res.prunedDirs = await fsio.pruneEmpty(choice.dest, res.okIdx.map((i) => entries[i].path)); } catch { /* 정리 못 해도 사진 이동에는 영향 없음 */ }
  }
  const stats = { dupCount, merged: people.merged, newPeople: 0, knownPresent };
  // 폴더로 정리하다가 중지했어도, 이미 폴더에 들어간 사진이 있으면 그만큼은 저장해 둔다
  // (안 그러면 다음 실행에서 새 사람 번호가 겹치고, 정리해 둔 사진을 또 처리한다)
  const wrote = !zip && res.okIdx.length > 0;
  if (!res.cancelled || wrote) {
    // 저장된 정보에 반영: 사람(이름·얼굴 중심), 그리고 폴더로 정리한 경우엔 정리한 사진 목록
    const okSet = new Set(res.okIdx);
    // 날짜별로 정리해 둔 사진을 사람별로 다시 정리할 때, 이미 사람 정보에 반영된 사진은 한 번 더 세지 않는다
    const countSet = new Set([...okSet].filter((i) => !wasCounted(lib.files.get(keyOf(entries[i])))));
    const personPhotos = zip ? people.personPhotos : people.personPhotos.map((s) => new Set([...s].filter((i) => countSet.has(i))));
    if (!byDate) {
      const commit = commitPeople(lib, { ...people, personPhotos, okPhotos: zip ? null : countSet, folders: named.folders, created: named.created, noCount: zip });
      stats.newPeople = commit.created;
      await savePeople(lib, commit.people);
      await saveMeta(lib, "lastId", lib.meta.lastId);
      await saveMeta(lib, "nextIndex", lib.meta.nextIndex);
    }
    if (!zip) await saveFiles(lib, fileRecords(entries, photos, res.okIdx, byDate ? "date" : "person", lib.files));
  }
  return { res, photos, delivery: choice.delivery, dest: choice.dest, stats, byDate };
}
