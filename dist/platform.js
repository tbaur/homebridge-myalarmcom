"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Homebridge dynamic platform: discovery, state, and lifecycle.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.MyAlarmComPlatform = void 0;
const alarmcom_signals_1 = require("./alarmcom-signals");
const client_1 = require("./api/client");
const event_stream_1 = require("./api/event-stream");
const session_manager_1 = require("./api/session-manager");
const collector_1 = require("./diagnostics/collector");
const reporter_1 = require("./diagnostics/reporter");
const awaiting_read_1 = require("./devices/awaiting-read");
const change_log_1 = require("./devices/change-log");
const partition_1 = require("./devices/partition");
const sensor_1 = require("./devices/sensor");
const errors_1 = require("./errors");
const settings_1 = require("./settings");
const events_1 = require("./types/events");
const discovery_retry_1 = require("./utils/discovery-retry");
const failure_log_level_1 = require("./utils/failure-log-level");
const logger_1 = require("./utils/logger");
const mappers_1 = require("./utils/mappers");
const retry_1 = require("./utils/retry");
const sanitizers_1 = require("./utils/sanitizers");
const validators_1 = require("./utils/validators");
const version_1 = require("./utils/version");
/**
 * Alarm.com's name for a device, or a fallback when it gave none.
 *
 * Only a non-empty string is a name. HomeKit refuses an empty one with an
 * exception, and on a new device that stopped startup for good.
 */
function nameOrFallback(description, fallback) {
    return typeof description === 'string' && description.trim() !== '' ? description : fallback;
}
/**
 * The saved context of a cached accessory, or an empty one when it cannot be read.
 *
 * Homebridge hands back whatever the cache file holds, and for an entry
 * without a context that is `undefined`. Reading a field of it threw, which
 * stopped startup for good.
 */
function contextOf(accessory) {
    const context = accessory.context;
    return typeof context === 'object' && context !== null ? context : {};
}
/**
 * Stand-in used when the configuration is unusable.
 *
 * The platform still constructs its logger and diagnostics so it can explain
 * itself, but it publishes nothing and starts no timers, so none of these
 * values is ever acted on. Credentials are empty rather than absent because
 * there is no sign-in to attempt.
 */
const DISABLED_CONFIG = {
    username: '',
    password: '',
    twoFactorAuthenticationId: '',
    pollIntervalSeconds: 0,
    authIntervalMinutes: 0,
    useEventStream: false,
    ignoredDeviceIds: new Set(),
    includeUnmonitoredSensors: false,
    allowSensorBypass: false,
    allowHomeKitArming: true,
    debug: false,
    diagnosticsInterval: 0,
    pagerdutySignals: false,
};
/**
 * Whether a sensor reading says what kind of device it is.
 *
 * One without a type cannot be published or declined, so it counts as unread:
 * read as "unsupported" it was unregistered along with its automations, and a
 * smoke detector among them could have its page cleared.
 */
