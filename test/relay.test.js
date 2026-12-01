'use strict';
// The relay node and the InfluxDB formatter in a real Node-RED runtime, against the relay
// simulator of the ion-lan repository. They run only when ION_LAN_SIMULATOR names the simulator
// script; see test/support.js.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
    command, control, deviceState, forbiddenRequests, helper, loadFlow, requestCount, skip, sleep, startSimulator, unloadFlow, waitFor,
} = require('./support');

const SERIAL = 'SIM00001'; // the simulated relay's serial number
const FAST = ['--refresh', '0.5', '--apply-delay', '0.2']; // a relay that measures and switches quickly

/**
 * A flow with a relay node whose outputs go to helper nodes and to the InfluxDB formatter, and
 * Catch, Complete and Status nodes, each wired to a helper node.
 */
function relayFlow(port, settings = {}) {
    return [
        { id: 'f1', type: 'tab', label: 'test' },
        { id: 'device', z: 'f1', type: 'ion-smart-relay-config', host: '127.0.0.1', port: String(port), https: 'false' },
        {
            id: 'relay', z: 'f1', type: 'ion-smart-relay', device: 'device',
            pollInterval: 3, fetchEvents: true, fetchFft: false, fftInterval: 5, ...settings,
            wires: [['telemetry', 'influx'], ['events', 'influx']],
        },
        { id: 'influx', z: 'f1', type: 'ion-influx', wires: [['points']] },
        { id: 'telemetry', z: 'f1', type: 'helper' },
        { id: 'events', z: 'f1', type: 'helper' },
        { id: 'points', z: 'f1', type: 'helper' },
        { id: 'catch', z: 'f1', type: 'catch', scope: null, uncaught: false, wires: [['caught']] },
        { id: 'caught', z: 'f1', type: 'helper' },
        { id: 'complete', z: 'f1', type: 'complete', scope: ['relay'], wires: [['completed']] },
        { id: 'completed', z: 'f1', type: 'helper' },
        { id: 'status', z: 'f1', type: 'status', scope: ['relay'], wires: [['statuses']] },
        { id: 'statuses', z: 'f1', type: 'helper' },
    ];
}

/** Start a simulated relay and a flow around it; run `body`; stop both, whatever happens. */
async function withRelay(simulatorArgs, settings, credentials, body) {
    const sim = await startSimulator('relay', [...FAST, ...simulatorArgs]);
    try {
        const received = await loadFlow(relayFlow(sim.port, settings), { device: credentials });
        try {
            await body({ port: sim.port, received, relay: helper.getNode('relay') });
        } finally {
            await unloadFlow();
        }
        assert.deepEqual(await forbiddenRequests(sim.port), [], 'the node used only the routes of SPEC §2');
    } finally {
        await sim.stop();
    }
}

/** The first message after the first `mark` ones from the helper node `id` that passes `check`. */
function after(received, id, mark, check, what) {
    return waitFor(() => received(id).slice(mark).find(check), what);
}

/** The groups of a reading as [group, channels] pairs. */
const layout = (reading) => reading.groups.map((g) => [g.group, [...g.channels]]);

