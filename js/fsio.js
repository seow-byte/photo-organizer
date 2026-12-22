// 폴더 읽기/쓰기. 폴더 핸들(File System Access API)과 파일 목록(<input webkitdirectory>) 둘 다
// 같은 모양의 entry로 다룬다:  { name, path: [하위폴더…], getFile(), remove?() }
// 폴더 핸들만 받으므로 OPFS(테스트용)에서도 똑같이 동작한다.
import { IMAGE_EXT, REPORT_NAME, newResult, reportCsv, reportRow, tally } from "./core.js";

/** 폴더에 바로 쓰는 방식(복사·이동·다른 폴더)은 Chrome/Edge에서만 가능 */
export const canPickFolder = typeof window !== "undefined" && "showDirectoryPicker" in window && window.top === window.self; // 프레임 안이면 폴더 선택창이 막힘

export const pickFolder = (mode = "read", id = "photo-sorter") =>
  window.showDirectoryPicker({ id, mode, startIn: id === "photo-sorter" ? "pictures" : "documents" });

export async function ensurePermission(handle, mode = "read") {
  const opts = { mode };
  if (!handle.queryPermission) return true;
  if ((await handle.queryPermission(opts)) === "granted") return true;
  return (await handle.requestPermission(opts)) === "granted";
}

const byName = (a, b) => a[0].localeCompare(b[0], "ko");

/** 하위 폴더까지 사진을 찾는다. 결과 폴더(outName)와 숨김 폴더는 건너뛴다. */
export async function scan(root, outName, onCount) {
  const found = [];
  async function walk(dir, path) {
    const entries = [];
    for await (const e of dir.entries()) entries.push(e);
    entries.sort(byName);
    for (const [name, h] of entries) {
      if (name.startsWith(".") || name === "$RECYCLE.BIN") continue;
      if (h.kind === "directory") {
        if (path.length === 0 && name === outName) continue;
        await walk(h, [...path, name]);
      } else if (IMAGE_EXT.test(name)) {
        found.push({ name, path, getFile: () => h.getFile(), remove: () => dir.removeEntry(name) });
        if (found.length % 100 === 0) onCount?.(found.length);
      }
    }
  }
  await walk(root, []);
  onCount?.(found.length);
  return found;
}

/** <input webkitdirectory>로 고른 파일 목록 → entry들. 첫 조각(고른 폴더 이름)은 떼어낸다. */
export function entriesFromFiles(files, outName) {
  const list = [...files];
  const rootName = (list[0]?.webkitRelativePath || "").split("/")[0] || "선택한 폴더";
  const entries = [];
  for (const f of list) {
    const parts = (f.webkitRelativePath || f.name).split("/");
    const name = parts.pop();
    const path = parts.slice(1);
    if (!IMAGE_EXT.test(name) || name.startsWith("._") || [...path, name].some((p) => p.startsWith("."))) continue;
    if (path[0] === outName || path.includes("$RECYCLE.BIN")) continue;
    entries.push({ name, path, getFile: async () => f });
  }
  const key = (e) => [...e.path, e.name].join("/");
  entries.sort((a, b) => key(a).localeCompare(key(b), "ko"));
  return { entries, rootName };
}

// ── 폴더로 저장 ───────────────────────────────────────────
const notFound = (e) => e?.name === "NotFoundError";

async function existing(dir, name) {
  try { return await dir.getFileHandle(name); } catch (e) { if (notFound(e)) return null; throw e; }
}

/** 저장할 이름과 '이미 같은 파일이 있는지'. 이름이 겹치면 'IMG (1).jpg'처럼 번호를 붙인다.
 *  이번 실행에서 방금 만든 파일과 겹치면 같은 파일이 아니라 이름만 같은 다른 사진으로 본다(taken). */
async function freeName(dir, key, name, size, taken) {
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let cand = name, n = 1;
  for (;;) {
    const h = await existing(dir, cand);
    if (!h) return { name: cand, same: false };
    if (!taken.has(`${key}/${cand}`) && (await h.getFile()).size === size) return { name: cand, same: true };
    cand = `${stem} (${n++})${ext}`;
  }
}

async function writeTo(dir, name, data) {
  const handle = await dir.getFileHandle(name, { create: true });
  const w = await handle.createWritable();
  if (data instanceof Blob && data.stream) await data.stream().pipeTo(w);
  else { await w.write(data); await w.close(); }
  return handle;
}

/** 분류 리포트를 쓴다. 이전 실행의 리포트가 있으면 지우지 않고 뒤에 이어 붙인다.
 *  리포트를 못 써도(엑셀에서 열어 둠 등) 이미 끝난 복사·이동 결과는 그대로 돌려줘야 하므로 오류를 밖으로 내보내지 않는다. */
async function writeReport(out, rows, res) {
  const when = new Date(), p2 = (n) => String(n).padStart(2, "0");
  const alt = `정리_리포트_${when.getFullYear()}${p2(when.getMonth() + 1)}${p2(when.getDate())}-${p2(when.getHours())}${p2(when.getMinutes())}${p2(when.getSeconds())}.csv`;
  let previous = "", name = REPORT_NAME;
  try { previous = await (await (await out.getFileHandle(REPORT_NAME)).getFile()).text(); } catch { /* 이전 리포트 없음 */ }
  if (previous.includes("\ufffd")) { previous = ""; name = alt; } // UTF-8이 아닌 파일(엑셀에서 다시 저장 등)은 건드리지 않고 새 파일로
  for (const [n, prev] of [[name, previous], [alt, ""]]) {
    try { await writeTo(out, n, new Blob([reportCsv(rows, prev)], { type: "text/csv" })); res.reportName = n; return; } catch { /* 다음 이름으로 */ }
  }
  res.reportFailed = true;
}

