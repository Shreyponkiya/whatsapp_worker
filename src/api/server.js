const express = require("express");
const cors = require("cors");
const { createRouter } = require("./routes");
const { loadParentEnvValue, setRuntimeWebhookUrl } = require("./webhook");

const PORT = Number(process.env.PORT || process.env.WHATSAPP_PORT || loadParentEnvValue("WHATSAPP_PORT") || 3001);
const HOST = process.env.WHATSAPP_HOST || process.env.HOST || "127.0.0.1";
let serverInstance = null;

function startServer(getClient, controls = {}) {
  if (serverInstance) {
    console.log("[WhatsApp API] Server is already running");
    return serverInstance;
  }

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "2mb" }));

  const expectedSecret = loadParentEnvValue("WHATSAPP_WEBHOOK_SECRET");
  app.use("/api", (req, res, next) => {
    if (expectedSecret && req.headers["x-whatsapp-secret"] !== expectedSecret) {
      const remoteIp = req.ip || "";
      const hasForwarded = Boolean(req.headers["x-forwarded-for"]);
      const isDirectLoopback =
        !hasForwarded &&
        (remoteIp === "127.0.0.1" ||
          remoteIp === "::1" ||
          remoteIp === "::ffff:127.0.0.1");
      if (!isDirectLoopback) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }
    }
    const headerWebhook = req.headers["x-crm-webhook-url"];
    if (typeof headerWebhook === "string" && headerWebhook.trim()) {
      setRuntimeWebhookUrl(headerWebhook);
    }
    return next();
  });

  app.use("/api", createRouter(getClient, controls));

  app.get("/", (_req, res) => {
    res.json({
      name: "LeadPulse WhatsApp Automation Bridge",
      version: "2.1.0",
      status: "running",
      port: PORT,
    });
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, status: "running", port: PORT });
  });

  app.use((req, res) => {
    res.status(404).json({
      success: false,
      error: `Route not found: ${req.method} ${req.url}`,
    });
  });

  serverInstance = app.listen(PORT, HOST, () => {
    console.log(`[WhatsApp API] Running at http://${HOST}:${PORT}`);
  });

  return serverInstance;
}

module.exports = { startServer, PORT };
