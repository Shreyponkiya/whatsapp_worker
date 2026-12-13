const state = {
  state: "initializing", // initializing | loading | qr | authenticated | ready | disconnected | auth_failure | error
  connected: false,
  message: "Initializing WhatsApp service...",
  qrDataUrl: null,
  pushName: null,
  phone: null,
  platform: null,
  lastError: null,
  updatedAt: new Date().toISOString(),
};

function updateState(patch) {
  Object.assign(state, patch, { updatedAt: new Date().toISOString() });
}

function getState() {
  return { ...state };
}

module.exports = { updateState, getState };
