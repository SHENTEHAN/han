"use strict";

// ═══════════════════════ 共用工具 ═══════════════════════

const $view = document.getElementById("view");
const state = {
  tab: "scan",
  status: null,
  categories: [],
  month: null,          // "2026-11"，帳本與報表共用
  cards: [],            // 掃描後等待確認的發票
  manual: { kind: "expense", category: null, newCategory: false },
  live: null,           // 即時掃描狀態
  editingFixed: null,   // 正在編輯的固定支出（null = 沒有）
  confirmDelete: null,  // 兩段式刪除的目標
};
let cardSeq = 0;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => (n == null || n === "" ? "—" : Number(n).toLocaleString("zh-TW", { maximumFractionDigits: 2 }));
const todayStr = () => toDateStr(new Date());
function toDateStr(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
const monthLabel = (m) => { const [y, mm] = m.split("-"); return `${y} 年 ${Number(mm)} 月`; };
function shiftMonth(m, delta) { const [y, mm] = m.split("-").map(Number); const d = new Date(y, mm - 1 + delta, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; }

async function api(method, url, body, isForm) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    if (isForm) opts.body = body;
    else { opts.body = JSON.stringify(body); opts.headers["Content-Type"] = "application/json"; }
  }
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) {
    const err = new Error(data?.error || data?.errors?.join("、") || data?.detail || data?.title || `連線錯誤（${res.status}）`);
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg, ms = 2600) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// 期別工具：key = 民國年 3 碼 + 末月 2 碼，例如 11512
function periodFromDate(d) { const m = d.getMonth() + 1; const end = m % 2 === 0 ? m : m + 1; return `${String(d.getFullYear() - 1911).padStart(3, "0")}${String(end).padStart(2, "0")}`; }
function periodDisplay(key) { if (!key) return "未知期別"; const y = Number(key.slice(0, 3)); const e = Number(key.slice(3)); return `${y}年${String(e - 1).padStart(2, "0")}-${String(e).padStart(2, "0")}月`; }
function prevPeriod(key) { let y = Number(key.slice(0, 3)); let e = Number(key.slice(3)) - 2; if (e < 2) { e = 12; y -= 1; } return `${String(y).padStart(3, "0")}${String(e).padStart(2, "0")}`; }
function drawDate(key) { const y = Number(key.slice(0, 3)) + 1911; const e = Number(key.slice(3)); return new Date(y, e, 25); } // 末月的下個月 25 日
function periodList(n = 8) { const list = []; let k = periodFromDate(new Date()); for (let i = 0; i < n; i++) { list.push(k); k = prevPeriod(k); } return list; }
function latestDrawnPeriod() { let k = periodFromDate(new Date()); const now = new Date(); while (drawDate(k) > now) k = prevPeriod(k); return k; }

const expenseCategories = () => state.categories.filter((c) => !c.isIncome).map((c) => c.name);
const incomeCategories = () => state.categories.filter((c) => c.isIncome).map((c) => c.name);
async function loadCategories() { state.categories = await api("GET", "/api/categories"); }

const sourceLabel = { invoice: "發票", fixed: "固定", manual: "手動", lottery: "中獎" };
const ruleLabel = { UserItemRule: "依你之前的選擇", UserStoreRule: "依你之前對這間店的選擇", Keyword: "依品名關鍵字", Industry: "依店家行業別", Llm: "AI 推測", None: "" };

// ═══════════════════════ 分頁切換 ═══════════════════════

const views = { scan: renderScan, ledger: renderLedger, lottery: renderLottery, fixed: renderFixed, report: renderReport };

function setTab(tab) {
  if (state.live && tab !== "scan") stopLive();
  state.tab = tab;
  state.confirmDelete = null;
  try { localStorage.setItem("tab", tab); } catch { /* 不能存沒關係 */ }
  document.querySelectorAll(".tab").forEach((b) => b.setAttribute("aria-current", b.dataset.tab === tab ? "page" : "false"));
  render();
  window.scrollTo({ top: 0 });
}

async function render() {
  try { await views[state.tab](); }
  catch (e) { $view.innerHTML = `<div class="notice error">${esc(e.message)}</div>`; }
}

document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

// 用事件代理處理畫面上的按鈕：data-action="名稱"
const actions = {};
$view.addEventListener("click", (e) => {
  const el = e.target.closest("[data-action]");
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.action];
  if (fn) { e.preventDefault(); fn(el, e); }
});
$view.addEventListener("change", (e) => {
  const el = e.target.closest("[data-change]");
  if (el && actions[el.dataset.change]) actions[el.dataset.change](el, e);
});
$view.addEventListener("submit", (e) => {
  const form = e.target.closest("form[data-submit]");
  if (form) { e.preventDefault(); actions[form.dataset.submit]?.(form, e); }
});

// ═══════════════════════ 掃描 ═══════════════════════

async function renderScan() {
  const liveSupported = !!(navigator.mediaDevices?.getUserMedia) && window.isSecureContext;
  refreshNotices(); // 通知改到右上角的按鈕，這裡只更新數字
  await refreshStatus(); // 影像辨識可能剛斷掉或恢復

  $view.innerHTML = `
    ${carrierCardHtml()}
    ${visionNoticeHtml()}
    <section class="card">
      <div class="section-title"><h2>拍發票記帳</h2><span class="muted small">電子・收銀機・手開發票</span></div>
      <div class="scan-actions">
        <label class="btn primary big">
          <svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>
          拍照
          <input id="file-camera" type="file" accept="image/*" capture="environment" hidden>
        </label>
        <label class="btn">
          <svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 16l5-5 4 4 3-3 4 4"/></svg>
          從相簿匯入
          <input id="file-album" type="file" accept="image/*" multiple hidden>
        </label>
        <button class="btn" data-action="toggleLive" ${liveSupported ? "" : "disabled"}>
          <svg viewBox="0 0 24 24"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3"/></svg>
          ${state.live ? "停止掃描" : "即時掃描"}
        </button>
      </div>
      ${liveSupported ? "" : `<p class="muted small">即時掃描需要 HTTPS 連線；目前可以用「拍照」或「從相簿匯入」。</p>`}
      ${state.status?.llm ? `<p class="muted small ai-hint">沒有 QR Code 或手寫的發票，會由 AI 看照片幫忙讀號碼、金額和判斷分類。</p>` : ""}
      <div id="live-slot"></div>
      <div id="cards" class="scan-results">${state.cards.map(cardHtml).join("")}</div>
    </section>
    ${manualCardHtml()}
  `;

  for (const id of ["file-camera", "file-album"]) {
    document.getElementById(id).addEventListener("change", (e) => {
      const files = [...e.target.files];
      e.target.value = ""; // 清掉選擇，同一張照片再選一次也會觸發
      handleFiles(files);
    });
  }
  if (state.live) attachLiveView();
}

// ── 手動記帳：沒有發票的支出（夜市、早餐店）或收入 ──
// 掃描頁和帳本頁都直接顯示欄位，跟拍發票記帳一樣，填完按「記下來」就好。
function manualCardHtml() {
  const m = state.manual;
  const cats = m.kind === "income" ? incomeCategories() : expenseCategories();
  return `
    <section class="card manual-entry" id="manual-card">
      <div class="section-title"><h2>手動記帳</h2><span class="muted small">夜市・早餐店・轉帳・收入</span></div>
      <form class="stack" data-submit="saveManual">
        <div class="segmented" role="group" aria-label="收支">
          <button type="button" data-action="manualKind" data-kind="expense" aria-pressed="${m.kind === "expense"}">支出</button>
          <button type="button" data-action="manualKind" data-kind="income" aria-pressed="${m.kind === "income"}">收入</button>
        </div>
        <label class="field">金額
          <span class="amount-input"><span aria-hidden="true">$</span><input type="number" name="amount" id="manual-amount" min="1" step="1" inputmode="numeric" required placeholder="0"></span>
        </label>
        <div class="stack" style="gap:6px">
          <span class="small muted">分類</span>
          <div class="cat-picker" role="group" aria-label="分類">
            ${cats.map((c) => `<button type="button" class="cat-btn" aria-pressed="${c === m.category}" data-action="manualCat" data-cat="${esc(c)}">${esc(c)}</button>`).join("")}
            <button type="button" class="cat-btn add" aria-pressed="${m.newCategory}" data-action="manualNewCat">＋ 自行輸入</button>
          </div>
          ${m.newCategory ? `<input class="inline" name="newCategory" id="manual-new-category" placeholder="新分類名稱，例如：寵物" aria-label="新分類名稱">` : ""}
        </div>
        <div class="grid-2">
          <label class="field">日期<input type="date" name="date" value="${todayStr()}" required></label>
          <label class="field">備註<input name="note" placeholder="例如：夜市雞排"></label>
        </div>
        <button class="btn primary big-submit" type="submit">記下來</button>
      </form>
    </section>`;
}

function rerenderManual() {
  const card = document.querySelector(".manual-entry");
  if (!card) return;
  // 保留已輸入的內容
  const keep = {};
  card.querySelectorAll("input[name]").forEach((i) => (keep[i.name] = i.value));
  card.outerHTML = manualCardHtml();
  const fresh = document.querySelector(".manual-entry");
  fresh.querySelectorAll("input[name]").forEach((i) => { if (keep[i.name] !== undefined && keep[i.name] !== "") i.value = keep[i.name]; });
  return fresh;
}

