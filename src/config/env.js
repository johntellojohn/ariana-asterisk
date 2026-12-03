require("dotenv").config();

const { normalizePublicBaseUrl } = require("../utils/public-url");

const nodeEnv = process.env.NODE_ENV || "development";

function toNumber(value, fallback) {
    const parsed = Number(value);

    return Number.isFinite(parsed) ? parsed : fallback;
}

function toList(value, fallback = []) {
    if (!value) {
        return fallback;
    }

    return value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
}

function toBoolean(value, fallback = false) {
    if (value === undefined || value === null || value === "") {
        return fallback;
    }

    return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

const laravelTrunkEventsPath =
    process.env.LARAVEL_TRUNK_EVENTS_PATH ||
    process.env.PBX_LARAVEL_EVENTS_PATH ||
    "/api/trunk-calls/events";

const path = require("path");

const env = {
    nodeEnv,
    port: toNumber(process.env.PORT, 3002),
    appName: process.env.APP_NAME || "Ariana Asterisk Gateway",
    buildVersion: process.env.APP_BUILD_VERSION || "ari-ai-trunk-v2",
    publicBaseUrl: normalizePublicBaseUrl(process.env.PUBLIC_BASE_URL, nodeEnv),
    corsOrigins: toList(process.env.CORS_ORIGINS, ["*"]),
    logLevel: process.env.LOG_LEVEL || "info",
    dataDir: process.env.DATA_DIR || path.join(process.cwd(), "data"),
    configMasterKey: process.env.CONFIG_MASTER_KEY || "",
    adminBootstrapUser: process.env.ADMIN_BOOTSTRAP_USER || "admin",
    adminBootstrapPassword: process.env.ADMIN_BOOTSTRAP_PASSWORD || "",
    adminSessionSecret: process.env.ADMIN_SESSION_SECRET || "",
    adminSessionTtlMs: toNumber(process.env.ADMIN_SESSION_TTL_MS, 12 * 60 * 60 * 1000),

    asteriskApiToken:
        process.env.ASTERISK_API_TOKEN ||
        process.env.VOICE_API_TOKEN ||
        "",

    laravelApiUrl: process.env.LARAVEL_API_URL || "http://localhost",
    laravelApiToken: process.env.LARAVEL_API_TOKEN || "",
    laravelVoiceToolsToken:
        process.env.LARAVEL_VOICE_TOOLS_TOKEN ||
        process.env.LARAVEL_API_TOKEN ||
        "",
    laravelTenantDatabase:
        process.env.LARAVEL_TENANT_DATABASE ||
        process.env.LARAVEL_DATABASE ||
        process.env.TENANT_DATABASE ||
        "",
    laravelTrunkEventsEnabled: toBoolean(
        process.env.LARAVEL_TRUNK_EVENTS_ENABLED ||
            process.env.PBX_LARAVEL_EVENTS_ENABLED,
        false
    ),
    laravelTrunkEventsPath,
    laravelCallbackTimeoutMs: toNumber(
        process.env.LARAVEL_CALLBACK_TIMEOUT_MS,
        30000
    ),
    laravelHeartbeatEnabled: toBoolean(
        process.env.LARAVEL_HEARTBEAT_ENABLED,
        true
    ),
    laravelHeartbeatPath:
        process.env.LARAVEL_HEARTBEAT_PATH || "/api/trunk-calls/heartbeat",
    laravelHeartbeatIntervalMs: toNumber(
        process.env.LARAVEL_HEARTBEAT_INTERVAL_MS,
        60000
    ),
    netMonitorEnabled: toBoolean(process.env.NET_MONITOR_ENABLED, true),
    netMonitorIntervalMs: toNumber(process.env.NET_MONITOR_INTERVAL_MS, 20000),
    netMonitorBandwidthEnabled: toBoolean(process.env.NET_MONITOR_BANDWIDTH_ENABLED, true),
    netMonitorBandwidthIntervalMs: toNumber(
        process.env.NET_MONITOR_BANDWIDTH_INTERVAL_MS,
        15 * 60 * 1000
    ),
    netMonitorBandwidthUrl:
        process.env.NET_MONITOR_BANDWIDTH_URL ||
        "https://speed.cloudflare.com/__down?bytes=1048576",
    netMonitorMinBandwidthMbps: toNumber(process.env.NET_MONITOR_MIN_MBPS, 5),
    netMonitorHighLatencyMs: toNumber(process.env.NET_MONITOR_HIGH_LATENCY_MS, 450),
    netMonitorFailureThreshold: toNumber(process.env.NET_MONITOR_FAILURE_THRESHOLD, 2),
    netMonitorRebootGapMs: toNumber(process.env.NET_MONITOR_REBOOT_GAP_MS, 90000),
    netMonitorLanHost: process.env.NET_MONITOR_LAN_HOST || "",
    netMonitorLanPort: toNumber(process.env.NET_MONITOR_LAN_PORT, 5038),
    netMonitorWanTargets: toList(process.env.NET_MONITOR_WAN_TARGETS, [
        "1.1.1.1:443",
        "8.8.8.8:443",
    ]),
    auditRetentionDays: toNumber(process.env.AUDIT_RETENTION_DAYS, 15),
    outboxMaxItems: toNumber(process.env.OUTBOX_MAX_ITEMS, 5000),
    outboxMaxConcurrency: Math.max(
        1,
        Math.min(16, toNumber(process.env.WEBHOOK_MAX_CONCURRENCY || process.env.OUTBOX_MAX_CONCURRENCY, 6))
    ),
    outboxHistoricalSyncThresholdMs: toNumber(
        process.env.OUTBOX_HISTORICAL_SYNC_THRESHOLD_MS,
        5 * 60 * 1000
    ),

    openaiApiKey: process.env.OPENAI_API_KEY || "",
    openaiSttModel: process.env.OPENAI_STT_MODEL || "gpt-4o-mini-transcribe",
    openaiAnalysisModel: process.env.OPENAI_ANALYSIS_MODEL || "gpt-4o-mini",
    openaiRealtimeModel: process.env.OPENAI_REALTIME_MODEL || "gpt-realtime",
    openaiRealtimeVoice: process.env.OPENAI_REALTIME_VOICE || "marin",
    openaiRealtimeTranscriptionModel:
        process.env.OPENAI_REALTIME_TRANSCRIPTION_MODEL || "gpt-4o-mini-transcribe",
    trunkAiEnabled: toBoolean(process.env.TRUNK_AI_ENABLED, true),
    trunkAiLanguage: process.env.TRUNK_AI_LANGUAGE || "es",
    trunkAiRealtimeConnectTimeoutMs: toNumber(process.env.TRUNK_AI_REALTIME_CONNECT_TIMEOUT_MS, 10000),
    trunkAiRealtimeToolTimeoutMs: toNumber(process.env.TRUNK_AI_REALTIME_TOOL_TIMEOUT_MS, 12000),
    trunkAiInputSampleRate: toNumber(process.env.TRUNK_AI_INPUT_SAMPLE_RATE, 24000),
    trunkAiOutputSampleRate: toNumber(process.env.TRUNK_AI_OUTPUT_SAMPLE_RATE, 24000),
    trunkAiVadThreshold: toNumber(process.env.TRUNK_AI_VAD_THRESHOLD, 0.65),
    trunkAiTurnSilenceMs: toNumber(process.env.TRUNK_AI_TURN_SILENCE_MS, 500),
    trunkAiInterruptionDebounceMs: toNumber(process.env.TRUNK_AI_INTERRUPTION_DEBOUNCE_MS, 300),
    trunkAiInterruptionRmsThreshold: toNumber(process.env.TRUNK_AI_INTERRUPTION_RMS_THRESHOLD, 0.02),
    trunkAiInterruptionMinSpeechMs: toNumber(process.env.TRUNK_AI_INTERRUPTION_MIN_SPEECH_MS, 250),
    trunkAiInterruptionWindowMs: toNumber(process.env.TRUNK_AI_INTERRUPTION_WINDOW_MS, 700),
    trunkAiDisconnectToneEnabled: toBoolean(process.env.TRUNK_AI_DISCONNECT_TONE_ENABLED, true),
    trunkHumanDisconnectToneEnabled: toBoolean(process.env.TRUNK_HUMAN_DISCONNECT_TONE_ENABLED, false),
    trunkAiDisconnectToneMinMs: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_MIN_MS, 1800),
    trunkAiDisconnectToneSuppressMs: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_SUPPRESS_MS, 700),
    trunkAiDisconnectToneRmsThreshold: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_RMS_THRESHOLD, 0.012),
    trunkAiDisconnectToneRatioThreshold: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_RATIO_THRESHOLD, 0.18),
    trunkAiDisconnectToneCadenceEnabled: toBoolean(process.env.TRUNK_AI_DISCONNECT_TONE_CADENCE_ENABLED, true),
    trunkAiDisconnectToneDirectCallbackEnabled: toBoolean(process.env.TRUNK_AI_DISCONNECT_TONE_DIRECT_CALLBACK_ENABLED, true),
    trunkAiDisconnectToneBurstsRequired: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_BURSTS_REQUIRED, 2),
    trunkAiDisconnectToneBurstMinMs: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_BURST_MIN_MS, 300),
    trunkAiDisconnectToneGapMinMs: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_GAP_MIN_MS, 180),
    trunkAiDisconnectToneGapMaxMs: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_GAP_MAX_MS, 1800),
    trunkAiDisconnectToneWindowMs: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_WINDOW_MS, 6000),
    trunkAiDisconnectToneFrequencyToleranceHz: toNumber(process.env.TRUNK_AI_DISCONNECT_TONE_FREQUENCY_TOLERANCE_HZ, 60),
    callAudioLanguage: process.env.CALL_AUDIO_LANGUAGE || "es",
    callRecordingEnabled: toBoolean(process.env.CALL_RECORDING_ENABLED, true),
    callRecordingTranscribe: toBoolean(process.env.CALL_RECORDING_TRANSCRIBE, true),
    callRecordingAnalyze: toBoolean(process.env.CALL_RECORDING_ANALYZE, true),
    callRecordingSampleRate: toNumber(process.env.CALL_RECORDING_SAMPLE_RATE, 16000),
    callRecordingEncodeMp3: toBoolean(process.env.CALL_RECORDING_ENCODE_MP3, true),
    callCallbackTimeoutMs: toNumber(process.env.CALL_CALLBACK_TIMEOUT_MS, 30000),
    maxAudioUploadMb: toNumber(process.env.MAX_AUDIO_UPLOAD_MB, 25),
    tmpDir: process.env.TMP_DIR || path.join(process.cwd(), "tmp"),
    audioUploadDir:
        process.env.AUDIO_UPLOAD_DIR || path.join(process.cwd(), "tmp", "uploads"),
    recordingOutputDir:
        process.env.RECORDING_OUTPUT_DIR || path.join(process.cwd(), "tmp", "recordings"),

    pbxAmiEnabled: toBoolean(process.env.PBX_AMI_ENABLED, false),
    pbxAmiHost: process.env.PBX_AMI_HOST || "127.0.0.1",
    pbxAmiPort: toNumber(process.env.PBX_AMI_PORT, 5038),
    pbxAmiUsername: process.env.PBX_AMI_USERNAME || "",
    pbxAmiPassword: process.env.PBX_AMI_PASSWORD || "",
    pbxAmiReconnect: toBoolean(process.env.PBX_AMI_RECONNECT, true),
    pbxAmiEventMask: process.env.PBX_AMI_EVENT_MASK || "on",
    pbxLogTrackedEvents: toBoolean(process.env.PBX_LOG_TRACKED_EVENTS, true),
    pbxLogRawEvents: toBoolean(process.env.PBX_LOG_RAW_EVENTS, false),
    pbxLogVerboseRawEvents: toBoolean(process.env.PBX_LOG_VERBOSE_RAW_EVENTS, false),
    pbxLogLaravelCallbacks: toBoolean(process.env.PBX_LOG_LARAVEL_CALLBACKS, true),
    pbxMaxEvents: toNumber(process.env.PBX_MAX_EVENTS, 300),
    pbxOriginateContext: process.env.PBX_ORIGINATE_CONTEXT || "from-internal",
    pbxOriginatePriority: toNumber(process.env.PBX_ORIGINATE_PRIORITY, 1),
    pbxOriginateTimeoutMs: toNumber(process.env.PBX_ORIGINATE_TIMEOUT_MS, 60000),
    pbxCallerIdPrefix: process.env.PBX_CALLER_ID_PREFIX || "Ariana",
    pbxDefaultCallerIdNumber: process.env.PBX_DEFAULT_CALLER_ID_NUMBER || "",
    pbxDirectTrunkEndpoint: process.env.PBX_DIRECT_TRUNK_ENDPOINT || "",
    pbxHangupCause: toNumber(process.env.PBX_HANGUP_CAUSE, 16),
    pbxAnswerMode: String(process.env.PBX_ANSWER_MODE || process.env.TRUNK_ANSWER_MODE || "auto").trim().toLowerCase() || "auto",
    trunkOutboundEnabled: toBoolean(process.env.TRUNK_OUTBOUND_ENABLED, false),
    trunkOutboundRetentionMs: toNumber(
        process.env.TRUNK_OUTBOUND_RETENTION_MS,
        3600000
    ),

    ariEnabled: toBoolean(
        process.env.ARI_ENABLED ||
            process.env.ASTERISK_ARI_ENABLED,
        false
    ),
    ariBaseUrl:
        process.env.ARI_BASE_URL ||
        process.env.ASTERISK_ARI_BASE_URL ||
        "http://127.0.0.1:8088",
    ariWsUrl:
        process.env.ARI_WS_URL ||
        process.env.ASTERISK_ARI_WS_URL ||
        "",
    ariUsername:
        process.env.ARI_USERNAME ||
        process.env.ASTERISK_ARI_USERNAME ||
        "",
    ariPassword:
        process.env.ARI_PASSWORD ||
        process.env.ASTERISK_ARI_PASSWORD ||
        "",
    ariAppName:
        process.env.ARI_APP_NAME ||
        process.env.ASTERISK_ARI_APP_NAME ||
        "ariana-trunk",
    ariReconnectMs: toNumber(process.env.ARI_RECONNECT_MS, 3000),
    ariRequestTimeoutMs: toNumber(process.env.ARI_REQUEST_TIMEOUT_MS, 15000),
    ariMaxEvents: toNumber(process.env.ARI_MAX_EVENTS, 300),
    ariLaravelEventsEnabled: toBoolean(
        process.env.ARI_LARAVEL_EVENTS_ENABLED,
        false
    ),
    ariAutoAnswer: toBoolean(process.env.ARI_AUTO_ANSWER, false),
    ariAutoBridge: toBoolean(process.env.ARI_AUTO_BRIDGE, false),
    ariAutoPlaybackMedia: process.env.ARI_AUTO_PLAYBACK_MEDIA || "",
    ariStasisRedirectEnabled: toBoolean(process.env.ARI_STASIS_REDIRECT_ENABLED, true),
    ariStasisContext: process.env.ARI_STASIS_CONTEXT || "ariana-ari",
    ariStasisExtension: process.env.ARI_STASIS_EXTENSION || "s",
    ariStasisPriority: toNumber(process.env.ARI_STASIS_PRIORITY, 1),
    ariStasisWaitMs: toNumber(process.env.ARI_STASIS_WAIT_MS, 5000),
    ariBridgeWaitMs: toNumber(process.env.ARI_BRIDGE_WAIT_MS, 10000),
    ariExternalMediaHost: process.env.ARI_EXTERNAL_MEDIA_HOST || "127.0.0.1",
    ariExternalMediaBindHost: process.env.ARI_EXTERNAL_MEDIA_BIND_HOST || "0.0.0.0",
    ariExternalMediaPortStart: toNumber(process.env.ARI_EXTERNAL_MEDIA_PORT_START, 46000),
    ariExternalMediaPortEnd: toNumber(process.env.ARI_EXTERNAL_MEDIA_PORT_END, 46100),
    ariExternalMediaFormat: process.env.ARI_EXTERNAL_MEDIA_FORMAT || "ulaw",
    ariExternalMediaPayloadType: toNumber(process.env.ARI_EXTERNAL_MEDIA_PAYLOAD_TYPE, 0),
    ariExternalMediaFrameMs: toNumber(process.env.ARI_EXTERNAL_MEDIA_FRAME_MS, 20),
    ariExternalMediaMaxQueueMs: toNumber(process.env.ARI_EXTERNAL_MEDIA_MAX_QUEUE_MS, 320),
    ariMediaOrphanWsTimeoutMs: toNumber(process.env.ARI_MEDIA_ORPHAN_WS_TIMEOUT_MS, 25000),
    ariMediaDisconnectTimeoutMs: toNumber(process.env.ARI_MEDIA_DISCONNECT_TIMEOUT_MS, 90000),
    ariMediaMaxCallDurationMs: toNumber(process.env.ARI_MEDIA_MAX_CALL_DURATION_MS, 2 * 60 * 60 * 1000),
    ariMediaAutoUnpauseDelayMs: toNumber(
        process.env.ARI_MEDIA_AUTO_UNPAUSE_DELAY_MS,
        nodeEnv === "test" ? 0 : 1500
    ),

    // Headless Asterisk SIP Media Bridge (Fase 4B.2 para PBX Asterisk < 16.6)
    sipBridgeEnabled: toBoolean(process.env.SIP_BRIDGE_ENABLED, false),
    sipBridgeAriBaseUrl: process.env.SIP_BRIDGE_ARI_BASE_URL || "http://asterisk-media-bridge:8088",
    sipBridgeAriUsername: process.env.SIP_BRIDGE_ARI_USERNAME || "ariana_bridge",
    sipBridgeAriPassword: process.env.SIP_BRIDGE_ARI_PASSWORD || "",
    sipBridgeAriAppName: process.env.SIP_BRIDGE_ARI_APP_NAME || "ariana-bridge",
    sipBridgeDialContext: process.env.SIP_BRIDGE_DIAL_CONTEXT || "ariana-sip-bridge",
    sipBridgeRtpHost: process.env.SIP_BRIDGE_RTP_HOST || "api",
    sipBridgeWaitMs: toNumber(process.env.SIP_BRIDGE_WAIT_MS, 7000),
};

module.exports = env;
