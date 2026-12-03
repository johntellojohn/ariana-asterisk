const axios = require("axios");
const crypto = require("crypto");
const fs = require("fs/promises");
const net = require("net");
const path = require("path");

const STATE_FILE_NAME = "network-incidents.json";
const AUDIT_DIR_NAME = "audit";
const MAX_RECENT_INCIDENTS = 100;
const MAX_PENDING_SYNC = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

function formatDayStamp(date = new Date()) {
    return date.toISOString().slice(0, 10);
}

async function atomicWriteJson(filePath, payload) {
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8" });
    await fs.rename(tmpPath, filePath);
}

function parseHostPort(entry, defaultPort = 443) {
    const clean = String(entry || "").trim();
    if (!clean) return null;
    const idx = clean.lastIndexOf(":");
    if (idx > 0 && idx < clean.length - 1) {
        const host = clean.slice(0, idx).replace(/^\[|\]$/g, "").trim();
        const port = Number(clean.slice(idx + 1));
        if (host && Number.isFinite(port) && port > 0 && port <= 65535) {
            return { host, port };
        }
    }
    return { host: clean, port: defaultPort };
}

function defaultTcpProbe(host, port, timeoutMs = 2500) {
    return new Promise((resolve) => {
        const startedAt = Date.now();
        let settled = false;

        const finish = (ok, error = null) => {
            if (settled) return;
            settled = true;
            const latencyMs = Math.max(0, Date.now() - startedAt);
            try {
                socket.destroy();
            } catch (_err) {
                // ignore
            }
            resolve({
                ok,
                host,
                port,
                latencyMs: ok ? latencyMs : null,
                error: ok ? null : error,
            });
        };

        const socket = net.createConnection({ host, port });
        socket.setTimeout(Math.max(500, Number(timeoutMs) || 2500));

        socket.once("connect", () => finish(true, null));
        socket.once("timeout", () => finish(false, `TCP timeout (${timeoutMs}ms)`));
        socket.once("error", (err) => finish(false, err?.code || err?.message || "TCP error"));
    });
}

async function defaultMeasureBandwidth(url, timeoutMs = 10000, maxBytes = 2097152) {
    const targetUrl = String(url || "").trim();
    if (!targetUrl) {
        return { ok: false, mbps: null, bytes: 0, durationMs: null, error: "Bandwidth URL not configured" };
    }

    const requestStartedAt = Date.now();
    const effectiveTimeout = Math.max(2000, Number(timeoutMs) || 10000);
    try {
        const response = await axios.get(targetUrl, {
            responseType: "stream",
            timeout: effectiveTimeout,
            headers: {
                "Cache-Control": "no-cache",
                Pragma: "no-cache",
            },
            validateStatus: (status) => status >= 200 && status < 300,
        });

        // Measure pure transfer time after headers arrive so cold DNS/TCP/TLS TTFB doesn't skew Mbps.
        const transferStartedAt = Date.now();
        const ttfbMs = Math.max(0, transferStartedAt - requestStartedAt);
        let bytes = 0;

        await new Promise((resolve, reject) => {
            const stream = response.data;
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                stream.destroy();
                reject(new Error(`Bandwidth transfer timeout (${effectiveTimeout}ms)`));
            }, effectiveTimeout);

            const finish = (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err) reject(err);
                else resolve();
            };

            stream.on("data", (chunk) => {
                bytes += chunk.length;
                if (bytes > maxBytes) {
                    stream.destroy();
                    finish(null);
                }
            });
            stream.on("end", () => finish(null));
            stream.on("error", (err) => finish(err));
        });

        const durationMs = Math.max(10, Date.now() - transferStartedAt);
        if (bytes < 4096) {
            return { ok: false, mbps: null, bytes, durationMs, ttfbMs, error: `Payload too small (${bytes}B)` };
        }
        const mbps = Number(((bytes * 8) / (durationMs / 1000) / 1_000_000).toFixed(2));
        return {
            ok: true,
            mbps,
            bytes,
            durationMs,
            ttfbMs,
            checkedAt: new Date().toISOString(),
            error: null,
        };
    } catch (error) {
        return {
            ok: false,
            mbps: null,
            bytes: 0,
            durationMs: Math.max(1, Date.now() - requestStartedAt),
            checkedAt: new Date().toISOString(),
            error: error?.code || error?.message || "Bandwidth probe failed",
        };
    }
}

/**
 * 3-point forensic network monitor (LAN/PBX vs WAN Internet/Mbps vs EVA Cloud AWS)
 * with offline incident ledger and idempotent sync to EVA via heartbeat.
 */