actions.manualKind = (el) => {
  state.manual.kind = el.dataset.kind;
  state.manual.category = null;
  state.manual.newCategory = false;
  rerenderManual();
};
actions.manualCat = (el) => {
  state.manual.category = el.dataset.cat;
  state.manual.newCategory = false;
  rerenderManual();
};
actions.manualNewCat = () => {
  state.manual.category = null;
  state.manual.newCategory = true;
  rerenderManual();
  document.getElementById("manual-new-category")?.focus();
};
actions.saveManual = async (form) => {
  const f = new FormData(form);
  const m = state.manual;
  const category = m.newCategory ? String(f.get("newCategory") || "").trim() : m.category;
  const amount = Number(f.get("amount"));
  if (!(amount > 0)) { toast("請輸入金額"); return; }
  if (!category) { toast(m.newCategory ? "請輸入新分類名稱" : "請選一個分類"); return; }
  try {
    await api("POST", "/api/transactions", { date: f.get("date"), kind: m.kind, amount, category, note: f.get("note") || null });
    await loadCategories();
    toast(`已記${m.kind === "income" ? "收入" : "支出"}：${category} ${money(amount)} 元`);
    state.manual = { kind: m.kind, category: null, newCategory: false };
    render();
  } catch (e) { toast(e.message); }
};

// 照片太大時先在手機端縮小，上傳比較快
async function shrink(file, maxSide = 2000) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    // 小張的 JPEG／PNG 直接上傳；其他格式（例如 iPhone 的 HEIC）一律轉成 JPEG，電腦端才讀得到
    if (scale === 1 && file.size < 2.5e6 && /^image\/(jpeg|png)$/.test(file.type)) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return await new Promise((ok) => canvas.toBlob((b) => ok(b || file), "image/jpeg", 0.9));
  } catch { return file; }
}

async function handleFiles(fileList) {
  const files = [...(fileList || [])];
  for (const file of files) {
    const card = { id: ++cardSeq, status: "loading", fileName: file.name };
    state.cards.unshift(card);
    renderCards();
    try {
      const blob = await shrink(file);
      await recognizeInto(card, blob);
    } catch (e) {
      card.status = "error"; card.error = e.message;
    }
    renderCards();
  }
}

async function recognize(blob, useAi = true) {
  const form = new FormData();
  form.append("photo", blob, "invoice.jpg");
  return api("POST", `/api/recognize${useAi ? "" : "?ai=false"}`, form, true);
}

async function recognizeInto(card, blob, useAi = true) {
  const r = await recognize(blob, useAi);
  card.result = r;
  card.status = "ready";
  const inv = r.invoice;
  card.form = {
    type: inv.type === "Unknown" ? "CashRegister" : inv.type,
    number: inv.number || "",
    periodKey: inv.period?.key || "",
    date: inv.date || todayStr(),
    total: inv.total ?? "",
    sellerTaxId: inv.sellerTaxId,
    randomCode: inv.randomCode,
    items: inv.items,
    lines: r.lines.map((l) => ({ name: l.name, amount: l.amount, category: l.category, suggested: l.category, source: l.source, reason: l.reason })),
    rememberStore: !!inv.sellerTaxId,
    force: false,
  };
  if (!card.form.periodKey && card.form.date) card.form.periodKey = periodFromDate(new Date(card.form.date + "T00:00"));
}

function renderCards() {
  const box = document.getElementById("cards");
  if (box) box.innerHTML = state.cards.map(cardHtml).join("");
}

function cardHtml(card) {
  if (card.status === "loading") return `<div class="scan-result"><div class="row"><div class="spinner"></div><span>辨識中…${state.status?.llm ? `<span class="muted small">（需要 AI 判讀時約多等幾秒）</span>` : ""}</span></div></div>`;
  if (card.status === "error") return `<div class="scan-result"><div class="notice error">辨識失敗：${esc(card.error)}</div><div class="confirm-bar"><button class="btn small" data-action="dismissCard" data-id="${card.id}">關閉</button></div></div>`;
  if (card.status === "saved") return `<div class="scan-result"><div class="notice good">✔ ${esc(card.savedMessage)}</div>${card.lotteryMessage ? `<div class="notice gold">${esc(card.lotteryMessage)}</div>` : ""}<div class="confirm-bar"><button class="btn small" data-action="dismissCard" data-id="${card.id}">完成</button></div></div>`;

  const r = card.result, inv = r.invoice, f = card.form;
  const periods = [...new Set([f.periodKey, ...periodList(8)].filter(Boolean))];
  const cats = expenseCategories();
  const singleLine = f.lines.length === 1;
  const warnings = [...inv.warnings];
  if (!r.found) warnings.unshift("沒有辨識到發票資料，請手動輸入號碼和金額");

  return `
  <div class="scan-result" data-card="${card.id}">
    <div class="invoice-head">
      <div class="stack" style="gap:4px">
        <span class="row" style="gap:6px"><span class="type-chip">${esc(inv.typeName)}${r.engine === "mock" ? "・示範資料" : ""}</span>${r.aiFields?.length ? `<span class="type-chip ai">AI 判讀：${esc(r.aiFields.join("、"))}</span>` : ""}</span>
        <span class="invoice-number">${esc(f.number ? f.number.replace(/^([A-Z]{2})(\d{8})$/, "$1-$2") : "號碼待輸入")}</span>
        ${inv.storeName || inv.sellerTaxId ? `<span class="muted small">${esc(inv.storeName || "")} ${inv.sellerTaxId ? `統編 ${esc(inv.sellerTaxId)}` : ""}</span>` : ""}
      </div>
      <button class="btn small ghost" data-action="dismissCard" data-id="${card.id}" aria-label="取消這張">取消</button>
    </div>

    ${r.duplicate ? `<div class="notice error">這張發票已經記過了</div>` : ""}
    ${r.fixedMatch ? `<div class="notice warn">這筆金額和固定支出「${esc(r.fixedMatch)}」相同，可能已經記過</div>` : ""}
    ${warnings.length ? `<div class="notice warn"><ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>` : ""}

    <div class="grid-2">
      <label class="field">發票號碼<input class="num" value="${esc(f.number)}" maxlength="11" autocapitalize="characters" placeholder="AB12345678" data-card-field="number" data-id="${card.id}"></label>
      <label class="field">期別
        <select data-card-field="periodKey" data-id="${card.id}">${periods.map((p) => `<option value="${p}" ${p === f.periodKey ? "selected" : ""}>${periodDisplay(p)}</option>`).join("")}</select>
      </label>
      <label class="field">日期<input type="date" value="${esc(f.date)}" data-card-field="date" data-id="${card.id}"></label>
      <label class="field">總金額<input class="num" type="number" min="1" step="1" inputmode="numeric" value="${esc(f.total)}" placeholder="請輸入" data-card-field="total" data-id="${card.id}"></label>
    </div>

    <div class="stack">
      <h3>分類${f.lines.length > 1 ? `（依品項拆開記）` : ""}</h3>
      <div class="lines">
        ${f.lines.map((l, i) => `
          <div class="line ${l.category ? "" : "unset"}">
            <span class="name">${esc(l.name)}</span>
            <span class="amount">${money(singleLine ? f.total || l.amount : l.amount)} 元</span>
            <div class="cat-picker" role="group" aria-label="${esc(l.name)}的分類">
              ${[...new Set([...cats, ...(l.category && !cats.includes(l.category) ? [l.category] : [])])].map((c) => `<button type="button" class="cat-btn" aria-pressed="${c === l.category}" data-action="pickCat" data-id="${card.id}" data-line="${i}" data-cat="${esc(c)}">${esc(c)}</button>`).join("")}
              <button type="button" class="cat-btn add" data-action="newCat" data-id="${card.id}" data-line="${i}">＋ 自行輸入</button>
            </div>
            ${l.category ? (l.category === l.suggested && ruleLabel[l.source] ? `<span class="source-note ${l.source === "Llm" ? "ai" : ""}">自動分類：${ruleLabel[l.source]}${l.reason ? `：${esc(l.reason)}` : ""}</span>` : "") : `<span class="source-note">判斷不出來，請選一個分類或自行輸入</span>`}
          </div>`).join("")}
      </div>
    </div>

    ${f.sellerTaxId ? `<label class="check"><input type="checkbox" ${f.rememberStore ? "checked" : ""} data-card-field="rememberStore" data-id="${card.id}"> 記住這間店的分類，下次自動套用</label>` : ""}
    ${card.saveError ? `<div class="notice error">${esc(card.saveError)}</div>` : ""}
    <div class="confirm-bar">
      ${card.needsForce ? `<button class="btn" data-action="saveCard" data-id="${card.id}" data-force="1">仍要記帳</button>` : ""}
      <button class="btn primary" data-action="saveCard" data-id="${card.id}" ${r.duplicate ? "disabled" : ""}>確認記帳</button>
    </div>
  </div>`;
}

const findCard = (id) => state.cards.find((c) => c.id === Number(id));

$view.addEventListener("input", (e) => {
  const el = e.target.closest("[data-card-field]");
  if (!el) return;
  const card = findCard(el.dataset.id);
  if (!card?.form) return;
  const key = el.dataset.cardField;
  if (key === "rememberStore") card.form.rememberStore = el.checked;
  else if (key === "total") card.form.total = el.value === "" ? "" : Number(el.value);
  else if (key === "number") card.form.number = el.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  else card.form[key] = el.value;
  if (key === "date" && el.value) card.form.periodKey = periodFromDate(new Date(el.value + "T00:00"));
});
$view.addEventListener("change", (e) => {
  const el = e.target.closest("[data-card-field]");
  if (el && ["periodKey", "date", "rememberStore"].includes(el.dataset.cardField)) renderCards();
});

