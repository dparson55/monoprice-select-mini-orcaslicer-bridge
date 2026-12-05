const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { styleText } = require('node:util');

/**
 * ============================================================================
 * Mock MP Select Mini Printer Server
 * ============================================================================
 *
 * Simulates the Monoprice Select Mini's HTTP and WebSocket APIs for local UI
 * and bridge testing:
 *   1 CLI Argument Parsing      - Parses --port, --html, and --slow flags.
 *   2 Constants & Printer State - Simulation tuning constants, mutable state,
 *                                 and logging/formatting helpers.
 *   3 Fault & Print Simulation  - Interactive fault triggers (DROP, CONN, etc.),
 *                                 terminal CLI commands, and 1s thermal/progress loop.
 *   4 WebSocket Serial Stream   - Broadcasts simulated Marlin serial output
 *                                 (M20, M105, M115, M503) over WebSocket :81 / HTTP port.
 *   5 HTTP Endpoints & Startup  - Serves /, /inquiry, /set, and /upload, then
 *                                 binds HTTP + WebSocket listeners and terminal input.
 */

// ============================================================================
// 1 CLI Argument Parsing
// ============================================================================

function printUsage(code = 1) {
    console.error('Usage: node mock.js [--port <num>] [--html <path>] [--slow]');
    console.error('');
    console.error('Options:');
    console.error('  --port <num>    Port to listen on (default: 8089)');
    console.error('  --html <path>   Serve an HTML file on GET / (default: webui.src.html)');
    console.error('  --slow          Simulate slow ESP8266 Wi-Fi HTML streaming');
    console.error('  --help, -h      Show this help message');
    process.exit(code);
}

function parseArgs(argv) {
    let port = 8089;
    let htmlFile = 'webui.src.html';
    let slow = false;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            printUsage(0);
        } else if (arg === '--port' || arg.startsWith('--port=')) {
            const val = arg.includes('=') ? arg.split('=')[1] : argv[++i];
            port = parseInt(val, 10) || 8089;
        } else if (arg === '--html' || arg.startsWith('--html=')) {
            htmlFile = arg.includes('=') ? arg.split('=').slice(1).join('=') : argv[++i] || htmlFile;
        } else if (arg === '--slow') {
            slow = true;
        } else {
            console.error(`Unknown argument: ${arg}`);
            printUsage(1);
        }
    }

    return { port, htmlFile, slow };
}

const { port: PORT, htmlFile: HTML_FILE, slow: SLOW_MODE } = parseArgs(process.argv.slice(2));
const HTML_PATH = path.resolve(process.cwd(), HTML_FILE);

// ============================================================================
// 2 Constants, Printer State & Logging Helpers
// ============================================================================

const WS_PORT = 81;
const CONN_DROP_SECONDS = 5; // Duration of simulated Wi-Fi dropouts (CONN)
const FAULT_TRIGGER_PROGRESS = 14; // >= 7s at target temp so 5s /inquiry polls always catch target reached
const LAYER_DROP_PROGRESS = 50; // Progress % for the second CHANGE phase (target drop)
const PRINTER_TRANSFER_BYTES_PER_SEC = 2350; // Measured MPSM ESP8266 serial HTTP throughput
const MINIFY_SIZE_REDUCTION = 0.65; // Simulated minification savings (65% smaller -> 35% of source size)
const MINIFY_REDUCTION_PCT = Math.round(MINIFY_SIZE_REDUCTION * 100);

const wsClients = new Set();
let connDropTimer = null;

let state = {
    hotendTemp: 25,
    hotendTarget: 0,
    bedTemp: 24,
    bedTarget: 0,
    progress: 0,
    status: 'I', // 'I' = Idle, 'P' = Printing
    sdMounted: false, // Set by M21
    hotendAutoHeated: false, // Tracks sequential bed -> hotend warmup during M565 prints
    warmupLogged: false, // Ensures warmup completion logs once per print
    simulateHotendDrop: false,
    hotendDropTriggered: false,
    simulateBedDrop: false,
    bedDropTriggered: false,
    simulateNoTargets: false,
    simulateLayerChange: false,
    layerChangePhase: 0, // 0 = pending, 1 = raised to 250C/60C, 2 = dropped to 205C/45C
    layerDropProgress: LAYER_DROP_PROGRESS,
    failUpload: false,
    simulateConnDrop: false,
    connDropped: false,
    connDropTriggered: false,
};

