# Architecture

*[Читати українською](ARCHITECTURE.uk.md)*

How the environment is built inside and **why it's built that way**. The file
list is visible without a document — what's valuable here is the reasoning
behind decisions, because that's what explains why something can't be
"simplified."

The project's main requirement: the program must behave in the browser
**exactly like it does on hardware**. Every decision below follows from that,
one way or another.

---

## The big picture

```
                     MAIN THREAD                        WORKER

  ┌──────────────┐   ┌──────────────┐         ┌──────────────────┐
  │   editor     │   │   LuaHost    │         │   LuaRuntime     │
  │   file       │──▶│              │         │                  │
  │   panel      │   │  virtual     │─files──▶│  wasmoon (Lua)   │
  └──────────────┘   │  card        │         │        │         │
                     │  (IndexedDB) │         │        ▼         │
  ┌──────────────┐   │              │         │  API bindings    │
  │   canvas     │◀──│   Screen     │         │        │         │
  │   280×240    │   └──────┬───────┘         │        ▼         │
  └──────────────┘          │                 │    emulator      │
                            │                 │   (drawing)       │
  ┌──────────────┐          │                 └────────┬─────────┘
  │   buttons    │──────────┤                          │
  └──────────────┘          │                          │
                            ▼                          ▼
                      ╔═══════════════════════════════════╗
                      ║        SharedArrayBuffer          ║
                      ║  two frame buffers + button state ║
                      ╚═══════════════════════════════════╝
```

The two halves live in different threads and talk through shared memory.
Messages between them are only for events: run, stop, print, play a sound.

---

## Why Lua runs in a worker, not the main thread

There's one decisive reason: **`util.sleep()` must actually block**.

On hardware, `util.sleep(0.1)` stops the program for 100 ms — that's
`vTaskDelay`. The only way to reproduce that in JavaScript is `Atomics.wait`,
and the browser won't let you call it on the main thread: that would freeze
the whole page.

Making `sleep` asynchronous instead would mean rewriting user code — and it
must stay unchanged. Hence the worker.

### This is why COOP/COEP are needed

`SharedArrayBuffer` is only available with the `Cross-Origin-Opener-Policy`
and `Cross-Origin-Embedder-Policy` headers set. GitHub Pages can't set them,
so `public/` carries `coi-serviceworker.js` — a service worker that installs
them itself. Because of this, the page reloads once on the first visit.

The file must stay **outside the bundle** and be served from its own origin.
If it were bundled with everything else, the runtime wouldn't start.

---

## Who sets the pace

**The worker**, not the browser.

```
worker:          update → draw → queue_draw → sleep(33 - elapsed)
                    │                  │
                    │                  └──▶ publishes the frame into shared memory
                    │
main thread:  requestAnimationFrame → present() → canvas
```

30 frames per second at a flat 33 ms — exactly like `perfectDelta` in
`AbstractLuaRunnerApp::execute()`. The main thread just presents whatever is
there, at its own rate (usually 60 Hz).

This isn't a simplification. On hardware, the display also refreshes
independently of how fast the program computes, so this decoupling reproduces
reality.

### Double buffering, with a trap

`queueDraw()` **swaps the buffers** and clears nothing. So next frame's
program draws over the frame that was **two frames ago**.

A Lua program without `display.fill_screen` won't see a trail — it'll see
flicker between two stale frames. This is firmware behavior, and it's
reproduced on purpose.

A less obvious consequence follows from the same fact: **text state belongs
to the canvas, and there are two canvases**. Cursor, font, and color in
Arduino_GFX are fields on the canvas object. So `display.set_cursor`, called
once, affects only **one** of the two frames. That's why the code keeps one
`TextRenderer` per buffer.

---

## Hang protection

Two independent layers, and the second deliberately doesn't rely on the
first.

**Soft: `debug.sethook`.** A Lua instruction counter. Lets the program
terminate cleanly, with a message and a line number.

