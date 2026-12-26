// GitHub App authentication: a short-lived RS256 JWT for the app, exchanged
// against an installation access token. All GitHub reads then go through
// Octokit with that installation token. The private key never leaves this
// process and is never transmitted to the review agents.
import { createSign } from "node:crypto";
import { Octokit } from "@octokit/rest";

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

export function createAppJwt(appId: string, privateKeyPem: string, now = Date.now()): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iat: Math.floor(now / 1000) - 60,
      exp: Math.floor(now / 1000) + 9 * 60,
      iss: appId,
    }),
  );
  const sign = createSign("RSA-SHA256");
  sign.update(`${header}.${payload}`);
  sign.end();
  return `${header}.${payload}.${base64url(sign.sign(privateKeyPem))}`;
}

/** Read-only permissions of a token for a job that will not publish. */
export const READ_ONLY_PERMISSIONS = { contents: "read", metadata: "read", pull_requests: "read" } as const;

/**
 * Body of the token request. With a scope, the token only reaches that
 * repository, and a job that will not publish gets read-only permissions:
 * GitHub itself then refuses any write, whatever the code does.
 */
export function tokenRequestBody(scope?: { repository: string; publish: boolean }): Record<string, unknown> {
  if (!scope) return {};
  return {
    repositories: [scope.repository],
    ...(scope.publish ? {} : { permissions: READ_ONLY_PERMISSIONS }),
  };
}

export async function installationOctokit(
  appId: string,
  privateKeyPem: string,
  installationId: number,
  scope?: { repository: string; publish: boolean },
  signal?: AbortSignal,
): Promise<{ octokit: Octokit; gitToken: string }> {
  const app = new Octokit({ auth: createAppJwt(appId, privateKeyPem) });
  const response = await app.request("POST /app/installations/{installation_id}/access_tokens", {
    installation_id: installationId,
    ...tokenRequestBody(scope),
    ...(signal ? { request: { signal } } : {}),
  });
  const gitToken = response.data.token;
  return { octokit: new Octokit({ auth: gitToken }), gitToken };
}

const logins = new Map<string, Promise<string | undefined>>();

/**
 * Login of the app's own reviews ("<slug>[bot]"), read once from GitHub, so
 * that only its own requests for changes are ever dismissed. Undefined while
 * GitHub cannot say: nothing is dismissed then, and the next job asks again.
 */
export function appLogin(appId: string, privateKeyPem: string): Promise<string | undefined> {
  let login = logins.get(appId);
  if (!login) {
    login = (async () => {
      try {
        const app = new Octokit({ auth: createAppJwt(appId, privateKeyPem) });
        const { data } = await app.request("GET /app", { request: { signal: AbortSignal.timeout(10_000) } });
        const slug = (data as { slug?: unknown } | null)?.slug;
        if (typeof slug === "string" && /^[a-z0-9][a-z0-9-]*$/i.test(slug)) return `${slug}[bot]`;
      } catch {
        // Asked again by the next job.
      }
      logins.delete(appId);
      return undefined;
    })();
    logins.set(appId, login);
  }
  return login;
}
