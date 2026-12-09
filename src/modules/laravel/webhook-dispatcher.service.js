const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const axios = require("axios");

const OUTBOX_FILE_NAME = "outbox.json";
const MAX_DEAD_LETTER = 100;
const RECENT_DEDUPE_WINDOW_MS = 120 * 1000;
const FAST_RETRY_DELAYS_MS = [350, 1200];
const DEFAULT_MAX_BACKGROUND_ATTEMPTS = 12;
const DEFAULT_MAX_REALTIME_HTTP_ERROR_ATTEMPTS = 12;
const LANE_REALTIME = "realtime";
const LANE_BACKGROUND = "background";

function isRetryableHttpStatus(status) {
    if (!status) return true;
    if (status === 408 || status === 429) return true;
    return status >= 500;
}

function isBackgroundWebhookPayload(payload = {}) {
    if (!payload || typeof payload !== "object") {
        return false;
    }
    const source = String(payload.source || "").trim().toLowerCase();
    const event = String(payload.event_type || payload.event || "").trim().toLowerCase();
    return source === "ariana-asterisk-recording" || event === "recording";
}

function resolveWebhookLane(explicitLane, payload = {}) {
    const normalized = String(explicitLane || "").trim().toLowerCase();
    if (normalized === LANE_BACKGROUND || normalized === LANE_REALTIME) {
        return normalized;
    }
    return isBackgroundWebhookPayload(payload) ? LANE_BACKGROUND : LANE_REALTIME;
}

function normalizeQueueKey(rawKey, lane) {
    const base = String(rawKey || "global").trim() || "global";
    if (lane === LANE_BACKGROUND) {
        return base.startsWith("bg:") ? base : `bg:${base}`;
    }
    return base;
}

async function atomicWriteJson(filePath, payload) {
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8" });
    await fs.rename(tmpPath, filePath);
}

/**
 * Per-call FIFO webhook dispatcher with deduplication, short fast-retries,
 * persistent offline outbox (DATA_DIR/outbox.json), and `historical_sync` tagging
 * for events delayed beyond the live-window threshold during WAN outages.
 */
function extractWebhookAuditContext(outboundBody = {}) {
    const ev = outboundBody && typeof outboundBody.event === "object" && outboundBody.event ? outboundBody.event : {};
    const summary =
        outboundBody && typeof outboundBody.summary === "object" && outboundBody.summary ? outboundBody.summary : {};

    const queue = String(outboundBody.queue || summary.queue || ev.queue || "").trim() || null;
    const caller =
        String(
            outboundBody.caller_id_number ||
                outboundBody.caller ||
                summary.from ||
                ev.caller ||
                ev.callerIdNum ||
                ""
        ).trim() || null;
    const summaryTo = String(summary.to || "").trim();
    const agentExtension =
        String(
            outboundBody.agent_extension ||
                outboundBody.agentExtension ||
                ev.agentExtension ||
                ev.destExtension ||
                (summaryTo && summaryTo !== String(queue || "") ? summaryTo : "") ||
                ""
        ).trim() || null;
    const channel =
        String(
            outboundBody.channel ||
                summary.channel ||
                summary.primaryChannel ||
                ev.channel ||
                ""
        ).trim() || null;
    const dstChannel =
        String(
            outboundBody.dstChannel ||
                outboundBody.dst_channel ||
                summary.dstChannel ||
                ev.destChannel ||
                ""
        ).trim() || null;

    return { queue, caller, agentExtension, channel, dstChannel };
}

