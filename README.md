# MSFS Autopilot for Ulanzi D200X

Control the autopilot and the radios of **Microsoft Flight Simulator 2024** from an **Ulanzi D200X** deck: three encoders with live displays for heading, altitude and vertical speed, autopilot mode keys that show their on/off state, and a radio page for tuning COM/NAV frequencies and the VOR OBS course. A small status window shows what the connection between the deck and the simulator is doing.

> Unofficial community project. It is not affiliated with, endorsed by or supported by Ulanzi, Microsoft or Asobo Studio.

## Screenshots

**Autopilot page**

<img src="docs/screenshot-autopilot.png" width="600" alt="Autopilot page on the Ulanzi D200X">

**Radio page**

<img src="docs/screenshot-radios.png" width="600" alt="Radio page on the Ulanzi D200X">

**Status window**

<img src="docs/screenshot-bridge.png" width="480" alt="Status window of the bridge">

## Features

**Autopilot (suggested page 1)**

- **Heading**, **Altitude** and **Vertical Speed** encoders. The display above each encoder shows the value currently set in the simulator. Turn to change it, press and turn for the alternative step.
- Mode keys that are black when the mode is off and green when it is on: **AP Master**, **HDG**, **APR**, **NAV**, **FD**, **ALT**, **VS**, **SPD**, **A/T ARM** and **GPS/NAV** (shows whether GPS or NAV1 is the navigation source). **A/T GA** is a momentary key. A key with grey text means the plugin is not connected to the bridge.
- **VNV** key (see known limitations, it has no function yet).
- **Parking Brake** key: green when the parking brake is released, red when it is set. Pressing it sends the keyboard shortcut `Ctrl+Space` to MSFS.
- **Landing Gear** key: red when the gear is up, green when it is down, orange while it is moving. Pressing it sends the keyboard shortcut `/` to MSFS.
- The Parking Brake and Landing Gear keys press keyboard shortcuts (sent by Ulanzi Studio) instead of SimConnect events, so they work in every aircraft. SimConnect is only used to read the state for the key color.
- **Sim Rate** key: shows the current simulation rate (for example 1x or 4x). Press it to set the rate back to 1x (the plugin steps the rate down or up one level at a time, so a high rate takes a few seconds).

**Radios (suggested page 2)**

- Keys **COM 1**, **COM 2**, **NAV 1**, **NAV 2** select the radio to tune. The selected radio is green.
- Left encoder: standby frequency, MHz part. Middle encoder: standby frequency, kHz part. Press either encoder to swap the active and standby frequency. The displays show the standby frequency large and the active frequency small below the divider line.
- Right encoder: OBS course of NAV 1 (NAV 2 when the NAV 2 key is selected).

**Altimeter setting (any page)**

- Three encoder actions share the display: **Altimeter Setting** (title "ALT SETTINGS"), **Altimeter hPa** (the setting in hectopascals) and **Altimeter inHg** (the setting in inches of mercury). Put them on the three encoders of one page.
- Turning any of the three encoders changes the altimeter setting: the title and hPa encoders in steps of 1 hPa, the inHg encoder in steps of 0.01 inHg. All three displays show the new value. Pressing any of the three encoders sets standard pressure (1013 hPa, 29.92 inHg).

**Status window**

- A small window that shows whether the simulator, Ulanzi Studio and the telemetry are connected, the current values and active modes, the radio frequencies, the latest actions and any errors.

### Encoder steps

| Encoder | Turn | Press and turn |
|---|---|---|
| Heading | 1 deg | 30 deg |
| Altitude | 1000 ft | 100 ft |
| Vertical speed | 100 ft/min | 500 ft/min |
| Radio MHz | 1 MHz, wraps around (COM 118-136, NAV 108-117) | - |
| Radio kHz | 25 kHz (COM), 50 kHz (NAV), wraps around within the MHz | - |
| Radio OBS | 1 deg | 30 deg |
| Altimeter setting (title and hPa encoders) | 1 hPa | - |
| Altimeter setting (inHg encoder) | 0.01 inHg | - |

