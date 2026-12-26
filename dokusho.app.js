/* 読書・鑑賞記録 — 画面とデータ操作（本・アニメ・映画）
 *
 * データの唯一の出所は localStorage["dokusho-log-v1"] の配列。
 * 記録は k で種類が分かれる（money-log / furusato と同じ考え方）。
 *   作品 {k:"book", id, cat:"本"|"アニメ"|"映画", t:タイトル, au:著者, kind:"書籍"|"電子書籍",
 *         st:状態, r:評価0〜5（0.5刻み。0=なし）, d:"YYYY-MM-DD" か "YYYY-MM"（月まで）,
 *         yr:公開年, ep:話数, sum:概要（あらすじ）, note:感想, se:シリーズ名, so:シリーズの中の順番（時系列順）}
 *   メモ {k:"memo", id, b:作品のid, tx:本文（改行あり）, d:"YYYY-MM-DD"}
 *   人物 {k:"chr", id, se:シリーズ名, n:名前, tx:説明, f:[出てくる作品のid], img:[小さな画像の data URL]（あるときだけ）}
 *
 * - 最初は本だけのアプリとして作ったので、cat の無い作品は「本」として扱う（catOf）。保存し直しはしない。
 * - au / kind は本だけ、yr / sum はアニメ・映画、ep はアニメだけで使う。
 *   （アニメの Notion の記録は「あらすじ・感想」が1つの欄で、詳細画面で概要と感想が混ざって見にくかったため sum を分けた）
 * - アニメ・映画の感想は note ではなくメモ（「感想・名言・名場面」）の1件として持つ。詳細画面の上は概要だけにしたい、と本人。
 *   note を持ったアニメ・映画（以前の形）は、読み込み時に migrateMediaNotes() がメモへ移す。
 * - 状態の言葉は種類ごとに違う（読了／見た など）ので、集計や絞り込みは PHASE（途中・済み・これから）で揃える。
 * - k:"book" という名前は本だけだったころの名残り。データを読み替えずに済むよう、そのままにしている。
 *
 * 同期は共通の sync.js。SYNC_FINGERPRINT に r.id を指定しているので、端末間の和集合マージは id 単位。
 * 実際の作品・メモはコードに置かない（このリポジトリは公開）。Notion からの移行分は JSON で取り込む。
 *
 * 守っていること（CLAUDE.md 第10章・第13章の落とし穴）
 *   - 「今日」は端末のローカル日付から作る（toISOString は UTC なので使わない）
 *   - 入力中の <input>/<textarea> を含む領域を innerHTML で作り直さない（日本語入力が壊れる）
 *   - 起動時に何も変えていないのに persist() しない（同期の初回マージと競合する）
 */

const STORAGE_KEY = "dokusho-log-v1";
const CATS = {
  "本":   { icon: "📚", unit: "冊", st: ["読書中", "読了", "読みたい"], verb: "読んだ", memo: "💡 メモ（学び・引用）", memoShort: "メモ", date: "読了日" },
  "アニメ": { icon: "📺", unit: "作品", st: ["視聴中", "見た", "見たい"], verb: "見た", memo: "💬 感想・名言・名場面", memoShort: "感想・名言", date: "見た日" },
  "映画": { icon: "🎬", unit: "本", st: ["見た", "見たい"], verb: "見た", memo: "💬 感想・名言・名場面", memoShort: "感想・名言", date: "見た日" },
};
const CAT_NAMES = Object.keys(CATS);
const KINDS = ["書籍", "電子書籍"];
const PHASE = { "読書中": "doing", "視聴中": "doing", "読了": "done", "見た": "done", "読みたい": "want", "見たい": "want" };
const PHASE_LABEL = { doing: "途中", done: "済み", want: "これから" };

let RECORDS = [];
const view = {
  shelfCat: "", shelfPhase: "", shelfYear: "", statCat: "本", statYear: new Date().getFullYear(),
  editingId: null, openBookId: null, editingMemoId: null, randomMemoId: null, rating: 0,
  series: "", seriesMode: "works", seriesSort: "so",   // シリーズ表示（series が空なら普段の一覧）
  openChrId: null, editingChr: false, back: [],        // 人物の詳細と、ダイアログの中で戻る先
};

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function uid() { return Math.random().toString(36).slice(2, 10).padEnd(8, "0"); }
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
// "2025-03-10" → 2025/3/10、"2023-04"（月まで）→ 2023/4
const fmtDate = d => !d ? "" : d.replace(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/, (_, y, m, dd) => `${y}/${+m}` + (dd ? `/${+dd}` : ""));
const words = q => q.trim().toLowerCase().split(/\s+/).filter(Boolean);

/* 評価の表示。0.5 刻みに対応するため、★5つを文字の塗りの割合で描く */
const starHtml = r => r
  ? `<span class="stars-s" style="--p:${r / 5 * 100}%" aria-label="評価${r}">★★★★★</span><span class="rnum">${r}</span>`
  : "";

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

const works = () => RECORDS.filter(r => r.k === "book");
const memos = () => RECORDS.filter(r => r.k === "memo");
const workById = id => RECORDS.find(r => r.k === "book" && r.id === id);
const memosOf = id => memos().filter(m => m.b === id);
const catOf = w => (w && CATS[w.cat]) ? w.cat : "本";
const phaseOf = w => PHASE[w.st] || "done";
const yearOf = w => (w.d || "").slice(0, 4);
const isDone = w => phaseOf(w) === "done" && !!w.d;

