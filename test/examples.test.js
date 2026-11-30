'use strict';
// The example flows in examples/, as Node-RED's editor imports them, run against the simulator.
// Their debug nodes become helper nodes with the same ids, so the tests see what they would show.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { deviceState, forbiddenRequests, helper, loadFlow, skip, startSimulator, unloadFlow, waitFor } = require('./support');

const EXAMPLES = path.join(__dirname, '..', 'examples');

/** An example flow on a tab of its own, with its devices at `addresses` ({ type: port }). */
function exampleFlow(file, ports) {
    const flow = JSON.parse(fs.readFileSync(path.join(EXAMPLES, file), 'utf8'));
    const nodes = flow.map((node) => {
        if (node.type.endsWith('-config')) return { ...node, host: '127.0.0.1', port: String(ports[node.type]), https: 'false' };
        if (node.type === 'debug') return { id: node.id, name: node.name, type: 'helper', z: 'f1', x: node.x, y: node.y };
        return { ...node, z: 'f1' };
    });
    return [{ id: 'f1', type: 'tab', label: file }, ...nodes];
}

/** The node of `flow` with this name. */
const named = (flow, type, name) => flow.find((node) => node.type === type && node.name === name).id;

test('examples/hanblue.json sends the meter readings', { skip }, async () => {
    const sim = await startSimulator('hanblue', ['--phases', '3', '--refresh', '0.5']);
    try {
        const flow = exampleFlow('hanblue.json', { 'ion-hanblue-config': sim.port });
        const received = await loadFlow(flow, {});
        try {
            const power = named(flow, 'helper', 'Power');
            const first = await waitFor(() => received(power)[0], 'the power');
            assert.match(first.payload.direction, /^(import|export)$/);
            assert.equal(first.payload.phases.length, 3);
            helper.getNode(named(flow, 'inject', 'Read now')).receive({});
            await waitFor(() => received(power).length >= 2, 'the reading asked for');
            const points = await waitFor(() => received(named(flow, 'helper', 'InfluxDB points'))[0], 'points');
            assert.equal(points.payload[0].measurement, 'ion_hanblue');
        } finally {
            await unloadFlow();
        }
        assert.deepEqual(await forbiddenRequests(sim.port), []);
    } finally {
        await sim.stop();
    }
});

test('examples/relay-groups.json reads the relay and switches group 1', { skip }, async () => {
    const sim = await startSimulator('relay', ['--refresh', '0.5', '--apply-delay', '0.2', '--groups', '1,2,2,3']);
    try {
        const flow = exampleFlow('relay-groups.json', { 'ion-smart-relay-config': sim.port });
        const received = await loadFlow(flow, {});
        const press = (name) => helper.getNode(named(flow, 'inject', name)).receive({});
        const done = (topic, count) => waitFor(() => received(named(flow, 'helper', 'Done')).filter((m) => m.topic === topic).length >= count, `${topic} done`);
        try {
            const group1 = named(flow, 'helper', 'Group 1');
            const first = await waitFor(() => received(group1)[0], 'group 1');
            assert.deepEqual(first.payload.channels, [1]);
            assert.equal(first.payload.mode, 'schedule');
            assert.equal(typeof first.payload.power, 'number');

            press('Group 1: manual override');
            await done('setMode', 1);
            press('Group 1 on');
            await done('turnOn', 1);
            assert.equal((await deviceState(sim.port)).on[0], true);
            press('Group 1 off');
            await done('turnOff', 1);
            assert.equal((await deviceState(sim.port)).on[0], false);
            press('Group 1: back to its schedule');
            await done('setMode', 2);
            press('Release locked groups');
            await done('release', 1);
            press('Every group: managed');
            await done('setMode', 3);
            assert.deepEqual(Object.values((await deviceState(sim.port)).modes).map((mode) => mode.split('_')[0]), ['managed', 'managed', 'managed']);

            // A group under demand management takes no switch command: the Errors debug node shows why.
            press('Group 1 on');
            const error = await waitFor(() => received(named(flow, 'helper', 'Errors'))[0], 'the refusal');
            assert.match(error.error.message, /^RelayModeError: .*group 1 \(managed\)/i);

            const events = received(named(flow, 'helper', 'Events'));
            await waitFor(() => events.some((m) => m.topic === 'relay_changed'), 'a relay change');
            const points = await waitFor(() => received(named(flow, 'helper', 'InfluxDB points')).find((m) => m.payload.some((p) => p.measurement === 'relay_groups')), 'points');
            assert.equal(points.payload.filter((p) => p.measurement === 'relay_groups').length, 3);
        } finally {
            await unloadFlow();
        }
        assert.deepEqual(await forbiddenRequests(sim.port), []);
    } finally {
        await sim.stop();
    }
});
