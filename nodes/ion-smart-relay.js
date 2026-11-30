const { RelayMode, SmartRelay } = require('@ionelectricity/lan');

module.exports = function(RED) {
    "use strict";

    // How long the relay node waits before reading the relay again, after an error that waiting won't fix.
    const RESTART_DELAY_MS = 60000;
    // The modes a group can be put in: schedule, manual_override and managed.
    const COMMANDABLE_MODES = RelayMode.COMMANDABLE;
    // The commands the relay node takes, by msg.topic in lower case.
    const COMMANDS = { turnon: "turnOn", turnoff: "turnOff", switch: "switch", setmode: "setMode", release: "release" };

    // --- Device settings (config node) ---
    // Holds the one connection to the relay, from the ion-lan package, that every node using these
    // settings shares. The package sends one request at a time, as the relay needs.
    function SmartRelayConfigNode(n) {
        RED.nodes.createNode(this, n);
        const node = this;
        node.host = n.host;

        const options = {
            // Problems the package works around, such as a relay that stops answering for a while.
            logger: { warn: (message) => node.warn(message), info: (message) => node.log(message) },
        };
        const port = parseInt(n.port, 10);
        if (port > 0) options.port = port;
        if (n.https === "true" || n.https === "false") options.https = n.https === "true";
        if (node.credentials && node.credentials.passcode) options.passcode = String(node.credentials.passcode);
        const tls = n.tls ? RED.nodes.getNode(n.tls) : null;
        if (tls) {
            // Node-RED's TLS configuration: the CA that signed the relay's HTTPS certificate, and a
            // client certificate and its key for a relay that asks for one.
            const tlsOptions = tls.addTLSOptions({});
            if (tlsOptions.ca) options.caCert = tlsOptions.ca;
            if (tlsOptions.cert) options.clientCert = tlsOptions.cert;
            if (tlsOptions.key) options.clientKey = tlsOptions.key;
            if (tlsOptions.rejectUnauthorized === false) options.verify = false;
            if (tlsOptions.pfx || tlsOptions.passphrase) {
                node.error("The TLS configuration uses a PKCS#12 file or a key passphrase, which this node can't use: give it PEM files and a key without a passphrase.");
            }
        }
        try {
            node.relay = new SmartRelay(node.host, options);
        } catch (err) {
            node.error(`Can't use these device settings: ${err.message}`);
            return;
        }
        node.on("close", () => node.relay.close());
    }
    RED.nodes.registerType("ion-smart-relay-config", SmartRelayConfigNode, {
        credentials: { passcode: { type: "password" } }
    });

    // --- Commands: msg.payload in, the package's arguments out ---

    /**
     * The groups a command names, from msg.payload.groups: a group number, a list of them, or a
     * string such as "1,2". undefined (every group) when it's left out; [] for an empty list, which
     * names no group at all.
     */
    function groupsOf(payload) {
        const value = payload.groups;
        if (value === undefined || value === null || value === "") return undefined;
        const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [value];
        return list.map((item) => {
            const group = typeof item === "string" && /^\s*\d+\s*$/.test(item) ? Number(item) : item;
            if (!Number.isInteger(group)) {
                throw new TypeError(`msg.payload.groups must be a group number, a list of them, or left out for every group, not ${JSON.stringify(value)}.`);
            }
            return group;
        });
    }

    /** true or false, from a group's new state in a switch command. */
    function stateOf(group, value) {
        if (value === true || value === 1) return true;
        if (value === false || value === 0) return false;
        const text = typeof value === "string" ? value.trim().toLowerCase() : null;
        if (text === "on" || text === "true" || text === "1") return true;
        if (text === "off" || text === "false" || text === "0") return false;
        throw new TypeError(`The new state of group ${group} must be true or false ("on" and "off" work too), not ${JSON.stringify(value)}.`);
    }

    /** The groups and new states of a switch command, from msg.payload.states: { "1": true, "2": false }. */
    function statesOf(payload) {
        const states = payload.states;
        const entries = states !== null && typeof states === "object" && !Array.isArray(states) ? Object.entries(states) : [];
        if (entries.length === 0) {
            throw new TypeError('switch needs msg.payload.states, the groups and their new states, such as { "1": true, "2": false }.');
        }
        const chosen = {};
        for (const [key, value] of entries) {
            if (!/^\s*\d+\s*$/.test(key)) throw new TypeError(`msg.payload.states takes group numbers, not ${JSON.stringify(key)}.`);
            chosen[Number(key)] = stateOf(key.trim(), value);
        }
        return chosen;
    }

    /** The package's command options, from msg.payload.timeout: seconds to wait for the relay. */
    function optionsOf(payload) {
        if (payload.timeout === undefined || payload.timeout === null || payload.timeout === "") return {};
        const seconds = Number(payload.timeout);
        if (!(seconds > 0) || !Number.isFinite(seconds)) {
            throw new TypeError(`msg.payload.timeout must be a number of seconds, not ${JSON.stringify(payload.timeout)}.`);
        }
        return { timeoutSeconds: seconds };
    }

    /** msg.payload as an object: nothing (undefined, null or "") is an empty one. */
    function payloadOf(msg) {
        const payload = msg.payload;
        if (payload === undefined || payload === null || payload === "") return {};
        if (typeof payload !== "object" || Array.isArray(payload)) {
            throw new TypeError(`msg.payload must be an object, such as { "groups": [1, 2] }, or empty for every group, not ${JSON.stringify(payload)}.`);
        }
        return payload;
    }

    /**
     * Carry out one command. The package checks the groups and their modes before it sends
     * anything, waits the 3 seconds the relay needs between a mode change and a switch command,
     * and resolves once the relay reports the change.
     */
    async function runCommand(relay, msg) {
        const name = typeof msg.topic === "string" ? COMMANDS[msg.topic.trim().toLowerCase()] : undefined;
        if (!name) {
            throw new TypeError(`Unknown command ${JSON.stringify(msg.topic)}: msg.topic must be turnOn, turnOff, switch, setMode or release.`);
        }
        const payload = payloadOf(msg);
        const options = optionsOf(payload);
        if (name === "switch") return relay.switch(statesOf(payload), options);

        const groups = groupsOf(payload);
        if (groups !== undefined && groups.length === 0) return null; // an empty list: nothing to do
        if (name === "turnOn") return relay.turnOn(groups, options);
        if (name === "turnOff") return relay.turnOff(groups, options);
        if (name === "setMode") {
            const mode = typeof payload.mode === "string" ? payload.mode.trim().toLowerCase() : payload.mode;
            if (!COMMANDABLE_MODES.includes(mode)) {
                throw new TypeError(`setMode needs msg.payload.mode: "schedule", "manual_override" or "managed", not ${JSON.stringify(payload.mode)}.`);
            }
            return relay.setMode(mode, groups, options);
        }
        // release: manual_override, the one mode a locked group takes, releases its lock. Without
        // groups, it releases every group that is locked, and leaves the others as they are.
        let chosen = groups;
        if (chosen === undefined) {
            chosen = (await relay.readGroups()).filter((group) => group.locked).map((group) => group.group);
            if (chosen.length === 0) return null;
        }
        return relay.setMode(RelayMode.MANUAL_OVERRIDE, chosen, options);
    }

    /**
     * The package's errors give advice in its own terms, such as setMode(RelayMode.MANUAL_OVERRIDE, 2);
     * a flow sends messages instead, so the node names the message to send.
     */
    function inFlowTerms(err) {
        if (!(err instanceof Error) || typeof err.message !== "string") return err;
        const message = err.message
            .replace(/setMode\(RelayMode\.MANUAL_OVERRIDE, (\d+|\[[\d, ]*\])\)/g, (call, groups) => (err.name === "RelayLockedError"
                ? `a release command (msg.topic "release", msg.payload {"groups": ${groups}})`
                : `a setMode command (msg.topic "setMode", msg.payload {"groups": ${groups}, "mode": "manual_override"})`))
            .replace("Wait for setMode() to resolve", "Wait for the setMode command to complete")
            .replace("read() shows the groups' states", "the node's next reading shows the groups' states");
        if (message !== err.message) err.message = message;
        return err;
    }

    // --- How the node describes the groups ---

    /** "Group 1: channels 1, 2, 3". */
    const describeGroup = (group) => `Group ${group.group}: channel${group.channels.length === 1 ? "" : "s"} ${group.channels.join(", ")}`;
    /** Which channels are in which group, to notice an installer regrouping them. */
    const layoutOf = (groups) => groups.map((group) => ({ group: group.group, channels: [...group.channels] }));
    const sameLayout = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    /** The node's status after a reading: each group's state, such as "G1 on · G2 off · G3 fault". */
    function statusOf(reading) {
        const parts = reading.groups.map((group) => {
            if (group.locked) return `G${group.group} ${group.mode === "local_control" ? "local control" : "fault"}`;
            return `G${group.group} ${group.on ? "on" : "off"}`;
        });
        const text = (reading.stale ? "stale reading: " : "") + (parts.length > 0 ? parts.join(" · ") : "no groups");
        const fill = reading.stale || reading.groups.some((group) => group.locked) ? "yellow" : "green";
        return { fill, shape: "dot", text };
    }

    /** A short status for an error that stopped the readings. */
    function errorStatus(err) {
        const text = { AuthenticationError: "passcode or certificate refused", TLSError: "TLS error" }[err.name] || "can't read the relay";
        return { fill: "red", shape: "ring", text };
    }

    // --- Relay node ---
    function SmartRelayNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.device = RED.nodes.getNode(config.device);
        node.pollInterval = Math.max(3, parseInt(config.pollInterval) || 3) * 1000;
        node.fetchEvents = config.fetchEvents;
        node.fetchFft = config.fetchFft;
        node.fftInterval = Math.max(5, parseInt(config.fftInterval) || 10) * 1000;

        node.fftTimer = null;
        node.isPollingFft = false;
        node.deviceId = null; // the relay's serial number, once the node has read it

        if (!node.device || !node.device.relay) return node.status({ fill: "red", shape: "ring", text: "no usable device settings" });

        const relay = node.device.relay;
        let monitor = null;
        let restartTimer = null;
        let closing = false;
        let askingSerial = null;
        let layout = null; // the groups' channels, from the latest reading
        let reportedError = null; // the last error reported, so that it isn't reported again every minute

        // The relay's serial number names the device in the messages, once the node has read it.
        const learnSerial = () => {
            if (node.deviceId === null && !askingSerial) {
                askingSerial = relay.info()
                    .then((info) => { if (info.serialNumber) node.deviceId = info.serialNumber; })
                    .catch(() => {})
                    .finally(() => { askingSerial = null; });
            }
            return askingSerial || Promise.resolve();
        };

        // An installer can regroup the channels while the node runs. Readings always carry the
        // groups as they are; when they change, the node logs it once and says so on output 2.
        const noticeGroups = (reading) => {
            const now = layoutOf(reading.groups);
            if (layout !== null && !sameLayout(layout, now)) {
                node.log(`The relay's groups changed: ${reading.groups.map(describeGroup).join("; ")}.`);
                const payload = { time: reading.time, before: layout, after: now };
                node.send([null, { topic: "groups_changed", deviceId: node.deviceId, payload }]); // Output 2
            }
            layout = now;
        };

        // Readings and events come from the package's monitor, which reads the relay in the background
        // and rides out a relay that stops answering for a while. An error that waiting won't fix, such
        // as a wrong passcode, stops the monitor: the node reports it once, through the Catch nodes, and
        // starts again a minute later.
        const startMonitor = () => {
            restartTimer = null;
            learnSerial().then(() => {
                if (closing) return;
                monitor = relay.monitor({ intervalSeconds: node.pollInterval / 1000, events: Boolean(node.fetchEvents) });
                monitor.on("reading", (reading) => {
                    learnSerial();
                    reportedError = null;
                    noticeGroups(reading);
                    node.send([{ topic: "telemetry", deviceId: node.deviceId, payload: reading }, null]); // Output 1
                    node.status(statusOf(reading));
                });
                monitor.on("event", (event) => {
                    // The topic says what happened: relay_changed, power_quality_event or device_event.
                    node.send([null, { topic: event.type, deviceId: node.deviceId, payload: event }]); // Output 2
                });
                monitor.on("error", (err) => {
                    monitor = null;
                    if (closing) return;
                    node.status(errorStatus(err));
                    const text = `Can't read the relay: ${err.message}`;
                    if (text !== reportedError) {
                        reportedError = text;
                        const payload = { name: err.name, message: err.message };
                        node.error(text, { topic: "error", deviceId: node.deviceId, payload });
                    }
                    restartTimer = setTimeout(startMonitor, RESTART_DELAY_MS);
                });
            }).catch((err) => node.error(`Can't read the relay: ${err.message}`));
        };

        // Harmonics come through the package too, so they work over HTTPS, with the passcode and with
        // client certificates. A failure is reported once, not at every read, until a read works again.
        let lastFftError = null;
        const pollFft = async () => {
            if (node.isPollingFft || !node.fetchFft || closing) return;
            node.isPollingFft = true;
            try {
                const harmonics = await relay.readHarmonics();
                lastFftError = null;
                if (!closing) node.send([{ topic: "fft", deviceId: node.deviceId, payload: harmonics }, null]); // Output 1
            } catch (err) {
                if (err.message !== lastFftError) node.warn(`Can't read the harmonics: ${err.message}`);
                lastFftError = err.message;
            }
            node.isPollingFft = false;
        };

        // Commands: msg.topic names one, msg.payload holds its groups. They run one at a time, in the
        // order they came. A command finishes once the relay reports the change; a refused or failed
        // one reaches the Catch nodes, once. Commands still waiting when the flow stops aren't sent.
        let commands = Promise.resolve();
        node.on("input", function(msg, send, done) {
            const run = commands.then(() => {
                if (closing) throw new Error("The flow stopped before the command could be sent, so it wasn't.");
                return runCommand(relay, msg);
            });
            commands = run.catch(() => {});
            run.then((reading) => {
                // The reading taken once the relay reported the change: the status shows it at once.
                if (reading && Array.isArray(reading.groups) && !closing) node.status(statusOf(reading));
                if (done) done();
            }, (err) => {
                err = inFlowTerms(err);
                // Node-RED 1.0 and newer report an error passed to done(); older versions need node.error().
                if (done) done(err);
                else node.error(`Command failed: ${err.message}`, msg);
            });
        });

        startMonitor();
        if (node.fetchFft) {
            node.fftTimer = setInterval(pollFft, node.fftInterval);
            setTimeout(pollFft, 1500);
        }

        node.on("close", function(removed, done) {
            closing = true;
            if (restartTimer) clearTimeout(restartTimer);
            if (node.fftTimer) clearInterval(node.fftTimer);
            // stop() resolves once polling has ended; nothing is sent after it.
            (monitor ? monitor.stop() : Promise.resolve()).then(() => done());
        });
    }
    RED.nodes.registerType("ion-smart-relay", SmartRelayNode);
};