class WebhookDispatcherService {
    constructor() {
        this.initialized = false;
        this.stopped = false;
        this.dataDir = null;
        this.outboxPath = null;
        this.maxItems = 5000;
        this.maxConcurrency = 6;
        this.maxBackgroundConcurrency = 2;
        this.maxBackgroundAttempts = DEFAULT_MAX_BACKGROUND_ATTEMPTS;
        this.maxRealtimeHttpErrorAttempts = DEFAULT_MAX_REALTIME_HTTP_ERROR_ATTEMPTS;
        this.itemBackoffBaseMs = 5000;
        this.historicalSyncThresholdMs = 5 * 60 * 1000;
        this.getTargetConfig = null;
        this.sender = null;
        this.auditLogger = null;

        this.items = [];
        this.recentDedupe = new Map();
        this.deadLetters = [];
        this.inFlightKeys = new Set();
        this.processing = false;
        this.drainPromise = null;
        this.wakeDrain = null;
        this.retryTimer = null;
        this.retryTimerTargetMs = null;
        this.persistQueue = Promise.resolve();
        this.persistDirty = false;
        this.consecutiveFailures = 0;

        this.stats = {
            online: true,
            enqueuedCount: 0,
            dedupedCount: 0,
            deliveredCount: 0,
            historicalSyncedCount: 0,
            deadLetterCount: 0,
            droppedOverflowCount: 0,
            lastLatencyMs: null,
            avgLatencyMs: null,
            latencySamples: 0,
            latencyTotalMs: 0,
            lastSuccessAt: null,
            lastFailureAt: null,
            lastError: null,
        };
    }

    async init(options = {}) {
        this.dataDir = path.resolve(options.dataDir || path.join(process.cwd(), "data"));
        this.outboxPath = path.join(this.dataDir, OUTBOX_FILE_NAME);
        this.maxItems = Number(options.maxItems) > 50 ? Number(options.maxItems) : 5000;
        const parsedConcurrency = Number(options.maxConcurrency);
        this.maxConcurrency = Number.isFinite(parsedConcurrency) && parsedConcurrency >= 1
            ? Math.min(16, Math.floor(parsedConcurrency))
            : 6;
        const parsedBgConcurrency = Number(options.maxBackgroundConcurrency);
        this.maxBackgroundConcurrency = Number.isFinite(parsedBgConcurrency) && parsedBgConcurrency >= 1
            ? Math.min(this.maxConcurrency, Math.floor(parsedBgConcurrency))
            : (this.maxConcurrency > 1 ? Math.min(2, this.maxConcurrency - 1) : 1);
        const parsedMaxBgAttempts = Number(options.maxBackgroundAttempts);
        this.maxBackgroundAttempts = Number.isFinite(parsedMaxBgAttempts) && parsedMaxBgAttempts >= 1
            ? Math.floor(parsedMaxBgAttempts)
            : DEFAULT_MAX_BACKGROUND_ATTEMPTS;
        const parsedMaxRtHttpAttempts = Number(options.maxRealtimeHttpErrorAttempts);
        this.maxRealtimeHttpErrorAttempts = Number.isFinite(parsedMaxRtHttpAttempts) && parsedMaxRtHttpAttempts >= 1
            ? Math.floor(parsedMaxRtHttpAttempts)
            : DEFAULT_MAX_REALTIME_HTTP_ERROR_ATTEMPTS;
        const parsedItemBackoffBaseMs = Number(options.itemBackoffBaseMs);
        this.itemBackoffBaseMs = Number.isFinite(parsedItemBackoffBaseMs) && parsedItemBackoffBaseMs >= 10
            ? Math.floor(parsedItemBackoffBaseMs)
            : 5000;
        this.historicalSyncThresholdMs =
            Number(options.historicalSyncThresholdMs) >= 1000
                ? Number(options.historicalSyncThresholdMs)
                : 5 * 60 * 1000;

        this.getTargetConfig = options.getTargetConfig || (() => ({}));
        this.sender = options.sender || ((url, body, headers, timeoutMs) =>
            axios.post(url, body, { headers, timeout: timeoutMs })
        );
        this.auditLogger = options.auditLogger || null;
        this.stopped = false;

        await fs.mkdir(this.dataDir, { recursive: true });
        await this.loadFromDisk();

        this.initialized = true;

        if (this.items.length > 0) {
            this.scheduleDrain(500);
        }
    }