### SimConnect events used

| Key or encoder | Event | State read from |
|---|---|---|
| Heading | `HEADING_BUG_SET` | autopilot heading |
| Altitude | `AP_ALT_VAR_SET_ENGLISH` | autopilot altitude |
| Vertical Speed | `AP_VS_VAR_SET_ENGLISH` | autopilot vertical speed |
| AP Master | `AP_MASTER` | `AUTOPILOT MASTER` |
| HDG | `AP_HDG_HOLD` | `AUTOPILOT HEADING LOCK` |
| APR | `AP_APR_HOLD` | `AUTOPILOT APPROACH HOLD` |
| NAV | `AP_NAV1_HOLD` | `AUTOPILOT NAV1 LOCK` |
| FD | `TOGGLE_FLIGHT_DIRECTOR` | `AUTOPILOT FLIGHT DIRECTOR ACTIVE` |
| ALT | `AP_ALT_HOLD` | `AUTOPILOT ALTITUDE LOCK` |
| VS | `AP_PANEL_VS_HOLD` | `AUTOPILOT VERTICAL HOLD` |
| SPD | `AP_PANEL_SPEED_HOLD` | `AUTOPILOT AIRSPEED HOLD` |
| A/T GA | `AUTO_THROTTLE_TO_GA` | - |
| A/T ARM | `AUTO_THROTTLE_ARM` | `AUTOPILOT THROTTLE ARM` |
| GPS/NAV | `TOGGLE_GPS_DRIVES_NAV1` | `GPS DRIVES NAV1` |
| Parking Brake | keyboard shortcut `Ctrl+Space` | `BRAKE PARKING POSITION` |
| Landing Gear | keyboard shortcut `/` | `GEAR CENTER POSITION` |
| Sim Rate | `SIM_RATE_INCR`, `SIM_RATE_DECR` | `SIMULATION RATE` |
| Radio standby | `COM_STBY_RADIO_SET_HZ`, `COM2_STBY_RADIO_SET_HZ`, `NAV1_STBY_SET_HZ`, `NAV2_STBY_SET_HZ` | `COM/NAV ACTIVE/STANDBY FREQUENCY` |
| Radio swap | `COM1_RADIO_SWAP`, `COM2_RADIO_SWAP`, `NAV1_RADIO_SWAP`, `NAV2_RADIO_SWAP` | - |
| Radio OBS | `VOR1_SET`, `VOR2_SET` | `NAV OBS` |
| Altimeter setting | `KOHLSMAN_SET` | `KOHLSMAN SETTING MB` |

## How it works

```
Ulanzi D200X <-> Ulanzi Studio <-> plugin (app.js) <-> WebSocket 127.0.0.1:8765 <-> bridge (Node.js) <-> SimConnect <-> MSFS 2024
                                                                                          |
                                                                      status window (http://127.0.0.1:8766)
```

The plugin runs inside Ulanzi Studio. It cannot talk to the simulator directly, so a small Node.js program (the bridge) connects to MSFS through SimConnect and exchanges messages with the plugin over a local WebSocket. The bridge also serves the status window. Both servers listen on `127.0.0.1` only, so they are not reachable from the network.

## Requirements

