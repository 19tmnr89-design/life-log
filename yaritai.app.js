/* やりたいことリスト — 画面とデータ操作
 *
 * データの唯一の出所は localStorage["yaritai-log-v1"] の配列。
 *   項目   {k:"w",   id, y:年, c:分類, t:やりたいこと, ord:並び順, m:更新時刻,
 *           st:"done"（やった）|"quit"（やめた）… 無ければ「まだ」,
 *           d:"YYYY-MM-DD" または "YYYY-MM"（やった日。分からなければ無し）,
 *           why:なぜやりたいか, note:やってどうだったか, star:1（特にやりたい）, from:持ち越し元の項目の id}
 *   設定   {k:"cfg", id:"carry-2027", m}   … その年への持ち越しを選び終えた印
 *   削除印 {k:"del", id, m}                … 消したものが同期で戻ってこないように、同じ id で残す
 *
 * - 持ち越しは「移す」のではなく写す。前の年のリストは、その年の結果としてそのまま残す。
 * - 記録を変えたら必ず touch() で m を上げる（sync.js の SYNC_NEWER と mergeRecords() が、新しい方を残すのに使う）。
 * - 実際のリストはコードに置かない（このリポジトリは公開）。JSON で取り込む。
 */

const STORAGE_KEY = "yaritai-log-v1";
const CAT_KEY = "yaritai-last-cat"; // 最後に使った分類（この端末だけ）
const CATS = { 読書: "📚", 観るもの: "🎬", 行く場所: "🚃", やること: "📝", 食べるもの: "🍴", 買うもの: "🎁", お金: "💰", 健康: "💪" };
const NEW_CAT = "__new__";
const PHASE_NAME = { todo: "まだ", done: "やった", quit: "やめた" };
const PHASE_RANK = { todo: 0, done: 1, quit: 2 };

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const uid = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0");
const words = q => q.normalize("NFKC").trim().toLowerCase().split(/\s+/).filter(Boolean);
const hay = s => String(s || "").normalize("NFKC").toLowerCase();
function today() { // 端末の日付（toISOString は UTC なので使わない）
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const thisYear = () => new Date().getFullYear();

let RECORDS = [];
const view = {
  tab: "list", year: thisYear(), nowYear: thisYear(), filter: "all", revYear: null,
  hold: new Map(), // 今チェックした項目 → 押す前の状態。押した行がすぐ動くと次を押し間違えるので、しばらく元の場所に置く
  dialog: null,    // {id, base, st} 開いている1件 / {carry: 年}
  cats: [],        // 足したばかりで、まだ使っていない分類
};

/* ================= データ ================= */

function load() {
  try { const a = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"); return Array.isArray(a) ? a : []; }
  catch (e) { console.warn("データの読み込みに失敗しました", e); return []; }
}
/* 同じ id は m が新しい方を残す。同じなら a */
function mergeRecords(a, b) {
  const best = new Map();
  for (const r of [...a, ...b]) { const cur = best.get(r.id); if (!cur || (r.m || 0) > (cur.m || 0)) best.set(r.id, r); }
  return [...best.values()];
}
function persist() {
  // 同じ端末で2つ開いていても、もう一方で入れたものを消さないように、保存してある中身と合わせてから書く
  RECORDS = mergeRecords(RECORDS, load());
  localStorage.setItem(STORAGE_KEY, JSON.stringify(RECORDS));
  window.dispatchEvent(new CustomEvent("yaritai:changed"));
}
function save() { persist(); renderAll(); }
/* ほかの端末からの更新。まだ送れていないこの端末の変更があれば、消さずに合わせて送り直す */
function onRemote() {
  const remote = load(), at = new Map(remote.map(r => [r.id, r.m || 0]));
  const unsent = RECORDS.some(r => !at.has(r.id) || (r.m || 0) > at.get(r.id));
  RECORDS = mergeRecords(remote, RECORDS);
  if (unsent) persist();
  renderAll(); // 開いている1件の画面は描き直さない（打ちかけを消さないため）
}
// 端末の時計がずれていても、直した記録が前の版より必ず新しくなるようにする
function touch(r) { r.m = Math.max(Date.now(), (r.m || 0) + 1); return r; }

const items = () => RECORDS.filter(r => r.k === "w");
const byId = id => RECORDS.find(r => r.id === id && r.k === "w");
const phase = r => r.st === "done" || r.st === "quit" ? r.st : "todo";
const ofYear = y => items().filter(r => r.y === y).sort((a, b) => (a.ord ?? 1e9) - (b.ord ?? 1e9) || (a.id < b.id ? -1 : 1));
const years = () => [...new Set(items().map(r => r.y))].sort((a, b) => b - a);
const nextOrd = () => Math.max(0, ...items().map(r => r.ord || 0)) + 1;
const catOf = r => r.c || "その他";
const icon = c => CATS[c] || "📌";
function tally(list) {
  const n = { todo: 0, done: 0, quit: 0 };
  list.forEach(r => n[phase(r)]++);
  n.all = n.todo + n.done; // 「やめた」は母数に入れない
  n.pct = n.all ? Math.round(n.done / n.all * 100) : 0;
  return n;
}
/* 分類は決まった順、そのほかは出てきた順 */
function catNames() {
  const used = items().sort((a, b) => (a.ord ?? 1e9) - (b.ord ?? 1e9)).map(catOf);
  return [...new Set([...Object.keys(CATS), ...used, ...view.cats])];
}
function byCat(list) {
  return catNames().map(c => [c, list.filter(r => catOf(r) === c)]).filter(([, l]) => l.length);
}
/* 持ち越しをたどって、最初に書いた年を返す */
function firstYear(r) {
  const seen = new Set();
  while (r.from && !seen.has(r.id)) { seen.add(r.id); const p = byId(r.from); if (!p) break; r = p; }
  return r.y;
}
const fmtDate = (d, y) => {
  if (!d) return "";
  const [yy, m, dd] = d.split("-").map(Number);
  return (yy === y ? "" : yy + "/") + (dd ? `${m}/${dd}` : `${m}月`).replace(/^(\d+)月$/, yy === y ? "$1月" : "$1");
};

/* ================= 画面の切り替え ================= */

function showTab(name) {
  view.tab = name;
  view.hold.clear();
  document.querySelectorAll(".tab-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.tab === name);
    b.setAttribute("aria-current", b.dataset.tab === name ? "page" : "false");
  });
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "tab-" + name));
  hideToast();
  renderAll();
  window.scrollTo(0, 0);
}
function goYear(y) { view.year = y; view.hold.clear(); hideToast(); renderList(); }

