// 端末間同期モジュール（Firebase Firestore）— 複数アプリ共通
//
// 各アプリの index.html で、このモジュールを読み込む前に
//   <script>window.SYNC_APP = "kintore";</script>
// のようにアプリ名を指定する（未指定なら "kintore"）。
//
// アプリ名ごとに保存キー・Firestoreコレクション・イベント名が分かれるので、
// 同じ仕組みを筋トレ／習慣／お金…と使い回せる。
//
// データが「レコードの配列」ではなく「1つのオブジェクト」のアプリ（例: もしもシート）は
//   <script>window.SYNC_MODE = "replace";</script>
// も指定する。既定（未指定）は筋トレ／お金と同じ「配列を和集合でマージ」。
// "replace" を指定すると「新しい方で丸ごと置き換え、確認ダイアログを出す」動作になる。
// 未指定のアプリの挙動は一切変えていない。
//
// データ本体は localStorage["<app>-log-v1"] が唯一の出所。各アプリの app.js とはイベントで連携する:
//   - app.js は保存時に "<app>:changed" を dispatch する
//   - このモジュールはリモート反映時に "<app>:remote" を dispatch する（app.js が再描画）

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, doc, getDoc, setDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig as bakedConfig } from "./firebase-config.js";

const APP = window.SYNC_APP || "kintore";
const REPLACE_MODE = window.SYNC_MODE === "replace";
const STORAGE_KEY = `${APP}-log-v1`;
const CODE_KEY = `${APP}-sync-code`;
const DEVICE_KEY = `${APP}-device-id`;
const CFG_KEY = `${APP}-fb-config`;       // UIから貼り付けた設定の保存先
// ホームの「まとめて同期」（index.app.js）が書く。コードを切り替えるとき、前のコードを PREV に、切り替え待ちの印を PENDING に置く
const PREV_KEY = `${APP}-sync-prev`;
const PENDING_KEY = `${APP}-sync-pending`;
const LOCAL_TS_KEY = `${APP}-local-updated-at`; // replaceモードでのみ使う
const BASE_KEY = `${APP}-synced-at`;            // 同上
const CHANGED_EVT = `${APP}:changed`;
const REMOTE_EVT = `${APP}:remote`;

/* -------- ユーティリティ -------- */

function getDeviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}
const deviceId = getDeviceId();

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function loadLocal() {
  if (REPLACE_MODE) {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw == null ? null : JSON.parse(raw);
    } catch { return null; }
  }
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"); } catch { return []; }
}

// replaceモード用: この端末でローカルが最後に変更された時刻
function localUpdatedAt() {
  return Number(localStorage.getItem(LOCAL_TS_KEY) || 0);
}

// replaceモード用: 最後に同期先とそろったときの、同期先の更新時刻（0 = まだ分からない）
function syncedAt() { return Number(localStorage.getItem(BASE_KEY) || 0); }
function setSyncedAt(at) { if (REPLACE_MODE) localStorage.setItem(BASE_KEY, String(at)); }

// replaceモード用: どちらの内容を使うかを選んでもらう。"remote" / "local" / null（決めない）
function chooseSide(local, localAt, remote, remoteAt) {
  const line = (v, at) => (typeof window.SYNC_SUMMARY === "function" ? window.SYNC_SUMMARY(v) + "\n" : "") +
    "最後の変更: " + (at ? new Date(at).toLocaleString("ja-JP") : "不明");
  const both = "【同期先】\n" + line(remote, remoteAt) + "\n\n【この端末】\n" + line(local, localAt);
  if (confirm("同期先とこの端末で、内容が違います。\n\n" + both + "\n\nOK → 同期先の内容を使う（この端末の内容は消えます）\nキャンセル → 次の確認へ")) return "remote";
  if (confirm("では、この端末の内容を使いますか？\n\n" + both + "\n\nOK → この端末の内容を使う（同期先の内容は消えます）\nキャンセル → 何も変えない")) return "local";
  return null;
}