- Windows 10 or later
- Ulanzi D200X and Ulanzi Studio 2.1.4 or newer
- Microsoft Flight Simulator 2024 (MSFS 2020 is not supported)
- [Node.js](https://nodejs.org) (LTS version) for the bridge
- Microsoft Edge or Google Chrome for the status window (Edge is part of Windows). Without them the status window opens in your default browser.

You do not need to install the MSFS SDK or any SimConnect files, the Node.js library used by the bridge does not require them.

## Installation

1. Get the files: on the GitHub Releases page download **Source code (zip)** of the latest release and unzip it, or clone this repository. Put the folder where it can stay, because the bridge runs from it.
2. Install Node.js (LTS version) from [nodejs.org](https://nodejs.org) with the default options.
3. Close Ulanzi Studio completely (also from the tray icon next to the clock).
4. Copy the folder `plugin/com.ulanzi.msfsautopilot.ulanziPlugin` to `%APPDATA%\Ulanzi\UlanziDeck\Plugins\`.
5. Start Ulanzi Studio. The category **Flight Simulator** now contains the **MSFS Autopilot** actions. Drag them to keys and encoders:
   - encoders: **Heading**, **Altitude**, **Vertical Speed** (page 1) and **Radio MHz**, **Radio kHz**, **Radio OBS** (page 2), and the altimeter encoders **Altimeter Setting**, **Altimeter hPa**, **Altimeter inHg** (any page),
   - keys: the mode keys, **Parking Brake**, **Landing Gear**, **Sim Rate** and **COM 1**, **COM 2**, **NAV 1**, **NAV 2**.
6. Start the bridge by double-clicking `start-bridge.bat` in the repository root (see the next section).

## Starting the bridge

Double-click `start-bridge.bat`. What it does:

- On the first run it installs the dependencies (`npm install`, an internet connection is needed once).
- It starts the bridge in the background, without a console window, and opens the status window.
- If the bridge is already running, it only opens the status window (or does nothing if the window is already open).

You can start the bridge and the simulator in any order, the bridge keeps trying to connect to MSFS every few seconds until it succeeds.

To stop the bridge, close the status window (the bridge exits a few seconds later) or press **Quit bridge** in it. This works when the bridge was started by `start-bridge.bat` and Edge or Chrome is installed. With another browser, use the **Quit bridge** button.

**Desktop shortcut (optional).** Right-click `start-bridge.bat`, choose **Show more options > Send to > Desktop (create shortcut)** (on Windows 10: **Send to > Desktop**). In the properties of the shortcut set **Run** to **Minimized** (this keeps the short flash of the launcher window out of the way). You can also use **Change Icon** and pick `bridge\ui\bridge.ico`.

**Console mode.** `start-bridge-console.bat` runs the bridge in a visible console window instead of the background. Use it when something does not work: the status and the errors are printed in that window. Run `start-bridge.bat` at least once first so the dependencies are installed.

### The status window

| Part | Meaning |
|---|---|
| Status pill at the top | Orange: the bridge is waiting for something. Green: simulator, Ulanzi Studio and telemetry are all connected. |
| Connection cards | Whether MSFS, the Ulanzi Studio plugin and the telemetry are connected. |
| Autopilot values | Heading, altitude and vertical speed set in the simulator, and the autopilot master state. |
| Modes | The autopilot modes that are currently on. |
| Radios | COM 1, COM 2, NAV 1, NAV 2: active frequency large, standby frequency small. |
| Recent actions | The latest commands from the deck, with a counter for repeated ones. |
| Errors | Problems reported by the bridge. Waiting for the simulator is not shown as an error. |

If the bridge stops while the window is open, a **Connection lost** message covers the window.

The window is a normal web page served at `http://127.0.0.1:8766/`. It is available from this computer only.

## Updating

- **Plugin:** close Ulanzi Studio completely, replace the plugin folder in `%APPDATA%\Ulanzi\UlanziDeck\Plugins\` with the new one and start Studio again. If an update changes the encoder display layout, remove the encoder actions and add them again.
- **Bridge:** quit the bridge, replace the files in the repository folder and start it again. If `bridge/package.json` changed, delete the folder `bridge/node_modules` first, the next start installs the dependencies again.

## Known limitations

- **VNV** has no function: SimConnect has no standard event for vertical navigation.
- **Landing Gear** shows the gear position reported by the simulator. An aircraft with fixed gear has nothing to retract, so the key has no effect there.
- The **Parking Brake** and **Landing Gear** keys press the default MSFS 2024 shortcuts (`Ctrl+Space` and `/`). If you changed these bindings in MSFS, the keys do nothing. The shortcuts go to the active window, so MSFS must be in the foreground. Tested with the English keyboard layout only.
- Aircraft with a custom autopilot or cockpit implementation may ignore some of the events. See "Tested with" below for what has been checked. Reports for other aircraft are welcome.
- **A/T GA** and **A/T ARM** only work in aircraft with an autothrottle.
- **GPS/NAV** switches the navigation source for the autopilot, but the CDI on a G1000 PFD may not follow, because it uses internal variables that SimConnect cannot access. The OBS encoder applies to VOR/NAV, not to GPS.
- Frequencies are rounded to kHz and handled in 25 kHz (COM) and 50 kHz (NAV) steps, 8.33 kHz channel spacing is not supported.
- The **Altimeter** encoders send the standard `KOHLSMAN_SET` event for altimeter 1. An aircraft with its own altimeter logic may ignore it, and in an aircraft with several altimeters only altimeter 1 is controlled.
- Only Microsoft Flight Simulator 2024 is supported (SimConnect protocol of that version).
- Only one bridge instance can run at a time (ports 8765 and 8766).

## Troubleshooting

- **`start-bridge.bat` says Node.js was not found:** install the LTS version from [nodejs.org](https://nodejs.org) and run the file again.
- **Windows shows a security warning when `start-bridge.bat` starts:** this can happen with files downloaded from the internet. Choose **More info > Run anyway** (or **Open** / **Run**), or unblock the ZIP before unzipping: right-click the ZIP, open **Properties**, tick **Unblock** and click **OK**.
- **The status window says the simulator is not connected:** Microsoft Flight Simulator is not running yet. This is normal, the bridge connects by itself once the simulator is up.
- **Keys with grey text or displays with `WAITING...`:** the bridge is not running or the plugin has not connected to it yet. Start the bridge and wait a few seconds.
- **Nothing opens after double-clicking `start-bridge.bat`:** look at `bridge\bridge.log`, or run `start-bridge-console.bat` to see the messages directly.
- **The bridge reports an error about port 8765 or 8766:** another bridge instance is already running. Press **Quit bridge** in its status window, or end the `node.exe` process in Task Manager.
- **The status window shows Connection lost:** the bridge has stopped. Start it again with `start-bridge.bat`.
- **Bridge log:** `bridge\bridge.log` (written when the bridge runs in the background).
- **Plugin log:** `%APPDATA%\Ulanzi\UlanziDeck\logs\com.ulanzi.ulanzistudio.msfsautopilot\`

When you report a problem, please include the aircraft you used and the two logs above.

## Tested with

- Ulanzi D200X, Ulanzi Studio 3.4.8.0
- Node.js v26.13.1
- Microsoft Flight Simulator 2024 with these aircraft:
  - Cessna Grand Caravan: autopilot keys, radios
  - Cirrus Vision Jet: Parking Brake, Landing Gear and the altimeter setting encoders (English keyboard layout)

## Icon generator

`tools/icon-generator/ulanzi-icon-generator.html` is a standalone page (works offline, just open it in a browser) for making static 196 x 196 px PNG icons for other keys: background color, one or two lines of text with adjustable font size and vertical position, and an optional divider line.

## Repository layout

| Path | Content |
|---|---|
| `plugin/` | The Ulanzi Studio plugin (`com.ulanzi.msfsautopilot.ulanziPlugin`) |
| `bridge/` | The Node.js bridge and its status window (`npm start` runs the bridge in the console) |
| `start-bridge.bat` | Starts the bridge in the background and opens the status window |
| `start-bridge-console.bat` | Starts the bridge in a visible console window |
| `tools/` | Helper tools (icon generator) |
| `docs/` | Images used in this README |
| `licenses/` | License text of the Ulanzi Deck Plugin SDK |

## License

MIT, see [LICENSE](LICENSE). Third-party components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
