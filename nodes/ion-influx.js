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

    /**
     * Fields from a list of [name, value] pairs, leaving out the values the meter doesn't report
     * (null): InfluxDB keeps a field's type, so a missing value is no field rather than a zero.
     */
    function reported(pairs) {
        const fields = {};
        for (const [name, value] of pairs) {
            if (typeof value === "number" && Number.isFinite(value)) fields[name] = value;
            else if (typeof value === "boolean") fields[name] = flag(value);
        }
        return fields;
    }

    /**
     * When the meter took a HANblue reading, by its own clock, or null. The HANblue's points carry it,
     * so a reading sent twice (once by the node, once asked for by a message) makes its points once.
     */
    function meterTime(reading) {
        if (!reading.time) return null;
        const time = new Date(reading.time);
        return Number.isNaN(time.getTime()) ? null : time;
    }

    /**
     * The points of a HANblue reading, with the names the Telegraf input (ion-telegraf) gives them:
     * the whole installation, each phase and each tariff, tagged with device_id.
     */
    function hanbluePoints(reading, device, timestamp) {
        const tags = { device_id: device };
        const points = [{
            measurement: "ion_hanblue",
            tags,
            fields: reported([
                ["supply_on", reading.supplyOn],
                ["active_power", reading.activePower],
                ["reactive_power", reading.reactivePower],
                ["apparent_power", reading.apparentPower],
                ["current", reading.current],
                ["power_factor", reading.powerFactor],
                ["frequency", reading.frequency],
                ["neutral_current", reading.neutralCurrent],
                ["energy_imported", reading.energyImported],
                ["energy_exported", reading.energyExported],
                ["reactive_energy_imported", reading.reactiveEnergyImported],
                ["reactive_energy_exported", reading.reactiveEnergyExported],
                ["active_tariff", reading.activeTariff]
            ]),
            timestamp
        }];
        for (const phase of reading.phases || []) {
            points.push({
                measurement: "ion_hanblue_phase",
                tags: { ...tags, phase: String(phase.phase) },
                fields: reported([
                    ["voltage", phase.voltage],
                    ["current", phase.current],
                    ["active_power", phase.activePower],
                    ["power_factor", phase.powerFactor]
                ]),
                timestamp
            });
        }
        for (const tariff of reading.tariffs || []) {
            points.push({
                measurement: "ion_hanblue_tariff",
                tags: { ...tags, tariff: String(tariff.tariff) },
                fields: reported([["energy_imported", tariff.energyImported], ["energy_exported", tariff.energyExported]]),
                timestamp
            });
        }
        // InfluxDB refuses a point without fields.
        return points.filter((point) => Object.keys(point.fields).length > 0);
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
                else if (msg.topic === "telemetry" && Array.isArray(payload.phases)) points = hanbluePoints(payload, device, meterTime(payload) || timestamp);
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
