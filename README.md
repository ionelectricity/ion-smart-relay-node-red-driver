# iON nodes for Node-RED

Node-RED nodes for iON devices on your local network. They read an iON Smart Relay, send its readings and events, switch its relay groups and set their modes; they send the electricity meter's readings from a HANblue; and they turn what they send into InfluxDB points. They reach the devices through the [@ionelectricity/lan](https://github.com/ionelectricity/ion-lan) package, so they work over plain HTTP or HTTPS, with the relay's passcode and with client certificates, and they need no cloud account.

| Node | Palette | What it does |
|---|---|---|
| Relay settings (`ion-smart-relay-config`) | configuration | How to reach one relay. Every node that uses the same settings shares one connection, and the relay gets one request at a time, as it needs. |
| Smart relay (`ion-smart-relay`) | iON | Sends the relay's readings, harmonics and events, and takes commands for its relay groups. |
| HANblue settings (`ion-hanblue-config`) | configuration | How to reach one HANblue, the reader on the electricity meter's customer port. |
| HANblue (`ion-hanblue`) | iON | Sends the meter's readings. |
| Format for InfluxDB (`ion-influx`) | iON | Turns the messages of the other nodes into InfluxDB points, the input of the *influx batch* node from node-red-contrib-influxdb. |

## Install

The nodes need Node-RED 3 or newer on Node.js 18 or newer.

Neither this package nor @ionelectricity/lan is on npm yet. Until they are, build both and install the two files into Node-RED's user folder:

```bash
git clone -b marathon/pip-npm-drivers https://github.com/ion-intelligent-electricity/ion-lan.git
(cd ion-lan/js && npm install && npm pack)            # makes ionelectricity-lan-0.2.0.tgz
git clone -b marathon/pip-npm-drivers https://github.com/ionelectricity/ion-smart-relay-node-red-driver.git
(cd ion-smart-relay-node-red-driver && npm pack)       # makes ionelectricity-node-red-contrib-ion-3.0.0.tgz

cd ~/.node-red
npm install /path/to/ion-lan/js/ionelectricity-lan-0.2.0.tgz \
            /path/to/ion-smart-relay-node-red-driver/ionelectricity-node-red-contrib-ion-3.0.0.tgz
```

Then restart Node-RED. The nodes appear in the palette's *iON* category. (Once both branches are merged, leave out `-b marathon/pip-npm-drivers`.)

The relay needs the firmware with relay groups: the nodes switch and set modes through its group routes, and don't speak the older per-channel commands.

## Relay settings

| Setting | Use |
|---|---|
| Address | The relay's IP address, such as `192.168.1.50`. Its mDNS name works too, but mDNS doesn't work on every network. |
| Port | Leave it empty for 443 with HTTPS and 80 with plain HTTP. |
| HTTPS | *Detect* tries HTTPS first and uses plain HTTP only when nothing answers on the HTTPS port. *HTTPS only* never falls back. A certificate that isn't trusted is an error, never a reason to use plain HTTP. |
| Passcode | The relay's 8-digit passcode, if it asks for one. Node-RED keeps it with the flow's credentials, so it isn't exported with the flow. |
| TLS | A Node-RED TLS configuration with the CA certificate that signed the relay's HTTPS certificate, and a client certificate and key for a relay that only accepts clients with one. Use PEM files: a PKCS#12 file or a key passphrase isn't supported. Turning off *Verify server certificate* skips the check, for test benches only. |

<!-- TODO(sampaio96): say where installers get the CA file and client certificates. -->

## Relay groups

The relay measures four channels. Its relays switch in **relay groups**: each channel is in one group (1 to 4), the channels of a group switch together, and a group exists while at least one channel is in it. The installer sets up the groups; as the relay leaves the factory, each channel is a group of its own. A three-phase load is a group of three channels.

Measurements come per channel. Switching and modes go per group, and each group has one mode, which says what drives it:

| Mode | What drives the group | Takes on and off |
|---|---|---|
| `schedule` | The relay's schedule. | No |
| `manual_override` | Commands: `turnOn`, `turnOff` and `switch`. | Yes |
| `managed` | The relay's demand management, within the limits it was given. `modeCause` says why it acted, such as `demandcontrol`. | No |
| `schedule_override` | A command on top of the schedule, until the schedule's next event. Only on firmware built for it. | Yes |
| `timetable` | The measuring chip's own timetable. | No |
| `local_control` | Someone switched the group by hand on the panel. **Locked.** | No |
| `fault` | A protection tripped; `modeCause` says which, such as `overvoltage`. **Locked.** | No |
| `unknown` | A mode the package doesn't know. | No |

`setMode` chooses one of the first three. The relay only reports the others. A locked group takes no command until it is released: only `release` releases it, putting it in `manual_override` and leaving its relays as they are. Check why it locked first: a protection trips for a reason.

## Smart relay node

Its settings are the device, how often to read the relay (every 3 seconds or more, as the relay refreshes its measurements every 3 seconds), whether to send the relay's events, and whether to read its harmonics (every 5 seconds or more).

### Input: commands

`msg.topic` names the command, and `msg.payload` its groups:

| `msg.topic` | `msg.payload` | What it does |
|---|---|---|
| `turnOn` | `{"groups": [1, 2]}`, `{"groups": 1}` or `{"groups": "1,2"}`; no groups for every group | Switches the groups on. |
| `turnOff` | As for `turnOn` | Switches them off. |
| `switch` | `{"states": {"1": true, "2": false}}` (`"on"` and `"off"` work too) | Switches some on and some off, in one command. |
| `setMode` | `{"groups": [2], "mode": "manual_override"}`; no groups for every group | Gives the groups the mode `schedule`, `manual_override` or `managed`. |
| `release` | `{"groups": [2]}`; no groups for every locked group | Releases the locked groups among those named: puts them in `manual_override`, leaving their relays as they are. Groups that aren't locked keep their mode. |

Each command also takes `timeout`, the seconds to wait for the relay (10 by default). Only a payload without `groups` means every group: an empty list, `""` and `null` name no group, and the command does nothing. A key the command doesn't take, such as `group` or a version 2 `line`, is an error, so a typo never reaches the relay as "every group". The topics are case-insensitive.

The node checks the groups first and sends nothing when one of them can't take the command:

- `turnOn`, `turnOff` and `switch` need groups in `manual_override` (or `schedule_override`): send `setMode` with `manual_override` first. The node refuses them in other modes, as the iON app does, because there the schedule, demand management or the relay itself drives the group.
- A locked group takes only `release`. `setMode` refuses it, even with `manual_override`, so that a routine "every group to manual override" never clears a protection trip.
- A group must exist: with the channels in groups 1 and 2, group 3 doesn't.

A command finishes once the relay reports the change, which can take a few seconds, and then the node reports the message as done to the flow's Complete nodes. The node waits the 3 seconds the relay needs between a mode change and the next switch command, so a flow needs no delay of its own. A refused or failed command reaches the flow's Catch nodes once; `msg.error.message` starts with the error's name and says what to send instead:

| Error | When |
|---|---|
| `RelayModeError` | The group's mode doesn't take the command, a mode change is still under way, or the relay refused a mode change. |
| `RelayLockedError` | The group is locked (`fault` or `local_control`). |
| `GroupError` | The group doesn't exist. |
| `CommandTimeoutError` | The relay took the command but didn't report the change in time: it keeps the command and may still carry it out. Also when an earlier command for the other state was still under way after the timeout; then nothing was sent. |
| `TypeError` | The message isn't a command the node knows, or its payload is wrong. |
| Others | The relay can't be reached, refused the passcode, and so on: see the [package's errors](https://github.com/ionelectricity/ion-lan/blob/main/js/README.md#errors). |

### Output 1: readings and harmonics

Each new reading, as `msg.topic` `"telemetry"`, with `msg.deviceId`, the relay's serial number, and the reading in `msg.payload`:

```json
{
  "time": "2026-11-30T10:15:03.000Z",
  "stale": false,
  "activePower": 1830.2, "energyImported": 152340.0, "energyExported": 2210.5,
  "channels": [
    { "channel": 1, "group": 1, "relayOn": true, "voltage": 231.2, "current": 4.2, "activePower": 922.5,
      "apparentPower": 971.0, "powerFactor": 0.95, "frequency": 50.0, "energyImported": 60210.0,
      "energyExported": 0.0, "voltageThd": 0.021, "currentThd": 0.043 }
  ],
  "groups": [
    { "group": 1, "channels": [1, 2, 3], "on": true, "pending": null, "mode": "manual_override",
      "modeCause": null, "modePending": null, "locked": false, "switchable": true },
    { "group": 2, "channels": [4], "on": false, "pending": null, "mode": "fault",
      "modeCause": "overvoltage", "modePending": null, "locked": true, "switchable": false }
  ]
}
```

`channels` always has the four channels (one is shown above); `groups` has the groups that exist. A group's `pending` is the state a command is still moving it to, and `modePending` the mode a mode change is on its way to. Units: V, A, W (negative while a circuit exports), VA, Hz and Wh; harmonic distortion is a ratio, 0.03 being 3 %. `stale` is true when the measurements are more than 30 seconds old, which points to a fault inside the relay. The package's [data model](https://github.com/ionelectricity/ion-lan/blob/main/docs/data-model.md) lists every field.

With harmonics on, output 1 also sends `msg.topic` `"fft"`: `msg.payload.channels` holds each channel's `voltage` and `current` spectra, 51 values each, the DC component and then harmonics 1 to 50, as magnitudes on the relay's own scale (0 to 1). Divide a harmonic by index 1 for its share of the fundamental.

### Output 2: events

Each event the relay logs from the moment the node starts, with `msg.deviceId`. `msg.topic` says what happened:

- `relay_changed`: relays switched, by a command, the schedule, demand management or a protection. `payload.changes` lists each channel that switched and its new state; `payload.before` and `payload.after` hold all four relays.
- `power_quality_event`: an interruption, a dip, a swell or a rapid voltage change on one channel, with `channel`, `kind`, `start`, `duration` in seconds and `voltage` in V.
- `device_event`: the relay powered up, or its clock was set or synchronised, with `kind`, `clockBefore` and `clockAfter`.
- `groups_changed`: an installer regrouped the channels while the node runs. `payload.before` and `payload.after` list the groups and their channels, such as `[{"group": 1, "channels": [1, 2]}, {"group": 2, "channels": [3, 4]}]`. The readings carry the new groups from then on, and the node logs the change once. The package reads the relay's group map again as soon as the set of groups changes, and otherwise every minute, so a channel moved between two groups that both stay shows within a minute.

### Status

The node's status shows each group, such as `G1 on · G2 off · G3 fault`: green, yellow while a group is locked or the reading is stale. While the relay doesn't answer, the node keeps trying and logs a warning, and after three readings missed (15 seconds at least) the status turns yellow: `no reading for 18 s`. An error that waiting won't fix, such as a wrong passcode, turns the status red and reaches the Catch nodes once, with `msg.topic` `"error"`; the node tries again every minute.

When the flow stops or is deployed again, the node finishes the command under way, so it can't reach the relay afterwards, and drops the commands still waiting, with one warning.

## HANblue node

The HANblue reads the electricity meter through its customer port, every 60 seconds unless it was set otherwise. Its settings are the address (and a port, if it isn't 80; the HANblue serves plain HTTP and asks for no passcode) and how often the node checks for a new reading: every 60 seconds by default, every 10 at most.

**Output** sends each new meter reading once, as `msg.topic` `"telemetry"`, with `msg.deviceId`, the HANblue's ID in the iON cloud (usually its MAC address), and the reading in `msg.payload`:

```json
{
  "time": "2026-11-30T10:15:00.000Z", "supplyOn": true,
  "activePower": 2875.4, "reactivePower": 1140.2, "apparentPower": 3093.1, "current": 13.4,
  "powerFactor": 0.93, "frequency": null, "neutralCurrent": null,
  "energyImported": 4339000.0, "energyExported": 15000.0,
  "reactiveEnergyImported": 310000.0, "reactiveEnergyExported": 95000.0,
  "phases": [{ "phase": 1, "voltage": 231.4, "current": 4.6, "activePower": 990.1, "powerFactor": 0.93 }],
  "activeTariff": 2,
  "tariffs": [{ "tariff": 1, "energyImported": 2481000.0, "energyExported": 12000.0 }]
}
```

A value the meter doesn't report is `null`. `activePower` is the whole installation's, negative while it exports; `time` is the meter's own clock; `supplyOn` is false while the meter's own breaker cuts the supply. `phases` has one entry per phase the meter reports, `tariffs` one per tariff. Units as for the relay, with reactive power in var and reactive energy in varh.

**Input:** any message reads the meter's latest reading now and is sent on with it, `msg.topic` `"telemetry"` and the reading in `msg.payload`: the latest reading, which may be one the node sent already (the formatter's points carry the meter's time, so a repeat makes no new points). A failed read reaches the Catch nodes.

The status shows the power, such as `2875 W` or `exporting 1200 W`, and `supply off` in yellow. While the HANblue doesn't answer, or hasn't read the meter yet, the node keeps trying and logs a warning, and after three of the HANblue's read intervals without a reading the status turns yellow. An error that waiting won't fix turns the status red, reaches the Catch nodes once and is tried again every minute.

## Format for InfluxDB

Wire the outputs of the relay and HANblue nodes into this node, and this node into an *influx batch* node. The relay's readings are timestamped when they arrive (the relay's clock may be wrong), its events with their own time, and the HANblue's readings with the meter's time. Other messages, such as `groups_changed`, make no points.

The relay's points are tagged with `device`, the relay's serial number:

| Measurement | Made from | Other tags | Fields |
|---|---|---|---|
| `meter_readings` | each reading: one point per channel | `channel` (`1` to `4`), `group` | `vrms`, `irms`, `pActive`, `pApparent`, `freq`, `powerFactor`, `eap`, `eam`, `vthds`, `ithds`, `relayState` (1 when on) |
| `relay_groups` | each reading: one point per group | `group` | `relayState` (1 when on), `mode`, `modeCause` (empty when none), `locked` and `switchable` (1 or 0), `channels` (such as `1,2,3`) |
| `harmonics` | each harmonics message | `channel`, `harmonic` (0 to 50) | `vfft`, `ifft` |
| `pqi_events` | each power-quality event | `channel`, `type` (`INTERRUPT`, `DIP`, `SWELL` or `RVC`) | `duration` in ms, `value` and `dvss` in V |
| `system_events` | each relay change, power-up and clock change | `type` (`RELAYCHANGED`, `POWERUP`, `SYNCHRONIZED` or `TIMECHANGED`) | `state` (always 0), `oldvalue`, `newvalue` |

For a relay change, `oldvalue` and `newvalue` list the four relays before and after, channel 1 first, such as `ON,ON,OFF,OFF`. For a clock event, they hold the relay's clock before and after, in ISO 8601 UTC.

The HANblue's points have the names that the Telegraf input for iON devices (ion-telegraf) gives them, so the same queries work on both, and are tagged with `device_id`, the HANblue's ID. A value the meter doesn't report makes no field. node-red-contrib-influxdb writes every number as a float, while Telegraf writes `supply_on` and `active_tariff` as integers, so keep the two writers in separate buckets: InfluxDB refuses a field whose type changes.

| Measurement | Made from | Other tags | Fields |
|---|---|---|---|
| `ion_hanblue` | each reading: the whole installation | | `supply_on` (1 or 0), `active_power` (W), `reactive_power` (var), `apparent_power` (VA), `current` (A), `power_factor`, `frequency` (Hz), `neutral_current` (A), `energy_imported` and `energy_exported` (Wh), `reactive_energy_imported` and `reactive_energy_exported` (varh), `active_tariff` |
| `ion_hanblue_phase` | each phase of a reading | `phase` (1 to 3) | `voltage` (V), `current` (A), `active_power` (W), `power_factor` |
| `ion_hanblue_tariff` | each tariff of a reading | `tariff` (from 1) | `energy_imported`, `energy_exported` (Wh) |

## Example flows

In Node-RED's editor, *Import > Examples > @ionelectricity/node-red-contrib-ion* has two flows. Give the settings your device's address before you deploy one.

- **relay-groups** ([examples/relay-groups.json](examples/relay-groups.json)): buttons that put group 1 in manual override, switch it on and off, put it back on its schedule, release locked groups and put every group under demand management; a function node that picks group 1 out of each reading; the InfluxDB formatter; and Catch and Complete nodes that show how each command ended.
- **hanblue** ([examples/hanblue.json](examples/hanblue.json)): the meter's readings, a button that reads the meter now, a function node that says whether the installation imports or exports, and the InfluxDB formatter.

A command from a function node looks the same:

```js
// Take group 2 off its schedule or demand management, and switch it off.
node.send({ topic: "setMode", payload: { groups: [2], mode: "manual_override" } });
node.send({ topic: "turnOff", payload: { groups: [2] } });
```

The relay node carries out one command at a time, in order, so the second waits for the first. If group 2 is locked, both fail with `RelayLockedError`: release it with `{ topic: "release", payload: { groups: [2] } }` once you know why it locked.

## Changes in version 3

Version 3 follows the relay's firmware from per-channel switching to relay groups, and drops the product's code name. There were no users, so flows from version 2 aren't migrated: add the nodes again.

- **Names.** The package is `@ionelectricity/node-red-contrib-ion`; the node types are `ion-smart-relay-config`, `ion-smart-relay` and `ion-influx`, in the palette category *iON*.
- **HANblue.** New nodes `ion-hanblue-config` and `ion-hanblue` send the electricity meter's readings, and the formatter makes `ion_hanblue`, `ion_hanblue_phase` and `ion_hanblue_tariff` points of them.
- **Commands per group.** `turnOn`, `turnOff`, `switch`, `setMode` (`schedule`, `manual_override`, `managed`) and `release` replace `setState` and `setMode` per line (`payload.line`, modes 0 and 1). The three-phase rule is gone: a three-phase load is a group of three channels. Only `release` releases a locked group. Commands run one at a time, in order.
- **Readings** carry `groups`, and each channel its `group`; channels no longer have a `mode`. Output 2 sends `groups_changed` when the channels are regrouped.
- **Errors.** A command's error says what to send instead and reaches the Catch nodes once. An error that stops the readings reaches them too, once, instead of only being logged. A node without usable device settings fails each command instead of ignoring it.
- **Status** shows each group's state, and when the readings stop.
- **InfluxDB.** `channel` tags are `1` to `4` (were `channel_1` to `channel_4`); `meter_readings` gain a `group` tag and lose `manualMode`; `relay_groups` is new.
- Help texts in the editor, and two example flows.

## Testing

The tests run the nodes in a real Node-RED runtime (node-red-node-test-helper) against the device simulator of the ion-lan repository, which needs Python 3. Node-RED 5, which the tests install, needs Node.js 22.9 or newer.

```bash
(cd /path/to/ion-lan/js && npm install && npm run build)   # the package's dist/, which isn't in git
npm install --no-save /path/to/ion-lan/js    # the package, Node-RED and the test helper; writes no lockfile
ION_LAN_SIMULATOR=/path/to/ion-lan/simulator/ion_sim.py npm test
```

The tests start the simulator and the runtime themselves and stop both. Without `ION_LAN_SIMULATOR` they are skipped.

## Licence

GNU Affero General Public License v3.0 only. See [LICENSE.md](LICENSE.md).
