const http = require('http');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { styleText } = require('node:util');

/**
 * ============================================================================
 * OrcaSlicer <-> MP Select Mini Bridge
 * ============================================================================
 *
 * Bridges OrcaSlicer and the Monoprice Select Mini's ESP8266 Wi-Fi module by:
 *   - Translating OctoPrint REST API calls into the MPSM's proprietary HTTP API.
 *   - Proxying the Web UI while enriching /inquiry with live upload progress
 *     and the active G-code filename (which the stock firmware does not track).
 *
 * File Layout:
 *   1 CLI Parsing
 *   2 Shared State & Logging
 *   3 Layer 1 (Hardware Proxy) - Chunked uploads, HTML streaming, and socket requests
 *   4 File Upload Helpers
 *   5 HTTP Server & Layer 2 - Routes /api/* requests through the OctoPrint adapter and passes Web UI traffic to Layer 1
 *
 * Request Flow:
 *                 OrcaSlicer (/api/*) ──> Layer 2 (OctoPrint API Translator) ──┐
 *                                                                              ├──> L1 (MPSM Hardware Proxy) ──> Printer
 *   Web UI (Browser / OrcaSlicer Device Tab) ── (native HTTP, bypasses L2) ────┘
 */

// ============================================================================
// 1 CLI Parsing
// ============================================================================

function printUsageAndExit(code = 1) {
    console.error('Usage: node bridge.js --printer <host[:port]> [--port <bridge-port>] [--html <path>]');
    console.error('');
    console.error('Options:');
    console.error('  --printer <host[:port]>  Printer hostname or IP (required)');
    console.error('  --port <number>          Local port for bridge to listen on (default: 8088)');
    console.error('  --html <path>            Serve a local HTML file on GET / instead of proxying');
    console.error('  --help, -h               Show this help message');
    process.exit(code);
}

function parseCliArgs(argv) {
    let targetArg = '';
    let bridgePortArg = '';
    let htmlFileArg = '';

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            printUsageAndExit(0);
        } else if (arg === '--printer' || arg.startsWith('--printer=')) {
            targetArg = arg.includes('=') ? arg.split('=').slice(1).join('=') : argv[++i] || '';
        } else if (arg === '--port' || arg.startsWith('--port=')) {
            bridgePortArg = arg.includes('=') ? arg.split('=').slice(1).join('=') : argv[++i] || '';
        } else if (arg === '--html' || arg.startsWith('--html=')) {
            htmlFileArg = arg.includes('=') ? arg.split('=').slice(1).join('=') : argv[++i] || '';
        } else {
            console.error(`Unknown or positional argument: ${arg}`);
            printUsageAndExit(1);
        }
    }

    if (!targetArg) {
        console.error('Error: --printer is required.');
        printUsageAndExit(1);
    }

    const [printerHost, portStr] = targetArg.split(':');
    const printerPort = parseInt(portStr, 10) || 80;
    const bridgePort = parseInt(bridgePortArg, 10) || 8088;
    const localHtmlPath = htmlFileArg ? path.resolve(process.cwd(), htmlFileArg) : null;

    if (localHtmlPath && !fs.existsSync(localHtmlPath)) {
        console.error(`Error: Local HTML file not found: ${localHtmlPath}`);
        process.exit(1);
    }

    return { printerHost, printerPort, bridgePort, localHtmlPath };
}

const { printerHost: PRINTER_HOST, printerPort: PRINTER_PORT, bridgePort: BRIDGE_PORT, localHtmlPath: LOCAL_HTML_PATH } = parseCliArgs(process.argv.slice(2));

// ============================================================================
// 2 Shared State & Logging
// ============================================================================

const BRIDGE_LABEL = `Bridge :${BRIDGE_PORT}`;
const PRINTER_LABEL = `Printer :${PRINTER_PORT}`;
const LOCAL_UPLOAD_SECONDS = 7; // Target duration for localhost mock uploads so 5s /inquiry polls catch progress
const INQUIRY_CACHE_TTL_MS = 1000; // Coalesces overlapping /inquiry calls from OrcaSlicer & Web UI

