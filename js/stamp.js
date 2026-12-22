// 사진 속에 찍힌 날짜 읽기. 필름 카메라의 날짜 인쇄(주황·붉은·노란 글자, 7세그먼트·점 모양·일반 서체)를 대상으로 한다.
//  1) 사진 아래쪽에서 인쇄 색(빨강~노랑 계열)만 골라 내고  2) 글자 덩어리로 나눠 같은 줄을 찾고
//  3) 덩어리마다 숫자 모양(여러 서체·7세그먼트·점 모양 견본)과 맞춰 읽고  4) 날짜 모양으로 해석한다. 날짜로 말이 안 되면 읽지 않은 것으로 한다.
// 별도 OCR 라이브러리 없이 동작한다(파일이 늘지 않고, 외부 요청도 없음).

const GW = 16, GH = 24; // 글자 모양을 비교하는 격자 크기
const BAND = 0.26; // 사진 아래쪽 이 비율만 본다
const MAX_STAMP_RATIO = 0.4; // 인쇄 색 픽셀이 아래쪽 띠의 40%를 넘으면 노을 같은 화면 전체라고 보고 건너뛴다
const MATCH_MAX = 0.18; // 숫자 모양 차이가 이보다 크면 못 읽은 것으로 본다
const SHARP_MARGIN = 0.03; // 한 번만 읽혔을 때 인정하는 기준: 가장 헷갈린 글자도 2등과 이만큼 차이가 나고
const SHARP_DIST = 0.09; // 모든 글자의 모양 차이가 이보다 작아야 한다
const MARGIN_MIN = 0.012; // 1등과 2등의 차이가 이보다 작으면 헷갈리는 글자로 본다

// ── 숫자 견본 ─────────────────────────────────────────────
const SEG = { 0: "abcdef", 1: "bc", 2: "abdeg", 3: "abcdg", 4: "bcfg", 5: "acdfg", 6: "acdefg", 7: "abc", 8: "abcdefg", 9: "abcdfg" };
const DOT5X7 = {
  0: ["01110", "10001", "10011", "10101", "11001", "10001", "01110"], 1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00010", "00100", "01000", "11111"], 3: ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"], 5: ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  6: ["00110", "01000", "10000", "11110", "10001", "10001", "01110"], 7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"], 9: ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

function newCanvas(w, h) {
  return typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
}

function drawSeven(ctx, ch, x, y, w, h, t, slant) {
  const hs = (h - 3 * t) / 2;
  const seg = {
    a: [x + t, y, w - 2 * t, t], b: [x + w - t, y + t, t, hs], c: [x + w - t, y + 2 * t + hs, t, hs],
    d: [x + t, y + h - t, w - 2 * t, t], e: [x, y + 2 * t + hs, t, hs], f: [x, y + t, t, hs], g: [x + t, y + t + hs, w - 2 * t, t],
  };
  ctx.save();
  ctx.transform(1, 0, -slant, 1, slant * h, 0);
  for (const s of SEG[ch]) ctx.fillRect(...seg[s]);
  ctx.restore();
}

function drawDots(ctx, ch, x, y, w, h, gap) {
  const rows = DOT5X7[ch], cw = w / 5, chh = h / 7, d = Math.min(cw, chh) * (1 - gap);
  rows.forEach((row, r) => [...row].forEach((v, c) => { if (v === "1") ctx.fillRect(x + c * cw + (cw - d) / 2, y + r * chh + (chh - d) / 2, d, d); }));
}

/** 견본 글자 하나를 그려서 {벡터, 가로세로비} 로 만든다 */
function glyphOf(draw) {
  const W = 96, H = 128, c = newCanvas(W, H), ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "#000"; ctx.textBaseline = "alphabetic";
  draw(ctx, W, H);
  const d = ctx.getImageData(0, 0, W, H).data, m = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) m[i] = d[i * 4] < 128 ? 1 : 0;
  return describe(m, W, 0, 0, W, H, dilate(m, W, H, 1));
}

