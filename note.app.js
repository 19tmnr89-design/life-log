/* 学習ノート — 画面とデータ操作
 *
 * データの唯一の出所は localStorage["note-log-v1"] の配列。
 *   ノート {k:"page",  id, sb:科目, t:タイトル, ord:科目の中の順番, tx:本文（Markdown。数式は $…$ / $$…$$ の LaTeX）, m:更新時刻}
 *   表     {k:"table", id, sb, t, ord, tx:表の前に出す説明, cols:[{n:列名, f:1（絞り込みに使う列）}], rows:[[文字列]], m}
 *   削除印 {k:"del",   id, m}   … 消したものが同期で戻ってこないように、同じ id で残す
 *
 * - 本文を Markdown と LaTeX の文字で持つのは、AI がそのまま読めて、検索でき、容量も小さいため（画像は持たない）。
 * - m（ミリ秒）は記録を変えるたびに touch() で必ず更新する。sync.js の SYNC_NEWER が、同じ id のものは
 *   m が新しい方を残すのに使う（既定の和集合マージは端末側が勝つので、他の端末での修正が起動時に戻ってしまう）。
 * - 書きかけは localStorage["note-draft"] に残す（この端末だけ。同期しない）。
 * - 実際のノートはコードに置かない（このリポジトリは公開）。JSON で取り込む。
 */

const STORAGE_KEY = "note-log-v1";
const DRAFT_KEY = "note-draft";
let RECORDS = [];
const view = { tab: "list", pageId: null, editingId: null, isEditing: false, filters: {}, rowIdx: null, quizSb: "", quizKey: "", quizOpen: false };

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const uid = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0");
const words = q => q.trim().toLowerCase().split(/\s+/).filter(Boolean);
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/* ================= データ ================= */

/* Firestore は配列の中の配列を保存できないので、同期で送るときだけ表の行を {c:[…]} に包む（sync.js が使う）。
   端末の中では rows:[[文字列]] のまま。古い版の sync.js が包んだまま保存した場合に備えて、load() でも戻す */
window.SYNC_ENCODE = r => r.k === "table" ? { ...r, rows: r.rows.map(x => Array.isArray(x) ? { c: x } : x) } : r;
window.SYNC_DECODE = r => r.k === "table" ? { ...r, rows: r.rows.map(x => Array.isArray(x) ? x : x.c) } : r;

function load() {
  try { const a = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"); return Array.isArray(a) ? a.map(window.SYNC_DECODE) : []; }
  catch (e) { console.warn("データの読み込みに失敗しました", e); return []; }
}
function save() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(RECORDS));
  window.dispatchEvent(new CustomEvent("note:changed"));
  renderAll();
}
// 端末の時計がずれていても、直した記録が前の版より必ず新しくなるようにする
function touch(r) { r.m = Math.max(Date.now(), (r.m || 0) + 1); return r; }

const pages = () => RECORDS.filter(r => r.k === "page" || r.k === "table");
const pageById = id => pages().find(p => p.id === id);
const cmpPage = (a, b) => (a.ord ?? 1e9) - (b.ord ?? 1e9) || a.t.localeCompare(b.t, "ja");
/* 科目 → ノート。科目の並びは、その中で一番小さい ord の順 */
function subjects() {
  const map = new Map();
  for (const p of pages().sort(cmpPage)) {
    const s = p.sb || "その他";
    if (!map.has(s)) map.set(s, []);
    map.get(s).push(p);
  }
  return [...map];
}

/* ================= Markdown と数式 ================= */

function texHtml(src, display) {
  // 電波が無いなどで KaTeX を読めないときは、式をそのまま文字で出す
  if (!window.katex) return `<code class="tex">${esc(src)}</code>`;
  try { return katex.renderToString(src, { displayMode: display, throwOnError: false, strict: "ignore" }); }
  catch (e) { return `<code class="tex">${esc(src)}</code>`; }
}

