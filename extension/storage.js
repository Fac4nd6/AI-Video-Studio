const STORAGE_KEY = "aiVideoStudioState";

export function createInitialState() {
  return {
    version: 1,
    prompts: [],
    queue: {
      status: "idle",
      currentPromptId: null,
      activeTabId: null,
      totalRetries: 0,
      retryPending: false,
      retryAt: null,
      retryAttempt: null,
      countdown: null,
      rateLimitedPromptId: null,
      lastCompletedPromptId: null,
      message: "",
      updatedAt: new Date().toISOString()
    },
    settings: {
      splitMode: "separator",
      imageIntervalSeconds: 5,
      periodicPauseEnabled: false,
      periodicPauseEveryImages: 20,
      periodicPauseSeconds: 60
    }
  };
}

export async function readState() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const initialState = createInitialState();
  const state = stored[STORAGE_KEY] ?? initialState;
  state.queue = { ...initialState.queue, ...state.queue };
  state.settings = { ...initialState.settings, ...state.settings };
  return state;
}

export async function writeState(state) {
  state.queue.updatedAt = new Date().toISOString();
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
  return state;
}

export async function updateState(mutator) {
  const state = await readState();
  const nextState = await mutator(state);
  return writeState(nextState ?? state);
}
