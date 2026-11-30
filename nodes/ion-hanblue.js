const { HANblue } = require('@ionelectricity/lan');

module.exports = function(RED) {
    "use strict";

    // How long the node waits before reading the HANblue again, after an error that waiting won't fix.
    const RESTART_DELAY_MS = 60000;
    // The HANblue reads the meter every 60 seconds unless it was set otherwise, and at most every 10.
    const DEFAULT_INTERVAL_S = 60;
    const MIN_INTERVAL_S = 10;

    // --- Device settings (config node) ---
    // Holds the one connection to the HANblue that every node using these settings shares. The
    // HANblue serves plain HTTP and asks for no passcode.
    function HANblueConfigNode(n) {
        RED.nodes.createNode(this, n);
        const node = this;
        node.host = n.host;

        const options = {
            // Problems the package works around, such as a HANblue that stops answering for a while.
            logger: { warn: (message) => node.warn(message), info: (message) => node.log(message) },
        };
        const port = parseInt(n.port, 10);
        if (port > 0) options.port = port;
        try {
            node.hanblue = new HANblue(node.host, options);
        } catch (err) {
            node.error(`Can't use these device settings: ${err.message}`);
            return;
        }
        node.on("close", () => node.hanblue.close());
    }
    RED.nodes.registerType("ion-hanblue-config", HANblueConfigNode);

    /** The node's status after a reading: the power the installation draws, or the supply cut. */
    function statusOf(reading) {
        if (reading.supplyOn === false) return { fill: "yellow", shape: "dot", text: "supply off" };
        if (typeof reading.activePower !== "number") return { fill: "green", shape: "dot", text: "reading" };
        const watts = Math.round(reading.activePower);
        return { fill: "green", shape: "dot", text: watts < 0 ? `exporting ${-watts} W` : `${watts} W` };
    }

    /** The status for an error that stopped the readings. */
    const ERROR_STATUS = { fill: "red", shape: "ring", text: "can't read the HANblue" };

    // --- HANblue node ---
    function HANblueNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.device = RED.nodes.getNode(config.device);
        node.interval = Math.max(MIN_INTERVAL_S, parseInt(config.interval, 10) || DEFAULT_INTERVAL_S);
        node.deviceId = null; // the HANblue's ID, once the node has read it

        if (!node.device || !node.device.hanblue) return node.status({ fill: "red", shape: "ring", text: "no usable device settings" });

        const hanblue = node.device.hanblue;
        let monitor = null;
        let restartTimer = null;
        let closing = false;
        let askingId = null;
        let reportedError = null; // the last error reported, so that it isn't reported again every minute

        // The HANblue's ID (in the iON cloud, usually its MAC address) names the device in the messages.
        const learnId = () => {
            if (node.deviceId === null && !askingId) {
                askingId = hanblue.info()
                    .then((info) => { if (info.deviceId) node.deviceId = info.deviceId; })
                    .catch(() => {})
                    .finally(() => { askingId = null; });
            }
            return askingId || Promise.resolve();
        };

        const telemetry = (reading, msg = {}) => Object.assign(msg, { topic: "telemetry", deviceId: node.deviceId, payload: reading });

        // Readings come from the package's monitor, which sends each new meter reading once and rides
        // out a HANblue that stops answering or hasn't read the meter yet. An error that waiting won't
        // fix stops it: the node reports it once, through the Catch nodes, and starts again a minute later.
        const startMonitor = () => {
            restartTimer = null;
            learnId().then(() => {
                if (closing) return;
                monitor = hanblue.monitor({ intervalSeconds: node.interval });
                monitor.on("reading", (reading) => {
                    learnId();
                    reportedError = null;
                    node.send(telemetry(reading));
                    node.status(statusOf(reading));
                });
                monitor.on("error", (err) => {
                    monitor = null;
                    if (closing) return;
                    node.status(ERROR_STATUS);
                    const text = `Can't read the HANblue: ${err.message}`;
                    if (text !== reportedError) {
                        reportedError = text;
                        node.error(text, { topic: "error", deviceId: node.deviceId, payload: { name: err.name, message: err.message } });
                    }
                    restartTimer = setTimeout(startMonitor, RESTART_DELAY_MS);
                });
            }).catch((err) => node.error(`Can't read the HANblue: ${err.message}`));
        };

        // Any message reads the meter's latest reading now, and sends it on with that reading.
        node.on("input", function(msg, send, done) {
            send = send || function() { node.send.apply(node, arguments); };
            learnId().then(() => hanblue.read()).then((reading) => {
                if (!closing) {
                    send(telemetry(reading, msg));
                    node.status(statusOf(reading));
                }
                if (done) done();
            }, (err) => {
                if (done) done(err);
                else node.error(`Can't read the HANblue: ${err.message}`, msg);
            });
        });

        node.status({ fill: "grey", shape: "ring", text: "waiting for a reading" });
        startMonitor();

        node.on("close", function(removed, done) {
            closing = true;
            if (restartTimer) clearTimeout(restartTimer);
            // stop() resolves once polling has ended; nothing is sent after it.
            (monitor ? monitor.stop() : Promise.resolve()).then(() => done());
        });
    }
    RED.nodes.registerType("ion-hanblue", HANblueNode);
};
