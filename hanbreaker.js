const http = require('http');

module.exports = function(RED) {
    "use strict";

    const FID = { EVEPQI: 6, EVENTS: 7 };
    const FID_NAMES = { 6: "EVEPQI", 7: "EVENTS" };

    function HanBreakerConfigNode(n) {
        RED.nodes.createNode(this, n);
        this.host = n.host;
        this.port = n.port || 80;
    }
    RED.nodes.registerType("hanbreaker-config", HanBreakerConfigNode);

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
        node.deviceMode = "4F"; 
        node.deviceId = "Unknown_MAC";
        node.lastIndices = [];
        node.fileQueue = [];

        if (!node.device) return node.status({ fill: "red", shape: "ring", text: "Missing Device Config" });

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

        const initDevice = async () => {
            try {
                const info = await executeHttp('/api/deviceInfo', 'GET');
                if (info && info.deviceMode) node.deviceMode = info.deviceMode;
            } catch (err) { node.warn(`Failed to fetch /api/deviceInfo.`); }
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

        node.on('input', async function(msg, send, done) {
            try {
                let line = msg.payload.line !== undefined ? parseInt(msg.payload.line) : 0;
                let targetArray = node.deviceMode === "3F+N" ? [1, 1, 1, 1] : [0, 0, 0, 0];
                if (node.deviceMode !== "3F+N") targetArray[line] = 1;

                if (msg.topic === "setMode") {
                    let modeValue = parseInt(msg.payload.mode) === 1 ? 1 : 0;
                    let modeArray = [255, 255, 255, 255];
                    for (let i = 0; i < 4; i++) if (targetArray[i] === 1) modeArray[i] = modeValue;
                    await executeHttp('/api/enableRelayComand', 'POST', { relayMode: modeArray });
                } else if (msg.topic === "setState") {
                    let isTurnOn = (msg.payload.state === true || msg.payload.state === 1 || msg.payload.state === "ON");
                    let cmdObj = isTurnOn ? { setRelay: targetArray } : { resetRelay: targetArray };
                    await executeHttp('/api/relayComand', 'POST', cmdObj);
                }
                if (done) done();
            } catch (err) {
                node.error(`Command failed: ${err.message}`, msg);
                if (done) done(err);
            }
        });

        initDevice().then(() => {
            node.timer = setInterval(pollDevice, node.pollInterval);
            setTimeout(pollDevice, 500); 
            if (node.fetchFft) {
                node.fftTimer = setInterval(pollFft, node.fftInterval);
                setTimeout(pollFft, 1500); 
            }
        });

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