/** 계획(plan)대로 폴더에 복사/이동. dest 폴더 안에 outName 폴더를 만든다.
 *  mode: 'copy' | 'move'(마지막 폴더만 이동, 나머지는 복사 — 복사 크기를 확인한 뒤에만 원본을 지운다) */
export async function organizeToFolder({ dest, outName, entries, photos, plan, mode, onProgress, shouldStop }) {
  const { folders, dests } = plan;
  const out = await dest.getDirectoryHandle(outName, { create: true });
  const dirCache = new Map();
  const getDir = async (parts) => {
    const key = parts.join("/");
    if (!dirCache.has(key)) {
      let d = out;
      for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
      dirCache.set(key, d);
    }
    return dirCache.get(key);
  };

  const res = newResult(photos, folders);
  const rows = [];
  const taken = new Set();
  for (let i = 0; i < entries.length; i++) {
    if (shouldStop?.()) { res.cancelled = true; break; }
    const entry = entries[i], d = dests[i];
    tally(res, photos[i], d);
    let status = "완료", allOk = true, failedHere = false;
    try {
      const file = await entry.getFile();
      for (const parts of d) {
        try {
          const target = await getDir(parts);
          const key = parts.join("/");
          const { name: saveAs, same } = await freeName(target, key, entry.name, file.size, taken);
          if (same) { res.skipped++; allOk = false; }
          else {
            const saved = await writeTo(target, saveAs, file);
            if ((await saved.getFile()).size !== file.size) throw new Error("저장된 파일 크기가 원본과 달라요");
            taken.add(`${key}/${saveAs}`);
            res.done++;
          }
        } catch (e) { res.failed++; allOk = false; failedHere = true; status = `실패: ${e.message}`; }
      }
      if (mode === "move" && allOk && entry.remove) await entry.remove(); // 모든 폴더에 잘 저장됐을 때만 원본 삭제
    } catch (e) { res.failed++; failedHere = true; status = `실패: ${e.message}`; }
    if (!failedHere) res.okIdx.push(i); // 문제없이 끝난 사진(정리한 사진 목록에 올릴 것)
    rows.push(reportRow(entries, i, photos, d, status));
    onProgress?.(i + 1, entries.length, entry.name);
  }
  await writeReport(out, rows, res);
  return res;
}

/** 원본을 옮기고 난 뒤, 사진이 빠져나가 텅 빈 하위 폴더만 지운다(다른 파일이 하나라도 남은 폴더는 그대로 둔다).
 *  paths: 옮긴 사진들의 하위 폴더 경로 배열들. 가장 깊은 폴더부터 위로 올라가며 비었는지 확인한다. */
export async function pruneEmpty(root, paths) {
  const seen = new Set();
  const dirs = [];
  for (const path of paths) for (let n = path.length; n > 0; n--) {
    const key = path.slice(0, n).join("/");
    if (!seen.has(key)) { seen.add(key); dirs.push(path.slice(0, n)); }
  }
  dirs.sort((a, b) => b.length - a.length);
  let removed = 0;
  for (const p of dirs) {
    try {
      let parent = root;
      for (const part of p.slice(0, -1)) parent = await parent.getDirectoryHandle(part);
      const dir = await parent.getDirectoryHandle(p.at(-1));
      if (!(await dir.entries().next()).done) continue; // 비어 있지 않으면 건드리지 않는다
      await parent.removeEntry(p.at(-1));
      removed++;
    } catch { /* 이미 없거나 못 지우면 그대로 둔다 */ }
  }
  return removed;
}

// ── 폴더 이름 바꾸기 · 합치기 ─────────────────────────────
async function copyTree(src, dst, stats) {
  for await (const [name, h] of src.entries()) {
    if (h.kind === "directory") { await copyTree(h, await dst.getDirectoryHandle(name, { create: true }), stats); continue; }
    const file = await h.getFile();
    const { name: saveAs, same } = await freeName(dst, "", name, file.size, new Set());
    if (same) { stats.same++; continue; } // 같은 이름·같은 크기면 같은 사진(예: 단체사진이 두 사람 폴더에 다 있음)
    const saved = await writeTo(dst, saveAs, file);
    if ((await saved.getFile()).size !== file.size) throw new Error("복사한 파일 크기가 원본과 달라요");
    stats.copied++;
  }
}

/** parent 안의 폴더 from의 내용을 폴더 to(없으면 만듦)로 옮긴다. 브라우저에 폴더 이동 기능이 없어도 되도록
 *  '복사 → 크기 확인 → 원본 폴더 삭제' 순서로 하고, 하나라도 실패하면 원본은 지우지 않는다. */
export async function mergeFolder(parent, from, to) {
  if (from.toLowerCase() === to.toLowerCase()) throw new Error("같은 폴더예요");
  const src = await parent.getDirectoryHandle(from);
  const dst = await parent.getDirectoryHandle(to, { create: true });
  const stats = { copied: 0, same: 0 };
  await copyTree(src, dst, stats);
  await parent.removeEntry(from, { recursive: true });
  return stats;
}
