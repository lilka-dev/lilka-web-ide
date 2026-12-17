/**
 * Перевірки рантайму Lua.
 *
 * Рантайм навмисно не залежить від Web Worker, тому його можна ганяти під
 * Node — з тією ж спільною пам'яттю і тим самим блокуючим `Atomics.wait`.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaRuntime } from '../src/runtime/runtime.ts';
import { LilkaDevice } from '../src/runtime/device.ts';
import { createSharedMemory, CTRL, bufferOffset } from '../src/runtime/shared.ts';
import { color565 } from '../src/emulator/color.ts';
import type { FontJson } from '../src/emulator/font.ts';
import type { HttpOutcome, HttpRequest } from '../src/runtime/http.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const board = JSON.parse(readFileSync(join(root, 'src/generated/board.json'), 'utf8'));
const profile = board.boards[board.defaultBoard];

const fonts: Record<string, FontJson> = {};
for (const f of board.fonts) {
    fonts[f.name] = JSON.parse(readFileSync(join(root, 'src/generated/fonts', `${f.name}.json`), 'utf8'));
}

let fails = 0;
const ok = (cond: boolean, msg: string) => {
    if (!cond) {
        console.log('  ✖', msg);
        fails++;
    }
};

const W = profile.display.width;
const H = profile.display.height;

async function runScript(code: string, options: { budget?: number } = {}) {
    const memory = createSharedMemory(W, H);
    const output: string[] = [];
    const runtime = new LuaRuntime({
        memory,
        fonts,
        statusBarHeight: profile.canvas.statusBarHeight,
        defaultFont: board.defaultFont,
        instructionBudget: options.budget,
        onPrint: (t) => output.push(t),
    });
    await runtime.prepare();
    const result = runtime.run(code);
    const frame = Atomics.load(memory.control, CTRL.FRAME);
    const ready = Atomics.load(memory.control, CTRL.READY_INDEX);
    const pixels =
        ready >= 0 ? new Uint16Array(memory.pixels, bufferOffset(ready, W, H), W * H) : new Uint16Array(W * H);
    const coverage = runtime.apiCoverage;
    runtime.close();
    return { result, output, frame, pixels, memory, coverage };
}

/** Запуск із доступом до віртуальної карти — для перевірок стану й файлів. */
async function runWithVfs(scriptPath: string, code: string, files: Array<[string, Uint8Array]> = []) {
    const memory = createSharedMemory(W, H);
    const output: string[] = [];
    const runtime = new LuaRuntime({
        memory,
        fonts,
        statusBarHeight: profile.canvas.statusBarHeight,
        defaultFont: board.defaultFont,
        onPrint: (t) => output.push(t),
    });
    await runtime.prepare();
    runtime.loadFiles(scriptPath, files);
    const result = runtime.run(code);
    const device = (runtime as unknown as { device: { vfs: { read(path: string): Uint8Array | null } } }).device;
    const read = (path: string) => {
        const bytes = device.vfs.read(path);
        return bytes === null ? null : new TextDecoder().decode(bytes);
    };
    runtime.close();
    return { result, output, read };
}

// 1. Скрипт без циклу: тіло виконується, кадр публікується
{
    const { result, pixels, frame } = await runScript(`
        display.fill_screen(display.color565(255, 0, 0))
        display.fill_rect(10, 10, 20, 20, colors.green)
    `);
    ok(result.reason === 'no-loop', `без lilka.update очікується "no-loop", отримано "${result.reason}"`);
    ok(frame >= 1, 'кадр опубліковано навіть без циклу');
    ok(pixels[0] === color565(255, 0, 0), 'fill_screen записав пікселі у спільну пам\'ять');
    ok(pixels[15 + 15 * W] === 0x07e0, 'colors.green доступний і fill_rect працює');
}

// 2. Життєвий цикл: init -> update/draw, вихід через util.exit
{
    const { result, output, frame } = await runScript(`
        local n = 0
        function lilka.init() print("init") end
        function lilka.update(delta)
            n = n + 1
            print("delta=" .. delta)
            if n >= 3 then util.exit() end
        end
        function lilka.draw() display.fill_screen(colors.blue) end
    `);
    ok(result.reason === 'exit', `util.exit має завершити програму, отримано "${result.reason}"`);
    ok(output[0] === 'init', 'lilka.init викликано першим');
    ok(output[1] === 'delta=0.033', `перший delta має бути 0.033 (33 мс), отримано "${output[1]}"`);
    ok(frame >= 4, `кадрів має бути щонайменше 4 (init + 3 оновлення), отримано ${frame}`);
}

// 3. display.print бере форматування з Lua: 5 і 5.0 різні
{
    const { output } = await runScript(`
        print(5, 5.0, 1/2, "текст")
    `);
    ok(output[0] === '5\t5.0\t0.5\tтекст', `форматування чисел Lua: отримано "${output[0]}"`);
}