/* 使う書き方だけに絞った変換。最初に全部エスケープするので、本文に書いた HTML は動かない */
function mdHtml(src) {
  const math = [];
  const keep = (tex, display) => `\u0001${math.push(texHtml(tex.trim(), display)) - 1}\u0002`;
  const text = String(src || "").replace(/[\u0001\u0002]/g, "").replace(/\r\n?/g, "\n")
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => `\n${keep(t, true)}\n`)
    .replace(/\$([^$\n]+?)\$/g, (_, t) => keep(t, false));
  const inline = s => esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  const out = [], heads = [];
  let para = [], list = null, quote = [], table = [];
  const flush = () => {
    if (para.length) { out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; }
    if (list) { out.push(list.map(l => `<div class="li" style="--d:${l.d}"><span class="mk">${esc(l.mk)}</span><span>${l.tx.map(inline).join("<br>")}</span></div>`).join("")); list = null; }
    if (quote.length) { out.push(`<blockquote>${quote.map(inline).join("<br>")}</blockquote>`); quote = []; }
    if (table.length) {
      const rows = table.map(r => r.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim()));
      const hasHead = rows[1] && rows[1].every(c => /^:?-+:?$/.test(c));
      const tr = (r, tag) => `<tr>${r.map(c => `<${tag}>${inline(c)}</${tag}>`).join("")}</tr>`;
      out.push(`<div class="tbl"><table>${hasHead ? tr(rows[0], "th") : ""}${rows.slice(hasHead ? 2 : 0).map(r => tr(r, "td")).join("")}</table></div>`);
      table = [];
    }
  };
  for (const line of text.split("\n")) {
    const s = line.trim();
    let m;
    if (/^\|.*\|$/.test(s)) { if (!table.length) flush(); table.push(s); continue; }
    if (table.length) flush();
    if (!s) { flush(); continue; }
    if (/^\u0001\d+\u0002$/.test(s) && /katex-display/.test(math[+s.slice(1, -1)])) { flush(); out.push(`<div class="eq">${s}</div>`); continue; }
    if ((m = s.match(/^(#{1,5})\s+(.*)$/))) {
      flush();
      const id = "h" + heads.length, lv = m[1].length;
      heads.push({ id, lv, html: inline(m[2]).replace(/<\/?b>/g, "") });
      out.push(`<h${Math.min(6, lv + 1)} id="${id}">${heads.at(-1).html}</h${Math.min(6, lv + 1)}>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(s)) { flush(); out.push("<hr>"); continue; }
    if (/^>/.test(s)) { if (!quote.length) flush(); quote.push(s.replace(/^>\s?/, "")); continue; }
    if (quote.length) flush();
    if ((m = line.match(/^(\s*)([-•◦]|\d+\.)\s+(.*)$/))) {
      if (!list) { flush(); list = []; }
      const d = Math.min(4, Math.floor(m[1].replace(/\t/g, "    ").length / 2 / 1.5));
      list.push({ d, mk: /\d/.test(m[2]) ? m[2] : d ? "◦" : "•", tx: [m[3]] });
      continue;
    }
    if (list && /^\s{2,}/.test(line)) { list.at(-1).tx.push(s); continue; } // 字下げした続きの行
    if (/^【(問題|回答)】/.test(s)) { flush(); out.push(`<p class="qa-h">${inline(s)}</p>`); continue; }
    if (list) flush();
    para.push(line.replace(/\s+$/, ""));
  }
  flush();
  const put = h => h.replace(/\u0001(\d+)\u0002/g, (_, i) => math[+i]);
  return { html: put(out.join("\n")), heads: heads.map(h => ({ ...h, html: put(h.html) })) };
}

/* 検索や一覧の抜粋で使う、記号を外した文 */
const plain = s => String(s || "").replace(/\*\*|^#+\s*|\$\$?/gm, "");
const hayOf = p => [p.t, p.sb, plain(p.tx), ...(p.rows || []).map(r => r.join(" "))].join("\n");

/* ================= 画面の切り替え ================= */

function showTab(name) {
  view.tab = name;
  document.querySelectorAll(".tab-btn").forEach(b =>
    b.classList.toggle("active", b.dataset.tab === (name === "page" || name === "edit" ? "list" : name)));
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "tab-" + name));
  renderAll();
  window.scrollTo(0, 0);
}
/* ノートを開くと URL の # に id を入れる。スマホの「戻る」で一覧に戻れるように */
function openPage(id) { location.hash = "p=" + encodeURIComponent(id); }
function onHash() {
  const id = decodeURIComponent((location.hash.match(/^#p=(.+)$/) || [])[1] || "");
  if (id && pageById(id)) {
    if (view.pageId !== id) { view.pageId = id; view.filters = {}; $("table-q").value = ""; }
    view.isEditing = false;
    showTab("page");
  } else if (view.tab === "page" || view.tab === "edit") {
    view.pageId = null; view.isEditing = false;
    showTab("list");
  }
}
function goList() {
  view.pageId = null; view.isEditing = false;
  if (location.hash) history.pushState(null, "", location.pathname + location.search);
  showTab("list");
}

/* ================= 一覧と検索 ================= */

function renderList() {
  const ws = words($("q").value);
  if (!pages().length) {
    $("list").innerHTML = `<div class="empty-note">まだノートがありません。「＋ 追加」から書くか、「💾 データ」から取り込んでください。</div>`;
    return;
  }
  const html = subjects().map(([sb, ps]) => {
    const hit = ps.filter(p => { const h = hayOf(p).toLowerCase(); return ws.every(w => h.includes(w)); });
    if (!hit.length) return "";
    return `<div class="card"><h2>${esc(sb)}</h2>${hit.map(p => {
      let sub = "";
      if (ws.length) {
        const lines = hayOf(p).split("\n").slice(2);
        const l = lines.find(x => ws.every(w => x.toLowerCase().includes(w))) || lines.find(x => ws.some(w => x.toLowerCase().includes(w)));
        if (l) sub = l.trim().slice(0, 90);
      } else if (p.k === "table") sub = `表 ${p.rows.length}件`;
      return `<button type="button" class="row-btn" data-page="${esc(p.id)}"><span>${p.k === "table" ? "📋 " : ""}${esc(p.t)}</span>${sub ? `<small>${esc(sub)}</small>` : ""}</button>`;
    }).join("")}</div>`;
  }).join("");
  $("list").innerHTML = html || `<div class="empty-note">見つかりませんでした</div>`;
}

/* ================= 1ページを読む ================= */

function renderPage() {
  const p = pageById(view.pageId);
  if (!p) { goList(); return; }
  $("page-sb").textContent = p.sb || "その他";
  $("page-title").textContent = p.t;
  const isT = p.k === "table";
  $("table-tools").hidden = !isT;
  $("tab-page").classList.toggle("is-table", isT);
  if (isT) { $("page-toc").innerHTML = ""; renderTable(p); return; }
  const { html, heads } = mdHtml(p.tx);
  const top = Math.min(...heads.map(h => h.lv)), toc = heads.filter(h => h.lv <= top + 1);
  $("page-toc").innerHTML = toc.length >= 3
    ? `<details class="toc"><summary>目次（${toc.length}）</summary>${toc.map(h => `<button type="button" class="toc-a${h.lv > top ? " sub" : ""}" data-h="${h.id}">${h.html}</button>`).join("")}</details>` : "";
  $("page-body").innerHTML = html;
}

/* 表: 絞り込みの選択肢は表の中身から作る。スマホでは1件ずつのカード、PC では表（切り替えは CSS） */
function renderTable(p) {
  $("table-filters").innerHTML = p.cols.map((c, i) => {
    if (!c.f) return "";
    const vals = [...new Set(p.rows.map(r => r[i]).filter(Boolean))];
    return `<select data-col="${i}" aria-label="${esc(c.n)}"><option value="">${esc(c.n)}: すべて</option>${vals.map(v =>
      `<option${view.filters[i] === v ? " selected" : ""}>${esc(v)}</option>`).join("")}</select>`;
  }).join("");
  const ws = words($("table-q").value);
  const rows = p.rows.map((r, i) => [r, i]).filter(([r]) =>
    Object.entries(view.filters).every(([c, v]) => !v || r[c] === v) && ws.every(w => r.join("\n").toLowerCase().includes(w)));
  $("table-count").textContent = `${rows.length}件` + (rows.length !== p.rows.length ? `（全${p.rows.length}件中）` : "") + "　行を押すと直せます";
  $("page-body").innerHTML = (p.tx ? mdHtml(p.tx).html : "") +
    `<div class="data-tbl"><table><thead><tr>${p.cols.map(c => `<th>${esc(c.n)}</th>`).join("")}</tr></thead><tbody>${rows.map(([r, i]) =>
      `<tr data-row="${i}">${p.cols.map((c, j) => `<td data-n="${esc(c.n)}" class="${r[j] ? (r[j].length > 20 ? "long" : "") : "none"}">${esc(r[j])}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function openRow(idx) {
  const p = pageById(view.pageId), r = p.rows[idx] || p.cols.map(() => "");
  view.rowIdx = idx;
  view.rowWas = JSON.stringify(p.rows[idx] || null);
  $("row-dialog").innerHTML = `<h2>${idx < p.rows.length ? "行を直す" : "行を追加"}</h2>` + p.cols.map((c, i) =>
    `<div class="field"><label for="r${i}">${esc(c.n)}</label><textarea id="r${i}" rows="${String(r[i]).length > 40 || String(r[i]).includes("\n") ? 3 : 1}">${esc(r[i])}</textarea></div>`).join("") +
    `<div class="btn-row"><button type="button" class="btn-main" data-act="save">保存</button><button type="button" class="btn-sub" data-act="close">やめる</button>
     <span class="spacer"></span>${idx < p.rows.length ? `<button type="button" class="btn-danger" data-act="del">この行を削除</button>` : ""}</div>`;
  $("row-overlay").hidden = false;
}
function onRowClick(e) {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;
  if (act === "close") { $("row-overlay").hidden = true; return; }
  const p = pageById(view.pageId);
  // 開いている間に他の端末で表が変わっていたら、行の番号がずれるので書き込まない
  if (!p || JSON.stringify(p.rows[view.rowIdx] || null) !== view.rowWas) { alert("ほかの端末で表が変わりました。もう一度開いて直してください。"); return; }
  if (act === "save") {
    const r = p.cols.map((c, i) => $("r" + i).value.trim());
    if (!r.some(Boolean)) return;
    p.rows[view.rowIdx] = r;
  } else {
    if (!confirm("この行を削除しますか？")) return;
    p.rows.splice(view.rowIdx, 1);
  }
  touch(p);
  $("row-overlay").hidden = true;
  save();
}

/* ================= 追加・修正 ================= */

const readDraft = () => { try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || "{}"); } catch (e) { return {}; } };
function writeDraft(key, val) {
  const d = readDraft();
  if (val) d[key] = val; else delete d[key];
  localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
}
const draftKey = () => view.editingId || "new";
const formVal = () => ({ t: $("f-t").value, sb: $("f-sb").value, tx: $("f-tx").value });

function startEdit(id) {
  const p = id ? pageById(id) : null;
  view.editingId = p ? p.id : null;
  view.isEditing = true;
  const base = p ? { t: p.t, sb: p.sb || "", tx: p.tx || "" } : { t: "", sb: "", tx: "" };
  view.base = JSON.stringify(base);
  const d = readDraft()[draftKey()];
  fillEdit(d || base, !!d);
  $("edit-h").textContent = p ? "ノートを直す" : "ノートを追加";
  $("f-delete").hidden = !p;
  showTab("edit");
}
function fillEdit(v, fromDraft) {
  $("f-t").value = v.t; $("f-sb").value = v.sb; $("f-tx").value = v.tx;
  $("draft-msg").hidden = !fromDraft;
  $("preview").innerHTML = mdHtml(v.tx).html;
}
let previewTimer;
function onEditInput() {
  const v = formVal();
  writeDraft(draftKey(), JSON.stringify(v) === view.base ? null : v); // 書きかけは打つたびに残す
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => { $("preview").innerHTML = mdHtml($("f-tx").value).html; }, 250);
}
function endEdit(id) {
  view.isEditing = false;
  if (!id) { goList(); return; }
  if (location.hash === "#p=" + encodeURIComponent(id)) { view.pageId = id; showTab("page"); } else openPage(id);
}
function saveEdit() {
  const v = formVal(), t = v.t.trim();
  if (!t) { alert("タイトルを入れてください"); $("f-t").focus(); return; }
  let p = view.editingId && pageById(view.editingId);
  // 直している間に、ほかの端末で同じノートが変わっていたら確かめる
  if (p && JSON.stringify({ t: p.t, sb: p.sb || "", tx: p.tx || "" }) !== view.base &&
      !confirm("このノートは、ほかの端末でも直されています。今の内容で置き換えますか？")) return;
  if (!p) {
    p = { k: "page", id: uid(), ord: Math.max(0, ...pages().map(x => x.ord || 0)) + 1 };
    RECORDS.push(p);
  }
  Object.assign(p, { t, sb: v.sb.trim(), tx: v.tx.replace(/\s+$/, "") });
  touch(p);
  writeDraft(draftKey(), null);
  save();
  endEdit(p.id);
}
function cancelEdit() {
  if (JSON.stringify(formVal()) !== view.base && !confirm("直した内容を保存せずに閉じますか？")) return;
  writeDraft(draftKey(), null);
  endEdit(view.editingId);
}
function deletePage() {
  const p = pageById(view.editingId);
  if (!p || !confirm(`「${p.t}」を削除しますか？`)) return;
  RECORDS = RECORDS.map(r => r.id === p.id ? touch({ k: "del", id: p.id, m: p.m }) : r);
  writeDraft(p.id, null);
  save();
  goList();
}

/* ================= 問題 ================= */

function quizzes() {
  const out = [];
  for (const [sb, ps] of subjects()) for (const p of ps) {
    if (p.k !== "page") continue;
    p.tx.split(/^【問題】/m).slice(1).forEach((s, i) => {
      const [q, ...a] = s.split(/^【回答】/m);
      if (a.length) out.push({ key: p.id + ":" + i, sb, p, q: q.trim(), a: a.join("").trim() });
    });
  }
  return out;
}
function renderQuiz() {
  const all = quizzes(), sbs = [...new Set(all.map(x => x.sb))];
  if (view.quizSb && !sbs.includes(view.quizSb)) view.quizSb = "";
  $("quiz-sb").innerHTML = sbs.length > 1 ? ["", ...sbs].map(s =>
    `<button type="button" class="chip${s === view.quizSb ? " active" : ""}" data-sb="${esc(s)}">${esc(s || "すべて")}</button>`).join("") : "";
  const list = all.filter(x => !view.quizSb || x.sb === view.quizSb);
  ["quiz-show", "quiz-next", "quiz-open"].forEach(id => { $(id).hidden = !list.length; });
  if (!list.length) {
    $("quiz-count").textContent = "";
    $("quiz-body").innerHTML = `<p class="note">まだ問題がありません。ノートに【問題】と【回答】の行を書くと、ここに出ます。</p>`;
    return;
  }
  let i = list.findIndex(x => x.key === view.quizKey);
  if (i < 0) { i = 0; view.quizKey = list[0].key; view.quizOpen = false; }
  const x = list[i];
  $("quiz-count").textContent = `${i + 1} / ${list.length}　${x.p.t}`;
  $("quiz-body").innerHTML = mdHtml(x.q).html + (view.quizOpen ? `<p class="qa-h">【回答】</p>` + mdHtml(x.a).html : "");
  $("quiz-show").textContent = view.quizOpen ? "答えを隠す" : "答えを見る";
  $("quiz-next").onclick = () => { view.quizKey = list[(i + 1) % list.length].key; view.quizOpen = false; renderQuiz(); window.scrollTo(0, 0); };
  $("quiz-open").onclick = () => openPage(x.p.id);
}

/* ================= データ ================= */

function renderData() {
  const bytes = new Blob([JSON.stringify({ records: RECORDS })]).size;
  $("data-count").textContent = `この端末: ノート ${pages().length}件（データ量 ${(bytes / 1024).toFixed(1)}KB。同期の上限1MBの ${(bytes / 1048576 * 100).toFixed(1)}%）`;
}
const validRec = r => r && r.id && r.t && (r.k === "page" && typeof r.tx === "string" ||
  r.k === "table" && Array.isArray(r.cols) && Array.isArray(r.rows) && r.rows.every(Array.isArray));
function importJson(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const say = t => { $("io-msg").textContent = t; $("io-msg").hidden = false; };
    try {
      let data = JSON.parse(reader.result);
      if (!Array.isArray(data)) data = data.records;
      if (!Array.isArray(data)) throw new Error("ノートの配列が見つかりません");
      const valid = data.filter(validRec);
      if (!valid.length) throw new Error("学習ノートのデータではないようです");
      const have = new Set(pages().map(r => r.id)), add = valid.filter(r => !have.has(r.id));
      if (!add.length) { say("新しく追加するものはありませんでした（すべて取り込み済み）。"); return; }
      if (!confirm(`ノート ${add.length}件を追加します。よろしいですか？`)) return;
      const ids = new Set(add.map(r => r.id)), dels = new Map(RECORDS.filter(r => r.k === "del").map(r => [r.id, r.m]));
      // 前に消したものを読み込んだときは、削除印より新しくして戻す
      add.forEach(r => { r.m = Math.max(r.m || 0, (dels.get(r.id) || 0) + 1); });
      RECORDS = RECORDS.filter(r => !ids.has(r.id)).concat(add);
      save();
      say(`ノート ${add.length}件を追加しました。` + (valid.length - add.length ? `（取り込み済みの ${valid.length - add.length}件は飛ばしました）` : ""));
    } catch (e) { say("読み込めませんでした: " + e.message); }
  };
  reader.readAsText(file);
}
function download(text, name, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
/* AI に渡す用。全ノートを1つの Markdown にする（表も Markdown の表に） */
function allMarkdown() {
  const cell = s => String(s || "").replace(/\|/g, "\\|").replace(/\n/g, " / ");
  return subjects().map(([sb, ps]) => `# ${sb}\n\n` + ps.map(p => `## ${p.t}\n\n` + (p.tx || "").replace(/^(#{1,4})(?=\s)/gm, "##$1") +
    (p.k === "table" ? `\n\n| ${p.cols.map(c => cell(c.n)).join(" | ")} |\n|${p.cols.map(() => " --- |").join("")}\n` +
      p.rows.map(r => `| ${p.cols.map((c, i) => cell(r[i])).join(" | ")} |`).join("\n") : "")).join("\n\n")).join("\n\n") + "\n";
}

/* ================= 描画・初期化 ================= */

function renderAll() {
  $("sb-list").innerHTML = subjects().map(([s]) => `<option value="${esc(s)}">`).join("");
  if (view.tab === "list") renderList();
  if (view.tab === "page") renderPage();
  if (view.tab === "quiz") renderQuiz();
  if (view.tab === "data") renderData();
}

function init() {
  RECORDS = load();
  document.querySelectorAll(".tab-btn").forEach(b => b.addEventListener("click", () => b.dataset.tab === "list" ? goList() : showTab(b.dataset.tab)));
  $("q").addEventListener("input", renderList);
  $("list").addEventListener("click", e => { const b = e.target.closest("[data-page]"); if (b) openPage(b.dataset.page); });
  $("new-page").addEventListener("click", () => startEdit(null));
  $("page-back").addEventListener("click", goList);
  $("page-edit").addEventListener("click", () => startEdit(view.pageId));
  $("page-toc").addEventListener("click", e => {
    const b = e.target.closest("[data-h]"); if (b) $(b.dataset.h).scrollIntoView();
  });
  $("table-q").addEventListener("input", () => renderTable(pageById(view.pageId)));
  $("table-filters").addEventListener("change", e => { view.filters[e.target.dataset.col] = e.target.value; renderTable(pageById(view.pageId)); });
  $("page-body").addEventListener("click", e => { const r = e.target.closest("[data-row]"); if (r) openRow(+r.dataset.row); });
  $("row-add").addEventListener("click", () => openRow(pageById(view.pageId).rows.length));
  $("row-dialog").addEventListener("click", onRowClick);

  ["f-t", "f-sb", "f-tx"].forEach(id => $(id).addEventListener("input", onEditInput));
  $("f-save").addEventListener("click", saveEdit);
  $("f-cancel").addEventListener("click", cancelEdit);
  $("f-delete").addEventListener("click", deletePage);
  $("draft-drop").addEventListener("click", () => { writeDraft(draftKey(), null); fillEdit(JSON.parse(view.base), false); });

  $("quiz-sb").addEventListener("click", e => { const c = e.target.closest("[data-sb]"); if (c) { view.quizSb = c.dataset.sb; view.quizKey = ""; renderQuiz(); } });
  $("quiz-show").addEventListener("click", () => { view.quizOpen = !view.quizOpen; renderQuiz(); });

  $("import-file").addEventListener("change", e => { const f = e.target.files[0]; if (f) importJson(f); e.target.value = ""; });
  $("export-json").addEventListener("click", () => download(JSON.stringify(RECORDS, null, 1), `note-${today().replace(/-/g, "")}.json`, "application/json"));
  $("export-md").addEventListener("click", () => download(allMarkdown(), `note-${today().replace(/-/g, "")}.md`, "text/markdown"));
  $("sync-gen").addEventListener("click", () => {
    if ($("sync-code").disabled) return;
    const chars = "abcdefghijkmnpqrstuvwxyz23456789"; // 見間違えやすい l / o / 0 / 1 を除く
    $("sync-code").value = [...crypto.getRandomValues(new Uint32Array(15))].map(v => chars[v % chars.length]).join("");
  });

  // ほかの端末からの更新。編集画面と行の入力欄は描き直さない（打ちかけが消えないように）
  window.addEventListener("note:remote", () => { RECORDS = load(); renderAll(); });
  window.addEventListener("hashchange", onHash);
  window.addEventListener("popstate", onHash);
  renderAll();
  onHash();
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
