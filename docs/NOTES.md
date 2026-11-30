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
- **Commands per group** (ion-lan 0.2.0): `turnOn`, `turnOff`, `switch`, `setMode` (`schedule`, `manual_override`, `managed`) and `release` (`manual_override` for the locked groups among those named; without groups, every locked group). The package checks groups and modes before it sends anything. The node runs commands one at a time, in order (release and setMode read the groups first and could otherwise be overtaken).
- **Selections never widen** (from the review): only a payload without `groups` means every group; `null`, `""` and `[]` name none and do nothing; a payload key the command doesn't take (`group`, `line`) is a TypeError; topics are looked up in a `Map`, so `constructor` or `__proto__` are unknown commands.
- **Only `release` releases a lock** (from the review): `setMode` refuses a locked group with `RelayLockedError`, even with `manual_override`, which ion-lan would take as the release. So a routine "every group to manual override" never clears a protection trip.
- **Closing** waits for the command under way (Node-RED allows 15 s), so its PATCH can't reach the relay after the flow stopped, and drops the queued ones with one warning. The HANblue node waits for its read.
- **Errors** of commands reach the Catch nodes once, through `done(err)` only, and their advice names the message to send (`a setMode command (msg.topic "setMode", msg.payload {...})`, "the node's next reading shows…") instead of the package's methods. An error that stops the readings reaches them too, once per distinct error, with `msg.topic` `"error"`. A node without usable device settings fails each message instead of dropping it.
- **Readings** carry `groups`, and each channel its `group`; channels no longer have a mode. `groups_changed` on output 2 when an installer regroups the channels while the node runs, and one log line. The status shows each group (`G1 on · G2 fault`), follows a command's result at once, and turns yellow (`no reading for N s`) after three missed readings (15 s at least) while the package rides out an outage.
- **InfluxDB:** `channel` tags are `1` to `4` (were `channel_1` to `channel_4`), as in ion-telegraf; `meter_readings` gain a `group` tag and lose `manualMode`; new measurement `relay_groups` (relayState, mode, modeCause, locked, switchable, channels).
- **HANblue node** (new): each new meter reading as `msg.topic` `"telemetry"` with `deviceId` (the HANblue's cloud ID, from `/api/cloud/status`); any input message reads the latest reading at once and is sent on with it (it may repeat one already sent); status with the power, `supply off`, or the outage; errors as for the relay. It uses only `GET /api/meter/snapshot` and `GET /api/cloud/status`. The formatter makes `ion_hanblue`, `ion_hanblue_phase` and `ion_hanblue_tariff` points with ion-telegraf's names and its `device_id` tag (phases also get `power_factor`, new in ion-lan 0.2.0), leaving out what the meter doesn't report, and stamps them with the meter's time, so a repeated reading overwrites its points.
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
| `test/relay.test.js` | Readings with channels and groups; switching and modes per group; refused commands that send nothing and are caught once; locked groups, setMode refusing them, and their release; regrouping at runtime; events and harmonics and their points; a relay that is still starting (503); the passcode, right and wrong; empty and mistyped selections and prototype topics that send nothing; a command timeout (`stuck`); closing with a command under way and one queued; the outage status; unusable device settings |
| `test/hanblue.test.js` | Meter readings and their points; a read asked for by a message; a cut supply; a device that isn't a HANblue and a failed read, each caught once; a repeated reading's points stamped with the meter's time; unusable device settings |
| `test/examples.test.js` | Both example flows as the editor imports them, their buttons pressed in order |
| `test/editor.test.js` | Each `.html` file's scripts in a sandbox: types, categories, forms, help texts, valid defaults |

Last run (2026-11-30, Node 22.23.4, Node-RED 5.0.10, Python 3.11.15): 22 tests pass in about 80 s (the files run in parallel; the relay file is the long one).

A behavioural review of the branch (scratch, not committed) found eleven issues; the commit "Fixes from the review" (1c027f1) and the docs commit after it fixed them. Left as they are: `schedule_override` isn't tested in the node (ion-lan's tests cover it; a group gets there only through another client's command); the "once" of a monitor error isn't tested across the one-minute restart; a second relay node on the same device settings can change a group between a release's read and its command (one request long).

Also checked by hand (scratch scripts, not committed): the README's install, both packages packed and installed into a fresh Node-RED user folder, then loaded by an embedded Node-RED 5.0.10: the three node sets (five types) load without errors, both examples are registered, and the editor serves the five help texts. The test setup from a fresh clone of the pushed branch: 22 tests pass.

Not tested: a real relay or HANblue (none in the sandbox); the editor in a browser (its scripts run in a sandbox, and Node-RED serves them); Node-RED 3 and 4 (the tests run Node-RED 5; the nodes use only APIs that Node-RED 1.0 already had); TLS and mTLS through a Node-RED TLS node (the code path is unchanged from version 2, and ion-lan's own tests cover HTTPS and mTLS); writing the points into a real InfluxDB through node-red-contrib-influxdb.

## Open for Gustavo

- **Package name.** `@ionelectricity/node-red-contrib-ion` covers the relay and the HANblue. Node-RED's flow library accepts scoped names; say if you prefer `@ionelectricity/node-red-ion` or a name per product.
- **"Every group" by default.** As in ion-lan, `turnOn`, `turnOff` and `setMode` without groups apply to every existing group, so an inject node with only a topic switches the whole relay. An empty list, `""` and `null` do nothing (ion-lan throws `GroupError` for `[]`), and unknown payload keys are errors, so a computed or mistyped selection never widens to every group. `release` without groups releases only the locked groups.
- **Only `release` releases a lock.** The node refuses `setMode` for locked groups, also with `manual_override` (which ion-lan and the firmware take as the release), so clearing a protection trip is always a deliberate `release`. The conservative choice; say if `setMode` with `manual_override` and explicit groups should release too.
- **Switch commands for `managed` groups.** Refused before sending, as ion-lan and the app do, although the firmware takes them (an override of demand management). Say if the node should allow it; that would need ion-lan to allow it first.
- **InfluxDB schema.** The tag values changed (`channel=1` instead of `channel=channel_1`), to match ion-telegraf and to keep `channel_N` out of the drivers. Fine while nobody stores data yet.
- **HANblue points.** They follow ion-telegraf's names (`ion_hanblue*`, snake_case fields, tag `device_id`), while the relay's points keep this formatter's older schema (`meter_readings`, tag `device`). node-red-contrib-influxdb writes every number as a float, and ion-telegraf writes `supply_on` and `active_tariff` as integers, so the two can't share a bucket; aligning them (ion-telegraf writing floats for those two) would let them. Say if the relay's points should move to ion-telegraf's schema too.
- **Repository name.** The repo is still `ion-smart-relay-node-red-driver` although the package also holds the HANblue node; renaming it is your call (GitHub redirects the old URL).
- **Links.** The README links ion-lan's docs at `github.com/ionelectricity/ion-lan`, the home its own package.json names, which doesn't exist yet (the code is in `ion-intelligent-electricity/ion-lan`, private); the install steps clone the latter.
