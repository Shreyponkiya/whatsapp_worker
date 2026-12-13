const fs = require("node:fs");
const path = require("node:path");

let runtimeWebhookUrl = "";

function setRuntimeWebhookUrl(url) {
  if (!url || typeof url !== "string") return;
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost";
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback)) {
      runtimeWebhookUrl = parsed.toString();
    }
  } catch {
    // Ignore invalid webhook URL override
  }
}

function loadParentEnvValue(key) {
  if (process.env[key]) return process.env[key];
  const candidates = [
    path.resolve(__dirname, "..", "..", ".env"),
    path.resolve(__dirname, "..", "..", "..", ".env"),
  ];
  for (const envPath of candidates) {
    try {
      if (!fs.existsSync(envPath)) continue;
      const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
      const match = lines.find((l) => l.startsWith(`${key}=`));
      if (match) {
        return match.slice(key.length + 1).trim().replace(/^["']|["']$/g, "");
      }
    } catch {
      // Ignore unreadable env path
    }
  }
  return "";
}

function getWebhookConfig() {
  return {
    webhookUrl:
      runtimeWebhookUrl ||
      loadParentEnvValue("CRM_WEBHOOK_URL") ||
      "http://127.0.0.1:3000/api/whatsapp/webhook",
    secret: loadParentEnvValue("WHATSAPP_WEBHOOK_SECRET") || "",
  };
}

async function notifyCrmWebhook(payload) {
  const { webhookUrl, secret } = getWebhookConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const headers = { "Content-Type": "application/json" };
    if (secret) {
      headers["x-whatsapp-secret"] = secret;
    }

    const res = await fetch(webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.warn(`[WhatsApp Webhook] CRM returned ${res.status}: ${text.slice(0, 200)}`);
      return null;
    }
    return await res.json().catch(() => ({ ok: true }));
  } catch (err) {
    console.warn("[WhatsApp Webhook] Failed to notify CRM:", err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { loadParentEnvValue, notifyCrmWebhook, setRuntimeWebhookUrl };
