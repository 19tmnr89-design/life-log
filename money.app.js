/* ==========================================================================
   お金ログ — マイライフログ内アプリ
   ・データの唯一の出所は localStorage["money-log-v1"]（配列）
   ・sync.js（window.SYNC_APP = "money"）が Firestore と同期する
   ・口座名・カテゴリ・定例項目はコードに持たず、取り込んだ記録から組み立てる
     （このリポジトリは公開のため、個人情報をコードに置かない）
   ========================================================================== */

const KEY = "money-log-v1", FAV = "money-fav-v1";
const $ = id => document.getElementById(id);
const yen = n => n.toLocaleString("ja-JP");
/* 「今日」は端末のローカル日付で決める。
   以前は toISOString()（UTC基準）を使っていたため、日本時間 0〜8時台に開くと
   UTCではまだ前日で、「今日」の日付なのに実際は昨日になる事故があった。 */
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
/* 8桁のランダムID。1万件規模なら衝突確率は 0.01% 未満。
   短くしているのは Firestore の 1MiB 制限に効くため（1万件で約80KB差）。 */
const uid = () => { let s = ""; for(let i = 0; i < 8; i++) s += (Math.random()*36|0).toString(36); return s; };

const recs = () => { try { return JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { return []; } };
const put = a => { localStorage.setItem(KEY, JSON.stringify(a)); _map = null;
                   window.dispatchEvent(new CustomEvent("money:changed")); };

/* sync.js の和集合マージ用。筋トレ用の指紋では潰れてしまうので差し替える。
   同額・同カテゴリの記録が同じ日に複数あり得るので、内容ではなく id で判定する。
   ただし資産の残高は「月＋口座」で1件しかあり得ないので、そちらで判定する。
   id で判定していた頃、同期が止まっている間に PC とスマホの両方で同じ月を保存すると
   別 id の2件が和集合で両方残り、推移グラフの合計がその月だけ2倍になった（2026年10月分）。
   この指紋にしておくと、次に同期でマージしたときに重複が1件にまとまる。 */
window.SYNC_FINGERPRINT = r => r.k === "a" ? `a|${r.d}|${r.a}` : (r.id || JSON.stringify(r));

/* ---- レコードの形 -------------------------------------------------------
   取引   {k:"t",  id, d:"YYYY-MM-DD", s:内容, m:円, n?:補足, t?:"i"（収入のときだけ）}
          大項目・中項目・リベ分類は内容から一意に決まるので、取引には持たせず
          分類マスタ {k:"map"} に1本だけ持つ。Firestore の 1MiB 制限対策。
   分類   {k:"map",id, v:{内容:[大項目, 中項目, リベ分類]}}
   資産   {k:"a",  id, d:"YYYY-MM-01", a:口座id, m:円}
   口座   {k:"acc",id, a:口座id, name, grp:表示区分, active:1|0, ord}
   目標   {k:"tgt",id, a:口座id, m:円}
   設定   {k:"cfg",id, key:"fixed", pin:[内容], hide:[内容], note:{内容:補足}}
   ------------------------------------------------------------------------ */

let _map = null;
/* 分類マスタ {k:"map"} は1本のつもりだが、端末ごとに作られたものが
   同期の和集合マージで複数残ることがある。1本目だけ見ると大項目が消えるので、全部重ねて読む。 */
function clsMap(){
  if(!_map){
    _map = {};
    for(const r of recs()) if(r.k === "map" && r.v) Object.assign(_map, r.v);
  }
  return _map;
}
/* 取引レコードから 種別/大項目/中項目/リベ分類 を取り出す（古い形の c,g,f も読める） */
const rType = r => r.t || "e";
function cls(r){
  if(rType(r) === "i") return ["収入", "収入", ""];
  const m = clsMap()[r.s];
  return [r.c || (m && m[0]) || "", r.g || (m && m[1]) || V, r.f || (m && m[2]) || M4];
}
const rCat = r => cls(r)[0], rKind = r => cls(r)[1], rFreq = r => cls(r)[2];
/* 新しい内容を使ったら分類マスタに覚えさせる */
function learn(a, sub, cat, kind, freq, orig){
  if(!sub || !cat) return;
  const maps = a.filter(x => x.k === "map");
  if(!maps.length){ a.push({ k:"map", id:uid(), v:{ [sub]:[cat, kind, freq] } }); return; }
  /* 一番中身の多いものを本体にして、他のマスタの中身も吸い上げておく */
  const m = maps.reduce((x, y) => Object.keys(y.v || {}).length > Object.keys(x.v || {}).length ? y : x);
  m.v ||= {};
  maps.forEach(o => { if(o !== m) Object.assign(m.v, o.v || {}); });
  const prev = m.v[sub];
  m.v[sub] = [cat, kind, freq];
  if(kind === SP) m.v[sub][3] = orig || (prev && prev[3]) || V;
}

const V = "消費（流動費）", F = "消費（固定費）", R = "浪費", T = "税金", K = "教育", I = "投資";
/* 特別費: 引越しなど一過性の支出。大項目はそのまま（例: 住居）で、中項目だけ SP にする。
   生活費・平均・見込みからは外して別に出すが、支出（全額）と収支には含める。
   修正シートの「特別費として扱う」で内容ごとに付け外しする。外したときに戻す元の中項目は
   分類マスタの4番目（[大項目, SP, リベ分類, 元の中項目]）に覚えておく。 */
const SP = "特別費";
const M2 = "2.毎月・変動", M1 = "1.毎月・固定", M4 = "4.不定・変動", MI = "投資";

/* 取り込み前に使う汎用の初期セット（一般的な費目のみ） */
const SEED = {
  "食料":         [["食料品",V,M1],["外食",V,M2]],
  "雑貨・日用品":  [["日用品",V,M2]],
  "娯楽":         [["その他遊び",R,M2],["旅行",R,M4]],
  "交際費":       [["飲み会",R,M2],["プレゼント",R,M4]],
  "保健医療":     [["病院",V,M4],["薬",V,M4]],
  "交通":         [["電車代",V,M2],["ガソリン",V,M2]],
  "被服履物":     [["服",V,M2],["美容院",V,M2]],
  "教育":         [["本",K,M4]],
  "光熱水道通信":  [["電気代",F,M1],["ガス代",F,M1],["水道代",F,M1],["携帯",F,M1],["インターネット",F,M1]],
  "住居":         [["家賃",F,M1]],
  "個人保険":     [["生命保険",F,M1]],
  "税金社会保険料": [["社会保険料",T,M1],["所得税",T,M1],["住民税",T,M1]],
  "投資貯金":     [["積立投資",I,MI]]
};
const INCOME_SEED = ["給与", "賞与", "その他収入"];
const GRP_ORDER = ["現金","現金（固定）","自社株","国内株","米国株","全世界株","新興国株","その他"];
const HEX = ["#3987e5","#d95926","#199e70","#c98500","#d55181","#008300","#9085e9","#e66767"];
const SURFACE = "#1c1f2b";

/* ---- 状態 ---- */
let type = "e", digits = "", date = today(), lastIds = [], level1 = null;
let fMonth = today().slice(0, 7), chartMonths = 0, assetMode = "chart";
let aMonth = today().slice(0, 7);
let searchQ = "";
let logMode = "list", expMonths = 12, expFilter = "all";
/* マウスとキーボードのある端末か（PCなら数字キーで金額を打てるようにする） */
const FINE = window.matchMedia("(pointer:fine)").matches || !("ontouchstart" in window);

const favs = () => { try { return JSON.parse(localStorage.getItem(FAV) || "{}"); } catch { return {}; } };
const bumpFav = n => { const f = favs(); f[n] = (f[n] || 0) + 1; localStorage.setItem(FAV, JSON.stringify(f)); };
const shiftMonth = (ym, n) => { const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); };
const wd = d => "日月火水木金土"[new Date(d + "T00:00").getDay()];

/* =========================================================================
   マスタ（記録から組み立てる）
   ========================================================================= */
function catTree(){
  const t = {}, f = favs();
  for(const [g, list] of Object.entries(SEED))
    t[g] = list.map(x => ({ s:x[0], g:x[1], f:x[2], n:(f[x[0]] || 0) }));
  for(const r of recs()){
    if(r.k !== "t" || rType(r) !== "e") continue;
    const [c, g, fr] = cls(r); if(!c) continue;
    (t[c] ||= []);
    let e = t[c].find(x => x.s === r.s);
    if(!e){ e = { s:r.s, g, f:fr, n:(f[r.s] || 0) }; t[c].push(e); }
    e.g = g; e.n++;
  }
  for(const k in t) t[k].sort((a, b) => b.n - a.n);
  return t;
}
/* 大項目をまたいで、内容を使用頻度順に平らに並べる（1段目の「よく使う」と検索用） */
function allItems(){
  const t = catTree(), out = [];
  for(const [c, list] of Object.entries(t)) list.forEach(x => out.push({ ...x, c }));
  return out.sort((a, b) => b.n - a.n);
}
function incomeItems(){
  const f = favs(), seen = new Map();
  INCOME_SEED.forEach(s => seen.set(s, { s, n:(f[s] || 0) }));
  for(const r of recs()){
    if(r.k !== "t" || rType(r) !== "i") continue;
    const e = seen.get(r.s) || { s:r.s, n:(f[r.s] || 0) };
    e.n++; seen.set(r.s, e);
  }
  return [...seen.values()].sort((a, b) => b.n - a.n);
}
function accounts(){
  return recs().filter(r => r.k === "acc").sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
}
function cfgFixed(){
  return recs().find(r => r.k === "cfg" && r.key === "fixed") || { pin:[], hide:[], note:{} };
}
/* 「定例」の判定
   直近13ヶ月を見て、毎月20日前後(16-25日)に繰り返し出ていて、かつ月1回程度しか出ない項目。
   外食や食料品のように月に何度も記録する費目は、20日に出ていても定例には入れない。

   以前は「12ヶ月中10ヶ月以上」という厳しい条件だったため、記録を1〜2ヶ月飛ばしたり
   取り込んだ過去データが古くなるだけで一覧がまるごと空になり、毎回1から設定し直す
   はめになっていた。5ヶ月以上に緩め、さらに下の2段構えで空にならないようにしている。 */
const monthDiff = (a, b) => { const [ya, ma] = a.split("-").map(Number), [yb, mb] = b.split("-").map(Number);
  return (yb - ya) * 12 + (mb - ma); };
function fixedItems(){
  const rs = recs().filter(r => r.k === "t").sort((a, b) => a.d.localeCompare(b.d));
  const cfg = cfgFixed();
  const last = rs.length ? rs[rs.length - 1].d.slice(0, 7) : today().slice(0, 7);
  const from = shiftMonth(last, -12) + "-01";
  const near = d => { const day = +d.slice(8, 10); return day >= 16 && day <= 25; };
  const acc = new Map();
  for(const r of rs){
    const e = acc.get(r.s) || { months:new Set(), all:0, lastNear:"", rec:r };
    if(r.d >= from){
      if(near(r.d)){ e.months.add(r.d.slice(0, 7)); e.lastNear = r.d.slice(0, 7); }
      e.all++;
    }
    e.rec = r; acc.set(r.s, e);
  }
  /* 20日前後に5ヶ月以上出ていて、月1回程度で、いまも続いているもの */
  const auto = e => e.months.size >= 5 && e.all <= e.months.size * 1.8
                 && e.lastNear && monthDiff(e.lastNear, last) <= 3;
  let list = [...acc.entries()].filter(([s, e]) => {
    if(cfg.hide.includes(s)) return false;
    if(cfg.pin.includes(s)) return true;
    return auto(e);
  });
  /* それでも空なら、20日前後の記録がある直近の月をそのまま雛形にする。
     しばらく間が空いても、前回まとめて入れた顔ぶれがそのまま出てくるようにするため。 */
  if(!list.length){
    const block = rs.filter(r => near(r.d));
    if(block.length){
      const ym = block[block.length - 1].d.slice(0, 7), seen = new Set();
      list = block.filter(r => r.d.slice(0, 7) === ym && !cfg.hide.includes(r.s)
                            && !seen.has(r.s) && seen.add(r.s))
                  .map(r => [r.s, acc.get(r.s)]);
    }
  }
  return list.map(([s, e]) => e.rec);
}
const bucketOf = r => rType(r) === "i" ? "収入" : rKind(r) === T ? "税金・社会保険"
                    : rKind(r) === I ? "投資・貯蓄" : "固定費";
const BUCKETS = ["収入", "税金・社会保険", "固定費", "投資・貯蓄"];

/* =========================================================================
   入力画面
   ========================================================================= */