let toastTimer;
function toast(text, buttons = []) {
  $("toast").innerHTML = `<span>${esc(text)}</span>` + buttons.map((b, i) => `<button type="button" class="btn-link" data-i="${i}">${esc(b[0])}</button>`).join("");
  $("toast").onclick = e => { const b = e.target.closest("[data-i]"); if (b) { hideToast(); buttons[b.dataset.i][1](); } };
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 8000);
}
function hideToast() { clearTimeout(toastTimer); $("toast").hidden = true; }

/* ================= リスト ================= */

const meter = pct => `<span class="meter"><i style="width:${pct}%"></i></span>`;

function itemHtml(r, withCat) {
  const p = phase(r), first = firstYear(r);
  const facts = [withCat && `${icon(catOf(r))} ${catOf(r)}`, p === "quit" ? "やめた" : fmtDate(r.d, r.y), first < r.y && `${first}年から`].filter(Boolean).join("・");
  const say = p === "todo" ? r.why : r.note;
  const mark = { todo: "", done: "✓", quit: "–" }[p];
  return `<div class="item st-${p}" data-id="${esc(r.id)}">
    <button type="button" class="ck" data-ck role="checkbox" aria-checked="${p === "done"}" aria-label="${esc(r.t)} を${p === "done" ? "「まだ」に戻す" : "「やった」にする"}"><i>${mark}</i></button>
    <button type="button" class="item-main" data-open="${esc(r.id)}"><span class="ti">${r.star ? `<span class="star" title="特にやりたい">★</span>` : ""}${esc(r.t)}</span>${
      facts ? `<small>${esc(facts)}</small>` : ""}${say ? `<small>${esc(say.length > 70 ? say.slice(0, 70) + "…" : say)}</small>` : ""}</button></div>`;
}
const shownPhase = r => view.hold.get(r.id) || phase(r);
const sortShown = l => [...l].sort((a, b) => PHASE_RANK[shownPhase(a)] - PHASE_RANK[shownPhase(b)]); // 同じ状態の中は元の順

