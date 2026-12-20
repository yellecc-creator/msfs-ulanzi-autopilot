const PLUGIN_UUID = 'com.ulanzi.ulanzistudio.msfsautopilot';

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

// How the display image is sent to Ulanzi Studio:
//   'baseicon'     -> $UD.setBaseDataIcon(context, dataUri, '')   (standard icon)
//   'feedbackicon' -> $UD.setFeedback(context, { icon: { value: dataUri } })
// If one method does not work, switch to the other.
const DISPLAY_MODE = 'baseicon';

// If setBaseDataIcon does not want the "data:image/png;base64," prefix, set this to false.
const ICON_WITH_PREFIX = true;

// How often to resend an unchanged image (ms). 0 = off.
const KEEPALIVE_MS = 10000;
const RECONNECT_MS = 3000;

// Display appearance (the encoder slot canvas is 126 x 140)
const SLOT_W = 126;
const SLOT_H = 140;
const CANVAS_SCALE = 2;
const BG_COLOR = '#007A3D';

// ---------------------------------------------------------------------------

const actionContexts = new Map();
const lastSent = new Map(); // context -> 'label|value' last sent to the display

let latestTelemetry = null;
let bridgeSocket = null;
let reconnectTimer = null;

const LABELS = {
    heading: 'HDG',
    altitude: 'ALT',
    verticalspeed: 'VS'
};

$UD.connect(PLUGIN_UUID);

// ---------------------------------------------------------------------------
// Rendering the display onto a canvas
// ---------------------------------------------------------------------------

const canvas = document.createElement('canvas');
canvas.width = SLOT_W * CANVAS_SCALE;
canvas.height = SLOT_H * CANVAS_SCALE;
const ctx = canvas.getContext('2d');

function renderSlot(label, text) {
    ctx.setTransform(CANVAS_SCALE, 0, 0, CANVAS_SCALE, 0, 0);
    ctx.clearRect(0, 0, SLOT_W, SLOT_H);

    ctx.fillStyle = BG_COLOR;
    ctx.fillRect(0, 0, SLOT_W, SLOT_H);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Label (HDG / ALT / VS)
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.font = 'bold 24px Arial, sans-serif';
    ctx.fillText(label, SLOT_W / 2, 26);

    // Divider line
    ctx.fillRect(14, 50, SLOT_W - 28, 2);

    // Value - shrinks until it fits the width
    ctx.fillStyle = '#FFFFFF';
    const maxWidth = SLOT_W - 14;
    let size = 38;

    while (size > 10) {
        ctx.font = 'bold ' + size + 'px Arial, sans-serif';

        if (ctx.measureText(text).width <= maxWidth) {
            break;
        }

        size -= 2;
    }

    ctx.fillText(text, SLOT_W / 2, 96);

    const dataUri = canvas.toDataURL('image/png');

    return ICON_WITH_PREFIX
        ? dataUri
        : dataUri.replace(/^data:image\/png;base64,/, '');
}

// ---------------------------------------------------------------------------
// Value formatting
// ---------------------------------------------------------------------------

function formatValue(type) {
    if (!latestTelemetry) {
        return 'WAITING...';
    }

    if (type === 'heading') {
        const heading = (
            Math.round(latestTelemetry.autopilotHeading) + 360
        ) % 360;

        return String(heading).padStart(3, '0') + '°';
    }

    if (type === 'altitude') {
        const altitude = Math.round(
            latestTelemetry.autopilotAltitude
        );

        if (altitude >= 10000) {
            return 'FL ' + String(Math.round(altitude / 100));
        }

        return altitude.toLocaleString('en-US');
    }

    if (type === 'verticalspeed') {
        const speed = Math.round(
            latestTelemetry.autopilotVS
        );

        const sign = speed > 0 ? '+' : '';

        return sign + speed.toLocaleString('en-US');
    }

    return '---';
}

// ---------------------------------------------------------------------------
// Display update
// ---------------------------------------------------------------------------

// force = true sends the image even if the value has not changed.
// ---------------------------------------------------------------------------
// AP Master button (key)
// ---------------------------------------------------------------------------

