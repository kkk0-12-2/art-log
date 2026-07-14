"use strict";

/* ================= IndexedDB ================= */

const DB_NAME = "artlog";
const DB_VERSION = 1;
let db;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains("visits")) {
        const v = d.createObjectStore("visits", { keyPath: "id" });
        v.createIndex("date", "date");
      }
      if (!d.objectStoreNames.contains("photos")) {
        const p = d.createObjectStore("photos", { keyPath: "id" });
        p.createIndex("visitId", "visitId");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const result = fn(s);
    t.oncomplete = () => resolve(result && result.result !== undefined ? result.result : undefined);
    t.onerror = () => reject(t.error);
  });
}

function getAll(store, indexName, key) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, "readonly");
    const s = t.objectStore(store);
    const src = indexName ? s.index(indexName) : s;
    const req = key !== undefined ? src.getAll(key) : src.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ================= 画像処理 ================= */

function fileToImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = reject;
    img.src = url;
  });
}

function drawToBlob(img, maxSize, quality) {
  const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
  const w = Math.round(img.width * scale);
  const h = Math.round(img.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d").drawImage(img, 0, 0, w, h);
  return new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
}

async function processImageFile(file) {
  const img = await fileToImage(file);
  const blob = await drawToBlob(img, 1600, 0.82);   // 保存用
  const thumb = await drawToBlob(img, 320, 0.7);    // 一覧用サムネイル
  return { blob, thumb };
}

/* ================= OCR(写真の文字読み取り) ================= */
// Tesseract.js をローカル同梱で実行。画像は端末外に出ない・API不要・無料。

let ocrWorker = null;      // 使い回すワーカー(初期化は重いので1回だけ)
let ocrWorkerInit = null;  // 初期化中の Promise

async function getOCRWorker() {
  if (ocrWorker) return ocrWorker;
  if (ocrWorkerInit) return ocrWorkerInit;
  if (typeof Tesseract === "undefined") throw new Error("OCRライブラリを読み込めませんでした");
  ocrWorkerInit = Tesseract.createWorker("jpn", 1, {
    workerPath: "vendor/tesseract/worker.min.js",
    corePath: "vendor/tesseract/",
    langPath: "tessdata/",
    logger: m => {
      if (m.status === "recognizing text") {
        setOcrStatus(`読み取り中… ${Math.round(m.progress * 100)}%`);
      } else if (m.status && m.progress !== undefined) {
        setOcrStatus(`準備中… (${m.status})`);
      }
    },
  }).then(w => { ocrWorker = w; return w; });
  return ocrWorkerInit;
}

function setOcrStatus(text) {
  const el = $("ocr-status");
  if (el) el.textContent = text;
}

async function runOCR(blob) {
  const overlay = $("ocr-overlay");
  const textArea = $("ocr-text");
  const actions = $("ocr-actions");
  overlay.hidden = false;
  textArea.hidden = true;
  actions.hidden = true;
  setOcrStatus("準備中…(初回はモデルの読み込みに10〜20秒ほどかかります)");
  try {
    const worker = await getOCRWorker();
    setOcrStatus("読み取り中…");
    const { data } = await worker.recognize(blob);
    const text = (data.text || "").replace(/[ \t]+\n/g, "\n").trim();
    if (!text) {
      setOcrStatus("文字を読み取れませんでした。別の写真か、明るく正面から撮ったものでお試しください。");
      return;
    }
    setOcrStatus("読み取り結果(手直しできます):");
    textArea.value = text;
    textArea.hidden = false;
    actions.hidden = false;
  } catch (e) {
    setOcrStatus("読み取りに失敗しました: " + e.message);
  }
}

function closeOCR() {
  $("ocr-overlay").hidden = true;
}

/* ================= EXIF(撮影日時・GPS) ================= */

async function readExif(file) {
  try {
    const buf = await file.slice(0, 256 * 1024).arrayBuffer();
    const v = new DataView(buf);
    if (v.getUint16(0) !== 0xFFD8) return {}; // JPEG以外
    let off = 2;
    while (off + 4 < v.byteLength) {
      const marker = v.getUint16(off);
      if ((marker & 0xFF00) !== 0xFF00 || marker === 0xFFDA) break;
      if (marker === 0xFFE1 && v.getUint32(off + 4) === 0x45786966 /* "Exif" */) {
        return parseTiff(v, off + 10);
      }
      off += 2 + v.getUint16(off + 2);
    }
  } catch { /* 読めなければ何も返さない */ }
  return {};
}

function parseTiff(v, tiff) {
  const little = v.getUint16(tiff) === 0x4949;
  const u16 = o => v.getUint16(tiff + o, little);
  const u32 = o => v.getUint32(tiff + o, little);

  const readIFD = dirOff => {
    const tags = new Map();
    const n = u16(dirOff);
    for (let i = 0; i < n; i++) {
      const e = dirOff + 2 + i * 12;
      tags.set(u16(e), e);
    }
    return tags;
  };
  const ascii = entry => {
    const count = u32(entry + 4);
    const strOff = count <= 4 ? entry + 8 : u32(entry + 8);
    let s = "";
    for (let i = 0; i < count - 1; i++) s += String.fromCharCode(v.getUint8(tiff + strOff + i));
    return s;
  };
  const rationals = (entry, n) => {
    const valOff = u32(entry + 8);
    const out = [];
    for (let i = 0; i < n; i++) out.push(u32(valOff + i * 8) / u32(valOff + i * 8 + 4));
    return out;
  };

  const result = {};
  const ifd0 = readIFD(u32(4));

  if (ifd0.has(0x8769)) { // Exif IFD
    const exif = readIFD(u32(ifd0.get(0x8769) + 8));
    if (exif.has(0x9003)) { // DateTimeOriginal "YYYY:MM:DD HH:MM:SS"
      const m = ascii(exif.get(0x9003)).match(/^(\d{4}):(\d{2}):(\d{2})/);
      if (m) result.date = `${m[1]}-${m[2]}-${m[3]}`;
    }
  }
  if (ifd0.has(0x8825)) { // GPS IFD
    const gps = readIFD(u32(ifd0.get(0x8825) + 8));
    if (gps.has(0x0002) && gps.has(0x0004)) {
      const toDeg = r => r[0] + r[1] / 60 + r[2] / 3600;
      let lat = toDeg(rationals(gps.get(0x0002), 3));
      let lng = toDeg(rationals(gps.get(0x0004), 3));
      if (gps.has(0x0001) && ascii(gps.get(0x0001)) === "S") lat = -lat;
      if (gps.has(0x0003) && ascii(gps.get(0x0003)) === "W") lng = -lng;
      if (isFinite(lat) && isFinite(lng) && (lat !== 0 || lng !== 0)) {
        result.lat = lat;
        result.lng = lng;
      }
    }
  }
  return result;
}

/* ================= 状態 ================= */

let currentView = "timeline";
let detailVisitId = null;       // 詳細表示中の訪問ID
let backTarget = "timeline";    // 詳細から戻る先
let backArtist = null;          // アーティスト詳細から来た場合の名前

// フォーム編集中の写真: {id?, kind, blob, thumb, removed?}
let formPhotos = [];
let formArtists = [];
let dateLocked = false;  // true なら EXIF で鑑賞日を上書きしない
let formGps = null;      // 写真から拾った位置情報 {lat, lng}(地図機能で使う)
let formCoverId = null;  // 表紙に指定した写真の id(未指定なら自動)
let objectURLs = [];            // 描画のたびに revoke する URL

function freeURLs() {
  objectURLs.forEach(u => URL.revokeObjectURL(u));
  objectURLs = [];
}

function makeURL(blob) {
  const u = URL.createObjectURL(blob);
  objectURLs.push(u);
  return u;
}

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// URLを正規化。スキーム省略なら https:// を補い、http(s) 以外(javascript: 等)は弾く。
function normalizeURL(raw) {
  const s = (raw || "").trim();
  if (!s) return "";
  const withScheme = /^https?:\/\//i.test(s) ? s : "https://" + s;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.href;
  } catch {
    return "";
  }
}

