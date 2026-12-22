// 화면 흐름: 폴더 선택 → 분석 → (사람 확인 → 저장 방식) → 정리 → 완료. 자동 모드면 확인 단계를 건너뛰고,
// 자동 감시는 새 사진이 생길 때마다 같은 과정을 알아서 돌린다. 한 번 알려 준 사람은 기억해 두었다가 이어서 쓴다.
import { Pool } from "./pool.js";
import * as core from "./core.js";
import * as fsio from "./fsio.js";
import { processEntries } from "./pipeline.js";
import { clearFiles, deletePerson, forgetAll, keyOf, openLibrary, saveMeta, savePeople } from "./library.js";
import { download, warmDownloads } from "./zip.js";

const $ = (s) => document.querySelector(s);
const fmt = (n) => n.toLocaleString("ko-KR");
const fmtTime = (ms, full) => new Date(ms).toLocaleString("ko-KR", full ? { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" } : { hour: "numeric", minute: "2-digit" });
const state = {
  min: 3, dedupe: true, stamp: false, dateUnit: "year", groupBy: "date", delivery: "copy", mode: "quick", qdelivery: "move", watchMin: 5,
  pool: null, running: false, cancel: false, root: null, rootName: "", urls: [], inputs: [], lib: null,
  watch: { on: false },
};
const settings = () => ({ min: state.min, dedupe: state.dedupe, stamp: state.stamp, dateUnit: state.dateUnit, groupBy: state.groupBy });

// 사진을 받는(저장하는) 방법
const DELIVERY = [
  { id: "copy", title: "폴더에 복사", desc: "원본은 그대로 두고 '정리된 사진' 폴더를 만들어요." },
  { id: "other", title: "다른 폴더에 복사", desc: "저장할 위치를 직접 골라요." },
  { id: "move", title: "폴더로 이동", warn: true, desc: "복사를 확인한 뒤 원본을 지워요. 휴지통을 거치지 않아요." },
  { id: "zip", title: "ZIP 하나로 저장", desc: "ZIP 파일 하나로 내려받아요." },
  { id: "zipPerson", title: "사람별 ZIP으로 저장", desc: "사람마다 ZIP을 따로 내려받아요." },
];

// ── 공통 UI ───────────────────────────────────────────────
function show(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("on", v.id === `v-${name}`));
  $("#dock").hidden = name !== "people";
  window.scrollTo(0, 0);
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 6000);
}

function progress({ stage, pct, status, indet, final }) {
  if (stage != null) $("#p-stage").textContent = stage;
  if (stage != null || indet != null) { // 막대 모양은 단계가 바뀔 때만 정한다(진행 문구만 바꿀 때 되돌아가지 않게)
    $("#p-barwrap").classList.toggle("indet", !!indet);
    $(".pct").classList.toggle("hide", !!indet);
  }
  if (final) $("#p-cancel").hidden = true; // ZIP 저장 단계에서는 중지할 수 없다
  if (!indet && pct != null) {
    $("#p-num").textContent = Math.floor(pct);
    $("#p-bar").style.width = `${pct}%`;
  }
  if (status != null) $("#p-status").textContent = status;
}

let lastFace = 0;
function addFace(blob) {
  const now = performance.now();
  if (now - lastFace < 350) return; // 너무 빨리 깜빡이지 않게
  lastFace = now;
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.alt = "";
  img.onload = () => URL.revokeObjectURL(url);
  img.src = url;
  const strip = $("#p-faces");
  strip.append(img);
  while (strip.children.length > 9) strip.firstChild.remove();
}

function friendly(e) {
  if (e?.name === "AbortError") return "선택을 취소했어요.";
  if (e?.name === "NotAllowedError") return "폴더에 접근할 수 없어요. 폴더를 다시 선택하고 '파일 편집'을 허용해 주세요.";
  if (e?.name === "SecurityError") return "이 폴더는 브라우저가 보호하고 있어서 열 수 없어요. 그 안의 하위 폴더를 선택해 주세요.";
  return `문제가 생겼어요: ${e?.message ?? e}`;
}

/** 페이지 안 확인 창 (호스팅 환경에서는 브라우저 기본 confirm()이 막혀 있다) */
function askConfirm(message, okText = "확인", danger = false) {
  const dlg = $("#confirm");
  $("#confirm-msg").textContent = message;
  $("#confirm-ok").textContent = okText;
  $("#confirm-ok").classList.toggle("danger", danger);
  $("#confirm-ok").classList.toggle("primary", !danger);
  return new Promise((resolve) => {
    const finish = (v) => { dlg.close(); resolve(v); };
    $("#confirm-ok").onclick = () => finish(true);
    $("#confirm-no").onclick = () => finish(false);
    dlg.oncancel = () => resolve(false); // Esc
    dlg.showModal();
    $("#confirm-no").focus();
  });
}

const sameHandle = async (a, b) => { try { return !!a && !!b && (await a.isSameEntry(b)); } catch { return false; } };
const denied = () => Object.assign(new Error("denied"), { name: "NotAllowedError" });

// ── 설정 ──────────────────────────────────────────────────
function saveSettings() {
  try { localStorage.setItem("photo-sorter", JSON.stringify({ min: state.min, dedupe: state.dedupe, stamp: state.stamp, dateUnit: state.dateUnit, groupBy: state.groupBy, delivery: state.delivery, mode: state.mode, qdelivery: state.qdelivery, watchMin: state.watchMin, v: 2 })); } catch { /* 저장 못 해도 동작 */ }
}

