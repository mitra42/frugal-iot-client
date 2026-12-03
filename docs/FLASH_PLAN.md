# Plan: Flash a board over USB from the OTA tab

## Goal

Let a user plug an ESP board into their laptop and flash it directly from the OTA tab — both a
*virgin* board (bootloader + partition table + otadata + app) and an *already-provisioned* board
(app only, preserving its LittleFS config). The app image is either a local `.bin` or one of the
files already listed in the OTA tab.

This complements OTA rather than replacing it: OTA handles boards that are already on WiFi and
talking to the broker; USB flashing handles first provisioning and recovery of boards that can't be
reached.


## Status

Complete except for Open Questions at bottom 
---

## Library

[`esptool-js`](https://github.com/espressif/esptool-js) — Espressif's official JS port of
`esptool.py`, Apache-2.0. Drives the ESP ROM bootloader over the Web Serial API.

Use **`node_modules/esptool-js/bundle.js`**, not the package's default `lib/index.js` entry:

| | `lib/index.js` | `bundle.js` |
|---|---|---|
| Bare imports | `pako`, `tslib`, `atob-lite` | none — all inlined |
| CommonJS deps | `atob-lite` is CJS, breaks in a browser ESM context | n/a |
| Network calls | none | none — flasher stubs inlined as base64 |
| Size | many files | one file, ~214 KB |

So it fits the existing no-build-step, import-map setup with a single line. Exports used:
`ESPLoader`, `Transport`.

### Browser support

| Constraint | Consequence |
|---|---|
| Web Serial = Chrome/Edge/Opera ≥89, desktop only | Feature-detect `'serial' in navigator`; render an explanation instead of the UI when absent. No Firefox, no Safari, no iOS — ever. |
| Requires a secure context | Already satisfied (`https://localhost:8080` in dev, HTTPS in production). |
| Requires a user gesture | `navigator.serial.requestPort()` must be called synchronously in the click handler, before any `await`. |
| Android Chrome | Only via `web-serial-polyfill` (WebUSB), and it fails on CH340 adapters because the kernel driver claims the device. Not supported in v1. |

---

## The app-only vs. full-image problem

The `.bin` files the OTA tab already handles are **application images**, not complete flash images:

- **ESP8266** — Arduino's `firmware.bin` *is* the whole image (eboot included). Flash at `0x0`. Works
  on a virgin chip. None of the "base" machinery below applies.
- **ESP32 family** — app-only. Needs a bootloader, partition table and otadata already present, or it
  will not boot.

So an ESP32 board needs three extra regions that are **independent of your sketch**:

| Piece | Depends on | Per-app? |
|---|---|---|
| `bootloader.bin` | chip + flash mode/freq | No |
| `partitions.bin` | partition scheme (`min_spiffs`, `default_8MB`, …) | No |
| `boot_app0.bin` | nothing — fixed 8192-byte blob | No |
| `firmware.bin` | your app | Yes — this is what the OTA tab already stores |

Call those three a **base bundle**. Harvest once per chip, reuse for every app build.

### Why the base can't be generated in the browser

Both Arduino core 3.3.11 and PlatformIO ship the bootloader as **`.elf` only** — e.g.
`~/Library/Arduino15/packages/esp32/tools/esp32c3-libs/3.3.11/bin/bootloader_dio_80m.elf` and
`~/.platformio/packages/framework-arduinoespressif32-libs/esp32c3/bin/` — and convert to `.bin` with
`esptool elf2image` at build time. Only `default.bin` (3072 bytes) and `boot_app0.bin` (8192 bytes)
ship prebuilt; other partition schemes are generated from `.csv` by `gen_esp32part.py` during the
build.

**esptool-js deliberately does not implement `elf2image`.** So base binaries must be harvested from a
completed build and committed, not built on demand.

Where to find them after a build:

| Toolchain | bootloader | partition table |
|---|---|---|
| PlatformIO | `.pio/build/<env>/bootloader.bin` | `.pio/build/<env>/partitions.bin` |
| Arduino IDE | `build/<board>/frugal-iot.ino.bootloader.bin` | `build/<board>/frugal-iot.ino.partitions.bin` |

`boot_app0.bin` comes straight from the core: `tools/partitions/boot_app0.bin`.

Total per chip: bootloader ~20–26 KB + partitions 3 KB + boot_app0 8 KB ≈ **35 KB**. Small enough to
commit.

### The bundle matrix collapses — no chip×size product

This matters because the boards belong to *users of this project*, not to us, so the set of flash
sizes in the wild is open-ended. Fortunately the three base parts vary along different axes, and none
of them along both:

| Part | Varies by | Files needed |
|---|---|---|
| `bootloader.bin` | chip **only** — *not* flash size | one per chip (3) |
| `boot_app0.bin` | nothing | **one, globally** |
| `partitions.bin` | partition scheme **only** — chip-independent | one per scheme |

- The bootloader is flash-size-independent because esptool patches the flash size/mode/freq bytes into
  the header of whatever image is written at the bootloader offset (`updateImageFlashParams` in the
  bundle). Corroboration: the Arduino core ships exactly four bootloader ELFs per chip
  (`dio`/`qio` × `40m`/`80m`) and uses them across all board variants regardless of flash size.
- `partitions.bin` is chip-independent because `gen_esp32part.py` output is just the table — no chip
  fields. A `min_spiffs` table is byte-identical for C3 and S3.

So supporting a new flash size means adding **one** `partitions.bin`, with no chip-specific work, and
supporting a new chip means adding **one** `bootloader.bin`.

### Ship `dio` bootloaders only

Flash mode (`qio` vs `dio`) is **not detectable** from the chip, and the bootloader is built per mode.
`dio` works on every board (`qio` is merely faster), so shipping only the `dio_80m` bootloader
removes the variable entirely.

Pass `flashSize` as the **literal detected size string** (`"4MB"`), not `"detect"`. `"detect"` is a
legal `FlashSizeValues` member but *not* on this code path: `writeFlash` calls `flashSizeBytes()`,
which only parses `"KB"`/`"MB"` substrings and returns `-1` for anything else. Every file then fails
`data.length + address > -1`, so `writeFlash` throws `File 1 doesn't fit in the available flash`
before erasing or writing a single byte — a silent-looking failure with no board activity at all.
(`parseFlashSizeArg()` would likewise reject it, since `chip.FLASH_SIZES` only has `1MB`…`128MB`.)

Passing the real size is better than the other legal option, `"keep"`: `"keep"` skips the bounds check
entirely, whereas a literal size both patches the header correctly and gives a free
does-it-fit-in-flash guard on top of our own app-partition check.

Pass **`flashMode: "keep"` and `flashFreq: "keep"`** rather than naming `dio`/`80m` explicitly. The
shipped bootloaders are already built `dio_80m`, so `keep` preserves exactly the intended settings —
and it matters on ESP8266, where the *application* image sits at the bootloader offset and so would
itself be rewritten with mode/frequency settings its flash may not support. Only the size gets
patched.

### Octal (OPI) flash is not supported — detect and refuse

`FlashModeValues` is `"keep" | "dio" | "qio" | "dout" | "qout"` — there is **no `opi`**. So ESP32-S3
modules with octal flash (ESP32-S3-WROOM-2, 16/32 MB) cannot be flashed by esptool-js in their native
mode. This is the one real S3 gap; flash *size* detection is fine (see below).

These boards must be identified and refused with an explanatory message rather than half-flashed into
a dead state. A practical signal is `detectFlashSize()` landing on its unrecognized-capacity fallback
on an S3 — OPI flash not answering a standard RDID in default SPI mode is the likely cause. This
needs confirming against a real WROOM-2 before the message is written as a certainty.

---

## No board dropdown — detect the chip

esptool-js supplies everything needed to pick the base without asking the user:

| What | How |
|---|---|
| Chip | `esploader.chip.CHIP_NAME` after `await esploader.main()` → `"ESP32-C3"` |
| Flash size | `await esploader.detectFlashSize()` → reads the JEDEC capacity byte (`readFlashId() >> 16 & 0xFF`) against `DETECTED_FLASH_SIZES` |
| Bootloader offset | `esploader.chip.BOOTLOADER_FLASH_OFFSET` → `0x0` / `0x1000` / `0x2000` |
| Extra display info | `getChipDescription()`, `getChipRevision()`, `getFlashVendor()`, `getPsramCap()` |

Base selection is therefore `f(chip, flashSize)`. Pin variants (`ESP8266_D1`,
`ARDUINO_LOLIN_C3_PICO`, `ARDUINO_LOLIN_S2_MINI`, S3T3 …) are irrelevant here — the bootloader and
partition table depend only on chip, flash mode/freq and partition scheme. Board differences are
already covered by *which OTA file the user picks*.

### Flash-size detection is chip-agnostic, including S3

`DETECTED_FLASH_SIZES` is defined **once** in the whole bundle, on `ESPLoader` itself rather than on
any ROM class — so an S3 takes exactly the same path as a C3. The table maps the JEDEC capacity byte:

```
0x16 → 4MB    0x17 → 8MB    0x18 → 16MB   0x19 → 32MB   0x1A → 64MB   0x1B → 128MB
```

plus the `0x20–0x22` and `0x32–0x3A` alternate vendor encodings. Every realistic S3 board (4/8/16/32
MB) reports correctly, so the tool can pick the right partition table without asking the user which
board they have.

`getFlashCap()` (eFuse `EFUSE_BLOCK1 + 12`, bits 27–29) is available as a secondary cross-check, but
it reports *in-package* flash capacity only and is meaningless for modules with external flash — so
it is a sanity check, not the primary source.

**One trap:** `detectFlashSize()` falls back to `"4MB"` with only a log line when the capacity byte
is unrecognized. That is exactly the case that would brick a 2 MB board — and on an S3 it is also the
likely signature of unsupported octal flash. Always display the detected size, and when it came from
the fallback rather than a real table match, require explicit confirmation instead of proceeding.

Because distinguishing a real 4 MB from the fallback 4 MB requires the table, and because reading a
property off a minified bundle is a fragile dependency, the client keeps its own copy of the
capacity-byte map (`DetectedFlashSizes`) and derives both the size and the *was-it-guessed* flag from
that. It is a stable JEDEC convention, so the duplication is cheap.

---

## Deciding provision vs. app-only automatically

This can be decided with high confidence by reading the flash back before writing — `esploader`
exposes `readFlash()`, and with the stub loaded, reading ~7 KB is fast.

1. Read 3 KB at `0x8000`. Absent partition-table magic (`AA 50`) → no valid layout → **provision**.
2. Parse the on-device table and check the **app slot's position only** — `app0` at `0x10000`.
   Elsewhere → the board is laid out for something else → **provision**. Its size is not compared
   here; it becomes the limit the image is checked against once one is chosen (see the refusals).
3. Read 4 bytes at `chip.BOOTLOADER_FLASH_OFFSET`. Not `0xE9` → **provision**.
4. Read the first 4 KB of the on-device FS partition (offset from *its* table, not ours) and look for
   the littlefs superblock magic — the ASCII string `littlefs`. Present → a filesystem exists worth
   preserving → **app-only**.

Comparing only where the app slot starts, rather than the whole table, is deliberate. An app image
runs from any slot it fits in, so a board laid out differently from our scheme — a bigger app slot,
a filesystem elsewhere — is still perfectly safe to update app-only. That correctly covers a board
provisioned by an earlier version of this tool, or flashed by hand from PlatformIO with any stock
scheme (`min_spiffs`, `default`, `default_8MB`), instead of needlessly wiping its config.

**App-only also resets otadata.** A board that has taken a wireless OTA update may be booting from
`app1`, and would then ignore the app just written to `app0`. So the app-only path writes
`boot_app0.bin` at the otadata offset from the *board's own* table — exactly what a PlatformIO
upload does — which selects `app0` without touching the filesystem. If the table could not be read,
otadata is left alone and the log says the old firmware may keep booting.

That resolves the "is it virgin?" question definitively. The one residue is step 4's blind spot: a
matching partition table plus a valid LittleFS **belonging to a different project**. Flash contents
alone can't distinguish that without mounting the filesystem in the browser (see the LittleFS option
below, which this plan does not adopt).

