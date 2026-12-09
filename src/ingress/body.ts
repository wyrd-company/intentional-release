import { readLimitedBody } from "../request-body.ts";

/**
 * Reads a request's body as the specification sends it: UTF-8 JSON with
 * `Content-Type: application/json`. Undefined for any other body.
 */
export async function readJson(
  request: Request,
  maxBytes?: number,
): Promise<unknown> {
  const mediaType = request.headers.get("Content-Type")?.split(";")[0].trim();
  if (mediaType?.toLowerCase() !== "application/json") {
    return undefined;
  }

  try {
    const bytes =
      maxBytes === undefined
        ? await request.arrayBuffer()
        : await readLimitedBody(request, maxBytes);
    if (!bytes) return undefined;
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(bytes);
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
