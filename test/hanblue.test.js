'use strict';
// The HANblue node and the InfluxDB formatter's HANblue points in a real Node-RED runtime, against
// the HANblue simulator of the ion-lan repository. See test/support.js.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { control, forbiddenRequests, helper, loadFlow, skip, sleep, startSimulator, unloadFlow, waitFor } = require('./support');

const DEVICE_ID = 'sim-hanblue-0001'; // the simulated HANblue's ID in the iON cloud

/** A flow with a HANblue node wired to a helper node and to the formatter, and Catch, Complete and Status nodes. */
function hanblueFlow(port) {
    return [
        { id: 'f1', type: 'tab', label: 'test' },
        { id: 'device', z: 'f1', type: 'ion-hanblue-config', host: '127.0.0.1', port: String(port) },
        { id: 'hanblue', z: 'f1', type: 'ion-hanblue', device: 'device', interval: 10, wires: [['readings', 'influx']] },
        { id: 'influx', z: 'f1', type: 'ion-influx', wires: [['points']] },
        { id: 'readings', z: 'f1', type: 'helper' },
        { id: 'points', z: 'f1', type: 'helper' },
        { id: 'catch', z: 'f1', type: 'catch', scope: null, uncaught: false, wires: [['caught']] },
        { id: 'caught', z: 'f1', type: 'helper' },
        { id: 'complete', z: 'f1', type: 'complete', scope: ['hanblue'], wires: [['completed']] },
        { id: 'completed', z: 'f1', type: 'helper' },
        { id: 'status', z: 'f1', type: 'status', scope: ['hanblue'], wires: [['statuses']] },
        { id: 'statuses', z: 'f1', type: 'helper' },
    ];
}

/** Start a simulator ("hanblue", or "relay" for the wrong device) and the flow; run `body`; stop both. */
async function withHANblue(device, args, body) {
    const sim = await startSimulator(device, args);
    try {
        const received = await loadFlow(hanblueFlow(sim.port));
        try {
            await body({ port: sim.port, received, node: helper.getNode('hanblue') });
        } finally {
            await unloadFlow();
        }
        if (device === 'hanblue') assert.deepEqual(await forbiddenRequests(sim.port), [], 'the node used only the routes of SPEC §2');
    } finally {
        await sim.stop();
    }
}

test('sends meter readings, and the formatter makes points of them', { skip }, async () => {
    await withHANblue('hanblue', ['--phases', '3', '--refresh', '0.5'], async ({ received }) => {
        const msg = await waitFor(() => received('readings')[0], 'a reading');
        assert.equal(msg.topic, 'telemetry');
        assert.equal(msg.deviceId, DEVICE_ID);
        const reading = msg.payload;
        assert.equal(reading.supplyOn, true);
        assert.equal(typeof reading.activePower, 'number');
        assert.equal(typeof reading.energyImported, 'number');
        assert.deepEqual(reading.phases.map((p) => p.phase), [1, 2, 3]);
        assert.equal(typeof reading.phases[0].powerFactor, 'number');
        assert.ok(reading.tariffs.length >= 3);

        const status = await waitFor(() => received('statuses').find((m) => /^\d+ W$/.test(m.status.text)), 'a status with the power');
        assert.equal(status.status.fill, 'green');

        const points = (await waitFor(() => received('points')[0], 'points')).payload;
        const meter = points.filter((p) => p.measurement === 'ion_hanblue');
        assert.equal(meter.length, 1);
        assert.deepEqual(meter[0].tags, { device_id: DEVICE_ID });
        assert.equal(meter[0].fields.supply_on, 1);
        assert.equal(meter[0].fields.active_power, reading.activePower);
        assert.equal(meter[0].fields.energy_imported, reading.energyImported);
        assert.ok(Number.isInteger(meter[0].fields.active_tariff));
        const phases = points.filter((p) => p.measurement === 'ion_hanblue_phase');
        assert.deepEqual(phases.map((p) => p.tags.phase), ['1', '2', '3']);
        assert.deepEqual(Object.keys(phases[0].fields).sort(), ['active_power', 'current', 'power_factor', 'voltage']);
        const tariffs = points.filter((p) => p.measurement === 'ion_hanblue_tariff');
        assert.equal(tariffs.length, reading.tariffs.length);
        assert.deepEqual(tariffs[0].tags, { device_id: DEVICE_ID, tariff: '1' });
        assert.equal(received('caught').length, 0);
    });
});