function syncSettings() {
  $("#min-val").textContent = $("#min-n").textContent = state.min;
  $("#dedupe").checked = state.dedupe;
  $("#stamp").checked = state.stamp;
  if ((state.qdelivery === "copy" || state.qdelivery === "move") && !fsio.canPickFolder) state.qdelivery = "zip"; // 폴더 쓰기가 안 되는 환경
  const MODE_DESC = { ask: state.groupBy === "date" ? "저장 방식을 직접 골라요." : "이름과 저장 방식을 직접 골라요.", quick: state.groupBy === "date" ? "폴더만 고르면 날짜를 읽어서 바로 정리해요." : "폴더만 고르면 분석하고, 새로 찾은 사람의 폴더 이름만 확인해요.", auto: (state.groupBy === "date" ? "묻지 않고 끝까지 정리해요." : "이름도 묻지 않고 끝까지 정리해요.") + (state.qdelivery === "move" ? " 원본을 옮기기 전에는 한 번 물어봐요." : " 원본은 지우지 않아요.") };
  $("#mode-desc").textContent = MODE_DESC[state.mode];
  $("#qdelivery-row").hidden = state.mode === "ask"; // '하나씩'에서는 정리할 때마다 저장 방식을 고른다
  $("#qdelivery-desc").textContent = state.qdelivery === "move" ? "사진을 '정리된 사진' 폴더로 옮겨요. 원본 자리에는 남지 않아요." : state.qdelivery === "copy" ? "'정리된 사진' 폴더를 사진 폴더 안에 만들어요." : state.qdelivery === "zip" ? "ZIP 파일 하나로 내려받아요." : "사람마다 ZIP을 따로 내려받아요.";
  $("#pick-sub").textContent = state.mode === "ask" ? "폴더를 이 창에 끌어다 놓아도 돼요" : state.qdelivery === "move" ? "고르면 정리해서 원본을 옮겨요. 시작 전에 한 번 물어봐요" : "고르면 바로 정리해요. 끌어다 놓아도 돼요";
  const byDate = state.groupBy === "date";
  $("#min-row").hidden = byDate; // 사람 폴더 기준은 사람별 정리에서만 쓴다
  $("#start-title").innerHTML = byDate ? "날짜별로<br>사진을 정리해요" : "얼굴과 날짜로<br>사진을 정리해요";
  const zp = document.querySelector('#qdelivery [data-d="zipPerson"]');
  zp.textContent = byDate ? "폴더별 ZIP" : "사람별 ZIP";
  if (state.qdelivery === "zipPerson") $("#qdelivery-desc").textContent = byDate ? "날짜 폴더마다 ZIP을 따로 내려받아요." : "사람마다 ZIP을 따로 내려받아요.";
  renderPreview();
  renderSteps();
  const mark = (b, on) => { b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); };
  document.querySelectorAll("#date-unit button").forEach((b) => mark(b, b.dataset.unit === state.dateUnit));
  document.querySelectorAll("#watch-int button").forEach((b) => mark(b, +b.dataset.min === state.watchMin));
  document.querySelectorAll("#mode button").forEach((b) => mark(b, b.dataset.mode === state.mode));
  document.querySelectorAll("#groupby button").forEach((b) => mark(b, b.dataset.by === state.groupBy));
  document.querySelectorAll("#qdelivery button").forEach((b) => { mark(b, b.dataset.d === state.qdelivery); b.disabled = (b.dataset.d === "copy" || b.dataset.d === "move") && !fsio.canPickFolder; });
  saveSettings();
}

function initSettings() {
  try {
    const s = JSON.parse(localStorage.getItem("photo-sorter") ?? "{}");
    if (Number.isInteger(s.min) && s.min >= 1 && s.min <= 50) state.min = s.min;
    if (typeof s.dedupe === "boolean") state.dedupe = s.dedupe;
    if (typeof s.stamp === "boolean") state.stamp = s.stamp;
    if (["year", "month", "day"].includes(s.dateUnit)) state.dateUnit = s.dateUnit;
    if (["date", "person"].includes(s.groupBy)) state.groupBy = s.groupBy;
    if (DELIVERY.some((d) => d.id === s.delivery)) state.delivery = s.delivery;
    if (["ask", "quick", "auto"].includes(s.mode)) state.mode = s.mode;
    else if (s.auto === true) state.mode = "auto"; // 예전 설정(묻지 않고 정리)을 옮겨 온다
    // v2 이전에는 '복사'가 기본값일 뿐 직접 고른 게 아니었으니, 새 기본값('원본 옮기기')을 쓴다
    if (s.v === 2 && ["move", "copy", "zip", "zipPerson"].includes(s.qdelivery)) state.qdelivery = s.qdelivery;
    else if (s.v !== 2 && ["zip", "zipPerson"].includes(s.qdelivery)) state.qdelivery = s.qdelivery; // 예전에 ZIP을 골랐다면 그대로
    if (!fsio.canPickFolder && (state.qdelivery === "move" || state.qdelivery === "copy")) state.qdelivery = "zip";
    if ([1, 5, 15, 60].includes(s.watchMin)) state.watchMin = s.watchMin;
  } catch { /* 기본값 사용 */ }
  $("#min-dec").addEventListener("click", () => { state.min = Math.max(1, state.min - 1); syncSettings(); });
  $("#min-inc").addEventListener("click", () => { state.min = Math.min(50, state.min + 1); syncSettings(); });
  $("#dedupe").addEventListener("change", (e) => { state.dedupe = e.target.checked; syncSettings(); });
  $("#stamp").addEventListener("change", (e) => { state.stamp = e.target.checked; syncSettings(); });
  document.querySelectorAll("#date-unit button").forEach((b) => b.addEventListener("click", () => { state.dateUnit = b.dataset.unit; syncSettings(); }));
  document.querySelectorAll("#mode button").forEach((b) => b.addEventListener("click", () => { state.mode = b.dataset.mode; syncSettings(); }));
  document.querySelectorAll("#groupby button").forEach((b) => b.addEventListener("click", () => { state.groupBy = b.dataset.by; syncSettings(); }));
  document.querySelectorAll("#qdelivery button").forEach((b) => b.addEventListener("click", () => { if (!b.disabled) { state.qdelivery = b.dataset.d; syncSettings(); } }));
  document.querySelectorAll("#watch-int button").forEach((b) => b.addEventListener("click", () => { state.watchMin = +b.dataset.min; syncSettings(); }));
  syncSettings();
}

// ── 기억 ──────────────────────────────────────────────────
function renderResume() {
  const lib = state.lib, m = lib.meta;
  const card = $("#resume");
  card.hidden = !m.source;
  if (m.source) {
    $("#resume-name").textContent = `'${m.source.name}' 폴더`;
    $("#resume-sub").textContent = (lib.people.length ? `사람 ${lib.people.length}명 · ` : "") + `사진 ${fmt(lib.files.size)}장`;
    $("#resume-sub").title = m.lastRun ? `마지막 정리 ${fmtTime(m.lastRun, true)}` : "";
  }
  $("#open-library").hidden = !lib.people.length && !lib.files.size; // 날짜별로만 쓰는 사람도 '정리 기록 지우기'에 갈 수 있게
  $("#open-library").textContent = lib.people.length ? `저장된 사람 ${lib.people.length}명 보기` : "정리 기록 보기";
}

