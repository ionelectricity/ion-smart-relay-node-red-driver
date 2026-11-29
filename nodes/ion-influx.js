module.exports = function(RED) {
    "use strict";

    // --- InfluxDB formatter ---
    // Turns the relay node's messages into an array of InfluxDB points, the input of the
    // "influx batch" node from node-red-contrib-influxdb.
    function InfluxFormatterNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.on('input', function(msg, send, done) {
            if (!msg.payload) return done();

            let deviceId = msg.deviceId || "unknown_device";
            let batch = [];
            const timestamp = new Date();

            // 1. Live Telemetry: a reading of the relay, one point per channel
            if (msg.topic === "telemetry" && Array.isArray(msg.payload.channels)) {
                msg.payload.channels.forEach((channel) => {
                    batch.push({
                        measurement: "meter_readings",
                        tags: { channel: `channel_${channel.channel}`, device: deviceId },
                        fields: {
                            vrms: Number(channel.voltage || 0),
                            irms: Number(channel.current || 0),
                            pActive: Number(channel.activePower || 0),
                            pApparent: Number(channel.apparentPower || 0),
                            freq: Number(channel.frequency || 0),
                            powerFactor: Number(channel.powerFactor || 0),
                            eap: Number(channel.energyImported || 0),
                            eam: Number(channel.energyExported || 0),
                            vthds: Number(channel.voltageThd || 0),
                            ithds: Number(channel.currentThd || 0),
                            relayState: channel.relayOn ? 1 : 0,
                            manualMode: channel.mode === "manual" ? 1 : 0
                        },
                        timestamp: timestamp
                    });
                });
            }
            // 2. Harmonics: each channel's spectrum, one point per harmonic. Harmonic 0 is the DC component.
            else if (msg.topic === "fft" && Array.isArray(msg.payload.channels)) {
                msg.payload.channels.forEach((channel) => {
                    const voltage = channel.voltage || [];
                    const current = channel.current || [];
                    for (let h = 0; h < Math.max(voltage.length, current.length); h++) {
                        batch.push({
                            measurement: "harmonics",
                            tags: { channel: `channel_${channel.channel}`, device: deviceId, harmonic: h.toString() },
                            fields: { vfft: Number(voltage[h] || 0), ifft: Number(current[h] || 0) },
                            timestamp: timestamp
                        });
                    }
                });
            }
            // 3. Power-quality events: duration in ms, the voltage and its steady-state change in V
            else if (msg.topic === "power_quality_event") {
                const ev = msg.payload;
                batch.push({
                    measurement: "pqi_events",
                    tags: { channel: `channel_${ev.channel}`, device: deviceId, type: ev.rawType },
                    fields: {
                        duration: Math.round(Number(ev.duration || 0) * 1000),
                        value: Number(ev.voltage || 0),
                        dvss: Number(ev.steadyStateChange || 0)
                    },
                    timestamp: new Date(ev.time)
                });
            }
            // 4. System events: relay changes, power-ups and clock changes. oldvalue and newvalue hold the
            // relays before and after, line 1 first, such as "ON,ON,OFF,OFF", or the device clock in ISO 8601.
            else if (msg.topic === "relay_changed" || msg.topic === "device_event") {
                const ev = msg.payload;
                const changed = msg.topic === "relay_changed";
                const relays = (states) => Array.from(states || [], (on) => (on ? "ON" : "OFF")).join(",");
                const clock = (time) => (time ? new Date(time).toISOString() : "");
                batch.push({
                    measurement: "system_events",
                    tags: { device: deviceId, type: changed ? "RELAYCHANGED" : ev.rawType },
                    fields: {
                        state: 0,
                        oldvalue: changed ? relays(ev.before) : clock(ev.clockBefore),
                        newvalue: changed ? relays(ev.after) : clock(ev.clockAfter)
                    },
                    timestamp: new Date(ev.time)
                });
            }

            if (batch.length > 0) {
                msg.payload = batch;
                send(msg);
            }
            if (done) done();
        });
    }
    RED.nodes.registerType("ion-influx", InfluxFormatterNode);
};
