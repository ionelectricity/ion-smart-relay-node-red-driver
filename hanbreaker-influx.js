module.exports = function(RED) {
    "use strict";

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
                            pActive: Number(lineData.pactive !== undefined ? lineData.pactive : 0),
                            pApparent: Number(lineData.papparent !== undefined ? lineData.papparent : 0),
                            freq: Number(lineData.freq || 0),
                            powerFactor: Number(lineData.pfactor !== undefined ? lineData.pfactor : 0),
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