const KEY_SIZE = 196;
const keyCanvas = document.createElement('canvas');
keyCanvas.width = KEY_SIZE;
keyCanvas.height = KEY_SIZE;
const keyCtx = keyCanvas.getContext('2d');

function apState() {
    if (!latestTelemetry) {
        return 'unknown';
    }

    return Number(latestTelemetry.autopilotMaster) ? 'on' : 'off';
}

function renderKey(state) {
    keyCtx.clearRect(0, 0, KEY_SIZE, KEY_SIZE);

    keyCtx.fillStyle = state === 'on' ? BG_COLOR : '#000000';
    keyCtx.fillRect(0, 0, KEY_SIZE, KEY_SIZE);

    keyCtx.textAlign = 'center';
    keyCtx.textBaseline = 'middle';
    keyCtx.fillStyle = state === 'unknown' ? '#666666' : '#FFFFFF';
    keyCtx.font = 'bold 85px Arial, sans-serif';
    keyCtx.fillText('AP', KEY_SIZE / 2, KEY_SIZE / 2);

    const dataUri = keyCanvas.toDataURL('image/png');

    return ICON_WITH_PREFIX
        ? dataUri
        : dataUri.replace(/^data:image\/png;base64,/, '');
}

function updateApMaster(context, force) {
    const state = apState();
    const signature = 'AP|' + state;

    if (!force && lastSent.get(context) === signature) {
        return;
    }

    lastSent.set(context, signature);

    $UD.logMessage('KEY AP MASTER = ' + state + (force ? ' (force)' : ''));

    try {
        $UD.setBaseDataIcon(context, renderKey(state), '');
    } catch (error) {
        $UD.logMessage('AP key update failed: ' + String(error), 'error');
    }
}

// ---------------------------------------------------------------------------
// Autopilot panel buttons (HDG, APR, NAV, FD, ALT, VS, VNV, SPD, A/T GA, A/T ARM)
// ---------------------------------------------------------------------------

// Each button = a list of text lines. max = largest font size,
// y = vertical position (no y = centered). Text shrinks to fit.
const PANEL_BUTTONS = {
    hdghold:        [{ text: 'HDG', max: 85 }],
    aprhold:        [{ text: 'APR', max: 85 }],
    navhold:        [{ text: 'NAV', max: 85 }],
    flightdirector: [{ text: 'FD', max: 85 }],
    althold:        [{ text: 'ALT', max: 85 }],
    vshold:         [{ text: 'VS', max: 85 }],
    vnav:           [{ text: 'VNV', max: 85 }],
    spdhold:        [{ text: 'SPD', max: 85 }],
    atga:           [{ text: 'Auto Throttle', max: 34, y: 68 }, { text: 'GA', max: 44, y: 112 }],
    atarm:          [{ text: 'Auto Throttle', max: 34, y: 68 }, { text: 'ARM', max: 44, y: 112 }],
    gpsnav:         [{ text: 'GPS/NAV', fitText: 'Auto Throttle', max: 34, y: 58 }, { states: { on: 'GPS', off: 'NAV1', unknown: '---' }, max: 60, y: 120 }]
};

function renderPanelKey(lines, state) {
    keyCtx.clearRect(0, 0, KEY_SIZE, KEY_SIZE);

    keyCtx.fillStyle = state === 'on' ? BG_COLOR : '#000000';
    keyCtx.fillRect(0, 0, KEY_SIZE, KEY_SIZE);

    keyCtx.textAlign = 'center';
    keyCtx.textBaseline = 'middle';
    keyCtx.fillStyle = state === 'unknown' ? '#666666' : '#FFFFFF';

    for (const line of lines) {
        const text = line.states ? line.states[state] : line.text;
        let size = line.max;

        while (size > 10) {
            keyCtx.font = 'bold ' + size + 'px Arial, sans-serif';

            if (keyCtx.measureText(line.fitText || text).width <= KEY_SIZE - 24) {
                break;
            }

            size -= 2;
        }

        keyCtx.fillText(text, KEY_SIZE / 2, line.y || KEY_SIZE / 2);
    }

    const dataUri = keyCanvas.toDataURL('image/png');

    return ICON_WITH_PREFIX
        ? dataUri
        : dataUri.replace(/^data:image\/png;base64,/, '');
}

