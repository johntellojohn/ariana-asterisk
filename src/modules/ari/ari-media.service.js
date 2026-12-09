const crypto = require("crypto");
const dgram = require("dgram");
const dns = require("dns").promises;
const net = require("net");

const env = require("../../config/env");
const ariService = require("./ari.service");
const ariBridgeService = require("./ari-bridge.service");
const disconnectToneDetector = require("./disconnect-tone-detector");
const pbxService = require("../pbx/pbx.service");
const callState = require("../pbx/call-state.service");
const { isTerminalStatus, isBridgeLegChannel } = require("../pbx/call-state.service");
const { resolveGatewayCapabilities } = require("../pbx/asterisk-capabilities");
const outboundCallService = require("../outbound/outbound-call.service");
const laravelService = require("../laravel/laravel.service");
const { CallRecording } = require("../calls/call-recording");
const {
    parseRtpPacket,
    buildRtpPacket,
    decodeUlawPayloadToPcm48,
    pcm48BufferToUlawPayloads,
    ulawBufferToPayloads,
} = require("./rtp-media");

const mediaSessionsById = new Map();
const mediaSessionsByLinkedId = new Map();
const startingPausedExtCounts = new Map();

function hasActiveMediaSessionForExtension(ext, excludeSession = null) {
    const clean = String(ext || "").trim();
    if (!clean) return false;
    for (const session of mediaSessionsById.values()) {
        if (session !== excludeSession && session.status !== "closed") {
            const pausedExt = String(session.pausedAgentExtension || "").trim();
            if (pausedExt && pausedExt === clean) {
                return true;
            }
        }
    }
    return false;
}

function resolveAgentExtensionForSession(call, options = {}) {
    let agentExt =
        options.agent_extension ||
        options.agentExtension ||
        options.extension ||
        call?.answeredExtension ||
        call?.agentExtension ||
        null;
    if (agentExt && String(agentExt).trim() === String(call?.queue || "").trim()) {
        agentExt = null;
    }
    if (!agentExt && options.agentId && String(options.agentId).length >= 3) {
        agentExt = String(options.agentId);
    }
    return agentExt ? String(agentExt).trim() : null;
}

if (typeof pbxService.registerActiveExtensionChecker === "function") {
    pbxService.registerActiveExtensionChecker((ext) => {
        const clean = String(ext || "").trim();
        if (!clean) return false;
        if ((startingPausedExtCounts.get(clean) || 0) > 0) {
            return true;
        }
        return hasActiveMediaSessionForExtension(clean);
    });
}

function handleAriClientSessionEvent(expectedTransport) {
    return (session, event) => {
        if (!["StasisEnd", "ChannelDestroyed"].includes(event.type)) {
            return;
        }

        const mediaSession = (session.linkedid && mediaSessionsByLinkedId.get(session.linkedid)) ||
            (session.channelId && mediaSessionsById.get(session.channelId));

        if (!mediaSession || mediaSession.status === "closed") {
            return;
        }

        if (expectedTransport && (mediaSession.transport || "ari_media") !== expectedTransport) {
            return;
        }

        const eventChannelId = String(event.channel?.id || session.channelId || "");
        if (eventChannelId && mediaSession.externalChannelId && eventChannelId === String(mediaSession.externalChannelId)) {
            return;
        }
        if (eventChannelId && mediaSession.channelId && eventChannelId !== String(mediaSession.channelId)) {
            return;
        }

        const closeReason = expectedTransport === "sip_bridge" ? "bridge_channel_ended" : "ari_channel_ended";

        setImmediate(() => {
            closeMediaSession(mediaSession.id, closeReason).catch((error) => {
                console.warn("[ari:media] auto close failed", {
                    linkedid: mediaSession.linkedid,
                    transport: mediaSession.transport || "ari_media",
                    message: error.message,
                });
            });
        });
    };
}

ariService.onSessionEvent(handleAriClientSessionEvent("ari_media"));
ariBridgeService.onSessionEvent(handleAriClientSessionEvent("sip_bridge"));

if (typeof pbxService.onRedirectStasisEarlyEnd === "function") {
    pbxService.onRedirectStasisEarlyEnd((event) => {
        if (!event || !event.linkedid) {
            return;
        }

        const mediaSession = mediaSessionsByLinkedId.get(event.linkedid);
        if (mediaSession && mediaSession.status !== "closed") {
            setImmediate(() => {
                closeMediaSession(mediaSession.id, "redirect_stasis_early_end").catch((error) => {
                    console.warn("[ari:media] early end auto close failed", {
                        linkedid: mediaSession.linkedid,
                        message: error.message,
                    });
                });
            });
        }
    });
}

if (typeof pbxService.onManagerEvent === "function") {
    pbxService.onManagerEvent((event) => {
        if (!event || !event.linkedid) {
            return;
        }

        const eventName = String(event.event || "").toLowerCase();

        if (["hangup", "bridgeleave"].includes(eventName)) {
            const mediaSession = mediaSessionsByLinkedId.get(event.linkedid);

            if (mediaSession && mediaSession.status !== "closed") {
                const channel = String(event.channel || "");
                if (
                    channel.startsWith("UnicastRTP/") ||
                    isBridgeLegChannel(channel) ||
                    channel.toLowerCase().includes("@ariana-web-agent") ||
                    (mediaSession.externalChannelId && channel === String(mediaSession.externalChannelId))
                ) {
                    return;
                }

                if ((mediaSession.transport || "ari_media") === "sip_bridge") {
                    if (eventName !== "hangup") {
                        return;
                    }
                    if (mediaSession.pbxChannel && channel && channel !== String(mediaSession.pbxChannel)) {
                        return;
                    }
                } else {
                    if (mediaSession.channelId && channel && channel !== String(mediaSession.channelId)) {
                        return;
                    }
                    if (eventName === "bridgeleave" && mediaSession.status === "agent_waiting") {
                        return;
                    }
                }

                setImmediate(() => {
                    closeMediaSession(mediaSession.id, `pbx_${eventName}`).catch((error) => {
                        console.warn("[ari:media] pbx event auto close failed", {
                            linkedid: mediaSession.linkedid,
                            message: error.message,
                        });
                    });
                });
            }
        }
    });
}

function resolveMediaTransport(options = {}) {
    const requested = String(options.transport || "").trim().toLowerCase();
    if (requested === "sip_bridge" || requested === "ari_media") {
        return requested;
    }

    const ariStatus = typeof ariService.getStatus === "function" ? ariService.getStatus() : {};
    const pbxStatus = typeof pbxService.getStatus === "function" ? pbxService.getStatus() : {};
    const sipBridgeStatus = typeof ariBridgeService.getStatus === "function" ? ariBridgeService.getStatus() : {};

    const capabilities = resolveGatewayCapabilities({
        ariStatus,
        pbxStatus,
        configuredAnswerMode: env.pbxAnswerMode,
        sipBridgeStatus,
    });

    if (capabilities.effectiveAnswerMode === "sip_bridge") {
        return "sip_bridge";
    }

    if (capabilities.supportsExternalMedia === false && capabilities.sipBridgeAvailable) {
        return "sip_bridge";
    }

    if (capabilities.supportsExternalMedia === false && env.sipBridgeEnabled) {
        return "sip_bridge";
    }

    return "ari_media";
}

async function resolveRtpTargetHost(rawHost) {
    const host = String(rawHost || "").trim();
    if (!host) {
        return "127.0.0.1";
    }
    if (net.isIPv4(host)) {
        return host;
    }
    try {
        const result = await dns.lookup(host, { family: 4 });
        if (result?.address && net.isIPv4(result.address)) {
            return result.address;
        }
    } catch (error) {
        console.warn("[ari:media] DNS IPv4 lookup failed for RTP host; using raw value", {
            host,
            message: error.message,
        });
    }
    return host;
}

