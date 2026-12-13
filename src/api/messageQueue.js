const { notifyCrmWebhook } = require("./webhook");

const jobs = new Map();
const optOuts = new Set();

// In-memory sliding-window anti-ban safety tracker
const DAILY_SAFE_CAP = Math.max(10, Number(process.env.WHATSAPP_DAILY_LIMIT) || 45);
const HOURLY_SAFE_CAP = Math.max(5, Number(process.env.WHATSAPP_HOURLY_LIMIT) || 20);
const MIN_CAMPAIGN_DELAY_MS = 8000;
const COOLING_BREAK_EVERY = 10;
const sendTimestamps = [];

function pruneAndCountSends() {
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const hourAgo = now - 60 * 60 * 1000;
  while (sendTimestamps.length > 0 && sendTimestamps[0] < dayAgo) {
    sendTimestamps.shift();
  }
  const sentToday = sendTimestamps.length;
  const sentLastHour = sendTimestamps.filter((ts) => ts >= hourAgo).length;
  return {
    sentToday,
    dailyLimit: DAILY_SAFE_CAP,
    sentLastHour,
    hourlyLimit: HOURLY_SAFE_CAP,
  };
}

function recordSuccessfulSend() {
  sendTimestamps.push(Date.now());
  pruneAndCountSends();
}