test('a message reads the meter now, and the status shows a cut supply', { skip }, async () => {
    await withHANblue('hanblue', ['--phases', '1', '--refresh', '0.5'], async ({ port, received, node }) => {
        await waitFor(() => received('readings')[0], 'a reading');
        await control(port, { supply_on: false });
        await sleep(600); // the simulated HANblue reads the meter every 0.5 s
        node.receive({ topic: 'read', payload: null, tag: 'mine' });
        const msg = await waitFor(() => received('readings').find((m) => m.tag === 'mine'), 'the reading asked for');
        assert.equal(msg.topic, 'telemetry');
        assert.equal(msg.payload.supplyOn, false);
        assert.equal(msg.payload.phases.length, 1);
        await waitFor(() => received('completed').find((m) => m.tag === 'mine'), 'the read completed');
        const status = await waitFor(() => received('statuses').find((m) => m.status.text === 'supply off'), 'the status');
        assert.equal(status.status.fill, 'yellow');
        const points = await waitFor(() => received('points').find((m) => m.tag === 'mine'), 'its points');
        assert.equal(points.payload.find((p) => p.measurement === 'ion_hanblue').fields.supply_on, 0);
        assert.equal(received('caught').length, 0);
    });
});

test('a device that is not a HANblue is reported once, and so is a failed read', { skip }, async () => {
    // The relay simulator doesn't know the HANblue's routes, which waiting won't fix.
    await withHANblue('relay', [], async ({ received, node }) => {
        const caught = await waitFor(() => received('caught')[0], 'the error');
        assert.match(caught.error.message, /^Can't read the HANblue: /);
        assert.equal(caught.topic, 'error');
        await waitFor(() => received('statuses').find((m) => m.status.fill === 'red'), 'a red status');
        await sleep(2000);
        assert.equal(received('caught').length, 1);

        node.receive({ payload: 'now', tag: 'mine' });
        const failed = await waitFor(() => received('caught').find((m) => m.tag === 'mine'), 'the failed read');
        assert.match(failed.error.message, /Error: /);
        await sleep(500);
        assert.equal(received('caught').length, 2);
        assert.equal(received('readings').length, 0);
    });
});

test('a reading asked for again makes the same points, stamped with the meter\'s time', { skip }, async () => {
    // The simulated HANblue reads the meter once a minute, so both messages carry one reading.
    await withHANblue('hanblue', ['--phases', '3', '--refresh', '60'], async ({ received, node }) => {
        const first = await waitFor(() => received('readings')[0], 'a reading');
        node.receive({ tag: 'again' });
        const again = await waitFor(() => received('readings').find((m) => m.tag === 'again'), 'the reading asked for');
        assert.equal(new Date(again.payload.time).getTime(), new Date(first.payload.time).getTime());
        const batches = await waitFor(() => (received('points').length >= 2 ? received('points') : null), 'two batches of points');
        const stamps = batches.map((m) => m.payload.map((p) => new Date(p.timestamp).getTime()));
        assert.deepEqual(new Set(stamps.flat()), new Set([new Date(first.payload.time).getTime()]), 'every point has the meter\'s time');
        assert.equal(stamps[0].length, stamps[1].length);
    });
});

test('a HANblue node whose device settings can\'t be used fails each read', { skip }, async () => {
    const flow = hanblueFlow(1).map((item) => (item.id === 'device' ? { ...item, host: 'https://127.0.0.1' } : item));
    const received = await loadFlow(flow);
    try {
        helper.getNode('hanblue').receive({ tag: 'mine' });
        const caught = await waitFor(() => received('caught').find((m) => m.tag === 'mine'), 'the failed read');
        assert.equal(caught.error.message, 'Error: No usable device settings: The HANblue serves plain HTTP only: give its address without https://.');
    } finally {
        await unloadFlow();
    }
});