function renderList() {
  const y = view.year, list = ofYear(y), n = tally(list), ys = years();
  $("year-label").textContent = `${y}年${y === thisYear() ? "" : y > thisYear() ? "（これから）" : "（終わった年）"}`;
  $("year-prev").disabled = y <= Math.min(thisYear(), ...ys) - 1;
  $("year-next").disabled = y >= Math.max(thisYear() + 1, ...ys);
  $("progress").innerHTML = n.all || n.quit
    ? `<div class="prog-line"><b>${n.done}</b><span class="sub">/ ${n.all}個 できた</span><span class="sub rest">${n.todo ? `あと${n.todo}個` : n.all ? "全部できた 🎉" : ""}${n.quit ? `・やめた${n.quit}個` : ""}</span></div>${meter(n.pct)}`
    : `<p class="note">この年のリストは、まだ空です。</p>`;

  // 前の年の残り。選び終えたら出さない
  const left = carryable(y - 1), next = carryable(y);
  const asked = RECORDS.some(r => r.k === "cfg" && r.id === "carry-" + y);
  $("carry-banner").innerHTML = y >= thisYear() && left.length && !asked
    ? `<div class="card banner"><p>${y - 1}年に「まだ」のものが <b>${left.length}個</b> あります。</p><button type="button" class="btn-main" data-carry="${y}">選んで持ち越す</button></div>`
    : y + 1 >= thisYear() && y < thisYear() && next.length
      ? `<div class="card banner"><p>「まだ」のものを、${y + 1}年のリストにも入れられます。</p><button type="button" class="btn-sub" data-carry="${y + 1}">選んで持ち越す</button></div>` : "";

  const stars = sortShown(list.filter(r => r.star));
  $("star-box").innerHTML = stars.length
    ? `<div class="card star-card"><div class="cat-head"><h2><span class="star">★</span>特にやりたい</h2><span class="cnt">${tally(stars).done} / ${tally(stars).all}</span></div>${stars.map(r => itemHtml(r, true)).join("")}</div>` : "";

  $("filter").innerHTML = list.length ? [["all", "すべて", list.length], ["todo", "まだ", n.todo], ["done", "やった", n.done]].map(([f, t, c]) =>
    `<button type="button" class="chip${view.filter === f ? " active" : ""}" data-f="${f}" aria-pressed="${view.filter === f}">${t} ${c}</button>`).join("") : "";

  const html = byCat(list).map(([c, l]) => {
    const hit = sortShown(l.filter(r => view.filter === "all" || shownPhase(r) === view.filter)), t = tally(l);
    if (!hit.length) return "";
    return `<div class="card"><div class="cat-head"><h2>${icon(c)} ${esc(c)}</h2><span class="cnt">${t.done} / ${t.all}</span>
      <button type="button" class="cat-add" data-cat="${esc(c)}" aria-label="${esc(c)}に追加">＋</button></div>${hit.map(r => itemHtml(r)).join("")}</div>`;
  }).join("");
  $("list").innerHTML = html || `<div class="empty-note">${list.length ? "ここに出すものはありません" : "上の欄にやりたいことを書いて「追加」を押してください。<br>これまでのリストは「💾 データ」から取り込めます。"}</div>`;
  renderCatSelect($("add-c"), $("add-c").value || localStorage.getItem(CAT_KEY));
}

/* 選んでいる途中で作り直さないよう、中身が変わったときだけ書き換える */
function renderCatSelect(el, value) {
  const names = catNames(), key = names.join("\n");
  if (el.dataset.key !== key) {
    el.innerHTML = names.map(c => `<option value="${esc(c)}">${icon(c)} ${esc(c)}</option>`).join("") + `<option value="${NEW_CAT}">＋ 分類を足す…</option>`;
    el.dataset.key = key;
  }
  el.value = names.includes(value) ? value : names[0];
  el.dataset.was = el.value;
}
function onCatChange(el) {
  if (el.value !== NEW_CAT) { el.dataset.was = el.value; return; }
  const name = (prompt("新しい分類の名前") || "").trim();
  if (name && !catNames().includes(name)) view.cats.push(name);
  renderCatSelect(el, name || el.dataset.was);
}

function addItem(e) {
  e.preventDefault();
  const t = $("add-t").value.trim(), c = $("add-c").value;
  if (!t) { $("add-t").focus(); return; }
  if (ofYear(view.year).some(r => hay(r.t) === hay(t)) && !confirm(`「${t}」は、もうこの年のリストにあります。もう1つ追加しますか？`)) return;
  RECORDS.push(touch({ k: "w", id: uid(), y: view.year, c, t, ord: nextOrd() }));
  localStorage.setItem(CAT_KEY, c);
  $("add-t").value = "";
  if (view.filter === "done") view.filter = "all"; // 足したものが見えるように
  save();
  toast(`${c}に追加しました`);
}