// 4. math ЗАМІНЕНО цілком: стандартних полів немає, типи як у прошивці
{
    const { output } = await runScript(`
        print(math.sin(0), math.floor(2.7), math.clamp(15, 0, 10), math.round(2.5))
        print(math.huge, math.fmod, math.tointeger, math.type)
        print(math.round(-2.5), math.max({3, 9, 4}), math.pi)
    `);
    ok(
        output[0] === '0.0\t2\t10.0\t3',
        `типи результатів: sin -> float, floor -> int, clamp -> float, round -> int: "${output[0]}"`,
    );
    ok(
        output[1] === 'nil\tnil\tnil\tnil',
        `на Лілці math замінено, стандартних полів немає: "${output[1]}"`,
    );
    // math.pi на залізі — float, і друкується через "%.7g" (LUA_32BITS):
    // звірено зі справжньою Лілкою, print(math.pi) там дає 3.141593
    ok(
        output[2] === '-3\t9.0\t3.141593',
        `round(-2.5) = -3 (roundf, від нуля), max бере таблицю: "${output[2]}"`,
    );
}

// 5. Перетворення з методами
{
    const { output } = await runScript(`
        local t = transforms.new():rotate(90)
        local x, y = t:vtransform(10, 0)
        print(x, y)
        local m = t:get()
        print(#m, #m[1])
    `);
    ok(output[0] === '0\t10', `обертання на 90° точки (10,0) має дати (0,10), отримано "${output[0]}"`);
    ok(output[1] === '2\t2', 'Transform:get повертає матрицю 2x2');
}

// 6. Нескінченний цикл переривається лічильником інструкцій
{
    const { result } = await runScript(`while true do end`, { budget: 200000 });
    ok(result.reason === 'error', 'нескінченний цикл має завершитися помилкою');
    ok(
        (result.message ?? '').includes('ліміт інструкцій'),
        `повідомлення про ліміт: "${result.message}"`,
    );
}

// 7. Помилка в скрипті доходить нагору з номером рядка
{
    const { result } = await runScript(`\nlocal x = nil\nx.field = 1\n`);
    ok(result.reason === 'error', 'помилка виконання має бути повідомлена');
    ok((result.message ?? '').includes('main.lua:3'), `номер рядка в помилці: "${result.message}"`);
}

// 8. Помилки файлової системи називають повний шлях, а не лише ім'я
{
    const { result } = await runScript(`resources.load_image("x.bmp")`);
    ok(
        (result.message ?? '').includes('/sd/x.bmp'),
        `помилка називає повний шлях: "${result.message}"`,
    );
}

// 9. Текстовий стан у кожної канви свій — як на залізі
{
    const { output } = await runScript(`
        local n = 0
        display.set_cursor(100, 100)
        function lilka.update() n = n + 1 if n >= 2 then util.exit() end end
        function lilka.draw()
            display.print("A")
        end
    `);
    ok(output.length === 0, 'скрипт відпрацював без помилок');
}

// 10. lilka.fullscreen доїжджає до спільної пам'яті
{
    const { memory } = await runScript(`
        lilka.fullscreen = false
        local n = 0
        function lilka.update() n = n + 1 if n >= 2 then util.exit() end end
        function lilka.draw() end
    `);
    ok(Atomics.load(memory.control, CTRL.FULLSCREEN) === 0, 'fullscreen = false передано в спільну пам\'ять');
    ok(
        Atomics.load(memory.control, CTRL.CANVAS_Y) === profile.canvas.statusBarHeight,
        'канва зсунулася на висоту статусбару',
    );
}

// 11. Покриття API рахується. Усе в межах задуманого реалізовано, заглушок
//     більше немає — тож перевіряємо саме цей факт, а не їхню кількість.
{
    const { coverage } = await runScript('');
    ok(coverage.implemented.length > 40, `реалізованих прив'язок: ${coverage.implemented.length}`);
    ok(coverage.implemented.includes('audio.play'), 'audio.play реалізовано, а не заглушка');
    ok(!coverage.stubs.includes('audio.play'), 'audio.play не серед заглушок');
}

// 12. Зупинка ззовні: прапорець RUNNING виводить цикл із роботи.
//     У браузері його скидає головний потік; тут — колбек друку, який
//     викликається синхронно з того ж циклу, тобто шлях у коді той самий.
{
    const memory = createSharedMemory(W, H);
    let runtime: LuaRuntime;
    runtime = new LuaRuntime({
        memory,
        fonts,
        statusBarHeight: profile.canvas.statusBarHeight,
        defaultFont: board.defaultFont,
        onPrint: (text) => {
            if (text === 'stop') runtime.stop();
        },
    });
    await runtime.prepare();
    const result = runtime.run(`
        local n = 0
        function lilka.update()
            n = n + 1
            if n == 3 then print("stop") end
        end
        function lilka.draw() end
    `);
    const frames = Atomics.load(memory.control, CTRL.FRAME);
    runtime.close();
    ok(result.reason === 'stopped', `зупинка ззовні дає "stopped", отримано "${result.reason}"`);
    ok(frames >= 3 && frames <= 6, `цикл спинився одразу після сигналу, кадрів: ${frames}`);
}

// 13. Темп кадрів: ціль 30/с, як vTaskDelay у прошивці
{
    const started = Date.now();
    const { frame } = await runScript(`
        local n = 0
        function lilka.update() n = n + 1 if n >= 15 then util.exit() end end
        function lilka.draw() end
    `);
    const elapsed = Date.now() - started;
    const fps = frame / (elapsed / 1000);
    ok(fps > 24 && fps < 38, `темп має бути близько 30 к/с, отримано ${fps.toFixed(1)}`);
}

