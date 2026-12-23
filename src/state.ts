export interface Pad {
  id: number;
  name: string;
  buffer: AudioBuffer | null;
  start: number;
  end: number;
  speed: number;
  reverse: boolean;
  pingPong?: boolean;
  sequenceRepeat?: boolean;
  sequenceLength?: number;
  sequenceSteps?: boolean[];
  sequenceRandom?: boolean;
  sequenceChance?: number;
  skipChance?: number; // 0–3, in quarters. Legacy sequenceChance was pattern density.
  character?: "DIGITAL"|"TAPE"|"VINYL";
  characterEra?: "80s"|"90s"|"00s";
  fidelity?: number;
  level: number;
  play: number;
  rest: number;
  loop: boolean;
  armed: boolean;
  mode?: "ONE SHOT" | "LOOP" | "CYCLE";
  pitch?: number;
  stretch?: number;
  fadeIn?: number;
  fadeOut?: number;
  crossfade?: number;
  pan?: number;
  probability?: number;
  every?: number;
  retrigger?: "layer" | "replace";
}
const names = [
  "Forest Ambience",
  "Rain Texture",
  "Wind Drones",
  "Chimes",
  "Tape Hiss",
  "Distant Voices",
  "Space Hum",
  "Pianos",
  "Textures",
];
const counts = [
  [8, 12],
  [4, 6],
  [16, 3],
  [2, 18],
  [10, 10],
  [7, 20],
  [12, 4],
  [6, 16],
  [14, 8],
];
export const pads: Pad[] = names.map((name, i) => ({
  id: i,
  name,
  buffer: null,
  start: 0,
  end: 1,
  speed: 1,
  reverse: false,
  level: 0.75,
  play: counts[i][0],
  rest: counts[i][1],
  loop: true,
  mode: "CYCLE",
  sequenceRepeat: true,
  sequenceLength: 32,
  sequenceSteps: defaultSequenceSteps(),
  armed: false,
}));
export function randomCounts(random = Math.random) {
  return {
    play: 1 + Math.floor(random() * 20),
    rest: Math.floor(random() * 21),
  };
}
export function regionDuration(
  p: Pick<Pad, "start" | "end" | "speed" | "stretch">,
  duration: number,
) {
  return Math.max(
    0.001,
    ((p.end - p.start) * duration * (p.stretch ?? 1)) / p.speed,
  );
}
export function phaseAt(
  elapsed: number,
  duration: number,
  play: number,
  rest: number,
) {
  const interval = Math.floor(Math.max(0, elapsed) / duration);
  const cycle = play + rest;
  return {
    audible: interval % cycle < play,
    interval,
    position: (Math.max(0, elapsed) % duration) / duration,
    remaining: cycle - (interval % cycle),
  };
}
export interface PadSettings extends Omit<Pad, "buffer"> {}
export const settings = (p: Pad): PadSettings => {
  const { buffer, ...s } = p;
  return s;
};


/** New performance lanes start fully enabled; each pad owns its own pattern. */
export function defaultSequenceSteps(): boolean[] {
  return Array<boolean>(32).fill(true);
}
/** Each ping-pong step contains one complete forward and reverse pass. */
export function sequenceIntervalDuration(oneWaySeconds: number, pingPong: boolean): number {
  return oneWaySeconds * (pingPong ? 2 : 1);
}
export function pingPongPosition(progress: number): number {
  const x = Math.max(0, Math.min(1, progress));
  return x < 0.5 ? x * 2 : 2 - x * 2;
}
/** Copy one trimmed region in forward/reverse order into a two-pass buffer. */
export function copyPingPong(input: Float32Array, output: Float32Array, start: number, length: number) {
  for (let j = 0; j < length; j++) {
    output[j] = input[start + j];
    output[length + j] = input[start + length - 1 - j];
  }
}

/** Legacy one-shots become a one-step, one-pass sequence when edited. */
export function sequenceLengthOf(p: Pick<Pad,"sequenceLength"|"mode"|"loop">): number {
  return normalizeSequenceLength((p.mode==="ONE SHOT"||(!p.mode&&!p.loop))?1:(p.sequenceLength??32));
}
export function sequenceRepeats(p: Pick<Pad,"sequenceRepeat"|"mode"|"loop">): boolean {
  if(p.mode==="ONE SHOT"||(!p.mode&&!p.loop))return false;
  if(p.mode==="LOOP")return true;
  return p.sequenceRepeat??true;
}
export function useSequence(p: Pad) {
  p.sequenceLength=sequenceLengthOf(p);
  p.sequenceRepeat=sequenceRepeats(p);
  p.mode="CYCLE";
  p.loop=true;
}

/** Clamp user-entered lengths while preserving a valid previous value for blank input. */
export function normalizeSequenceLength(value:number,fallback=32):number {
  return Math.max(1,Math.min(32,Math.round(Number.isFinite(value)?value:fallback)));
}