function ts() {
    return new Date().toTimeString().slice(0, 8);
}

function log(...args) {
    console.log(styleText('dim', `[${ts()}]`), ...args);
}

function formatKb(bytes) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

// ============================================================================
// 3 Fault Triggers, Interactive Test Commands & Thermal/Print Simulation
// ============================================================================

function clearConnDrop() {
    if (connDropTimer) {
        clearTimeout(connDropTimer);
        connDropTimer = null;
    }
    state.connDropped = false;
}

function resetSimFlags() {
    state.simulateHotendDrop = false;
    state.hotendDropTriggered = false;
    state.simulateBedDrop = false;
    state.bedDropTriggered = false;
    state.simulateNoTargets = false;
    state.simulateLayerChange = false;
    state.layerChangePhase = 0;
    state.layerDropProgress = LAYER_DROP_PROGRESS;
    state.failUpload = false;
    state.simulateConnDrop = false;
    state.connDropTriggered = false;
    clearConnDrop();
}

function triggerConnDrop(reason = '') {
    clearConnDrop();
    state.connDropped = true;
    const suffix = reason ? ` (${reason})` : '';
    log(styleText('yellow', `Simulating connection drop for ${CONN_DROP_SECONDS}s${suffix}...`));
    connDropTimer = setTimeout(() => {
        connDropTimer = null;
        state.connDropped = false;
        log(styleText('green', 'Connection restored'));
    }, CONN_DROP_SECONDS * 1000);
}

function triggerHotendDrop(reason = '') {
    if (state.hotendDropTriggered) return;
    state.simulateHotendDrop = true;
    state.hotendDropTriggered = true;
    const suffix = reason ? ` (${reason})` : '';
    log(styleText('red', `Simulating hotend temperature drop -10C/s${suffix}...`));
}

function triggerBedDrop(reason = '') {
    if (state.bedDropTriggered) return;
    state.simulateBedDrop = true;
    state.bedDropTriggered = true;
    const suffix = reason ? ` (${reason})` : '';
    log(styleText('red', `Simulating bed temperature drop -4C/s${suffix}...`));
}

function triggerLayerRise(reason = '') {
    state.hotendTarget = 250;
    state.bedTarget = 60;
    state.hotendAutoHeated = true;
    state.simulateLayerChange = true;
    state.layerChangePhase = 1;
    state.layerDropProgress = Math.min(85, Math.max(LAYER_DROP_PROGRESS, state.progress + 20));
    const suffix = reason ? ` (${reason})` : '';
    log(styleText('cyan', `Simulating mid-print temperature target rise -> 250C / 60C${suffix}`));
}

function triggerLayerDrop(reason = '') {
    state.hotendTarget = 205;
    state.bedTarget = 45;
    state.hotendAutoHeated = true;
    state.layerChangePhase = 2;
    const suffix = reason ? ` (${reason})` : '';
    log(styleText('cyan', `Simulating mid-print temperature target drop -> 205C / 45C${suffix}`));
}

function printHelp() {
    console.log('\nAllows testing of normal prints along with different error conditions.');
    console.log('Enter a command into the Web UI console or this terminal before or during a print (case-insensitive):');
    console.log('  HELP    - Show this list of commands (terminal only)');
    console.log('  HEAT    - Immediately set temps and targets to 225C / 50C (also clears enabled faults)');
    console.log(`  CHANGE  - Rise targets -> 250C / 60C at ${FAULT_TRIGGER_PROGRESS}%, then drop -> 205C / 45C at ${LAYER_DROP_PROGRESS}% (~100s print)`);

    console.log('\nFault Simulations (enable one before a print, or enter during an active print):');
    console.log(`  CONN    - Connection drop for ${CONN_DROP_SECONDS}s (immediately if printing, or at 20% progress)`);
    console.log(`  DROP    - Drop hotend temp (immediately if >= ${FAULT_TRIGGER_PROGRESS}% progress, or at ${FAULT_TRIGGER_PROGRESS}% progress)`);
    console.log(`  DROPBED - Drop bed temp (immediately if >= ${FAULT_TRIGGER_PROGRESS}% progress, or at ${FAULT_TRIGGER_PROGRESS}% progress)`);
    console.log('  FAILUP  - Fail the next G-code file upload (simulate SD card write failure)');
    console.log('  NOTARG  - Start next print with 0C hotend and bed temp targets (simulate invalid G-code)\n');
}