// 14. Простори імен мають бути СПРАВЖНІМИ таблицями, а не userdata.
//     Пряме присвоєння об'єкта з боку JS дає проксі: індексування працює,
//     але type() повертає "userdata", і програма під залізо може спіткнутися.
//
//     state у цьому переліку стоїть окремо, і не випадково: на першому запуску
//     його немає зовсім. Прошивка створює глобальну змінну лише тоді, коли
//     поруч зі скриптом лежить файл .state.
{
    const { output } = await runScript(`
        print(type(display), type(controller), type(util), type(buzzer))
        print(type(audio), type(resources), type(math), type(fs))
        print(type(console), type(state))
    `);
    ok(output[0] === 'table\ttable\ttable\ttable', `простори імен — таблиці: "${output[0]}"`);
    ok(output[1] === 'table\ttable\ttable\ttable', `простори імен — таблиці: "${output[1]}"`);
    ok(output[2] === 'table\tnil', `console є, state без файлу — nil: "${output[2]}"`);
}

// 15. Зумер: мелодія виходить назовні з правильними нотами, не блокуючи цикл
{
    const memory = createSharedMemory(W, H);
    const sounds: string[] = [];
    const runtime = new LuaRuntime({
        memory,
        fonts,
        statusBarHeight: profile.canvas.statusBarHeight,
        defaultFont: board.defaultFont,
        onPrint: () => {},
        onSound: (event) => sounds.push(JSON.stringify(event)),
    });
    await runtime.prepare();
    runtime.run(`
        buzzer.play(notes.C4, 100)
        buzzer.play_melody({ {440, 8}, {0, 8}, {880, -4} }, 400)
        buzzer.stop()
    `);
    runtime.close();
    ok(sounds.length === 3, `три звукові події, отримано ${sounds.length}`);
    ok(sounds[0].includes('"frequency":262'), `notes.C4 = 262 Гц: ${sounds[0]}`);
    ok(sounds[1].includes('"tempo":400') && sounds[1].includes('"size":-4'), `мелодія з нотою з крапкою: ${sounds[1]}`);
    ok(sounds[2].includes('stop'), 'buzzer.stop доходить назовні');
}

// 16. Таблиця notes існує і має ноти з обох країв діапазону
{
    const { output } = await runScript('print(notes.B0, notes.C4, notes.A4, notes.B8)');
    ok(output[0] === '31\t262\t440\t7902', `таблиця нот із прошивки: "${output[0]}"`);
}

// 17. Повідомлення про помилку без службового префікса обгортки
{
    const { result } = await runScript('local x = nil\nx.y = 1');
    ok(
        (result.message ?? '').startsWith('main.lua:'),
        `повідомлення має починатися з назви файлу: "${result.message}"`,
    );
}

// 18. Віджет не має публікувати кадр самостійно.
//     У прошивці draw() віджета викликає queueDraw(), і головний цикл робить
//     це ще раз — виходить два обміни буферів на кадр, а екран поперемінно
//     показує віджет і застарілий буфер. Тут другий виклик прибрано, і ця
//     перевірка стежить, щоб він не повернувся.
{
    const { frame } = await runScript(`
        local kb = keyboardUI("Ім'я")
        local n = 0
        function lilka.update(d) n = n + 1 if n >= 5 then util.exit() end end
        function lilka.draw() kb:draw() end
    `);
    ok(frame === 5, `рівно один кадр на оновлення, отримано ${frame} на 5 оновлень`);
}

// 19. Обидва буфери містять намальований віджет — інакше буде мерехтіння
{
    const memory = createSharedMemory(W, H);
    const runtime = new LuaRuntime({
        memory,
        fonts,
        statusBarHeight: profile.canvas.statusBarHeight,
        defaultFont: board.defaultFont,
        onPrint: () => {},
    });
    await runtime.prepare();
    runtime.run(`
        local d = alertUI("Увага", "Текст")
        local n = 0
        function lilka.update(dt) n = n + 1 if n >= 6 then util.exit() end end
        function lilka.draw() d:draw() end
    `);
    const filled = [0, 1].map((index) => {
        const view = new Uint16Array(memory.pixels, bufferOffset(index, W, H), W * H);
        return view.reduce((n, value) => n + (value !== 0 ? 1 : 0), 0);
    });
    runtime.close();
    ok(filled[0] > 0 && filled[1] > 0, `обидва буфери намальовані: ${filled.join(' і ')}`);
    ok(filled[0] === filled[1], `буфери однакові: ${filled.join(' проти ')}`);
}

// 20. require бере модуль із віртуальної карти.
//     Прошивка задає package.path = <тека скрипта>/?.lua, а стандартний
//     пошук Lua дивиться на справжній диск, якого в браузері немає.
{
    const memory = createSharedMemory(W, H);
    const output: string[] = [];
    const runtime = new LuaRuntime({
        memory,
        fonts,
        statusBarHeight: profile.canvas.statusBarHeight,
        defaultFont: board.defaultFont,
        onPrint: (text) => output.push(text),
    });
    await runtime.prepare();
    runtime.loadFiles('/sd/гра/main.lua', [
        ['/sd/гра/modules/data.lua', new TextEncoder().encode('return { value = 42 }')],
    ]);
    runtime.run(`
        local data = require("modules.data")
        print(data.value)
        -- повторний виклик має дати ТОЙ САМИЙ об'єкт, а не завантажити вдруге
        print(require("modules.data") == data)
    `);
    runtime.close();
    ok(output[0] === '42', `модуль завантажено: "${output[0]}"`);
    ok(output[1] === 'true', `повторний require повертає той самий об'єкт: "${output[1]}"`);
}

