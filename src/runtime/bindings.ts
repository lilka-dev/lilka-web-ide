/**
 * Прив'язки Lua API.
 *
 * Дерево об'єктів, яке віддається в `lua.global.set`. Кожна функція — тонка
 * обгортка над емулятором; уся змістовна робота вже зроблена в `src/emulator`.
 *
 * Що НЕ робиться тут: перетворення значень на рядки. `display.print` має
 * друкувати `5` для цілого і `5.0` для дробового — цю різницю знає лише Lua,
 * а JS її не бачить. Тому `print` доклеюється в Lua-преамбулі через `tostring`.
 */

import { color565 } from '../emulator/color.ts';
import { joinPath, dirname, normalizePath } from '../emulator/vfs.ts';
import { Transform } from '../emulator/transform.ts';
import { fCos360, fSin360 } from '../emulator/fmath.ts';
import { NOTES } from '../generated/notes.ts';
import { Image, NO_TRANSPARENT_COLOR } from '../emulator/image.ts';
import { crc32, md5, aesCbcEncrypt, aesCbcDecrypt } from '../emulator/crypto.ts';
import { sinf, cosf, tanf, asinf, acosf, atanf, atan2f, logf, powf } from '../emulator/libm.ts';
import { FIRMWARE_STRINGS } from '../generated/firmware-strings.ts';
import { Alert, InputDialog, ProgressDialog } from '../emulator/widgets.ts';
import type { ButtonName } from '../emulator/controller.ts';
import type { LilkaDevice } from './device.ts';
import { HTTPC_ERROR_CONNECTION_REFUSED, HTTPC_ERROR_READ_TIMEOUT, type HttpOutcome, type HttpRequest } from './http.ts';

/** Причини зупинки, які прив'язки повідомляють нагору через виняток. */
export class LuaExit extends Error {
    constructor() {
        super('__lilka_exit__');
    }
}

/** Одна нота мелодії: частота в герцах і знаменник тривалості. */
export interface ToneEvent {
    frequency: number;
    /** Знаменник тривалості: 8 — восьма. Від'ємне значення означає ноту з крапкою. */
    size: number;
}

/**
 * Формати динаміка за розширенням — рівно ті п'ять, що їх читає прошивка
 * (`lualilka_resources_loadAudio`). `.ogg` сюди не входить навмисно: прошивка
 * його не читає, тож і емулятор відхиляє — збіг із залізом важливіший за те,
 * що браузер ogg міг би.
 */
const AUDIO_TYPES: ReadonlyArray<readonly [string, string]> = [
    ['.mod', 'mod'],
    ['.wav', 'wav'],
    ['.mp3', 'mp3'],
    ['.aac', 'aac'],
    ['.flac', 'flac'],
];

/** Динамік. Команди — у головний потік; стан, який Lua читає синхронно, — тут. */
export interface AudioHooks {
    play(bytes: Uint8Array, format: string): void;
    stop(): void;
    pause(): void;
    resume(): void;
    setVolume(volume: number): void;
    getVolume(): number;
    isPlaying(): boolean;
}

export interface BindingHooks {
    print(text: string): void;
    now(): number;
    sleepMs(ms: number): void;
    running(): boolean;
    /** Синхронний HTTP-запит. Без транспорту — як Лілка без WiFi. */
    http?(request: HttpRequest): HttpOutcome;
    /** Запит не відбувся. Пояснення показує інтерфейс: це текст для людини, а не для скрипта. */
    networkBlocked?(url: string): void;
    /** Зумер іде в головний потік: у воркері WebAudio недоступний. */
    sound(event: { kind: 'tone'; frequency: number; durationMs: number | null } | { kind: 'melody'; tones: ToneEvent[]; tempo: number } | { kind: 'stop' }): void;
    /** Динамік: відтворення файлів (WebAudio в головному потоці). */
    audio: AudioHooks;
}

export interface BindingsResult {
    api: Record<string, unknown>;
    /** Імена функцій, які реалізовані по-справжньому — для звіту покриття. */
    implemented: Set<string>;
    /** Імена, які є, але кидають помилку «ще не підтримується». */
    stubs: Set<string>;
}