function renderAmt(){
  const v = +digits || 0;
  $("amt").textContent = yen(v);
  $("amt").classList.toggle("zero", v === 0);
  $("padAmt").textContent = yen(v) + " 円";
  document.querySelectorAll("#cats .tile").forEach(t => t.disabled = v === 0);
  const n = $("needAmt"); if(n) n.hidden = v > 0;
}
/* テンキーは金額を打つときだけ出す。出しっぱなしだとカテゴリが選べないため。 */
function padOpen(on){
  $("pad").classList.toggle("on", on);
  $("amtBtn").setAttribute("aria-expanded", on ? "true" : "false");
  $("amtHint").textContent = on ? "完了で閉じる" : (FINE ? "数字キーで入力できます" : "タップして入力");
}
$("amtBtn").addEventListener("click", () => padOpen(!$("pad").classList.contains("on")));
$("padDone").addEventListener("click", () => padOpen(false));
/* PCの数字キーで金額を打てるようにする。文字入力中やシートを開いている間は邪魔しない。 */
document.addEventListener("keydown", e => {
  if(!$("s-entry").classList.contains("on")) return;
  if(!$("editSheet").hidden) return;
  if(e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if(t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
  if(/^[0-9]$/.test(e.key)){
    if(digits.length < 8) digits = (digits + e.key).replace(/^0+(?=\d)/, "");
    renderAmt(); e.preventDefault();
  } else if(e.key === "Backspace"){
    digits = digits.slice(0, -1); renderAmt(); e.preventDefault();
  } else if(e.key === "Escape"){
    digits = ""; renderAmt(); padOpen(false); e.preventDefault();
  }
});
$("pad").addEventListener("click", e => {
  const b = e.target.closest("button"); if(!b) return;
  const k = b.dataset.k; if(!k) return;      // 「完了」ボタンは数字ではない
  if(k === "del") digits = digits.slice(0, -1);
  else if(digits.length < 8) digits = (digits + k).replace(/^0+(?=\d)/, "");
  renderAmt();
});
/* 日付は「‹ ›」で前後日、チップのタップで端末のカレンダーを開く。
   以前は非表示の input を作って showPicker() を呼んでいたが、iOS で開かなかった。 */
const shiftDay = (d, n) => {
  const t = new Date(d + "T00:00");
  t.setDate(t.getDate() + n);
  return t.getFullYear() + "-" + String(t.getMonth()+1).padStart(2,"0") + "-" + String(t.getDate()).padStart(2,"0");
};
function renderDate(){
  const [, m, d] = date.split("-");
  const isToday = date === today();
  $("dateLbl").textContent = isToday ? "今日" : `${+m}/${+d}（${wd(date)}）`;
  $("dateChip").classList.toggle("off", !isToday);
  $("dayToday").hidden = isToday;
  $("dateInput").value = date;
}
$("dateInput").addEventListener("change", e => { if(e.target.value){ date = e.target.value; renderDate(); } });
$("dayPrev").addEventListener("click", () => { date = shiftDay(date, -1); renderDate(); });
$("dayNext").addEventListener("click", () => { date = shiftDay(date, +1); renderDate(); });
$("dayToday").addEventListener("click", () => { date = today(); renderDate(); });
$("type").addEventListener("click", e => {
  const b = e.target.closest("button"); if(!b) return;
  type = b.dataset.t; level1 = null; searchQ = "";
  [...e.currentTarget.children].forEach(x => x.setAttribute("aria-pressed", x === b));
  renderCats();
});

const tilesHTML = (names, cls, lv1) => `<div class="tiles">` + names.map(n =>
  `<button class="tile ${cls}" data-n="${esc(n)}" data-lv1="${lv1 ? 1 : 0}">${esc(n)}</button>`).join("") + `</div>`;
const freeHTML = () => `<div class="freeform">
  <input id="freeName" placeholder="一覧にない内容を入力" autocomplete="off">
  <button id="freeSave">記録</button></div>`;
const needHTML = () => `<p class="needamt" id="needAmt">先に金額を入力してください</p>`;
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));

/* 内容のタイル。大項目を data-c に持たせるので、押した時点で大項目も決まる。 */
const itemTilesHTML = (items, showCat) => `<div class="tiles">` + items.map(x =>
  `<button class="tile${x.g === I ? " inv" : ""}" data-n="${esc(x.s)}" data-c="${esc(x.c)}" data-lv1="0">${esc(x.s)}`
  + (showCat ? `<small>${esc(x.c)}</small>` : "") + `</button>`).join("") + `</div>`;
const searchHTML = () => `<div class="searchbox"><span class="ic">🔍</span>
  <input id="catSearch" placeholder="内容で探す（例: ケーキ）" autocomplete="off" value="${esc(searchQ)}">
  <button class="clr" id="catClear" aria-label="消す"${searchQ ? "" : " hidden"}>✕</button></div>`;

function renderCats(){
  const box = $("cats"), tree = catTree();
  if(type === "i"){
    box.innerHTML = tilesHTML(incomeItems().map(x => x.s), "inc") + freeHTML() + needHTML();
  } else if(!level1){
    box.innerHTML = searchHTML() + `<div id="catBody"></div>`;
    renderCatBody();
  } else {
    box.innerHTML = `<div class="crumb"><button id="back">‹ 大項目</button>
      <span class="now">${esc(level1)}</span><span class="step">2 / 2</span></div>`
      + itemTilesHTML((tree[level1] || []).map(x => ({ ...x, c:level1 })), false)
      + freeHTML() + needHTML();
    $("back").addEventListener("click", () => { level1 = null; renderCats(); });
  }
  renderAmt();
}
/* 検索欄の下（候補・大項目・自由入力）だけを描く。
   検索欄そのものは作り直さない。打つたびに input 要素を差し替えると、日本語入力の
   変換中の文字（「け」→「けー」→「けーき」）がその都度確定してしまい、
   「けけーけーき」のように入力できなくなっていた（2026年10月に修正）。 */
function renderCatBody(){
  const tree = catTree(), all = allItems(), q = searchQ.trim();
  if(q){
    const hits = all.filter(x => x.s.includes(q) || x.c.includes(q)).slice(0, 30);
    $("catBody").innerHTML = (hits.length ? itemTilesHTML(hits, true)
                     : `<p class="needamt">「${esc(q)}」は見つかりませんでした。下の欄に入れると新しい内容として記録できます。</p>`)
      + `<h2 class="sec">大項目から選ぶ</h2>` + tilesHTML(Object.keys(tree), "lv1", true)
      + freeHTML() + needHTML();
  } else {
    /* 定例タブでまとめて入れる項目は、日々の入力では邪魔なので除く */
    const fixed = new Set(fixedItems().map(r => r.s));
    $("catBody").innerHTML = `<h2 class="sec">よく使う</h2>` + itemTilesHTML(all.filter(x => !fixed.has(x.s)).slice(0, 12), true)
      + `<h2 class="sec">大項目から選ぶ</h2>` + tilesHTML(Object.keys(tree), "lv1", true)
      + needHTML();
  }
  $("catClear").hidden = !searchQ;
  renderAmt();
}
$("cats").addEventListener("click", e => {
  if(e.target.id === "catClear"){
    searchQ = ""; $("catSearch").value = ""; renderCatBody(); $("catSearch").focus(); return;
  }
  const b = e.target.closest(".tile");
  if(b && !b.disabled){
    if(b.dataset.lv1 === "1"){ level1 = b.dataset.n; renderCats(); return; }
    const name = b.dataset.n;
    if(type === "i") return commit(name, "収入", "収入", "");
    const cat = b.dataset.c || level1;
    const hit = (catTree()[cat] || []).find(x => x.s === name);
    return commit(name, cat, hit ? hit.g : V, hit ? hit.f : M4);
  }
  if(e.target.id === "freeSave") saveFree();
});
/* 検索欄。打つたびに下の候補だけを絞り込む（検索欄は差し替えない） */
$("cats").addEventListener("input", e => {
  if(e.target.id !== "catSearch") return;
  searchQ = e.target.value;
  renderCatBody();
});
$("cats").addEventListener("keydown", e => { if(e.key === "Enter" && e.target.id === "freeName") saveFree(); });

function saveFree(){
  const name = ($("freeName").value || "").trim();
  if(!name) return;
  if(!+digits) return toast("先に金額を入力してください", false);
  if(type === "i") return commit(name, "収入", "収入", "");
  const known = allItems().find(x => x.s === name);     // 既にある内容なら大項目を引き継ぐ
  if(known) return commit(known.s, known.c, known.g, known.f);
  if(!level1) return toast("先に大項目を選んでください", false);
  commit(name, level1, level1 === "投資貯金" ? I : V, M4);
}
function commit(sub, cat, kind, freq){
  const rec = { k:"t", id:uid(), d:date, s:sub, m:+digits };
  if(type === "i") rec.t = "i";
  const memo = ($("memo").value || "").trim();
  if(memo) rec.n = memo;
  const a = recs(); a.push(rec);
  if(type === "e") learn(a, sub, cat, kind, freq);
  put(a);
  bumpFav(sub); lastIds = [rec.id];
  toast(`${sub} ${yen(rec.m)}円 を記録`, true);
  digits = ""; level1 = null; searchQ = ""; $("memo").value = "";
  date = today();          // 次の入力は必ず今日から始める
  padOpen(false);
  renderDate(); renderCats(); renderMonth();
}

/* =========================================================================
   定例
   ========================================================================= */
const numOf = el => +String(el.value).replace(/[^0-9]/g, "") || 0;
/* 定例の初期値。その月より前の最新の金額を使う。
   （新しく足した項目など）前の記録が無ければ、期間を問わず最新の記録から持ってくる。 */
function lastAmount(sub, beforeYm){
  const rows = recs().filter(r => r.k === "t" && r.s === sub)
                     .sort((a, b) => a.d.localeCompare(b.d));
  if(!rows.length) return null;
  const before = rows.filter(r => r.d.slice(0, 7) < beforeYm);
  const src = (before.length ? before : rows).slice(-1)[0];
  return { m:src.m, d:src.d };
}
function renderFixed(){
  const d = `${fMonth}-20`, [y, m] = fMonth.split("-");
  const done = recs().some(r => r.k === "t" && r.d === d);
  $("fMonth").innerHTML = `${y}/${m}<small>記録日 ${+m}/20</small>`;
  $("fixState").textContent = done ? "記録済み" : "未記録";
  const items = fixedItems();
  $("fHint").textContent = !items.length
    ? "まだ定例の項目がありません。毎月20日ごろに繰り返し記録している項目が自動でここに並びます。「定例に項目を追加」からも足せます。"
    : done ? "この月はすでに記録済みです。金額を直して押し直すと、この日付の記録を入れ替えます。"
    : "前回の金額が初期値として入っています。変わったところだけ直して、下のボタンでまとめて記録します。0 のままの項目は記録しません。項目名を押すと補足を書けます。";

  const note = cfgFixed().note || {};
  const cur = {};
  if(done) recs().filter(r => r.k === "t" && r.d === d).forEach(r => cur[r.s] = r.m);
  const byBucket = {};
  items.forEach(r => (byBucket[bucketOf(r)] ||= []).push(r));

  $("fixList").innerHTML = BUCKETS.filter(b => byBucket[b]).map(b => `
    <div class="grp2"><h3>${b}<em data-fsub="${esc(b)}">0 円</em></h3>` +
    byBucket[b].map(r => {
      const prev = lastAmount(r.s, fMonth);
      const v = cur[r.s] != null ? cur[r.s] : (prev ? prev.m : "");
      /* 初期値は前月の金額なので普段は何も出さない。
         前月より古い金額を持ってきたときだけ、いつのものか添えて注意を促す。 */
      const stale = cur[r.s] == null && prev && monthDiff(prev.d.slice(0, 7), fMonth) > 1;
      const src = stale ? `<small>${prev.d.slice(0, 4)}/${+prev.d.slice(5, 7)}月の金額</small>` : "";
      /* 補足があるときだけ名前の下に小さく添える。無い項目はこれまでと同じ見た目。 */
      const memo = note[r.s] ? `<small class="note">${esc(note[r.s])}</small>` : "";
      return `<div class="row">
        <button class="nm" data-note="${esc(r.s)}"
                title="補足を書く">${esc(r.s)}${memo}${src}</button>
        <input type="text" inputmode="numeric" data-f="${esc(r.s)}" data-g="${esc(b)}" data-t="${rType(r)}"
               value="${v === "" ? "" : yen(v)}" placeholder="0">
        <span class="u">円</span>
        <button class="pin" data-zero="${esc(r.s)}" title="金額を0にする"
                aria-label="${esc(r.s)}の金額を0にする">✕</button></div>`;
    }).join("") + `</div>`).join("");
  recalcFixed();
}
/* 金額欄は data-f 付きだけ。補足の入力欄を数字として拾わないよう、選択は必ず絞る。 */
function recalcFixed(){
  const subs = {}; let inc = 0, exp = 0;
  document.querySelectorAll("#fixList input[data-f]").forEach(i => {
    const v = numOf(i);
    subs[i.dataset.g] = (subs[i.dataset.g] || 0) + v;
    if(i.dataset.t === "i") inc += v; else exp += v;
  });
  document.querySelectorAll("[data-fsub]").forEach(el =>
    el.textContent = yen(subs[el.dataset.fsub] || 0) + " 円");
  const net = inc - exp;
  $("fNet").innerHTML = (net >= 0 ? "+" : "−") + yen(Math.abs(net)) + "<small>円</small>";
  $("fNet").className = "v " + (net >= 0 ? "up" : "down");
}
$("fixList").addEventListener("input", e => {
  if(!e.target.matches("input[data-f]")) return;
  const n = numOf(e.target); e.target.value = n ? yen(n) : "";
  recalcFixed();
});
/* 各行の ✕ は金額を0に戻すだけ。0のままの項目は記録されないので、
   その月だけ見送りたいときに使う。項目そのものの出し入れは「定例項目の変更」から。 */
