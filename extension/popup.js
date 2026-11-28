const elements = Object.fromEntries([
  "connectionDot", "connectionLabel", "connectionDetail", "connectionCard", "headerStatus",
  "progressSummary", "progressPercent", "currentCard", "currentPromptLabel", "timingSettingsSummary",
  "normalIntervalSelect", "normalIntervalCustom", "periodicPauseEnabled",
  "periodicPauseControls", "periodicPauseEverySelect", "periodicPauseEveryCustom",
  "periodicPauseDurationSelect", "periodicPauseDurationCustom", "countdownStatus",
  "periodicProgress",
  "diagnoseButton", "diagnosticOutput", "prepareButton", "preparationOutput",
  "observeButton", "stopObservationButton", "observationOutput",
  "clearPromptsButton",
  "progressBar", "progressDetail", "queueMessage", "startButton", "pauseButton", "resumeButton", "stopButton",
  "currentPrompt", "generationStatus", "promptInput", "splitMode", "importButton", "totalCount",
  "completedCount", "sceneList", "editPrompt", "saveEditButton", "retryButton",
  "confirmCompletedButton", "notice", "queueEmpty", "queueDetails", "queueDisclosureLabel",
  "promptEditorDetails", "activityAlert", "activityList"
].map(id => [id, document.getElementById(id)]));

const NORMAL_INTERVAL_PRESETS = ["5", "10", "15", "20", "30", "45", "60"];
const PERIODIC_COUNT_PRESETS = ["10", "15", "20", "25", "30", "50"];
const PERIODIC_DURATION_PRESETS = ["30", "60", "120", "180", "300"];
let timingSettingsSaveChain = Promise.resolve();

let state;
let selectedPromptId = null;
let queueDisclosureInitialized = false;
let renderedPromptCount = 0;
let lastActivityKey = "";
let activityItems = [];
let observationState = { running: false, events: [] };
let flowStatus = {
  connected: false,
  automationReady: false,
  flowOpen: false,
  message: "Comprobando pestañas de Flow…"
};

async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response?.ok) throw new Error(response?.error ?? "No se pudo completar la operación.");
  return response.state;
}

function parsePrompts(text, splitMode) {
  const blocks = splitMode === "blank-lines"
    ? text.split(/\r?\n\s*\r?\n+/)
    : text.split(/^\s*---PROMPT---\s*$/m);
  return blocks.map(block => block.trim()).filter(Boolean);
}

function labelForStatus(status) {
  return ({
    pending: "Pendiente",
    processing: "Generando",
    completed: "Completada",
    error: "Error",
    retrying: "Reintentando",
    paused: "Pausada"
  })[status] ?? status;
}

function getActivityEntry(snapshot) {
  const queue = snapshot.queue;
  const current = snapshot.prompts.find(prompt => prompt.id === queue.currentPromptId);
  const countdown = queue.countdown;
  const sceneNumber = current?.sceneNumber ?? countdown?.nextSceneNumber;

  if (queue.status === "rate_limited") {
    return {
      level: "error",
      message: "Google Flow está limitando temporalmente las solicitudes. La automatización está pausada."
    };
  }
  if (queue.retryPending) {
    return {
      level: "warning",
      message: `Error temporal en la imagen ${sceneNumber ?? ""}. Reintentando automáticamente (${queue.retryAttempt}/3).`
    };
  }
  if (countdown) {
    const deadlineAt = Number(countdown.deadlineAt);
    const remainingMs = Number.isFinite(deadlineAt)
      ? deadlineAt - Date.now()
      : Number(countdown.remainingMs) || 0;
    const seconds = Math.ceil(Math.max(0, remainingMs) / 1000);
    const paused = queue.status === "paused";
    return {
      level: paused ? "warning" : "info",
      message: countdown.type === "periodic"
        ? `Imagen ${countdown.completedCount} generada. Pausa periódica ${paused ? "pausada" : "activa"}. Próxima generación en ${seconds} s.`
        : `Imagen ${countdown.completedCount} generada. Próximo prompt en ${seconds} s${paused ? " · cuenta pausada" : ""}.`
    };
  }
  if (queue.status === "waiting_user") {
    return { level: "error", message: queue.message || "La automatización requiere intervención manual." };
  }
  if (queue.status === "completed_with_errors") {
    return { level: "warning", message: queue.message || "El proceso terminó con imágenes que requieren atención." };
  }
  if (queue.status === "completed") {
    return { level: "success", message: "Proceso completado. Todas las imágenes están listas." };
  }
  if (current?.status === "processing") {
    return { level: "processing", message: `Generando imagen ${current.sceneNumber}.` };
  }
  if (queue.status === "paused") {
    return { level: "warning", message: "Automatización pausada. Reanudá cuando quieras continuar." };
  }
  if (queue.message) {
    return { level: "info", message: queue.message };
  }
  return null;
}