class NetworkMonitorService {
    constructor() {
        this.initialized = false;
        this.dataDir = null;
        this.stateFilePath = null;
        this.auditDir = null;
        this.retentionDays = 15;
        this.timer = null;
        this.bandwidthTimer = null;
        this.tickPersistTimer = null;
        this.probing = false;
        this.bandwidthProbing = false;
        this.writeQueue = Promise.resolve();

        this.getConfig = () => ({});
        this.getSubsystemStatus = () => ({});
        this.auditLogger = null;
        this.onTransition = null;
        this.tcpProbeFn = defaultTcpProbe;
        this.bandwidthProbeFn = defaultMeasureBandwidth;
        this.nowFn = () => Date.now();

        this.activeIncidents = new Map();
        this.recentIncidents = [];
        this.pendingSync = [];
        this.streaks = {
            lanDown: 0,
            wanDown: 0,
            evaDown: 0,
            pbxDown: 0,
            highLatency: 0,
            lowBandwidth: 0,
        };
        this.lastTickAt = null;
        this.lastSnapshot = {
            overallStatus: "unknown",
            checkedAt: null,
            lan: { ok: null, latencyMs: null, target: null, error: null },
            wan: {
                ok: null,
                latencyMs: null,
                target: null,
                error: null,
                downloadMbps: null,
                bandwidthCheckedAt: null,
                bandwidthError: null,
            },
            eva: { ok: null, latencyMs: null, target: null, error: null },
            pbx: { amiConnected: null, ariConnected: null },
        };
    }

    async init(options = {}) {
        this.dataDir = path.resolve(options.dataDir || path.join(process.cwd(), "data"));
        this.stateFilePath = path.join(this.dataDir, STATE_FILE_NAME);
        this.auditDir = path.join(this.dataDir, AUDIT_DIR_NAME);
        this.retentionDays = Number(options.retentionDays) >= 1 ? Number(options.retentionDays) : 15;

        this.getConfig = options.getConfig || (() => ({}));
        this.getSubsystemStatus = options.getSubsystemStatus || (() => ({}));
        this.auditLogger = options.auditLogger || null;
        this.onTransition = typeof options.onTransition === "function" ? options.onTransition : null;
        this.tcpProbeFn = options.tcpProbeFn || defaultTcpProbe;
        this.bandwidthProbeFn = options.bandwidthProbeFn || defaultMeasureBandwidth;
        this.nowFn = options.nowFn || (() => Date.now());

        await fs.mkdir(this.dataDir, { recursive: true });
        await fs.mkdir(this.auditDir, { recursive: true });

        await this.loadFromDisk();
        await this.detectUnexpectedRestart();
        await this.pruneExpiredAuditFiles();

        this.lastTickAt = new Date(this.nowFn()).toISOString();
        await this.persistState();
        this.initialized = true;
    }

    async loadFromDisk() {
        this.activeIncidents.clear();
        this.recentIncidents = [];
        this.pendingSync = [];
        this.lastTickAt = null;

        try {
            const raw = await fs.readFile(this.stateFilePath, "utf8");
            const parsed = JSON.parse(raw);

            if (Array.isArray(parsed.activeIncidents)) {
                for (const item of parsed.activeIncidents) {
                    if (item && item.code && item.incidentUid) {
                        this.activeIncidents.set(item.code, item);
                    }
                }
            }
            if (Array.isArray(parsed.recentIncidents)) {
                this.recentIncidents = parsed.recentIncidents.slice(-MAX_RECENT_INCIDENTS);
            }
            if (Array.isArray(parsed.pendingSync)) {
                this.pendingSync = parsed.pendingSync.slice(-MAX_PENDING_SYNC);
            }
            if (parsed.lastTickAt) {
                this.lastTickAt = parsed.lastTickAt;
            }
            if (parsed.lastBandwidth && typeof parsed.lastBandwidth === "object") {
                this.lastSnapshot.wan.downloadMbps = parsed.lastBandwidth.downloadMbps ?? null;
                this.lastSnapshot.wan.bandwidthCheckedAt = parsed.lastBandwidth.bandwidthCheckedAt ?? null;
            }
        } catch (error) {
            if (error && error.code !== "ENOENT") {
                console.warn("[NetworkMonitor] Failed to load state file", error.message);
            }
        }
    }

