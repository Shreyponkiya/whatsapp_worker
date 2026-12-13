const fs = require("node:fs");
const path = require("node:path");
const { Client, LocalAuth } = require("whatsapp-web.js");
const QRCode = require("qrcode");
const { startServer } = require("./api/server");
const { updateState } = require("./api/state");
const { notifyCrmWebhook } = require("./api/webhook");
const { addOptOut } = require("./api/messageQueue");

const AUTH_DATA_PATH =
  process.env.WHATSAPP_AUTH_DIR?.trim() ||
  path.join(__dirname, "..", ".wwebjs_auth");

let whatsappClient = null;
let initializing = false;

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function clearStaleChromiumLocks() {
  const sessionDir = path.join(AUTH_DATA_PATH, "session");
  for (const lockName of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    const lockPath = path.join(sessionDir, lockName);
    if (fs.existsSync(lockPath)) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Ignore if held by active Chromium
      }
    }
  }
}

function mapAckStatus(ack) {
  if (ack === 3 || ack === 4) return "READ";
  if (ack === 2) return "DELIVERED";
  if (ack === 1) return "SENT";
  if (ack === -1) return "FAILED";
  return null;
}

async function initWhatsApp() {
  if (initializing) return;
  initializing = true;

  try {
    if (whatsappClient) {
      await whatsappClient.destroy().catch(() => {});
      whatsappClient = null;
    }

    clearStaleChromiumLocks();

    updateState({
      state: "initializing",
      connected: false,
      qrDataUrl: null,
      lastError: null,
      message: "Starting WhatsApp browser session...",
    });

    const executablePath = findChromeExecutable();
    whatsappClient = new Client({
      authStrategy: new LocalAuth({ dataPath: AUTH_DATA_PATH }),
      puppeteer: {
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-accelerated-2d-canvas",
          "--no-first-run",
          "--no-zygote",
          "--disable-gpu",
        ],
      },
    });

    whatsappClient.on("qr", async (qr) => {
      try {
        const qrDataUrl = await QRCode.toDataURL(qr, { width: 256, margin: 2 });
        updateState({
          state: "qr",
          connected: false,
          qrDataUrl,
          message: "Scan this QR code with WhatsApp -> Linked Devices",
        });
        console.log("[WhatsApp Worker] QR code generated — ready to scan in CRM UI.");
      } catch (err) {
        updateState({
          state: "error",
          lastError: err.message,
          message: "Failed to render QR code",
        });
      }
    });

    whatsappClient.on("loading_screen", (percent, msg) => {
      updateState({
        state: "loading",
        connected: false,
        message: `Loading WhatsApp (${percent}%): ${msg || ""}`.trim(),
      });
    });

    whatsappClient.on("authenticated", () => {
      updateState({
        state: "authenticated",
        qrDataUrl: null,
        message: "Authenticated! Syncing chats...",
      });
      console.log("[WhatsApp Worker] Authenticated.");
    });

    whatsappClient.on("ready", () => {
      const info = whatsappClient.info || {};
      updateState({
        state: "ready",
        connected: true,
        qrDataUrl: null,
        lastError: null,
        pushName: info.pushname || "WhatsApp User",
        phone: info.wid?.user || null,
        platform: info.platform || null,
        message: "WhatsApp is connected and ready for automated outreach",
      });
      console.log(`[WhatsApp Worker] Ready as ${info.pushname} (+${info.wid?.user})`);
    });

    whatsappClient.on("message", async (msg) => {
      try {
        if (!msg || msg.fromMe) return;
        if (!msg.from || msg.from.endsWith("@g.us") || msg.from === "status@broadcast") {
          return;
        }
        const bodyText = typeof msg.body === "string" ? msg.body.trim() : "";
        if (!bodyText && !msg.hasMedia) return;

        let senderPhone = msg.from.split("@")[0].replace(/\D/g, "");
        let senderName = msg._data?.notifyName || "";
        try {
          const contact = await msg.getContact();
          if (contact?.number) {
            senderPhone = String(contact.number).replace(/\D/g, "");
          }
          if (contact?.pushname || contact?.name) {
            senderName = contact.pushname || contact.name;
          }
        } catch {
          // Use JID phone fallback
        }

        const upper = bodyText.toUpperCase();
        if (["STOP", "UNSUBSCRIBE", "CANCEL"].includes(upper)) {
          addOptOut(senderPhone);
        }

        console.log(`[WhatsApp Worker] Inbound reply from +${senderPhone}: ${bodyText.slice(0, 80)}`);

        const webhookRes = await notifyCrmWebhook({
          event: "inbound_reply",
          fromPhone: senderPhone,
          fromChatId: msg.from,
          senderName,
          body: bodyText || "[Media message]",
          whatsappMessageId: msg.id?._serialized || null,
          timestamp: msg.timestamp ? new Date(msg.timestamp * 1000).toISOString() : new Date().toISOString(),
        });

        // If CRM generated an automatic AI reply, send it immediately via active chat
        if (webhookRes?.autoReplyText && whatsappClient?.info) {
          const sentAuto = await whatsappClient.sendMessage(
            msg.from,
            webhookRes.autoReplyText
          );
          if (webhookRes.autoReplyMessageId) {
            await notifyCrmWebhook({
              event: "message_status",
              leadId: webhookRes.leadId,
              messageId: webhookRes.autoReplyMessageId,
              status: "SENT",
              whatsappMessageId: sentAuto?.id?._serialized || null,
            });
          }
        }
      } catch (err) {
        console.error("[WhatsApp Worker] Inbound message handling error:", err.message);
      }
    });

    whatsappClient.on("message_ack", async (msg, ack) => {
      try {
        if (!msg?.fromMe) return;
        const mapped = mapAckStatus(ack);
        const serializedId = msg.id?._serialized;
        if (!mapped || !serializedId) return;

        await notifyCrmWebhook({
          event: "message_ack",
          whatsappMessageId: serializedId,
          status: mapped,
        });
      } catch (err) {
        console.warn("[WhatsApp Worker] Ack webhook warning:", err.message);
      }
    });

    whatsappClient.on("auth_failure", (msg) => {
      updateState({
        state: "auth_failure",
        connected: false,
        qrDataUrl: null,
        lastError: msg || "Authentication failed",
        message: "WhatsApp authentication failed. Please reconnect and scan QR.",
      });
    });

    whatsappClient.on("disconnected", (reason) => {
      updateState({
        state: "disconnected",
        connected: false,
        qrDataUrl: null,
        lastError: String(reason || "Disconnected"),
        message: `Disconnected (${reason}). Click Reconnect to resume.`,
      });
    });

    await whatsappClient.initialize();
  } catch (err) {
    console.error("[WhatsApp Worker] Init failed:", err);
    updateState({
      state: "error",
      connected: false,
      lastError: err.message,
      message: `WhatsApp failed to start: ${err.message}`,
    });
  } finally {
    initializing = false;
  }
}

async function logoutWhatsApp() {
  if (whatsappClient) {
    await whatsappClient.logout().catch(() => {});
    await whatsappClient.destroy().catch(() => {});
    whatsappClient = null;
  }
  updateState({
    state: "disconnected",
    connected: false,
    qrDataUrl: null,
    phone: null,
    pushName: null,
    message: "Signed out of WhatsApp. Click Reconnect for a new QR code.",
  });
}

const server = startServer(() => whatsappClient, {
  reconnect: initWhatsApp,
  logout: logoutWhatsApp,
});

async function shutdown(signal) {
  console.log(`[WhatsApp Worker] Received ${signal}, shutting down cleanly...`);
  try {
    if (whatsappClient) {
      await whatsappClient.destroy().catch(() => {});
    }
    if (server && typeof server.close === "function") {
      server.close();
    }
  } finally {
    process.exit(0);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

void initWhatsApp();
