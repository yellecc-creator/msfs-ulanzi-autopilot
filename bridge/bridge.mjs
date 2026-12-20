import {
    open,
    Protocol,
    SimConnectDataType,
    SimConnectPeriod,
    SimConnectConstants,
    EventFlag
} from 'node-simconnect';

import WebSocket, { WebSocketServer } from 'ws';
import { startDashboard } from './dashboard.mjs';

const REQUEST_ID = 1;
const DEFINITION_ID = 1;

const EVENT_HEADING_ID = 10;
const EVENT_ALTITUDE_ID = 11;
const EVENT_VS_ID = 12;
const EVENT_AP_MASTER_ID = 13;

const NOTIFICATION_PRIORITY_HIGHEST = 1;

let latestTelemetry = null;
let simHandle = null;

let simConnected = false;
let webSocketReady = false;
let telemetryLastReceivedAt = 0;
let lastErrorMessage = '';
let lastRenderedStatus = '';

// After toggling the AP we hold the expected value locally for a moment,
// so the display does not flicker before the simulator sends the new value.
let apToggleAt = 0;
let apCommanded = 0;

const commandedValues = {};
const lastCommandAt = {};

const controls = {
    adjustHeading: {
        name: 'HDG',
        telemetryKey: 'autopilotHeading',
        slotKey: 'headingSlotIndex',
        eventId: EVENT_HEADING_ID,
        allowedSteps: [1, 30]
    },
    adjustAltitude: {
        name: 'ALT',
        telemetryKey: 'autopilotAltitude',
        slotKey: 'altitudeSlotIndex',
        eventId: EVENT_ALTITUDE_ID,
        allowedSteps: [100, 1000]
    },
    adjustVS: {
        name: 'VS',
        telemetryKey: 'autopilotVS',
        slotKey: 'vsSlotIndex',
        eventId: EVENT_VS_ID,
        allowedSteps: [100, 500]
    }
};

// ---------------------------------------------------------------------------
// Autopilot panel buttons (toggle events + state reading)
// ---------------------------------------------------------------------------

// event    = SimConnect event name (null = no known event)
// stateVar = variable holding the button state (null = the button has no state)
// units        = unit of stateVar (default 'bool')
// readState    = turns the raw reading into a state number (default: 0 or 1)
// pendingValue = state shown right after a press (default: the opposite 0 / 1 state)
// hideInStatus = not listed in the status window (yet)
// hotkey       = the plugin presses a keyboard shortcut (through Ulanzi Studio) instead of
//                sending a SimConnect event; the bridge only reads the state of the key
const PANEL_BUTTONS = {
    hdghold:        { label: 'HDG', event: 'AP_HDG_HOLD',            stateVar: 'AUTOPILOT HEADING LOCK' },
    aprhold:        { label: 'APR', event: 'AP_APR_HOLD',            stateVar: 'AUTOPILOT APPROACH HOLD' },
    navhold:        { label: 'NAV', event: 'AP_NAV1_HOLD',           stateVar: 'AUTOPILOT NAV1 LOCK' },
    flightdirector: { label: 'FD',  event: 'TOGGLE_FLIGHT_DIRECTOR', stateVar: 'AUTOPILOT FLIGHT DIRECTOR ACTIVE' },
    althold:        { label: 'ALT', event: 'AP_ALT_HOLD',            stateVar: 'AUTOPILOT ALTITUDE LOCK' },
    vshold:         { label: 'VS',  event: 'AP_PANEL_VS_HOLD',       stateVar: 'AUTOPILOT VERTICAL HOLD' },
    vnav:           { label: 'VNV', event: null,                     stateVar: null, note: 'no standard SimConnect event for VNAV' },
    spdhold:        { label: 'SPD', event: 'AP_PANEL_SPEED_HOLD',    stateVar: 'AUTOPILOT AIRSPEED HOLD' },
    atga:           { label: 'GA',  event: 'AUTO_THROTTLE_TO_GA',    stateVar: null },
    atarm:          { label: 'ARM', event: 'AUTO_THROTTLE_ARM',      stateVar: 'AUTOPILOT THROTTLE ARM' },
    gpsnav:         { label: 'GPS', event: 'TOGGLE_GPS_DRIVES_NAV1', stateVar: 'GPS DRIVES NAV1' },
    parkingbrake:   { label: 'PARK', event: null, hotkey: true,       stateVar: 'BRAKE PARKING POSITION',   hideInStatus: true },
    landinggear:    { label: 'GEAR', event: null, hotkey: true,          stateVar: 'GEAR CENTER POSITION', units: 'percent over 100', readState: gearState, pendingValue: 2, hideInStatus: true }
};

// Landing gear: the reading is the share of the gear that is extended (0 to 1).
// State: 0 = up, 1 = down, 2 = moving.
function gearState(percent) {
    if (percent <= 0.01) {
        return 0;
    }

    if (percent >= 0.99) {
        return 1;
    }

    return 2;
}

let nextPanelEventId = 20;

for (const button of Object.values(PANEL_BUTTONS)) {
    button.eventId = nextPanelEventId++;
}

const modeStates = {};   // real state from the simulator (0/1)
const modePending = {};  // expected state after a press (held for 1.5 s)
const modeRequests = {}; // requestID -> button key
let lastButtonText = '';

