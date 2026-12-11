const DB_NAME = "FlowyFitDB";
const DB_VERSION = 1;
const STORE_GOALS = "goals";
const STORE_RUNTIME = "runtime";

const FLOWER_ASSETS = {
  green: {
    url: "https://i.imgur.com/gdtazbn.png",
    color: "#38d996",
    label: "Óptimo"
  },
  yellow: {
    url: "https://i.imgur.com/2yhkReG.png",
    color: "#ffd43b",
    label: "Cumplido"
  },
  orange: {
    url: "https://i.imgur.com/qUnKoZN.png",
    color: "#ff922b",
    label: "Apretado"
  },
  red: {
    url: "https://i.imgur.com/eMA9V9s.png",
    color: "#ff5252",
    label: "Pesado"
  },
  purple: {
    url: "https://i.imgur.com/NZ285le.png",
    color: "#b15dff",
    label: "Al límite"
  }
};

let db = null;
let goalsCache = [];
let activeFilter = "all";
let wakeLockSentinel = null;
let pendingEvidenceDataUrl = null;

// Estado en memoria del cronómetro persistente
let runtimeState = {
  key: "activeSession",
  goalId: null,
  status: "idle", // "idle" | "running" | "paused"
  startedAt: null, // timestamp ms cuando empezó el tramo actual
  accumulatedMs: 0 // ms acumulados antes del tramo actual
};

// Elementos del DOM
const els = {
  loadingScreen: document.getElementById("loading-screen"),
  apiStatus: document.getElementById("api-status"),
  tabs: document.querySelectorAll(".tab-btn"),
  panels: document.querySelectorAll(".tab-panel"),

  // Crear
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

  // Objetivos y consola
  activeGoalTitle: document.getElementById("active-goal-title"),
  activeGoalMeta: document.getElementById("active-goal-meta"),
  liveTimer: document.getElementById("live-timer"),
  liveScorePreview: document.getElementById("live-score-preview"),
  btnPauseResume: document.getElementById("btn-pause-resume"),
  btnFinish: document.getElementById("btn-finish"),
  btnCancelActive: document.getElementById("btn-cancel-active"),
  activeFlowerRing: document.getElementById("active-flower-ring"),
  activeFlowerImg: document.getElementById("active-flower-img"),
  activeFlowerLabel: document.getElementById("active-flower-label"),
  dayGoalsList: document.getElementById("day-goals-list"),
  filterChips: document.querySelectorAll(".chip"),

  // Récords
  recordsRanking: document.getElementById("records-ranking"),

  // Modal evidencia
  evidenceModal: document.getElementById("evidence-modal"),
  evidenceInput: document.getElementById("evidence-input"),
  evidenceFileLabel: document.getElementById("evidence-file-label"),
  evidencePreviewWrap: document.getElementById("evidence-preview-wrap"),
  evidencePreviewImg: document.getElementById("evidence-preview-img"),
  finalScoreSummary: document.getElementById("final-score-summary"),
  btnCloseModal: document.getElementById("btn-close-modal"),
  btnConfirmEvidence: document.getElementById("btn-confirm-evidence"),

  // Toast
  toast: document.getElementById("toast")
};

function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    els.toast.classList.add("hidden");
  }, 2600);
}

// --- IndexedDB ---
function openDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const database = event.target.result;
      if (!database.objectStoreNames.contains(STORE_GOALS)) {
        const goalStore = database.createObjectStore(STORE_GOALS, { keyPath: "id" });
        goalStore.createIndex("date", "date", { unique: false });
      }
      if (!database.objectStoreNames.contains(STORE_RUNTIME)) {
        database.createObjectStore(STORE_RUNTIME, { keyPath: "key" });
      }
    };

    req.onsuccess = (event) => resolve(event.target.result);
    req.onerror = (event) => reject(event.target.error);
  });
}