/** 자동으로 정리할 때의 저장 방식: 원본을 지우지 않는 복사만 쓴다 (기억된 '다른 폴더'가 있으면 거기로) */
async function autoChoice(watch = false) {
  const m = state.lib.meta;
  // 폴더를 고르지 못했거나(Firefox·Safari·웹 주소) ZIP을 골랐다면 ZIP. 자동 감시는 ZIP을 내려받을 수 없으니 항상 폴더 복사.
  const folder = state.qdelivery === "copy" || state.qdelivery === "move";
  const zip = !watch && (!folder || !state.root); // state.root는 폴더를 직접 고른 경우에만 있다
  if (zip) return { delivery: state.qdelivery === "zipPerson" ? "zipPerson" : "zip", dest: null };
  if (state.qdelivery === "move" && state.root) return { delivery: "move", dest: state.root }; // 원본을 옮겨 정리(시작 전에 확인을 받았다)
  // 저장해 둔 '다른 폴더'는 쓰기 권한이 지금 살아 있을 때만 쓴다(없으면 클릭 없이는 다시 받을 수 없으니 원본 폴더 안으로)
  if (m.delivery === "other" && m.dest && (await m.dest.queryPermission?.({ mode: "readwrite" })) === "granted") return { delivery: "other", dest: m.dest };
  return { delivery: "copy", dest: state.root };
}
/** '바로 정리'·'묻지 않고'에서 폴더에 직접 쓰려면(폴더 복사) 폴더를 고를 때 쓰기 권한까지 받아 둬야 한다 */
const needsWrite = () => state.mode !== "ask" && (state.qdelivery === "copy" || state.qdelivery === "move") && fsio.canPickFolder;

/** 자동 실행에 필요한 쓰기 권한을 받는다. 반드시 클릭 같은 사용자 동작 안에서 불러야 한다. */
async function grantForAuto(root) {
  if (!(await fsio.ensurePermission(root, "readwrite"))) return false;
  const dest = state.lib.meta.delivery === "other" ? state.lib.meta.dest : null;
  if (dest && !(await fsio.ensurePermission(dest, "readwrite"))) {
    await saveMeta(state.lib, "delivery", "copy"); // 다른 폴더를 못 쓰면 원본 폴더 안으로
    await saveMeta(state.lib, "dest", null);
  }
  return true;
}

async function ensurePool() {
  state.pool ??= new Pool();
  await state.pool.init(undefined, state.groupBy === "person"); // 날짜별 정리는 얼굴 모델(약 39MB)을 받지 않는다
  return state.pool;
}

/** 이번에 정리한 결과를 기억에 남긴다 (다음에 '이어서'에 쓰임) */
async function rememberRun(delivery, dest) {
  if (!["copy", "other", "move"].includes(delivery) || !state.root) return;
  await saveMeta(state.lib, "source", state.root);
  await saveMeta(state.lib, "delivery", delivery === "move" ? "copy" : delivery);
  await saveMeta(state.lib, "dest", delivery === "other" ? dest : null);
  await saveMeta(state.lib, "lastRun", Date.now());
}

// ── 수동/자동 실행 ────────────────────────────────────────
/** 시작 화면의 '사용 방법'. 정리 기준·정리 방식·저장 방식에 맞춰 문장이 바뀐다. */
function renderSteps() {
  const byDate = state.groupBy === "date", ask = state.mode === "ask";
  const wait = byDate ? "끝날 때까지 기다려요. 사진이 많으면 몇 분 걸릴 수 있어요." : state.mode === "auto" ? "끝날 때까지 기다려요. 사람 이름은 나중에 바꿀 수 있어요." : "새로 찾은 사람의 폴더 이름을 확인하고 <b>정리 시작</b>을 눌러요. 이름은 안 바꿔도 돼요.";
  const step3 = ask ? (byDate ? "저장 방식을 골라요." : "사람 이름을 적고 저장 방식을 골라요.") : wait;
  const zipPer = byDate ? "폴더별 ZIP 파일로" : "사람별 ZIP 파일로";
  const step4 = ask ? "고른 방식대로 저장돼요. 원본은 지우지 않는 방식을 권해요."
    : state.qdelivery === "move" ? "사진 폴더 안의 <b>'정리된 사진'</b> 폴더로 <b>원본이 옮겨져요</b>. 시작하기 전에 한 번 물어봐요."
    : state.qdelivery === "copy" ? "사진 폴더 안의 <b>'정리된 사진'</b> 폴더에 복사돼요. 원본은 그대로예요."
    : state.qdelivery === "zipPerson" ? `${zipPer} 내려받아요. 저장 확인 창이 뜨면 '허용'을 눌러 주세요.`
    : "ZIP 파일로 내려받아요. 저장 확인 창이 뜨면 '허용'을 눌러 주세요.";
  const steps = ["위에서 <b>날짜별로</b> 또는 <b>사람별로</b>를 골라요.", "<b>사진 폴더 선택</b>을 누르거나, 폴더를 이 창에 끌어다 놓아요.", step3, step4];
  $("#steps").innerHTML = steps.map((t) => `<li><span>${t}</span></li>`).join("");
}

/** 시작 화면의 '이렇게 정리돼요' 예시. 정리 기준과 폴더 단위에 맞춰 바뀐다. */
function renderPreview() {
  const li = (cls, text, yrs) => `<li class="${cls}"><svg class="ic"><use href="#i-folder"/></svg>${text}${yrs ? `<span class="yrs">${yrs}</span>` : ""}</li>`;
  let html;
  if (state.groupBy === "date") {
    const names = { year: ["2023", "2022", "2021"], month: ["2023-05", "2023-04", "2022-12"], day: ["2023-05-03", "2023-04-21", "2022-12-25"] }[state.dateUnit];
    html = names.map((n) => li("t0", n)).join("") + li("t0 dim", core.NO_DATE) + li("t0 dim", core.DUPLICATE);
  } else {
    html = li("t0", "인물01") + li("t1", "독사진", "2022 · 2023") + li("t1", "같이", "2023") + li("t0", "인물02") + li("t0 dim", "얼굴없음") + li("t0 dim", "중복");
  }
  $("#tree").innerHTML = html;
}