$("fixList").addEventListener("click", e => {
  const z = e.target.closest("[data-zero]");
  if(z){ const i = z.closest(".row").querySelector("input[data-f]");
         if(i){ i.value = ""; recalcFixed(); } return; }
  const nb = e.target.closest("[data-note]");
  if(nb) openNote(nb);
});
/* 項目名を押すと、その行に補足の入力欄を出す。
   補足は月ごとではなく項目そのものに付くので {k:"cfg"} の note に持つ
   （取引1件ずつに持たせると Firestore の1MiB制限に効いてくるため）。
   保存しても一覧全体は描き直さない。他の行に打ちかけの金額があると消えてしまうので。 */
function openNote(btn){
  const row = btn.closest(".row"), s = btn.dataset.note;
  if(row.querySelector(".noteedit")) return;
  const cur = (cfgFixed().note || {})[s] || "";
  const box = document.createElement("div");
  box.className = "noteedit";
  box.innerHTML = `<input type="text" value="${esc(cur)}" autocomplete="off"
                     placeholder="補足（例：サブスクの中身）">
                   <button class="ok">OK</button>`;
  row.appendChild(box);
  const inp = box.querySelector("input");
  inp.focus(); inp.setSelectionRange(cur.length, cur.length);
  const save = () => {
    if(!box.isConnected) return;
    const v = inp.value.trim();
    updateCfg(c => { c.note ||= {}; if(v) c.note[s] = v; else delete c.note[s]; });
    const keep = btn.querySelector("small:not(.note)");
    btn.innerHTML = esc(s) + (v ? `<small class="note">${esc(v)}</small>` : "")
                  + (keep ? keep.outerHTML : "");
    box.remove();
  };
  box.querySelector(".ok").addEventListener("click", save);
  inp.addEventListener("keydown", ev => {
    if(ev.key === "Enter"){ ev.preventDefault(); save(); }
    if(ev.key === "Escape") box.remove();
  });
  inp.addEventListener("blur", () => setTimeout(save, 150));
}
function updateCfg(fn){
  const a = recs();
  let c = a.find(r => r.k === "cfg" && r.key === "fixed");
  if(!c){ c = { k:"cfg", id:uid(), key:"fixed", pin:[], hide:[], note:{} }; a.push(c); }
  c.pin ||= []; c.hide ||= []; c.note ||= {}; fn(c); put(a);
}
$("fPrev").addEventListener("click", () => { fMonth = shiftMonth(fMonth, -1); renderFixed(); });
$("fNext").addEventListener("click", () => { fMonth = shiftMonth(fMonth, +1); renderFixed(); });

/* 定例に並べる項目そのものを出し入れする画面。
   押すたびに一覧に反映して開いたままにしておく（まとめて直せるように）。 */
function renderFixEdit(){
  const inList = fixedItems().map(r => r.s);
  const has = new Set(inList);
  const rest = new Set();
  recs().forEach(r => { if(r.k === "t" && !has.has(r.s)) rest.add(r.s); });
  Object.values(catTree()).flat().forEach(x => { if(!has.has(x.s)) rest.add(x.s); });
  incomeItems().forEach(x => { if(!has.has(x.s)) rest.add(x.s); });
  $("addPanel").innerHTML =
    `<p class="hint">定例に並べる項目を決めます。その月だけ記録しないなら、
       ここではなく一覧の ✕ で金額を0にしてください。</p>
     <div class="sec">いまの定例（${inList.length}件）</div>
     <div class="chips">${inList.map(s =>
        `<button class="chip on" data-out="${esc(s)}">${esc(s)}<b>✕</b></button>`).join("")
        || `<span class="hint">まだありません</span>`}</div>
     <div class="sec">追加できる項目（${rest.size}件）</div>
     <div class="chips">${[...rest].map(s =>
        `<button class="chip" data-in="${esc(s)}"><b>＋</b>${esc(s)}</button>`).join("")}</div>`;
}
$("addFixed").addEventListener("click", () => {
  const panel = $("addPanel"), open = panel.hidden;
  panel.hidden = !open;
  $("addFixed").textContent = open ? "変更を終える" : "定例項目の変更";
  if(open){ renderFixEdit(); panel.scrollIntoView({ behavior:"smooth", block:"nearest" }); }
});
$("addPanel").addEventListener("click", e => {
  const out = e.target.closest("[data-out]"), add = e.target.closest("[data-in]");
  if(out) updateCfg(c => { c.hide = [...new Set([...c.hide, out.dataset.out])];
                           c.pin = c.pin.filter(x => x !== out.dataset.out); });
  else if(add) updateCfg(c => { c.pin = [...new Set([...c.pin, add.dataset.in])];
                                c.hide = c.hide.filter(x => x !== add.dataset.in); });
  else return;
  renderFixed(); renderFixEdit();
});

$("saveFixed").addEventListener("click", () => {
  const d = `${fMonth}-20`;
  const meta = {};
  fixedItems().forEach(r => meta[r.s] = r);
  const a = recs().filter(r => !(r.k === "t" && r.d === d));
  let n = 0;
  document.querySelectorAll("#fixList input[data-f]").forEach(i => {
    const v = numOf(i); if(!v) return;
    const src = meta[i.dataset.f]; if(!src) return;
    const rec = { k:"t", id:uid(), d, s:src.s, m:v };
    if(rType(src) === "i") rec.t = "i";
    a.push(rec); n++;
  });
  put(a); lastIds = [];
  /* 記録した顔ぶれを設定として覚えておく。自動判定の条件から外れても
     一覧が勝手に空にならず、毎回1から設定し直さずに済む。 */
  const saved = Object.keys(meta);
  updateCfg(c => { c.pin = [...new Set([...c.pin, ...saved])];
                   c.hide = c.hide.filter(x => !saved.includes(x)); });
  toast(`${fMonth.replace("-","/")} の定例 ${n}件を記録しました`, false);
  renderFixed(); renderMonth();
});

/* =========================================================================
   資産
   ========================================================================= */
$("assetMode").addEventListener("click", e => {
  const b = e.target.closest("button"); if(!b) return;
  assetMode = b.dataset.m;
  [...e.currentTarget.children].forEach(x => x.setAttribute("aria-pressed", x === b));
  $("assetChart").hidden = assetMode !== "chart";
  $("assetEdit").hidden = assetMode !== "edit";
  assetMode === "chart" ? renderChart() : renderAssetEdit();
});
function assetSeries(){
  const accs = accounts(), byId = {};
  accs.forEach(a => byId[a.a] = a);
  /* 同じ月・同じ口座の記録が重複していても1件として数える（後のものを採用。
     残高入力画面の lastAssetSnapshot と同じ扱い）。同期でまとまる前でもグラフが2倍にならないように。 */
  const one = {};
  for(const r of recs()) if(r.k === "a") one[r.d + "|" + r.a] = r;
  const byDate = {};
  for(const r of Object.values(one)){
    const g = byId[r.a] ? byId[r.a].grp : "その他";
    (byDate[r.d] ||= {});
    byDate[r.d][g] = (byDate[r.d][g] || 0) + r.m;
  }
  const dates = Object.keys(byDate).sort();
  const order = GRP_ORDER.filter(g => dates.some(d => byDate[d][g]));
  return { dates, order, byDate,
           total: dates.map(d => Object.values(byDate[d]).reduce((s, v) => s + v, 0)) };
}
/* 資産は月1回の入力なので、今月ぶんを入れたかどうかが一目で分かるようにする */
function assetMonthState(){
  const cur = today().slice(0, 7);
  const rows = recs().filter(r => r.k === "a");
  const months = [...new Set(rows.map(r => r.d.slice(0, 7)))].sort();
  return {
    cur,
    done: rows.some(r => r.d === cur + "-01"),
    prev: months.filter(m => m < cur).pop() || null
  };
}
const jpMonth = ym => { const [y, m] = ym.split("-"); return `${y}年${+m}月`; };
function renderAssetHeader(){
  const { cur, done } = assetMonthState();
  $("asOf").innerHTML = `${+cur.slice(5)}月<span class="badge ${done ? "done" : "todo"}">`
    + (done ? "入力済み" : "未入力") + `</span>`;
}
function renderChart(){
  renderAssetHeader();
  const S = assetSeries();
  if(!S.dates.length){
    $("stats").innerHTML = "";
    $("chart").innerHTML = "";
    $("breakdown").innerHTML = `<p class="empty">資産の記録がまだありません。<br>「残高を入力」から入れるか、データタブでCSVを取り込んでください。</p>`;
    $("legend").innerHTML = ""; $("breakCap").textContent = "";
    return;
  }
  const n = S.total.length, cur = S.total[n - 1];
  const prev = S.total[n - 2] ?? cur, yoyI = Math.max(0, n - 13), yoy = S.total[yoyI];
  const man = v => yen(Math.round(v / 10000));
  const sign = v => (v >= 0 ? "+" : "−") + man(Math.abs(v));
  const tgt = recs().filter(r => r.k === "tgt").reduce((s, r) => s + r.m, 0);
  $("stats").innerHTML = `
    <div class="stat"><div class="lab">総資産</div><div class="val">${man(cur)}<span class="u">万円</span></div>
      <div class="note">${S.dates[n-1].slice(0,7).replace("-","/")} 時点</div></div>
    <div class="stat"><div class="lab">前月差</div>
      <div class="val ${cur-prev>=0?"up":"down"}">${sign(cur-prev)}<span class="u">万円</span></div>
      <div class="note">${S.dates[n-2] ? S.dates[n-2].slice(0,7).replace("-","/") + " 比" : "—"}</div></div>
    <div class="stat"><div class="lab">前年同月差</div>
      <div class="val ${cur-yoy>=0?"up":"down"}">${sign(cur-yoy)}<span class="u">万円</span></div>
      <div class="note">${S.dates[yoyI].slice(0,7).replace("-","/")} 比</div></div>` +
    (tgt ? `<div class="stat"><div class="lab">2027年 目標</div>
      <div class="val">${Math.round(cur/tgt*100)}<span class="u">%</span></div>
      <div class="note">目標 ${man(tgt)} 万円</div></div>` : "");

  $("legend").innerHTML = S.order.map((g, i) =>
    `<span><i style="background:${HEX[i % 8]}"></i>${esc(g)}</span>`).join("");
  $("breakCap").textContent = S.dates[n - 1].slice(0, 7).replace("-", "/") + " 時点";
  const tgtBy = {}; const accById = {};
  accounts().forEach(a => accById[a.a] = a);
  recs().filter(r => r.k === "tgt").forEach(r => {
    const g = accById[r.a] ? accById[r.a].grp : "その他";
    tgtBy[g] = (tgtBy[g] || 0) + r.m;
  });
  $("breakdown").innerHTML = S.order.map((g, i) => {
    const v = S.byDate[S.dates[n - 1]][g] || 0; if(!v) return "";
    return `<div class="row"><span class="nm"><i class="dot" style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${HEX[i%8]};margin-right:8px"></i>${esc(g)}</span>
      <span class="dlt" style="width:auto;font-size:12px;color:var(--sub)">${(v/cur*100).toFixed(1)}%</span>
      <span style="font-weight:700;font-variant-numeric:tabular-nums;min-width:64px;text-align:right">${man(v)}</span>
      <span class="u">万円</span></div>`;
  }).join("");
  drawChart(S);
}