function dbGetAllGoals() {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GOALS, "readonly");
    const store = tx.objectStore(STORE_GOALS);
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function dbPutGoal(goal) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GOALS, "readwrite");
    const store = tx.objectStore(STORE_GOALS);
    const req = store.put(goal);
    req.onsuccess = () => resolve(goal);
    req.onerror = () => reject(req.error);
  });
}

function dbDeleteGoal(id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GOALS, "readwrite");
    const store = tx.objectStore(STORE_GOALS);
    const req = store.delete(id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function dbSaveRuntime() {
  return new Promise((resolve, reject) => {
    if (!db) return resolve();
    const tx = db.transaction(STORE_RUNTIME, "readwrite");
    const store = tx.objectStore(STORE_RUNTIME);
    const req = store.put(runtimeState);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function dbLoadRuntime() {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_RUNTIME, "readonly");
    const store = tx.objectStore(STORE_RUNTIME);
    const req = store.get("activeSession");
    req.onsuccess = () => {
      if (req.result) {
        runtimeState = { ...runtimeState, ...req.result };
      }
      resolve(runtimeState);
    };
    req.onerror = () => reject(req.error);
  });
}

// --- APIs de confiabilidad: marcas de tiempo + Page Visibility + Wake Lock ---
async function requestWakeLockIfVisible() {
  if (!("wakeLock" in navigator) || document.visibilityState !== "visible") {
    return;
  }
  if (runtimeState.status !== "running") {
    return;
  }
  try {
    wakeLockSentinel = await navigator.wakeLock.request("screen");
  } catch (_) {
    // Algunos navegadores bloquean Wake Lock en ciertos estados; Date.now() sigue cubriendo el tiempo real
  }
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

function formatDuration(ms) {
  const totalSec = Math.floor(Math.max(0, ms) / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return [hrs, mins, secs].map((n) => String(n).padStart(2, "0")).join(":");
}

// --- Calificación 1 a 10 y flor correspondiente ---
function calculateScore(elapsedMs, estimatedMinutes) {
  const estMs = Math.max(1, Number(estimatedMinutes || 1)) * 60 * 1000;
  const ratio = elapsedMs / estMs;

  // Si tardas hasta el 100% del tiempo estimado (o menos): 10.0
  // Si te pasas del tiempo estimado, baja gradualmente hasta mínimo 1.0
  let rawScore = 10;
  if (ratio > 1) {
    rawScore = 10 - (ratio - 1) * 7.5;
  }
  const clamped = Math.max(1, Math.min(10, Number(rawScore.toFixed(1))));
  const efficiencyPct = Math.max(5, Math.min(100, Math.round((1 / Math.max(1, ratio)) * 100)));

  return { score: clamped, efficiencyPct };
}

function getFlowerByScore(score) {
  if (score >= 8) return FLOWER_ASSETS.green;
  if (score >= 5) return FLOWER_ASSETS.yellow;
  if (score >= 4) return FLOWER_ASSETS.orange;
  if (score >= 3) return FLOWER_ASSETS.red;
  return FLOWER_ASSETS.purple;
}

function applyFlowerVisual(flowerObj, scoreText) {
  els.activeFlowerImg.src = flowerObj.url;
  els.activeFlowerRing.style.borderColor = flowerObj.color;
  els.activeFlowerRing.style.boxShadow = `0 0 24px ${flowerObj.color}55`;
  els.activeFlowerLabel.textContent =
    scoreText !== null
      ? `Calificación: ${scoreText}/10 · ${flowerObj.label}`
      : `Calificación: --/10`;
}

// --- Navegación por pestañas ---
function switchTab(tabName) {
  els.tabs.forEach((btn) => {
    const isMatch = btn.dataset.tab === tabName;
    btn.classList.toggle("is-active", isMatch);
    btn.setAttribute("aria-selected", String(isMatch));
  });

  els.panels.forEach((panel) => {
    panel.classList.toggle("is-active", panel.id === `tab-${tabName}`);
  });

  if (tabName === "records") {
    renderRecords();
  }
}

// --- CRUD de objetivos ---
function resetForm() {
  els.goalEditId.value = "";
  els.goalTitle.value = "";
  els.goalDate.value = getTodayISO();
  els.goalTime.value = "18:00";
  els.goalEstimated.value = "25";
  els.goalNote.value = "";
  els.saveGoalBtn.textContent = "Guardar objetivo";
  els.cancelEditBtn.classList.add("hidden");
}

function getTodayISO() {
  const now = new Date();
  const offset = now.getTimezoneOffset();
  const local = new Date(now.getTime() - offset * 60000);
  return local.toISOString().slice(0, 10);
}

async function handleGoalSubmit(event) {
  event.preventDefault();
  const title = els.goalTitle.value.trim();
  const date = els.goalDate.value;
  const time = els.goalTime.value;
  const estimatedMinutes = Math.max(1, Number(els.goalEstimated.value || 1));
  const note = els.goalNote.value.trim();

  if (!title || !date || !time) return;

  const editingId = els.goalEditId.value;
  if (editingId) {
    const existing = goalsCache.find((g) => g.id === editingId);
    if (existing) {
      const updated = {
        ...existing,
        title,
        date,
        time,
        estimatedMinutes,
        note
      };
      await dbPutGoal(updated);
      showToast("Objetivo actualizado");
    }
  } else {
    const newGoal = {
      id: `goal_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      title,
      date,
      time,
      estimatedMinutes,
      note,
      status: "pending", // "pending" | "done" | "cancelled"
      elapsedMs: 0,
      score: null,
      efficiencyPct: null,
      evidenceDataUrl: null,
      completedAt: null
    };
    await dbPutGoal(newGoal);
    showToast("Objetivo guardado");
  }

  goalsCache = await dbGetAllGoals();
  resetForm();
  renderAll();
}

function startEditingGoal(goalId) {
  const goal = goalsCache.find((g) => g.id === goalId);
  if (!goal) return;

  els.goalEditId.value = goal.id;
  els.goalTitle.value = goal.title;
  els.goalDate.value = goal.date;
  els.goalTime.value = goal.time;
  els.goalEstimated.value = goal.estimatedMinutes;
  els.goalNote.value = goal.note || "";
  els.saveGoalBtn.textContent = "Actualizar objetivo";
  els.cancelEditBtn.classList.remove("hidden");
  switchTab("crear");
  els.goalTitle.focus();
}

async function removeGoal(goalId) {
  if (runtimeState.goalId === goalId) {
    runtimeState = {
      key: "activeSession",
      goalId: null,
      status: "idle",
      startedAt: null,
      accumulatedMs: 0
    };
    await dbSaveRuntime();
    await releaseWakeLock();
  }
  await dbDeleteGoal(goalId);
  goalsCache = await dbGetAllGoals();
  showToast("Objetivo eliminado");
  renderAll();
}

// --- Control del cronómetro y estados ---
async function startGoalSession(goalId) {
  if (runtimeState.status === "running" && runtimeState.goalId && runtimeState.goalId !== goalId) {
    // Guarda progreso previo si había otro corriendo
    const prevGoal = goalsCache.find((g) => g.id === runtimeState.goalId);
    if (prevGoal) {
      prevGoal.elapsedMs = getElapsedMs();
      await dbPutGoal(prevGoal);
    }
  }

  const goal = goalsCache.find((g) => g.id === goalId);
  if (!goal) return;

  goal.status = "pending";
  await dbPutGoal(goal);

  runtimeState = {
    key: "activeSession",
    goalId: goal.id,
    status: "running",
    startedAt: Date.now(),
    accumulatedMs: goal.elapsedMs || 0
  };

  await dbSaveRuntime();
  await requestWakeLockIfVisible();
  goalsCache = await dbGetAllGoals();
  updateConsoleUI();
  renderDayGoals();
  showToast(`Iniciado: ${goal.title}`);
}

async function togglePauseResume() {
  if (!runtimeState.goalId) return;

  if (runtimeState.status === "running") {
    runtimeState.accumulatedMs = getElapsedMs();
    runtimeState.startedAt = null;
    runtimeState.status = "paused";
    await releaseWakeLock();
    await dbSaveRuntime();

    const goal = goalsCache.find((g) => g.id === runtimeState.goalId);
    if (goal) {
      goal.elapsedMs = runtimeState.accumulatedMs;
      await dbPutGoal(goal);
    }
    showToast("Temporizador pausado");
  } else if (runtimeState.status === "paused") {
    runtimeState.startedAt = Date.now();
    runtimeState.status = "running";
    await requestWakeLockIfVisible();
    await dbSaveRuntime();
    showToast("Temporizador reanudado");
  }

  updateConsoleUI();
}

async function cancelGoal(goalId) {
  const goal = goalsCache.find((g) => g.id === goalId);
  if (!goal) return;

  const isCurrent = runtimeState.goalId === goalId;
  const finalMs = isCurrent ? getElapsedMs() : goal.elapsedMs || 0;

  goal.status = "cancelled";
  goal.elapsedMs = finalMs;
  goal.score = 1;
  goal.efficiencyPct = 0;
  await dbPutGoal(goal);

  if (isCurrent) {
    runtimeState = {
      key: "activeSession",
      goalId: null,
      status: "idle",
      startedAt: null,
      accumulatedMs: 0
    };
    await dbSaveRuntime();
    await releaseWakeLock();
  }

  goalsCache = await dbGetAllGoals();
  updateConsoleUI();
  renderAll();
  showToast("Marcado como cancelado (✕)");
}

// --- Evidencia y finalización ---
function openFinishModal(goalId) {
  const goal = goalsCache.find((g) => g.id === goalId);
  if (!goal) return;

  const elapsedMs = runtimeState.goalId === goal.id ? getElapsedMs() : goal.elapsedMs || 0;
  const { score, efficiencyPct } = calculateScore(elapsedMs, goal.estimatedMinutes);
  const flower = getFlowerByScore(score);

  pendingEvidenceDataUrl = goal.evidenceDataUrl || null;
  els.evidenceInput.value = "";
  els.evidenceFileLabel.textContent = "Toca aquí para abrir cámara o galería";

  if (pendingEvidenceDataUrl) {
    els.evidencePreviewImg.src = pendingEvidenceDataUrl;
    els.evidencePreviewWrap.classList.remove("hidden");
    els.btnConfirmEvidence.disabled = false;
  } else {
    els.evidencePreviewWrap.classList.add("hidden");
    els.btnConfirmEvidence.disabled = true;
  }

  els.finalScoreSummary.innerHTML = `
    Tiempo real: <strong>${formatDuration(elapsedMs)}</strong> · Estimado: <strong>${goal.estimatedMinutes} min</strong><br/>
    Calificación: <strong style="color:${flower.color}">${score}/10 (${flower.label})</strong> · Rendimiento: <strong>${efficiencyPct}%</strong>
  `;

  els.evidenceModal.dataset.targetGoalId = goal.id;
  els.evidenceModal.classList.remove("hidden");
}

function closeFinishModal() {
  els.evidenceModal.classList.add("hidden");
  delete els.evidenceModal.dataset.targetGoalId;
  pendingEvidenceDataUrl = null;
}

function handleEvidenceFileChange(event) {
  const file = event.target.files && event.target.files[0];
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

async function confirmFinishWithEvidence() {
  const goalId = els.evidenceModal.dataset.targetGoalId;
  const goal = goalsCache.find((g) => g.id === goalId);
  if (!goal || !pendingEvidenceDataUrl) return;

  const elapsedMs = runtimeState.goalId === goal.id ? getElapsedMs() : goal.elapsedMs || 0;
  const { score, efficiencyPct } = calculateScore(elapsedMs, goal.estimatedMinutes);

  goal.status = "done";
  goal.elapsedMs = elapsedMs;
  goal.score = score;
  goal.efficiencyPct = efficiencyPct;
  goal.evidenceDataUrl = pendingEvidenceDataUrl;
  goal.completedAt = new Date().toISOString();

  await dbPutGoal(goal);

  if (runtimeState.goalId === goal.id) {
    runtimeState = {
      key: "activeSession",
      goalId: null,
      status: "idle",
      startedAt: null,
      accumulatedMs: 0
    };
    await dbSaveRuntime();
    await releaseWakeLock();
  }

  goalsCache = await dbGetAllGoals();
  closeFinishModal();
  updateConsoleUI();
  renderAll();
  showToast(`Completado ✓ · Calificación ${score}/10`);
}

// --- Renderizado ---
function updateConsoleUI() {
  const activeGoal = runtimeState.goalId
    ? goalsCache.find((g) => g.id === runtimeState.goalId)
    : null;

  if (!activeGoal || runtimeState.status === "idle") {
    els.activeGoalTitle.textContent = "Ningún objetivo iniciado";
    els.activeGoalMeta.textContent = "Selecciona \"Iniciar\" en cualquiera de tus objetivos de abajo.";
    els.liveTimer.textContent = "00:00:00";
    els.liveScorePreview.textContent = "Estimado: -- min · Calificación proyectada: --/10";
    els.btnPauseResume.disabled = true;
    els.btnPauseResume.textContent = "Pausar";
    els.btnFinish.disabled = true;
    els.btnCancelActive.disabled = true;
    applyFlowerVisual(FLOWER_ASSETS.green, null);
    return;
  }

  const elapsedMs = getElapsedMs();
  const { score, efficiencyPct } = calculateScore(elapsedMs, activeGoal.estimatedMinutes);
  const flower = getFlowerByScore(score);

  els.activeGoalTitle.textContent = activeGoal.title;
  els.activeGoalMeta.textContent = `${activeGoal.date} · ${activeGoal.time} · Estimado: ${activeGoal.estimatedMinutes} min`;
  els.liveTimer.textContent = formatDuration(elapsedMs);
  els.liveScorePreview.textContent = `Eficiencia: ${efficiencyPct}% · Calificación actual: ${score}/10`;

  els.btnPauseResume.disabled = false;
  els.btnPauseResume.textContent = runtimeState.status === "paused" ? "Reanudar" : "Pausar";
  els.btnFinish.disabled = false;
  els.btnCancelActive.disabled = false;

  applyFlowerVisual(flower, score);
}

function renderCreatedList() {
  els.createdCount.textContent = String(goalsCache.length);

  if (goalsCache.length === 0) {
    els.createdList.innerHTML = `<div class="card muted">Aún no has creado objetivos. Llena el formulario de arriba para empezar.</div>`;
    return;
  }

  const sorted = [...goalsCache].sort((a, b) =>
    `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`)
  );

  els.createdList.innerHTML = sorted
    .map((goal) => {
      const mark =
        goal.status === "done"
          ? `<span class="status-mark is-done">✓</span>`
          : goal.status === "cancelled"
          ? `<span class="status-mark is-cancelled">✕</span>`
          : `<span class="status-mark">•</span>`;

      return `
        <div class="goal-item">
          <div class="goal-main">
            ${mark}
            <div>
              <div class="goal-title">${escapeHTML(goal.title)}</div>
              <div class="goal-sub">${goal.date} a las ${goal.time} · Estimado: ${goal.estimatedMinutes} min${
        goal.note ? ` · ${escapeHTML(goal.note)}` : ""
      }</div>
            </div>
          </div>
          <div class="goal-actions">
            <button type="button" class="btn btn-ghost" onclick="startEditingGoal('${goal.id}')">Editar</button>
            <button type="button" class="btn btn-danger" onclick="removeGoal('${goal.id}')">Borrar</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderDayGoals() {
  const filtered = goalsCache.filter((goal) => {
    if (activeFilter === "all") return true;
    return goal.status === activeFilter;
  });

  if (filtered.length === 0) {
    els.dayGoalsList.innerHTML = `<div class="card muted">No hay objetivos en este filtro.</div>`;
    return;
  }

  els.dayGoalsList.innerHTML = filtered
    .map((goal) => {
      const isCurrent = runtimeState.goalId === goal.id && runtimeState.status !== "idle";
      const displayMs = isCurrent ? getElapsedMs() : goal.elapsedMs || 0;
      const scoreVal = goal.score ?? calculateScore(displayMs, goal.estimatedMinutes).score;
      const flower = getFlowerByScore(scoreVal);

      let statusBadge = `<span class="status-mark">•</span>`;
      if (goal.status === "done") {
        statusBadge = `<span class="status-mark is-done">✓</span>`;
      } else if (goal.status === "cancelled") {
        statusBadge = `<span class="status-mark is-cancelled">✕</span>`;
      }

      return `
        <div class="goal-item">
          <div class="goal-main">
            ${statusBadge}
            <img src="${flower.url}" alt="Flor ${scoreVal}/10" class="goal-mini-flower" style="border-color:${flower.color}" />
            <div>
              <div class="goal-title">${escapeHTML(goal.title)}</div>
              <div class="goal-sub">
                ${goal.time} · Est: ${goal.estimatedMinutes} min · Tiempo: ${formatDuration(displayMs)}
                ${goal.score != null ? ` · Nota: <strong>${goal.score}/10</strong>` : ""}
              </div>
            </div>
          </div>
          <div class="goal-actions">
            ${
              goal.status !== "done"
                ? `<button type="button" class="btn btn-primary" onclick="startGoalSession('${goal.id}')">${
                    isCurrent && runtimeState.status === "running" ? "Corriendo..." : "Iniciar"
                  }</button>
                   <button type="button" class="btn btn-success" onclick="openFinishModal('${goal.id}')">Acabado</button>
                   <button type="button" class="btn btn-danger" onclick="cancelGoal('${goal.id}')">Cancelar</button>`
                : `<button type="button" class="btn btn-ghost" onclick="openFinishModal('${goal.id}')">Ver / cambiar foto</button>`
            }
          </div>
        </div>
      `;
    })
    .join("");
}

function renderRecords() {
  const byDate = new Map();

  goalsCache.forEach((goal) => {
    if (!byDate.has(goal.date)) {
      byDate.set(goal.date, []);
    }
    byDate.get(goal.date).push(goal);
  });

  const rankedDays = Array.from(byDate.entries())
    .map(([date, items]) => {
      const evaluated = items.filter((g) => g.score != null);
      const avgScore =
        evaluated.length > 0
          ? Number(
              (evaluated.reduce((acc, g) => acc + Number(g.score), 0) / evaluated.length).toFixed(2)
            )
          : 0;
      const doneCount = items.filter((g) => g.status === "done").length;
      const totalMs = items.reduce((acc, g) => acc + (g.elapsedMs || 0), 0);

      return { date, items, avgScore, doneCount, totalMs };
    })
    .sort((a, b) => b.avgScore - a.avgScore || b.doneCount - a.doneCount);

  if (rankedDays.length === 0) {
    els.recordsRanking.innerHTML = `<div class="card muted">Todavía no hay días registrados en Récords.</div>`;
    return;
  }

  els.recordsRanking.innerHTML = rankedDays
    .map((day, idx) => {
      const flower = getFlowerByScore(day.avgScore || 1);
      const entriesHTML = day.items
        .map((item) => {
          const markText =
            item.status === "done"
              ? "✓ Hecho"
              : item.status === "cancelled"
              ? "✕ Cancelado"
              : "• Pendiente";

          return `
            <div class="record-entry-box">
              <div><strong>${escapeHTML(item.title)}</strong> <span class="muted">(${markText})</span></div>
              <div class="goal-sub">Tiempo: ${formatDuration(item.elapsedMs || 0)} · Nota: ${
            item.score != null ? `${item.score}/10` : "--"
          }</div>
              ${
                item.evidenceDataUrl
                  ? `<img src="${item.evidenceDataUrl}" alt="Evidencia de ${escapeHTML(
                      item.title
                    )}" class="evidence-thumb" />`
                  : `<div class="goal-sub muted">Sin foto de evidencia</div>`
              }
            </div>
          `;
        })
        .join("");

      return `
        <article class="record-day-card">
          <div class="record-day-header">
            <div class="goal-main">
              <span class="record-rank-badge">#${idx + 1}</span>
              <img src="${flower.url}" alt="Flor día" class="goal-mini-flower" style="border-color:${flower.color}" />
              <div>
                <div class="goal-title">${day.date}</div>
                <div class="goal-sub">
                  Completados: ${day.doneCount}/${day.items.length} · Tiempo total: ${formatDuration(day.totalMs)}
                </div>
              </div>
            </div>
            <div class="record-rank-badge" style="color:${flower.color}">
              Promedio: ${day.avgScore}/10
            </div>
          </div>
          <div class="record-entries">${entriesHTML}</div>
        </article>
      `;
    })
    .join("");
}

function renderAll() {
  renderCreatedList();
  renderDayGoals();
  renderRecords();
  updateConsoleUI();
}

function escapeHTML(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// --- Eventos ---
function bindEvents() {
  els.tabs.forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  els.goalForm.addEventListener("submit", handleGoalSubmit);
  els.cancelEditBtn.addEventListener("click", resetForm);

  els.btnPauseResume.addEventListener("click", togglePauseResume);
  els.btnFinish.addEventListener("click", () => {
    if (runtimeState.goalId) openFinishModal(runtimeState.goalId);
  });
  els.btnCancelActive.addEventListener("click", () => {
    if (runtimeState.goalId) cancelGoal(runtimeState.goalId);
  });

  els.filterChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      els.filterChips.forEach((c) => c.classList.remove("is-active"));
      chip.classList.add("is-active");
      activeFilter = chip.dataset.filter;
      renderDayGoals();
    });
  });

  els.btnCloseModal.addEventListener("click", closeFinishModal);
  els.evidenceInput.addEventListener("change", handleEvidenceFileChange);
  els.btnConfirmEvidence.addEventListener("click", confirmFinishWithEvidence);

  // Recalcular al instante cuando el usuario vuelve a abrir la pestaña o desbloquea el celular
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "visible") {
      updateConsoleUI();
      renderDayGoals();
      await requestWakeLockIfVisible();
    } else {
      await releaseWakeLock();
    }
  });

  // Bucle visual de 1 segundo
  setInterval(() => {
    if (runtimeState.status === "running") {
      updateConsoleUI();
    }
  }, 1000);
}

// --- Arranque ---
async function initApp() {
  resetForm();
  bindEvents();

  try {
    db = await openDatabase();
    goalsCache = await dbGetAllGoals();
    await dbLoadRuntime();

    if (runtimeState.status === "running" && runtimeState.goalId) {
      await requestWakeLockIfVisible();
    }

    renderAll();
  } catch (err) {
    console.error("Error iniciando FlowyFit:", err);
    showToast("No se pudo abrir IndexedDB");
  } finally {
    setTimeout(() => {
      els.loadingScreen.classList.add("is-done");
    }, 350);
  }
}

window.startEditingGoal = startEditingGoal;
window.removeGoal = removeGoal;
window.startGoalSession = startGoalSession;
window.openFinishModal = openFinishModal;
window.cancelGoal = cancelGoal;

initApp();