actions.dismissCard = (el) => { state.cards = state.cards.filter((c) => c.id !== Number(el.dataset.id)); renderCards(); };
actions.pickCat = (el) => {
  const card = findCard(el.dataset.id);
  card.form.lines[Number(el.dataset.line)].category = el.dataset.cat;
  renderCards();
};
actions.newCat = (el) => {
  const card = findCard(el.dataset.id);
  const line = card.form.lines[Number(el.dataset.line)];
  const picker = el.parentElement;
  picker.innerHTML = `
    <input class="inline" placeholder="新分類名稱，例如：寵物" aria-label="新分類名稱" style="flex:1;min-width:10em">
    <button type="button" class="btn small primary">加入</button>
    <button type="button" class="btn small">取消</button>`;
  const input = picker.querySelector("input");
  input.focus();
  const [ok, cancel] = picker.querySelectorAll("button");
  const commit = () => {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    line.category = name;
    if (!state.categories.some((c) => c.name === name)) state.categories.push({ name, budget: null, isIncome: false });
    renderCards();
  };
  ok.addEventListener("click", commit);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } });
  cancel.addEventListener("click", renderCards);
};

actions.saveCard = async (el) => {
  const card = findCard(el.dataset.id);
  const f = card.form;
  card.saveError = null;
  const total = Number(f.total);
  if (!/^[A-Z]{2}\d{8}$/.test(f.number)) card.saveError = "發票號碼要是 2 個英文字＋8 位數字";
  else if (!(total > 0)) card.saveError = "請輸入總金額";
  else if (f.lines.some((l) => !l.category)) card.saveError = "還有品項沒選分類";
  if (card.saveError) { renderCards(); return; }

  const lines = f.lines.length === 1
    ? [{ category: f.lines[0].category, amount: total, note: f.lines[0].name === "整張發票" ? null : f.lines[0].name }]
    : f.lines.map((l) => ({ category: l.category, amount: l.amount, note: l.name }));
  const learn = {};
  for (const l of f.lines) if (l.name !== "整張發票" && l.name !== "未讀到的品項" && l.category !== l.suggested) learn[l.name] = l.category;

  try {
    const res = await api("POST", "/api/invoices", {
      type: f.type, number: f.number, periodKey: f.periodKey || null, date: f.date, total,
      sellerTaxId: f.sellerTaxId || null, randomCode: f.randomCode || null,
      items: (f.items || []).map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: i.unitPrice })),
      lines, rememberStore: !!f.rememberStore, learnItemCategories: learn, force: el.dataset.force === "1",
    });
    card.status = "saved";
    card.savedMessage = `已記帳：${f.number.replace(/^([A-Z]{2})/, "$1-")} 共 ${money(total)} 元`;
    card.lotteryMessage = res.lottery?.status === "Won" || res.lottery?.status === "WonExpired" ? `🎉 ${res.lottery.message}` : res.lottery?.message;
    await loadCategories();
  } catch (e) {
    card.saveError = e.message;
    card.needsForce = e.status === 409 && /固定支出/.test(e.message);
  }
  renderCards();
};

// ── 即時掃描：每秒拍一張畫面送到電腦辨識，讀到發票就停 ──
actions.toggleLive = async () => {
  if (state.live) { stopLive(); renderScan(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 } }, audio: false });
    state.live = { stream, busy: false, timer: null };
    await renderScan();
    // 鏡頭畫面捲到畫面上方，不用再往下滑
    document.getElementById("live-slot")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    toast("無法開啟鏡頭：" + e.message);
  }
};

function attachLiveView() {
  const slot = document.getElementById("live-slot");
  slot.innerHTML = `
    <div class="live">
      <video playsinline muted autoplay></video>
      <div class="frame"></div>
      <div class="hint" id="live-hint">把發票放進框內，讀到會自動拍下</div>
      <div class="live-controls">
        <button type="button" class="btn" data-action="toggleLive">停止</button>
        <button type="button" class="btn primary" data-action="captureLive">拍下這張</button>
      </div>
    </div>`;
  const video = slot.querySelector("video");
  video.srcObject = state.live.stream;
  clearInterval(state.live.timer);
  state.live.timer = setInterval(() => liveTick(video), 1000);
}

// 擷取目前鏡頭畫面（長邊最多 1600，夠 AI 讀字）
async function grabFrame(video) {
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = video.videoWidth * scale; canvas.height = video.videoHeight * scale;
  canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise((ok) => canvas.toBlob(ok, "image/jpeg", 0.9));
}

// 自動拍下的門檻（實際用發票測過後可以再調）
const LIVE = {
  partialWaitMs: 3000, // 電子發票只讀到一部分時，最多再等幾毫秒等完整的
  minSharpness: 60,    // 清晰度（拉普拉斯變異數）低於這個就算模糊
  maxMotion: 10,       // 和上一格的平均差異（0~255）高於這個就算還在晃
  steadyTicks: 2,      // 傳統發票要連續幾格都清楚、穩定才拍
};

// 在手機上算這一格的清晰度與晃動程度（縮到寬 320 計算，很快）
const statsCanvas = document.createElement("canvas");
function frameStats(video, prevGray) {
  const w = 320, h = Math.max(1, Math.round(w * video.videoHeight / video.videoWidth));
  statsCanvas.width = w; statsCanvas.height = h;
  const g = statsCanvas.getContext("2d", { willReadFrequently: true });
  g.drawImage(video, 0, 0, w, h);
  const px = g.getImageData(0, 0, w, h).data;
  const gray = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) gray[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  // 清晰度：拉普拉斯運算的變異數，邊緣越銳利數值越大
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      sum += lap; sum2 += lap * lap; n++;
    }
  }
  const sharpness = n ? sum2 / n - (sum / n) ** 2 : 0;
  // 晃動：和上一格比較的平均灰階差
  let motion = Infinity;
  if (prevGray && prevGray.length === gray.length) {
    let diff = 0;
    for (let i = 0; i < gray.length; i++) diff += Math.abs(gray[i] - prevGray[i]);
    motion = diff / gray.length;
  }
  return { gray, sharpness, motion };
}

function setLiveHint(text) {
  const hint = document.getElementById("live-hint");
  if (hint) hint.textContent = text;
}

// 每秒一張只做快速檢查（不呼叫 AI），夠完整、夠清楚就拍下並關鏡頭：
// - 電子發票：QR Code 完整讀到馬上拍；只讀到一部分就再等最多 3 秒，等不到用讀最多的那張
// - 傳統／手開發票：整張在畫面裡、找得到紅色號碼，而且連續兩格都清楚、沒晃動才拍
async function liveTick(video) {
  const live = state.live;
  if (!live || live.busy || !video.videoWidth) return;
  live.busy = true;
  try {
    // 先前讀到一部分的電子發票等太久了，就用讀最多的那張
    if (live.best && Date.now() - live.partialSince >= LIVE.partialWaitMs) {
      finishLive(live.best.blob, "QR Code 沒讀完整，用讀到最多的那張…");
      return;
    }
    const stats = frameStats(video, live.prevGray);
    live.prevGray = stats.gray;
    live.lastStats = { sharpness: Math.round(stats.sharpness), motion: Math.round(stats.motion * 10) / 10 }; // 調整門檻時參考
    const blob = await grabFrame(video);
    const r = await recognize(blob, false);
    if (state.live !== live) return; // 等待中已經停止或手動拍下
    const cap = r.capture || { state: "none", score: 0, hint: "把發票放進框內" };

    if (cap.state === "complete") { finishLive(blob, "讀到完整的電子發票，正在整理…"); return; }

    if (cap.state === "partial") {
      live.partialSince ??= Date.now();
      if (!live.best || cap.score > live.best.score) live.best = { blob, score: cap.score };
      live.steady = 0;
      setLiveHint(cap.hint);
      return;
    }

    // 影像辨識暫停：判斷不了畫面裡有沒有發票，不自動拍（避免浪費 AI 額度），等使用者按「拍下這張」
    if (cap.state === "manual") { live.steady = 0; setLiveHint(cap.hint); return; }

    if (cap.state === "candidate") {
      if (stats.sharpness < LIVE.minSharpness) { live.steady = 0; setLiveHint("畫面有點模糊，請對焦或拿遠一點"); return; }
      if (stats.motion > LIVE.maxMotion) { live.steady = 0; setLiveHint("找到發票，請拿穩…"); return; }
      live.steady = (live.steady || 0) + 1;
      if (live.steady >= LIVE.steadyTicks) { finishLive(blob, "拍下了，正在請 AI 判讀…"); return; }
      setLiveHint("找到發票，再拿穩一下…");
      return;
    }

    live.steady = 0;
    setLiveHint(`${cap.hint}，或按「拍下這張」`);
  } catch (e) {
    setLiveHint(e.message);
  } finally {
    if (state.live === live) live.busy = false;
  }
}

// 手動拍下：手寫或沒有 QR Code 的發票，快速檢查讀不到時用
actions.captureLive = async () => {
  const video = document.querySelector("#live-slot video");
  if (!state.live || !video?.videoWidth) return;
  finishLive(await grabFrame(video), "已拍下，正在判讀…");
};

// 關掉鏡頭，把拍下的那一張交給後端完整辨識（含 AI 讀照片與分類），結果顯示在下方
async function finishLive(blob, message) {
  stopLive();
  if (navigator.vibrate) navigator.vibrate(80);
  const card = { id: ++cardSeq, status: "loading" };
  state.cards.unshift(card);
  await renderScan();
  document.getElementById("cards")?.scrollIntoView({ behavior: "smooth", block: "start" });
  toast(message);
  try {
    await recognizeInto(card, blob, true);
  } catch (e) {
    card.status = "error"; card.error = e.message;
  }
  renderCards();
}