let hot = null;
function chartBox(){
  const narrow = window.innerWidth < 480;
  return narrow ? { W:520, H:390, P:{ t:12, r:48, b:26, l:46 } }
                : { W:860, H:400, P:{ t:14, r:62, b:28, l:54 } };
}
function drawChart(S){
  const svg = $("chart"); $("tip").style.opacity = 0;
  const { W, H, P } = chartBox();
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const from = chartMonths ? Math.max(0, S.dates.length - chartMonths) : 0;
  const dates = S.dates.slice(from), total = S.total.slice(from);
  const series = S.order.map(g => dates.map(d => S.byDate[d][g] || 0));
  const n = dates.length;
  if(n < 2){ svg.innerHTML = ""; return; }
  const t = dates.map(d => Date.parse(d)), x0 = t[0], x1 = t[n - 1];
  const yMax = Math.max(...total) * 1.06 || 1;
  const X = v => P.l + (v - x0) / (x1 - x0) * (W - P.l - P.r);
  const Y = v => H - P.b - v / yMax * (H - P.t - P.b);
  const cum = [];
  for(let i = 0; i < n; i++){ let a = 0; cum.push(S.order.map((_, s) => a += series[s][i])); }

  let g = "";
  const step = Math.pow(10, Math.floor(Math.log10(yMax / 4)));
  const tick = [1,2,2.5,5,10].map(s => s * step).find(s => s >= yMax / 4) || 10 * step;
  for(let v = 0; v <= yMax; v += tick){
    g += `<line x1="${P.l}" y1="${Y(v).toFixed(1)}" x2="${W-P.r}" y2="${Y(v).toFixed(1)}" stroke="var(--grid)" stroke-width="1"/>`
      +  `<text x="${P.l-9}" y="${(Y(v)+4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="var(--dim)" style="font-variant-numeric:tabular-nums">${yen(Math.round(v/10000))}</text>`;
  }
  g += `<text x="${P.l-9}" y="${P.t-2}" text-anchor="end" font-size="10" fill="var(--dim)">万円</text>`;
  for(let s = S.order.length - 1; s >= 0; s--){
    let d = `M ${X(t[0]).toFixed(1)} ${Y(cum[0][s]).toFixed(1)}`;
    for(let i = 1; i < n; i++) d += ` L ${X(t[i]).toFixed(1)} ${Y(cum[i][s]).toFixed(1)}`;
    d += ` L ${X(t[n-1]).toFixed(1)} ${Y(0).toFixed(1)} L ${X(t[0]).toFixed(1)} ${Y(0).toFixed(1)} Z`;
    g += `<path d="${d}" fill="${HEX[s % 8]}"/>`;
  }
  for(let s = 0; s < S.order.length - 1; s++){
    let d = `M ${X(t[0]).toFixed(1)} ${Y(cum[0][s]).toFixed(1)}`;
    for(let i = 1; i < n; i++) d += ` L ${X(t[i]).toFixed(1)} ${Y(cum[i][s]).toFixed(1)}`;
    g += `<path d="${d}" fill="none" stroke="${SURFACE}" stroke-width="2" stroke-linejoin="round"/>`;
  }
  let dT = `M ${X(t[0]).toFixed(1)} ${Y(total[0]).toFixed(1)}`;
  for(let i = 1; i < n; i++) dT += ` L ${X(t[i]).toFixed(1)} ${Y(total[i]).toFixed(1)}`;
  g += `<path d="${dT}" fill="none" stroke="var(--text)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  g += `<line x1="${P.l}" y1="${Y(0)}" x2="${W-P.r}" y2="${Y(0)}" stroke="var(--baseline)" stroke-width="1"/>`;
  const xs = Math.max(1, Math.round(n / 6));
  for(let i = 0; i < n; i += xs)
    g += `<text x="${X(t[i]).toFixed(1)}" y="${H-P.b+16}" text-anchor="middle" font-size="10.5" fill="var(--dim)">${dates[i].slice(0,7).replace("-","/")}</text>`;
  const last = cum[n - 1];
  for(let s = 0; s < S.order.length; s++){
    const v = series[s][n - 1]; if(v / total[n - 1] < 0.05) continue;
    const mid = (last[s] + (s ? last[s-1] : 0)) / 2;
    g += `<text x="${W-P.r+7}" y="${(Y(mid)+3.5).toFixed(1)}" font-size="10" fill="var(--sub)">${esc(S.order[s])}</text>`;
  }
  g += `<g id="hov"></g><rect x="${P.l}" y="${P.t}" width="${W-P.l-P.r}" height="${H-P.t-P.b}" fill="transparent" id="hit"/>`;
  svg.innerHTML = g;
  hot = { dates, total, series, order:S.order, t, X, Y, n, W, H, P };
  bindTip(svg.querySelector("#hit"), onHover, hideTip);
}
/* グラフのツールチップ。マウスはグラフから離れたら消す。
   タッチは指を離しても残し、グラフの外を触ったときに消す。以前は pointerleave で消していたため、
   スマホでは長押しして指を離した瞬間（またはスクロール判定で pointercancel になった瞬間）に消えて読めなかった。 */
function bindTip(hit, onMove, hide){
  hit.addEventListener("pointerdown", onMove);
  hit.addEventListener("pointermove", onMove);
  hit.addEventListener("pointerleave", e => { if(e.pointerType === "mouse") hide(); });
}
const hideTip = () => { $("tip").style.opacity = 0; const h = $("chart").querySelector("#hov"); if(h) h.innerHTML = ""; };
const hideExpTip = () => { $("expTip").style.opacity = 0; const h = $("expChart").querySelector("#expHov"); if(h) h.innerHTML = ""; };
document.addEventListener("pointerdown", e => {
  if(!e.target.closest("#chart")) hideTip();
  if(!e.target.closest("#expChart")) hideExpTip();
});
function onHover(e){
  const { dates, total, series, order, t, X, Y, n, W, H, P } = hot;
  const svg = $("chart"), tip = $("tip"), card = svg.parentElement;
  const r = svg.getBoundingClientRect();
  const px = (e.clientX - r.left) / r.width * W;
  let best = 0, bd = Infinity;
  for(let i = 0; i < n; i++){ const d = Math.abs(X(t[i]) - px); if(d < bd){ bd = d; best = i; } }
  const cx = X(t[best]);
  svg.querySelector("#hov").innerHTML =
    `<line x1="${cx}" y1="${P.t}" x2="${cx}" y2="${H-P.b}" stroke="var(--sub)" stroke-width="1" stroke-dasharray="3 3"/>`
  + `<circle cx="${cx}" cy="${Y(total[best])}" r="5" fill="var(--text)" stroke="${SURFACE}" stroke-width="2"/>`;
  const man = v => yen(Math.round(v / 10000));
  tip.innerHTML = `<div class="d">${dates[best].slice(0,7).replace("-","/")}</div>
    <div class="t"><span>総資産</span><span>${man(total[best])} 万円</span></div>` +
    order.map((g, s) => series[s][best] ? `<div class="r"><em><i style="background:${HEX[s%8]}"></i>${esc(g)}</em><b>${man(series[s][best])}</b></div>` : "").join("");
  tip.style.opacity = 1;
  const cw = card.getBoundingClientRect().width;
  const left = svg.getBoundingClientRect().left - card.getBoundingClientRect().left + cx / W * r.width;
  const want = left > cw * 0.55 ? left - tip.offsetWidth - 14 : left + 14;
  tip.style.left = Math.min(Math.max(6, want), cw - tip.offsetWidth - 6) + "px";
  tip.style.top = (svg.getBoundingClientRect().top - card.getBoundingClientRect().top + 8) + "px";
}
$("range").addEventListener("click", e => {
  const b = e.target.closest("button"); if(!b) return;
  [...e.currentTarget.children].forEach(x => x.setAttribute("aria-pressed", x === b));
  chartMonths = +b.dataset.m; renderChart();
});

/* 指定した月より前の直近のスナップショット。
   その月自身にすでに記録があれば、それを「自分の値」として返す（own:true）。
   資産は月1回の入力が普通だが、月末付近に前月分を入れ忘れて翌月に入力し直す
   （前付けで記録する）ケースがあるため、beforeYm を省略した「最新」だけでなく
   任意の月を指定して読めるようにしている。 */
function lastAssetSnapshot(beforeYm){
  const rows = recs().filter(r => r.k === "a");
  if(!rows.length) return { date:null, map:{}, own:false };
  if(beforeYm){
    const own = rows.filter(r => r.d === beforeYm + "-01");
    if(own.length){
      const map = {}; own.forEach(r => map[r.a] = r.m);
      return { date:beforeYm + "-01", map, own:true };
    }
    const before = rows.filter(r => r.d.slice(0, 7) < beforeYm);
    if(!before.length) return { date:null, map:{}, own:false };
    const d = before.map(r => r.d).sort().pop();
    const map = {}; before.filter(r => r.d === d).forEach(r => map[r.a] = r.m);
    return { date:d, map, own:false };
  }
  const d = rows.map(r => r.d).sort().pop();
  const map = {}; rows.filter(r => r.d === d).forEach(r => map[r.a] = r.m);
  return { date:d, map, own:false };
}
function renderAssetEdit(){
  renderAssetHeader();
  const accs = accounts().filter(a => a.active !== 0);
  const { map, own } = lastAssetSnapshot(aMonth);
  const cur = today().slice(0, 7), isCur = aMonth === cur;
  $("aMonthLabel").textContent = jpMonth(aMonth);
  /* ベースの表示（今月を見ているとき）は今までどおり詳しい文言。
     別の月を選んだときは、入力済みかどうかだけシンプルに出す（未入力なら何も出さない）。 */
  if(isCur){
    const st = assetMonthState();
    $("assetState").innerHTML = st.done
      ? `<div class="stateline done">✅ <span><b>${jpMonth(st.cur)}分は入力済みです。</b>保存し直すと、この月の記録を入れ替えます。</span></div>`
      : `<div class="stateline todo">📝 <span><b>${jpMonth(st.cur)}分はまだ入力していません。</b>`
        + (st.prev ? `前回の入力は ${jpMonth(st.prev)} です。` : "") + `</span></div>`;
  } else {
    $("assetState").innerHTML = own
      ? `<div class="stateline done">✅ <span><b>${jpMonth(aMonth)}分は入力済みです。</b></span></div>`
      : "";
  }
  $("saveAssets").textContent = `${jpMonth(aMonth)}分として保存`;
  $("aHint").textContent = !accs.length
    ? "口座がまだ登録されていません。データタブで money_accounts.csv を取り込んでください。"
    : Object.keys(map).length ? "前回入力した値が入っています。変わった口座だけ上書きして保存してください。単位は万円です。"
        : "口座ごとの残高を万円で入力してください。次からは前回の値が入った状態で開きます。";
  const groups = {};
  accs.forEach(a => (groups[a.grp] ||= []).push(a));
  $("accList").innerHTML = GRP_ORDER.filter(g => groups[g]).map(g => `
    <div class="grp2"><h3>${esc(g)}<em data-sub="${esc(g)}">0 万円</em></h3>` +
    groups[g].map(a => {
      const man = map[a.a] != null ? Math.round(map[a.a] / 10000) : "";
      return `<div class="row man"><span class="nm">${esc(a.name)}</span>
        <input type="number" inputmode="numeric" data-a="${esc(a.a)}" data-cat="${esc(g)}" value="${man}" placeholder="0">
        <span class="u">万円</span><span class="dlt" data-d="${esc(a.a)}"></span></div>`;
    }).join("") + `</div>`).join("");
  recalcAssets();
}
function recalcAssets(){
  const { map } = lastAssetSnapshot(aMonth);
  let sum = 0; const subs = {};
  document.querySelectorAll("#accList input").forEach(inp => {
    const v = +inp.value || 0; sum += v;
    subs[inp.dataset.cat] = (subs[inp.dataset.cat] || 0) + v;
    const prev = map[inp.dataset.a] != null ? Math.round(map[inp.dataset.a] / 10000) : null;
    const el = document.querySelector(`[data-d="${CSS.escape(inp.dataset.a)}"]`);
    if(!el) return;
    if(prev == null || prev === v){ el.textContent = ""; el.className = "dlt flat"; }
    else { const dv = v - prev; el.textContent = (dv > 0 ? "+" : "−") + yen(Math.abs(dv));
           el.className = "dlt " + (dv > 0 ? "up" : "down"); }
  });
  document.querySelectorAll("[data-sub]").forEach(el =>
    el.textContent = yen(subs[el.dataset.sub] || 0) + " 万円");
  $("aTotal").innerHTML = yen(sum) + "<small>万円</small>";
}
$("accList").addEventListener("input", recalcAssets);
$("aPrev").addEventListener("click", () => { aMonth = shiftMonth(aMonth, -1); renderAssetEdit(); });
$("aNext").addEventListener("click", () => { aMonth = shiftMonth(aMonth, +1); renderAssetEdit(); });
$("saveAssets").addEventListener("click", () => {
  const d = aMonth + "-01";
  const a = recs().filter(r => !(r.k === "a" && r.d === d));
  document.querySelectorAll("#accList input").forEach(inp =>
    a.push({ k:"a", id:uid(), d, a:inp.dataset.a, m:(+inp.value || 0) * 10000 }));
  put(a); lastIds = [];
  toast(`${d.slice(0,7).replace("-","/")} の残高を保存しました`, false);
  renderAssetEdit();
});

/* =========================================================================
   履歴
   ========================================================================= */
/* 月の範囲 [from, to]（"YYYY-MM"、両端を含む）の収入・支出・投資を合計する。
   支出は税金・投資も含めた全額、inv はそのうち投資（rKind === I）の分。 */
function sumMonths(from, to){
  let inc = 0, exp = 0, inv = 0;
  for(const r of recs()){
    if(r.k !== "t") continue;
    const ym = r.d.slice(0, 7);
    if(ym < from || ym > to) continue;
    if(rType(r) === "i") inc += r.m;
    else { exp += r.m; if(rKind(r) === I) inv += r.m; }
  }
  return { inc, exp, inv };
}
/* 支出タブ右上の今月の集計。「今月」はローカル日付の年月。
   支出は税金・投資も含めた全額で、投資除きはそこから投資の分だけ引く。税金は引かない。 */
function renderLogHeader(){
  const ym = today().slice(0, 7), { inc, exp, inv } = sumMonths(ym, ym);
  $("logHeader").innerHTML = [["今月の収入", inc, "inc"], ["今月の支出", exp, ""], ["今月の支出（投資除き）", exp - inv, ""]]
    .map(([k, v, c]) => `<tr><th>${k}</th><td class="${c}">${yen(v)}円</td></tr>`).join("");
}
/* 入力画面右上の集計。今月と過去12ヶ月（今月を含む直近12か月）の収入・支出（投資除き）。 */
function renderEntryHeader(){
  const ym = today().slice(0, 7), m = sumMonths(ym, ym), y = sumMonths(shiftMonth(ym, -11), ym);
  /* 375px幅に収めるため、こちらはセルに「円」を付けず見出しに単位を出す */
  $("entryHeader").innerHTML = `<tr><th>（円）</th><th class="h">今月</th><th class="h">過去12ヶ月</th></tr>`
    + `<tr><th>収入</th><td class="inc">${yen(m.inc)}</td><td class="inc">${yen(y.inc)}</td></tr>`
    + `<tr><th>支出（投資除き）</th><td>${yen(m.exp - m.inv)}</td><td>${yen(y.exp - y.inv)}</td></tr>`;
}
/* 履歴の検索。空白で区切った語がすべて含まれる記録だけ残す。
   内容・大項目・補足・金額（「3000」でも「3,000」でも）・日付（「2026-08」でも「2026/08」でも）が対象。 */
let logQ = "";
/* カレンダーで選んだ日（"YYYY-MM-DD"）。選ぶと、その日の前後1週間だけを出す。
   名前を覚えていなくても「あの日何に使ったか」を日付から探せるように。検索の語とは併用できる。 */
let logDay = "";
const LOG_DAY_SPAN = 7;
const logHay = r => [r.s, rCat(r), r.n || "", r.m, yen(r.m), r.d, r.d.replace(/-/g, "/"),
                     rType(r) === "i" ? "収入" : rKind(r)].join(" ").toLowerCase();
function renderLog(){
  /* 同じ日付の中は取り込み順のまま（JSのsortは安定なので入れ替わらない） */
  const all = recs().filter(r => r.k === "t").reverse().sort((a, b) => b.d.localeCompare(a.d));
  renderLogHeader();
  if(!all.length){
    $("logBody").innerHTML = `<p class="empty">まだ記録がありません。<br>入力タブで金額を打ち、内容を選ぶと保存されます。</p>`;
    return;
  }
  const words = logQ.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let rs = words.length ? all.filter(r => { const h = logHay(r); return words.every(w => h.includes(w)); }) : all;
  const dayFrom = logDay && shiftDay(logDay, -LOG_DAY_SPAN), dayTo = logDay && shiftDay(logDay, +LOG_DAY_SPAN);
  if(logDay) rs = rs.filter(r => r.d >= dayFrom && r.d <= dayTo);
  renderLogDayBar();
  /* 日付ごとの支出合計（検索中は、見つかった記録だけの合計） */
  const daySum = {};
  rs.forEach(r => { if(rType(r) === "e") daySum[r.d] = (daySum[r.d] || 0) + r.m; });
  let html = "", cur = "";
  if(words.length){
    const e = rs.filter(r => rType(r) === "e").reduce((s, r) => s + r.m, 0);
    const i = rs.filter(r => rType(r) === "i").reduce((s, r) => s + r.m, 0);
    html += `<p class="loghit">${yen(rs.length)}件見つかりました${rs.length ? `　支出 ${yen(e)}円` + (i ? `／収入 ${yen(i)}円` : "") : ""}</p>`;
    if(!rs.length){ $("logBody").innerHTML = html; return; }
  }
  if(logDay && !rs.length){
    $("logBody").innerHTML = html + `<p class="empty">この前後1週間の記録はありません。</p>`; return;
  }
  /* 選んだ日に記録が無くても、どこが選んだ日か分かるよう見出しだけ差し込む（新しい順なので、より古い日の手前に） */
  const dayHead = d => `<div class="day${d === logDay ? " pick" : ""}" data-day="${d}">${d.replace(/-/g,"/")}（${wd(d)}）`;
  let pickShown = !logDay || rs.some(r => r.d === logDay);
  for(const r of rs.slice(0, 300)){
    if(!pickShown && r.d < logDay){
      html += dayHead(logDay) + `<span class="none">記録なし</span></div>`; pickShown = true;
    }
    if(r.d !== cur){
      cur = r.d;
      html += dayHead(cur) + `　支出 ${yen(daySum[cur] || 0)}円</div>`;
    }
    const col = rType(r) === "i" ? "var(--income)" : rKind(r) === I ? "var(--invest)" : "var(--accent)";
    html += `<div class="rec" data-e="${esc(r.id)}" role="button" tabindex="0">
      <span class="dot" style="background:${col}"></span>
      <span class="t"><b>${esc(r.s)}</b><small>${esc(rCat(r))}${r.n ? " ・ " + esc(r.n) : ""}</small></span>
      <span class="m">${rType(r) === "i" ? "+" : ""}${yen(r.m)}</span>
      <span class="x" aria-hidden="true">›</span></div>`;
  }
  if(!pickShown) html += dayHead(logDay) + `<span class="none">記録なし</span></div>`;
  $("logBody").innerHTML = html;
  if(rs.length > 300) $("logBody").insertAdjacentHTML("beforeend",
    `<p class="hint" style="text-align:center;margin-top:14px">新しい順に300件を表示しています${words.length ? "" : "。古い記録は上の欄で探せます"}</p>`);
}
/* 検索欄は作り直さない（日本語入力の変換が切れるため）。一覧だけ描き直す */
$("logSearch").addEventListener("input", e => {
  logQ = e.target.value; $("logClear").hidden = !logQ; renderLog();
});
$("logClear").addEventListener("click", () => {
  logQ = ""; $("logSearch").value = ""; $("logClear").hidden = true; renderLog(); $("logSearch").focus();
});
function renderLogDayBar(){
  const bar = $("logDayBar");
  bar.hidden = !logDay;
  if(logDay) bar.innerHTML = `📅 <span><b>${logDay.replace(/-/g,"/")}（${wd(logDay)}）</b> の前後1週間</span>`
    + `<button id="logDayClear">✕ 解除</button>`;
}
$("logDate").addEventListener("change", e => {
  if(!e.target.value) return;
  logDay = e.target.value; renderLog();
  /* 選んだ日の見出しまでスクロール。ページごとスクロールする作りなので、上の金額や検索欄の分だけ余白を取る */
  const h = document.querySelector(`#logBody .day.pick`);
  if(h) window.scrollTo({ top: h.getBoundingClientRect().top + window.scrollY - 90, behavior:"smooth" });
});
$("logDayBar").addEventListener("click", e => {
  if(!e.target.closest("#logDayClear")) return;
  logDay = ""; $("logDate").value = ""; renderLog();
});
$("logBody").addEventListener("click", e => {
  const row = e.target.closest("[data-e]"); if(!row) return;
  openEdit(row.dataset.e);
});

