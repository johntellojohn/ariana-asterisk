const app = require("./app");
const env = require("./config/env");
const configStore = require("./modules/config/config-store.service");
const adminAuth = require("./modules/admin/admin-auth.service");
const auditLog = require("./modules/audit/audit-log.service");
const heartbeatService = require("./modules/audit/heartbeat.service");
const networkMonitor = require("./modules/audit/network-monitor.service");
const webhookDispatcher = require("./modules/laravel/webhook-dispatcher.service");
const ariService = require("./modules/ari/ari.service");
const ariBridgeService = require("./modules/ari/ari-bridge.service");
const { attachAriWebSocketServer } = require("./modules/ari/ari.websocket");
const { attachMobileWebSocketServer } = require("./modules/mobile/mobile.websocket");
const pbxService = require("./modules/pbx/pbx.service");
const { resolveGatewayCapabilities } = require("./modules/pbx/asterisk-capabilities");

let server = null;

async function bootstrap() {
    const configStatus = await configStore.init(env);
    await adminAuth.init({
        dataDir: env.dataDir,
        bootstrapUser: env.adminBootstrapUser,
        bootstrapPassword: env.adminBootstrapPassword,
        sessionSecret: env.adminSessionSecret,
        sessionTtlMs: env.adminSessionTtlMs,
    });
    await auditLog.init({
        dataDir: env.dataDir,
        retentionDays: env.auditRetentionDays,
    });
    await webhookDispatcher.init({
        dataDir: env.dataDir,
        maxItems: env.outboxMaxItems,
        maxConcurrency: env.outboxMaxConcurrency,
        historicalSyncThresholdMs: env.outboxHistoricalSyncThresholdMs,
        auditLogger: auditLog,
        getTargetConfig: () => ({
            enabled: Boolean(env.laravelTrunkEventsEnabled),
            baseUrl: env.laravelApiUrl,
            token: env.laravelApiToken,
            tenantDatabase: env.laravelTenantDatabase,
            timeoutMs: env.laravelCallbackTimeoutMs,
        }),
    });
    let transitionHeartbeatTimer = null;
    await networkMonitor.init({
        dataDir: env.dataDir,
        retentionDays: env.auditRetentionDays,
        auditLogger: auditLog,
        getConfig: () => ({
            enabled: Boolean(env.netMonitorEnabled),
            intervalMs: env.netMonitorIntervalMs,
            bandwidthEnabled: Boolean(env.netMonitorBandwidthEnabled),
            bandwidthIntervalMs: env.netMonitorBandwidthIntervalMs,
            bandwidthUrl: env.netMonitorBandwidthUrl,
            minBandwidthMbps: env.netMonitorMinBandwidthMbps,
            highLatencyMs: env.netMonitorHighLatencyMs,
            failureThreshold: env.netMonitorFailureThreshold,
            rebootGapThresholdMs: env.netMonitorRebootGapMs,
            lanHost: env.netMonitorLanHost,
            lanPort: env.netMonitorLanPort,
            pbxAmiHost: env.pbxAmiHost,
            pbxAmiPort: env.pbxAmiPort,
            ariBaseUrl: env.ariBaseUrl,
            laravelApiUrl: env.laravelApiUrl,
            wanTargets: env.netMonitorWanTargets,
        }),
        getSubsystemStatus: () => {
            const pbxStatus = pbxService.getStatus();
            const ariStatus = ariService.getStatus();
            return {
                amiConfigured: configStore.isAmiReady(),
                amiConnected: Boolean(pbxStatus.connected),
                ariConfigured: configStore.isAriReady(),
                ariConnected: Boolean(ariStatus.connected),
                heartbeat: heartbeatService.getStatus(),
            };
        },
        onTransition: () => {
            if (transitionHeartbeatTimer) return;
            transitionHeartbeatTimer = setTimeout(() => {
                transitionHeartbeatTimer = null;
                heartbeatService.sendOnce().catch(() => {});
            }, 3000);
            transitionHeartbeatTimer.unref?.();
        },
    });
    await heartbeatService.init({
        dataDir: env.dataDir,
        getTargetConfig: () => ({
            enabled: Boolean(env.laravelHeartbeatEnabled),
            baseUrl: env.laravelApiUrl,
            path: env.laravelHeartbeatPath,
            token: env.laravelApiToken,
            tenantDatabase: env.laravelTenantDatabase,
            timeoutMs: Math.min(env.laravelCallbackTimeoutMs || 10000, 10000),
        }),
        onResponse: (response, sentBody) => {
            const acked = response?.data?.acked_incident_uids || response?.data?.data?.acked_incident_uids;
            if (Array.isArray(acked) && acked.length > 0) {
                networkMonitor.ackSyncedIncidents(acked);
            } else if (Array.isArray(sentBody?.network_incidents) && sentBody.network_incidents.length > 0 && response?.data?.incidents_supported === true) {
                networkMonitor.ackSyncedIncidents(sentBody.network_incidents.map((item) => item.incident_uid));
            }
        },
        collectPayload: () => {
            const pbxStatus = pbxService.getStatus();
            const ariStatus = ariService.getStatus();
            const outboxStats = webhookDispatcher.getStats();
            const mem = process.memoryUsage();
            const capabilities = resolveGatewayCapabilities({
                ariStatus,
                pbxStatus,
                configuredAnswerMode: env.pbxAnswerMode,
                sipBridgeStatus: ariBridgeService.getStatus(),
            });
            const pendingIncidents = networkMonitor.getPendingIncidentsForSync(25);
            return {
                gateway_name: env.appName,
                gateway_version: env.buildVersion,
                uptime_seconds: Math.round(process.uptime()),
                configured: configStore.isConfigured(),
                ami_connected: Boolean(pbxStatus.connected),
                ari_connected: Boolean(ariStatus.connected),
                sip_bridge_available: Boolean(capabilities.sipBridgeAvailable),
                active_calls_count: Number(pbxStatus.activeCallsCount || 0),
                outbox_pending_count: Number(outboxStats.pendingCount || 0),
                outbox_online: Boolean(outboxStats.online),
                memory_rss_mb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
                memory_heap_used_mb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
                webhook_last_latency_ms: outboxStats.lastLatencyMs ?? null,
                webhook_avg_latency_ms: outboxStats.avgLatencyMs ?? null,
                asterisk_version: capabilities.asteriskVersion,
                asterisk_major: capabilities.asteriskMajor,
                asterisk_minor: capabilities.asteriskMinor,
                supports_external_media: capabilities.supportsExternalMedia,
                configured_answer_mode: capabilities.configuredAnswerMode,
                effective_answer_mode: capabilities.effectiveAnswerMode,
                network: networkMonitor.getSummary(),
                network_incidents: pendingIncidents,
            };
        },
    });

    server = app.listen(env.port, () => {
        console.log(`${env.appName} running on port ${env.port}`, {
            buildVersion: env.buildVersion,
            ariBridgeWaitMs: env.ariBridgeWaitMs,
            trunkAiEnabled: env.trunkAiEnabled,
            configSource: configStatus.source,
            configured: configStatus.configured,
        });
    });

    if (configStore.isAmiReady()) {
        pbxService.start();
    } else {
        console.warn("[Bootstrap] AMI in pending-setup mode; configure PBX settings in /admin.", {
            pendingReasons: configStatus.pendingReasons,
        });
    }

    if (configStore.isAriReady()) {
        ariService.start();
    } else {
        console.warn("[Bootstrap] ARI in pending-setup mode; configure ARI settings in /admin.", {
            pendingReasons: configStatus.pendingReasons,
        });
    }

    if (configStore.isSipBridgeReady()) {
        ariBridgeService.start();
    } else if (env.sipBridgeEnabled) {
        console.warn("[Bootstrap] SIP Media Bridge habilitado pero falta configuracion ARI local.");
    }

    attachAriWebSocketServer(server);
    attachMobileWebSocketServer(server);
    networkMonitor.start();
    heartbeatService.start(env.laravelHeartbeatIntervalMs);
}

bootstrap().catch((error) => {
    console.error("[Bootstrap] Fatal startup error", error);
    process.exit(1);
});

process.on("SIGTERM", shutdown("SIGTERM"));
process.on("SIGINT", shutdown("SIGINT"));

function shutdown(signal) {
    return () => {
        console.log(`${signal} received. Closing server...`);
        networkMonitor.stop();
        heartbeatService.stop();
        webhookDispatcher.stop();
        auditLog.stop();
        pbxService.stop();
        ariService.stop();
        ariBridgeService.stop();
        if (!server) {
            process.exit(0);
            return;
        }
        server.close(() => {
            console.log("Server closed.");
            process.exit(0);
        });
    };
}
