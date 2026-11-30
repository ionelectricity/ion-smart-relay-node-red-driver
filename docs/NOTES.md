# Notes: version 3 (November 2026)

Work notes of the November marathon (sub-agent "node-red", thread "pip-npm-drivers"). Branch `marathon/pip-npm-drivers`; the user-facing description is the [README](../README.md). Built on ion-lan 0.2.0 from the ion-lan branch of the same name (its `docs/CHANGELOG.md`).

## Status

| Part | State |
|---|---|
| Rename: package, node types, files, labels, help, README | Done (3f99cf3); the banned-word scan finds nothing |
| Relay node on ion-lan 0.2.0: groups, modes, release, events, harmonics | Done, tested against the simulator |
| InfluxDB formatter: `relay_groups`, `group` tag | Done, tested |
| Example flow `examples/relay-groups.json` | Done, tested as imported |
| HANblue node (`ion-hanblue-config`, `ion-hanblue`), its InfluxDB points, `examples/hanblue.json` | Done, tested against the HANblue simulator |
| Editor side (`.html`): definitions, forms, help | Checked in a sandbox, not in a browser |

## What changed from version 2

- **Names.** Package `@ionelectricity/node-red-contrib-ion` (was named after the codename), private until it is published, version 3.0.0. Node types `ion-smart-relay-config`, `ion-smart-relay` and `ion-influx`, palette category *iON*, files under `nodes/`. There are no users, so flows aren't migrated.
- **Removed:** the second InfluxDB formatter (a version 1 leftover that package.json never loaded), a stray `.DS_Store`, the `line` commands `setState` and `setMode` with modes 0/1, the three-phase rule, the stand-in runtime of `test/nodes.test.js`.
- **Commands per group** (ion-lan 0.2.0): `turnOn`, `turnOff`, `switch`, `setMode` (`schedule`, `manual_override`, `managed`) and `release` (`manual_override` for locked groups; without groups, only the locked ones). The package checks groups and modes before it sends anything. The node runs commands one at a time, in order (a release without groups reads the groups first and could otherwise be overtaken), and drops queued commands when the flow stops.
- **Errors** of commands reach the Catch nodes once, through `done(err)` only, and their advice names the message to send (`a setMode command (msg.topic "setMode", msg.payload {...})`) instead of the package's method. An error that stops the readings reaches them too, once per distinct error, with `msg.topic` `"error"`.
- **Readings** carry `groups`, and each channel its `group`; channels no longer have a mode. `groups_changed` on output 2 when an installer regroups the channels while the node runs, and one log line. The status shows each group (`G1 on · G2 fault`) and follows a command's result at once.
- **InfluxDB:** `channel` tags are `1` to `4` (were `channel_1` to `channel_4`), as in ion-telegraf; `meter_readings` gain a `group` tag and lose `manualMode`; new measurement `relay_groups` (relayState, mode, modeCause, locked, switchable, channels).
- **HANblue node** (new): each new meter reading as `msg.topic` `"telemetry"` with `deviceId` (the HANblue's cloud ID, from `/api/cloud/status`); any input message reads the latest reading at once and is sent on with it; status with the power or `supply off`; errors as for the relay. It uses only `GET /api/meter/snapshot` and `GET /api/cloud/status`. The formatter makes `ion_hanblue`, `ion_hanblue_phase` and `ion_hanblue_tariff` points with ion-telegraf's names and its `device_id` tag (phases also get `power_factor`, new in ion-lan 0.2.0), leaving out what the meter doesn't report.
- **Install** until npm: `npm pack` both packages and install the two `.tgz` files into the Node-RED user folder together (checked in a fresh user folder: npm resolves the dependency to the packed file and never asks the registry).

## How to test

ion-lan comes from a separate clone of its branch, never from the ion-lan agent's working copy:

```bash
git clone -b marathon/pip-npm-drivers https://github.com/ion-intelligent-electricity/ion-lan.git ../ion-lan-node-red
(cd ../ion-lan-node-red/js && npm install && npm run build)
npm install --no-save ../ion-lan-node-red/js   # also installs Node-RED 5 and node-red-node-test-helper; no lockfile
ION_LAN_SIMULATOR=../ion-lan-node-red/simulator/ion_sim.py npm test
```

The tests start the simulator (Python 3) and a Node-RED runtime themselves, and stop both. Node-RED 5 needs Node.js 22.9 or newer; the nodes themselves run on Node.js 18. Each simulator test also checks that the node used only the routes of SPEC §2 (no bitmask commands, no grouping, no settings).

| File | What it covers |
|---|---|
| `test/relay.test.js` | Readings with channels and groups; switching and modes per group; refused commands that send nothing and are caught once; locked groups and their release; regrouping at runtime; events and harmonics and their points; a relay that is still starting (503); the passcode, right and wrong |
| `test/hanblue.test.js` | Meter readings and their points; a read asked for by a message; a cut supply; a device that isn't a HANblue and a failed read, each caught once |
| `test/examples.test.js` | Both example flows as the editor imports them, their buttons pressed in order |
| `test/editor.test.js` | Each `.html` file's scripts in a sandbox: types, categories, forms, help texts, valid defaults |

Last run (2026-11-30, Node 22.23.4, Node-RED 5.0.10, Python 3.11.15): 15 tests pass in about 45 s (the files run in parallel).

Not tested: a real relay or HANblue (none in the sandbox); the editor in a browser; Node-RED 3 and 4 (the tests run Node-RED 5; the nodes use only APIs that Node-RED 1.0 already had); TLS and mTLS through a Node-RED TLS node (the code path is unchanged from version 2, and ion-lan's own tests cover HTTPS and mTLS); writing the points into a real InfluxDB through node-red-contrib-influxdb.

## Open for Gustavo

- **Package name.** `@ionelectricity/node-red-contrib-ion` covers the relay and the HANblue. Node-RED's flow library accepts scoped names; say if you prefer `@ionelectricity/node-red-ion` or a name per product.
- **"Every group" by default.** As in ion-lan, `turnOn`, `turnOff` and `setMode` without groups apply to every existing group, so an inject node with only a topic switches the whole relay. An empty list does nothing (ion-lan throws `GroupError` for it), so a computed list never widens to every group. `release` without groups releases only the locked groups.
- **Switch commands for `managed` groups.** Refused before sending, as ion-lan and the app do, although the firmware takes them (an override of demand management). Say if the node should allow it; that would need ion-lan to allow it first.
- **InfluxDB schema.** The tag values changed (`channel=1` instead of `channel=channel_1`), to match ion-telegraf and to keep `channel_N` out of the drivers. Fine while nobody stores data yet.
- **HANblue points.** They follow ion-telegraf's schema (`ion_hanblue*`, snake_case fields, tag `device_id`), so one dashboard serves both drivers, while the relay's points keep this formatter's older schema (`meter_readings`, tag `device`). Say if the relay's points should move to ion-telegraf's schema too.
- **Repository name.** The repo is still `ion-smart-relay-node-red-driver` although the package also holds the HANblue node; renaming it is your call (GitHub redirects the old URL).
- **Links.** The README links ion-lan's docs at `github.com/ionelectricity/ion-lan`, the home its own package.json names, which doesn't exist yet (the code is in `ion-intelligent-electricity/ion-lan`, private); the install steps clone the latter.