/* =========================================================================
   記録の修正シート
   ========================================================================= */
let editId = null;
function openEdit(id){
  const r = recs().find(x => String(x.id) === String(id));
  if(!r) return;
  editId = String(id);
  const inc = rType(r) === "i";
  $("eKind").textContent = inc ? "収入の記録" : "支出の記録";
  $("eDate").value = r.d;
  $("eAmt").value = yen(r.m);
  $("eSub").value = r.s;
  $("eNote").value = r.n || "";
  $("eCatField").hidden = inc;
  if(!inc){
    const cats = Object.keys(catTree());
    const cur = rCat(r);
    if(cur && !cats.includes(cur)) cats.push(cur);
    $("eCat").innerHTML = cats.map(c => `<option value="${esc(c)}"${c === cur ? " selected" : ""}>${esc(c)}</option>`).join("");
    $("eSp").checked = rKind(r) === SP;
  }
  $("eSpField").hidden = inc;
  $("eSubList").innerHTML = (inc ? incomeItems() : allItems())
    .map(x => `<option value="${esc(x.s)}">`).join("");
  $("editSheet").hidden = false;
}
function closeEdit(){ $("editSheet").hidden = true; editId = null; }
$("editBg").addEventListener("click", closeEdit);
$("eCancel").addEventListener("click", closeEdit);
/* 内容を書き換えたら、既に知っている内容なら大項目と特別費のチェックを自動で合わせる */
$("eSub").addEventListener("input", () => {
  const hit = allItems().find(x => x.s === $("eSub").value.trim());
  if(hit && !$("eCatField").hidden){ $("eCat").value = hit.c; $("eSp").checked = hit.g === SP; }
});
$("eAmt").addEventListener("input", e => { const n = numOf(e.target); e.target.value = n ? yen(n) : ""; });
$("eSave").addEventListener("click", () => {
  const a = recs();
  const r = a.find(x => String(x.id) === editId);
  if(!r) return closeEdit();
  const sub = $("eSub").value.trim(), amt = numOf($("eAmt"));
  if(!sub) return toast("内容を入れてください", false);
  if(!amt) return toast("金額を入れてください", false);
  r.d = $("eDate").value || r.d;
  r.m = amt;
  r.s = sub;
  const note = $("eNote").value.trim();
  if(note) r.n = note; else delete r.n;
  if(rType(r) !== "i"){
    const cat = $("eCat").value;
    const hit = (catTree()[cat] || []).find(x => x.s === sub);
    /* 特別費のチェック。外したら覚えておいた元の中項目に戻す */
    const now = hit ? hit.g : V, base = now === SP ? ((clsMap()[sub] || [])[3] || V) : now;
    learn(a, sub, cat, $("eSp").checked ? SP : base, hit ? hit.f : M4, base);
    delete r.c; delete r.g; delete r.f;   // 分類はマスタ側に寄せる
  }
  put(a); lastIds = [];
  closeEdit(); renderLog(); renderMonth();
  toast(`${sub} を修正しました`, false);
});
$("eDelete").addEventListener("click", () => {
  const r = recs().find(x => String(x.id) === editId);
  if(!r) return closeEdit();
  if(!confirm(`${r.d.replace(/-/g,"/")} の「${r.s}」${yen(r.m)}円 を削除します。よろしいですか？`)) return;
  put(recs().filter(x => String(x.id) !== editId));
  lastIds = []; closeEdit(); renderLog(); renderMonth();
  toast("削除しました", false);
});

/* =========================================================================
   支出のグラフ
   ========================================================================= */
$("logMode").addEventListener("click", e => {
  const b = e.target.closest("button"); if(!b) return;
  logMode = b.dataset.m;
  [...e.currentTarget.children].forEach(x => x.setAttribute("aria-pressed", x === b));
  $("expWrap").hidden = logMode !== "chart";
  $("anaWrap").hidden = logMode !== "ana";
  $("logBody").hidden = $("logSearchBox").hidden = logMode !== "list";
  $("logDayBar").hidden = logMode !== "list" || !logDay;
  renderLogMode();
});
$("expRange").addEventListener("click", e => {
  const b = e.target.closest("button"); if(!b) return;
  [...e.currentTarget.children].forEach(x => x.setAttribute("aria-pressed", x === b));
  expMonths = +b.dataset.m; renderExp();
});
$("expFilter").addEventListener("click", e => {
  const b = e.target.closest("button"); if(!b) return;
  [...e.currentTarget.children].forEach(x => x.setAttribute("aria-pressed", x === b));
  expFilter = b.dataset.f; renderExp();
});

/* 月ごとに、大項目別の支出と収入を集計する。
   大項目は13個あって色が足りないので、期間合計の上位7つ＋「その他」にまとめる。 */