function panelState(key) {
    if (!latestTelemetry) {
        return 'unknown';
    }

    const modes = latestTelemetry.modes || {};

    return Number(modes[key]) === 1 ? 'on' : 'off';
}

function updatePanelButton(context, key, force) {
    const state = panelState(key);
    const signature = key + '|' + state;

    if (!force && lastSent.get(context) === signature) {
        return;
    }

    lastSent.set(context, signature);

    if (!force) {
        $UD.logMessage('KEY ' + key.toUpperCase() + ' = ' + state);
    }

    try {
        $UD.setBaseDataIcon(context, renderPanelKey(PANEL_BUTTONS[key], state), '');
    } catch (error) {
        $UD.logMessage('Panel key update failed: ' + String(error), 'error');
    }
}

// Keys that press a keyboard shortcut in MSFS instead of sending a SimConnect event.
// The shortcut is sent by Ulanzi Studio ($UD.hotkey), so the MSFS window must be active.
// These are the default MSFS bindings; the plugin still reads the state through the bridge.
const HOTKEYS = {
    parkingbrake: 'Ctrl+Space',
    landinggear: '/'
};

function sendHotkey(key) {
    const hotkey = HOTKEYS[key];

    if (!hotkey) {
        return;
    }

    if (typeof $UD.hotkey === 'function') {
        $UD.hotkey(hotkey);
        $UD.logMessage('HOTKEY ' + key + ': ' + hotkey);
    } else {
        $UD.logMessage('$UD.hotkey is not available in this SDK version', 'error');
    }
}

function pressPanelButton(key) {
    sendHotkey(key);

    if (bridgeSocket && bridgeSocket.readyState === 1) {
        bridgeSocket.send(JSON.stringify({ type: 'pressButton', button: key }));
        $UD.logMessage('BUTTON ' + key + ': press sent');
    } else {
        $UD.logMessage('Bridge is not connected!', 'error');
    }
}

// ---------------------------------------------------------------------------
// Parking brake and landing gear (keys whose background color shows the state)
// ---------------------------------------------------------------------------

const COLOR_RED = '#C62828';
const COLOR_ORANGE = '#E67E00';

// Layout as in the PNG icons: two lines of text and a divider line.
// colors[n] = background for the state number n sent by the bridge:
//   parking brake: 0 = released (green), 1 = set (red)
//   landing gear:  0 = up (red), 1 = down (green), 2 = moving (orange)
const COLOR_BUTTONS = {
    parkingbrake: {
        lines: [{ text: 'PARKING', max: 35, y: 72 }, { text: 'BRAKE', max: 35, y: 123 }],
        colors: [BG_COLOR, COLOR_RED]
    },
    landinggear: {
        lines: [{ text: 'LANDING', max: 37, y: 72 }, { text: 'GEAR', max: 37, y: 123 }],
        colors: [COLOR_RED, BG_COLOR, COLOR_ORANGE]
    }
};

// State number of a color key, or undefined when the bridge sends nothing (grey key).
function colorKeyValue(key) {
    if (!latestTelemetry || !latestTelemetry.modes) {
        return undefined;
    }

    const value = latestTelemetry.modes[key];

    return COLOR_BUTTONS[key].colors[value] ? value : undefined;
}