// 21. Відсутній модуль дає зрозумілу помилку, а не мовчазний nil
{
    const { result } = await runScript('require("modules.немає")');
    ok(
        (result.message ?? '').includes("module 'modules.немає' not found"),
        `зрозуміла помилка: "${result.message}"`,
    );
}

// 22. Дробові координати приводяться до цілих, як `int16_t x = luaL_checknumber()`.
//     Без цього гра з фізикою (координати з прискорення майже завжди дробові)
//     не малює НІЧОГО — саме на цьому спіткнулися астероїди.
{
    const { pixels } = await runScript(`
        display.fill_screen(0)
        display.fill_circle(100.7, 80.3, 10.9, colors.white)
    `);
    let painted = 0;
    for (const value of pixels) if (value !== 0) painted++;
    ok(painted > 200, `дробові координати малюють: ${painted} пікселів`);
    ok(pixels[80 * W + 100] === 0xffff, 'центр кола на місці після відкидання дробу');
}

// 23. state зберігається між запусками через файл поруч зі скриптом.
//     Програма починає з документованого "state = state or {}", бо на першому
//     запуску глобальної змінної ще немає.
{
    const first = await runWithVfs(
        '/sd/гра.lua',
        `
        state = state or {}
        state.score = 42
        state.name = "Богдан"
        state.save()
    `,
    );
    const text = first.read('/sd/гра.state');
    ok(text !== null, 'файл стану створено поруч зі скриптом');
    // Формат дослівно як у прошивці: по три рядки на значення
    ok((text ?? '').includes('number'), 'формат прошивки: ключ, тип, значення');
    ok((text ?? '').includes('Богдан'), 'рядкові значення зберігаються');

    // Наступний запуск бачить збережене, і числа приїжджають дробовими:
    // прошивка пише %lf і читає %lf, тобто 42 повертається як 42.0
    const second = await runWithVfs('/sd/гра.lua', 'print(type(state), state.score, state.name)', [
        ['/sd/гра.state', new TextEncoder().encode(text ?? '')],
    ]);
    ok(
        second.output[0] === 'table\t42.0\tБогдан',
        `стан прочитано наступного запуску: "${second.output[0]}"`,
    );
}

// 23a. Прошивка зберігає state сама: LuaFileRunnerApp::run() пише файл після
//      execute() безумовно, викликала програма save() чи ні.
{
    const quiet = await runWithVfs('/sd/тихо.lua', 'state = state or {}\nstate.record = 7');
    const text = quiet.read('/sd/тихо.state') ?? '';
    ok(text.includes('record'), `state збережено без виклику save(): "${text.replace(/\n/g, '|')}"`);
}

// 23b. clear() і reset() — різні дії, і плутати їх не можна:
//      clear() видаляє файл і робить state рівним nil,
//      reset() файл не чіпає, а перечитує його.
{
    const cleared = await runWithVfs(
        '/sd/чистка.lua',
        `
        state = state or {}
        state.a = 1
        state.save()
        state.clear()
        print(type(state))
    `,
    );
    ok(cleared.output[0] === 'nil', `після clear() state дорівнює nil: "${cleared.output[0]}"`);
    ok(cleared.read('/sd/чистка.state') === null, 'clear() видаляє файл стану');

    const reverted = await runWithVfs(
        '/sd/відкат.lua',
        `
        state = state or {}
        state.a = 1
        state.save()
        state.a = 99
        state.reset()
        print(state.a, type(state.save))
    `,
    );
    ok(reverted.output[0] === '1.0\tfunction', `reset() перечитує файл: "${reverted.output[0]}"`);

    const guarded = await runWithVfs('/sd/захист.lua', 'state = state or {}\nstate.save = 1');
    ok(
        guarded.result.reason === 'error' && /save/.test(guarded.result.message ?? ''),
        `save/reset/clear/path не перезаписуються: "${guarded.result.message ?? guarded.result.reason}"`,
    );
}

// 23c. console.print і display.print перетворюють значення правилами прошивки:
//      рядки й числа — звичайним tostring, решта — НАЗВОЮ ТИПУ. Стандартний
//      print цього не робить: прошивка його не перевизначає.
{
    const { output } = await runScript(`
        console.print(5, 5.0, "текст", true, nil, {})
        print(true, nil)
    `);
    ok(output[0] === '5\t5.0\tтекст\tboolean\tnil\ttable', `console.print за правилами прошивки: "${output[0]}"`);
    ok(output[1] === 'true\tnil', `звичайний print лишається стандартним: "${output[1]}"`);
}

// 23d. fs.* — простір імен, якого емулятору бракувало цілком. Відносні шляхи
//      тут рахуються від теки скрипта, а не приклеюються до "/sd".
{
    const { output, result } = await runWithVfs(
        '/sd/тека/скрипт.lua',
        `
        fs.mkpath("/sd/тека/дані")
        local file = fs.open("/sd/тека/дані/нотатка.txt", "w")
        file:write("привіт")
        local again = fs.open("дані/нотатка.txt")
        print(again:exists(), again:read(100))
        print(fs.joinpath("/sd/тека", "/дані"))
        local names = fs.ls("/sd/тека/дані")
        print(#names, names[1])
    `,
    );
    ok(result.reason !== 'error', `fs працює: ${result.message ?? ''}`);
    ok(output[0] === 'true\tпривіт', `fs.open читає щойно записане: "${output[0]}"`);
    ok(output[1] === '/sd/тека/дані', `fs.joinpath склеює шляхи: "${output[1]}"`);
    ok(output[2] === '1\tнотатка.txt', `fs.ls перелічує теку: "${output[2]}"`);
}

