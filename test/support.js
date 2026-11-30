'use strict';
// What the tests share: the ion-lan device simulator, and a Node-RED runtime from
// node-red-node-test-helper that loads the package's nodes as Node-RED loads them.

const { spawn } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');

const helper = require('node-red-node-test-helper');

helper.init(require.resolve('node-red'));

const ROOT = path.join(__dirname, '..');
/** The simulator script, simulator/ion_sim.py in the ion-lan repository. */
const SIMULATOR = process.env.ION_LAN_SIMULATOR;
/** A reason to skip the tests, or false. */
const skip = SIMULATOR ? false : 'ION_LAN_SIMULATOR names no simulator script';

/** The package's nodes, from the files that package.json names, and the core nodes the flows use. */
function nodeModules() {
    const pkg = require(path.join(ROOT, 'package.json'));
    const own = [...new Set(Object.values(pkg['node-red'].nodes))].map((file) => require(path.join(ROOT, file)));
    const core = [
        'common/20-inject.js', 'common/24-complete.js', 'common/25-catch.js', 'common/25-status.js', 'common/90-comment.js',
        'function/10-function.js', 'network/05-tls.js',
    ]
        .map((file) => require(require.resolve(`@node-red/nodes/core/${file}`, { paths: [path.dirname(require.resolve('node-red'))] })));
    return [...own, ...core];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Start a simulated device ("relay" or "hanblue") on a free local port, with the simulator's
 * command-line options. Resolves to { port, stop() }.
 */
function startSimulator(device, args = []) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.env.PYTHON || 'python3', [SIMULATOR, device, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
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

/** A request to the simulator's test interface, under /__sim/. Resolves to the parsed answer. */
function simulator(port, method, route, body) {
    return new Promise((resolve, reject) => {
        const text = body === undefined ? '' : JSON.stringify(body);
        const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) };
        const request = http.request({ host: '127.0.0.1', port, method, path: route, headers, agent: false }, (answer) => {
            let received = '';
            answer.setEncoding('utf8');
            answer.on('data', (chunk) => { received += chunk; });
            answer.once('end', () => {
                if (answer.statusCode !== 200) return reject(new Error(`${route}: HTTP ${answer.statusCode} ${received}`));
                try {
                    resolve(received ? JSON.parse(received) : null);
                } catch (error) {
                    reject(error);
                }
            });
        });
        request.once('error', reject);
        request.end(text);
    });
}

/** Change the simulated device: POST /__sim/control with a JSON object of actions. */
const control = (port, actions) => simulator(port, 'POST', '/__sim/control', actions);
/** The simulated device's state: GET /__sim/state. */
const deviceState = (port) => simulator(port, 'GET', '/__sim/state');

/**
 * The relay routes a driver may use (SPEC §2): reads, the group map, and the group routes for
 * switching and modes. Everything else (the old bitmask commands, grouping, settings) is out.
 */
const RELAY_ROUTES = new Set([
    'GET /api/deviceInfo',
    'POST /api/readInfo',
    'POST /api/readFile',
    'GET /api/relays/groups',
    'GET /api/relays',
    'PATCH /api/relays',
    'GET /api/relays/modes',
    'PATCH /api/relays/modes',
]);

/** The HANblue routes a driver may use (SPEC §2): the meter reading and the cloud status, for its ID. */
const HANBLUE_ROUTES = new Set(['GET /api/meter/snapshot', 'GET /api/cloud/status']);

/** The routes the simulated device was asked for that a driver may not use. */
async function forbiddenRequests(port) {
    const { device, requests } = await deviceState(port);
    const allowed = device === 'hanblue' ? HANBLUE_ROUTES : RELAY_ROUTES;
    return Object.keys(requests).filter((route) => !route.startsWith('GET /__sim') && !route.startsWith('POST /__sim') && !allowed.has(route));
}

/** How many requests the simulated device got for one route, such as "PATCH /api/relays". */
async function requestCount(port, route) {
    const { requests } = await deviceState(port);
    return requests[route] || 0;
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

/**
 * Start the runtime and load a flow. Resolves to `received(id)`, which returns the messages that
 * the helper node `id` has received so far, in order.
 */
async function loadFlow(flow, credentials = {}) {
    // Node-RED tells the nodes on a flow from config nodes by their position in the editor.
    const isConfig = (item) => item.type === 'tab' || item.type.endsWith('-config');
    flow = flow.map((item) => (isConfig(item) ? item : { x: 100, y: 100, ...item }));
    await new Promise((resolve) => helper.startServer(resolve));
    await helper.load(nodeModules(), flow, credentials);
    const received = new Map();
    for (const item of flow) {
        if (item.type !== 'helper') continue;
        const messages = [];
        helper.getNode(item.id).on('input', (msg) => messages.push(msg));
        received.set(item.id, messages);
    }
    return (id) => received.get(id);
}

/** Stop the flows and the runtime. */
async function unloadFlow() {
    await helper.unload();
    await new Promise((resolve) => helper.stopServer(resolve));
}

let commands = 0;

/**
 * Send a message to a node's input, and wait until the runtime reports that the node has finished
 * with it: through a Complete node, whose messages reach the helper node `completed`, or through a
 * Catch node, whose messages reach the helper node `caught`. Resolves to the error the Catch node
 * reported, or to null when the node finished without one.
 */
async function command(received, node, msg, timeoutMs = 30000) {
    commands += 1;
    const id = `command-${commands}`;
    node.receive({ ...msg, commandId: id });
    return waitFor(() => {
        const caught = received('caught').find((m) => m.commandId === id);
        if (caught) return { error: caught.error };
        return received('completed').some((m) => m.commandId === id) ? { error: null } : null;
    }, `the end of command ${JSON.stringify(msg)}`, timeoutMs).then(({ error }) => error);
}

module.exports = {
    command, control, deviceState, forbiddenRequests, helper, loadFlow, requestCount, skip, sleep, startSimulator, unloadFlow, waitFor,
};
