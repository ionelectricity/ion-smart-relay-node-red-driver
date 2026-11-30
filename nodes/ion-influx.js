module.exports = function(RED) {
    "use strict";

    const number = (value) => Number(value || 0);
    const flag = (value) => (value ? 1 : 0);

    /** The points of a relay reading: one per channel, tagged with its group, and one per group. */
    function readingPoints(reading, device, timestamp) {
        const points = reading.channels.map((channel) => ({
            measurement: "meter_readings",
            tags: { device, channel: String(channel.channel), group: String(channel.group) },
            fields: {
                vrms: number(channel.voltage),
                irms: number(channel.current),
                pActive: number(channel.activePower),
                pApparent: number(channel.apparentPower),
                freq: number(channel.frequency),
                powerFactor: number(channel.powerFactor),
                eap: number(channel.energyImported),
                eam: number(channel.energyExported),
                vthds: number(channel.voltageThd),
                ithds: number(channel.currentThd),
                relayState: flag(channel.relayOn)
            },
            timestamp
        }));
        for (const group of reading.groups || []) {
            points.push({
                measurement: "relay_groups",
                tags: { device, group: String(group.group) },
                fields: {
                    relayState: flag(group.on),
                    mode: String(group.mode || ""),
                    modeCause: String(group.modeCause || ""),
                    locked: flag(group.locked),
                    switchable: flag(group.switchable),
                    channels: (group.channels || []).join(",")
                },
                timestamp
            });
        }
        return points;
    }

    /** The points of the relay's harmonics: one per channel and harmonic. Harmonic 0 is the DC component. */
    function harmonicsPoints(harmonics, device, timestamp) {
        const points = [];
        for (const channel of harmonics.channels) {
            const voltage = channel.voltage || [];
            const current = channel.current || [];
            for (let h = 0; h < Math.max(voltage.length, current.length); h++) {
                points.push({
                    measurement: "harmonics",
                    tags: { device, channel: String(channel.channel), harmonic: String(h) },
                    fields: { vfft: number(voltage[h]), ifft: number(current[h]) },
                    timestamp
                });
            }
        }
        return points;
    }

    /** A power-quality event: duration in ms, the voltage and its steady-state change in V. */
    function powerQualityPoint(event, device) {
        return {
            measurement: "pqi_events",
            tags: { device, channel: String(event.channel), type: event.rawType },
            fields: {
                duration: Math.round(number(event.duration) * 1000),
                value: number(event.voltage),
                dvss: number(event.steadyStateChange)
            },
            timestamp: new Date(event.time)
        };
    }

    /**
     * A system event: a relay change, a power-up or a clock change. oldvalue and newvalue hold the
     * relays before and after, channel 1 first, such as "ON,ON,OFF,OFF", or the device clock in ISO 8601.
     */
    function systemPoint(event, device, changed) {
        const relays = (states) => Array.from(states || [], (on) => (on ? "ON" : "OFF")).join(",");
        const clock = (time) => (time ? new Date(time).toISOString() : "");
        return {
            measurement: "system_events",
            tags: { device, type: changed ? "RELAYCHANGED" : event.rawType },
            fields: {
                state: 0,
                oldvalue: changed ? relays(event.before) : clock(event.clockBefore),
                newvalue: changed ? relays(event.after) : clock(event.clockAfter)
            },
            timestamp: new Date(event.time)
        };
    }

    // --- InfluxDB formatter ---
    // Turns the relay node's messages into an array of InfluxDB points, the input of the
    // "influx batch" node from node-red-contrib-influxdb. Other messages pass nothing on.
    function InfluxFormatterNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.on("input", function(msg, send, done) {
            const payload = msg.payload;
            const device = msg.deviceId || "unknown_device";
            const timestamp = new Date();
            let points = [];
            if (payload && typeof payload === "object") {
                if (msg.topic === "telemetry" && Array.isArray(payload.channels)) points = readingPoints(payload, device, timestamp);
                else if (msg.topic === "fft" && Array.isArray(payload.channels)) points = harmonicsPoints(payload, device, timestamp);
                else if (msg.topic === "power_quality_event") points = [powerQualityPoint(payload, device)];
                else if (msg.topic === "relay_changed" || msg.topic === "device_event") points = [systemPoint(payload, device, msg.topic === "relay_changed")];
            }
            if (points.length > 0) {
                msg.payload = points;
                send(msg);
            }
            if (done) done();
        });
    }
    RED.nodes.registerType("ion-influx", InfluxFormatterNode);
};