let reqSeq = 0;
let wasPrinting = false;
let uploadProgress = -1; // 0-99 while streaming to printer, -1 when idle
let uploadingFile = '';
let currentFile = '';
let lastInquiry = 'T25/0P24/0/0I'; // Cached telemetry while ESP8266 is busy writing to SD
let lastInquiryFetchedAt = 0;
let lastInquiryId = 0;
let inflightInquiryPromise = null;
let inflightInquiryId = 0;
let pendingAutoStartCancel = false;
let isSdMounted = false;

function ts() {
    return new Date().toTimeString().slice(0, 8);
}

function formatKb(bytes) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function getClientLabel(req, pathname) {
    const port = req.socket?.remotePort || '?';
    const name = pathname.startsWith('/api/') ? 'OrcaSlicer' : 'WebUI';
    return `${name} :${port}`;
}

function styleRoute(from, to) {
    const padded = `${from} -> ${to}`.padEnd(35);
    if (from.startsWith('Printer :') || to.startsWith('Printer :')) return styleText('cyan', padded);
    if (from.startsWith('OrcaSlicer') || to.startsWith('OrcaSlicer')) return styleText('yellow', padded);
    if (from.startsWith('WebUI') || to.startsWith('WebUI')) return styleText('blue', padded);
    return styleText('dim', padded);
}

function styleDetail(detail) {
    if (detail.startsWith('ERROR') || detail.startsWith('STREAM ERROR') || detail.startsWith('CLIENT ERROR')) {
        return styleText('red', detail);
    }
    const statusMatch = detail.match(/^(\d{3})\b/);
    if (statusMatch) {
        const code = Number(statusMatch[1]);
        if (code >= 500) return styleText('red', detail);
        if (code >= 400) return styleText('yellow', detail);
        if (code >= 200) return styleText('green', detail);
    }
    if (detail.startsWith('Reused cached') || detail.startsWith('Coalesced')) {
        return styleText('dim', detail);
    }
    return detail;
}

function logTraffic(id, from, to, detail) {
    const prefix = styleText('dim', `[${ts()}] #${String(id).padStart(4, '0')}`);
    console.log(`${prefix} ${styleRoute(from, to)} ${styleDetail(detail)}`);
}

function previewBody(buf, maxLen = 140) {
    if (!buf || buf.length === 0) return '';
    const str = buf
        .toString('utf8')
        .replace(/[\r\n]+/g, ' ')
        .trim();
    const printable = str.replace(/[^\x20-\x7E]/g, '.');
    return printable.length > maxLen ? `${printable.slice(0, maxLen)}...` : printable;
}

function sendText(id, res, clientLabel, statusCode, contentType, text) {
    const buf = Buffer.from(text, 'utf8');
    logTraffic(id, BRIDGE_LABEL, clientLabel, `${statusCode} ${contentType} ${text}`);
    res.writeHead(statusCode, {
        'Content-Type': contentType,
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
    });
    res.end(buf);
}