function renderActivity() {
  const currentEntry = state ? getActivityEntry(state) : null;
  const showAlert = currentEntry && ["warning", "error"].includes(currentEntry.level);
  elements.activityAlert.hidden = !showAlert;
  if (showAlert) {
    elements.activityAlert.textContent = currentEntry.message;
    elements.activityAlert.dataset.level = currentEntry.level;
  }

  elements.activityList.replaceChildren();
  if (!activityItems.length) {
    const empty = document.createElement("li");
    empty.className = "activity-empty";
    empty.textContent = "La actividad reciente aparecerá aquí.";
    elements.activityList.append(empty);
    return;
  }
  for (const entry of activityItems) {
    const item = document.createElement("li");
    item.className = "activity-item";
    item.dataset.level = entry.level;
    item.textContent = entry.message;
    elements.activityList.append(item);
  }
}

function recordActivity(snapshot) {
  const entry = getActivityEntry(snapshot);
  if (!entry) {
    renderActivity();
    return;
  }
  const key = `${snapshot.queue.status}|${snapshot.queue.currentPromptId}|` +
    `${snapshot.queue.retryAttempt}|${snapshot.queue.countdown?.id ?? ""}|${entry.message}`;
  if (key !== lastActivityKey) {
    lastActivityKey = key;
    activityItems.unshift(entry);
    activityItems = activityItems.slice(0, 6);
  }
  renderActivity();
}

