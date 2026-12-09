const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");

const { NetworkMonitorService } = require("../src/modules/audit/network-monitor.service");
const { AuditLogService } = require("../src/modules/audit/audit-log.service");

async function run() {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ariana-v2-netmon-"));
    const audit = new AuditLogService();
    await audit.init({ dataDir: tempDir, retentionDays: 7 });

    let fakeNow = Date.parse("2026-12-03T15:00:00.000Z");
    const probeState = {
        lan: { ok: true, latencyMs: 1, error: null },
        wan: { ok: true, latencyMs: 28, error: null },
        eva: { ok: true, latencyMs: 65, error: null },
        mbps: { ok: true, mbps: 52.4, bytes: 262144, durationMs: 40, error: null },
        amiConnected: true,
        ariConnected: true,
    };

    let transitionCalls = 0;

    const monitor = new NetworkMonitorService();
    await monitor.init({
        dataDir: tempDir,
        retentionDays: 7,
        auditLogger: audit,
        nowFn: () => fakeNow,
        onTransition: () => {
            transitionCalls += 1;
        },
        getConfig: () => ({
            enabled: true,
            pbxAmiHost: "192.168.12.49",
            pbxAmiPort: 5038,
            laravelApiUrl: "https://sigcrm.pro",
            wanTargets: ["1.1.1.1:443", "8.8.8.8:443"],
            minBandwidthMbps: 5,
            highLatencyMs: 450,
            failureThreshold: 2,
            rebootGapThresholdMs: 90000,
        }),
        getSubsystemStatus: () => ({
            amiConfigured: true,
            amiConnected: probeState.amiConnected,
            ariConfigured: true,
            ariConnected: probeState.ariConnected,
            heartbeat: { evaReachable: probeState.eva.ok, lastHttpStatus: probeState.eva.ok ? 200 : 502 },
        }),
        tcpProbeFn: async (host, port) => {
            if (host === "192.168.12.49") {
                return { host, port, ...probeState.lan };
            }
            if (host === "1.1.1.1" || host === "8.8.8.8") {
                return { host, port, ...probeState.wan };
            }
            return { host, port, ...probeState.eva };
        },
        bandwidthProbeFn: async () => ({
            ...probeState.mbps,
            checkedAt: new Date(fakeNow).toISOString(),
        }),
    });

    // 1. Healthy baseline
    let overview = await monitor.runProbe({ includeBandwidth: true });
    assert.strictEqual(overview.overallStatus, "healthy");
    assert.strictEqual(overview.lan.ok, true);
    assert.strictEqual(overview.wan.ok, true);
    assert.strictEqual(overview.wan.downloadMbps, 52.4);
    assert.strictEqual(overview.eva.ok, true);
    assert.strictEqual(overview.activeIncidentsCount, 0);
    assert.strictEqual(overview.pendingSyncCount, 0);

    // 2. Single blip must NOT open an incident (hysteresis = 2)
    probeState.lan = { ok: false, latencyMs: null, error: "EHOSTUNREACH" };
    probeState.wan = { ok: false, latencyMs: null, error: "ENETUNREACH" };
    fakeNow += 20000;
    overview = await monitor.runProbe();
    assert.strictEqual(overview.activeIncidentsCount, 0, "Single failure should not open incident");

    // 3. Second consecutive LAN+WAN failure opens lan_down (and NOT wan_down/eva_unreachable)
    fakeNow += 20000;
    overview = await monitor.runProbe();
    assert.strictEqual(overview.overallStatus, "critical");
    assert.strictEqual(overview.activeIncidentsCount, 1);
    assert.strictEqual(overview.activeIncidents[0].code, "lan_down");
    assert.strictEqual(overview.pendingSyncCount, 1);
    assert.ok(transitionCalls >= 1);

    // 4. Recovery after 120s resolves lan_down with exact durationSeconds = 120
    fakeNow += 120000;
    probeState.lan = { ok: true, latencyMs: 1, error: null };
    probeState.wan = { ok: true, latencyMs: 30, error: null };
    overview = await monitor.runProbe();
    assert.strictEqual(overview.overallStatus, "healthy");
    assert.strictEqual(overview.activeIncidentsCount, 0);
    assert.strictEqual(overview.recentIncidents[0].code, "lan_down");
    assert.strictEqual(overview.recentIncidents[0].status, "resolved");
    assert.strictEqual(overview.recentIncidents[0].durationSeconds, 120);
    // Same UID updated in place in pendingSync so EVA gets full resolved incident
    assert.strictEqual(overview.pendingSyncCount, 1);
    assert.strictEqual(monitor.getPendingIncidentsForSync()[0].status, "resolved");

    // 5. Hospital ISP cut: LAN OK, WAN down -> opens wan_down with lan_ok=true, wan_ok=false
    probeState.wan = { ok: false, latencyMs: null, error: "TCP timeout" };
    fakeNow += 20000;
    await monitor.runProbe();
    fakeNow += 20000;
    overview = await monitor.runProbe();
    assert.strictEqual(overview.activeIncidentsCount, 1);
    assert.strictEqual(overview.activeIncidents[0].code, "wan_down");
    assert.strictEqual(overview.activeIncidents[0].lanOk, true);
    assert.strictEqual(overview.activeIncidents[0].wanOk, false);

    // Recover WAN
    fakeNow += 60000;
    probeState.wan = { ok: true, latencyMs: 25, error: null };
    overview = await monitor.runProbe();
    assert.strictEqual(overview.activeIncidentsCount, 0);

    // 6. EVA Cloud down while LAN & WAN are OK -> opens eva_unreachable
    probeState.eva = { ok: false, latencyMs: null, error: "ECONNREFUSED" };
    fakeNow += 20000;
    await monitor.runProbe();
    fakeNow += 20000;
    overview = await monitor.runProbe();
    assert.strictEqual(overview.activeIncidentsCount, 1);
    assert.strictEqual(overview.activeIncidents[0].code, "eva_unreachable");
    fakeNow += 40000;
    probeState.eva = { ok: true, latencyMs: 70, error: null };
    await monitor.runProbe();

    // 7. Low bandwidth requires 2 consecutive readings (severity warning -> degraded, never false Corte Activo)
    probeState.mbps = { ok: true, mbps: 1.4, bytes: 1048576, durationMs: 5990, error: null };
    fakeNow += 10000;
    await monitor.runBandwidthCheck();
    assert.strictEqual(monitor.getOverview().activeIncidentsCount, 0, "Single low Mbps reading should not alert");

    fakeNow += 10000;
    await monitor.runBandwidthCheck();
    assert.strictEqual(monitor.getOverview().overallStatus, "degraded");
    assert.strictEqual(monitor.getOverview().activeIncidentsCount, 1);
    assert.strictEqual(monitor.getOverview().activeIncidents[0].code, "low_bandwidth");
    assert.strictEqual(monitor.getOverview().activeIncidents[0].severity, "warning");

    probeState.mbps = { ok: true, mbps: 42.5, bytes: 1048576, durationMs: 197, error: null };
    fakeNow += 30000;
    await monitor.runBandwidthCheck();
    assert.strictEqual(monitor.getOverview().activeIncidentsCount, 0);
    assert.strictEqual(monitor.getOverview().overallStatus, "healthy");

    // 8. ACK from EVA removes synced incidents from pendingSync
    const pendingBeforeAck = monitor.getPendingIncidentsForSync();
    assert.strictEqual(pendingBeforeAck.length, 4);
    const removed = monitor.ackSyncedIncidents(pendingBeforeAck.map((i) => i.incident_uid));
    assert.strictEqual(removed, 4);
    assert.strictEqual(monitor.getPendingIncidentsForSync().length, 0);
    await monitor.flush();

    // Verify forensic JSONL file exists on disk
    const forensicPath = path.join(tempDir, "audit", "network-2026-12-03.jsonl");
    const forensicLines = (await fs.readFile(forensicPath, "utf8")).trim().split(/\r?\n/);
    assert.ok(forensicLines.length >= 8, `Expected >= 8 forensic JSONL lines, got ${forensicLines.length}`);

    // 9. Restart / power-cut gap detection (simulate 5 minutes offline before new boot)
    const rebootNow = fakeNow + 300000;
    const monitorAfterReboot = new NetworkMonitorService();
    await monitorAfterReboot.init({
        dataDir: tempDir,
        retentionDays: 7,
        auditLogger: audit,
        nowFn: () => rebootNow,
        getConfig: () => ({ enabled: true, rebootGapThresholdMs: 90000 }),
    });
    const rebootOverview = monitorAfterReboot.getOverview();
    assert.strictEqual(rebootOverview.recentIncidents[0].code, "gateway_restarted");
    assert.strictEqual(rebootOverview.recentIncidents[0].status, "resolved");
    assert.strictEqual(rebootOverview.recentIncidents[0].durationSeconds, 300);
    assert.strictEqual(monitorAfterReboot.getPendingIncidentsForSync().length, 1);

    await audit.flush();
    await monitorAfterReboot.flush();
    audit.stop();
    await fs.rm(tempDir, { recursive: true, force: true });

    console.log("PASS test-v2-network-monitor");
}

run().catch((err) => {
    console.error("FAIL test-v2-network-monitor:", err);
    process.exit(1);
});

