const http = require('http');
const { RelayMode, RelayVariant, SmartRelay } = require('@ionelectricity/lan');

module.exports = function(RED) {
    "use strict";

    const FID = { EVEPQI: 6, EVENTS: 7 };
    const FID_NAMES = { 6: "EVEPQI", 7: "EVENTS" };

    // --- Device Settings Node ---
    // Holds the one connection to the relay, from the ion-lan package, that every node using these
    // settings shares. The package sends one request at a time, as the relay needs.
    function HanBreakerConfigNode(n) {
        RED.nodes.createNode(this, n);
        const node = this;
        node.host = n.host;
        node.port = n.port || 80;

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
    RED.nodes.registerType("hanbreaker-config", HanBreakerConfigNode, {
        credentials: { passcode: { type: "password" } }
    });

    // --- Main Driver Node ---
    function HanBreakerNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.device = RED.nodes.getNode(config.device);
        node.pollInterval = Math.max(3, parseInt(config.pollInterval) || 3) * 1000;
        node.fetchEvents = config.fetchEvents;
        node.fetchFft = config.fetchFft;
        node.fftInterval = Math.max(5, parseInt(config.fftInterval) || 10) * 1000;

        node.timer = null;
        node.fftTimer = null;
        node.isPolling = false;
        node.isPollingFft = false;
        node.deviceId = "Unknown_MAC";
        node.lastIndices = [];
        node.fileQueue = [];

        if (!node.device || !node.device.relay) return node.status({ fill: "red", shape: "ring", text: "Missing Device Config" });

        const executeHttp = (path, method = 'POST', body = null) => {
            return new Promise((resolve, reject) => {
                const bodyStr = body ? JSON.stringify(body) : '';
                const options = {
                    hostname: node.device.host, port: node.device.port, path: path, method: method,
                    headers: { 'Content-Type': 'application/json' }, timeout: 8000
                };
                if (body) options.headers['Content-Length'] = Buffer.byteLength(bodyStr);

                const req = http.request(options, (res) => {
                    let rawData = '';
                    res.on('data', (chunk) => { rawData += chunk; });
                    res.on('end', () => {
                        if (res.statusCode >= 200 && res.statusCode < 300) {
                            try { resolve(JSON.parse(rawData)); } catch (e) { resolve(rawData); }
                        } else { reject(new Error(`HTTP ${res.statusCode}: ${rawData}`)); }
                    });
                });
                req.on('error', (e) => reject(e));
                req.on('timeout', () => { req.destroy(); reject(new Error("Timeout")); });
                if (body) req.write(bodyStr);
                req.end();
            });
        };

        const pollDevice = async () => {
            if (node.isPolling) return;
            node.isPolling = true;

            try {
                // 1. Live Telemetry
                const mData = await executeHttp('/api/readInfo', 'POST', { page: "pageMData" });
                node.send([{ topic: "telemetry", deviceId: node.deviceId, payload: mData }, null]); // Output 1

                // 2. Fetch File Indices & Serial
                const pageInfo = await executeHttp('/api/readInfo', 'POST', { page: "pageInfo" });
                if (pageInfo.serial_number) node.deviceId = pageInfo.serial_number;
                const currentIndices = pageInfo.index || [];

                if (node.lastIndices.length === 0) {
                    node.lastIndices = currentIndices;
                } else if (node.fetchEvents) {
                    for (let fid of [FID.EVEPQI, FID.EVENTS]) {
                        let oldIdx = node.lastIndices[fid] || 0;
                        let newIdx = currentIndices[fid] || 0;
                        if (newIdx > oldIdx) {
                            for (let i = oldIdx; i < newIdx; i++) node.fileQueue.push({ fn: FID_NAMES[fid], index: i });
                        }
                    }
                    node.lastIndices = currentIndices;
                }

                // 3. Process Events
                let filesProcessed = 0;
                while (node.fileQueue.length > 0 && filesProcessed < 3) {
                    const fileReq = node.fileQueue.shift();
                    try {
                        const fileData = await executeHttp('/api/readFile', 'POST', { fn: fileReq.fn, addr: 1, index: fileReq.index });
                        node.send([null, { topic: fileReq.fn, deviceId: node.deviceId, payload: fileData }]); // Output 2
                        filesProcessed++;
                    } catch (err) {
                        node.fileQueue.unshift(fileReq); 
                        break; 
                    }
                }
                node.status({ fill: "green", shape: "dot", text: `idle` });
            } catch (err) {
                node.status({ fill: "red", shape: "ring", text: "comm error" });
            }
            node.isPolling = false;
        };

        const pollFft = async () => {
            if (node.isPollingFft || !node.fetchFft) return;
            node.isPollingFft = true;
            try {
                const fftData = await executeHttp('/api/readInfo', 'POST', { page: "pageFFTData" });
                node.send([{ topic: "fft", deviceId: node.deviceId, payload: fftData }, null]); // Output 1
            } catch (err) { }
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

        node.timer = setInterval(pollDevice, node.pollInterval);
        setTimeout(pollDevice, 500);
        if (node.fetchFft) {
            node.fftTimer = setInterval(pollFft, node.fftInterval);
            setTimeout(pollFft, 1500);
        }

        node.on("close", function() { 
            if (node.timer) clearInterval(node.timer); 
            if (node.fftTimer) clearInterval(node.fftTimer); 
        });
    }
    RED.nodes.registerType("hanbreaker", HanBreakerNode);


    // --- InfluxDB Formatter Node ---
    function HanBreakerInfluxNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.on('input', function(msg, send, done) {
            if (!msg.payload) return done();

            let deviceId = msg.deviceId || "unknown_device";
            let batch = [];
            const timestamp = new Date(); 

            // 1. Live Telemetry
            if (msg.topic === "telemetry" && msg.payload.m_data) {
                msg.payload.m_data.forEach((lineData, index) => {
                    batch.push({
                        measurement: "meter_readings",
                        tags: { channel: `channel_${index + 1}`, device: deviceId },
                        fields: {
                            vrms: Number(lineData.vrms || 0),
                            irms: Number(lineData.irms || 0),
                            pActive: Number(lineData.pactive || 0),
                            pApparent: Number(lineData.papparent || 0),
                            freq: Number(lineData.freq || 0),
                            powerFactor: Number(lineData.pfactor || 0),
                            eap: Number(lineData.eap || 0),
                            eam: Number(lineData.eam || 0),
                            vthds: Number(lineData.vthds || 0),
                            ithds: Number(lineData.ithds || 0),
                            relayState: (lineData.relay & 1) === 1 ? 1 : 0,
                            manualMode: (msg.payload._meta && msg.payload._meta.relayManualState) 
                                        ? (msg.payload._meta.relayManualState[index] === 1 ? 1 : 0) : 0
                        },
                        timestamp: timestamp
                    });
                });
            }
            // 2. Harmonics (FFT)
            else if (msg.topic === "fft") {
                for (let ch = 0; ch < 4; ch++) {
                    let vArray = msg.payload[`fft_v${ch}`] || [];
                    let iArray = msg.payload[`fft_i${ch}`] || [];

                    for (let h = 0; h <= 50; h++) {
                        let vVal = vArray[h] !== undefined ? vArray[h] : null;
                        let iVal = iArray[h] !== undefined ? iArray[h] : null;

                        if (vVal !== null || iVal !== null) {
                            batch.push({
                                measurement: "harmonics",
                                tags: { channel: `channel_${ch + 1}`, device: deviceId, harmonic: h.toString() },
                                fields: { vfft: Number(vVal || 0), ifft: Number(iVal || 0) },
                                timestamp: timestamp
                            });
                        }
                    }
                }
            }
            // 3. EVEPQI (Power Quality Events)
            else if (msg.topic === "EVEPQI" && msg.payload.logevepqi) {
                let ev = msg.payload.logevepqi;
                batch.push({
                    measurement: "pqi_events",
                    tags: { channel: `channel_${ev.channel + 1}`, device: deviceId, type: ev.type },
                    fields: { duration: Number(ev.duration || 0), value: Number(ev.value || 0), dvss: Number(ev.dvss || 0) },
                    timestamp: new Date(ev.utc)
                });
            }
            // 4. EVENTS (System/Relay Events)
            else if (msg.topic === "EVENTS" && msg.payload.logevents) {
                let ev = msg.payload.logevents;
                batch.push({
                    measurement: "system_events",
                    tags: { device: deviceId, type: ev.type },
                    fields: { state: Number(ev.state || 0), oldvalue: String(ev.oldvalue || ""), newvalue: String(ev.newvalue || "") },
                    timestamp: new Date(ev.utc)
                });
            }

            if (batch.length > 0) {
                msg.payload = batch;
                send(msg);
            }
            if (done) done();
        });
    }
    RED.nodes.registerType("hanbreaker-influx", HanBreakerInfluxNode);
};