function render() {
  if (!state) return;
  const total = state.prompts.length;
  const completed = state.prompts.filter(prompt => prompt.status === "completed").length;
  const current = state.prompts.find(prompt => prompt.id === state.queue.currentPromptId);
  const next = state.prompts.find(prompt => prompt.status === "pending");
  const errors = state.prompts.filter(prompt => prompt.status === "error").length;
  const lastCompleted = state.prompts.find(prompt => prompt.id === state.queue.lastCompletedPromptId);
  const percent = total ? Math.round((completed / total) * 100) : 0;

  elements.totalCount.textContent = `${total} ${total === 1 ? "imagen" : "imágenes"}`;
  elements.completedCount.textContent = `${completed} completadas`;
  elements.progressSummary.textContent = `${completed} / ${total}`;
  elements.progressPercent.textContent = `${percent}%`;
  elements.progressBar.max = total;
  elements.progressBar.value = completed;
  elements.progressDetail.textContent =
    `Errores: ${errors} · Reintentos: ${state.queue.totalRetries ?? 0} · ` +
    `Última completada: ${lastCompleted?.sceneNumber ?? "—"}`;
  renderTimingSettings();
  renderCountdown();
  const periodicEvery = state.settings.periodicPauseEveryImages;
  if (state.queue.countdown?.type === "periodic") {
    elements.periodicProgress.textContent = "Pausa periódica en curso.";
  } else if (!state.settings.periodicPauseEnabled) {
    elements.periodicProgress.textContent = "Pausas periódicas desactivadas.";
  } else if (!next) {
    elements.periodicProgress.textContent = "No hay imágenes pendientes para otra pausa.";
  } else {
    const remainder = completed % periodicEvery;
    const untilPause = remainder === 0 ? periodicEvery : periodicEvery - remainder;
    elements.periodicProgress.textContent = `Próxima pausa periódica en ${untilPause} imágenes completadas.`;
  }

  const showNextPrompt = Boolean(
    !current &&
    next &&
    (state.queue.countdown || ["running", "paused", "rate_limited"].includes(state.queue.status))
  );
  const visiblePrompt = current ?? (showNextPrompt ? next : null);
  elements.currentPromptLabel.textContent = current
    ? `IMAGEN ${current.sceneNumber} · EN PROCESO`
    : showNextPrompt
      ? `SIGUIENTE · IMAGEN ${next?.sceneNumber ?? "—"}`
      : "IMAGEN ACTUAL";
  elements.currentPrompt.textContent = visiblePrompt?.text ?? "Sin imagen en proceso.";

  elements.queueMessage.textContent = state.queue.message || "Importá prompts para comenzar.";
  elements.queueMessage.classList.toggle("rate-limited", state.queue.status === "rate_limited");
  const exhausted = current?.lastError?.includes("agotaron los 3 reintentos");
  let generationStatus = ({
    idle: "Inactiva",
    running: "Generando imagen",
    paused: "Pausada",
    waiting_user: "Requiere intervención manual",
    completed: "Proceso completado",
    completed_with_errors: "Proceso completado con errores",
    stopped: "Detenida",
    rate_limited: "Automatización pausada por límite de velocidad"
  })[state.queue.status] ?? labelForStatus(state.queue.status);
  if (state.queue.status === "rate_limited") {
    generationStatus = "Límite de velocidad · pausada";
  } else if (exhausted) {
    generationStatus = "Reintentos agotados · intervención manual";
  } else if (current?.status === "error") {
    generationStatus = "Error · requiere intervención manual";
  } else if (current && state.queue.retryPending) {
    generationStatus = `Reintentando automáticamente ${state.queue.retryAttempt}/3`;
  } else if (state.queue.countdown) {
    generationStatus = state.queue.countdown.type === "periodic"
      ? state.queue.status === "paused" ? "Pausa periódica pausada" : "Pausa periódica"
      : state.queue.status === "paused" ? "Espera pausada" : "Esperando siguiente imagen";
  } else if (current && state.queue.status === "paused") {
    generationStatus = "Pausada · esperando imagen";
  } else if (current && state.queue.mode === "single_scene_test") {
    generationStatus = "Prueba supervisada · estado por verificar";
  } else if (current) {
    generationStatus = "Generación en curso";
  }

  elements.generationStatus.textContent = generationStatus;
  elements.generationStatus.classList.toggle("rate-limited", state.queue.status === "rate_limited");
  elements.generationStatus.classList.toggle("error", Boolean(exhausted) || current?.status === "error");
  elements.generationStatus.classList.toggle("processing", state.queue.status === "running" && !state.queue.countdown);
  elements.generationStatus.classList.toggle("paused", ["paused", "rate_limited"].includes(state.queue.status));
  elements.generationStatus.classList.toggle(
    "success",
    ["completed", "completed_with_errors"].includes(state.queue.status)
  );
  elements.connectionDot.classList.toggle("connected", flowStatus.connected);
  elements.connectionLabel.textContent = flowStatus.connected
    ? "Conectado"
    : flowStatus.flowOpen ? "Flow sin conexión" : "Desconectado";
  elements.connectionDetail.textContent = flowStatus.message;
  elements.connectionCard.title = flowStatus.message ?? "";
  const headerState = state.queue.status === "rate_limited" || state.queue.status === "paused"
    ? { label: state.queue.status === "rate_limited" ? "Límite de velocidad" : "Pausada", kind: "paused" }
    : state.queue.status === "waiting_user" || state.queue.status === "completed_with_errors" ||
        current?.status === "error"
      ? { label: "Requiere atención", kind: "error" }
      : state.queue.countdown?.type === "periodic"
        ? { label: "Pausa periódica", kind: "warning" }
        : state.queue.countdown
          ? { label: "En espera", kind: "warning" }
          : current?.status === "processing"
            ? { label: state.queue.retryPending ? "Reintentando" : "Procesando", kind: "processing" }
            : state.queue.status === "completed"
              ? { label: "Completada", kind: "success" }
              : { label: "Lista", kind: "idle" };
  elements.headerStatus.textContent = headerState.label;
  elements.headerStatus.dataset.state = headerState.kind;

  elements.diagnoseButton.disabled = !flowStatus.connected;
  elements.prepareButton.disabled = !flowStatus.promptPreparationReady ||
    ["running", "paused", "rate_limited"].includes(state.queue.status) ||
    state.prompts.some(prompt => prompt.status === "processing");
  const queueActive = ["running", "paused", "rate_limited"].includes(state.queue.status);
  elements.observeButton.disabled = !flowStatus.connected || observationState.running || queueActive;
  elements.stopObservationButton.disabled = !observationState.running || queueActive;

  const canStart = total > 0 && flowStatus.automationReady &&
    !["running", "paused", "rate_limited"].includes(state.queue.status);
  elements.startButton.disabled = !canStart;
  elements.importButton.disabled = ["running", "paused", "rate_limited"].includes(state.queue.status) ||
    state.prompts.some(prompt => prompt.status === "processing");
  elements.clearPromptsButton.disabled = total === 0 ||
    ["running", "paused", "rate_limited"].includes(state.queue.status) ||
    state.prompts.some(prompt => prompt.status === "processing");
  elements.pauseButton.disabled = state.queue.status !== "running";
  elements.resumeButton.disabled = !["paused", "rate_limited"].includes(state.queue.status);
  elements.stopButton.disabled = !["running", "paused", "waiting_user"].includes(state.queue.status);

  elements.queueEmpty.hidden = total > 0;
  elements.queueDetails.hidden = total === 0;
  elements.queueDisclosureLabel.textContent = `${total} imágenes · ${completed} completadas`;
  if (!queueDisclosureInitialized) {
    elements.queueDetails.open = total <= 8;
    queueDisclosureInitialized = true;
  } else if (renderedPromptCount === 0 && total > 8) {
    elements.queueDetails.open = false;
  }
  renderedPromptCount = total;
  if (state.queue.status === "waiting_user" && current?.status === "error") {
    selectedPromptId = current.id;
    elements.promptEditorDetails.open = true;
  }
  const expandedPromptIds = new Set(
    [...elements.sceneList.querySelectorAll(".scene-item[open]")].map(item => item.dataset.promptId)
  );
  elements.sceneList.replaceChildren();
  for (const prompt of state.prompts) {
    let displayStatus = prompt.status;
    if (prompt.id === state.queue.currentPromptId && state.queue.retryPending) {
      displayStatus = "retrying";
    } else if (prompt.id === state.queue.currentPromptId && state.queue.status === "paused") {
      displayStatus = "paused";
    } else if (
      state.queue.status === "paused" &&
      state.queue.countdown &&
      prompt.id === next?.id
    ) {
      displayStatus = "paused";
    }

    const item = document.createElement("details");
    item.className = `scene-item${prompt.id === selectedPromptId ? " selected" : ""}`;
    item.dataset.status = displayStatus;
    item.dataset.promptId = prompt.id;
    item.open = expandedPromptIds.has(prompt.id);
    if (prompt.lastError) item.title = prompt.lastError;
    const summary = document.createElement("summary");
    const number = document.createElement("span");
    number.className = "scene-number";
    number.textContent = String(prompt.sceneNumber).padStart(2, "0");
    const text = document.createElement("span");
    text.className = "scene-text";
    text.textContent = prompt.text;
    const status = document.createElement("span");
    status.className = `scene-state ${displayStatus}`;
    status.textContent = labelForStatus(displayStatus);
    summary.setAttribute("aria-label", `Imagen ${prompt.sceneNumber}: ${labelForStatus(displayStatus)}`);
    summary.append(number, text, status);

    const fullPrompt = document.createElement("p");
    fullPrompt.className = "scene-prompt-full";
    fullPrompt.textContent = prompt.text;
    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.className = "button button-secondary scene-edit-button";
    editButton.textContent = "Ver y editar prompt";
    editButton.addEventListener("click", () => {
      selectPrompt(prompt.id);
      elements.promptEditorDetails.open = true;
    });
    item.append(summary, fullPrompt, editButton);
    elements.sceneList.append(item);
  }
  updateSelection();
  recordActivity(state);
}

