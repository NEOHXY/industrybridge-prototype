// Tiny PostgREST client for Edge Functions (service role). No npm dependency.
export interface Db {
  select<T = any>(table: string, query: string): Promise<T[]>;
  insert<T = any>(table: string, rows: unknown, opts?: { upsertOn?: string; returning?: boolean }): Promise<T[]>;
  update(table: string, filter: string, patch: unknown): Promise<void>;
  rpc<T = any>(fn: string, args?: unknown): Promise<T>;
}

export function restDb(url: string, key: string, f: typeof fetch = fetch): Db {
  async function call(path: string, init: RequestInit = {}) {
    const res = await f(`${url}/rest/v1/${path}`, {
      ...init,
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`supabase ${path.split("?")[0]}: ${res.status} ${await res.text()}`);
    return res;
  }
  return {
    async select(table, query) { return await (await call(`${table}?${query}`)).json(); },
    async insert(table, rows, opts = {}) {
      const prefer = [opts.returning ? "return=representation" : "return=minimal"];
      let path = table;
      if (opts.upsertOn) { prefer.push("resolution=merge-duplicates"); path += `?on_conflict=${opts.upsertOn}`; }
      const res = await call(path, { method: "POST", body: JSON.stringify(rows), headers: { Prefer: prefer.join(",") } });
      return opts.returning ? await res.json() : [];
    },
    async update(table, filter, patch) {
      await call(`${table}?${filter}`, { method: "PATCH", body: JSON.stringify(patch), headers: { Prefer: "return=minimal" } });
    },
    async rpc(fn, args = {}) {
      // a void function answers with an empty body
      const text = await (await call(`rpc/${fn}`, { method: "POST", body: JSON.stringify(args) })).text();
      return text ? JSON.parse(text) : null;
    },
  };
}

/** Supabase Storage upload (service role); returns the public URL (bucket must be public). */
export function restStorage(url: string, key: string, f: typeof fetch = fetch) {
  return {
    async upload(bucket: string, path: string, bytes: Uint8Array, mime: string): Promise<string> {
      const res = await f(`${url}/storage/v1/object/${bucket}/${path}`, {
        method: "POST",
        headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": mime, "x-upsert": "true" },
        body: bytes as BodyInit,
      });
      if (!res.ok) throw new Error(`storage ${bucket}/${path}: ${res.status} ${await res.text()}`);
      return `${url}/storage/v1/object/public/${bucket}/${path}`;
    },
    async read(fileUrl: string, mime = "image/png") {
      const res = await f(fileUrl);
      if (!res.ok) throw new Error(`storage read ${fileUrl}: ${res.status}`);
      const type = res.headers.get("content-type") ?? "";
      return { bytes: new Uint8Array(await res.arrayBuffer()), mime: type.startsWith("image/") ? type : mime };
    },
  };
}
