export const CHUNK_RELOAD_GUARD_KEY = 'super_agent_chunk_reload_at';
export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

const CHUNK_ERROR_PATTERN =
  /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|unable to preload css|loading (?:css )?chunk .* failed|chunkloaderror/i;

export interface ChunkReloadOptions {
  storage?: Storage | null;
  reload?: () => void;
  now?: number;
  cooldownMs?: number;
}

export interface InstallChunkRecoveryOptions {
  storage?: Storage | null;
  reload?: () => void;
  now?: () => number;
  cooldownMs?: number;
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function isDynamicImportChunkError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'string') {
    return CHUNK_ERROR_PATTERN.test(error);
  }
  if (typeof error !== 'object') return false;

  const record = error as { name?: unknown; message?: unknown; payload?: unknown };
  if (record.name === 'ChunkLoadError') return true;
  if (typeof record.message === 'string' && CHUNK_ERROR_PATTERN.test(record.message)) {
    return true;
  }
  if (record.payload !== undefined && record.payload !== error) {
    return isDynamicImportChunkError(record.payload);
  }
  return false;
}

export function attemptChunkErrorReload(options: ChunkReloadOptions = {}): boolean {
  const storage = options.storage !== undefined ? options.storage : getDefaultStorage();
  const reload =
    options.reload ??
    (() => {
      if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
        window.location.reload();
      }
    });
  const now = options.now ?? Date.now();
  const cooldownMs = options.cooldownMs ?? CHUNK_RELOAD_COOLDOWN_MS;

  if (!storage) return false;

  try {
    const rawPrev = storage.getItem(CHUNK_RELOAD_GUARD_KEY);
    if (rawPrev !== null) {
      const prev = Number(rawPrev);
      if (Number.isFinite(prev) && now - prev < cooldownMs) {
        return false;
      }
    }
    storage.setItem(CHUNK_RELOAD_GUARD_KEY, String(now));
  } catch {
    return false;
  }

  reload();
  return true;
}

export function installChunkErrorRecovery(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | undefined =
    typeof window !== 'undefined' ? window : undefined,
  options: InstallChunkRecoveryOptions = {},
): () => void {
  if (!target) return () => {};

  const handler = (event: Event) => {
    const triggered = attemptChunkErrorReload({
      storage: options.storage,
      reload: options.reload,
      now: options.now ? options.now() : Date.now(),
      cooldownMs: options.cooldownMs,
    });
    if (triggered && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
  };

  target.addEventListener('vite:preloadError', handler);
  return () => target.removeEventListener('vite:preloadError', handler);
}