async function startMediaSessionByLinkedId(linkedid, options = {}) {
    ensureMediaFormatSupported();

    const targetLinkedid = String(linkedid || "").trim();

    if (!targetLinkedid) {
        const error = new Error("linkedid is required");
        error.status = 422;
        throw error;
    }

    const existing = mediaSessionsByLinkedId.get(targetLinkedid) ||
        mediaSessionsById.get(targetLinkedid);

    if (existing && existing.status !== "closed") {
        clearDisconnectWsWatchdog(existing);
        existing.tenant = options.tenant || existing.tenant || null;
        existing.callbackUrl = options.callbackUrl || options.callback_url || existing.callbackUrl || null;

        if (existing.recording && typeof options.transcribeRecording === "boolean") {
            existing.recording.transcriptionEnabled = options.transcribeRecording;
        }

        if (
            options.owner &&
            existing.owner &&
            existing.owner !== options.owner
        ) {
            const error = new Error(`ARI media session already owned by ${existing.owner}`);
            error.status = 409;
            throw error;
        }

        if (options.owner === "agent") {
            const incomingExt = resolveAgentExtensionForSession(null, options);
            const targetQueue = String(options.queue || existing.pausedQueue || "650").trim() || "650";
            const prevExt = String(existing.pausedAgentExtension || "").trim() || null;

            if (incomingExt && incomingExt !== prevExt) {
                existing.pausedAgentExtension = incomingExt;
                existing.pausedQueue = targetQueue;
                if (typeof pbxService.setCallAnsweredExtension === "function") {
                    pbxService.setCallAnsweredExtension(existing.linkedid, incomingExt);
                }

                if (typeof pbxService.pauseQueueMember === "function") {
                    const targetPauseResult = await pbxService.pauseQueueMember({
                        extension: incomingExt,
                        paused: true,
                        reason: "in_call",
                        queue: targetQueue,
                    }).catch((err) => {
                        console.warn("[ari:media] failed to pause target agent during transfer handoff", {
                            linkedid: existing.linkedid,
                            incomingExt,
                            error: err.message,
                        });
                        return null;
                    });

                    existing.agentPaused = Boolean(
                        targetPauseResult &&
                        (
                            targetPauseResult.ok ||
                            targetPauseResult.skipped ||
                            targetPauseResult.results?.some((r) => r.ok)
                        )
                    );

                    if (prevExt && !isExtensionInOtherOpenMediaSession(prevExt, existing)) {
                        await pbxService.pauseQueueMember({
                            extension: prevExt,
                            paused: false,
                            reason: "agent_transferred",
                            queue: targetQueue,
                        }).catch((err) => {
                            console.warn("[ari:media] failed to unpause source agent during transfer handoff", {
                                linkedid: existing.linkedid,
                                prevExt,
                                error: err.message,
                            });
                        });
                    }
                }

                console.log("[ari:media] transferred paused queue member", {
                    linkedid: existing.linkedid,
                    fromExt: prevExt,
                    toExt: incomingExt,
                    queue: targetQueue,
                });
            }

            if (
                options.agentId &&
                String(existing.activeAgentId || "") !== String(options.agentId)
            ) {
                if (existing.agentWs && existing.agentWs.readyState === 1) {
                    existing.agentWs.close(1000, "agent_transferred");
                    existing.agentWs = null;
                }
                existing.transferPending = false;
                refreshAgentWebSocketAccess(existing, options.agentId);
            }

            if (!(existing.agentWs && existing.agentWs.readyState === 1)) {
                scheduleDisconnectWsWatchdog(existing);
            }
        }

        return snapshotMediaSession(existing);
    }

    const outboundKey = options.outboundCallId || options.outbound_call_id || null;
    const isOutbound =
        String(options.direction || "").toUpperCase() === "OUTBOUND" ||
        Boolean(outboundKey) ||
        (typeof outboundCallService?.isOutboundLinkedId === "function" && outboundCallService.isOutboundLinkedId(targetLinkedid));

    const transport = isOutbound ? "ari_media" : resolveMediaTransport(options);
    const useSipBridge = transport === "sip_bridge";
    const targetAriClient = useSipBridge ? ariBridgeService : ariService;
    const targetAppName = useSipBridge ? (env.sipBridgeAriAppName || "ariana-bridge") : env.ariAppName;

    if (useSipBridge && typeof ariBridgeService.isAvailable === "function" && !ariBridgeService.isAvailable()) {
        const bridgeStatus = ariBridgeService.getStatus();
        const error = new Error(
            bridgeStatus.enabled
                ? `SIP Media Bridge ARI no esta conectado en ${bridgeStatus.baseUrl || env.sipBridgeAriBaseUrl} (${bridgeStatus.lastError || "esperando WebSocket"}).`
                : "Asterisk < 16.6 requiere SIP Media Bridge habilitado o atender por extension SIP (MicroSIP)."
        );
        error.status = bridgeStatus.enabled ? 503 : 422;
        throw error;
    }

    if (!isOutbound) {
        registerPbxAliasesForCall(targetLinkedid, null, targetAriClient);
    }

    // Pausar al asesor en la cola PBX ANTES de redirigir la llamada fuera de Queue() hacia Stasis/Bridge.
    // Así se elimina la ventana de ~45ms donde Asterisk veía libre Local/{ext}@ariana-web-agent/n
    // y le enviaba otra llamada fantasma que ocupaba la extensión durante todo el timeout=20s.
    const prePbxCall = typeof pbxService.getCallByLinkedId === "function"
        ? pbxService.getCallByLinkedId(targetLinkedid)
        : null;
    const preAgentExt = resolveAgentExtensionForSession(prePbxCall, options);
    const preAgentQueue = String(prePbxCall?.queue || options.queue || "650").trim() || "650";
    let prePausedHere = false;
    let prePausedConfirmed = false;
    let prePausedTracked = false;

    if (preAgentExt && typeof pbxService.pauseQueueMember === "function") {
        startingPausedExtCounts.set(preAgentExt, (startingPausedExtCounts.get(preAgentExt) || 0) + 1);
        prePausedTracked = true;
        try {
            const pauseResult = await pbxService.pauseQueueMember({
                extension: preAgentExt,
                paused: true,
                reason: "in_call",
                queue: preAgentQueue,
            });
            prePausedHere = Boolean(
                !pauseResult?.skipped &&
                (pauseResult?.ok || pauseResult?.results?.some((r) => r.ok && !r.skipped))
            );
            prePausedConfirmed = Boolean(
                pauseResult &&
                (
                    pauseResult.ok ||
                    pauseResult.skipped ||
                    pauseResult.results?.some((r) => r.ok)
                )
            );
            console.log("[ari:media] agent paused in queue before Stasis redirect", {
                agentExt: preAgentExt,
                queue: preAgentQueue,
                linkedid: targetLinkedid,
                skipped: Boolean(pauseResult?.skipped),
            });
        } catch (err) {
            console.warn("[ari:media] failed to pre-pause agent in queue", {
                agentExt: preAgentExt,
                error: err.message,
            });
        }
    }

    const releaseStartingExtCount = () => {
        if (!prePausedTracked || !preAgentExt) return;
        prePausedTracked = false;
        const remaining = (startingPausedExtCounts.get(preAgentExt) || 1) - 1;
        if (remaining > 0) {
            startingPausedExtCounts.set(preAgentExt, remaining);
        } else {
            startingPausedExtCounts.delete(preAgentExt);
        }
    };

    const rollbackPrePausedAgent = async (rollbackReason = "media_start_failed") => {
        releaseStartingExtCount();
        if (!prePausedHere || !preAgentExt || typeof pbxService.pauseQueueMember !== "function") {
            return;
        }
        prePausedHere = false;
        if (hasActiveMediaSessionForExtension(preAgentExt) || (startingPausedExtCounts.get(preAgentExt) || 0) > 0) {
            return;
        }
        await pbxService.pauseQueueMember({
            extension: preAgentExt,
            paused: false,
            reason: rollbackReason,
            queue: preAgentQueue,
        }).catch((err) => {
            console.warn("[ari:media] failed to rollback pre-paused agent", {
                agentExt: preAgentExt,
                error: err.message,
            });
        });
    };

    let bridgeToken = null;
    let redirectedPbxChannel = null;
    let baseSession = null;
    let bridgedSession = null;
    let resolvedRtpHost = null;

    try {
        baseSession = targetAriClient.getSessionByLinkedId(targetLinkedid);
        if (!baseSession && outboundKey) {
            baseSession = targetAriClient.getSessionByLinkedId(outboundKey);
        }

        if (useSipBridge && (!baseSession || !baseSession.inStasis)) {
            const preferredAgentExt = String(
                options.agentExtension || options.agent_extension || options.extension || ""
            ).trim();
            bridgeToken = ariBridgeService.registerBridgeToken(targetLinkedid, {
                agentId: options.agentId || null,
            });
            console.log("[ari:media] redirecting call via SIP Media Bridge", {
                targetLinkedid,
                bridgeToken,
                dialContext: env.sipBridgeDialContext,
                agentExtension: preferredAgentExt || null,
            });
            const redirectOutcome = await redirectTrackedCallToSipBridge(targetLinkedid, bridgeToken, {
                agentExtension: preferredAgentExt || null,
            });
            redirectedPbxChannel = redirectOutcome.channel;
            baseSession = await waitForAriSession(
                targetLinkedid,
                redirectOutcome.failed ? 150 : (env.sipBridgeWaitMs || env.ariStasisWaitMs),
                [bridgeToken, outboundKey, redirectedPbxChannel],
                targetAriClient
            );
        } else if ((!baseSession || !baseSession.inStasis) && env.ariStasisRedirectEnabled && !isOutbound) {
            console.log("[ari:media] redirecting call to Stasis", {
                targetLinkedid,
                hasSession: Boolean(baseSession),
                inStasis: Boolean(baseSession?.inStasis),
            });
            const redirectOutcome = await redirectTrackedCallToStasis(targetLinkedid);
            redirectedPbxChannel = redirectOutcome.channel;
            baseSession = await waitForAriSession(
                targetLinkedid,
                redirectOutcome.failed ? 150 : env.ariStasisWaitMs,
                [outboundKey, redirectedPbxChannel],
                targetAriClient
            );
        } else if (isOutbound && (!baseSession || !baseSession.inStasis)) {
            console.log("[ari:media] waiting for outbound call to enter Stasis without redirect", {
                targetLinkedid,
                outboundKey,
                hasSession: Boolean(baseSession),
                inStasis: Boolean(baseSession?.inStasis),
            });
            baseSession = await waitForAriSession(targetLinkedid, env.ariStasisWaitMs, outboundKey, targetAriClient);
        }

        if (!baseSession) {
            if (bridgeToken) {
                ariBridgeService.releaseBridgeToken(bridgeToken);
            }
            const error = new Error("ARI session not found for linkedid: " + targetLinkedid);
            error.status = 404;
            throw error;
        }

        if (!baseSession.inStasis) {
            if (bridgeToken) {
                ariBridgeService.releaseBridgeToken(bridgeToken);
            }
            const error = new Error(
                useSipBridge
                    ? `El puente SIP no entro en Stasis(${targetAppName}) para ${targetLinkedid}. Verifica el trunk SIP [ariana-bridge-sip] y contexto [${env.sipBridgeDialContext}] en Issabel.`
                    : `El canal (${baseSession.channelId || targetLinkedid}) no ingresó a Stasis. Verifica que el contexto [${env.ariStasisContext}] esté configurado en extensions_custom.conf de Asterisk.`
            );
            error.status = 422;
            throw error;
        }

        if (!baseSession.answeredAt && !["answered", "bridged"].includes(baseSession.status)) {
            await targetAriClient.answerCallByLinkedId(targetLinkedid);
            if (typeof targetAriClient.stopMoh === "function") {
                await targetAriClient.stopMoh(targetLinkedid).catch(() => {});
            }
        }

        bridgedSession = await targetAriClient.ensureCallBridgeByLinkedId(targetLinkedid);
        resolvedRtpHost = useSipBridge
            ? await resolveRtpTargetHost(env.sipBridgeRtpHost || "api")
            : env.ariExternalMediaHost;
    } catch (preError) {
        await rollbackPrePausedAgent("media_start_failed");
        throw preError;
    }

    const mediaSession = createMediaSession(targetLinkedid, bridgedSession, {
        ...options,
        transport,
        ariClient: targetAriClient,
        ariAppName: targetAppName,
        bridgeToken,
        pbxChannel: redirectedPbxChannel,
        rtpHost: resolvedRtpHost,
    });
    if (preAgentExt) {
        mediaSession.pausedAgentExtension = preAgentExt;
        mediaSession.pausedQueue = preAgentQueue;
        mediaSession.agentPaused = prePausedConfirmed;
    }
    mediaSessionsById.set(mediaSession.id, mediaSession);
    releaseStartingExtCount();

    const aliases = new Set([targetLinkedid]);
    if (bridgedSession?.linkedid) aliases.add(String(bridgedSession.linkedid));
    if (bridgedSession?.channelId) aliases.add(String(bridgedSession.channelId));
    if (baseSession?.linkedid) aliases.add(String(baseSession.linkedid));
    if (baseSession?.channelId) aliases.add(String(baseSession.channelId));
    if (Array.isArray(baseSession?.stasisArgs)) {
        for (const arg of baseSession.stasisArgs) {
            if (arg && typeof arg === "string") aliases.add(arg);
        }
    }

    mediaSession.linkedidAliases = aliases;
    for (const alias of aliases) {
        mediaSessionsByLinkedId.set(alias, mediaSession);
    }

    try {
        await bindRtpSocket(mediaSession);
        await createExternalMediaChannel(mediaSession);
        mediaSession.status = "ready";
        mediaSession.updatedAt = new Date().toISOString();
        scheduleOrphanWsWatchdog(mediaSession);
        scheduleMaxCallDurationWatchdog(mediaSession);

        if (!mediaSession.pausedAgentExtension && typeof pbxService.pauseQueueMember === "function") {
            const call = typeof pbxService.getCallByLinkedId === "function" ? pbxService.getCallByLinkedId(targetLinkedid) : null;
            const agentExt = resolveAgentExtensionForSession(call, options);
            if (agentExt) {
                mediaSession.pausedAgentExtension = agentExt;
                mediaSession.pausedQueue = String(call?.queue || options.queue || "650").trim() || "650";
                pbxService.pauseQueueMember({
                    extension: mediaSession.pausedAgentExtension,
                    paused: true,
                    reason: "in_call",
                    queue: mediaSession.pausedQueue,
                })
                    .then(() => {
                        console.log("[ari:media] agent paused in queue during active call", {
                            agentExt: mediaSession.pausedAgentExtension,
                            queue: mediaSession.pausedQueue,
                            linkedid: targetLinkedid,
                        });
                    })
                    .catch((err) => {
                        console.warn("[ari:media] failed to pause agent in queue", {
                            agentExt: mediaSession.pausedAgentExtension,
                            error: err.message,
                        });
                    });
            }
        }

        return snapshotMediaSession(mediaSession);
    } catch (error) {
        console.error("[ari:media] start failed", {
            linkedid: targetLinkedid,
            message: error.message,
            status: error.response?.status,
            data: error.response?.data,
            url: error.config?.url,
            method: error.config?.method,
        });
        await closeMediaSession(mediaSession.id, "start_failed", {
            unpauseImmediate: prePausedHere,
            unpauseReason: "start_failed",
            skipUnpause: !prePausedHere && Boolean(preAgentExt),
        }).catch(() => {});
        throw error;
    }
}

