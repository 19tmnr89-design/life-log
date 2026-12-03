/* 読書記録 — 画面とデータ操作
 *
 * データの唯一の出所は localStorage["dokusho-log-v1"] の配列。
 * 記録は k で種類が分かれる（money-log / furusato と同じ考え方）。
 *   本   {k:"book", id, t:タイトル, au:著者, kind:種別, st:状態, r:評価0-5（0=なし）, d:読了日"YYYY-MM-DD", note:感想・結論}
 *   メモ {k:"memo", id, b:本のid, tx:本文（改行あり）, d:"YYYY-MM-DD"}
 *
 * 同期は共通の sync.js。SYNC_FINGERPRINT に r.id を指定しているので、端末間の和集合マージは id 単位。
 * 実際の本・メモはコードに置かない（このリポジトリは公開）。Notion からの移行分は JSON で取り込む。
 *
 * 守っていること（CLAUDE.md 第10章・第13章の落とし穴）
 *   - 「今日」は端末のローカル日付から作る（toISOString は UTC なので使わない）
 *   - 入力中の <input>/<textarea> を含む領域を innerHTML で作り直さない（日本語入力が壊れる）
 *   - 起動時に何も変えていないのに persist() しない（同期の初回マージと競合する）
 */

const STORAGE_KEY = "dokusho-log-v1";
const KINDS = ["書籍", "電子書籍"];
const STATUSES = ["読書中", "読了", "読みたい"];

let RECORDS = [];
const view = {
  shelfSt: "", shelfYear: "", statYear: new Date().getFullYear(),
  editingId: null, openBookId: null, editingMemoId: null, randomMemoId: null, rating: 0,
};

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function uid() { return Math.random().toString(36).slice(2, 10).padEnd(8, "0"); }
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const fmtDate = d => d ? d.replace(/^(\d{4})-(\d{2})-(\d{2})$/, (_, y, m, dd) => `${y}/${+m}/${+dd}`) : "";
const starStr = r => r ? "★".repeat(r) + "☆".repeat(5 - r) : "";
const words = q => q.trim().toLowerCase().split(/\s+/).filter(Boolean);

/* ================= データ ================= */

function load() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"); }
  catch (e) { console.warn("データの読み込みに失敗しました", e); return []; }
}
function persist() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(RECORDS));
  window.dispatchEvent(new CustomEvent("dokusho:changed"));
}
function save() { persist(); renderAll(); }

const books = () => RECORDS.filter(r => r.k === "book");
const memos = () => RECORDS.filter(r => r.k === "memo");
const bookById = id => RECORDS.find(r => r.k === "book" && r.id === id);
const memosOf = id => memos().filter(m => m.b === id);
const yearOf = b => (b.d || "").slice(0, 4);
const isRead = b => b.st === "読了" && b.d;

/* 並び: 読書中 → 読了（新しい順） → 読みたい。同じ中ではタイトル順 */
function sortBooks(list) {
  const rank = { "読書中": 0, "読了": 1, "読みたい": 2 };
  return list.slice().sort((a, b) =>
    (rank[a.st] ?? 3) - (rank[b.st] ?? 3) ||
    (b.d || "").localeCompare(a.d || "") ||
    a.t.localeCompare(b.t, "ja"));
}

/* ================= タブ ================= */

