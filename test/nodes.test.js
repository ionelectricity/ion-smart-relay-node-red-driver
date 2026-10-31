'use strict';
// Runs the nodes against the ion-lan relay simulator, in a stand-in for the Node-RED runtime.
//
// The nodes load from the files that package.json names, as Node-RED loads them, and talk to a
// simulated iON Smart Relay. The tests check what the relay node sends, what its commands do,
// and the InfluxDB points the formatter node makes. They run only when ION_LAN_SIMULATOR names
// the simulator script, simulator/ion_sim.py in the ion-lan repository. The simulator needs
// Python 3: python3, or the interpreter that PYTHON names.
//
//   ION_LAN_SIMULATOR=/path/to/ion-lan/simulator/ion_sim.py node --test test/nodes.test.js

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const SIMULATOR = process.env.ION_LAN_SIMULATOR;
const skip = SIMULATOR ? false : 'ION_LAN_SIMULATOR names no simulator script';
const SERIAL = 'SIM00001'; // the simulated relay's serial number

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Start a simulated four-channel relay on a free local port. Resolves to { port, stop() }. */
function startRelay() {
  return new Promise((resolve, reject) => {
    const args = [SIMULATOR, 'relay', '--refresh', '0.5', '--apply-delay', '0.2'];
    const child = spawn(process.env.PYTHON || 'python3', args, { stdio: ['ignore', 'pipe', 'inherit'] });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the simulator stopped with exit code ${code}`)));
    readline.createInterface({ input: child.stdout }).once('line', (line) => {
      let port;
      try {
        ({ port } = JSON.parse(line));
      } catch {
        child.kill();
        reject(new Error(`the simulator didn't start: ${line}`));
        return;
      }
      const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        }
      };
      resolve({ port, stop });
    });
  });
}

/** Drive the simulated relay through its test interface. */
function control(port, actions) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(actions);
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    const options = { host: '127.0.0.1', port, method: 'POST', path: '/__sim/control', headers, agent: false };
    const request = http.request(options, (answer) => {
      answer.resume();
      answer.once('end', () => (answer.statusCode === 200 ? resolve() : reject(new Error(`HTTP ${answer.statusCode}`))));
    });
    request.once('error', reject);
    request.end(body);
  });
}

/** A node, as the stand-in runtime makes it: an EventEmitter that records what it sends and shows. */
class StubNode extends EventEmitter {
  send(msg) { this.sent.push(msg); }
  status(status) { this.statuses.push(status); }
  warn(message) { this.warnings.push(message); }
  error(message) { this.errors.push(message); }
  log() {}
}

/** Load the package's nodes into a stand-in for the Node-RED runtime. */
function loadNodes() {
  const types = new Map();
  const nodes = new Map();
  const RED = {
    nodes: {
      registerType(type, constructor) {
        Object.setPrototypeOf(constructor.prototype, StubNode.prototype);
        types.set(type, constructor);
      },
      createNode(node, config) {
        EventEmitter.call(node);
        const record = { sent: [], statuses: [], warnings: [], errors: [] };
        Object.assign(node, { id: config.id, credentials: config.credentials || {}, ...record });
        nodes.set(config.id, node);
      },
      getNode: (id) => nodes.get(id),
    },
  };
  const pkg = require(path.join(ROOT, 'package.json'));
  for (const file of new Set(Object.values(pkg['node-red'].nodes))) require(path.join(ROOT, file))(RED);

  // The package's three node types, found by their role, so the tests don't depend on the types' names.
  const names = [...types.keys()];
  const configType = names.find((name) => name.endsWith('-config'));
  const formatterType = names.find((name) => name.endsWith('-influx'));
  const relayType = names.find((name) => name !== configType && name !== formatterType);
  assert.equal(names.length, 3, `expected a config node, a relay node and a formatter node, not ${names.join(', ')}`);

  const made = [];
  const make = (type, config) => {
    const node = new (types.get(type))(config);
    made.push(node);
    return node;
  };
  return {
    /** The device settings, for the simulated relay on `port`. */
    config: (port, settings = {}) => make(configType, { id: 'device', host: '127.0.0.1', port, ...settings }),
    /** The relay node, polling as often as it allows. */
    relay: (settings = {}) => make(relayType, {
      id: 'relay', device: 'device', pollInterval: 3, fetchEvents: true, fetchFft: false, fftInterval: 10, ...settings,
    }),
    /** The node that turns the relay node's messages into InfluxDB points. */
    formatter: () => make(formatterType, { id: 'formatter' }),
    /** Close every node made, as the runtime does when it stops the flows. */
    closeAll: () => Promise.all(made.splice(0).map(closeNode)),
  };
}

