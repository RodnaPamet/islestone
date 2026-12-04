/**
 * The per-item write queue (ADR 0005 §3; sub-phase 2.3), on its own so the
 * live views (sub-phase 4.3b) can ask whether a write for an item is in
 * flight without loading the mutations.
 *
 * A change notice for an item with a write in flight waits for the write to
 * settle, then is placed only if its version is higher (decision 430, "Optimistic
 * writes are unchanged"): the write's own answer is the newer row this tab
 * knows, and the notice of that same write is then an echo.
 *
 * Written fresh for Islestone (moved out of `use-work-item-mutations.ts`).
 */

const queues = new Map<string, Promise<unknown>>();

/** Run `task` after every earlier write for the same item settles. */
export function enqueueItemWrite<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail = next.catch(() => undefined);
    queues.set(id, tail);
    void tail.then(() => {
        if (queues.get(id) === tail) queues.delete(id);
    });
    return next;
}

/** Is a write for the item queued or in flight in this tab? */
export function itemWriteInFlight(id: string): boolean {
    return queues.has(id);
}

/** Settles once every write for the item queued so far has settled (never rejects). */
export async function itemWritesSettled(id: string): Promise<void> {
    // A write queued while we waited is waited for too.
    for (let q = queues.get(id); q; q = queues.get(id)) await q;
}
