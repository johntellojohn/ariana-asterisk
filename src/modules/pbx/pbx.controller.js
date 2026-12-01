const env = require("../../config/env");
const pbxService = require("./pbx.service");

function resolveTenantMismatch(req) {
    const configured = String(env.laravelTenantDatabase || "").trim().toLowerCase();
    if (!configured) {
        return null;
    }

    const incoming = String(
        req.body?.tenant ||
        req.body?.tenant_database ||
        req.body?.tenantDatabase ||
        req.headers?.["x-tenant-database"] ||
        ""
    ).trim().toLowerCase();

    if (!incoming || incoming === configured) {
        return null;
    }

    return { configured, incoming };
}

function health(req, res) {
    res.json({
        ok: true,
        data: pbxService.getStatus(),
    });
}

function callEvents(req, res) {
    const events = pbxService.getCallEvents();

    res.json({
        ok: true,
        total: events.length,
        data: events,
    });
}

function callsSummary(req, res) {
    const calls = pbxService.getCallsSummary();

    res.json({
        ok: true,
        total: calls.length,
        data: calls,
    });
}

function showCall(req, res) {
    const call = pbxService.getCallByLinkedId(req.params.linkedid);

    if (!call) {
        return res.status(404).json({
            ok: false,
            message: "PBX call not found",
        });
    }

    return res.json({
        ok: true,
        data: call,
    });
}

function callDiagnostics(req, res) {
    const diagnostics = pbxService.getCallDiagnostics(req.params.linkedid);

    if (!diagnostics) {
        return res.status(404).json({
            ok: false,
            message: "PBX call not found",
        });
    }

    return res.json({
        ok: true,
        data: diagnostics,
    });
}

async function amiStatus(req, res, next) {
    try {
        const response = await pbxService.getAmiStatus();

        res.json({
            ok: true,
            data: response,
        });
    } catch (error) {
        next(error);
    }
}

async function hangupCall(req, res, next) {
    try {
        const response = await pbxService.hangupCall(
            req.params.linkedid,
            req.body.reason
        );

        res.json({
            ok: true,
            data: response,
        });
    } catch (error) {
        next(error);
    }
}

async function connectCallToExtension(req, res, next) {
    try {
        const response = await pbxService.connectCallToExtension(
            req.params.linkedid,
            req.body.extension,
            req.body.context
        );

        res.json({
            ok: true,
            data: response,
        });
    } catch (error) {
        next(error);
    }
}

async function originateExtension(req, res, next) {
    try {
        const response = await pbxService.originateExtension(
            req.body.fromExtension,
            req.body.toExtension
        );

        res.json({
            ok: true,
            data: response,
        });
    } catch (error) {
        next(error);
    }
}

async function originateExternal(req, res, next) {
    try {
        const response = await pbxService.originateExternal(
            req.body.fromExtension,
            req.body.phoneNumber
        );

        res.json({
            ok: true,
            data: response,
        });
    } catch (error) {
        next(error);
    }
}

async function originateDirect(req, res, next) {
    try {
        const response = await pbxService.originateDirect(
            req.body.phoneNumber,
            req.body.trunkEndpoint
        );

        res.json({
            ok: true,
            data: response,
        });
    } catch (error) {
        next(error);
    }
}

async function queuePause(req, res, next) {
    try {
        const mismatch = resolveTenantMismatch(req);
        if (mismatch) {
            console.warn("[pbx:queue] ignoring queue pause from foreign tenant", {
                extension: req.body.extension || null,
                incomingTenant: mismatch.incoming,
                configuredTenant: mismatch.configured,
            });
            return res.json({
                ok: true,
                skipped: true,
                reason: "tenant_mismatch",
                data: {
                    skipped: true,
                    reason: "tenant_mismatch",
                    configuredTenant: mismatch.configured,
                    incomingTenant: mismatch.incoming,
                },
            });
        }

        const response = await pbxService.pauseQueueMember({
            extension: req.body.extension,
            paused: req.body.paused !== false,
            reason: req.body.reason,
            queue: req.body.queue,
        });

        res.json({
            ok: true,
            data: response,
        });
    } catch (error) {
        next(error);
    }
}

async function queueStatus(req, res, next) {
    try {
        const queue = req.params.queue || req.query.queue;
        const response = await pbxService.getQueueStatus(queue);

        res.json({
            ok: true,
            data: response,
        });
    } catch (error) {
        next(error);
    }
}

async function syncQueuePresence(req, res, next) {
    try {
        const mismatch = resolveTenantMismatch(req);
        if (mismatch) {
            console.warn("[pbx:queue] ignoring sync-presence from foreign tenant", {
                incomingTenant: mismatch.incoming,
                configuredTenant: mismatch.configured,
            });
            return res.json({
                ok: true,
                skipped: true,
                reason: "tenant_mismatch",
                data: {
                    skipped: true,
                    reason: "tenant_mismatch",
                    configuredTenant: mismatch.configured,
                    incomingTenant: mismatch.incoming,
                },
            });
        }

        const response = await pbxService.syncQueuePresence({
            online_extensions: req.body.online_extensions || req.body.onlineExtensions,
            all_extensions: req.body.all_extensions || req.body.allExtensions,
            queue: req.body.queue,
        });

        res.json({
            ok: true,
            data: response,
        });
    } catch (error) {
        next(error);
    }
}

module.exports = {
    health,
    callEvents,
    callsSummary,
    showCall,
    callDiagnostics,
    amiStatus,
    hangupCall,
    connectCallToExtension,
    originateExtension,
    originateExternal,
    originateDirect,
    queuePause,
    syncQueuePresence,
    queueStatus,
};