The hook is installed **only around the script body** and removed right
after. Otherwise it would also count the main loop's instructions, and any
sufficiently long-running program would hit the limit simply for running for
a while.

**Hard: `worker.terminate()`.** If the frame counter hasn't grown in over 2
seconds, the worker is killed along with all of Lua's state. It doesn't
depend on anything inside Lua, so a script can't disable it. This layer
deliberately doesn't rely on `debug.sethook`: if a hole ever turns up in the
instruction counter, a hung program still won't freeze the page forever.

The one exception is a synchronous `http.execute`: while it runs, the worker
raises `CTRL.NETWORK`, and the watchdog doesn't count that time. There are no
frames during a request on hardware either; the request is bounded by its own
timeout instead (see "Network").

---

## Three layers and the boundary between them

```
  src/ui/          interface: editor, file panel, drawn board
        │
  src/runtime/     Lua bindings, worker, shared memory
        │
  src/emulator/    drawing, fonts, images, file system
```

**`src/emulator/` knows nothing about Lua at all.** Drawing, fonts, and the
file system are a separate layer from the runtime, which they coordinate with
only through the thin bindings in `src/runtime/`.

That's easy to verify: `scripts/render-testcard.mts` draws a test card under
Node, without a browser and without Lua.

`src/runtime/runtime.ts` is also deliberately **not dependent on the Web
Worker** — so the runtime can be run under Node, which is exactly how the
checks in `check-runtime.mts` work.

---

## Interface language

`src/i18n/` follows the same "thin layer, kept separate" pattern as the
three layers above — it's not a fourth layer of its own, just a boundary
inside `src/ui/`.

**Translated:** app chrome — buttons, panels, menus, dialogs, status and
error messages, and the autocompletion tooltips pulled from
`lilka-api.json` (see below).

**Not translated, on purpose:**

- **The drawn board's silkscreen** (`src/ui/shell.ts`) — the logo and motto
  are a reproduction of what's physically printed on a real Lilka. Translating
  them would break hardware fidelity, the same principle that governs
  everything else in this document.
- **Widget content** (`alertUI`, `keyboardUI`, `progressUI`) — titles and
  messages there come from the Lua program itself, not from the environment.
  It's program content, like console output; the environment has no business
  translating what a script chose to print.
- **Internal exception messages** in `src/runtime/` and `src/emulator/` —
  rare "this should never happen" paths that don't go through the UI layer.
  Threading i18n through them would compromise the "doesn't know about the UI"
  property that makes those layers testable under Node in the first place.

State lives **only in memory** (`src/i18n/lang.ts`): the default comes from
`navigator.language`, and a visible toggle can switch it for the session.
This is deliberate, not an oversight — `localStorage`/`sessionStorage` aren't
used for application state in the emulator's code until a proper virtual
file system storage layer exists for settings.

### English descriptions for the API can't live in the generated file

`lilka-api.json` is extracted from the firmware's Lua annotations, and
Lilka is a Ukrainian community project — those annotations are written in
Ukrainian. Editing the generated JSON by hand to add English text isn't an
option: it would be silently lost on the next `gen-api-spec.mjs` run.

So the English text lives in a separate, hand-maintained file,
`scripts/completions-i18n-en.mjs`, keyed by the **fully qualified** name
(`display.fill_screen`, `alertUI.draw`) — not by the completion `label` a
user sees, because several widget classes (`alertUI`, `keyboardUI`,
`progressUI`) have same-named methods (`draw`, `setMessage`) with different
meanings, and the label alone can't tell them apart. `gen-completions.mjs`
looks up each entry by that qualified name and emits both `info` (Ukrainian)
and `infoEn` (English) into `completions.ts`; `check-completions.mts` fails
the build if a Ukrainian description has no English counterpart.

---

## What's generated, and what's handwritten

The project's most important rule: **no hardware numbers written by hand in
the code**.