function selectPrompt(promptId) {
  selectedPromptId = promptId;
  updateSelection();
  render();
}

function updateSelection() {
  const prompt = state?.prompts.find(item => item.id === selectedPromptId);
  const rateLimited = state?.queue.status === "rate_limited";
  elements.editPrompt.value = prompt?.text ?? "";
  elements.editPrompt.disabled = !prompt || prompt.status === "processing" || rateLimited;
  elements.saveEditButton.disabled = !prompt || prompt.status === "processing" || rateLimited;
  elements.retryButton.disabled = !prompt || prompt.status !== "error" || rateLimited;
  elements.confirmCompletedButton.disabled = !prompt || prompt.status !== "error" || rateLimited;
}

function showNotice(message = "") {
  elements.notice.textContent = message;
}

function renderNumericSetting(select, customInput, value, presets) {
  const stringValue = String(value);
  select.value = presets.includes(stringValue) ? stringValue : "custom";
  customInput.hidden = select.value !== "custom";
  customInput.value = select.value === "custom" ? stringValue : "";
}

function renderTimingSettings() {
  renderNumericSetting(
    elements.normalIntervalSelect,
    elements.normalIntervalCustom,
    state.settings.imageIntervalSeconds,
    NORMAL_INTERVAL_PRESETS
  );
  elements.periodicPauseEnabled.checked = state.settings.periodicPauseEnabled === true;
  elements.periodicPauseControls.hidden = !elements.periodicPauseEnabled.checked;
  renderNumericSetting(
    elements.periodicPauseEverySelect,
    elements.periodicPauseEveryCustom,
    state.settings.periodicPauseEveryImages,
    PERIODIC_COUNT_PRESETS
  );
  renderNumericSetting(
    elements.periodicPauseDurationSelect,
    elements.periodicPauseDurationCustom,
    state.settings.periodicPauseSeconds,
    PERIODIC_DURATION_PRESETS
  );
  elements.timingSettingsSummary.textContent = state.settings.periodicPauseEnabled
    ? `${state.settings.imageIntervalSeconds} s · Cada ${state.settings.periodicPauseEveryImages} / ${state.settings.periodicPauseSeconds} s`
    : `${state.settings.imageIntervalSeconds} s · Pausas desactivadas`;
}

