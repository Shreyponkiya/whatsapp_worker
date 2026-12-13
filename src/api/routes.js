const express = require("express");
const {
  createJob,
  createPersonalizedCampaign,
  getJobStatus,
  getAllJobs,
  pauseJob,
  resumeJob,
  cancelJob,
  normalizeWhatsAppDigits,
  resolveTargetChatId,
  simulateHumanTyping,
  pruneAndCountSends,
  recordSuccessfulSend,
  optOuts,
} = require("./messageQueue");
const { getState } = require("./state");
const { setRuntimeWebhookUrl } = require("./webhook");

function createRouter(getClient, controls = {}) {
  const router = express.Router();

  router.get("/status", (_req, res) => {
    try {
      const client = typeof getClient === "function" ? getClient() : getClient;
      const runtimeState = getState();
      if (!client || !client.info) {
        return res.json({
          connected: false,
          ...runtimeState,
          connectedNow: false,
        });
      }

      return res.json({
        ...runtimeState,
        connected: true,
        state: "ready",
        qrDataUrl: null,
        pushName: client.info.pushname || runtimeState.pushName,
        phone: client.info.wid?.user || runtimeState.phone,
        platform: client.info.platform || runtimeState.platform,
        safety: pruneAndCountSends(),
        message: "WhatsApp is connected and ready",
      });
    } catch (err) {
      return res.status(500).json({
        connected: false,
        state: "error",
        error: err.message,
      });
    }
  });

  router.post("/reconnect", async (_req, res) => {
    try {
      if (typeof controls.reconnect === "function") {
        await controls.reconnect();
      }
      return res.json({ ok: true, state: getState() });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post("/logout", async (_req, res) => {
    try {
      if (typeof controls.logout === "function") {
        await controls.logout();
      }
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post("/send-campaign", (req, res) => {
    try {
      const client = typeof getClient === "function" ? getClient() : getClient;
      const { campaignId, items, delayMs, defaultCountryCode, crmWebhookUrl } = req.body || {};
      if (crmWebhookUrl) setRuntimeWebhookUrl(crmWebhookUrl);

      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({
          success: false,
          error: "items must be a non-empty array",
        });
      }

      if (!client || !client.info) {
        return res.status(503).json({
          success: false,
          error: "WhatsApp is not connected. Scan the QR code on the WhatsApp Auto page first.",
        });
      }

      const validItems = items.filter(
        (item) =>
          item &&
          typeof item.phone === "string" &&
          item.phone.trim() &&
          typeof item.message === "string" &&
          item.message.trim()
      );

      if (validItems.length === 0) {
        return res.status(400).json({
          success: false,
          error: "No valid phone/message items supplied",
        });
      }

      const jobInfo = createPersonalizedCampaign({
        campaignId,
        items: validItems,
        delayMs: delayMs ?? 10000,
        defaultCountryCode: defaultCountryCode || "91",
        client,
      });

      return res.status(202).json({
        success: true,
        ...jobInfo,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  });

  router.post("/send-single", async (req, res) => {
    try {
      const client = typeof getClient === "function" ? getClient() : getClient;
      const { phone, message, defaultCountryCode, crmWebhookUrl } = req.body || {};
      if (crmWebhookUrl) setRuntimeWebhookUrl(crmWebhookUrl);

      if (!phone || !message || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({
          success: false,
          error: "phone and message are required",
        });
      }

      if (!client || !client.info) {
        return res.status(503).json({
          success: false,
          error: "WhatsApp is not connected. Scan the QR code first.",
        });
      }

      const digits = normalizeWhatsAppDigits(phone, defaultCountryCode || "91");
      if (!digits) {
        return res.status(400).json({
          success: false,
          error: "Invalid phone number",
        });
      }

      if (optOuts.has(digits)) {
        return res.status(400).json({
          success: false,
          error: "Lead opted out (`Do Not Contact`); blocked for WhatsApp safety.",
        });
      }

      const rateStats = pruneAndCountSends();
      if (rateStats.sentToday >= rateStats.dailyLimit) {
        return res.status(429).json({
          success: false,
          error: `Daily WhatsApp anti-ban limit reached (${rateStats.sentToday}/${rateStats.dailyLimit}). Try again later to keep account safe.`,
        });
      }

      const target = await resolveTargetChatId(client, digits);
      if (!target.registered) {
        return res.status(404).json({
          success: false,
          error: `The number +${digits} is not registered on WhatsApp.`,
        });
      }

      await simulateHumanTyping(client, target.chatId);
      const sent = await client.sendMessage(target.chatId, message.trim());
      recordSuccessfulSend();
      return res.json({
        success: true,
        phone: digits,
        chatId: target.chatId,
        whatsappMessageId: sent?.id?._serialized || null,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  });

  // Legacy endpoint compatibility
  router.post("/send-messages", (req, res) => {
    try {
      const client = typeof getClient === "function" ? getClient() : getClient;
      const { phoneNumbers, message } = req.body || {};

      if (!Array.isArray(phoneNumbers) || phoneNumbers.length === 0) {
        return res.status(400).json({
          success: false,
          error: "phoneNumbers must be a non-empty array",
        });
      }
      if (!message || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({
          success: false,
          error: "message must be a non-empty string",
        });
      }
      if (!client || !client.info) {
        return res.status(503).json({
          success: false,
          error: "WhatsApp is not connected. Please scan the QR code first.",
        });
      }

      const cleanedNumbers = [...new Set(phoneNumbers.map((p) => String(p).trim()).filter(Boolean))];
      const jobInfo = createJob(cleanedNumbers, message.trim(), client);
      return res.status(202).json({
        success: true,
        jobId: jobInfo.jobId,
        total: jobInfo.total,
        message: `Bulk send started. Check progress at /api/send-status/${jobInfo.jobId}`,
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  router.post("/businesses/send-whatsapp", async (req, res) => {
    try {
      const client = typeof getClient === "function" ? getClient() : getClient;
      const { phoneNumber } = req.query;
      const { message } = req.body || {};

      if (!phoneNumber || !String(phoneNumber).trim()) {
        return res.status(400).json({
          success: false,
          error: "phoneNumber query parameter is required",
        });
      }
      if (!message || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({
          success: false,
          error: "message must be a non-empty string",
        });
      }
      if (!client || !client.info) {
        return res.status(503).json({
          success: false,
          error: "WhatsApp is not connected. Please scan the QR code first.",
        });
      }

      const digits = normalizeWhatsAppDigits(String(phoneNumber), "91");
      if (!digits) {
        return res.status(400).json({ success: false, error: "Invalid phoneNumber" });
      }
      const target = await resolveTargetChatId(client, digits);
      if (!target.registered) {
        return res.status(404).json({
          success: false,
          error: `The number ${phoneNumber} is not registered on WhatsApp.`,
        });
      }

      const sent = await client.sendMessage(target.chatId, message.trim());
      return res.json({
        success: true,
        phoneNumber: digits,
        chatId: target.chatId,
        whatsappMessageId: sent?.id?._serialized || null,
        message: message.trim(),
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get("/send-status/:jobId", (req, res) => {
    const jobStatus = getJobStatus(req.params.jobId);
    if (!jobStatus) {
      return res.status(404).json({ success: false, error: "Job not found" });
    }
    return res.json({ success: true, ...jobStatus });
  });

  router.get("/jobs", (_req, res) => {
    const allJobs = getAllJobs();
    return res.json({ success: true, total: allJobs.length, jobs: allJobs });
  });

  router.post("/jobs/:jobId/pause", (req, res) => {
    const success = pauseJob(req.params.jobId);
    return res
      .status(success ? 200 : 400)
      .json({ success, ...(success ? {} : { error: "Job not active" }) });
  });

  router.post("/jobs/:jobId/resume", (req, res) => {
    const success = resumeJob(req.params.jobId);
    return res
      .status(success ? 200 : 400)
      .json({ success, ...(success ? {} : { error: "Job not paused" }) });
  });

  router.post("/jobs/:jobId/cancel", (req, res) => {
    const success = cancelJob(req.params.jobId);
    return res
      .status(success ? 200 : 400)
      .json({ success, ...(success ? {} : { error: "Job already finished" }) });
  });

  return router;
}

module.exports = { createRouter };
