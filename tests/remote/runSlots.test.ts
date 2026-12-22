import { expect, test, vi } from "vitest";
import { RunSlots, RunQueueFullError } from "../../src/remote/runSlots.js";

test("reserves queue capacity atomically at acquisition", async () => {
  const slots = new RunSlots(1, 1);
  const release = await slots.acquire();
  const queued = slots.acquire();
  const overflow = slots.acquire();
  await expect(overflow).rejects.toBeInstanceOf(RunQueueFullError);
  expect(slots.queuedCount).toBe(1);
  release();
  (await queued)();
  expect(slots.activeCount).toBe(0);
});

test("removes the queued abort listener when a waiter becomes active", async () => {
  const slots = new RunSlots(1, 1);
  const release = await slots.acquire();
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  const pending = slots.acquire(controller.signal);
  release();
  const nextRelease = await pending;
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  controller.abort();
  expect(slots.activeCount).toBe(1);
  nextRelease();
  expect(slots.activeCount).toBe(0);
});

test.each([
  [0, 1],
  [1.5, 1],
  [1, -1],
  [Number.NaN, 1],
])("rejects invalid capacity %j", (active, queued) => {
  expect(() => new RunSlots(active, queued)).toThrow(/capacity/);
});

test("hands a full set of slots to waiters in order without overbooking", async () => {
  const slots = new RunSlots(4, 2);
  const held = await Promise.all(Array.from({ length: 4 }, () => slots.acquire()));
  expect(slots.activeCount).toBe(4);
  expect(slots.queuedCount).toBe(0);
  expect(slots.positionFor()).toBe(1);

  const admitted: number[] = [];
  const waiters = [5, 6].map((id) =>
    slots.acquire().then((release) => {
      admitted.push(id);
      return release;
    }),
  );
  await Promise.resolve();
  expect(admitted).toEqual([]);
  expect(slots.isSaturated).toBe(true);
  expect(slots.queuedCount).toBe(2);
  expect(slots.positionFor()).toBe(3);

  held[0]();
  const fifth = await waiters[0];
  expect(admitted).toEqual([5]);
  expect(slots.activeCount).toBe(4);
  expect(slots.isSaturated).toBe(false);
  expect(slots.positionFor()).toBe(2);

  held[0]();
  expect(slots.queuedCount).toBe(1);
  fifth();
  const sixth = await waiters[1];
  expect(admitted).toEqual([5, 6]);
  sixth();
  for (const release of held.slice(1)) release();
  expect(slots.activeCount).toBe(0);
});

test("a queued caller frees its place immediately on abort", async () => {
  const slots = new RunSlots(1, 1);
  const held = await slots.acquire();
  const controller = new AbortController();
  const abandoned = slots.acquire(controller.signal);
  expect(slots.isSaturated).toBe(true);
  controller.abort();
  await expect(abandoned).rejects.toThrow(/cancelled while waiting/);
  expect(slots.queuedCount).toBe(0);
  const replacement = slots.acquire();
  held();
  const release = await replacement;
  expect(slots.activeCount).toBe(1);
  release();
  release();
  expect(slots.activeCount).toBe(0);
});

test("an already-cancelled caller never takes a slot", async () => {
  const slots = new RunSlots(4, 8);
  await expect(slots.acquire(AbortSignal.abort())).rejects.toThrow(/cancelled before/);
  expect(slots.activeCount).toBe(0);
});