function renderCountdown() {
  const countdown = state?.queue.countdown;
  if (!countdown) {
    elements.countdownStatus.textContent = "";
    return;
  }
  const deadlineAt = Number(countdown.deadlineAt);
  const remainingMs = Number.isFinite(deadlineAt)
    ? deadlineAt - Date.now()
    : Number(countdown.remainingMs) || 0;
  const seconds = Math.ceil(Math.max(0, remainingMs) / 1000);
  if (state.queue.status === "paused" || !Number.isFinite(deadlineAt)) {
    elements.countdownStatus.textContent = `Cuenta regresiva pausada · ${seconds} segundos restantes.`;
  } else if (countdown.type === "periodic") {
    elements.countdownStatus.textContent =
      `${countdown.completedCount} imágenes completadas. Pausa periódica activada. ` +
      `Próxima generación en ${seconds} segundos.`;
  } else {
    elements.countdownStatus.textContent = `Imagen completada. Próximo prompt en ${seconds} segundos.`;
  }
}

function readTimingSetting(select, customInput, label, maximum) {
  const value = select.value === "custom" ? Number(customInput.value) : Number(select.value);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${label}: ingresá un número entero entre 1 y ${maximum}.`);
  }
  return value;
}

function updateCustomInputVisibility() {
  elements.normalIntervalCustom.hidden = elements.normalIntervalSelect.value !== "custom";
  elements.periodicPauseEveryCustom.hidden = elements.periodicPauseEverySelect.value !== "custom";
  elements.periodicPauseDurationCustom.hidden = elements.periodicPauseDurationSelect.value !== "custom";
  elements.periodicPauseControls.hidden = !elements.periodicPauseEnabled.checked;
}

function saveTimingSettings() {
  let settings;
  try {
    settings = {
      imageIntervalSeconds: readTimingSetting(
        elements.normalIntervalSelect,
        elements.normalIntervalCustom,
        "El intervalo normal",
        86400
      ),
      periodicPauseEnabled: elements.periodicPauseEnabled.checked,
      periodicPauseEveryImages: readTimingSetting(
        elements.periodicPauseEverySelect,
        elements.periodicPauseEveryCustom,
        "La cantidad de imágenes entre pausas",
        10000
      ),
      periodicPauseSeconds: readTimingSetting(
        elements.periodicPauseDurationSelect,
        elements.periodicPauseDurationCustom,
        "La duración de la pausa periódica",
        86400
      )
    };
  } catch (error) {
    showNotice(error.message);
    return;
  }

  const operation = timingSettingsSaveChain.then(() =>
    send("APP_UPDATE_TIMING_SETTINGS", { settings })
  );
  timingSettingsSaveChain = operation.then(() => undefined, () => undefined);
  run(async () => {
    const updatedState = await operation;
    if (state?.queue.countdown) {
      showNotice("La espera en curso no cambia; esta configuración se aplicará en la próxima imagen.");
    } else if (state?.prompts.some(prompt => prompt.status === "processing")) {
      showNotice("La nueva configuración se aplicará después de completar la imagen actual.");
    }
    return updatedState;
  });
}

async function refresh() {
  state = await send("APP_GET_STATE");
  elements.splitMode.value = state.settings.splitMode;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  flowStatus = await send("APP_GET_FLOW_STATUS", { activeTabId: tab?.id ?? null });
  observationState = await send("APP_GET_FLOW_OBSERVATION");
  renderObservation();
  if (!state.prompts.some(prompt => prompt.id === selectedPromptId)) {
    selectedPromptId = state.prompts[0]?.id ?? null;
  }
  render();
}

function renderObservation() {
  const events = observationState.events ?? [];
  if (!events.length) {
    elements.observationOutput.textContent = observationState.running
      ? "Observación activa; todavía no se han observado cambios."
      : "La cola inicia la observación automáticamente durante el procesamiento.";
    return;
  }
  const visibleEvents = events.slice(-25);
  elements.observationOutput.textContent = [
    `Observación ${observationState.running ? "activa" : "detenida"} · ${events.length} cambios registrados`,
    `Mostrando los últimos ${visibleEvents.length}; máximo conservado: 100.`,
    JSON.stringify(visibleEvents, null, 2)
  ].join("\n\n");
}

async function run(action) {
  showNotice("");
  try {
    const result = await action();
    if (result) state = result;
    render();
  } catch (error) {
    showNotice(error.message);
  }
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.aiVideoStudioState?.newValue) {
    state = changes.aiVideoStudioState.newValue;
    if (!state.prompts.some(prompt => prompt.id === selectedPromptId)) {
      selectedPromptId = state.prompts[0]?.id ?? null;
    }
    render();
  }
  if (areaName === "session" && changes.flowDomObservation?.newValue) {
    observationState = changes.flowDomObservation.newValue;
    renderObservation();
  }
});

elements.diagnoseButton.addEventListener("click", async () => {
  showNotice("");
  elements.diagnoseButton.disabled = true;
  elements.diagnosticOutput.textContent = "Leyendo controles y atributos accesibles; no se enviará ningún prompt…";
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const result = await send("APP_DIAGNOSE_FLOW", { activeTabId: tab?.id ?? null });
    elements.diagnosticOutput.textContent = result.diagnostic
      ? `${result.message}\n\n${JSON.stringify(result.diagnostic, null, 2)}`
      : result.message;
  } catch (error) {
    elements.diagnosticOutput.textContent = "El diagnóstico falló.";
    showNotice(error.message);
  } finally {
    elements.diagnoseButton.disabled = !flowStatus.connected;
  }
});

elements.prepareButton.addEventListener("click", async () => {
  showNotice("");
  elements.prepareButton.disabled = true;
  elements.preparationOutput.textContent = "Preparando el próximo prompt; el botón de generación no se pulsará…";
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const result = await send("APP_PREPARE_NEXT_PROMPT", { activeTabId: tab?.id ?? null });
    elements.preparationOutput.textContent = result.ok
      ? `Escena ${result.sceneNumber} preparada. El botón está visible y habilitado. No se envió ni se marcó como completada.\n${JSON.stringify(result.inputEvents)}`
      : `${result.message ?? "No se pudo preparar el prompt."}${result.inputEvents ? `\nEventos: ${JSON.stringify(result.inputEvents)}` : ""}${result.button ? `\nBotón: ${JSON.stringify(result.button)}` : ""}`;
  } catch (error) {
    elements.preparationOutput.textContent = "No se pudo preparar el prompt.";
    showNotice(error.message);
  } finally {
    elements.prepareButton.disabled = !flowStatus.promptPreparationReady ||
      ["running", "paused", "rate_limited"].includes(state.queue.status) ||
      state.prompts.some(prompt => prompt.status === "processing");
  }
});

elements.observeButton.addEventListener("click", async () => {
  showNotice("");
  elements.observeButton.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const result = await send("APP_START_FLOW_OBSERVATION", { activeTabId: tab?.id ?? null });
    observationState = result.observation ?? observationState;
    if (!result.ok) showNotice(result.message ?? "No se pudo iniciar la observación.");
    renderObservation();
    render();
  } catch (error) {
    showNotice(error.message);
  }
});

elements.stopObservationButton.addEventListener("click", async () => {
  showNotice("");
  elements.stopObservationButton.disabled = true;
  try {
    observationState = await send("APP_STOP_FLOW_OBSERVATION");
    renderObservation();
    render();
  } catch (error) {
    showNotice(error.message);
  }
});

elements.importButton.addEventListener("click", () => run(async () => {
  const texts = parsePrompts(elements.promptInput.value, elements.splitMode.value);
  if (!texts.length) throw new Error("Ingresá al menos un prompt.");
  if (state.prompts.length && !confirm("Importar reemplazará la lista y el progreso actuales. ¿Continuar?")) return;
  const prompts = texts.map((text, index) => ({
    id: crypto.randomUUID(),
    sceneNumber: index + 1,
    text,
    status: "pending",
    processedAt: null
  }));
  selectedPromptId = prompts[0]?.id ?? null;
  const importedState = await send("APP_IMPORT_PROMPTS", { prompts, splitMode: elements.splitMode.value });
  elements.promptInput.value = "";
  return importedState;
}));

elements.clearPromptsButton.addEventListener("click", () => run(async () => {
  if (!state.prompts.length) return;
  if (!confirm("Se eliminarán todos los prompts cargados y el progreso de la cola. Esta acción no se puede deshacer. ¿Continuar?")) {
    return;
  }
  const clearedState = await send("APP_CLEAR_PROMPTS");
  selectedPromptId = null;
  elements.promptEditorDetails.open = false;
  elements.queueDetails.open = false;
  return clearedState;
}));

elements.saveEditButton.addEventListener("click", () => run(async () => {
  const text = elements.editPrompt.value.trim();
  if (!text) throw new Error("El prompt no puede quedar vacío.");
  return send("APP_UPDATE_PROMPT", { promptId: selectedPromptId, text });
}));

elements.retryButton.addEventListener("click", () => run(
  () => send("APP_RETRY_PROMPT", { promptId: selectedPromptId })
));
elements.confirmCompletedButton.addEventListener("click", () => run(async () => {
  if (!confirm("Confirmá solo si verificaste manualmente en Flow que esta escena terminó.")) return;
  return send("APP_CONFIRM_COMPLETED", { promptId: selectedPromptId });
}));

elements.startButton.addEventListener("click", () => run(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabId = flowStatus.tabId ?? tab?.id ?? null;
  if (!flowStatus.automationReady) {
    showNotice(flowStatus.message ?? "La detección de finalización no está lista; no se inició ninguna generación.");
    return;
  }

  const unresolvedErrors = state.prompts.filter(prompt => prompt.status === "error");
  for (const prompt of unresolvedErrors) {
    const verified = confirm(
      `La escena ${prompt.sceneNumber} (${prompt.text.slice(0, 80)}) está en error. ` +
      "Confirmá solo si verificaste en Flow que terminó y el resultado está disponible. " +
      "Aceptar la marcará completada; si falló o sigue generándose, cancelá y usá Reintentar o esperá."
    );
    if (!verified) return;
    state = await send("APP_CONFIRM_COMPLETED", { promptId: prompt.id });
    render();
  }

  const pendingCount = state.prompts.filter(prompt => prompt.status === "pending").length;
  if (!pendingCount) {
    showNotice("No hay escenas pendientes para iniciar.");
    return;
  }
  const confirmed = confirm(
    `Se procesarán ${pendingCount} escenas pendientes, una por vez. Cada trabajo de Flow puede consumir créditos y producir más de un medio. ` +
    "La siguiente escena solo se enviará cuando aparezca una imagen nueva cargada y Flow vuelva a mostrar el editor vacío y el botón. " +
    "Si no se confirma esa combinación, la cola se detendrá para verificación. ¿Continuar?"
  );
  if (!confirmed) return;
  return send("APP_START_QUEUE", { tabId });
}));
elements.pauseButton.addEventListener("click", () => run(() => send("APP_PAUSE_QUEUE")));
elements.resumeButton.addEventListener("click", () => run(() => send("APP_RESUME_QUEUE")));
elements.stopButton.addEventListener("click", () => run(() => send("APP_STOP_QUEUE")));

for (const select of [
  elements.normalIntervalSelect,
  elements.periodicPauseEverySelect,
  elements.periodicPauseDurationSelect
]) {
  select.addEventListener("change", () => {
    updateCustomInputVisibility();
    saveTimingSettings();
  });
}
for (const customInput of [
  elements.normalIntervalCustom,
  elements.periodicPauseEveryCustom,
  elements.periodicPauseDurationCustom
]) {
  customInput.addEventListener("change", saveTimingSettings);
}
elements.periodicPauseEnabled.addEventListener("change", () => {
  updateCustomInputVisibility();
  saveTimingSettings();
});
setInterval(renderCountdown, 1000);

refresh().catch(error => showNotice(error.message));