function expSeries(){
  const rs = recs().filter(r => r.k === "t");
  const all = [...new Set(rs.map(r => r.d.slice(0, 7)))].sort();
  const list = expMonths ? all.slice(-expMonths) : all;
  const set = new Set(list);
  const byMonth = {}, catTotal = {};
  list.forEach(m => byMonth[m] = { inc:0, exp:{} });
  for(const r of rs){
    const m = r.d.slice(0, 7); if(!set.has(m)) continue;
    if(rType(r) === "i"){ byMonth[m].inc += r.m; continue; }
    const k = rKind(r);
    if(expFilter === "use" && (k === T || k === I || k === SP)) continue;   // 税金・投資・特別費を除いた「消費」だけ
    const c = rCat(r) || "未分類";
    byMonth[m].exp[c] = (byMonth[m].exp[c] || 0) + r.m;
    catTotal[c] = (catTotal[c] || 0) + r.m;
  }
  const ranked = Object.entries(catTotal).sort((a, b) => b[1] - a[1]).map(x => x[0]);
  const top = ranked.slice(0, 7);
  const order = ranked.length > 7 ? [...top, "その他"] : top;
  const data = list.map(m => {
    const o = {}; order.forEach(c => o[c] = 0);
    for(const [c, v] of Object.entries(byMonth[m].exp)) o[top.includes(c) ? c : "その他"] += v;
    return o;
  });
  const folded = {};
  order.forEach(c => folded[c] = 0);
  Object.entries(catTotal).forEach(([c, v]) => folded[top.includes(c) ? c : "その他"] += v);
  return { months:list, order, data, income:list.map(m => byMonth[m].inc),
           expTotal:list.map((m, i) => order.reduce((s, c) => s + data[i][c], 0)), folded };
}

function renderExp(){
  const S = expSeries();
  if(!S.months.length){
    $("expStats").innerHTML = ""; $("expChart").innerHTML = ""; $("expLegend").innerHTML = "";
    $("expCats").innerHTML = `<p class="empty">支出の記録がまだありません。</p>`;
    $("expCatCap").textContent = "";
    return;
  }
  /* 上の数字は「今月」。月の途中でも実績として出す。 */
  const cur = today().slice(0, 7);
  const i = S.months.indexOf(cur);
  const eNow = i >= 0 ? S.expTotal[i] : 0, iNow = i >= 0 ? S.income[i] : 0;
  const net = iNow - eNow;
  const rate = iNow ? Math.round(net / iNow * 100) : null;
  const prevI = i > 0 ? S.expTotal[i - 1] : null;
  $("expStats").innerHTML = `
    <div class="stat"><div class="lab">今月の支出</div><div class="val">${yen(eNow)}<span class="u">円</span></div>
      <div class="note">${prevI == null ? "&nbsp;" : "先月 " + yen(prevI) + " 円"}</div></div>
    <div class="stat"><div class="lab">今月の収入</div><div class="val">${yen(iNow)}<span class="u">円</span></div>
      <div class="note">${cur.replace("-", "/")}</div></div>
    <div class="stat"><div class="lab">収入 − 支出</div>
      <div class="val ${net >= 0 ? "up" : "down"}">${net >= 0 ? "+" : "−"}${yen(Math.abs(net))}<span class="u">円</span></div>
      <div class="note">${rate == null ? "&nbsp;" : "貯蓄率 " + rate + "%"}</div></div>
    <div class="stat"><div class="lab">月平均の支出</div>
      <div class="val">${yen(Math.round(S.expTotal.reduce((s, v) => s + v, 0) / S.months.length))}<span class="u">円</span></div>
      <div class="note">${S.months.length}ヶ月の平均</div></div>`;

  $("expLegend").innerHTML = S.order.map((c, s) =>
    `<span><i style="background:${HEX[s % 8]}"></i>${esc(c)}</span>`).join("")
    + `<span><i style="background:var(--text)"></i>収入</span>`;

  const sum = Object.values(S.folded).reduce((a, b) => a + b, 0);
  $("expCatCap").textContent = `${S.months[0].replace("-","/")} 〜 ${S.months[S.months.length-1].replace("-","/")}（${S.months.length}か月）の支出を大項目ごとに合計し、1か月あたりにならしたもの。`
    + `上のグラフで選んだ期間と「すべて／消費のみ（税金・投資・特別費を除く）」に連動します（今月は途中の分も含みます）。`
    + `期間の合計 ${yen(sum)}円、月平均 ${yen(Math.round(sum / S.months.length))}円。`;
  const max = Math.max(...Object.values(S.folded), 1);
  $("expCats").innerHTML = S.order.map((c, s) => {
    const v = S.folded[c]; if(!v) return "";
    return `<div class="catrow">
      <span class="nm"><i style="background:${HEX[s % 8]}"></i>${esc(c)}</span>
      <span class="bar"><span style="width:${(v / max * 100).toFixed(1)}%;background:${HEX[s % 8]}"></span></span>
      <span class="val">${yen(Math.round(v / S.months.length))}</span>
      <span class="pct">${(v / sum * 100).toFixed(1)}%</span></div>`;
  }).join("") + `<p class="hint" style="margin:10px 2px 0">金額＝その大項目の1か月あたりの平均。％＝期間の支出全体に占める割合。`
    + `棒の長さは一番多い大項目を基準にした比較です。上位7つ以外は「その他」にまとめています。</p>`;

  drawExpChart(S);
}

/* 支出タブの [履歴] [推移] [分析] のうち、選んでいるものを描く */
const renderLogMode = () => logMode === "chart" ? renderExp() : logMode === "ana" ? renderAna() : renderLog();

/* =========================================================================
   分析（支出タブの [分析]）
   「生活費」= 支出から税金・社会保険（T）・投資（I）・特別費（S）を除いたもの。AI相談用のまとめと同じ定義。
   比べる期間は、途中の今月を入れると平均が下がるので、原則として完了した月だけを使う。
   ========================================================================= */
let anaItem = null;
const monthList = (from, to) => { const a = []; for(let m = from; m <= to; m = shiftMonth(m, 1)) a.push(m); return a; };
const signYen = v => (v > 0 ? "+" : v < 0 ? "−" : "±") + yen(Math.abs(Math.round(v)));
const slash = m => m.replace("-", "/");
/* 表の見出しに期間を小さく添える（例: 「前の12か月 / 2024/10〜2025/09」） */
const periodTh = (label, ms) => `${label}<small>${slash(ms[0])}〜${slash(ms[ms.length - 1])}</small>`;
/* 月ごとに 収入 / 税金 / 投資 / 固定費 / 生活費 / 大項目別 / 内容別の件数・金額 を集める */
function anaMonths(){
  const byM = {};
  for(const r of recs()){
    if(r.k !== "t") continue;
    const o = byM[r.d.slice(0, 7)] ||= { inc:0, exp:0, tax:0, inv:0, sp:0, fix:0, life:0, cat:{}, all:{}, sub:{} };
    if(rType(r) === "i"){ o.inc += r.m; continue; }
    const k = rKind(r), c = rCat(r) || "未分類";
    o.exp += r.m;
    /* 前年比の大項目別では、特別費は元の大項目に混ぜず「特別費」として別の行にする */
    const ca = k === SP ? SP : c;
    o.all[ca] = (o.all[ca] || 0) + r.m;
    if(k === T){ o.tax += r.m; continue; }
    if(k === I){ o.inv += r.m; continue; }
    if(k === SP){ o.sp += r.m; continue; }
    o.life += r.m;
    if(k === F) o.fix += r.m;
    o.cat[c] = (o.cat[c] || 0) + r.m;
    const e = o.sub[r.s] ||= { n:0, m:0, k };
    e.n++; e.m += r.m;
  }
  return byM;
}
/* 期間の月平均。記録の無い月（使い始める前）は数えない */
function avgOver(byM, months, f){
  const has = months.filter(m => byM[m]);
  return has.length ? has.reduce((s, m) => s + f(byM[m]), 0) / has.length : null;
}
function sumCats(byM, months, key){
  const t = {};
  months.forEach(m => byM[m] && Object.entries(byM[m][key]).forEach(([c, v]) => t[c] = (t[c] || 0) + v));
  return t;
}
const anaCard = (title, cap, body) =>
  `<div class="chartcard"><h2>${title}</h2>${cap ? `<p class="cap">${cap}</p>` : ""}${body}</div>`;