function isLikelyCallerChannelName(channelName) {
    const text = String(channelName || "").trim();
    if (!text) {
        return false;
    }

    const lower = text.toLowerCase();
    if (lower.includes("@from-internal") || lower.includes("@simulador-agente") || lower.startsWith("unicastrtp/")) {
        return false;
    }

    if (isBridgeLegChannel(text) || lower.includes("@ariana-web-agent")) {
        return false;
    }

    if (lower.includes("@simulador-cola") || lower.includes("@from-pstn") || lower.includes("@from-trunk")) {
        return true;
    }

    // Ignore short extension legs like PJSIP/101-0001 or SIP/150-0002; allow trunks / non-extension channels
    return !/^(?:Local|SIP|PJSIP|IAX2)\/\d{2,5}[@\-]/i.test(text);
}

function registerPbxAliasesForCall(targetLinkedid, extraChannel = null, ariClient = ariService) {
    const targetClient = ariClient || ariService;
    if (typeof targetClient.registerLinkedIdAlias !== "function") {
        return [];
    }

    const keys = new Set();
    if (extraChannel) {
        keys.add(String(extraChannel).trim());
    }

    const pbxCall = typeof pbxService.getCallByLinkedId === "function"
        ? pbxService.getCallByLinkedId(targetLinkedid)
        : null;

    if (pbxCall) {
        for (const ch of pbxCall.channels || []) {
            if (isLikelyCallerChannelName(ch)) {
                keys.add(String(ch).trim());
            }
        }
        for (const ev of pbxCall.events || []) {
            const evChannel = String(ev?.channel || "").trim();
            if (!evChannel) {
                continue;
            }
            const isExplicitChannelMatch =
                ev.event === "queuecallerjoin" ||
                isLikelyCallerChannelName(evChannel) ||
                (extraChannel && evChannel === String(extraChannel).trim());
            if (isExplicitChannelMatch) {
                keys.add(evChannel);
                if (ev.uniqueid) {
                    keys.add(String(ev.uniqueid).trim());
                }
            }
        }
    }

    for (const key of keys) {
        if (key && key !== targetLinkedid) {
            targetClient.registerLinkedIdAlias(key, targetLinkedid);
        }
    }

    return Array.from(keys).filter(Boolean);
}

async function redirectTrackedCall(linkedid, { bridgeToken = null, agentExtension = null } = {}) {
    const useSipBridge = Boolean(bridgeToken);
    const targetAriClient = useSipBridge ? ariBridgeService : ariService;
    const waitBudget = Number((useSipBridge ? env.sipBridgeWaitMs : env.ariStasisWaitMs) || env.ariStasisWaitMs || 5000);

    registerPbxAliasesForCall(linkedid, null, targetAriClient);
    callState.markStasisRedirectPending(linkedid, Math.max(7000, waitBudget + 2500));

    try {
        const result = useSipBridge
            ? await pbxService.redirectCallToBridge(linkedid, bridgeToken, env.sipBridgeDialContext, {
                agentExtension: agentExtension || null,
            })
            : await pbxService.redirectCallToStasis(linkedid);
        const redirectedChannel = result?.channel ? String(result.channel).trim() : null;
        if (redirectedChannel) {
            registerPbxAliasesForCall(linkedid, redirectedChannel, targetAriClient);
        }
        return { channel: redirectedChannel, failed: false, errorMessage: null };
    } catch (error) {
        callState.clearStasisRedirectPending(linkedid);
        console.warn(`[ari:media] redirect to ${useSipBridge ? "SIP bridge" : "Stasis"} failed`, {
            linkedid,
            ...(bridgeToken ? { bridgeToken } : {}),
            message: error.message,
        });
        return { channel: null, failed: true, errorMessage: error.message };
    }
}

function redirectTrackedCallToStasis(linkedid) {
    return redirectTrackedCall(linkedid);
}

function redirectTrackedCallToSipBridge(linkedid, bridgeToken, options = {}) {
    return redirectTrackedCall(linkedid, {
        bridgeToken,
        agentExtension: options.agentExtension || null,
    });
}

