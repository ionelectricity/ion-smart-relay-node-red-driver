const { GroupError, RelayLockedError, RelayMode, SmartRelay } = require('@ionelectricity/lan');

module.exports = function(RED) {
    "use strict";

    // How long the relay node waits before reading the relay again, after an error that waiting won't fix.
    const RESTART_DELAY_MS = 60000;
    // The modes a group can be put in: schedule, manual_override and managed.
    const COMMANDABLE_MODES = RelayMode.COMMANDABLE;
    // The commands the relay node takes, by msg.topic in lower case, and the msg.payload keys each takes.
    const COMMANDS = new Map([
        ["turnon", { name: "turnOn", keys: ["groups", "timeout"] }],
        ["turnoff", { name: "turnOff", keys: ["groups", "timeout"] }],
        ["switch", { name: "switch", keys: ["states", "timeout"] }],
        ["setmode", { name: "setMode", keys: ["groups", "mode", "timeout"] }],
        ["release", { name: "release", keys: ["groups", "timeout"] }],
    ]);
    // What a queued command resolves to when the flow stopped before its turn came.
    const DROPPED = Symbol("dropped");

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
            node.settingsError = err.message;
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
     * string such as "1,2". undefined (every group) only when msg.payload has no groups at all;
     * null, "" and [] name no group, so a selection that came out empty never widens to every group.
     */
    function groupsOf(payload) {
        if (!Object.prototype.hasOwnProperty.call(payload, "groups")) return undefined;
        const value = payload.groups;
        if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) return [];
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

    /**
     * msg.payload as an object: nothing (undefined, null or "") is an empty one. A key the command
     * doesn't take is an error, so that a typo or an old payload ({ "line": 1 }) never reaches the
     * relay as "every group".
     */
    function payloadOf(msg, command) {
        const payload = msg.payload;
        if (payload === undefined || payload === null || payload === "") return {};
        if (typeof payload !== "object" || Array.isArray(payload)) {
            throw new TypeError(`msg.payload must be an object, such as { "groups": [1, 2] }, or empty for every group, not ${JSON.stringify(payload)}.`);
        }
        const unknown = Object.keys(payload).filter((key) => !command.keys.includes(key));
        if (unknown.length > 0) {
            throw new TypeError(`${command.name} takes ${command.keys.join(", ")} in msg.payload, not ${unknown.map((key) => JSON.stringify(key)).join(", ")}.`);
        }
        return payload;
    }

    /** The group numbered n among the relay's groups, or GroupError as the package words it. */
    function pick(groups, n) {
        const found = groups.find((group) => group.group === n);
        if (found) return found;
        const existing = groups.map((group) => group.group).join(", ") || "none";
        if (n >= 1 && n <= 4) throw new GroupError(`Group ${n} has no channels, so it doesn't exist. The relay's groups: ${existing}.`);
        throw new GroupError(`There is no group ${n}: groups are numbered 1 to 4. The relay's groups: ${existing}.`);
    }

    /** "fault_overvoltage": a group's mode with its cause, as the relay reports it. */
    const modeName = (group) => (group.modeCause ? `${group.mode}_${group.modeCause}` : group.mode);

    /** setMode's refusal for locked groups: only release releases them. */
    function lockedError(locked) {
        const numbers = locked.map((group) => group.group);
        const why = locked.map((group) => `group ${group.group} is locked because ${group.mode === RelayMode.LOCAL_CONTROL ? "it was switched by hand on the panel" : "a protection tripped"} (${modeName(group)})`).join(" and ");
        const groups = JSON.stringify(numbers.length === 1 ? numbers[0] : numbers);
        return new RelayLockedError(
            `${why.charAt(0).toUpperCase()}${why.slice(1)}. setMode doesn't release a locked group: check why it locked, then send ` +
                `a release command (msg.topic "release", msg.payload {"groups": ${groups}}).`,
            numbers
        );
    }

    /**
     * Carry out one command. The package checks the groups and their modes before it sends
     * anything, waits the 3 seconds the relay needs between a mode change and a switch command,
     * and resolves once the relay reports the change, to a reading.
     */
    async function runCommand(relay, msg) {
        const command = typeof msg.topic === "string" ? COMMANDS.get(msg.topic.trim().toLowerCase()) : undefined;
        if (!command) {
            throw new TypeError(`Unknown command ${JSON.stringify(msg.topic)}: msg.topic must be turnOn, turnOff, switch, setMode or release.`);
        }
        const payload = payloadOf(msg, command);
        const options = optionsOf(payload);
        if (command.name === "switch") return relay.switch(statesOf(payload), options);

        const groups = groupsOf(payload);
        if (groups !== undefined && groups.length === 0) return null; // no group named: nothing to do
        switch (command.name) {
            case "turnOn":
                return relay.turnOn(groups, options);
            case "turnOff":
                return relay.turnOff(groups, options);
            case "setMode": {
                const mode = typeof payload.mode === "string" ? payload.mode.trim().toLowerCase() : payload.mode;
                if (!COMMANDABLE_MODES.includes(mode)) {
                    throw new TypeError(`setMode needs msg.payload.mode: "schedule", "manual_override" or "managed", not ${JSON.stringify(payload.mode)}.`);
                }
                // The package takes manual_override as the release of a locked group. The node keeps
                // that to release, so that a protection trip is never cleared by a routine
                // "every group to manual" (a group that locks between this check and the command
                // would still be released: the window is one request long).
                const current = await relay.readGroups();
                const locked = (groups === undefined ? current : groups.map((n) => pick(current, n))).filter((group) => group.locked);
                if (locked.length > 0) throw lockedError(locked);
                return relay.setMode(mode, groups, options);
            }
            case "release": {
                // manual_override, the one mode a locked group takes, releases its lock and leaves its
                // relays as they are. Only locked groups are released: without groups, every locked
                // group; with groups, those of them that are locked. The others keep their mode.
                const current = await relay.readGroups();
                const locked = (groups === undefined ? current : groups.map((n) => pick(current, n)))
                    .filter((group) => group.locked)
                    .map((group) => group.group);
                if (locked.length === 0) return null;
                return relay.setMode(RelayMode.MANUAL_OVERRIDE, locked, options);
            }
            default:
                throw new TypeError(`Unknown command ${JSON.stringify(msg.topic)}.`);
        }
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
            .replace(/read\(\) shows the groups' (states|modes)/g, "the node's next reading shows the groups' $1");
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
            if (group.locked) return `G${group.group} ${group.mode === RelayMode.LOCAL_CONTROL ? "local control" : "fault"}`;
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

        if (!node.device || !node.device.relay) {
            // Without a relay, every command fails, through the Catch nodes like any other failure.
            const why = (node.device ? node.device.settingsError || "they can't be used" : "the node has none").replace(/\.$/, "");
            node.status({ fill: "red", shape: "ring", text: "no usable device settings" });
            node.on("input", (msg, send, done) => {
                const err = new Error(`No usable device settings: ${why}.`);
                if (done) done(err);
                else node.error(err.message, msg);
            });
            return;
        }

        const relay = node.device.relay;
        let monitor = null;
        let restartTimer = null;
        let closing = false;
        let askingSerial = null;
        let layout = null; // the groups' channels, from the latest reading
        let reportedError = null; // the last error reported, so that it isn't reported again every minute
        let lastReadingAt = Date.now(); // to show when the readings stop coming
        // After this long without a reading, while the package keeps trying, the status says so.
        const silenceMs = Math.max(3 * node.pollInterval, 15000);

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
                lastReadingAt = Date.now();
                monitor = relay.monitor({ intervalSeconds: node.pollInterval / 1000, events: Boolean(node.fetchEvents) });
                monitor.on("reading", (reading) => {
                    learnSerial();
                    reportedError = null;
                    lastReadingAt = Date.now();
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

        // While the package rides out an outage, the readings stop: the status says so, rather than
        // keep showing the last states as if they were current.
        const watchdog = setInterval(() => {
            const quiet = Date.now() - lastReadingAt;
            if (monitor !== null && !closing && quiet > silenceMs) {
                node.status({ fill: "yellow", shape: "ring", text: `no reading for ${Math.round(quiet / 1000)} s` });
            }
        }, node.pollInterval);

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
        // one reaches the Catch nodes, once. When the flow stops, the node waits for the command under
        // way, and drops the ones still waiting, with one warning.
        let commands = Promise.resolve();
        let dropped = 0;
        node.on("input", function(msg, send, done) {
            const run = commands.then(() => {
                if (closing) {
                    dropped += 1;
                    return DROPPED;
                }
                return runCommand(relay, msg);
            });
            commands = run.catch(() => {});
            run.then((reading) => {
                if (reading === DROPPED) return;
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
            clearInterval(watchdog);
            if (restartTimer) clearTimeout(restartTimer);
            if (node.fftTimer) clearInterval(node.fftTimer);
            // stop() resolves once polling has ended; nothing is sent after it. The command under way
            // finishes first, so it can't reach the relay after the flow has stopped.
            Promise.all([monitor ? monitor.stop() : null, commands]).then(() => {
                if (dropped > 0) node.warn(`The flow stopped before ${dropped} command${dropped === 1 ? "" : "s"} could be sent, so ${dropped === 1 ? "it wasn't" : "they weren't"}.`);
                done();
            });
        });
    }
    RED.nodes.registerType("ion-smart-relay", SmartRelayNode);
};