function describeError(error) {
    try {
        if (error instanceof Error) {
            return error.message;
        }

        return typeof error === 'object'
            ? JSON.stringify(error)
            : String(error);
    } catch (e) {
        return String(error);
    }
}

function currentModes() {
    const now = Date.now();
    const result = {};

    for (const key of Object.keys(PANEL_BUTTONS)) {
        const pending = modePending[key];

        if (pending && now - pending.at < 1500) {
            result[key] = pending.value;
        } else if (modeStates[key] !== undefined) {
            result[key] = modeStates[key];
        }
    }

    return result;
}

function modesText() {
    const modes = currentModes();
    const parts = [];

    for (const [key, button] of Object.entries(PANEL_BUTTONS)) {
        if (!button.stateVar) {
            continue;
        }

        const value = modes[key];
        parts.push(button.label + ':' + (value === undefined ? '?' : (value === 2 ? 'MOVING' : (value ? 'ON' : '--'))));
    }

    return parts.join(' ');
}

// ---------------------------------------------------------------------------
// Radios: COM1, COM2, NAV1, NAV2 (standby frequency, swap) and OBS
// ---------------------------------------------------------------------------

const RADIOS = {
    com1: { label: 'COM1', setEvent: 'COM_STBY_RADIO_SET_HZ',  swapEvent: 'COM1_RADIO_SWAP', activeVar: 'COM ACTIVE FREQUENCY:1', standbyVar: 'COM STANDBY FREQUENCY:1', minMhz: 118, maxMhz: 136, stepKhz: 25 },
    com2: { label: 'COM2', setEvent: 'COM2_STBY_RADIO_SET_HZ', swapEvent: 'COM2_RADIO_SWAP', activeVar: 'COM ACTIVE FREQUENCY:2', standbyVar: 'COM STANDBY FREQUENCY:2', minMhz: 118, maxMhz: 136, stepKhz: 25 },
    nav1: { label: 'NAV1', setEvent: 'NAV1_STBY_SET_HZ',      swapEvent: 'NAV1_RADIO_SWAP', activeVar: 'NAV ACTIVE FREQUENCY:1', standbyVar: 'NAV STANDBY FREQUENCY:1', minMhz: 108, maxMhz: 117, stepKhz: 50 },
    nav2: { label: 'NAV2', setEvent: 'NAV2_STBY_SET_HZ',      swapEvent: 'NAV2_RADIO_SWAP', activeVar: 'NAV ACTIVE FREQUENCY:2', standbyVar: 'NAV STANDBY FREQUENCY:2', minMhz: 108, maxMhz: 117, stepKhz: 50 }
};

const OBS_RADIOS = {
    nav1: { label: 'NAV1', event: 'VOR1_SET', obsVar: 'NAV OBS:1' },
    nav2: { label: 'NAV2', event: 'VOR2_SET', obsVar: 'NAV OBS:2' }
};

let nextRadioEventId = 40;

for (const radio of Object.values(RADIOS)) {
    radio.setEventId = nextRadioEventId++;
    radio.swapEventId = nextRadioEventId++;
}

for (const obs of Object.values(OBS_RADIOS)) {
    obs.eventId = nextRadioEventId++;
}

const radioStates = {};   // key -> { active: kHz, standby: kHz } from the simulator
const obsStates = {};     // key -> OBS in degrees from the simulator
const radioPending = {};  // expected values after a change (held for 1.5 s)
const obsPending = {};
const radioRequests = {}; // requestID -> what is being read
// Altimeter setting (Kollsman), shown and adjusted by the Altimeter encoders.
const BARO_REQUEST_ID = 152;      // request / definition ID of KOHLSMAN SETTING MB (read only)
const BARO_SET_EVENT_ID = 52;     // KOHLSMAN_SET (value = hPa x 16, second parameter = altimeter index)
const BARO_ALTIMETER_INDEX = 1;   // altimeter index of the pilot's altimeter
const BARO_MIN_HPA = 900;
const BARO_MAX_HPA = 1100;
const HPA_PER_INHG = 33.8639;
let baroHpa = undefined;          // altimeter setting from the simulator (hPa)
let baroCommanded = undefined;    // last value sent by the plugin (hPa)
let baroCommandedAt = 0;
const SIM_RATE_ONCE_REQUEST_ID = 151; // single read used by the Sim Rate reset
const SIM_RATE_INCR_EVENT_ID = 50;    // SIM_RATE_INCR
const SIM_RATE_DECR_EVENT_ID = 51;    // SIM_RATE_DECR
const SIM_RATE_REQUEST_ID = 150; // request / definition ID of the simulation rate (read only)
let simRate = undefined;         // simulation rate from the simulator (1 = normal speed)

function currentRadios() {
    const now = Date.now();
    const result = {};

    for (const key of Object.keys(RADIOS)) {
        const pending = radioPending[key];
        const real = radioStates[key];

        if (pending && now - pending.at < 1500) {
            result[key] = { active: pending.active, standby: pending.standby };
        } else if (real && real.active !== undefined && real.standby !== undefined) {
            result[key] = { active: real.active, standby: real.standby };
        }
    }

    return result;
}

function currentObs() {
    const now = Date.now();
    const result = {};

    for (const key of Object.keys(OBS_RADIOS)) {
        const pending = obsPending[key];

        if (pending && now - pending.at < 1500) {
            result[key] = pending.value;
        } else if (obsStates[key] !== undefined) {
            result[key] = obsStates[key];
        }
    }

    return result;
}