function sendJson(id, res, clientLabel, statusCode, obj) {
    const body = JSON.stringify(obj);
    logTraffic(id, BRIDGE_LABEL, clientLabel, `${statusCode} application/json ${body}`);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

function invalidateInquiryCache() {
    lastInquiryFetchedAt = 0;
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

// ============================================================================
// 3 LAYER 1 - HTTP Proxy & Hardware Primitives
// ============================================================================

// Low-level request forwarder to the MP Select Mini's ESP8266.
// Uses `agent: false` and `Connection: close` so the single-threaded ESP8266
// never hangs waiting on keep-alive sockets.
function requestPrinter(id, options, bodyBuffer = null) {
    return new Promise((resolve, reject) => {
        const method = options.method || 'GET';
        const headers = {
            Host: `${PRINTER_HOST}:${PRINTER_PORT}`,
            Connection: 'close',
            ...(options.headers || {}),
        };
        if (bodyBuffer) {
            headers['Content-Length'] = bodyBuffer.length;
        }

        const bodyNote = bodyBuffer ? ` (${formatKb(bodyBuffer.length)})` : '';
        logTraffic(id, BRIDGE_LABEL, PRINTER_LABEL, `${method} http://${PRINTER_HOST}:${PRINTER_PORT}${options.path}${bodyNote}`);

        const pReq = http.request(
            {
                hostname: PRINTER_HOST,
                port: PRINTER_PORT,
                path: options.path,
                method,
                headers,
                agent: false,
                timeout: options.timeout || 15000,
            },
            (pRes) => {
                const chunks = [];
                pRes.on('data', (chunk) => chunks.push(chunk));
                pRes.on('end', () => {
                    const raw = Buffer.concat(chunks);
                    const statusCode = pRes.statusCode || 200;
                    const ctype = (pRes.headers['content-type'] || '').split(';')[0];
                    const detail = ctype.includes('html')
                        ? `${statusCode} ${ctype} (${formatKb(raw.length)} HTML)`
                        : `${statusCode} ${ctype || 'text'} ${previewBody(raw)}`;

                    logTraffic(id, PRINTER_LABEL, BRIDGE_LABEL, detail);
                    resolve({ statusCode, headers: pRes.headers, body: raw });
                });
            },
        );

        pReq.on('timeout', () => pReq.destroy(new Error('Printer request timed out')));
        pReq.on('error', (err) => {
            logTraffic(id, PRINTER_LABEL, BRIDGE_LABEL, `ERROR ${err.message}`);
            reject(err);
        });

        // Stream large uploads in 1 KB chunks so we don't overwhelm the ESP8266 buffer
        if (bodyBuffer && options.trackUpload) {
            const CHUNK_SIZE = 1024;
            const isLocalTarget = PRINTER_HOST === 'localhost' || PRINTER_HOST === '127.0.0.1';
            const stepDelayMs = isLocalTarget ? 100 : 0;
            const totalSteps = isLocalTarget ? (LOCAL_UPLOAD_SECONDS * 1000) / stepDelayMs : 1;
            const stepBytes = isLocalTarget ? Math.max(1, Math.ceil(bodyBuffer.length / totalSteps)) : bodyBuffer.length;
            let offset = 0;
            let stepEnd = Math.min(stepBytes, bodyBuffer.length);

            const writeNext = () => {
                if (pReq.destroyed || pReq.writableEnded) return;
                while (offset < stepEnd) {
                    const end = Math.min(offset + CHUNK_SIZE, stepEnd);
                    const ok = pReq.write(bodyBuffer.subarray(offset, end));
                    offset = end;

                    // Cap at 99% until the printer confirms SD write completion with 200 OK
                    uploadProgress = Math.min(99, Math.round((offset / bodyBuffer.length) * 100));
                    if (!ok) {
                        pReq.once('drain', writeNext);
                        return;
                    }
                }

                if (offset >= bodyBuffer.length) {
                    pReq.end();
                } else {
                    stepEnd = Math.min(offset + stepBytes, bodyBuffer.length);
                    if (stepDelayMs > 0) {
                        setTimeout(writeNext, stepDelayMs);
                    } else {
                        writeNext();
                    }
                }
            };

            writeNext();
        } else {
            if (bodyBuffer) pReq.write(bodyBuffer);
            pReq.end();
        }
    });
}

// Streams GET / directly from the printer to the browser chunk-by-chunk so
// the Web UI paints progressively instead of waiting for the whole file over slow Wi-Fi.
function streamHtmlFromPrinter(id, req, res, clientLabel) {
    logTraffic(id, BRIDGE_LABEL, PRINTER_LABEL, `GET http://${PRINTER_HOST}:${PRINTER_PORT}${req.url} (streaming)`);

    const pReq = http.request(
        {
            hostname: PRINTER_HOST,
            port: PRINTER_PORT,
            path: req.url,
            method: 'GET',
            headers: { Host: `${PRINTER_HOST}:${PRINTER_PORT}`, Connection: 'close' },
            agent: false,
            timeout: 30000,
        },
        (pRes) => {
            const statusCode = pRes.statusCode || 200;
            const outHeaders = { ...pRes.headers };
            delete outHeaders['transfer-encoding'];
            delete outHeaders['content-length'];

            let totalBytes = 0;
            logTraffic(id, PRINTER_LABEL, BRIDGE_LABEL, `${statusCode} text/html (streaming...)`);
            logTraffic(id, BRIDGE_LABEL, clientLabel, `${statusCode} text/html (streaming...)`);
            res.writeHead(statusCode, outHeaders);

            pRes.on('data', (chunk) => {
                totalBytes += chunk.length;
                if (!res.write(chunk)) {
                    pRes.pause();
                    res.once('drain', () => pRes.resume());
                }
            });

            pRes.on('end', () => {
                logTraffic(id, PRINTER_LABEL, BRIDGE_LABEL, `${statusCode} text/html (${formatKb(totalBytes)} complete)`);
                if (!res.writableEnded) res.end();
            });

            pRes.on('error', (err) => {
                logTraffic(id, PRINTER_LABEL, BRIDGE_LABEL, `STREAM ERROR ${err.message}`);
                if (!res.writableEnded) res.end();
            });
        },
    );

    res.on('close', () => {
        if (!res.writableFinished) pReq.destroy();
    });
    pReq.on('timeout', () => pReq.destroy(new Error('Printer HTML stream timed out')));
    pReq.on('error', (err) => {
        logTraffic(id, PRINTER_LABEL, BRIDGE_LABEL, `ERROR ${err.message}`);
        if (!res.headersSent) {
            sendJson(id, res, clientLabel, 502, { error: err.message });
        } else if (!res.writableEnded) {
            res.end();
        }
    });

    pReq.end();
}

// Queries printer status (/inquiry).
// While an upload is in progress, returns cached temperatures + upload progress so we don't open competing connections to the busy ESP8266.
// Coalesces concurrent polls (OrcaSlicer/Browsers) and reuses recent responses within INQUIRY_CACHE_TTL_MS to minimize ESP8266 socket load.
// Always appends "|<currentFile>" (even when empty) so the Web UI can detect that it is connected via this bridge.
async function getInquiry(id) {
    if (uploadProgress >= 0) {
        return `${lastInquiry}|UPLOADING:${uploadProgress}:${uploadingFile}`;
    }

    const now = Date.now();
    if (lastInquiryFetchedAt > 0 && now - lastInquiryFetchedAt < INQUIRY_CACHE_TTL_MS) {
        logTraffic(id, BRIDGE_LABEL, BRIDGE_LABEL, `Reused cached /inquiry from #${String(lastInquiryId).padStart(4, '0')}`);
        return `${lastInquiry}|${currentFile}`;
    }

    if (inflightInquiryPromise) {
        logTraffic(id, BRIDGE_LABEL, BRIDGE_LABEL, `Coalesced /inquiry into #${String(inflightInquiryId).padStart(4, '0')}`);
    } else {
        inflightInquiryId = id;
        inflightInquiryPromise = requestPrinter(id, { path: '/inquiry', timeout: 4000 })
            .then((inq) => {
                const raw = inq.body.toString('utf8').trim();
                if (raw) {
                    lastInquiry = raw;
                    lastInquiryFetchedAt = Date.now();
                    lastInquiryId = id;
                }

                // Clear active filename once a print transitions from printing to idle
                const status = raw.slice(-1);
                if (status === 'P') {
                    wasPrinting = true;
                } else if (status === 'I' && wasPrinting) {
                    currentFile = '';
                    wasPrinting = false;
                }
                return raw;
            })
            .finally(() => {
                inflightInquiryPromise = null;
                inflightInquiryId = 0;
            });
    }

    const raw = await inflightInquiryPromise;
    return `${raw}|${currentFile}`;
}

// Streams a multipart G-code payload to the printer's /upload endpoint
// while tracking uploadProgress and recording currentFile on success.
async function uploadToPrinter(id, filename, multipartPayload) {
    uploadingFile = filename;
    uploadProgress = 0;

    try {
        const upRes = await requestPrinter(
            id,
            {
                method: 'POST',
                path: '/upload',
                headers: { 'Content-Type': multipartPayload.contentType },
                timeout: 15000, // Aborts if socket stalls for 15s (resets on every chunk written)
                trackUpload: true,
            },
            multipartPayload.body,
        );

        if (upRes.statusCode >= 200 && upRes.statusCode < 300) {
            currentFile = filename;
            wasPrinting = false;
        } else {
            currentFile = '';
        }
        return upRes;
    } finally {
        uploadProgress = -1;
        uploadingFile = '';
        invalidateInquiryCache();
    }
}

// Cancels an active or just-started print cleanly
async function cancelActivePrint(id) {
    pendingAutoStartCancel = true;
    await requestPrinter(id, { path: '/set?cmd={P:X}', timeout: 4000 }).catch(() => {});
    await sleep(1000); // Wait for STM32 to close file and drain buffered gcode
    await requestPrinter(id, { path: '/set?cmd={C:T0000}', timeout: 4000 }).catch(() => {}); // Hotend off
    await requestPrinter(id, { path: '/set?cmd={C:P000}', timeout: 4000 }).catch(() => {}); // Bed off
    currentFile = '';
    wasPrinting = false;
    invalidateInquiryCache();
}

// ============================================================================
// 4 File Upload Helpers
// ============================================================================

function parseInquiry(text) {
    const statusPart = text.split('|')[0];
    const values = statusPart.match(/\d+/g);
    if (!values || values.length < 4) return null;

    return {
        extTemp: parseInt(values[0], 10),
        extTarget: parseInt(values[1], 10) || 0,
        bedTemp: parseInt(values[2], 10),
        bedTarget: parseInt(values[3], 10) || 0,
        progress: parseInt(values[4], 10) || 0,
        status: statusPart.trim().slice(-1), // 'I' = Idle, 'P' = Printing
    };
}

function parseMultipart(bodyBuf, contentType) {
    const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!match) return null;

    const boundaryBuf = Buffer.from('--' + (match[1] || match[2]).trim());
    const headerSep = Buffer.from('\r\n\r\n');
    const fields = {};
    let filePart = null;
    let pos = bodyBuf.indexOf(boundaryBuf);

    while (pos !== -1) {
        pos += boundaryBuf.length;

        if (bodyBuf.subarray(pos, pos + 2).toString() === '--') break;
        if (bodyBuf.subarray(pos, pos + 2).toString() === '\r\n') pos += 2;

        const nextBoundary = bodyBuf.indexOf(boundaryBuf, pos);
        if (nextBoundary === -1) break;

        const part = bodyBuf.subarray(pos, nextBoundary - 2);
        const sepIdx = part.indexOf(headerSep);

        if (sepIdx !== -1) {
            const rawHeaders = part.subarray(0, sepIdx).toString('utf8');
            const content = part.subarray(sepIdx + 4);
            const nameMatch = rawHeaders.match(/name="([^"]+)"/i);
            const fileMatch = rawHeaders.match(/filename="([^"]*)"/i);

            if (fileMatch) {
                filePart = {
                    // The MPSM's firmware always writes uploads to cache.gc on its SD card
                    filename: fileMatch[1] || 'cache.gc',
                    data: content,
                };
            } else if (nameMatch) {
                fields[nameMatch[1]] = content.toString('utf8').trim();
            }
        }
        pos = nextBoundary;
    }

    return { fields, filePart };
}

