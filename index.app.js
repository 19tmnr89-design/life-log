/* ホームの「まとめて同期」— 1つの同期コードを、sync.js を使う全アプリに配る
 *
 * 同じサイトのアプリは localStorage を共有しているので、ここで各アプリの保存キーに書くだけでよい。
 * 実際につなぐのは各アプリを次に開いたとき（sync.js の start()）。そのとき前のコードで最新の内容を受け取ってから移る。
 *   "lifelog-sync-code"    共通コード
 *   "<app>-sync-code"      そのアプリが使うコード
 *   "<app>-sync-prev"      切り替える前のコード（sync.js が、つなぎ終えたら消す）
 *   "<app>-sync-pending"   切り替え待ちの印（同上）
 * ドキュメントIDは sha256(アプリ名 + ":" + コード) なので、同じコードでもアプリどうしのデータは混ざらない。
 * 買い物リストは家族と共有する別の仕組み（部屋ID）なので、ここには入れない。
 */
const SYNC_APPS = [
  ["kintore", "💪 筋トレログ"], ["money", "💰 お金"], ["hoken", "☂️ もしも"], ["furusato", "🎁 ふるさと納税"],
  ["dokusho", "📚 読書・鑑賞記録"], ["note", "📖 学習ノート"], ["yaritai", "🎯 やりたいこと"],
];
const COMMON_KEY = "lifelog-sync-code";
const MIN_LEN = 12; // 全部のアプリを開ける鍵になるので、短いものは受け付けない
const $ = id => document.getElementById(id);
const get = k => localStorage.getItem(k) || "";

function say(text, err) { $("s-msg").textContent = text; $("s-msg").className = "msg" + (err ? " err" : ""); $("s-msg").hidden = !text; }

function stateOf(app, common) {
  const code = get(app + "-sync-code");
  if (!code) return ["同期していません", ""];
  if (get(app + "-sync-pending")) return ["開くと切り替わります ›", "wait"];
  if (common && code === common) return ["✓ 共通コード", "ok"];
  return ["個別のコード", ""];
}
let changing = false;
function render() {
  const common = get(COMMON_KEY), st = SYNC_APPS.map(([a, n]) => [a, n, ...stateOf(a, common)]);
  $("s-set").hidden = !!common && !changing;
  $("s-now").hidden = !common || changing;
  $("s-show").value = common;
  $("s-list").innerHTML = st.map(([a, n, t, c]) => `<li><a href="${a}.html"><span>${n}</span><span class="${c}">${t}</span></a></li>`).join("");
  const wait = st.filter(x => x[3] === "wait").length, ok = st.filter(x => x[3] === "ok").length;
  $("s-head").textContent = !common ? "（未設定）" : wait ? `（あと${wait}個のアプリを開く）` : ok === st.length ? "（✓ 全部そろっています）" : `（${ok} / ${st.length}）`;
  $("s-again").hidden = !common || st.every(x => x[3] !== "");
}
function apply(code) {
  for (const [app] of SYNC_APPS) {
    const old = get(app + "-sync-code");
    if (old === code) continue;
    // 前の切り替えがまだ済んでいなければ、実際につながっていた一番前のコードを残す
    if (old && !get(app + "-sync-prev")) localStorage.setItem(app + "-sync-prev", old);
    localStorage.setItem(app + "-sync-code", code);
    localStorage.setItem(app + "-sync-pending", "1");
  }
  localStorage.setItem(COMMON_KEY, code);
  changing = false;
  $("s-code").value = "";
  render();
}
const NEXT = "下の一覧のアプリを1つずつ開き、3秒ほど待ってからここに戻ってください。「✓ 共通コード」になれば切り替え済みです。";

$("s-use").addEventListener("click", () => {
  const code = $("s-code").value.trim();
  if (code.length < MIN_LEN) { say(`コードは${MIN_LEN}文字以上にしてください。全部のアプリを開ける鍵なので、短いと危険です。`, true); return; }
  if (/\s/.test(code)) { say("コードの途中に空白が入っています。", true); return; }
  apply(code);
  say("入れました。" + NEXT);
});
$("s-new").addEventListener("click", () => {
  if (!confirm("新しい共通コードを作ります。\n\nもう1台ですでに作っている場合は「キャンセル」を押して、そのコードを入れてください。")) return;
  const chars = "abcdefghijkmnpqrstuvwxyz23456789"; // 見間違えやすい l / o / 0 / 1 を除く
  apply([...crypto.getRandomValues(new Uint32Array(20))].map(v => chars[v % chars.length]).join(""));
  $("s-show").type = "text"; $("s-eye").textContent = "隠す";
  say("作りました。コードを控えて、もう1台にも入れてください。" + NEXT);
});
$("s-eye").addEventListener("click", () => {
  const show = $("s-show").type === "password";
  $("s-show").type = show ? "text" : "password";
  $("s-eye").textContent = show ? "隠す" : "表示";
});
$("s-copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(get(COMMON_KEY)); say("コピーしました。"); }
  catch (e) { $("s-show").type = "text"; $("s-eye").textContent = "隠す"; $("s-show").select(); say("自動でコピーできませんでした。上のコードを選んでコピーしてください。", true); }
});
$("s-change").addEventListener("click", () => { changing = true; say(""); render(); $("s-code").focus(); });
$("s-again").addEventListener("click", () => { apply(get(COMMON_KEY)); say("そろえました。" + NEXT); });

/* 全アプリの控え。同期コードは入れない */
$("s-backup").addEventListener("click", () => {
  const out = {};
  for (const [app] of SYNC_APPS) { try { const v = JSON.parse(get(app + "-log-v1") || "null"); if (v) out[app] = v; } catch (e) { out[app] = get(app + "-log-v1"); } }
  if (!Object.keys(out).length) { say("この端末には、まだデータがありません。", true); return; }
  const d = new Date(), a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: "application/json" }));
  a.download = `lifelog-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  say(`${Object.keys(out).length}個のアプリの控えを保存しました。`);
});

window.addEventListener("pageshow", render); // アプリから「戻る」で帰ってきたときも、状態を出し直す
window.addEventListener("storage", render);
render();