function radiosText(keys) {
    const radios = currentRadios();

    return keys.map((key) => {
        const decimals = key.startsWith('com') ? 3 : 2;
        const radio = radios[key];

        return RADIOS[key].label + ' ' + (
            radio
                ? (radio.active / 1000).toFixed(decimals) + '/' + (radio.standby / 1000).toFixed(decimals)
                : '---'
        );
    }).join('  ');
}

function transmitRadioEvent(eventId, data) {
    simHandle.transmitClientEventEx(
        SimConnectConstants.OBJECT_ID_USER,
        eventId,
        NOTIFICATION_PRIORITY_HIGHEST,
        EventFlag.EVENT_FLAG_GROUPID_IS_PRIORITY,
        data
    );
}

function handleRadioCommand(command) {
    if (!simHandle || !latestTelemetry) {
        lastErrorMessage = 'Simulator data unavailable';
        renderStatus();
        return;
    }

    const direction = command.direction === 'up' ? 1 : -1;
    const now = Date.now();

    if (command.type === 'adjustObs') {
        const obs = OBS_RADIOS[command.radio];
        const base = currentObs()[command.radio];

        if (!obs || base === undefined) {
            lastErrorMessage = 'OBS not available: ' + command.radio;
            renderStatus();
            return;
        }

        const step = command.step === 30 ? 30 : 1;
        const value = (((base + direction * step) % 360) + 360) % 360;

        transmitRadioEvent(obs.eventId, value);

        obsPending[command.radio] = { value: value, at: now };
        lastButtonText = obs.label + ' OBS ' + value;
    } else {
        const radio = RADIOS[command.radio];
        const base = currentRadios()[command.radio];

        if (!radio || !base) {
            lastErrorMessage = 'Radio not available: ' + command.radio;
            renderStatus();
            return;
        }

        if (command.type === 'swapRadio') {
            transmitRadioEvent(radio.swapEventId, 0);

            radioPending[command.radio] = {
                active: base.standby,
                standby: base.active,
                at: now
            };

            lastButtonText = radio.label + ' swap';
        } else {
            const whole = Math.floor(base.standby / 1000);
            const frac = base.standby % 1000;
            let newWhole = whole;
            let newFrac = frac;

            if (command.part === 'mhz') {
                const span = radio.maxMhz - radio.minMhz + 1;
                newWhole = radio.minMhz + ((((whole - radio.minMhz + direction) % span) + span) % span);
            } else {
                const snapped = Math.round(frac / radio.stepKhz) * radio.stepKhz;
                newFrac = (((snapped + direction * radio.stepKhz) % 1000) + 1000) % 1000;
            }

            const standby = newWhole * 1000 + newFrac;

            transmitRadioEvent(radio.setEventId, standby * 1000);

            radioPending[command.radio] = {
                active: base.active,
                standby: standby,
                at: now
            };

            lastButtonText = radio.label + ' STBY ' + (standby / 1000).toFixed(3);
        }
    }

    sendTelemetry({
        ...latestTelemetry,
        radios: currentRadios(),
        obs: currentObs()
    });

    renderStatus();
}

// ---------------------------------------------------------------------------
// Status window (dashboard): a local web page that shows what the bridge sees
// ---------------------------------------------------------------------------

const UI_PORT = 8766;

// Short text for the activity list (null = do not list this command).
function describeCommand(command) {
    const sign = command.direction === 'up' ? '+' : '-';

    if (command.type === 'toggleAP') {
        return 'AP Master (AP_MASTER)';
    }

    if (command.type === 'pressButton') {
        const button = PANEL_BUTTONS[command.button];

        if (!button) {
            return null;
        }

        return button.label + (button.event ? ' (' + button.event + ')' : (button.hotkey ? ' (keyboard shortcut)' : ' (no event)'));
    }

    if (command.type === 'swapRadio') {
        const radio = RADIOS[command.radio];

        return radio ? radio.label + ' swap' : null;
    }

    if (command.type === 'tuneRadio') {
        const radio = RADIOS[command.radio];

        return radio
            ? radio.label + (command.part === 'mhz' ? ' MHz ' : ' kHz ') + sign
            : null;
    }

    if (command.type === 'adjustObs') {
        const obs = OBS_RADIOS[command.radio];

        return obs ? obs.label + ' OBS ' + sign + (command.step || 1) : null;
    }

    if (command.type === 'resetSimRate') {
        return 'Sim Rate reset (SIM_RATE_INCR / SIM_RATE_DECR)';
    }

    if (command.type === 'adjustBaro') {
        return 'Altimeter ' + (command.unit === 'inhg' ? 'inHg ' : 'hPa ') + sign + (command.step || 1);
    }

    if (command.type === 'setBaroStd') {
        return 'Altimeter STD (1013 hPa / 29.92 inHg)';
    }

    const control = controls[command.type];

    return control ? control.name + ' ' + sign + command.step : null;
}

// Modes shown in the status window (the gear and parking brake keys are not shown there yet).
function statusModes() {
    const modes = currentModes();
    const result = {};

    for (const [key, value] of Object.entries(modes)) {
        if (!PANEL_BUTTONS[key].hideInStatus) {
            result[key] = value;
        }
    }

    return result;
}