function renderColorKey(def, value) {
    const known = value !== undefined;

    keyCtx.clearRect(0, 0, KEY_SIZE, KEY_SIZE);

    keyCtx.fillStyle = known ? def.colors[value] : '#000000';
    keyCtx.fillRect(0, 0, KEY_SIZE, KEY_SIZE);

    keyCtx.textAlign = 'center';
    keyCtx.textBaseline = 'middle';
    keyCtx.fillStyle = known ? '#FFFFFF' : '#666666';

    for (const line of def.lines) {
        let size = line.max;

        while (size > 10) {
            keyCtx.font = 'bold ' + size + 'px Arial, sans-serif';

            if (keyCtx.measureText(line.text).width <= (def.maxWidth || KEY_SIZE - 24)) {
                break;
            }

            size -= 2;
        }

        keyCtx.fillText(line.text, KEY_SIZE / 2, line.y);
    }

    // Divider line between the two lines of text.
    keyCtx.fillStyle = known ? 'rgba(255, 255, 255, 0.45)' : '#444444';
    keyCtx.fillRect(16, 97, KEY_SIZE - 32, 2);

    const dataUri = keyCanvas.toDataURL('image/png');

    return ICON_WITH_PREFIX
        ? dataUri
        : dataUri.replace(/^data:image\/png;base64,/, '');
}

function updateColorButton(context, key, force) {
    const value = colorKeyValue(key);
    const signature = key + '|' + value;

    if (!force && lastSent.get(context) === signature) {
        return;
    }

    lastSent.set(context, signature);

    if (!force) {
        $UD.logMessage('KEY ' + key.toUpperCase() + ' = ' + (value === undefined ? 'unknown' : value));
    }

    try {
        $UD.setBaseDataIcon(context, renderColorKey(COLOR_BUTTONS[key], value), '');
    } catch (error) {
        $UD.logMessage('Color key update failed: ' + String(error), 'error');
    }
}

// ---------------------------------------------------------------------------
// Sim Rate key (shows the simulation rate, 1x = normal speed; display only)
// ---------------------------------------------------------------------------

// Text for the simulation rate, e.g. 1x, 2x, 0.5x. Undefined = no value yet.
function formatSimRate(rate) {
    if (typeof rate !== 'number' || !isFinite(rate) || rate <= 0) {
        return undefined;
    }

    return String(parseFloat(rate.toFixed(3))) + 'x';
}

function renderSimRateKey(text) {
    const def = {
        lines: [
            { text: 'SIM RATE', max: 37, y: 72 },
            { text: text === undefined ? '--' : text, max: 37, y: 123 }
        ],
        colors: [BG_COLOR],
        maxWidth: 184
    };

    return renderColorKey(def, text === undefined ? undefined : 0);
}

function pressSimRate() {
    if (bridgeSocket && bridgeSocket.readyState === 1) {
        bridgeSocket.send(JSON.stringify({ type: 'resetSimRate' }));
        $UD.logMessage('SIM RATE: reset to 1x sent');
    } else {
        $UD.logMessage('Bridge is not connected!', 'error');
    }
}

function updateSimRateKey(context, force) {
    const text = formatSimRate(latestTelemetry ? latestTelemetry.simRate : undefined);
    const signature = 'simrate|' + text;

    if (!force && lastSent.get(context) === signature) {
        return;
    }

    lastSent.set(context, signature);

    if (!force) {
        $UD.logMessage('KEY SIMRATE = ' + (text === undefined ? 'unknown' : text));
    }

    try {
        $UD.setBaseDataIcon(context, renderSimRateKey(text), '');
    } catch (error) {
        $UD.logMessage('Sim rate key update failed: ' + String(error), 'error');
    }
}

// ---------------------------------------------------------------------------
// Altimeter setting encoders: title, hPa, inHg (three displays, any encoder turns the setting)
// ---------------------------------------------------------------------------

const BARO_ENCODERS = { altsetting: true, altimeterhpa: true, altimeterinhg: true };
const HPA_PER_INHG = 33.8639;

// Pressing an altimeter encoder sets standard pressure (1013 hPa / 29.92 inHg).
function handleBaroDialDown(message) {
    const context = message.context || $UD.encodeContext(message);
    const type = actionContexts.get(context);

    if (!BARO_ENCODERS[type]) {
        return;
    }

    if (bridgeSocket && bridgeSocket.readyState === 1) {
        bridgeSocket.send(JSON.stringify({ type: 'setBaroStd' }));
        $UD.logMessage('ALTIMETER: standard pressure');
    } else {
        $UD.logMessage('Bridge is not connected!', 'error');
    }
}