/** 이미 정리한 사진(같은 경로·같은 크기·같은 수정일)은 빼고, 새로 정리할 것만 돌려준다.
 *  같은 이름의 다른 사진(IMG_0001.jpg가 다시 생긴 경우)이나 고쳐 저장한 사진은 새 사진으로 본다. */
async function newEntries(entries) {
  const files = state.lib.files, keep = new Set(), known = [];
  const sameWay = (e) => (files.get(keyOf(e))?.by ?? "person") === state.groupBy; // 다른 기준(사람별↔날짜별)으로 정리했던 사진은 새로 정리한다
  for (const e of entries) { if (files.has(keyOf(e)) && sameWay(e)) known.push(e); else keep.add(e); }
  for (let i = 0; i < known.length; i += 64) {
    await Promise.all(known.slice(i, i + 64).map(async (e) => {
      const rec = files.get(keyOf(e));
      try { const f = await e.getFile(); if (f.size !== rec.size || f.lastModified !== rec.mtime) keep.add(e); } catch { /* 읽을 수 없으면 이번엔 건너뜀 */ }
    }));
  }
  return entries.filter((e) => keep.has(e)); // 찾은 순서를 그대로 둔다
}

/** source: { handle } (폴더 선택·끌어다 놓기·이어서) 또는 { files } (Firefox·Safari의 폴더 선택). opts.auto: 확인 없이 끝까지 */
async function runSource(source, { mode = "ask" } = {}) {
  const auto = mode === "auto", quick = mode === "quick";
  if (state.running) return;
  state.running = true;
  state.cancel = false;
  $("#p-cancel").textContent = "중지";
  $("#p-cancel").hidden = false;
  $("#p-faces").replaceChildren(); // 앞선 정리에서 보였던 얼굴 사진을 치운다
  await idleTick(); // 자동 정리가 아직 한 장 처리 중이면 끝나길 기다린다(같은 작업 일꾼을 동시에 쓰지 않게)
  try {
    show("progress");
    progress({ stage: "사진을 찾는 중", indet: true, status: "" });
    let entries, skipped = 0;
    if (source.handle) {
      if (!(await fsio.ensurePermission(source.handle, "read"))) throw denied();
      state.root = source.handle;
      state.rootName = source.handle.name;
      entries = await fsio.scan(source.handle, core.OUT_NAME, (n) => progress({ status: `${fmt(n)}장 찾았어요` }));
      // 같은 폴더를 다시 고르면 이미 정리한 사진은 건너뛴다 (다른 폴더면 정리 기록만 새로 시작)
      if (state.lib.files.size) {
        if (await sameHandle(state.lib.meta.source, source.handle)) {
          const fresh = await newEntries(entries);
          skipped = entries.length - fresh.length;
          entries = fresh;
        } else await clearFiles(state.lib);
      }
    } else {
      const r = fsio.entriesFromFiles(source.files, core.OUT_NAME);
      state.root = null;
      state.rootName = r.rootName;
      entries = r.entries;
    }
    if (!entries.length) {
      toast(skipped ? `새 사진이 없어요. 이미 정리한 ${fmt(skipped)}장은 건너뛰었어요.` : "이 폴더에서 사진을 찾지 못했어요.");
      show("start");
      return;
    }

    // 원본을 옮기는 정리는 되돌리기 어려우니, 시작하기 전에 한 번 확인한다
    if ((auto || quick) && state.qdelivery === "move" && state.root && !(await askConfirm(`'${state.rootName}' 폴더의 사진 ${fmt(entries.length)}장을 정리해서 '정리된 사진' 폴더로 옮겨요.\n원본 자리에는 남지 않아요. 계속할까요?`, "옮기기", true))) {
      show("start");
      return;
    }

    progress(state.groupBy === "person" ? { stage: "얼굴 인식 준비 중", indet: true, status: "처음 한 번만 몇 초 걸려요" } : { stage: "준비하는 중", indet: true, status: "" });
    const pool = await ensurePool();
    if (state.cancel) { show("start"); return; }

    const choice = auto || quick ? await autoChoice() : {};
    const out = await processEntries({ entries, lib: state.lib, settings: settings(), pool, ui: mainUi(), auto, quick, ...choice });
    if (out.cancelled) { show("start"); renderResume(); return; }
    if (!out.res.cancelled || out.res.okIdx.length) await rememberRun(out.delivery, out.dest); // 중간에 멈췄어도 이미 정리한 사진이 있으면 폴더를 기억한다
    showDone(out, skipped, auto);
  } catch (e) {
    console.error(e);
    toast(friendly(e));
    show("start");
  } finally {
    state.running = false;
    renderResume();
  }
}

const mainUi = () => ({ progress, face: addFace, cancelled: () => state.cancel, askPeople, askSave });

// ── 사람 확인 (자동 모드에서는 건너뜀) ─────────────────────
let peopleResolve, peopleCancel;
function askPeople(view, again) {
  if (!again) buildPeople(view);
  $("#go").textContent = view.quick ? "정리 시작" : "다음";
  $("#people-cancel").hidden = !view.quick;
  $("#people-lead").textContent = view.quick
    ? "폴더 이름을 바꿀 수 있어요. 그대로 두어도 돼요. 같은 사람이 나뉘어 있다면 같은 이름을 적어 주세요."
    : "이름을 적으면 폴더 이름이 돼요. 건너뛰어도 괜찮아요. 같은 사람이 나뉘어 있다면 같은 이름을 적어 주세요.";
  show("people");
  return new Promise((resolve) => {
    peopleCancel = () => resolve(null);
    peopleResolve = () => {
      const names = {};
      for (const i of state.inputs) names[+i.dataset.person] = i.value;
      if (view.quick) show("progress"); // 바로 정리: 저장 방식을 묻는 화면이 없으니, 여기서 진행 화면으로 넘어간다
      resolve(names);
    };
  });
}