test('sends readings with their channels and groups, and the formatter makes points of them', { skip }, async () => {
    await withRelay(['--groups', '1,1,1,2'], {}, { passcode: '' }, async ({ port, received }) => {
        const msg = await waitFor(() => received('telemetry').find((m) => m.deviceId === SERIAL), 'a reading');
        assert.equal(msg.topic, 'telemetry');
        const reading = msg.payload;
        assert.equal(reading.channels.length, 4);
        assert.deepEqual(reading.channels.map((c) => c.group), [1, 1, 1, 2]);
        assert.deepEqual(layout(reading), [[1, [1, 2, 3]], [2, [4]]]);
        const state = await deviceState(port);
        for (const group of reading.groups) {
            assert.equal(group.mode, 'schedule');
            assert.equal(group.modeCause, null);
            assert.equal(group.locked, false);
            assert.equal(group.switchable, false);
            assert.equal(group.on, state.on[group.channels[0] - 1]);
        }
        for (const channel of reading.channels) {
            assert.equal(typeof channel.voltage, 'number');
            assert.equal(channel.relayOn, state.on[channel.channel - 1]);
            assert.equal('mode' in channel, false, 'channels have no mode any more');
        }

        // The status names each group's state.
        const status = await waitFor(() => received('statuses').find((m) => /^G1 (on|off) · G2 (on|off)$/.test(m.status.text)), 'a status');
        assert.equal(status.status.fill, 'green');

        // The formatter: a point per channel tagged with its group, and a point per group.
        const points = await waitFor(() => received('points').find((m) => m.payload.some((p) => p.measurement === 'relay_groups')), 'points');
        const channels = points.payload.filter((p) => p.measurement === 'meter_readings');
        assert.deepEqual(channels.map((p) => p.tags), [
            { device: SERIAL, channel: '1', group: '1' },
            { device: SERIAL, channel: '2', group: '1' },
            { device: SERIAL, channel: '3', group: '1' },
            { device: SERIAL, channel: '4', group: '2' },
        ]);
        assert.deepEqual(Object.keys(channels[0].fields).sort(), [
            'eam', 'eap', 'freq', 'irms', 'ithds', 'pActive', 'pApparent', 'powerFactor', 'relayState', 'vrms', 'vthds',
        ]);
        const groups = points.payload.filter((p) => p.measurement === 'relay_groups');
        assert.deepEqual(groups.map((p) => p.tags), [{ device: SERIAL, group: '1' }, { device: SERIAL, group: '2' }]);
        assert.deepEqual(groups.map((p) => p.fields.channels), ['1,2,3', '4']);
        assert.deepEqual(groups.map((p) => p.fields.mode), ['schedule', 'schedule']);
        assert.equal(received('caught').length, 0);
    });
});

test('switches groups and sets their modes; a refused command sends nothing and is caught once', { skip }, async () => {
    await withRelay(['--groups', '1,1,1,2'], {}, { passcode: '' }, async ({ port, received, relay }) => {
        await waitFor(() => received('telemetry').length > 0, 'a reading');

        // A group on its schedule takes no switch command: the node refuses it and sends nothing.
        let error = await command(received, relay, { topic: 'turnOn', payload: { groups: 2 } });
        assert.match(error.message, /^RelayModeError: .*group 2 \(schedule\)/);
        // The advice names the message to send, not the package's method.
        assert.match(error.message, /a setMode command \(msg\.topic "setMode", msg\.payload \{"groups": 2, "mode": "manual_override"\}\)/);
        assert.doesNotMatch(error.message, /RelayMode\./);
        assert.equal(await requestCount(port, 'PATCH /api/relays'), 0);

        error = await command(received, relay, { topic: 'setMode', payload: { groups: [2], mode: 'manual_override' } });
        assert.equal(error, null);
        assert.equal((await deviceState(port)).modes.group_2, 'manual_override');
        assert.equal((await deviceState(port)).modes.group_1, 'schedule', 'only group 2 changed');

        error = await command(received, relay, { topic: 'turnOn', payload: { groups: '2' } });
        assert.equal(error, null);
        assert.equal((await deviceState(port)).on[3], true);

        const mark = received('events').length;
        error = await command(received, relay, { topic: 'switch', payload: { states: { 2: 'off' } } });
        assert.equal(error, null);
        assert.equal((await deviceState(port)).on[3], false);
        const switchedOff = (m) => m.topic === 'relay_changed' && m.payload.changes.some((c) => c.channel === 4 && !c.on);
        const changed = await after(received, 'events', mark, switchedOff, 'a relay change');
        assert.equal(changed.deviceId, SERIAL);
        assert.deepEqual(changed.payload.changes.map((c) => [c.channel, c.on]), [[4, false]]);
        const point = await waitFor(() => received('points').find((m) => m.payload[0].measurement === 'system_events' && /,OFF$/.test(m.payload[0].fields.newvalue)), 'a system event point');
        assert.equal(point.payload[0].tags.type, 'RELAYCHANGED');
        assert.match(point.payload[0].fields.oldvalue, /^(ON|OFF),(ON|OFF),(ON|OFF),ON$/);

        // A reading shows the new mode.
        const shown = await after(received, 'telemetry', 0, (m) => m.payload.groups[1].mode === 'manual_override', 'the new mode');
        assert.equal(shown.payload.groups[1].switchable, true);

        // Every group: setMode without groups.
        error = await command(received, relay, { topic: 'setMode', payload: { mode: 'managed' } });
        assert.equal(error, null);
        const modes = (await deviceState(port)).modes;
        assert.match(modes.group_1, /^managed/);
        assert.match(modes.group_2, /^managed/);
        error = await command(received, relay, { topic: 'setMode', payload: { mode: 'schedule' } });
        assert.equal(error, null);
        assert.deepEqual((await deviceState(port)).modes, { group_1: 'schedule', group_2: 'schedule' });

        // Mistakes, each caught once, and nothing sent for any of them.
        const patches = await requestCount(port, 'PATCH /api/relays') + await requestCount(port, 'PATCH /api/relays/modes');
        const mistakes = [
            [{ topic: 'turnOn', payload: { groups: [3] } }, /^GroupError: /],
            [{ topic: 'setMode', payload: { groups: [1], mode: 'timetable' } }, /^TypeError: setMode needs msg.payload.mode/],
            [{ topic: 'setState', payload: { line: 0, state: true } }, /^TypeError: Unknown command "setState"/],
            [{ topic: 'switch', payload: { states: {} } }, /^TypeError: switch needs msg.payload.states/],
            [{ topic: 'switch', payload: { states: { all: true } } }, /^TypeError: msg.payload.states takes group numbers/],
            [{ topic: 'turnOff', payload: 'all' }, /^TypeError: msg.payload must be an object/],
            [{ topic: 'turnOff', payload: { groups: [1], timeout: -1 } }, /^TypeError: msg.payload.timeout/],
        ];
        for (const [msg, expected] of mistakes) {
            const failure = await command(received, relay, msg);
            assert.ok(failure, `${JSON.stringify(msg)} fails`);
            assert.match(failure.message, expected);
        }
        // An empty list of groups does nothing, and completes.
        assert.equal(await command(received, relay, { topic: 'turnOff', payload: { groups: [] } }), null);
        await sleep(500);
        assert.equal(await requestCount(port, 'PATCH /api/relays') + await requestCount(port, 'PATCH /api/relays/modes'), patches);

        // Each failed command reached the Catch node once, and no other error did.
        const failures = received('caught');
        assert.equal(failures.length, mistakes.length + 1);
        assert.equal(new Set(failures.map((m) => m.commandId)).size, failures.length);
        assert.equal(received('completed').length, 6);
    });
});