/* シリーズと登場人物 */
const chrs = () => RECORDS.filter(r => r.k === "chr");
const chrById = id => RECORDS.find(r => r.k === "chr" && r.id === id);
const seriesNames = () => [...new Set([...works(), ...chrs()].map(r => r.se).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ja"));
const orderOf = w => w.so == null ? Infinity : w.so;
const cmp = (a, b) => a === b ? 0 : a < b ? -1 : 1; // Infinity 同士の引き算（NaN）を避ける
function worksIn(se, sort) {
  return works().filter(w => w.se === se).sort((a, b) =>
    (sort === "yr" ? cmp(a.yr || Infinity, b.yr || Infinity) : 0) || cmp(orderOf(a), orderOf(b)) || a.t.localeCompare(b.t, "ja"));
}
const filmsOf = c => (c.f || []).map(workById).filter(Boolean).sort((a, b) => cmp(orderOf(a), orderOf(b)));
/* 人物は、最初に出てくる作品の順 → 名前順 */
function sortChrs(list) {
  const first = new Map(list.map(c => [c, Math.min(Infinity, ...filmsOf(c).map(orderOf))]));
  return list.slice().sort((a, b) => cmp(first.get(a), first.get(b)) || a.n.localeCompare(b.n, "ja"));
}
const castOf = id => sortChrs(chrs().filter(c => (c.f || []).includes(id)));
const imgsOf = c => (c.img || []).filter(s => /^data:image\/(jpeg|png|webp);base64,/.test(s));

/* 並び: 途中 → 済み（新しい順） → これから。同じ中ではタイトル順 */
function sortWorks(list) {
  const rank = { doing: 0, done: 1, want: 2 };
  return list.slice().sort((a, b) =>
    rank[phaseOf(a)] - rank[phaseOf(b)] ||
    (b.d || "").localeCompare(a.d || "") ||
    a.t.localeCompare(b.t, "ja"));
}

/* 種類の絞り込みチップ（button だけなので作り直してよい） */
function catChips(current, withAll) {
  return (withAll ? [["", "すべて"]] : []).concat(CAT_NAMES.map(c => [c, CATS[c].icon + " " + c]))
    .map(([v, l]) => `<button type="button" class="chip${v === current ? " active" : ""}" data-cat="${v}">${l}</button>`).join("");
}

/* アニメ・映画の note（以前の形）をメモへ移す。移したら true。
   メモの id は "nt" + 作品id に固定しているので、2台で別々に移しても同期の和集合マージで1件にまとまる。 */
function migrateMediaNotes() {
  let changed = false;
  for (const w of works()) {
    if (catOf(w) === "本" || !w.note) continue;
    const id = "nt" + w.id;
    if (!RECORDS.some(r => r.id === id)) RECORDS.push({ k: "memo", id, b: w.id, tx: w.note, d: w.d || "" });
    delete w.note;
    changed = true;
  }
  return changed;
}

/* ================= 本の感想のひな形 =================
   読んだことは覚えていても中身を思い出せない、を減らすための書き方（2026-12、本人と相談して決めた）。
   読み終わった直後に、本を見ずに書く。マーカーは3〜5個だけ選んでメモに写す。
   新しく本を足すときは最初から入れておき、書かなかった見出しは保存時に cleanNote() で消す。 */
const NOTE_TEMPLATE = [
  "【一言でいうと】", "",
  "【刺さったこと（3つまで・自分の言葉で）】", "・", "・", "・",
  "【自分は何をするか（1つだけ）】", "・",
].join("\n");
const TEMPLATE_MARK = "【一言でいうと】";

/* 見出し（【…】で始まる行）ごとに区切り、中身の無い見出しと「・」だけの行を消す */
function cleanNote(text) {
  const sections = [{ head: null, body: [] }];
  for (const line of text.split("\n")) {
    if (/^【.*】/.test(line.trim())) sections.push({ head: line.trim(), body: [] });
    else sections.at(-1).body.push(line);
  }
  return sections.map(({ head, body }) => {
    const b = body.filter(l => l.trim() !== "・").join("\n").trim();
    if (!b) return "";
    return head ? head + "\n" + b : b;
  }).filter(Boolean).join("\n\n");
}

/* 表示用: 見出し行を太字に */
const noteHtml = text => esc(text).replace(/^(【[^\n]*】[^\n]*)$/gm, '<b class="note-h">$1</b>');

/* ================= タブ ================= */

function showTab(name) {
  document.querySelectorAll(".tab-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "tab-" + name));
  window.scrollTo(0, 0);
  if (name === "memos" && !view.randomMemoId) pickRandomMemo();
  renderAll();
}

/* ================= 一覧 ================= */

function renderShelf() {
  const names = seriesNames();
  if (view.series && !names.includes(view.series)) view.series = "";
  $("shelf-se").hidden = !names.length;
  $("shelf-se").innerHTML = `<span class="chips-label">シリーズ</span>` + names.map(n =>
    `<button type="button" class="chip${n === view.series ? " active" : ""}" data-se="${esc(n)}">${esc(n)}${n === view.series ? " ✕" : ""}</button>`).join("");
  const on = !!view.series;
  ["shelf-cat", "shelf-st", "shelf-year"].forEach(id => { $(id).hidden = on; });
  $("series-bar").hidden = !on;
  if (on) { renderSeries(); return; }

  $("shelf-cat").innerHTML = catChips(view.shelfCat, true);

  // 状態チップ: 種類を選んでいればその言葉（読了／見た）、すべてなら共通の言葉（途中・済み・これから）
  const sts = view.shelfCat ? CATS[view.shelfCat].st : null;
  const phases = sts ? sts.map(s => [PHASE[s], s]) : Object.entries(PHASE_LABEL);
  if (view.shelfPhase && !phases.some(([p]) => p === view.shelfPhase)) view.shelfPhase = "";
  $("shelf-st").innerHTML = [["", "すべて"], ...phases]
    .map(([p, l]) => `<button type="button" class="chip${p === view.shelfPhase ? " active" : ""}" data-phase="${p}">${l}</button>`).join("");

  const inCat = works().filter(w => !view.shelfCat || catOf(w) === view.shelfCat);
  const years = [...new Set(inCat.map(yearOf).filter(Boolean))].sort().reverse();
  if (view.shelfYear && !years.includes(view.shelfYear)) view.shelfYear = "";
  $("shelf-year").innerHTML = `<option value="">すべての年</option>` +
    years.map(y => `<option value="${y}"${y === view.shelfYear ? " selected" : ""}>${y}年</option>`).join("");

  const ws = words($("shelf-q").value);
  const list = sortWorks(inCat).filter(w => {
    if (view.shelfPhase && phaseOf(w) !== view.shelfPhase) return false;
    if (view.shelfYear && yearOf(w) !== view.shelfYear) return false;
    if (!ws.length) return true;
    const hay = [w.t, w.au, w.sum, w.note, w.kind, w.ep, w.yr, ...memosOf(w.id).map(m => m.tx)].join("\n").toLowerCase();
    return ws.every(x => hay.includes(x));
  });

  $("shelf-count").textContent = `${list.length}件` + (list.length !== works().length ? `（全${works().length}件中）` : "");
  $("shelf-list").innerHTML = list.length ? list.map(w => {
    const mc = memosOf(w.id).length;
    return `<button type="button" class="book" data-id="${w.id}">
      <span class="book-title"><span class="cat-icon">${CATS[catOf(w)].icon}</span>${esc(w.t)}</span>
      ${w.au ? `<span class="book-author">${esc(w.au)}</span>` : ""}
      <span class="book-meta">
        <span class="badge ph-${phaseOf(w)}">${esc(w.st)}</span>
        ${starHtml(w.r)}
        ${w.d ? `<span>${fmtDate(w.d)}</span>` : ""}
        ${w.ep ? `<span>${esc(w.ep)}</span>` : ""}
        ${mc ? `<span>${catOf(w) === "本" ? "💡" : "💬"}${mc}</span>` : ""}
      </span>
    </button>`;
  }).join("") : `<div class="empty-note">${works().length ? "条件に合う作品がありません" : "まだ何もありません。「✏️ 記録」から追加するか、「💾 データ」から取り込んでください。"}</div>`;
}

/* ================= シリーズ（作品と登場人物） ================= */

function renderSeries() {
  const se = view.series, people = view.seriesMode === "chr";
  const btn = (attr, v, cur, label) => `<button type="button" class="chip${v === cur ? " active" : ""}" data-${attr}="${v}">${label}</button>`;
  const all = worksIn(se, view.seriesSort), allChr = chrs().filter(c => c.se === se);
  $("series-mode").innerHTML = btn("smode", "works", view.seriesMode, `作品 ${all.length}`) + btn("smode", "chr", view.seriesMode, `登場人物 ${allChr.length}`);
  $("series-sort").innerHTML = people
    ? `<button type="button" class="chip" data-newchr="">＋ 人物を追加</button>`
    : btn("ssort", "so", view.seriesSort, "時系列順") + btn("ssort", "yr", view.seriesSort, "公開順");

  const ws = words($("shelf-q").value);
  const hit = arr => { const hay = arr.join("\n").toLowerCase(); return ws.every(x => hay.includes(x)); };
  let list, total;
  if (people) {
    total = allChr.length;
    list = sortChrs(allChr).filter(c => hit([c.n, c.tx, ...filmsOf(c).map(w => w.t)]));
    $("shelf-list").innerHTML = list.map(chrCard).join("");
  } else {
    total = all.length;
    list = all.filter(w => hit([w.t, w.au, w.sum, w.note, w.yr, ...memosOf(w.id).map(m => m.tx), ...castOf(w.id).map(c => c.n)]));
    $("shelf-list").innerHTML = list.map(w => {
      const nc = castOf(w.id).length, mc = memosOf(w.id).length;
      return `<button type="button" class="book" data-id="${esc(w.id)}">
        <span class="book-title">${w.so != null ? `<span class="so-num">${esc(w.so)}</span>` : ""}${esc(w.t)}</span>
        <span class="book-meta">
          ${phaseOf(w) !== "done" ? `<span class="badge ph-${phaseOf(w)}">${esc(w.st)}</span>` : ""}
          ${w.yr ? `<span>${esc(w.yr)}年公開</span>` : ""}
          ${starHtml(w.r)}
          ${w.d ? `<span>${fmtDate(w.d)}</span>` : ""}
          ${nc ? `<span>👤${nc}</span>` : ""}
          ${mc ? `<span>💬${mc}</span>` : ""}
        </span>
      </button>`;
    }).join("");
  }
  $("shelf-count").textContent = `${list.length}件` + (list.length !== total ? `（全${total}件中）` : "");
  if (!list.length) $("shelf-list").innerHTML = `<div class="empty-note">${total ? "条件に合うものがありません" : "まだありません"}</div>`;
}

function chrCard(c) {
  const im = imgsOf(c)[0];
  return `<button type="button" class="chr" data-chr="${esc(c.id)}">
    ${im ? `<img src="${im}" alt="">` : ""}
    <span class="chr-body"><span class="book-title">${esc(c.n)}</span>${c.tx ? `<span class="chr-tx">${esc(c.tx)}</span>` : ""}</span>
  </button>`;
}

function renderChrDialog() {
  const c = chrById(view.openChrId);
  if (!c) { closeBook(); return; }
  if (view.editingChr) { renderChrForm(c); return; }
  const films = filmsOf(c);
  $("book-dialog").innerHTML = `
    ${dialogHead("👤", c.n)}
    <div class="book-meta big">${c.se ? `<span>${esc(c.se)}</span>` : ""}</div>
    ${imgsOf(c).length ? `<div class="chr-imgs">${imgsOf(c).map(s => `<img src="${s}" alt="">`).join("")}</div>` : ""}
    ${c.tx ? `<div class="book-note">${esc(c.tx)}</div>` : `<p class="note">説明はまだありません。</p>`}
    <div class="btn-row"><button type="button" class="btn-sub" data-act="chr-edit">✏️ 直す</button></div>
    <h3 class="detail-h">🎬 出てくる作品（${films.length}件）</h3>
    ${films.map(w => `<button type="button" class="yb film" data-open="${esc(w.id)}">${w.so != null ? `<span class="so-num">${esc(w.so)}</span>` : ""}${esc(w.t)}${w.yr ? ` <small>${esc(w.yr)}年</small>` : ""}</button>`).join("") || `<p class="note">まだありません。</p>`}`;
}

/* 追加と修正で共通。c.id が無ければ新規 */
function renderChrForm(c) {
  const opts = worksIn(c.se, "so");
  $("book-dialog").innerHTML = `
    ${dialogHead("👤", c.id ? "人物を直す" : "人物を追加")}
    <div class="field"><label for="c-name">名前</label><input type="text" id="c-name" autocomplete="off" value="${esc(c.n)}"></div>
    <div class="field"><label for="c-tx">説明</label><textarea id="c-tx" rows="6">${esc(c.tx)}</textarea></div>
    ${imgsOf(c).length ? `<div class="field"><label><input type="checkbox" id="c-noimg"> 画像を消す</label></div>` : ""}
    <div class="field"><label>出てくる作品</label>
      <div class="film-checks">${opts.map(w => `<label><input type="checkbox" value="${esc(w.id)}"${(c.f || []).includes(w.id) ? " checked" : ""}> ${esc(w.t)}</label>`).join("")}</div>
    </div>
    <div class="btn-row">
      <button type="button" class="btn-main" data-act="chr-save">保存</button>
      <button type="button" class="btn-sub" data-act="chr-cancel">やめる</button>
      <span class="spacer"></span>
      ${c.id ? `<button type="button" class="btn-danger" data-act="chr-del">削除</button>` : ""}
    </div>`;
}

function saveChr() {
  const n = $("c-name").value.trim();
  if (!n) { alert("名前を入れてください"); $("c-name").focus(); return; }
  let c = chrById(view.openChrId);
  if (!c) {
    c = { k: "chr", id: uid(), se: view.newChrSe };
    RECORDS.push(c);
  }
  // この画面に出していない作品（シリーズを変えたものなど）とのつながりは残す
  const shown = [...document.querySelectorAll(".film-checks input")];
  const shownIds = shown.map(i => i.value);
  c.f = (c.f || []).filter(id => !shownIds.includes(id)).concat(shown.filter(i => i.checked).map(i => i.value));
  c.n = n;
  c.tx = $("c-tx").value.trim();
  if ($("c-noimg")?.checked) delete c.img;
  view.openChrId = c.id;
  view.editingChr = false;
  save();
  renderChrDialog();
}

/* 作品の画面から足すときは workId の作品にチェックを入れておく */
function newChr(workId) {
  const w = workById(workId);
  if (!leaveDialog()) return;
  view.newChrSe = w ? w.se : view.series;
  view.openBookId = null;
  view.openChrId = null;
  view.editingChr = true;
  renderChrForm({ se: view.newChrSe, n: "", tx: "", f: w ? [w.id] : [] });
  $("book-overlay").hidden = false;
  $("book-overlay").scrollTop = 0;
}

/* ================= 作品の詳細（ダイアログ） ================= */

/* 作品 ⇄ 人物を行き来できるよう、開いていたものを back に積む。書きかけのメモがあれば確かめる */
function leaveDialog() {
  if ($("book-overlay").hidden) { view.back = []; return true; }
  const typing = view.openBookId && ($("memo-new")?.value.trim() || view.editingMemoId);
  if (typing && !confirm("書きかけのメモは消えます。移動しますか？")) return false;
  if (view.openBookId) view.back.push({ book: view.openBookId });
  else if (view.openChrId) view.back.push({ chr: view.openChrId });
  return true;
}
function showDialog(to) {
  view.openBookId = to.book || null;
  view.openChrId = to.chr || null;
  view.editingMemoId = null;
  view.editingChr = false;
  $("book-dialog").innerHTML = "";
  $("book-overlay").hidden = false;
  if (to.book) renderBookDialog(); else renderChrDialog();
  $("book-overlay").scrollTop = 0;
}
function openBook(id) { if (leaveDialog()) showDialog({ book: id }); }
function openChr(id) { if (leaveDialog()) showDialog({ chr: id }); }
function goBack() {
  // 消した作品・人物は飛ばす
  let to;
  do { to = view.back.pop(); } while (to && !(to.book ? workById(to.book) : chrById(to.chr)));
  if (to) showDialog(to); else closeBook();
}
function closeBook() {
  view.openBookId = null;
  view.openChrId = null;
  view.editingMemoId = null;
  view.editingChr = false;
  view.back = [];
  $("book-overlay").hidden = true;
}
function dialogHead(icon, title) {
  return `<div class="dlg-head">
      ${view.back.length ? `<button type="button" class="dlg-x" data-act="back" title="前に戻る">←</button>` : ""}
      <h2><span class="cat-icon">${icon}</span>${esc(title)}</h2>
      <button type="button" class="dlg-x" data-act="close" title="閉じる">✕</button>
    </div>`;
}

/* 概要。長いもの（映画のストーリーのメモなど）は折りたたんでおく */
function sumHtml(w, open) {
  const body = `<div class="book-note sum">${noteHtml(w.sum)}</div>`;
  const lines = w.sum.split("\n").length;
  if (w.sum.length <= 400 && lines <= 10) return `<div class="box-label">概要</div>${body}`;
  return `<details class="sum-fold" id="dlg-sum"${open ? " open" : ""}><summary>概要・ストーリー（${lines}行）</summary>${body}</details>`;
}

function renderBookDialog() {
  const w = workById(view.openBookId);
  if (!w) { closeBook(); return; }
  const c = CATS[catOf(w)];
  const sumOpen = $("dlg-sum")?.open; // メモの追加などで描き直しても、開いた概要は閉じない
  const cast = castOf(w.id);
  // 移した感想（id が "nt" で始まる）を先頭に
  const ms = memosOf(w.id).sort((a, b) => (b.id.startsWith("nt") ? 1 : 0) - (a.id.startsWith("nt") ? 1 : 0));
  $("book-dialog").innerHTML = `
    ${dialogHead(c.icon, w.t)}
    <div class="book-meta big">
      <span class="badge ph-${phaseOf(w)}">${esc(w.st)}</span>
      ${starHtml(w.r)}
      ${w.d ? `<span>${c.date} ${fmtDate(w.d)}</span>` : ""}
      ${catOf(w) === "本" && w.kind ? `<span>${esc(w.kind)}</span>` : ""}
      ${w.au ? `<span>${esc(w.au)}</span>` : ""}
      ${w.yr ? `<span>${w.yr}年公開</span>` : ""}
      ${w.ep ? `<span>${esc(w.ep)}</span>` : ""}
      ${w.se ? `<span>${esc(w.se)}${w.so != null ? ` ${esc(w.so)}番目` : ""}</span>` : ""}
    </div>
    ${w.sum ? sumHtml(w, sumOpen) : ""}
    ${w.note ? `<div class="box-label">感想・結論</div><div class="book-note">${noteHtml(w.note)}</div>` : ""}
    <div class="btn-row"><button type="button" class="btn-sub" data-act="edit">✏️ 情報を直す</button></div>

    ${w.se || cast.length ? `<h3 class="detail-h">👤 登場人物（${cast.length}人）</h3>
    <div class="chr-list">${cast.map(chrCard).join("") || `<p class="note">まだありません。</p>`}</div>
    ${w.se ? `<div class="btn-row"><button type="button" class="btn-link" data-newchr="${esc(w.id)}">＋ 人物を追加</button></div>` : ""}` : ""}

    <h3 class="detail-h">${c.memo}（${ms.length}件）</h3>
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
      </div>`).join("") || `<p class="note">まだありません。</p>`}
    </div>
    <div class="memo-add">
      <textarea id="memo-new" rows="3" placeholder="${catOf(w) === "本" ? "学び・心に残った一文（Kindle のマーカーから3〜5個選んで写すとよい）" : "感想・名言・印象に残った場面"}（改行もそのまま残ります）"></textarea>
      <div class="btn-row"><button type="button" class="btn-main" data-act="memo-add">追加</button></div>
    </div>`;
}

function onDialogClick(e) {
  if (e.target === $("book-overlay")) { closeBook(); return; }
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const act = btn.dataset.act;
  const w = workById(view.openBookId);
  if (act === "close") closeBook();
  else if (act === "back") goBack();
  else if (act === "chr-edit") { view.editingChr = true; renderChrDialog(); }
  else if (act === "chr-save") saveChr();
  else if (act === "chr-cancel") {
    if (view.openChrId) { view.editingChr = false; renderChrDialog(); } else goBack();
  } else if (act === "chr-del") {
    if (!confirm("この人物を削除しますか？")) return;
    RECORDS = RECORDS.filter(r => r.id !== view.openChrId);
    save();
    goBack();
  }
  else if (act === "edit") { const id = w.id; closeBook(); startEdit(id); }
  else if (act === "memo-add") {
    const tx = $("memo-new").value.trim();
    if (!tx) return;
    RECORDS.push({ k: "memo", id: uid(), b: w.id, tx, d: today() });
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

/* ================= 記録（作品の追加・修正） ================= */

/* 星を押すとその数に。同じ星をもう一度押すと 0.5 減り、さらに押すと消える（4 → 3.5 → なし） */
function renderStars() {
  const r = view.rating;
  $("f-stars").innerHTML = [1, 2, 3, 4, 5].map(i =>
    `<button type="button" class="star${i <= r ? " on" : i - 0.5 === r ? " half" : ""}" data-r="${i}" aria-label="${i}">★</button>`).join("") +
    `<span class="rnum big">${r || ""}</span><button type="button" class="btn-link" data-r="0">なし</button>`;
}
function onStarClick(i) {
  if (i === 0) view.rating = 0;
  else if (view.rating === i) view.rating = i - 0.5;
  else if (view.rating === i - 0.5) view.rating = 0;
  else view.rating = i;
  renderStars();
}

/* 種類に合わせて入力欄・状態の選択肢・言葉を切り替える（値の入った input 自体は作り直さない） */
function applyCat(cat, keepPhase) {
  const c = CATS[cat];
  const prevPhase = keepPhase ? PHASE[$("f-status").value] : null;
  $("f-status").innerHTML = c.st.map(s => `<option>${s}</option>`).join("");
  const match = prevPhase && c.st.find(s => PHASE[s] === prevPhase);
  if (match) $("f-status").value = match;
  $("fw-author").hidden = cat !== "本";
  $("fw-kind").hidden = cat !== "本";
  $("fw-year").hidden = cat === "本";
  $("fw-ep").hidden = cat !== "アニメ";
  $("fw-sum").hidden = cat === "本";
  $("f-date-label").textContent = c.date;
  // アニメ・映画の感想は詳細画面の「感想・名言・名場面」に書く（ここには出さない）
  $("fw-note").hidden = cat !== "本";
}

function setMonthOnly(on) {
  $("f-monthonly").checked = on;
  $("f-date").hidden = on;
  $("f-month").hidden = !on;
}
function formDate() { return $("f-monthonly").checked ? $("f-month").value : $("f-date").value; }

function fillForm(w, cat) {
  view.editingId = w ? w.id : null;
  const c = w ? catOf(w) : (cat || view.shelfCat || "本");
  $("f-cat").value = c;
  applyCat(c, false);
  $("edit-title").textContent = w ? "情報を直す" : "作品を追加";
  $("f-title").value = w ? w.t : "";
  $("f-author").value = w ? w.au || "" : "";
  $("f-kind").value = w && KINDS.includes(w.kind) ? w.kind : KINDS[0];
  $("f-status").value = w ? w.st : CATS[c].st.find(s => PHASE[s] === "done");
  const d = w ? w.d || "" : today();
  setMonthOnly(d.length === 7);
  $("f-date").value = d.length === 10 ? d : "";
  $("f-month").value = d.length === 7 ? d : d.slice(0, 7);
  $("f-year").value = w && w.yr ? w.yr : "";
  $("f-ep").value = w ? w.ep || "" : "";
  // 本は、感想がまだ無ければひな形を入れておく（書かなかった見出しは保存時に消える）
  $("f-note").value = w && w.note ? w.note : NOTE_TEMPLATE;
  $("f-sum").value = w ? w.sum || "" : "";
  // シリーズを見ているときに足す作品は、そのシリーズにしておく
  $("f-se").value = w ? w.se || "" : view.series;
  $("f-so").value = w && w.so != null ? w.so : "";
  view.rating = w ? w.r || 0 : 0;
  renderStars();
  $("f-cancel").hidden = !w;
  $("f-delete").hidden = !w;
}

function startEdit(id) {
  fillForm(workById(id));
  showTab("edit");
}

function saveForm() {
  const t = $("f-title").value.trim();
  if (!t) { alert("タイトルを入れてください"); $("f-title").focus(); return; }
  const cat = $("f-cat").value;
  const dup = works().find(w => w.t === t && catOf(w) === cat && w.id !== view.editingId);
  if (dup && !confirm(`「${t}」はすでにあります。別の作品として保存しますか？`)) return;
  const data = { cat, t, st: $("f-status").value, r: view.rating, d: formDate() };
  const noteText = cleanNote($("f-note").value);
  if (cat === "本") { data.note = noteText; data.au = $("f-author").value.trim(); data.kind = $("f-kind").value; }
  else {
    const yr = parseInt($("f-year").value, 10);
    if (yr) data.yr = yr;
    if (cat === "アニメ" && $("f-ep").value.trim()) data.ep = $("f-ep").value.trim();
    if ($("f-sum").value.trim()) data.sum = $("f-sum").value.trim();
  }
  const se = $("f-se").value.trim(), so = parseFloat($("f-so").value);
  if (se) { data.se = se; if (Number.isFinite(so)) data.so = so; }
  let id = view.editingId;
  if (id) {
    // 種類を変えたときに前の種類の項目が残らないよう、決まった項目を入れ直す（id・k はそのまま）
    const w = workById(id);
    ["cat", "au", "kind", "yr", "ep", "sum", "note", "se", "so"].forEach(k => delete w[k]);
    Object.assign(w, data);
  } else { id = uid(); RECORDS.push({ k: "book", id, ...data }); }
  // 本からアニメ・映画に変えたときは、感想・結論をメモに移して消さない
  if (cat !== "本" && noteText) RECORDS.push({ k: "memo", id: uid(), b: id, tx: noteText, d: data.d || today() });
  save();
  fillForm(null, cat);
  // 保存したら一覧に戻り、その作品を開く（続けてメモを足せるように）
  showTab("shelf");
  openBook(id);
}

function deleteWork() {
  const w = workById(view.editingId);
  if (!w) return;
  const mc = memosOf(w.id).length;
  if (!confirm(`「${w.t}」を削除しますか？` + (mc ? `\nメモ${mc}件も一緒に消えます。` : ""))) return;
  RECORDS = RECORDS.filter(r => r.id !== w.id && r.b !== w.id);
  chrs().forEach(c => { if ((c.f || []).includes(w.id)) c.f = c.f.filter(x => x !== w.id); });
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
  const w = workById(m.b);
  return `<div class="memo">
    <div class="memo-tx">${esc(m.tx)}</div>
    <div class="memo-foot">
      <button type="button" class="btn-link book-link" data-open="${m.b}">${w ? CATS[catOf(w)].icon + " " + esc(w.t) : "（削除された作品）"}</button>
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
    const hay = (m.tx + "\n" + (workById(m.b)?.t || "")).toLowerCase();
    return ws.every(x => hay.includes(x));
  }).sort((a, b) => (b.d || "").localeCompare(a.d || "") || (workById(a.b)?.t || "").localeCompare(workById(b.b)?.t || "", "ja"));
  $("memo-count").textContent = `${list.length}件` + (list.length !== memos().length ? `（全${memos().length}件中）` : "");
  $("memo-list").innerHTML = list.map(memoCard).join("") || `<div class="empty-note">メモがありません</div>`;
}