let templates; // { 숫자: [{v, ar}] , sep: [...] }
function getTemplates() {
  if (templates) return templates;
  templates = { sep: [] };
  for (let n = 0; n <= 9; n++) {
    const ch = String(n), list = (templates[n] = []);
    for (const font of ["monospace", "sans-serif", "serif", "Arial Black, sans-serif", "Courier New, monospace"]) {
      for (const [weight, extra] of [["bold", 0], ["normal", 0], ["bold", 5], ["bold", 10]]) {
        const g = glyphOf((ctx, W, H) => {
          ctx.font = `${weight} 100px ${font}`; ctx.textAlign = "center"; ctx.fillText(ch, W / 2, H * 0.82);
          if (extra) { ctx.lineWidth = extra; ctx.lineJoin = "round"; ctx.strokeStyle = "#000"; ctx.strokeText(ch, W / 2, H * 0.82); } // 굵은 서체 견본
        });
        if (g) list.push(g);
      }
    }
    for (const [t, slant] of [[0.16, 0], [0.22, 0], [0.12, 0], [0.16, 0.18]]) {
      const g = glyphOf((ctx, W, H) => drawSeven(ctx, ch, 20, 12, 52, 104, t * 52, slant));
      if (g) list.push(g);
    }
    for (const gap of [0.15, 0.35]) {
      const g = glyphOf((ctx, W, H) => drawDots(ctx, ch, 16, 12, 62, 104, gap));
      if (g) list.push(g);
    }
  }
  for (const ch of ["/", "\\"]) { // 구분 표시 중 모양으로 가려낼 것은 비스듬한 선뿐(점·막대는 크기로 이미 따로 처리하고, 상자에 맞추면 굵은 숫자와 헷갈린다)
    for (const font of ["monospace", "sans-serif"]) {
      const g = glyphOf((ctx, W, H) => { ctx.font = `bold 100px ${font}`; ctx.textAlign = "center"; ctx.fillText(ch, W / 2, H * 0.82); });
      if (g) templates.sep.push(g);
    }
  }
  return templates;
}

/** 글자의 구멍 수. 상자 둘레에서 바깥 빈 곳을 채워 나가고, 남은 빈 영역(작은 점은 제외)을 센다.
 *  8은 2개, 0·6·9는 1개, 1·2·3·5·7은 0개 — 굵기·서체가 달라도 거의 변하지 않아 비슷한 숫자를 가르는 데 쓴다. */
function countHoles(mask, stride, x0, y0, x1, y1) {
  const w = x1 - x0, h = y1 - y0, pw = w + 2, ph = h + 2, g = new Uint8Array(pw * ph);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[(y + 1) * pw + x + 1] = mask[(y0 + y) * stride + x0 + x] ? 1 : 0;
  const fill = (start, mark) => {
    const st = [start]; g[start] = mark; let n = 0;
    while (st.length) {
      const q = st.pop(); n++;
      const qx = q % pw, qy = (q / pw) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = qx + dx, ny = qy + dy;
        if (nx < 0 || ny < 0 || nx >= pw || ny >= ph) continue;
        const k = ny * pw + nx;
        if (g[k] === 0) { g[k] = mark; st.push(k); }
      }
    }
    return n;
  };
  fill(0, 2); // 바깥 빈 곳
  let holes = 0;
  for (let i = 0; i < g.length; i++) if (g[i] === 0 && fill(i, 3) >= Math.max(3, 0.004 * w * h)) holes++;
  return holes;
}

// ── 글자 덩어리 → 모양 벡터 ────────────────────────────────
/** 마스크(0/1)의 한 영역을 GW×GH 격자의 밀도로 줄인다(영역은 글자 잉크의 바깥 상자에 맞춘다) */
function describe(mask, stride, x0, y0, x1, y1, holeMask = mask) {
  let minX = x1, minY = y1, maxX = x0 - 1, maxY = y0 - 1;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (mask[y * stride + x]) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
  if (maxX < minX) return null;
  const w = maxX - minX + 1, h = maxY - minY + 1, v = new Float32Array(GW * GH);
  for (let gy = 0; gy < GH; gy++) {
    const sy0 = minY + (gy * h) / GH, sy1 = minY + ((gy + 1) * h) / GH;
    for (let gx = 0; gx < GW; gx++) {
      const sx0 = minX + (gx * w) / GW, sx1 = minX + ((gx + 1) * w) / GW;
      let sum = 0, cnt = 0;
      for (let y = Math.floor(sy0); y < Math.max(Math.ceil(sy1), Math.floor(sy0) + 1); y++) {
        for (let x = Math.floor(sx0); x < Math.max(Math.ceil(sx1), Math.floor(sx0) + 1); x++) { sum += mask[y * stride + x] || 0; cnt++; }
      }
      v[gy * GW + gx] = sum / cnt;
    }
  }
  // 구멍 수: 원래 마스크(굵은 서체는 여기서 구멍이 보임)와 키운 마스크(7세그먼트·점 모양은 틈이 메워져야 구멍이 생김) 중 많이 잡히는 쪽
  const box = [minX, minY, maxX + 1, maxY + 1];
  const holes = Math.max(countHoles(mask, stride, ...box), holeMask === mask ? 0 : countHoles(holeMask, stride, ...box));
  return { v: soften(v), ar: w / h, holes, ink: { x0: minX, x1: maxX + 1 } };
}

