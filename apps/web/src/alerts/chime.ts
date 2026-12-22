/** The sound of an alert: two short notes, made on the spot so that nothing has to be loaded. */

let context: AudioContext | null = null;

/** Notes in hertz, a fifth apart. */
const NOTES = [784, 1175];
const NOTE_S = 0.16;

/** Plays the sound. A page nobody has clicked yet may not play any, and then stays silent instead of playing it late. */
export function chime(): void {
  if (typeof AudioContext === 'undefined' || navigator.userActivation?.hasBeenActive === false) return;
  try {
    context ??= new AudioContext();
    void context.resume();
    const from = context.currentTime + 0.02;
    NOTES.forEach((hertz, i) => {
      if (context === null) return;
      const [tone, volume] = [context.createOscillator(), context.createGain()];
      const at = from + i * NOTE_S;
      tone.type = 'sine';
      tone.frequency.value = hertz;
      volume.gain.setValueAtTime(0, at);
      volume.gain.linearRampToValueAtTime(0.22, at + 0.012);
      volume.gain.exponentialRampToValueAtTime(0.0008, at + NOTE_S * 3);
      tone.connect(volume).connect(context.destination);
      tone.start(at);
      tone.stop(at + NOTE_S * 3);
    });
  } catch {
    // No sound device: the notice on screen stands.
  }
}