// リンクの表示ラベル。長いURLはドメイン名だけ見せる。
function linkLabel(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, "") + (u.pathname !== "/" ? "…" : "");
  } catch {
    return url;
  }
}

/* ================= 画面切り替え ================= */

function showView(name) {
  freeURLs();
  currentView = name;
  for (const v of ["timeline", "photos", "artists", "detail", "form"]) {
    $("view-" + v).hidden = v !== name;
  }
  document.querySelectorAll(".tab").forEach(t => {
    t.classList.toggle("active", t.dataset.view === name);
  });
  $("fab").hidden = name === "form";
  window.scrollTo(0, 0);
}

/* ================= タイムライン ================= */

const fmtDate = d => {
  const [y, m, day] = d.split("-");
  const dow = ["日", "月", "火", "水", "木", "金", "土"][new Date(d + "T00:00:00").getDay()];
  return `${y}年${+m}月${+day}日(${dow})`;
};

let timelineSeq = 0; // 検索の連続入力などで並走した古い描画を破棄するための世代番号

async function renderTimeline() {
  const seq = ++timelineSeq;
  showView("timeline");
  const q = $("search-input").value.trim().toLowerCase();
  let visits = await getAll("visits");
  visits.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);

  if (q) {
    const keywords = q.split(/[\s　]+/).filter(Boolean);
    visits = visits.filter(v => {
      const text = [v.title, v.venue, v.notes, ...v.artists].join(" ").toLowerCase();
      return keywords.every(k => text.includes(k));
    });
  }

  const frag = document.createDocumentFragment();
  let currentMonth = "";
  for (const v of visits) {
    const month = v.date.slice(0, 7);
    if (month !== currentMonth) {
      currentMonth = month;
      const h = document.createElement("div");
      h.className = "month-heading";
      const [y, m] = month.split("-");
      h.textContent = `${y}年${+m}月`;
      frag.appendChild(h);
    }
    frag.appendChild(await buildVisitCard(v));
  }

  if (seq !== timelineSeq) return; // より新しい描画が始まっていたら捨てる
  const list = $("timeline-list");
  list.innerHTML = "";
  list.appendChild(frag);
  $("timeline-empty").hidden = visits.length > 0 || !!q;
}