// Interactive commands (can be typed into the mock terminal or sent from the Web UI console)
const TEST_COMMANDS = {
    HELP: printHelp,

    DROP: () => {
        if (!state.simulateHotendDrop) {
            if (state.status === 'P' && state.progress >= FAULT_TRIGGER_PROGRESS) {
                triggerHotendDrop('toggled during print');
            } else {
                state.simulateHotendDrop = true;
                state.hotendDropTriggered = false;
                log(styleText('yellow', `Armed hotend temp drop (triggers at ${FAULT_TRIGGER_PROGRESS}% progress)`));
            }
        } else {
            state.simulateHotendDrop = false;
            state.hotendDropTriggered = false;
            log('Disarmed hotend temp drop');
        }
    },

    DROPBED: () => {
        if (!state.simulateBedDrop) {
            if (state.status === 'P' && state.progress >= FAULT_TRIGGER_PROGRESS) {
                triggerBedDrop('toggled during print');
            } else {
                state.simulateBedDrop = true;
                state.bedDropTriggered = false;
                log(styleText('yellow', `Armed bed temp drop (triggers at ${FAULT_TRIGGER_PROGRESS}% progress)`));
            }
        } else {
            state.simulateBedDrop = false;
            state.bedDropTriggered = false;
            log('Disarmed bed temp drop');
        }
    },

    NOTARG: () => {
        state.simulateNoTargets = !state.simulateNoTargets;
        log(state.simulateNoTargets ? styleText('yellow', 'Armed 0C targets on next print (NOTARG)') : 'Disarmed 0C targets on next print');
    },

    CHANGE: () => {
        if (state.status === 'P') {
            if (state.layerChangePhase === 0) {
                triggerLayerRise('toggled during print');
            } else if (state.layerChangePhase === 1) {
                triggerLayerDrop('toggled during print');
            } else {
                log('Mid-print temperature target changes already completed for this print');
            }
        } else if (!state.simulateLayerChange) {
            state.simulateLayerChange = true;
            state.layerChangePhase = 0;
            state.layerDropProgress = LAYER_DROP_PROGRESS;
            log(
                styleText(
                    'yellow',
                    `Armed mid-print temperature target changes (rises at ${FAULT_TRIGGER_PROGRESS}%, drops at ${LAYER_DROP_PROGRESS}%; ~100s print)`,
                ),
            );
        } else {
            state.simulateLayerChange = false;
            state.layerChangePhase = 0;
            log('Disarmed mid-print temperature target changes');
        }
    },

    FAILUP: () => {
        state.failUpload = !state.failUpload;
        log(state.failUpload ? styleText('yellow', 'Armed upload failure on next G-code upload') : 'Disarmed upload failure');
    },

    CONN: () => {
        if (state.status === 'P') {
            state.connDropTriggered = true;
            triggerConnDrop('toggled during print');
        } else {
            state.simulateConnDrop = !state.simulateConnDrop;
            state.connDropTriggered = false;
            log(state.simulateConnDrop ? styleText('yellow', 'Armed connection drop (triggers at 20% progress)') : 'Disarmed connection drop');
        }
    },

    HEAT: () => {
        state.hotendTemp = 225;
        state.hotendTarget = 225;
        state.bedTemp = 50;
        state.bedTarget = 50;
        state.hotendAutoHeated = true;
        resetSimFlags();
        log(styleText('green', 'Preheated -> 225C / 50C'));
    },
};

function handleCommand(rawCmd) {
    const cmd = rawCmd.trim().toUpperCase();
    if (!cmd) return false;
    const handler = TEST_COMMANDS[cmd];
    if (handler) {
        handler();
        return true;
    }
    return false;
}

