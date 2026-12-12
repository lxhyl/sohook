// Runs only for the API paths in public/_routes.json; passes the request through to the API Worker
// (internal name "ehook") as is, Authorization header included (agents' API keys, Helius's webhook
// secret). It adds one header, x-sohook-client-ip, always overwritten here so a client can't set it:
// the Worker rate-limits new keys per visitor IP.
interface Env {
  API: { fetch(request: Request): Promise<Response> };
}

export const onRequest = ({ request, env }: { request: Request; env: Env }): Promise<Response> => {
  const headers = new Headers(request.headers);
  headers.set("x-sohook-client-ip", request.headers.get("cf-connecting-ip") ?? "unknown");
  return env.API.fetch(new Request(request, { headers }));
};