    async detectUnexpectedRestart() {
        if (!this.lastTickAt) {
            return;
        }
        const cfg = this.getConfig() || {};
        const gapThresholdMs = Math.max(30000, Number(cfg.rebootGapThresholdMs) || 90000);
        const prevMs = Date.parse(this.lastTickAt);
        const nowMs = this.nowFn();
        if (!Number.isFinite(prevMs) || nowMs - prevMs < gapThresholdMs) {
            return;
        }

        const durationSeconds = Math.max(1, Math.round((nowMs - prevMs) / 1000));
        const startedAt = new Date(prevMs).toISOString();
        const endedAt = new Date(nowMs).toISOString();
        const incident = {
            incidentUid: `net-${crypto.randomUUID()}`,
            code: "gateway_restarted",
            severity: durationSeconds >= 180 ? "critical" : "warning",
            status: "resolved",
            title: "Reinicio o apagado del Gateway LAN",
            cause: `El proceso del Gateway estuvo detenido ${durationSeconds}s (${startedAt} -> ${endedAt}). Posible corte eléctrico, reinicio del servidor host o recreación de contenedor.`,
            startedAt,
            endedAt,
            durationSeconds,
            lanOk: null,
            wanOk: null,
            evaOk: null,
            lanLatencyMs: null,
            wanLatencyMs: null,
            wanDownloadMbps: this.lastSnapshot.wan.downloadMbps,
            metrics: {
                previousTickAt: startedAt,
                bootAt: endedAt,
                downtimeSeconds: durationSeconds,
            },
        };

        this.pushRecentIncident(incident);
        this.enqueueForSync(incident);
        this.appendForensicLog("incident_resolved", incident);
        this.recordInMainAudit("gateway_restarted", "warn", incident.cause, incident);
    }