async function buildVisitCard(v) {
  const card = document.createElement("div");
  card.className = "visit-card";
  card.innerHTML = `
    <div class="visit-info">
      <div class="visit-date">${fmtDate(v.date)}</div>
      <div class="visit-title">${esc(v.title || "無題")}</div>
      ${v.venue ? `<div class="visit-venue">${esc(v.venue)}</div>` : ""}
      <div class="chips mini">${v.artists.map(a => `<span class="chip">${esc(a)}</span>`).join("")}</div>
    </div>`;

  const photos = await getAll("photos", "visitId", v.id);
  // 表紙: 明示指定があればそれを、なければ最初の作品写真、最後に任意の1枚
  const cover = v.coverId && photos.find(p => p.id === v.coverId);
  const first = cover || photos.find(p => p.kind === "photo") || photos[0];
  let thumbEl;
  if (first) {
    thumbEl = document.createElement("img");
    thumbEl.className = "visit-thumb";
    thumbEl.src = makeURL(first.thumb || first.blob);
    thumbEl.alt = "";
  } else {
    thumbEl = document.createElement("div");
    thumbEl.className = "visit-thumb placeholder";
    thumbEl.textContent = "🖼";
  }
  card.prepend(thumbEl);
  card.addEventListener("click", () => renderDetail(v.id, currentView === "artists" ? "artists" : "timeline"));
  return card;
}