function recordFingerprint(r) {
  // アプリ側が指紋関数を指定していればそれを使う（未指定なら従来どおり筋トレ用）
  if (typeof window.SYNC_FINGERPRINT === "function") return window.SYNC_FINGERPRINT(r);
  const sets = (r.sets || []).map(s => `${s.weight}x${s.reps}`).join("|");
  return `${r.date} ${r.exercise} ${sets}`;
}

// ローカルとリモートを「和集合」で統合（同期の初回リンク時に、どちらのデータも失わないため）
// アプリが window.SYNC_NEWER（記録 → 更新時刻）を指定しているときは、同じ記録なら新しい方を残す。
// 未指定のアプリは従来どおり a（この端末）が勝つ。
function unionRecords(a, b) {
  if (typeof window.SYNC_NEWER === "function") {
    const best = new Map();
    for (const r of [...a, ...b]) {
      const fp = recordFingerprint(r), cur = best.get(fp);
      if (!cur || window.SYNC_NEWER(r) > window.SYNC_NEWER(cur)) best.set(fp, r);
    }
    return [...best.values()];
  }
  const seen = new Set();
  const out = [];
  for (const r of [...a, ...b]) {
    const fp = recordFingerprint(r);
    if (seen.has(fp)) continue;
    seen.add(fp);
    out.push(r);
  }
  return out;
}

// Firestore は「配列の中の配列」を保存できない（setDoc が invalid-argument で失敗する）。
// そういう記録を持つアプリは window.SYNC_ENCODE / SYNC_DECODE（記録 → 記録）を指定し、
// 送る直前と受け取った直後にだけ形を変える。未指定のアプリは何も変わらない。
const toRemote = list => typeof window.SYNC_ENCODE === "function" ? list.map(r => window.SYNC_ENCODE(r)) : list;
const fromRemote = list => typeof window.SYNC_DECODE === "function" ? list.map(r => window.SYNC_DECODE(r)) : list;

function effectiveConfig() {
  const pasted = localStorage.getItem(CFG_KEY);
  if (pasted) {
    try { return JSON.parse(pasted); } catch { /* fallthrough */ }
  }
  return bakedConfig;
}

function isConfigured(cfg) {
  return cfg && typeof cfg.apiKey === "string" &&
    cfg.apiKey && !cfg.apiKey.startsWith("PASTE_") &&
    cfg.projectId && !String(cfg.projectId).startsWith("PASTE_");
}

