const DB_NAME = "FlowyFitDB";
const DB_VERSION = 1;
const STORE_GOALS = "goals";
const STORE_RUNTIME = "runtime";

const FLOWERS = {
  green: { url: "https://i.imgur.com/gdtazbn.png", color: "#58e6a8", label: "Verde" },
  yellow: { url: "https://i.imgur.com/2yhkReG.png", color: "#ffd95a", label: "Amarillo" },
  orange: { url: "https://i.imgur.com/qUnKoZN.png", color: "#ff9d47", label: "Naranja" },
  red: { url: "https://i.imgur.com/eMA9V9s.png", color: "#ff5c6c", label: "Rojo" },
  purple: { url: "https://i.imgur.com/NZ285le.png", color: "#c47aff", label: "Morado" }
};

let db = null;
let goalsCache = [];
let activeFilter = "all";
let wakeLockSentinel = null;
let pendingEvidenceDataUrl = null;

let runtimeState = {
  key: "activeSession",
  goalId: null,
  status: "idle", // "idle" | "running" | "paused"
  startedAt: null,
  accumulatedMs: 0
};

const els = {
  loadingScreen: document.getElementById("loading-screen"),
  apiStatus: document.getElementById("api-status"),
  headerFlowerImg: document.getElementById("header-flower-img"),
  tabs: document.querySelectorAll(".tab-btn"),
  panels: document.querySelectorAll(".tab-panel"),

  goalForm: document.getElementById("goal-form"),
  goalEditId: document.getElementById("goal-edit-id"),
  goalTitle: document.getElementById("goal-title"),
  goalDate: document.getElementById("goal-date"),
  goalTime: document.getElementById("goal-time"),
  goalEstimated: document.getElementById("goal-estimated"),
  goalNote: document.getElementById("goal-note"),
  saveGoalBtn: document.getElementById("save-goal-btn"),
  cancelEditBtn: document.getElementById("cancel-edit-btn"),
  createdList: document.getElementById("created-list"),
  createdCount: document.getElementById("created-count"),

  activeGoalTitle: document.getElementById("active-goal-title"),
  activeGoalMeta: document.getElementById("active-goal-meta"),
  activeRingStat: document.getElementById("active-ring-stat"),
  activeFlowerImg: document.getElementById("active-flower-img"),
  activeFlowerLabel: document.getElementById("active-flower-label"),
  liveTimer: document.getElementById("live-timer"),
  liveScorePreview: document.getElementById("live-score-preview"),
  paceProgressFill: document.getElementById("pace-progress-fill"),
  btnPauseResume: document.getElementById("btn-pause-resume"),
  btnFinish: document.getElementById("btn-finish"),
  btnCancelActive: document.getElementById("btn-cancel-active"),
  dayGoalsList: document.getElementById("day-goals-list"),
  filterChips: document.querySelectorAll(".chip"),

  recordsRanking: document.getElementById("records-ranking"),

  evidenceModal: document.getElementById("evidence-modal"),
  evidenceInput: document.getElementById("evidence-input"),
  evidenceFileLabel: document.getElementById("evidence-file-label"),
  evidencePreviewWrap: document.getElementById("evidence-preview-wrap"),
  evidencePreviewImg: document.getElementById("evidence-preview-img"),
  finalScoreSummary: document.getElementById("final-score-summary"),
  btnCloseModal: document.getElementById("btn-close-modal"),
  btnConfirmEvidence: document.getElementById("btn-confirm-evidence"),

  toast: document.getElementById("toast")
};

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => els.toast.classList.add("hidden"), 2500);
}

// --- IndexedDB ---
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      if (!database.objectStoreNames.contains(STORE_GOALS)) {
        const store = database.createObjectStore(STORE_GOALS, { keyPath: "id" });
        store.createIndex("date", "date", { unique: false });
      }
      if (!database.objectStoreNames.contains(STORE_RUNTIME)) {
        database.createObjectStore(STORE_RUNTIME, { keyPath: "key" });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

function getAllGoals() {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GOALS, "readonly");
    const req = tx.objectStore(STORE_GOALS).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function putGoal(goal) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GOALS, "readwrite");
    const req = tx.objectStore(STORE_GOALS).put(goal);
    req.onsuccess = () => resolve(goal);
    req.onerror = () => reject(req.error);
  });
}