    stop() {
        this.stopped = true;
        if (this.wakeDrain) {
            this.wakeDrain();
        }
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
            this.retryTimerTargetMs = null;
        }
    }

    async loadFromDisk() {
        try {
            const raw = await fs.readFile(this.outboxPath, "utf8");
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed.items)) {
                this.items = parsed.items
                    .filter((entry) => entry && typeof entry === "object")
                    .map((entry) => {
                        const lane = resolveWebhookLane(entry.lane, entry.payload);
                        return {
                            ...entry,
                            lane,
                            queueKey: normalizeQueueKey(entry.queueKey, lane),
                            attempts: Number(entry.attempts) || 0,
                            failedCycles: Number(entry.failedCycles) || 0,
                            nextAttemptAtMs: Number(entry.nextAttemptAtMs) || 0,
                        };
                    });
            }
        } catch (error) {
            if (error && error.code !== "ENOENT") {
                console.warn("[WebhookDispatcher] Could not load outbox.json", error.message);
            }
        }
    }

    async persistToDisk() {
        if (!this.outboxPath) {
            return;
        }

        const snapshot = {
            version: 1,
            savedAt: new Date().toISOString(),
            items: this.items,
        };

        const next = this.persistQueue.then(() => atomicWriteJson(this.outboxPath, snapshot));
        this.persistQueue = next.catch((error) => {
            console.warn("[WebhookDispatcher] Failed saving outbox.json", error.message);
        });
        await next;
    }

    pruneDedupeCache(now = Date.now()) {
        if (this.recentDedupe.size < 300) {
            return;
        }
        for (const [key, ts] of this.recentDedupe.entries()) {
            if (now - ts > RECENT_DEDUPE_WINDOW_MS) {
                this.recentDedupe.delete(key);
            }
        }
    }

    enqueue({ path: targetPath = "/api/trunk-calls/events", payload = {}, linkedid = null, dedupeKey = null, lane = null }) {
        const now = Date.now();
        this.pruneDedupeCache(now);

        const resolvedLane = resolveWebhookLane(lane, payload);
        const rawQueueKey = String(linkedid || payload.linkedid || payload.uniqueid || "global");
        const queueKey = normalizeQueueKey(rawQueueKey, resolvedLane);
        const resolvedDedupeKey = dedupeKey ? `${queueKey}:${dedupeKey}` : null;

        if (resolvedDedupeKey) {
            const prevTs = this.recentDedupe.get(resolvedDedupeKey);
            const stillQueued = this.items.some((item) => item.dedupeKey === resolvedDedupeKey);
            if (stillQueued || (prevTs && now - prevTs < RECENT_DEDUPE_WINDOW_MS)) {
                this.stats.dedupedCount += 1;
                return { queued: false, deduped: true, id: null, lane: resolvedLane };
            }
            this.recentDedupe.set(resolvedDedupeKey, now);
        }

        if (this.items.length >= this.maxItems) {
            let indexToRemove = this.items.findIndex((item) => item.lane === LANE_BACKGROUND && !item.terminal);
            if (indexToRemove < 0) {
                indexToRemove = this.items.findIndex((item) => !item.terminal);
            }
            if (indexToRemove < 0) {
                indexToRemove = 0;
            }
            this.items.splice(indexToRemove, 1);
            this.stats.droppedOverflowCount += 1;
        }

        const occurredAt = payload.occurred_at || payload.timestamp || new Date(now).toISOString();
        const item = {
            id: crypto.randomUUID(),
            lane: resolvedLane,
            queueKey,
            dedupeKey: resolvedDedupeKey,
            path: targetPath,
            occurredAt,
            createdAtMs: now,
            attempts: 0,
            failedCycles: 0,
            nextAttemptAtMs: 0,
            terminal: Boolean(payload.is_terminal_event),
            payload: {
                ...payload,
                occurred_at: occurredAt,
            },
        };

        this.items.push(item);
        this.stats.enqueuedCount += 1;
        this.persistDirty = true;

        if (!this.stopped) {
            if (this.wakeDrain) {
                this.wakeDrain();
            } else {
                this.scheduleDrain(0);
            }
        }

        return { queued: true, deduped: false, id: item.id, lane: resolvedLane };
    }

    scheduleDrain(delayMs = 0) {
        if (this.stopped) {
            return;
        }

        const normalizedDelay = Math.max(0, Math.floor(Number(delayMs) || 0));
        const targetMs = Date.now() + normalizedDelay;

        if (this.retryTimer && normalizedDelay > 0 && this.retryTimerTargetMs !== null && this.retryTimerTargetMs <= targetMs) {
            return;
        }

        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
            this.retryTimerTargetMs = null;
        }

        this.retryTimerTargetMs = targetMs;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.retryTimerTargetMs = null;
            this.drain().catch(() => {});
        }, normalizedDelay);

        if (typeof this.retryTimer.unref === "function") {
            this.retryTimer.unref();
        }
    }

    computeOfflineBackoffMs() {
        const exp = Math.min(this.consecutiveFailures, 4);
        return Math.min(30000, 3000 * (2 ** exp));
    }

    computeItemBackoffMs(failedCycles = 1) {
        const exp = Math.min(Math.max(0, Number(failedCycles) - 1), 4);
        return Math.min(120000, this.itemBackoffBaseMs * (2 ** exp));
    }

    getNextDeferredDelayMs(now = Date.now()) {
        let earliestMs = null;
        for (let i = 0; i < this.items.length; i += 1) {
            const item = this.items[i];
            if (this.inFlightKeys.has(item.queueKey)) {
                continue;
            }
            const nextAt = Number(item.nextAttemptAtMs) || 0;
            if (nextAt > now) {
                if (earliestMs === null || nextAt < earliestMs) {
                    earliestMs = nextAt;
                }
            }
        }
        return earliestMs === null ? null : Math.max(50, earliestMs - now);
    }

    pickNextDispatchableIndex(now = Date.now(), activeBackgroundCount = 0) {
        const findInLane = (targetLane) => {
            const blockedQueues = new Set();

            for (let i = 0; i < this.items.length; i += 1) {
                const item = this.items[i];
                const lane = resolveWebhookLane(item.lane, item.payload);
                if (lane !== targetLane) {
                    continue;
                }
                if (this.inFlightKeys.has(item.queueKey)) {
                    blockedQueues.add(item.queueKey);
                    continue;
                }
                if (blockedQueues.has(item.queueKey)) {
                    continue;
                }
                if ((Number(item.nextAttemptAtMs) || 0) > now) {
                    blockedQueues.add(item.queueKey);
                    continue;
                }
                return i;
            }

            return -1;
        };

        const realtimeIdx = findInLane(LANE_REALTIME);
        if (realtimeIdx >= 0) {
            return realtimeIdx;
        }

        if (!this.stats.online || activeBackgroundCount >= this.maxBackgroundConcurrency) {
            return -1;
        }

        return findInLane(LANE_BACKGROUND);
    }

    recordAuditFailure(item, type, outcomeLabel, summary) {
        if (!this.auditLogger) {
            return;
        }
        const payload = item && item.payload ? item.payload : {};
        const meta = extractWebhookAuditContext(payload);
        this.auditLogger.record({
            category: "webhook",
            type,
            linkedid: payload.linkedid || item.queueKey,
            channel: meta.channel,
            dstChannel: meta.dstChannel,
            queue: meta.queue,
            caller: meta.caller,
            agentExtension: meta.agentExtension,
            outcome: outcomeLabel,
            summary,
        });
    }

    applyItemOutcome(item, outcome) {
        const lane = resolveWebhookLane(item.lane, item.payload);
        const eventName = (item.payload && (item.payload.event_type || item.payload.event)) || "trunk_event";

        if (outcome.delivered) {
            const removeIdx = this.items.findIndex((entry) => entry.id === item.id);
            if (removeIdx >= 0) {
                this.items.splice(removeIdx, 1);
            }
            this.consecutiveFailures = 0;
            this.stats.online = true;
            this.stats.deliveredCount += 1;
            if (Number.isFinite(outcome.latencyMs)) {
                this.stats.lastLatencyMs = outcome.latencyMs;
                this.stats.latencySamples += 1;
                this.stats.latencyTotalMs += outcome.latencyMs;
                this.stats.avgLatencyMs = Math.round(this.stats.latencyTotalMs / this.stats.latencySamples);
            }
            if (outcome.historicalSync) {
                this.stats.historicalSyncedCount += 1;
            }
            this.stats.lastSuccessAt = new Date().toISOString();
            this.stats.lastError = null;
            this.persistDirty = true;
            return { haltRealtimeOffline: false };
        }

        if (outcome.permanentFailure) {
            const removeIdx = this.items.findIndex((entry) => entry.id === item.id);
            if (removeIdx >= 0) {
                this.items.splice(removeIdx, 1);
            }
            this.pushDeadLetter(item, outcome.error);
            console.warn("[WebhookDispatcher] webhook moved to dead_letter (permanent error)", {
                lane,
                queueKey: item.queueKey,
                event: eventName,
                attempts: item.attempts,
                error: outcome.error,
            });
            this.persistDirty = true;
            return { haltRealtimeOffline: false };
        }

        const isNetworkOutage = !outcome.httpStatus;

        // Background lane (e.g. post-call recordings) NEVER marks realtime signaling offline
        // and uses per-item exponential backoff with a dead-letter cap.
        if (lane === LANE_BACKGROUND) {
            item.failedCycles = (Number(item.failedCycles) || 0) + 1;
            if (item.attempts >= this.maxBackgroundAttempts) {
                const removeIdx = this.items.findIndex((entry) => entry.id === item.id);
                if (removeIdx >= 0) {
                    this.items.splice(removeIdx, 1);
                }
                this.pushDeadLetter(item, outcome.error);
                this.recordAuditFailure(item, "dead_letter", "max_attempts_background", outcome.error);
                console.warn("[WebhookDispatcher] background webhook moved to dead_letter after max attempts", {
                    queueKey: item.queueKey,
                    event: eventName,
                    attempts: item.attempts,
                    error: outcome.error,
                });
                this.persistDirty = true;
                return { haltRealtimeOffline: false };
            }

            const delayMs = this.computeItemBackoffMs(item.failedCycles);
            item.nextAttemptAtMs = Date.now() + delayMs;
            this.recordAuditFailure(item, eventName, "retry_scheduled", `${outcome.error} (retry in ${delayMs}ms)`);
            console.warn("[WebhookDispatcher] background webhook deferred (realtime unaffected)", {
                queueKey: item.queueKey,
                event: eventName,
                attempts: item.attempts,
                retryInMs: delayMs,
                error: outcome.error,
            });
            this.persistDirty = true;
            return { haltRealtimeOffline: false };
        }

        // Realtime HTTP 5xx/408/429 on one call: isolate that call via per-item backoff
        // so other healthy calls keep draining, and dead-letter poison pills after max attempts.
        if (!isNetworkOutage) {
            item.failedCycles = (Number(item.failedCycles) || 0) + 1;
            if (item.attempts >= this.maxRealtimeHttpErrorAttempts) {
                const removeIdx = this.items.findIndex((entry) => entry.id === item.id);
                if (removeIdx >= 0) {
                    this.items.splice(removeIdx, 1);
                }
                this.pushDeadLetter(item, outcome.error);
                this.recordAuditFailure(item, "dead_letter", `http_${outcome.httpStatus}_max_attempts`, outcome.error);
                console.warn("[WebhookDispatcher] realtime webhook moved to dead_letter after repeated HTTP errors", {
                    queueKey: item.queueKey,
                    event: eventName,
                    attempts: item.attempts,
                    httpStatus: outcome.httpStatus,
                    error: outcome.error,
                });
                this.persistDirty = true;
                return { haltRealtimeOffline: false };
            }

            const delayMs = this.computeItemBackoffMs(item.failedCycles);
            item.nextAttemptAtMs = Date.now() + delayMs;
            this.stats.lastFailureAt = new Date().toISOString();
            this.stats.lastError = outcome.error;
            this.recordAuditFailure(item, eventName, `http_${outcome.httpStatus}_deferred`, `${outcome.error} (retry in ${delayMs}ms)`);
            console.warn("[WebhookDispatcher] realtime webhook deferred after HTTP error (other calls unaffected)", {
                queueKey: item.queueKey,
                event: eventName,
                attempts: item.attempts,
                httpStatus: outcome.httpStatus,
                retryInMs: delayMs,
                error: outcome.error,
            });
            this.persistDirty = true;
            return { haltRealtimeOffline: false };
        }

        // True WAN/transport failure on a realtime event: enter offline probe mode and preserve
        // all realtime events on disk for historical_sync recovery once WAN returns.
        console.warn("[WebhookDispatcher] realtime webhook transport failure — entering offline backoff", {
            queueKey: item.queueKey,
            event: eventName,
            attempts: item.attempts,
            error: outcome.error,
        });
        return { haltRealtimeOffline: true, error: outcome.error };
    }

    async drain() {
        if (this.stopped) {
            return;
        }
        if (this.processing) {
            return this.drainPromise || undefined;
        }

        this.processing = true;
        this.drainPromise = this.runDrainLoop().finally(() => {
            this.processing = false;
            this.drainPromise = null;
            this.wakeDrain = null;
        });

        return this.drainPromise;
    }

    async runDrainLoop() {
        let offlineHalted = false;
        let lastTemporaryError = null;
        const active = new Map();
        const activeLanes = new Map();

        const countActiveBackground = () => {
            let count = 0;
            for (const lane of activeLanes.values()) {
                if (lane === LANE_BACKGROUND) {
                    count += 1;
                }
            }
            return count;
        };

        const launchAvailable = () => {
            const limit = this.stats.online ? this.maxConcurrency : 1;
            const now = Date.now();
            while (!this.stopped && !offlineHalted && active.size < limit) {
                const idx = this.pickNextDispatchableIndex(now, countActiveBackground());
                if (idx < 0) {
                    break;
                }

                const item = this.items[idx];
                const lane = resolveWebhookLane(item.lane, item.payload);
                this.inFlightKeys.add(item.queueKey);
                activeLanes.set(item.id, lane);
                const task = this.deliverWithShortRetries(item)
                    .catch((error) => ({
                        delivered: false,
                        permanentFailure: false,
                        httpStatus: null,
                        error: (error && error.message) || "Webhook delivery failed",
                    }))
                    .then((outcome) => ({ item, outcome, isWorker: true }));
                active.set(item.id, task);
            }
        };

        while (!this.stopped && !offlineHalted) {
            launchAvailable();
            if (active.size === 0) {
                break;
            }

            const limit = this.stats.online ? this.maxConcurrency : 1;
            let wakePromise = null;
            if (active.size < limit) {
                wakePromise = new Promise((resolve) => {
                    this.wakeDrain = () => {
                        this.wakeDrain = null;
                        resolve({ woken: true, isWorker: false });
                    };
                });
            } else {
                this.wakeDrain = null;
            }

            const competitors = wakePromise ? [...active.values(), wakePromise] : [...active.values()];
            const result = await Promise.race(competitors);
            this.wakeDrain = null;

            if (!result || !result.isWorker) {
                continue;
            }

            const { item, outcome } = result;
            active.delete(item.id);
            activeLanes.delete(item.id);
            this.inFlightKeys.delete(item.queueKey);

            const applied = this.applyItemOutcome(item, outcome);
            if (applied.haltRealtimeOffline) {
                offlineHalted = true;
                lastTemporaryError = applied.error;
            }
        }

        this.wakeDrain = null;

        if (active.size > 0) {
            const remaining = await Promise.all(active.values());
            for (const { item, outcome } of remaining) {
                active.delete(item.id);
                activeLanes.delete(item.id);
                this.inFlightKeys.delete(item.queueKey);
                const applied = this.applyItemOutcome(item, outcome);
                if (applied.haltRealtimeOffline) {
                    offlineHalted = true;
                    lastTemporaryError = applied.error;
                }
            }
        }

        if (offlineHalted && !this.stopped) {
            this.consecutiveFailures += 1;
            this.stats.online = false;
            this.stats.lastFailureAt = new Date().toISOString();
            this.stats.lastError = lastTemporaryError;
            this.persistDirty = true;
            await this.persistToDisk();
            this.persistDirty = false;
            this.scheduleDrain(this.computeOfflineBackoffMs());
            return;
        }

        if (this.persistDirty) {
            await this.persistToDisk();
            this.persistDirty = false;
        }

        if (!this.stopped && this.items.length > 0) {
            const nextDeferredDelayMs = this.getNextDeferredDelayMs();
            if (nextDeferredDelayMs !== null) {
                this.scheduleDrain(nextDeferredDelayMs);
            }
        }
    }

    async deliverWithShortRetries(item) {
        const cfg = this.getTargetConfig();
        if (!cfg || !cfg.enabled || !cfg.baseUrl) {
            return { delivered: false, permanentFailure: true, httpStatus: null, error: "EVA trunk callback disabled or unconfigured" };
        }

        const lane = resolveWebhookLane(item.lane, item.payload);
        const url = `${String(cfg.baseUrl).replace(/\/+$/, "")}${item.path}`;
        const headers = {
            "Content-Type": "application/json",
            Accept: "application/json",
        };
        if (cfg.token) {
            headers.Authorization = `Bearer ${cfg.token}`;
        }

        const baseTimeoutMs = Number(cfg.timeoutMs) > 500 ? Number(cfg.timeoutMs) : 15000;
        const timeoutMs = lane === LANE_BACKGROUND
            ? (Number(cfg.backgroundTimeoutMs) > 500 ? Number(cfg.backgroundTimeoutMs) : Math.max(baseTimeoutMs, 30000))
            : baseTimeoutMs;
        // Background webhooks (recordings) do 1 attempt per cycle and rely on spaced per-item backoff
        // so slow/failing uploads never triple-hammer EVA.
        const maxFastAttempts = lane === LANE_BACKGROUND ? 0 : FAST_RETRY_DELAYS_MS.length;

        for (let attempt = 0; attempt <= maxFastAttempts; attempt += 1) {
            item.attempts += 1;

            const ageMs = Math.max(0, Date.now() - (Date.parse(item.occurredAt) || item.createdAtMs));
            const historicalSync = ageMs > this.historicalSyncThresholdMs;

            const outboundBody = {
                ...item.payload,
                ...(cfg.tenantDatabase && !item.payload.database ? { database: cfg.tenantDatabase } : {}),
                occurred_at: item.occurredAt,
                historical_sync: historicalSync,
                ...(historicalSync ? { queued_delay_ms: ageMs } : {}),
            };

            try {
                const startedAt = Date.now();
                const response = await this.sender(url, outboundBody, headers, timeoutMs);
                const latencyMs = Math.max(0, Date.now() - startedAt);
                if (this.auditLogger) {
                    const meta = extractWebhookAuditContext(outboundBody);
                    this.auditLogger.record({
                        category: "webhook",
                        type: outboundBody.event_type || outboundBody.event || "trunk_event",
                        linkedid: outboundBody.linkedid || item.queueKey,
                        channel: meta.channel,
                        dstChannel: meta.dstChannel,
                        queue: meta.queue,
                        caller: meta.caller,
                        agentExtension: meta.agentExtension,
                        outcome: historicalSync ? "delivered_historical" : "delivered",
                        summary: `${url} (${response && response.status ? response.status : 200}, ${latencyMs}ms)`,
                    });
                }
                return { delivered: true, historicalSync, latencyMs };
            } catch (error) {
                const status = error && error.response ? error.response.status : null;
                const message =
                    (error && error.response && error.response.data && error.response.data.message) ||
                    (error && error.message) ||
                    "Webhook delivery failed";

                if (!isRetryableHttpStatus(status)) {
                    if (this.auditLogger) {
                        const meta = extractWebhookAuditContext(outboundBody);
                        this.auditLogger.record({
                            category: "webhook",
                            type: "dead_letter",
                            linkedid: outboundBody.linkedid || item.queueKey,
                            channel: meta.channel,
                            dstChannel: meta.dstChannel,
                            queue: meta.queue,
                            caller: meta.caller,
                            agentExtension: meta.agentExtension,
                            outcome: `http_${status}`,
                            summary: message,
                        });
                    }
                    return { delivered: false, permanentFailure: true, httpStatus: status, error: `${status}: ${message}` };
                }

                if (attempt < maxFastAttempts && !this.stopped) {
                    await new Promise((resolve) => setTimeout(resolve, FAST_RETRY_DELAYS_MS[attempt]));
                } else {
                    return {
                        delivered: false,
                        permanentFailure: false,
                        httpStatus: status,
                        error: status ? `HTTP ${status}: ${message}` : message,
                    };
                }
            }
        }

        return { delivered: false, permanentFailure: false, httpStatus: null, error: "Exhausted fast retries" };
    }

    pushDeadLetter(item, error) {
        this.stats.deadLetterCount += 1;
        this.deadLetters.push({
            id: item.id,
            lane: resolveWebhookLane(item.lane, item.payload),
            queueKey: item.queueKey,
            eventType: item.payload.event_type || item.payload.event || null,
            error,
            failedAt: new Date().toISOString(),
        });
        if (this.deadLetters.length > MAX_DEAD_LETTER) {
            this.deadLetters.splice(0, this.deadLetters.length - MAX_DEAD_LETTER);
        }
    }

    async flush() {
        await this.drain();
        await this.persistQueue;
    }

    getStats() {
        let realtimePendingCount = 0;
        let backgroundPendingCount = 0;
        for (let i = 0; i < this.items.length; i += 1) {
            const lane = resolveWebhookLane(this.items[i].lane, this.items[i].payload);
            if (lane === LANE_BACKGROUND) {
                backgroundPendingCount += 1;
            } else {
                realtimePendingCount += 1;
            }
        }

        return {
            initialized: this.initialized,
            online: this.stats.online,
            pendingCount: this.items.length,
            realtimePendingCount,
            backgroundPendingCount,
            activeQueues: this.inFlightKeys.size,
            enqueuedCount: this.stats.enqueuedCount,
            dedupedCount: this.stats.dedupedCount,
            deliveredCount: this.stats.deliveredCount,
            historicalSyncedCount: this.stats.historicalSyncedCount,
            deadLetterCount: this.stats.deadLetterCount,
            droppedOverflowCount: this.stats.droppedOverflowCount,
            lastLatencyMs: this.stats.lastLatencyMs,
            avgLatencyMs: this.stats.avgLatencyMs,
            lastSuccessAt: this.stats.lastSuccessAt,
            lastFailureAt: this.stats.lastFailureAt,
            lastError: this.stats.lastError,
            recentDeadLetters: this.deadLetters.slice(-10),
        };
    }
}

const instance = new WebhookDispatcherService();

module.exports = instance;
module.exports.WebhookDispatcherService = WebhookDispatcherService;

