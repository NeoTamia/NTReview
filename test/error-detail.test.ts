import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import {
  describeError,
  formatErrorDetail,
  MAX_DETAIL_MESSAGE,
  parseErrorDetail,
  redactSecrets,
  serializeErrorDetail,
} from "../src/github/error-detail.ts";

describe("redactSecrets", () => {
  test("replaces GitHub tokens, authorization headers and credentials in URLs", () => {
    const cases: [string, string, string][] = [
      ["installation ghs_AbCdEf0123456789AbCdEf0123456789", "ghs_AbCdEf", "ghs_[redacted]"],
      ["personal ghp_1234567890abcdefABCDEF", "ghp_1234", "ghp_[redacted]"],
      ["fine github_pat_11ABCDEFG0123456789_abcdefghijklmnop", "11ABCDEFG", "github_pat_[redacted]"],
      ["short ghs_secret", "ghs_secret", "ghs_[redacted]"],
      ["header Authorization: Bearer abc.def-ghi", "abc.def", "Authorization: Bearer [redacted]"],
      ["git Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hzX3h4eA==", "eC1hY2Nl", "Basic [redacted]"],
      ["raw Bearer xyz123", "xyz123", "Bearer [redacted]"],
      ["Authorization: token 0123456789abcdef", "0123456789abcdef", "token [redacted]"],
      [
        "fetch https://x-access-token:ghs_AbC123@github.com/octo/demo.git",
        "x-access-token:ghs",
        "https://[redacted]@github.com/octo/demo.git",
      ],
      ["user https://alice:hunter2@example.com/x", "hunter2", "https://[redacted]@example.com/x"],
      ["https://user:pa/ss?x@host/y", "pa/ss", "https://[redacted]@host/y"],
    ];
    for (const [input, secret, expected] of cases) {
      const out = redactSecrets(input);
      expect(out).not.toContain(secret);
      expect(out).toContain(expected);
    }
  });

  test("replaces private keys, even cut before their END line", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\nabcd\n-----END RSA PRIVATE KEY-----";
    expect(redactSecrets(`before ${pem} after`)).toBe("before [redacted key] after");
    expect(redactSecrets("key -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC")).toBe("key [redacted key]");
  });

  test("replaces key=value secrets, API keys and long opaque strings", () => {
    const mistral = "Zx81kQ2LmN0pQr7StUvWxYz1234AbCdE";
    expect(redactSecrets(`MISTRAL_API_KEY=${mistral} set`)).toBe("MISTRAL_API_KEY=[redacted] set");
    expect(redactSecrets(`{"api_key": "abc", "password":"hunter2"}`)).toBe(`{"api_key": "[redacted]", "password":"[redacted]"}`);
    expect(redactSecrets("client_secret: s3cr3t")).toBe("client_secret: [redacted]");
    expect(redactSecrets("failed with sk-abcdef123456789")).not.toContain("abcdef123456789");
    expect(redactSecrets(`key ${mistral}`)).toBe("key [redacted]");
    expect(redactSecrets("hex 0123456789abcdef0123456789abcdef0123")).toBe("hex [redacted]");
    expect(redactSecrets("b64 ab+cD/eF12GhIjKlMnOpQrStUvWxYz0123456789==")).toBe("b64 [redacted]");
    expect(redactSecrets("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln")).toBe("jwt [redacted]");
    expect(redactSecrets("aws AKIAABCDEFGHIJKLMNOP")).toBe("aws [redacted]");
  });

  test("keeps what helps a diagnosis: SHAs, UUIDs, paths, words and error codes", () => {
    for (const text of [
      "head object 22cf2843702c74c256ad695e6cad71ec0ec05906 unavailable in the local mirror",
      "delivery d8f181c2-ff17-11f1-830b-5d6029067255",
      "Not an added line of the diff: packages/database/migrations/20260823080000_create_todos/migration.sql:1",
      "Missing token measurement with active limits",
      "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      "Review session failed (mistral-5-0-flash): Session stopped: refusal",
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  test("hides home directories and returns a single line without control characters", () => {
    expect(redactSecrets("open '/home/alice/.ntreview/cache/queue.db'")).toBe("open '~/.ntreview/cache/queue.db'");
    expect(redactSecrets("at /Users/bob/x and /root/y")).toBe("at ~/x and ~/y");
    expect(redactSecrets(`${homedir()}/Dev/repo.git`)).toBe("~/Dev/repo.git");
    expect(redactSecrets("one\ntwo\r\n\tthree\u0000\u202e\u200bfour")).toBe("one two three four");
  });

  test("anchors home directories at the start of a path", () => {
    expect(redactSecrets("invalid verdict for app/home/page.tsx:12")).toBe("invalid verdict for app/home/page.tsx:12");
    expect(redactSecrets("invalid verdict for src/api/Users/controller.cs:4")).toBe("invalid verdict for src/api/Users/controller.cs:4");
    expect(redactSecrets("lib/root/x.ts and src/home/alice.ts")).toBe("lib/root/x.ts and src/home/alice.ts");
    // The exact home directory is masked anywhere, even after a / or a bracket.
    expect(redactSecrets(`file://${homedir()}/x [${homedir()}/y] <${homedir()}>`)).toBe("file://~/x [~/y] <~>");
    expect(redactSecrets("ENOENT (/home/alice/x) file:/Users/bob/y cwd=/root/z")).toBe("ENOENT (~/x) file:~/y cwd=~/z");
  });

  test("drops the whole word cut at the input limit, whatever its length", () => {
    const key = "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0xL";
    for (const pad of [7_890, 7_910, 7_930, 7_969, 7_990]) {
      const out = redactSecrets("x ".repeat(pad / 2) + key.repeat(4));
      expect(out).not.toMatch(/aB3/);
    }
    expect(redactSecrets("y".repeat(9_000))).toBe("[truncated]");
  });

  test("catches tokens split by invisible characters or a line break", () => {
    expect(redactSecrets("ghs_A1b2C3\u200bd4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8 end")).toBe("ghs_[redacted] end");
    expect(redactSecrets("ghs_A1b2C3d4E5f6\nG7h8I9j0K1l2M3n4O5p6Q7r8\nfatal: x")).toBe("ghs_[redacted] fatal: x");
    // A whole token followed by another line keeps that line.
    expect(redactSecrets("ghs_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8\nfatal")).toBe("ghs_[redacted] fatal");
  });

  test("leaves counters, parser messages and readable names alone", () => {
    for (const text of [
      "limit max_tokens: 4096 reached, totalTokens=12345",
      "Unexpected token: foo",
      "file feature-flag-rollout-percentage-v2-migration.sql",
      "Session stopped: max_tokens",
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
    expect(redactSecrets('{"token":"abc"} access_token=abc token: s3cr3tv4lue'))
      .toBe('{"token":"[redacted]"} access_token=[redacted] token: [redacted]');
  });

  test("redacts any key=value whose key holds a secret word, but not a counter", () => {
    for (const [input, key] of [
      ["GITHUB_TOKEN_FILE=hunter2", "GITHUB_TOKEN_FILE="],
      ["api_key_v2=hunter2", "api_key_v2="],
      ["apikey2: hunter2", "apikey2: "],
      ["SECRET_KEY_BASE=hunter2", "SECRET_KEY_BASE="],
      ["client_secret_id=hunter2", "client_secret_id="],
      ["MISTRAL_API_KEY_PROD=hunter2", "MISTRAL_API_KEY_PROD="],
      ["password1=hunter2", "password1="],
      ["auth_token_2=hunter2", "auth_token_2="],
      ["secrets: hunter2", "secrets: "],
      ["credentials_json=hunter2", "credentials_json="],
      ["TOKEN=hunter2", "TOKEN="],
      ["token=abcdefghijkl", "token="],
      ["?token=abcdefghijkl&x=1", "?token="],
      ["token: abcdefgh1", "token: "],
      ["token: hunter2", "token: "],
      ["token: abcdefghijkl", "token: "],
      ['"token": "abc"', '"token": "'],
      ["token=12345678", "token="],
      ["access_token: 9876543210", "access_token: "],
    ]) {
      const out = redactSecrets(input);
      expect(out).toContain(`${key}[redacted]`);
      expect(out).not.toContain("hunter2");
      expect(out).not.toContain("abcdefghijkl");
    }
    for (const kept of ["max_tokens: 4096", "totalTokens=12345", "token_count=7", "Unexpected token: foo"]) {
      expect(redactSecrets(kept)).toBe(kept);
    }
  });

  test("keeps grouped hex keys out of the readable-name exemption", () => {
    expect(redactSecrets("key 0a1b2c3d4e5f6a7b-8c9d0e1f2a3b4c5d-6e7f8a9b0c1d2e3f")).toBe("key [redacted]");
    expect(redactSecrets("file feature-flag-rollout-percentage-v2-migration.sql"))
      .toBe("file feature-flag-rollout-percentage-v2-migration.sql");
  });

  test("strips every default ignorable character before matching", () => {
    for (const mark of ["\u034f", "\ufe0f", "\u3164", "\u2028", "\u{e0041}", "\u200b", "\u00ad"]) {
      expect(redactSecrets(`ghs_A1b2C3${mark}d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8 end`)).toBe("ghs_[redacted] end");
    }
  });

  test("redacts a URL password holding a slash", () => {
    expect(redactSecrets("https://user:pa/ss@host/x")).toBe("https://[redacted]@host/x");
    // A port and a path before a later @ are not a password.
    expect(redactSecrets("https://host:8080/a/b@c")).toBe("https://host:8080/a/b@c");
    expect(redactSecrets("http://localhost:8787/x?to=a@b.c")).toBe("http://localhost:8787/x?to=a@b.c");
    expect(redactSecrets("https://github.com/octo/demo.git/ not found")).toBe("https://github.com/octo/demo.git/ not found");
  });

  test("changes nothing when run again on its own output", () => {
    for (const text of [
      "ghs_AbCdEf0123456789 Bearer abc123 https://x-access-token:t0k3n@github.com Authorization: Basic eC1h==",
      "MISTRAL_API_KEY=Zx81kQ2LmN0pQr7StUvWxYz1234AbCdE sk-abcdef123456789 /home/alice/x",
      "-----BEGIN PRIVATE KEY-----\nMIIE token 0123456789abcdef",
    ]) {
      const once = redactSecrets(text);
      expect(redactSecrets(once)).toBe(once);
    }
  });

  test("keeps a whole last word when the cut falls right after it", () => {
    const words = "word ".repeat(1_600);
    expect(redactSecrets(words + "tail")).toBe(words.trim());
    const started = performance.now();
    redactSecrets("x".repeat(7_999) + " " + "y".repeat(9_000));
    redactSecrets("\u200b".repeat(9_000) + "ok");
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("stays fast on long and adversarial input", () => {
    const started = performance.now();
    for (const text of ["a-".repeat(50_000), "token=".repeat(20_000), "https://" + "a".repeat(100_000), "x1".repeat(50_000)]) {
      expect(redactSecrets(text).length).toBeLessThanOrEqual(8_000);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("describeError", () => {
  test("keeps the name, a bounded redacted message, the code, the HTTP status and the cause", () => {
    const error = Object.assign(new Error("GitHub said no to ghs_AbCdEf0123456789 " + "x ".repeat(600)), {
      status: 404,
      code: "github_not_found",
      cause: Object.assign(new Error("inner Bearer abc123"), { code: 128 }),
    });
    error.name = "HttpError";
    const detail = describeError(error);
    expect(detail).toMatchObject({ name: "HttpError", code: "github_not_found", status: 404 });
    expect(detail.message.length).toBeLessThanOrEqual(MAX_DETAIL_MESSAGE);
    expect(detail.message).toEndWith("...");
    expect(detail.message).not.toContain("AbCdEf");
    expect(detail.cause).toBe("Error (128): inner Bearer [redacted]");
    expect(JSON.stringify(detail)).not.toContain("stack");
  });

  test("reads exit codes, signals, the cause of a failed review and thrown values", () => {
    expect(describeError(Object.assign(new Error("Command failed: git"), { code: 128 })).code).toBe("128");
    expect(describeError(Object.assign(new Error("killed"), { code: null, signal: "SIGTERM" })).code).toBe("SIGTERM");
    const review = Object.assign(new Error("Review session failed (m): Internal error"), {
      name: "ReviewFailedError",
      cause: { name: "RequestError", code: -32603 },
    });
    expect(describeError(review).cause).toBe("RequestError (-32603)");
    expect(describeError("plain ghp_abc")).toEqual({ name: "NonError", message: "plain ghp_[redacted]" });
    expect(describeError({ token: "abc" })).toEqual({ name: "NonError", message: '{"token":"[redacted]"}' });
    expect(describeError(undefined)).toEqual({ name: "NonError", message: "undefined" });
    const odd = new Error("");
    odd.name = "<script>";
    expect(describeError(odd)).toEqual({ name: "Error", message: "(empty)" });
  });

  test("formats one log line", () => {
    expect(formatErrorDetail({ name: "ReviewFailedError", message: "No valid finding submitted", code: "invalid_submission" }))
      .toBe("ReviewFailedError [code=invalid_submission]: No valid finding submitted");
    expect(formatErrorDetail({ name: "HttpError", message: "Bad Gateway", status: 502, cause: "Error: x" }))
      .toBe("HttpError [status=502]: Bad Gateway (cause: Error: x)");
  });
});

describe("parseErrorDetail", () => {
  test("round-trips a stored detail", () => {
    const detail = { name: "ReviewFailedError", message: "No valid finding submitted", code: "invalid_submission" };
    expect(parseErrorDetail(serializeErrorDetail(detail))).toEqual(detail);
  });

  test("validates, redacts and bounds what it reads again", () => {
    expect(parseErrorDetail(null)).toBeNull();
    expect(parseErrorDetail("not json")).toBeNull();
    expect(parseErrorDetail("[1]")).toBeNull();
    expect(parseErrorDetail(JSON.stringify({ name: "Error" }))).toBeNull();
    expect(parseErrorDetail("x".repeat(5_000))).toBeNull();
    const stored = JSON.stringify({
      name: "<img src=x>", message: "leak ghs_AbCdEf0123456789 at /home/alice/x\n" + "y".repeat(700),
      code: "bad code with spaces", status: 99_999, cause: "Bearer abc123",
    });
    const detail = parseErrorDetail(stored)!;
    expect(detail.name).toBe("Error");
    expect(detail.message).not.toContain("AbCdEf");
    expect(detail.message).not.toContain("/home");
    expect(detail.message.length).toBeLessThanOrEqual(MAX_DETAIL_MESSAGE);
    expect(detail.code).toBeUndefined();
    expect(detail.status).toBeUndefined();
    expect(detail.cause).toBe("Bearer [redacted]");
  });
});
