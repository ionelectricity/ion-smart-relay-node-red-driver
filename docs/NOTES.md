# Notes: version 3 (November 2026)

Work notes for the move to relay groups. Branch `marathon/pip-npm-drivers`; the user-facing description is the [README](../README.md).

## Status

| Part | State |
|---|---|
| Rename (package, node types, files, labels) | Done, tested on ion-lan 0.1.0 |
| Relay node on ion-lan 0.2.0 (groups, modes, release) | Written to the 0.2.0 interface; waits for ion-lan's JavaScript package |
| InfluxDB formatter (`relay_groups`, `group` tag) | Written; waits for 0.2.0 readings |
| HANblue node | Not started |
| Tests on a real Node-RED runtime | Harness in `test/support.js` works on Node-RED 5.0.10 |

## What changed from version 2

- **Names.** Package `@ionelectricity/node-red-contrib-ion` (was named after the codename), private until it is published. Node types `ion-smart-relay-config`, `ion-smart-relay` and `ion-influx`, in the palette category *iON*. Files under `nodes/`. There are no users, so flows aren't migrated.
- **Removed:** the second InfluxDB formatter (a version 1 leftover that package.json never loaded), a stray `.DS_Store`, the `line` commands `setState` and `setMode` with modes 0/1, and the three-phase rule (a three-phase relay is now a relay whose channels share one group).
- **Commands per group** (ion-lan 0.2.0): `turnOn`, `turnOff`, `switch`, `setMode` (`schedule`, `manual_override`, `managed`) and `release` (`manual_override` on locked groups). The package checks the groups and modes before it sends anything.
- **Readings** carry `groups`, and each channel its `group`; channels no longer have a mode.
- **groups_changed** on output 2 when an installer regroups the channels while the node runs, and one log line.
- **Errors:** a command error reaches the Catch nodes once (through `done(err)` only). An error that stops the readings now reaches them too, once per distinct error, instead of only being logged every minute.
- **InfluxDB:** `channel` tags are `1` to `4` (were `channel_1` to `channel_4`), as in ion-telegraf; `meter_readings` gain a `group` tag and lose `manualMode`; new measurement `relay_groups`.

## How to test

ion-lan comes from a separate clone of its branch, never from the ion-lan agent's working copy:

```bash
git clone -b marathon/pip-npm-drivers https://github.com/ion-intelligent-electricity/ion-lan.git ../ion-lan-node-red
(cd ../ion-lan-node-red/js && npm install && npm run build)
npm install                                    # Node-RED and node-red-node-test-helper, for the tests
npm install --no-save ../ion-lan-node-red/js   # the package isn't on npm yet
ION_LAN_SIMULATOR=../ion-lan-node-red/simulator/ion_sim.py npm test
```

The tests start the simulator and a Node-RED runtime themselves, and stop both. Node-RED 5 needs Node.js 22.9 or newer; the nodes themselves run on Node.js 18.

## Open for Gustavo

- **Package name.** `@ionelectricity/node-red-contrib-ion` covers the relay and the HANblue. Node-RED's flow library accepts scoped names; say if you prefer `@ionelectricity/node-red-ion` or a name per product.
- **"Every group" by default.** As in ion-lan, `turnOn`, `turnOff` and `setMode` without groups apply to every existing group, so an inject node with only a topic switches the whole relay. An empty list does nothing, so a computed list never widens to every group. `release` without groups releases only the locked groups.
- **InfluxDB schema.** The tag values changed (`channel=1` instead of `channel=channel_1`), to match ion-telegraf and to keep `channel_N` out of the drivers. Fine while nobody stores data yet.