/* ================= 写真ウォール ================= */

async function renderPhotoWall() {
  showView("photos");
  const visits = await getAll("visits");
  const vmap = new Map(visits.map(v => [v.id, v]));
  const photos = await getAll("photos");
  photos.sort((a, b) => {
    const da = vmap.get(a.visitId)?.date || "";
    const db = vmap.get(b.visitId)?.date || "";
    return db.localeCompare(da);
  });

  const wall = $("photo-wall");
  wall.innerHTML = "";
  $("photos-empty").hidden = photos.length > 0;

  for (const p of photos) {
    const img = document.createElement("img");
    img.src = makeURL(p.thumb || p.blob);
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("click", () => openLightbox(p.blob, vmap.get(p.visitId)));
    wall.appendChild(img);
  }
}

/* ================= アーティスト ================= */

async function renderArtists() {
  showView("artists");
  backArtist = null;
  const visits = await getAll("visits");
  const map = new Map();
  for (const v of visits) {
    for (const a of v.artists) {
      map.set(a, (map.get(a) || 0) + 1);
    }
  }
  const names = [...map.keys()].sort((a, b) => a.localeCompare(b, "ja"));

  const list = $("artist-list");
  list.innerHTML = "";
  $("artists-empty").hidden = names.length > 0;

  for (const name of names) {
    const row = document.createElement("div");
    row.className = "artist-row";
    row.innerHTML = `<span class="artist-name">${esc(name)}</span>
      <span class="artist-count">${map.get(name)}回</span>`;
    row.addEventListener("click", () => renderArtistDetail(name));
    list.appendChild(row);
  }
}

async function renderArtistDetail(name) {
  showView("artists");
  backArtist = name;
  const visits = (await getAll("visits"))
    .filter(v => v.artists.includes(name))
    .sort((a, b) => b.date.localeCompare(a.date));

  const list = $("artist-list");
  list.innerHTML = "";
  $("artists-empty").hidden = true;

  const head = document.createElement("div");
  head.className = "section-heading";
  head.innerHTML = `<button class="back-btn">←</button><h2>${esc(name)}(${visits.length}回)</h2>`;
  head.querySelector(".back-btn").addEventListener("click", renderArtists);
  list.appendChild(head);

  for (const v of visits) {
    list.appendChild(await buildVisitCard(v));
  }
}

/* ================= 詳細 ================= */