function advancePrintProgress() {
    // Wait for bed to reach target before heating hotend (matches typical slicer start G-code)
    if (!state.simulateNoTargets && !state.hotendAutoHeated) {
        if (state.bedTemp < state.bedTarget) return;
        state.hotendAutoHeated = true;
        if (state.hotendTarget === 0) state.hotendTarget = 225;
        log(styleText('green', `Bed reached target ${state.bedTemp}C, heating hotend to ${state.hotendTarget}C...`));
        return;
    }

    // Wait for both heaters to reach initial target temperatures before starting print
    if (!state.simulateNoTargets && !state.warmupLogged && (state.hotendTemp < state.hotendTarget || state.bedTemp < state.bedTarget)) {
        return;
    }

    if (!state.warmupLogged) {
        state.warmupLogged = true;
        if (state.simulateNoTargets) {
            log(styleText('yellow', 'Starting print with 0C targets (NOTARG)...'));
        } else {
            log(styleText('green', `Hotend reached target ${state.hotendTemp}C, starting print...`));
        }
    }

    // Extend print duration (~100s instead of ~50s) when CHANGE is active so both shifts and 30s fault checks fit
    const progressStep = state.simulateLayerChange ? 1 : 2;
    state.progress = Math.min(100, state.progress + progressStep);

    // Temp target changes
    if (state.simulateLayerChange) {
        if (state.layerChangePhase === 0 && state.progress >= FAULT_TRIGGER_PROGRESS) {
            triggerLayerRise(`at ${state.progress}% progress`);
        } else if (state.layerChangePhase === 1 && state.progress >= state.layerDropProgress) {
            triggerLayerDrop(`at ${state.progress}% progress`);
        }
    }

    // Connection drop
    if (state.simulateConnDrop && !state.connDropTriggered && state.progress >= 20) {
        state.connDropTriggered = true;
        triggerConnDrop(`at ${state.progress}% progress`);
    }

    // Complete print
    if (state.progress >= 100) {
        state.status = 'I';
        state.hotendTarget = 0;
        state.bedTarget = 0;
        resetSimFlags();
        log(styleText('green', 'Print complete'));
    }
}

// Simulate heating, cooling, and print progress once per second
setInterval(() => {
    const faultActive = state.status === 'P' && state.progress >= FAULT_TRIGGER_PROGRESS;

    if (faultActive && state.simulateHotendDrop && state.hotendTemp === state.hotendTarget) {
        triggerHotendDrop(`at ${state.progress}% progress`);
    }
    if (faultActive && state.simulateBedDrop && state.bedTemp === state.bedTarget) {
        triggerBedDrop(`at ${state.progress}% progress`);
    }

    // Hotend simulation
    if (faultActive && state.simulateHotendDrop) {
        state.hotendTemp = Math.max(25, state.hotendTemp - 10);
    } else if (state.hotendTemp < state.hotendTarget) {
        state.hotendTemp = Math.min(state.hotendTarget, state.hotendTemp + 25);
    } else if (state.hotendTemp > state.hotendTarget) {
        state.hotendTemp = Math.max(25, Math.max(state.hotendTarget, state.hotendTemp - 10));
    }

    // Bed simulation
    if (faultActive && state.simulateBedDrop) {
        state.bedTemp = Math.max(24, state.bedTemp - 4);
    } else if (state.bedTemp < state.bedTarget) {
        state.bedTemp = Math.min(state.bedTarget, state.bedTemp + 15);
    } else if (state.bedTemp > state.bedTarget) {
        state.bedTemp = Math.max(24, Math.max(state.bedTarget, state.bedTemp - 4));
    }

    if (state.status === 'P') {
        advancePrintProgress();
    }
}, 1000);

// ============================================================================
// 4 WebSocket Serial Output Stream
// ============================================================================

function wsSendText(socket, text) {
    if (socket.destroyed) return;
    const payload = Buffer.from(text, 'utf8');
    const len = payload.length;
    const header = len < 126 ? Buffer.from([0x81, len]) : Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff]);
    socket.write(Buffer.concat([header, payload]));
}

function broadcastWs(lines) {
    if (!wsClients.size) return;
    const msg = `${lines.join('\r\n')}\r\n`;
    wsClients.forEach((sock) => wsSendText(sock, msg));
}

function attachWsUpgrade(httpSrv) {
    httpSrv.on('upgrade', (req, socket) => {
        const key = req.headers['sec-websocket-key'];
        if (!key) return socket.destroy();

        const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');

        socket.write('HTTP/1.1 101 Switching Protocols\r\n' + 'Upgrade: websocket\r\n' + 'Connection: Upgrade\r\n' + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);

        wsClients.add(socket);
        socket.on('close', () => wsClients.delete(socket));
        socket.on('error', () => wsClients.delete(socket));
    });
}

