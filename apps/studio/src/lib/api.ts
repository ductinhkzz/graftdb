import type {
  DialectKind,
  GraftConfig,
  StudioJobEvent,
  StudioPreviewRequest,
  StudioPreviewResponse,
  StudioSaveConfigResponse,
  StudioSchemaResponse,
  StudioStartPullRequest,
} from '@ghost-alpha/graftdb-contracts';

export const IS_DEMO_MODE = import.meta.env.MODE === 'demo';

let inMemoryToken: string | null = null;
let demoDialect: DialectKind = 'postgres';

export function getDemoDialect(): DialectKind {
  return demoDialect;
}

export function setDemoDialect(next: DialectKind): void {
  demoDialect = next;
}

/**
 * Extracts the 256-bit Studio session token from `#token=<hex>` once into memory,
 * then strips the URL fragment immediately so it never lingers in browser history.
 */
export function bootstrapSessionToken(): string | null {
  if (IS_DEMO_MODE) {
    return 'demo-session';
  }
  if (inMemoryToken !== null) {
    return inMemoryToken;
  }
  const hash = window.location.hash;
  if (hash.length > 1) {
    const params = new URLSearchParams(hash.slice(1));
    const token = params.get('token');
    if (token !== null && /^[a-f0-9]{32,}$/i.test(token)) {
      inMemoryToken = token;
      const cleanUrl = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(null, '', cleanUrl);
      return inMemoryToken;
    }
  }
  return null;
}

class StudioApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function authHeaders(extra?: Readonly<Record<string, string>>): Record<string, string> {
  const token = bootstrapSessionToken();
  const headers: Record<string, string> = { ...extra };
  if (token !== null) {
    headers['X-GraftDB-Token'] = token;
  }
  return headers;
}

async function parseErrorResponse(res: Response): Promise<StudioApiError> {
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    const code = body.error?.code ?? 'HTTP_ERROR';
    const message = body.error?.message ?? `Request failed with HTTP ${res.status}`;
    return new StudioApiError(res.status, code, message);
  } catch {
    return new StudioApiError(res.status, 'HTTP_ERROR', `Request failed with HTTP ${res.status}`);
  }
}

export async function establishCookieSession(): Promise<boolean> {
  if (IS_DEMO_MODE) return true;
  const token = bootstrapSessionToken();
  if (token === null) {
    return false;
  }
  try {
    const res = await fetch('/api/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-GraftDB-Token': token },
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchSchema(refresh = false): Promise<StudioSchemaResponse> {
  if (IS_DEMO_MODE) {
    const { demoFetchSchema } = await import('./demo-client');
    return demoFetchSchema(demoDialect);
  }
  const url = refresh ? '/api/schema?refresh=1' : '/api/schema';
  const res = await fetch(url, { headers: authHeaders(), credentials: 'same-origin' });
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  return (await res.json()) as StudioSchemaResponse;
}

export async function fetchPreview(req: StudioPreviewRequest): Promise<StudioPreviewResponse> {
  if (IS_DEMO_MODE) {
    const { demoFetchPreview } = await import('./demo-client');
    return demoFetchPreview(req, demoDialect);
  }
  const res = await fetch('/api/preview', {
    method: 'POST',
    credentials: 'same-origin',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  return (await res.json()) as StudioPreviewResponse;
}

export async function saveConfig(config: GraftConfig): Promise<StudioSaveConfigResponse> {
  if (IS_DEMO_MODE) {
    throw new StudioApiError(
      403,
      'DEMO_READ_ONLY',
      'Saving to disk is disabled in the browser demo. Use Copy YAML instead.',
    );
  }
  const res = await fetch('/api/config', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ config }),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  return (await res.json()) as StudioSaveConfigResponse;
}

export async function cancelPull(jobId: string): Promise<void> {
  if (IS_DEMO_MODE) {
    const { demoCancelPull } = await import('./demo-client');
    demoCancelPull(jobId);
    return;
  }
  const res = await fetch(`/api/pull/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: authHeaders(),
  });
  if (!res.ok && res.status !== 404) {
    throw await parseErrorResponse(res);
  }
}

/**
 * Starts a pull job and consumes its SSE stream using `fetch` + `X-GraftDB-Token`
 * so the session token never appears in query strings or server logs.
 */
export async function streamPull(
  req: StudioStartPullRequest,
  onEvent: (event: StudioJobEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  if (IS_DEMO_MODE) {
    const { demoStreamPull } = await import('./demo-client');
    await demoStreamPull(req, demoDialect, onEvent, signal);
    return;
  }
  const res = await fetch('/api/pull', {
    method: 'POST',
    credentials: 'same-origin',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(req),
    signal,
  });
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  if (res.body === null) {
    throw new StudioApiError(500, 'STREAM_MISSING', 'Server did not return an SSE stream');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchBuffer = (flush: boolean): void => {
    const parts = buffer.split('\n\n');
    buffer = flush ? '' : (parts.pop() ?? '');
    for (const part of parts) {
      const lines = part.split('\n');
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const rawJson = line.slice(5).trim();
          if (rawJson.length > 0) {
            onEvent(JSON.parse(rawJson) as StudioJobEvent);
          }
        }
      }
    }
  };

  // Recursive promise pump avoids `await` inside loops (oxlint no-await-in-loop).
  const pump = (): Promise<void> =>
    reader.read().then(({ done, value }) => {
      if (done) {
        buffer += decoder.decode();
        dispatchBuffer(true);
        return undefined;
      }
      buffer += decoder.decode(value, { stream: true });
      dispatchBuffer(false);
      return pump();
    });

  try {
    await pump();
  } finally {
    reader.releaseLock();
  }
}
