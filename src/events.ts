// Minimal typed event bus for cross-module signals (no per-frame traffic).
type EventMap = {
  spawn: import('./types').SpawnOptions;
  crash: { reason: string; verticalSpeedFpm: number };
  reset: void;
  pause: boolean;
  cameraChanged: import('./types').CameraMode;
  settingsChanged: void;
  gearMoved: boolean; // true = down
  flapsMoved: number; // new detent
  touchdown: { verticalSpeedFpm: number; centerlineOffsetM: number };
  challengeStart: import('./types').ChallengeId;
  challengeEnd: { id: import('./types').ChallengeId; score: number; detail: string };
};

type Handler<T> = (payload: T) => void;

const handlers = new Map<string, Set<Handler<unknown>>>();

export function on<K extends keyof EventMap>(event: K, fn: Handler<EventMap[K]>): () => void {
  let set = handlers.get(event);
  if (!set) {
    set = new Set();
    handlers.set(event, set);
  }
  set.add(fn as Handler<unknown>);
  return () => set!.delete(fn as Handler<unknown>);
}

export function emit<K extends keyof EventMap>(
  event: K,
  ...args: EventMap[K] extends void ? [] : [EventMap[K]]
): void {
  const set = handlers.get(event);
  if (!set) return;
  for (const fn of set) fn(args[0]);
}