function toggle(id) {
  const r = byId(id);
  if (!r) return;
  const was = phase(r), before = { st: r.st, d: r.d };
  if (!view.hold.has(id)) view.hold.set(id, was);
  if (was === "done") { delete r.st; delete r.d; }
  else {
    r.st = "done";
    if (r.y === thisYear()) r.d = today(); else delete r.d; // 終わった年に付けるときは、いつやったか分からないので空
  }
  touch(r);
  save();
  const undo = ["元に戻す", () => {
    const x = byId(id); if (!x) return;
    for (const k of ["st", "d"]) if (before[k]) x[k] = before[k]; else delete x[k];
    touch(x); save();
  }];
  if (was === "done") toast("「まだ」に戻しました", [undo]);
  else toast("やった！ 🎉", [["ひとこと書く", () => openItem(id, true)], undo]);
}

/* ================= 1件を見る・直す ================= */

const formOf = r => ({ t: r.t, c: catOf(r), y: String(r.y), st: phase(r), d: r.d || "", star: r.star ? "1" : "", why: r.why || "", note: r.note || "" });

function openItem(id, toNote) {
  const r = byId(id);
  if (!r) return;
  hideToast();
  const f = formOf(r), first = firstYear(r), monthOnly = f.d.length === 7;
  view.dialog = { id, base: f, st: f.st, from: document.activeElement };
  const ys = [...new Set([...years(), r.y, thisYear(), thisYear() + 1])].sort((a, b) => b - a);
  $("dialog").innerHTML = `<h2>${first < r.y ? `${first}年からのやりたいこと` : "やりたいこと"}</h2>
    <div class="field"><label for="i-t">内容</label><textarea id="i-t" rows="1">${esc(f.t)}</textarea></div>
    <div class="field"><span class="lbl">状態</span><div class="seg" id="i-st">${Object.entries(PHASE_NAME).map(([k, n]) =>
      `<button type="button" data-st="${k}" aria-pressed="${k === f.st}">${n}</button>`).join("")}</div></div>
    <div class="field" id="i-dw"${f.st === "done" ? "" : " hidden"}>
      <div class="lbl"><span>やった日（分からなければ空のまま）</span><label><input type="checkbox" id="i-mo"${monthOnly ? " checked" : ""}> 月だけ</label></div>
      <input type="date" id="i-d" aria-label="やった日" value="${monthOnly ? "" : esc(f.d)}"${monthOnly ? " hidden" : ""}>
      <input type="month" id="i-m" aria-label="やった月" value="${esc(f.d.slice(0, 7))}" placeholder="2027-04"${monthOnly ? "" : " hidden"}></div>
    <label class="check-line"><input type="checkbox" id="i-star"${f.star ? " checked" : ""}> <span><span class="star">★</span>特にやりたい（リストの一番上に出す）</span></label>
    <div class="field"><label for="i-note">やってどうだったか（ひとこと）</label><textarea id="i-note" rows="3">${esc(f.note)}</textarea></div>
    <div class="field"><label for="i-why">なぜやりたいか</label><textarea id="i-why" rows="2">${esc(f.why)}</textarea></div>
    <div class="field-row"><div class="field"><label for="i-c">分類</label><select id="i-c"></select></div>
      <div class="field"><label for="i-y">どの年のリストか</label><select id="i-y">${ys.map(y => `<option${y === r.y ? " selected" : ""}>${y}</option>`).join("")}</select></div></div>
    <div class="btn-row"><button type="button" class="btn-main" data-act="save">保存</button><button type="button" class="btn-sub" data-act="close">閉じる</button>
      <span class="spacer"></span><button type="button" class="btn-danger" data-act="del">削除</button></div>`;
  renderCatSelect($("i-c"), f.c);
  openOverlay();
  if (toNote) $("i-note").focus();
}
function openOverlay() { $("overlay").hidden = false; $("overlay").scrollTop = 0; document.body.style.overflow = "hidden"; }
function closeDialog() {
  const back = view.dialog && view.dialog.from;
  view.dialog = null;
  $("overlay").hidden = true;
  document.body.style.overflow = "";
  if (back && back.isConnected) back.focus({ preventScroll: true });
}
function readForm() {
  return {
    t: $("i-t").value.replace(/\s*\n\s*/g, " ").trim(), c: $("i-c").value, y: $("i-y").value, st: view.dialog.st,
    d: view.dialog.st === "done" ? ($("i-mo").checked ? $("i-m").value : $("i-d").value) : "",
    star: $("i-star").checked ? "1" : "", why: $("i-why").value.trim(), note: $("i-note").value.trim(),
  };
}
const changedKeys = () => { const f = readForm(); return Object.keys(f).filter(k => f[k] !== view.dialog.base[k]); };
function tryClose() {
  if (!view.dialog) return;
  if (view.dialog.id && changedKeys().length && !confirm("直した内容を保存せずに閉じますか？")) return;
  closeDialog();
}
function setStatus(st) {
  view.dialog.st = st;
  $("i-st").querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", b.dataset.st === st));
  $("i-dw").hidden = st !== "done";
  if (st === "done" && !$("i-d").value && !$("i-m").value && +$("i-y").value === thisYear()) {
    $("i-d").value = today(); $("i-m").value = today().slice(0, 7);
  }
}
function saveItem() {
  const f = readForm(), keys = changedKeys(), r = byId(view.dialog.id);
  if (!f.t) { alert("内容を入れてください"); $("i-t").focus(); return; }
  if (f.d && !/^\d{4}-\d{2}(-\d{2})?$/.test(f.d)) { alert("やった月は 2027-04 のように入れてください"); return; } // month の欄が無いブラウザ用
  if (!r) { alert("この項目は、ほかの端末で削除されました。"); closeDialog(); renderAll(); return; }
  if (!keys.length) { closeDialog(); return; }
  // 直したところだけを今の記録に書く（開いている間に、ほかの端末で別のところが直されていても消さない）
  for (const k of keys) {
    if (k === "y") r.y = +f.y;
    else if (k === "st") { if (f.st === "todo") delete r.st; else r.st = f.st; }
    else if (k === "star") { if (f.star) r.star = 1; else delete r.star; }
    else if (f[k]) r[k] = f[k];
    else delete r[k];
  }
  touch(r);
  closeDialog();
  save();
  toast(keys.includes("y") ? `${f.y}年のリストに移しました` : "保存しました");
}
function deleteItem() {
  const r = byId(view.dialog.id);
  if (!r) { closeDialog(); return; }
  if (!confirm(`「${r.t}」を削除しますか？\n（やらないと決めただけなら「やめた」にすると、記録に残ります）`)) return;
  const old = { ...r };
  replace(touch({ k: "del", id: r.id, m: r.m }));
  closeDialog();
  save();
  toast("削除しました", [["元に戻す", () => { const now = RECORDS.find(x => x.id === old.id); replace(touch({ ...old, m: now ? now.m : old.m })); save(); }]]);
}
/* 同じ id の記録を入れ替える。無ければ足す */
function replace(rec) {
  const i = RECORDS.findIndex(r => r.id === rec.id);
  if (i < 0) RECORDS.push(rec); else RECORDS[i] = rec;
}