| What | Script | Source |
|---|---|---|
| `board.json` — screen, buttons, pins, constants | `gen-*`, assembled by hand | `sdk/config.h`, `boards/lilka_v2.json` |
| `lilka-api.json` — 181 functions with types and descriptions | `gen-api-spec.mjs` | `keira/addons/lualilka/library/*.lua` |
| `fonts/*.json` — 9 fonts with glyph bitmaps | `gen-fonts.mjs` | `u8g2/csrc/u8g2_fonts.c` |
| `fmath-tables.ts` — sin360, sin32 | `gen-fmath.mjs` | `sdk/lilka/fmath.cpp` |
| `notes.ts` — 97 notes | `gen-notes.mjs` | `sdk/lilka/buzzer.h` |
| `firmware-strings.ts` — 75 Lua error texts | `gen-strings.mjs` | `keira/src/keira/localizations/lang_uk.h` |
| `newlib-libm.ts` — fdlibm float constants and tables | `gen-libm.mjs` | `espressif/newlib-esp32` (esp-2021r2) `libm/math/*.c`, `fdlibm.h` |
| `icons.ts` — 12 icons: keyboard and files | `gen-icons.mjs` | `sdk/lilka/icons/*.h`, `keira/src/apps/icons/*.h` |
| `coverage.json` — API coverage report | `gen-coverage.mts` | running the real runtime |
| `completions.ts` — 253 editor hints | `gen-completions.mjs` | `lilka-api.json` |

All of this lives in `src/generated/` and **is never hand-edited**. When the
firmware changes, rerun the script instead of fixing twenty places in the
code.

A side benefit: `gen-api-spec.mjs` cross-checks the annotations against the
functions' actual signatures. That's how some of the mismatches between the
documentation and the firmware code were found.

**The annotations aren't the final authority.** The source of truth is what
the firmware actually registers in `lua_State`; the annotations sometimes
disagree with it, and silently inheriting the error isn't an option: both
autocompletion and the emulator's completeness check grow out of this
specification. That's why `gen-api-spec.mjs` has two explicit lists, each
entry linked to a spot in the C++:

- `FIRMWARE_RENAMES` — the annotation names a function differently than the
  firmware does. There's currently one such case: `display.draw_elipse` /
  `fill_elipse` with a single "l", while `lualilka_display.cpp` registers
  `draw_ellipse` / `fill_ellipse` and never registered anything else. While
  the error lived in the spec, the browser offered a name that doesn't exist
  on hardware — and vice versa.
- `FIRMWARE_EXTRAS` — the firmware registers something the annotations don't
  describe at all. Right now that's `console.print`: a global function used
  by the examples inside the annotations themselves
  (`console.print(state.path)` in `state.lua`).

A namespace declared more than once isn't treated as an error; the
descriptions are merged instead: `lualilka_fs.h` and `lualilka_sdcard.h` both
define `FILE_OBJECT` with the same string, `"File"`, so the metatable in the
firmware is literally one and the same — just described in two annotation
files. A mismatch between the two remains an error.

---

## Drawing: why not Canvas 2D

`ctx.arc()`, `ctx.lineTo()`, `ctx.fillRect()` antialias edges and produce
**different pixels** than the ST7789. For a learning environment, that's the
most expensive possible mistake: the virtual screen would show something
other than what a real one shows.

That's why `src/emulator/framebuffer.ts` is a line-by-line port of
`Arduino_GFX.cpp`'s raster primitives, into its own `Uint16Array` in RGB565
format.

The frame buffer is RGB565 itself, not RGB888 with later quantization:
otherwise the program could show shades the panel physically can't
reproduce. Expansion to 24 bits happens once, via a 65536-entry table, right
when presenting to the canvas.

Scale is **integer only**. At a fractional scale the browser blurs pixel art
even with `image-rendering: pixelated`.