    start() {
        this.stop();
        const cfg = this.getConfig() || {};
        if (cfg.enabled === false) {
            return;
        }

        const probeIntervalMs = Math.max(10000, Number(cfg.intervalMs) || 20000);
        const bandwidthIntervalMs = Math.max(60000, Number(cfg.bandwidthIntervalMs) || 15 * 60 * 1000);

        // Initial probe shortly after startup so AMI/ARI have a moment to connect
        setTimeout(() => {
            this.runProbe({ includeBandwidth: true }).catch(() => {});
        }, Math.min(5000, Math.round(probeIntervalMs / 2))).unref?.();

        this.timer = setInterval(() => {
            this.runProbe({ includeBandwidth: false }).catch(() => {});
        }, probeIntervalMs);
        this.timer.unref?.();

        this.bandwidthTimer = setInterval(() => {
            this.runBandwidthCheck().catch(() => {});
        }, bandwidthIntervalMs);
        this.bandwidthTimer.unref?.();

        // Persist lightweight heartbeat tick every 60s so hard power cuts are accurately measured on reboot
        this.tickPersistTimer = setInterval(() => {
            this.lastTickAt = new Date(this.nowFn()).toISOString();
            this.persistState().catch(() => {});
        }, 60000);
        this.tickPersistTimer.unref?.();
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.bandwidthTimer) {
            clearInterval(this.bandwidthTimer);
            this.bandwidthTimer = null;
        }
        if (this.tickPersistTimer) {
            clearInterval(this.tickPersistTimer);
            this.tickPersistTimer = null;
        }
    }

    resolveLanTarget(cfg) {
        if (cfg.lanHost) {
            return {
                host: String(cfg.lanHost).trim(),
                port: Number(cfg.lanPort) || 5038,
            };
        }
        if (cfg.pbxAmiHost && cfg.pbxAmiHost !== "127.0.0.1") {
            return {
                host: String(cfg.pbxAmiHost).trim(),
                port: Number(cfg.pbxAmiPort) || 5038,
            };
        }
        if (cfg.ariBaseUrl) {
            try {
                const u = new URL(cfg.ariBaseUrl);
                if (u.hostname && u.hostname !== "127.0.0.1") {
                    return {
                        host: u.hostname,
                        port: Number(u.port) || (u.protocol === "https:" ? 443 : 80),
                    };
                }
            } catch (_err) {
                // ignore
            }
        }
        return null;
    }

    resolveEvaTarget(cfg) {
        const rawUrl = String(cfg.laravelApiUrl || "").trim();
        if (!rawUrl || rawUrl === "http://localhost") {
            return null;
        }
        try {
            const u = new URL(rawUrl);
            return {
                host: u.hostname,
                port: Number(u.port) || (u.protocol === "https:" ? 443 : 80),
            };
        } catch (_err) {
            return null;
        }
    }

    resolveWanTargets(cfg) {
        const list = Array.isArray(cfg.wanTargets) && cfg.wanTargets.length > 0
            ? cfg.wanTargets
            : ["1.1.1.1:443", "8.8.8.8:443"];
        return list.map((item) => parseHostPort(item, 443)).filter(Boolean);
    }

    async probeLan(cfg) {
        const target = this.resolveLanTarget(cfg);
        if (!target) {
            return { ok: true, skipped: true, latencyMs: null, target: null, error: null };
        }
        const res = await this.tcpProbeFn(target.host, target.port, cfg.lanTimeoutMs || 2500);
        return {
            ok: Boolean(res.ok),
            skipped: false,
            latencyMs: res.latencyMs ?? null,
            target: `${target.host}:${target.port}`,
            error: res.error || null,
        };
    }

    async probeWan(cfg) {
        const targets = this.resolveWanTargets(cfg);
        if (targets.length === 0) {
            return { ok: true, skipped: true, latencyMs: null, target: null, error: null };
        }

        const results = await Promise.all(
            targets.map((t) => this.tcpProbeFn(t.host, t.port, cfg.wanTimeoutMs || 3000))
        );
        const healthy = results.filter((r) => r.ok).sort((a, b) => (a.latencyMs ?? 9999) - (b.latencyMs ?? 9999));

        if (healthy.length > 0) {
            const best = healthy[0];
            return {
                ok: true,
                skipped: false,
                latencyMs: best.latencyMs ?? null,
                target: `${best.host}:${best.port}`,
                error: null,
            };
        }

        const firstErr = results.map((r) => `${r.host}:${r.port} (${r.error || "failed"})`).join("; ");
        return {
            ok: false,
            skipped: false,
            latencyMs: null,
            target: targets.map((t) => `${t.host}:${t.port}`).join(","),
            error: firstErr || "WAN unreachable",
        };
    }

    async probeEva(cfg, subsystems) {
        const target = this.resolveEvaTarget(cfg);
        if (!target) {
            return { ok: null, skipped: true, latencyMs: null, target: null, error: null };
        }
        const res = await this.tcpProbeFn(target.host, target.port, cfg.evaTimeoutMs || 4000);
        const hb = subsystems.heartbeat || {};

        if (!res.ok) {
            return {
                ok: false,
                skipped: false,
                latencyMs: null,
                target: `${target.host}:${target.port}`,
                error: res.error || "EVA host unreachable",
            };
        }

        if (hb.evaReachable === false && hb.lastHttpStatus && hb.lastHttpStatus >= 500) {
            return {
                ok: false,
                skipped: false,
                latencyMs: res.latencyMs ?? null,
                target: `${target.host}:${target.port}`,
                error: hb.lastError || `EVA HTTP ${hb.lastHttpStatus}`,
            };
        }

        return {
            ok: true,
            skipped: false,
            latencyMs: res.latencyMs ?? null,
            target: `${target.host}:${target.port}`,
            error: null,
        };
    }

    async runBandwidthCheck() {
        if (this.bandwidthProbing) {
            return this.lastSnapshot.wan;
        }
        const cfg = this.getConfig() || {};
        if (cfg.enabled === false || cfg.bandwidthEnabled === false) {
            return this.lastSnapshot.wan;
        }
        if (this.lastSnapshot.wan.ok === false) {
            return this.lastSnapshot.wan;
        }

        this.bandwidthProbing = true;
        try {
            const result = await this.bandwidthProbeFn(
                cfg.bandwidthUrl || "https://speed.cloudflare.com/__down?bytes=1048576",
                cfg.bandwidthTimeoutMs || 10000
            );
            const checkedAt = result.checkedAt || new Date(this.nowFn()).toISOString();
            this.lastTickAt = checkedAt;

            if (result.ok && Number.isFinite(result.mbps)) {
                this.lastSnapshot.wan.downloadMbps = result.mbps;
                this.lastSnapshot.wan.bandwidthCheckedAt = checkedAt;
                this.lastSnapshot.wan.bandwidthError = null;
                const changed = this.evaluateBandwidthThreshold(result.mbps, cfg);
                this.lastSnapshot.overallStatus = this.computeOverallStatus();
                await this.persistState();
                if (changed && this.onTransition) {
                    try {
                        this.onTransition(this.getSummary());
                    } catch (_err) {
                        // non-fatal
                    }
                }
            } else {
                this.lastSnapshot.wan.bandwidthCheckedAt = checkedAt;
                this.lastSnapshot.wan.bandwidthError = result.error || "No medible";
            }

            return {
                ...this.lastSnapshot.wan,
                lastProbe: result,
            };
        } finally {
            this.bandwidthProbing = false;
        }
    }

    evaluateBandwidthThreshold(mbps, cfg) {
        const minMbps = Math.max(0.5, Number(cfg.minBandwidthMbps) || 5);

        if (mbps < minMbps) {
            this.streaks.lowBandwidth += 1;
            if (this.streaks.lowBandwidth >= 2) {
                return this.openIncident({
                    code: "low_bandwidth",
                    severity: "warning",
                    title: `Ancho de banda WAN bajo (${mbps} Mbps)`,
                    cause: `Descarga WAN medida en ${mbps} Mbps (2 mediciones consecutivas por debajo de ${minMbps} Mbps). Riesgo de audio entrecortado o pérdida de paquetes.`,
                });
            }
            return false;
        }

        this.streaks.lowBandwidth = 0;
        return this.resolveIncident("low_bandwidth", {
            recoveryNote: `Ancho de banda normalizado en ${mbps} Mbps`,
        });
    }

    async runProbe(options = {}) {
        if (this.probing) {
            return this.getOverview();
        }
        this.probing = true;
        try {
            const cfg = this.getConfig() || {};
            const subsystems = this.getSubsystemStatus() || {};
            const [lan, wan, eva] = await Promise.all([
                this.probeLan(cfg),
                this.probeWan(cfg),
                this.probeEva(cfg, subsystems),
            ]);

            const checkedAt = new Date(this.nowFn()).toISOString();
            this.lastTickAt = checkedAt;

            this.lastSnapshot = {
                overallStatus: "healthy",
                checkedAt,
                lan,
                wan: {
                    ...this.lastSnapshot.wan,
                    ok: wan.ok,
                    latencyMs: wan.latencyMs,
                    target: wan.target,
                    error: wan.error,
                },
                eva,
                pbx: {
                    amiConfigured: Boolean(subsystems.amiConfigured),
                    amiConnected: subsystems.amiConnected ?? null,
                    ariConfigured: Boolean(subsystems.ariConfigured),
                    ariConnected: subsystems.ariConnected ?? null,
                },
            };

            const changed = this.evaluateTransitions(cfg, subsystems, {
                immediate: Boolean(options.immediate),
            });

            if (options.includeBandwidth && wan.ok) {
                await this.runBandwidthCheck();
            }

            this.lastSnapshot.overallStatus = this.computeOverallStatus();

            if (changed) {
                await this.persistState();
                if (this.onTransition) {
                    try {
                        this.onTransition(this.getSummary());
                    } catch (_err) {
                        // non-fatal
                    }
                }
            }

            return this.getOverview();
        } finally {
            this.probing = false;
        }
    }

    evaluateTransitions(cfg, subsystems, { immediate = false } = {}) {
        const failThreshold = immediate ? 1 : Math.max(1, Number(cfg.failureThreshold) || 2);
        const latencyThreshold = Math.max(100, Number(cfg.highLatencyMs) || 450);
        const latencyStreakThreshold = immediate ? 1 : 3;

        const lanDown = this.lastSnapshot.lan.ok === false;
        const wanDown = this.lastSnapshot.wan.ok === false;
        const evaDown = this.lastSnapshot.eva.ok === false;

        let changed = false;

        // 1. LAN / Physical link outage (both LAN PBX and WAN fail simultaneously)
        if (lanDown && wanDown) {
            this.streaks.lanDown += 1;
            this.streaks.wanDown = 0;
            this.streaks.evaDown = 0;
            if (this.streaks.lanDown >= failThreshold) {
                changed = this.openIncident({
                    code: "lan_down",
                    severity: "critical",
                    title: "Caída total de red LAN / cable Ethernet",
                    cause: `Sin alcance a PBX LAN (${this.lastSnapshot.lan.target}: ${this.lastSnapshot.lan.error}) ni a Internet WAN (${this.lastSnapshot.wan.error}). Indica caída física de cable UTP, puerto de switch o adaptador de red del host.`,
                }) || changed;
            }
            changed = this.resolveIncident("wan_down") || changed;
            changed = this.resolveIncident("eva_unreachable") || changed;
        } else {
            this.streaks.lanDown = 0;
            changed = this.resolveIncident("lan_down", {
                recoveryNote: "Conectividad LAN/WAN restaurada",
            }) || changed;

            // 2. WAN Internet outage (LAN/PBX stays alive, WAN fails)
            if (wanDown) {
                this.streaks.wanDown += 1;
                this.streaks.evaDown = 0;
                if (this.streaks.wanDown >= failThreshold) {
                    changed = this.openIncident({
                        code: "wan_down",
                        severity: "critical",
                        title: "Caída de Internet WAN del sitio (LAN operativa)",
                        cause: `El enlace local hacia PBX (${this.lastSnapshot.lan.target || "LAN"}) sigue respondiendo en ${this.lastSnapshot.lan.latencyMs ?? "-"}ms, pero falló la salida a Internet (${this.lastSnapshot.wan.error}). Falla atribuible al ISP o firewall del sitio.`,
                    }) || changed;
                }
                changed = this.resolveIncident("eva_unreachable") || changed;
            } else {
                this.streaks.wanDown = 0;
                changed = this.resolveIncident("wan_down", {
                    recoveryNote: `Internet WAN restaurado (${this.lastSnapshot.wan.latencyMs ?? "-"}ms)`,
                }) || changed;

                // 3. EVA Cloud unreachable while LAN and WAN are both healthy
                if (evaDown) {
                    this.streaks.evaDown += 1;
                    if (this.streaks.evaDown >= failThreshold) {
                        changed = this.openIncident({
                            code: "eva_unreachable",
                            severity: "critical",
                            title: "EVA Cloud inaccesible (Internet del sitio OK)",
                            cause: `LAN y salida a Internet (${this.lastSnapshot.wan.latencyMs ?? "-"}ms) operan con normalidad, pero EVA (${this.lastSnapshot.eva.target}) no responde: ${this.lastSnapshot.eva.error}.`,
                        }) || changed;
                    }
                } else {
                    this.streaks.evaDown = 0;
                    changed = this.resolveIncident("eva_unreachable", {
                        recoveryNote: `EVA Cloud respondió nuevamente (${this.lastSnapshot.eva.latencyMs ?? "-"}ms)`,
                    }) || changed;
                }
            }
        }

        // 4. PBX service disconnected while LAN is reachable (or only LAN fails while WAN works)
        const amiDown = Boolean(subsystems.amiConfigured) && subsystems.amiConnected === false;
        const ariDown = Boolean(subsystems.ariConfigured) && subsystems.ariConnected === false;
        const pbxServiceBroken = (!wanDown && lanDown) || (!lanDown && (amiDown || ariDown));

        if (pbxServiceBroken) {
            this.streaks.pbxDown += 1;
            if (this.streaks.pbxDown >= failThreshold) {
                const parts = [];
                if (lanDown) parts.push(`TCP PBX (${this.lastSnapshot.lan.error})`);
                if (amiDown) parts.push("AMI desconectado");
                if (ariDown) parts.push("ARI WebSocket desconectado");
                changed = this.openIncident({
                    code: "pbx_disconnected",
                    severity: "critical",
                    title: "Central PBX Issabel desconectada",
                    cause: `Internet WAN activo, pero la central PBX reporta fallo: ${parts.join(", ")}.`,
                }) || changed;
            }
        } else {
            this.streaks.pbxDown = 0;
            changed = this.resolveIncident("pbx_disconnected", {
                recoveryNote: "Conexión AMI/ARI con central PBX restablecida",
            }) || changed;
        }

        // 5. Sustained high WAN latency
        const wanLatency = this.lastSnapshot.wan.latencyMs;
        if (this.lastSnapshot.wan.ok === true && Number.isFinite(wanLatency) && wanLatency >= latencyThreshold) {
            this.streaks.highLatency += 1;
            if (this.streaks.highLatency >= latencyStreakThreshold) {
                changed = this.openIncident({
                    code: "wan_high_latency",
                    severity: "warning",
                    title: `Latencia WAN elevada (${wanLatency} ms)`,
                    cause: `Latencia sostenida hacia Internet (${this.lastSnapshot.wan.target}) en ${wanLatency}ms (>= ${latencyThreshold}ms). Puede introducir retardo o cortes en el audio VoIP.`,
                }) || changed;
            }
        } else {
            this.streaks.highLatency = 0;
            changed = this.resolveIncident("wan_high_latency", {
                recoveryNote: `Latencia WAN normalizada (${wanLatency ?? "-"}ms)`,
            }) || changed;
        }

        return changed;
    }

    openIncident({ code, severity = "warning", title, cause }) {
        if (this.activeIncidents.has(code)) {
            return false;
        }

        const nowIso = new Date(this.nowFn()).toISOString();
        const incident = {
            incidentUid: `net-${crypto.randomUUID()}`,
            code,
            severity,
            status: "open",
            title,
            cause,
            startedAt: nowIso,
            endedAt: null,
            durationSeconds: null,
            lanOk: this.lastSnapshot.lan.ok,
            wanOk: this.lastSnapshot.wan.ok,
            evaOk: this.lastSnapshot.eva.ok,
            lanLatencyMs: this.lastSnapshot.lan.latencyMs,
            wanLatencyMs: this.lastSnapshot.wan.latencyMs,
            wanDownloadMbps: this.lastSnapshot.wan.downloadMbps,
            metrics: {
                lanTarget: this.lastSnapshot.lan.target,
                wanTarget: this.lastSnapshot.wan.target,
                evaTarget: this.lastSnapshot.eva.target,
                lanError: this.lastSnapshot.lan.error,
                wanError: this.lastSnapshot.wan.error,
                evaError: this.lastSnapshot.eva.error,
                pbx: this.lastSnapshot.pbx,
            },
        };

        this.activeIncidents.set(code, incident);
        this.pushRecentIncident(incident);
        this.enqueueForSync(incident);
        this.appendForensicLog("incident_opened", incident);
        this.recordInMainAudit(`network_${code}_opened`, severity === "critical" ? "fail" : "warn", `${title} — ${cause}`, incident);

        return true;
    }

    resolveIncident(code, extra = {}) {
        const active = this.activeIncidents.get(code);
        if (!active) {
            return false;
        }

        const nowMs = this.nowFn();
        const endedAt = new Date(nowMs).toISOString();
        const startedMs = Date.parse(active.startedAt);
        const durationSeconds = Number.isFinite(startedMs)
            ? Math.max(0, Math.round((nowMs - startedMs) / 1000))
            : 0;

        const resolved = {
            ...active,
            status: "resolved",
            endedAt,
            durationSeconds,
            metrics: {
                ...(active.metrics || {}),
                recoveryNote: extra.recoveryNote || null,
                recoveredLanLatencyMs: this.lastSnapshot.lan.latencyMs,
                recoveredWanLatencyMs: this.lastSnapshot.wan.latencyMs,
                recoveredDownloadMbps: this.lastSnapshot.wan.downloadMbps,
            },
        };

        this.activeIncidents.delete(code);
        this.upsertRecentIncident(resolved);
        this.enqueueForSync(resolved);
        this.appendForensicLog("incident_resolved", resolved);
        this.recordInMainAudit(
            `network_${code}_resolved`,
            "ok",
            `${resolved.title} resuelto tras ${durationSeconds}s${extra.recoveryNote ? ` (${extra.recoveryNote})` : ""}`,
            resolved
        );

        return true;
    }

    pushRecentIncident(incident) {
        this.upsertRecentIncident(incident);
    }

    upsertRecentIncident(incident) {
        const idx = this.recentIncidents.findIndex((item) => item.incidentUid === incident.incidentUid);
        if (idx >= 0) {
            this.recentIncidents[idx] = incident;
        } else {
            this.recentIncidents.push(incident);
            if (this.recentIncidents.length > MAX_RECENT_INCIDENTS) {
                this.recentIncidents.splice(0, this.recentIncidents.length - MAX_RECENT_INCIDENTS);
            }
        }
    }

    enqueueForSync(incident) {
        const payload = this.toSyncPayload(incident);
        const idx = this.pendingSync.findIndex((item) => item.incident_uid === payload.incident_uid);
        if (idx >= 0) {
            this.pendingSync[idx] = payload;
        } else {
            this.pendingSync.push(payload);
            if (this.pendingSync.length > MAX_PENDING_SYNC) {
                this.pendingSync.splice(0, this.pendingSync.length - MAX_PENDING_SYNC);
            }
        }
    }

    toSyncPayload(incident) {
        return {
            incident_uid: incident.incidentUid,
            code: incident.code,
            severity: incident.severity,
            status: incident.status,
            title: incident.title,
            cause: incident.cause,
            started_at: incident.startedAt,
            ended_at: incident.endedAt,
            duration_seconds: incident.durationSeconds,
            lan_ok: incident.lanOk,
            wan_ok: incident.wanOk,
            eva_ok: incident.evaOk,
            lan_latency_ms: incident.lanLatencyMs,
            wan_latency_ms: incident.wanLatencyMs,
            wan_download_mbps: incident.wanDownloadMbps,
            metrics: incident.metrics || null,
        };
    }

    getPendingIncidentsForSync(limit = 25) {
        return this.pendingSync.slice(0, Math.max(1, limit));
    }

    ackSyncedIncidents(ackedUids = []) {
        if (!Array.isArray(ackedUids) || ackedUids.length === 0) {
            return 0;
        }
        const ackSet = new Set(ackedUids.map((uid) => String(uid || "").trim()).filter(Boolean));
        if (ackSet.size === 0) {
            return 0;
        }

        const before = this.pendingSync.length;
        this.pendingSync = this.pendingSync.filter((item) => !ackSet.has(item.incident_uid));
        const removed = before - this.pendingSync.length;

        if (removed > 0) {
            this.persistState().catch(() => {});
        }
        return removed;
    }

    computeOverallStatus() {
        const active = Array.from(this.activeIncidents.values());
        if (active.some((item) => item.severity === "critical")) {
            return "critical";
        }
        if (active.length > 0) {
            return "degraded";
        }
        if (this.lastSnapshot.checkedAt === null) {
            return "unknown";
        }
        return "healthy";
    }

    getSummary() {
        return {
            overall_status: this.computeOverallStatus(),
            checked_at: this.lastSnapshot.checkedAt,
            lan_ok: this.lastSnapshot.lan.ok,
            lan_latency_ms: this.lastSnapshot.lan.latencyMs,
            lan_target: this.lastSnapshot.lan.target,
            wan_ok: this.lastSnapshot.wan.ok,
            wan_latency_ms: this.lastSnapshot.wan.latencyMs,
            wan_download_mbps: this.lastSnapshot.wan.downloadMbps,
            wan_bandwidth_checked_at: this.lastSnapshot.wan.bandwidthCheckedAt,
            eva_ok: this.lastSnapshot.eva.ok,
            eva_latency_ms: this.lastSnapshot.eva.latencyMs,
            active_incidents_count: this.activeIncidents.size,
            pending_incidents_count: this.pendingSync.length,
        };
    }

    getOverview(limit = 30) {
        const activeList = Array.from(this.activeIncidents.values());
        const recentList = [...this.recentIncidents]
            .reverse()
            .slice(0, Math.max(1, Number(limit) || 30));

        return {
            overallStatus: this.computeOverallStatus(),
            checkedAt: this.lastSnapshot.checkedAt,
            lan: this.lastSnapshot.lan,
            wan: this.lastSnapshot.wan,
            eva: this.lastSnapshot.eva,
            pbx: this.lastSnapshot.pbx,
            activeIncidentsCount: activeList.length,
            pendingSyncCount: this.pendingSync.length,
            activeIncidents: activeList,
            recentIncidents: recentList,
        };
    }

    appendForensicLog(eventType, incident) {
        if (!this.auditDir) return;
        const ts = new Date(this.nowFn()).toISOString();
        const dayStamp = ts.slice(0, 10) || formatDayStamp();
        const filePath = path.join(this.auditDir, `network-${dayStamp}.jsonl`);
        const line = `${JSON.stringify({ ts, eventType, ...incident })}\n`;
        this.writeQueue = this.writeQueue
            .then(() => fs.appendFile(filePath, line, "utf8"))
            .catch((err) => console.warn("[NetworkMonitor] Forensic append failed", err.message));
    }

    recordInMainAudit(type, outcome, summary, incident) {
        if (!this.auditLogger || typeof this.auditLogger.record !== "function") {
            return;
        }
        this.auditLogger.record({
            category: "network",
            type,
            outcome,
            summary,
            meta: {
                incidentUid: incident.incidentUid,
                code: incident.code,
                durationSeconds: incident.durationSeconds,
                lanOk: incident.lanOk,
                wanOk: incident.wanOk,
                evaOk: incident.evaOk,
                wanDownloadMbps: incident.wanDownloadMbps,
            },
        });
    }

    async persistState() {
        if (!this.stateFilePath) return;
        const snapshot = {
            updatedAt: new Date(this.nowFn()).toISOString(),
            lastTickAt: this.lastTickAt,
            lastBandwidth: {
                downloadMbps: this.lastSnapshot.wan.downloadMbps,
                bandwidthCheckedAt: this.lastSnapshot.wan.bandwidthCheckedAt,
            },
            activeIncidents: Array.from(this.activeIncidents.values()),
            recentIncidents: this.recentIncidents.slice(-MAX_RECENT_INCIDENTS),
            pendingSync: this.pendingSync.slice(-MAX_PENDING_SYNC),
        };
        this.writeQueue = this.writeQueue
            .then(() => atomicWriteJson(this.stateFilePath, snapshot))
            .catch((err) => console.warn("[NetworkMonitor] Persist state failed", err.message));
        await this.writeQueue;
    }

    async pruneExpiredAuditFiles() {
        if (!this.auditDir) return 0;
        const cutoffMs = this.nowFn() - this.retentionDays * DAY_MS;
        let deleted = 0;
        try {
            const files = await fs.readdir(this.auditDir);
            for (const name of files) {
                const match = /^network-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
                if (!match) continue;
                const fileTimeMs = Date.parse(`${match[1]}T00:00:00.000Z`);
                if (Number.isFinite(fileTimeMs) && fileTimeMs < cutoffMs) {
                    await fs.unlink(path.join(this.auditDir, name));
                    deleted += 1;
                }
            }
        } catch (_err) {
            // non-fatal
        }
        return deleted;
    }

    async flush() {
        await this.writeQueue;
    }
}

const instance = new NetworkMonitorService();

module.exports = instance;
module.exports.NetworkMonitorService = NetworkMonitorService;
module.exports.parseHostPort = parseHostPort;