function buildPeople({ groups, people, defaults, knownPresent }) {
  const def = new Map(defaults.map((c) => [c.g, c.name]));
  state.urls.forEach(URL.revokeObjectURL);
  state.urls = [];
  state.inputs = [];
  $("#people-title").textContent = `${fmt(groups.length)}명을 찾았어요`;
  $("#people-known").hidden = !knownPresent;
  $("#people-known").textContent = `이미 아는 ${fmt(knownPresent)}명은 이름 그대로 알아서 정리해요.`;
  const grid = $("#people-grid");
  grid.replaceChildren();
  groups.forEach((g, idx) => {
    const url = URL.createObjectURL(people.thumbs[core.bestFace(people.facePerson, people.quality, g)]);
    state.urls.push(url);
    const card = document.createElement("label");
    card.className = "person";
    card.style.animationDelay = `${Math.min(idx, 12) * 45}ms`;
    const img = new Image();
    img.alt = "";
    img.src = url;
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 40;
    input.placeholder = def.get(g);
    input.dataset.person = g;
    input.setAttribute("aria-label", `${def.get(g)} 이름`);
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const next = state.inputs[state.inputs.indexOf(input) + 1];
      if (next) next.focus(); else $("#go").focus();
    });
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = `사진 ${fmt(people.personPhotos[g].size)}장`;
    card.append(img, input, count);
    grid.append(card);
    state.inputs.push(input);
  });
}

// ── 저장 방식 선택 (자동 모드에서는 건너뜀) ────────────────
const available = (opt) => (opt.id === "copy" || opt.id === "move" ? !!state.root : opt.id === "other" ? fsio.canPickFolder : true);

let saveResolve;
function askSave({ hasPeople, dupCount }) {
  if (!available(DELIVERY.find((d) => d.id === state.delivery))) state.delivery = DELIVERY.find(available).id;
  const list = $("#save-list");
  list.replaceChildren();
  for (const opt of DELIVERY) {
    const ok = available(opt);
    const row = document.createElement("label");
    row.className = `opt${ok ? "" : " off"}${opt.warn ? " warn" : ""}`;
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "delivery";
    radio.value = opt.id;
    radio.disabled = !ok;
    radio.checked = state.delivery === opt.id;
    radio.addEventListener("change", () => { state.delivery = opt.id; saveSettings(); });
    const dot = document.createElement("i");
    const text = document.createElement("span");
    text.className = "opt-text";
    const title = document.createElement("b");
    const byDate = state.groupBy === "date";
    title.textContent = opt.id === "zipPerson" && byDate ? "폴더별 ZIP으로 저장" : opt.title;
    if (opt.tag) { const tag = document.createElement("em"); tag.textContent = opt.tag; title.append(tag); }
    const desc = document.createElement("small");
    desc.textContent = !ok ? "이 브라우저에서는 쓸 수 없어요. Chrome이나 Edge에서 열어 주세요." : opt.id === "zipPerson" && byDate ? "날짜 폴더마다 ZIP을 따로 내려받아요." : opt.desc;
    text.append(title, desc);
    row.append(radio, dot, text);
    list.append(row);
  }
  $("#save-sum").textContent = ""; // 중복 수는 완료 화면 안내에 나온다
  $("#save-back").hidden = !hasPeople;
  show("save");
  return new Promise((resolve) => { saveResolve = resolve; });
}

async function chooseDelivery() {
  const d = state.delivery;
  let dest = null;
  try {
    if (d === "copy" || d === "move") {
      if (!(await fsio.ensurePermission(state.root, "readwrite"))) throw denied();
      dest = state.root;
    } else if (d === "other") {
      dest = await fsio.pickFolder("readwrite", "photo-sorter-out");
    }
  } catch (e) {
    if (e.name !== "AbortError") toast(friendly(e));
    return; // 저장 방식 화면에 그대로 머문다
  }
  show("progress"); // 저장 방식을 고른 뒤에는 진행 화면을 보여 준다
  saveResolve?.({ delivery: d, dest });
}

// ── 완료 ──────────────────────────────────────────────────
function whereText(res, delivery, dest) {
  if (res.cancelled) return delivery === "zip" || delivery === "zipPerson" ? "ZIP을 내려받기 전에 멈춰서 저장된 파일은 없어요." : "멈춘 곳까지의 사진은 이미 정리돼 있어요.";
  if (delivery === "zip" || delivery === "zipPerson") return res.unsaved?.length ? "아래 파일은 아직 저장되지 않았어요. 저장 버튼을 눌러 주세요." : "ZIP 파일이 저장됐어요.";
  if (delivery === "other") return `선택한 '${dest.name}' 폴더 안의 '${core.OUT_NAME}' 폴더에 저장됐어요.`;
  return `'${state.rootName}' 폴더 안의 '${core.OUT_NAME}' 폴더를 열어 보세요.`;
}

const SAVE_ERR = {
  declined: "저장을 취소했어요", rate_limited: "잠시 뒤에 다시 눌러 주세요", too_large: "파일이 너무 커요",
  unavailable: "여기서는 저장할 수 없어요", host_unavailable: "이 앱에서는 저장할 수 없어요. 컴퓨터의 브라우저에서 열어 주세요",
};

/** 저장 창에서 거절했거나 저장하지 못한 ZIP은 완료 화면에 남겨 두고, 버튼으로 다시 저장하게 한다 */
function renderUnsaved(res) {
  const box = $("#done-unsaved");
  box.replaceChildren();
  const list = res.unsaved ?? [];
  box.hidden = !list.length;
  for (const u of list) {
    const row = document.createElement("div");
    row.className = "unsaved-row";
    const label = document.createElement("span");
    const text = (code) => `${u.name} — ${SAVE_ERR[code] ?? "저장하지 못했어요"}`;
    label.textContent = text(u.code);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn primary sm";
    btn.textContent = "저장";
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await download(u.blob, u.name);
        row.remove();
        if (!box.children.length) { // 모두 저장했으면 완료 화면을 평소 모습으로
          box.hidden = true;
          $("#done-title").textContent = "정리가 끝났어요";
          $("#done-where").textContent = "ZIP 파일이 저장됐어요.";
        }
        toast(`'${u.name}'을(를) 저장했어요.`);
      } catch (e) {
        label.textContent = text(e?.code);
        btn.disabled = false;
      }
    });
    row.append(label, btn);
    box.append(row);
  }
}

/** 실제로 정리된 사진 수. ZIP은 저장 전에 멈추면 0, 폴더는 복사·이동에 성공한 사진만 센다 */
function savedCount(res, delivery) {
  if (delivery === "zip" || delivery === "zipPerson") return res.cancelled ? 0 : Math.max(0, res.photos - res.failed);
  return res.okIdx.length;
}