/* ================= 持ち越し ================= */

/* その年の「まだ」のうち、次の年にまだ写していないもの */
function carryable(y) {
  const taken = new Set(items().map(r => r.from).filter(Boolean));
  return ofYear(y).filter(r => phase(r) === "todo" && !taken.has(r.id));
}
function openCarry(to) {
  const list = carryable(to - 1);
  if (!list.length) return;
  hideToast();
  view.dialog = { carry: to, from: document.activeElement };
  $("dialog").innerHTML = `<h2>${to - 1}年の残りから、${to}年もやりたいものを選ぶ</h2>
    <p class="note">選んだものを${to}年のリストに写します。${to - 1}年のリストは、そのまま残ります。</p>
    <label class="pick"><input type="checkbox" id="pick-all"> <span>全部選ぶ</span></label>
    ${byCat(list).flatMap(([c, l]) => l.map(r => `<label class="pick"><input type="checkbox" data-pick="${esc(r.id)}"> <span>${icon(c)} ${esc(r.t)}${firstYear(r) < r.y ? ` <small>${firstYear(r)}年から</small>` : ""}</span></label>`)).join("")}
    <div class="btn-row"><button type="button" class="btn-main" data-act="carry">持ち越す</button><button type="button" class="btn-sub" data-act="close">あとで</button>
      <span class="spacer"></span><button type="button" class="btn-link" data-act="nocarry">どれも持ち越さない</button></div>`;
  openOverlay();
}
function doCarry(none) {
  const to = view.dialog.carry;
  const ids = none ? [] : [...$("dialog").querySelectorAll("[data-pick]:checked")].map(b => b.dataset.pick);
  if (!none && !ids.length) { alert("持ち越すものを選んでください。無ければ「どれも持ち越さない」を押してください。"); return; }
  let ord = nextOrd(), n = 0;
  const can = new Set(carryable(to - 1).map(r => r.id)); // 開いている間に、ほかの端末で済んでいるかもしれない
  for (const id of ids) {
    if (!can.has(id)) continue;
    const r = byId(id);
    // id は元の id から決める。2台で別々に持ち越しても、同期で1件にまとまる
    const nid = r.id.replace(/-\d{4}$/, "") + "-" + to, old = RECORDS.find(x => x.id === nid);
    replace(touch({ k: "w", id: nid, y: to, c: catOf(r), t: r.t, ord: ord++, from: r.id, ...(r.why && { why: r.why }), m: old ? old.m : 0 }));
    n++;
  }
  const cfg = RECORDS.find(r => r.id === "carry-" + to);
  replace(touch({ k: "cfg", id: "carry-" + to, m: cfg ? cfg.m : 0 }));
  closeDialog();
  view.year = to;
  save();
  toast(n ? `${n}個を${to}年のリストに入れました` : "持ち越しは無しにしました");
}