/* ================= 振り返り ================= */

// 画面幅に近い幅で描く（固定幅だとスマホで縮小されて文字が読めなくなる）
const chartW = () => Math.max(300, Math.min(800, window.innerWidth - 72));

function barChart(labels, values, { height = 180, highlight = -1 } = {}) {
  const max = Math.max(1, ...values);
  const W = chartW(), top = 22, bottom = 26, H = height;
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
  const cat = view.statCat, c = CATS[cat];
  $("stat-cat").innerHTML = catChips(cat, false);
  const all = works().filter(w => catOf(w) === cat);
  const done = all.filter(isDone);
  const doneAll = all.filter(w => phaseOf(w) === "done");
  const thisYear = String(new Date().getFullYear());
  const rated = all.filter(w => w.r);
  const avg = rated.length ? (rated.reduce((s, w) => s + w.r, 0) / rated.length).toFixed(1) : "―";
  const box = (label, value, unit, hint) =>
    `<div class="summary-box"><div class="label">${label}</div><div class="value">${value}<span class="unit">${unit}</span></div>${hint ? `<div class="hint">${hint}</div>` : ""}</div>`;
  const doing = all.filter(w => phaseOf(w) === "doing").length, want = all.filter(w => phaseOf(w) === "want").length;
  $("stat-summary").innerHTML = [
    box(`${thisYear}年に${c.verb}${cat}`, done.filter(w => yearOf(w) === thisYear).length, c.unit, ""),
    box(`これまでに${c.verb}${cat}`, doneAll.length, c.unit,
      [doing ? `${c.st[0]} ${doing}` : "", want ? `${c.st.at(-1)} ${want}` : ""].filter(Boolean).join("・")),
    box(c.memoShort, all.reduce((s, w) => s + memosOf(w.id).length, 0), "件", `平均評価 ${avg}`),
  ].join("");
  const undated = doneAll.length - done.length;
  $("stat-years-note").textContent = `日付の入っている「${c.st.find(s => PHASE[s] === "done")}」を数えています。` +
    (undated ? `日付の無い${undated}${c.unit}は入っていません。` : "");

  // 年ごと（棒が細いときはラベルを短くする）
  const ys = done.map(w => +yearOf(w));
  if (ys.length) {
    const from = Math.min(...ys), to = Math.max(new Date().getFullYear(), ...ys);
    const bw = chartW() / (to - from + 1);
    const lbl = y => bw >= 52 ? y + "年" : bw >= 36 ? String(y) : "'" + String(y).slice(2);
    const labels = [], values = [];
    for (let y = from; y <= to; y++) { labels.push(lbl(y)); values.push(ys.filter(v => v === y).length); }
    $("stat-years").innerHTML = barChart(labels, values, { highlight: view.statYear - from });
  } else $("stat-years").innerHTML = `<div class="empty-note">日付の入った記録がまだありません</div>`;

  // 月ごと（選んだ年）
  const y = String(view.statYear);
  $("stat-year-label").textContent = `${y}年の月ごと`;
  const inYear = done.filter(w => yearOf(w) === y);
  const mv = Array.from({ length: 12 }, (_, i) => inYear.filter(w => +w.d.slice(5, 7) === i + 1).length);
  const narrow = window.innerWidth < 480; // スマホでは「10月11月12月」が詰まるので数字だけにする
  $("stat-months").innerHTML = barChart(Array.from({ length: 12 }, (_, i) => (i + 1) + (narrow ? "" : "月")), mv, { height: 160 });
  $("stat-year-books").innerHTML = inYear.length
    ? `<p class="note">${y}年に${c.verb}${cat}（${inYear.length}${c.unit}）</p>` + sortWorks(inYear).reverse().map(w =>
      `<button type="button" class="yb" data-open="${w.id}"><span>${fmtDate(w.d).slice(5)}</span>${esc(w.t)} ${starHtml(w.r)}</button>`).join("")
    : `<p class="note">${y}年に${c.verb}${cat}はありません。</p>`;

  // 評価の分布（0.5 刻み）
  const steps = [5, 4.5, 4, 3.5, 3, 2.5, 2, 1.5, 1, 0.5];
  const cnt = steps.map(r => all.filter(w => w.r === r).length);
  const lowest = Math.max(steps.indexOf(1), ...cnt.map((n, i) => n ? i : -1)); // 1 未満は記録があるときだけ出す
  const mx = Math.max(1, ...cnt);
  $("stat-rating").innerHTML = steps.slice(0, lowest + 1).map((r, i) =>
    `<div class="bar-line"><span class="bl-name">${starHtml(r)}</span><span class="bl-bar"><i style="width:${cnt[i] / mx * 100}%"></i></span><span class="bl-val">${cnt[i]}${c.unit}</span></div>`).join("");
}