// 中身が同じかどうかだけを見るための文字列（Firestore は項目の順番を変えて返すので、名前順にそろえる）
function canon(v) {
  return JSON.stringify(v, (_, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
}

/* -------- Firebase 状態 -------- */

let db = null, auth = null, docRef = null, unsub = null;
let pushTimer = null;

function setStatus(text, cls) {
  const el = document.getElementById("sync-status");
  if (el) { el.textContent = text; el.className = "sync-status " + (cls || ""); }
}

async function ensureFirebase() {
  if (db) return true;
  const cfg = effectiveConfig();
  if (!isConfigured(cfg)) return false;
  const app = initializeApp(cfg);
  auth = getAuth(app);
  db = getFirestore(app);
  await signInAnonymously(auth);
  return true;
}

function schedulePush() {
  if (!docRef) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushNow, 800); // 連続変更をまとめて送る
}

async function pushNow() {
  if (!docRef) return;
  try {
    const at = Date.now();
    const body = REPLACE_MODE
      ? { payload: loadLocal(), updatedAt: at, updatedBy: deviceId }
      : { records: toRemote(loadLocal()), updatedAt: at, updatedBy: deviceId };
    await setDoc(docRef, body);
    setSyncedAt(at);
    setStatus("✅ 同期オン｜保存しました " + new Date().toLocaleTimeString("ja-JP"), "ok");
  } catch (e) {
    setStatus("⚠️ 同期エラー: " + (e.code || e.message), "err");
  }
}

// コードにつなぐ。戻り値は true（つながった）／ false（失敗）／ "refused"（置き換えの確認で「いいえ」）。
// 取り込みが終わるまで docRef を入れない。先に入れると、その間の保存が、まだ取り込んでいない相手の内容を上書きしてしまう
async function connect(code) {
  if (unsub) { unsub(); unsub = null; }
  docRef = null;
  if (code.length < 4) { setStatus("同期コードは4文字以上にしてください", "err"); return false; }
  setStatus("接続中…", "");
  try {
    if (!(await ensureFirebase())) { setStatus("Firebase設定が未登録です", "err"); return false; }
    const id = await sha256Hex(APP + ":" + code);
    const ref = doc(db, APP, id);

    const snap = await getDoc(ref);
    const local = loadLocal();
    let synced = localStorage.getItem(STORAGE_KEY); // ここまでは相手と合っている、という内容

    if (REPLACE_MODE) {
      // 1つのオブジェクトなので混ぜ合わせはできない。どちらか一方だけが変わったと分かるときは黙ってそろえ、
      // 両方変わった・どちらが正しいか分からないときは本人に選んでもらう（更新時刻だけで決めると、
      // 中身の無い端末で画面を閉じただけの「新しい」内容が、同期先を黙って上書きしてしまう）。
      const data = snap.exists() ? snap.data() : {};
      const remote = data.payload == null ? null : data.payload;
      const remoteAt = data.updatedAt || 0, base = syncedAt();
      let use = null;
      if (remote === null) use = local === null ? null : "local";
      else if (canon(local) === canon(remote)) setSyncedAt(remoteAt);
      else if (local === null) use = "remote";
      else if (base && remoteAt === base && localUpdatedAt() > base) use = "local";   // この端末だけが変わった
      else if (base && remoteAt > base && localUpdatedAt() <= base) use = "remote";   // 同期先だけが変わった
      else {
        use = chooseSide(local, localUpdatedAt(), remote, remoteAt);
        if (!use) { setStatus("どちらの内容を使うか決まっていません。この画面を開き直すと、もう一度選べます（内容は変えていません）", "err"); return "refused"; }
      }
      if (use === "remote") {
        synced = JSON.stringify(remote);
        localStorage.setItem(STORAGE_KEY, synced);
        localStorage.setItem(LOCAL_TS_KEY, String(remoteAt));
        setSyncedAt(remoteAt);
        window.dispatchEvent(new CustomEvent(REMOTE_EVT));
      } else if (use === "local") {
        const at = Date.now();
        await setDoc(ref, { payload: local, updatedAt: at, updatedBy: deviceId });
        setSyncedAt(at);
      }
    } else {
      // 初回リンク: リモートとローカルを和集合で統合してから購読開始
      if (snap.exists()) {
        const remote = fromRemote(snap.data().records || []);
        const merged = unionRecords(local, remote);
        synced = JSON.stringify(merged);
        localStorage.setItem(STORAGE_KEY, synced);
        window.dispatchEvent(new CustomEvent(REMOTE_EVT));
        await setDoc(ref, { records: toRemote(merged), updatedAt: Date.now(), updatedBy: deviceId });
      } else {
        await setDoc(ref, { records: toRemote(local), updatedAt: Date.now(), updatedBy: deviceId });
      }
    }

    docRef = ref;
    if (localStorage.getItem(STORAGE_KEY) !== synced) schedulePush(); // つないでいる間に保存された分を送る
    unsub = onSnapshot(ref, snap2 => {
      if (!snap2.exists()) return;
      const data = snap2.data();
      if (data.updatedBy === deviceId) return; // 自分の書き込みは無視（ループ防止）
      if (REPLACE_MODE) {
        if (data.payload === undefined) return;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data.payload));
        localStorage.setItem(LOCAL_TS_KEY, String(data.updatedAt || Date.now()));
        setSyncedAt(data.updatedAt || 0);
      } else {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(fromRemote(data.records || [])));
      }
      window.dispatchEvent(new CustomEvent(REMOTE_EVT));
      setStatus("✅ 同期オン｜他の端末から更新を受信 " + new Date().toLocaleTimeString("ja-JP"), "ok");
    }, err => setStatus("⚠️ 同期エラー: " + (err.code || err.message), "err"));

    setStatus("✅ 同期オン（コード: " + code + "）｜この端末は同期されています", "ok");
    updateButtons(true);
    return true;
  } catch (e) {
    setStatus("接続失敗: " + (e.code || e.message), "err");
    return false;
  }
}

