/** The sounds of the page: short notes made on the spot, so that nothing has to be loaded, or the user's own file for a fill. */

import { ownFillSound, type OwnSound } from './fillSound.ts';
import { notices } from './notices.ts';

let context: AudioContext | null = null;

interface Sound {
  /** Notes in hertz. */
  notes: readonly number[];
  /** Seconds from one note to the next. */
  gap: number;
}
/** Two notes a fifth apart. */
const ALERT: Sound = { notes: [784, 1175], gap: 0.16 };
/** Two quick low ones, so that a fill is never taken for an alert. */
const FILL: Sound = { notes: [523, 659], gap: 0.07 };

/** The ear hears loudness in steps of a ratio: half way along the slider is a quarter of the strength. */
export const gainOf = (volume: number): number => 0.88 * volume * volume;

/** Plays a sound. A page nobody has clicked yet may not play any, and then stays silent instead of playing it late. */
function play(sound: Sound | OwnSound, volume: number): void {
  if (volume <= 0 || typeof AudioContext === 'undefined' || navigator.userActivation?.hasBeenActive === false) return;
  try {
    context ??= new AudioContext();
    void context.resume();
    if ('audio' in sound) {
      const [source, strength] = [context.createBufferSource(), context.createGain()];
      source.buffer = sound.audio;
      strength.gain.value = gainOf(volume);
      source.connect(strength).connect(context.destination);
      source.start(0, sound.start);
      return;
    }
    const { notes, gap } = sound;
    const from = context.currentTime + 0.02;
    notes.forEach((hertz, i) => {
      if (context === null) return;
      const [tone, strength] = [context.createOscillator(), context.createGain()];
      const at = from + i * gap;
      tone.type = 'sine';
      tone.frequency.value = hertz;
      strength.gain.setValueAtTime(0, at);
      strength.gain.linearRampToValueAtTime(gainOf(volume), at + 0.012);
      strength.gain.exponentialRampToValueAtTime(0.0008, at + gap * 3);
      tone.connect(strength).connect(context.destination);
      tone.start(at);
      tone.stop(at + gap * 3);
    });
  } catch {
    // No sound device: the notice on screen stands.
  }
}

/** The sound of an alert, as loud as the user set it. */
export const chime = (volume = notices().alertVolume): void => play(ALERT, volume);

/** The sound of a filled order, unless it is switched off. */
export function fillChime(volume?: number): void {
  const { fillSound, fillVolume } = notices();
  const sound = ownFillSound() ?? FILL;
  if (volume !== undefined) play(sound, volume);
  else if (fillSound) play(sound, fillVolume);
}