/** Run a node's close handlers as the runtime does: with (removed, done), with (done), or with nothing. */
function closeNode(node) {
  return Promise.all(node.listeners('close').map((listener) => new Promise((resolve) => {
    if (listener.length === 0) {
      listener.call(node);
      resolve();
    } else {
      listener.apply(node, listener.length === 2 ? [false, resolve] : [resolve]);
    }
  })));
}

/** Pass a message to a node's input, and wait until the node calls done(). */
function input(node, msg) {
  return new Promise((resolve, reject) => {
    node.emit('input', msg, (out) => node.send(out), (error) => (error ? reject(error) : resolve()));
  });
}

/** The messages a node has sent on output `index`, counting from 0. */
function outputs(node, index) {
  return node.sent.map((sent) => (Array.isArray(sent) ? sent[index] : index === 0 ? sent : null)).filter(Boolean);
}

/** Wait until check() returns something truthy, and return that. */
async function waitFor(check, what, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** The simulated relay's state, as its test interface reports it. */
function relayState(port) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/__sim/state', agent: false }, (answer) => {
      let text = '';
      answer.setEncoding('utf8');
      answer.on('data', (chunk) => { text += chunk; });
      answer.once('end', () => resolve(JSON.parse(text)));
    }).once('error', reject);
  });
}

const METER_FIELDS = ['vrms', 'irms', 'pActive', 'pApparent', 'freq', 'powerFactor', 'eap', 'eam', 'vthds', 'ithds',
  'relayState', 'manualMode'].sort();

test('publishes readings that the formatter turns into meter readings', { skip }, async () => {
  const relay = await startRelay();
  const nodes = loadNodes();
  try {
    nodes.config(relay.port);
    const node = nodes.relay();
    // The messages name the device by the relay's serial number, once the node has read it.
    const telemetry = await waitFor(
      () => outputs(node, 0).find((msg) => msg.topic === 'telemetry' && msg.deviceId === SERIAL),
      'a reading of the relay on the first output');

    const formatter = nodes.formatter();
    await input(formatter, structuredClone(telemetry));
    const points = outputs(formatter, 0)[0].payload;
    assert.equal(points.length, 4);
    points.forEach((point, n) => {
      assert.equal(point.measurement, 'meter_readings');
      assert.deepEqual(point.tags, { channel: `channel_${n + 1}`, device: SERIAL });
      assert.ok(point.timestamp instanceof Date);
      assert.deepEqual(Object.keys(point.fields).sort(), METER_FIELDS);
      for (const [name, value] of Object.entries(point.fields)) assert.equal(typeof value, 'number', name);
      assert.ok(Math.abs(point.fields.vrms - 230) < 5, `channel ${n + 1} reads ${point.fields.vrms} V`);
      assert.ok(Math.abs(point.fields.freq - 50) < 1, `channel ${n + 1} reads ${point.fields.freq} Hz`);
    });
    // The simulated relay starts with channels 1 and 2 on, and every channel following its timetable.
    assert.deepEqual(points.map((point) => point.fields.relayState), [1, 1, 0, 0]);
    assert.deepEqual(points.map((point) => point.fields.manualMode), [0, 0, 0, 0]);
    assert.deepEqual(node.errors, []);
  } finally {
    await nodes.closeAll();
    await relay.stop();
  }
});

