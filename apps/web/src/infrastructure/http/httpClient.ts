export type HttpGet = <T>(path: string, signal?: AbortSignal) => Promise<T>;
export type HttpPost = <T>(path: string, body: unknown, signal?: AbortSignal) => Promise<T>;

/** A non-2xx answer; `status` lets the UI tell "too many requests" from "unavailable". */
export class HttpError extends Error {
  constructor(readonly status: number, path: string) {
    super(`Error ${status} while fetching ${path}`);
    this.name = 'HttpError';
  }
}

export const fetchJson: HttpGet = async <T>(path: string, signal?: AbortSignal): Promise<T> => {
  const res = await fetch(path, { signal, headers: { accept: 'application/json' } });
  if (!res.ok) throw new HttpError(res.status, path);
  return res.json() as Promise<T>;
};

export const postJson: HttpPost = async <T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> => {
  const res = await fetch(path, {
    method: 'POST',
    signal,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new HttpError(res.status, path);
  return res.json() as Promise<T>;
};