function generateJobId() {
  return `job_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
}

function normalizeWhatsAppDigits(rawPhone, defaultCountryCode = "91") {
  const digits = String(rawPhone || "").replace(/\D/g, "");
  if (!digits || digits.length < 7) return "";
  const cc = String(defaultCountryCode || "91").replace(/\D/g, "") || "91";
  if (digits.length === 10) {
    return `${cc}${digits}`;
  }
  if (digits.length === 11 && digits.startsWith("0")) {
    return `${cc}${digits.slice(1)}`;
  }
  return digits;
}

function formatPhoneNumber(phone, defaultCountryCode = "91") {
  const digits = normalizeWhatsAppDigits(phone, defaultCountryCode);
  return digits ? `${digits}@c.us` : "";
}

function extractPhone(chatId) {
  return String(chatId || "").split("@")[0].replace(/\D/g, "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function addOptOut(chatIdOrPhone) {
  const phone = extractPhone(chatIdOrPhone);
  if (phone) {
    optOuts.add(phone);
    console.log(`[MessageQueue] Added ${phone} to opt-out list.`);
  }
}

async function simulateHumanTyping(client, chatId) {
  try {
    if (typeof client.getChatById === "function") {
      const chat = await client.getChatById(chatId);
      if (chat && typeof chat.sendStateTyping === "function") {
        await chat.sendStateTyping();
        // Random natural typing indicator 1.2s–2.6s
        await sleep(1200 + Math.floor(Math.random() * 1400));
        if (typeof chat.clearState === "function") {
          await chat.clearState().catch(() => {});
        }
      }
    }
  } catch {
    // Non-fatal if WhatsApp Web UI hasn't opened chat yet
  }
}

function createJob(phoneNumbers, message, client) {
  const items = phoneNumbers.map((phone) => ({
    leadId: null,
    messageId: null,
    phone,
    companyName: "",
    message,
  }));
  return createPersonalizedCampaign({
    campaignId: null,
    items,
    delayMs: 12000,
    defaultCountryCode: "91",
    client,
  });
}

function createPersonalizedCampaign({
  campaignId,
  items,
  delayMs = 12000,
  defaultCountryCode = "91",
  client,
}) {
  const jobId = generateJobId();
  const safeDelay = Math.max(
    MIN_CAMPAIGN_DELAY_MS,
    Math.min(120000, Number(delayMs) || 12000)
  );

  // Deduplicate normalized phone numbers within the same batch
  const seenPhones = new Set();
  const dedupedResults = [];

  for (const item of items) {
    const normalized = normalizeWhatsAppDigits(item.phone, defaultCountryCode);
    if (normalized && seenPhones.has(normalized)) {
      continue;
    }
    if (normalized) seenPhones.add(normalized);

    dedupedResults.push({
      leadId: item.leadId || null,
      messageId: item.messageId || null,
      phone: normalized || String(item.phone || ""),
      companyName: item.companyName || "",
      message: item.message,
      chatId: normalized ? `${normalized}@c.us` : "",
      whatsappMessageId: null,
      status: "PENDING",
      timestamp: null,
      error: null,
    });
  }

  const job = {
    jobId,
    campaignId: campaignId || null,
    status: "PENDING",
    pauseReason: null,
    total: dedupedResults.length,
    sent: 0,
    failed: 0,
    skipped: 0,
    pending: dedupedResults.length,
    createdAt: new Date().toISOString(),
    completedAt: null,
    results: dedupedResults,
  };

  jobs.set(jobId, job);
  void processJob(job, client, safeDelay);
  return { jobId: job.jobId, total: job.total, status: job.status };
}

async function resolveTargetChatId(client, digits) {
  const fallback = `${digits}@c.us`;
  if (typeof client.getNumberId === "function") {
    try {
      const numberId = await client.getNumberId(digits);
      if (numberId && numberId._serialized) {
        return { registered: true, chatId: numberId._serialized };
      }
      return { registered: false, chatId: fallback };
    } catch {
      // Fallback to isRegisteredUser
    }
  }
  if (typeof client.isRegisteredUser === "function") {
    const ok = await client.isRegisteredUser(fallback);
    return { registered: Boolean(ok), chatId: fallback };
  }
  return { registered: true, chatId: fallback };
}

async function processJob(job, client, delayMs) {
  console.log(
    `[MessageQueue] Starting anti-ban throttled job ${job.jobId} (${job.total} messages, delay >= ${delayMs}ms)`
  );
  job.status = "SENDING";
  let consecutiveFailures = 0;

  for (let i = 0; i < job.results.length; i += 1) {
    while (job.status === "PAUSED") {
      await sleep(3000);
    }

    if (job.status === "CANCELLED") {
      console.log(`[MessageQueue] Job ${job.jobId} cancelled.`);
      break;
    }

    // Check rolling daily/hourly velocity guard before each send
    const stats = pruneAndCountSends();
    if (stats.sentToday >= stats.dailyLimit) {
      job.status = "PAUSED";
      job.pauseReason = `Anti-ban daily limit reached (${stats.sentToday}/${stats.dailyLimit} msgs/24h). Resume tomorrow to protect account.`;
      console.warn(`[MessageQueue] ${job.pauseReason}`);
      while (job.status === "PAUSED") {
        await sleep(5000);
      }
      if (job.status === "CANCELLED") break;
    }

    if (stats.sentLastHour >= stats.hourlyLimit) {
      job.pauseReason = `Hourly cooling pause (${stats.sentLastHour}/${stats.hourlyLimit}/hr). Waiting safely...`;
      console.log(`[MessageQueue] ${job.pauseReason}`);
      await sleep(5 * 60 * 1000);
      job.pauseReason = null;
      if (job.status === "CANCELLED") break;
    }

    const entry = job.results[i];
    if (entry.status !== "PENDING") continue;

    if (!entry.chatId) {
      entry.status = "FAILED";
      entry.error = "Invalid phone number";
      entry.timestamp = new Date().toISOString();
      job.failed += 1;
      job.pending -= 1;
      if (entry.messageId) {
        await notifyCrmWebhook({
          event: "message_status",
          campaignId: job.campaignId,
          leadId: entry.leadId,
          messageId: entry.messageId,
          status: "FAILED",
          error: entry.error,
        });
      }
      continue;
    }

    const cleanPhone = extractPhone(entry.chatId);
    if (optOuts.has(cleanPhone)) {
      entry.status = "SKIPPED_OPT_OUT";
      entry.timestamp = new Date().toISOString();
      job.skipped += 1;
      job.pending -= 1;
      if (entry.messageId) {
        await notifyCrmWebhook({
          event: "message_status",
          campaignId: job.campaignId,
          leadId: entry.leadId,
          messageId: entry.messageId,
          status: "SKIPPED_OPT_OUT",
        });
      }
      continue;
    }

    try {
      const target = await resolveTargetChatId(client, cleanPhone);
      if (!target.registered) {
        entry.status = "FAILED";
        entry.error = "Number is not registered on WhatsApp";
        entry.timestamp = new Date().toISOString();
        job.failed += 1;
        job.pending -= 1;
        if (entry.messageId) {
          await notifyCrmWebhook({
            event: "message_status",
            campaignId: job.campaignId,
            leadId: entry.leadId,
            messageId: entry.messageId,
            status: "FAILED",
            error: entry.error,
          });
        }
        continue;
      }

      await simulateHumanTyping(client, target.chatId);

      const sentMsg = await client.sendMessage(target.chatId, entry.message);
      recordSuccessfulSend();
      consecutiveFailures = 0;

      entry.status = "SENT";
      entry.whatsappMessageId = sentMsg?.id?._serialized || null;
      entry.timestamp = new Date().toISOString();
      job.sent += 1;
      job.pending -= 1;

      if (entry.messageId) {
        await notifyCrmWebhook({
          event: "message_status",
          campaignId: job.campaignId,
          leadId: entry.leadId,
          messageId: entry.messageId,
          status: "SENT",
          whatsappMessageId: entry.whatsappMessageId,
        });
      }
    } catch (err) {
      consecutiveFailures += 1;
      entry.status = "FAILED";
      entry.error = err.message || "Unknown error";
      entry.timestamp = new Date().toISOString();
      job.failed += 1;
      job.pending -= 1;

      if (entry.messageId) {
        await notifyCrmWebhook({
          event: "message_status",
          campaignId: job.campaignId,
          leadId: entry.leadId,
          messageId: entry.messageId,
          status: "FAILED",
          error: entry.error,
        });
      }

      const errMsg = String(err.message || "").toLowerCase();
      if (
        consecutiveFailures >= 3 ||
        errMsg.includes("rate") ||
        errMsg.includes("spam") ||
        errMsg.includes("block") ||
        errMsg.includes("disconnect") ||
        errMsg.includes("session") ||
        errMsg.includes("auth")
      ) {
        job.status = "PAUSED";
        job.pauseReason =
          consecutiveFailures >= 3
            ? "Safety auto-paused after 3 consecutive send failures."
            : `Safety auto-paused: ${err.message}`;
        console.warn(`[MessageQueue] ${job.pauseReason}`);
      }
    }

    if (i < job.results.length - 1 && job.status === "SENDING") {
      // Every COOLING_BREAK_EVERY sent messages, pause 45-75s like a real human
      if (job.sent > 0 && job.sent % COOLING_BREAK_EVERY === 0) {
        const coolingMs = 45000 + Math.floor(Math.random() * 30000);
        console.log(
          `[MessageQueue] Anti-ban cooling break for ${Math.round(
            coolingMs / 1000
          )}s after ${job.sent} messages`
        );
        await sleep(coolingMs);
      } else {
        // Humanized variable interval: 85% to 145% of configured delay + 0..3.5s jitter
        const randomFactor = 0.85 + Math.random() * 0.6;
        const extraJitter = Math.floor(Math.random() * 3500);
        await sleep(Math.round(delayMs * randomFactor) + extraJitter);
      }
    }
  }

  if (job.status !== "CANCELLED" && job.status !== "PAUSED") {
    job.status = "COMPLETED";
    job.completedAt = new Date().toISOString();
    if (job.campaignId) {
      await notifyCrmWebhook({
        event: "campaign_completed",
        campaignId: job.campaignId,
        status: "COMPLETED",
      });
    }
  }
}

function pauseJob(jobId) {
  const job = jobs.get(jobId);
  if (job && (job.status === "SENDING" || job.status === "PENDING")) {
    job.status = "PAUSED";
    job.pauseReason = "Manual pause";
    return true;
  }
  return false;
}

function resumeJob(jobId) {
  const job = jobs.get(jobId);
  if (job && job.status === "PAUSED") {
    job.status = "SENDING";
    job.pauseReason = null;
    return true;
  }
  return false;
}

function cancelJob(jobId) {
  const job = jobs.get(jobId);
  if (job && job.status !== "COMPLETED") {
    job.status = "CANCELLED";
    return true;
  }
  return false;
}

function getJobStatus(jobId) {
  const job = jobs.get(jobId);
  if (!job) return null;
  return { ...job };
}

function getAllJobs() {
  return Array.from(jobs.values()).map((job) => ({
    jobId: job.jobId,
    campaignId: job.campaignId,
    status: job.status,
    total: job.total,
    sent: job.sent,
    failed: job.failed,
    skipped: job.skipped,
    pending: job.pending,
    createdAt: job.createdAt,
    completedAt: job.completedAt,
    pauseReason: job.pauseReason,
  }));
}

module.exports = {
  normalizeWhatsAppDigits,
  formatPhoneNumber,
  resolveTargetChatId,
  simulateHumanTyping,
  pruneAndCountSends,
  recordSuccessfulSend,
  createJob,
  createPersonalizedCampaign,
  getJobStatus,
  getAllJobs,
  pauseJob,
  resumeJob,
  cancelJob,
  addOptOut,
  optOuts,
};
