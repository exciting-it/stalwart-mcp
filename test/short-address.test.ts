/**
 * The connector address without `/mcp` works like the one with it. The first part is the MCP
 * SDK's own client, from the first refused request to a tool call, as an AI tool runs it.
 */
import { type OAuthClientProvider, auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStalwart, type FakeStalwart } from "./fake-stalwart";
import {
  approvalFields,
  authorizeUrl,
  connect,
  CookieJar,
  nextIp,
  ORIGIN,
  pkce,
  postForm,
  registerClient,
  send,
  TOOL_REDIRECT,
} from "./oauth-flow";

const A = "a@test.example";
const METADATA = `${ORIGIN}/.well-known/oauth-protected-resource`;

let fake: FakeStalwart;

beforeEach(() => {
  fake = createFakeStalwart();
  fake.addMailbox(A);
  vi.stubGlobal("fetch", fake.fetch);
});
afterEach(() => vi.unstubAllGlobals());

const sdkFetch = (url: string | URL, init?: RequestInit) => send(String(url), init);

/** What an AI tool remembers of one connection, and the sign-in page it was sent to. */
class ToolMemory implements OAuthClientProvider {
  redirectUrl = TOOL_REDIRECT;
  clientMetadata = { redirect_uris: [TOOL_REDIRECT], client_name: "SDK Tool", token_endpoint_auth_method: "none" };
  sentTo: URL | undefined;
  #client: OAuthClientInformationMixed | undefined;
  #tokens: OAuthTokens | undefined;
  #verifier = "";
  clientInformation = () => this.#client;
  saveClientInformation = (client: OAuthClientInformationMixed) => void (this.#client = client);
  tokens = () => this.#tokens;
  saveTokens = (tokens: OAuthTokens) => void (this.#tokens = tokens);
  redirectToAuthorization = (url: URL) => void (this.sentTo = url);
  saveCodeVerifier = (verifier: string) => void (this.#verifier = verifier);
  codeVerifier = () => this.#verifier;
}

/** The browser part, from the tool's `/authorize` link to the code the tool receives. */
async function signIn(authorizeAt: string): Promise<string> {
  const browser = { jar: new CookieJar(), ip: nextIp() };
  const intro = await send(authorizeAt, browser);
  expect(intro.status).toBe(200);
  const stalwart = /<a class="go" href="([^"]+)"/.exec(await intro.text())![1]!.replaceAll("&amp;", "&");
  const callback = await send(fake.authorize(stalwart, A), browser);
  const page = await send(callback.headers.get("location")!, browser);
  const decided = await postForm("/approve", [...approvalFields(await page.text()), ["decision", "allow"]], browser);
  return new URL(decided.headers.get("location")!).searchParams.get("code")!;
}

const toolsList = (url: string, accessToken?: string) =>
  send(url, {
    method: "POST",
    headers: {
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("an AI tool connects by address", () => {
  it.each([ORIGIN, `${ORIGIN}/`, `${ORIGIN}/mcp`])("%s: signs in, calls a tool, refreshes", async (address) => {
    const memory = new ToolMemory();
    const transport = () => new StreamableHTTPClientTransport(new URL(address), { authProvider: memory, fetch: sdkFetch });

    const first = transport();
    await expect(new Client({ name: "t", version: "1" }).connect(first)).rejects.toThrow("Unauthorized");
    await first.finishAuth(await signIn(memory.sentTo!.toString()));

    const client = new Client({ name: "t", version: "1" });
    await client.connect(transport());
    expect((await client.callTool({ name: "list_mailboxes", arguments: {} })).isError).toBeFalsy();

    const before = memory.tokens()!.access_token;
    expect(await auth(memory, { serverUrl: address, fetchFn: sdkFetch })).toBe("AUTHORIZED");
    expect(memory.tokens()!.access_token).not.toBe(before);
    expect((await client.callTool({ name: "list_mailboxes", arguments: {} })).isError).toBeFalsy();
    await client.close();
  });
});

describe("the address without /mcp", () => {
  it("refuses a request without a valid token and points at its own metadata", async () => {
    for (const token of [undefined, "not-a-token"]) {
      const res = await toolsList("/", token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${METADATA}"`);
    }
    // The long address keeps its own.
    expect((await toolsList("/mcp")).headers.get("www-authenticate")).toContain(`resource_metadata="${METADATA}/mcp"`);
  });

  it("each metadata document names the address it belongs to, with the same sign-in server", async () => {
    const short = await send(METADATA);
    const long = await send(`${METADATA}/mcp`);
    const longBody = (await long.json()) as object;
    expect(short.status).toBe(200);
    expect(longBody).toMatchObject({ resource: `${ORIGIN}/mcp` });
    expect(await short.json()).toEqual({ ...longBody, resource: ORIGIN });
    const server = (await (await send("/.well-known/oauth-authorization-server")).json()) as object;
    expect(server).toMatchObject({ protected_resources: [`${ORIGIN}/mcp`, ORIGIN] });
  });

  it("a connection made at one address works at the other", async () => {
    // `connect` names no address at all, as a tool that found no metadata does.
    const { accessToken } = await connect(fake, A);
    for (const path of ["/", "/mcp"]) expect((await toolsList(path, accessToken)).status).toBe(200);
  });

  it.each([ORIGIN, `${ORIGIN}/`])("sign-in and token exchange accept resource=%s", async (resource) => {
    const ip = nextIp();
    const clientId = await registerClient("Test Tool", ip);
    const { verifier, challenge } = await pkce();
    const code = await signIn(`${authorizeUrl(clientId, challenge)}&resource=${encodeURIComponent(resource)}`);
    const fields = { client_id: clientId, resource };
    const token = await postForm(
      "/token",
      { ...fields, grant_type: "authorization_code", code, redirect_uri: TOOL_REDIRECT, code_verifier: verifier },
      { ip },
    );
    expect(token.status).toBe(200);
    const { refresh_token } = (await token.json()) as OAuthTokens;
    const refreshed = await postForm("/token", { ...fields, grant_type: "refresh_token", refresh_token: refresh_token! }, { ip });
    expect(refreshed.status).toBe(200);
  });

  it.each(["https://other.example/", `${ORIGIN}/other`, `${ORIGIN}.evil.example/`])(
    "sign-in and token exchange still refuse resource=%s",
    async (resource) => {
      const ip = nextIp();
      const clientId = await registerClient("Test Tool", ip);
      const { challenge } = await pkce();
      const res = await send(`${authorizeUrl(clientId, challenge)}&resource=${encodeURIComponent(resource)}`, { ip });
      expect(res.status).toBe(400);
      const { refreshToken, clientId: connected } = await connect(fake, A);
      const token = await postForm(
        "/token",
        { client_id: connected, resource, grant_type: "refresh_token", refresh_token: refreshToken! },
        { ip },
      );
      expect(await token.json()).toMatchObject({ error: "invalid_target" });
    },
  );

  it("other paths stay unknown", async () => {
    expect((await toolsList("/other")).status).toBe(404);
    expect((await send(`${METADATA}/other`)).status).toBe(404);
  });
});