function showDone(out, skipped, auto) {
  const { res, photos, delivery, dest, stats } = out;
  const zipped = delivery === "zip" || delivery === "zipPerson";
  const shown = zipped ? (res.cancelled ? [] : photos) : res.okIdx.map((i) => photos[i]); // 중지했거나 실패한 사진은 세지 않는다
  const years = new Set(shown.map((p) => p.date?.y).filter(Boolean)).size;
  const pending = res.unsaved?.length > 0; // ZIP을 아직 저장하지 않은 상태
  $("#done-title").textContent = res.cancelled ? "중간에 멈췄어요" : pending ? "저장만 하면 끝나요" : auto ? "알아서 정리했어요" : "정리가 끝났어요";
  $("#done-where").textContent = pending ? "저장하지 않은 파일이 있어요." : whereText(res, delivery, dest);
  $("#done-stats").innerHTML = (out.byDate ? [[fmt(savedCount(res, delivery)), "사진"], [years, "연도"], [fmt(res.byTop[core.DUPLICATE] ?? 0), "중복"]] : [[res.people, "사람"], [fmt(savedCount(res, delivery)), "사진"], [years, "연도"]])
    .map(([n, l]) => `<div><b>${n}</b><span>${l}</span></div>`).join("");
  const top = res.byTop, src = res.dateSources, solo = res.kinds[core.SOLO], together = res.kinds[core.TOGETHER];
  const zips = res.zips.filter((n) => n.endsWith(".zip"));
  const notes = [
    [stats.merged, (n) => `같은 사람으로 보이는 <b>${n}쌍</b>을 합쳤어요`],
    [auto ? stats.newPeople : 0, (n) => `새로 만난 사람 <b>${n}명</b> — 이름은 '저장된 사람'에서 정해요`],
    [solo + together, () => `혼자 나온 사진 <b>${fmt(solo)}장</b> → '${core.SOLO}' · 함께 나온 사진 <b>${fmt(together)}장</b> → '${core.TOGETHER}'`],
    [top[core.DUPLICATE], (n) => `중복 사진 <b>${fmt(n)}장</b> → '${core.DUPLICATE}' (화질 좋은 한 장은 제자리에)`],
    [top[core.NO_FACE], (n) => `얼굴이 없는 사진 <b>${fmt(n)}장</b> → '${core.NO_FACE}'`],
    [top[core.OTHERS], (n) => `적게 나온 사람의 사진 <b>${fmt(n)}장</b> → '${core.OTHERS}'`],
    [top[core.UNREADABLE], (n) => `열 수 없는 파일 <b>${fmt(n)}개</b> → '${core.UNREADABLE}'`],
    [src.stamp, (n) => `사진 속 날짜로 정한 사진 <b>${fmt(n)}장</b>`],
    [src.none, (n) => `날짜를 찾지 못한 사진 <b>${fmt(n)}장</b> → '${core.NO_DATE}'`],
    [src.modified, (n) => `촬영 정보가 없어 파일 수정일로 정한 사진 <b>${fmt(n)}장</b>`],
    [zips.length, (n) => `내려받은 ZIP <b>${n}개</b>${n > 1 ? " — 브라우저가 여러 파일 다운로드를 물으면 '허용'을 눌러 주세요" : ""}`],
    [skipped, (n) => `이미 정리한 사진 <b>${fmt(n)}장</b>은 건너뛰었어요`],
    [res.skipped, (n) => `이미 정리돼 있어 건너뛴 파일 <b>${fmt(n)}개</b>`],
    [res.failed, (n) => `처리하지 못한 파일 <b>${fmt(n)}개</b> — 리포트에서 확인해 주세요`],
    [!res.cancelled && !res.reportFailed, () => `분류 내역은 '${res.reportName ?? core.REPORT_NAME}'에 있어요`],
    [res.reportFailed, () => "분류 내역 파일은 저장하지 못했어요"],
  ];
  $("#done-notes").innerHTML = notes.filter(([n]) => n).map(([n, f]) => `<li><span>${f(n)}</span></li>`).join("");
  renderUnsaved(res);
  $("#to-watch").hidden = res.cancelled || !state.root || !["copy", "other", "move"].includes(delivery);
  show("done");
}

// ── 자동 감시 ─────────────────────────────────────────────
function watchLog(text) {
  const w = state.watch;
  w.log.unshift(`${fmtTime(Date.now())}  ${text}`);
  w.log.length = Math.min(w.log.length, 8);
}

function renderWatch() {
  const w = state.watch;
  $("#watch-where").textContent = `'${state.rootName}' 폴더에 새 사진이 생기면 알아서 정리해요. 이 탭을 열어 두세요.`;
  const byDate = state.groupBy === "date";
  $("#watch-stats").style.gridTemplateColumns = byDate ? "1fr 1.5fr" : ""; // 날짜별에는 '새 사람'이 없다
  $("#watch-stats").innerHTML = [[fmt(w.added), "새 사진"], ...(byDate ? [] : [[fmt(w.newPeople), "새 사람"]]), [w.lastCheck ? fmtTime(w.lastCheck) : "—", "마지막 확인"]]
    .map(([n, l]) => `<div><b>${n}</b><span>${l}</span></div>`).join("");
  $("#watch-log").innerHTML = w.log.map((t) => `<li><span>${t}</span></li>`).join("") || "<li><span>아직 새 사진이 없어요</span></li>";
  $("#watch-now").textContent = w.paused ? "권한 다시 허용하고 이어가기" : "지금 확인";
  $("#watch-dot").classList.toggle("busy", !!w.busy);
  if (!w.busy) {
    $("#w-barwrap").classList.remove("indet");
    $("#w-bar").style.width = "0%";
    $("#w-status").textContent = w.paused ? "폴더 접근 권한이 필요해요" : w.nextAt ? `다음 확인: ${fmtTime(w.nextAt)}` : "";
  }
}

let tickActive = false; // 자동 정리가 지금 사진을 처리하는 중인지
const idleTick = async () => { while (tickActive) await new Promise((r) => setTimeout(r, 100)); };

const watchUi = (w) => ({
  cancelled: () => !w.on, // 이 확인을 시작한 감시 상태를 기준으로 본다(끝냈다가 다시 켜도 옛 확인이 계속 돌지 않게)
  progress: ({ stage, pct, status, indet }) => {
    $("#w-barwrap").classList.toggle("indet", !!indet);
    if (!indet && pct != null) $("#w-bar").style.width = `${pct}%`;
    $("#w-status").textContent = [stage, status].filter(Boolean).join(" · ");
  },
});

