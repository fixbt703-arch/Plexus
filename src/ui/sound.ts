let ctx: AudioContext | null = null;

function audioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!ctx) {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
    } catch {
      return null;
    }
  }
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}

function tone(context: AudioContext, frequency: number, start: number, duration: number, volume: number) {
  const osc = context.createOscillator();
  const gain = context.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(0, start);
  gain.gain.linearRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(gain);
  gain.connect(context.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

export function playSound(kind: 'send' | 'receive'): void {
  const context = audioContext();
  if (!context) return;
  const now = context.currentTime;
  if (kind === 'send') {
    tone(context, 660, now, 0.09, 0.022);
    tone(context, 880, now + 0.045, 0.08, 0.012);
  } else {
    tone(context, 560, now, 0.1, 0.02);
    tone(context, 760, now + 0.07, 0.14, 0.018);
  }
}

export function unlockSound(): void {
  audioContext();
}