function deleteGoalDB(id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GOALS, "readwrite");
    const req = tx.objectStore(STORE_GOALS).delete(id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function saveRuntime() {
  return new Promise((resolve, reject) => {
    if (!db) return resolve();
    const tx = db.transaction(STORE_RUNTIME, "readwrite");
    const req = tx.objectStore(STORE_RUNTIME).put(runtimeState);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function loadRuntime() {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_RUNTIME, "readonly");
    const req = tx.objectStore(STORE_RUNTIME).get("activeSession");
    req.onsuccess = () => {
      if (req.result) runtimeState = { ...runtimeState, ...req.result };
      resolve(runtimeState);
    };
    req.onerror = () => reject(req.error);
  });
}

// --- APIs de tiempo real y visibilidad ---
async function requestWakeLock() {
  if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
  if (runtimeState.status !== "running") return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request("screen");
  } catch (_) {}
}

async function releaseWakeLock() {
  if (wakeLockSentinel) {
    try {
      await wakeLockSentinel.release();
    } catch (_) {}
    wakeLockSentinel = null;
  }
}

function getElapsedMs() {
  if (runtimeState.status === "running" && runtimeState.startedAt) {
    return runtimeState.accumulatedMs + Math.max(0, Date.now() - runtimeState.startedAt);
  }
  return runtimeState.accumulatedMs || 0;
}

function formatTime(ms) {
  const sec = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return [h, m, s].map((v) => String(v).padStart(2, "0")).join(":");
}

// --- Calificación 1-10 y flores ---
function computeScore(elapsedMs, estimatedMinutes) {
  const estMs = Math.max(1, Number(estimatedMinutes || 1)) * 60 * 1000;
  const ratio = elapsedMs / estMs;
  const score = ratio <= 1 ? 10 : Math.max(1, Math.min(10, Number((10 - (ratio - 1) * 7.5).toFixed(1))));
  const windowPct = Math.min(100, Math.round(ratio * 100));
  return { score, windowPct };
}

function getFlower(score) {
  if (score >= 8) return FLOWERS.green;
  if (score >= 5) return FLOWERS.yellow;
  if (score >= 4) return FLOWERS.orange;
  if (score >= 3) return FLOWERS.red;
  return FLOWERS.purple;
}

// --- Pestañas ---
function switchTab(tab) {
  els.tabs.forEach((b) => {
    const active = b.dataset.tab === tab;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-selected", String(active));
  });
  els.panels.forEach((p) => {
    p.classList.toggle("is-active", p.id === `tab-${tab}`);
  });
  if (tab === "records") renderRecords();
}

