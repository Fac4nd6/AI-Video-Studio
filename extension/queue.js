const STATUS_MESSAGES = {
  CONTENT_SCRIPT_UNAVAILABLE: "No se detectó el content script de Flow en la pestaña activa.",
  PING_FAILED: "Flow está abierto, pero no respondió al mensaje PING.",
  INVALID_PONG: "Flow respondió con un mensaje de conexión no reconocido.",
  TAB_QUERY_FAILED: "No se pudieron consultar las pestañas abiertas de Flow.",
  FLOW_TAB_NOT_FOUND: "No se encontró una pestaña abierta de Google Flow.",
  FLOW_PAGE_UNVERIFIED: "La página activa no se pudo confirmar como Google Flow.",
  SELECTORS_UNVERIFIED: "La automatización está bloqueada: faltan selectores de Flow verificados."
};

export const NEXT_IMAGE_COUNTDOWN_ALARM = "ai-video-studio-next-image";

export function createQueueManager({ storage, flow, alarms }) {
  let dispatchInProgress = false;
  let queuedProcessTabId = null;
  let controlledTestInProgress = false;
  let retryInProgressPromptId = null;
  let countdownTimerId = null;
  let countdownCompletionId = null;
  let countdownPauseRequested = false;
  let countdownDriverChain = Promise.resolve();

  const MAX_AUTOMATIC_RETRIES = 3;
  const RETRY_DELAYS_MS = [2000, 4000, 6000];
  const ALARM_WAKE_THRESHOLD_MS = 30000;
  const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

  async function setQueueState(state, status, message, patch = {}) {
    state.queue = {
      ...state.queue,
      ...patch,
      status,
      message,
      updatedAt: new Date().toISOString()
    };
    await storage.writeState(state);
    return state;
  }

  function runCountdownDriverAction(action) {
    const operation = countdownDriverChain.then(action);
    countdownDriverChain = operation.then(() => undefined, () => undefined);
    return operation;
  }

  function clearCountdownDriver() {
    return runCountdownDriverAction(async () => {
      if (countdownTimerId !== null) {
        clearTimeout(countdownTimerId);
        countdownTimerId = null;
      }
      if (alarms) await alarms.clear(NEXT_IMAGE_COUNTDOWN_ALARM);
    });
  }

  function armCountdown(countdown) {
    return runCountdownDriverAction(async () => {
      if (countdownTimerId !== null) {
        clearTimeout(countdownTimerId);
        countdownTimerId = null;
      }
      if (alarms) await alarms.clear(NEXT_IMAGE_COUNTDOWN_ALARM);
      const state = await storage.readState();
      if (state.queue.status !== "running" ||
          state.queue.countdown?.id !== countdown.id ||
          !Number.isFinite(state.queue.countdown.deadlineAt)) {
        return state;
      }

      const remainingMs = Math.max(0, state.queue.countdown.deadlineAt - Date.now());
      if (remainingMs >= ALARM_WAKE_THRESHOLD_MS && alarms) {
        alarms.create(NEXT_IMAGE_COUNTDOWN_ALARM, { when: state.queue.countdown.deadlineAt });
      } else {
        countdownTimerId = setTimeout(() => {
          countdownTimerId = null;
          completeCountdown(countdown.id).catch(error =>
            console.error("AI Video Studio: no se pudo completar la espera entre imágenes.", error)
          );
        }, remainingMs);
      }
      return state;
    });
  }

  async function restoreCountdown() {
    const state = await storage.readState();
    const countdown = state.queue.countdown;
    if (!countdown) return state;
    if (state.queue.status !== "running") return state;
    if (!Number.isFinite(countdown.deadlineAt)) {
      countdown.deadlineAt = Date.now() + Math.max(0, Number(countdown.remainingMs) || 0);
      await storage.writeState(state);
    }
    return armCountdown(countdown);
  }

  async function completeCountdown(countdownId) {
    if (countdownCompletionId === countdownId) return storage.readState();
    countdownCompletionId = countdownId;
    try {
      let state = await storage.readState();
      let countdown = state.queue.countdown;
      if (countdown?.id !== countdownId || state.queue.status !== "running" ||
          countdownPauseRequested) return state;

      const remainingMs = Number.isFinite(countdown.deadlineAt)
        ? countdown.deadlineAt - Date.now()
        : Number(countdown.remainingMs) || 0;
      if (remainingMs > 0) {
        countdown.remainingMs = remainingMs;
        countdown.deadlineAt = Date.now() + remainingMs;
        await storage.writeState(state);
        return armCountdown(countdown);
      }

      const flowState = await flow.getGenerationState(state.queue.activeTabId);
      state = await storage.readState();
      countdown = state.queue.countdown;
      if (countdown?.id !== countdownId || state.queue.status !== "running" ||
          countdownPauseRequested) return state;

      if (!flowState?.ok) {
        await clearCountdownDriver();
        state.queue.countdown = null;
        return setQueueState(
          state,
          "waiting_user",
          flowState?.message ?? "No se pudo verificar Google Flow al terminar la espera; la cola requiere intervención manual.",
          { currentPromptId: null }
        );
      }
      if (flowState.rateLimited) {
        await clearCountdownDriver();
        const next = state.prompts.find(prompt => prompt.status === "pending");
        state.queue.countdown = null;
        return setQueueState(
          state,
          "rate_limited",
          `Límite de velocidad detectado durante la espera. No se enviará el siguiente prompt. ${flowState.message}`,
          { currentPromptId: next?.id ?? null, rateLimitedPromptId: null }
        );
      }

      const tabId = state.queue.activeTabId;
      state.queue.countdown = null;
      await storage.writeState(state);
      await clearCountdownDriver();
      return processNext(tabId);
    } finally {
      countdownCompletionId = null;
    }
  }

  async function handleCountdownAlarm(alarmName) {
    if (alarmName !== NEXT_IMAGE_COUNTDOWN_ALARM) return storage.readState();
    const state = await storage.readState();
    if (!state.queue.countdown) return state;
    return completeCountdown(state.queue.countdown.id);
  }

  async function scheduleNextPromptAfterCompletion(state) {
    const next = state.prompts.find(prompt => prompt.status === "pending");
    if (!next) return processNext(state.queue.activeTabId);
    if (!["running", "paused"].includes(state.queue.status)) return state;

    const settings = state.settings ?? {};
    const completedCount = state.prompts.filter(prompt => prompt.status === "completed").length;
    const periodicCount = Number(settings.periodicPauseEveryImages) || 20;
    const usePeriodicPause = settings.periodicPauseEnabled === true &&
      Number.isInteger(periodicCount) &&
      periodicCount > 0 &&
      completedCount > 0 &&
      completedCount % periodicCount === 0;
    const durationSeconds = usePeriodicPause
      ? Number(settings.periodicPauseSeconds) || 60
      : Number(settings.imageIntervalSeconds) || 5;
    const durationMs = Math.max(1000, durationSeconds * 1000);
    const countdown = {
      id: crypto.randomUUID(),
      type: usePeriodicPause ? "periodic" : "normal",
      durationSeconds,
      remainingMs: durationMs,
      deadlineAt: state.queue.status === "running" ? Date.now() + durationMs : null,
      completedCount,
      nextSceneNumber: next.sceneNumber
    };
    const waitMessage = usePeriodicPause
      ? `${completedCount} imágenes completadas. Pausa periódica antes de la imagen ${next.sceneNumber}.`
      : `Imagen ${completedCount} completada. Esperando antes de la imagen ${next.sceneNumber}.`;
    state.queue.countdown = countdown;
    const updatedState = await setQueueState(
      state,
      state.queue.status,
      waitMessage,
      { currentPromptId: null, countdown }
    );
    if (updatedState.queue.status === "running") await armCountdown(countdown);
    return updatedState;
  }

  async function processNext(tabId) {
    if (dispatchInProgress) {
      queuedProcessTabId = tabId;
      return storage.readState();
    }
    dispatchInProgress = true;
    try {
      const state = await storage.readState();
      if (state.queue.status !== "running") return state;
      if (state.queue.countdown) return state;
      if (state.prompts.some(prompt => prompt.status === "processing")) return state;

      const next = state.prompts.find(prompt => prompt.status === "pending");
      if (!next) {
        const hasErrors = state.prompts.some(prompt => prompt.status === "error");
        return setQueueState(
          state,
          hasErrors ? "completed_with_errors" : "completed",
          hasErrors ? "Cola finalizada; hay escenas con errores." : "Todos los prompts se completaron.",
          { currentPromptId: null, retryPending: false, countdown: null }
        );
      }

      next.status = "processing";
      next.processedAt = null;
      next.autoRetryCount ??= 0;
      state.queue.currentPromptId = next.id;
      state.queue.message = `Preparando la escena ${next.sceneNumber} de ${state.prompts.length}.`;
      await storage.writeState(state);

      const result = await flow.submitPrompt(tabId, next);
      const currentState = await storage.readState();
      const currentPrompt = currentState.prompts.find(prompt => prompt.id === next.id);
      if (currentState.queue.currentPromptId !== next.id || currentPrompt?.status !== "processing") {
        return currentState;
      }
      if (result?.rateLimited || result?.code === "FLOW_RATE_LIMITED") {
        currentPrompt.status = "error";
        currentPrompt.lastError = result.message ?? "You are asking too fast. Please slow down and try again.";
        return setQueueState(
          currentState,
          "rate_limited",
          `Límite de velocidad de Google Flow detectado. No se enviará el prompt. ${currentPrompt.lastError}`,
          { currentPromptId: currentPrompt.id, rateLimitedPromptId: currentPrompt.id }
        );
      }
      if (!result?.ok) {
        if (result?.uncertain) {
          currentPrompt.status = "error";
          currentPrompt.lastError = result.message ?? "No se pudo determinar si Flow recibió el clic; verificá antes de reintentar.";
          return setQueueState(
            currentState,
            "waiting_user",
            currentPrompt.lastError,
            { currentPromptId: currentPrompt.id, activeTabId: tabId }
          );
        }
        currentPrompt.status = "pending";
        currentPrompt.lastError = result?.message ?? STATUS_MESSAGES[result?.code] ?? "No se pudo enviar el prompt.";
        currentState.queue.currentPromptId = null;
        return setQueueState(
          currentState,
          "waiting_user",
          currentPrompt.lastError,
          { activeTabId: tabId }
        );
      }
      const sentMessage = result.message ??
        `Escena ${next.sceneNumber} enviada. Esperando evidencia de resultado antes de continuar.`;
      return setQueueState(
        currentState,
        currentState.queue.status,
        currentState.queue.status === "paused" ? `En pausa; ${sentMessage}` : sentMessage,
        { activeTabId: tabId }
      );
    } finally {
      dispatchInProgress = false;
      if (queuedProcessTabId !== null) {
        const queuedTabId = queuedProcessTabId;
        queuedProcessTabId = null;
        const state = await storage.readState();
        if (state.queue.status === "running" &&
            !state.prompts.some(prompt => prompt.status === "processing")) {
          await processNext(queuedTabId);
        }
      }
    }
  }

  async function start(tabId) {
    const state = await storage.readState();
    if (state.queue.status === "rate_limited") return state;
    if (["running", "paused"].includes(state.queue.status)) return state;
    if (!state.prompts.length) {
      return setQueueState(state, "idle", "Importá al menos un prompt para iniciar.");
    }
    if (state.prompts.some(prompt => prompt.status === "error")) {
      return setQueueState(
        state,
        "waiting_user",
        "Hay escenas con resultado incierto. Verificalas en Flow y reintentá cada escena explícitamente."
      );
    }

    const flowStatus = await flow.getFlowStatus(tabId);
    if (!flowStatus?.connected) {
      return setQueueState(
        state,
        "waiting_user",
        flowStatus?.message ?? STATUS_MESSAGES[flowStatus?.reason] ?? "Abrí Google Flow en una pestaña de Chrome.",
        { activeTabId: flowStatus?.tabId ?? tabId }
      );
    }
    if (!flowStatus.automationReady) {
      return setQueueState(
        state,
        "waiting_user",
        flowStatus?.message ?? STATUS_MESSAGES[flowStatus?.reason] ?? STATUS_MESSAGES.SELECTORS_UNVERIFIED,
        { activeTabId: flowStatus.tabId }
      );
    }

    if (state.prompts.some(prompt => prompt.status === "processing")) {
      return setQueueState(
        state,
        "waiting_user",
        "Hay una escena cuyo resultado no se confirmó. Verificala en Flow antes de reintentar.",
        { activeTabId: tabId }
      );
    }

    const flowTabId = flowStatus.tabId;
    countdownPauseRequested = false;
    await setQueueState(
      state,
      "running",
      "Iniciando la cola secuencial.",
      { activeTabId: flowTabId, mode: "automatic_queue" }
    );
    return processNext(flowTabId);
  }

  async function startControlledTest(tabId) {
    if (controlledTestInProgress) return storage.readState();
    controlledTestInProgress = true;
    try {
      const state = await storage.readState();
      if (state.queue.status === "rate_limited") return state;
      if (["running", "paused"].includes(state.queue.status) ||
          state.prompts.some(prompt => prompt.status === "processing")) {
        return state;
      }
      if (state.prompts.some(prompt => prompt.status === "error")) {
        return setQueueState(
          state,
          "waiting_user",
          "Resolvé o verificá las escenas con error antes de iniciar la prueba."
        );
      }

      const flowStatus = await flow.getFlowStatus(tabId);
      if (!flowStatus?.connected || !flowStatus.promptPreparationReady) {
        return setQueueState(
          state,
          "waiting_user",
          flowStatus?.message ?? "Flow no confirmó que el editor y el botón estén disponibles."
        );
      }
      const next = state.prompts.find(prompt => prompt.status === "pending");
      if (!next) return setQueueState(state, "idle", "No hay escenas pendientes para probar.");

      const flowTabId = flowStatus.tabId;
      countdownPauseRequested = false;
      next.status = "processing";
      next.processedAt = null;
      state.queue.currentPromptId = next.id;
      await setQueueState(
        state,
        "running",
        "Prueba supervisada: se enviará una sola escena y no habrá avance automático.",
        { activeTabId: flowTabId, mode: "single_scene_test" }
      );

      const result = await flow.startControlledTest(flowTabId, next);
      if (!result?.ok) {
        if (result?.rateLimited || result?.code === "FLOW_RATE_LIMITED") {
          next.status = "error";
          next.lastError = result.message ?? "You are asking too fast. Please slow down and try again.";
          state.queue.currentPromptId = next.id;
          return setQueueState(
            state,
            "rate_limited",
            `Límite de velocidad de Google Flow detectado. No se envió el prompt. ${next.lastError}`,
            { mode: "single_scene_test", activeTabId: flowTabId, rateLimitedPromptId: next.id }
          );
        }
        if (result?.uncertain) {
          next.status = "error";
          next.lastError = result.message ?? "No se pudo confirmar si Flow recibió el clic.";
          state.queue.currentPromptId = null;
          return setQueueState(
            state,
            "waiting_user",
            next.lastError,
            { mode: "single_scene_test" }
          );
        }
        next.status = "pending";
        state.queue.currentPromptId = null;
        return setQueueState(
          state,
          "waiting_user",
          result?.message ?? "No se inició la generación.",
          { mode: "single_scene_test" }
        );
      }
      const currentState = await storage.readState();
      return setQueueState(
        currentState,
        "running",
        result.message ??
          `Se envió el clic para la escena ${next.sceneNumber}. Confirmá en Flow que haya comenzado; no habrá avance automático.`,
        { activeTabId: flowTabId, mode: "single_scene_test" }
      );
    } finally {
      controlledTestInProgress = false;
    }
  }

  async function pause() {
    const state = await storage.readState();
    if (state.queue.status !== "running") return state;
    const countdown = state.queue.countdown;
    if (countdown) {
      countdownPauseRequested = true;
      const deadline = Number(countdown.deadlineAt);
      countdown.remainingMs = Number.isFinite(deadline)
        ? Math.max(0, deadline - Date.now())
        : Math.max(0, Number(countdown.remainingMs) || 0);
      countdown.deadlineAt = null;
      await clearCountdownDriver();
      return setQueueState(
        state,
        "paused",
        "Cuenta regresiva pausada. Continuar retomará el tiempo restante.",
        { countdown }
      );
    }
    return setQueueState(
      state,
      "paused",
      state.queue.retryPending
        ? "En pausa antes del reintento automático; no se envió Try again."
        : "En pausa. La escena en curso no se vuelve a enviar."
    );
  }

  async function performAutomaticRetry(promptId) {
    if (retryInProgressPromptId === promptId) return storage.readState();
    retryInProgressPromptId = promptId;
    try {
      let state = await storage.readState();
      const prompt = state.prompts.find(item => item.id === promptId);
      if (!prompt || prompt.status !== "processing" ||
          state.queue.currentPromptId !== promptId || !state.queue.retryPending) {
        return state;
      }
      if (state.queue.status !== "running") return state;

      const retryAt = Number(state.queue.retryAt) || Date.now();
      await sleep(Math.max(0, retryAt - Date.now()));
      state = await storage.readState();
      const current = state.prompts.find(item => item.id === promptId);
      if (!current || current.status !== "processing" ||
          state.queue.currentPromptId !== promptId || !state.queue.retryPending ||
          state.queue.status !== "running") {
        return state;
      }

      const result = await flow.retryGeneration(state.queue.activeTabId, promptId);
      state = await storage.readState();
      const latest = state.prompts.find(item => item.id === promptId);
      if (!latest || latest.status !== "processing" || state.queue.currentPromptId !== promptId) {
        return state;
      }
      state.queue.retryPending = false;
      state.queue.retryAt = null;
      if (result?.ok || result?.clicked) {
        latest.autoRetryCount = (Number(latest.autoRetryCount) || 0) + 1;
        state.queue.totalRetries = (Number(state.queue.totalRetries) || 0) + 1;
      }
      if (result?.rateLimited) {
        latest.status = "error";
        latest.lastError = result.message ?? "Google Flow está limitando temporalmente las solicitudes.";
        return setQueueState(
          state,
          "rate_limited",
          `Límite de velocidad detectado. No se pulsó Try again. ${latest.lastError}`,
          { currentPromptId: promptId, rateLimitedPromptId: promptId }
        );
      }
      if (!result?.ok) {
        latest.status = "error";
        latest.lastError = result?.message ?? "No se pudo confirmar el reintento automático.";
        return setQueueState(
          state,
          "waiting_user",
          latest.lastError,
          { currentPromptId: promptId }
        );
      }
      return setQueueState(
        state,
        "running",
        `Try again enviado para la escena ${latest.sceneNumber}; esperando confirmar que comenzó el nuevo intento.`,
        { currentPromptId: promptId }
      );
    } finally {
      retryInProgressPromptId = null;
    }
  }

  async function handleRetryAvailable(event, tabId, state, current) {
    if (state.queue.mode === "single_scene_test") {
      current.status = "error";
      current.lastError = event.message ?? "Flow ofrece Try again; la prueba supervisada requiere intervención manual.";
      return setQueueState(state, "waiting_user", current.lastError, { currentPromptId: current.id });
    }
    if (state.queue.retryPending) return state;

    const retryCount = Number(current.autoRetryCount) || 0;
    if (retryCount >= MAX_AUTOMATIC_RETRIES) {
      current.status = "error";
      current.lastError = "Se agotaron los 3 reintentos automáticos; verificá la escena en Google Flow.";
      return setQueueState(
        state,
        "waiting_user",
        `Reintentos agotados para la escena ${current.sceneNumber}. Requiere intervención manual.`,
        { currentPromptId: current.id, retryPending: false }
      );
    }

    state.queue.retryPending = true;
    state.queue.retryAt = Date.now() + RETRY_DELAYS_MS[retryCount];
    state.queue.retryAttempt = retryCount + 1;
    const result = await setQueueState(
      state,
      state.queue.status,
      `Error normal detectado en escena ${current.sceneNumber}. Reintento automático ${state.queue.retryAttempt}/${MAX_AUTOMATIC_RETRIES} en unos segundos.`,
      { currentPromptId: current.id, activeTabId: tabId }
    );
    if (result.queue.status === "running") return performAutomaticRetry(current.id);
    return result;
  }

  async function resume() {
    const state = await storage.readState();
    if (state.queue.status === "running") return state;
    if (state.queue.status === "rate_limited") {
      const flowStatus = await flow.getFlowStatus(state.queue.activeTabId);
      if (!flowStatus?.connected || !flowStatus.automationReady) {
        return setQueueState(
          state,
          "rate_limited",
          flowStatus?.message ?? "No se pudo verificar Google Flow; la cola sigue pausada por límite de velocidad.",
          { rateLimitedPromptId: state.queue.rateLimitedPromptId }
        );
      }
      const flowState = await flow.getGenerationState(flowStatus.tabId);
      if (!flowState?.ok || flowState.rateLimited) {
        return setQueueState(
          state,
          "rate_limited",
          flowState?.message
            ? `Google Flow sigue limitando las solicitudes. Reanudá manualmente cuando el aviso desaparezca. ${flowState.message}`
            : "No se pudo verificar que el límite de velocidad haya desaparecido; la cola sigue pausada.",
          { rateLimitedPromptId: state.queue.rateLimitedPromptId }
        );
      }
      const limitedPrompt = state.prompts.find(
        item => item.id === state.queue.rateLimitedPromptId && item.status === "error"
      );
      if (limitedPrompt) {
        limitedPrompt.status = "pending";
        limitedPrompt.autoRetryCount = 0;
        delete limitedPrompt.lastError;
      }
      state.queue.currentPromptId = null;
      state.queue.rateLimitedPromptId = null;
      state.queue.retryPending = false;
      state.queue.activeTabId = flowStatus.tabId;
      countdownPauseRequested = false;
      await setQueueState(state, "running", "Límite despejado por el usuario; reanudando desde la escena pendiente.");
      return processNext(flowStatus.tabId);
    }
    if (state.queue.mode === "single_scene_test" &&
        state.prompts.some(prompt => prompt.status === "processing")) {
      return setQueueState(
        state,
        "running",
        "La prueba sigue supervisada; no se enviarán más escenas.",
        { activeTabId: state.queue.activeTabId }
      );
    }
    const tabId = state.queue.activeTabId;
    const flowStatus = await flow.getFlowStatus(tabId);
    if (!flowStatus?.automationReady) {
      return setQueueState(
        state,
        "waiting_user",
        flowStatus?.message ?? STATUS_MESSAGES[flowStatus?.reason] ?? STATUS_MESSAGES.SELECTORS_UNVERIFIED,
        { activeTabId: flowStatus?.tabId ?? tabId }
      );
    }
    if (state.queue.countdown) {
      const countdown = state.queue.countdown;
      countdownPauseRequested = false;
      countdown.remainingMs = Math.max(0, Number(countdown.remainingMs) || 0);
      countdown.deadlineAt = Date.now() + countdown.remainingMs;
      state.queue.countdown = countdown;
      await setQueueState(
        state,
        "running",
        "Reanudando cuenta regresiva; se conservará el tiempo restante.",
        { activeTabId: flowStatus.tabId, countdown }
      );
      await armCountdown(countdown);
      return storage.readState();
    }
    if (state.prompts.some(prompt => prompt.status === "processing")) {
      if (state.queue.status === "paused" && state.queue.retryPending) {
        await setQueueState(state, "running", "Reanudando el reintento automático pendiente.");
        return performAutomaticRetry(state.queue.currentPromptId);
      }
      if (state.queue.status === "paused") {
        return setQueueState(
          state,
          "running",
          "Reanudando; esperando la escena actual.",
          { activeTabId: flowStatus.tabId }
        );
      }
      return setQueueState(
        state,
        "waiting_user",
        "El estado de la escena actual es incierto. Verificala en Flow antes de continuar.",
        { activeTabId: flowStatus.tabId }
      );
    }
    await setQueueState(state, "running", "Reanudando cola.", { activeTabId: flowStatus.tabId });
    return processNext(flowStatus.tabId);
  }

  async function stop() {
    const state = await storage.readState();
    if (state.queue.status === "rate_limited") return state;
    countdownPauseRequested = true;
    await clearCountdownDriver();
    const tabId = state.queue.activeTabId;
    await flow.stopFlow(tabId);

    const current = state.prompts.find(prompt => prompt.id === state.queue.currentPromptId);
    const controlledTest = state.queue.mode === "single_scene_test";
    if (current?.status === "processing") {
      current.status = "error";
      current.lastError = controlledTest
        ? "La cola se detuvo, pero Flow puede seguir generando. Verificá el resultado antes de reintentar."
        : "Automatización detenida; verificá en Flow si la generación terminó.";
    }
    return setQueueState(
      state,
      "stopped",
      controlledTest
        ? "Cola detenida. Flow puede continuar la generación actual; no se iniciarán otras escenas."
        : "Automatización detenida.",
      {
        currentPromptId: null,
        retryPending: false,
        retryAt: null,
        retryAttempt: null,
        countdown: null
      }
    );
  }

  async function handleFlowEvent(event, tabId) {
    const state = await storage.readState();
    const current = state.prompts.find(prompt => prompt.id === state.queue.currentPromptId);
    if (!current || current.status !== "processing") return state;
    if (tabId !== state.queue.activeTabId || event.promptId !== current.id) return state;

    if (event.type === "FLOW_RATE_LIMITED") {
      current.status = "error";
      current.lastError = event.message ?? "You are asking too fast. Please slow down and try again.";
      state.queue.retryPending = false;
      state.queue.retryAt = null;
      state.queue.retryAttempt = null;
      state.queue.countdown = null;
      return setQueueState(
        state,
        "rate_limited",
        `Límite de velocidad de Google Flow detectado. No se pulsó Try again ni se enviarán más prompts. ${current.lastError}`,
        { currentPromptId: current.id, rateLimitedPromptId: current.id }
      );
    }

    if (event.type === "FLOW_GENERATION_RETRY_AVAILABLE") {
      return handleRetryAvailable(event, tabId, state, current);
    }

    if (event.type === "FLOW_GENERATION_RETRY_STARTED") {
      return setQueueState(
        state,
        state.queue.status,
        `Flow confirmó el inicio del reintento ${state.queue.retryAttempt ?? current.autoRetryCount ?? 1}/${MAX_AUTOMATIC_RETRIES} para la escena ${current.sceneNumber}. Esperando imagen.`,
        { currentPromptId: current.id }
      );
    }

    if (event.type === "FLOW_GENERATION_FINISHED") {
      current.status = "completed";
      current.processedAt = new Date().toISOString();
      delete current.lastError;
      state.queue.lastCompletedPromptId = current.id;
      state.queue.currentPromptId = null;
      state.queue.retryPending = false;
      state.queue.retryAt = null;
      state.queue.retryAttempt = null;
      await storage.writeState(state);
      if (state.queue.mode === "single_scene_test") {
        if (state.queue.status !== "running") return state;
        return setQueueState(
          state,
          "idle",
          `La prueba de la escena ${current.sceneNumber} terminó; no se inició otra escena.`,
          { mode: "single_scene_test" }
        );
      }
      if (!["running", "paused"].includes(state.queue.status)) return state;
      return scheduleNextPromptAfterCompletion(state);
    }

    if (event.type === "FLOW_GENERATION_UNKNOWN") {
      current.status = "error";
      current.lastError = event.message ?? "No se pudo confirmar el final de la generación.";
      state.queue.retryPending = false;
      state.queue.retryAt = null;
      return setQueueState(state, "waiting_user", current.lastError, { currentPromptId: current.id });
    }
    return state;
  }

  async function retry(promptId) {
    const state = await storage.readState();
    if (state.queue.status === "rate_limited") return state;
    if (["running", "paused"].includes(state.queue.status)) return state;
    const prompt = state.prompts.find(item => item.id === promptId);
    if (!prompt || prompt.status !== "error") return state;
    prompt.status = "pending";
    prompt.autoRetryCount = 0;
    delete prompt.lastError;
    prompt.processedAt = null;
    return setQueueState(state, "idle", `Escena ${prompt.sceneNumber} lista para reintentar.`, {
      currentPromptId: null,
      retryPending: false,
      retryAt: null,
      retryAttempt: null
    });
  }

  async function confirmCompleted(promptId) {
    const state = await storage.readState();
    if (state.queue.status === "rate_limited") return state;
    if (["running", "paused"].includes(state.queue.status)) return state;
    const prompt = state.prompts.find(item => item.id === promptId);
    if (!prompt || prompt.status !== "error") return state;
    prompt.status = "completed";
    prompt.processedAt = new Date().toISOString();
    state.queue.lastCompletedPromptId = prompt.id;
    delete prompt.lastError;
    return setQueueState(
      state,
      "idle",
      `Escena ${prompt.sceneNumber} marcada como completada por confirmación manual.`,
      { currentPromptId: null }
    );
  }

  async function recoverInterruptedQueue() {
    const state = await storage.readState();
    if (state.queue.countdown && state.queue.status === "running") {
      return restoreCountdown();
    }
    if (state.queue.countdown && state.queue.status === "paused") return state;
    if (state.queue.status === "running" || state.prompts.some(prompt => prompt.status === "processing")) {
      for (const prompt of state.prompts) {
        if (prompt.status === "processing") {
          prompt.status = "error";
          prompt.lastError = "La extensión se reinició durante esta escena; verificá su resultado en Flow.";
        }
      }
      state.queue.retryPending = false;
      state.queue.retryAt = null;
      state.queue.countdown = null;
      return setQueueState(
        state,
        "waiting_user",
        "La extensión se reinició durante una escena. Verificá el resultado en Flow antes de continuar.",
        { currentPromptId: null }
      );
    }
    return state;
  }

  return {
    start,
    startControlledTest,
    pause,
    resume,
    stop,
    handleFlowEvent,
    retry,
    confirmCompleted,
    recoverInterruptedQueue,
    restoreCountdown,
    handleCountdownAlarm
  };
}