export function createBindings(device: LilkaDevice, hooks: BindingHooks): BindingsResult {
    const implemented = new Set<string>();
    const stubs = new Set<string>();

    /** Позначає функцію як реалізовану та повертає її. */
    const impl = <T>(name: string, fn: T): T => {
        implemented.add(name);
        return fn;
    };

    /**
     * Завантажені аудіо: числовий дескриптор -> байти й тип. Аналог реєстру
     * зображень, але простіший — відтворює головний потік, тут лише зберігання.
     */
    const audioResources = new Map<number, { bytes: Uint8Array; type: string }>();
    let nextAudioId = 1;

    /** Тип аудіо за розширенням, або null для нечитаного формату. */
    const audioTypeByExtension = (path: string): string | null => {
        const lower = path.toLowerCase();
        for (const [ext, type] of AUDIO_TYPES) if (lower.endsWith(ext)) return type;
        return null;
    };

    /**
     * Дістає ресурс, отриманий з resources.load_audio. Прошивка перевіряє, що
     * в таблиці лежить вказівник на Sound (інакше K_S_LUA_AUDIO_INVALID_RESOURCE);
     * тут — наш числовий дескриптор, і чужа таблиця дає ту саму помилку.
     */
    const audioResourceOf = (resource: unknown): { bytes: Uint8Array; type: string } => {
        const id =
            typeof resource === 'number' ? resource : (resource as { pointer?: number } | null)?.pointer;
        const sound = typeof id === 'number' ? audioResources.get(id) : undefined;
        if (!sound) throw new Error('audio.play очікує ресурс, отриманий з resources.load_audio');
        return sound;
    };

    const fb = () => device.canvas;
    const text = () => device.textRenderer;

    /**
     * Приведення координати до цілого числа.
     *
     * У прошивці кожна прив'язка малювання робить `int16_t x =
     * luaL_checknumber(...)` або `luaL_checkinteger(...)` — тобто дробове
     * число відкидає дріб У БІК НУЛЯ, як завжди в C.
     *
     * Це не дрібниця. Астероїди рахують координати корабля з прискорення, і
     * вони майже завжди дробові: 150.938 замість 150. Без приведення
     * малювання йде за дробовими координатами, а `writePixel` очікує цілі —
     * і на екрані не з'являється нічого.
     */
    const i16 = (value: number): number => Math.trunc(Number(value));

    const display = {
        color565: impl('display.color565', (r: number, g: number, b: number) => color565(r, g, b)),

        fill_screen: impl('display.fill_screen', (c: number) => fb().fillScreen(i16(c))),
        draw_pixel: impl('display.draw_pixel', (x: number, y: number, c: number) =>
            fb().drawPixel(i16(x), i16(y), i16(c)),
        ),
        draw_line: impl('display.draw_line', (x1: number, y1: number, x2: number, y2: number, c: number) =>
            fb().drawLine(i16(x1), i16(y1), i16(x2), i16(y2), i16(c)),
        ),
        draw_rect: impl('display.draw_rect', (x: number, y: number, w: number, h: number, c: number) =>
            fb().drawRect(i16(x), i16(y), i16(w), i16(h), i16(c)),
        ),
        fill_rect: impl('display.fill_rect', (x: number, y: number, w: number, h: number, c: number) =>
            fb().fillRect(i16(x), i16(y), i16(w), i16(h), i16(c)),
        ),
        draw_circle: impl('display.draw_circle', (x: number, y: number, r: number, c: number) =>
            fb().drawCircle(i16(x), i16(y), i16(r), i16(c)),
        ),
        fill_circle: impl('display.fill_circle', (x: number, y: number, r: number, c: number) =>
            fb().fillCircle(i16(x), i16(y), i16(r), i16(c)),
        ),
        /*
         * Дві «l». Прошивка реєструє саме `draw_ellipse` і `fill_ellipse`
         * (lualilka_display.cpp), і ніколи не мала іншого написання. Одна «l»
         * — помилка в анотації keira/addons/lualilka/library/display.lua,
         * звідки її свого часу перетягнув генератор. Виправлення живе в
         * FIRMWARE_RENAMES у scripts/gen-api-spec.mjs, тож автодоповнення й
         * блоки теж кажуть «ellipse».
         */
        draw_ellipse: impl('display.draw_ellipse', (x: number, y: number, rx: number, ry: number, c: number) =>
            fb().drawEllipse(i16(x), i16(y), i16(rx), i16(ry), i16(c)),
        ),
        fill_ellipse: impl('display.fill_ellipse', (x: number, y: number, rx: number, ry: number, c: number) =>
            fb().fillEllipse(i16(x), i16(y), i16(rx), i16(ry), i16(c)),
        ),
        draw_arc: impl(
            'display.draw_arc',
            (x: number, y: number, r1: number, r2: number, a1: number, a2: number, c: number) =>
                fb().drawArc(i16(x), i16(y), i16(r1), i16(r2), a1, a2, i16(c)),
        ),
        fill_arc: impl(
            'display.fill_arc',
            (x: number, y: number, r1: number, r2: number, a1: number, a2: number, c: number) =>
                fb().fillArc(i16(x), i16(y), i16(r1), i16(r2), a1, a2, i16(c)),
        ),
        draw_triangle: impl(
            'display.draw_triangle',
            (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, c: number) =>
                fb().drawTriangle(i16(x1), i16(y1), i16(x2), i16(y2), i16(x3), i16(y3), i16(c)),
        ),
        fill_triangle: impl(
            'display.fill_triangle',
            (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, c: number) =>
                fb().fillTriangle(i16(x1), i16(y1), i16(x2), i16(y2), i16(x3), i16(y3), i16(c)),
        ),

        draw_image: impl('display.draw_image', (handle: unknown, x: number, y: number) =>
            fb().drawImage(device.image(handle), i16(x), i16(y)),
        ),
        draw_image_transformed: impl(
            'display.draw_image_transformed',
            (handle: unknown, x: number, y: number, transform: unknown) =>
                fb().drawImageTransformed(device.image(handle), i16(x), i16(y), toTransform(transform)),
        ),

        set_font: impl('display.set_font', (name: string) => text().setFont(device.font(name))),
        set_cursor: impl('display.set_cursor', (x: number, y: number) => text().setCursor(i16(x), i16(y))),
        set_text_size: impl('display.set_text_size', (size: number) => text().setTextSize(size)),
        set_text_color: impl('display.set_text_color', (fg: number, bg?: number) => text().setTextColor(fg, bg)),
        set_text_bound: impl('display.set_text_bound', (x: number, y: number, w: number, h: number) =>
            text().setTextBound(i16(x), i16(y), i16(w), i16(h)),
        ),
        queue_draw: impl('display.queue_draw', () => device.queueDraw()),

        // display.print доклеюється в преамбулі: рядки має формувати Lua
        __print: (s: string) => text().write(s),
        __size: () => [fb().width, fb().height],
        __has_font: (name: string) => device.hasFont(String(name)),
    };

    implemented.add('display.print');

    const controller = {
        get_state: impl('controller.get_state', () => device.readControllerState()),
    };

    const util = {
        exit: impl('util.exit', () => {
            throw new LuaExit();
        }),
        sleep: impl('util.sleep', (sec: number) => hooks.sleepMs(Math.max(0, Math.round(sec * 1000)))),
        time: impl('util.time', () => hooks.now() / 1000),
        // На залізі це справжні байти купи ESP32. У браузері такого числа не
        // існує, а правдоподібне вводило б в оману: програма вирішувала б, що
        // пам'ять скінчилася або що її вдосталь, спираючись на вигадку. Тому
        // нуль — виклик не падає, але й нічого не обіцяє.
        free_ram: impl('util.free_ram', () => 0),
        total_ram: impl('util.total_ram', () => 0),
    };

    /**
     * math — ПОВНА заміна стандартної таблиці, а не доповнення.
     *
     * `lualilka_math_register` робить `luaL_newlib` і `lua_setglobal("math")`,
     * тобто затирає таблицю Lua цілком. Отже на Лілці НЕМАЄ `math.huge`,
     * `math.fmod`, `math.tointeger`, `math.type`, `math.maxinteger`. Скрипт,
     * який на них спирається, працює у звичайній Lua і падає на залізі —
     * саме тому емулятор мусить поводитися так само.
     *
     * Арифметика тут — арифметика float, крок за кроком. Lua прошивки зібрана
     * з `LUA_32BITS` (mischief/lua, luaconf.h), тож `lua_Number` — це `float`:
     * кожен аргумент приходить float, кожна операція `float * float` у C дає
     * float, а `lua_pushnumber` ще раз обрізає результат до float. `f()` після
     * кожної операції відтворює саме це. Звірено з залізом: 26 із 27 значень
     * збігаються до біта; тригонометрія й log — після порту newlib (libm.ts).
     *
     * Кількість аргументів і їхні типи перевіряє преамбула: помилки мусять
     * мати позицію виклику в скрипті, а її знає лише Lua.
     */
    const f = Math.fround;
    // Таблиця Lua приходить проксі-об'єктом; послідовність уже зібрала преамбула
    const seq = (t: unknown): number[] => Object.values(t as Record<string, number>).map(Number);
    const fsqrt = (v: number) => f(Math.sqrt(f(v)));

    const mathApi = {
        // `random()` без аргументів — `(float)rand() / RAND_MAX`, з аргументами
        // — Arduino random(): верхня межа НЕ включається, на відміну від Lua.
        random: impl('math.random', (a?: number, b?: number) => {
            if (a === undefined) return f(Math.random());
            if (b === undefined) return Math.floor(Math.random() * Math.trunc(a));
            const lo = Math.trunc(a);
            const hi = Math.trunc(b);
            return lo + Math.floor(Math.random() * (hi - lo));
        }),
        clamp: impl('math.clamp', (v: number, lo: number, hi: number) => {
            const x = f(v);
            return x < f(lo) ? f(lo) : x > f(hi) ? f(hi) : x;
        }),
        // a + (b - a) * t — три операції float
        lerp: impl('math.lerp', (a: number, b: number, t: number) => f(f(a) + f(f(f(b) - f(a)) * f(t)))),
        map: impl('math.map', (v: number, i1: number, i2: number, o1: number, o2: number) =>
            f(f(f(f(f(v) - f(i1)) * f(f(o2) - f(o1))) / f(f(i2) - f(i1))) + f(o1)),
        ),
        abs: impl('math.abs', (v: number) => Math.abs(f(v))),
        // Прошивка кладе аргумент у int ДО порівняння:
        // `int value = luaL_checknumber(L, 1)`. Тому math.sign(0.5) там 0, а
        // не 1 — дріб відкидається у бік нуля разом зі знаком.
        sign: impl('math.sign', (v: number) => Math.sign(Math.trunc(f(v)))),
        sqrt: impl('math.sqrt', (v: number) => fsqrt(v)),
        pow: impl('math.pow', (base: number, exp: number) => powf(base, exp)),
        min: impl('math.min', (t: unknown) => f(Math.min(...seq(t).map(f)))),
        max: impl('math.max', (t: unknown) => f(Math.max(...seq(t).map(f)))),
        // Сума накопичується у float — і в avg теж, до ділення
        sum: impl('math.sum', (t: unknown) => seq(t).reduce((acc, v) => f(acc + f(v)), 0)),
        avg: impl('math.avg', (t: unknown) => {
            const values = seq(t);
            return f(values.reduce((acc, v) => f(acc + f(v)), 0) / values.length);
        }),
        floor: impl('math.floor', (v: number) => Math.floor(f(v))),
        ceil: impl('math.ceil', (v: number) => Math.ceil(f(v))),
        // roundf округлює половину ВІД нуля: -2.5 -> -3, а Math.round дав би -2
        round: impl('math.round', (v: number) => {
            const x = f(v);
            return Math.sign(x) * Math.round(Math.abs(x));
        }),
        // sinf/cosf/tanf і решта — порт fdlibm з newlib прошивки, а не Math.*:
        // залізо округлює не завжди правильно, і це видно на пікселях
        // (src/emulator/libm.ts). Звірено із залізом до біта; виняток — pow:
        // 54 із 60 значень, решта на 1 ulp інша, і причину ще не знайдено.
        sin: impl('math.sin', (v: number) => sinf(v)),
        cos: impl('math.cos', (v: number) => cosf(v)),
        tan: impl('math.tan', (v: number) => tanf(v)),
        asin: impl('math.asin', (v: number) => asinf(v)),
        acos: impl('math.acos', (v: number) => acosf(v)),
        atan: impl('math.atan', (v: number) => atanf(v)),
        atan2: impl('math.atan2', (y: number, x: number) => atan2f(y, x)),
        // log(float) — це logf; з основою: logf(value) / logf(base) у float
        log: impl('math.log', (v: number, base?: number) =>
            base === undefined ? logf(v) : f(logf(v) / logf(base)),
        ),
        // value * 180 — float, а ділення на M_PI (double) уже в double
        deg: impl('math.deg', (v: number) => f(f(f(v) * 180) / Math.PI)),
        // value * M_PI — одразу double, і лише результат обрізається до float
        rad: impl('math.rad', (v: number) => f((f(v) * Math.PI) / 180)),
        len: impl('math.len', (x: number, y: number) => fsqrt(f(f(f(x) * f(x)) + f(f(y) * f(y))))),
        dist: impl('math.dist', (x1: number, y1: number, x2: number, y2: number) => {
            const dx = f(f(x2) - f(x1));
            const dy = f(f(y2) - f(y1));
            return fsqrt(f(f(dx * dx) + f(dy * dy)));
        }),
        __norm: impl('math.norm', (x: number, y: number) => {
            const fx = f(x);
            const fy = f(y);
            const length = fsqrt(f(f(fx * fx) + f(fy * fy)));
            return [f(fx / length), f(fy / length)];
        }),
        // Обертання тут — через таблиці прошивки, і БЕЗ відкидання дробу:
        // на відміну від Transform, math.rotate повертає дробові числа
        __rotate: impl('math.rotate', (x: number, y: number, angle: number) => {
            const c = f(fCos360(f(angle)));
            const s = f(fSin360(f(angle)));
            const fx = f(x);
            const fy = f(y);
            return [f(f(fx * c) - f(fy * s)), f(f(fx * s) + f(fy * c))];
        }),
        // Константи прошивки — M_PI, M_E, M_PI * 2 після lua_pushnumber у float
        __constants: () => [f(Math.PI), f(Math.E), f(Math.PI * 2)],
    };

    /**
     * geometry — дослівний порт lualilka_geometry.cpp, разом із його вадою.
     *
     * `intersect_lines` повертає ЛИШЕ boolean, а не точку перетину, і в
     * формулі для `u` знак перевернутий. Через це на залізі перетин двох
     * діагоналей (0,0)-(10,10) і (0,10)-(10,0) дає false — перевірено на
     * справжній Лілці. Емулятор мусить відповідати так само, інакше гра, що
     * працює в браузері, на залізі не бачитиме зіткнень.
     */
    const geometry = {
        intersect_lines: impl(
            'geometry.intersect_lines',
            (ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number) => {
                [ax, ay, bx, by, cx, cy, dx, dy] = [ax, ay, bx, by, cx, cy, dx, dy].map(f);
                const denominator = f(f(f(by - ay) * f(dx - cx)) - f(f(bx - ax) * f(dy - cy)));
                if (denominator === 0) return false;
                const t = f(f(f(f(cy - ay) * f(dx - cx)) - f(f(cx - ax) * f(dy - cy))) / denominator);
                const u = f(-f(f(f(ay - by) * f(cx - ax)) - f(f(ax - bx) * f(cy - ay))) / denominator);
                return t >= 0 && t <= 1 && u >= 0 && u <= 1;
            },
        ),
        intersect_aabb: impl(
            'geometry.intersect_aabb',
            (ax: number, ay: number, aw: number, ah: number, bx: number, by: number, bw: number, bh: number) => {
                [ax, ay, aw, ah, bx, by, bw, bh] = [ax, ay, aw, ah, bx, by, bw, bh].map(f);
                return f(ax) < f(bx + bw) && f(ax + aw) > bx && ay < f(by + bh) && f(ay + ah) > by;
            },
        ),
    };

    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    const resources = {
        load_image: impl(
            'resources.load_image',
            (path: string, transparentColor?: number, pivotX?: number, pivotY?: number) => {
                // pivot читається лише коли аргументів БІЛЬШЕ ТРЬОХ: виклик із
                // трьома тихо його втрачає. Особливість первотвору.
                const hasPivot = pivotX !== undefined && pivotY !== undefined;
                const image = device.loadImage(path, {
                    transparentColor: transparentColor ?? NO_TRANSPARENT_COLOR,
                    pivotX: hasPivot ? pivotX : 0,
                    pivotY: hasPivot ? pivotY : 0,
                });
                return imageHandle(device.images.add(image), image);
            },
        ),
        read_file: impl('resources.read_file', (path: string) => {
            const full = device.resolveResourcePath(path);
            const bytes = device.vfs.read(full);
            if (!bytes) throw new Error(`Не вдалося відкрити файл ${full}`);
            return decoder.decode(bytes);
        }),
        write_file: impl('resources.write_file', (path: string, content: string) => {
            device.writeFile(device.resolveResourcePath(path), encoder.encode(content));
        }),
        /**
         * Завантаження аудіофайлу в пам'ять.
         *
         * Порт `lualilka_resources_loadAudio`: формат визначається ЛИШЕ за
         * розширенням (не за вмістом), і будь-яке інше, крім п'яти читаних, дає
         * помилку одразу — ще до відтворення. Форма результату та сама, що й у
         * прошивці: { size, type, pointer }. `pointer` тут — числовий дескриптор
         * у реєстрі, бо справжніх вказівників на Sound у браузері немає.
         */
        load_audio: impl('resources.load_audio', (path: string) => {
            const full = device.resolveResourcePath(String(path));
            const type = audioTypeByExtension(full);
            if (!type) {
                throw new Error(
                    `Непідтримуваний формат аудіо: ${full} (читаються лише .mod, .wav, .mp3, .aac, .flac)`,
                );
            }
            const bytes = device.vfs.read(full);
            if (!bytes) throw new Error(`Не вдалося відкрити файл ${full}`);
            if (bytes.length === 0) throw new Error(`Аудіофайл порожній: ${full}`);
            const id = nextAudioId++;
            audioResources.set(id, { bytes, type });
            return { size: bytes.length, type, pointer: id };
        }),

        /**
         * Звільнення зображення. На залізі це справді важливо — пам'яті
         * обмаль, і `ship.lua` викликає це щокадру при обертанні. У браузері
         * пам'ять збирається сама, тож тут лише прибирання з реєстру.
         */
        delete: impl('resources.delete', (handle: unknown) => {
            const id = typeof handle === 'number' ? handle : (handle as { id?: number } | null)?.id;
            if (typeof id === 'number') device.images.release(id);
        }),

        rotate_image: impl('resources.rotate_image', (handle: unknown, angle: number, blank: number) =>
            imageHandle(device.images.add(device.image(handle).rotate(angle, blank)), device.image(handle)),
        ),
        flip_image_x: impl('resources.flip_image_x', (handle: unknown) =>
            imageHandle(device.images.add(device.image(handle).flipX()), device.image(handle)),
        ),
        flip_image_y: impl('resources.flip_image_y', (handle: unknown) =>
            imageHandle(device.images.add(device.image(handle).flipY()), device.image(handle)),
        ),
    };

    /**
     * Файлові операції зі світу `sdcard.*`.
     *
     * Шлях тут склеюється з "/sd" БЕЗ роздільника — так робить прошивка.
     * Тому шлях мусить починатися з риски. Поведінку відтворено, але до
     * помилки додається підказка: на залізі консолі середовища немає, тож
     * пояснення нічого не ламає.
     */
    const sdPath = (path: string, operation: string): string => {
        const resolved = device.resolveSdPath(path);
        if (resolved.suspicious) {
            hooks.print(
                `⚠ ${operation}: шлях "${path}" перетворився на "${resolved.path}". ` +
                    `Прошивка склеює "/sd" і шлях без роздільника, тож шлях має починатися з "/" — спробуйте "/${path}".`,
            );
        }
        return resolved.path;
    };

    /** Дескриптор відкритого файлу. Порт FILE* із метатаблиці FILE_OBJECT. */
    interface OpenFile {
        path: string;
        mode: string;
        position: number;
        ok: boolean;
    }

    const openFiles = new Map<number, OpenFile>();
    let nextFileId = 1;

    const fileOf = (handle: unknown): OpenFile => {
        const id = typeof handle === 'number' ? handle : (handle as { id?: number } | null)?.id;
        const file = typeof id === 'number' ? openFiles.get(id) : undefined;
        if (!file) throw new Error('Очікувався файловий об\'єкт');
        return file;
    };

    /**
     * Порт `fopen`. Один на два простори імен: `sdcard.open` і `fs.open`
     * різняться лише тим, як рахується шлях, — метатаблиця файлового об'єкта
     * в прошивці буквально одна (`#define FILE_OBJECT "File"` в обох
     * заголовках, тож другий `luaL_newmetatable` повертає вже створену).
     *
     * Режими читаються так само, як у C:
     *   "r" — файлу немає, отже і об'єкта немає (fopen дає NULL);
     *   "w" — файл обрізається до нуля, навіть якщо вже існував;
     *   "a" — позиція одразу в кінці, і туди ж лягає весь запис.
     */
    const openFileAt = (full: string, mode: string): number => {
        const exists = device.vfs.exists(full);
        const truncating = mode.includes('w');
        const appending = mode.includes('a');
        const writing = truncating || appending;
        if (truncating || (appending && !exists)) device.writeFile(full, new Uint8Array(0));
        const size = appending ? (device.vfs.read(full)?.length ?? 0) : 0;
        const id = nextFileId++;
        openFiles.set(id, { path: full, mode, position: size, ok: exists || writing });
        return id;
    };

    const sdcard = {
        __open: impl('sdcard.open', (path: string, mode = 'r') =>
            openFileAt(sdPath(path, 'sdcard.open'), mode),
        ),
        // exists() у прошивці — це !!filePointer, тобто «чи вдалося відкрити»,
        // а не «чи існує шлях»
        __exists: (handle: unknown) => fileOf(handle).ok,
        __size: (handle: unknown) => {
            const file = fileOf(handle);
            if (!file.ok) throw new Error('Не вдалося визначити розмір файлу');
            return device.vfs.read(file.path)?.length ?? 0;
        },
        __seek: (handle: unknown, position: number) => {
            fileOf(handle).position = Math.trunc(position);
        },
        __read: (handle: unknown, maxBytes: number) => {
            const file = fileOf(handle);
            if (!file.ok) throw new Error('Не вдалося прочитати файл');
            const bytes = device.vfs.read(file.path) ?? new Uint8Array(0);
            const slice = bytes.subarray(file.position, file.position + Math.trunc(maxBytes));
            file.position += slice.length;
            return decoder.decode(slice);
        },
        // write у прошивці — це fprintf("%s"), тож запис обривається на
        // нульовому байті. read при цьому двійково-безпечний. Асиметрія
        // первотвору збережена.
        __write: (handle: unknown, text: string) => {
            const file = fileOf(handle);
            if (!file.ok) throw new Error('Не вдалося записати у файл');
            const cut = text.indexOf('\0');
            const payload = encoder.encode(cut >= 0 ? text.slice(0, cut) : text);
            const current = device.vfs.read(file.path) ?? new Uint8Array(0);
            const merged = new Uint8Array(Math.max(current.length, file.position + payload.length));
            merged.set(current);
            merged.set(payload, file.position);
            file.position += payload.length;
            device.writeFile(file.path, merged);
        },
        ls: impl('sdcard.ls', (path: string) => {
            const names = device.vfs.list('/sd' + (path.startsWith('/') ? path : '/' + path));
            // Порожній каталог у прошивці — це помилка, а не порожня таблиця
            if (names.length === 0) throw new Error('Каталог порожній або сталася помилка читання');
            return names;
        }),
        remove: impl('sdcard.remove', (path: string) => {
            const full = sdPath(path, 'sdcard.remove');
            if (!device.vfs.remove(full)) throw new Error(`Не вдалося видалити ${full}`);
        }),
        rename: impl('sdcard.rename', (from: string, to: string) => {
            const source = sdPath(from, 'sdcard.rename');
            const destination = sdPath(to, 'sdcard.rename');
            if (!device.vfs.rename(source, destination)) {
                throw new Error(`Не вдалося перейменувати ${source}`);
            }
        }),
    };

    /**
     * Шлях зі світу `fs.*` — порт `luapath_to_path`.
     *
     * Три правила прошивки, усі три важливі: порожній рядок — це корінь,
     * абсолютний шлях лишається як є, відносний рахується від теки скрипта.
     * Ніякого "/sd" попереду тут НЕ додається — цим `fs` і відрізняється від
     * старішого `sdcard`, який склеює префікс без роздільника.
     */
    const fsPath = (path: string): string => {
        const value = String(path);
        return value === '' ? '/' : device.resolveResourcePath(value);
    };

    /**
     * Файлові операції зі світу `fs.*` (`lualilka_fs.cpp`).
     *
     * Простір імен, якого в емуляторі бракувало: прошивка реєструє глобальний
     * `fs`, анотації його описують, а специфікація його не бачила, бо була
     * знята зі старішого зрізу keira.
     */
    const fs = {
        __open: impl('fs.open', (path: string, mode = 'r') => openFileAt(fsPath(path), mode)),
        ls: impl('fs.ls', (path: string) => {
            const full = fsPath(path);
            // Помилкою прошивка вважає саме невдалий opendir. Порожній
            // каталог невдачею не є — на відміну від sdcard.ls, тут
            // повертається порожня таблиця.
            const info = device.vfs.stat(full);
            if (!info || !info.isDirectory) throw new Error(`Не вдалося прочитати каталог ${full}`);
            return device.vfs.list(full);
        }),
        remove: impl('fs.remove', (path: string) => {
            const full = fsPath(path);
            if (!device.vfs.remove(full)) throw new Error(`Не вдалося видалити ${full}`);
        }),
        rename: impl('fs.rename', (from: string, to: string) => {
            const source = fsPath(from);
            const destination = fsPath(to);
            if (!device.vfs.rename(source, destination)) {
                throw new Error(`Не вдалося перейменувати ${source}`);
            }
        }),
        // joinpath — це FileUtils::joinPath, той самий, що вже є у vfs.ts.
        // Шляхи тут не розв'язуються: прошивка просто склеює два рядки.
        joinpath: impl('fs.joinpath', (left: string, right: string) =>
            joinPath(String(left), String(right)),
        ),
        mkpath: impl('fs.mkpath', (path: string) => {
            const full = fsPath(path);
            // Прошивка пропускає корінь "/<монтування>": на ньому mkdir не
            // викликається взагалі, і якщо іншого роздільника в шляху немає —
            // виклик тихо нічого не робить.
            if (dirname(full) === '/') return;
            device.vfs.mkdir(full);
        }),
    };

    /**
     * Віджети інтерфейсу.
     *
     * У прошивці кожен віджет — це userdata з метатаблицею. Тут — реєстр із
     * числовими ідентифікаторами, як і для зображень: об'єкти з боку JS
     * приїжджають у Lua проксі, а не таблицями, і поводяться інакше.
     *
     * ВІДСТУП ВІД ПЕРВОТВОРУ, свідомий і єдиний такий у проєкті.
     *
     * У прошивці `lualilka_draw_object_*` після малювання викликає
     * `app->queueDraw()`. Але головний цикл `AbstractLuaRunnerApp::execute()`
     * наприкінці кадру викликає `queueDraw()` ще раз. Отже на кожен кадр
     * припадає ДВА обміни буферів.
     *
     * Наслідок: після першого обміну публікується кадр із віджетом, після
     * другого — протилежний буфер, у який цього кадру ніхто не малював. Екран
     * поперемінно показує віджет і застарілий вміст, а лічильник пропущених
     * кадрів показує рівно половину.
     *
     * Тут другий виклик прибрано: кадр публікує лише головний цикл. Це
     * порушує правило «відтворювати як є», але без цього віджети непридатні
     * до використання. Дефект надіслано команді прошивки (D5).
     */
    type Widget = Alert | InputDialog | ProgressDialog;
    const widgets = new Map<number, Widget>();
    let nextWidgetId = 1;

    const widgetOf = <T extends Widget>(handle: unknown, kind: new (...args: never[]) => T): T => {
        const id = typeof handle === 'number' ? handle : (handle as { id?: number } | null)?.id;
        const widget = typeof id === 'number' ? widgets.get(id) : undefined;
        if (!(widget instanceof kind)) throw new Error('Очікувався інший тип віджета');
        return widget;
    };

    const addWidget = (widget: Widget): number => {
        const id = nextWidgetId++;
        widgets.set(id, widget);
        return id;
    };

    const fonts = (name: string) => device.font(name);

    const ui = {
        __new_alert: impl('alertUI', (title: string, message: string) =>
            addWidget(new Alert(String(title), String(message))),
        ),
        __alert_update: impl('alertUI.update', (handle: unknown) =>
            widgetOf(handle, Alert).update(device.readControllerState()),
        ),
        __alert_draw: impl('alertUI.draw', (handle: unknown) => {
            widgetOf(handle, Alert).draw(fb(), fonts);
        }),
        __alert_isFinished: impl('alertUI.isFinished', (handle: unknown) =>
            widgetOf(handle, Alert).isFinished(),
        ),
        __alert_setTitle: impl('alertUI.setTitle', (handle: unknown, title: string) => {
            widgetOf(handle, Alert).setTitle(String(title));
        }),
        __alert_setMessage: impl('alertUI.setMessage', (handle: unknown, message: string) => {
            widgetOf(handle, Alert).setMessage(String(message));
        }),
        __alert_addActivationButton: impl('alertUI.addActivationButton', (handle: unknown, button: string) => {
            widgetOf(handle, Alert).addActivationButton(String(button) as ButtonName);
        }),
        __alert_getButton: impl('alertUI.getButton', (handle: unknown) =>
            widgetOf(handle, Alert).getButton(),
        ),

        __new_keyboard: impl('keyboardUI', (title: string) => addWidget(new InputDialog(String(title)))),
        __kb_update: impl('keyboardUI.update', (handle: unknown) =>
            widgetOf(handle, InputDialog).update(device.readControllerState(), hooks.now()),
        ),
        __kb_draw: impl('keyboardUI.draw', (handle: unknown) => {
            widgetOf(handle, InputDialog).draw(fb(), fonts);
        }),
        __kb_isFinished: impl('keyboardUI.isFinished', (handle: unknown) =>
            widgetOf(handle, InputDialog).isFinished(),
        ),
        __kb_setMasked: impl('keyboardUI.setMasked', (handle: unknown, masked: boolean) => {
            widgetOf(handle, InputDialog).setMasked(!!masked);
        }),
        __kb_setValue: impl('keyboardUI.setValue', (handle: unknown, value: string) => {
            widgetOf(handle, InputDialog).setValue(String(value));
        }),
        __kb_getValue: impl('keyboardUI.getValue', (handle: unknown) =>
            widgetOf(handle, InputDialog).getValue(),
        ),

        __new_progress: impl('progressUI', (title: string, message: string) =>
            addWidget(new ProgressDialog(String(title), String(message))),
        ),
        __progress_draw: impl('progressUI.draw', (handle: unknown) => {
            widgetOf(handle, ProgressDialog).draw(fb(), fonts);
        }),
        __progress_setMessage: impl('progressUI.setMessage', (handle: unknown, message: string) => {
            widgetOf(handle, ProgressDialog).setMessage(String(message));
        }),
        __progress_setProgress: impl('progressUI.setProgress', (handle: unknown, progress: number) => {
            widgetOf(handle, ProgressDialog).setProgress(Number(progress));
        }),
    };

    // Методи файлового об'єкта живуть у преамбулі поверх __-функцій вище,
    // тож у звіті покриття їх треба позначити окремо
    for (const name of ['File.exists', 'File.read', 'File.seek', 'File.size', 'File.write']) {
        implemented.add(name);
    }

    /**
     * Збереження стану.
     *
     * Формат — той самий текстовий, що в `lualilka_state_save`: по три рядки
     * на значення (ключ, тип, значення). Завдяки цьому файл `.state`
     * переноситься між браузером і залізом.
     *
     * Тут лише доступ до файлу. Що саме означають `save`, `reset` і `clear` —
     * вирішує преамбула, бо всі три працюють із глобальною змінною `state`, а
     * до неї з боку JS діла немає. Важливо, що це три РІЗНІ дії: `clear`
     * видаляє файл, `reset` його перечитує.
     */
    const state = {
        __path: impl('state.path', () => device.scriptPath.replace(/\.[^./]*$/, '.state')),
        __exists: () => device.vfs.exists(state.__path()),
        __save: impl('state.save', (serialized: string) => {
            device.writeFile(state.__path(), encoder.encode(serialized));
        }),
        __load: () => {
            const bytes = device.vfs.read(state.__path());
            return bytes ? decoder.decode(bytes) : '';
        },
        // clear() у прошивці — це remove(path) плюс state = nil
        __clear: impl('state.clear', () => {
            device.vfs.remove(state.__path());
        }),
    };
    // reset() цілком живе в преамбулі: він лише перечитує файл
    implemented.add('state.reset');

    const transforms = {
        __new: impl('transforms.new', () => transformHandle(new Transform())),
        __rotate: (m: number[], angle: number) => transformHandle(fromMatrix(m).rotate(angle)),
        __scale: (m: number[], sx: number, sy: number) => transformHandle(fromMatrix(m).scale(sx, sy)),
        __multiply: (a: number[], b: number[]) => transformHandle(fromMatrix(a).multiply(fromMatrix(b))),
        __inverse: (m: number[]) => transformHandle(fromMatrix(m).inverse()),
        __apply: (m: number[], x: number, y: number) => {
            const v = fromMatrix(m).apply(x, y);
            return [v.x, v.y];
        },
    };
    for (const name of ['Transform.rotate', 'Transform.scale', 'Transform.multiply', 'Transform.inverse', 'Transform.vtransform', 'Transform.get', 'Transform.set']) {
        implemented.add(name);
    }

    /**
     * Зумер. `playMelody` у прошивці запускає окреме завдання і повертається
     * одразу, тому тут теж не блокує. Тривалість ноти рахується так само:
     * `(60000 / tempo) / |size|`, а від'ємний size додає половину — це нота з
     * крапкою. Частота 0 означає паузу.
     */
    const buzzer = {
        play: impl('buzzer.play', (frequency: number, duration?: number) =>
            hooks.sound({
                kind: 'tone',
                frequency: Math.trunc(frequency),
                durationMs: duration === undefined ? null : Math.trunc(duration),
            }),
        ),
        play_melody: impl('buzzer.play_melody', (melody: unknown, tempo: number) => {
            const tones: ToneEvent[] = [];
            for (const item of Object.values(melody as Record<string, unknown>)) {
                const pair = Object.values(item as Record<string, number>);
                tones.push({ frequency: Math.trunc(pair[0] ?? 0), size: Math.trunc(pair[1] ?? 0) });
            }
            hooks.sound({ kind: 'melody', tones, tempo: Math.trunc(tempo) });
        }),
        stop: impl('buzzer.stop', () => hooks.sound({ kind: 'stop' })),
    };

    /**
     * Динамік — відтворення аудіофайлів.
     *
     * Команди виконує головний потік (`SpeakerAudio`): WebAudio у воркері немає.
     * Синхронний стан, який читає Lua, тримає рантайм (`hooks.audio`), бо він
     * має бути готовий у ту саму мить, що й виклик, — як поля задачі плеєра:
     *   - `get_volume` повертає `AudioPlayer::gain` — коефіцієнт, а не 0–100.
     *     Він -1, доки нічого не грало (перевірено на залізі); дробовить його
     *     вже преамбула через `+ 0.0`;
     *   - `set_volume` без відтворення нічого не змінює, бо на залізі команда
     *     йде лише живій задачі плеєра;
     *   - `is_playing` стає false і на паузі (`playing && !finished && !paused`).
     * Монофонічність, обрив попереднього треку й діапазон 0..4 забезпечує шар
     * нижче — рівно як `AudioPlayer`.
     */
    const audio = {
        play: impl('audio.play', (resource: unknown) => {
            const sound = audioResourceOf(resource);
            hooks.audio.play(sound.bytes, sound.type);
        }),
        stop: impl('audio.stop', () => hooks.audio.stop()),
        pause: impl('audio.pause', () => hooks.audio.pause()),
        resume: impl('audio.resume', () => hooks.audio.resume()),
        is_playing: impl('audio.is_playing', () => hooks.audio.isPlaying()),
        get_volume: impl('audio.get_volume', () => hooks.audio.getVolume()),
        set_volume: impl('audio.set_volume', (volume: number) => hooks.audio.setVolume(Number(volume))),
    };

    /**
     * crypto — порт lualilka_crypto.cpp. Рядки Lua приходять сюди байтами
     * (див. `__bytes` у преамбулі), бо шифротекст і довільні дані — не UTF-8.
     */
    const bytesOf = (t: unknown) => Uint8Array.from(Object.values(t as Record<string, number>));
    const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const crypto = {
        // lua_pushinteger від uint32 при 32-бітному lua_Integer — знакове число
        crc32: impl('crypto.crc32', (data: unknown) => crc32(bytesOf(data)) | 0),
        md5: impl('crypto.md5', (data: unknown) => hexOf(md5(bytesOf(data)))),
        encrypt: impl('crypto.encrypt', (raw: unknown, rawKey: unknown) => {
            const data = bytesOf(raw);
            const key = bytesOf(rawKey);
            // PKCS7: завжди хоча б один байт доповнення
            const pad = 16 - (data.length % 16);
            const padded = new Uint8Array(data.length + pad);
            padded.set(data);
            padded.fill(pad, data.length);
            const iv = new Uint8Array(16);
            globalThis.crypto.getRandomValues(iv);
            return hexOf(iv) + hexOf(aesCbcEncrypt(key, iv, padded));
        }),
        // Повертає байти або код помилки прошивки; текст підставляє преамбула
        decrypt: impl('crypto.decrypt', (hex: string, rawKey: unknown): number[] | string => {
            const key = bytesOf(rawKey);
            if (hex.length < 64 || hex.length % 2 !== 0) return 'CRYPTO_INVALID_DATA_FORMAT';
            if (!/^[0-9a-fA-F]*$/.test(hex)) return 'CRYPTO_INVALID_HEX_STRING';
            const bin = Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
            const body = bin.slice(16);
            if (body.length === 0 || body.length % 16 !== 0) return 'CRYPTO_INVALID_DATA_SIZE';
            const plain = aesCbcDecrypt(key, bin.slice(0, 16), body);
            const pad = plain[plain.length - 1];
            if (pad === 0 || pad > 16) return 'CRYPTO_INVALID_KEY_OR_DATA';
            for (let i = plain.length - pad; i < plain.length; i++) {
                if (plain[i] !== pad) return 'CRYPTO_INVALID_KEY_OR_DATA';
            }
            return Array.from(plain.slice(0, plain.length - pad));
        }),
    };

    /**
     * wifi — імітація `lualilka_wifi.cpp` поверх однієї віртуальної точки
     * доступу.
     *
     * Справжнього радіо в браузері немає, тож відтворюється те, що бачить
     * скрипт: KeiraOS під'єднується до мережі сама ще до запуску програми,
     * тому статус одразу `WL_CONNECTED`, якщо браузер онлайн. Коди — з
     * `wl_status_t` (arduino-esp32, `WiFiType.h`); прошивка пушить їх через
     * `lua_pushinteger`, тож вони цілі.
     *
     * Розбіжність: на залізі `WiFi.begin` асинхронний, і статус кілька
     * секунд лишається не 3. Тут під'єднання миттєве.
     */
    const WL_CONNECTED = 3;
    const WL_DISCONNECTED = 6;
    const virtualAp = { ssid: 'Lilka-Emulator', rssi: -50, encryption: 3 /* WIFI_AUTH_WPA2_PSK */ };
    let wifiLinked = true;
    const browserOnline = (): boolean =>
        // Під Node `navigator.onLine` немає — вважається, що мережа є
        typeof navigator === 'undefined' || (navigator as { onLine?: boolean }).onLine !== false;
    const wifiConnected = (): boolean => wifiLinked && browserOnline();
    /** `lua_tointeger(L, 1) - 1`: індекс поза списком дає 0, як `WiFi.RSSI`/`encryptionType` для чужого індексу. */
    const apAt = (index: number): typeof virtualAp | null => (Math.trunc(Number(index)) === 1 ? virtualAp : null);

    const wifi = {
        connect: impl('wifi.connect', () => {
            wifiLinked = true;
        }),
        disconnect: impl('wifi.disconnect', () => {
            wifiLinked = false;
        }),
        get_status: impl('wifi.get_status', () => (wifiConnected() ? WL_CONNECTED : WL_DISCONNECTED)),
        scan: impl('wifi.scan', () => (browserOnline() ? [virtualAp.ssid] : [])),
        get_rssi: impl('wifi.get_rssi', (index: number) => apAt(index)?.rssi ?? 0),
        get_encryption_type: impl('wifi.get_encryption_type', (index: number) => apAt(index)?.encryption ?? 0),
        // Формат як у прошивці: "%02X" через двокрапку. Префікс 24:0A:C4 — Espressif
        get_mac: impl('wifi.get_mac', () => '24:0A:C4:4C:69:6C'),
        // IPAddress::toString() без з'єднання — нульова адреса
        get_local_ip: impl('wifi.get_local_ip', () => (wifiConnected() ? '192.168.4.2' : '0.0.0.0')),
        set_config: impl('wifi.set_config', () => {}),
    };

    /**
     * http — порт `lualilka_http_execute` (lualilka_http.cpp).
     *
     * Розбір таблиці аргументів і обрізання тіла робить преамбула; сюди
     * приходить уже те, що прошивка передала б у `HTTPClient`. Повертається
     * таблиця з прапорцями замість `nil`: `null` із JS приїжджає в Lua окремим
     * значенням, а не як `nil`.
     */
    const http = {
        __execute: impl(
            'http.execute',
            (url: unknown, method: string, body: unknown, file: unknown) => {
                // url = nil у прошивці доходить до http.begin(client, nullptr):
                // хоста немає, sendRequest не може з'єднатися — CONNECTION_REFUSED
                // Без Wi-Fi HTTPClient не з'єднається — той самий -1
                const outcome: HttpOutcome =
                    typeof url !== 'string' || !wifiConnected()
                        ? { kind: 'network-error' }
                        : (hooks.http?.({ url, method, body: body ? bytesOf(body) : null }) ?? {
                              kind: 'network-error',
                          });

                if (outcome.kind !== 'response') {
                    // Без Wi-Fi (wifi.disconnect) запит не йшов у мережу — блокувати нікому
                    if (outcome.kind === 'network-error' && typeof url === 'string' && wifiConnected()) {
                        hooks.networkBlocked?.(url);
                    }
                    const code =
                        outcome.kind === 'timeout' ? HTTPC_ERROR_READ_TIMEOUT : HTTPC_ERROR_CONNECTION_REFUSED;
                    return { code, has_response: false, response: [], file_error: false };
                }

                // Тіло відповіді прошивка читає лише при HTTP_CODE_OK
                if (outcome.status !== 200) {
                    return { code: outcome.status, has_response: false, response: [], file_error: false };
                }

                if (typeof file === 'string') {
                    if (!canCreateFile(file)) {
                        return { code: outcome.status, has_response: false, response: [], file_error: true };
                    }
                    // Розбіжність: прошивка копіює потік циклом
                    // `while (connected() && available())` і на повільному
                    // з'єднанні може записати файл не до кінця. Тут відповідь
                    // уже повна, тож файл завжди цілий.
                    device.writeFile(normalizePath(file), outcome.body);
                    return { code: outcome.status, has_response: false, response: [], file_error: false };
                }

                // lua_pushstring(response.c_str()) — рядок закінчується на
                // першому нульовому байті
                const cut = outcome.body.indexOf(0);
                const bytes = cut >= 0 ? outcome.body.subarray(0, cut) : outcome.body;
                return { code: outcome.status, has_response: true, response: Array.from(bytes), file_error: false };
            },
        ),
    };

    /**
     * Чи відкриється `fopen(fileName, "wb")`.
     *
     * Шлях іде у fopen як є, без `luapath_to_path`: відносного шляху ESP-IDF
     * не знає (поточної теки немає), корінь лише для читання, а теки-батька
     * fopen не створює.
     */
    const canCreateFile = (path: string): boolean => {
        if (!path.startsWith('/')) return false;
        const full = normalizePath(path);
        if (device.vfs.stat(full)?.isDirectory) return false;
        const parent = dirname(full);
        if (parent === '/') return false;
        return device.vfs.stat(parent)?.isDirectory === true;
    };

    /**
     * `console.print` прошивки. Рядок збирається в преамбулі, бо правила
     * перетворення значень на текст знає лише Lua, а не JS.
     *
     * В анотаціях keira цього простору імен немає взагалі — його додає
     * FIRMWARE_EXTRAS у scripts/gen-api-spec.mjs, бо на залізі він є, і
     * приклади в тих самих анотаціях ним користуються.
     */
    const console = {
        print: impl('console.print', (s: string) => hooks.print(s)),
    };

    return {
        api: {
            display,
            controller,
            util,
            math: mathApi,
            geometry,
            resources,
            sdcard,
            fs,
            state,
            transforms,
            buzzer,
            audio,
            console,
            crypto,
            http,
            wifi,
            ui,
            __notes: { ...NOTES },
            __strings: { ...FIRMWARE_STRINGS },
            __running: () => hooks.running(),
            __millis: () => hooks.now(),
            __sleep_ms: (ms: number) => hooks.sleepMs(ms),
            __queue_draw: () => device.queueDraw(),
            /**
             * Читання модуля для `require`.
             *
             * Прошивка задає `package.path = <тека скрипта>/?.lua`, тож
             * `require("modules.ship")` перетворюється на
             * `<тека>/modules/ship.lua`. Стандартний пошук Lua тут не працює:
             * він шукає на справжньому диску, якого в браузері немає.
             */
            __read_module: (name: string) => {
                const relative = String(name).replace(/\./g, '/') + '.lua';
                const full = device.resolveResourcePath(relative);
                const bytes = device.vfs.read(full);
                // Порожній рядок замість null: `null` із JS приїжджає в Lua
                // окремим значенням, а не як `nil`, і перевірка на nil його
                // не ловить
                return bytes ? decoder.decode(bytes) : '';
            },
            __sample_buttons: () => device.sampleButtons(),
            __set_fullscreen: (value: boolean) => device.setFullscreen(!!value),
        },
        implemented,
        stubs,
    };
}

/** Дескриптор зображення для Lua: id плюс розміри, як у прошивці. */
function imageHandle(id: number, image: Image) {
    return { id, width: image.width, height: image.height };
}

function transformHandle(t: Transform) {
    const m = t.matrix;
    return [m[0][0], m[0][1], m[1][0], m[1][1]];
}

function fromMatrix(m: number[] | { [k: number]: number }): Transform {
    const a = Array.from({ length: 4 }, (_, i) => Number((m as Record<number, number>)[i] ?? 0));
    return new Transform([
        [a[0], a[1]],
        [a[2], a[3]],
    ]);
}

function toTransform(value: unknown): Transform {
    if (value && typeof value === 'object' && '__m' in (value as Record<string, unknown>)) {
        return fromMatrix((value as { __m: number[] }).__m);
    }
    if (Array.isArray(value)) return fromMatrix(value);
    throw new Error('Очікувався об\'єкт перетворення (transforms.new())');
}