// --- CRUD ---
function getTodayISO() {
  const d = new Date();
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function resetForm() {
  els.goalEditId.value = "";
  els.goalTitle.value = "";
  els.goalDate.value = getTodayISO();
  els.goalTime.value = "18:00";
  els.goalEstimated.value = "30";
  els.goalNote.value = "";
  els.saveGoalBtn.textContent = "Guardar objetivo";
  els.cancelEditBtn.classList.add("hidden");
}

async function onFormSubmit(e) {
  e.preventDefault();
  const title = els.goalTitle.value.trim();
  const date = els.goalDate.value;
  const time = els.goalTime.value;
  const estimatedMinutes = Math.max(1, Number(els.goalEstimated.value || 1));
  const note = els.goalNote.value.trim();
  if (!title || !date || !time) return;

  const editId = els.goalEditId.value;
  if (editId) {
    const prev = goalsCache.find((g) => g.id === editId);
    if (prev) {
      await putGoal({ ...prev, title, date, time, estimatedMinutes, note });
      showToast("Objetivo actualizado");
    }
  } else {
    await putGoal({
      id: `g_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title,
      date,
      time,
      estimatedMinutes,
      note,
      status: "pending",
      elapsedMs: 0,
      score: null,
      evidenceDataUrl: null
    });
    showToast("Objetivo guardado");
  }

  goalsCache = await getAllGoals();
  resetForm();
  renderAll();
}

function editGoal(id) {
  const g = goalsCache.find((x) => x.id === id);
  if (!g) return;
  els.goalEditId.value = g.id;
  els.goalTitle.value = g.title;
  els.goalDate.value = g.date;
  els.goalTime.value = g.time;
  els.goalEstimated.value = g.estimatedMinutes;
  els.goalNote.value = g.note || "";
  els.saveGoalBtn.textContent = "Actualizar objetivo";
  els.cancelEditBtn.classList.remove("hidden");
  switchTab("crear");
  els.goalTitle.focus();
}

async function deleteGoal(id) {
  if (runtimeState.goalId === id) {
    runtimeState = { key: "activeSession", goalId: null, status: "idle", startedAt: null, accumulatedMs: 0 };
    await saveRuntime();
    await releaseWakeLock();
  }
  await deleteGoalDB(id);
  goalsCache = await getAllGoals();
  showToast("Objetivo borrado");
  renderAll();
}

// --- Temporizador ---
async function startSession(id) {
  if (runtimeState.status === "running" && runtimeState.goalId && runtimeState.goalId !== id) {
    const prev = goalsCache.find((g) => g.id === runtimeState.goalId);
    if (prev) {
      prev.elapsedMs = getElapsedMs();
      await putGoal(prev);
    }
  }

  const goal = goalsCache.find((g) => g.id === id);
  if (!goal) return;

  goal.status = "pending";
  await putGoal(goal);

  runtimeState = {
    key: "activeSession",
    goalId: goal.id,
    status: "running",
    startedAt: Date.now(),
    accumulatedMs: goal.elapsedMs || 0
  };

  await saveRuntime();
  await requestWakeLock();
  goalsCache = await getAllGoals();
  updateConsole();
  renderDayGoals();
  showToast(`Iniciado: ${goal.title}`);
}

async function togglePause() {
  if (!runtimeState.goalId) return;
  if (runtimeState.status === "running") {
    runtimeState.accumulatedMs = getElapsedMs();
    runtimeState.startedAt = null;
    runtimeState.status = "paused";
    await releaseWakeLock();
    await saveRuntime();
    const g = goalsCache.find((x) => x.id === runtimeState.goalId);
    if (g) {
      g.elapsedMs = runtimeState.accumulatedMs;
      await putGoal(g);
    }
    showToast("Pausado");
  } else if (runtimeState.status === "paused") {
    runtimeState.startedAt = Date.now();
    runtimeState.status = "running";
    await requestWakeLock();
    await saveRuntime();
    showToast("Reanudado");
  }
  updateConsole();
}

async function cancelSession(id) {
  const goal = goalsCache.find((g) => g.id === id);
  if (!goal) return;
  const isCurrent = runtimeState.goalId === id;
  goal.status = "cancelled";
  goal.elapsedMs = isCurrent ? getElapsedMs() : goal.elapsedMs || 0;
  goal.score = 1;
  await putGoal(goal);

  if (isCurrent) {
    runtimeState = { key: "activeSession", goalId: null, status: "idle", startedAt: null, accumulatedMs: 0 };
    await saveRuntime();
    await releaseWakeLock();
  }

  goalsCache = await getAllGoals();
  updateConsole();
  renderAll();
  showToast("Cancelado (✕)");
}

// --- Foto de evidencia ---
function openEvidenceModal(id) {
  const goal = goalsCache.find((g) => g.id === id);
  if (!goal) return;

  const elapsed = runtimeState.goalId === goal.id ? getElapsedMs() : goal.elapsedMs || 0;
  const { score } = computeScore(elapsed, goal.estimatedMinutes);
  const flower = getFlower(score);

  pendingEvidenceDataUrl = goal.evidenceDataUrl || null;
  els.evidenceInput.value = "";
  els.evidenceFileLabel.textContent = "Abrir cámara o seleccionar foto";

  if (pendingEvidenceDataUrl) {
    els.evidencePreviewImg.src = pendingEvidenceDataUrl;
    els.evidencePreviewWrap.classList.remove("hidden");
    els.btnConfirmEvidence.disabled = false;
  } else {
    els.evidencePreviewWrap.classList.add("hidden");
    els.btnConfirmEvidence.disabled = true;
  }

  els.finalScoreSummary.innerHTML = `
    Tiempo: <strong>${formatTime(elapsed)}</strong> / Est: <strong>${goal.estimatedMinutes} min</strong> ·
    Nota: <strong style="color:${flower.color}">${score}/10</strong>
  `;
  els.evidenceModal.dataset.goalId = goal.id;
  els.evidenceModal.classList.remove("hidden");
}

function closeEvidenceModal() {
  els.evidenceModal.classList.add("hidden");
  delete els.evidenceModal.dataset.goalId;
  pendingEvidenceDataUrl = null;
}

function onEvidenceFile(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    pendingEvidenceDataUrl = reader.result;
    els.evidencePreviewImg.src = pendingEvidenceDataUrl;
    els.evidencePreviewWrap.classList.remove("hidden");
    els.evidenceFileLabel.textContent = `Foto lista: ${file.name}`;
    els.btnConfirmEvidence.disabled = false;
  };
  reader.readAsDataURL(file);
}

async function confirmFinish() {
  const id = els.evidenceModal.dataset.goalId;
  const goal = goalsCache.find((g) => g.id === id);
  if (!goal || !pendingEvidenceDataUrl) return;

  const elapsed = runtimeState.goalId === goal.id ? getElapsedMs() : goal.elapsedMs || 0;
  const { score } = computeScore(elapsed, goal.estimatedMinutes);

  goal.status = "done";
  goal.elapsedMs = elapsed;
  goal.score = score;
  goal.evidenceDataUrl = pendingEvidenceDataUrl;
  await putGoal(goal);

  if (runtimeState.goalId === goal.id) {
    runtimeState = { key: "activeSession", goalId: null, status: "idle", startedAt: null, accumulatedMs: 0 };
    await saveRuntime();
    await releaseWakeLock();
  }

  goalsCache = await getAllGoals();
  closeEvidenceModal();
  updateConsole();
  renderAll();
  showToast(`Hecho ✓ · ${score}/10`);
}

// --- Renderizado ---
function updateConsole() {
  const activeGoal = runtimeState.goalId
    ? goalsCache.find((g) => g.id === runtimeState.goalId)
    : null;

  if (!activeGoal || runtimeState.status === "idle") {
    els.activeGoalTitle.textContent = "Sin sesión activa";
    els.activeGoalMeta.textContent = "Presiona Iniciar en cualquier objetivo para medir tiempo real.";
    els.liveTimer.textContent = "00:00:00";
    els.liveScorePreview.textContent = "Estimado: -- min · Calificación: --/10";
    els.activeFlowerLabel.textContent = "Flor: 10/10 lista";
    els.paceProgressFill.style.width = "0%";
    els.activeRingStat.style.setProperty("--ring-pct", "100%");
    els.activeRingStat.style.setProperty("--ring-color", FLOWERS.green.color);
    els.activeFlowerImg.src = FLOWERS.green.url;
    els.headerFlowerImg.src = FLOWERS.green.url;
    els.btnPauseResume.disabled = true;
    els.btnPauseResume.textContent = "Pausar";
    els.btnFinish.disabled = true;
    els.btnCancelActive.disabled = true;
    return;
  }

  const elapsed = getElapsedMs();
  const { score, windowPct } = computeScore(elapsed, activeGoal.estimatedMinutes);
  const flower = getFlower(score);
  const scoreRingPct = Math.round((score / 10) * 100);

  els.activeGoalTitle.textContent = activeGoal.title;
  els.activeGoalMeta.textContent = `${activeGoal.date} · ${activeGoal.time} · Est: ${activeGoal.estimatedMinutes} min`;
  els.liveTimer.textContent = formatTime(elapsed);
  els.liveScorePreview.textContent = `Est: ${activeGoal.estimatedMinutes} min · Calificación: ${score}/10`;
  els.activeFlowerLabel.textContent = `Flor: ${flower.label} (${score}/10)`;

  els.paceProgressFill.style.width = `${windowPct}%`;
  els.paceProgressFill.style.backgroundColor = flower.color;

  els.activeRingStat.style.setProperty("--ring-pct", `${scoreRingPct}%`);
  els.activeRingStat.style.setProperty("--ring-color", flower.color);
  els.activeFlowerImg.src = flower.url;
  els.headerFlowerImg.src = flower.url;

  els.btnPauseResume.disabled = false;
  els.btnPauseResume.textContent = runtimeState.status === "paused" ? "Reanudar" : "Pausar";
  els.btnFinish.disabled = false;
  els.btnCancelActive.disabled = false;
}

function renderCreated() {
  els.createdCount.textContent = String(goalsCache.length);
  if (!goalsCache.length) {
    els.createdList.innerHTML = `<div class="panel-card muted-sm">Aún no hay objetivos creados.</div>`;
    return;
  }
  const sorted = [...goalsCache].sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
  els.createdList.innerHTML = sorted
    .map((g) => {
      const mark =
        g.status === "done"
          ? `<span class="mark-box is-done">✓</span>`
          : g.status === "cancelled"
          ? `<span class="mark-box is-cancelled">✕</span>`
          : `<span class="mark-box">•</span>`;
      return `
        <div class="goal-item">
          <div class="goal-main">
            ${mark}
            <div>
              <div class="goal-title">${esc(g.title)}</div>
              <div class="goal-sub">${g.date} · ${g.time} · Est: ${g.estimatedMinutes} min${
        g.note ? ` · ${esc(g.note)}` : ""
      }</div>
            </div>
          </div>
          <div class="goal-actions">
            <button type="button" class="btn btn-ghost" onclick="editGoal('${g.id}')">Editar</button>
            <button type="button" class="btn btn-danger" onclick="deleteGoal('${g.id}')">Borrar</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderDayGoals() {
  const list = goalsCache.filter((g) => (activeFilter === "all" ? true : g.status === activeFilter));
  if (!list.length) {
    els.dayGoalsList.innerHTML = `<div class="panel-card muted-sm">Sin objetivos en este filtro.</div>`;
    return;
  }

  els.dayGoalsList.innerHTML = list
    .map((g) => {
      const isCurrent = runtimeState.goalId === g.id && runtimeState.status !== "idle";
      const ms = isCurrent ? getElapsedMs() : g.elapsedMs || 0;
      const score = g.score ?? computeScore(ms, g.estimatedMinutes).score;
      const flower = getFlower(score);

      const mark =
        g.status === "done"
          ? `<span class="mark-box is-done">✓</span>`
          : g.status === "cancelled"
          ? `<span class="mark-box is-cancelled">✕</span>`
          : `<span class="mark-box">•</span>`;

      return `
        <div class="goal-item">
          <div class="goal-main">
            ${mark}
            <img src="${flower.url}" alt="Flor" class="mini-flower" style="border-color:${flower.color}" />
            <div>
              <div class="goal-title">${esc(g.title)}</div>
              <div class="goal-sub">${g.time} · Est: ${g.estimatedMinutes}m · ${formatTime(ms)}${
        g.score != null ? ` · <strong>${g.score}/10</strong>` : ""
      }</div>
            </div>
          </div>
          <div class="goal-actions">
            ${
              g.status !== "done"
                ? `<button type="button" class="btn btn-primary" onclick="startSession('${g.id}')">${
                    isCurrent && runtimeState.status === "running" ? "Activo" : "Iniciar"
                  }</button>
                   <button type="button" class="btn btn-success" onclick="openEvidenceModal('${g.id}')">Acabado</button>
                   <button type="button" class="btn btn-danger" onclick="cancelSession('${g.id}')">Cancelar</button>`
                : `<button type="button" class="btn btn-ghost" onclick="openEvidenceModal('${g.id}')">Ver foto ✓</button>`
            }
          </div>
        </div>
      `;
    })
    .join("");
}

function renderRecords() {
  const map = new Map();
  goalsCache.forEach((g) => {
    if (!map.has(g.date)) map.set(g.date, []);
    map.get(g.date).push(g);
  });

  const days = Array.from(map.entries())
    .map(([date, items]) => {
      const scored = items.filter((x) => x.score != null);
      const avg = scored.length
        ? Number((scored.reduce((a, b) => a + Number(b.score), 0) / scored.length).toFixed(2))
        : 0;
      const done = items.filter((x) => x.status === "done").length;
      const totalMs = items.reduce((a, b) => a + (b.elapsedMs || 0), 0);
      return { date, items, avg, done, totalMs };
    })
    .sort((a, b) => b.avg - a.avg || b.done - a.done);

  if (!days.length) {
    els.recordsRanking.innerHTML = `<div class="panel-card muted-sm">Todavía no hay días en Récords.</div>`;
    return;
  }

  els.recordsRanking.innerHTML = days
    .map((d, idx) => {
      const flower = getFlower(d.avg || 1);
      const entries = d.items
        .map((it) => {
          const st = it.status === "done" ? "✓" : it.status === "cancelled" ? "✕" : "•";
          return `
            <div class="record-entry">
              <div><strong>${esc(it.title)}</strong> <span class="muted-xs">${st}</span></div>
              <div class="goal-sub">${formatTime(it.elapsedMs || 0)} · ${
            it.score != null ? `${it.score}/10` : "--"
          }</div>
              ${
                it.evidenceDataUrl
                  ? `<img src="${it.evidenceDataUrl}" alt="Evidencia" class="evidence-thumb" />`
                  : `<div class="muted-xs">Sin foto</div>`
              }
            </div>
          `;
        })
        .join("");

      return `
        <article class="record-day-card">
          <div class="record-day-top">
            <div class="goal-main">
              <span class="badge">#${idx + 1}</span>
              <img src="${flower.url}" alt="Flor" class="mini-flower" style="border-color:${flower.color}" />
              <div>
                <div class="goal-title">${d.date}</div>
                <div class="goal-sub">Hechos: ${d.done}/${d.items.length} · Total: ${formatTime(d.totalMs)}</div>
              </div>
            </div>
            <span class="badge" style="color:${flower.color}">Promedio: ${d.avg}/10</span>
          </div>
          <div class="record-entries">${entries}</div>
        </article>
      `;
    })
    .join("");
}

function renderAll() {
  renderCreated();
  renderDayGoals();
  renderRecords();
  updateConsole();
}

function esc(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function bindEvents() {
  els.tabs.forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  els.goalForm.addEventListener("submit", onFormSubmit);
  els.cancelEditBtn.addEventListener("click", resetForm);

  els.btnPauseResume.addEventListener("click", togglePause);
  els.btnFinish.addEventListener("click", () => runtimeState.goalId && openEvidenceModal(runtimeState.goalId));
  els.btnCancelActive.addEventListener("click", () => runtimeState.goalId && cancelSession(runtimeState.goalId));

  els.filterChips.forEach((c) => {
    c.addEventListener("click", () => {
      els.filterChips.forEach((x) => x.classList.remove("is-active"));
      c.classList.add("is-active");
      activeFilter = c.dataset.filter;
      renderDayGoals();
    });
  });

  els.btnCloseModal.addEventListener("click", closeEvidenceModal);
  els.evidenceInput.addEventListener("change", onEvidenceFile);
  els.btnConfirmEvidence.addEventListener("click", confirmFinish);

  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "visible") {
      updateConsole();
      renderDayGoals();
      await requestWakeLock();
    } else {
      await releaseWakeLock();
    }
  });

  setInterval(() => {
    if (runtimeState.status === "running") updateConsole();
  }, 1000);
}

async function init() {
  resetForm();
  bindEvents();
  try {
    db = await openDB();
    goalsCache = await getAllGoals();
    await loadRuntime();
    if (runtimeState.status === "running" && runtimeState.goalId) {
      await requestWakeLock();
    }
    renderAll();
  } catch (err) {
    console.error(err);
    showToast("Error con IndexedDB");
  } finally {
    setTimeout(() => els.loadingScreen.classList.add("is-done"), 300);
  }
}

window.editGoal = editGoal;
window.deleteGoal = deleteGoal;
window.startSession = startSession;
window.openEvidenceModal = openEvidenceModal;
window.cancelSession = cancelSession;

init();
