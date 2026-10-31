# iON Smart Relay nodes for Node-RED

Node-RED nodes that read and control an iON Smart Relay on your local network, and turn its readings and events into InfluxDB points. They reach the relay through the [@ionelectricity/lan](https://github.com/ionelectricity/ion-lan) package, so they work over plain HTTP or HTTPS, with the relay's passcode and with client certificates.

The package has three nodes:

- **Device settings**, a configuration node: how to reach one relay. Every node that uses the same settings shares one connection to the relay, and the package sends it one request at a time, as the relay needs.
- **Relay node**, in the *network* category: sends the relay's readings and events, and switches its channels.
- **InfluxDB formatter**, in the *network* category: turns the relay node's messages into an array of InfluxDB points, the input of the *influx batch* node from node-red-contrib-influxdb.

## Install

You need Node.js 18 or newer.

The @ionelectricity/lan package isn't on npm yet. Until it is, link it into this folder first, then install this folder into Node-RED, and restart Node-RED:

```bash
cd /path/to/ion-smart-relay-node-red-driver
npm install --no-save /path/to/ion-lan/js
cd ~/.node-red
npm install /path/to/ion-smart-relay-node-red-driver
```

## Device settings

| Setting | Use |
|---|---|
| Address | The relay's IP address, such as `192.168.1.50`. Its mDNS name works too, but mDNS doesn't work on every network. |
| Port | Leave it empty to use 443 for HTTPS and 80 for plain HTTP. |
| HTTPS | *Detect* tries HTTPS first, and uses plain HTTP only when nothing answers on the HTTPS port. *HTTPS only* never falls back. A certificate that isn't trusted is an error, never a reason to use plain HTTP. |
| Passcode | The relay's 8-digit passcode, if it asks for one. Node-RED keeps it with the flow's credentials, so it isn't exported with the flow. |
| TLS | A Node-RED TLS configuration with the CA certificate that signed the relay's HTTPS certificate, and a client certificate and key for a relay that only accepts clients with one. Use PEM certificates and keys: a PKCS#12 file or a key passphrase isn't supported. Turning off *Verify server certificate* skips the check, for test benches only. |

<!-- TODO(sampaio96): say where installers get the CA file and client certificates. -->

## Relay node

Its settings are the device settings, how often to read the relay (every 3 seconds or more), whether to send the relay's events, and whether to read its harmonics (every 5 seconds or more).

**Output 1** sends each new reading of the relay. `msg.topic` is `"telemetry"`, `msg.deviceId` is the relay's serial number, and `msg.payload` is the reading: its `time`, the totals, and `channels`, one entry per channel with `channel` (1 to 4), `relayOn`, `mode` (`"manual"` or `"timetable"`), `voltage`, `current`, `activePower`, `apparentPower`, `powerFactor`, `frequency`, `energyImported`, `energyExported`, `voltageThd` and `currentThd`. The units are V, A, W, VA, Hz and Wh, and harmonic distortion is a ratio: 0.03 is 3 %.

With harmonics on, output 1 also sends messages with `msg.topic` `"fft"`. `msg.payload` holds `stale` and `channels`, one entry per channel with `channel` (1 to 4) and the spectra of its `voltage` and `current`: 51 values each, the DC component and then harmonics 1 to 50, so index 1 is the fundamental. They are magnitudes on the relay's own scale, from 0 to 1. Divide a harmonic by index 1 to get it as a share of the fundamental. The node warns once when it can't read them, and again only when the reason changes.

**Output 2** sends each event the relay logs from the moment the node starts. `msg.topic` says what happened:

- `relay_changed`: relays switched, by a command, the timetable or the protection. `payload.changes` lists each channel that switched and its new state, and `payload.before` and `payload.after` hold all four relays.
- `power_quality_event`: an interruption, a dip, a swell or a rapid voltage change on one channel, with `channel`, `kind`, `start`, `duration` in seconds and `voltage` in V.
- `device_event`: the relay powered up, or its clock was set or synchronised, with `kind`, `clockBefore` and `clockAfter`.

The payloads are the objects of the @ionelectricity/lan package, and its [data model](https://github.com/ionelectricity/ion-lan/blob/main/docs/data-model.md) lists every field.

**Input** takes two commands:

- `msg.topic` `"setMode"`, with `msg.payload.line` (0 to 3, where 0 is line 1) and `msg.payload.mode`: 1 for manual control, 0 to follow the timetable again.
- `msg.topic` `"setState"`, with `msg.payload.line` and `msg.payload.state`: `true`, `1` or `"ON"` switches the line on, anything else switches it off.

A line that follows its timetable ignores switch commands, so the node refuses `setState` for it and sends nothing: set the line to manual first. The node waits the 3 seconds the relay needs after a mode change, and finishes once the relay reports the new state, which can take up to 10 seconds. A refused or failed command reaches the flow's Catch nodes. On a three-phase relay, one relay switches all the lines together, so every `line` addresses the whole relay.

While the relay doesn't answer, the node keeps trying. After an error that waiting won't fix, such as a wrong passcode, it shows a red status, reports the error, and tries again a minute later.

## InfluxDB formatter

It turns each message from the relay node into InfluxDB points, tagged with `device`, the relay's serial number:

| Measurement | Made from | Other tags | Fields |
|---|---|---|---|
| `meter_readings` | each reading: one point per channel, timestamped when the reading arrives | `channel` (`channel_1` to `channel_4`) | `vrms`, `irms`, `pActive`, `pApparent`, `freq`, `powerFactor`, `eap`, `eam`, `vthds`, `ithds`, `relayState` (1 when on) and `manualMode` (1 in manual mode) |
| `harmonics` | each harmonics message | `channel`, `harmonic` (0 to 50) | `vfft`, `ifft` |
| `pqi_events` | each power-quality event | `channel`, `type` (`INTERRUPT`, `DIP`, `SWELL` or `RVC`) | `duration` in ms, `value` and `dvss` in V |
| `system_events` | each relay change, power-up and clock change | `type` (`RELAYCHANGED`, `POWERUP`, `SYNCHRONIZED` or `TIMECHANGED`) | `state`, `oldvalue`, `newvalue` |

For a relay change, `oldvalue` and `newvalue` list the four relays before and after, line 1 first, such as `ON,ON,OFF,OFF`. For a clock event, they hold the relay's clock before and after, in ISO 8601 UTC. `state` is always 0.

## Changes from version 1

Version 2 reaches the relay through the @ionelectricity/lan package. Flows will notice these changes:

- The payloads on both outputs are the package's objects, with camelCase names, instead of the relay's own JSON. Function nodes that read payload fields need updating. Flows that only go through the formatter keep the same InfluxDB points, except for the next change.
- `system_events` points hold readable `oldvalue` and `newvalue` instead of the relay's raw bytes in hex, and `state` is always 0.
- The event messages' topics are now `relay_changed`, `power_quality_event` and `device_event`.
- Harmonics messages hold the package's spectra, described above, instead of the relay's own answer, and they work over HTTPS, with the passcode and with client certificates. The formatter's `harmonics` points keep their names, tags and fields.
- `setState` for a line that follows its timetable now fails, instead of being sent and ignored by the relay. Commands finish once the relay reports the change, and each error reaches the Catch nodes once instead of twice.
- The device settings gained HTTPS, Passcode and TLS, and Port is optional. An existing flow keeps its port 80, so *Detect* first tries HTTPS on port 80 and then plain HTTP. Set HTTPS to *Plain HTTP only* to skip that.

## Testing

`test/nodes.test.js` runs the nodes against the relay simulator from the ion-lan repository, in a stand-in for the Node-RED runtime, so it needs neither a relay nor Node-RED. The simulator needs Python 3. With the package linked as in [Install](#install):

```bash
ION_LAN_SIMULATOR=/path/to/ion-lan/simulator/ion_sim.py node --test test/nodes.test.js
```
