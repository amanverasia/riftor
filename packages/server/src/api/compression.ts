import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);

/** Smaller bodies fit into one or two packets either way. */
const MIN_BYTES = 1024;
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript)|image\/svg\+xml)/i;

function acceptsGzip(header: string | null): boolean {
  const offer = header?.split(",").find((coding) => /^\s*gzip\s*(?:;|$)/i.test(coding));
  return offer !== undefined && !/;\s*q=0(?:\.0*)?\s*$/i.test(offer);
}

/**
 * Gzip a response if the client accepts it and it is worth it. Remote nodes and
 * browsers on a Tailnet are often on slow links. The work runs on a thread pool,
 * so a large archive doesn't hold up other requests.
 */
export async function compressResponse(req: Request, res: Response): Promise<Response> {
  if (!res.body || !COMPRESSIBLE.test(res.headers.get("Content-Type") ?? "")) return res;
  res.headers.append("Vary", "Accept-Encoding");
  if (req.method === "HEAD" || req.headers.has("Range") || !acceptsGzip(req.headers.get("Accept-Encoding"))) return res;
  const body = await res.arrayBuffer();
  const { status, headers } = res;
  if (body.byteLength < MIN_BYTES) return new Response(body, { status, headers });
  headers.set("Content-Encoding", "gzip");
  return new Response(await gzipAsync(body, { level: 5 }), { status, headers });
}