// Re-packages gcode into the single-part multipart payload expected by the printer's /upload endpoint
function buildPrinterMultipart(filename, fileData) {
    const safeName = path.basename(filename) || 'cache.gc';
    const boundary = '----MPSMBridgeBoundary' + Date.now().toString(16);
    const header = Buffer.from(
        `--${boundary}\r\n` + `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` + `Content-Type: application/octet-stream\r\n\r\n`,
        'utf8',
    );
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

    return {
        contentType: `multipart/form-data; boundary=${boundary}`,
        body: Buffer.concat([header, fileData, footer]),
    };
}

// ============================================================================
// 5 HTTP Server
// ============================================================================

async function handleOctoPrintApi(id, req, res, pathname, reqBody, clientLabel) {
    // OrcaSlicer calls /api/version first when clicking "Test" in Device settings
    if (pathname === '/api/version') {
        return sendJson(id, res, clientLabel, 200, {
            api: '0.1',
            server: '1.9.0',
            text: 'OctoPrint (MP Select Mini Bridge)',
        });
    }

    if (pathname === '/api/connection') {
        if (req.method === 'POST') {
            logTraffic(id, BRIDGE_LABEL, clientLabel, '204 No Content');
            res.writeHead(204);
            return res.end();
        }

        const state = parseInquiry(await getInquiry(id));
        return sendJson(id, res, clientLabel, 200, {
            current: {
                state: state ? (state.status === 'P' ? 'Printing' : 'Operational') : 'Closed',
                port: `${PRINTER_HOST}:${PRINTER_PORT}`,
                baudrate: 115200,
                printerProfile: '_default',
            },
            options: {
                ports: [`${PRINTER_HOST}:${PRINTER_PORT}`],
                baudrates: [115200],
                printerProfiles: [{ id: '_default', name: 'MP Select Mini' }],
            },
        });
    }

    // Polled by OrcaSlicer's OctoPrint client for live temps and state
    if (pathname === '/api/printer') {
        const state = parseInquiry(await getInquiry(id));
        if (!state) return sendJson(id, res, clientLabel, 503, { error: 'Printer not responding' });

        const printing = state.status === 'P';
        return sendJson(id, res, clientLabel, 200, {
            temperature: {
                tool0: { actual: state.extTemp, target: state.extTarget, offset: 0 },
                bed: { actual: state.bedTemp, target: state.bedTarget, offset: 0 },
            },
            state: {
                text: printing ? 'Printing' : 'Operational',
                flags: {
                    operational: true,
                    paused: false,
                    printing,
                    cancelling: false,
                    pausing: false,
                    sdReady: true,
                    error: false,
                    ready: !printing,
                    closedOrError: false,
                },
            },
        });
    }

    // OctoPrint job telemetry (GET) and print control commands (POST cancel / start)
    if (pathname === '/api/job') {
        if (req.method === 'POST') {
            let cmd = '';
            try {
                cmd = JSON.parse(reqBody.toString('utf8')).command || '';
            } catch (_) {}

            if (cmd === 'cancel') {
                await cancelActivePrint(id);
                logTraffic(id, BRIDGE_LABEL, clientLabel, '204 No Content (job canceled)');
                res.writeHead(204);
                return res.end();
            }

            if (cmd === 'start' || cmd === 'restart') {
                pendingAutoStartCancel = false;
                await requestPrinter(id, { path: '/set?code=M565', timeout: 4000 });
                invalidateInquiryCache();
                logTraffic(id, BRIDGE_LABEL, clientLabel, `204 No Content (job ${cmd})`);
                res.writeHead(204);
                return res.end();
            }

            return sendJson(id, res, clientLabel, 400, { error: `Unsupported job command: ${cmd}` });
        }

        const state = parseInquiry(await getInquiry(id));
        const printing = state && state.status === 'P';
        return sendJson(id, res, clientLabel, 200, {
            job: { file: { name: currentFile || 'cache.gc' } },
            progress: { completion: state ? state.progress : 0 },
            state: printing ? 'Printing' : 'Operational',
        });
    }

    // OrcaSlicer upload target
    if (pathname === '/api/files/local' && req.method === 'POST') {
        if (uploadProgress >= 0) {
            return sendJson(id, res, clientLabel, 409, { error: 'Another upload is already in progress' });
        }

        const parsed = parseMultipart(reqBody, req.headers['content-type'] || '');
        if (!parsed || !parsed.filePart) {
            return sendJson(id, res, clientLabel, 400, { error: 'Missing G-code file in multipart upload' });
        }

        const { filename, data } = parsed.filePart;
        const shouldPrint = parsed.fields.print === 'true' || parsed.fields.print === '1';
        pendingAutoStartCancel = false;
        logTraffic(id, clientLabel, BRIDGE_LABEL, `Parsed G-code "${filename}" (${formatKb(data.length)}), autoPrint=${shouldPrint}`);

        // Release the SD card if the user mounted it via M21 in the console,
        // since leaving it mounted blocks the Wi-Fi module from writing uploads
        if (isSdMounted) {
            await requestPrinter(id, { path: '/set?code=M22', timeout: 4000 }).catch(() => {});
            isSdMounted = false;
            await sleep(150);
        }

        // Increase the MPSM Wi-Fi module transfer speed from its default S2 setting
        // (S4 is supposed to be universally supported)
        // Measured speeds uploading a 2.8MB file on an MPSM V1 (v29.42 firmware):
        // S2 (default) = 37 KB/s, S3 = 55 KB/s, S4 = 69 KB/s, S5 = 76 KB/s, S6 = 83 KB/s
        await requestPrinter(id, { path: '/set?code=M563%20S4', timeout: 4000 }).catch(() => {});
        await sleep(150);

        const upRes = await uploadToPrinter(id, filename, buildPrinterMultipart(filename, data));
        if (upRes.statusCode < 200 || upRes.statusCode >= 300) {
            return sendJson(id, res, clientLabel, 502, {
                error: `Printer upload failed (${upRes.statusCode})`,
            });
        }

        // POST /upload only saves cache.gc to the SD card; wait 2s for the file handle
        // to close before sending M565 to start printing (unless canceled or already printing)
        if (shouldPrint) {
            await sleep(2000);
            if (pendingAutoStartCancel) {
                logTraffic(id, BRIDGE_LABEL, PRINTER_LABEL, 'Skipped M565 auto-start (canceled during SD settle window)');
            } else {
                const state = parseInquiry(await getInquiry(id).catch(() => ''));
                if (state && state.status === 'P') {
                    logTraffic(id, BRIDGE_LABEL, PRINTER_LABEL, 'Skipped M565 auto-start (printer already started)');
                } else {
                    await requestPrinter(id, { path: '/set?code=M565', timeout: 4000 });
                    invalidateInquiryCache();
                }
            }
        }

        return sendJson(id, res, clientLabel, 201, {
            files: {
                local: {
                    name: filename,
                    origin: 'local',
                    refs: {
                        resource: `http://localhost:${BRIDGE_PORT}/api/files/local/${encodeURIComponent(filename)}`,
                    },
                },
            },
            done: true,
        });
    }

    return sendJson(id, res, clientLabel, 404, { error: `Unsupported OctoPrint endpoint: ${pathname}` });
}