// ============================================================================
// 5 HTTP Endpoints & Server Start
// ============================================================================

function serveHtml(res) {
    if (!fs.existsSync(HTML_PATH)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end(`HTML file not found: ${HTML_PATH}`);
        return;
    }

    const htmlBuf = fs.readFileSync(HTML_PATH);
    res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
    });

    if (!SLOW_MODE) {
        res.end(htmlBuf);
        return;
    }

    // Reduce source byte size by MINIFY_SIZE_REDUCTION to estimate minified transfer time at ~2 KB/s
    const simulatedMinifiedBytes = htmlBuf.length * (1 - MINIFY_SIZE_REDUCTION);
    const targetDurationMs = Math.max(250, Math.round((simulatedMinifiedBytes / PRINTER_TRANSFER_BYTES_PER_SEC) * 1000));
    const CHUNK_INTERVAL_MS = 200;
    const totalChunks = Math.max(1, Math.round(targetDurationMs / CHUNK_INTERVAL_MS));
    const chunkSize = Math.max(1, Math.ceil(htmlBuf.length / totalChunks));

    log(
        `Streaming ${path.basename(HTML_PATH)} (${formatKb(htmlBuf.length)}; simulating -${MINIFY_REDUCTION_PCT}% minified at ${formatKb(simulatedMinifiedBytes)} over ~${(targetDurationMs / 1000).toFixed(1)}s)...`,
    );

    let offset = 0;
    const sendNextChunk = () => {
        if (res.writableEnded || res.destroyed) return;
        const end = Math.min(offset + chunkSize, htmlBuf.length);
        res.write(htmlBuf.subarray(offset, end));
        offset = end;

        if (offset < htmlBuf.length) {
            setTimeout(sendNextChunk, CHUNK_INTERVAL_MS);
        } else {
            res.end();
        }
    };

    sendNextChunk();
}

function handleSetCommand(parsedUrl) {
    const cmd = parsedUrl.searchParams.get('cmd');
    const code = parsedUrl.searchParams.get('code');
    const entries = Object.entries({ cmd, code })
        .filter(([, v]) => v !== null)
        .map(([k, v]) => `${styleText('gray', `${k}:`)} ${styleText('cyan', `'${v.replace(/\r?\n/g, '\\n')}'`)}`);
    const body = entries.length ? ` ${entries.join(styleText('gray', ', '))} ` : '';
    log(`Received: ${styleText('gray', '{')}${body}${styleText('gray', '}')}`);

    if (cmd) {
        if (cmd.startsWith('{C:T0')) {
            state.hotendTarget = parseInt(cmd.slice(5, 8), 10) || 0;
        } else if (cmd.startsWith('{C:P')) {
            state.bedTarget = parseInt(cmd.slice(4, 7), 10) || 0;
        } else if (cmd === '{P:X}') {
            state.status = 'I';
            state.progress = 0;
            resetSimFlags();
            log(styleText('yellow', 'Print canceled'));
        }
    }

    if (code) {
        const trimmed = code.trim();
        if (handleCommand(trimmed)) return;

        const gcodeWord = trimmed.toUpperCase().split(/\s+/)[0];
        if (gcodeWord === 'M21') state.sdMounted = true;

        // A few M commands for WebSocket tests
        const MOCK_OUTPUTS = {
            M20: state.sdMounted ? ['Begin file list', 'CACHE.GC', 'End file list', 'ok'] : ['Begin file list', 'End file list', 'ok'],
            M105: [`ok T:${state.hotendTemp}.0 /${state.hotendTarget}.0 B:${state.bedTemp}.0 /${state.bedTarget}.0 @:0 B@:0`],
            M115: ['FIRMWARE_NAME:Marlin V1; Sprinter/grbl mashup for gen6 PROTOCOL_VERSION:1.0 MACHINE_TYPE:MP Select Mini EXTRUDER_COUNT:1', 'ok'],
            M503: [
                'echo:Steps per unit:',
                'echo:  M92 X93.00 Y93.00 Z1097.50 E103.00',
                'echo:Maximum feedrates (mm/s):',
                'echo:  M203 X150.00 Y150.00 Z1.50 E50.00',
                'echo:Accelerations: P=printing, R=retract and T=travel',
                'echo:  M204 P1500.00 R3000.00 T1500.00',
                'echo:PID settings:',
                'echo:  M301 P36.00 I0.01 D72.00',
                'echo:  M304 P106.56 I0.02 D96.81',
                'ok',
            ],
        };

        if (MOCK_OUTPUTS[gcodeWord]) {
            setTimeout(() => broadcastWs(MOCK_OUTPUTS[gcodeWord]), 50);
        }

        if (trimmed.includes('M565')) {
            // M565 starts printing cache.gc; default bed to 50C unless testing NOTARG
            const alreadyPreheated = state.hotendTemp >= 200 && state.bedTemp >= 45;
            state.status = 'P';
            state.progress = 0;
            state.hotendAutoHeated = alreadyPreheated;
            state.warmupLogged = false;
            if (state.simulateNoTargets) {
                state.hotendTarget = 0;
                state.bedTarget = 0;
            } else {
                if (!alreadyPreheated) state.hotendTarget = 0;
                if (state.bedTarget === 0) state.bedTarget = 50;
            }
            clearConnDrop();
        } else if (trimmed.includes('M104')) {
            const match = trimmed.match(/S(\d+)/);
            if (match) state.hotendTarget = parseInt(match[1], 10);
        } else if (trimmed.includes('M140')) {
            const match = trimmed.match(/S(\d+)/);
            if (match) state.bedTarget = parseInt(match[1], 10);
        }
    }
}