const anaTable = (head, rows) => `<table class="atbl"><thead><tr>${head.map(h => `<th>${h}</th>`).join("")}</tr></thead>`
  + `<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
/* 支出が増えた＝赤、減った＝緑 */
const diffCls = v => v > 0 ? "down" : v < 0 ? "up" : "flat";

function renderAna(){
  const byM = anaMonths(), ym = today().slice(0, 7);
  if(!Object.keys(byM).length){ $("anaWrap").innerHTML = `<p class="empty">記録がまだありません。</p>`; return; }
  const prev12 = monthList(shiftMonth(ym, -12), shiftMonth(ym, -1));
  let html = "";

  /* 1. 今月のペース
     家賃のような固定費は月1回なので、日割りで延ばすとおかしくなる。固定費は
     「今月の実績」と「過去12か月の月平均」の大きい方（まだ払っていなければ平均）をそのまま足し、
     それ以外（変動費）だけを経過日数で月末まで延ばす。 */
  {
    const cur = byM[ym] || { life:0, fix:0, sp:0 };
    const d = +today().slice(8), D = new Date(+ym.slice(0, 4), +ym.slice(5), 0).getDate();
    const avgFix = avgOver(byM, prev12, o => o.fix) || 0, avgLife = avgOver(byM, prev12, o => o.life);
    const proj = Math.max(cur.fix, avgFix) + (cur.life - cur.fix) / d * D;
    const diff = avgLife == null ? null : proj - avgLife;
    html += `<div class="tiles-stat">
      <div class="stat"><div class="lab">今月の生活費（${d}日まで）</div><div class="val">${yen(cur.life)}<span class="u">円</span></div>
        <div class="note">うち固定費 ${yen(cur.fix)} 円${cur.sp ? `／特別費 ${yen(cur.sp)} 円は別` : ""}</div></div>
      <div class="stat"><div class="lab">月末の見込み</div><div class="val">${yen(Math.round(proj))}<span class="u">円</span></div>
        <div class="note">${diff == null ? "&nbsp;" : `平均より <b class="${diffCls(diff)}">${signYen(diff)}</b> 円`}</div></div>
      <div class="stat"><div class="lab">過去12か月の月平均</div><div class="val">${avgLife == null ? "−" : yen(Math.round(avgLife))}<span class="u">円</span></div>
        <div class="note">${slash(prev12[0])} 〜 ${slash(prev12[11])}</div></div>
    </div>`;
  }

  /* 2. いつもより多い・少ない大項目（直近3か月の月平均 vs その前の12か月の月平均。生活費のみ） */
  {
    const rec3 = monthList(shiftMonth(ym, -3), shiftMonth(ym, -1));
    const base = monthList(shiftMonth(ym, -15), shiftMonth(ym, -4));
    const nR = rec3.filter(m => byM[m]).length, nB = base.filter(m => byM[m]).length;
    let body;
    if(!nR || !nB) body = `<p class="hint">比べるには4か月以上の記録が必要です。</p>`;
    else {
      const R3 = sumCats(byM, rec3, "cat"), B = sumCats(byM, base, "cat");
      const rows = [...new Set([...Object.keys(R3), ...Object.keys(B)])].map(c => {
        const a = (R3[c] || 0) / nR, b = (B[c] || 0) / nB;
        return { c, a, b, d:a - b };
      }).filter(x => Math.abs(x.d) >= 1);
      const row = x => [esc(x.c), yen(Math.round(x.b)), yen(Math.round(x.a)),
        `<b class="${diffCls(x.d)}">${signYen(x.d)}</b>` + (x.b ? `<small>${x.d > 0 ? "+" : ""}${Math.round(x.d / x.b * 100)}%</small>` : "")];
      const up = rows.filter(x => x.d > 0).sort((p, q) => q.d - p.d).slice(0, 3);
      const dn = rows.filter(x => x.d < 0).sort((p, q) => p.d - q.d).slice(0, 3);
      const head = ["大項目", periodTh("いつも", base), periodTh("直近3か月", rec3), "差"];
      body = `<h3 class="asub">多くなっている</h3>` + (up.length ? anaTable(head, up.map(row)) : `<p class="hint">ありません</p>`)
           + `<h3 class="asub">少なくなっている</h3>` + (dn.length ? anaTable(head, dn.map(row)) : `<p class="hint">ありません</p>`);
    }
    html += anaCard("いつもより多い・少ない大項目",
      `生活費（税金・投資・特別費を除く）の月平均。直近3か月と、その前の12か月（＝いつも）を比べています。今月は途中なので入れていません。`, body);
  }

  /* 3. 前年との比較（直近12か月 vs その前の12か月。どちらも完了した月だけ） */
  {
    const before = monthList(shiftMonth(ym, -24), shiftMonth(ym, -13));
    const nA = prev12.filter(m => byM[m]).length, nB = before.filter(m => byM[m]).length;
    let body;
    if(!nA || !nB) body = `<p class="hint">比べるには13か月以上の記録が必要です。</p>`;
    else {
      const A = sumCats(byM, prev12, "all"), B = sumCats(byM, before, "all");
      const tot = (ms, f) => ms.reduce((s, m) => s + (byM[m] ? f(byM[m]) : 0), 0);
      const rows = [...new Set([...Object.keys(A), ...Object.keys(B)])]
        .map(c => ({ c, a:A[c] || 0, b:B[c] || 0 })).sort((p, q) => (q.a - q.b) - (p.a - p.b));
      /* 収入は増えた＝緑なので色を逆にする */
      const line = (nm, b, a, inc) => [nm, yen(b), yen(a), `<b class="${diffCls(inc ? b - a : a - b)}">${signYen(a - b)}</b>`];
      const hA = periodTh("直近12か月", prev12), hB = periodTh("前の12か月", before);
      body = anaTable(["", hB, hA, "差"], [
          line("<b>収入</b>", tot(before, o => o.inc), tot(prev12, o => o.inc), true),
          line("<b>生活費</b>", tot(before, o => o.life), tot(prev12, o => o.life)),
          line("<b>特別費</b>", tot(before, o => o.sp), tot(prev12, o => o.sp)),
          line("<b>支出（全額）</b>", tot(before, o => o.exp), tot(prev12, o => o.exp)),
        ]) + `<h3 class="asub">大項目別（増えた順）</h3>`
        + anaTable(["大項目", hB, hA, "差"], rows.map(x => line(esc(x.c), x.b, x.a)))
        + (nA < 12 || nB < 12 ? `<p class="hint">記録のある月が12か月に満たない期間があります（前 ${nB}か月 / 直近 ${nA}か月）。</p>` : "");
    }
    html += anaCard("前年との比較",
      `直近12か月と、その1年前の12か月の合計を比べています。今月は途中なので入れず、先月までの12か月を「直近」としています（月が替わると1か月ずつずれます）。生活費は税金・投資・特別費を除いたもの。大項目は税金・投資も含めたすべてで、特別費は元の大項目に混ぜず「特別費」の行にまとめています。`, body);
  }

  /* 4. 貯蓄率・投資率（年別）
     貯蓄率＝（収入 − 税金・社会保険 − 生活費 − 特別費）÷ 収入。投資に回した分も「残した」側に数える。
     投資率＝投資 ÷ 収入。 */
  {
    const Y = {};
    Object.entries(byM).forEach(([m, o]) => {
      const y = Y[m.slice(0, 4)] ||= { inc:0, tax:0, inv:0, life:0, sp:0 };
      y.inc += o.inc; y.tax += o.tax; y.inv += o.inv; y.life += o.life; y.sp += o.sp;
    });
    const bar = (v, col) => `<span class="abar"><span style="width:${Math.max(0, Math.min(100, v)).toFixed(1)}%;background:${col}"></span></span>`;
    const rows = Object.keys(Y).sort().reverse().map(y => {
      const o = Y[y];
      if(!o.inc) return [y, "0", "−", "−"];
      const sr = (o.inc - o.tax - o.life - o.sp) / o.inc * 100, ir = o.inv / o.inc * 100;
      return [y + (y === ym.slice(0, 4) ? "<small>途中</small>" : ""), yen(o.inc),
        `<b class="${sr < 0 ? "down" : ""}">${Math.round(sr)}%</b>` + bar(sr, "var(--income)"),
        `<b>${Math.round(ir)}%</b>` + bar(ir, "var(--invest)")];
    });
    html += anaCard("貯蓄率・投資率",
      "貯蓄率＝（収入 − 税金・社会保険 − 生活費 − 特別費）÷ 収入（投資に回した分も含む）。投資率＝投資 ÷ 収入。",
      anaTable(["年", "収入", "貯蓄率", "投資率"], rows));
  }

  /* 9. よく使う内容の回数と1回あたりの金額
     直近12か月で回数の多い生活費の内容。固定費は月1回なので除く。 */
  {
    const last12 = monthList(shiftMonth(ym, -11), ym), cnt = {};
    last12.forEach(m => byM[m] && Object.entries(byM[m].sub).forEach(([s, e]) => {
      if(e.k !== F) cnt[s] = (cnt[s] || 0) + e.n;   // 特別費は生活費の sub に入らない
    }));
    const top = Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 6).map(x => x[0]);
    let body;
    if(!top.length) body = `<p class="hint">直近12か月の記録がありません。</p>`;
    else {
      if(!top.includes(anaItem)) anaItem = top[0];
      const at = m => (byM[m] && byM[m].sub[anaItem]) || { n:0, m:0 };
      const tn = last12.reduce((s, m) => s + at(m).n, 0), tm = last12.reduce((s, m) => s + at(m).m, 0);
      const rows = last12.slice().reverse().map(m => { const e = at(m);
        return [slash(m) + (m === ym ? "<small>途中</small>" : ""), e.n + "回", yen(e.m), e.n ? yen(Math.round(e.m / e.n)) : "−"]; });
      body = `<div class="rangebtns" id="anaItems">${top.map(s =>
          `<button data-s="${esc(s)}" aria-pressed="${s === anaItem}">${esc(s)}</button>`).join("")}</div>`
        + `<p class="cap">12か月で ${tn}回・${yen(tm)}円（1回あたり ${tn ? yen(Math.round(tm / tn)) : "−"}円）</p>`
        + anaTable(["月", "回数", "合計", "1回あたり"], rows);
    }
    html += anaCard("回数と1回あたりの金額", "直近12か月で記録の多い内容（固定費を除く）。", body);
  }

  $("anaWrap").innerHTML = html;
}
$("anaWrap").addEventListener("click", e => {
  const b = e.target.closest("#anaItems button"); if(!b) return;
  anaItem = b.dataset.s; renderAna();
});

let expHot = null;
function drawExpChart(S){
  const svg = $("expChart"); $("expTip").style.opacity = 0;
  const { W, H, P } = chartBox();
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const n = S.months.length;
  const yMax = Math.max(...S.expTotal, ...S.income, 1) * 1.08;
  const plotW = W - P.l - P.r;
  const bw = Math.min(38, plotW / n * 0.62);
  const X = i => P.l + plotW * (n === 1 ? 0.5 : (i + 0.5) / n);
  const Y = v => H - P.b - v / yMax * (H - P.t - P.b);

  let g = "";
  const step = Math.pow(10, Math.floor(Math.log10(yMax / 4)));
  const tick = [1,2,2.5,5,10].map(s => s * step).find(s => s >= yMax / 4) || 10 * step;
  for(let v = 0; v <= yMax; v += tick){
    g += `<line x1="${P.l}" y1="${Y(v).toFixed(1)}" x2="${W-P.r}" y2="${Y(v).toFixed(1)}" stroke="var(--grid)" stroke-width="1"/>`
      +  `<text x="${P.l-9}" y="${(Y(v)+4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="var(--dim)" style="font-variant-numeric:tabular-nums">${yen(Math.round(v/10000))}</text>`;
  }
  g += `<text x="${P.l-9}" y="${P.t-2}" text-anchor="end" font-size="10" fill="var(--dim)">万円</text>`;

  /* 積み上げ棒。区切りは背景色2pxで抜いて、いちばん上だけ角を丸める。 */
  for(let i = 0; i < n; i++){
    let acc = 0;
    const segs = S.order.map((c, s) => ({ c, s, v: S.data[i][c] })).filter(o => o.v > 0);
    segs.forEach((o, k) => {
      const y0 = Y(acc), y1 = Y(acc + o.v); acc += o.v;
      const h = Math.max(1, y0 - y1), top = k === segs.length - 1;
      g += `<rect x="${(X(i)-bw/2).toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}"
             fill="${HEX[o.s % 8]}"${top ? ' rx="4" ry="4"' : ""}/>`;
      if(k < segs.length - 1)
        g += `<line x1="${(X(i)-bw/2).toFixed(1)}" y1="${y1.toFixed(1)}" x2="${(X(i)+bw/2).toFixed(1)}" y2="${y1.toFixed(1)}" stroke="${SURFACE}" stroke-width="2"/>`;
    });
  }
  /* 収入の線 */
  if(S.income.some(v => v)){
    let d = "";
    for(let i = 0; i < n; i++) d += (i ? " L " : "M ") + X(i).toFixed(1) + " " + Y(S.income[i]).toFixed(1);
    g += `<path d="${d}" fill="none" stroke="var(--text)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    for(let i = 0; i < n; i++)
      g += `<circle cx="${X(i).toFixed(1)}" cy="${Y(S.income[i]).toFixed(1)}" r="3.5" fill="var(--text)" stroke="${SURFACE}" stroke-width="2"/>`;
  }
  g += `<line x1="${P.l}" y1="${Y(0)}" x2="${W-P.r}" y2="${Y(0)}" stroke="var(--baseline)" stroke-width="1"/>`;
  const xs = Math.max(1, Math.ceil(n / 8));
  for(let i = 0; i < n; i += xs){
    const [y, m] = S.months[i].split("-");
    g += `<text x="${X(i).toFixed(1)}" y="${H-P.b+16}" text-anchor="middle" font-size="10" fill="var(--dim)">${+m === 1 ? y.slice(2) + "/" + +m : +m + "月"}</text>`;
  }
  g += `<g id="expHov"></g><rect x="${P.l}" y="${P.t}" width="${plotW}" height="${H-P.t-P.b}" fill="transparent" id="expHit"/>`;
  svg.innerHTML = g;
  expHot = { S, X, Y, n, W, H, P, bw };
  bindTip(svg.querySelector("#expHit"), onExpHover, hideExpTip);
}
function onExpHover(e){
  const { S, X, Y, n, W, H, P, bw } = expHot;
  const svg = $("expChart"), tip = $("expTip"), card = svg.parentElement;
  const r = svg.getBoundingClientRect();
  const px = (e.clientX - r.left) / r.width * W;
  let best = 0, bd = Infinity;
  for(let i = 0; i < n; i++){ const d = Math.abs(X(i) - px); if(d < bd){ bd = d; best = i; } }
  svg.querySelector("#expHov").innerHTML =
    `<rect x="${(X(best)-bw/2-3).toFixed(1)}" y="${P.t}" width="${(bw+6).toFixed(1)}" height="${H-P.t-P.b}" fill="rgba(255,255,255,.06)" rx="4"/>`;
  const rows = S.order.map((c, s) => ({ c, s, v: S.data[best][c] })).filter(o => o.v > 0).reverse();
  const [y, m] = S.months[best].split("-");
  tip.innerHTML = `<div class="d">${y}年${+m}月</div>
    <div class="t"><span>支出</span><span>${yen(S.expTotal[best])} 円</span></div>`
    + (S.income[best] ? `<div class="r"><em><i style="background:var(--text)"></i>収入</em><b>${yen(S.income[best])}</b></div>` : "")
    + rows.map(o => `<div class="r"><em><i style="background:${HEX[o.s % 8]}"></i>${esc(o.c)}</em><b>${yen(o.v)}</b></div>`).join("");
  tip.style.opacity = 1;
  const cw = card.getBoundingClientRect().width;
  const left = svg.getBoundingClientRect().left - card.getBoundingClientRect().left + X(best) / W * r.width;
  const want = left > cw * 0.55 ? left - tip.offsetWidth - 14 : left + 14;
  tip.style.left = Math.min(Math.max(6, want), cw - tip.offsetWidth - 6) + "px";
  tip.style.top = (svg.getBoundingClientRect().top - card.getBoundingClientRect().top + 8) + "px";
}

/* =========================================================================
   データ（取り込み・書き出し・同期・削除）
   ========================================================================= */
function parseCSV(text){
  const rows = []; let row = [], cell = "", q = false;
  text = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  for(let i = 0; i < text.length; i++){
    const c = text[i];
    if(q){
      if(c === '"'){ if(text[i+1] === '"'){ cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if(c === '"') q = true;
    else if(c === ","){ row.push(cell); cell = ""; }
    else if(c === "\n"){ row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if(cell !== "" || row.length){ row.push(cell); rows.push(row); }
  const head = rows.shift().map(h => h.trim());
  return rows.filter(r => r.some(v => v !== "")).map(r => {
    const o = {}; head.forEach((h, i) => o[h] = (r[i] ?? "").trim()); return o;
  });
}
const grpOf = (cat, liquid) => cat === "cash" ? (liquid === "1" ? "現金" : "現金（固定）")
  : ({ jisha:"自社株", dom:"国内株", us:"米国株", world:"全世界株", em:"新興国株" }[cat] || "その他");

$("importFile").addEventListener("change", async e => {
  const files = [...e.target.files]; if(!files.length) return;
  const msg = $("importMsg"); msg.hidden = false; msg.className = "msg"; msg.textContent = "読み込み中…";
  if(recs().some(r => r.k === "t") &&
     !confirm("すでに記録があります。取り込むと同じ内容が二重に入る可能性があります。続けますか？")){
    msg.textContent = "取り込みを中止しました。"; e.target.value = ""; return;
  }
  const a = recs(); const added = {};
  try {
    for(const f of files){
      const rows = parseCSV(await f.text());
      if(!rows.length) continue;
      const h = Object.keys(rows[0]);
      if(h.includes("account_id") && h.includes("amount_yen")){
        rows.forEach(r => a.push({ k:"a", id:uid(), d:r.date, a:r.account_id, m:+r.amount_yen }));
        added["資産残高"] = rows.length;
      } else if(h.includes("account_id") && h.includes("target_yen")){
        rows.forEach(r => a.push({ k:"tgt", id:uid(), a:r.account_id, m:+r.target_yen }));
        added["目標"] = rows.length;
      } else if(h.includes("id") && h.includes("cat") && h.includes("active")){
        rows.forEach((r, i) => a.push({ k:"acc", id:uid(), a:r.id, name:r.name,
          grp:grpOf(r.cat, r.liquid), active:+r.active, ord:i }));
        added["口座"] = rows.length;
      } else if(h.includes("sub") && h.includes("amount_yen")){
        rows.forEach(r => {
          const rec = { k:"t", id:uid(), d:r.date, s:r.sub, m:+r.amount_yen };
          if(r.type === "i") rec.t = "i";
          if(r.item) rec.n = r.item;
          a.push(rec);
          if(r.type !== "i") learn(a, r.sub, r.cat, r.kind || V, r.freq || M4);
        });
        added["家計簿"] = rows.length;
      } else {
        msg.className = "msg err"; msg.textContent = `${f.name} は見覚えのない形式です。`; return;
      }
    }
    put(a);
    msg.className = "msg";
    msg.textContent = "取り込みました： " + Object.entries(added).map(([k, v]) => `${k} ${yen(v)}件`).join(" / ");
    renderAll();
  } catch(err){
    msg.className = "msg err"; msg.textContent = "取り込みに失敗しました: " + err.message;
  }
  e.target.value = "";
});

$("exportJson").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(recs(), null, 1)], { type:"application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `money-log-${today()}.json`;
  a.click(); URL.revokeObjectURL(a.href);
});
/* ---- AI相談用のまとめ ----------------------------------------------------
   AIアプリに貼り付けて家計の相談をするための要約を、Markdown の表で組み立てる。
   全件をそのまま貼ると長すぎるので集計だけにする。口座名は出さず、資産は区分（grp）の合計だけ。
   API は呼ばない（キーを公開リポジトリに置けないため）。クリップボードにコピーするだけ。 */
const mdTable = (head, rows) => [head, head.map(() => "---"), ...rows]
  .map(r => "| " + r.join(" | ") + " |").join("\n");
function aiSummary(){
  const tx = recs().filter(r => r.k === "t").sort((a, b) => a.d.localeCompare(b.d));
  if(!tx.length) return "";
  const ym = today().slice(0, 7), from12 = shiftMonth(ym, -11), from24 = shiftMonth(ym, -23);
  /* 月ごと・年ごとに 収入 / 支出（全額）/ 税金・社会保険 / 投資 / 特別費 を集める */
  const blank = () => ({ inc:0, exp:0, tax:0, inv:0, sp:0 });
  const byM = {}, byY = {}, catY = {}, subs = {}, incs = {};
  for(const r of tx){
    const m = r.d.slice(0, 7), y = r.d.slice(0, 4);
    const M = byM[m] ||= blank(), Y = byY[y] ||= blank();
    if(rType(r) === "i"){
      M.inc += r.m; Y.inc += r.m;
      if(m >= from12) incs[r.s] = (incs[r.s] || 0) + r.m;
      continue;
    }
    const k = rKind(r), c = rCat(r) || "未分類";
    M.exp += r.m; Y.exp += r.m;
    if(k === T){ M.tax += r.m; Y.tax += r.m; }
    if(k === I){ M.inv += r.m; Y.inv += r.m; }
    if(k === SP){ M.sp += r.m; Y.sp += r.m; }
    const ca = k === SP ? `${SP}（${c}）` : c;
    (catY[ca] ||= {})[y] = (catY[ca][y] || 0) + r.m;
    if(m >= from12){
      const e = subs[r.s] ||= { c:ca, m:0, n:0 };
      e.m += r.m; e.n++;
    }
  }
  const life = o => o.exp - o.tax - o.inv - o.sp;
  const years = Object.keys(byY).sort();
  const out = [];
  out.push("以下は私の家計簿アプリ（お金ログ）の記録を集計したものです。このデータをもとに家計の相談に乗ってください。");
  out.push("");
  out.push(`- 作成日: ${today()}　記録期間: ${tx[0].d.slice(0, 7)} 〜 ${tx[tx.length - 1].d.slice(0, 7)}（取引 ${yen(tx.length)}件）`);
  out.push(`- 金額はすべて円。${ym} は月の途中までの記録です。`);
  out.push("- 「支出」は税金・社会保険と投資（積立など）、特別費も含めた全額。「生活費」は支出から税金・社会保険・投資・特別費を除いたもの。");
  out.push("- 「特別費」は引越しなど一過性の支出。普段の生活費の傾向を見るときは除いて考えてください。");
  out.push("- 「収支」は 収入 − 支出（投資は支出に含むので、投資に回した分は収支を減らす）。");

  out.push("", "## 年別の収支");
  out.push(mdTable(["年", "収入", "支出", "うち税金・社会保険", "うち投資", "うち特別費", "生活費", "収支"],
    years.map(y => { const o = byY[y];
      return [y, yen(o.inc), yen(o.exp), yen(o.tax), yen(o.inv), yen(o.sp), yen(life(o)), yen(o.inc - o.exp)]; })));

  out.push("", "## 直近24か月の月別収支");
  const months = [];
  for(let m = from24; m <= ym; m = shiftMonth(m, 1)) months.push(m);
  out.push(mdTable(["月", "収入", "生活費", "税金・社会保険", "投資", "特別費", "収支"],
    months.map(m => { const o = byM[m] || blank();
      return [m, yen(o.inc), yen(life(o)), yen(o.tax), yen(o.inv), yen(o.sp), yen(o.inc - o.exp)]; })));

  out.push("", "## 大項目別の支出（年別）");
  const cats = Object.keys(catY).sort((a, b) =>
    years.reduce((s, y) => s + (catY[b][y] || 0), 0) - years.reduce((s, y) => s + (catY[a][y] || 0), 0));
  out.push(mdTable(["大項目", ...years], cats.map(c => [c, ...years.map(y => yen(catY[c][y] || 0))])));

  out.push("", `## 直近12か月（${from12} 〜 ${ym}）の支出 内容別 上位30`);
  out.push(mdTable(["内容", "大項目", "合計", "件数"],
    Object.entries(subs).sort((a, b) => b[1].m - a[1].m).slice(0, 30)
      .map(([s, e]) => [s, e.c, yen(e.m), e.n])));

  const incList = Object.entries(incs).sort((a, b) => b[1] - a[1]);
  if(incList.length){
    out.push("", `## 直近12か月の収入の内訳`);
    out.push(mdTable(["内容", "合計"], incList.map(([s, v]) => [s, yen(v)])));
  }

  /* 資産は各年の最後の記録時点と最新時点。口座単位ではなく区分の合計 */
  const S = assetSeries();
  if(S.dates.length){
    const pick = [...new Set(S.dates.map(d => S.dates.filter(x => x.slice(0, 4) === d.slice(0, 4)).pop()))];
    out.push("", "## 資産の推移（区分別。各年の最後の記録時点と最新）");
    out.push(mdTable(["時点", ...S.order, "合計"], pick.map(d =>
      [d.slice(0, 7), ...S.order.map(g => yen(S.byDate[d][g] || 0)), yen(S.total[S.dates.indexOf(d)])])));
  }
  out.push("", "---", "相談したいこと：");
  return out.join("\n");
}
$("aiCopy").addEventListener("click", () => {
  const text = aiSummary(), ta = $("aiText");
  if(!text){ toast("記録がまだありません", false); return; }
  ta.value = text; ta.hidden = false;
  /* コピーできない環境（古いブラウザ・権限なし）では、出した欄を選択して手でコピーしてもらう */
  const manual = () => { ta.focus(); ta.select(); toast("コピーできなかったので、下の欄を長押しでコピーしてください", false); };
  if(navigator.clipboard?.writeText)
    navigator.clipboard.writeText(text).then(() => toast(`コピーしました（${yen(text.length)}文字）。AIアプリに貼り付けてください`, false), manual);
  else manual();
});
$("genCode").addEventListener("click", () => {
  const c = [...crypto.getRandomValues(new Uint8Array(15))]
    .map(b => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("");
  $("sync-code").value = c;
  toast("コードを作りました。両方の端末に同じものを入れてください", false);
});
$("clearAll").addEventListener("click", () => {
  if(!confirm("この端末のお金の記録をすべて削除します。よろしいですか？")) return;
  if(!confirm("元に戻せません。本当に削除しますか？")) return;
  put([]); localStorage.removeItem(FAV);
  renderAll(); toast("すべて削除しました", false);
});

/* =========================================================================
   共通
   ========================================================================= */
function dataSize(){
  const b = new Blob([localStorage.getItem(KEY) || "[]"]).size;
  return { bytes:b, pct:Math.round(b / 1048576 * 100) };
}
/* 同期がうまくいっているか一目で分かるように、種類ごとの件数を出す */
function renderBreakdown(){
  const el = $("breakdownData"); if(!el) return;
  const a = recs();
  const tx = a.filter(r => r.k === "t");
  const rows = [
    ["取引（家計簿）", tx.length],
    ["資産の残高", a.filter(r => r.k === "a").length],
    ["口座", a.filter(r => r.k === "acc").length],
    ["2027年の目標", a.filter(r => r.k === "tgt").length]
  ];
  const span = tx.length
    ? tx.map(r => r.d).sort().at(0).replace(/-/g,"/") + " 〜 " + tx.map(r => r.d).sort().at(-1).replace(/-/g,"/")
    : "";
  el.innerHTML = rows.map(([k, v]) =>
    `<div class="row"><span class="nm">${k}</span>
      <span style="font-weight:700;font-variant-numeric:tabular-nums">${yen(v)}</span>
      <span class="u">件</span></div>`).join("")
    + (span ? `<p class="note" style="margin:9px 2px 0">期間 ${span}</p>` : "")
    + (tx.length ? "" : `<p class="note err" style="margin:9px 2px 0">記録がまだ1件もありません。PCで4本のCSVを取り込み、同じ同期コードで両方の端末を繋いでください。</p>`);
}
function renderMonth(){
  const ds = dataSize();
  renderEntryHeader(); renderLogHeader();
  $("dataCount").textContent = `${yen(recs().length)}件`;
  renderBreakdown();
  const el = $("sizeNote");
  if(el){
    el.textContent = `いまのデータ量 ${(ds.bytes/1024).toFixed(0).replace(/\B(?=(\d{3})+$)/g,",")} KB（同期1件あたりの上限 1,024 KB の ${ds.pct}%）`;
    el.className = "note" + (ds.pct >= 80 ? " err" : "");
  }
}
let toastT;
function toast(msg, undoable){
  $("toastMsg").textContent = msg;
  $("undo").hidden = !undoable;
  $("toast").classList.add("on");
  clearTimeout(toastT);
  toastT = setTimeout(() => $("toast").classList.remove("on"), 3600);
}
$("undo").addEventListener("click", () => {
  if(!lastIds.length) return;
  put(recs().filter(r => !lastIds.includes(r.id)));
  lastIds = []; $("toast").classList.remove("on");
  renderMonth(); renderLog();
});
$("tabs").addEventListener("click", e => {
  const b = e.target.closest("button"); if(!b) return;
  [...e.currentTarget.children].forEach(x => x.removeAttribute("aria-current"));
  b.setAttribute("aria-current", "page");
  document.querySelectorAll(".screen").forEach(s => s.classList.toggle("on", s.id === b.dataset.s));
  if(b.dataset.s === "s-fixed") renderFixed();
  if(b.dataset.s === "s-assets") assetMode === "chart" ? renderChart() : renderAssetEdit();
  if(b.dataset.s === "s-log") renderLogMode();
});
function renderAll(){
  renderDate(); renderCats(); renderMonth();
  if($("s-fixed").classList.contains("on")) renderFixed();
  if($("s-assets").classList.contains("on")) assetMode === "chart" ? renderChart() : renderAssetEdit();
  if($("s-log").classList.contains("on")) renderLogMode();
}
/* 他の端末から同期で降ってきたら、キャッシュを捨てて描き直す */
window.addEventListener("money:remote", () => { _map = null; renderAll(); });
window.addEventListener("resize", () => { $("tip").style.opacity = 0; });

renderAll();