function updateBaroEncoder(context, type, force) {
    const hpa = latestTelemetry ? latestTelemetry.baro : undefined;
    let mainText;
    let subText = '';

    if (type === 'altsetting') {
        mainText = 'ALT';
        subText = 'SETTINGS';
    } else if (typeof hpa !== 'number' || !isFinite(hpa)) {
        mainText = 'WAITING...';
    } else if (type === 'altimeterhpa') {
        mainText = String(Math.round(hpa));
        subText = 'hPa';
    } else {
        mainText = (hpa / HPA_PER_INHG).toFixed(2);
        subText = 'inHg';
    }

    const signature = type + '|' + mainText + '|' + subText;

    if (!force && lastSent.get(context) === signature) {
        return;
    }

    lastSent.set(context, signature);

    try {
        $UD.setBaseDataIcon(context, renderRadioSlot(mainText, subText), '');
    } catch (error) {
        $UD.logMessage('Altimeter display update failed: ' + String(error), 'error');
    }
}

// Turning any of the three encoders changes the setting: the inHg encoder in steps of
// 0.01 inHg, the others in steps of 1 hPa.
function handleBaroDial(message, type) {
    const event = String(
        message.rotateEvent ||
        (message.param && message.param.rotateEvent) ||
        ''
    ).toLowerCase();

    let direction = '';

    if (event.includes('right')) {
        direction = 'up';
    } else if (event.includes('left')) {
        direction = 'down';
    }

    if (!direction) {
        return;
    }

    if (bridgeSocket && bridgeSocket.readyState === 1) {
        bridgeSocket.send(JSON.stringify({
            type: 'adjustBaro',
            unit: type === 'altimeterinhg' ? 'inhg' : 'hpa',
            direction: direction,
            step: 1
        }));

        $UD.logMessage('ALTIMETER: ' + direction);
    } else {
        $UD.logMessage('Bridge is not connected!', 'error');
    }
}

// ---------------------------------------------------------------------------
// Radios (COM1, COM2, NAV1, NAV2): selection buttons + MHz / kHz / OBS encoders
// ---------------------------------------------------------------------------

// Selected radio (determines what the encoders tune).
let activeRadio = 'com1';

const RADIO_KEYS = {
    com1: { label: 'COM1', decimals: 3, lines: [{ text: 'COM', max: 60, y: 54 }, { text: '1', max: 85, y: 132 }] },
    com2: { label: 'COM2', decimals: 3, lines: [{ text: 'COM', max: 60, y: 54 }, { text: '2', max: 85, y: 132 }] },
    nav1: { label: 'NAV1', decimals: 2, lines: [{ text: 'NAV', max: 60, y: 54 }, { text: '1', max: 85, y: 132 }] },
    nav2: { label: 'NAV2', decimals: 2, lines: [{ text: 'NAV', max: 60, y: 54 }, { text: '2', max: 85, y: 132 }] }
};

const RADIO_ENCODERS = { radiomhz: true, radiokhz: true, radioobs: true };

function formatFreq(khz, decimals) {
    return (khz / 1000).toFixed(decimals);
}

function fitSlotFont(text, size, maxWidth) {
    while (size > 10) {
        ctx.font = 'bold ' + size + 'px Arial, sans-serif';

        if (ctx.measureText(text).width <= maxWidth) {
            break;
        }

        size -= 2;
    }
}

function renderRadioSlot(mainText, subText) {
    ctx.setTransform(CANVAS_SCALE, 0, 0, CANVAS_SCALE, 0, 0);
    ctx.clearRect(0, 0, SLOT_W, SLOT_H);

    ctx.fillStyle = BG_COLOR;
    ctx.fillRect(0, 0, SLOT_W, SLOT_H);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Top (main) value
    ctx.fillStyle = '#FFFFFF';
    fitSlotFont(mainText, 42, SLOT_W - 8);
    ctx.fillText(mainText, SLOT_W / 2, subText ? 40 : 70);

    // Divider line and bottom (smaller) value
    if (subText) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
        ctx.fillRect(14, 77, SLOT_W - 28, 2);

        ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
        fitSlotFont(subText, 30, SLOT_W - 14);
        ctx.fillText(subText, SLOT_W / 2, 106);
    }

    const dataUri = canvas.toDataURL('image/png');

    return ICON_WITH_PREFIX
        ? dataUri
        : dataUri.replace(/^data:image\/png;base64,/, '');
}