function stopLive() {
  if (!state.live) return;
  clearInterval(state.live.timer);
  state.live.stream.getTracks().forEach((t) => t.stop());
  state.live = null;
}

// ═══════════════════════ 帳本 ═══════════════════════

function monthSwitchHtml() {
  return `<div class="month-switch">
    <button class="btn small" data-action="prevMonth" aria-label="上個月">‹</button>
    <strong>${monthLabel(state.month)}</strong>
    <button class="btn small" data-action="nextMonth" aria-label="下個月">›</button>
  </div>`;
}
actions.prevMonth = () => { state.month = shiftMonth(state.month, -1); render(); };
actions.nextMonth = () => { state.month = shiftMonth(state.month, 1); render(); };

async function renderLedger() {
  const tx = await api("GET", `/api/transactions?month=${state.month}`);
  const expense = tx.filter((t) => t.kind === "expense").reduce((s, t) => s + t.amount, 0);
  const income = tx.filter((t) => t.kind === "income").reduce((s, t) => s + t.amount, 0);
  // 點日曆上的某一天，下面的明細只顯示那一天
  const day = state.ledgerDay?.startsWith(state.month) ? state.ledgerDay : null;
  const shown = day ? tx.filter((t) => t.date === day) : tx;
  const groups = {};
  for (const t of shown) (groups[t.date] ||= []).push(t);
  const dayExp = shown.filter((t) => t.kind === "expense").reduce((s, t) => s + t.amount, 0);
  const dayInc = shown.filter((t) => t.kind === "income").reduce((s, t) => s + t.amount, 0);

  $view.innerHTML = `
    <section class="card">
      ${monthSwitchHtml()}
      <div class="summary">
        <div><span>支出</span><b>${money(expense)}</b></div>
        <div><span>收入</span><b>${money(income)}</b></div>
        <div><span>結餘</span><b>${money(income - expense)}</b></div>
      </div>
    </section>
    <section class="card">
      <div class="section-title"><h2>每日支出</h2><span class="muted small">點日期看當天明細</span></div>
      ${calendarHtml(state.month, tx, day)}
    </section>
    ${manualCardHtml()}
    <section class="card" id="ledger-list">
      ${day ? `
      <div class="section-title">
        <h2>${dayLabel(day)}</h2>
        <button class="btn small ghost" data-action="pickDay" data-date="">看整個月</button>
      </div>
      <p class="muted small">支出 $${money(dayExp)}${dayInc ? `・收入 $${money(dayInc)}` : ""}・${shown.length} 筆</p>` : `<h2>收支明細</h2>`}
      ${shown.length === 0 ? `<p class="empty">${day ? "這一天沒有紀錄" : "這個月還沒有紀錄。到「掃描」拍一張發票開始記帳吧！"}</p>` : `
      <div class="list">
        ${Object.entries(groups).map(([date, items]) => `
          <div class="date-group">${esc(date)}</div>
          ${items.map((t) => `
            <div class="list-item">
              <div class="stack" style="gap:2px;min-width:0">
                <span class="title">${esc(t.category)} <span class="chip ${t.source}">${sourceLabel[t.source]}</span></span>
                <span class="sub">${esc([t.note, t.invoiceNumber].filter(Boolean).join("・") || "—")}</span>
              </div>
              <div class="stack" style="gap:2px;align-items:flex-end">
                <span class="value ${t.kind}">${t.kind === "income" ? "+" : "−"}${money(t.amount)}</span>
                ${state.confirmDelete === t.id
                  ? `<button class="btn small danger" data-action="deleteTx" data-id="${t.id}">${t.invoiceId ? "刪除整張發票？" : "確定刪除？"}</button>`
                  : `<button class="btn small ghost" data-action="askDelete" data-id="${t.id}">刪除</button>`}
              </div>
            </div>`).join("")}`).join("")}
      </div>`}
    </section>`;
}
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const dayLabel = (d) => { const [y, m, dd] = d.split("-").map(Number); return `${m} 月 ${dd} 日（${WEEKDAYS[new Date(y, m - 1, dd).getDay()]}）`; };

// 月曆：每一格是當天的支出，顏色越深花越多
function calendarHtml(month, tx, selected) {
  const [y, m] = month.split("-").map(Number);
  const days = daysIn(month), lead = new Date(y, m - 1, 1).getDay(), today = todayStr();
  const spent = {};
  for (const t of tx) if (t.kind === "expense") spent[t.date] = (spent[t.date] || 0) + t.amount;
  const max = Math.max(1, ...Object.values(spent));
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push(`<span class="cal-cell empty"></span>`);
  for (let d = 1; d <= days; d++) {
    const date = `${month}-${String(d).padStart(2, "0")}`;
    const v = spent[date] || 0;
    const level = v ? Math.max(1, Math.ceil((v / max) * 4)) : 0; // 0～4 級
    cells.push(`<button type="button" class="cal-cell lv${level}${date === today ? " today" : ""}${date > today ? " future" : ""}"
      data-action="pickDay" data-date="${date}" aria-pressed="${date === selected}" aria-label="${esc(`${dayLabel(date)} 支出 ${money(v)} 元`)}">
      <span class="cal-day">${d}</span><span class="cal-amt num">${v ? shortMoney(v) : ""}</span>
    </button>`);
  }
  return `<div class="calendar">
    ${WEEKDAYS.map((w) => `<span class="cal-head">${w}</span>`).join("")}
    ${cells.join("")}
  </div>`;
}
actions.pickDay = async (el) => {
  const date = el.dataset.date;
  state.ledgerDay = date && date !== state.ledgerDay ? date : null; // 再點一次同一天 = 取消
  await render();
  // 明細在手動記帳下面，選了日期就直接捲過去
  if (state.ledgerDay) document.getElementById("ledger-list")?.scrollIntoView({ behavior: "smooth", block: "start" });
};

actions.askDelete = (el) => { state.confirmDelete = Number(el.dataset.id); render(); };
actions.deleteTx = async (el) => {
  try { await api("DELETE", `/api/transactions/${el.dataset.id}`); toast("已刪除"); }
  catch (e) { toast(e.message); }
  state.confirmDelete = null;
  render();
};

// ═══════════════════════ 對獎 ═══════════════════════

async function renderLottery() {
  const [rows, numbers, sync] = await Promise.all([
    api("GET", "/api/lottery"), api("GET", "/api/winning-numbers"),
    api("GET", "/api/winning-numbers/sync").catch(() => null),
  ]);
  const syncTime = sync?.lastSuccess ? new Date(sync.lastSuccess).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : null;
  const won = rows.filter((r) => r.status === "Won");
  const sel = state.lotteryPeriod || latestDrawnPeriod();
  const existing = numbers.find((n) => n.period === sel);

  $view.innerHTML = `
    ${won.length ? `<div class="notice gold">🎉 有 ${won.length} 張發票中獎，共 ${money(won.reduce((s, r) => s + r.prizeAmount, 0))} 元，獎金已自動記成收入</div>` : ""}
    <section class="card">
      <h2>發票對獎結果</h2>
      ${rows.length === 0 ? `<p class="empty">還沒有記過發票</p>` : `
      <div class="list">
        ${rows.map((r) => `
          <div class="list-item">
            <div class="stack" style="gap:2px;min-width:0">
              <span class="title num">${esc(r.number)}</span>
              <span class="sub">${esc(r.period)}・${esc(r.date)}・${money(r.total)} 元</span>
              <span class="sub">${esc(r.message)}</span>
            </div>
            <span class="status ${r.status}">${r.status === "Won" || r.status === "WonExpired" ? esc(r.prize) : { NoPrize: "沒中", NotDrawn: "未開獎", WinningNumbersMissing: "缺號碼", InvalidNumber: "號碼錯誤" }[r.status]}</span>
          </div>`).join("")}
      </div>`}
    </section>
    <section class="card">
      <div class="section-title"><h2>中獎號碼</h2><button class="btn small" data-action="syncWinning">立即更新</button></div>
      <p class="muted small" style="margin:0">開獎日（單數月 25 日）下午自動從財政部抓取${syncTime ? `，最近更新：${esc(syncTime)}` : ""}${sync?.nextCheck ? `，下次：${esc(sync.nextCheck.slice(5).replace("-", "/"))}` : ""}。</p>
      ${sync?.error ? `<div class="notice warn">${esc(sync.error)}</div>` : ""}
      ${numbers.length ? `<p class="small" style="margin:0">已取得：${numbers.map((n) => esc(n.periodDisplay)).join("、")}</p>` : ""}
    </section>
    <section class="card">
      <div class="section-title"><h2>手動修改</h2><span class="muted small">補增開六獎，或自動抓取失敗時使用</span></div>
      <form class="stack" data-submit="saveWinning">
        <label class="field">期別
          <select name="period" data-change="pickLotteryPeriod">${periodList(8).map((p) => `<option value="${p}" ${p === sel ? "selected" : ""}>${periodDisplay(p)}${drawDate(p) > new Date() ? "（尚未開獎）" : ""}</option>`).join("")}</select>
        </label>
        <div class="grid-2">
          <label class="field">特別獎（8 碼）<input class="num" name="special" inputmode="numeric" maxlength="8" pattern="\\d{8}" required value="${esc(existing?.special)}"></label>
          <label class="field">特獎（8 碼）<input class="num" name="grand" inputmode="numeric" maxlength="8" pattern="\\d{8}" required value="${esc(existing?.grand)}"></label>
        </div>
        <div class="grid-3">
          ${[0, 1, 2].map((i) => `<label class="field">頭獎 ${i + 1}<input class="num" name="first" inputmode="numeric" maxlength="8" pattern="\\d{8}" ${i === 0 ? "required" : ""} value="${esc(existing?.first?.[i])}"></label>`).join("")}
        </div>
        <label class="field">增開六獎（3 碼，沒有就留空，多組用逗號分開）<input class="num" name="sixth" inputmode="numeric" value="${esc(existing?.additionalSixth?.join(","))}"></label>
        <div class="confirm-bar"><button class="btn primary" type="submit">儲存並對獎</button></div>
      </form>
    </section>`;
}
actions.pickLotteryPeriod = (el) => { state.lotteryPeriod = el.value; renderLottery(); };
actions.syncWinning = async (el) => {
  el.disabled = true; el.textContent = "更新中…";
  try {
    const r = await api("POST", "/api/winning-numbers/sync");
    toast(r.error ? r.error : r.updated.length ? `已更新 ${r.updated.map(periodDisplay).join("、")} 的中獎號碼並重新對獎` : "已是最新的中獎號碼", 3500);
  } catch (e) { toast(e.message); }
  renderLottery();
};
actions.saveWinning = async (form) => {
  const f = new FormData(form);
  const period = f.get("period");
  try {
    await api("PUT", `/api/winning-numbers/${period}`, {
      special: f.get("special"), grand: f.get("grand"),
      first: f.getAll("first").filter(Boolean),
      additionalSixth: String(f.get("sixth") || "").split(/[,，\s]+/).filter(Boolean),
    });
    toast(`已儲存 ${periodDisplay(period)} 中獎號碼`);
    renderLottery();
  } catch (e) { toast(e.message, 4000); }
};