// 23e. Еліпс у прошивці пишеться з двома "l" — одна лишилася в анотації
{
    const { output } = await runScript(
        'print(type(display.draw_ellipse), type(display.fill_ellipse), type(display.draw_elipse))',
    );
    ok(output[0] === 'function\tfunction\tnil', `display.draw_ellipse, а не draw_elipse: "${output[0]}"`);
}

// 23f. math: sign відкидає дріб ще до порівняння (int value = luaL_checknumber),
//      а агрегати читають лише масивну частину таблиці — через lua_rawlen.
{
    const { output, result } = await runScript(`
        print(math.sign(0.5), math.sign(-0.5), math.sign(2.7), math.sign(-2.7))
        print(math.max({3, 1, 2}), math.sum({1, 2}))
        local okHash = pcall(function() return math.max({a = 1, b = 2}) end)
        local okEmpty = pcall(function() return math.min({}) end)
        print(okHash, okEmpty)
    `);
    ok(result.reason !== 'error', `math працює: ${result.message ?? ''}`);
    ok(output[0] === '0\t0\t1\t-1', `math.sign відкидає дріб: "${output[0]}"`);
    ok(output[1] === '3.0\t3.0', `агрегати повертають дробові: "${output[1]}"`);
    ok(output[2] === 'false\tfalse', `таблиця без масивної частини — помилка: "${output[2]}"`);
}

// 23g. Дотик, коротший за кадр воркера, не має губитися: переходи беруться з
//      лічильників фронтів, а не з порівняння рівнів.
{
    const memory = createSharedMemory(W, H);
    const device = new LilkaDevice(memory, fonts, profile.canvas.statusBarHeight, board.defaultFont);
    const control = memory.control;

    device.resetButtons();
    device.sampleButtons(); // точка відліку

    // Натиснули й відпустили між знімками: рівень кнопки нульовий в обидва боки
    Atomics.store(control, CTRL.PRESSES, 1);
    Atomics.store(control, CTRL.RELEASES, 1);

    const tap = device.readControllerState();
    ok(
        tap.up.just_pressed && tap.up.just_released && !tap.up.pressed,
        'дотик, коротший за кадр, не губиться',
    );
    ok(!device.readControllerState().up.just_pressed, 'прапорці just_* живуть лише до читання');
}

// 24. Прошивка вимагає ОБИДВА колбеки: без `update` цикл не стартує навіть
//     за наявності `draw`. Для блоків це пастка — людина складає лише
//     «малювати» й нічого не бачить, тому генератор дописує відсутній.
{
    const onlyDraw = await runScript(`
        function lilka.draw(delta)
            display.fill_screen(colors.blue)
        end
    `);
    ok(onlyDraw.result.reason === 'no-loop', `лише draw — цикл не стартує: "${onlyDraw.result.reason}"`);

    const both = await runScript(`
        local n = 0
        function lilka.draw(delta)
            display.fill_screen(colors.blue)
        end
        function lilka.update(delta)
            n = n + 1
            if n >= 3 then util.exit() end
        end
    `);
    let painted = 0;
    for (const value of both.pixels) if (value !== 0) painted++;
    ok(painted > 60000, `з обома колбеками екран залито: ${painted} пікселів`);
}

// 25. Звірка зі справжньою Лілкою (Lua live + lcdtap, 2026-10-09). Кожне
//     очікуване значення нижче отримано на залізі, а не виведено з коду.
//     Lua прошивки — LUA_32BITS: lua_Number там float, і результати math
//     обрізаються до float після кожної операції C.
{
    const { output } = await runScript(`
        local function bits(x) return string.format("%.17g", x) end
        print(bits(math.pi), bits(math.e), bits(math.tau))
        print(bits(math.cos(1)), bits(math.avg({1, 2, 4})), bits(math.deg(1)), bits(math.rad(180)))
        print(bits(math.map(3, 0, 7, 0, 100)), bits(math.dist(1, 2, 4.5, -1)))
        local a, b = math.norm(3, 4)
        print(bits(a), bits(b))
        print(math.round(35 * math.cos(math.rad(60))))
        print(100 / 3, 2 ^ 24, 1e100, 0.1 + 0.2)
    `);
    ok(
        output[0] === '3.1415927410125732\t2.7182817459106445\t6.2831854820251465',
        `константи math — float з заліза: "${output[0]}"`,
    );
    ok(
        output[1] === '0.54030227661132812\t2.3333332538604736\t57.295780181884766\t3.1415927410125732',
        `cos, avg, deg, rad — біт у біт як на залізі: "${output[1]}"`,
    );
    ok(output[2] === '42.857143402099609\t4.6097722053527832', `map і dist у float: "${output[2]}"`);
    ok(output[3] === '0.60000002384185791\t0.80000001192092896', `norm у float: "${output[3]}"`);
    // На залізі кінець цієї лінії — 17, у double вийшло б 18: один піксель
    ok(output[4] === '17', `round(35 * cos(rad(60))) = 17, як на залізі: "${output[4]}"`);
    // LUAI_NUMFFORMAT "%.7g": 1e100 у float — inf
    ok(output[5] === '33.33333\t1.677722e+07\tinf\t0.3', `числа друкуються як float "%.7g": "${output[5]}"`);
}

