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

        // 4. Verify transfer handoff + prepareAgentTransfer + disconnect watchdog (no zombie 2h lock)
        const origDisconnectTimeout = env.ariMediaDisconnectTimeoutMs;
        const origAutoUnpauseDelay = env.ariMediaAutoUnpauseDelayMs;
        try {
            env.ariMediaDisconnectTimeoutMs = 60;
            env.ariMediaAutoUnpauseDelayMs = 0;

            const transferEvents = [];
            pbxService.pauseQueueMember = async (opts) => {
                transferEvents.push(`${opts.extension}:${opts.paused}:${opts.reason}`);
                return { extension: opts.extension, paused: Boolean(opts.paused), skipped: false, results: [{ ok: true }] };
            };

            const closedSockets = [];
            const fakeSession = {
                id: "ms-transfer-1",
                linkedid: "1796149186.4119",
                owner: "agent",
                status: "agent_connected",
                activeAgentId: "97",
                pausedAgentExtension: "150",
                pausedQueue: "650",
                wsKey: "key-orig",
                agentWs: {
                    readyState: 1,
                    close(code, reason) {
                        closedSockets.push({ code, reason });
                        this.readyState = 3;
                    },
                },
                ariClient: { ariRequest: async () => ({}) },
            };
            ariMediaService.__test.registerMediaSession(fakeSession);
            assert.strictEqual(pbxService.isExtensionBusyLocally("150"), true, "150 must be busy before transfer");

            // 4a. Source agent transfers -> immediately unpauses 150 and marks 150 NOT busy locally
            const prep = await ariMediaService.prepareAgentTransfer("1796149186.4119", {
                fromAgentId: "97",
                fromExtension: "150",
                toAgentId: "2",
                toExtension: "101",
                queue: "650",
            });
            assert.strictEqual(prep.sourceExtensionReleased, "150");
            assert.strictEqual(prep.sourceUnpaused, true);
            assert.strictEqual(fakeSession.activeAgentId, "2", "prepareAgentTransfer hands activeAgentId to target");
            assert.strictEqual(fakeSession.transferPending, true, "prepareAgentTransfer marks transferPending");
            assert.strictEqual(pbxService.isExtensionBusyLocally("150"), false, "150 must NOT be busy after transfer prepare");
            assert.strictEqual(closedSockets.length, 1);
            assert.strictEqual(closedSockets[0].reason, "agent_transferred");

            // 4a-bis. Neither source agent (97) nor target agent (2) picking up another queue call WS
            // may kill the transferred call waiting for pickup (transferPending: true).
            const nextCallSession = {
                id: "ms-next-call-target",
                linkedid: "1796149186.4199",
                owner: "agent",
                status: "ready",
                activeAgentId: null,
                pausedAgentExtension: "101",
                pausedQueue: "650",
                wsKey: "key-next-2",
                agentWs: null,
                ariClient: { ariRequest: async () => ({}) },
            };
            ariMediaService.__test.registerMediaSession(nextCallSession);
            const dummyWs = {
                readyState: 1,
                send() {},
                on() {},
                close() { this.readyState = 3; },
            };
            const attached = ariMediaService.attachAgentWebSocket("1796149186.4199", dummyWs, {
                key: "key-next-2",
                agentId: "2",
                codec: "ulaw",
            });
            assert.strictEqual(attached, true);
            await new Promise((r) => setTimeout(r, 15));
            assert.strictEqual(fakeSession.status, "agent_waiting", "Transferred call must stay alive when target agent answers another queue call first");
            await ariMediaService.closeMediaSession("ms-next-call-target", "test_cleanup", { skipUnpause: true });

            // 4b. Target agent (101) takes over existing session -> pauses 101 and updates pausedAgentExtension
            const tookOver = await ariMediaService.startMediaSessionByLinkedId("1796149186.4119", {
                owner: "agent",
                agentId: "2",
                agentExtension: "101",
                queue: "650",
            });
            assert.strictEqual(tookOver.pausedAgentExtension, "101");
            assert.strictEqual(tookOver.agentPaused, true, "Transfer pickup must report agentPaused: true");
            assert.strictEqual(pbxService.isExtensionBusyLocally("101"), true, "101 must be busy after taking over transfer");
            assert.strictEqual(pbxService.isExtensionBusyLocally("150"), false, "150 must remain free");

            // 4c. Wait for disconnect watchdog (since target WS never connected) -> auto closes zombie & unpauses 101
            await new Promise((r) => setTimeout(r, 120));
            assert.strictEqual(fakeSession.status, "closed", "Abandoned session must auto-close via disconnect watchdog");
            assert.strictEqual(fakeSession.closeReason, "agent_ws_disconnect_timeout");
            assert.strictEqual(pbxService.isExtensionBusyLocally("101"), false, "101 must be free after watchdog close");
            assert.deepStrictEqual(transferEvents, [
                "150:false:agent_transferred",
                "101:true:in_call",
                "101:false:agent_ws_disconnect_timeout",
            ]);

            // 4d. Direct handoff without prepareAgentTransfer also swaps 150 -> 101 cleanly
            const directEvents = [];
            pbxService.pauseQueueMember = async (opts) => {
                directEvents.push(`${opts.extension}:${opts.paused}:${opts.reason}`);
                return { extension: opts.extension, paused: Boolean(opts.paused), skipped: false, results: [{ ok: true }] };
            };
            const fakeSession2 = {
                id: "ms-transfer-2",
                linkedid: "1796149186.4120",
                owner: "agent",
                status: "agent_connected",
                activeAgentId: "97",
                pausedAgentExtension: "150",
                pausedQueue: "650",
                wsKey: "key-orig-2",
                agentWs: null,
                ariClient: { ariRequest: async () => ({}) },
            };
            ariMediaService.__test.registerMediaSession(fakeSession2);
            const swapped = await ariMediaService.startMediaSessionByLinkedId("1796149186.4120", {
                owner: "agent",
                agentId: "2",
                agentExtension: "101",
                queue: "650",
            });
            assert.strictEqual(swapped.pausedAgentExtension, "101");
            assert.strictEqual(swapped.agentPaused, true, "Direct transfer handoff must report agentPaused: true");
            assert.deepStrictEqual(directEvents, [
                "101:true:in_call",
                "150:false:agent_transferred",
            ]);
            await ariMediaService.closeMediaSession("ms-transfer-2", "test_cleanup", { unpauseImmediate: true });
            ariMediaService.__test.resetMediaSessions();

            // 5. Verify max call duration hard ceiling closes active connected session & unpauses agent
            const origMaxDuration = env.ariMediaMaxCallDurationMs;
            const maxDurEvents = [];
            try {
                env.ariMediaMaxCallDurationMs = 50;
                pbxService.pauseQueueMember = async (opts) => {
                    maxDurEvents.push(`${opts.extension}:${opts.paused}:${opts.reason}`);
                    return { extension: opts.extension, paused: Boolean(opts.paused), skipped: false, results: [{ ok: true }] };
                };
                const longSession = {
                    id: "ms-max-dur-1",
                    linkedid: "1796149186.9999",
                    owner: "agent",
                    status: "ready",
                    activeAgentId: "97",
                    pausedAgentExtension: "150",
                    pausedQueue: "650",
                    wsKey: "key-max-dur",
                    agentWs: null,
                    ariClient: { ariRequest: async () => ({}) },
                };
                ariMediaService.__test.registerMediaSession(longSession);
                ariMediaService.__test.scheduleMaxCallDurationWatchdog(longSession);

                // Attaching active WS must NOT disarm the hard max-duration watchdog
                const activeWs = {
                    readyState: 1,
                    send() {},
                    on() {},
                    close() { this.readyState = 3; },
                };
                assert.strictEqual(
                    ariMediaService.attachAgentWebSocket("1796149186.9999", activeWs, {
                        key: "key-max-dur",
                        agentId: "97",
                        codec: "ulaw",
                    }),
                    true
                );

                await new Promise((r) => setTimeout(r, 110));
                assert.strictEqual(longSession.status, "closed", "Max duration watchdog must close session even with active WS");
                assert.strictEqual(longSession.closeReason, "max_call_duration_exceeded");
                assert.deepStrictEqual(maxDurEvents, ["150:false:max_call_duration_exceeded"]);
                ariMediaService.__test.resetMediaSessions();
            } finally {
                env.ariMediaMaxCallDurationMs = origMaxDuration;
            }
        } finally {
            env.ariMediaDisconnectTimeoutMs = origDisconnectTimeout;
            env.ariMediaAutoUnpauseDelayMs = origAutoUnpauseDelay;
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