// ═══════════════════════ 固定支出 ═══════════════════════

async function renderFixed() {
  const list = await api("GET", "/api/fixed-expenses");
  const active = list.filter((x) => x.active);
  const total = active.reduce((s, x) => s + x.amount, 0);
  const e = state.editingFixed;

  $view.innerHTML = `
    <section class="card">
      <div class="section-title"><h2>我的每月固定支出</h2><button class="btn small primary" data-action="newFixed">＋ 新增</button></div>
      <p class="muted small">房租、通勤月票、訂閱服務等，設定一次，每月扣款日自動記帳，前一天會提醒。</p>
      ${list.length === 0 ? `<p class="empty">還沒有固定支出</p>` : `
      <div class="list">
        ${list.map((x) => `
          <div class="list-item">
            <div class="stack" style="gap:2px;min-width:0">
              <span class="title">${esc(x.name)} ${x.active ? "" : `<span class="chip">已暫停</span>`}</span>
              <span class="sub">每月 ${x.dayOfMonth} 日｜${esc(x.category)}${x.active && x.nextDueDate ? `｜下次 ${esc(x.nextDueDate)}` : ""}</span>
            </div>
            <div class="stack" style="gap:2px;align-items:flex-end">
              <span class="value">${money(x.amount)} 元</span>
              <div class="row" style="gap:4px">
                <button class="btn small ghost" data-action="editFixed" data-id="${x.id}">編輯</button>
                ${state.confirmDelete === `f${x.id}`
                  ? `<button class="btn small danger" data-action="deleteFixed" data-id="${x.id}">確定刪除？</button>`
                  : `<button class="btn small ghost" data-action="askDeleteFixed" data-id="${x.id}">刪除</button>`}
              </div>
            </div>
          </div>`).join("")}
      </div>
      <div class="row spread"><strong>每月合計</strong><strong class="num" style="color:var(--accent)">${money(total)} 元</strong></div>`}
    </section>
    ${e ? fixedFormHtml(e) : ""}`;
  state.fixedCache = list;
}