function showTab(name) {
  document.querySelectorAll(".tab-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "tab-" + name));
  window.scrollTo(0, 0);
  if (name === "memos" && !view.randomMemoId) pickRandomMemo();
  renderAll();
}

/* ================= 本棚 ================= */

function renderShelf() {
  // 年の選択肢（select は入力中の文字を持たないので作り直してよい）
  const years = [...new Set(books().map(yearOf).filter(Boolean))].sort().reverse();
  if (view.shelfYear && !years.includes(view.shelfYear)) view.shelfYear = "";
  $("shelf-year").innerHTML = `<option value="">すべての年</option>` +
    years.map(y => `<option value="${y}"${y === view.shelfYear ? " selected" : ""}>${y}年</option>`).join("");
  document.querySelectorAll("#shelf-st .chip").forEach(c => c.classList.toggle("active", c.dataset.st === view.shelfSt));

  const ws = words($("shelf-q").value);
  const list = sortBooks(books()).filter(b => {
    if (view.shelfSt && b.st !== view.shelfSt) return false;
    if (view.shelfYear && yearOf(b) !== view.shelfYear) return false;
    if (!ws.length) return true;
    const hay = [b.t, b.au, b.note, b.kind, ...memosOf(b.id).map(m => m.tx)].join("\n").toLowerCase();
    return ws.every(w => hay.includes(w));
  });

  $("shelf-count").textContent = `${list.length}冊` + (list.length !== books().length ? `（全${books().length}冊中）` : "");
  $("shelf-list").innerHTML = list.length ? list.map(b => {
    const mc = memosOf(b.id).length;
    return `<button type="button" class="book" data-id="${b.id}">
      <span class="book-title">${esc(b.t)}</span>
      ${b.au ? `<span class="book-author">${esc(b.au)}</span>` : ""}
      <span class="book-meta">
        <span class="badge st-${esc(b.st)}">${esc(b.st)}</span>
        ${b.r ? `<span class="stars-s">${starStr(b.r)}</span>` : ""}
        ${b.d ? `<span>${fmtDate(b.d)}</span>` : ""}
        ${mc ? `<span>💡${mc}</span>` : ""}
      </span>
    </button>`;
  }).join("") : `<div class="empty-note">${books().length ? "条件に合う本がありません" : "まだ本がありません。「✏️ 記録」から追加するか、「💾 データ」から取り込んでください。"}</div>`;
}

/* ================= 本の詳細（ダイアログ） ================= */

function openBook(id) {
  view.openBookId = id;
  view.editingMemoId = null;
  renderBookDialog();
  $("book-overlay").hidden = false;
}
function closeBook() {
  view.openBookId = null;
  view.editingMemoId = null;
  $("book-overlay").hidden = true;
}

function renderBookDialog() {
  const b = bookById(view.openBookId);
  if (!b) { closeBook(); return; }
  const ms = memosOf(b.id);
  $("book-dialog").innerHTML = `
    <div class="dlg-head">
      <h2>${esc(b.t)}</h2>
      <button type="button" class="dlg-x" data-act="close" title="閉じる">✕</button>
    </div>
    <div class="book-meta big">
      <span class="badge st-${esc(b.st)}">${esc(b.st)}</span>
      ${b.r ? `<span class="stars-s">${starStr(b.r)}</span>` : ""}
      ${b.d ? `<span>読了 ${fmtDate(b.d)}</span>` : ""}
      <span>${esc(b.kind || "")}</span>
      ${b.au ? `<span>${esc(b.au)}</span>` : ""}
    </div>
    ${b.note ? `<div class="book-note">${esc(b.note)}</div>` : ""}
    <div class="btn-row"><button type="button" class="btn-sub" data-act="edit">✏️ 本の情報を直す</button></div>

    <h3 class="detail-h">💡 メモ（${ms.length}件）</h3>
    <div class="memo-list">${ms.map(m => view.editingMemoId === m.id ? `
      <div class="memo editing">
        <textarea id="memo-edit-text" rows="5">${esc(m.tx)}</textarea>
        <div class="btn-row">
          <button type="button" class="btn-main" data-act="memo-update" data-id="${m.id}">保存</button>
          <button type="button" class="btn-sub" data-act="memo-cancel">やめる</button>
          <span class="spacer"></span>
          <button type="button" class="btn-danger" data-act="memo-del" data-id="${m.id}">削除</button>
        </div>
      </div>` : `
      <div class="memo">
        <div class="memo-tx">${esc(m.tx)}</div>
        <div class="memo-foot"><span>${fmtDate(m.d)}</span><button type="button" class="btn-link" data-act="memo-edit" data-id="${m.id}">直す</button></div>
      </div>`).join("") || `<p class="note">まだメモがありません。</p>`}
    </div>
    <div class="memo-add">
      <textarea id="memo-new" rows="3" placeholder="学び・心に残った一文（改行もそのまま残ります）"></textarea>
      <div class="btn-row"><button type="button" class="btn-main" data-act="memo-add">メモを追加</button></div>
    </div>`;
}

function onDialogClick(e) {
  if (e.target === $("book-overlay")) { closeBook(); return; }
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const act = btn.dataset.act;
  const b = bookById(view.openBookId);
  if (act === "close") closeBook();
  else if (act === "edit") { const id = b.id; closeBook(); startEdit(id); }
  else if (act === "memo-add") {
    const tx = $("memo-new").value.trim();
    if (!tx) return;
    RECORDS.push({ k: "memo", id: uid(), b: b.id, tx, d: today() });
    save();
    renderBookDialog();
  } else if (act === "memo-edit") { view.editingMemoId = btn.dataset.id; renderBookDialog(); $("memo-edit-text").focus(); }
  else if (act === "memo-cancel") { view.editingMemoId = null; renderBookDialog(); }
  else if (act === "memo-update") {
    const m = RECORDS.find(r => r.id === btn.dataset.id);
    const tx = $("memo-edit-text").value.trim();
    if (m && tx) { m.tx = tx; view.editingMemoId = null; save(); renderBookDialog(); }
  } else if (act === "memo-del") {
    if (!confirm("このメモを削除しますか？")) return;
    RECORDS = RECORDS.filter(r => r.id !== btn.dataset.id);
    view.editingMemoId = null;
    save();
    renderBookDialog();
  }
}

/* ================= 記録（本の追加・修正） ================= */

function renderStars() {
  $("f-stars").innerHTML = [1, 2, 3, 4, 5].map(i =>
    `<button type="button" class="star${i <= view.rating ? " on" : ""}" data-r="${i}" aria-label="${i}">★</button>`).join("") +
    `<button type="button" class="btn-link" data-r="0">なし</button>`;
}

function fillForm(b) {
  view.editingId = b ? b.id : null;
  $("edit-title").textContent = b ? "本の情報を直す" : "本を追加";
  $("f-title").value = b ? b.t : "";
  $("f-author").value = b ? b.au || "" : "";
  $("f-kind").value = b && KINDS.includes(b.kind) ? b.kind : KINDS[0];
  $("f-status").value = b ? b.st : "読了";
  $("f-date").value = b ? b.d || "" : today();
  $("f-note").value = b ? b.note || "" : "";
  view.rating = b ? b.r || 0 : 0;
  renderStars();
  $("f-cancel").hidden = !b;
  $("f-delete").hidden = !b;
  $("f-msg").hidden = true;
}

function startEdit(id) {
  fillForm(bookById(id));
  showTab("edit");
}

function saveForm() {
  const t = $("f-title").value.trim();
  if (!t) { alert("タイトルを入れてください"); $("f-title").focus(); return; }
  const dup = books().find(b => b.t === t && b.id !== view.editingId);
  if (dup && !confirm(`「${t}」はすでに本棚にあります。別の本として保存しますか？`)) return;
  const data = {
    t, au: $("f-author").value.trim(), kind: $("f-kind").value, st: $("f-status").value,
    r: view.rating, d: $("f-date").value, note: $("f-note").value.trim(),
  };
  let id = view.editingId;
  if (id) Object.assign(bookById(id), data);
  else { id = uid(); RECORDS.push({ k: "book", id, ...data }); }
  save();
  fillForm(null);
  // 保存したら本棚に戻り、その本を開く（続けてメモを足せるように）
  showTab("shelf");
  openBook(id);
}

function deleteBook() {
  const b = bookById(view.editingId);
  if (!b) return;
  const mc = memosOf(b.id).length;
  if (!confirm(`「${b.t}」を削除しますか？` + (mc ? `\nメモ${mc}件も一緒に消えます。` : ""))) return;
  RECORDS = RECORDS.filter(r => r.id !== b.id && r.b !== b.id);
  save();
  fillForm(null);
  showTab("shelf");
}

/* ================= メモ ================= */

function pickRandomMemo() {
  const ms = memos();
  if (!ms.length) { view.randomMemoId = null; return; }
  let m;
  do { m = ms[Math.floor(Math.random() * ms.length)]; } while (ms.length > 1 && m.id === view.randomMemoId);
  view.randomMemoId = m.id;
}

function memoCard(m) {
  const b = bookById(m.b);
  return `<div class="memo">
    <div class="memo-tx">${esc(m.tx)}</div>
    <div class="memo-foot">
      <button type="button" class="btn-link book-link" data-open="${m.b}">📖 ${esc(b ? b.t : "（削除された本）")}</button>
      <span>${fmtDate(m.d)}</span>
    </div>
  </div>`;
}

function renderMemos() {
  const rm = memos().find(m => m.id === view.randomMemoId);
  $("memo-random").innerHTML = rm ? memoCard(rm) : `<p class="note">まだメモがありません。</p>`;
  $("memo-shuffle").hidden = memos().length < 2;

  const ws = words($("memo-q").value);
  const list = memos().filter(m => {
    if (!ws.length) return true;
    const hay = (m.tx + "\n" + (bookById(m.b)?.t || "")).toLowerCase();
    return ws.every(w => hay.includes(w));
  }).sort((a, b) => (b.d || "").localeCompare(a.d || "") || (bookById(a.b)?.t || "").localeCompare(bookById(b.b)?.t || "", "ja"));
  $("memo-count").textContent = `${list.length}件` + (list.length !== memos().length ? `（全${memos().length}件中）` : "");
  $("memo-list").innerHTML = list.map(memoCard).join("") || `<div class="empty-note">メモがありません</div>`;
}

/* ================= 振り返り ================= */

function barChart(labels, values, { height = 180, highlight = -1 } = {}) {
  const max = Math.max(1, ...values);
  // 画面幅に近い幅で描く（固定幅だとスマホで縮小されて文字が読めなくなる）
  const W = Math.max(300, Math.min(800, window.innerWidth - 72)), top = 22, bottom = 26, H = height;
  const bw = W / labels.length;
  const ch = H - top - bottom;
  const bars = values.map((v, i) => {
    const h = Math.round(ch * v / max);
    const x = i * bw + bw * 0.18, w = bw * 0.64, y = top + ch - h;
    const fill = i === highlight ? "var(--accent2)" : "var(--accent)";
    return `<rect x="${x}" y="${y}" width="${w}" height="${Math.max(h, v ? 2 : 0)}" rx="3" fill="${fill}"/>
      ${v ? `<text x="${x + w / 2}" y="${y - 6}" text-anchor="middle" class="ch-val">${v}</text>` : ""}
      <text x="${x + w / 2}" y="${H - 8}" text-anchor="middle" class="ch-lbl">${esc(labels[i])}</text>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" role="img"><line x1="0" x2="${W}" y1="${top + ch}" y2="${top + ch}" class="ch-axis"/>${bars}</svg>`;
}

function renderStats() {
  const read = books().filter(isRead);
  const thisYear = String(new Date().getFullYear());
  const rated = books().filter(b => b.r);
  const avg = rated.length ? (rated.reduce((s, b) => s + b.r, 0) / rated.length).toFixed(1) : "―";
  const box = (label, value, unit, hint) =>
    `<div class="summary-box"><div class="label">${label}</div><div class="value">${value}<span class="unit">${unit}</span></div>${hint ? `<div class="hint">${hint}</div>` : ""}</div>`;
  $("stat-summary").innerHTML = [
    box(`${thisYear}年に読んだ本`, read.filter(b => yearOf(b) === thisYear).length, "冊", ""),
    box("これまでに読んだ本", read.length, "冊", books().filter(b => b.st === "読書中").length ? `読書中 ${books().filter(b => b.st === "読書中").length}冊` : ""),
    box("メモ", memos().length, "件", `平均評価 ${avg}`),
  ].join("");

  // 年ごと
  const ys = read.map(b => +yearOf(b));
  if (ys.length) {
    const from = Math.min(...ys), to = Math.max(new Date().getFullYear(), ...ys);
    const labels = [], values = [];
    for (let y = from; y <= to; y++) { labels.push(y + "年"); values.push(ys.filter(v => v === y).length); }
    $("stat-years").innerHTML = barChart(labels, values, { highlight: labels.indexOf(view.statYear + "年") });
  } else $("stat-years").innerHTML = `<div class="empty-note">読了日の入った本がまだありません</div>`;

  // 月ごと（選んだ年）
  const y = String(view.statYear);
  $("stat-year-label").textContent = `${y}年の月ごとの冊数`;
  const inYear = read.filter(b => yearOf(b) === y);
  const mv = Array.from({ length: 12 }, (_, i) => inYear.filter(b => +b.d.slice(5, 7) === i + 1).length);
  const narrow = window.innerWidth < 480; // スマホでは「10月11月12月」が詰まるので数字だけにする
  $("stat-months").innerHTML = barChart(Array.from({ length: 12 }, (_, i) => (i + 1) + (narrow ? "" : "月")), mv, { height: 160 });
  $("stat-year-books").innerHTML = inYear.length
    ? `<p class="note">${y}年に読んだ本（${inYear.length}冊）</p>` + sortBooks(inYear).reverse().map(b =>
      `<button type="button" class="yb" data-open="${b.id}"><span>${fmtDate(b.d).slice(5)}</span>${esc(b.t)}${b.r ? ` <span class="stars-s">${starStr(b.r)}</span>` : ""}</button>`).join("")
    : `<p class="note">${y}年に読了した本はありません。</p>`;

  // 評価の分布
  const cnt = [5, 4, 3, 2, 1].map(r => books().filter(b => b.r === r).length);
  const mx = Math.max(1, ...cnt);
  $("stat-rating").innerHTML = [5, 4, 3, 2, 1].map((r, i) =>
    `<div class="bar-line"><span class="bl-name stars-s">${starStr(r)}</span><span class="bl-bar"><i style="width:${cnt[i] / mx * 100}%"></i></span><span class="bl-val">${cnt[i]}冊</span></div>`).join("");
}

/* ================= データ ================= */

function renderData() {
  const bytes = new Blob([JSON.stringify({ records: RECORDS })]).size;
  $("data-count").textContent =
    `この端末: 本 ${books().length}冊・メモ ${memos().length}件（データ量 ${(bytes / 1024).toFixed(1)}KB。同期の上限1MBの ${(bytes / 1048576 * 100).toFixed(1)}%）`;
}

function importJson(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const msg = $("io-msg");
    try {
      let data = JSON.parse(reader.result);
      if (!Array.isArray(data)) data = data.records;
      if (!Array.isArray(data)) throw new Error("本とメモの配列が見つかりません");
      const valid = data.filter(r => r && r.id && ((r.k === "book" && r.t) || (r.k === "memo" && r.b && r.tx)));
      const have = new Set(RECORDS.map(r => r.id));
      const add = valid.filter(r => !have.has(r.id));
      const nb = add.filter(r => r.k === "book").length, nm = add.length - nb;
      if (!add.length) { msg.textContent = "新しく追加するものはありませんでした（すべて取り込み済み）。"; msg.hidden = false; return; }
      if (!confirm(`本 ${nb}冊・メモ ${nm}件を追加します。よろしいですか？`)) return;
      RECORDS.push(...add);
      save();
      msg.textContent = `本 ${nb}冊・メモ ${nm}件を追加しました。` +
        (valid.length - add.length ? `（取り込み済みの ${valid.length - add.length}件は飛ばしました）` : "") +
        (data.length - valid.length ? `（形式が違う ${data.length - valid.length}件は読み込みませんでした）` : "");
      msg.hidden = false;
    } catch (e) {
      msg.textContent = "読み込めませんでした: " + e.message;
      msg.hidden = false;
    }
  };
  reader.readAsText(file);
}

function exportJson() {
  const blob = new Blob([JSON.stringify(RECORDS, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `dokusho-${today().replace(/-/g, "")}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function genCode() {
  const input = $("sync-code");
  if (input.disabled) return;
  const chars = "abcdefghijkmnpqrstuvwxyz23456789"; // 見間違えやすい l / o / 0 / 1 を除く
  const a = crypto.getRandomValues(new Uint32Array(15));
  input.value = [...a].map(v => chars[v % chars.length]).join("");
}

/* ================= 描画・初期化 ================= */

function renderAll() {
  renderShelf();
  renderMemos();
  renderStats();
  renderData();
}

function init() {
  RECORDS = load();
  $("f-kind").innerHTML = KINDS.map(k => `<option>${k}</option>`).join("");
  $("f-status").innerHTML = STATUSES.map(s => `<option>${s}</option>`).join("");
  fillForm(null);

  document.querySelectorAll(".tab-btn").forEach(b => b.addEventListener("click", () => showTab(b.dataset.tab)));

  // 本棚（検索欄は作り直さず、一覧だけ描き直す）
  $("shelf-q").addEventListener("input", renderShelf);
  $("shelf-year").addEventListener("change", e => { view.shelfYear = e.target.value; renderShelf(); });
  $("shelf-st").addEventListener("click", e => {
    const c = e.target.closest(".chip"); if (!c) return;
    view.shelfSt = c.dataset.st; renderShelf();
  });
  document.addEventListener("click", e => {
    const bk = e.target.closest(".book[data-id]"); if (bk) { openBook(bk.dataset.id); return; }
    const op = e.target.closest("[data-open]"); if (op && bookById(op.dataset.open)) openBook(op.dataset.open);
  });
  $("book-overlay").addEventListener("click", onDialogClick);
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("book-overlay").hidden) closeBook(); });

  // 記録
  $("f-stars").addEventListener("click", e => {
    const s = e.target.closest("[data-r]"); if (!s) return;
    const r = +s.dataset.r;
    view.rating = r === view.rating ? 0 : r; // 同じ星をもう一度押すと消える
    renderStars();
  });
  $("f-status").addEventListener("change", e => { if (e.target.value === "読了" && !$("f-date").value) $("f-date").value = today(); });
  $("f-save").addEventListener("click", saveForm);
  $("f-cancel").addEventListener("click", () => { fillForm(null); showTab("shelf"); });
  $("f-delete").addEventListener("click", deleteBook);

  // メモ
  $("memo-q").addEventListener("input", renderMemos);
  $("memo-shuffle").addEventListener("click", () => { pickRandomMemo(); renderMemos(); });

  // 振り返り
  $("stat-prev").addEventListener("click", () => { view.statYear--; renderStats(); });
  $("stat-next").addEventListener("click", () => { view.statYear++; renderStats(); });

  // データ
  $("import-file").addEventListener("change", e => { const f = e.target.files[0]; if (f) importJson(f); e.target.value = ""; });
  $("export-json").addEventListener("click", exportJson);
  $("sync-gen").addEventListener("click", genCode);
  $("clear-all").addEventListener("click", () => {
    if (!confirm("この端末の本とメモをすべて削除します。元に戻せません。よろしいですか？")) return;
    if (!confirm("本当に削除しますか？（先に「JSONを書き出す」でバックアップを取るのがおすすめです）")) return;
    RECORDS = [];
    save();
  });

  // 他の端末からの更新（開いているメモの編集中は、打ちかけの文字を消さないようダイアログを描き直さない）
  let resizeTimer;
  window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderStats, 200); });

  window.addEventListener("dokusho:remote", () => {
    RECORDS = load();
    renderAll();
    if (view.openBookId && !view.editingMemoId && !$("memo-new")?.value) renderBookDialog();
  });

  renderAll(); // ここでは persist() しない
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
