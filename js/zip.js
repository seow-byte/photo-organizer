// ZIP으로 내려받기. 압축 없이 담는(store) 방식이라 — 사진은 이미 압축돼 있어서 용량 차이가 거의 없고 —
// 빠르고, 사진 데이터를 메모리에 올리지 않는다(Blob이 원본 파일을 가리키기만 한다).
import { REPORT_NAME, newResult, reportCsv, reportRow, tally } from "./core.js";

const PART_LIMIT = 2 * 1024 ** 3; // ZIP 하나의 최대 크기. 넘으면 _1, _2 …로 나눈다
const PART_MAX_FILES = 60000;
const enc = new TextEncoder();

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

async function crc32(blob) {
  const reader = blob.stream().getReader();
  let c = 0xffffffff;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (let i = 0; i < value.length; i++) c = CRC_TABLE[(c ^ value[i]) & 255] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(ms) {
  const d = new Date(Math.min(Math.max(ms || Date.now(), Date.UTC(1980, 0, 2)), Date.UTC(2107, 11, 30)));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

function header(size, fill) {
  const buf = new ArrayBuffer(size), v = new DataView(buf);
  fill(v);
  return new Uint8Array(buf);
}

/** 한 ZIP 파일 만들기. items: [{name, file, crc}] */
function buildZip(items) {
  const chunks = [], central = [];
  let offset = 0;
  for (const it of items) {
    const name = enc.encode(it.name), { time, date } = dosDateTime(it.file.lastModified);
    const local = header(30 + name.length, (v) => {
      v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, 0x0800, true); // 0x0800: 파일 이름이 UTF-8(한글)
      v.setUint16(8, 0, true); v.setUint16(10, time, true); v.setUint16(12, date, true);
      v.setUint32(14, it.crc, true); v.setUint32(18, it.file.size, true); v.setUint32(22, it.file.size, true);
      v.setUint16(26, name.length, true); v.setUint16(28, 0, true);
    });
    local.set(name, 30);
    central.push(header(46 + name.length, (v) => {
      v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); v.setUint16(6, 20, true); v.setUint16(8, 0x0800, true);
      v.setUint16(10, 0, true); v.setUint16(12, time, true); v.setUint16(14, date, true);
      v.setUint32(16, it.crc, true); v.setUint32(20, it.file.size, true); v.setUint32(24, it.file.size, true);
      v.setUint16(28, name.length, true); v.setUint32(42, offset, true);
    }));
    central[central.length - 1].set(name, 46);
    chunks.push(local, it.file);
    offset += local.length + it.file.size;
  }
  let cdSize = 0;
  for (const c of central) { chunks.push(c); cdSize += c.length; }
  chunks.push(header(22, (v) => {
    v.setUint32(0, 0x06054b50, true); v.setUint16(8, items.length, true); v.setUint16(10, items.length, true);
    v.setUint32(12, cdSize, true); v.setUint32(16, offset, true);
  }));
  return new Blob(chunks, { type: "application/zip" });
}

/** 크기·개수 한도에 맞게 여러 ZIP으로 나눈다 */
function splitParts(items) {
  const parts = [];
  let cur = [], size = 0;
  for (const it of items) {
    const cost = it.file.size + 100 + it.name.length * 3;
    if (cur.length && (size + cost > PART_LIMIT || cur.length >= PART_MAX_FILES)) { parts.push(cur); cur = []; size = 0; }
    cur.push(it);
    size += cost;
  }
  if (cur.length) parts.push(cur);
  return parts;
}

// claude.ai 같은 호스팅 환경의 페이지는 샌드박스 안이라 <a download>가 막혀 있고, 플랫폼의 `downloads` 기능으로만 저장할 수 있다.
// (저장 확인 창이 뜨고, 사용자가 거절할 수 있다.) 그런 기능이 없는 일반 웹 주소에서는 예전처럼 <a download>로 저장한다.
let capability; // undefined: 아직 모름 · null: 없음 · 객체: 있음
export function warmDownloads() {
  if (capability !== undefined) return capability;
  const ask = self.claude?.use?.("downloads");
  if (!ask) return (capability = null);
  capability = ask.then((c) => (capability = c ?? null), () => (capability = null));
  return capability;
}