async function waitForAriSession(linkedid, timeoutMs, fallbackKeys = null, ariClient = ariService) {
    const targetClient = ariClient || ariService;
    const startedAt = Date.now();
    const maxWait = Math.max(0, Number(timeoutMs || 0));
    const keys = [
        linkedid,
        ...(Array.isArray(fallbackKeys) ? fallbackKeys : [fallbackKeys]),
    ]
        .map((k) => String(k || "").trim())
        .filter(Boolean);

    const findMatchingSession = () => {
        for (const key of keys) {
            const candidate = targetClient.getSessionByLinkedId(key);
            if (candidate && candidate.inStasis) {
                return candidate;
            }
        }
        return null;
    };

    while (Date.now() - startedAt <= maxWait) {
        const session = findMatchingSession();
        if (session && session.inStasis) {
            if (typeof callState.markStasisActivated === "function") {
                callState.markStasisActivated(linkedid);
            }
            callState.clearStasisRedirectPending(linkedid);
            return session;
        }

        const trackedCall = callState.getCall(linkedid);
        if (trackedCall && isTerminalStatus(trackedCall.status)) {
            callState.clearStasisRedirectPending(linkedid);
            return null;
        }

        await delay(35);
    }

    callState.clearStasisRedirectPending(linkedid);
    return findMatchingSession();
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getMediaSession(idOrLinkedid) {
    const key = String(idOrLinkedid || "").trim();
    const session = mediaSessionsById.get(key) || mediaSessionsByLinkedId.get(key);

    return session ? snapshotMediaSession(session) : null;
}

function listMediaSessions() {
    return Array.from(mediaSessionsById.values()).map(snapshotMediaSession);
}

function clearOrphanWsWatchdog(session) {
    if (session && session.orphanWsTimer) {
        clearTimeout(session.orphanWsTimer);
        session.orphanWsTimer = null;
    }
}

function clearDisconnectWsWatchdog(session) {
    if (session && session.disconnectWsTimer) {
        clearTimeout(session.disconnectWsTimer);
        session.disconnectWsTimer = null;
    }
}

function clearMaxCallDurationWatchdog(session) {
    if (session && session.maxDurationTimer) {
        clearTimeout(session.maxDurationTimer);
        session.maxDurationTimer = null;
    }
}

function scheduleMaxCallDurationWatchdog(session) {
    clearMaxCallDurationWatchdog(session);

    const timeoutMs = Number(env.ariMediaMaxCallDurationMs || 0);
    if (!session || session.status === "closed" || timeoutMs <= 0) {
        return;
    }

    session.maxDurationTimer = setTimeout(() => {
        session.maxDurationTimer = null;

        if (session.status === "closed") {
            return;
        }

        console.warn("[ari:media] closing media session after max call duration exceeded", {
            linkedid: session.linkedid,
            sessionId: session.id,
            owner: session.owner,
            timeoutMs,
            pausedAgentExtension: session.pausedAgentExtension || null,
        });

        closeMediaSession(session.id, "max_call_duration_exceeded", {
            hangupChannel: true,
            unpauseImmediate: true,
            unpauseReason: "max_call_duration_exceeded",
        }).catch((error) => {
            console.warn("[ari:media] max duration media session close failed", {
                linkedid: session.linkedid,
                message: error.message,
            });
        });
    }, timeoutMs);

    if (typeof session.maxDurationTimer.unref === "function") {
        session.maxDurationTimer.unref();
    }
}

function isExtensionInOtherOpenMediaSession(extension, excludeSession = null) {
    const clean = String(extension || "").trim();
    if (!clean) return false;
    for (const other of mediaSessionsById.values()) {
        if (other !== excludeSession && other.status !== "closed" && String(other.pausedAgentExtension || "").trim() === clean) {
            return true;
        }
    }
    return false;
}

function scheduleDisconnectWsWatchdog(session) {
    clearDisconnectWsWatchdog(session);

    const timeoutMs = Number(env.ariMediaDisconnectTimeoutMs || 0);
    if (!session || session.owner !== "agent" || session.status === "closed" || timeoutMs <= 0) {
        return;
    }

    session.disconnectWsTimer = setTimeout(() => {
        session.disconnectWsTimer = null;

        if (session.status === "closed" || session.owner !== "agent") {
            return;
        }
        if (session.agentWs && session.agentWs.readyState === 1) {
            return;
        }

        console.warn("[ari:media] closing abandoned media session after agent websocket disconnect", {
            linkedid: session.linkedid,
            sessionId: session.id,
            rtpPort: session.rtpPort,
            timeoutMs,
            pausedAgentExtension: session.pausedAgentExtension || null,
            transferPending: Boolean(session.transferPending),
        });

        closeMediaSession(session.id, "agent_ws_disconnect_timeout", {
            hangupChannel: true,
            unpauseImmediate: true,
            unpauseReason: "agent_ws_disconnect_timeout",
        }).catch((error) => {
            console.warn("[ari:media] abandoned media session close failed", {
                linkedid: session.linkedid,
                message: error.message,
            });
        });
    }, timeoutMs);

    if (typeof session.disconnectWsTimer.unref === "function") {
        session.disconnectWsTimer.unref();
    }
}

async function prepareAgentTransfer(idOrLinkedid, options = {}) {
    const key = String(idOrLinkedid || "").trim();
    const session = mediaSessionsById.get(key) || mediaSessionsByLinkedId.get(key);

    if (!session || session.status === "closed") {
        return null;
    }

    if (session.owner !== "agent") {
        return {
            ...snapshotMediaSession(session),
            sourceExtensionReleased: null,
            sourceUnpaused: false,
        };
    }

    clearOrphanWsWatchdog(session);
    clearDisconnectWsWatchdog(session);

    if (session.agentWs && session.agentWs.readyState === 1) {
        session.agentWs.close(1000, "agent_transferred");
        session.agentWs = null;
    }

    const sourceExt = String(
        session.pausedAgentExtension ||
        options.fromExtension ||
        options.from_extension ||
        ""
    ).trim() || null;
    const queue = String(options.queue || session.pausedQueue || "650").trim() || "650";
    const toAgentId = options.toAgentId || options.to_agent_id || null;
    const toExt = String(options.toExtension || options.to_extension || "").trim() || null;

    session.pausedAgentExtension = null;
    session.activeAgentId = null;
    session.status = "agent_waiting";
    session.transferPending = true;
    session.transferTargetAgentId = toAgentId ? String(toAgentId) : null;
    session.transferTargetExtension = toExt;
    session.updatedAt = new Date().toISOString();

    if (typeof pbxService.setCallAnsweredExtension === "function") {
        pbxService.setCallAnsweredExtension(session.linkedid, null);
    }

    let sourceUnpaused = false;
    if (sourceExt && typeof pbxService.pauseQueueMember === "function" && !isExtensionInOtherOpenMediaSession(sourceExt, session)) {
        try {
            await pbxService.pauseQueueMember({
                extension: sourceExt,
                paused: false,
                reason: "agent_transferred",
                queue,
            });
            sourceUnpaused = true;
        } catch (err) {
            console.warn("[ari:media] failed to unpause source agent on transfer prepare", {
                linkedid: session.linkedid,
                sourceExt,
                error: err.message,
            });
        }
    }

    if (toAgentId) {
        refreshAgentWebSocketAccess(session, toAgentId);
    }

    scheduleDisconnectWsWatchdog(session);

    console.log("[ari:media] prepared agent transfer and released source extension", {
        linkedid: session.linkedid,
        fromExt: sourceExt,
        sourceUnpaused,
        toAgentId: toAgentId ? String(toAgentId) : null,
        toExt,
        queue,
    });

    return {
        ...snapshotMediaSession(session),
        sourceExtensionReleased: sourceExt,
        sourceUnpaused,
    };
}

function scheduleOrphanWsWatchdog(session) {
    clearOrphanWsWatchdog(session);

    const timeoutMs = Number(env.ariMediaOrphanWsTimeoutMs || 0);
    if (!session || session.owner !== "agent" || session.status === "closed" || timeoutMs <= 0) {
        return;
    }

    session.orphanWsTimer = setTimeout(() => {
        session.orphanWsTimer = null;

        if (session.status === "closed" || session.owner !== "agent") {
            return;
        }
        if (session.agentWs && session.agentWs.readyState === 1) {
            return;
        }
        if (Number(session.agentFramesReceived || 0) > 0) {
            return;
        }

        console.warn("[ari:media] closing orphan media session without agent websocket", {
            linkedid: session.linkedid,
            sessionId: session.id,
            rtpPort: session.rtpPort,
            timeoutMs,
            pausedAgentExtension: session.pausedAgentExtension || null,
        });

        closeMediaSession(session.id, "agent_ws_connect_timeout", {
            hangupChannel: true,
        }).catch((error) => {
            console.warn("[ari:media] orphan media session close failed", {
                linkedid: session.linkedid,
                message: error.message,
            });
        });
    }, timeoutMs);

    if (typeof session.orphanWsTimer.unref === "function") {
        session.orphanWsTimer.unref();
    }
}

async function closeMediaSession(idOrLinkedid, reason = "closed", options = {}) {
    const key = String(idOrLinkedid || "").trim();
    const session = mediaSessionsById.get(key) || mediaSessionsByLinkedId.get(key);

    if (!session || session.status === "closed") {
        return session ? snapshotMediaSession(session) : null;
    }

    clearOrphanWsWatchdog(session);
    clearDisconnectWsWatchdog(session);
    clearMaxCallDurationWatchdog(session);

    if (typeof pbxService.setCallAnsweredExtension === "function") {
        pbxService.setCallAnsweredExtension(session.linkedid, null);
    }

    session.status = "closed";
    session.closedAt = new Date().toISOString();
    session.updatedAt = session.closedAt;
    session.closeReason = reason;

    if (session.agentWs && session.agentWs.readyState === 1) {
        session.agentWs.close(1000, reason);
    }

    session.agentWs = null;

    if (session.rtpSocket) {
        session.rtpSocket.removeAllListeners();
        session.rtpSocket.close();
        session.rtpSocket = null;
    }

    if (session.rtpSendTimer) {
        clearTimeout(session.rtpSendTimer);
        session.rtpSendTimer = null;
    }

    session.rtpNextSendAt = 0;
    session.rtpSendQueue = [];

    const ariClient = session.ariClient || ariService;

    if (session.externalChannelId) {
        await ariClient.ariRequest("delete", `/channels/${encodeURIComponent(session.externalChannelId)}`)
            .catch((error) => {
                console.warn("[ari:media] external media hangup failed", {
                    linkedid: session.linkedid,
                    transport: session.transport || "ari_media",
                    externalChannelId: session.externalChannelId,
                    message: error.message,
                    status: error.response?.status,
                });
            });
    }

    if (session.bridgeToken) {
        ariBridgeService.releaseBridgeToken(session.bridgeToken);
    }

    const shouldHangupPrimaryChannel = (
        Boolean(options.hangupChannel) ||
        (
            (session.transport || "ari_media") === "sip_bridge" &&
            reason !== "bridge_channel_ended" &&
            reason !== "transfer_in_progress"
        )
    );

    session.primaryChannelHungUp = false;
    session.agentUnpaused = false;

    if (
        shouldHangupPrimaryChannel &&
        session.channelId &&
        typeof ariClient.hangupSession === "function"
    ) {
        await ariClient.hangupSession(session.channelId, "normal")
            .then(() => {
                session.primaryChannelHungUp = true;
            })
            .catch((error) => {
                if (error.response?.status === 404) {
                    session.primaryChannelHungUp = true;
                } else {
                    console.warn("[ari:media] primary channel hangup failed", {
                        linkedid: session.linkedid,
                        channelId: session.channelId,
                        reason,
                        message: error.message,
                    });
                }
            });
    }

    if (
        Boolean(options.hangupChannel) &&
        (session.transport || "ari_media") === "sip_bridge" &&
        typeof pbxService.hangupCall === "function"
    ) {
        await pbxService.hangupCall(session.linkedid, reason).catch(() => {});
    }

    if (session.recording) {
        const recording = session.recording;
        session.recording = null;

        await recording.finalize(reason).catch((error) => {
            console.warn("[ari:media] recording finalize failed", {
                linkedid: session.linkedid,
                message: error.message,
            });
        });
    }

    if (mediaSessionsById.get(session.id) === session) {
        mediaSessionsById.delete(session.id);
    }

    if (session.linkedidAliases && session.linkedidAliases instanceof Set) {
        for (const alias of session.linkedidAliases) {
            if (mediaSessionsByLinkedId.get(alias) === session) {
                mediaSessionsByLinkedId.delete(alias);
            }
        }
    } else if (mediaSessionsByLinkedId.get(session.linkedid) === session) {
        mediaSessionsByLinkedId.delete(session.linkedid);
    }

    if (typeof session.onClose === "function") {
        try {
            session.onClose(snapshotMediaSession(session));
        } catch (error) {
            console.warn("[ari:media] close callback failed", {
                linkedid: session.linkedid,
                message: error.message,
            });
        }
    }

    const agentExt = String(session.pausedAgentExtension || options.agentExtension || "").trim() || null;
    const queue = String(session.pausedQueue || options.queue || "").trim() || "650";
    const unpauseReason = String(options.unpauseReason || "").trim() || "available";
    session.pausedAgentExtension = null;

    if (agentExt && typeof pbxService.pauseQueueMember === "function" && !options.skipUnpause) {
        const runUnpause = async () => {
            let stillInAnotherSession = false;
            for (const other of mediaSessionsById.values()) {
                if (other !== session && other.status !== "closed" && String(other.pausedAgentExtension || "").trim() === agentExt) {
                    stillInAnotherSession = true;
                    break;
                }
            }

            if (stillInAnotherSession) {
                return false;
            }

            try {
                await pbxService.pauseQueueMember({
                    extension: agentExt,
                    paused: false,
                    reason: unpauseReason,
                    queue,
                });
                session.agentUnpaused = true;
                console.log("[ari:media] agent unpaused in queue after call closed", {
                    agentExt,
                    queue,
                    linkedid: session.linkedid,
                    reason: unpauseReason,
                });
                return true;
            } catch (err) {
                console.warn("[ari:media] failed to unpause agent in queue", {
                    agentExt,
                    error: err.message,
                });
                return false;
            }
        };

        if (Boolean(options.unpauseImmediate)) {
            await runUnpause();
        } else {
            const unpauseDelayMs = reason === "agent_ws_connect_timeout"
                ? 0
                : Math.max(0, Number(env.ariMediaAutoUnpauseDelayMs || 0));

            if (unpauseDelayMs > 0) {
                const timer = setTimeout(() => {
                    runUnpause().catch(() => {});
                }, unpauseDelayMs);
                if (typeof timer.unref === "function") {
                    timer.unref();
                }
            } else {
                runUnpause().catch(() => {});
            }
        }
    }

    return snapshotMediaSession(session);
}

function attachAgentWebSocket(linkedid, ws, options = {}) {
    const key = String(linkedid || "").trim();
    const session = mediaSessionsByLinkedId.get(key) || mediaSessionsById.get(key);

    if (!session || session.status === "closed") {
        ws.close(1008, "media_session_not_found");
        return false;
    }

    if (String(options.key || "") !== session.wsKey) {
        ws.close(1008, "invalid_media_key");
        return false;
    }

    const agentId = options.agentId ? String(options.agentId) : null;
    if (agentId) {
        for (const [id, otherSession] of mediaSessionsById.entries()) {
            if (
                otherSession !== session &&
                otherSession.status !== "closed" &&
                !otherSession.transferPending &&
                String(otherSession.activeAgentId || "") === agentId
            ) {
                closeMediaSession(id, "agent_new_call_started").catch(() => {});
            }
        }
    }

    if (session.agentWs && session.agentWs.readyState === 1) {
        session.agentWs.close(1000, "agent_replaced");
    }

    const requestedCodec = String(options.codec || "").trim().toLowerCase();
    const negotiatedCodec = requestedCodec === "ulaw" ? "ulaw" : "pcm48";

    clearOrphanWsWatchdog(session);
    clearDisconnectWsWatchdog(session);

    session.agentWs = ws;
    session.agentCodec = negotiatedCodec;
    session.activeAgentId = options.agentId || null;
    session.transferPending = false;
    session.status = "agent_connected";
    session.updatedAt = new Date().toISOString();
    session.disconnectToneArmed = false;
    session.disconnectToneClosed = false;
    session.codecState = {
        downsampleRemainder: new Int16Array(0),
        ulawRemainder: Buffer.alloc(0),
        prevUlawDecodeSample: null,
        agentUlawDecodeState: { prevUlawDecodeSample: null },
    };
    disconnectToneDetector.reset(session);

    if (session.recording) {
        session.recording.agentId = session.activeAgentId;
    }

    if (session.agentCodec === "ulaw" && ws.readyState === 1) {
        try {
            ws.send(JSON.stringify({
                type: "audio_config",
                codec: "ulaw",
                sampleRate: 8000,
                frameMs: env.ariExternalMediaFrameMs,
            }));
        } catch (error) {
            session.lastError = error.message;
        }
    }

    console.log("[ari:media] agent websocket connected", {
        linkedid: session.linkedid,
        agentId: session.activeAgentId,
        agentCodec: session.agentCodec,
    });

    ws.on("message", (message, isBinary) => {
        if (!isBinary || session.status === "closed" || session.agentWs !== ws) {
            return;
        }

        const buffer = Buffer.isBuffer(message) ? message : Buffer.from(message);
        if (session.agentCodec === "ulaw") {
            sendAgentUlawToAsterisk(session, buffer);
            return;
        }

        sendAgentAudioToAsterisk(session, buffer);
    });

    ws.on("close", (code, reason) => {
        if (session.agentWs === ws) {
            session.agentWs = null;
        }

        session.updatedAt = new Date().toISOString();

        console.log("[ari:media] agent websocket closed", {
            linkedid: session.linkedid,
            code,
            reason: reason ? reason.toString() : "",
        });

        if (session.status !== "closed" && session.owner === "agent" && !session.agentWs) {
            scheduleDisconnectWsWatchdog(session);
        }
    });

    ws.on("error", (error) => {
        session.lastError = error.message;
        console.warn("[ari:media] agent websocket error", {
            linkedid: session.linkedid,
            message: error.message,
        });
    });

    return true;
}

function activateAgentOwner(idOrLinkedid, options = {}) {
    const key = String(idOrLinkedid || "").trim();
    const session = mediaSessionsById.get(key) || mediaSessionsByLinkedId.get(key);
    const transferId = String(options.transferId || options.transfer_id || "").trim() || null;
    const humanAgentId = options.agentId || options.agent_id || null;

    if (!session || session.status === "closed") {
        const error = new Error("ARI media session not found");
        error.status = 404;
        throw error;
    }

    if (session.owner === "agent") {
        if (
            humanAgentId &&
            !(session.agentWs && session.agentWs.readyState === 1) &&
            String(session.activeAgentId || "") !== String(humanAgentId)
        ) {
            refreshAgentWebSocketAccess(session, humanAgentId);
        }

        return snapshotMediaSession(session);
    }

    if (session.owner !== "ai") {
        const error = new Error(`ARI media session is not owned by AI (${session.owner || "unknown"})`);
        error.status = 409;
        throw error;
    }

    const aiAgentId = session.aiAgentId;

    clearAsteriskAudioQueue(session.id, "ai_to_human_transfer");
    session.owner = "agent";
    session.activeAgentId = humanAgentId;
    session.aiAgentId = null;
    session.lastTransferId = transferId;
    session.onAsteriskPcm48 = null;
    session.onClose = null;
    session.status = "agent_waiting";
    session.updatedAt = new Date().toISOString();
    session.disconnectToneArmed = false;
    session.disconnectToneClosed = false;
    disconnectToneDetector.reset(session);
    refreshAgentWebSocketAccess(session, humanAgentId);

    if (session.recording) {
        if (typeof options.transcribeRecording === "boolean") {
            session.recording.transcriptionEnabled = options.transcribeRecording;
        }

        session.recording.addParticipantTransition({
            transfer_id: transferId,
            from_type: "ai",
            from_id: aiAgentId,
            to_type: "human",
            to_id: humanAgentId,
        });
        session.recording.agentId = humanAgentId;
    }

    console.log("[ari:media] media owner transferred from AI to human", {
        linkedid: session.linkedid,
        transferId,
        fromAiAgentId: aiAgentId,
        humanAgentId,
        mediaSessionId: session.id,
    });

    return snapshotMediaSession(session);
}

function activateAiOwner(idOrLinkedid, options = {}) {
    const key = String(idOrLinkedid || "").trim();
    const session = mediaSessionsById.get(key) || mediaSessionsByLinkedId.get(key);
    const transferId = String(options.transferId || options.transfer_id || "").trim();

    if (!transferId) {
        const error = new Error("transfer_id is required");
        error.status = 422;
        throw error;
    }

    if (!session || session.status === "closed") {
        const error = new Error("ARI media session not found");
        error.status = 404;
        throw error;
    }

    if (session.owner === "ai" && session.lastTransferId === transferId) {
        return snapshotMediaSession(session);
    }

    if (session.owner !== "agent") {
        const error = new Error(`ARI media session is not owned by a human agent (${session.owner || "unknown"})`);
        error.status = 409;
        throw error;
    }

    const humanWs = session.agentWs;
    const humanAgentId = session.activeAgentId;

    if (!humanWs || humanWs.readyState !== 1) {
        const error = new Error("Human agent WebSocket is not connected");
        error.status = 409;
        throw error;
    }

    clearOrphanWsWatchdog(session);
    clearDisconnectWsWatchdog(session);
    clearAsteriskAudioQueue(session.id, "human_to_ai_transfer");
    const prevPausedExt = String(session.pausedAgentExtension || "").trim() || null;
    const prevQueue = String(session.pausedQueue || "650").trim() || "650";
    session.pausedAgentExtension = null;
    if (typeof pbxService.setCallAnsweredExtension === "function") {
        pbxService.setCallAnsweredExtension(session.linkedid, null);
    }
    if (prevPausedExt && typeof pbxService.pauseQueueMember === "function" && !isExtensionInOtherOpenMediaSession(prevPausedExt, session)) {
        pbxService.pauseQueueMember({
            extension: prevPausedExt,
            paused: false,
            reason: "transferred_to_ai",
            queue: prevQueue,
        }).catch(() => {});
    }
    session.owner = "ai";
    session.aiAgentId = options.agentId || options.agent_id || null;
    session.lastTransferId = transferId;
    session.onAsteriskPcm48 = typeof options.onAsteriskPcm48 === "function"
        ? options.onAsteriskPcm48
        : null;
    session.onClose = typeof options.onClose === "function"
        ? options.onClose
        : null;
    session.disconnectToneArmed = false;
    session.disconnectToneClosed = false;
    disconnectToneDetector.reset(session);
    session.agentWs = null;
    session.activeAgentId = null;
    session.status = "ai_connected";
    session.updatedAt = new Date().toISOString();

    if (session.recording) {
        if (typeof options.transcribeRecording === "boolean") {
            session.recording.transcriptionEnabled = options.transcribeRecording;
        }

        session.recording.addParticipantTransition({
            transfer_id: transferId,
            from_type: "human",
            from_id: humanAgentId,
            to_type: "ai",
            to_id: session.aiAgentId,
        });
        session.recording.agentId = session.aiAgentId;
    }

    humanWs.close(1000, "transferred_to_ai");

    console.log("[ari:media] media owner transferred from human to AI", {
        linkedid: session.linkedid,
        transferId,
        fromAgentId: humanAgentId,
        aiAgentId: session.aiAgentId,
    });

    return snapshotMediaSession(session);
}

function createMediaSession(linkedid, ariSession, options = {}) {
    const id = crypto.randomUUID();
    const startsWithAi = options.owner === "ai";
    const agentAccess = createAgentWebSocketAccess(
        linkedid,
        startsWithAi ? null : options.agentId
    );
    const now = new Date().toISOString();

    return {
        id,
        linkedid,
        transport: options.transport || "ari_media",
        ariClient: options.ariClient || ariService,
        ariAppName: options.ariAppName || env.ariAppName,
        bridgeToken: options.bridgeToken || null,
        pbxChannel: options.pbxChannel || null,
        owner: options.owner || "agent",
        channelId: ariSession.channelId,
        bridgeId: ariSession.bridgeId,
        status: "starting",
        createdAt: now,
        updatedAt: now,
        closedAt: null,
        closeReason: null,
        externalChannelId: null,
        rtpSocket: null,
        rtpHost: options.rtpHost || env.ariExternalMediaHost,
        rtpBindHost: env.ariExternalMediaBindHost,
        rtpPort: null,
        remoteRtp: null,
        remoteRtpSource: null,
        rtpPacketsReceived: 0,
        rtpPacketsSent: 0,
        rtpPacketsDroppedLatency: 0,
        agentFramesReceived: 0,
        agentFramesDroppedNoRtp: 0,
        browserFramesSent: 0,
        tenant: options.tenant || null,
        callbackUrl: options.callbackUrl || options.callback_url || null,
        disconnectToneArmed: false,
        disconnectToneClosed: false,
        disconnectToneMs: 0,
        disconnectToneLastAt: 0,
        disconnectToneBurstMs: 0,
        disconnectToneGapMs: 0,
        disconnectToneLastGapMs: 0,
        disconnectToneBursts: 0,
        disconnectToneCadenceStartedAt: 0,
        disconnectToneBurstFrequency: null,
        disconnectToneReferenceFrequency: null,
        disconnectToneBurstQualified: false,
        wsKey: agentAccess.key,
        agentWebSocketPath: agentAccess.path,
        agentWebSocketUrl: agentAccess.url,
        agentWs: null,
        agentCodec: "pcm48",
        activeAgentId: startsWithAi ? null : options.agentId || null,
        aiAgentId: startsWithAi ? options.agentId || null : null,
        lastTransferId: null,
        lastError: null,
        onAsteriskPcm48: typeof options.onAsteriskPcm48 === "function"
            ? options.onAsteriskPcm48
            : null,
        onClose: typeof options.onClose === "function"
            ? options.onClose
            : null,
        codecState: {
            downsampleRemainder: new Int16Array(0),
            ulawRemainder: Buffer.alloc(0),
            prevUlawDecodeSample: null,
            agentUlawDecodeState: { prevUlawDecodeSample: null },
        },
        rtpSendState: {
            sequence: crypto.randomInt(0, 0xffff),
            timestamp: crypto.randomInt(0, 0xffffffff),
            ssrc: crypto.randomInt(1, 0xffffffff),
        },
        rtpSendQueue: [],
        rtpSendTimer: null,
        rtpNextSendAt: 0,
        orphanWsTimer: null,
        recording: new CallRecording({
            sessionId: id,
            callId: linkedid,
            linkedid,
            tenant: options.tenant || null,
            agentId: options.agentId || null,
            mode: options.owner === "ai" ? "trunk_ai" : "trunk_human",
            transcriptionEnabled: options.transcribeRecording !== false,
            logger: (message, data) => {
                console.warn(`[ari:media] ${message}`, {
                    linkedid,
                    ...data,
                });
            },
        }),
    };
}

async function bindRtpSocket(session) {
    const socket = await bindUdpPort(session);
    session.rtpSocket = socket;

    socket.on("message", (packet, rinfo) => {
        const firstPacket = session.rtpPacketsReceived === 0;
        session.remoteRtp = {
            address: rinfo.address,
            port: rinfo.port,
        };
        session.remoteRtpSource = "inbound_packet";

        if (firstPacket) {
            console.log("[ari:media] first RTP packet received from Asterisk", {
                linkedid: session.linkedid,
                address: rinfo.address,
                port: rinfo.port,
            });
        }

        handleRtpPacket(session, packet);
    });

    socket.on("error", (error) => {
        session.lastError = error.message;
        console.error("[ari:media] rtp socket error", {
            linkedid: session.linkedid,
            port: session.rtpPort,
            message: error.message,
        });
    });
}

function bindUdpPort(session) {
    const start = env.ariExternalMediaPortStart;
    const end = Math.max(start, env.ariExternalMediaPortEnd);

    return new Promise((resolve, reject) => {
        let current = start;

        const tryBind = () => {
            if (current > end) {
                const error = new Error(`No free RTP port found in ${start}-${end}`);
                error.status = 503;
                reject(error);
                return;
            }

            const socket = dgram.createSocket("udp4");
            const port = current;
            current += 1;

            const fail = (error) => {
                socket.removeAllListeners();
                try {
                    socket.close();
                } catch (_) {
                    // Socket may fail before bind completes.
                }

                if (error.code === "EADDRINUSE") {
                    tryBind();
                    return;
                }

                reject(error);
            };

            socket.once("error", fail);
            socket.bind(port, env.ariExternalMediaBindHost, () => {
                socket.removeListener("error", fail);
                session.rtpPort = port;
                resolve(socket);
            });
        };

        tryBind();
    });
}

async function createExternalMediaChannel(session) {
    const ariClient = session.ariClient || ariService;
    const ariStatus = typeof ariClient.getStatus === "function" ? ariClient.getStatus() : {};
    if ((session.transport || "ari_media") === "ari_media" && ariStatus.supportsExternalMedia === false) {
        const error = new Error(
            `Asterisk ${ariStatus.asteriskVersion || "< 16.6"} no soporta ARI /channels/externalMedia (requiere >= 16.6). Configura pbxAnswerMode=extension o sip_bridge.`
        );
        error.status = 422;
        throw error;
    }

    const response = await ariClient.ariRequest("post", "/channels/externalMedia", {
        params: {
            app: session.ariAppName || env.ariAppName,
            external_host: `${session.rtpHost}:${session.rtpPort}`,
            format: env.ariExternalMediaFormat,
            encapsulation: "rtp",
            transport: "udp",
            connection_type: "client",
            direction: "both",
        },
    });

    session.externalChannelId = response.data?.id || response.data?.channel?.id || null;

    if (!session.externalChannelId) {
        const error = new Error("ARI external media channel was not created");
        error.status = 502;
        throw error;
    }

    await resolveAsteriskRtpDestination(session, ariClient.ariRequest).catch((error) => {
        session.lastError = error.message;
        console.warn("[ari:media] Asterisk RTP destination not available; waiting for inbound RTP", {
            linkedid: session.linkedid,
            transport: session.transport || "ari_media",
            externalChannelId: session.externalChannelId,
            message: error.message,
        });
    });

    await ariClient.ariRequest("post", `/bridges/${encodeURIComponent(session.bridgeId)}/addChannel`, {
        params: {
            channel: session.externalChannelId,
        },
    });

    console.log("[ari:media] external media ready", {
        linkedid: session.linkedid,
        transport: session.transport || "ari_media",
        bridgeId: session.bridgeId,
        externalChannelId: session.externalChannelId,
        externalHost: `${session.rtpHost}:${session.rtpPort}`,
        asteriskRtpDestination: session.remoteRtp,
        format: env.ariExternalMediaFormat,
    });
}

async function resolveAsteriskRtpDestination(session, request = ariService.ariRequest) {
    const channelId = encodeURIComponent(session.externalChannelId);
    let lastError = null;

    for (let attempt = 1; attempt <= 5; attempt += 1) {
        try {
            const [addressResponse, portResponse] = await Promise.all([
                request("get", `/channels/${channelId}/variable`, {
                    params: { variable: "UNICASTRTP_LOCAL_ADDRESS" },
                }),
                request("get", `/channels/${channelId}/variable`, {
                    params: { variable: "UNICASTRTP_LOCAL_PORT" },
                }),
            ]);
            const address = String(addressResponse.data?.value || "").trim();
            const port = Number(portResponse.data?.value || 0);

            if (address && Number.isInteger(port) && port > 0 && port <= 65535) {
                session.remoteRtp = { address, port };
                session.remoteRtpSource = "channel_variables";
                session.lastError = null;
                session.updatedAt = new Date().toISOString();

                console.log("[ari:media] Asterisk RTP destination resolved", {
                    linkedid: session.linkedid,
                    address,
                    port,
                    attempt,
                });

                return session.remoteRtp;
            }

            lastError = new Error("Asterisk returned an invalid UnicastRTP address or port");
        } catch (error) {
            lastError = error;
        }

        if (attempt < 5) {
            await delay(15 * attempt);
        }
    }

    throw new Error(`Unable to resolve Asterisk RTP destination: ${lastError?.message || "unknown error"}`);
}

function handleRtpPacket(session, packet) {
    const rtp = parseRtpPacket(packet);

    if (!rtp || !rtp.payload.length) {
        return;
    }

    session.rtpPacketsReceived += 1;
    session.updatedAt = new Date().toISOString();

    const isUlawBrowser = session.agentCodec === "ulaw";
    const needsPcm48 = Boolean(
        !isUlawBrowser
        || session.recording
        || typeof session.onAsteriskPcm48 === "function"
        || env.trunkHumanDisconnectToneEnabled
    );
    const pcm48 = needsPcm48 ? decodeUlawPayloadToPcm48(rtp.payload, session.codecState) : null;

    if (pcm48 && trackHumanDisconnectTone(session, pcm48)) {
        return;
    }

    if (pcm48 && session.recording) {
        session.recording.recordCustomerPcm(pcm48, {
            sampleRate: 48000,
            channelCount: 1,
        });
    }

    if (pcm48 && typeof session.onAsteriskPcm48 === "function") {
        try {
            session.onAsteriskPcm48(pcm48, {
                linkedid: session.linkedid,
                packet: rtp,
            });
        } catch (error) {
            session.lastError = error.message;
            console.warn("[ari:media] RTP audio callback failed", {
                linkedid: session.linkedid,
                message: error.message,
            });
        }
    }

    if (!session.agentWs || session.agentWs.readyState !== 1) {
        return;
    }

    const maxBuffered = isUlawBrowser ? 32768 : 131072;
    if (session.agentWs.bufferedAmount > maxBuffered) {
        return;
    }

    try {
        session.agentWs.send(isUlawBrowser ? rtp.payload : pcm48, { binary: true });
        session.browserFramesSent += 1;
    } catch (error) {
        session.lastError = error.message;
    }
}

function trackHumanDisconnectTone(session, pcm48) {
    if (!env.trunkHumanDisconnectToneEnabled
        || session.owner !== "agent"
        || session.status === "closed"
        || !session.disconnectToneArmed
        || !session.agentWs
        || session.agentWs.readyState !== 1) {
        return false;
    }

    const previousBursts = session.disconnectToneBursts || 0;
    const frame = disconnectToneDetector.createFrame(pcm48);
    const result = disconnectToneDetector.track(session, pcm48, frame, {
        enabled: true,
        hasOutput: true,
    });

    if (!result.shouldClose && (session.disconnectToneBursts || 0) > previousBursts) {
        console.log("[ari:media] disconnect tone cadence candidate", {
            linkedid: session.linkedid,
            bursts: session.disconnectToneBursts,
            burstMs: Math.round(session.disconnectToneBurstMs || 0),
            frequency: session.disconnectToneReferenceFrequency,
        });
    }

    if (!result.shouldClose) {
        return false;
    }

    closeAfterHumanDisconnectTone(session, result.reason);

    return true;
}

function closeAfterHumanDisconnectTone(session, detail = {}) {
    if (session.disconnectToneClosed || session.status === "closed") {
        return;
    }

    session.disconnectToneClosed = true;

    console.log("[ari:media] disconnect tone detected, closing human trunk session", {
        linkedid: session.linkedid,
        sessionId: session.id,
        ...detail,
    });

    notifyHumanDisconnectToneEnded(session, detail).catch((error) => {
        console.warn("[ari:media] failed notifying Laravel after disconnect tone", {
            linkedid: session.linkedid,
            sessionId: session.id,
            message: error.message,
            status: error.status || error.response?.status || null,
        });
    });

    pbxService.hangupCall(session.linkedid, "disconnect_tone_detected").catch((error) => {
        session.lastError = error.message;
        console.warn("[ari:media] failed hanging up PBX call after disconnect tone", {
            linkedid: session.linkedid,
            sessionId: session.id,
            message: error.message,
            status: error.status || error.response?.status || null,
        });
    });
}

async function notifyHumanDisconnectToneEnded(session, detail = {}) {
    if (!session.callbackUrl) {
        return;
    }

    const time = new Date().toISOString();

    await laravelService.sendTrunkCallEvent({
        tenant: session.tenant || undefined,
        source: "ariana-asterisk-human-disconnect-tone",
        event: {
            time,
            event: "ended",
            linkedid: session.linkedid,
            dialStatus: "HANGUP",
            causeTxt: "disconnect_tone_detected",
            reason: "disconnect_tone_detected",
            disconnect_tone: detail,
        },
        summary: {
            linkedid: session.linkedid,
            lastEventTime: time,
            status: "HANGUP",
            answered: true,
            bridged: false,
            result: "hangup",
        },
    });
}

function sendAgentAudioToAsterisk(session, pcm48Buffer) {
    session.agentFramesReceived += 1;
    session.updatedAt = new Date().toISOString();

    if (session.owner === "agent") {
        session.disconnectToneArmed = true;
    }

    if (session.agentFramesReceived === 1) {
        console.log("[ari:media] first browser audio frame received", {
            linkedid: session.linkedid,
            bytes: pcm48Buffer.length,
            hasRtpDestination: Boolean(session.remoteRtp),
        });
    }

    if (session.recording) {
        session.recording.recordAgentPcm(pcm48Buffer, {
            sampleRate: 48000,
            channelCount: 1,
        });
    }

    if (!session.rtpSocket || !session.remoteRtp) {
        session.agentFramesDroppedNoRtp += 1;
        return;
    }

    const frameSamples = Math.max(1, Math.round(8000 * env.ariExternalMediaFrameMs / 1000));
    const payloads = pcm48BufferToUlawPayloads(pcm48Buffer, session.codecState, frameSamples);

    if (payloads.length > 0) {
        enqueueRtpPayloads(session, payloads);
        startRtpSendTimer(session);
    }
}

function sendAgentUlawToAsterisk(session, ulawBuffer) {
    session.agentFramesReceived += 1;
    session.updatedAt = new Date().toISOString();

    if (session.owner === "agent") {
        session.disconnectToneArmed = true;
    }

    if (session.agentFramesReceived === 1) {
        console.log("[ari:media] first browser audio frame received", {
            linkedid: session.linkedid,
            codec: "ulaw",
            bytes: ulawBuffer.length,
            hasRtpDestination: Boolean(session.remoteRtp),
        });
    }

    if (session.recording) {
        const decodeState = session.codecState?.agentUlawDecodeState || null;
        const agentPcm48 = decodeUlawPayloadToPcm48(ulawBuffer, decodeState);
        session.recording.recordAgentPcm(agentPcm48, {
            sampleRate: 48000,
            channelCount: 1,
        });
    }

    if (!session.rtpSocket || !session.remoteRtp) {
        session.agentFramesDroppedNoRtp += 1;
        return;
    }

    const frameSamples = Math.max(1, Math.round(8000 * env.ariExternalMediaFrameMs / 1000));
    const payloads = ulawBufferToPayloads(ulawBuffer, session.codecState, frameSamples);

    if (payloads.length > 0) {
        enqueueRtpPayloads(session, payloads);
        startRtpSendTimer(session);
    }
}

function enqueueRtpPayloads(session, payloads) {
    session.rtpSendQueue.push(...payloads);

    const frameMs = Math.max(1, env.ariExternalMediaFrameMs);
    const maxQueueFrames = Math.max(1, Math.ceil(env.ariExternalMediaMaxQueueMs / frameMs));
    const excess = Math.max(0, session.rtpSendQueue.length - maxQueueFrames);

    if (excess === 0) {
        return 0;
    }

    session.rtpSendQueue.splice(0, excess);
    session.rtpPacketsDroppedLatency = (session.rtpPacketsDroppedLatency || 0) + excess;

    if (session.rtpPacketsDroppedLatency === excess || session.rtpPacketsDroppedLatency % 50 < excess) {
        console.warn("[ari:media] stale RTP audio dropped to preserve realtime", {
            linkedid: session.linkedid,
            dropped: excess,
            droppedTotal: session.rtpPacketsDroppedLatency,
            queueLength: session.rtpSendQueue.length,
            maxQueueMs: env.ariExternalMediaMaxQueueMs,
        });
    }

    return excess;
}

function startRtpSendTimer(session) {
    if (session.rtpSendTimer) {
        return;
    }

    const intervalMs = Math.max(1, env.ariExternalMediaFrameMs);
    session.rtpNextSendAt = Date.now();

    const sendNext = () => {
        session.rtpSendTimer = null;

        if (session.status === "closed" || !session.rtpSocket || !session.remoteRtp) {
            session.rtpNextSendAt = 0;
            return;
        }

        const payload = session.rtpSendQueue.shift();

        if (!payload) {
            session.rtpNextSendAt = 0;
            return;
        }

        const packet = buildRtpPacket(payload, session.rtpSendState, {
            payloadType: env.ariExternalMediaPayloadType,
        });

        session.rtpSocket.send(packet, session.remoteRtp.port, session.remoteRtp.address);
        session.rtpPacketsSent += 1;
        session.updatedAt = new Date().toISOString();

        if (session.rtpPacketsSent === 1) {
            console.log("[ari:media] first RTP packet sent to Asterisk", {
                linkedid: session.linkedid,
                address: session.remoteRtp.address,
                port: session.remoteRtp.port,
                source: session.remoteRtpSource,
            });
        }

        const now = Date.now();
        session.rtpNextSendAt += intervalMs;

        if (session.rtpNextSendAt < now - intervalMs) {
            session.rtpNextSendAt = now;
        }

        const delayMs = Math.max(0, session.rtpNextSendAt - now);
        session.rtpSendTimer = setTimeout(sendNext, delayMs);

        if (typeof session.rtpSendTimer.unref === "function") {
            session.rtpSendTimer.unref();
        }
    };

    sendNext();
}

function snapshotMediaSession(session) {
    return {
        id: session.id,
        linkedid: session.linkedid,
        transport: session.transport || "ari_media",
        ariAppName: session.ariAppName || env.ariAppName,
        owner: session.owner,
        channelId: session.channelId,
        bridgeId: session.bridgeId,
        status: session.status,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        closedAt: session.closedAt,
        closeReason: session.closeReason,
        externalChannelId: session.externalChannelId,
        rtpHost: session.rtpHost,
        rtpBindHost: session.rtpBindHost,
        rtpPort: session.rtpPort,
        remoteRtp: session.remoteRtp ? { ...session.remoteRtp } : null,
        remoteRtpSource: session.remoteRtpSource || null,
        rtpPacketsReceived: session.rtpPacketsReceived,
        rtpPacketsSent: session.rtpPacketsSent,
        rtpPacketsDroppedLatency: session.rtpPacketsDroppedLatency || 0,
        rtpSendQueueLength: session.rtpSendQueue ? session.rtpSendQueue.length : 0,
        rtpSendQueueMs: (session.rtpSendQueue ? session.rtpSendQueue.length : 0)
            * Math.max(1, env.ariExternalMediaFrameMs),
        agentFramesReceived: session.agentFramesReceived,
        agentFramesDroppedNoRtp: session.agentFramesDroppedNoRtp || 0,
        browserFramesSent: session.browserFramesSent,
        disconnectToneArmed: Boolean(session.disconnectToneArmed),
        disconnectToneBursts: session.disconnectToneBursts || 0,
        disconnectToneMs: Math.round(session.disconnectToneMs || 0),
        activeAgentId: session.activeAgentId,
        pausedAgentExtension: session.pausedAgentExtension || null,
        aiAgentId: session.aiAgentId || null,
        lastTransferId: session.lastTransferId || null,
        agentWebSocketUrl: session.agentWebSocketUrl,
        agentWebSocketPath: session.agentWebSocketPath,
        hasAgentWebSocket: Boolean(session.agentWs && session.agentWs.readyState === 1),
        agentCodec: session.agentCodec || "pcm48",
        primaryChannelHungUp: Boolean(session.primaryChannelHungUp),
        agentPaused: Boolean(session.agentPaused),
        agentUnpaused: Boolean(session.agentUnpaused),
        format: env.ariExternalMediaFormat,
        lastError: session.lastError,
    };
}

function sendPcm48ToAsterisk(idOrLinkedid, pcm48Buffer) {
    const key = String(idOrLinkedid || "").trim();
    const session = mediaSessionsById.get(key) || mediaSessionsByLinkedId.get(key);

    if (!session || session.status === "closed") {
        return false;
    }

    sendAgentAudioToAsterisk(session, pcm48Buffer);

    return true;
}

function clearAsteriskAudioQueue(idOrLinkedid, reason = "cleared") {
    const key = String(idOrLinkedid || "").trim();
    const session = mediaSessionsById.get(key) || mediaSessionsByLinkedId.get(key);

    if (!session || session.status === "closed") {
        return 0;
    }

    const cleared = session.rtpSendQueue ? session.rtpSendQueue.length : 0;

    if (session.rtpSendTimer) {
        clearTimeout(session.rtpSendTimer);
        session.rtpSendTimer = null;
    }

    session.rtpNextSendAt = 0;
    session.rtpSendQueue = [];
    session.codecState = {
        downsampleRemainder: new Int16Array(0),
        ulawRemainder: Buffer.alloc(0),
        prevUlawDecodeSample: session.codecState?.prevUlawDecodeSample ?? null,
        agentUlawDecodeState: { prevUlawDecodeSample: null },
    };
    session.updatedAt = new Date().toISOString();

    if (cleared > 0) {
        console.log("[ari:media] RTP output queue cleared", {
            linkedid: session.linkedid,
            reason,
            cleared,
        });
    }

    return cleared;
}

function publicWebSocketUrl(path) {
    const base = String(env.publicBaseUrl || "").trim().replace(/\/$/, "");

    if (!base) {
        return path;
    }

    if (base.startsWith("https://")) {
        return `wss://${base.slice(8)}${path}`;
    }

    if (base.startsWith("http://")) {
        return `ws://${base.slice(7)}${path}`;
    }

    if (base.startsWith("ws://") || base.startsWith("wss://")) {
        return `${base}${path}`;
    }

    return `${base}${path}`;
}

function createAgentWebSocketAccess(linkedid, agentId = null) {
    const key = crypto.randomBytes(24).toString("hex");
    const path = `/api/ari/calls/${encodeURIComponent(linkedid)}/agent-ws?key=${encodeURIComponent(key)}${agentId ? `&agent_id=${encodeURIComponent(agentId)}` : ""}`;

    return {
        key,
        path,
        url: publicWebSocketUrl(path),
    };
}

function refreshAgentWebSocketAccess(session, agentId = null) {
    const access = createAgentWebSocketAccess(session.linkedid, agentId);

    session.wsKey = access.key;
    session.agentWebSocketPath = access.path;
    session.agentWebSocketUrl = access.url;
    session.activeAgentId = agentId || null;
    session.updatedAt = new Date().toISOString();
}

function ensureMediaFormatSupported() {
    if (String(env.ariExternalMediaFormat || "").toLowerCase() !== "ulaw") {
        const error = new Error("The browser media bridge currently supports ARI_EXTERNAL_MEDIA_FORMAT=ulaw only");
        error.status = 422;
        throw error;
    }
}

function getMediaStats() {
    let activeCount = 0;
    let totalPacketsIn = 0;
    let totalPacketsOut = 0;
    let totalDroppedLatency = 0;

    for (const session of mediaSessionsById.values()) {
        if (session.status !== "closed") {
            activeCount += 1;
            totalPacketsIn += Number(session.rtpPacketsReceived || 0);
            totalPacketsOut += Number(session.rtpPacketsSent || 0);
            totalDroppedLatency += Number(session.rtpPacketsDroppedLatency || 0);
        }
    }

    return {
        activeCount,
        totalCachedCount: mediaSessionsById.size,
        totalPacketsIn,
        totalPacketsOut,
        totalDroppedLatency,
    };
}

module.exports = {
    startMediaSessionByLinkedId,
    getMediaSession,
    listMediaSessions,
    getMediaStats,
    closeMediaSession,
    prepareAgentTransfer,
    attachAgentWebSocket,
    activateAgentOwner,
    activateAiOwner,
    sendPcm48ToAsterisk,
    clearAsteriskAudioQueue,
    __test: {
        registerMediaSession(session) {
            mediaSessionsById.set(session.id, session);
            mediaSessionsByLinkedId.set(session.linkedid, session);
        },
        resetMediaSessions() {
            mediaSessionsById.clear();
            mediaSessionsByLinkedId.clear();
        },
        resolveAsteriskRtpDestination,
        enqueueRtpPayloads,
        trackHumanDisconnectTone,
        closeAfterHumanDisconnectTone,
        notifyHumanDisconnectToneEnded,
        scheduleMaxCallDurationWatchdog,
    },
};