// Everything the status page shows, in one object.
function buildSnapshot() {
    const now = Date.now();

    const studio = Array.from(wss.clients).some(
        client => client.readyState === WebSocket.OPEN
    );

    const telemetry =
        telemetryLastReceivedAt > 0 &&
        now - telemetryLastReceivedAt < 3000;

    const t = telemetry && latestTelemetry ? latestTelemetry : null;

    return {
        sim: simConnected,
        studio: studio,
        telemetry: telemetry,
        wsReady: webSocketReady,
        error: lastErrorMessage,
        lastButton: lastButtonText,
        heading: t ? ((Math.round(t.autopilotHeading) % 360) + 360) % 360 : null,
        altitude: t ? Math.round(t.autopilotAltitude) : null,
        vs: t ? Math.round(t.autopilotVS) : null,
        ap: t ? Boolean(t.autopilotMaster) : null,
        modes: t ? statusModes() : {},
        radios: t ? currentRadios() : {},
        obs: t ? currentObs() : {}
    };
}

const dashboard = startDashboard({
    port: UI_PORT,
    getSnapshot: buildSnapshot,
    onQuit: () => process.exit(0),
    quitOnClose: process.argv.includes('--quit-on-close')
});

// Start local WebSocket server
const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 8765
});

// Display connection status
function renderStatus() {
    dashboard.push();

    const now = Date.now();

    const ulanziConnected = Array.from(wss.clients).some(
        client => client.readyState === WebSocket.OPEN
    );

    const telemetryReceiving =
        telemetryLastReceivedAt > 0 &&
        now - telemetryLastReceivedAt < 3000;

    const autopilotText =
        telemetryReceiving && latestTelemetry
            ? (latestTelemetry.autopilotMaster ? 'ON' : 'OFF')
            : '---';

    const lines = [
        'ULANZI D200X - MSFS BRIDGE',
        '===============================================',
        '',
        `Microsoft Flight Simulator 2024 : ${simConnected ? 'CONNECTED' : 'DISCONNECTED - waiting, retrying every 5 s'}`,
        `Ulanzi Studio / D200X           : ${ulanziConnected ? 'CONNECTED' : 'DISCONNECTED'}`,
        `SimConnect telemetry            : ${telemetryReceiving ? 'RECEIVING' : 'WAITING'}`,
        `WebSocket server                : ${webSocketReady ? 'READY' : 'STARTING'}`,
        `Autopilot master (AP)           : ${autopilotText}`,
        `Modes                           : ${telemetryReceiving ? modesText() : '---'}`,
        `Radio COM (act/stby)            : ${telemetryReceiving ? radiosText(['com1', 'com2']) : '---'}`,
        `Radio NAV (act/stby)            : ${telemetryReceiving ? radiosText(['nav1', 'nav2']) : '---'}`,
        `Last button                     : ${lastButtonText || '---'}`,
        '',
        'WebSocket: ws://127.0.0.1:8765',
        ''
    ];

    if (lastErrorMessage) {
        lines.push(`Last error: ${lastErrorMessage}`);
        lines.push('');
    }

    lines.push('Press Ctrl+C to exit');

    const screen = lines.join('\n');

    // Update the screen only when something changes.
    if (screen === lastRenderedStatus) {
        return;
    }

    lastRenderedStatus = screen;

    if (process.stdout.isTTY) {
        process.stdout.write('\x1b[2J\x1b[H' + screen + '\n');
    } else {
        // Hidden mode (started by the launcher): the status window shows everything.
    }
}

// Check telemetry and connection status periodically.
setInterval(renderStatus, 1000);

// WebSocket server events
wss.on('listening', () => {
    webSocketReady = true;
    renderStatus();
});