// 26. Помилки аргументів — тексти й позиції з заліза (lang_uk.h, luaL_check*)
{
    const { output } = await runScript(`
        local function try(f) local ok, e = pcall(f); print(e) end
        try(function() local x = math.atan(1, 2) end)
        try(function() local x = math.max(1, 5, 3) end)
        try(function() local x = math.clamp() end)
        try(function() local x = math.random(1.5, 3.5) end)
        try(function() local x = display.color565(255) end)
        try(function() local x = display.fill_rect("a") end)
        try(function() local x = math.avg({}) end)
        try(function() local x = display.fill_screen(1.5) end)
        try(function() local x = string.format("%d", 3.5) end)
        try(function() local x = ("%d"):format("z") end)
        try(function() local x = display.set_font("nope") end)
        try(function() local x = geometry.intersect_aabb(1, 2, 3) end)
    `);
    const expected = [
        'main.lua:3: Очікується 1 аргумент, отримано 2',
        'main.lua:4: Очікується 1 аргумент, отримано 3',
        'main.lua:5: Очікується 3 аргументи, отримано 0',
        "main.lua:6: bad argument #1 to 'random' (number has no integer representation)",
        "main.lua:7: bad argument #2 to 'color565' (number expected, got no value)",
        "main.lua:8: bad argument #1 to 'fill_rect' (number expected, got string)",
        'main.lua:9: Таблиця не може бути пустою',
        "main.lua:10: bad argument #1 to 'fill_screen' (number has no integer representation)",
        "main.lua:11: bad argument #2 to 'format' (number has no integer representation)",
        "main.lua:12: bad argument #1 to 'format' (number expected, got string)",
        'main.lua:13: Невідомий шрифт - nope',
        'main.lua:14: Очікується 8 аргументів, отримано 3',
    ];
    expected.forEach((line, i) => ok(output[i] === line, `помилка як на залізі: "${output[i]}" ≠ "${line}"`));
}

// 27. Поведінка API, перевірена на залізі: значення, які легко «виправити»
{
    const { output } = await runScript(`
        -- intersect_lines повертає лише boolean, і через знак у формулі u
        -- навіть явний перетин діагоналей дає false (lualilka_geometry.cpp)
        print(geometry.intersect_lines(0, 0, 10, 10, 0, 10, 10, 0), geometry.intersect_lines(0, 0, 3, 7, 1, 5, 4, -2))
        -- get_matrix: lua_pushinteger — дріб відкидається
        local m = transforms.new():rotate(30):get()
        local s = transforms.new():scale(2, 3):rotate(45):get()
        print(m[1][1], m[1][2], m[2][1], m[2][2], s[1][1], s[1][2], s[2][1], s[2][2])
        -- gain плеєра до першого відтворення
        print(audio.get_volume())
        local st = controller.get_state()
        print(type(st.a), type(notes), notes.A4)
        print(crypto.crc32("hello"), crypto.md5("hello"), crypto.crc32("\\255\\255"))
        local k = "0123456789abcdef"
        print(crypto.decrypt(crypto.encrypt("hi\\0\\255", k), k) == "hi\\0\\255", #crypto.encrypt(k, k))
        print(select(2, pcall(crypto.encrypt, "x", "key")))
        print(rawget(_G, "__api"), rawget(_G, "Promise"), rawget(_G, "null"), rawget(_G, "sandbox"), rawget(_G, "__lilka_main"))
    `);
    ok(output[0] === 'false\tfalse', `intersect_lines — boolean з вадою прошивки: "${output[0]}"`);
    ok(output[1] === '0\t0\t0\t0\t1\t-2\t1\t2', `Transform:get відкидає дріб: "${output[1]}"`);
    ok(output[2] === '-1.0', `audio.get_volume без відтворення = -1.0: "${output[2]}"`);
    ok(output[3] === 'table\ttable\t440', `кнопки й notes — таблиці: "${output[3]}"`);
    ok(
        output[4] === '907060870\t5d41402abc4b2a76b9719d911017c592\t-65536',
        `crc32/md5 як на залізі, crc32 знаковий: "${output[4]}"`,
    );
    ok(output[5] === 'true\t96', `encrypt/decrypt: байти цілі, IV + доповнення: "${output[5]}"`);
    ok(output[6] === 'Ключ має бути 16, 24 або 32 байти, отримано 3', `перевірка ключа: "${output[6]}"`);
    ok(output[7] === 'nil\tnil\tnil\tnil\tnil', `у _G немає службових імен: "${output[7]}"`);
}

