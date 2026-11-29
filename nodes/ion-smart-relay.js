const { RelayMode, RelayVariant, SmartRelay } = require('@ionelectricity/lan');

module.exports = function(RED) {
    "use strict";

    // How long the relay node waits before reading the relay again, after an error that waiting won't fix.
    const RESTART_DELAY_MS = 60000;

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
        node.deviceId = "Unknown_MAC";

        if (!node.device || !node.device.relay) return node.status({ fill: "red", shape: "ring", text: "Missing Device Config" });

        const relay = node.device.relay;
        let monitor = null;
        let restartTimer = null;
        let closing = false;
        let askingSerial = null;

        // The relay's serial number names the device in the messages, once the node has read it.
        const learnSerial = () => {
            if (node.deviceId === "Unknown_MAC" && !askingSerial) {
                askingSerial = relay.info()
                    .then((info) => { if (info.serialNumber) node.deviceId = info.serialNumber; })
                    .catch(() => {})
                    .finally(() => { askingSerial = null; });
            }
            return askingSerial || Promise.resolve();
        };

        // Readings and events come from the package's monitor, which reads the relay in the background
        // and rides out a relay that stops answering for a while. An error that waiting won't fix, such
        // as a wrong passcode, stops the monitor: the node reports it and starts again a minute later.
        const startMonitor = () => {
            restartTimer = null;
            learnSerial().then(() => {
                if (closing) return;
                monitor = relay.monitor({ intervalSeconds: node.pollInterval / 1000, events: Boolean(node.fetchEvents) });
                monitor.on("reading", (reading) => {
                    learnSerial();
                    node.send([{ topic: "telemetry", deviceId: node.deviceId, payload: reading }, null]); // Output 1
                    node.status({ fill: "green", shape: "dot", text: "idle" });
                });
                monitor.on("event", (event) => {
                    // The topic says what happened: relay_changed, power_quality_event or device_event.
                    node.send([null, { topic: event.type, deviceId: node.deviceId, payload: event }]); // Output 2
                });
                monitor.on("error", (err) => {
                    monitor = null;
                    if (closing) return;
                    node.status({ fill: "red", shape: "ring", text: "comm error" });
                    node.error(`Can't read the relay: ${err.message}`);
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

        // Commands go through the package. It refuses to switch a line that follows its timetable, waits
        // the 3 seconds the relay needs after a mode change, and finishes once the relay reports the change.
        node.on('input', async function(msg, send, done) {
            try {
                if (msg.topic === "setMode" || msg.topic === "setState") {
                    const relay = node.device.relay;
                    const line = msg.payload.line !== undefined ? parseInt(msg.payload.line, 10) : 0;
                    if (!(line >= 0 && line <= 3)) throw new RangeError(`msg.payload.line must be 0 to 3, not ${msg.payload.line}`);
                    // A three-phase relay switches all its lines together, so a command addresses the whole relay.
                    const channels = (await relay.variant()) === RelayVariant.THREE_PHASE ? undefined : line + 1;

                    if (msg.topic === "setMode") {
                        const mode = parseInt(msg.payload.mode, 10) === 1 ? RelayMode.MANUAL : RelayMode.TIMETABLE;
                        await relay.setMode(mode, channels);
                    } else {
                        const on = msg.payload.state === true || msg.payload.state === 1 || msg.payload.state === "ON";
                        await (on ? relay.turnOn(channels) : relay.turnOff(channels));
                    }
                }
                if (done) done();
            } catch (err) {
                // Node-RED 1.0 and newer report an error passed to done(); older versions need node.error().
                if (done) done(err);
                else node.error(`Command failed: ${err.message}`, msg);
            }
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