function hasDeviceType(resource) {
    return typeof resource.attributes?.deviceType === 'number';
}
/** Homebridge platform exposing Alarm.com partitions and sensors. */
class MyAlarmComPlatform {
    Service;
    Characteristic;
    api;
    #rawLog;
    #log;
    #config;
    #diagnostics;
    #reporter;
    #partitionLog;
    /** Both `null` when the configuration is unusable, so nothing can sign in. */
    #client;
    #sessionManager;
    /** Absent unless `pagerdutySignals` is on. Nothing touches the store while it is absent. */
    #signals;
    #cachedAccessories = new Map();
    /**
     * Cached accessories changed during this discovery, written back in one call.
     *
     * Homebridge saves its whole accessory cache to disk on every update call,
     * so updating each device on its own wrote the file once per device, every
     * hour.
     */
    #pendingCacheWrites = new Set();
    #partitions = new Map();
    /** How many partitions Alarm.com lists for the system, ignored ones included. */
    #listedPartitionCount = 0;
    #sensors = new Map();
    /** One logger per sensor kind, reused rather than rebuilt per device. */
    #sensorLogs = new Map();
    /** Devices already reported as skipped, so an hourly rediscovery stays quiet. */
    #reportedSkips = new Set();
    /**
     * Devices the last discovery listed but Alarm.com returned no detail for.
     *
     * They have no handler, so later refreshes never read them. While any is
     * unread, the alarm or smoke signal for its class is not cleared: a panel
     * that has not been read is not known to be out of alarm.
     */
    #unreadPartitionIds = new Set();
    #unreadSensorIds = new Set();
    /**
     * A removal waiting for a later check to agree.
     *
     * See {@link #holdRemoval}. `null` when nothing is held.
     */
    #heldRemoval = null;
    /** Ids of the devices that removal is held for. */
    #heldIds = new Set();
    #eventStream = null;
    #pollTimer = null;
    #keepAliveTimer = null;
    #refreshTimer = null;
    /** Interrupts a pending initial-discovery backoff when Homebridge shuts down. */
    #startupRetryResolve = null;
    #pendingRefreshIds = new Set();
    /** The next follow-up read after a contact's push event, by device. */
    #followUpTimers = new Map();
    #systemId = null;
    #isShuttingDown = false;
    /**
     * Cancels in-flight network work at shutdown.
     *
     * Without it, clearing the timers only stopped *new* work: a request already
     * in flight ran to its own deadline — up to a minute for an arming command —
     * then its retries, then their backoff, all against a platform that was
     * supposed to be gone.
     */
    #abortController = new AbortController();
    /** Prevents stacked poll cycles when a refresh outlasts the poll interval. */
    #refreshAllInFlight = false;
    /** When the account was last re-enumerated, driving periodic rediscovery. */
    #lastDiscoveryAt = 0;
    /** Consecutive failures, for escalating a sustained outage and noting recovery. */
    #consecutiveFailures = 0;
    #hasWarnedAboutOutage = false;
    /** Last user-actionable failure reported loudly, so it is not repeated. */
    #lastReportedError = null;
    /**
     * When each published device was last read, by the time the read was sent.
     *
     * Per device, so one Alarm.com leaves out of an otherwise good answer goes
     * stale on its own. The send time, not the answer time, so a poll that fails
     * two intervals after the last good one finds that reading old enough.
     */
    #readAt = new Map();
    /**
     * Which sent read each device's shown reading came from, counted in the
     * order the reads went out.
     *
     * A poll and the read after a push or a command run side by side, and the
     * older one can be answered last. Shown then, it put a panel that had just
     * been disarmed back to armed until the next poll.
     */
    #readOrder = new Map();
    /** Reads sent so far, for {@link #readOrder}. */
    #sentReads = 0;
    /** Whether any published device is being shown to HomeKit as stale. */
    #isStateStale = false;
    /** Whether every published device went stale, so the log said connectivity was lost. */
    #isConnectivityLost = false;
    /** The PagerDuty startup line is once per process, including discovery retries. */
    #hasLoggedPagerDutySupport = false;
    constructor(log, config, api) {
        this.api = api;
        this.Service = api.hap.Service;
        this.Characteristic = api.hap.Characteristic;
        this.#rawLog = log;
        const { config: resolved, warnings, errors } = (0, validators_1.validateConfig)(config);
        this.#config = resolved ?? DISABLED_CONFIG;
        // Routed through the scoped logger rather than the raw Homebridge one so
        // the "every line is redacted" guarantee holds without exception. Config
        // messages quote user-supplied values, which is precisely where a
        // mistakenly pasted secret would surface.
        this.#log = (0, logger_1.createScopedLogger)(log, 'platform', this.#config.debug);
        this.#partitionLog = (0, logger_1.createScopedLogger)(log, 'partition', this.#config.debug);
        for (const warning of warnings) {
            this.#log.warn(warning);
        }
        for (const error of errors) {
            this.#log.error(error);
        }
        // Counters always accumulate; heartbeats are only emitted when
        // diagnosticsInterval > 0.
        this.#diagnostics = new collector_1.DiagnosticsCollector({
            pluginVersion: version_1.PLUGIN_VERSION,
            config: this.#config,
        });
        this.#reporter = new reporter_1.DiagnosticsReporter({
            collector: this.#diagnostics,
            readers: this.#buildDiagnosticsReaders(),
            log: (0, logger_1.createScopedLogger)(log, 'diagnostics', this.#config.debug),
            intervalMs: this.#config.diagnosticsInterval * settings_1.MS_PER_SECOND,
        });
        if (!resolved) {
            this.#log.error(`${settings_1.PLATFORM_NAME} is not starting because its configuration is unusable. `
                + 'Fix the problems above and restart Homebridge; the rest of your bridge is unaffected.');
            this.#client = null;
            this.#sessionManager = null;
            this.#signals = undefined;
            return;
        }
        this.#sessionManager = new session_manager_1.SessionManager({
            credentials: {
                username: resolved.username,
                password: resolved.password,
                twoFactorAuthenticationId: resolved.twoFactorAuthenticationId,
            },
            authIntervalMinutes: resolved.authIntervalMinutes,
            log: (0, logger_1.createScopedLogger)(log, 'auth', resolved.debug),
            onSessionEstablished: () => {
                this.#diagnostics.sessionLogin();
                this.#signals?.noteSignedIn();
            },
            signal: this.#abortController.signal,
        });
        this.#client = new client_1.AlarmComClient({
            sessionManager: this.#sessionManager,
            log: (0, logger_1.createScopedLogger)(log, 'api', resolved.debug),
            metrics: (sample) => this.#diagnostics.apiRequest(sample.durationMs, sample.isOk, sample.wasNetworked),
            onCircuitOpen: () => this.#diagnostics.breakerTrip(),
            onThrottle: () => this.#diagnostics.throttle(),
            onRetry: () => this.#diagnostics.retry(),
            signal: this.#abortController.signal,
        });
        this.#signals = resolved.pagerdutySignals ? this.#openSignals(api) : undefined;
        api.on('didFinishLaunching', () => {
            // Nothing in #start rejects today, but an unhandled rejection here would
            // terminate the bridge rather than log, so the guarantee is enforced
            // rather than assumed.
            this.#start().catch((error) => this.#reportFailure('Startup failed', error));
        });
        api.on('shutdown', () => this.#shutdown());
    }
    /**
     * The API client, used by accessories to issue commands.
     *
     * Only reachable once the configuration is usable: an unusable one publishes
     * no accessories, so there is nothing to call this.
     */
    get client() {
        if (!this.#client) {
            throw new errors_1.ConfigurationError(`${settings_1.PLATFORM_NAME} has no usable configuration`);
        }
        return this.#client;
    }
    /**
     * Whether an arming command may bypass sensors that are open.
     *
     * Exposed as a single flag rather than the whole configuration so an
     * accessory cannot quietly grow a dependency on unrelated settings.
     */
    get isSensorBypassAllowed() {
        return this.#config.allowSensorBypass;
    }
    /**
     * Whether HomeKit may arm or disarm the panel.
     *
     * On by default. Exposed as a single flag so an accessory cannot grow a
     * dependency on unrelated settings. HomeKit has no PIN prompt; turning this
     * off leaves the tile as a display of the panel's state.
     */
    get isHomeKitArmingAllowed() {
        return this.#config.allowHomeKitArming;
    }
    /**
     * Contacts standing open, which a panel will not arm over unless they are
     * bypassed.
     *
     * Empty unless the account has exactly one partition, counting any left out
     * of HomeKit by `ignoredDeviceIds`. Alarm.com reports sensors per system, not
     * per partition, so with several partitions there is no way to tell whether
     * an open door belongs to the one being armed, and refusing on that basis
     * would block an arm the panel would have accepted. Counting only the
     * partitions in HomeKit let a door on an ignored partition block the arm.
     *
     * Sorted so a message naming several of them reads the same way twice.
     */
    listOpenContacts() {
        if (this.#listedPartitionCount !== 1 || this.#partitions.size !== 1) {
            return [];
        }
        // A contact showing a pushed close while Alarm.com still reads it open is
        // listed as disputed: not refused over, but named if an arm bypasses it.
        return [...this.#sensors.values()]
            .filter((sensor) => sensor.isOpenContact || sensor.isHeldOpen)
            .map((sensor) => ({
            name: sensor.name,
            isBypassed: sensor.isBypassed,
            isDisputed: sensor.isReadingDisputed || !sensor.isOpenContact,
        }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }
    /** Homebridge replays cached accessories here on startup. */
    configureAccessory(accessory) {
        this.#cachedAccessories.set(accessory.UUID, accessory);
        // Homebridge publishes it right away with the values saved at shutdown.
        // Until discovery reads the device, those are not known to be current.
        (0, awaiting_read_1.refuseUntilFirstRead)(this, accessory, this.#log);
    }
    async #start() {
        const sessionManager = this.#sessionManager;
        if (!sessionManager) {
            return;
        }
        // Before the first request, so the line is still there when sign-in fails.
        // Discovery retries stay inside #awaitInitialDiscovery and do not log again.
        this.#logPagerDutySupport();
        this.#signals?.start();
        if (!(await this.#awaitInitialDiscovery())) {
            // INFO start waits until Ready so it is not a wall of zeros. A permanent
            // boot failure still gets a debug snapshot (config echo) when diagnostics
            // and debug logging are both on.
            this.#reporter.noteBootFailure();
            return;
        }
        if (this.#isShuttingDown) {
            return;
        }
        this.#startPolling();
        this.#startKeepAlive(sessionManager);
        if (this.#config.useEventStream) {
            // Await the first handshake, and the quick retries when no server
            // answered it, so "connected" (or the failure) lands before Ready.
            // Later reconnects are runtime events and may log after.
            await this.#startEventStream();
        }
        if (this.#isShuttingDown) {
            // Shutdown won the race with a slow stream handshake; tear down anything
            // startEventStream may have installed after #shutdown ran.
            this.#eventStream?.stop();
            this.#eventStream = null;
            return;
        }
        this.#log.info('Platform Ready');
        // After Ready: devices and stream state are real, so the start line is useful.
        this.#reporter.start();
    }
    /**
     * Discover devices, retrying transient failures until success or shutdown.
     *
     * Without this, a network blip at boot left the platform idle with no Ready,
     * no polling, and — for retryable errors — only a debug log.
     */
    async #awaitInitialDiscovery() {
        let attempt = 0;
        for (;;) {
            if (this.#isShuttingDown) {
                return false;
            }
            try {
                await this.#discover({ reason: 'startup' });
                this.#evaluateStaleness();
                return true;
            }
            catch (error) {
                // Re-checked here, not only at the top of the loop. Shutdown aborts the
                // in-flight discovery, which surfaces as a retryable error — so without
                // this the log ended with "Retrying in 5s" immediately before never
                // retrying.
                if (this.#isShuttingDown) {
                    return false;
                }
                this.#noteSignalFailure(error);
                const detail = (0, sanitizers_1.sanitizeError)(error);
                const delayMs = (0, discovery_retry_1.initialDiscoveryRetryDelayMs)(error, attempt + 1);
                if (delayMs === null) {
                    this.#log.error(`Initial discovery failed and will not be retried: ${detail}. `
                        + 'Correct the problem and restart Homebridge.');
                    // Nothing will read these again in this process. A device read before
                    // the failure would otherwise show that one reading, with no fault,
                    // for as long as Homebridge runs.
                    this.#isStateStale = true;
                    this.#isConnectivityLost = true;
                    this.#setAccessoriesStale();
                    return false;
                }
                // A partial discovery can leave handlers behind; they age like any other.
                this.#evaluateStaleness();
                attempt++;
                this.#log.warn(`Initial discovery failed: ${detail}. Retrying in ${Math.round(delayMs / settings_1.MS_PER_SECOND)}s.`);
                if (!(await this.#sleepUnlessShuttingDown(delayMs))) {
                    return false;
                }
            }
        }
    }
    /** Backoff wait that resolves early (as false) when {@link #shutdown} runs. */
    #sleepUnlessShuttingDown(ms) {
        if (this.#isShuttingDown) {
            return Promise.resolve(false);
        }
        return new Promise((resolve) => {
            let isSettled = false;
            const finish = (hasContinued) => {
                if (isSettled) {
                    return;
                }
                isSettled = true;
                this.#startupRetryResolve = null;
                resolve(hasContinued);
            };
            this.#startupRetryResolve = () => finish(false);
            // The shared sleep helper cancels on abort and unrefs its timer, so a
            // five-minute discovery backoff cannot hold the process open at shutdown.
            (0, retry_1.sleep)(ms, this.#abortController.signal)
                .then(() => finish(!this.#isShuttingDown))
                .catch(() => finish(false));
        });
    }
    /**
     * Enumerate the account's devices and publish them to HomeKit.
     *
     * @param options.reason - `startup` logs the inventory at info; `periodic`
     *   is the hourly re-check for panel add/remove and stays at debug unless a
     *   later sync step itself logs an add/remove.
     */
    async #discover(options) {
        // Stamped before the work, not after. Recording only successful runs meant
        // a failing rediscovery was still due on the very next poll, so an account
        // that could not be enumerated was re-enumerated every interval instead of
        // hourly. That is the traffic pattern Alarm.com locks accounts for, and it
        // also displaced the ordinary refresh, so HomeKit went stale as well.
        this.#lastDiscoveryAt = Date.now();
        const { reason, signal } = options;
        this.#systemId ??= await this.client.getSystemId(signal);
        const listed = await this.client.getSystemDevices(this.#systemId, signal);
        this.#logInventory(listed, reason);
        const devices = this.#holdRemoval(listed);
        this.#listedPartitionCount = devices.partitionIds.length;
        // Pruned as soon as the authoritative list is in hand, before the detail
        // reads that can still fail. Leaving it to the end meant a failure part
        // way through discarded what was already known, and a device deleted at
        // the panel went on being polled until a whole interval later.
        this.#reconcileKnownDevices(devices);
        // Unregister HomeKit accessories for devices deleted at the panel (and for
        // explicitly ignored IDs) immediately, so a later detail-read failure
        // cannot leave ghosts until the next hourly rediscovery.
        const requestedPartitionIds = this.#withoutIgnored(devices.partitionIds);
        const requestedSensorIds = this.#withoutIgnored(devices.sensorIds);
        // The ignored set is passed so the removal says *why*. Without it these
        // accessories were withdrawn as "no longer on the account", which is untrue
        // for a device the user asked the plugin to skip and sends them looking at
        // their panel for a fault that is not there.
        this.#removeStaleAccessories(new Set([...requestedPartitionIds, ...requestedSensorIds]), this.#config.ignoredDeviceIds);
        // Alarm.com answered, and there is nothing to read. Without this an
        // account with every device ignored never counts as reached, and the
        // outage signal pages minutes after every launch.
        if (requestedPartitionIds.length === 0 && requestedSensorIds.length === 0) {
            this.#signals?.noteReached();
        }
        await this.#publishDevices(requestedPartitionIds, requestedSensorIds, reason, signal);
    }
    /**
     * Keep devices that have gone missing from Alarm.com's list, until a check at
     * least {@link REMOVAL_CONFIRM_MS} later agrees.
     *
     * A list that leaves a device out can be a partial answer, and removing the
     * device loses every room, name and automation bound to it. That is as true
     * of one device as of several, and the one can be the panel itself. Held
     * devices are treated as still listed: they keep being read, so if they are
     * really gone they show "No Response" once their last reading is too old,
     * and the alarm and smoke signals are not cleared on their behalf.
     *
     * @returns The list to act on: Alarm.com's, plus any devices being held.
     */
    #holdRemoval(devices) {
        const listed = new Set([...devices.partitionIds, ...devices.sensorIds]);
        const leaving = [...this.#cachedAccessories.values()]
            .map(contextOf)
            .filter((context) => (context.deviceId !== undefined
            && !listed.has(context.deviceId)
            && !this.#config.ignoredDeviceIds.has(context.deviceId)));
        this.#heldIds = new Set();
        if (leaving.length === 0) {
            this.#heldRemoval = null;
            return devices;
        }
        const signature = leaving.map((context) => context.deviceId).sort().join(',');
        const now = Date.now();
        if (this.#heldRemoval?.signature === signature && now - this.#heldRemoval.firstSeenAt >= settings_1.REMOVAL_CONFIRM_MS) {
            this.#heldRemoval = null;
            return devices;
        }
        if (this.#heldRemoval?.signature !== signature) {
            this.#heldRemoval = { signature, firstSeenAt: now };
            const names = leaving.map((context) => `"${context.displayName ?? context.deviceId}"`).sort().join(', ');
            this.#log.warn(`Alarm.com no longer lists ${leaving.length} device(s) in HomeKit: ${names}. `
                + `Keeping their accessories until a check at least ${Math.round(settings_1.REMOVAL_CONFIRM_MS / settings_1.MS_PER_MINUTE)} minutes later agrees.`);
        }
        this.#heldIds = new Set(leaving.map((context) => context.deviceId));
        return {
            partitionIds: [
                ...devices.partitionIds,
                ...leaving.filter((context) => context.kind === 'partition').map((context) => context.deviceId),
            ],
            sensorIds: [
                ...devices.sensorIds,
                ...leaving.filter((context) => context.kind !== 'partition').map((context) => context.deviceId),
            ],
        };
    }
    /**
     * Read devices, those that removal is held for in a request of their own.
     *
     * They are probably gone. If Alarm.com refuses a request that names a device
     * it no longer has, one deleted sensor would otherwise leave every other one,
     * and the panel, without a reading.
     */
    async #readApart(ids, read, signal) {
        const resources = await read(ids.filter((id) => !this.#heldIds.has(id)));
        const heldIds = ids.filter((id) => this.#heldIds.has(id));
        if (heldIds.length === 0) {
            return resources;
        }
        try {
            return [...resources, ...await read(heldIds)];
        }
        catch (error) {
            if (signal?.aborted) {
                throw error;
            }
            this.#log.debug(`Could not read ${heldIds.length} device(s) that Alarm.com no longer lists: ${(0, sanitizers_1.sanitizeError)(error)}`);
            return resources;
        }
    }
    #withoutIgnored(deviceIds) {
        return deviceIds.filter((id) => !this.#config.ignoredDeviceIds.has(id));
    }
    #logInventory(devices, reason) {
        const inventory = `${devices.partitionIds.length} partition(s) and ${devices.sensorIds.length} sensor(s)`;
        if (reason === 'startup') {
            this.#log.info(`Discovered ${inventory}`);
            return;
        }
        // Routine hourly re-enumeration; real add/remove still logs at info via
        // Adding… / Removing… below.
        this.#log.debug(`Rediscovering devices to detect panel add/remove changes: ${inventory}`);
    }
    /**
     * Read device detail and sync each device into HomeKit.
     *
     * A device whose detail read came back empty is kept, not unregistered.
     * Inferring "gone" from "no handler" meant a partial response on the very
     * first discovery deleted accessories that were still on the account, and
     * unregistering is not cosmetic — HomeKit loses the room, the name, and
     * every automation bound to that accessory.
     */
    async #publishDevices(partitionIds, sensorIds, reason, signal) {
        const readPartitions = new Set();
        const readSensors = new Set();
        /** Read successfully but deliberately not published, by policy. */
        const skipped = new Set();
        let reached = false;
        const { sent, onSend } = this.#startRead();
        try {
            for (const partition of await this.#readApart(partitionIds, (ids) => this.client.getPartitions(ids, signal, onSend), signal)) {
                readPartitions.add(partition.id);
                this.#applyRead(partition.id, sent, () => this.#syncPartition(partition));
            }
            reached = partitionIds.length > 0;
            for (const sensor of await this.#readApart(sensorIds, (ids) => this.client.getSensors(ids, signal, onSend), signal)) {
                if (!hasDeviceType(sensor) || this.#isCachedWithUnknownType(sensor)) {
                    continue;
                }
                readSensors.add(sensor.id);
                this.#applyRead(sensor.id, sent, () => {
                    if (!this.#syncSensor(sensor, reason)) {
                        skipped.add(sensor.id);
                    }
                });
            }
            reached ||= sensorIds.length > 0;
        }
        finally {
            this.#flushCacheWrites();
            this.#unreadPartitionIds = new Set(partitionIds.filter((id) => !readPartitions.has(id)));
            this.#unreadSensorIds = new Set(sensorIds.filter((id) => !readSensors.has(id)));
            this.#recordDeviceSignals({
                partitionIds,
                readPartitions,
                sensorIds,
                readSensors,
                reached,
            });
        }
        const read = new Set([...readPartitions, ...readSensors]);
        const unreadable = [...partitionIds, ...sensorIds].filter((id) => !read.has(id));
        if (unreadable.length > 0) {
            this.#log.warn(`Alarm.com returned no detail for ${unreadable.length} device(s); keeping their HomeKit accessories until it does.`);
        }
        // Prune devices that were read but deliberately not published, keeping the
        // unreadable ones. `skipped` is passed separately so the removal line can
        // say *why* — "no longer on the account" is false for a device the plugin
        // simply declined to publish.
        this.#removeStaleAccessories(new Set([...this.#partitions.keys(), ...this.#sensors.keys(), ...unreadable]), skipped);
    }
    /** A read about to be sent, and what to call with the ids of each request. */
    #startRead() {
        const sent = { startedAt: Date.now(), orders: new Map() };
        const onSend = (ids) => {
            const order = ++this.#sentReads;
            for (const id of ids) {
                sent.orders.set(id, order);
            }
        };
        return { sent, onSend };
    }
    /** Show what a read found for a device, unless a read sent later has already been shown. */
    #applyRead(deviceId, read, show) {
        const order = read.orders.get(deviceId) ?? 0;
        if (order < (this.#readOrder.get(deviceId) ?? 0)) {
            this.#log.debug(`Dropping an answer for ${deviceId} that a newer read has overtaken`);
            return;
        }
        this.#readOrder.set(deviceId, order);
        this.#readAt.set(deviceId, read.startedAt);
        show();
    }
    /**
     * Whether a sensor from the cache came back with a type this plugin does not
     * know, before it was read once in this run. Its accessory is kept like one
     * without any detail, because one odd reading after a restart would otherwise
     * cost it its room, name and automations.
     */
    #isCachedWithUnknownType(sensor) {
        return (0, mappers_1.toSensorServiceKind)(sensor.attributes.deviceType) === undefined
            && !this.#sensors.has(sensor.id)
            && this.#cachedAccessories.has(this.#uuidOf(sensor.id));
    }
    /** Write back every cached accessory this discovery changed, in one call. */
    #flushCacheWrites() {
        if (this.#pendingCacheWrites.size === 0) {
            return;
        }
        const accessories = [...this.#pendingCacheWrites];
        this.#pendingCacheWrites.clear();
        this.api.updatePlatformAccessories(accessories);
    }
    /** The accessory UUID for a device, which never changes for the same device. */
    #uuidOf(deviceId) {
        return this.api.hap.uuid.generate(`${settings_1.UUID_PREFIX}${deviceId}`);
    }
    /** Find or create the accessory for a device, restoring from cache if present. */
    #resolveAccessory(deviceId, displayName, context) {
        const uuid = this.#uuidOf(deviceId);
        const cached = this.#cachedAccessories.get(uuid);
        if (cached) {
            cached.context = { ...contextOf(cached), ...context };
            this.#pendingCacheWrites.add(cached);
            return { accessory: cached, isNew: false };
        }
        const accessory = new this.api.platformAccessory(displayName, uuid);
        accessory.context = context;
        this.#cachedAccessories.set(uuid, accessory);
        return { accessory, isNew: true };
    }
    /** Populate the standard AccessoryInformation service. */
    #applyAccessoryInformation(accessory, deviceId, model) {
        const service = accessory.getService(this.Service.AccessoryInformation)
            ?? accessory.addService(this.Service.AccessoryInformation);
        service
            .setCharacteristic(this.Characteristic.Manufacturer, settings_1.MANUFACTURER)
            .setCharacteristic(this.Characteristic.Model, model)
            .setCharacteristic(this.Characteristic.SerialNumber, deviceId);
    }
    #syncPartition(resource) {
        const deviceId = resource.id;
        const displayName = nameOrFallback(resource.attributes.description, `Partition ${String(resource.attributes.partitionId ?? resource.id)}`);
        const { accessory, isNew } = this.#resolveAccessory(deviceId, displayName, {
            deviceId,
            kind: 'partition',
            displayName,
        });
        this.#applyAccessoryInformation(accessory, deviceId, 'Security Panel');
        let handler = this.#partitions.get(deviceId);
        if (!handler) {
            handler = new partition_1.PartitionAccessory(this, accessory, this.#partitionLog);
            this.#partitions.set(deviceId, handler);
        }
        if (isNew) {
            this.#log.info(`Adding security system "${displayName}" (${deviceId})`);
            this.api.registerPlatformAccessories(settings_1.PLUGIN_NAME, settings_1.PLATFORM_NAME, [accessory]);
        }
        handler.updateName(displayName);
        handler.update(resource);
    }
    /**
     * Publish one sensor, or decline to.
     *
     * @returns Whether it was published. A `false` return is a policy decision,
     *   not a failure.
     */
    #syncSensor(resource, reason) {
        const deviceId = resource.id;
        const attributes = resource.attributes;
        const kind = (0, mappers_1.toSensorServiceKind)(attributes.deviceType);
        // Responses are parsed without runtime validation, so an absent or renamed
        // `description` arrives as undefined. HAP rejects an accessory with no
        // name, and on first discovery that throw is what ends startup.
        const displayName = nameOrFallback(attributes.description, `Sensor ${deviceId}`);
        // Announced on the first discovery that sees it, then quiet. Discovery runs
        // hourly, and a panel commonly carries several unsupported or unmonitored
        // devices, so an unconditional info line was a permanent hourly drip about
        // a decision that never changes.
        const announce = (message) => {
            if (reason === 'startup' || !this.#reportedSkips.has(deviceId)) {
                this.#reportedSkips.add(deviceId);
                this.#log.info(message);
            }
            else {
                this.#log.debug(message);
            }
        };
        // A device already in HomeKit keeps its tile, which shows "No Response"
        // while the type is unknown, just as an ordinary poll leaves it. Removing it
        // over one odd reading would lose its room, name and automations.
        const published = this.#sensors.get(deviceId);
        if (!kind && published) {
            published.update(resource);
            return true;
        }
        if (!kind) {
            announce(`Skipping "${displayName}" (${deviceId}): Alarm.com device type ${String(attributes.deviceType)} is not supported yet.`);
            return false;
        }
        if (attributes.isMonitoringEnabled === false && !this.#config.includeUnmonitoredSensors) {
            announce(`Skipping "${displayName}" (${deviceId}): Alarm.com reports monitoring is disabled. Set "includeUnmonitoredSensors" to expose it anyway.`);
            // Drop a previously published handler so post-sync stale removal can
            // unregister the HomeKit accessory on a live rediscovery.
            this.#forgetSensor(deviceId);
            return false;
        }
        this.#reportedSkips.delete(deviceId);
        const { accessory, isNew } = this.#resolveAccessory(deviceId, displayName, {
            deviceId,
            kind,
            displayName,
        });
        this.#applyAccessoryInformation(accessory, deviceId, attributes.manufacturer ?? `${kind} sensor`);
        let handler = this.#sensors.get(deviceId);
        if (!handler) {
            handler = new sensor_1.SensorAccessory(this, accessory, kind, this.#sensorLog(kind));
            this.#sensors.set(deviceId, handler);
        }
        if (isNew) {
            this.#log.info(`Adding ${kind} sensor "${displayName}" (${deviceId})`);
            this.api.registerPlatformAccessories(settings_1.PLUGIN_NAME, settings_1.PLATFORM_NAME, [accessory]);
        }
        handler.updateName(displayName);
        handler.update(resource);
        return true;
    }
    #sensorLog(kind) {
        const existing = this.#sensorLogs.get(kind);
        if (existing) {
            return existing;
        }
        const created = (0, logger_1.createScopedLogger)(this.#rawLog, kind, this.#config.debug);
        this.#sensorLogs.set(kind, created);
        return created;
    }
    /** Stop tracking a sensor and cancel any timer it owns. */
    #forgetSensor(deviceId) {
        this.#sensors.get(deviceId)?.dispose();
        this.#sensors.delete(deviceId);
    }
    /**
     * Forget handlers for devices the account no longer reports.
     *
     * Without this the handler maps only ever grow, so a deleted device would
     * still be polled forever and would still look "live" to stale-accessory
     * removal, which is what kept it visible in HomeKit.
     */
    #reconcileKnownDevices(devices) {
        const reported = new Set([...devices.partitionIds, ...devices.sensorIds]);
        for (const deviceId of [...this.#partitions.keys()]) {
            if (!reported.has(deviceId)) {
                this.#partitions.delete(deviceId);
            }
        }
        for (const deviceId of [...this.#sensors.keys()]) {
            if (!reported.has(deviceId)) {
                this.#forgetSensor(deviceId);
            }
        }
    }
    /**
     * Unregister accessories the plugin is no longer publishing.
     *
     * @param skippedIds Devices still on the account that this plugin declined to
     *   publish. They are removed too, but saying "no longer on the account" about
     *   them would be untrue and would send the user looking at their panel.
     *
     * An accessory is matched by its UUID, which is made from the device id. One
     * whose saved context had lost that id was removed as if its device had left.
     */
    #removeStaleAccessories(liveIds, skippedIds = new Set()) {
        const liveUuids = new Set([...liveIds].map((id) => this.#uuidOf(id)));
        for (const [uuid, accessory] of this.#cachedAccessories) {
            if (liveUuids.has(uuid)) {
                continue;
            }
            const deviceId = contextOf(accessory).deviceId;
            const reason = deviceId !== undefined && skippedIds.has(deviceId)
                ? 'which this plugin is not publishing'
                : 'which is no longer on the account';
            this.#log.info(`Removing "${accessory.displayName}", ${reason}`);
            this.api.unregisterPlatformAccessories(settings_1.PLUGIN_NAME, settings_1.PLATFORM_NAME, [accessory]);
            this.#cachedAccessories.delete(uuid);
        }
    }
    #startPolling() {
        if (this.#isShuttingDown || this.#pollTimer) {
            return;
        }
        const intervalMs = this.#config.pollIntervalSeconds * settings_1.MS_PER_SECOND;
        this.#pollTimer = setInterval(() => {
            void this.#refreshAll();
        }, intervalMs);
        // Unref'd like every other timer here: they are cleared on shutdown, but if
        // that event never arrives an interval is what keeps a child bridge alive
        // looking like a hang.
        this.#pollTimer.unref?.();
        this.#log.debug(`Polling Alarm.com every ${this.#config.pollIntervalSeconds}s`);
    }
    /**
     * Keep the session warm rather than letting it lapse into a fresh login.
     *
     * Signing in is the request Alarm.com polices hardest, so a periodic
     * keep-alive is the cheaper and safer way to stay authenticated.
     */
    #startKeepAlive(sessionManager) {
        if (this.#isShuttingDown || this.#keepAliveTimer) {
            return;
        }
        this.#keepAliveTimer = setInterval(() => {
            sessionManager.touch()
                .then((isAlive) => {
                if (!isAlive) {
                    this.#log.debug('Session keep-alive did not confirm a live session');
                }
            })
                .catch((error) => {
                this.#log.debug(`Session keep-alive tick failed: ${(0, sanitizers_1.sanitizeError)(error)}`);
            });
        }, settings_1.KEEPALIVE_INTERVAL_MS);
        this.#keepAliveTimer.unref?.();
    }
    async #startEventStream() {
        if (this.#isShuttingDown) {
            return;
        }
        this.#eventStream = new event_stream_1.EventStream({
            log: (0, logger_1.createScopedLogger)(this.#rawLog, 'events', this.#config.debug),
            requestToken: (request) => this.client.getEventStreamToken(request),
            onDeviceEvent: (deviceId, event) => this.#handleDeviceEvent(deviceId, event),
            onUnavailable: () => {
                this.#log.debug('Continuing with polling only; HomeKit updates will be slower.');
            },
            onReconnect: () => this.#diagnostics.wsReconnect(),
            // Counted, not logged. The stream itself reports recovery at info in words
            // that mean something to a user; a second "recovery recorded" line here
            // said nothing while making the failure/recovery pair look mismatched.
            onRecovered: () => this.#diagnostics.wsReconnect(),
        });
        await this.#eventStream.start();
    }
    /**
     * Act on a pushed event.
     *
     * Where the event unambiguously implies a state, that state is published
     * immediately so a door opened and shut inside the refresh window still
     * registers in HomeKit. The re-read is always scheduled regardless and is
     * authoritative once it agrees, or once `PUSH_CONFIRM_WINDOW_MS` has
     * passed, so an immediate value that turns out to be wrong cannot persist.
     */
    #handleDeviceEvent(deviceId, event) {
        // A bypass changes no state: an arm-stay bypasses an open window and the
        // window stays open. So it labels no change, and it leaves an earlier push
        // and that push's follow-up reads as they were. Ending the push let a read
        // that had not caught up show an open window as closed until the next
        // poll. Restarting the reads did the same by moving the read that lands
        // just after the window past the grace.
        if ((0, events_1.isBypassEvent)(event)) {
            this.#diagnostics.externalChange();
            this.requestDeviceRefresh(deviceId);
            return;
        }
        const sensor = this.#sensors.get(deviceId);
        const hint = (0, events_1.readSensorEventHint)(event, sensor?.kind);
        // Before the state is applied, so the change line it logs names the push.
        // A decoded event names only the states it describes, so the push cannot
        // label a change that it did not describe.
        const deliveryMs = (0, change_log_1.measureDelivery)(event.EventDateUtc, Date.now());
        sensor?.notePush(deliveryMs, hint);
        this.#partitions.get(deviceId)?.notePush(deliveryMs);
        if (hint && sensor) {
            sensor.applyImmediateState(hint.isTriggered, hint.isTransient);
        }
        else if (sensor?.hasUnconfirmedPush === true) {
            // A frame that cannot be decoded may mean the state changed again, so
            // the read that follows decides instead of the earlier push.
            sensor.dropPushedState();
        }
        this.#diagnostics.externalChange();
        this.requestDeviceRefresh(deviceId);
        if (sensor?.hasUnconfirmedPush === true) {
            this.#scheduleFollowUpRead(deviceId, 0);
        }
    }
    /**
     * Read a contact again after its push event until Alarm.com's API agrees.
     *
     * The API lags the event stream, so the read right after an event can still
     * report the old state. The sensor holds the pushed state against such reads
     * for a while; these reads are what let it confirm the event, or give up on
     * it, without waiting for the next poll. A new event for the device starts
     * the schedule again, except a bypass frame, which changes no state.
     */
    #scheduleFollowUpRead(deviceId, attempt) {
        const existing = this.#followUpTimers.get(deviceId);
        if (existing) {
            clearTimeout(existing);
            this.#followUpTimers.delete(deviceId);
        }
        const delayMs = settings_1.PUSH_FOLLOW_UP_DELAYS_MS[attempt];
        if (delayMs === undefined || this.#isShuttingDown) {
            return;
        }
        const timer = setTimeout(() => {
            this.#followUpTimers.delete(deviceId);
            if (this.#sensors.get(deviceId)?.hasUnconfirmedPush !== true) {
                return;
            }
            this.requestDeviceRefresh(deviceId);
            this.#scheduleFollowUpRead(deviceId, attempt + 1);
        }, delayMs);
        timer.unref?.();
        this.#followUpTimers.set(deviceId, timer);
    }
    /** Record a HomeKit-originated arming command for diagnostics. */
    recordCommand() {
        this.#diagnostics.command();
    }
    /**
     * Schedule a targeted refresh of one device.
     *
     * Calls are coalesced over a short window because a single physical action
     * (a door opening) often produces several stream frames.
     */
    requestDeviceRefresh(deviceId) {
        // Unlike the timer starters, this is reachable from outside: a HomeKit
        // write or a stream frame delivered mid-teardown would otherwise re-arm a
        // timer that #shutdown had just cleared, and run a network refresh against
        // a platform that is supposed to be gone.
        if (this.#isShuttingDown) {
            return;
        }
        this.#pendingRefreshIds.add(deviceId);
        if (this.#refreshTimer) {
            return;
        }
        this.#refreshTimer = setTimeout(() => {
            this.#refreshTimer = null;
            const ids = [...this.#pendingRefreshIds];
            this.#pendingRefreshIds.clear();
            this.#refreshDevices(ids)
                // Recovery is noted wherever it happens, not only on the poll cycle: an
                // event-driven refresh proves Alarm.com is reachable just as well. But
                // only when it actually read something — a frame for an ignored or
                // unsupported device issues no request at all, and reporting that as
                // "reachable again" told the user the opposite of the truth during an
                // API outage that the stream had survived.
                .then((refreshed) => {
                if (refreshed > 0) {
                    this.#reportSuccess();
                }
            })
                .catch((error) => {
                this.#reportFailure(`Targeted refresh of ${ids.length} device(s) failed`, error);
            })
                // A read here clears that device's staleness at once, rather than
                // leaving it "No Response" until the next poll.
                .finally(() => this.#evaluateStaleness());
        }, settings_1.REFRESH_DEBOUNCE_MS);
        this.#refreshTimer.unref?.();
    }
    /**
     * Re-read a specific set of devices and push their state to HomeKit.
     *
     * @returns How many devices a request was issued for, counted before
     *   Alarm.com answers. Zero means no request was made, which matters because
     *   the caller must not read that as evidence that Alarm.com is reachable.
     */
    async #refreshDevices(deviceIds, signal) {
        const partitionIds = [];
        const sensorIds = [];
        for (const id of deviceIds) {
            if (this.#partitions.has(id)) {
                partitionIds.push(id);
            }
            else if (this.#sensors.has(id)) {
                sensorIds.push(id);
            }
        }
        if (partitionIds.length === 0 && sensorIds.length === 0) {
            return 0;
        }
        const readPartitions = new Set();
        const readSensors = new Set();
        let reached = false;
        const { sent, onSend } = this.#startRead();
        try {
            for (const resource of await this.#readApart(partitionIds, (ids) => this.client.getPartitions(ids, signal, onSend), signal)) {
                readPartitions.add(resource.id);
                this.#applyRead(resource.id, sent, () => this.#partitions.get(resource.id)?.update(resource));
            }
            reached = partitionIds.length > 0;
            for (const resource of await this.#readApart(sensorIds, (ids) => this.client.getSensors(ids, signal, onSend), signal)) {
                if (!hasDeviceType(resource)) {
                    continue;
                }
                readSensors.add(resource.id);
                this.#applyRead(resource.id, sent, () => this.#sensors.get(resource.id)?.update(resource));
            }
            reached ||= sensorIds.length > 0;
        }
        finally {
            this.#recordDeviceSignals({
                partitionIds,
                readPartitions,
                sensorIds,
                readSensors,
                reached,
            });
        }
        return partitionIds.length + sensorIds.length;
    }
    /**
     * Re-read every known device, occasionally re-enumerating the account.
     *
     * Refreshing only the devices already known cannot notice one being added or
     * deleted at the panel, so those changes would sit unreflected in HomeKit
     * until Homebridge restarted. Re-enumerating is a heavier call, so it runs on
     * its own slower cadence rather than on every poll.
     */
    async #refreshAll() {
        if (this.#isShuttingDown || this.#refreshAllInFlight) {
            return;
        }
        this.#refreshAllInFlight = true;
        const isRediscoveryDue = Date.now() - this.#lastDiscoveryAt >= settings_1.REDISCOVERY_INTERVAL_MS;
        const started = Date.now();
        let devicesRefreshed = 0;
        let didFail = false;
        try {
            devicesRefreshed = await this.#withCycleDeadline((signal) => this.#runRefreshCycle(isRediscoveryDue, signal));
            if (devicesRefreshed > 0) {
                this.#reportSuccess();
            }
        }
        catch (error) {
            didFail = true;
            this.#reportFailure(isRediscoveryDue ? 'Rediscovery failed' : 'Poll failed', error);
        }
        finally {
            this.#refreshAllInFlight = false;
            this.#evaluateStaleness();
            this.#diagnostics.pollCycle(didFail ? 0 : 1, didFail ? 1 : 0, Date.now() - started);
        }
    }
    async #runRefreshCycle(isRediscoveryDue, signal) {
        if (isRediscoveryDue) {
            await this.#discover({ reason: 'periodic', signal });
            return this.#partitions.size + this.#sensors.size;
        }
        return this.#refreshDevices([...this.#partitions.keys(), ...this.#sensors.keys()], signal);
    }
    /**
     * Bound a whole poll cycle, not just the requests inside it.
     *
     * `#refreshAllInFlight` is only cleared in a `finally`, so a cycle that never
     * settles stops all polling for the life of the process — silently, because
     * the interval keeps firing and keeps returning early. Per-request deadlines
     * do not cover this: a cycle is many requests plus pacing plus backoff.
     *
     * The deadline *cancels* rather than merely stops waiting. Abandoning the
     * promise cleared the in-flight guard while the original cycle kept issuing
     * requests, so at the minimum poll interval up to five cycles could overlap —
     * each one slowing the others through the shared pacing queue, and each one
     * able to register and unregister accessories underneath a newer cycle.
     */
    async #withCycleDeadline(operation) {
        const cycle = new AbortController();
        const abortCycle = () => cycle.abort();
        this.#abortController.signal.addEventListener('abort', abortCycle, { once: true });
        const timer = setTimeout(abortCycle, settings_1.POLL_CYCLE_DEADLINE_MS);
        timer.unref?.();
        try {
            return await operation(cycle.signal);
        }
        finally {
            clearTimeout(timer);
            this.#abortController.signal.removeEventListener('abort', abortCycle);
            // Unconditional: a cycle that returned normally must not leave anything
            // it spawned still running.
            cycle.abort();
        }
    }
    /**
     * Log a failure at a level matching whether the user can act on it.
     *
     * Transient trouble stays at debug: a sustained outage is announced by the
     * stale-state warning instead. A bad password or a stale two-factor cookie
     * is logged loudly, because nothing will improve until it is fixed.
     */
    #reportFailure(context, error) {
        this.#noteSignalFailure(error);
        const detail = (0, sanitizers_1.sanitizeError)(error);
        // User-actionable problems are rare and never self-heal, so they are loud —
        // but only once per distinct problem. A rejected password re-raises on every
        // poll cycle without touching the network, which at the default interval was
        // 1,440 identical error lines a day saying nothing the first did not. The
        // context is left out of the comparison: the same failure reached through
        // an hourly rediscovery is not a new problem.
        if ((0, failure_log_level_1.failureLogLevel)(error) === 'error') {
            const signature = (0, failure_log_level_1.failureSignature)(error);
            const line = `${context}: ${detail}`;
            if (signature !== this.#lastReportedError) {
                this.#lastReportedError = signature;
                this.#log.error(line);
            }
            else {
                this.#log.debug(line);
            }
            return;
        }
        // Counted only for failures that may clear on their own, which is what the
        // outage summary below is about.
        this.#consecutiveFailures++;
        this.#log.debug(`${context}: ${detail}`);
        // Counted regardless of which error arrived, because the error *type*
        // changes during a real outage: the first few are network or 5xx failures,
        // and once the circuit breaker opens they become CircuitBreakerError. A
        // counter keyed on the message would reset at exactly that point and never
        // reach the threshold. Debug only: the stale-state warning is what an
        // outage shows at default log levels.
        if (this.#consecutiveFailures >= settings_1.POLL_FAILURE_WARN_THRESHOLD && !this.#hasWarnedAboutOutage) {
            this.#hasWarnedAboutOutage = true;
            this.#log.debug(`Alarm.com has failed ${this.#consecutiveFailures} times in a row (most recently: ${detail}). `
                + 'HomeKit state may be stale until it is reachable again.');
        }
    }
    /** Note that the operation is working again, pairing with {@link #reportFailure}. */
    #reportSuccess() {
        if (this.#hasWarnedAboutOutage) {
            this.#log.debug('Alarm.com is reachable again; HomeKit state is up to date.');
        }
        this.#consecutiveFailures = 0;
        this.#hasWarnedAboutOutage = false;
        this.#lastReportedError = null;
        // A read that works means a stream token can be had again, so a stream
        // that gave up for want of one need not wait out its recovery interval.
        this.#eventStream?.retryAfterApiRecovery();
    }
    /**
     * How long a device may go unread before HomeKit is told its state is stale.
     *
     * Twice the poll interval, so one failed poll is not enough unless it ran
     * to its deadline, and never less than {@link STALE_STATE_MIN_MS}.
     */
    get #staleAfterMs() {
        return Math.max(settings_1.STALE_STATE_MIN_MS, 2 * this.#config.pollIntervalSeconds * settings_1.MS_PER_SECOND);
    }
    /**
     * Mark each device stale or current by the age of its last read, and say so
     * on the way in and once on the way out.
     *
     * Without this an outage left every tile showing its last value with no
     * fault, indefinitely: "disarmed" or "no smoke" from hours ago looked exactly
     * like the real thing. Keyed on time rather than on which error arrived, so
     * it covers failures the circuit breaker never sees, such as sign-in being
     * refused or throttled. Runs after every poll, refresh and startup attempt,
     * and never throws: it runs where a throw would stop polling for good.
     */
    #evaluateStaleness() {
        if (this.#isShuttingDown) {
            return;
        }
        try {
            this.#applyStaleness();
        }
        catch (error) {
            this.#log.debug(`Could not update stale state: ${(0, sanitizers_1.sanitizeError)(error)}`);
        }
    }
    #applyStaleness() {
        const now = Date.now();
        const limitMs = this.#staleAfterMs;
        const stale = [];
        let total = 0;
        const visit = (deviceId, handler) => {
            total++;
            const ageMs = now - (this.#readAt.get(deviceId) ?? 0);
            const isStale = ageMs >= limitMs;
            handler.setStale(isStale);
            if (isStale) {
                stale.push({ name: handler.name, ageMs });
            }
        };
        for (const [deviceId, partition] of this.#partitions) {
            visit(deviceId, partition);
        }
        for (const [deviceId, sensor] of this.#sensors) {
            visit(deviceId, sensor);
        }
        this.#announceStaleness(stale, total);
    }
    /**
     * Say when Alarm.com stops or starts being read, and which devices it leaves out.
     *
     * No cause here: when requests fail, the circuit breaker's line says so,
     * and every failure's full error is on a debug line.
     */
    #announceStaleness(stale, total) {
        const wasStale = this.#isStateStale;
        const wasConnectivityLost = this.#isConnectivityLost;
        this.#isStateStale = stale.length > 0;
        const isEveryDeviceStale = this.#isStateStale && stale.length === total;
        const warnOfMissing = () => {
            const minutes = Math.round(Math.max(...stale.map((entry) => entry.ageMs)) / settings_1.MS_PER_MINUTE);
            const names = stale.map((entry) => `"${entry.name}"`).sort().join(', ');
            this.#log.warn(`Alarm.com has not returned ${names} for ${minutes} minutes`);
        };
        if (isEveryDeviceStale && !wasConnectivityLost) {
            // Also when only some devices had gone stale before: losing the rest is
            // the outage itself, and deserves its own line.
            this.#isConnectivityLost = true;
            this.#log.warn('Alarm.com cloud connectivity lost');
        }
        else if (wasConnectivityLost && !isEveryDeviceStale) {
            // Reads work again. Any device still left out gets its own line, or the
            // log's last word would stay "lost" while polling works.
            this.#isConnectivityLost = false;
            this.#log.info('Alarm.com cloud connectivity restored');
            if (this.#isStateStale) {
                warnOfMissing();
            }
        }
        else if (!wasStale && this.#isStateStale && !isEveryDeviceStale) {
            warnOfMissing();
        }
        else if (wasStale && !this.#isStateStale) {
            this.#log.info('Alarm.com returns every device again');
        }
    }
    /** Mark every published device stale, when no further read will come. */
    #setAccessoriesStale() {
        for (const partition of this.#partitions.values()) {
            partition.setStale(true);
        }
        for (const sensor of this.#sensors.values()) {
            sensor.setStale(true);
        }
    }
    #buildDiagnosticsReaders() {
        return {
            clientStatus: () => this.client.getStatus(),
            wsStatus: () => this.#eventStream?.getStatus() ?? null,
            devices: () => this.#collectDeviceGauges(),
            pollingCadenceSec: () => this.#config.pollIntervalSeconds,
            eventStreamExpected: () => this.#config.useEventStream,
            isStateStale: () => this.#isStateStale,
            hasUnreadableSensors: () => [...this.#sensors.values()].some((sensor) => sensor.isUnreadable),
        };
    }
    #collectDeviceGauges() {
        const byType = {};
        for (const sensor of this.#sensors.values()) {
            byType[sensor.kind] = (byType[sensor.kind] ?? 0) + 1;
        }
        return {
            partitions: this.#partitions.size,
            sensors: this.#sensors.size,
            byType,
            ignored: this.#config.ignoredDeviceIds.size,
        };
    }
    /** Open the signal writer in Homebridge's storage directory. */
    #openSignals(api) {
        return (0, alarmcom_signals_1.createAlarmComSignals)({
            plugin: settings_1.PLUGIN_NAME,
            storagePath: api.user.storagePath(),
            log: this.#log,
        });
    }
    /** Once per process, and only when a writer actually exists. */
    #logPagerDutySupport() {
        if (!this.#signals || this.#hasLoggedPagerDutySupport) {
            return;
        }
        this.#hasLoggedPagerDutySupport = true;
        this.#log.info(alarmcom_signals_1.PAGERDUTY_STARTUP_LOG);
    }
    /**
     * Tell the signal store what a failure was.
     *
     * A rejected sign-in and a missed read are different pages. Cancelling the
     * work at shutdown is neither.
     */
    #noteSignalFailure(error) {
        const failure = (0, alarmcom_signals_1.signalFailureFrom)(error);
        if (failure === undefined) {
            return;
        }
        if (failure === 'unreachable') {
            this.#signals?.noteUnreachable();
            return;
        }
        this.#signals?.noteSignInFailed(failure);
    }
    /**
     * Write alarm and smoke from the devices actually read.
     *
     * A device Alarm.com omitted, in this read or in the last discovery, keeps
     * its class out of the clear. Seeing an alarm or a tripped smoke detector
     * still pages.
     *
     * `reached` means a read that went to Alarm.com returned. A read of an empty
     * id list sends no request, so it proves nothing: counting it let a sensor
     * event during an API outage clear `cloud-offline` and `auth-failed` and
     * restart the outage grace, so the page could be held off indefinitely.
     */
    #recordDeviceSignals(read) {
        const signals = this.#signals;
        if (!signals) {
            return;
        }
        const smokeSensors = [...this.#sensors.values()].filter((sensor) => sensor.kind === 'smoke');
        // A clear needs something to have been read: with no partition or smoke
        // detector published, nothing says the house is out of alarm.
        const alarmActive = (0, alarmcom_signals_1.observedSignal)([...this.#partitions.values()].some((partition) => partition.hasActiveAlarm), this.#partitions.size > 0
            && this.#unreadPartitionIds.size === 0
            && read.partitionIds.every((id) => read.readPartitions.has(id)));
        const smokeActive = (0, alarmcom_signals_1.observedSignal)(smokeSensors.some((sensor) => sensor.isTriggered === true), smokeSensors.length > 0
            // A detector whose reading cannot be interpreted is not known to be clear.
            && smokeSensors.every((sensor) => sensor.isTriggered !== null)
            && this.#unreadSensorIds.size === 0
            && read.sensorIds.every((id) => read.readSensors.has(id)));
        if (alarmActive !== undefined || smokeActive !== undefined) {
            signals.noteDevices({
                ...(alarmActive !== undefined ? { alarmActive } : {}),
                ...(smokeActive !== undefined ? { smokeActive } : {}),
            });
        }
        if (read.reached) {
            signals.noteReached();
        }
    }
    #shutdown() {
        if (this.#isShuttingDown) {
            return;
        }
        this.#isShuttingDown = true;
        // Before abort, so a request cancelled by shutdown cannot open or clear a page.
        this.#signals?.close();
        const resolveStartupRetry = this.#startupRetryResolve;
        this.#startupRetryResolve = null;
        resolveStartupRetry?.();
        // Cancel in-flight work before clearing timers, so a request that is
        // already out cannot outlive the platform by its full retry budget.
        this.#abortController.abort();
        this.#reporter.stop();
        if (this.#pollTimer) {
            clearInterval(this.#pollTimer);
            this.#pollTimer = null;
        }
        if (this.#keepAliveTimer) {
            clearInterval(this.#keepAliveTimer);
            this.#keepAliveTimer = null;
        }
        if (this.#refreshTimer) {
            clearTimeout(this.#refreshTimer);
            this.#refreshTimer = null;
        }
        this.#pendingRefreshIds.clear();
        for (const timer of this.#followUpTimers.values()) {
            clearTimeout(timer);
        }
        this.#followUpTimers.clear();
        for (const sensor of this.#sensors.values()) {
            sensor.dispose();
        }
        this.#eventStream?.stop();
        this.#eventStream = null;
    }
}
exports.MyAlarmComPlatform = MyAlarmComPlatform;
//# sourceMappingURL=platform.js.map