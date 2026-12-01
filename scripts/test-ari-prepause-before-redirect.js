const assert = require("assert");

const env = require("../src/config/env");
const ariService = require("../src/modules/ari/ari.service");
const ariMediaService = require("../src/modules/ari/ari-media.service");
const pbxService = require("../src/modules/pbx/pbx.service");
const pbxController = require("../src/modules/pbx/pbx.controller");

async function run() {
    const origPause = pbxService.pauseQueueMember;
    const origRedirect = pbxService.redirectCallToStasis;
    const origGetCall = pbxService.getCallByLinkedId;
    const origGetSession = ariService.getSessionByLinkedId;
    const origRegisterAlias = ariService.registerLinkedIdAlias;
    const origStasisRedirectEnabled = env.ariStasisRedirectEnabled;
    const origStasisWaitMs = env.ariStasisWaitMs;

    try {
        env.ariStasisRedirectEnabled = true;
        env.ariStasisWaitMs = 50;

        // 1. Verify pauseQueueMember(paused: true) finishes BEFORE redirectCallToStasis starts,
        //    and rolls back cleanly to paused: false when Stasis session is 404.
        const order = [];
        let busyDuringRedirect = false;

        pbxService.getCallByLinkedId = (linkedid) => ({
            linkedid,
            queue: "650",
            agentExtension: "150",
            channels: ["Local/024@simulador-cola-0001;2"],
            events: [],
        });
        pbxService.pauseQueueMember = async (opts) => {
            order.push(`pause:${opts.extension}:${opts.paused}:${opts.reason}`);
            await new Promise((r) => setTimeout(r, 15));
            order.push(`pause_done:${opts.extension}:${opts.paused}`);
            return {
                extension: opts.extension,
                paused: Boolean(opts.paused),
                skipped: false,
                results: [{ ok: true, skipped: false }],
            };
        };
        pbxService.redirectCallToStasis = async (linkedid) => {
            order.push(`redirect:${linkedid}`);
            busyDuringRedirect = pbxService.isExtensionBusyLocally("150");
            return { ok: true, channel: "Local/024@simulador-cola-0001;2" };
        };
        ariService.getSessionByLinkedId = () => null;
        ariService.registerLinkedIdAlias = () => {};

        let caught404 = null;
        try {
            await ariMediaService.startMediaSessionByLinkedId("1796146383.1890", {
                agent_extension: "150",
                agentId: "97",
                queue: "650",
            });
        } catch (err) {
            caught404 = err;
        }

        assert(caught404 && caught404.status === 404, "Expected 404 when Stasis session does not arrive");
        assert.strictEqual(busyDuringRedirect, true, "Extension 150 must report busy locally during Stasis redirect");
        assert.strictEqual(pbxService.isExtensionBusyLocally("150"), false, "Busy flag must clear after 404 rollback");
        assert.deepStrictEqual(order, [
            "pause:150:true:in_call",
            "pause_done:150:true",
            "redirect:1796146383.1890",
            "pause:150:false:media_start_failed",
            "pause_done:150:false",
        ]);

        // 2. Verify rollback does NOT unpause an agent who was ALREADY paused (skipped: true) before answering.
        const orderSkipped = [];
        pbxService.pauseQueueMember = async (opts) => {
            orderSkipped.push(`pause:${opts.extension}:${opts.paused}:${opts.reason}`);
            return {
                extension: opts.extension,
                paused: Boolean(opts.paused),
                skipped: true,
                results: [{ ok: true, skipped: true }],
            };
        };
        pbxService.redirectCallToStasis = async (linkedid) => {
            orderSkipped.push(`redirect:${linkedid}`);
            return { ok: true, channel: "Local/025@simulador-cola-0001;2" };
        };

        let caughtSkipped = null;
        try {
            await ariMediaService.startMediaSessionByLinkedId("1796146383.1999", {
                agent_extension: "101",
                agentId: "2",
                queue: "650",
            });
        } catch (err) {
            caughtSkipped = err;
        }

        assert(caughtSkipped && caughtSkipped.status === 404, "Expected 404 in skipped-pause test");
        assert.deepStrictEqual(orderSkipped, [
            "pause:101:true:in_call",
            "redirect:1796146383.1999",
        ]);

        // 3. Verify pbx.controller ignores sync-presence and queuePause from a foreign tenant
        const origTenant = env.laravelTenantDatabase;
        const origSyncPresence = pbxService.syncQueuePresence;
        let syncCalls = 0;
        let pauseCalls = 0;
        try {
            env.laravelTenantDatabase = "sigcrm_intelho";
            pbxService.syncQueuePresence = async () => {
                syncCalls += 1;
                return { queue: "650", online: ["101", "150"], all: ["101", "150"] };
            };
            pbxService.pauseQueueMember = async () => {
                pauseCalls += 1;
                return { ok: true };
            };

            const mockRes = () => {
                const out = { statusCode: 200, body: null };
                return {
                    out,
                    status(code) { out.statusCode = code; return this; },
                    json(payload) { out.body = payload; return this; },
                };
            };

            const foreignSync = mockRes();
            await pbxController.syncQueuePresence(
                { body: { tenant: "sigcrm_clinmeydsa", queue: "650", online_extensions: [], all_extensions: ["150"] }, headers: {} },
                foreignSync,
                (e) => { throw e; }
            );
            assert.strictEqual(syncCalls, 0, "Foreign tenant must NOT invoke syncQueuePresence");
            assert.strictEqual(foreignSync.out.body.skipped, true);
            assert.strictEqual(foreignSync.out.body.reason, "tenant_mismatch");

            const foreignPause = mockRes();
            await pbxController.queuePause(
                { body: { tenant: "sigcrm_clinmeydsa", extension: "150", paused: true }, headers: {} },
                foreignPause,
                (e) => { throw e; }
            );
            assert.strictEqual(pauseCalls, 0, "Foreign tenant must NOT invoke pauseQueueMember");
            assert.strictEqual(foreignPause.out.body.reason, "tenant_mismatch");

            const ownSync = mockRes();
            await pbxController.syncQueuePresence(
                { body: { tenant: "sigcrm_intelho", queue: "650", online_extensions: ["101", "150"], all_extensions: ["101", "150"] }, headers: {} },
                ownSync,
                (e) => { throw e; }
            );
            assert.strictEqual(syncCalls, 1, "Matching tenant must invoke syncQueuePresence");
            assert.strictEqual(ownSync.out.body.ok, true);
        } finally {
            env.laravelTenantDatabase = origTenant;
            pbxService.syncQueuePresence = origSyncPresence;
        }

        console.log("PASS test-ari-prepause-before-redirect");
    } finally {
        pbxService.pauseQueueMember = origPause;
        pbxService.redirectCallToStasis = origRedirect;
        pbxService.getCallByLinkedId = origGetCall;
        ariService.getSessionByLinkedId = origGetSession;
        ariService.registerLinkedIdAlias = origRegisterAlias;
        env.ariStasisRedirectEnabled = origStasisRedirectEnabled;
        env.ariStasisWaitMs = origStasisWaitMs;
    }
}

run().catch((err) => {
    console.error("FAIL test-ari-prepause-before-redirect:", err);
    process.exit(1);
});