const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
    const pathname = parsedUrl.pathname;

    // Simulate Wi-Fi dropout by destroying the socket without a response
    if (state.connDropped) {
        req.socket.destroy();
        return;
    }

    if (pathname === '/' && req.method === 'GET') {
        serveHtml(res);
    } else if (pathname === '/inquiry') {
        const statusStr = `T${state.hotendTemp}/${state.hotendTarget}P${state.bedTemp}/${state.bedTarget}/${state.progress}${state.status}`;
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end(statusStr);
    } else if (pathname === '/set') {
        handleSetCommand(parsedUrl);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
    } else if (pathname === '/upload' && req.method === 'POST') {
        let bytes = 0;
        req.on('error', () => {});
        req.on('data', (chunk) => {
            bytes += chunk.length;
        });
        req.on('end', () => {
            if (state.failUpload) {
                state.failUpload = false;
                log(styleText('red', `Simulated upload failure (${formatKb(bytes)} rejected)`));
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('SD write error');
                return;
            }
            log(styleText('green', `Received upload (${formatKb(bytes)})`));
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok');
        });
    } else {
        res.writeHead(404);
        res.end();
    }
});

// Accept WebSockets on the main HTTP port AND on :81 if available
attachWsUpgrade(server);
const wsServer = http.createServer();
attachWsUpgrade(wsServer);

server.listen(PORT, () => {
    const startCli = (wsNote) => {
        console.log(`${styleText('green', `Mock MP Select Mini http://localhost:${PORT}`)} ${wsNote}`);
        console.log(
            `Web UI Source: ${styleText('cyan', path.basename(HTML_PATH))}${SLOW_MODE ? ` (slow simulation: -${MINIFY_REDUCTION_PCT}% minified size @ ${(PRINTER_TRANSFER_BYTES_PER_SEC / 1024).toFixed(1)} KB/s)` : ''}`,
        );
        printHelp();

        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.on('SIGINT', () => process.exit(0));
        rl.on('line', (line) => {
            const trimmed = line.trim();
            if (trimmed && !handleCommand(trimmed)) {
                log(styleText('yellow', `Unknown command "${trimmed}". Type HELP for available commands.`));
            }
        });
    };

    wsServer.once('error', (err) => {
        const note =
            err.code === 'EADDRINUSE'
                ? styleText('cyan', `(WebSocket ${PORT}; :${WS_PORT} in use)`)
                : styleText('yellow', `(WebSocket ${PORT}; :${WS_PORT} skipped: ${err.message})`);
        startCli(note);
    });

    wsServer.listen(WS_PORT, () => {
        wsServer.on('error', (err) => log(styleText('yellow', `Mock WebSocket error: ${err.message}`)));
        startCli(`(WebSocket :${WS_PORT})`);
    });
});