function fixedFormHtml(e) {
  const cats = expenseCategories();
  return `
    <section class="card">
      <h2>${e.id ? "編輯固定支出" : "新增固定支出"}</h2>
      <form class="stack" data-submit="saveFixed">
        <label class="field">名稱<input name="name" required value="${esc(e.name)}" placeholder="例如：通勤月票"></label>
        <div class="grid-2">
          <label class="field">金額<input name="amount" type="number" min="1" step="1" inputmode="numeric" required value="${esc(e.amount)}"></label>
          <label class="field">每月幾號扣款<input name="dayOfMonth" type="number" min="1" max="31" required value="${esc(e.dayOfMonth || 1)}"></label>
          <label class="field">分類
            <select name="category">${[...new Set([...cats, e.category].filter(Boolean))].map((c) => `<option ${c === e.category ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
          </label>
          <label class="field">從哪天開始<input name="startDate" type="date" required value="${esc(e.startDate || todayStr())}"></label>
        </div>
        <label class="check"><input type="checkbox" name="active" ${e.active !== false ? "checked" : ""}> 啟用（取消勾選就暫停自動記帳）</label>
        <p class="muted small">29～31 號遇到小月時，會在該月最後一天記帳。開始日期設在過去，會自動補記之前每個月的紀錄。</p>
        <div class="confirm-bar">
          <button class="btn" type="button" data-action="cancelFixed">取消</button>
          <button class="btn primary" type="submit">儲存</button>
        </div>
      </form>
    </section>`;
}
actions.newFixed = () => { state.editingFixed = { id: 0, category: "交通" }; renderFixed(); };
actions.editFixed = (el) => { state.editingFixed = { ...state.fixedCache.find((x) => x.id === Number(el.dataset.id)) }; renderFixed(); };
actions.cancelFixed = () => { state.editingFixed = null; renderFixed(); };
actions.askDeleteFixed = (el) => { state.confirmDelete = `f${el.dataset.id}`; renderFixed(); };
actions.deleteFixed = async (el) => {
  try { await api("DELETE", `/api/fixed-expenses/${el.dataset.id}`); toast("已刪除（之前已記的帳不會刪除）"); }
  catch (e) { toast(e.message); }
  state.confirmDelete = null;
  renderFixed();
};
actions.saveFixed = async (form) => {
  const f = new FormData(form);
  const e = state.editingFixed;
  const body = {
    id: e.id, name: f.get("name"), amount: Number(f.get("amount")), category: f.get("category"),
    dayOfMonth: Number(f.get("dayOfMonth")), startDate: f.get("startDate"), active: f.get("active") === "on", endDate: null,
  };
  try {
    if (e.id) await api("PUT", `/api/fixed-expenses/${e.id}`, body);
    else await api("POST", "/api/fixed-expenses", body);
    toast(`已儲存「${body.name}」`);
    state.editingFixed = null;
    renderFixed();
  } catch (err) { toast(err.message); }
};

// ═══════════════════════ 報表 ═══════════════════════

// ── 圖表共用 ──
// 分類顏色跟著分類走（依分類清單的固定順序），不會因為排名改變而換色；「其他」和第 9 個以後一律灰色
function catColor(name, kind) {
  if (name === "其他") return "var(--c-other)";
  const list = (kind === "income" ? incomeCategories() : expenseCategories()).filter((c) => c !== "其他");
  const i = list.indexOf(name);
  return i >= 0 && i < 8 ? `var(--c${i + 1})` : "var(--c-other)";
}
const daysIn = (m) => new Date(...m.split("-").map(Number), 0).getDate();
const monthShort = (m) => `${Number(m.split("-")[1])}月`;
const pctText = (a, total) => (total > 0 ? Math.round((a / total) * 100) : 0);
function niceMax(v) {
  if (v <= 0) return 100;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((s) => s * p).find((s) => s >= v);
}
const shortMoney = (v) => (v >= 10000 ? `${Number((v / 10000).toFixed(1))}萬` : money(v));
// 上方圓角、貼齊底線的長條
function barPath(x, y, w, h, r = 4) {
  if (h <= 0) return "";
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
// 跟上月比的小字：▲ 多花／▼ 少花，顏色之外一定有符號和文字
function deltaHtml(now, before, kind = "expense", label = "比上月") {
  if (!before && !now) return "";
  if (!before) return `<span class="delta flat">${label} 新增</span>`;
  const d = now - before, p = Math.round((d / before) * 100);
  if (d === 0) return `<span class="delta flat">${label} 持平</span>`;
  const worse = kind === "expense" ? d > 0 : d < 0;
  return `<span class="delta ${worse ? "bad" : "good"}">${label} ${d > 0 ? "▲" : "▼"} ${money(Math.abs(d))}（${d > 0 ? "+" : "−"}${Math.abs(p)}%）</span>`;
}
function groupTx(tx, kind) {
  const map = new Map();
  for (const t of tx) if (t.kind === kind) {
    const g = map.get(t.category) || { name: t.category, amount: 0, count: 0 };
    g.amount += t.amount; g.count += 1; map.set(t.category, g);
  }
  return [...map.values()].sort((a, b) => b.amount - a.amount);
}

// 共用提示框：有 data-tip 的圖形，滑鼠移上去或手指點一下就顯示
const $tip = document.createElement("div");
$tip.className = "viz-tip"; $tip.hidden = true; $tip.setAttribute("role", "status");
document.body.appendChild($tip);
function showTip(el, x, y) {
  $tip.innerHTML = el.dataset.tip.split("\n").map((l, i) => (i === 0 ? `<b>${esc(l)}</b>` : `<span>${esc(l)}</span>`)).join("");
  $tip.hidden = false;
  const w = $tip.offsetWidth, h = $tip.offsetHeight;
  $tip.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2))}px`;
  $tip.style.top = `${y - h - 12 < 8 ? y + 16 : y - h - 12}px`;
  document.querySelectorAll(".tip-on").forEach((n) => n.classList.remove("tip-on"));
  el.classList.add("tip-on");
}
function hideTip() { $tip.hidden = true; document.querySelectorAll(".tip-on").forEach((n) => n.classList.remove("tip-on")); }
$view.addEventListener("pointermove", (e) => {
  if (e.pointerType !== "mouse") return;
  const el = e.target.closest("[data-tip]");
  if (el) showTip(el, e.clientX, e.clientY); else if (!$tip.hidden) hideTip();
});
$view.addEventListener("pointerleave", hideTip);
document.addEventListener("click", (e) => {
  const el = e.target.closest?.("[data-tip]");
  if (el && $view.contains(el)) showTip(el, e.clientX, e.clientY); else hideTip();
});
window.addEventListener("scroll", hideTip, { passive: true });

// ── 圓餅圖（甜甜圈）──
function donutHtml(groups, kind, total) {
  const W = 320, H = 230, cx = W / 2, cy = H / 2, r = 62, sw = 24, C = 2 * Math.PI * r;
  const gap = groups.length > 1 ? 2 : 0;
  let acc = 0;
  const segs = groups.map((g) => {
    const frac = g.amount / total, start = acc;
    acc += frac;
    return { ...g, frac, start, color: catColor(g.name, kind) };
  });
  const arcs = segs.map((s) => {
    const len = Math.max(0.5, s.frac * C - gap);
    const tip = `${s.name}\n${money(s.amount)} 元・${pctText(s.amount, total)}%・${s.count} 筆`;
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${s.color}" stroke-width="${sw}"
      stroke-dasharray="${len} ${C}" stroke-dashoffset="${-(s.start * C + gap / 2)}" transform="rotate(-90 ${cx} ${cy})"
      class="donut-seg" data-tip="${esc(tip)}"/>`;
  }).join("");
  // 外圈標示：只標 4% 以上的，避免擠在一起
  const labels = segs.length < 2 ? "" : segs.filter((s) => s.frac >= 0.04).map((s) => {
    const a = (s.start + s.frac / 2) * 2 * Math.PI;
    const R = r + sw / 2 + 20;
    const x = cx + R * Math.sin(a), y = cy - R * Math.cos(a);
    const right = x >= cx;
    const dotX = right ? x + 5 : x - 5, textX = right ? x + 14 : x - 14;
    return `<circle cx="${dotX}" cy="${y}" r="5" fill="${s.color}"/>
      <text x="${textX}" y="${y + 4}" text-anchor="${right ? "start" : "end"}" class="donut-label">${pctText(s.amount, total)}%</text>`;
  }).join("");
  return `
    <svg class="donut" viewBox="0 0 ${W} ${H}" role="img" aria-label="${kind === "income" ? "收入" : "支出"}分類比例圓餅圖，下方清單有完整數字">
      ${arcs}
      <text x="${cx}" y="${cy - 8}" text-anchor="middle" class="donut-kind">${kind === "income" ? "收入" : "支出"}</text>
      <text x="${cx}" y="${cy + 16}" text-anchor="middle" class="donut-total" style="font-size:${money(total).length > 6 ? 18 : 22}px">$${money(total)}</text>
      ${labels}
    </svg>`;
}

// ── 累積支出：本月 vs 上月 ──
function cumulativeHtml(month, nowTx, prevTx, uptoDay) {
  const prevMonth = shiftMonth(month, -1);
  const cum = (tx, m, days, upto) => {
    const per = Array(days).fill(0);
    for (const t of tx) if (t.kind === "expense") per[Number(t.date.slice(8, 10)) - 1] += t.amount;
    let s = 0;
    return per.map((v, i) => (i < upto ? (s += v) : null));
  };
  const dNow = daysIn(month), dPrev = daysIn(prevMonth), days = Math.max(dNow, dPrev);
  const now = cum(nowTx, month, dNow, uptoDay);
  const prev = cum(prevTx, prevMonth, dPrev, dPrev);
  const W = 320, H = 150, L = 34, R = 8, T = 10, B = 20, pw = W - L - R, ph = H - T - B;
  const max = niceMax(Math.max(1, ...now.filter((v) => v != null), ...prev));
  const X = (i) => L + (days === 1 ? 0 : (i / (days - 1)) * pw), Y = (v) => T + ph - (v / max) * ph;
  const line = (arr) => arr.map((v, i) => (v == null ? null : `${X(i).toFixed(1)},${Y(v).toFixed(1)}`)).filter(Boolean).join(" ");
  const grid = [0, max / 2, max].map((v) => `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" class="${v === 0 ? "axis" : "grid"}"/>
    <text x="${L - 4}" y="${Y(v) + 3}" text-anchor="end" class="tick">${shortMoney(v)}</text>`).join("");
  const xt = [1, 10, 20, days].map((d) => `<text x="${X(d - 1)}" y="${H - 5}" text-anchor="middle" class="tick">${d}</text>`).join("");
  const lastI = now.reduce((li, v, i) => (v != null ? i : li), -1);
  const colW = pw / Math.max(1, days - 1);
  const hits = Array.from({ length: days }, (_, i) => {
    const a = now[i], b = prev[i];
    const tip = `${i + 1} 日累積\n本月 ${a == null ? "—" : `${money(a)} 元`}\n上月 ${b == null ? "—" : `${money(b)} 元`}`;
    return `<rect x="${X(i) - colW / 2}" y="${T}" width="${colW}" height="${ph}" class="hit" data-tip="${esc(tip)}"/>`;
  }).join("");
  return `
    <svg class="line-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="本月和上月的累積支出折線圖">
      ${grid}${xt}
      <polyline points="${line(prev)}" class="ln prev"/>
      <polyline points="${line(now)}" class="ln now"/>
      ${lastI >= 0 ? `<circle cx="${X(lastI)}" cy="${Y(now[lastI])}" r="4" class="pt now"/>` : ""}
      ${hits}
    </svg>
    <div class="legend"><span><i class="sw now"></i>本月</span><span><i class="sw prev"></i>上月</span></div>`;
}

// ── 近 6 個月支出／收入 ──
function trendHtml(reports, selected) {
  const W = 320, H = 160, L = 34, R = 6, T = 10, B = 22, pw = W - L - R, ph = H - T - B;
  const max = niceMax(Math.max(1, ...reports.flatMap((r) => [r.totalExpense, r.totalIncome])));
  const Y = (v) => T + ph - (v / max) * ph;
  const col = pw / reports.length, bw = Math.min(16, (col - 14) / 2);
  const grid = [0, max / 2, max].map((v) => `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" class="${v === 0 ? "axis" : "grid"}"/>
    <text x="${L - 4}" y="${Y(v) + 3}" text-anchor="end" class="tick">${shortMoney(v)}</text>`).join("");
  const bars = reports.map((r, i) => {
    const cx = L + col * i + col / 2;
    const ex = cx - bw - 1, ix = cx + 1;
    const tip = `${monthLabel(r.month)}\n支出 ${money(r.totalExpense)} 元\n收入 ${money(r.totalIncome)} 元\n結餘 ${money(r.balance)} 元`;
    const sel = r.month === selected;
    return `<g class="trend-col ${sel ? "sel" : ""}">
      ${sel ? `<rect x="${L + col * i + 2}" y="${T}" width="${col - 4}" height="${ph}" rx="6" class="sel-bg"/>` : ""}
      <path d="${barPath(ex, Y(r.totalExpense), bw, ph + T - Y(r.totalExpense))}" class="bar-exp"/>
      <path d="${barPath(ix, Y(r.totalIncome), bw, ph + T - Y(r.totalIncome))}" class="bar-inc"/>
      <text x="${cx}" y="${H - 6}" text-anchor="middle" class="tick ${sel ? "sel" : ""}">${monthShort(r.month)}</text>
      <rect x="${L + col * i}" y="${T}" width="${col}" height="${ph + B}" class="hit" data-tip="${esc(tip)}"/>
    </g>`;
  }).join("");
  return `
    <svg class="line-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="近 6 個月支出與收入長條圖">${grid}${bars}</svg>
    <div class="legend"><span><i class="sw exp"></i>支出</span><span><i class="sw inc"></i>收入</span></div>`;
}

actions.reportKind = (el) => { state.reportKind = el.dataset.kind; renderReport(); };

async function renderReport() {
  const month = state.month, prevMonth = shiftMonth(month, -1);
  const months = Array.from({ length: 6 }, (_, i) => shiftMonth(month, i - 5));
  const [reports, tx, prevTx] = await Promise.all([
    Promise.all(months.map((m) => api("GET", `/api/report?month=${m}`))),
    api("GET", `/api/transactions?month=${month}`),
    api("GET", `/api/transactions?month=${prevMonth}`),
  ]);
  const r = reports[5], pr = reports[4];
  const kind = state.reportKind || "expense";
  const groups = groupTx(tx, kind), prevGroups = groupTx(prevTx, kind);
  const total = groups.reduce((s, g) => s + g.amount, 0);

  // 跟上月比：看的是本月就比「上月同一天為止」，看過去的月份就比整個月
  const isCurrent = month === todayStr().slice(0, 7);
  const uptoDay = isCurrent ? Number(todayStr().slice(8, 10)) : daysIn(month);
  const sumUpto = (list, k, day) => list.filter((t) => t.kind === k && Number(t.date.slice(8, 10)) <= day).reduce((s, t) => s + t.amount, 0);
  const cmpDay = isCurrent ? Math.min(uptoDay, daysIn(prevMonth)) : daysIn(prevMonth);
  const nowExp = sumUpto(tx, "expense", uptoDay), prevExp = sumUpto(prevTx, "expense", cmpDay);
  const nowInc = sumUpto(tx, "income", uptoDay), prevInc = sumUpto(prevTx, "income", cmpDay);
  const avg6 = reports.reduce((s, x) => s + x.totalExpense, 0) / reports.length;
  const cmpLabel = isCurrent ? `上月同期（1～${cmpDay} 日）` : "上月";

  const budgetRows = r.byCategory.filter((c) => c.budget);
  const daysInMonth = daysIn(month);
  const daily = Array.from({ length: daysInMonth }, (_, i) => {
    const d = `${month}-${String(i + 1).padStart(2, "0")}`;
    return r.daily.find((x) => x.date === d)?.amount || 0;
  });
  const dmax = niceMax(Math.max(1, ...daily));
  const W = 320, H = 110, L = 34, pw = W - L - 4, bw = pw / daysInMonth;
  const DY = (v) => 8 + (H - 8) - (v / dmax) * (H - 8);

  $view.innerHTML = `
    <section class="card">
      ${monthSwitchHtml()}
      <div class="summary">
        <div><span>支出</span><b>${money(r.totalExpense)}</b></div>
        <div><span>收入</span><b>${money(r.totalIncome)}</b></div>
        <div><span>結餘</span><b class="${r.balance < 0 ? "neg" : ""}">${money(r.balance)}</b></div>
      </div>
    </section>
    ${r.budgetAlerts.map((a) => `<div class="notice error">⚠ ${esc(a)}</div>`).join("")}

    <section class="card">
      <div class="section-title"><h2>分類比例</h2></div>
      <div class="segmented" role="group" aria-label="收支">
        <button type="button" data-action="reportKind" data-kind="expense" aria-pressed="${kind === "expense"}">支出</button>
        <button type="button" data-action="reportKind" data-kind="income" aria-pressed="${kind === "income"}">收入</button>
      </div>
      ${groups.length === 0 ? `<p class="empty">這個月還沒有${kind === "income" ? "收入" : "支出"}</p>` : `
        ${donutHtml(groups, kind, total)}
        <div class="cat-list">
          ${groups.map((g) => {
            const before = prevGroups.find((p) => p.name === g.name)?.amount || 0;
            return `<div class="cat-row">
              <i class="dot" style="background:${catColor(g.name, kind)}"></i>
              <span class="name">${esc(g.name)}</span>
              <span class="amt num">$${money(g.amount)}</span>
              <span class="meta">${g.count} 筆・${pctText(g.amount, total)}% ${deltaHtml(g.amount, before, kind)}</span>
            </div>`;
          }).join("")}
          ${prevGroups.filter((p) => !groups.some((g) => g.name === p.name)).map((p) => `
            <div class="cat-row gone">
              <i class="dot" style="background:${catColor(p.name, kind)}"></i>
              <span class="name">${esc(p.name)}</span>
              <span class="amt num">$0</span>
              <span class="meta">這個月沒有 ${deltaHtml(0, p.amount, kind)}</span>
            </div>`).join("")}
        </div>`}
    </section>

    <section class="card">
      <div class="section-title"><h2>跟上月比</h2><span class="muted small">${isCurrent ? `比到 ${uptoDay} 日` : "整月"}</span></div>
      <div class="compare">
        <div><span>支出</span><b class="num">$${money(nowExp)}</b><small>${cmpLabel} $${money(prevExp)}</small>${deltaHtml(nowExp, prevExp, "expense", "")}</div>
        <div><span>收入</span><b class="num">$${money(nowInc)}</b><small>${cmpLabel} $${money(prevInc)}</small>${deltaHtml(nowInc, prevInc, "income", "")}</div>
        <div><span>日均支出</span><b class="num">$${money(Math.round(nowExp / uptoDay))}</b><small>${cmpLabel} $${money(Math.round(prevExp / Math.max(1, cmpDay)))}</small>${deltaHtml(Math.round(nowExp / uptoDay), Math.round(prevExp / Math.max(1, cmpDay)), "expense", "")}</div>
        <div><span>近 6 個月平均支出</span><b class="num">$${money(Math.round(avg6))}</b><small>本月${r.totalExpense > avg6 ? "高於" : "低於"}平均 $${money(Math.abs(Math.round(r.totalExpense - avg6)))}</small></div>
      </div>
      <h3>累積支出</h3>
      ${cumulativeHtml(month, tx, prevTx, uptoDay)}
    </section>

    <section class="card">
      <div class="section-title"><h2>近 6 個月趨勢</h2><span class="muted small">點長條看數字</span></div>
      ${trendHtml(reports, month)}
    </section>

    <section class="card">
      <h2>每日支出</h2>
      <svg class="line-chart" viewBox="0 0 ${W} ${H + 18}" role="img" aria-label="每日支出長條圖">
        ${[0, dmax / 2, dmax].map((v) => `<line x1="${L}" x2="${W - 4}" y1="${DY(v)}" y2="${DY(v)}" class="${v === 0 ? "axis" : "grid"}"/><text x="${L - 4}" y="${DY(v) + 3}" text-anchor="end" class="tick">${shortMoney(v)}</text>`).join("")}
        ${daily.map((v, i) => `${v ? `<path d="${barPath(L + i * bw + 1, DY(v), Math.max(1, bw - 2), DY(0) - DY(v), 2)}" class="bar-exp"/>` : ""}<rect x="${L + i * bw}" y="8" width="${bw}" height="${H - 8}" class="hit" data-tip="${esc(`${monthShort(month)}${i + 1} 日\n支出 ${money(v)} 元`)}"/>`).join("")}
        ${[1, 10, 20, daysInMonth].map((d) => `<text x="${L + (d - 0.5) * bw}" y="${H + 14}" text-anchor="middle" class="tick">${d}</text>`).join("")}
      </svg>
    </section>

    ${budgetRows.length ? `
    <section class="card">
      <h2>預算進度</h2>
      <div class="stack" style="gap:12px">
        ${budgetRows.map((c) => `
          <div class="bar-row">
            <span>${esc(c.category)}</span>
            <div class="bar-track" data-tip="${esc(`${c.category}\n已花 ${money(c.amount)} 元\n預算 ${money(c.budget)} 元`)}">
              <div class="bar-fill ${c.amount > c.budget ? "over" : ""}" style="width:${Math.min(100, (c.amount / c.budget) * 100)}%"></div>
            </div>
            <span class="num">${pctText(c.amount, c.budget)}%</span>
          </div>`).join("")}
      </div>
      <p class="muted small">用到 80% 會提醒，超過會變紅色。</p>
    </section>` : ""}
    <section class="card">
      <h2>每月預算</h2>
      <form class="stack" data-submit="saveBudgets">
        <div class="grid-2">
          ${expenseCategories().map((name) => {
            const c = state.categories.find((x) => x.name === name);
            return `<label class="field">${esc(name)}<input type="number" min="0" step="100" inputmode="numeric" name="${esc(name)}" value="${c?.budget ?? ""}" placeholder="不設定"></label>`;
          }).join("")}
        </div>
        <div class="confirm-bar"><button class="btn primary" type="submit">儲存預算</button></div>
      </form>
    </section>`;
}
actions.saveBudgets = async (form) => {
  const f = new FormData(form);
  try {
    for (const [name, value] of f.entries()) {
      const old = state.categories.find((c) => c.name === name)?.budget ?? null;
      const budget = value === "" ? null : Number(value);
      if (budget !== old) await api("PUT", `/api/categories/${encodeURIComponent(name)}`, { budget });
    }
    await loadCategories();
    toast("已儲存預算");
    renderReport();
  } catch (e) { toast(e.message); }
};

// ═══════════════════════ 載具（手機條碼）═══════════════════════

// Code 39：每個字 9 條（線、空、線、空…線），1 = 寬、0 = 窄；* 是起訖符號
const CODE39 = {
  "0": "000110100", "1": "100100001", "2": "001100001", "3": "101100000", "4": "000110001",
  "5": "100110000", "6": "001110000", "7": "000100101", "8": "100100100", "9": "001100100",
  A: "100001001", B: "001001001", C: "101001000", D: "000011001", E: "100011000", F: "001011000",
  G: "000001101", H: "100001100", I: "001001100", J: "000011100", K: "100000011", L: "001000011",
  M: "101000010", N: "000010011", O: "100010010", P: "001010010", Q: "000000111", R: "100000110",
  S: "001000110", T: "000010110", U: "110000001", V: "011000001", W: "111000000", X: "010010001",
  Y: "110010000", Z: "011010000", "-": "010000101", ".": "110000100", " ": "011000100",
  "/": "010100010", "+": "010001010", "*": "010010100",
};
const carrierValid = (c) => /^\/[0-9A-Z.+\-]{7}$/.test(c);

function code39Svg(text) {
  const narrow = 2, wide = 6, quiet = 24, h = 100; // 寬窄比 3:1，左右留白 12 個窄條
  let x = quiet;
  const bars = [];
  for (const ch of `*${text}*`) {
    const p = CODE39[ch];
    for (let i = 0; i < 9; i++) {
      const w = p[i] === "1" ? wide : narrow;
      if (i % 2 === 0) bars.push(`<rect x="${x}" y="0" width="${w}" height="${h}"/>`);
      x += w;
    }
    x += narrow; // 字與字之間的窄空白
  }
  const total = x - narrow + quiet;
  return `<svg class="carrier-barcode" viewBox="0 0 ${total} ${h}" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="手機條碼 ${esc(text)}"><rect width="${total}" height="${h}" fill="#fff"/><g fill="#000">${bars.join("")}</g></svg>`;
}

// 首頁第一排：直接顯示條碼，不用點開；還沒設定時顯示輸入欄位
function carrierCardHtml() {
  const code = state.carrier;
  if (!code) {
    return `
    <section class="card carrier-inline">
      <form class="carrier-setup" data-submit="saveCarrierInline">
        <label class="field">手機條碼載具（「/」加 7 碼）
          <input name="code" placeholder="/AB12C+3" maxlength="8" autocapitalize="characters" autocomplete="off" spellcheck="false" class="num" required>
        </label>
        <button class="btn primary" type="submit">儲存</button>
      </form>
    </section>`;
  }
  return `
    <section class="card carrier-inline">
      <button type="button" class="carrier-strip" data-action="openCarrier" aria-label="放大手機條碼 ${esc(code)}">
        ${code39Svg(code)}
        <span class="carrier-strip-code">${esc(code)}</span>
      </button>
    </section>`;
}
actions.openCarrier = () => openCarrier();
actions.saveCarrierInline = async (form) => {
  const code = String(new FormData(form).get("code") || "").trim().toUpperCase();
  if (!carrierValid(code)) { toast("手機條碼格式是「/」加 7 碼英數字，例如 /AB12C+3", 3500); return; }
  try {
    state.carrier = (await api("PUT", "/api/carrier", { code })).code;
    toast("已儲存手機條碼");
    render();
  } catch (e) { toast(e.message); }
};

const $sheet = document.getElementById("carrier-sheet");
let carrierEditing = false;

function renderCarrierSheet() {
  const code = state.carrier;
  if (code && !carrierEditing) {
    $sheet.innerHTML = `
      <div class="carrier-card">
        <div class="carrier-title">手機條碼載具</div>
        ${code39Svg(code)}
        <div class="carrier-code">${esc(code)}</div>
        <p class="carrier-hint">結帳時給店員掃描，發票會存進載具。掃不到的話把螢幕亮度調高。</p>
        <div class="carrier-actions">
          <button type="button" class="btn" data-carrier="edit">修改</button>
          <button type="button" class="btn primary" data-carrier="close">關閉</button>
        </div>
      </div>`;
  } else {
    $sheet.innerHTML = `
      <form class="carrier-card" data-carrier-form>
        <div class="carrier-title">${code ? "修改" : "設定"}手機條碼</div>
        <label class="field">手機條碼（「/」加 7 碼，在財政部電子發票 App 或平台可以看到）
          <input name="code" value="${esc(code || "")}" placeholder="/AB12C+3" maxlength="8" autocapitalize="characters" autocomplete="off" spellcheck="false" class="num" required>
        </label>
        <p class="carrier-hint">只需要條碼號碼，不用輸入驗證碼。</p>
        <div class="carrier-actions">
          ${code ? `<button type="button" class="btn danger" data-carrier="delete">刪除</button>` : ""}
          <button type="button" class="btn" data-carrier="${code ? "cancel" : "close"}">取消</button>
          <button type="submit" class="btn primary">儲存</button>
        </div>
      </form>`;
    setTimeout(() => $sheet.querySelector("input")?.focus(), 50);
  }
}

function openCarrier() { carrierEditing = false; $sheet.hidden = false; renderCarrierSheet(); }
function closeCarrier() { $sheet.hidden = true; $sheet.innerHTML = ""; }

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$sheet.hidden) closeCarrier();
  if (!$noticeSheet.hidden) closeNotices();
});
$sheet.addEventListener("click", async (e) => {
  if (e.target === $sheet) { closeCarrier(); return; } // 點背景關閉
  const act = e.target.closest("[data-carrier]")?.dataset.carrier;
  if (act === "close") closeCarrier();
  else if (act === "edit") { carrierEditing = true; renderCarrierSheet(); }
  else if (act === "cancel") { carrierEditing = false; renderCarrierSheet(); }
  else if (act === "delete") await saveCarrier("");
});
$sheet.addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = String(new FormData(e.target).get("code") || "").trim().toUpperCase();
  if (!carrierValid(code)) { toast("手機條碼格式是「/」加 7 碼英數字，例如 /AB12C+3", 3500); return; }
  await saveCarrier(code);
});
async function saveCarrier(code) {
  try {
    const r = await api("PUT", "/api/carrier", { code });
    state.carrier = r.code;
    carrierEditing = false;
    toast(code ? "已儲存手機條碼" : "已刪除手機條碼");
    if (state.carrier) renderCarrierSheet(); else closeCarrier();
    if (state.tab === "scan") render(); // 首頁第一排的條碼跟著更新
  } catch (err) { toast(err.message); }
}

// ═══════════════════════ 通知（右上角按鈕）═══════════════════════
// 固定支出扣款提醒、預算警示、發票中獎，點開才顯示全部

const $noticeSheet = document.getElementById("notice-sheet");
const $noticeBadge = document.getElementById("notice-badge");
let notices = [];

async function refreshNotices() {
  const [upcoming, report, lottery] = await Promise.all([
    api("GET", "/api/fixed-expenses/upcoming").catch(() => []),
    api("GET", `/api/report?month=${todayStr().slice(0, 7)}`).catch(() => null),
    api("GET", "/api/lottery").catch(() => []),
  ]);
  notices = [
    ...lottery.filter((r) => r.status === "Won").map((r) => ({
      tone: "gold", icon: "🎉",
      text: `${r.number} 中${r.prize} ${money(r.prizeAmount)} 元，領獎期限到 ${r.claimEnd}`,
    })),
    ...(report?.budgetAlerts || []).map((a) => ({ tone: "error", icon: "⚠", text: a })),
    ...upcoming.map((u) => ({
      tone: "gold", icon: "⏰",
      text: `${u.expense.name} ${money(u.expense.amount)} 元將在${u.daysLeft === 0 ? "今天" : u.daysLeft === 1 ? "明天" : ` ${u.daysLeft} 天後`}（${u.dueDate}）自動記帳`,
    })),
  ];
  $noticeBadge.textContent = notices.length > 9 ? "9+" : String(notices.length);
  $noticeBadge.hidden = notices.length === 0;
  document.getElementById("notice-btn").setAttribute("aria-label", notices.length ? `通知（${notices.length} 則）` : "通知");
  if (!$noticeSheet.hidden) renderNotices();
}

function renderNotices() {
  $noticeSheet.innerHTML = `
    <div class="notice-panel">
      <div class="section-title"><h2>通知</h2><button type="button" class="btn small ghost" data-notice="close">關閉</button></div>
      ${notices.length === 0 ? `<p class="empty">目前沒有通知</p>` :
        `<div class="stack">${notices.map((n) => `<div class="notice ${n.tone}"><span aria-hidden="true">${n.icon}</span><span>${esc(n.text)}</span></div>`).join("")}</div>`}
    </div>`;
}
function openNotices() { $noticeSheet.hidden = false; renderNotices(); refreshNotices(); }
function closeNotices() { $noticeSheet.hidden = true; $noticeSheet.innerHTML = ""; }
document.getElementById("notice-btn").addEventListener("click", openNotices);
$noticeSheet.addEventListener("click", (e) => {
  if (e.target === $noticeSheet || e.target.closest("[data-notice=close]")) closeNotices();
});

// ═══════════════════════ 伺服器狀態 ═══════════════════════

// 更新 state.status 和標題旁的小標籤；strict = 連不到就丟出錯誤（啟動時用）
async function refreshStatus(strict = false) {
  try { state.status = await api("GET", "/api/status"); }
  catch (e) { if (strict) throw e; return; }
  const s = state.status, badge = document.getElementById("engine-badge");
  if (s.isDemo) {
    badge.textContent = "示範模式";
    badge.title = "電腦端沒有啟用 Open eVision，辨識結果是示範資料";
  } else if (s.visionAvailable === false) {
    badge.textContent = s.llm ? "AI 判讀" : "影像辨識暫停";
    badge.title = s.visionError || "影像辨識暫時不能用";
  }
  badge.hidden = !(s.isDemo || s.visionAvailable === false);
}

// 影像辨識（Open eVision）不能用時，掃描頁最上方的警告
function visionNoticeHtml() {
  const s = state.status;
  if (!s || s.visionAvailable !== false) return "";
  return `<div class="notice warn vision-notice" role="status">
    <b>影像辨識暫停</b>：${esc(s.visionError || "Open eVision 不能用")}。
    ${s.llm
      ? "拍的照片改由 AI 判讀，每張用 1 次 AI 額度；QR Code 裡的品項明細讀不到，請核對號碼和金額。即時掃描不會自動拍，請按「拍下這張」。"
      : "AI 也沒有啟用，請用下方「手動記帳」輸入。"}
    <span class="muted small">電腦端每 30 秒會自動重試，恢復後就會切回。</span>
  </div>`;
}

// ═══════════════════════ 啟動 ═══════════════════════

(async function start() {
  state.month = todayStr().slice(0, 7);
  try {
    await refreshStatus(true);
    await loadCategories();
    try { state.carrier = (await api("GET", "/api/carrier")).code; } catch { /* 載具讀不到不影響其他功能 */ }
    refreshNotices();
  } catch (e) {
    $view.innerHTML = `<div class="notice error">連不到電腦端的伺服器：${esc(e.message)}<br>請確認電腦已執行程式，且手機和電腦連在同一個 Wi-Fi。</div>`;
    return;
  }
  let tab = "scan";
  try { tab = localStorage.getItem("tab") || "scan"; } catch { /* ignore */ }
  setTab(views[tab] ? tab : "scan");
})();

if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).catch(() => { /* 沒有離線快取也能用 */ });
}