async function handleWebUiProxy(id, req, res, pathname, reqBody, clientLabel) {
    // Optional local HTML file override (--html)
    if (pathname === '/' && req.method === 'GET' && LOCAL_HTML_PATH) {
        const htmlBuf = fs.readFileSync(LOCAL_HTML_PATH);
        logTraffic(id, BRIDGE_LABEL, clientLabel, `200 text/html (${formatKb(htmlBuf.length)} local HTML)`);
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': htmlBuf.length,
            'Cache-Control': 'no-store',
        });
        return res.end(htmlBuf);
    }

    // Status inquiry with filename & upload progress injection
    if (pathname === '/inquiry') {
        const payload = await getInquiry(id);
        return sendText(id, res, clientLabel, 200, 'text/plain', payload);
    }

    // Direct Web UI dropzone upload with progress tracking
    if (pathname === '/upload' && req.method === 'POST') {
        if (uploadProgress >= 0) {
            return sendText(id, res, clientLabel, 409, 'text/plain', 'Upload already in progress');
        }

        const parsed = parseMultipart(reqBody, req.headers['content-type'] || '');
        if (!parsed || !parsed.filePart) {
            return sendText(id, res, clientLabel, 400, 'text/plain', 'Missing G-code file');
        }

        // Release the SD card if it was mounted via M21, otherwise the Wi-Fi module cannot write cache.gc
        if (isSdMounted) {
            await requestPrinter(id, { path: '/set?code=M22', timeout: 4000 }).catch(() => {});
            isSdMounted = false;
            await sleep(150);
        }

        const { filename, data } = parsed.filePart;
        pendingAutoStartCancel = false;
        const upRes = await uploadToPrinter(id, filename, buildPrinterMultipart(filename, data));
        return sendText(id, res, clientLabel, upRes.statusCode, 'text/plain', upRes.body.toString('utf8'));
    }

    if (pathname === '/set') {
        const code = (new URL(req.url, 'http://localhost').searchParams.get('code') || '').trim().toUpperCase();
        if (/^M21\b/.test(code)) isSdMounted = true;
        else if (/^M22\b/.test(code)) isSdMounted = false;

        // Abort any queued OctoPrint auto-start if the user sends a cancel or E-Stop command
        if (req.url.includes('%7BP:X%7D') || req.url.includes('{P:X}') || req.url.includes('M524') || req.url.includes('M112')) {
            pendingAutoStartCancel = true;
        }
    }

    // Pure pass-through for /set and any other printer paths
    const pRes = await requestPrinter(
        id,
        {
            method: req.method,
            path: req.url,
            timeout: 8000,
        },
        reqBody.length > 0 ? reqBody : null,
    );

    if (pathname === '/set') {
        invalidateInquiryCache();
    }

    // Node's http.request automatically decodes chunked streams into pRes.body, so forwarding
    // the ESP8266's transfer-encoding header with decoded bytes would break browser parsing
    const outHeaders = { ...pRes.headers };
    delete outHeaders['transfer-encoding'];
    outHeaders['content-length'] = pRes.body.length;

    logTraffic(id, BRIDGE_LABEL, clientLabel, `${pRes.statusCode} OK`);
    res.writeHead(pRes.statusCode, outHeaders);
    res.end(pRes.body);
}