/** 3x3 평균으로 살짝 흐리게 — 글자 굵기·번짐이 달라도 모양이 비슷하면 가깝게 보이도록 */
function soften(v) {
  const out = new Float32Array(v.length);
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
    let sum = 0, cnt = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy >= 0 && yy < GH && xx >= 0 && xx < GW) { sum += v[yy * GW + xx]; cnt++; }
    }
    out[y * GW + x] = sum / cnt;
  }
  return out;
}

function dist(a, b) {
  let s = 0;
  for (let i = 0; i < a.v.length; i++) { const d = a.v[i] - b.v[i]; s += d * d; }
  const da = Math.log(a.ar / b.ar); // 가로세로비 차이(1은 폭이 아주 좁다)
  return s / a.v.length + 0.03 * da * da + 0.012 * Math.abs(a.holes - b.holes);
}

/** 덩어리 하나를 읽는다: {ch: '0'~'9' | 'sep', d: 차이, margin: 2등과의 차이} 또는 null */
function classify(g) {
  const T = getTemplates();
  let best = { ch: null, d: Infinity }, second = Infinity;
  const scan = (list, ch) => {
    let m = Infinity;
    for (const t of list) { const d = dist(g, t); if (d < m) m = d; }
    if (m < best.d) { second = best.d; best = { ch, d: m }; } else if (m < second) second = m;
  };
  for (let n = 0; n <= 9; n++) scan(T[n], String(n));
  if (g.ar < 0.8) scan(T.sep, "sep"); // 비스듬한 선은 폭이 좁다
  return { ...best, margin: second - best.d };
}

// ── 사진에서 글자 덩어리 찾기 ──────────────────────────────
function stampMask(img) {
  const { data, width: W, height: H } = img;
  const y0 = Math.floor(H * (1 - BAND)), h = H - y0, mask = new Uint8Array(W * h);
  let n = 0;
  for (let y = 0; y < h; y++) {
    let o = (y0 + y) * W * 4;
    for (let x = 0; x < W; x++, o += 4) {
      const r = data[o], g = data[o + 1], b = data[o + 2];
      if (r > 130 && r - b > 75 && b < r * 0.6 && g >= b) { mask[y * W + x] = 1; n++; } // 빨강~주황~노랑 계열(번져서 옅어진 가장자리까지)
    }
  }
  return { mask, W, h, y0, n };
}

function dilate(mask, W, H, r) {
  const tmp = new Uint8Array(W * H), out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(W - 1, x + r) && !v; k++) v = mask[y * W + k];
    tmp[y * W + x] = v;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(H - 1, y + r) && !v; k++) v = tmp[k * W + x];
    out[y * W + x] = v;
  }
  return out;
}

