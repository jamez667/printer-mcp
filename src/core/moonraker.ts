// Thin Moonraker HTTP client. No auth: the printer trusts the LAN.

export class Moonraker {
  readonly base: string;
  private objectNames: string[] | null = null;

  constructor(base: string) {
    this.base = base.replace(/\/$/, '');
  }

  async get<T = any>(path: string, timeoutMs = 10_000): Promise<T> {
    const res = await fetch(this.base + path, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
    return ((await res.json()) as any).result as T;
  }

  async post<T = any>(path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
    const res = await fetch(this.base + path, {
      method: 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`POST ${path}: ${res.status} ${await res.text()}`);
    return ((await res.json()) as any).result as T;
  }

  async bytes(path: string, headers: Record<string, string> = {}, timeoutMs = 10_000) {
    const res = await fetch(this.base + path, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
    return { data: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') ?? '' };
  }

  async objects(): Promise<string[]> {
    this.objectNames ??= (await this.get<{ objects: string[] }>('/printer/objects/list')).objects;
    return this.objectNames;
  }

  async query(objs: string[]): Promise<Record<string, any>> {
    const qs = objs.map(encodeURIComponent).join('&');
    return (await this.get<{ status: Record<string, any> }>(`/printer/objects/query?${qs}`)).status;
  }

  /** Last `bytes` of a file under a Moonraker root (e.g. logs/klippy.log). */
  async tail(rootPath: string, bytes: number): Promise<string> {
    const { data } = await this.bytes(`/server/files/${rootPath}`, { Range: `bytes=-${bytes}` });
    const text = data.toString('utf8');
    const nl = text.indexOf('\n');
    return nl > 0 && data.length >= bytes ? text.slice(nl + 1) : text;
  }

  gcode(script: string, timeoutMs = 60_000) {
    return this.post('/printer/gcode/script', { script }, timeoutMs);
  }
}