/* ================= 振り返り ================= */

const revItem = (r, withYear) => `<button type="button" class="rev-item" data-open="${esc(r.id)}"><span>${icon(catOf(r))}</span><span><span class="ti">${r.star ? `<span class="star">★</span>` : ""}${esc(r.t)}</span> <small>${
  esc([withYear && `${r.y}年`, withYear && PHASE_NAME[phase(r)], fmtDate(r.d, r.y), firstYear(r) < r.y && `${firstYear(r)}年から`].filter(Boolean).join("・"))}</small>${r.note ? `<span class="say">${esc(r.note)}</span>` : ""}</span></button>`;

function renderReview() {
  const ys = years();
  if (!ys.length) {
    $("rev-years").innerHTML = `<div class="empty-note">まだ記録がありません</div>`;
    $("rev-year").hidden = true; renderHits(); return;
  }
  if (!ys.includes(view.revYear)) view.revYear = ys.find(y => y <= thisYear() && tally(ofYear(y)).done) || ys[0];
  const y = view.revYear, list = ofYear(y), done = list.filter(r => phase(r) === "done"), quit = list.filter(r => phase(r) === "quit");
  $("rev-years").innerHTML = ys.map(x => {
    const n = tally(ofYear(x));
    return `<button type="button" class="bar-row" data-y="${x}" aria-pressed="${x === y}"><span>${x}年</span>${meter(n.pct)}<span class="val">${n.done} / ${n.all} <small>${n.pct}%</small></span></button>`;
  }).join("");

  // やった順。ほかの年に付いた日付（翌年に入ってからやったもの）は、年も出す
  const months = new Map();
  done.filter(r => r.d).sort((a, b) => a.d.slice(0, 7).localeCompare(b.d.slice(0, 7)) || a.d.localeCompare(b.d)).forEach(r => {
    const [yy, m] = r.d.split("-").map(Number), k = (yy === y ? "" : `${yy}年`) + `${m}月`;
    if (!months.has(k)) months.set(k, []);
    months.get(k).push(r);
  });
  const nodate = done.filter(r => !r.d), late = done.filter(r => firstYear(r) < r.y);
  const sec = (h, l) => l.length ? `<h3 class="rev-h">${esc(h)}</h3>${l.map(r => revItem(r)).join("")}` : "";
  $("rev-year").hidden = false;
  $("rev-year").innerHTML = `<h2>${y}年の中身</h2>` + byCat(list).map(([c, l]) => {
    const n = tally(l);
    return `<div class="bar-row"><span>${icon(c)} ${esc(c)}</span>${meter(n.pct)}<span class="val">${n.done} / ${n.all}</span></div>`;
  }).join("") + (late.length ? `<p class="note" style="margin-top:12px">年をまたいで叶ったもの: ${late.map(r => esc(r.t)).join("、")}</p>` : "") +
    [...months].map(([k, l]) => sec(k + "にやったこと", l)).join("") +
    sec(months.size ? "日付の無い、やったこと" : "やったこと", nodate) + sec("やめたこと", quit);
  renderHits();
}
function renderHits() {
  const ws = words($("rev-q").value);
  if (!ws.length) { $("rev-hits").innerHTML = ""; return; }
  const hit = years().flatMap(ofYear).filter(r => { const h = hay([r.t, catOf(r), r.why, r.note].join("\n")); return ws.every(w => h.includes(w)); });
  $("rev-hits").innerHTML = hit.length ? `<p class="note">${hit.length}件</p>` + hit.map(r => revItem(r, true)).join("") : `<p class="note">見つかりませんでした</p>`;
}