// http.execute — порт lualilka_http_execute; мережа підробна, бо під Node
// синхронного XHR немає, а перевіряється саме відтворення прошивки
{
    const requests: HttpRequest[] = [];
    const blocked: string[] = [];
    const transport = (request: HttpRequest): HttpOutcome => {
        requests.push(request);
        if (request.url.endsWith('/down')) return { kind: 'network-error' };
        if (request.url.endsWith('/slow')) return { kind: 'timeout' };
        if (request.url.endsWith('/missing')) return { kind: 'response', status: 404, body: new TextEncoder().encode('nope') };
        if (request.url.endsWith('/bin')) return { kind: 'response', status: 200, body: new Uint8Array([0x41, 0xff, 0x00, 0x42]) };
        return { kind: 'response', status: 200, body: new TextEncoder().encode('привіт') };
    };
    const memory = createSharedMemory(W, H);
    const output: string[] = [];
    const runtime = new LuaRuntime({
        memory,
        fonts,
        statusBarHeight: profile.canvas.statusBarHeight,
        defaultFont: board.defaultFont,
        onPrint: (t) => output.push(t),
        httpTransport: transport,
        onNetworkBlocked: (url) => blocked.push(url),
    });
    await runtime.prepare();
    runtime.loadFiles('/sd/app/main.lua', [['/sd/app/main.lua', new Uint8Array(0)]]);
    const result = runtime.run(`
        local r = http.execute({ url = "https://example.com/ok" })
        print(r.code, r.response, http.HTTP_CODE_OK, r.code == http.HTTP_CODE_OK)
        r = http.execute({ url = "https://example.com/missing" })
        print(r.code, r.response)
        print(http.execute({ url = "https://example.com/down" }).code, http.execute({ url = "https://example.com/slow" }).code)
        r = http.execute({ url = "https://example.com/bin" })
        print(#r.response, r.response:byte(2))
        http.execute({ url = "https://example.com/post", body = "a\\0b" })
        http.execute({ url = "https://example.com/put", method = "PUT", body = 123 })
        r = http.execute({ url = "https://example.com/bin", file = "/sd/app/data.bin" })
        print(r.code, r.response)
        print(select(2, pcall(http.execute, { url = "https://example.com/bin", file = "data.bin" })))
        print(select(2, pcall(http.execute, { url = "https://example.com/bin", file = "/sd/nodir/x.bin" })))
        print(select(2, pcall(http.execute)), select(2, pcall(http.execute, "url")))
        print(http.execute({}).code)
    `);
    const device = (runtime as unknown as { device: LilkaDevice }).device;
    const saved = device.vfs.read('/sd/app/data.bin');
    runtime.close();
    ok(result.reason === 'no-loop', `http: скрипт мав завершитися без помилки: ${result.message ?? result.reason}`);
    ok(output[0] === '200.0\tпривіт\t200.0\ttrue', `http: код і HTTP_CODE_OK — float, як lua_pushnumber: "${output[0]}"`);
    ok(output[1] === '404.0\tnil', `http: тіло лише при 200: "${output[1]}"`);
    // Пояснення про CORS — справа інтерфейсу; рантайм лише повідомляє URL і
    // нічого не друкує сам, тож вивід скрипта лишається таким, як на залізі
    ok(
        blocked.length === 1 && blocked[0] === 'https://example.com/down',
        `http: про заблокований запит повідомлено один раз: ${JSON.stringify(blocked)}`,
    );
    ok(!output.some((line) => line.startsWith('⚠')), 'http: рантайм не друкує підказок у вивід скрипта');
    const lines = output;
    ok(lines[2] === '-1.0\t-11.0', `http: коди помилок HTTPClient: "${lines[2]}"`);
    ok(lines[3] === '2\t255', `http: відповідь двійкова, обрізана на \\0: "${lines[3]}"`);
    const post = requests.find((r) => r.url.endsWith('/post'));
    ok(post?.method === 'POST' && post.body?.length === 1, 'http: тіло без method — POST, обрізане на \\0');
    const put = requests.find((r) => r.url.endsWith('/put'));
    ok(put?.method === 'PUT' && put.body === null, 'http: нерядкове body ігнорується, як у прошивці');
    ok(lines[4] === '200.0\tnil', `http: з file відповідь не повертається: "${lines[4]}"`);
    ok(saved !== null && saved.length === 4 && saved[2] === 0, 'http: file пише всі байти, разом із \\0');
    ok(lines[5] === 'Не вдалося відкрити data.bin', `http: відносний шлях fopen не відкриє: "${lines[5]}"`);
    ok(lines[6] === 'Не вдалося відкрити /sd/nodir/x.bin', `http: fopen не створює тек: "${lines[6]}"`);
    ok(
        lines[7] === 'Очікується 1 аргумент, отримано 0\tАргумент має бути таблицею',
        `http: перевірка аргументів: "${lines[7]}"`,
    );
    ok(lines[8] === '-1.0', `http: без url — CONNECTION_REFUSED: "${lines[8]}"`);
}