/* ================= データ ================= */

function renderData() {
  const bytes = new Blob([JSON.stringify({ records: RECORDS })]).size;
  const per = CAT_NAMES.map(c => `${c} ${works().filter(w => catOf(w) === c).length}${CATS[c].unit}`).join("・");
  $("data-count").textContent =
    `この端末: ${per}・メモ ${memos().length}件${chrs().length ? `・人物 ${chrs().length}人` : ""}（データ量 ${(bytes / 1024).toFixed(1)}KB。同期の上限1MBの ${(bytes / 1048576 * 100).toFixed(1)}%）`;
}

function importJson(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const msg = $("io-msg");
    try {
      let data = JSON.parse(reader.result);
      if (!Array.isArray(data)) data = data.records;
      if (!Array.isArray(data)) throw new Error("作品とメモの配列が見つかりません");
      const valid = data.filter(r => r && r.id && ((r.k === "book" && r.t) || (r.k === "memo" && r.b && r.tx) || (r.k === "chr" && r.n)));
      const have = new Set(RECORDS.map(r => r.id));
      const add = valid.filter(r => !have.has(r.id));
      const nw = add.filter(r => r.k === "book").length, nm = add.filter(r => r.k === "memo").length, nc = add.length - nw - nm;
      const what = `作品 ${nw}件・メモ ${nm}件` + (nc ? `・人物 ${nc}人` : "");
      if (!add.length) { msg.textContent = "新しく追加するものはありませんでした（すべて取り込み済み）。"; msg.hidden = false; return; }
      if (!confirm(`${what}を追加します。よろしいですか？`)) return;
      RECORDS.push(...add);
      save();
      msg.textContent = `${what}を追加しました。` +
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
  $("se-list").innerHTML = seriesNames().map(n => `<option value="${esc(n)}">`).join("");
  renderShelf();
  renderMemos();
  renderStats();
  renderData();
}

function init() {
  RECORDS = load();
  $("f-cat").innerHTML = CAT_NAMES.map(c => `<option value="${c}">${CATS[c].icon} ${c}</option>`).join("");
  $("f-kind").innerHTML = KINDS.map(k => `<option>${k}</option>`).join("");
  fillForm(null);

  document.querySelectorAll(".tab-btn").forEach(b => b.addEventListener("click", () => showTab(b.dataset.tab)));

  // 一覧（検索欄は作り直さず、一覧だけ描き直す）
  $("shelf-q").addEventListener("input", renderShelf);
  $("shelf-year").addEventListener("change", e => { view.shelfYear = e.target.value; renderShelf(); });
  $("shelf-cat").addEventListener("click", e => {
    const c = e.target.closest(".chip"); if (!c) return;
    view.shelfCat = c.dataset.cat; renderShelf();
  });
  $("shelf-st").addEventListener("click", e => {
    const c = e.target.closest(".chip"); if (!c) return;
    view.shelfPhase = c.dataset.phase; renderShelf();
  });
  $("shelf-se").addEventListener("click", e => {
    const c = e.target.closest("[data-se]"); if (!c) return;
    view.series = c.dataset.se === view.series ? "" : c.dataset.se; // もう一度押すと普段の一覧に戻る
    if (!view.editingId) $("f-se").value = view.series;
    renderShelf();
  });
  $("series-bar").addEventListener("click", e => {
    const c = e.target.closest(".chip"); if (!c) return;
    if (c.dataset.smode) view.seriesMode = c.dataset.smode;
    else if (c.dataset.ssort) view.seriesSort = c.dataset.ssort;
    else return;
    renderShelf();
  });
  document.addEventListener("click", e => {
    const nc = e.target.closest("[data-newchr]"); if (nc) { newChr(nc.dataset.newchr); return; }
    const ch = e.target.closest("[data-chr]"); if (ch) { openChr(ch.dataset.chr); return; }
    const bk = e.target.closest(".book[data-id]"); if (bk) { openBook(bk.dataset.id); return; }
    const op = e.target.closest("[data-open]"); if (op && workById(op.dataset.open)) openBook(op.dataset.open);
  });
  $("book-overlay").addEventListener("click", onDialogClick);
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("book-overlay").hidden) closeBook(); });

  // 記録
  $("f-cat").addEventListener("change", e => applyCat(e.target.value, true));
  $("f-stars").addEventListener("click", e => { const s = e.target.closest("[data-r]"); if (s) onStarClick(+s.dataset.r); });
  $("f-monthonly").addEventListener("change", e => {
    // 切り替えても入れた日付が消えないよう、もう一方の欄に写す
    if (e.target.checked && $("f-date").value) $("f-month").value = $("f-date").value.slice(0, 7);
    if (!e.target.checked && $("f-month").value && !$("f-date").value) $("f-date").value = $("f-month").value + "-01";
    setMonthOnly(e.target.checked);
  });
  $("f-status").addEventListener("change", e => {
    if (PHASE[e.target.value] === "done" && !formDate()) {
      $("f-date").value = today();
      $("f-month").value = today().slice(0, 7);
    }
  });
  $("f-tpl").addEventListener("click", () => {
    // すでに書いてある本に、今の文の下へひな形を足す（textarea 自体は作り直さない）
    const v = $("f-note").value.trimEnd();
    if (v.includes(TEMPLATE_MARK)) return;
    $("f-note").value = (v ? v + "\n\n" : "") + NOTE_TEMPLATE;
    $("f-note").focus();
  });
  $("f-save").addEventListener("click", saveForm);
  $("f-cancel").addEventListener("click", () => { fillForm(null); showTab("shelf"); });
  $("f-delete").addEventListener("click", deleteWork);

  // メモ
  $("memo-q").addEventListener("input", renderMemos);
  $("memo-shuffle").addEventListener("click", () => { pickRandomMemo(); renderMemos(); });

  // 振り返り
  $("stat-cat").addEventListener("click", e => {
    const c = e.target.closest(".chip"); if (!c) return;
    view.statCat = c.dataset.cat; renderStats();
  });
  $("stat-prev").addEventListener("click", () => { view.statYear--; renderStats(); });
  $("stat-next").addEventListener("click", () => { view.statYear++; renderStats(); });

  // データ
  $("import-file").addEventListener("change", e => { const f = e.target.files[0]; if (f) importJson(f); e.target.value = ""; });
  $("export-json").addEventListener("click", exportJson);
  $("sync-gen").addEventListener("click", genCode);
  $("clear-all").addEventListener("click", () => {
    if (!confirm("この端末の作品とメモをすべて削除します。元に戻せません。よろしいですか？")) return;
    if (!confirm("本当に削除しますか？（先に「JSONを書き出す」でバックアップを取るのがおすすめです）")) return;
    RECORDS = [];
    save();
  });

  let resizeTimer;
  window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderStats, 200); });

  // 他の端末からの更新（開いているメモの編集中は、打ちかけの文字を消さないようダイアログを描き直さない）
  window.addEventListener("dokusho:remote", () => {
    RECORDS = load();
    if (migrateMediaNotes()) persist(); // 他の端末から以前の形のデータが来たとき
    renderAll();
    if (view.openBookId && !view.editingMemoId && !$("memo-new")?.value) renderBookDialog();
    if (view.openChrId && !view.editingChr) renderChrDialog();
  });

  /* 起動時は、以前の形のデータを実際に移したときだけ保存する（何も変えていないのに persist() しない）。
     この時点では sync.js（module）はまだ同期を始めていないので、ここでの保存がリモートを上書きすることはない。 */
  if (migrateMediaNotes()) persist();
  renderAll();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