Trigonometry is taken from the firmware's tables, not from `Math.sin`:
`fmath.cpp` contains `sin360[360]` with values to six decimal places,
declared as `float`. A deviation of up to 5.3e-7 is nothing — until you
remember the `static_cast<int32_t>` after the multiplication. Then it shifts
a pixel.

---

## Fonts

The nine `u8g2_font_*_t_cyrillic` fonts are unpacked **at build time**, not
at runtime. The browser has neither a u8g2 format decoder nor WASM for it —
just ready-made bitmaps by codepoint, in separate 2–5 KB gzip chunks.

Positioning is taken from `Arduino_GFX::write()`, because that's what runs
on the Lilka: `cursorY` is the **baseline**, a line break adds
`scaleY * max_char_height` (not the height from ascent/descent — those are
different numbers), and the cursor moves by `delta_x`, not by the bitmap
width.

---

## File system

Modeled after the new VFS in KeiraOS (`src/keira/vfs/`), not the old Arduino
wrappers — the firmware's `vfs.h` header says so directly: "if possible, just
stick to a well documented/tested/used POSIX file api."

```
/          RootFs    read-only, flat list of mounts
/sd        MemoryFs  memory card      ← persisted in IndexedDB
/spiffs    MemoryFs  internal flash   ← persisted
/tmp       MemoryFs  PSRAM ramdisk    ← NOT persisted
```

`/tmp` deliberately never reaches persistent storage: on hardware it's a
ramdisk, and it's empty after a reboot.

### Why files are handed to the worker whole

`resources.load_image` is **synchronous**, and IndexedDB is asynchronous.
There's no way to read a file at the moment of the call.

So the virtual card lives on the main thread, and its entire contents are
handed to the worker before the program starts. Same with PNG: it's unpacked
to RGBA ahead of time, because there's no synchronous decoder in the browser.

### Two different path rules

This isn't our quirk — it's firmware behavior:

- `resources.*` and `fs.*` — a path relative to the **script's folder**
  (`luapath_to_path`); an empty string means the root
- `sdcard.*` — glued onto `"/sd"` by **plain concatenation**, with no
  separator

Because of the second rule, `sdcard.open("a.txt")` looks for `/sda.txt` and
finds nothing. We reproduce that, but add a hint in the environment's
console — there's no console on hardware, so the explanation breaks nothing.

---

## Network: `http.execute`

On hardware `http.execute` blocks the Lua task until the response arrives
(`HTTPClient::sendRequest`), and scripts rely on that. The only synchronous
request a browser still allows is `XMLHttpRequest` with `async = false`
**inside a worker** — another thing the worker gives us for free.

The transport (`src/runtime/http.ts`) is handed to the runtime from outside:
the worker passes the XHR one, `check-runtime` passes a fake. Without a
transport, every request ends with `-1`, just like a Lilka without WiFi.

Reproduced from `lualilka_http_execute`:

- `code` and `HTTP_CODE_OK` are **floats** (`lua_pushnumber`), so
  `print(r.code)` shows `200.0`;
- only string values are read from the table — `body = 123` is silently
  ignored; no `method` means `GET`, or `POST` when there's a body;
- the request body and the response string end at the first `\0`
  (`String(body)`, `lua_pushstring(c_str())`); a `file` gets every byte;
- the body is read only on `200`; any other code has no `response`;
- `file` goes to `fopen` as is: a relative path, the root, or a missing
  folder fails with `HTTP_CANT_OPEN_FILE_FMT`;
- a failed connection is `-1` (`HTTPC_ERROR_CONNECTION_REFUSED`), a timeout
  `-11` (`HTTPC_ERROR_READ_TIMEOUT`).

### `wifi`: a mock with one virtual access point