async function startWatch() {
  if (state.qdelivery === "move" && state.root && !(await askConfirm("새 사진이 생기면 알아서 정리해서 '정리된 사진' 폴더로 옮겨요.\n원본 자리에는 남지 않아요. 계속할까요?", "옮기면서 정리", true))) return;
  state.watch = { on: true, timer: null, busy: false, paused: false, added: 0, newPeople: 0, lastCheck: null, nextAt: 0, log: [] };
  show("watch");
  renderWatch();
  watchTick();
}

function stopWatch() {
  clearTimeout(state.watch.timer);
  state.watch.on = false;
  show("start");
  renderResume();
}

async function watchTick() {
  const w = state.watch;
  if (!w.on || w.busy || state.running) return;
  clearTimeout(w.timer);
  if (tickActive) { w.timer = setTimeout(watchTick, 2000); return; } // 옛 확인이 아직 끝나는 중이면 잠시 뒤에
  tickActive = true;
  w.busy = true;
  w.paused = false;
  renderWatch();
  try {
    const root = state.root, opts = { mode: "readwrite" };
    if (root.queryPermission && (await root.queryPermission(opts)) !== "granted") { w.paused = true; watchLog("폴더 접근 권한이 필요해요."); return; }
    $("#w-status").textContent = "새 사진을 찾는 중…";
    const all = await fsio.scan(root, core.OUT_NAME);
    const fresh = await newEntries(all);
    // 아직 복사 중일 수 있는 파일(1분 안에 수정된 것)은 다음 확인으로 미룬다. 읽을 수 없는 파일 하나 때문에 전체가 멈추지 않게 건너뛴다.
    const ready = [];
    for (const e of fresh) {
      try { if (Date.now() - (await e.getFile()).lastModified > 60_000) ready.push(e); } catch { /* 잠겼거나 지워진 파일은 다음 확인에 */ }
    }
    if (ready.length) {
      const pool = await ensurePool();
      const out = await processEntries({ entries: ready, lib: state.lib, settings: settings(), pool, ui: watchUi(w), auto: true, ...(await autoChoice(true)) });
      if (out.cancelled || out.res.cancelled) return;
      await saveMeta(state.lib, "lastRun", Date.now());
      w.added += savedCount(out.res, out.delivery);
      w.newPeople += out.stats.newPeople;
      const parts = [`새 사진 ${fmt(savedCount(out.res, out.delivery))}장을 정리했어요`];
      if (out.stats.dupCount) parts.push(`중복 ${out.stats.dupCount}`);
      if (out.stats.newPeople) parts.push(`새 사람 ${out.stats.newPeople}명`);
      if (out.res.failed) parts.push(`실패 ${out.res.failed}`);
      watchLog(parts.join(" · "));
    }
  } catch (e) {
    console.error(e);
    watchLog(`오류: ${e?.message ?? e}`);
  } finally {
    tickActive = false;
    w.busy = false;
    w.lastCheck = Date.now();
    if (w.on && !w.paused) {
      w.nextAt = Date.now() + state.watchMin * 60_000;
      w.timer = setTimeout(watchTick, state.watchMin * 60_000);
    }
    renderWatch();
  }
}

// ── 저장된 사람 관리 ──────────────────────────────────────
function showLibrary() {
  const lib = state.lib;
  state.urls.forEach(URL.revokeObjectURL);
  state.urls = [];
  const grid = $("#lib-grid");
  grid.replaceChildren();
  [...lib.people].sort((a, b) => b.photos - a.photos).forEach((p, idx) => {
    const card = document.createElement("label");
    card.className = "person";
    card.style.animationDelay = `${Math.min(idx, 12) * 45}ms`;
    const img = new Image();
    img.alt = "";
    if (p.thumb) { const url = URL.createObjectURL(p.thumb); state.urls.push(url); img.src = url; }
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 40;
    input.value = p.name ?? "";
    input.placeholder = p.folder;
    input.setAttribute("aria-label", `${p.folder} 이름`);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
    input.addEventListener("change", () => renamePerson(p, input));
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = `사진 ${fmt(p.photos)}장`;
    card.append(img, input, count);
    grid.append(card);
  });
  $("#lib-empty").hidden = lib.people.length > 0;
  show("library");
}

/** 사람 이름을 바꾼다. 폴더 이름도 같이 바꾸고(브라우저에 이동 기능이 없으면 복사 후 확인하고 지움),
 *  이미 저장된 다른 사람의 이름을 적으면 같은 사람으로 보고 합친다(AI가 한 사람을 둘로 나눴을 때 한 번만 고쳐 주면 된다). */
async function renamePerson(person, input) {
  const lib = state.lib, name = core.sanitize(input.value);
  const revert = () => { input.value = person.name ?? ""; };
  if (!name || name.toLowerCase() === person.folder.toLowerCase()) { revert(); return; }
  const other = lib.people.find((p) => p !== person && p.folder.toLowerCase() === name.toLowerCase());
  if (other && !(await askConfirm(`'${other.folder}'은(는) 이미 저장된 사람이에요.\n같은 사람이라면 합칠까요? 폴더 안의 사진도 '${other.folder}' 폴더로 합쳐요.`, "합치기"))) { revert(); return; }

  const old = person.folder, target = other ? other.folder : name;
  let diskNote = "";
  try {
    const m = lib.meta, outRoot = m.delivery === "other" && m.dest ? m.dest : m.source;
    if (outRoot && (await fsio.ensurePermission(outRoot, "readwrite"))) {
      const out = await outRoot.getDirectoryHandle(core.OUT_NAME);
      const exists = await out.getDirectoryHandle(old).then(() => true, () => false);
      if (exists) {
        toast("폴더를 정리하고 있어요…");
        const targetExists = await out.getDirectoryHandle(target).then(() => true, () => false);
        const dir = await out.getDirectoryHandle(old);
        if (!other && !targetExists && dir.move) await dir.move(target);
        else await fsio.mergeFolder(out, old, target);
        diskNote = "폴더도 함께 정리했어요.";
      }
    }
  } catch (e) {
    console.error(e);
    toast(`폴더를 바꾸지 못했어요(${e?.message ?? e}). 이름은 그대로 두었어요.`);
    revert();
    return;
  }
  if (other) {
    for (let t = 0; t < other.sum.length; t++) other.sum[t] += person.sum[t];
    other.count += person.count;
    other.photos += person.photos;
    other.thumb ??= person.thumb;
    await savePeople(lib, [other]);
    await deletePerson(lib, person);
  } else {
    person.name = person.folder = name;
    await savePeople(lib, [person]);
  }
  toast(other ? `'${old}'을(를) '${target}'에 합쳤어요. ${diskNote}` : `이름을 '${name}'(으)로 바꿨어요. ${diskNote}`.trim());
  showLibrary();
}

