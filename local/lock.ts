/**
 * When to lock: after the app has been away for longer than the grace period
 * (C4). JavaScript timers stop in the background, so it is decided on the
 * return.
 */

export const GRACE_CHOICES = [0, 1, 5, 15];
export const DEFAULT_GRACE_MINUTES = 5;

/** The stored setting; anything unknown is the default */
export function graceMinutes(stored: string | null): number {
  const minutes = stored ? Number(stored) : NaN;
  return GRACE_CHOICES.includes(minutes) ? minutes : DEFAULT_GRACE_MINUTES;
}

export class LockTimer {
  private leftAt: number | null = null;
  private holds = 0;
  // Holds that ended while the app was still away
  private ended = 0;

  constructor(
    public minutes: number,
    private readonly now: () => number = Date.now,
  ) {}

  leave() {
    this.leftAt ??= this.now();
  }

  /** True if the app has to lock */
  returned(): boolean {
    if (this.leftAt === null) return false;
    const away = this.now() - this.leftAt;
    // A system dialog of our own is not the user leaving, up to a point
    const minutes = this.holds
      ? Math.max(this.minutes, DEFAULT_GRACE_MINUTES)
      : this.minutes;
    this.leftAt = null;
    this.holds -= this.ended;
    this.ended = 0;
    // A clock that was turned back must not keep it open
    return away < 0 || away >= minutes * 60_000;
  }

  /** For work that puts the app into the background, e.g. picking a folder */
  async hold<T>(work: () => Promise<T>): Promise<T> {
    this.holds++;
    try {
      return await work();
    } finally {
      // Its result can arrive before the app is back
      if (this.leftAt === null) this.holds--;
      else this.ended++;
    }
  }
}