wss.on('connection', (socket) => {
    renderStatus();

    if (latestTelemetry) {
        socket.send(JSON.stringify(latestTelemetry));
    }

    socket.on('message', (message) => {
        try {
            const command = JSON.parse(message.toString());

            const commandText = describeCommand(command);

            if (commandText) {
                dashboard.log(commandText);
            }

            // Turn the autopilot on / off (AP_MASTER toggles the state).
            if (command.type === 'toggleAP') {
                if (!simHandle || !latestTelemetry) {
                    lastErrorMessage = 'Simulator data unavailable';
                    renderStatus();
                    return;
                }

                simHandle.transmitClientEventEx(
                    SimConnectConstants.OBJECT_ID_USER,
                    EVENT_AP_MASTER_ID,
                    NOTIFICATION_PRIORITY_HIGHEST,
                    EventFlag.EVENT_FLAG_GROUPID_IS_PRIORITY,
                    0
                );

                apCommanded = latestTelemetry.autopilotMaster ? 0 : 1;
                apToggleAt = Date.now();

                // Update the display immediately.
                sendTelemetry({
                    ...latestTelemetry,
                    autopilotMaster: apCommanded
                });

                return;
            }

            // Altimeter encoders: setting in hPa or inHg steps, or standard pressure.
            if (command.type === 'adjustBaro' || command.type === 'setBaroStd') {
                handleBaroCommand(command);
                return;
            }

            // Sim Rate key: step the simulation rate back to 1x.
            if (command.type === 'resetSimRate') {
                resetSimRate();
                return;
            }

            // Autopilot panel buttons.
            if (command.type === 'pressButton') {
                const button = PANEL_BUTTONS[command.button];

                if (!button) {
                    lastErrorMessage = 'Unknown button: ' + command.button;
                    renderStatus();
                    return;
                }

                // Key that presses a keyboard shortcut (sent by the plugin through Ulanzi Studio):
                // the bridge only shows the expected state at once.
                if (button.hotkey) {
                    if (!latestTelemetry) {
                        lastErrorMessage = 'Simulator data unavailable';
                        renderStatus();
                        return;
                    }

                    lastButtonText = button.label + ' (keyboard shortcut)';

                    modePending[command.button] = {
                        value: button.pendingValue !== undefined ? button.pendingValue : (currentModes()[command.button] ? 0 : 1),
                        at: Date.now()
                    };

                    sendTelemetry({
                        ...latestTelemetry,
                        modes: currentModes()
                    });

                    renderStatus();
                    return;
                }

                if (!button.event) {
                    lastButtonText = button.label + ' (no event)';
                    lastErrorMessage = button.label + ': ' + button.note;
                    renderStatus();
                    return;
                }

                if (!simHandle || !latestTelemetry) {
                    lastErrorMessage = 'Simulator data unavailable';
                    renderStatus();
                    return;
                }

                simHandle.transmitClientEventEx(
                    SimConnectConstants.OBJECT_ID_USER,
                    button.eventId,
                    NOTIFICATION_PRIORITY_HIGHEST,
                    EventFlag.EVENT_FLAG_GROUPID_IS_PRIORITY,
                    0
                );

                lastButtonText = button.label + ' (' + button.event + ')';

                // Toggle button: show the expected value immediately.
                if (button.stateVar) {
                    modePending[command.button] = {
                        value: button.pendingValue !== undefined ? button.pendingValue : (currentModes()[command.button] ? 0 : 1),
                        at: Date.now()
                    };
                }

                sendTelemetry({
                    ...latestTelemetry,
                    modes: currentModes()
                });

                renderStatus();
                return;
            }

            // Radios: tune standby frequency, swap, OBS.
            if (
                command.type === 'tuneRadio' ||
                command.type === 'swapRadio' ||
                command.type === 'adjustObs'
            ) {
                handleRadioCommand(command);
                return;
            }

            const config = controls[command.type];

            if (!config) {
                lastErrorMessage = 'Unknown command received';
                renderStatus();
                return;
            }

            if (!simHandle || !latestTelemetry) {
                lastErrorMessage = 'Simulator data unavailable';
                renderStatus();
                return;
            }

            if (
                !['up', 'down'].includes(command.direction) ||
                !config.allowedSteps.includes(command.step)
            ) {
                lastErrorMessage = 'Invalid command received';
                renderStatus();
                return;
            }

            const now = Date.now();
            const controlName = config.name;

            // Use the latest simulator value as the starting point.
            // Keep local changes during rapid wheel rotation.
            if (
                commandedValues[controlName] === undefined ||
                now - lastCommandAt[controlName] > 1500
            ) {
                commandedValues[controlName] = Math.round(
                    latestTelemetry[config.telemetryKey]
                );
            }

            const change =
                command.direction === 'up'
                    ? command.step
                    : -command.step;

            let newValue = commandedValues[controlName] + change;

            // Heading always stays between 0 and 359 degrees.
            if (controlName === 'HDG') {
                newValue = ((newValue % 360) + 360) % 360;
            }

            // Selected altitude must never go below 500 feet.
            if (controlName === 'ALT') {
                newValue = Math.max(500, newValue);
            }

            const slotIndex =
                latestTelemetry[config.slotKey] ?? 0;

            // Convert negative VS values to unsigned 32-bit representation.
            const eventValue = controlName === 'VS'
                ? (newValue >>> 0)
                : newValue;

            simHandle.transmitClientEventEx(
                SimConnectConstants.OBJECT_ID_USER,
                config.eventId,
                NOTIFICATION_PRIORITY_HIGHEST,
                EventFlag.EVENT_FLAG_GROUPID_IS_PRIORITY,
                eventValue,
                slotIndex
            );

            commandedValues[controlName] = newValue;
            lastCommandAt[controlName] = now;

            // Update the display immediately.
            sendTelemetry({
                ...latestTelemetry,
                [config.telemetryKey]: newValue
            });

        } catch (error) {
            lastErrorMessage = String(error.message || error);
            renderStatus();
        }
    });

    socket.on('close', () => {
        renderStatus();
    });
});

wss.on('error', (error) => {
    webSocketReady = false;
    lastErrorMessage = 'WebSocket: ' + error.message;
    renderStatus();
});

// Altimeter setting shown on the display: the value just sent by the plugin for a moment,
// then the value read from the simulator.
function currentBaro() {
    if (baroCommanded !== undefined && Date.now() - baroCommandedAt < 1500) {
        return baroCommanded;
    }

    return baroHpa;
}