async function renderDetail(id, from) {
  const v = await new Promise((res, rej) => {
    const req = db.transaction("visits", "readonly").objectStore("visits").get(id);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
  if (!v) return renderTimeline();

  showView("detail");
  detailVisitId = id;
  backTarget = from || "timeline";

  const photos = await getAll("photos", "visitId", id);
  const works = photos.filter(p => p.kind === "photo");
  const handouts = photos.filter(p => p.kind === "handout");

  const c = $("detail-content");
  c.innerHTML = `
    <div class="section-heading">
      <button class="back-btn" id="detail-back">←</button>
      <h2>鑑賞記録</h2>
    </div>
    <p class="detail-date">${fmtDate(v.date)}</p>
    <h2 class="detail-title">${esc(v.title || "無題")}</h2>
    ${v.venue ? `<p class="detail-venue">📍 ${esc(v.venue)}</p>` : ""}
    ${v.url ? `<p class="detail-link"><a href="${esc(v.url)}" target="_blank" rel="noopener noreferrer">🔗 ${esc(linkLabel(v.url))}</a></p>` : ""}
    <div class="chips" id="detail-artists"></div>
    ${v.notes ? `<div class="detail-notes">${esc(v.notes)}</div>` : ""}
    ${works.length ? `<div class="detail-section-label">作品の写真</div><div class="photo-grid" id="detail-photos"></div>` : ""}
    ${handouts.length ? `<div class="detail-section-label">配布テキスト</div><div class="photo-grid" id="detail-handouts"></div>` : ""}
    <div class="detail-actions">
      <button class="btn secondary" id="btn-edit">編集</button>
      <button class="btn danger" id="btn-delete">削除</button>
    </div>`;

  const chipArea = $("detail-artists");
  for (const a of v.artists) {
    const chip = document.createElement("button");
    chip.className = "chip";
    chip.textContent = a;
    chip.addEventListener("click", () => renderArtistDetail(a));
    chipArea.appendChild(chip);
  }

  const fillGrid = (elId, items) => {
    const grid = $(elId);
    if (!grid) return;
    for (const p of items) {
      const img = document.createElement("img");
      img.src = makeURL(p.thumb || p.blob);
      img.alt = "";
      img.addEventListener("click", () => openLightbox(p.blob, v));
      grid.appendChild(img);
    }
  };
  fillGrid("detail-photos", works);
  fillGrid("detail-handouts", handouts);

  $("detail-back").addEventListener("click", goBack);
  $("btn-edit").addEventListener("click", () => openForm(v, photos));
  $("btn-delete").addEventListener("click", async () => {
    if (!confirm("この記録を削除しますか?写真も一緒に削除されます。")) return;
    await tx("visits", "readwrite", s => s.delete(id));
    await tx("photos", "readwrite", s => { photos.forEach(p => s.delete(p.id)); });
    goBack();
  });
}

function goBack() {
  if (backTarget === "artists") {
    backArtist ? renderArtistDetail(backArtist) : renderArtists();
  } else if (backTarget === "photos") {
    renderPhotoWall();
  } else {
    renderTimeline();
  }
}

/* ================= ライトボックス ================= */

let lightboxURL = null;

function openLightbox(blob, visit) {
  lightboxURL = URL.createObjectURL(blob);
  $("lightbox-img").src = lightboxURL;

  const cap = $("lightbox-caption");
  if (visit) {
    $("lc-title").textContent = visit.title || "無題";
    $("lc-meta").textContent = [fmtDate(visit.date), visit.venue].filter(Boolean).join("  /  ");
    $("lc-artists").textContent = visit.artists.join("、");
    // 詳細画面から開いたときは「記録を開く」ボタンは冗長なので隠す
    const openBtn = $("lc-open");
    openBtn.hidden = currentView === "detail";
    openBtn.onclick = e => {
      e.stopPropagation();
      closeLightbox();
      renderDetail(visit.id, currentView === "photos" ? "photos" : backTarget);
    };
    cap.hidden = false;
  } else {
    cap.hidden = true;
  }
  $("lightbox").hidden = false;
}

function closeLightbox() {
  $("lightbox").hidden = true;
  $("lightbox-img").src = "";
  if (lightboxURL) { URL.revokeObjectURL(lightboxURL); lightboxURL = null; }
}

/* ================= フォーム ================= */

async function openForm(visit, photos) {
  showView("form");
  formArtists = visit ? [...visit.artists] : [];
  formPhotos = (photos || []).map(p => ({ ...p, existing: true }));
  dateLocked = !!visit; // 編集時は日付を勝手に変えない
  formGps = null;
  formCoverId = visit ? (visit.coverId || null) : null;
  $("date-hint").hidden = true;

  $("f-id").value = visit ? visit.id : "";
  $("f-date").value = visit ? visit.date : new Date().toLocaleDateString("sv-SE");
  $("f-title").value = visit ? visit.title : "";
  $("f-venue").value = visit ? (visit.venue || "") : "";
  $("f-url").value = visit ? (visit.url || "") : "";
  $("f-notes").value = visit ? (visit.notes || "") : "";
  $("f-artist-input").value = "";

  // 入力補完(過去の会場・アーティスト)
  const visits = await getAll("visits");
  const venues = [...new Set(visits.map(v => v.venue).filter(Boolean))];
  const artists = [...new Set(visits.flatMap(v => v.artists))];
  $("venue-suggest").innerHTML = venues.map(v => `<option value="${esc(v)}">`).join("");
  $("artist-suggest").innerHTML = artists.map(a => `<option value="${esc(a)}">`).join("");

  renderFormChips();
  renderFormPhotos();
}

function renderFormChips() {
  const area = $("artist-chips");
  area.innerHTML = "";
  formArtists.forEach((a, i) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.innerHTML = `${esc(a)} <span class="chip-x">✕</span>`;
    chip.addEventListener("click", () => {
      formArtists.splice(i, 1);
      renderFormChips();
    });
    area.appendChild(chip);
  });
}

// 区切り文字(, 、 / ／ ; ; 改行 タブ)で複数名に分割。
// スペースと・(中黒)は名前の一部になりうるので区切らない(例: "Jane Doe" "パウル・クレー")。
function addArtistFromInput() {
  const input = $("f-artist-input");
  let added = false;
  for (const raw of input.value.split(/[,、\/／;；\n\r\t]+/)) {
    const name = raw.trim();
    if (name && !formArtists.includes(name)) {
      formArtists.push(name);
      added = true;
    }
  }
  if (added) renderFormChips();
  input.value = "";
  input.focus();
}

function renderFormPhotos() {
  // 表紙指定した写真が消えていたら指定を解除
  if (formCoverId && !formPhotos.some(p => p.id === formCoverId && !p.removed)) {
    formCoverId = null;
  }
  for (const kind of ["photo", "handout"]) {
    const grid = $(kind === "photo" ? "photo-previews" : "handout-previews");
    grid.innerHTML = "";
    formPhotos.forEach((p, i) => {
      if (p.kind !== kind || p.removed) return;
      const cell = document.createElement("div");
      cell.className = "photo-cell";
      const img = document.createElement("img");
      img.src = makeURL(p.thumb || p.blob);
      img.alt = "";
      const del = document.createElement("button");
      del.type = "button";
      del.className = "del-photo";
      del.textContent = "✕";
      del.addEventListener("click", () => {
        if (p.existing) p.removed = true;
        else formPhotos.splice(i, 1);
        renderFormPhotos();
      });
      cell.append(img, del);

      // 表紙にする★(作品写真のみ)
      if (kind === "photo") {
        const star = document.createElement("button");
        star.type = "button";
        const isCover = formCoverId === p.id;
        star.className = "cover-star" + (isCover ? " on" : "");
        star.textContent = isCover ? "★ 表紙" : "☆ 表紙";
        star.title = "この写真を一覧の表紙にする";
        star.addEventListener("click", () => {
          formCoverId = isCover ? null : p.id; // もう一度押すと解除
          renderFormPhotos();
        });
        cell.append(star);
      }

      // 配布物・キャプションは文字を読み取れる(OCR)
      if (kind === "handout") {
        const ocr = document.createElement("button");
        ocr.type = "button";
        ocr.className = "ocr-btn";
        ocr.textContent = "文字を読取";
        ocr.title = "この写真から展示名・作家名を読み取る";
        ocr.addEventListener("click", () => runOCR(p.blob));
        cell.append(ocr);
      }
      grid.appendChild(cell);
    });
  }
}

async function handleFiles(fileList, kind) {
  for (const file of fileList) {
    const exif = await readExif(file);
    if (exif.lat !== undefined && !formGps) {
      formGps = { lat: exif.lat, lng: exif.lng };
    }
    if (exif.date && !dateLocked) {
      $("f-date").value = exif.date;
      dateLocked = true; // 最初に見つかった撮影日を採用
      const hint = $("date-hint");
      hint.textContent = `📷 写真の撮影日(${exif.date})を自動入力しました`;
      hint.hidden = false;
    }
    try {
      const { blob, thumb } = await processImageFile(file);
      formPhotos.push({ id: uid(), kind, blob, thumb });
    } catch {
      alert("画像を読み込めませんでした: " + file.name);
    }
  }
  renderFormPhotos();
}

async function saveForm(e) {
  e.preventDefault();
  addArtistFromInput(); // 入力欄に残っている名前も拾う

  const id = $("f-id").value || uid();
  const isNew = !$("f-id").value;
  const visit = {
    id,
    date: $("f-date").value,
    title: $("f-title").value.trim(),
    venue: $("f-venue").value.trim(),
    url: normalizeURL($("f-url").value),
    artists: formArtists,
    notes: $("f-notes").value.trim(),
    createdAt: isNew ? Date.now() : undefined,
  };

  // 写真だけで記録として成立させる(完全に空の記録だけ防ぐ)
  const hasPhoto = formPhotos.some(p => !p.removed);
  if (!hasPhoto && !visit.title && !visit.notes && !visit.url && !formArtists.length) {
    alert("写真を追加するか、展示名かメモを入力してください。");
    return;
  }

  if (!isNew) {
    const old = await new Promise(res => {
      const req = db.transaction("visits", "readonly").objectStore("visits").get(id);
      req.onsuccess = () => res(req.result);
    });
    visit.createdAt = old ? old.createdAt : Date.now();
    if (old && old.lat !== undefined) { visit.lat = old.lat; visit.lng = old.lng; }
  }
  // 写真のGPSがあれば保存しておく(地図機能で使う)
  if (formGps && visit.lat === undefined) {
    visit.lat = formGps.lat;
    visit.lng = formGps.lng;
  }
  // 表紙指定(残っている写真のみ有効)
  if (formCoverId && formPhotos.some(p => p.id === formCoverId && !p.removed)) {
    visit.coverId = formCoverId;
  }

  await tx("visits", "readwrite", s => s.put(visit));
  await tx("photos", "readwrite", s => {
    for (const p of formPhotos) {
      if (p.removed) s.delete(p.id);
      else if (!p.existing) s.put({ id: p.id, visitId: id, kind: p.kind, blob: p.blob, thumb: p.thumb });
    }
  });

  formPhotos = [];
  formArtists = [];
  formCoverId = null;
  renderDetail(id, backTarget);
}

/* ================= バックアップ ================= */

const blobToDataURL = blob => new Promise(res => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.readAsDataURL(blob);
});