Scripts check `wifi.get_status() == 3` before `http.execute`, so without
`wifi` they never even try. There's no radio in a browser, so the mock
reproduces what a script sees: KeiraOS joins the network on its own before
the program starts, so the status is `WL_CONNECTED` (3) right away while the
browser is online. `scan` finds one network, `Lilka-Emulator`; an index
outside the list gives `0`, as `WiFi.RSSI`/`encryptionType` do.
`wifi.disconnect()` turns status into `WL_DISCONNECTED` (6), and
`http.execute` then returns `-1` without touching the network. Divergence:
`WiFi.begin` is asynchronous on hardware and the status takes seconds to
become 3; here `connect` is instant.

What can't match, because it's the browser's rules, not ours:

- **CORS and mixed content.** The browser only lets a page read responses
  from servers that allow it, and blocks `http://` from an `https://` page.
  Lilka has neither restriction. Such a request ends with `-1`. The runtime
  doesn't print anything itself — that would change the script's output —
  but reports `network-blocked` to the host, and the interface shows the
  "Network request blocked" bar under the device (`src/ui/network-bar.ts`),
  once per run. The same proxy settings (`src/ui/proxy.ts`) are always
  reachable from the **Network** button in the toolbar, so the proxy can be
  turned on, checked or off before any request fails.

  The way around it is the local proxy `public/lilka-proxy.mjs` (instructions
  in the README). It lives in `public/` so the deployed site serves it for
  download. With a proxy set, the worker sends every request as
  `<proxy>/proxy?url=…`; the proxy's own failure (target unreachable) is
  marked with `X-Lilka-Proxy-Error` and becomes `-1`, not a `502`. The proxy
  doesn't follow redirects and strips `Location`, so the script sees `3xx` —
  closer to hardware than a direct request. The proxy address goes to the
  worker with the run command: a running worker sleeps in `Atomics.wait` and
  doesn't read messages.

  On the deployed site there is one more gate: Chrome's **Local Network
  Access**. A site from the internet may reach `localhost` only after the
  person allows it; under the local dev server the rule doesn't apply, which
  is why it never shows up in development. Chrome can ask only for a request
  made by the page itself — not one replayed by a service worker. So
  `coi-serviceworker.js` carries one local change: it doesn't intercept
  cross-origin `cors` requests (they don't need COOP/COEP headers anyway).
  "Use" checks the proxy right away from the page, so the permission prompt
  follows the person's click, and the Lua worker's requests then go through.
- **Redirects** are followed by the browser; `HTTPClient` doesn't follow them
  by default and would return the `3xx` code.
- **User-Agent** stays the browser's, not `Lilka/<version>`.
- **Timeout** is 5 s (`HTTPCLIENT_DEFAULT_TCP_TIMEOUT`) for the whole
  request, while on hardware it's per socket operation.
- **`file` on a slow connection**: the firmware copies the stream with
  `while (connected() && available())` and may stop early; here the file is
  always complete.

---

## Hardware quirks, reproduced on purpose

The project's most valuable knowledge. Every item here was found by reading
the firmware's code and locked down with a check — so a "fix" doesn't slip
through unnoticed.

**The screen is 280×240, not 240×280.** The panel really is 240×280, but
`config.h` sets `ROTATION 3`, and Arduino_GFX swaps width and height on a 1/3
rotation.

**Arduino_GFX draws circles differently from Adafruit_GFX.** `drawCircle`
calls an ellipse helper, not the classic midpoint algorithm. Arcs don't exist
in Adafruit at all.

**`writeEllipseHelper` uses `ry` where `rx` would be expected, when
`ry == 0`.** Looks like a bug, but that's exactly how the hardware behaves.

**Integer division truncates toward zero** — `Math.trunc`, not
`Math.floor`. With `floor`, filled triangles with a negative slope and
flipped sprites shift by a pixel.

**Rotating an image with no transparent color gives WHITE corners.** Outside
the source's bounds, `transparentColor` is written, i.e. `-1`, and as a
`uint16_t` that's `0xFFFF`.

**`math` is replaced wholesale, not extended.** Lilka has no `math.huge`,
`math.fmod`, `math.tointeger`, `math.type`.

**`math.random(a, b)` doesn't include the upper bound** — that's Arduino
`random()`'s semantics. **`math.round`** rounds half away from zero.

**Whether a result is integer or float is visible in the output.** The
firmware returns almost all math through `lua_pushnumber`, so `math.sin(0)`
prints as `0.0`, and `math.floor(2.7)` as `2`.

**BMP drops alpha, PNG keeps it.** Only the first three bytes of a BMP pixel
are read.

**BMP doesn't align rows to 4 bytes** — a 24-bit file with a width that isn't
a multiple of 4 skews diagonally. **A "top-down" BMP** doesn't load at all,
because the height is read as unsigned.

**`sdcard.ls` throws on an empty directory**, but `fs.ls` doesn't: there,
only a failed `opendir` is an error. **`file.exists()`** means "could it be
opened." **`file.write`** stops at a null byte, even though `file.read` is
binary-safe. **`fopen` in `"w"` mode truncates** an existing file to zero,
and `"a"` sets the position straight to the end.

**`state` on the first run is `nil`, not an empty table.** The global
variable only appears once a `.state` file sits next to the script, so a
program starts with `state = state or {}` — that's exactly what the example
next to the annotation says. A metatable with `save`/`reset`/`clear`/`path`
is attached by the global table's `__newindex`, and it only fires on the
**first** assignment.

**`state` saves itself** when the program ends — `LuaFileRunnerApp::run()`
writes the file after `execute()` unconditionally, even after an error.
**`clear()` deletes the file** and sets `state` to `nil`; **`reset()` doesn't
touch the file**, it rereads it, discarding anything unsaved. Numbers go
through `%lf`, so a saved `42` comes back as `42.0`.

**`display.print` and `console.print` print the type name** for anything
that isn't a string or a number: `display.print(true)` draws `boolean`. The
plain `print` doesn't do this — the firmware doesn't override it.

**`math.sign` truncates the fraction before comparing** (`int value =
luaL_checknumber(...)`), so `math.sign(0.5)` equals `0`. **`math.min`,
`max`, `sum`, `avg`** only read a table's array part, via `lua_rawlen` and
`lua_rawgeti`: `math.max{a = 1, b = 2}` doesn't skip the two, it crashes.

**A short tap isn't lost.** On hardware, `justPressed` is set by a
controller interrupt handler — right at the edge — and `getState()` merely
clears the flag. So a press shorter than a frame is still visible there. In
the browser, a level-based reading of the button wouldn't show such a tap at
all, so shared memory holds not just levels but press/release counters too;
the worker compares them, rather than taking an instant snapshot. For the
same reason, `controller.get_state()` snapshots the state itself — on
hardware it can be read both from the script body and from a script's own
loop, `while true do ... util.sleep() end`, where the environment's main loop
isn't running.

**Startup sequence:** clear the canvas → script body → `queueDraw` →
clear **again** → `lilka.init` → `queueDraw` → the loop.

**`isFinished()` on widgets isn't a getter:** it clears the `done` flag. A
second call in a row returns `false`.

**`ProgressDialog::draw` passes `top` for the body instead of `mid`** — the
text boundary starts an eighth higher than in `Alert`. Looks like a firmware
defect.

**Alert reacts to A even before `addActivationButton`** — the constructor
adds it itself.

**The one deliberate departure from the original: a widget doesn't publish
its own frame.** In the firmware, a widget's `draw()` calls `queueDraw()`,
and the main loop does it again — that's two buffer swaps per frame, and the
screen alternates between the widget and a stale buffer. The defect has been
reported to the firmware team (D5); until it's fixed, the emulator publishes
a frame only from the main loop, because otherwise widgets are unusable.
Locked down by checks 18 and 19 in `check-runtime`.

**Windows are divided into eighths of the screen** (`height/8`), rather than
having fixed sizes. The title uses 6x13 at double size, the body 9x15.

### Checked against a real Lilka

The items below were found on 2026-10-09 by running the same scripts on a
real Lilka ("Lua live") and in the emulator, and comparing the frames
captured from the display bus with an lcdtap pixel by pixel. Drawing and
text already matched to the pixel; the differences were all in the Lua
layer. Checks 25–27 in `check-runtime` hold them in place. The full list,
including firmware bugs to report, is in `issues.md`.

**Lua on Lilka is 32-bit.** Keira's Lua (`mischief/lua`) is built with
`LUA_32BITS`: `lua_Number` is `float`, `lua_Integer` is `int32`. So
`math.pi` is `3.1415927410125732`, every `math.*` result is a float after
each C operation, and `print` formats floats with `%.7g` (`print(100/3)`
gives `33.33333`, `1e100` gives `inf`). This flips rounding:
`math.round(35 * math.cos(math.rad(60)))` is 17 on hardware, 18 in 64-bit
Lua — a line one pixel shorter. The emulator reproduces it at every API
boundary and in `tostring`/`print`/`string.format("%s")`. What it **cannot**
reproduce without a 32-bit Lua build: arithmetic inside the script
(`0.1 + 0.2` is computed in double), number-to-string in `..`
concatenation, and int32 overflow (`1 << 63` is `0` on hardware).

**`sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `log` are newlib's
fdlibm, not `Math.*`.** On Xtensa newlib builds with `__OBSOLETE_MATH = 1`, so
`math.sin` is fdlibm's `sinf` — which is *not* always correctly rounded:
`cos(rad(30))` comes out one ulp high, and `math.round(35 *
math.sin(math.rad(210)))` is -18 on hardware, not -17. A second ingredient is
needed for a bit-exact match: GCC fuses `c + a*b` and `c - a*b` into the
FPU's single-rounding `madd.s`/`msub.s` (but can't fuse `a*b - c`).
`src/emulator/libm.ts` ports the algorithms with exactly those fusions, and
the constants come from `gen-libm.mjs`. Checked against 774 values printed
by the device (`scripts/fixtures/lilka-libm.json`, `check:libm`): all match
bit for bit. **`pow` doesn't**: 54 of 60 match, the rest are one ulp off, and
neither fdlibm's `powf` nor correct rounding explains which — still open.

**Arguments are checked like `luaL_check*`.** `display.fill_rect("a")`
fails with `bad argument #1 to 'fill_rect' (number expected, got string)`,
colors must be integers (`fill_screen(1.5)` fails), and `math.*` checks the
exact argument count first (`math.atan(1, 2)` fails with "Очікується 1
аргумент, отримано 2"). The texts come from `lang_uk.h` via
`gen-strings.mjs`. One gap: when the call is a tail call
(`return display.fill_rect("a")`), the emulator's message has no
`main.lua:N:` position, because the Lua wrapper's tail call drops the
caller's frame.

**`geometry.intersect_lines` returns only a boolean** — and because of a
sign error in its formula for `u`, it returns `false` even for two crossing
diagonals. **`Transform:get()` truncates the matrix to integers**
(`lua_pushinteger`), so after `rotate(30)` it's all zeros.
**`audio.get_volume()` is the player's gain**, `-1.0` until something has
played, not a 0–100 volume.

**`crypto` exists** (CRC-32, MD5, AES-CBC with a random IV in front and
PKCS7 padding, hex output), and `crc32` comes back **signed** because
`lua_Integer` is 32-bit.

**`controller.get_state()` buttons and `notes` are real tables**, and `_G`
has no emulator internals (`__api`, `Promise`, `null`, `sandbox`): a script
that iterates `_G` sees what it would see on hardware. The runtime reaches
its own entry points through `__lilka`, which is visible only via `_G`'s
`__index`, not via `pairs`.

**"Lua live" leaks canvas state into the script**: the text boundary
(8 px margins) and font of its "waiting for code" screen, and the text color
the previous script left. A script run from a file doesn't have this; the
emulator follows the file runner.

---

## Talking to a real Lilka

Over Web Serial, which means Chromium-based browsers only. Firefox and
Safari have no access to the cable from a web page at all, so the button
isn't shown there — an inactive button would just be confusing.

The firmware has two modes, and both are switched on **on the Lilka itself**,
in the "Development" menu:

**Live Lua** — Lilka waits, the computer sends the program's text, and
silence longer than `SERIAL_DELAY` (1000 ms) means "the code has ended." No
protocol, just text at 115200 baud.

**REPL** — accepts a line at a time and returns whatever the program printed
via `print`. An expression on its own returns nothing.

Both modes send **only code**. A program using `require` or `load_image`
needs the files to already be on the card — we warn about that before
running, rather than after a confusing error on the device.

## How this is checked

**124 automated checks**, `npm run check`:

| Suite | What it checks |
|---|---|
| `check-primitives` | geometry: circle symmetry, clipping, `color565` |
| `check-fonts` | fonts against independently derived header values |
| `check-images` | raster, transforms, double buffering |
| `check-vfs` | file system and the BMP loader's quirks |
| `check-widgets` | widgets: keyboard layout, window geometry |
| `check-completions` | editor autocompletion against `lilka-api.json` |
| `check-runtime` | Lua runtime under Node |

All of this runs under Node, without a browser. Whether what a person
actually sees works (tabs, the Run/Stop buttons, picking an example) is
checked separately by `npm run test:e2e` — Playwright under headless
Chromium, `e2e/smoke.spec.ts`.

Both suites are wired into CI. `deploy.yml` runs `typecheck` and `check`
before every publish on push to `main`. `ci.yml` adds `test:e2e` and `build`
on top of that — on every pull request and every push to `main`. For a PR,
that's the only automated check the code sees before merging, since
`deploy.yml` doesn't react to pull requests.

The main principle for the Node-side checks: compare against
**independently computed** numbers, not against the code's own output.
Examples:

- fonts: the letter "A"'s `delta_x` from the bitstream, against the cell
  width from the font's name; the height of "A" against `ascent_A` from byte
  13 of the header. These are different fields, and if the bitstream is read
  with an offset, they'll disagree
- BMP: expected pixel values are computed by a separate script, directly from
  the file's bytes
- the shape of the letter "A" in 6x13 is checked against an X11 sample known
  outside this format

Plus real programs: "Dice", "Repeat the pattern", and the official
`examples/LUA/cat` are bundled as examples. If any of them stops running,
that's a bug in the emulator, not in the example.

---

## API coverage

```
133 of 181 functions (73%)
within scope: 133 of 133 (100%)
```

The gap between 181 and 133 is hardware namespaces that will never exist in a
browser: `gpio`, `i2c`, `spi`, `pwm`, `httpserver`, `mqtt`, `net`, `serial`,
`ws2812`. `http` and `wifi` are not among them: a client request works
through a synchronous XHR, and `wifi` is a mock (see "Network").

The number isn't a guess: `gen-coverage.mts` runs the real runtime, captures
the list of bindings, and checks it against the spec extracted from the
firmware's annotations.

Every in-scope binding is implemented. Audio files play through the speaker
(`SpeakerAudio`, a WebAudio counterpart of the firmware's `AudioPlayer`): the
browser itself decodes WAV, MP3, AAC and FLAC. `.mod` still loads exactly as on
hardware, but stays silent for now — the browser has no tracker decoder; a MOD
player in the browser is a separate step.

---

## Build sizes

```
main bundle          ~22 KB gzip
fonts                 9 chunks of 2–5 KB, on demand
glue.wasm (Lua)      265 KB, a separate file
"Cat" example         4 BMPs of 269 KB each, on demand
```

Examples with files deliberately don't end up in the main bundle.