function radioKeyState(key) {
    if (!latestTelemetry) {
        return 'unknown';
    }

    return activeRadio === key ? 'on' : 'off';
}

function updateRadioKey(context, key, force) {
    const state = radioKeyState(key);
    const signature = key + '|' + state;

    if (!force && lastSent.get(context) === signature) {
        return;
    }

    lastSent.set(context, signature);

    try {
        $UD.setBaseDataIcon(context, renderPanelKey(RADIO_KEYS[key].lines, state), '');
    } catch (error) {
        $UD.logMessage('Radio key update failed: ' + String(error), 'error');
    }
}

function updateRadioEncoder(context, type, force) {
    let mainText;
    let subText = '';

    if (type === 'radioobs') {
        const obsKey = activeRadio === 'nav2' ? 'nav2' : 'nav1';
        const obs = latestTelemetry && latestTelemetry.obs;

        if (obs && obs[obsKey] !== undefined) {
            mainText = 'OBS';
            subText = String(Math.round(obs[obsKey]) % 360).padStart(3, '0') + '\u00B0';
        } else {
            mainText = 'WAITING...';
        }
    } else {
        const info = RADIO_KEYS[activeRadio];
        const radios = latestTelemetry && latestTelemetry.radios;
        const radio = radios && radios[activeRadio];

        if (radio) {
            // "122.800" -> left display "122." and middle display "800"
            const standby = formatFreq(radio.standby, info.decimals);
            const active = formatFreq(radio.active, info.decimals);
            const standbyDot = standby.indexOf('.') + 1;
            const activeDot = active.indexOf('.') + 1;

            if (type === 'radiomhz') {
                mainText = standby.slice(0, standbyDot);
                subText = active.slice(0, activeDot);
            } else {
                mainText = standby.slice(standbyDot);
                subText = active.slice(activeDot);
            }
        } else {
            mainText = 'WAITING...';
        }
    }

    const signature = type + '|' + mainText + '|' + subText;

    if (!force && lastSent.get(context) === signature) {
        return;
    }

    lastSent.set(context, signature);

    try {
        $UD.setBaseDataIcon(context, renderRadioSlot(mainText, subText), '');
    } catch (error) {
        $UD.logMessage('Radio display update failed: ' + String(error), 'error');
    }
}

function selectRadio(key) {
    activeRadio = key;
    $UD.logMessage('RADIO selected: ' + key);
    updateAllDisplays();
}

function sendRadioCommand(command) {
    if (bridgeSocket && bridgeSocket.readyState === 1) {
        bridgeSocket.send(JSON.stringify(command));
        $UD.logMessage('RADIO: ' + command.type + ' ' + (command.radio || ''));
    } else {
        $UD.logMessage('Bridge is not connected!', 'error');
    }
}

function handleRadioDial(message, type) {
    const event = String(
        message.rotateEvent ||
        (message.param && message.param.rotateEvent) ||
        ''
    ).toLowerCase();

    let direction = '';

    if (event.includes('right')) {
        direction = 'up';
    } else if (event.includes('left')) {
        direction = 'down';
    }

    if (!direction) {
        return;
    }

    if (type === 'radioobs') {
        sendRadioCommand({
            type: 'adjustObs',
            radio: activeRadio === 'nav2' ? 'nav2' : 'nav1',
            direction: direction,
            step: event.includes('hold') ? 30 : 1
        });
    } else {
        sendRadioCommand({
            type: 'tuneRadio',
            radio: activeRadio,
            part: type === 'radiomhz' ? 'mhz' : 'khz',
            direction: direction
        });
    }
}

function handleRadioDialDown(message) {
    const context = message.context || $UD.encodeContext(message);
    const type = actionContexts.get(context);

    if (type === 'radiomhz' || type === 'radiokhz') {
        sendRadioCommand({ type: 'swapRadio', radio: activeRadio });
    }
}