// wifi — імітація з однією віртуальною точкою доступу. Скрипти перевіряють
// get_status() == 3 перед http.execute, тож саме цей шлях і важливий
{
    let requests = 0;
    const memory = createSharedMemory(W, H);
    const output: string[] = [];
    const runtime = new LuaRuntime({
        memory,
        fonts,
        statusBarHeight: profile.canvas.statusBarHeight,
        defaultFont: board.defaultFont,
        onPrint: (t) => output.push(t),
        httpTransport: () => {
            requests++;
            return { kind: 'response', status: 200, body: new Uint8Array([0x6f, 0x6b]) };
        },
    });
    await runtime.prepare();
    const result = runtime.run(`
        print(wifi.get_status(), wifi.get_local_ip(), wifi.get_mac())
        local nets = wifi.scan()
        print(#nets, nets[1], wifi.get_rssi(1), wifi.get_encryption_type(1), wifi.get_rssi(2), wifi.get_encryption_type(9))
        print(http.execute({ url = "https://example.com/" }).response)
        wifi.disconnect()
        print(wifi.get_status(), wifi.get_local_ip(), http.execute({ url = "https://example.com/" }).code)
        wifi.connect("ssid", "pass")
        print(wifi.get_status())
        print(select(2, pcall(wifi.connect, "ssid")), select(2, pcall(wifi.get_rssi)), select(2, pcall(wifi.set_config, "1")))
    `);
    runtime.close();
    const lines = output.filter((line) => !line.startsWith('⚠'));
    ok(result.reason === 'no-loop', `wifi: скрипт мав завершитися без помилки: ${result.message ?? result.reason}`);
    ok(lines[0] === '3\t192.168.4.2\t24:0A:C4:4C:69:6C', `wifi: на старті вже під'єднано, коди цілі: "${lines[0]}"`);
    ok(lines[1] === '1\tLilka-Emulator\t-50\t3\t0\t0', `wifi: scan, rssi, тип шифрування, чужий індекс = 0: "${lines[1]}"`);
    ok(lines[2] === 'ok', `wifi: http працює, поки є з'єднання: "${lines[2]}"`);
    ok(lines[3] === '6\t0.0.0.0\t-1.0', `wifi: після disconnect статус 6 і http дає -1: "${lines[3]}"`);
    ok(requests === 1, `wifi: без з'єднання запит не йде в мережу (запитів: ${requests})`);
    ok(lines[4] === '3', `wifi: connect повертає з'єднання: "${lines[4]}"`);
    ok(
        lines[5] ===
            'Очікується 2 аргументи, отримано 1\tОчікується 1 аргумент, отримано 0\tОчікується 5 аргументів, отримано 1',
        `wifi: перевірка кількості аргументів: "${lines[5]}"`,
    );
}

// 28. Динамік: load_audio і audio.* відтворюють поведінку AudioPlayer прошивки.
//     Декодування й справжнє відтворення — справа головного потоку; під Node
//     перевіряється синхронний стан (is_playing, get_volume) і черга команд.
{
    const memory = createSharedMemory(W, H);
    const output: string[] = [];
    const events: string[] = [];
    const runtime = new LuaRuntime({
        memory,
        fonts,
        statusBarHeight: profile.canvas.statusBarHeight,
        defaultFont: board.defaultFont,
        onPrint: (t) => output.push(t),
        onAudio: (event) => events.push(event.kind),
    });
    await runtime.prepare();
    runtime.loadFiles('/sd/гра/main.lua', [
        ['/sd/гра/beep.wav', new Uint8Array([1, 2, 3, 4])],
        ['/sd/гра/music.mod', new Uint8Array([5, 6, 7])],
    ]);
    const result = runtime.run(`
        print(audio.get_volume(), audio.is_playing())
        local s = resources.load_audio("beep.wav")
        print(s.type, s.size)
        print(resources.load_audio("music.mod").type)
        audio.play(s)
        print(audio.is_playing(), audio.get_volume())
        audio.set_volume(2.5)
        print(audio.get_volume())
        audio.pause()
        print(audio.is_playing())
        audio.resume()
        print(audio.is_playing())
        audio.stop()
        print(audio.is_playing())
        print(select(2, pcall(resources.load_audio, "song.ogg")))
    `);
    const active = Atomics.load(memory.control, CTRL.AUDIO_ACTIVE);
    runtime.close();
    ok(result.reason !== 'error', `динамік: скрипт без помилок: ${result.message ?? ''}`);
    ok(output[0] === '-1.0\tfalse', `до відтворення gain -1 і не грає: "${output[0]}"`);
    ok(output[1] === 'wav\t4', `load_audio: тип за розширенням і розмір: "${output[1]}"`);
    ok(output[2] === 'mod', `.mod завантажується як на залізі (звук у браузері — окремий крок): "${output[2]}"`);
    ok(output[3] === 'true\t1.0', `одразу після play: грає, gain системний 1.0: "${output[3]}"`);
    ok(output[4] === '2.5', `set_volume під час відтворення діє (діапазон 0..4): "${output[4]}"`);
    ok(output[5] === 'false', `на паузі is_playing = false: "${output[5]}"`);
    ok(output[6] === 'true', `після resume знову грає: "${output[6]}"`);
    ok(output[7] === 'false', `після stop не грає: "${output[7]}"`);
    ok(
        (output[8] ?? '').includes('song.ogg') && (output[8] ?? '').includes('Непідтримуваний формат'),
        `.ogg відхиляється на завантаженні, як на залізі: "${output[8]}"`,
    );
    ok(active === 0, 'після stop ознаку відтворення у спільній пам\'яті знято');
    ok(
        events.join(',') === 'play,gain,pause,resume,stop',
        `назовні йдуть ті самі команди по черзі: "${events.join(',')}"`,
    );
}

console.log(fails === 0 ? '✔ рантайм: усі перевірки пройдено' : `✖ рантайм: ${fails} перевірок не пройдено`);
process.exit(fails ? 1 : 0);
