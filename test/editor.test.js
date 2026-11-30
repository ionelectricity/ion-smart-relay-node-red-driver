'use strict';
// The editor side of the nodes: each node's .html file, as the editor loads it. Its scripts run in
// a sandbox with a stand-in for the editor's RED object, without a browser or a device.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

/** The .html files that go with the .js files package.json names. */
const htmlFiles = [...new Set(Object.values(pkg['node-red'].nodes))].map((file) => path.join(ROOT, file.replace(/\.js$/, '.html')));

/** Run a file's editor scripts; resolves to the node types it registers, with their definitions. */
function register(file) {
    const html = fs.readFileSync(file, 'utf8');
    const types = new Map();
    const RED = {
        nodes: { registerType: (type, definition) => types.set(type, definition) },
        validators: { number: () => (value) => value === '' || !Number.isNaN(Number(value)) },
    };
    const $ = () => ({ on() { return this; }, change() { return this; }, is: () => false, show() {}, hide() {} });
    for (const [, code] of html.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) {
        vm.runInNewContext(code, { RED, $ }, { filename: file });
    }
    const templates = [...html.matchAll(/data-template-name="([^"]+)"/g)].map((m) => m[1]);
    const help = [...html.matchAll(/data-help-name="([^"]+)"/g)].map((m) => m[1]);
    return { types, templates, help, html };
}

test('every node type has an editor definition, a form and a help text', () => {
    const registered = new Map();
    for (const file of htmlFiles) {
        const { types, templates, help } = register(file);
        for (const [type, definition] of types) {
            assert.ok(templates.includes(type), `${type} has a form`);
            assert.ok(help.includes(type), `${type} has a help text`);
            registered.set(type, definition);
        }
    }
    assert.deepEqual([...registered.keys()].sort(), ['ion-hanblue', 'ion-hanblue-config', 'ion-influx', 'ion-smart-relay', 'ion-smart-relay-config']);

    for (const [type, definition] of registered) {
        if (definition.category === 'config') {
            assert.ok(type.endsWith('-config'), `${type}: config nodes' types end in -config`);
            continue;
        }
        assert.equal(definition.category, 'iON', `${type} is in the iON category`);
        // The defaults pass their own checks, so a new node isn't flagged as invalid.
        for (const [name, setting] of Object.entries(definition.defaults)) {
            if (typeof setting.validate === 'function') assert.ok(setting.validate.call({}, setting.value), `${type}.${name}'s default is valid`);
        }
        assert.equal(typeof definition.label.call({ name: '' }), 'string');
        assert.equal(definition.label.call({ name: 'Kitchen' }), 'Kitchen');
    }
    const relay = registered.get('ion-smart-relay');
    assert.equal(relay.inputs, 1);
    assert.equal(relay.outputs, 2);
    assert.equal(relay.outputLabels.length, 2);
    assert.equal(relay.defaults.device.type, 'ion-smart-relay-config');
    // The definitions come from another context, so compare their JSON.
    assert.deepEqual(JSON.parse(JSON.stringify(registered.get('ion-smart-relay-config').credentials)), { passcode: { type: 'password' } });
    const hanblue = registered.get('ion-hanblue');
    assert.equal(hanblue.inputs, 1);
    assert.equal(hanblue.outputs, 1);
    assert.equal(hanblue.defaults.device.type, 'ion-hanblue-config');
    assert.equal(hanblue.defaults.interval.validate(9), false);
});

test('the help texts list every command and every mode a command takes', () => {
    const { html } = register(path.join(ROOT, 'nodes/ion-smart-relay.html'));
    for (const word of ['turnOn', 'turnOff', 'switch', 'setMode', 'release', 'schedule', 'manual_override', 'managed', 'groups_changed']) {
        assert.ok(html.includes(`<code>${word}</code>`), `the help names ${word}`);
    }
});
