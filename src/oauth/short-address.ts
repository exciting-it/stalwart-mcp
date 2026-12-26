/**
 * The connector's address without `/mcp`. The OAuth layer knows one resource, `<origin>/mcp`, and
 * every token is bound to it. This wrapper lets `<origin>` name that same resource: it translates
 * a request made with the short name before the OAuth layer sees it, and the answers that name the
 * resource after. An AI tool compares the address it was given with the one in our metadata, so
 * the short address needs a metadata document of its own. No check is skipped or repeated here,
 * and any other resource is passed on as it came, for the OAuth layer to refuse.
 */
export const MCP_PATH = "/mcp";

const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
const SERVER_METADATA = "/.well-known/oauth-authorization-server";

type Serve = (request: Request) => Promise<Response>;

function isShortResource(value: string, origin: string): boolean {
  return value === origin || value === `${origin}/`;
}

/** The parameters with the short resource written out, or null when none names it. */
function withFullResource(params: URLSearchParams, origin: string): URLSearchParams | null {
  if (!params.getAll("resource").some((value) => isShortResource(value, origin))) return null;
  return new URLSearchParams(
    [...params].map(([name, value]) => [
      name,
      name === "resource" && isShortResource(value, origin) ? `${origin}${MCP_PATH}` : value,
    ]),
  );
}

function at(request: Request, change: (url: URL) => void): Request {
  const url = new URL(request.url);
  change(url);
  return new Request(url, request);
}

async function editJson(response: Response, edit: (body: Record<string, unknown>) => void): Promise<Response> {
  const body = await response.json<Record<string, unknown>>();
  edit(body);
  return new Response(JSON.stringify(body), response);
}

export async function serveBothAddresses(request: Request, origin: string, serve: Serve): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);

  if (pathname === "/") {
    const answer = await serve(at(request, (url) => (url.pathname = MCP_PATH)));
    const challenge = answer.headers.get("WWW-Authenticate");
    if (challenge === null) return answer;
    const response = new Response(answer.body, answer);
    const metadata = `${origin}${RESOURCE_METADATA}`;
    response.headers.set("WWW-Authenticate", challenge.replace(`"${metadata}${MCP_PATH}"`, `"${metadata}"`));
    return response;
  }

  if (pathname === RESOURCE_METADATA) {
    const answer = await serve(at(request, (url) => (url.pathname = RESOURCE_METADATA + MCP_PATH)));
    if (request.method !== "GET" || !answer.ok) return answer;
    return editJson(answer, (body) => (body.resource = origin));
  }

  if (pathname === SERVER_METADATA) {
    const answer = await serve(request);
    if (request.method !== "GET" || !answer.ok) return answer;
    return editJson(answer, (body) => {
      if (Array.isArray(body.protected_resources)) body.protected_resources.push(origin);
    });
  }

  if (pathname === "/authorize") {
    const params = withFullResource(searchParams, origin);
    return serve(params === null ? request : at(request, (url) => (url.search = params.toString())));
  }

  if (pathname === "/token" && request.method === "POST") {
    // A copy is read, so a body that names no short address goes on byte for byte.
    const form = new TextDecoder().decode(await request.clone().arrayBuffer());
    const params = withFullResource(new URLSearchParams(form), origin);
    return serve(params === null ? request : new Request(request, { body: params.toString() }));
  }

  return serve(request);
}