// Altimeter encoders: change the setting by 1 hPa or 0.01 inHg, or set standard pressure,
// and send it as an absolute value (KOHLSMAN_SET).
function handleBaroCommand(command) {
    if (!simHandle || !latestTelemetry) {
        lastErrorMessage = 'Simulator data unavailable';
        renderStatus();
        return;
    }

    const base = currentBaro();

    if (base === undefined) {
        lastErrorMessage = 'Altimeter setting not available';
        renderStatus();
        return;
    }

    const direction = command.direction === 'up' ? 1 : -1;
    const amount = 1;
    let target;

    if (command.type === 'setBaroStd') {
        // Standard pressure: 1013.25 hPa = 29.92 inHg.
        target = 1013.25;
        lastButtonText = 'Altimeter STD';
    } else if (command.unit === 'inhg') {
        // Snap to the 0.01 inHg grid.
        const hundredths = Math.round(base / HPA_PER_INHG * 100) + direction * amount;

        target = hundredths / 100 * HPA_PER_INHG;
        lastButtonText = 'Altimeter ' + (hundredths / 100).toFixed(2) + ' inHg';
    } else {
        // Snap to whole hPa.
        target = Math.round(base) + direction * amount;
        lastButtonText = 'Altimeter ' + target + ' hPa';
    }

    target = Math.min(BARO_MAX_HPA, Math.max(BARO_MIN_HPA, target));

    simHandle.transmitClientEventEx(
        SimConnectConstants.OBJECT_ID_USER,
        BARO_SET_EVENT_ID,
        NOTIFICATION_PRIORITY_HIGHEST,
        EventFlag.EVENT_FLAG_GROUPID_IS_PRIORITY,
        Math.round(target * 16),
        BARO_ALTIMETER_INDEX
    );

    baroCommanded = target;
    baroCommandedAt = Date.now();

    sendTelemetry({ ...latestTelemetry, baro: target });
    renderStatus();
}

// Sim Rate key: reads the simulation rate and steps it back to 1x, one step at a time
// (SIM_RATE_DECR above 1x, SIM_RATE_INCR below 1x).
let simRateResetRunning = false;
let simRateWaiter = null;

// One-time read of the simulation rate (undefined if the simulator does not answer).
function readSimRateNow() {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            simRateWaiter = null;
            resolve(undefined);
        }, 1500);

        simRateWaiter = (value) => {
            clearTimeout(timer);
            simRateWaiter = null;
            resolve(value);
        };

        try {
            simHandle.requestDataOnSimObject(
                SIM_RATE_ONCE_REQUEST_ID,
                SIM_RATE_REQUEST_ID,
                SimConnectConstants.OBJECT_ID_USER,
                SimConnectPeriod.ONCE
            );
        } catch (error) {
            clearTimeout(timer);
            simRateWaiter = null;
            resolve(undefined);
        }
    });
}

async function resetSimRate() {
    if (simRateResetRunning) {
        return;
    }

    if (!simHandle || !latestTelemetry) {
        lastErrorMessage = 'Simulator data unavailable';
        renderStatus();
        return;
    }

    simRateResetRunning = true;

    try {
        let lastRate = undefined;
        let unchanged = 0;

        for (let step = 0; step < 12; step++) {
            const rate = await readSimRateNow();

            if (rate === undefined) {
                lastErrorMessage = 'Sim Rate: no value from the simulator';
                break;
            }

            // Show the value on the key at once.
            if (latestTelemetry) {
                sendTelemetry({ ...latestTelemetry, simRate: rate });
            }

            if (Math.abs(rate - 1) < 0.001) {
                break;
            }

            // The rate did not change after the last step twice in a row: give up.
            if (lastRate !== undefined && Math.abs(rate - lastRate) < 0.001) {
                unchanged++;

                if (unchanged >= 2) {
                    lastErrorMessage = 'Sim Rate: the simulator does not change the rate';
                    break;
                }
            } else {
                unchanged = 0;
            }

            lastRate = rate;

            simHandle.transmitClientEventEx(
                SimConnectConstants.OBJECT_ID_USER,
                rate > 1 ? SIM_RATE_DECR_EVENT_ID : SIM_RATE_INCR_EVENT_ID,
                NOTIFICATION_PRIORITY_HIGHEST,
                EventFlag.EVENT_FLAG_GROUPID_IS_PRIORITY,
                0
            );

            await new Promise((resolve) => setTimeout(resolve, 350));
        }
    } catch (error) {
        lastErrorMessage = 'Sim Rate: ' + describeError(error);
    } finally {
        simRateResetRunning = false;
        renderStatus();
    }
}

// Send telemetry to all connected Ulanzi clients.
function sendTelemetry(message) {
    latestTelemetry = message;

    for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(message));
        }
    }
}

// Automatic (re)connection to the simulator. The bridge keeps retrying, so it
// does not matter whether the bridge or Microsoft Flight Simulator starts first.
const RECONNECT_MS = 5000;
let reconnectTimer = null;
let connecting = false;

function scheduleReconnect() {
    if (reconnectTimer || connecting) {
        return;
    }

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        main();
    }, RECONNECT_MS);
}