async function dataURLToBlob(url) {
  return (await fetch(url)).blob();
}

async function exportData() {
  const visits = await getAll("visits");
  const photos = await getAll("photos");
  const out = { version: 1, exportedAt: new Date().toISOString(), visits, photos: [] };
  for (const p of photos) {
    out.photos.push({
      id: p.id, visitId: p.visitId, kind: p.kind,
      blob: await blobToDataURL(p.blob),
      thumb: p.thumb ? await blobToDataURL(p.thumb) : null,
    });
  }
  const file = new Blob([JSON.stringify(out)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file);
  a.download = `artlog-backup-${new Date().toLocaleDateString("sv-SE")}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function importData(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
    if (!Array.isArray(data.visits) || !Array.isArray(data.photos)) throw new Error();
  } catch {
    alert("バックアップファイルを読み込めませんでした。");
    return;
  }
  if (!confirm(`${data.visits.length}件の記録を読み込みます。同じIDの記録は上書きされます。よろしいですか?`)) return;

  await tx("visits", "readwrite", s => { data.visits.forEach(v => s.put(v)); });
  for (const p of data.photos) {
    const blob = await dataURLToBlob(p.blob);
    const thumb = p.thumb ? await dataURLToBlob(p.thumb) : null;
    await tx("photos", "readwrite", s =>
      s.put({ id: p.id, visitId: p.visitId, kind: p.kind, blob, thumb }));
  }
  alert("読み込みが完了しました。");
  $("backup-dialog").close();
  renderTimeline();
}

/* ================= 初期化 ================= */

async function init() {
  db = await openDB();

  document.querySelectorAll(".tab").forEach(t => {
    t.addEventListener("click", () => {
      const v = t.dataset.view;
      if (v === "timeline") renderTimeline();
      else if (v === "photos") renderPhotoWall();
      else renderArtists();
    });
  });

  $("fab").addEventListener("click", () => {
    backTarget = ["artists", "photos"].includes(currentView) ? currentView : "timeline";
    openForm(null, []);
  });

  // 日付を手で変えたら EXIF による上書きをやめる
  $("f-date").addEventListener("input", () => { dateLocked = true; });

  $("search-input").addEventListener("input", renderTimeline);

  // フォーム
  $("visit-form").addEventListener("submit", saveForm);
  $("btn-cancel").addEventListener("click", () => {
    const editingId = $("f-id").value;
    editingId ? renderDetail(editingId, backTarget) : goBack();
  });
  $("btn-add-artist").addEventListener("click", addArtistFromInput);
  $("f-artist-input").addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); addArtistFromInput(); }
  });
  // 区切り文字を入力・貼り付けした瞬間、完成した名前をチップ化(末尾の入力中の分は残す)
  $("f-artist-input").addEventListener("input", e => {
    const val = e.target.value;
    if (!/[,、\/／;；\n\r\t]/.test(val)) return;
    const parts = val.split(/[,、\/／;；\n\r\t]+/);
    const tail = parts.pop();               // 最後は入力途中かもしれないので残す
    let added = false;
    for (const raw of parts) {
      const name = raw.trim();
      if (name && !formArtists.includes(name)) { formArtists.push(name); added = true; }
    }
    if (added) renderFormChips();
    e.target.value = tail;
  });
  document.querySelectorAll(".add-photo-btn").forEach(btn => {
    btn.addEventListener("click", () => $(btn.dataset.target).click());
  });
  // FileList はライブ参照なので、input をクリアする前に配列へ複写してから渡す
  // (複写せずに value="" するとリストが空になり、複数選択の2枚目以降が失われる)
  $("f-photos").addEventListener("change", e => {
    const files = [...e.target.files];
    e.target.value = "";
    handleFiles(files, "photo");
  });
  $("f-handouts").addEventListener("change", e => {
    const files = [...e.target.files];
    e.target.value = "";
    handleFiles(files, "handout");
  });

  // ライトボックス
  $("lightbox").addEventListener("click", closeLightbox);
  $("lightbox-close").addEventListener("click", closeLightbox);

  // OCR結果の受け渡し先
  $("ocr-close").addEventListener("click", closeOCR);
  $("ocr-to-title").addEventListener("click", () => {
    const t = $("ocr-text").value.trim().replace(/\s*\n\s*/g, " ");
    if (!t) return;
    const cur = $("f-title").value.trim();
    $("f-title").value = cur ? cur + " " + t : t;
    closeOCR();
  });
  $("ocr-add-artist").addEventListener("click", () => {
    let added = false;
    for (const line of $("ocr-text").value.split(/\n+/)) {
      const name = line.trim();
      if (name && !formArtists.includes(name)) { formArtists.push(name); added = true; }
    }
    if (added) renderFormChips();
    closeOCR();
  });
  $("ocr-to-notes").addEventListener("click", () => {
    const t = $("ocr-text").value.trim();
    if (!t) return;
    const cur = $("f-notes").value;
    $("f-notes").value = cur ? cur + "\n\n" + t : t;
    closeOCR();
  });

  // バックアップ
  $("btn-export").addEventListener("click", () => $("backup-dialog").showModal());
  $("btn-close-dialog").addEventListener("click", () => $("backup-dialog").close());
  $("btn-do-export").addEventListener("click", exportData);
  $("btn-do-import").addEventListener("click", () => $("import-file").click());
  $("import-file").addEventListener("change", e => {
    if (e.target.files[0]) importData(e.target.files[0]);
    e.target.value = "";
  });

  renderTimeline();
}

init();