/** 저장한다. 호스팅 기능을 쓰면 저장을 거절당했을 때 {code:'declined', …} 오류가 던져진다. */
export async function download(blob, name) {
  const cap = await Promise.race([warmDownloads(), sleep(8000).then(() => null)]); // 응답이 없으면 일반 방식으로
  if (cap) { await cap.save({ filename: name, data: blob }); return; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10 * 60 * 1000);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 저장을 시도한다. 저장 창이 연달아 뜨는 것을 플랫폼이 막으면(rate_limited) 잠시 뒤 다시 시도하고, 거절(declined)은 다시 묻지 않는다.
 *  성공하면 null, 실패하면 오류를 돌려준다. */
async function saveWithRetry(save, blob, name) {
  for (let attempt = 0; ; attempt++) {
    try { await save(blob, name); return null; }
    catch (e) {
      if (e?.code === "rate_limited" && attempt < 3) { await sleep(2500); continue; }
      return e ?? new Error("저장하지 못했어요");
    }
  }
}

/** 같은 ZIP 안에서 경로가 겹치면 'IMG (1).jpg'처럼 번호를 붙인다 */
function uniquePath(used, path) {
  let cand = path, n = 1;
  const dot = path.lastIndexOf("."), slash = path.lastIndexOf("/");
  const [stem, ext] = dot > slash + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
  while (used.has(cand.toLowerCase())) cand = `${stem} (${n++})${ext}`;
  used.add(cand.toLowerCase());
  return cand;
}

/** 계획(plan)대로 ZIP을 만들어 내려받는다.
 *  perPerson=false: '정리된 사진.zip' 하나(안에 인물/독사진·같이/연도 구조). true: 인물(최상위 폴더)마다 ZIP 하나씩. */
export async function organizeToZip({ entries, photos, plan, perPerson, onProgress, onStage, shouldStop, save = download, pause = 700 }) {
  const { folders, dests } = plan;
  const res = newResult(photos, folders);
  const groups = new Map(); // ZIP 이름 → 항목들
  const used = new Map();
  const rows = [];
  const put = (zipName, path, file, crc) => {
    if (!groups.has(zipName)) { groups.set(zipName, []); used.set(zipName, new Set()); }
    groups.get(zipName).push({ name: uniquePath(used.get(zipName), path), file, crc });
  };

  for (let i = 0; i < entries.length; i++) {
    if (shouldStop?.()) { res.cancelled = true; return res; } // 중지하면 아무것도 내려받지 않는다
    const d = dests[i];
    tally(res, photos[i], d);
    let status = "완료";
    try {
      const file = await entries[i].getFile();
      const crc = await crc32(file);
      for (const parts of d) {
        const zipName = perPerson ? parts[0] : "정리된 사진";
        const inner = perPerson ? parts.slice(1) : parts;
        put(zipName, [...inner, entries[i].name].join("/"), file, crc);
        res.done++;
      }
    } catch (e) { res.failed++; status = `실패: ${e.message}`; }
    rows.push(reportRow(entries, i, photos, d, status));
    onProgress?.(i + 1, entries.length, entries[i].name);
  }

  const report = new File([reportCsv(rows)], REPORT_NAME, { type: "text/csv" });
  if (!perPerson) put("정리된 사진", REPORT_NAME, report, await crc32(report));

  const files = []; // [파일 이름, Blob]
  for (const [zipName, items] of groups) {
    const parts = splitParts(items);
    parts.forEach((p, k) => files.push([parts.length === 1 ? `${zipName}.zip` : `${zipName}_${k + 1}.zip`, buildZip(p)]));
  }
  if (perPerson) files.push([REPORT_NAME, report]);
  onStage?.("저장 확인 창이 뜨면 '저장'을 눌러 주세요");
  res.unsaved = []; // 저장하지 못한 파일(거절·오류) — 화면에서 다시 저장할 수 있게 남겨 둔다
  for (const [name, blob] of files) {
    const err = await saveWithRetry(save, blob, name);
    if (err) res.unsaved.push({ name, blob, code: err.code ?? "unavailable" });
    else res.zips.push(name);
    await sleep(pause); // 브라우저가 연속 다운로드를 막지 않도록 간격을 둔다
  }
  return res;
}
