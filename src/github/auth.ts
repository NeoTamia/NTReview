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

export async function installationOctokit(
  appId: string,
  privateKeyPem: string,
  installationId: number,
): Promise<{ octokit: Octokit; gitToken: string }> {
  const app = new Octokit({ auth: createAppJwt(appId, privateKeyPem) });
  const response = await app.request("POST /app/installations/{installation_id}/access_tokens", {
    installation_id: installationId,
  });
  const gitToken = response.data.token;
  return { octokit: new Octokit({ auth: gitToken }), gitToken };
}