function components(mask, W, H) {
  const seen = new Uint8Array(W * H), comps = [], stack = [];
  for (let i = 0; i < W * H; i++) {
    if (!mask[i] || seen[i]) continue;
    let x0 = W, y0 = H, x1 = -1, y1 = -1, area = 0;
    stack.push(i); seen[i] = 1;
    while (stack.length) {
      const p = stack.pop(), px = p % W, py = (p / W) | 0;
      area++; if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
      if (px > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
      if (px < W - 1 && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
      if (py > 0 && mask[p - W] && !seen[p - W]) { seen[p - W] = 1; stack.push(p - W); }
      if (py < H - 1 && mask[p + W] && !seen[p + W]) { seen[p + W] = 1; stack.push(p + W); }
    }
    comps.push({ x0, y0, x1: x1 + 1, y1: y1 + 1, w: x1 - x0 + 1, h: y1 - y0 + 1, area, cx: (x0 + x1 + 1) / 2, cy: (y0 + y1 + 1) / 2 });
  }
  return comps;
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

/** 같은 줄에 있고 높이가 비슷한 덩어리가 가장 많은 줄을 찾는다 */
function pickLine(comps) {
  let best = null;
  for (const a of comps) {
    const line = comps.filter((c) => Math.abs(c.cy - a.cy) < 0.4 * a.h && c.h >= 0.6 * a.h && c.h <= 1.6 * a.h);
    const score = line.length;
    if (!best || score > best.score) best = { score, line };
  }
  return best;
}

// ── 날짜 해석 ─────────────────────────────────────────────
function validDate(y, m, d) {
  const now = new Date().getFullYear();
  if (y < 1975 || y > now + 1 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(y, m - 1, d);
  return t.getFullYear() === y && t.getMonth() === m - 1 && t.getDate() === d ? { y, m, d } : null;
}

const fullYear = (yy) => { const now = new Date().getFullYear() % 100; return yy > now + 1 ? 1900 + yy : 2000 + yy; };

/** 숫자 묶음(문자열 배열) → 날짜. 연·월·일 순서만 읽는다. */
function parseGroups(groups) {
  if (groups.length === 1) { // 구분이 없는 경우: 980925 / 19980925
    const s = groups[0];
    if (s.length === 6) return validDateYMD(s.slice(0, 2), s.slice(2, 4), s.slice(4, 6));
    if (s.length === 8) return validDateYMD(s.slice(0, 4), s.slice(4, 6), s.slice(6, 8));
    return null;
  }
  if (groups.length >= 3) {
    const [a, b, c] = groups;
    if ((a.length === 2 || a.length === 4) && b.length <= 2 && c.length <= 2) return validDateYMD(a, b, c);
  }
  return null;
}
function validDateYMD(a, b, c) {
  const y = a.length === 4 ? +a : fullYear(+a);
  return validDate(y, +b, +c);
}

/** 덩어리 하나를 읽는다. 폭이 한 글자보다 훨씬 넓으면 붙은 글자로 보고, 글자 사이의 가장 가는 곳(세로 투영의 골짜기)에서
 *  자른 여러 후보 중 글자 모양이 가장 잘 맞는 것을 쓴다. */
function readBlob(mask, grown, W, c, H0) {
  const one = (x0, x1) => {
    const g = describe(mask, W, x0, c.y0, x1, c.y1, grown);
    if (!g) return null;
    const r = classify(g);
    return { ch: r.ch, d: r.d, margin: r.margin, x0: g.ink.x0, x1: g.ink.x1, ar: g.ar }; // 위치는 자른 칸이 아니라 잉크가 실제로 있는 범위
  };
  const digitW = 0.62 * H0;
  const k0 = Math.round((c.w + 0.15 * H0) / (digitW + 0.15 * H0));
  const single = one(c.x0, c.x1);
  // 숫자 한 글자는 폭이 높이의 0.95배를 넘지 않는다. 넘으면 붙은 글자 여러 개이니 반드시 쪼개 본다(예: 좁은 1이 옆 숫자와 붙은 덩어리를
  // 한 글자로 읽으면 '12'가 '2'가 되어 틀린 날짜가 나올 수 있다)
  const mustSplit = c.w / c.h > 0.95;
  if (!mustSplit && single && single.ch !== null && single.d <= MATCH_MAX) return { ok: true, items: [single] };
  const candidates = [];
  if (!mustSplit && single) candidates.push([single]);
  if (c.w > 0.8 * digitW) {
    const proj = new Float32Array(c.w);
    for (let y = c.y0; y < c.y1; y++) for (let x = 0; x < c.w; x++) proj[x] += mask[y * W + c.x0 + x];
    const valley = (lo, hi) => { let bx = lo, bv = Infinity; for (let x = Math.max(1, lo); x <= Math.min(c.w - 1, hi); x++) if (proj[x] < bv) { bv = proj[x]; bx = x; } return bx; };
    const cutSets = [];
    // (a) 기대 위치 근처의 골짜기에서 자르기
    for (const k of new Set([k0 - 1, k0, k0 + 1])) {
      if (k < 2 || k > 8) continue;
      const cuts = [];
      for (let i = 1; i < k; i++) { const e = Math.round((c.w * i) / k), win = Math.max(2, Math.round(0.28 * (c.w / k))); cuts.push(valley(e - win, e + win)); }
      cutSets.push(cuts);
    }
    // (b) 가운데 영역 전체에서 가장 가는 곳 하나(폭이 다른 두 글자가 붙은 경우: 1 + 2 …)
    cutSets.push([valley(Math.round(c.w * 0.2), Math.round(c.w * 0.8))]);
    for (const cuts of cutSets) {
      const xs = [c.x0, ...cuts.map((x) => c.x0 + x), c.x1];
      const parts = [];
      for (let i = 0; i < xs.length - 1; i++) { if (xs[i + 1] - xs[i] < 3) break; const it = one(xs[i], xs[i + 1]); if (!it) break; parts.push(it); }
      if (parts.length === xs.length - 1) candidates.push(parts);
    }
  }
  let best = null, bestScore = Infinity;
  for (const parts of candidates) {
    if (parts.some((p) => p.ch === null || p.d > MATCH_MAX || p.ar > 1.0)) continue;
    const score = parts.reduce((a, p) => a + p.d, 0) / parts.length;
    if (score < bestScore) { bestScore = score; best = parts; }
  }
  if (best) return { ok: true, items: best };
  const worst = single ?? { ch: null, d: Infinity };
  return { ok: false, ch: worst.ch, d: worst.d, tried: [] };
}

/** img: {data(RGBA), width, height} → {y,m,d,raw} 또는 null.
 *  글자 덩어리를 합치는 정도(1·2·3)를 바꿔 가며 시도한다: 7세그먼트·점 모양은 합쳐야 한 글자로 읽히고,
 *  붙어 있는 서체는 덜 합쳐야 글자가 갈라진다. 날짜로 읽히는 첫 결과를 쓴다. */
export const trace = []; // 시험용: 읽지 못한 이유
const no = (why) => { trace.push(why); return null; };

export function readStamp(img) {
  trace.length = 0;
  const m = stampMask(img);
  if (m.n < 40 || m.n > m.W * m.h * MAX_STAMP_RATIO) return no(`인쇄 색 픽셀 ${m.n}개`);
  const scale = Math.max(1, Math.round(Math.min(m.W, img.height) / 700));
  // 글자를 합치는 정도를 달리해 세 번 읽는다. 틀리게 읽는 것이 못 읽는 것보다 나쁘므로 아래 둘 중 하나일 때만 인정한다:
  //  (a) 서로 다른 두 번 이상이 같은 날짜로 읽음  (b) 한 번만 읽혔어도 글자마다 모양이 아주 선명하게 맞음
  // 서로 다른 날짜로 읽힌 것이 섞이면 어느 쪽도 믿을 수 없으니 읽지 않는다.
  const found = [];
  for (const k of [1, 2, 3]) {
    const r = attempt(img, m, Math.max(1, Math.round((k * scale * 2) / 3)));
    if (r) found.push(r);
  }
  if (!found.length) return null;
  const key = (r) => `${r.y}-${r.m}-${r.d}`;
  if (new Set(found.map(key)).size > 1) return no(`서로 다른 날짜로 읽힘: ${found.map(key).join(" / ")}`);
  const best = found.reduce((a, b) => (b.conf > a.conf ? b : a));
  const sharp = best.conf >= SHARP_MARGIN && best.maxD <= SHARP_DIST;
  return found.length >= 2 || sharp ? best : no(`한 번만 읽혀서 확신 부족 (여유 ${best.conf.toFixed(3)}, 차이 ${best.maxD.toFixed(3)})`);
}

function attempt(img, { mask, W, h, y0 }, radius) {
  const grown = dilate(mask, W, h, radius);
  const comps = components(grown, W, h).filter((c) => c.h >= 10 && c.h <= h * 0.9 && c.area >= 18 && c.w <= c.h * 4);
  if (comps.length < 3) return no(`r${radius}: 덩어리 ${comps.length}개`);
  const pick = pickLine(comps);
  if (!pick || pick.line.length < 3) return no(`r${radius}: 같은 줄 덩어리 부족`);

  const H0 = median(pick.line.map((c) => c.h));
  const left = Math.min(...pick.line.map((c) => c.x0)) - H0, right = Math.max(...pick.line.map((c) => c.x1)) + H0;
  const top = Math.min(...pick.line.map((c) => c.y0)) - H0 * 0.3, bottom = Math.max(...pick.line.map((c) => c.y1)) + H0 * 0.3;
  // 숫자 덩어리(줄에 있는 것)와, 그 줄 안의 작은 덩어리(점·쌍점·작은따옴표 등 → 구분 표시)
  const lineComps = pick.line.slice().sort((a, b) => a.x0 - b.x0);
  const marks = comps.filter((c) => !pick.line.includes(c) && c.h < 0.6 * H0 && c.cx > left && c.cx < right && c.cy > top && c.cy < bottom);
  const digitW = 0.62 * H0; // 숫자 한 글자의 대략적인 폭

  const items = [], tried = [];
  let conf = 1;
  for (const c of lineComps) {
    const seg = readBlob(mask, grown, W, c, H0);
    if (!seg.ok) { tried.push(...seg.tried); return no(`r${radius}: 못 읽는 글자 ${c.w}x${c.h} d=${seg.d.toFixed(3)} → ${seg.ch} [${tried.join(",")}]`); } // 읽을 수 없는 글자가 섞이면 날짜로 보지 않는다
    for (const it of seg.items) { items.push(it); tried.push(`${it.ch}:${it.d.toFixed(2)}`); conf = Math.min(conf, it.margin); }
  }
  const digits = items.filter((i) => i.ch !== "sep");
  const firstX = digits[0]?.x0 ?? 0;
  const apostrophe = marks.some((m) => m.cx < firstX && firstX - m.cx < 1.2 * H0 && m.h < 0.6 * H0 && m.cy < top + (bottom - top) * 0.55);
  const minDigits = apostrophe ? 4 : 5; // '03 5 7 처럼 월·일이 한 자리인 4자리 날짜는 작은따옴표 연도일 때만
  if (digits.length < minDigits || digits.length > 14) return no(`r${radius}: 숫자 ${digits.length}개`);
  const weak = digits.find((i) => i.margin < MARGIN_MIN);
  if (weak) return no(`r${radius}: 헷갈림 ${weak.ch} m=${weak.margin.toFixed(3)} d=${weak.d.toFixed(3)}`);

  // 숫자를 묶음으로 나눈다. 묶음 사이는 간격이 확 넓다. 다만 7세그먼트의 1처럼 칸의 한쪽에 붙어 찍히는 글자 때문에
  // 한 가지 간격(왼쪽끼리·중심끼리·오른쪽끼리)만으로는 속기 쉬워서, 세 가지 간격이 모두 넓을 때만 경계로 본다.
  const sp = (f) => digits.slice(1).map((d, i) => f(d) - f(digits[i]));
  const L = sp((d) => d.x0), C = sp((d) => (d.x0 + d.x1) / 2), R = sp((d) => d.x1);
  const [mL, mC, mR] = [L, C, R].map((a) => (a.length ? median(a) : 1));
  const groups = [[digits[0]]];
  for (let i = 1; i < digits.length; i++) {
    const a = digits[i - 1], b = digits[i];
    const mark = marks.some((m) => m.cx > a.x1 - 2 && m.cx < b.x0 + 2) || items.some((s) => s.ch === "sep" && s.x0 >= a.x1 - 2 && s.x1 <= b.x0 + 2);
    const wide = L[i - 1] > 1.4 * mL && C[i - 1] > 1.4 * mC && R[i - 1] > 1.4 * mR;
    if (mark || wide) groups.push([b]); else groups[groups.length - 1].push(b);
  }
  const strs = groups.map((g) => g.map((i) => i.ch).join(""));
  const date = parseGroups(strs);
  const maxD = Math.max(...digits.map((i) => i.d));
  return date ? { ...date, raw: strs.join(" "), conf, maxD, box: { x: left, y: y0 + top, w: right - left, h: bottom - top } } : no(`r${radius}: 날짜 아님 [${strs.join(" ")}]`);
}

export const _internals = { stampMask, dilate, components, pickLine, describe, classify, getTemplates, dist, countHoles }; // 시험용
