import { describe, expect, it } from "vitest";
import { graceMinutes, LockTimer } from "./lock";

const MINUTE = 60_000;

function timer(minutes: number) {
  let time = 1_000_000;
  const lock = new LockTimer(minutes, () => time);
  const away = (ms: number) => {
    lock.leave();
    time += ms;
    return lock.returned();
  };
  return { lock, away, pass: (ms: number) => (time += ms) };
}

describe("LockTimer", () => {
  it("locks once the grace period is over", () => {
    const { away } = timer(5);
    expect(away(5 * MINUTE - 1)).toBe(false);
    expect(away(5 * MINUTE)).toBe(true);
  });

  it("locks at once without a grace period", () => {
    expect(timer(0).away(1)).toBe(true);
  });

  it("locks when the clock was turned back", () => {
    expect(timer(5).away(-MINUTE)).toBe(true);
  });

  it("does nothing without having left", () => {
    expect(timer(0).lock.returned()).toBe(false);
  });

  it("counts from the first time it left", () => {
    const { lock, pass } = timer(1);
    lock.leave();
    pass(MINUTE);
    lock.leave();
    expect(lock.returned()).toBe(true);
  });

  it.each(["before", "after"])(
    "stays open for its own dialog that ends %s the return",
    async (when) => {
      const { lock, pass, away } = timer(0);
      let close!: () => void;
      const dialog = lock.hold(() => new Promise<void>((r) => (close = r)));
      lock.leave();
      pass(MINUTE);
      if (when === "before") {
        close();
        await dialog;
        expect(lock.returned()).toBe(false);
      } else {
        expect(lock.returned()).toBe(false);
        close();
        await dialog;
      }
      // Afterwards as before
      expect(away(1)).toBe(true);
    },
  );

  it("does not stay open forever behind a dialog", () => {
    const { lock, away } = timer(0);
    lock.hold(() => new Promise(() => {}));
    expect(away(5 * MINUTE)).toBe(true);
  });
});

describe("graceMinutes", () => {
  it("is 5 unless one of the choices is stored", () => {
    expect(graceMinutes(null)).toBe(5);
    expect(graceMinutes("999")).toBe(5);
    expect(graceMinutes("")).toBe(5);
    expect(graceMinutes("0")).toBe(0);
    expect(graceMinutes("15")).toBe(15);
  });
});
