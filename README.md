# Monoprice Select Mini Web UI & OrcaSlicer Bridge

This is a 2026-era Web UI and Node.js bridge that adds OrcaSlicer **Upload**, **Upload & Print**, and **Device** tab support. It provides audio alerts, temperature protection, fan auto-off, command console with persistent history, and a mock printer simulator for testing failure modes and demonstration without the real printer. It works with all versions of the MPSM, even early V1 models but those need a firmware update to enable Wi-Fi, see [Prerequisites](#prerequisites). The Web UI portion was inspired by [stronker47's custom Web UI](https://github.com/stronker47/mp-select-mini-custom-web-ui) which is no longer 100% working due to some missing CDN assets.

<div align="center">
  <div><strong>Video Demo</strong></div>
  <a href="https://youtu.be/AkdNUqfguA0">
    <img src="http://img.youtube.com/vi/AkdNUqfguA0/hqdefault.jpg" alt="Monoprice Select Mini Web UI & OrcaSlicer Bridge Demo" width="600">
  </a>
</div>

## Quick Start

**Windows:** Install Node.js `winget install OpenJS.NodeJS.LTS`, edit `PRINTER` at the top of `start.cmd` with your printer's IP address, double-click `start.cmd`, then pick the `Printer - Local UI` option.

**macOS / Linux:** Install Node.js, run `node bridge.js --printer <printer-ip> --html webui.src.html`.

**OrcaSlicer:** Click the Wi-Fi icon next to your printer profile, set **Host Type** to `Octo/Klipper`, **URL** to `http://localhost:8088`, and confirm with **Test**. You now have OrcaSlicer integration.

![Printing in OrcaSlicer](images/print_in_orcaslicer.png)

## Table of Contents

- [Features](#features)
  - [Web UI (`webui.src.html` and minified version for uploading to the printer `webui.min.html`)](#web-ui-webuisrchtml-and-minified-version-for-uploading-to-the-printer-webuiminhtml)
  - [OrcaSlicer Bridge (`bridge.js`)](#orcaslicer-bridge-bridgejs)
  - [Mock MP Select Mini (`mock.js`)](#mock-mp-select-mini-mockjs)
- [Prerequisites](#prerequisites)
- [MP Select Mini Wi-Fi Setup](#mp-select-mini-wi-fi-setup)
- [Deploy the Web UI to Your Printer](#deploy-the-web-ui-to-your-printer)
  - [Option 1: Manual Upload via http://your-printer-ip/up](#option-1-manual-upload-via-httpyour-printer-ipup)
  - [Option 2: Minify and Upload via `deploy.cmd`](#option-2-minify-and-upload-via-deploycmd)
- [Starting the Bridge](#starting-the-bridge)
  - [`start.cmd` _(Windows Launcher)_](#startcmd-windows-launcher)
  - [`bridge.js` _(Run with node directly using macOS/Linux/Windows)_](#bridgejs-run-with-node-directly-using-macoslinuxwindows)
  - [`mock.js` _(Run with node directly for macOS/Linux/Windows)_](#mockjs-run-with-node-directly-for-macoslinuxwindows)
- [Connecting OrcaSlicer to the Bridge](#connecting-orcaslicer-to-the-bridge)
- [Customizing the Web UI](#customizing-the-web-ui)
  - [Temperature Preset Buttons](#temperature-preset-buttons)
  - [Temp Guard Tolerances](#temp-guard-tolerances)
- [Using the Mock](#using-the-mock)

## Features

### Web UI (`webui.src.html` and minified version for uploading to the printer `webui.min.html`)

- Light & Dark Themes
- Plays synthesized sounds for alerts, printing complete, and print canceled.
- Monitors for unexpected heater failures/temperature drops while dynamically adapting to multi-stage warmups and layer temperature shifts. Plays an audio alarm and automatically `cancels the print if unresolved after 30 seconds`.
- Automatically shuts off the cooling fan and bed heater once the hotend cools below 70°C.
- Plots actual and target temperatures for the hotend and bed on a 20-minute rolling chart that preserves history across page refreshes.
- Includes a command console with automatic uppercase formatting, persistent Up/Down arrow history, and on-demand web socket (port 81) connection for commands that provide an output, and the web socket automatically closes when not in use.
- Besides printing via OrcaSlicer's Print button, normal drag-and-drop/browse for file is supported.
- Cancel requires a deliberate two-click confirmation to prevent accidental clicks.
- Switch X/Y/Z jog buttons increments with live X/Y/Z position badges (tracked after homing) and dedicated stepper motor unlock button. It enforces 0–120mm travel bounds on homed axes and also blocks extruder moves when the hotend is below 175°C.
- Includes other common functions like a 0–100% fan slider, manual temperature inputs, and one-click temperature preset buttons (easy to customize by editing the HTML file).

_Note: The Web UI works in 2026-era desktop and mobile browsers with an internet connection. A CDN is used to load Bootstrap for styling and Chart.js for the temperature chart, however, if neither are available the Web UI still works... it just won't be styled._

### OrcaSlicer Bridge (`bridge.js`)

- Translates OrcaSlicer-specific OctoPrint endpoints into native MPSM HTTP commands so OrcaSlicer can `Test Connection`, run `Upload` or `Upload and Print`, and be shown within the `Device` tab.
- Rather than downloading the HTML file directly from the printer's slow Wi-Fi, the bridge can serve the HTML file instantly. `All data still flows through the bridge to the printer`, but this avoids the slow HTML file load when initially switching to the Device tab in OrcaSlicer.
- Relays web socket port `81` traffic between the Web UI and printer so G-code console responses work seamlessly through the bridge, and automatically runs M22 (release SD card) before uploads if M21 (initialize SD) was run.
- Deduplicates concurrent requests with a 1-second TTL cache so simultaneous polling from OrcaSlicer or other Web UIs never flood the printer's microcontroller. It streams uploaded files in chunks to allow the Web UI to show progress, caches /inquiry requests during file transfers, and embeds live upload percentages into /inquiry responses so the Web UI can display uploads performed via OrcaSlicer.

![Bridge](images/bridge.png)

### Mock MP Select Mini (`mock.js`)

- Emulates file uploads, sequential bed-then-hotend warmup, printing, cooldown, and web socket serial responses (M20, M105, M115, M503, plus M21 SD card mounting).
- Accepts commands via the Web UI's console (or the node terminal) so you can verify Temp Guard alerts and UI behavior without requiring the actual printer.

![Bridge](images/mock.png)

## Prerequisites

- [Node.js](https://nodejs.org/) >= 22
```bat
:: Check if you already have node installed
node -v

:: Install on Windows
winget install OpenJS.NodeJS.LTS
```
- For early V1 models, UI Controller firmware >= 42 **might** be needed to enable Wi-Fi. First try the gcode below and if it doesn't work, see https://www.thetylergibson.com/monoprice-select-mini-part-2-flashing-the-firmware/ for instructions and the firmware download.

## MP Select Mini Wi-Fi Setup

1. Place a `.gcode` file on an SD card containing your network's Wi-Fi credentials and "print" it (run it) on the printer:

```
M550 Your_2.4GHz_Network_SSID
M551 Your_Network_Password
M552
```

2. The printer should immediately connect and its IP address will appear at the top of its display.

## Deploy the Web UI to Your Printer

_Note: This is optional, you can have the bridge serve the Web UI on its own while commands will still flow through the bridge to the printer._

#### Option 1: Manual Upload via http://your-printer-ip/up

1. Browse to http://your-printer-ip/up
2. Click _Browse..._ and choose the **minified** version of the HTML (**webui.`min`.html**) and click _Upload web_. Minification drops the source file down to **~40 KB** so it only takes about **~20 seconds** to load from the printer's slow Wi-Fi. If you upload the non-minified src file, expect **~1 minute** of load time ... so definitely use the minified version.
3. If OK is displayed, browse to http://your-printer-ip to use the new Web UI.

![Upload via Browser](images/upload_via_browser.png)

#### Option 2: Minify and Upload via `deploy.cmd`

1. On Windows, edit `deploy.cmd` and change _PRINTER_ at the top to match your printer.

```bat
@echo off
setlocal enabledelayedexpansion

set "PRINTER=printer3d.lan"
set "SRC_FILE=webui.src.html"
set "OUT_FILE=webui.min.html"
```

2. Double-click or run `deploy.cmd` via the terminal: it will download html-minifier-terser, minify webui.`src`.html into webui.`min`.html, and upload it to the printer using curl.
3. If SUCCESS is displayed, browse to http://your-printer-ip to use the new Web UI.

![Upload via deploy.cmd](images/deploy.cmd.png)

## Starting the Bridge

### `start.cmd` _(Windows Launcher)_

1. Edit `PRINTER` at the top of `start.cmd` to match your printer's hostname or IP address.

```bat
@echo off
setlocal enabledelayedexpansion
pushd "%~dp0"

rem Default Settings
set "PRINTER=printer3d.lan"
set "BRIDGE_PORT=8088"
set "MOCK_PORT=8089"
set "HTML_FILE=webui.src.html"
```

2. Double-click `start.cmd` for an interactive menu.

![Windows Launch Script](images/start.cmd.png)

3. Optionally `start.cmd` can be run with the options shown below.

```bat
start.cmd [--mode real|local-ui|mock] [--printer host[:port]] [--port num] [--mock-port num] [--html path] [--slow] [--help]
```

**Examples:**

```bat
:: Launch interactive menu
start.cmd

:: Connect to PRINTER (assigned at the top of the script) and serve the default local Web UI (webui.src.html)
start.cmd --mode local-ui

:: Connect to PRINTER (assigned at the top of the script) and stream the Web UI from the printer
start.cmd --mode real

:: Overrides PRINTER to instead connect to the printer at the given IP and serve a custom local HTML file
start.cmd --mode local-ui --printer 192.168.1.50 --html new-hotness.html

:: Load the mock printer and bridge side-by-side with slow Wi-Fi simulation
:: The bridge will be at http://localhost:8088 and mock will be at http://localhost:8089
start.cmd --mode mock --slow
```

![Start Help](images/start_help.png)

### `bridge.js` _(Run with node directly using macOS/Linux/Windows)_

```bash
node bridge.js --printer <host[:port]> [--port <bridge-port>] [--html <path>] [--help]
```

- `--printer <host[:port]>` _(required)_ - Printer hostname or IP address.
- `--port <bridge-port>` - Local port for OrcaSlicer and your browser to connect to (default: 8088).
- `--html <path>` - Serve a local HTML file instead of streaming the page from the printer.
- `--help`, `-h`

**Examples:**

```bash
# Start the bridge and connect it to your printer. The bridge will be available at http://localhost:8088
node bridge.js --printer 192.168.1.50

# Start the bridge connected to your printer, but serve the Web UI instantly from local disk
node bridge.js --printer 192.168.1.50 --html webui.src.html
```

![Bridge Help](images/bridge_help.png)

### `mock.js` _(Run with node directly for macOS/Linux/Windows)_

```bash
node mock.js [--port <port>] [--html <path>] [--slow] [--help]
```

**Examples:**

```bash
# Start the mock printer at http://localhost:8089
node mock.js

# Start the mock printer at http://localhost:8090 and simulate the real-printer's slow HTML transfer speed
node mock.js --port 8090 --slow
```

![Mock Help](images/mock_help.png)

## Connecting OrcaSlicer to the Bridge

1. Turn on your printer (or start the mock) and start the bridge. In the screenshot below I used `start.cmd` and selected the option to start both ... it places the mock in one terminal and the bridge in another.

![Connect OrcaSlicer 1](images/connect_orcaslicer_1.png)

2. On OrcaSlicer's **Prepare** tab, click the small Wi-Fi/Connection icon next to the printer profile and enter the location of the bridge.
    - **Host Type:** `Octo/Klipper`
    - **Hostname, IP or URL:** `localhost:8088`
3. Click **Test** to verify the connection. This will cause OrcaSlicer to send an HTTP GET to the bridge and it will reply.

![Connect OrcaSlicer 2](images/connect_orcaslicer_2.png)

4. You can now use OrcaSlicer's **Upload** and **Upload and Print** buttons after slicing an object.

![Connect OrcaSlicer 3](images/connect_orcaslicer_3.png)

5. And the **Device** tab can be used to monitor and control the printer.

![Connect OrcaSlicer 4](images/connect_orcaslicer_4.png)

## Customizing the Web UI

### Temperature Preset Buttons

You can easily add/remove/change the temperature buttons, simply open `webui.src.html` in a text editor and search for `HOTEND PRESET BUTTONS` or `BED PRESET BUTTONS`. Edit the `data-temp` value and the button text, add or remove `<button>` lines ... just copy and paste and edit as you wish (`data-cmd="T0"` is for hotend buttons and `data-cmd="P"` for the heated bed).

```html
<!-- HOTEND PRESET BUTTONS (change data-temp and button text) -->
<button class="btn btn-outline-secondary btn-sm preset-temp" data-cmd="T0" data-temp="225">PLA 210</button>
<button class="btn btn-outline-secondary btn-sm preset-temp" data-cmd="T0" data-temp="245">TPU 225</button>

...

<!-- BED PRESET BUTTONS (change data-temp and button text) -->
<button class="btn btn-outline-secondary btn-sm preset-temp" data-cmd="P" data-temp="60">PLA 60</button>
<button class="btn btn-outline-secondary btn-sm preset-temp" data-cmd="P" data-temp="50">TPU 50</button>
```

After saving the file, if using the bridge with the option to serve the local file, simply press **F5** when on OrcaSlicer's **Device** tab (click somewhere inside the device tab allows F5 to work) or in your web browser and you will see the update. If you're having the bridge proxy the Web UI from the printer, run `deploy.cmd` to minify and upload the new Web UI before pressing F5 to see the changes.

### Temp Guard Tolerances

Search for `HOTEND_TOLERANCE_C` or `BED_TOLERANCE_C` and change as necessary for your printer. My stock V1 hotend with upgraded PEI textured bed drops no more than 5C on the hotend and 2C on the bed, but I give them a little more wiggle room to completely avoid false alarms. For me, the main purpose of the Temp Guard is to shut things down if there's a complete heater or thermistor failure, so I don't have the tolerances extremely tight.

```js
function evaluateTempGuard(progress) {
    if (!_tempGuardEnabled || _tempGuardState === 'tripped') return '';

    const HOTEND_TOLERANCE_C = 10;
    const BED_TOLERANCE_C = 4;
    const now = Date.now();
```

## Using the Mock

To test the Web UI, Temp Guard, or OrcaSlicer integration without a physical printer:

- **Windows:** Double-click `start.cmd` and choose one of the _Mock Printer_ options (instant load or simulated slow Wi-Fi), or run `start.cmd --mode mock`. You can point your web browser to either the bridge or mock but for OrcaSlicer, you must point it at the bridge since the mock does not expose all the HTTP endpoints OrcaSlicer requires.
- **macOS/Linux/Windows:** Run `node mock.js` in a terminal to start the mock. If you want to use OrcaSlicer with the mock, open a separate terminal and run `node bridge.js` and point OrcaSlicer to the bridge.

Once you have the mock running, type `HELP` in the mock's terminal to see the available commands.

![Using the Mock 1](images/mock_usage_1.png)

Before starting a print or file upload on the Web UI, you can set up a failure to test, eg. `DROP` to simulate a hotend heater/thermistor failure mid-print.

![Using the Mock 2](images/mock_usage_2.png)

Then enable the **Temp Guard** and hit **Print** to ensure the Temp Guard alerts on the failure and ultimately cancels the print (after 30 seconds). And note that when a print is in progress the command console is disabled in the Web UI, but you can still enter commands into the mock's terminal window, eg. `HEAT` if you'd like the printer to simulate recovering from the `DROP` failure before the Temp Guard cancels the print.

![Using the Mock 3](images/mock_usage_3.png)