The mitigation is to make the wrong guess cheap rather than to chase certainty:

- Default to **app-only** in that case and say so plainly in the UI ("existing config found — will be
  preserved"), with a **Provision instead (erases config)** button beside it.
- Stream the serial boot log after reset (see below). If the board comes up with the wrong
  project/WiFi, the user hits Provision and loses ten seconds.

So: automatic, with the residual ambiguity surfaced rather than guessed, and a one-click recovery.

---

## Writing config at flash time

The firmware keeps config in **LittleFS, not NVS** — `src/system/fs.h` does `#define ESPFS LittleFS`,
and the layout is `data/wifi/<ssid>` (content = password) plus `data/frugal_iot/`. So the partition
to pre-write would be the filesystem.

It is also **already solved without the flasher**: `src/system/captive.cpp` is a captive portal whose
"main use is for setting the WiFi settings", with `addString`/`addNumber`/`addBool` over arbitrary
`topicTwig`s. Pre-writing config is a convenience for bulk provisioning, not a requirement.

Three routes, in the order this plan prefers them:

1. **Captive portal (v1 — no new code).** Flash, then the user joins the board's AP and configures it.
   Works today.
2. **Serial hand-off (v2 — small firmware addition).** We still hold the serial port after flashing.
   Keep it open and let the firmware accept `topicTwig value` pairs on serial —
   `System_Captive::dispatch` already consumes that shape, so it reuses existing plumbing. Bonus: it
   becomes a *re-configure* tool, not just a provision-time one.
3. **Build a LittleFS image in the browser (not adopted).**
   [`littlefs-project/littlefs-js`](https://github.com/littlefs-project/littlefs-js) (MIT, emscripten
   build of upstream littlefs) or [`hurzhurz/littlefs-image-creator`](https://hurzhurz.github.io/littlefs-image-creator/)
   (`lfs.js`, 193 KB, license unstated on the repo). Neither is on npm, so this means committing a
   ~200 KB wasm/asm.js blob, and it couples the client to the firmware's exact geometry: block size
   4096, block count = FS partition size / 4096 (`0x20000` = 128 KB under `min_spiffs`, so only 32
   blocks), and the littlefs *on-disk version* — a v2.0/v2.1 mismatch presents as an unformatted
   filesystem, silently wiping the config just written. Not worth it to replace a working captive
   portal; revisit only if high-volume provisioning makes the AP-join step the bottleneck.

**Worth building regardless:** stream the serial boot log into the flasher UI after reset. We own the
port already, it confirms the flash actually booted, and it shows the AP name to join.

---

## Base bundles

Committed to this repo and served by the existing static handler. Because the parts vary along
independent axes (see above), they are stored **de-duplicated** rather than as a chip×size matrix:

```
base/
  boards.json
  boot_app0.bin                  8 KB   — one file for everything
  bootloader/
    esp32c3.bin                 ~24 KB  — dio_80m, any flash size
    esp32s2.bin
    esp32s3.bin
  partitions/
    min_spiffs.bin               3 KB   — chip-independent (Arduino stock, 4 MB)
    min_spiffs.csv                      — provenance for the above
    default_8MB.bin                     — Arduino stock, see below
    default_8MB.csv
    default_16MB.bin
    default_16MB.csv
```

Target chip set: **ESP8266** (no base needed at all), **ESP32-C3**, **ESP32-S2**, **ESP32-S3**.
`min_spiffs` for the smaller chips, per Frugal IoT convention.

### Partition schemes: the stock tables PlatformIO uses

Every scheme is Arduino's own, unmodified, so a board provisioned here has exactly the table a
PlatformIO upload of the matching env writes. That is the point: a USB upload from PlatformIO onto a
board provisioned here — or the reverse — rewrites the table with an identical one, and the
filesystem (with the board's WiFi and MQTT config) stays where it is.

| Partition | Type/Subtype | `min_spiffs` (4 MB) | `default_8MB` | `default_16MB` |
|---|---|---|---|---|
| `nvs` | data/nvs | `0x9000` `0x5000` | `0x9000` `0x5000` | `0x9000` `0x5000` |
| `otadata` | data/ota | `0xe000` `0x2000` | `0xe000` `0x2000` | `0xe000` `0x2000` |
| `app0` | app/ota_0 | `0x10000` `0x1E0000` | `0x10000` `0x330000` | `0x10000` `0x640000` |
| `app1` | app/ota_1 | `0x1F0000` `0x1E0000` | `0x340000` `0x330000` | `0x650000` `0x640000` |
| `spiffs` | data/spiffs | `0x3D0000` `0x20000` | `0x670000` `0x180000` | `0xC90000` `0x360000` |
| `coredump` | data/coredump | `0x3F0000` `0x10000` | `0x7F0000` `0x10000` | `0xFF0000` `0x10000` |

**What is relied on:** `app0` is at `0x10000` in every scheme, so the app-only path always writes
there. Its size varies, and an image fits any slot it is no bigger than — so the same
`firmware.bin` from a 4 MB build flashes to an 8 or 16 MB board, and a wireless OTA moves it between
`app0` and `app1` regardless. The image is checked against the slot actually on the board.

An earlier version of this plan used custom `frugal_8mb`/`frugal_16mb` tables (`min_spiffs` app
slots, all surplus to LittleFS). They were dropped because the firmware's PlatformIO envs build for
the board default, and a PlatformIO upload onto a board provisioned with a different table moves the
filesystem and loses its config.

**Keep the label `spiffs`, even though the content is LittleFS.** Arduino's LittleFS mounts by
partition label, defaulting to `"spiffs"`
(`LittleFS.h`: `begin(bool formatOnFail = false, const char *basePath = "/littlefs", uint8_t maxOpenFiles = 10, const char *partitionLabel = "spiffs")`).
Renaming the partition to `littlefs` would stop the firmware mounting it unless `begin()` is also
changed. Not worth the coupling.

The `.csv` files are copied from the core's `tools/partitions/`, and the `.bin` generated from them
with the core's `tools/gen_esp32part.py` — or harvested from `.pio/build/<env>/partitions.bin` of a
build using that scheme.

`boards.json` maps a detected `<chip>-<flashsize>` to the parts to use, so lookup after detection is
a single key:

```json
{
  "schemeByChipAndSize": {
    "ESP32-C3-4MB": "min_spiffs",
    "ESP32-S2-4MB": "min_spiffs",
    "ESP32-S3-4MB": "min_spiffs",
    "ESP32-S3-8MB": "default_8MB",
    "ESP32-S3-16MB": "default_16MB"
  },
  "bootloadersByChip": {
    "ESP32-C3": [
      {"idfVer": "v5.5.5", "core": "3.3.12", "path": "bootloader/v5.5.5/esp32c3.bin"}
    ]
  },
  "otadata": "boot_app0.bin",
  "coreVersion": "esp32-3.3.11",
  "version": 1
}
```

Adding a flash size is one line here plus one `partitions/*.bin`. An unlisted `<chip>-<flashsize>`
combination is a clean "unsupported board" message, not a guess.

The three regions to write, with offsets derived rather than hardcoded:

- `bootloader` → `esploader.chip.BOOTLOADER_FLASH_OFFSET`
- `partitions` → `0x8000`
- `otadata` → **parsed out of `partitions.bin`**

### Parse the partition table

`partitions.bin` is a flat array of 32-byte records: magic `AA 50` (2), type (1), subtype (1),
offset (u32 LE), size (u32 LE), 16-byte label, flags (u32). Type `0x00` = app (subtype `0x00`
factory, `0x10` ota_0), type `0x01` = data (subtype `0x00` otadata, `0x02` nvs, `0x83` littlefs).

~30 lines of parsing yields:

- the **otadata** offset → where `boot_app0.bin` goes
- the **app slot** offset and size → where the app goes and how large it may be
- the **FS slot** offset and size → what to probe in step 4 of the provision/update decision

So the app's flash address is data-driven from the selected base, never a hardcoded `0x10000`, and
the "does this app fit?" check comes free.

### Record the core version

An Arduino-core 3.x bootloader boots 3.x apps fine, but crossing a major core version can require
re-provisioning. `coreVersion` in `boards.json` makes a stale base visible rather than mysterious,
and needs refreshing when the firmware's core is bumped.

### Contributing a new board

Since the boards belong to users of this project, document the harvest path so a contributor can add
support without touching the client code:

1. Build the firmware for the board.
2. If the **chip** is new, add its bootloaders to `base/bootloader/<idfVer>/` and to `bootloadersByChip` — one per IDF release, tagged with the `v5.x` string inside it.
3. If the **flash size** is new, copy the core's stock CSV for it — the one the board's PlatformIO
   env uses — and commit both it and the generated `.bin` to `base/partitions/`.
4. Add one `"<CHIP>-<SIZE>": "<scheme>"` line to `schemeByChipAndSize`.

`boot_app0.bin` never needs touching, and the app binary never needs rebuilding for a different flash
size.

---

## Refuse-before-writing checks

All four are **refusals, not warnings** — a bad combination here means a board that doesn't boot.

1. Detected chip must match the base's `chip`.
2. App image: byte 0 == `0xE9`, and for ESP32-family images `chip_id` (u16 LE at offset 12) ==
   `esploader.chip.IMAGE_CHIP_ID` (0=ESP32, 2=S2, 5=C3, 9=S3, 12=C2, 13=C6, 16=H2 — the ROM classes
   expose it). This catches the classic "C3 build onto a D1 Mini".
3. App byte length ≤ app-slot size — the board's own slot for an app-only write, the base scheme's
   when provisioning. Catches a `default_8MB` build too big for a `min_spiffs` board. A too-big image
   is refused rather than provisioned automatically, since provisioning erases the board's config;
   the message says when "Provision instead" would make it fit.
4. `detectFlashSize()` must produce a `<chip>-<flashsize>` key present in `schemeByChipAndSize` — and
   if the size came from the `"4MB"` fallback, require confirmation (and on an S3, warn about octal
   flash).

---

## Client changes

### 1. Dependency and import maps

`esptool-js` (0.7.1) is mapped to `/node_modules/esptool-js/bundle.js` in the import maps of the pages
(`index.html` is the one that uses it). It is loaded **lazily** — `esptoolImport()` runs on the first Connect — so the
library never hits a plain dashboard page load.

### 2. The `mqtt-flash` element in `flash.js`

Its own module, imported by `dashboard.js` for the Flash card on the project's back. It has no
MQTT topic, so it extends `HTMLElementExtended` directly rather than `MqttReceiver`.

Renders: a **Connect** button, a detected-hardware line, an app-source selector (local file or one of
the listed OTA files), a **Flash** button, a progress bar, and a `<pre>` log driven by esptool-js's
`IEspLoaderTerminal` (`{clean, write, writeLine}`) and then by the post-reset boot log.

State refs go in `this.state.elements` and update in place, per the existing pattern.

### 3. The Flash card

The flasher is a card on the project's back, shown only with the OTAFLASH capability and only where
`'serial' in navigator`.

### 4. ⚡ on the OTA file list

The OTA card lists directories (`myproject/node42`, `+/esp32c3`), each holding a `firmware.bin`; the ⚡
beside each selects that file as the flash source (see "The ⚡ across two cards" below).

Fetching the bytes needs `fetch(url)` → `new Uint8Array(await res.arrayBuffer())`. `GET()` from
html-element-extended parses JSON and won't do here.

### 5. Flash sequence

```javascript
const port = await navigator.serial.requestPort();        // synchronous in the click handler
const transport = new Transport(port, tracing);
const esploader = new ESPLoader({transport, baudrate, terminal});  // as Espressif's own page builds it
await esploader.main();                                   // detect, stub, baud change, flash id
// … flash size from the flash id, pick base, read back flash, decide provision vs app-only, refusal checks …
await esploader.writeFlash({
  fileArray,                                              // [{data: Uint8Array, address: number}, …]
  flashSize: '4MB', flashMode: 'dio', flashFreq: '80m',   // a literal size - see "Other bring-up fixes"
  eraseAll: provisioning, compress: true, reportProgress,
});
// an S2 on native USB: restart by its RTC watchdog; otherwise:
await esploader.after('no_reset_stub');                   // the monitor resets it, once, after reopening
await transport.disconnect();
// … monitor reopens the port, resets the board, streams the boot log …
```

The `ESPLoader` used is a subclass made in `steppedReads()`, which corrects two things in esptool-js -
see "esptool-js in a browser" below.

`fileArray.data` is a **`Uint8Array`** — older 0.4.x tutorials pass a binary string; that API is
gone. A full provision is one `writeFlash` call with four entries, so the user connects once and the
board resets once.

### 6. Baud rate

A Speed menu, default 921600. Raising it means closing and reopening the port, which on a CH340 D1 Mini
resets the ESP8266; esptool-js notices ("The board reset while the serial port was reopened") and
carries on at 115200, so the flash is only slower. Choosing 115200 for an ESP8266 avoids the reset.

### 7. MD5 verification

`calculateMD5Hash` is optional in `FlashOptions`, and esptool-js ships no MD5 of its own. `hash-wasm`
(what the server uses) is async and cannot satisfy the sync `(Uint8Array) => string` signature. It is
omitted, and `writeFlash` skips verification without complaint (confirmed on a board).

### 8. Async style

esptool-js is promise-native, so this is an acknowledged exception to CLAUDE.md's callback
preference: keep one `async` function and bridge to a callback at the boundary so calling code stays
callback-style.

### 9. i18n

Every new string added to all four language sections (EN/FR/HI/ID). Use `textContent` — literal
strings passed as `el()` *children* bypass translation entirely.

---

## Server changes (frugal-iot-server)

### 1. Required: a route to download an OTA binary

`/ota_list/:org` returns directory names only. Phase 4 above needs the bytes. Add, mirroring the auth
of the existing `/ota_delete` route (`frugal-iot-server.js:900`):

```javascript
app.get('/ota_get/:org/*remainingpath',
  loggedInOrFail,
  can_OTAUPDATE,
  (req, res) => {
    const remainingpath = req.params.remainingpath.join('/');
    res.sendFile(`${config.server.otadir}/${req.params.org}/${sanitize(remainingpath)}/firmware.bin`);
  }
);
```

Do **not** reuse the existing `GET /ota_update/:org/:project/:node/:attribs`
(`frugal-iot-server.js:708`) for this. It is intentionally unauthenticated (nodes call it) and applies
MD5/304 logic that would return `304` instead of bytes.

### 2. No change needed: serving `base/`

The client directory is `config.server.htmldir`, served by `express.static` under **`/dashboard`** —
not by the `publicdir` catch-all, which is a different directory. So the base files are reachable at
`/dashboard/base/...`, and the client must therefore use a **relative** URL (`./base`), exactly as
`CssUrl = './frugaliot.css'` already does. An absolute `/base/...` would 404.

Two caveats:

- That handler sets `immutable, maxAge: 1 day`. If a base binary is ever corrected in place, browsers
  hold the stale copy for a day. Cheap fix — carry the `version` from `boards.json` as a query string
  when fetching the parts.
- A relative URL means the flasher only works on a page served from the client directory. That is
  fine for the OTA tab, but the flasher could not be dropped into an externally hosted
  `index-embedded.html` without switching to an absolute base URL.

### 3. Verify only: no restrictive `Permissions-Policy`

Web Serial in a top-level page needs no special header, but a `Permissions-Policy` response header
that omits `serial` would block it. Confirm the server sends none; if the flasher is ever placed in
an iframe, the *parent* page needs `allow="serial"` on the iframe.

### 4. Explicitly not needed: COOP/COEP

`Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` are only required for
`SharedArrayBuffer`, which none of this uses. Adding them would break other things for no benefit.

---

## Phasing

| Phase | Delivers | Server change | Status |
|---|---|---|---|
| 1 | `MqttFlash` element; local `.bin`; chip + flash-size detection; app-only flash at the detected app-slot offset; progress + esptool log | none | built |
| 2 | Base bundles committed for C3/S2/S3; partition-table parsing; full provision in one `writeFlash`; all four refusal checks | none | built |
| 3 | Read-back detection of provision vs. app-only, with the override button; serial boot log streamed after reset | none | built |
| 4 | ⚡ on the OTA file list — flash a server-hosted binary | `/ota_get` route | built |
| 5 | *(optional)* serial config hand-off, needs a firmware addition - planned in CONFIG_PLAN.md | none | not started |

### The bootloader must come from the same framework as the firmware

**This was the root cause of a long debug and is the single most important thing on this page.**

Base bootloaders must be generated from the framework the firmware is *built against*, not from
whatever ESP32 core happens to be installed. Frugal IoT builds with **pioarduino's**
platform-espressif32, so:

```bash
esptool --chip esp32c3 elf2image --flash-mode dio --flash-freq 80m --flash-size 4MB \
  -o base/bootloader/v5.5.5/esp32c3.bin \
  ~/.platformio/packages/framework-arduinoespressif32-libs/esp32c3/bin/bootloader_qio_80m.elf
```

Note it is the **`qio_80m` ELF with the header patched to DIO** — that is what pioarduino does, and the
result is byte-identical to `.pio/build/<env>/bootloader.bin`. The Arduino IDE core's `dio_80m` ELF
produces a *different* binary (18688 vs 19520 bytes) which does not work **with pioarduino firmware**.

That difference is the build *variant*, not the release: from the **same** 3.3.12 libs, `qio_80m`
patched to DIO is 19536 bytes and `dio_80m` is 18688 (C3; S2 and S3 likewise, ~18000 bytes differing).
pioarduino and the Arduino core ship the same libs for a given IDF release, so one bootloader per
release serves both toolchains.

**Which variant follows the board, not the chip.** PlatformIO picks the ELF by the board definition's
`flash_mode` and always writes a DIO header: `qio` boards (`lolin_c3_mini`, `nologo_esp32c3_super_mini`,
`lilygo-t3-s3`, `heltec_wifi_lora_32_V3`) get `qio_80m`, `dio` boards (`lolin_s2_mini`) get `dio_80m`.
`boards.json` `bootloaderVariantByChip` records the exception — S2 is `dio_80m` — and everything else
is `qio_80m`. We ship what PlatformIO builds for *our* boards, since that is what the firmware has been
run with. A chip with boards of both kinds would need the variant chosen per board, which the flasher
cannot know from the chip id.

**The symptom is deeply misleading.** With a mismatched bootloader the board boots, the app runs, and
sensors, WiFi scanning and MQTT queuing all work — but LittleFS fails:

```
E esp_littlefs: lfs.c:1383:error: Corrupted dir pair at {0x0, 0x1}
E esp_littlefs: mount failed,  (-84)
E [LittleFS.cpp:107] format(): Formatting LittleFS failed! Error: -1
```

Nothing points at the bootloader. Hours went into littlefs disk formats before spotting it.

**The diagnostic that finds it in seconds:** compare the ROM banner's second-stage loader sizes
between a known-good IDE flash and one of ours.

| | |
|---|---|
| after an IDE flash (works) | `load:0x3fcd5820,len:0x110c` `len:0xb54` `len:0x2f8c` |
| after ours, wrong bootloader | `load:0x3fcd5820,len:0x1010` `len:0x9f4` `len:0x2ea4` |

Different lengths mean different bootloaders. Always check this first when a provisioned board
misbehaves in any way.

### The filesystem partition is left erased — the firmware formats it

Provisioning writes **four** regions (bootloader, partition table, otadata, app) and deliberately does
*not* touch the filesystem partition. `LittleFS.begin(true)` formats it on first boot, and the log
reads:

```
LittleFS E esp_littlefs: ... Corrupted dir pair at {0x0, 0x1}   <- expected, partition is erased
E esp_littlefs: mount failed,  (-84)                             <- expected
[E] disableCore0WDT()                                            <- format() running
initialization done.                                             <- formatted and mounted
Creating:/frugal_iot ... Creating:/mqtt                          <- directories created
```

Those first two error lines are normal on a freshly provisioned board and are **not** a fault.

This was not obvious. An earlier iteration shipped pre-formatted blank images because `format()` was
failing with `-1` — but that turned out to be the bootloader mismatch above, and once the bootloader
was right the firmware formatted its own partition without help. The machinery was removed. Recorded
in case it is ever needed again (an **ESP8266** would need it, since its `ESPFS.begin()` takes no
format-on-fail argument):

- pioarduino's builder uses **`littlefs-python`**, not `mklittlefs`, with
  `read_size=1, prog_size=1, cache_size=block_size, lookahead_size=32, block_cycles=500, name_max=64,
  disk_version=2.1`. `prog_size=1` is the critical one — other tools pad metadata commits to 128 or
  256 bytes, whose CRCs then fail to validate and produce `Corrupted dir pair`.
- `mklittlefs` 0.2.3 emits disk 2.0 with 256-byte padding; `@wasm-os/mklfs` 0.1.0 emits disk 2.1 but
  `name_max` 255, over `CONFIG_LITTLEFS_OBJ_NAME_LEN=64`, with no wasm export to change it. **Neither
  produces a mountable image.**
- A blank filesystem is 8 KB whatever the partition size — only the superblock pair has content.

### Other bring-up fixes worth remembering

- **`flashSize` must be a literal size string.** `writeFlash`'s `flashSizeBytes()` only parses
  `"KB"`/`"MB"`; `'detect'` becomes `-1` and every file fails its fits-in-flash check, throwing before
  a single byte is written.
- **Never let a failed diagnostic read default to erasing.** `deviceInspect` originally treated an
  unreadable board as "needs provisioning", which silently erased a working board.
- **`readFlash` waits `FLASH_READ_TIMEOUT` = 100 s** for its first packet. It is set to 8 s, and every
  read is bounded as well, or Connect appears to hang. A read that gives up must really stop: one left
  waiting steals the reply to the next command.
- **`eraseAll` is silently ignored unless the stub is running** (`IS_STUB && eraseAll`).
- **`base/` is served `immutable, maxAge: 1 day`.** `boards.json` must be fetched with
  `cache: 'no-cache'` and the part binaries cache-busted with its `version`, or edits are invisible
  for a day and you debug a stale manifest.
- **Verify writes before resetting.** Provisioning reads the partition table back and reports whether
  it matches. Reading the *filesystem* back after a boot is useless — the app rewrites block 0 on its
  first mount attempt, so a post-boot readback never shows what was written. That trap cost real time.

### What is verified, and what still needs a board

Verified without hardware: partition tables round-trip to the intended geometry (app slot identical in
all three schemes, each table summing exactly to its flash size); parsing of real `partitions.bin`
files, of erased flash, and of garbage; littlefs superblock detection; `imageChipId`; `boards.json`
internally consistent and every referenced file present; base files served correctly at
`/dashboard/base/...` and byte-identical over HTTP; `/ota_get` returns 401 unauthenticated.

Confirmed on hardware (ESP32-C3, 4 MB): ⚡ selects a server-hosted binary; `Connect board` resolves it
to `4MB (min_spiffs)`; **app-only flash writes and verifies** — 1365808 bytes (828304 compressed) at
`0x10000` in 10.8 s, followed by a successful hard reset. `calculateMD5Hash` being omitted is fine —
`writeFlash` skips verification without complaint.

Three bugs fixed during bring-up:

1. `flashSize: "detect"` made `writeFlash` throw before touching the board (see above).
2. Any flash attempt releases the loader, so the Flash button correctly stayed disabled but gave no
   visible reason. Errors now render in the status area with a "reconnect" prompt.
3. The boot log was hard-coded to 115200 and its read loop could not time out. `reader.read()` never
   resolves on a silent port and the `while (Date.now() < deadline)` condition is only tested
   *between* reads, so a quiet board hung the whole operation with no closing marker. The loop now
   races each read against the deadline, always terminates, and says why it saw nothing.

### Serial monitor

The log is a real monitor, not a fixed capture: it streams until **Stop monitor** is pressed. The
original 25-second window turned out to be an arbitrary cutoff that ended a working log mid-stream,
so the timeout now covers only the case where *nothing at all* arrives — once the first byte lands,
plain `read()` runs indefinitely and `monitorStop()` settles the pending read with `cancel()`, so no
polling is involved.

`Monitor` also works standalone, requesting a port if none is held, so a running board can be watched
without flashing it. It is stopped before `Connect` since esptool cannot open a port the monitor holds.

It also survives the port going away, and follows the device to the port it comes back as. Chrome
does not revive a `SerialPort` whose device went away: a board that resets or is replugged on native
USB re-enumerates and appears as a *new* object, so reopening the one being held fails for ever.
`monitorCandidates()` therefore asks `navigator.serial.getPorts()` on every attempt and tries each
granted port whose `getInfo()` matches the device's vendor and product ids, keeping whichever opens -
and putting it in `state.port`, so Connect and Flash use the live one too. A port that never went
away is returned by `getPorts()` as the same object, so the ordinary case is unchanged.

A matching USB device is required, never merely a port that happens to be there. A Mac always offers
Bluetooth-Incoming-Port and debug-console, and quietly monitoring one of those is worse than not
reconnecting at all; neither has a `usbVendorId`. When the port being held has no vendor id either -
the user picked something that is not a USB device - there is nothing to match on, so only that port
is retried rather than guessing at a replacement. A frugal-iot node deep-sleeps between readings, and on native
USB that takes the serial port with it - the stream ends and the port cannot be opened again until
the board wakes, which is normal operation rather than a fault. `monitorRun()` therefore loops:
anything but **Stop** leads back to waiting for the port, retrying every `MonitorRetryMs` and saying
so once per outage rather than once per attempt. Two things are deliberately first-pass only - the
RTS pulse that restarts the board (a reconnect must not reset a board that has just woken) and the
25s silence deadline that catches a wrong monitor speed. After that a `read()` with no deadline is
exactly right: it settles when the board wakes, or when Stop cancels it.

One case matches on vendor alone. An S2 restarted out of its ROM loader comes back as the *app's* USB
device - Espressif's vendor id, another product id - so for that one search (`state.stalePort`) any
granted Espressif port will do. If the page has never been given that device, nothing can open it;
the log says so, and Monitor then asks for a port. The loader's own port can still open in the moment
before the restart, and that must not end the search.

### Serial monitor speed

frugal-iot's `startSerial()` picks the rate by toolchain, so the boot log needs a selector rather
than a constant:

| Build | Rate |
|---|---|
| PlatformIO | `SERIAL_BAUD`, default **460800** |
| Arduino IDE | **115200** |
| ESP8266 ROM boot messages | 74880 |

Two further reasons a boot log can be legitimately empty, both reported in the log rather than left
mysterious: the firmware only prints when built with **`ANY_DEBUG`**, and `startSerial()` deliberately
waits 5 s before its first line (hence a 25 s capture window).

**Full provisioning is confirmed working** on an ESP32-C3 4 MB (LOLIN C3 Pico, `min_spiffs`): erase,
bootloader, partition table, otadata, blank filesystem and app in one pass, after which the board
mounts LittleFS, creates its `/wifi`, `/frugal_iot`, … directories and brings up the captive portal at
192.168.4.1. App-only update is confirmed too.

Confirmed with the filesystem partition left erased: the firmware formats and mounts it itself, so no
blank-filesystem image is shipped.

Since confirmed on boards, with esptool-js 0.7.1: ESP32-C3 (LOLIN C3 Pico) provisioned with the v5.5.5
bootloader, and the wrong-chip and wrong-IDF refusals leaving it untouched; ESP32-S3 (Heltec WiFi LoRa
32 V3); ESP32-S2 (LOLIN S2 Mini, on native USB - see below); ESP8266 (D1 Mini, CH340) end to end.
What is still open is under "Open questions".

### esptool-js in a browser — what the S2 and ESP8266 found

Both were working from Node (esptool-js driven through the `serialport` package against the same
board) while failing in Chrome, which is the quickest way to tell a library fault from a browser one.

- **Chrome drops the tail of a read burst from a native-USB chip.** esptool-js's `readFlash` asks the
  stub for 4 KB packets with up to 1024 unacknowledged. On the S2, Chrome delivered 939 bytes of a
  4 KB packet and nothing more; the stub, having sent it all, then waits for an ack for ever, so the
  next command - often the flash - gets no answer either. `steppedReads()` overrides `readFlash` to ask
  for 256-byte packets, one at a time, and reads the stub's closing MD5 so it cannot answer the next
  command. Espressif's own esptool-js page never reads flash, which is why it flashed the same S2
  without trouble. A larger WebSerial buffer and staying at 115200 were both tried and did not help.
- **esptool-js's ESP8266 SPI commands are wrong.** Its ESP8266 target marks the absent
  `SPI_MOSI_DLEN` register with `0` where `runSpiflashCommand` tests for `null`, so it drives the flash
  through the ESP32's registers: the flash ID reads 0 and the size cannot be detected. esptool-py has
  `None`. `steppedReads()` corrects it before any SPI command. A flash chip that does not answer is now
  refused outright rather than left to the "flash anyway" box.
- **The S2 on native USB needs IO0 held while plugging in.** Its USB is the chip's own, so the app and
  the ROM loader are different USB devices. Without the button, Connect resets the app into the
  loader, the board re-enumerates, and the first attempt finds nothing; the page has no permission
  for the new device, so retrying from code cannot reach it (PlatformIO's esptool-py fails every other
  run the same way). Connect says to click again and pick it. Holding IO0 leaves it in the loader.
- **The S2 is restarted by its watchdog after a flash.** Its ROM ignores the DTR/RTS reset, and
  esptool-js's "hard reset" only toggles RTS. `usbOtgReset()` arms the RTC watchdog as esptool-py does -
  only on chips whose target defines those registers (the S2), and not when the loader was entered from
  the app over USB, which is latched and would restart into the loader again; then it says to press
  RESET. The monitor then follows the board to the app's device (see "Serial monitor").
- **Tracing:** `?flashtrace` keeps the last 40 lines of esptool's byte trace and writes them into the
  flasher's log when a read or a flash fails. The full trace is megabytes. A USB disconnect is logged
  too, which tells a chip that reset from one that stopped answering.

---

## Next steps

### 1. Arduino-IDE-built firmware needs a different bootloader — DONE

A bootloader from another IDF release than the app is what broke LittleFS (or so it looked — see the
variant note under "The bootloader must come from the same framework"). So there is one bootloader
per IDF release for C3, S2 and S3 (now `v5.5.5`, for PlatformIO's pinned core 3.3.12, and `v5.5.6`,
for the Arduino IDE's 3.3.13), and the flasher **reads the release out of the
app image** to choose: every ESP-IDF app carries an `esp_app_desc_t` at `0x20` (magic `0xABCD5432`)
with `version`, `project_name`, `time`, `date` and `idf_ver`.

- `appDescription()` parses it, and selecting a file logs `Built with ESP-IDF v5.5.5 (…)`.
- `boards.json` `bootloadersByChip` lists each bootloader with the `idfVer` string inside it; a test
  keeps the tags true to the binaries.
- `bootloaderFor()` picks the one whose `idfVer` equals the app's, and **refuses to provision** if
  none does. An older release is told to update the Arduino IDE or PlatformIO platform; a newer one is
  told the flasher is behind. An image with no descriptor (ESP8266) gets the first. App-only updates
  write no bootloader, so they are never checked.

`v5.5.4` (core 3.3.9) was shipped too and has been dropped, since everything is now built on v5.5.5. Its
S2 and S3 bootloaders could not be re-checked once PlatformIO had updated, and the S2 one was probably
the wrong variant. Firmware still on v5.5.4 can be updated app-only, but is refused when provisioning.

Provisioning with the v5.5.5 bootloader is confirmed on a C3, an S2 and an S3 with PlatformIO builds.
An Arduino-IDE build has not been provisioned (see "Open questions"). The `v5.5.6` bootloaders (Dec
2026, from the Arduino IDE's 3.3.13 libs, built with the recipe above) match what check:bootloaders
rebuilds, but have not been on a board.

**Release check:** `npm run check:bootloaders`, run by frugal-iot-demo's `scripts/release.zsh` (stage 1,
with `--update`; `--no-fetch` there makes it `--offline`). We do not develop in the Arduino IDE, so a
new core can go unnoticed — and firmware built with it is refused until its bootloader is shipped. It
finds the released cores of each toolchain — the Arduino core from its package index, and pioarduino's
from its release titles — and checks that the IDF the newest Arduino core of the installed major is
built on (from pioarduino's release titles, which use the same core numbers) has a bootloader here.
`--update` brings an out-of-date Arduino core up first, within the major version installed
(`arduino-cli core install esp32:esp32@<newest of that major>` — not `core upgrade`, which would cross
a major — run with `--config-file ~/.arduinoIDE/arduino-cli.yaml`, because plain `arduino-cli` does not
read the IDE's config, which is where the ESP32 board manager URL is, and so never sees a new core). A new major version (3.x to 4.x) of either toolchain is reported as a `note` and neither
installed nor checked: moving to it is a decision, and needs its bootloader shipped first.
pioarduino is never updated by the check: `platformio.ini` pins a tagged release (e.g.
`releases/download/55.03.312/platform-espressif32.zip`), not the moving `stable`, so a newer release is
a `note`, and moving to it is an edit to `platformio.ini`. (`stable` cannot be relied on at all: `pio`
caches a download under its URL alone and renews the entry on every use, so it keeps handing back
whatever `stable` was the first time.) `-q` prints only what is wrong or worth knowing. Then each installed toolchain's bootloader, rebuilt from its
`qio_80m` ELF, must match the one shipped for its IDF release (the build date and trailing checksum
are ignored — two builds of one release differ only there), the newest installed must have an entry
at all, and no two entries may share a release. A toolchain not installed is skipped (`--strict`
fails instead). It compares against installed ELFs, not a reference build.

### 2. Writing WiFi config does bring the littlefs machinery back — so don't do it that way

*Worked out in CONFIG_PLAN.md: a `~`-prefixed line protocol over the serial port, applying a per-batch profile.*

Pre-writing `/wifi/<ssid>` files means *building* a littlefs image, which reintroduces the whole
generator problem: disk 2.1, `name_max` 64, `prog_size` 1, and no in-browser library that can produce
that combination (`@wasm-os/mklfs` cannot set `name_max` at all).

Given how sensitive this proved, prefer **serial config hand-off**: after flashing we still hold the
port, and `System_Captive::dispatch` already consumes `topicTwig value` pairs, with
`set/wifi/<ssid>` = password being an existing convention. The firmware then writes its own files
using its own littlefs, so there is no format coupling, a list of networks is natural, and it doubles
as a re-configure tool for boards already in the field. Small firmware addition; no client-side
filesystem generation.

**Reuse the intake the node already has.** The firmware does not need a new way to *apply* config —
only a new way to *receive* it. Today the same values arrive over HTTP: the captive portal builds a
form from `addString` / `addNumber` / `addBool` / `addButton`, and `addSTARoute` registers POST
handlers on the station interface, so config comes in as query/form key-value pairs, is turned into
`topicTwig` + value, and goes through `dispatch()` to `writeConfigToFS()`. MQTT `set/...` messages
land in the same place.

So the work is a **transport**, not a mechanism: read the same key-value pairs from USB serial and
feed them into that existing dispatch. That keeps one code path for HTTP, MQTT and USB, and means
anything configurable through the captive portal is automatically configurable at flash time. Worth
settling on the serial line format (a `topicTwig value` pair per line is enough, terminated so a
partial line is never applied) and whether the node echoes each accepted setting so the flasher can
confirm rather than assume.

### 3. Monitor needs Clear and Copy buttons — DONE

Clear (trash icon) and Copy (copy icon) sit beside Monitor and Reset board. Clear empties the log and the displayed
text; Copy writes the whole log (not just the selection) to the clipboard, and does nothing on an empty
log or a page with no clipboard (plain http). Neither says anything on success — a one-line "Copied"
would be a third string if it turns out to be missed.

### 4. `fs.cpp` reports a scary failure that isn't one — DONE

Most of it was already fixed in the firmware (`ce5e1f6`): the mount and format outcomes print
unconditionally, and a real failure says so rather than hiding behind `SYSTEM_LITTLEFS_DEBUG`. What
remained was the component's own error output on the ordinary first-boot path — `Corrupted dir pair`,
`mount failed (-84)`, a watchdog complaint from format. `System_LittleFS::pre_setup` now sets the
ESP32 log level to none across the first mount and the format, restores it (`CONFIG_LOG_DEFAULT_LEVEL`,
as the core's own `LittleFSFS::format()` does) before saying anything, and prints
`LittleFS would not mount (normal on a first boot) - formatting`. Only the failure case lets the
component speak again, by retrying the mount once so its error is visible. ESP8266 is untouched.

Firmware repo, branch `flasher`. A fresh provision of a C3 on core 3.3.12 booted cleanly.

### 5. ESP8266 end to end — DONE

Single whole image at `0x0`, no base bundle. Its `ESPFS.begin()` takes no format-on-fail argument, so
`fs.cpp` calls `format()` itself and no pre-formatted image is needed. Confirmed on a D1 Mini once
esptool-js's ESP8266 SPI bug was corrected (see "esptool-js in a browser").

### 6. S2 and S3 bootloaders — DONE

Checked the way the C3 was: built `s2_mini` and `lilygo_t3_s3_sx127x` with pioarduino 3.3.12 and
compared `.pio/build/<env>/bootloader.bin` with `base/bootloader/v5.5.5/`.

- **S3:** byte-identical, as shipped.
- **S2:** *not* identical — the real build is 19744 bytes (the `dio_80m` ELF, because `lolin_s2_mini` is a
  `dio` board) against our 20976 (`qio_80m`). The shipped S2 `v5.5.5` is now the `dio_80m` build and is
  byte-identical to the real one. See "Which variant follows the board".

The v5.5.5 S2 and S3 bootloaders boot and mount LittleFS on real boards.

### 7. Auto-detect chip type and refuse a binary built for the wrong chip — DONE

`appCheck()` compares the app image's `chip_id` (u16 at byte 12) with `esploader.chip.IMAGE_CHIP_ID`
and throws, now naming both chips: `c3-firmware.bin was built for ESP32-C3 (chip id 5), but this board
is ESP32-S3 - nothing was written` (an id with no name is given by number). Tested through `flash()`
against a fake loader, for an app-only update and for a provision, asserting **no write at all** — so
the bootloader is not laid down before the refusal. A test fails if the check is removed.

**esptool-js is not a second guard.** It looks at an image only when it is written at the bootloader
offset, and there it merely warns on a chip-id mismatch or skips its flash-parameter patching
(`_updateImageFlashParams`); an app at `0x10000` is never inspected. Our check is the only one.

The two related refusals are tested the same way: an app larger than the partition it would be
provisioned into (`... larger than the ... app partition of default_8MB`), and a `<chip>-<flashsize>`
absent from `boards.json` (`No base bundle for ESP32-S3 2MB`). The latter also had a gap: `flash()`
called directly, with no base built, would have thrown a `TypeError`; `appCheck()` now raises the
refusal first. Confirmed on a C3: S2 and S3 images, and an IDF v5.3.2 image when provisioning, were
each refused and the board kept running its firmware.

### The ⚡ across two cards

Since the project's back became cards (CARDS_UX.md 11) the OTA list and the flasher are separate
`mqtt-admin` elements, and the Flash card is not built until it is opened - so neither can hold a
reference to the other. The bolt fires `frugaliot:flashfile` on `document`; `mqtt-projectback` opens
the Flash card, scrolls to it, and calls `flashRemote()` on its `mqtt-admin`, which is the only
thing that can see the `mqtt-flash` in its own shadow root. The bolt is left out entirely without
OTAFLASH, since there is then no Flash card for it to open.

### 8. UI polish — DONE

- **Why Flash is grey is now said.** The status area gains "Choose a firmware file to flash" and
  "Connect a board to flash" (one or both), replacing "No board connected". The reasons that already
  had a line — an unsupported board, "Reconnect the board to flash again" — are unchanged.
- **The destructive case reads as destructive.** The full-provision warning is a red box rather than
  orange text, and the button itself says **Erase and flash** (red) instead of **Flash**, since the
  button is what gets clicked.
- **A reload no longer loses the firmware.** The chosen file — local or from the OTA card — is kept in
  IndexedDB (localStorage is too small for an image) and restored on the next load, logged and shown as
  "kept from last session" so a stale file cannot be flashed without it being said. It never replaces
  a file already chosen, and with no IndexedDB (a private window, quota) nothing is kept and nothing
  breaks. `appStore` is a seam so tests use an in-memory store.
- **Controls follow how they are used:** firmware file, Connect, Flash and its speed; the status and
  progress straight beneath them (they sat below the monitor controls, far from Flash); then Monitor,
  Reset, its speed, Clear and Copy with the log they act on; then Configure board.

Four new strings in four languages. Still open in the same spirit: the log sits between Flash and
Configure, which suits "flash, then watch it boot" but pushes Configure further down the page.

---

## Open questions

Each has the bench steps that would settle it. Serve the client from `frugal-iot-server`, open the
Flash card on the project's back in Chrome or Edge, and keep the flasher's log (the copy icon) for
anything that does not go as described. Adding `?flashtrace` to the page's address puts the end of
esptool's byte trace into the log when a read or a flash fails.

### Octal-flash S3 detection

Confirm on a real ESP32-S3-WROOM-2 that unsupported OPI flash shows up as `detectFlashSize()`'s
unrecognized-capacity fallback, so the refusal message can be stated as fact rather than a guess.

1. Choose any S3 firmware, e.g. `lilygo_t3_s3_sx127x/firmware.bin`.
2. Connect the WROOM-2 board.
3. **Look for:** `WARNING: flash size not recognised (capacity byte 0x…)`, then the line about octal
   (OPI) flash. **Write down the capacity byte.**
4. Do **not** tick "flash anyway".
5. If instead it reports a normal size such as `ESP32-S3-16MB`, the octal message is wrong: note the
   size and the Flash ID line, and do not flash.

### Provisioning 8 MB and 16 MB boards

Ship 4 MB only at first. Larger boards are still more expensive and not seen in practice, so
`min_spiffs` is the only scheme that needs to work on day one. `default_8MB` and `default_16MB` are the
stock tables, but provisioning with them is untested on real hardware. An unlisted
`<chip>-<flashsize>` already fails cleanly as "unsupported board".

1. Use an 8 MB S3. Provisioning erases the board's configuration, so use a board whose config can be
   lost.
2. Choose its firmware and Connect. **Look for:** the status line names `ESP32-S3-8MB` and
   `default_8MB`.
3. If it reads as already provisioned, click **Provision instead**. The button should say
   **Erase and flash** in red.
4. Flash. **Look for:** `Partition table write verified at 0x8000`, and a completed write at `0x10000`.
5. In the monitor, on the first boot: `LittleFS would not mount (normal on a first boot) - formatting`,
   then `LittleFS mounted`, and the captive portal coming up.
6. Reset the board: the second boot mounts LittleFS with no format.
7. Repeat with a 16 MB board if one turns up.

### An Arduino-IDE build, IDF v5.5.6

Provisioned on a C3, the flasher should accept it and write the v5.5.6 bootloader.
`npm run check:bootloaders` already shows that the bootloader rebuilt from the Arduino IDE's 3.3.13
core matches the shipped one for all three chips, so what remains is trying it on a board.

1. In the Arduino IDE with the esp32 core at 3.3.13 (IDF v5.5.6), choose **LOLIN C3 Pico** and build
   the frugal-iot sketch with **Sketch → Export Compiled Binary**. Use the app image
   `build/esp32.esp32.lolin_c3_pico/frugal-iot.ino.bin`, not `.merged.bin` or `.bootloader.bin`.
2. Choose it in the flasher. **Look for:** `Built with ESP-IDF v5.5.6`.
3. Connect the C3 and click **Provision instead**, then **Erase and flash**.
4. **Look for:** `Bootloader: ESP-IDF v5.5.6 (core 3.3.13)`, and the write completing.
5. Set the monitor speed to **115200**, since an Arduino-IDE build prints at that rate, and watch the
   first boot. LittleFS should format and mount as in the previous section.
6. If LittleFS reports `Corrupted dir pair` or `mount failed (-84)`, the bootloader does not suit this
   build. Compare the ROM banner's `load:… len:…` lines with a flash from the IDE itself (see "The
   bootloader must come from the same framework").
