/**
 * Динамік через WebAudio.
 *
 * Відповідник `AudioPlayer` прошивки (keira/src/keira/ksound/audioplayer.cpp).
 * Тут декодування й відтворення бере на себе сам браузер (`decodeAudioData`),
 * тож без зовнішніх залежностей читаються WAV, MP3, AAC і FLAC. MOD — трекерний
 * формат, якого браузер декодувати не вміє; його відтворення буде окремим
 * кроком, тож `.mod` поки завантажується (як на залізі), але звуку не дає.
 *
 * Монофонічно, як на залізі: `AudioPlayer::play` починається зі `stopInternal()`,
 * тож новий виклик обриває попередній звук.
 *
 * Зумер і динамік на платі — РІЗНІ залізяки й можуть звучати одночасно, тому це
 * окремий клас із власним `AudioContext`, незалежний від `BuzzerAudio`.
 */

import type { AudioEvent } from './shared.ts';

export class SpeakerAudio {
    private context: AudioContext | null = null;
    private gainNode: GainNode | null = null;
    private source: AudioBufferSourceNode | null = null;
    /** Останній відомий gain; дублюється на вузол при створенні контексту. */
    private gain = 1;
    /**
     * Мітка покоління. Декодування асинхронне, а відтворення монофонічне: якщо
     * поки файл декодувався встигла прийти нова команда, старий результат треба
     * відкинути. Кожен `play`/`stop` інкрементує мітку.
     */
    private token = 0;

    /** Викликається, коли трек дограв САМ (не через stop і не через нову команду). */
    constructor(private readonly onEnded: () => void) {}

    /**
     * Контекст створюється при першій події, а не наперед: браузер не дозволяє
     * звук до дії користувача, а «Запустити» — саме така дія (так само в
     * BuzzerAudio).
     */
    private ensure(): { context: AudioContext; gainNode: GainNode } | null {
        if (typeof AudioContext === 'undefined') return null;
        if (!this.context) {
            this.context = new AudioContext();
            this.gainNode = this.context.createGain();
            this.gainNode.gain.value = this.gain;
            this.gainNode.connect(this.context.destination);
        }
        if (this.context.state === 'suspended') void this.context.resume();
        return { context: this.context, gainNode: this.gainNode! };
    }

    handle(event: AudioEvent): void {
        switch (event.kind) {
            case 'play':
                void this.play(event.bytes, event.gain);
                break;
            case 'gain':
                this.setGain(event.gain);
                break;
            case 'pause':
                // Своя пауза, бо контекст окремий від зумера
                if (this.context && this.context.state === 'running') void this.context.suspend();
                break;
            case 'resume':
                if (this.context && this.context.state === 'suspended') void this.context.resume();
                break;
            case 'stop':
                this.stopSource();
                break;
        }
    }

    private async play(bytes: Uint8Array, gain: number): Promise<void> {
        const parts = this.ensure();
        if (!parts) return;
        const { context, gainNode } = parts;
        this.setGain(gain);

        // Монофонічно: обриваємо попередній звук, як stopInternal() у прошивці.
        // stopSource інкрементує token, тож наступний рядок бере вже нову мітку.
        this.stopSource();
        const myToken = this.token;

        let buffer: AudioBuffer;
        try {
            // slice() дає свіжий ArrayBuffer рівно потрібної довжини й не чіпає
            // байти у віртуальній карті
            buffer = await context.decodeAudioData(bytes.slice().buffer);
        } catch {
            // Браузер не зміг декодувати (наприклад .mod): тиша. Знімаємо ознаку
            // відтворення, якщо нас іще не витіснила новіша команда.
            if (myToken === this.token) this.onEnded();
            return;
        }
        if (myToken !== this.token) return; // поки декодували, прийшла нова команда

        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(gainNode);
        source.onended = () => {
            // Спрацьовує і на природному кінці, і на stop(); другий випадок
            // відсікаємо за тотожністю вузла (stopSource уже занулив this.source).
            if (this.source === source) {
                this.source = null;
                this.onEnded();
            }
        };
        this.source = source;
        source.start();
    }

    private setGain(gain: number): void {
        this.gain = gain;
        if (this.gainNode && this.context) {
            this.gainNode.gain.setValueAtTime(gain, this.context.currentTime);
        }
    }

    private stopSource(): void {
        this.token++; // знецінюємо незавершене декодування
        const source = this.source;
        if (source) {
            this.source = null;
            source.onended = null;
            try {
                source.stop();
            } catch {
                // міг ще не стартувати — не біда
            }
        }
    }

    /** Тиша негайно — при зупинці чи завершенні програми (як `cleanup()`). */
    silence(): void {
        this.stopSource();
    }
}
