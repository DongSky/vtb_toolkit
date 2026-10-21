import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type Pending = { value: unknown; timer: ReturnType<typeof setTimeout> };
const pending = new Map<string, Pending>();
const subscribers = new Map<string, Set<(value: unknown) => void>>();
let writes = Promise.resolve();

/** Shared edits win over slow startup reads, including before hydration. */
export function usePersisted<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => pending.has(key) ? pending.get(key)!.value as T : initial);
  useEffect(() => {
    let active = true;
    let edited = pending.has(key);
    const receive = (next: unknown) => { edited = true; setValue(next as T); };
    const listeners = subscribers.get(key) ?? new Set();
    subscribers.set(key, listeners);
    listeners.add(receive);
    if (pending.has(key)) receive(pending.get(key)!.value);
    Promise.resolve().then(() => invoke<Record<string, unknown>>("config_load"))
      .then((cfg) => {
        if (active && !edited && cfg?.[key] != null) setValue(cfg[key] as T);
      }).catch(() => { /* Browser development has no native settings backend. */ });
    return () => {
      active = false;
      listeners.delete(receive);
      if (!listeners.size) subscribers.delete(key);
    };
  }, [key]);

  const set = (next: T) => {
    setValue(next);
    subscribers.get(key)?.forEach((receive) => receive(next));
    const previous = pending.get(key);
    if (previous) clearTimeout(previous.timer);
    const entry: Pending = { value: next, timer: setTimeout(() => {
      // Serialize writes so older disk writes cannot win rapid edits.
      writes = writes.catch(() => {}).then(async () => {
        try { await invoke("config_set", { key, value: next }); }
        catch (error) { console.warn("Unable to persist setting", key, error); }
        finally { if (pending.get(key) === entry) pending.delete(key); }
      });
    }, 400) };
    pending.set(key, entry);
  };
  return [value, set];
}