/* ================= データ ================= */

function renderData() {
  const bytes = new Blob([JSON.stringify({ records: RECORDS })]).size;
  $("data-count").textContent = `この端末: ${years().reverse().map(y => `${y}年 ${ofYear(y).length}個`).join("・") || "0個"}（データ量 ${(bytes / 1024).toFixed(1)}KB。同期の上限1MBの ${(bytes / 1048576 * 100).toFixed(1)}%）`;
}
function say(id, t) { $(id).textContent = t; $(id).hidden = false; }
const validRec = r => r && typeof r.id === "string" && r.id &&
  (r.k === "cfg" || r.k === "w" && typeof r.t === "string" && r.t && Number.isInteger(r.y));

async function importFiles(files) {
  try {
    const got = new Map();
    for (const f of files) {
      let data;
      try { data = JSON.parse(await f.text()); } catch (e) { throw new Error(`${f.name} は JSON ではないようです`); }
      if (!Array.isArray(data)) data = data && data.records;
      const ok = Array.isArray(data) ? data.filter(validRec) : [];
      if (!ok.some(r => r.k === "w")) throw new Error(`${f.name} は、やりたいことリストのデータではないようです`);
      ok.forEach(r => got.set(r.id, r));
    }
    const live = new Set(RECORDS.filter(r => r.k !== "del").map(r => r.id));
    const add = [...got.values()].filter(r => !live.has(r.id)), n = add.filter(r => r.k === "w").length;
    const skip = [...got.values()].filter(r => r.k === "w").length - n;
    if (!n) { say("io-msg", "新しく追加するものはありませんでした（すべて取り込み済み）。"); return; }
    const per = [...new Set(add.filter(r => r.k === "w").map(r => r.y))].sort().map(y => `${y}年 ${add.filter(r => r.y === y).length}個`).join("、");
    if (!confirm(`${per}を追加します。よろしいですか？`)) return;
    for (const r of add) {
      const del = RECORDS.find(x => x.id === r.id); // 前に消したものは、削除印より新しくして戻す
      replace({ ...r, m: Math.max(r.m || 0, del ? del.m + 1 : 0) || Date.now() });
    }
    save();
    say("io-msg", `${per}を追加しました。` + (skip ? `（取り込み済みの ${skip}個は飛ばしました）` : ""));
  } catch (e) { say("io-msg", "読み込めませんでした: " + e.message); }
}
function download(text, name, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
/* AI に渡す用。書き方を変えたら、life-hub の lifelog/export.mjs の buildYaritai() も合わせる */
function allMarkdown() {
  const one = s => String(s).replace(/\s*\n\s*/g, " / ");
  const line = r => {
    const p = phase(r), first = firstYear(r);
    const facts = [p === "quit" && "やめた", r.d && r.d.replace(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/, (_, y, m, d) => `${y}/${+m}` + (d ? `/${+d}` : "")), first < r.y && `${first}年から持ち越し`, r.star && "特にやりたい"].filter(Boolean);
    return `- [${p === "done" ? "x" : " "}] ${one(r.t)}${facts.length ? `（${facts.join("・")}）` : ""}` +
      (r.why ? `\n  - なぜやりたいか: ${one(r.why)}` : "") + (r.note ? `\n  - やってどうだったか: ${one(r.note)}` : "");
  };
  return ["# やりたいことリスト", "本人が毎年書いている、その年にやりたいことと、できたかどうかの記録。`[x]` はやった、`[ ]` はまだ（終わった年なら、できなかった）。「やめた」は、やらないと自分で決めたもので、数には入れていない。",
    ...years().flatMap(y => {
      const l = ofYear(y), n = tally(l);
      return [`## ${y}年（${n.all}個のうち${n.done}個できた）`, ...byCat(l).flatMap(([c, x]) => [`### ${c}（${tally(x).done}/${tally(x).all}）`, x.map(line).join("\n")])];
    })].join("\n\n") + "\n";
}
async function copyMd() {
  const el = $("md-text");
  el.value = allMarkdown();
  el.hidden = false; // 何を渡すのか見えるように、全文も出す
  try { await navigator.clipboard.writeText(el.value); say("md-msg", "コピーしました。AIのアプリに貼り付けてください。"); }
  catch (e) { el.focus(); el.select(); say("md-msg", "自動でコピーできませんでした。下の文章を選んでコピーしてください。"); }
}

/* ================= 描画・初期化 ================= */

function renderAll() {
  if (view.tab === "list") renderList();
  if (view.tab === "review") renderReview();
  if (view.tab === "data") renderData();
}

function init() {
  RECORDS = load();
  document.querySelectorAll(".tab-btn").forEach(b => b.addEventListener("click", () => showTab(b.dataset.tab)));
  $("year-prev").addEventListener("click", () => goYear(view.year - 1));
  $("year-next").addEventListener("click", () => goYear(view.year + 1));
  $("add-form").addEventListener("submit", addItem);
  $("add-c").addEventListener("change", e => onCatChange(e.target));
  $("filter").addEventListener("click", e => {
    const b = e.target.closest("[data-f]"); if (b) { view.filter = b.dataset.f; view.hold.clear(); renderList(); }
  });
  document.querySelector("main").addEventListener("click", e => {
    const ck = e.target.closest("[data-ck]"); if (ck) { toggle(ck.closest(".item").dataset.id); return; }
    const op = e.target.closest("[data-open]"); if (op) { openItem(op.dataset.open); return; }
    const ca = e.target.closest("[data-carry]"); if (ca) { openCarry(+ca.dataset.carry); return; }
    const ad = e.target.closest("[data-cat]"); if (ad) { renderCatSelect($("add-c"), ad.dataset.cat); $("add-form").scrollIntoView({ block: "center" }); $("add-t").focus({ preventScroll: true }); return; }
    const y = e.target.closest("[data-y]"); if (y) { view.revYear = +y.dataset.y; renderReview(); }
  });
  $("rev-q").addEventListener("input", renderHits);

  $("dialog").addEventListener("click", e => {
    const st = e.target.closest("[data-st]"); if (st) { setStatus(st.dataset.st); return; }
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act) ({ save: saveItem, close: tryClose, del: deleteItem, carry: () => doCarry(false), nocarry: () => doCarry(true) })[act]();
  });
  $("dialog").addEventListener("change", e => {
    if (e.target.id === "i-c") onCatChange(e.target);
    if (e.target.id === "pick-all") $("dialog").querySelectorAll("[data-pick]").forEach(b => { b.checked = e.target.checked; });
    if (e.target.id === "i-mo") { // 切り替えても、入れた月が消えないように写す
      const mo = e.target.checked;
      if (mo && $("i-d").value) $("i-m").value = $("i-d").value.slice(0, 7);
      if (!mo && !$("i-d").value && $("i-m").value) $("i-d").value = $("i-m").value + "-01";
      $("i-d").hidden = mo; $("i-m").hidden = !mo;
    }
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !e.isComposing) tryClose(); });

  $("import-file").addEventListener("change", e => { const f = [...e.target.files]; if (f.length) importFiles(f); e.target.value = ""; });
  $("export-json").addEventListener("click", () => download(JSON.stringify(RECORDS, null, 1), `yaritai-${today().replace(/-/g, "")}.json`, "application/json"));
  $("export-md").addEventListener("click", () => download(allMarkdown(), `yaritai-${today().replace(/-/g, "")}.md`, "text/markdown"));
  $("copy-md").addEventListener("click", copyMd);
  $("sync-gen").addEventListener("click", () => {
    if ($("sync-code").disabled) return;
    const chars = "abcdefghijkmnpqrstuvwxyz23456789"; // 見間違えやすい l / o / 0 / 1 を除く
    $("sync-code").value = [...crypto.getRandomValues(new Uint32Array(15))].map(v => chars[v % chars.length]).join("");
  });

  window.addEventListener("yaritai:remote", onRemote);
  window.addEventListener("storage", e => { if (e.key === STORAGE_KEY) { RECORDS = mergeRecords(load(), RECORDS); renderAll(); } });
  // 開いたまま年が変わったら、新しい年に移る
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || view.nowYear === thisYear()) return;
    if (view.year === view.nowYear) view.year = thisYear();
    view.nowYear = thisYear();
    renderAll();
  });
  renderAll();
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