test('a locked group takes no command until it is released', { skip }, async () => {
    await withRelay(['--groups', '1,1,2,2'], {}, { passcode: '' }, async ({ port, received, relay }) => {
        await waitFor(() => received('telemetry').length > 0, 'a reading');
        let mark = received('telemetry').length;
        await control(port, { fault: { 2: 'overvoltage' } });
        const tripped = await after(received, 'telemetry', mark, (m) => m.payload.groups[1].locked, 'the trip');
        assert.equal(tripped.payload.groups[1].mode, 'fault');
        assert.equal(tripped.payload.groups[1].modeCause, 'overvoltage');
        const status = await waitFor(() => received('statuses').find((m) => m.status.text.includes('G2 fault')), 'the status');
        assert.equal(status.status.fill, 'yellow');
        const lockedPoint = () => received('points')
            .map((m) => m.payload.find((p) => p.measurement === 'relay_groups' && p.tags.group === '2' && p.fields.locked === 1))
            .find(Boolean);
        const point = await waitFor(lockedPoint, 'a relay_groups point with the lock');
        assert.equal(point.fields.mode, 'fault');
        assert.equal(point.fields.modeCause, 'overvoltage');

        let error = await command(received, relay, { topic: 'turnOn', payload: { groups: 2 } });
        assert.match(error.message, /^RelayLockedError: Group 2 is locked because a protection tripped \(fault_overvoltage\)/);
        assert.match(error.message, /a release command \(msg\.topic "release", msg\.payload \{"groups": 2\}\)/);
        error = await command(received, relay, { topic: 'setMode', payload: { groups: 2, mode: 'schedule' } });
        assert.match(error.message, /^RelayLockedError: /);
        // setMode never releases a lock, not even with manual_override: only release does.
        for (const payload of [{ mode: 'manual_override' }, { groups: [1, 2], mode: 'manual_override' }]) {
            error = await command(received, relay, { topic: 'setMode', payload });
            assert.match(error.message, /^RelayLockedError: Group 2 is locked because a protection tripped \(fault_overvoltage\)\. setMode doesn't release a locked group/);
            assert.match(error.message, /send a release command \(msg\.topic "release", msg\.payload \{"groups": 2\}\)\.$/);
        }
        assert.equal(await requestCount(port, 'PATCH /api/relays'), 0);
        assert.equal(await requestCount(port, 'PATCH /api/relays/modes'), 0);
        assert.deepEqual((await deviceState(port)).modes, { group_1: 'schedule', group_2: 'fault_overvoltage' });

        // release takes only the locked groups among those it names: group 1 keeps its schedule.
        // Sent together with a switch command, it runs first: the node carries out commands one
        // at a time, in order.
        const [released, switched] = await Promise.all([
            command(received, relay, { topic: 'release', payload: { groups: [1, 2] } }),
            command(received, relay, { topic: 'turnOn', payload: { groups: [2] } }),
        ]);
        assert.equal(released, null);
        assert.equal(switched, null);
        assert.deepEqual((await deviceState(port)).modes, { group_1: 'schedule', group_2: 'manual_override' });
        assert.deepEqual((await deviceState(port)).on.slice(2), [true, true]);

        // A group switched by hand on the panel; release without groups releases it.
        mark = received('telemetry').length;
        await control(port, { local_control: { 1: false } });
        await after(received, 'telemetry', mark, (m) => m.payload.groups[0].mode === 'local_control', 'local control');
        error = await command(received, relay, { topic: 'turnOn', payload: { groups: 1 } });
        assert.match(error.message, /^RelayLockedError: Group 1 is locked because it was switched by hand on the panel \(local_control\)/);
        error = await command(received, relay, { topic: 'release' });
        assert.equal(error, null);
        assert.equal((await deviceState(port)).modes.group_1, 'manual_override');

        // Nothing locked: release does nothing, and completes.
        assert.equal(await command(received, relay, { topic: 'release' }), null);
        assert.equal(received('caught').length, 5);
    });
});

test('follows an installer regrouping the channels while it runs', { skip }, async () => {
    await withRelay([], {}, { passcode: '' }, async ({ port, received, relay }) => {
        const first = await waitFor(() => received('telemetry')[0], 'a reading');
        assert.deepEqual(layout(first.payload), [[1, [1]], [2, [2]], [3, [3]], [4, [4]]]);

        const mark = received('telemetry').length;
        await control(port, { groups: [1, 1, 2, 2] });
        const changed = await waitFor(() => received('events').find((m) => m.topic === 'groups_changed'), 'groups_changed');
        assert.deepEqual(changed.payload.after, [{ group: 1, channels: [1, 2] }, { group: 2, channels: [3, 4] }]);
        assert.equal(changed.payload.before.length, 4);
        const regrouped = await after(received, 'telemetry', mark, (m) => m.payload.groups.length === 2, 'a reading with two groups');
        assert.deepEqual(regrouped.payload.channels.map((c) => c.group), [1, 1, 2, 2]);

        // The node carries on with the new groups.
        assert.equal(await command(received, relay, { topic: 'setMode', payload: { groups: 2, mode: 'manual_override' } }), null);
        assert.equal(await command(received, relay, { topic: 'turnOff', payload: { groups: 2 } }), null);
        assert.deepEqual((await deviceState(port)).on.slice(2), [false, false]);
        const error = await command(received, relay, { topic: 'turnOn', payload: { groups: 4 } });
        assert.match(error.message, /^GroupError: /);
        assert.equal(received('events').filter((m) => m.topic === 'groups_changed').length, 1);
        assert.equal(received('caught').length, 1);
    });
});

test('sends power-quality and device events, harmonics, and their points', { skip }, async () => {
    await withRelay([], { fetchFft: true }, { passcode: '' }, async ({ port, received }) => {
        await waitFor(() => received('telemetry').some((m) => m.topic === 'telemetry'), 'a reading');
        await control(port, { pq_event: { channel: 2, type: 'DIP', duration: 120, value: 196.0, dvss: 4.0 }, system_event: 'POWERUP' });

        const dip = await waitFor(() => received('events').find((m) => m.topic === 'power_quality_event'), 'a power-quality event');
        assert.equal(dip.payload.channel, 2);
        assert.equal(dip.payload.kind, 'dip');
        const device = await waitFor(() => received('events').find((m) => m.topic === 'device_event'), 'a device event');
        assert.equal(device.payload.rawType, 'POWERUP');

        const pq = await waitFor(() => received('points').find((m) => m.payload[0].measurement === 'pqi_events'), 'a pqi_events point');
        assert.deepEqual(pq.payload[0].tags, { device: SERIAL, channel: '2', type: 'DIP' });
        assert.deepEqual(pq.payload[0].fields, { duration: 120, value: 196, dvss: 4 });
        const system = await waitFor(() => received('points').find((m) => m.payload[0].measurement === 'system_events'), 'a system_events point');
        assert.equal(system.payload[0].tags.type, 'POWERUP');

        const fft = await waitFor(() => received('telemetry').find((m) => m.topic === 'fft'), 'harmonics', 15000);
        assert.equal(fft.payload.channels.length, 4);
        assert.equal(fft.payload.channels[0].voltage.length, 51);
        const harmonics = await waitFor(() => received('points').find((m) => m.payload[0].measurement === 'harmonics'), 'harmonics points');
        assert.equal(harmonics.payload.length, 4 * 51);
        assert.deepEqual(harmonics.payload[3].tags, { device: SERIAL, channel: '1', harmonic: '3' });
        assert.equal(received('caught').length, 0);
    });
});

test('waits for a relay that is still starting', { skip }, async () => {
    await withRelay(['--not-ready', '4'], {}, { passcode: '' }, async ({ received }) => {
        const msg = await waitFor(() => received('telemetry')[0], 'a reading', 30000);
        assert.equal(msg.payload.groups.length, 4);
        assert.equal(received('caught').length, 0);
    });
});

test('reads a relay that requires its passcode', { skip }, async () => {
    await withRelay(['--passcode', '01234567'], {}, { passcode: '01234567' }, async ({ received }) => {
        const msg = await waitFor(() => received('telemetry')[0], 'a reading');
        assert.equal(msg.deviceId, SERIAL);
        assert.equal(received('caught').length, 0);
    });
});

test('reports a wrong passcode once, to the Catch nodes', { skip }, async () => {
    await withRelay(['--passcode', '01234567'], {}, { passcode: '76543210' }, async ({ received }) => {
        const caught = await waitFor(() => received('caught')[0], 'the error');
        assert.match(caught.error.message, /^Can't read the relay: /);
        assert.equal(caught.topic, 'error');
        assert.equal(caught.payload.name, 'AuthenticationError');
        await waitFor(() => received('statuses').find((m) => m.status.fill === 'red' && m.status.text === 'passcode or certificate refused'), 'a red status');
        await sleep(4000);
        assert.equal(received('caught').length, 1);
        assert.equal(received('telemetry').length, 0);
    });
});

test('an empty or mistyped selection never widens to every group', { skip }, async () => {
    await withRelay([], {}, { passcode: '' }, async ({ port, received, relay }) => {
        await waitFor(() => received('telemetry').length > 0, 'a reading');
        assert.equal(await command(received, relay, { topic: 'setMode', payload: { mode: 'manual_override' } }), null);
        assert.equal(await command(received, relay, { topic: 'turnOn' }), null, 'no payload: every group');
        assert.deepEqual((await deviceState(port)).on, [true, true, true, true]);
        const sent = async () => await requestCount(port, 'PATCH /api/relays') + await requestCount(port, 'PATCH /api/relays/modes');
        const before = await sent();

        // No group named: nothing to do, whatever form the empty selection takes.
        for (const groups of ['', null, [], [].join(',')]) {
            assert.equal(await command(received, relay, { topic: 'turnOff', payload: { groups } }), null, `groups ${JSON.stringify(groups)}`);
        }
        // A key the command doesn't take, an old payload, and topics that aren't commands.
        const refused = [
            [{ topic: 'turnOff', payload: { group: 2 } }, /^TypeError: turnOff takes groups, timeout in msg.payload, not "group"\.$/],
            [{ topic: 'turnOff', payload: { line: 0, state: false } }, /^TypeError: turnOff takes groups, timeout in msg.payload, not "line", "state"\.$/],
            [{ topic: 'setMode', payload: { groups: [1], mode: 'managed', state: true } }, /^TypeError: setMode takes groups, mode, timeout/],
            [{ topic: 'constructor', payload: { groups: [2] } }, /^TypeError: Unknown command "constructor"/],
            [{ topic: '__proto__' }, /^TypeError: Unknown command "__proto__"/],
            [{ topic: 'hasOwnProperty' }, /^TypeError: Unknown command "hasOwnProperty"/],
        ];
        for (const [msg, expected] of refused) {
            const error = await command(received, relay, msg);
            assert.ok(error, `${JSON.stringify(msg)} fails`);
            assert.match(error.message, expected);
        }
        await sleep(300);
        assert.equal(await sent(), before, 'nothing was sent');
        assert.deepEqual((await deviceState(port)).on, [true, true, true, true]);
        assert.deepEqual(Object.values((await deviceState(port)).modes), ['manual_override', 'manual_override', 'manual_override', 'manual_override']);
        assert.equal(received('caught').length, refused.length);
    });
});

test('a command the relay doesn\'t carry out times out, with advice in flow terms', { skip }, async () => {
    await withRelay([], {}, { passcode: '' }, async ({ port, received, relay }) => {
        await waitFor(() => received('telemetry').length > 0, 'a reading');
        assert.equal(await command(received, relay, { topic: 'setMode', payload: { groups: 2, mode: 'manual_override' } }), null);
        await control(port, { stuck: [2] });
        assert.equal((await deviceState(port)).on[1], true, 'group 2 starts on');
        const error = await command(received, relay, { topic: 'turnOff', payload: { groups: 2, timeout: 2 } });
        assert.match(error.message, /^CommandTimeoutError: Group 2 didn't switch off within 2 s/);
        assert.match(error.message, /the node's next reading shows the groups' states/);
        assert.doesNotMatch(error.message, /read\(\)/);
        assert.equal(received('caught').length, 1);
    });
});

test('stopping the flow waits for the command under way, and drops the queued ones', { skip }, async () => {
    const sim = await startSimulator('relay', FAST);
    try {
        const received = await loadFlow(relayFlow(sim.port), { device: { passcode: '' } });
        let loaded = true;
        try {
            const relay = helper.getNode('relay');
            // The helper stops recording the log before it stops the flows, so catch the node's warnings here.
            const warnings = [];
            const warn = relay.warn;
            relay.warn = function(message) {
                warnings.push(message);
                return warn.call(this, message);
            };
            await waitFor(() => received('telemetry').length > 0, 'a reading');
            assert.equal(await command(received, relay, { topic: 'setMode', payload: { groups: 1, mode: 'manual_override' } }), null);
            await control(sim.port, { apply_delay: 1.5 });
            relay.receive({ topic: 'turnOff', payload: { groups: 1 } }); // under way when the flow stops
            relay.receive({ topic: 'turnOn', payload: { groups: 1 } }); // still waiting: dropped
            await sleep(300);
            const started = Date.now();
            loaded = false;
            await unloadFlow();
            assert.ok(Date.now() - started > 1000, 'the flow waited for the command under way');
            const state = await deviceState(sim.port);
            assert.equal(state.on[0], false, 'the command under way was carried out');
            assert.equal(state.requests['PATCH /api/relays'], 1, 'the queued command was never sent');
            await sleep(1500);
            const later = await deviceState(sim.port);
            const asked = (s) => Object.entries(s.requests).filter(([route]) => route.includes('/api/')).reduce((sum, [, n]) => sum + n, 0);
            assert.equal(asked(later), asked(state), 'nothing reached the relay after the flow stopped');
            assert.deepEqual(warnings, ["The flow stopped before 1 command could be sent, so it wasn't."]);
        } finally {
            if (loaded) await unloadFlow();
        }
    } finally {
        await sim.stop();
    }
});

test('the status shows when the readings stop', { skip }, async () => {
    const sim = await startSimulator('relay', FAST);
    try {
        const received = await loadFlow(relayFlow(sim.port), { device: { passcode: '' } });
        try {
            await waitFor(() => received('statuses').find((m) => m.status.fill === 'green'), 'a green status');
            await sim.stop();
            const status = await waitFor(() => received('statuses').find((m) => /^no reading for \d+ s$/.test(m.status.text)), 'the outage', 30000);
            assert.equal(status.status.fill, 'yellow');
            assert.equal(received('caught').length, 0, 'an outage is waited out, not reported as an error');
        } finally {
            await unloadFlow();
        }
    } finally {
        await sim.stop();
    }
});

test('a node whose device settings can\'t be used fails each command', { skip }, async () => {
    const flow = relayFlow(1).map((item) => (item.id === 'device' ? { ...item, host: '127.0.0.1/x' } : item));
    const received = await loadFlow(flow, { device: { passcode: '' } });
    try {
        const error = await command(received, helper.getNode('relay'), { topic: 'turnOn' });
        assert.equal(error.message, 'Error: No usable device settings: "127.0.0.1/x": give only the device\'s address, without a path.');
        await sleep(200);
        assert.equal(received('caught').length, 1);
    } finally {
        await unloadFlow();
    }
});