// 同期を始める。コードを切り替えた直後なら、先に前のコードで最新の内容を受け取ってから、新しいコードへ移る
let starting = false, refused = false;
async function start(code) {
  if (starting) return;
  code = (code || "").trim();
  starting = true;
  try {
    const prev = localStorage.getItem(PREV_KEY);
    if (prev && prev !== code && (await connect(prev)) === false) return; // 前の内容を受け取れないうちは移らない（次に開いたときにやり直す）
    const ok = await connect(code);
    refused = ok === "refused";
    if (ok !== true) return;
    localStorage.setItem(CODE_KEY, code);
    localStorage.removeItem(PREV_KEY);
    localStorage.removeItem(PENDING_KEY);
  } finally { starting = false; }
}

function disconnect() {
  if (unsub) { unsub(); unsub = null; }
  docRef = null;
  for (const k of [CODE_KEY, PREV_KEY, PENDING_KEY]) localStorage.removeItem(k);
  setStatus("未接続", "");
  updateButtons(false);
}

function updateButtons(connected) {
  const conn = document.getElementById("sync-connect");
  const disc = document.getElementById("sync-disconnect");
  const input = document.getElementById("sync-code");
  if (conn) conn.hidden = connected;
  if (disc) disc.hidden = !connected;
  if (input) input.disabled = connected;
}

/* -------- 画面初期化 -------- */

function initUI() {
  const cfg = effectiveConfig();
  const configured = isConfigured(cfg);

  const cfgBox = document.getElementById("sync-config-box");
  const cfgArea = document.getElementById("sync-config-input");
  const cfgSave = document.getElementById("sync-config-save");
  // 設定済みなら貼り付け欄は隠す（未設定のときだけ表示）
  if (cfgBox) cfgBox.hidden = configured;

  if (cfgSave) cfgSave.addEventListener("click", () => {
    try {
      const raw = cfgArea.value.trim();
      // "firebaseConfig = {...}" でも "{...}" でも受け付ける
      const jsonStart = raw.indexOf("{");
      const obj = JSON.parse(raw.slice(jsonStart).replace(/;\s*$/, "").replace(/(\w+):/g, '"$1":').replace(/'/g, '"'));
      if (!obj.apiKey || !obj.projectId) throw new Error("apiKey / projectId がありません");
      localStorage.setItem(CFG_KEY, JSON.stringify(obj));
      setStatus("設定を保存しました。同期コードを入れて開始してください", "ok");
      if (cfgBox) cfgBox.hidden = true;
      db = null; // 再初期化させる
    } catch (e) {
      setStatus("設定の読み取りに失敗: " + e.message, "err");
    }
  });

  const conn = document.getElementById("sync-connect");
  const disc = document.getElementById("sync-disconnect");
  if (conn) conn.addEventListener("click", () => start(document.getElementById("sync-code").value));
  if (disc) disc.addEventListener("click", disconnect);

  // ローカル変更 → Push
  window.addEventListener(CHANGED_EVT, () => {
    // replaceモードは「新しい方」の判定にこの時刻を使うので、Pushの前に必ず記録する
    if (REPLACE_MODE) localStorage.setItem(LOCAL_TS_KEY, String(Math.max(Date.now(), syncedAt() + 1)));
    schedulePush();
    // 圏外で開いてつながっていないときは、保存を機につなぎ直す（取り込んでから送る）
    const code = localStorage.getItem(CODE_KEY);
    if (!docRef && code && !REPLACE_MODE && !refused) start(code);
  });

  // 保存済みコードがあれば自動再接続
  const saved = localStorage.getItem(CODE_KEY);
  if (saved) {
    document.getElementById("sync-code").value = saved;
    start(saved);
  } else {
    setStatus(configured ? "未接続" : "Firebase設定が未登録です", configured ? "" : "err");
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initUI);
} else {
  initUI();
}