function updateDisplay(context, type, force = false) {
    if (RADIO_KEYS[type]) {
        updateRadioKey(context, type, force);
        return;
    }

    if (RADIO_ENCODERS[type]) {
        updateRadioEncoder(context, type, force);
        return;
    }

    if (BARO_ENCODERS[type]) {
        updateBaroEncoder(context, type, force);
        return;
    }

    if (type === 'simrate') {
        updateSimRateKey(context, force);
        return;
    }

    if (COLOR_BUTTONS[type]) {
        updateColorButton(context, type, force);
        return;
    }

    if (PANEL_BUTTONS[type]) {
        updatePanelButton(context, type, force);
        return;
    }

    if (type === 'apmaster') {
        updateApMaster(context, force);
        return;
    }
    const label = LABELS[type];
    const text = formatValue(type);
    const signature = label + '|' + text;

    if (!force && lastSent.get(context) === signature) {
        return;
    }

    lastSent.set(context, signature);

    $UD.logMessage(
        'DISPLAY[' + DISPLAY_MODE + '] ' + label + ' = ' + text +
        (force ? ' (force)' : '')
    );

    try {
        const image = renderSlot(label, text);

        if (DISPLAY_MODE === 'feedbackicon') {
            $UD.setFeedback(context, {
                icon: {
                    value: image
                }
            });
        } else {
            $UD.setBaseDataIcon(context, image, '');
        }
    } catch (error) {
        $UD.logMessage('Display update failed: ' + String(error), 'error');
    }
}

function updateAllDisplays(force = false) {
    for (const [context, type] of actionContexts) {
        updateDisplay(context, type, force);
    }
}

// ---------------------------------------------------------------------------
// Connection to the MSFS bridge
// ---------------------------------------------------------------------------

function scheduleReconnect() {
    if (reconnectTimer) {
        return;
    }

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectBridge();
    }, RECONNECT_MS);
}

function connectBridge() {
    // Do not create a second connection if one is running or being established.
    if (
        bridgeSocket &&
        (bridgeSocket.readyState === 0 || bridgeSocket.readyState === 1)
    ) {
        return;
    }

    $UD.logMessage('Connecting to MSFS Bridge...');

    bridgeSocket = new WebSocket('ws://127.0.0.1:8765');

    bridgeSocket.onopen = () => {
        $UD.logMessage('Connected to MSFS Bridge!');
    };

    bridgeSocket.onmessage = (event) => {
        try {
            const message = JSON.parse(event.data);

            if (message.type === 'telemetry') {
                latestTelemetry = message;
                updateAllDisplays();
            }
        } catch (error) {
            $UD.logMessage(
                'Invalid Bridge data: ' + String(error),
                'error'
            );
        }
    };

    bridgeSocket.onerror = () => {
        $UD.logMessage('MSFS Bridge WebSocket error', 'error');
    };

    bridgeSocket.onclose = () => {
        $UD.logMessage('MSFS Bridge connection closed', 'error');

        // Keep the display from showing stale values.
        latestTelemetry = null;
        updateAllDisplays();

        scheduleReconnect();
    };
}

// ---------------------------------------------------------------------------
// Events from Ulanzi Studio
// ---------------------------------------------------------------------------

$UD.onConnected(() => {
    $UD.logMessage('MSFS AUTOPILOT THREE AXIS + AP MASTER + PANEL + RADIO v1.7 (' + DISPLAY_MODE + ')');
    connectBridge();
});