/** 끌어다 놓은 폴더(FileSystemEntry)의 모든 파일을 읽는다. 하위 폴더 경로는 webkitRelativePath처럼 붙여 준다. */
async function readEntryTree(root) {
  const out = [];
  const readAll = (reader) => new Promise((resolve, reject) => {
    const all = [];
    const next = () => reader.readEntries((batch) => { if (!batch.length) resolve(all); else { all.push(...batch); next(); } }, reject);
    next();
  });
  const walk = async (dir, prefix) => {
    for (const e of await readAll(dir.createReader())) {
      if (e.isDirectory) await walk(e, `${prefix}${e.name}/`);
      else await new Promise((resolve) => e.file((f) => { Object.defineProperty(f, "webkitRelativePath", { value: `${prefix}${e.name}` }); out.push(f); resolve(); }, resolve));
    }
  };
  await walk(root, `${root.name}/`);
  return out;
}

// ── 시작 ──────────────────────────────────────────────────
async function init() {
  initSettings();
  warmDownloads(); // 호스팅 환경의 저장 기능을 미리 준비해 둔다
  state.lib = await openLibrary();
  renderResume();
  show("start");
  if (!fsio.canPickFolder) {
    $("#compat-note").hidden = false;
  }

  $("#pick").addEventListener("click", async () => {
    if (!fsio.canPickFolder) { $("#pick-input").click(); return; } // Firefox·Safari: 폴더 읽기만 가능
    try {
      // 폴더에 바로 정리하는 방식이면 처음부터 쓰기 권한까지 한 번에 받는다
      const handle = await fsio.pickFolder(needsWrite() ? "readwrite" : "read");
      runSource({ handle }, { mode: state.mode });
    } catch (e) { if (e.name !== "AbortError") toast(friendly(e)); }
  });
  $("#pick-input").addEventListener("change", (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (files.length) runSource({ files }, { mode: state.mode });
  });
  $("#resume-run").addEventListener("click", async () => {
    try {
      const handle = state.lib.meta.source;
      if (needsWrite() && !(await grantForAuto(handle))) throw denied();
      state.root = handle;
      state.rootName = handle.name;
      runSource({ handle }, { mode: state.mode });
    } catch (e) { toast(friendly(e)); }
  });
  $("#resume-watch").addEventListener("click", async () => {
    try {
      const handle = state.lib.meta.source;
      if (!(await grantForAuto(handle))) throw denied();
      state.root = handle;
      state.rootName = handle.name;
      startWatch();
    } catch (e) { toast(friendly(e)); }
  });
  $("#to-watch").addEventListener("click", async () => {
    try { if (await grantForAuto(state.root)) startWatch(); else throw denied(); } catch (e) { toast(friendly(e)); }
  });
  $("#watch-now").addEventListener("click", async () => {
    try {
      if (state.watch.paused && !(await grantForAuto(state.root))) throw denied();
      watchTick();
    } catch (e) { toast(friendly(e)); }
  });
  $("#watch-stop").addEventListener("click", stopWatch);
  $("#open-library").addEventListener("click", showLibrary);
  $("#lib-back").addEventListener("click", () => { show("start"); renderResume(); });
  $("#lib-clear-files").addEventListener("click", async () => {
    if (!(await askConfirm("정리한 사진 목록을 지울까요?\n다음에 같은 폴더를 정리하면 모든 사진을 처음부터 다시 정리해요. 저장된 사람은 그대로예요.", "지우기", true))) return;
    await clearFiles(state.lib);
    renderResume();
    toast("정리 기록을 지웠어요.");
  });
  $("#lib-forget").addEventListener("click", async () => {
    if (!(await askConfirm("저장된 사람과 정리 기록을 모두 지울까요?\n이미 정리된 사진 폴더는 그대로 두고, 이 앱에 저장된 정보만 지워요.", "모두 지우기", true))) return;
    await forgetAll(state.lib);
    renderResume();
    show("start");
    toast("저장된 정보를 모두 지웠어요.");
  });

  $("#p-cancel").addEventListener("click", () => { state.cancel = true; $("#p-cancel").textContent = "멈추는 중…"; });
  $("#go").addEventListener("click", () => peopleResolve?.());
  $("#people-cancel").addEventListener("click", () => peopleCancel?.());
  $("#save-back").addEventListener("click", () => saveResolve?.("back"));
  $("#save-cancel").addEventListener("click", () => saveResolve?.(null));
  $("#save-go").addEventListener("click", chooseDelivery);
  $("#again").addEventListener("click", () => { state.urls.forEach(URL.revokeObjectURL); state.urls = []; show("start"); renderResume(); });

  // 폴더를 끌어다 놓기
  const onStart = () => $("#v-start").classList.contains("on"), veil = (on) => document.body.classList.toggle("dragging", on);
  window.addEventListener("dragover", (e) => { e.preventDefault(); if (onStart()) veil(true); });
  window.addEventListener("dragleave", (e) => { if (!e.relatedTarget) veil(false); });
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    veil(false);
    if (!onStart()) return;
    try {
      const item = [...e.dataTransfer.items].find((i) => i.kind === "file");
      // 드롭 이벤트가 끝나면 항목 정보가 사라지므로, 두 방식 모두 await 전에 먼저 받아 둔다
      const entry = item?.webkitGetAsEntry?.();
      const handleP = fsio.canPickFolder ? item?.getAsFileSystemHandle?.() : null;
      const handle = await handleP;
      if (handle?.kind === "directory") runSource({ handle }, { mode: needsWrite() && !(await fsio.ensurePermission(handle, "readwrite")) ? "ask" : state.mode });
      else if (entry?.isDirectory) runSource({ files: await readEntryTree(entry) }, { mode: state.mode });
      else toast("폴더를 끌어다 놓아 주세요.");
    } catch (err) { toast(friendly(err)); }
  });
  window.addEventListener("beforeunload", (e) => { if (state.running) e.preventDefault(); });
}

window.__photo = { state, runSource, watchTick, startWatch, stopWatch, showLibrary, renamePerson, renderResume, show }; // 개발·테스트용
init();
