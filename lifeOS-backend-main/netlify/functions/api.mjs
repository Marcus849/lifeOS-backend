import { buildApp } from "../../dist/app.js";

let appPromise;

async function getApp() {
  if (!appPromise) appPromise = buildApp();
  return appPromise;
}

export default async function api(request) {
  try {
    const app = await getApp();
    const url = new URL(request.url);
    const body = ["GET", "HEAD"].includes(request.method.toUpperCase())
      ? undefined
      : Buffer.from(await request.arrayBuffer());
    const result = await app.inject({
      method: request.method,
      url: `${url.pathname}${url.search}`,
      headers: Object.fromEntries(request.headers.entries()),
      ...(body?.length ? { payload: body } : {}),
    });

    const headers = new Headers();
    for (const [name, value] of Object.entries(result.headers)) {
      if (value == null || ["connection", "content-length", "keep-alive", "transfer-encoding", "upgrade"].includes(name.toLowerCase())) continue;
      if (name.toLowerCase() === "set-cookie") {
        for (const cookie of Array.isArray(value) ? value : [value]) headers.append(name, String(cookie));
      } else {
        headers.set(name, Array.isArray(value) ? value.join(", ") : String(value));
      }
    }

    const emptyStatus = result.statusCode === 204 || result.statusCode === 304;
    return new Response(emptyStatus ? null : result.body, { status: result.statusCode, headers });
  } catch (error) {
    console.error("LifeOS API function failed", error);
    return Response.json({ error: "LifeOS API could not start. Check its Netlify function environment variables and database connection." }, { status: 503 });
  }
}

export const config = {
  path: ["/api/*", "/health"],
};