$UD.onAdd((message) => {
    const context = message.context || $UD.encodeContext(message);

    const actionUuid = message.uuid || context.split('___')[0];

    let type = null;

    // Autopilot panel buttons: type = last part of the UUID (e.g. 'hdghold').
    const panelKey = actionUuid.split('.').pop();

    if (RADIO_KEYS[panelKey] || RADIO_ENCODERS[panelKey] || BARO_ENCODERS[panelKey]) {
        type = panelKey;
    }

    if (PANEL_BUTTONS[panelKey] || COLOR_BUTTONS[panelKey] || panelKey === 'simrate') {
        type = panelKey;
    }

    if (actionUuid.endsWith('.heading')) {
        type = 'heading';
    } else if (actionUuid.endsWith('.altitude')) {
        type = 'altitude';
    } else if (actionUuid.endsWith('.apmaster')) {
        type = 'apmaster';
    } else if (actionUuid.endsWith('.verticalspeed')) {
        type = 'verticalspeed';
    }

    if (!type) {
        $UD.logMessage('Unknown autopilot action: ' + actionUuid);
        return;
    }

    actionContexts.set(context, type);
    lastSent.delete(context);

    $UD.logMessage('Action added: ' + type + ' (' + context + ')');

    setTimeout(() => {
        updateDisplay(context, type, true);
    }, 500);
});

// Action became active (e.g. page/profile switch) -> redraw the display.
$UD.onSetActive((message) => {
    $UD.logMessage('SetActive: ' + String(message.active));

    if (message.active) {
        updateAllDisplays(true);
    }
});

// Action removed from a key/encoder -> forget its context.
$UD.onClear((message) => {
    if (message.param) {
        for (const item of message.param) {
            actionContexts.delete(item.context);
            lastSent.delete(item.context);
            $UD.logMessage('Action cleared: ' + item.context);
        }
    }
});

if (KEEPALIVE_MS > 0) {
    setInterval(() => {
        updateAllDisplays(true);
    }, KEEPALIVE_MS);
}

$UD.onDialRotate((message) => {
    const context = message.context || $UD.encodeContext(message);
    const type = actionContexts.get(context);

    if (BARO_ENCODERS[type]) {
        handleBaroDial(message, type);
        return;
    }

    if (RADIO_ENCODERS[type]) {
        handleRadioDial(message, type);
        return;
    }

    if (!type) {
        return;
    }

    const event = String(
        message.rotateEvent ||
        (message.param && message.param.rotateEvent) ||
        ''
    ).toLowerCase();

    let direction = '';

    if (event.includes('right')) {
        direction = 'up';
    } else if (event.includes('left')) {
        direction = 'down';
    }

    if (!direction) {
        return;
    }

    const steps = {
        heading: event.includes('hold') ? 30 : 1,
        altitude: event.includes('hold') ? 100 : 1000,
        verticalspeed: event.includes('hold') ? 500 : 100
    };

    const commandTypes = {
        heading: 'adjustHeading',
        altitude: 'adjustAltitude',
        verticalspeed: 'adjustVS'
    };

    if (bridgeSocket && bridgeSocket.readyState === 1) {
        bridgeSocket.send(JSON.stringify({
            type: commandTypes[type],
            direction: direction,
            step: steps[type]
        }));

        $UD.logMessage(
            type.toUpperCase() + ': ' +
            direction + ' ' + steps[type]
        );
    } else {
        $UD.logMessage('Bridge is not connected!', 'error');
    }
});

$UD.onRun((message) => {
    const context = message.context || $UD.encodeContext(message);

    const pressedType = actionContexts.get(context);

    if (RADIO_KEYS[pressedType]) {
        selectRadio(pressedType);
        return;
    }

    if (pressedType === 'simrate') {
        pressSimRate();
        return;
    }

    if (PANEL_BUTTONS[pressedType] || COLOR_BUTTONS[pressedType]) {
        pressPanelButton(pressedType);
        return;
    }

    if (actionContexts.get(context) !== 'apmaster') {
        return;
    }

    if (bridgeSocket && bridgeSocket.readyState === 1) {
        bridgeSocket.send(JSON.stringify({ type: 'toggleAP' }));
        $UD.logMessage('AP MASTER: toggle sent');
    } else {
        $UD.logMessage('Bridge is not connected!', 'error');
    }
});

$UD.onDialDown((message) => {
    handleRadioDialDown(message);
    handleBaroDialDown(message);
    $UD.logMessage('Dial pressed');
});

$UD.onDialUp(() => {
    $UD.logMessage('Dial released');
});

$UD.onError((error) => {
    $UD.logMessage('ERROR: ' + String(error), 'error');
});