const server = http.createServer((req, res) => {
    const id = ++reqSeq;
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const clientLabel = getClientLabel(req, pathname);

    req.on('error', (err) => {
        logTraffic(id, clientLabel, BRIDGE_LABEL, `CLIENT ERROR ${err.message}`);
    });

    // Fast path: stream GET / directly from the printer without buffering
    if (pathname === '/' && req.method === 'GET' && !LOCAL_HTML_PATH) {
        logTraffic(id, clientLabel, BRIDGE_LABEL, 'GET /');
        return streamHtmlFromPrinter(id, req, res, clientLabel);
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
        const reqBody = Buffer.concat(chunks);
        const ctype = (req.headers['content-type'] || '').split(';')[0];
        const rxNote = reqBody.length > 0 ? (ctype.includes('multipart') ? ` (multipart ${formatKb(reqBody.length)})` : ` body=${previewBody(reqBody)}`) : '';

        logTraffic(id, clientLabel, BRIDGE_LABEL, `${req.method} ${req.url}${rxNote}`);

        try {
            if (pathname.startsWith('/api/')) {
                await handleOctoPrintApi(id, req, res, pathname, reqBody, clientLabel);
            } else {
                await handleWebUiProxy(id, req, res, pathname, reqBody, clientLabel);
            }
        } catch (err) {
            logTraffic(id, BRIDGE_LABEL, clientLabel, `502 Bad Gateway (${err.message})`);
            sendJson(id, res, clientLabel, 502, { error: err.message });
        }
    });
});