test('publishes harmonics that the formatter turns into harmonics points', { skip }, async () => {
  const relay = await startRelay();
  const nodes = loadNodes();
  try {
    nodes.config(relay.port);
    const node = nodes.relay({ fetchFft: true, fftInterval: 5 });
    // The first harmonics message comes 1.5 seconds after the node starts.
    const fft = await waitFor(() => outputs(node, 0).find((msg) => msg.topic === 'fft'), 'harmonics on the first output');
    assert.deepEqual(fft.payload.channels.map((channel) => channel.channel), [1, 2, 3, 4]);
    for (const channel of fft.payload.channels) {
      assert.equal(channel.voltage.length, 51);
      assert.equal(channel.current.length, 51);
      assert.ok(channel.voltage[1] > 0.3 && channel.voltage[1] < 0.4, `channel ${channel.channel}: ${channel.voltage[1]}`);
    }

    const formatter = nodes.formatter();
    await input(formatter, structuredClone(fft));
    const points = outputs(formatter, 0)[0].payload;
    assert.equal(points.length, 4 * 51); // one point per channel and harmonic, from 0 (DC) to 50
    assert.ok(points.every((point) => point.measurement === 'harmonics'));
    const fundamental = points.find((point) => point.tags.channel === 'channel_1' && point.tags.harmonic === '1');
    assert.equal(fundamental.fields.vfft, fft.payload.channels[0].voltage[1]);
    assert.deepEqual(Object.keys(fundamental.fields).sort(), ['ifft', 'vfft']);
    assert.deepEqual(node.warnings, []);
    assert.deepEqual(node.errors, []);
  } finally {
    await nodes.closeAll();
    await relay.stop();
  }
});

const MANUAL = 1; // a channel's mode in the simulator's state: 0 is timetable, 1 is manual

test('switches a channel, and its events reach the formatter', { skip }, async () => {
  const relay = await startRelay();
  const nodes = loadNodes();
  try {
    nodes.config(relay.port);
    const node = nodes.relay();
    // The node takes the event logs as it finds them after its first reading, and passes on the
    // events logged after that. So from its second reading on, a new event reaches the second output.
    await waitFor(() => outputs(node, 0).filter((msg) => msg.topic === 'telemetry').length >= 2, 'two readings');
    await control(relay.port, {
      pq_event: { channel: 3, type: 'DIP', duration: 70, value: 175.5, dvss: 4 },
      system_event: 'SYNCHRONIZED', // the relay's clock was synchronised
    });

    // Channel 1 starts on and follows its timetable, which ignores switch commands. So the node
    // refuses to switch it, and sends nothing.
    const before = (await relayState(relay.port)).commands.length;
    await assert.rejects(input(node, { topic: 'setState', payload: { line: 0, state: false } }),
      (error) => error.name === 'TimetableModeError');
    const refused = await relayState(relay.port);
    assert.equal(refused.commands.length, before);
    assert.equal(refused.on[0], true);

    // Take manual control of channel 1, then switch it off. The node waits the 3 seconds the relay
    // needs after a mode change, and finishes once the relay reports the change.
    await input(node, { topic: 'setMode', payload: { line: 0, mode: 1 } });
    assert.equal((await relayState(relay.port)).modes[0], MANUAL);
    await input(node, { topic: 'setState', payload: { line: 0, state: false } });
    assert.equal((await relayState(relay.port)).on[0], false);

    // Every message from the second output goes through the formatter.
    const formatter = nodes.formatter();
    const points = () => outputs(formatter, 0).flatMap((msg) => msg.payload);
    const find = (measurement, type) => points().find((p) => p.measurement === measurement && p.tags.type === type);
    let fed = 0;
    await waitFor(async () => {
      for (const msg of outputs(node, 1).slice(fed)) {
        fed += 1;
        await input(formatter, structuredClone(msg));
      }
      return find('pqi_events', 'DIP') && find('system_events', 'SYNCHRONIZED') && find('system_events', 'RELAYCHANGED');
    }, 'the dip, the clock synchronisation and the relay change, through the formatter');

    const dip = find('pqi_events', 'DIP');
    assert.deepEqual(dip.tags, { channel: 'channel_3', device: SERIAL, type: 'DIP' });
    assert.deepEqual(dip.fields, { duration: 70, value: 175.5, dvss: 4 }); // ms, V and V
    assert.ok(dip.timestamp instanceof Date);

    // A clock event holds the device clock before and after, in ISO 8601.
    const synchronized = find('system_events', 'SYNCHRONIZED');
    const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
    assert.equal(synchronized.fields.state, 0);
    assert.match(synchronized.fields.oldvalue, iso);
    assert.match(synchronized.fields.newvalue, iso);

    const change = find('system_events', 'RELAYCHANGED');
    assert.deepEqual(change.tags, { device: SERIAL, type: 'RELAYCHANGED' });
    // The relays before and after, line 1 first.
    assert.deepEqual(change.fields, { state: 0, oldvalue: 'ON,ON,OFF,OFF', newvalue: 'OFF,ON,OFF,OFF' });
    assert.ok(change.timestamp instanceof Date);
    assert.deepEqual(node.errors, []);
  } finally {
    await nodes.closeAll();
    await relay.stop();
  }
});