async function main() {
    try {
        connecting = true;

        const { recvOpen, handle } = await open(
            'Ulanzi MSFS Bridge',
            Protocol.SunRise
        );

        connecting = false;
        simHandle = handle;
        simConnected = true;
        lastErrorMessage = '';

        renderStatus();

        handle.on('exception', (error) => {
            lastErrorMessage = 'SimConnect: ' + describeError(error);
            renderStatus();
        });

        handle.on('quit', () => {
            if (simHandle !== handle) {
                return;
            }

            scheduleReconnect();
            simConnected = false;
            simHandle = null;
            telemetryLastReceivedAt = 0;
            latestTelemetry = null;
            renderStatus();
        });

        handle.on('close', () => {
            if (simHandle !== handle) {
                return;
            }

            scheduleReconnect();
            simConnected = false;
            simHandle = null;
            telemetryLastReceivedAt = 0;
            latestTelemetry = null;
            renderStatus();
        });

        // Map autopilot commands to SimConnect events.
        handle.mapClientEventToSimEvent(
            EVENT_HEADING_ID,
            'HEADING_BUG_SET'
        );

        handle.mapClientEventToSimEvent(
            EVENT_ALTITUDE_ID,
            'AP_ALT_VAR_SET_ENGLISH'
        );

        handle.mapClientEventToSimEvent(
            EVENT_VS_ID,
            'AP_VS_VAR_SET_ENGLISH'
        );

        handle.mapClientEventToSimEvent(
            EVENT_AP_MASTER_ID,
            'AP_MASTER'
        );

        // Aircraft altitude.
        handle.addToDataDefinition(
            DEFINITION_ID,
            'INDICATED ALTITUDE',
            'feet',
            SimConnectDataType.FLOAT64
        );

        // Heading and heading slot.
        handle.addToDataDefinition(
            DEFINITION_ID,
            'AUTOPILOT HEADING LOCK DIR',
            'degrees',
            SimConnectDataType.FLOAT64
        );

        handle.addToDataDefinition(
            DEFINITION_ID,
            'AUTOPILOT HEADING SLOT INDEX',
            'number',
            SimConnectDataType.FLOAT64
        );

        // Autopilot altitude and altitude slot.
        handle.addToDataDefinition(
            DEFINITION_ID,
            'AUTOPILOT ALTITUDE LOCK VAR',
            'feet',
            SimConnectDataType.FLOAT64
        );

        handle.addToDataDefinition(
            DEFINITION_ID,
            'AUTOPILOT ALTITUDE SLOT INDEX',
            'number',
            SimConnectDataType.FLOAT64
        );

        // Vertical speed and VS slot.
        handle.addToDataDefinition(
            DEFINITION_ID,
            'AUTOPILOT VERTICAL HOLD VAR',
            'feet per minute',
            SimConnectDataType.FLOAT64
        );

        handle.addToDataDefinition(
            DEFINITION_ID,
            'AUTOPILOT VS SLOT INDEX',
            'number',
            SimConnectDataType.FLOAT64
        );

        // Autopilot master (on = 1, off = 0).
        // Must be added last, the order has to match the reading below.
        handle.addToDataDefinition(
            DEFINITION_ID,
            'AUTOPILOT MASTER',
            'bool',
            SimConnectDataType.FLOAT64
        );

        // Panel buttons: event mapping and state reading. Each variable has
        // its own definition so that a wrong name in one does not break the others.
        let panelRequestId = 100;

        for (const [key, button] of Object.entries(PANEL_BUTTONS)) {
            if (button.event) {
                try {
                    handle.mapClientEventToSimEvent(button.eventId, button.event);
                } catch (error) {
                    lastErrorMessage = button.label + ' event: ' + describeError(error);
                }
            }

            if (button.stateVar) {
                try {
                    handle.addToDataDefinition(
                        panelRequestId,
                        button.stateVar,
                        button.units || 'bool',
                        SimConnectDataType.FLOAT64
                    );

                    handle.requestDataOnSimObject(
                        panelRequestId,
                        panelRequestId,
                        SimConnectConstants.OBJECT_ID_USER,
                        SimConnectPeriod.SECOND
                    );

                    modeRequests[panelRequestId] = key;
                    panelRequestId++;
                } catch (error) {
                    lastErrorMessage = button.label + ' state: ' + describeError(error);
                }
            }
        }

        handle.on('simObjectData', (data) => {
            const key = modeRequests[data.requestID];

            if (!key) {
                return;
            }

            const raw = data.data.readFloat64();
            const panelButton = PANEL_BUTTONS[key];

            modeStates[key] = panelButton.readState
                ? panelButton.readState(raw)
                : (raw >= 0.5 ? 1 : 0);
        });

        // Altimeter setting: event and read-only reading of KOHLSMAN SETTING MB.
        try {
            handle.mapClientEventToSimEvent(BARO_SET_EVENT_ID, 'KOHLSMAN_SET');

            handle.addToDataDefinition(
                BARO_REQUEST_ID,
                'KOHLSMAN SETTING MB:' + BARO_ALTIMETER_INDEX,
                'millibars',
                SimConnectDataType.FLOAT64
            );

            handle.requestDataOnSimObject(
                BARO_REQUEST_ID,
                BARO_REQUEST_ID,
                SimConnectConstants.OBJECT_ID_USER,
                SimConnectPeriod.SECOND
            );
        } catch (error) {
            lastErrorMessage = 'KOHLSMAN: ' + describeError(error);
        }

        handle.on('simObjectData', (data) => {
            if (data.requestID === BARO_REQUEST_ID) {
                baroHpa = data.data.readFloat64();
            }
        });

        // Simulation rate events (used by the Sim Rate key to step the rate back to 1x).
        try {
            handle.mapClientEventToSimEvent(SIM_RATE_INCR_EVENT_ID, 'SIM_RATE_INCR');
            handle.mapClientEventToSimEvent(SIM_RATE_DECR_EVENT_ID, 'SIM_RATE_DECR');
        } catch (error) {
            lastErrorMessage = 'SIM_RATE events: ' + describeError(error);
        }

        // Simulation rate (read only), shown on the Sim Rate key.
        try {
            handle.addToDataDefinition(
                SIM_RATE_REQUEST_ID,
                'SIMULATION RATE',
                'number',
                SimConnectDataType.FLOAT64
            );

            handle.requestDataOnSimObject(
                SIM_RATE_REQUEST_ID,
                SIM_RATE_REQUEST_ID,
                SimConnectConstants.OBJECT_ID_USER,
                SimConnectPeriod.SECOND
            );
        } catch (error) {
            lastErrorMessage = 'SIMULATION RATE: ' + describeError(error);
        }

        handle.on('simObjectData', (data) => {
            if (data.requestID === SIM_RATE_REQUEST_ID || data.requestID === SIM_RATE_ONCE_REQUEST_ID) {
                simRate = data.data.readFloat64();

                if (data.requestID === SIM_RATE_ONCE_REQUEST_ID && simRateWaiter) {
                    simRateWaiter(simRate);
                }
            }
        });

        // Radios: event mapping and reading of frequencies / OBS (each variable separately).
        let radioRequestId = 200;

        const addRadioRead = (variable, units, target) => {
            try {
                handle.addToDataDefinition(
                    radioRequestId,
                    variable,
                    units,
                    SimConnectDataType.FLOAT64
                );

                handle.requestDataOnSimObject(
                    radioRequestId,
                    radioRequestId,
                    SimConnectConstants.OBJECT_ID_USER,
                    SimConnectPeriod.SECOND
                );

                radioRequests[radioRequestId] = target;
                radioRequestId++;
            } catch (error) {
                lastErrorMessage = variable + ': ' + describeError(error);
            }
        };

        for (const [key, radio] of Object.entries(RADIOS)) {
            try {
                handle.mapClientEventToSimEvent(radio.setEventId, radio.setEvent);
                handle.mapClientEventToSimEvent(radio.swapEventId, radio.swapEvent);
            } catch (error) {
                lastErrorMessage = radio.label + ' event: ' + describeError(error);
            }

            addRadioRead(radio.activeVar, 'MHz', { kind: 'active', key: key });
            addRadioRead(radio.standbyVar, 'MHz', { kind: 'standby', key: key });
        }

        for (const [key, obs] of Object.entries(OBS_RADIOS)) {
            try {
                handle.mapClientEventToSimEvent(obs.eventId, obs.event);
            } catch (error) {
                lastErrorMessage = obs.label + ' OBS event: ' + describeError(error);
            }

            addRadioRead(obs.obsVar, 'degrees', { kind: 'obs', key: key });
        }

        handle.on('simObjectData', (data) => {
            const target = radioRequests[data.requestID];

            if (!target) {
                return;
            }

            const value = data.data.readFloat64();

            if (target.kind === 'obs') {
                obsStates[target.key] = ((Math.round(value) % 360) + 360) % 360;
            } else {
                radioStates[target.key] = radioStates[target.key] || {};
                radioStates[target.key][target.kind] = Math.round(value * 1000);
            }
        });

        // Read all eight values once per second.
        handle.on('simObjectData', (data) => {
            if (data.requestID !== REQUEST_ID) {
                return;
            }

            const indicatedAltitude = data.data.readFloat64();
            const autopilotHeading = data.data.readFloat64();

            const headingSlotIndex = Math.round(
                data.data.readFloat64()
            );

            const autopilotAltitude = data.data.readFloat64();

            const altitudeSlotIndex = Math.round(
                data.data.readFloat64()
            );

            const autopilotVS = data.data.readFloat64();

            const vsSlotIndex = Math.round(
                data.data.readFloat64()
            );

            const apFromSim = data.data.readFloat64() >= 0.5 ? 1 : 0;

            // Shortly after a toggle, show the expected value.
            const autopilotMaster =
                Date.now() - apToggleAt < 1500
                    ? apCommanded
                    : apFromSim;

            telemetryLastReceivedAt = Date.now();

            sendTelemetry({
                type: 'telemetry',
                modes: currentModes(),
                radios: currentRadios(),
                obs: currentObs(),
                simRate,
                baro: currentBaro(),
                indicatedAltitude,
                autopilotHeading,
                headingSlotIndex,
                autopilotAltitude,
                altitudeSlotIndex,
                autopilotVS,
                vsSlotIndex,
                autopilotMaster
            });

            renderStatus();
        });

        handle.requestDataOnSimObject(
            REQUEST_ID,
            DEFINITION_ID,
            SimConnectConstants.OBJECT_ID_USER,
            SimConnectPeriod.SECOND
        );

    } catch (error) {
        simConnected = false;
        connecting = false;

        // The simulator may not be running yet: failed attempts are not an error.
        // Keep retrying and only show other kinds of errors.
        const reason = String(error.message || error);

        lastErrorMessage = reason.includes('ECONNREFUSED')
            ? ''
            : 'SimConnect: ' + reason;

        if (simHandle) {
            const stale = simHandle;
            simHandle = null;

            try {
                stale.close();
            } catch (closeError) {
                // already closed
            }
        }
        renderStatus();
        scheduleReconnect();
    }
}

main();