process.on('SIGINT', () => process.exit(0));

const WS_PORT = 81;
const isLocalMock = (PRINTER_HOST === 'localhost' || PRINTER_HOST === '127.0.0.1') && PRINTER_PORT !== 80;
const upstreamWsPort = isLocalMock ? PRINTER_PORT : WS_PORT;
const wsBridgeLabel = `Bridge :${WS_PORT}`;

const wsTunnel = net.createServer((clientSock) => {
    const id = ++reqSeq;
    const clientLabel = `WebUI :${clientSock.remotePort || '?'}`;
    logTraffic(id, clientLabel, wsBridgeLabel, 'WS CONNECT');

    const printerSock = net.connect({ host: PRINTER_HOST, port: upstreamWsPort }, () => {
        logTraffic(id, wsBridgeLabel, `Printer :${upstreamWsPort}`, 'WS CONNECTED');
    });

    clientSock.pipe(printerSock);
    printerSock.pipe(clientSock);

    const cleanup = (err) => {
        if (err) logTraffic(id, wsBridgeLabel, `Printer :${upstreamWsPort}`, `WS ERROR ${err.message}`);
        clientSock.destroy();
        printerSock.destroy();
    };

    clientSock.on('error', cleanup);
    printerSock.on('error', cleanup);
    clientSock.on('close', () => {
        logTraffic(id, clientLabel, wsBridgeLabel, 'WS CLOSED');
        printerSock.destroy();
    });
    printerSock.on('close', () => clientSock.destroy());
});

server.listen(BRIDGE_PORT, () => {
    const webUiSource = LOCAL_HTML_PATH ? path.basename(LOCAL_HTML_PATH) : 'Proxied from forward target';

    const logConfig = (wsNote) => {
        console.log(`${styleText('green', `MP Select Mini OrcaSlicer Bridge http://localhost:${BRIDGE_PORT}`)} ${wsNote}`);
        console.log(`Forwarding to: ${styleText('cyan', `http://${PRINTER_HOST}:${PRINTER_PORT}`)}`);
        console.log(`Web UI Source: ${styleText('cyan', webUiSource)}\n`);
    };

    wsTunnel.once('error', (err) => {
        const note = err.code === 'EADDRINUSE' ? `(WebSocket :${WS_PORT} reused)` : styleText('yellow', `(WebSocket :${WS_PORT} skipped: ${err.message})`);
        logConfig(note);
    });

    wsTunnel.listen(WS_PORT, () => {
        wsTunnel.on('error', (err) => console.log(styleText('yellow', `WebSocket Relay error: ${err.message}`)));
        logConfig(`(WebSocket :${WS_PORT} -> :${upstreamWsPort})`);
    });
});
