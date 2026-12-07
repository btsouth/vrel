import assert from "node:assert/strict";
import test from "node:test";
import { redactSecrets } from "../src/bundle.ts";

// redactSecrets only runs a pattern on text that holds a literal the pattern needs. Each case
// below holds exactly one way a secret can be written, so a pattern skipped by mistake shows up
// as a value that was not redacted. Values are built from parts so no line looks like a real key.
const BODY = "abcdefghijklmnopqrstuvwxyz0123456789";
const VALUE = "hunter2hunter2";

test("a password in a connection URL is redacted for every scheme, in any letter case", () => {
  const schemes = ["postgres", "postgresql", "mysql", "mariadb", "mongodb", "mongodb+srv", "redis", "rediss", "amqp", "amqps", "mssql", "sqlserver", "clickhouse", "http", "https", "ftp"];
  for (const scheme of [...schemes, "HTTPS", "Postgres"]) {
    const out = redactSecrets(`connect ${scheme}://admin:${VALUE}@db.example.test/app`);
    assert.equal(out, `connect ${scheme}://[redacted]@db.example.test/app`, scheme);
  }
});

test("NAME=value is redacted for every secret name, in any letter case", () => {
  const names = ["PASSWORD", "PASSWD", "SECRET", "API_KEY", "ACCESS_KEY", "AUTH_TOKEN", "ACCESS_TOKEN", "REFRESH_TOKEN", "PRIVATE_KEY", "CLIENT_SECRET", "TOKEN"];
  for (const name of names) {
    for (const spelled of [name, name.toLowerCase(), `MY_${name}`, name[0] + name.slice(1).toLowerCase()]) {
      assert.equal(redactSecrets(`export ${spelled}=${VALUE} && run`), `export ${spelled}=[redacted] && run`, spelled);
      assert.equal(redactSecrets(`${spelled} = "${VALUE}"`), `${spelled} = "[redacted]"`, spelled);
    }
  }
  // A reference to a variable is not a secret.
  assert.equal(redactSecrets("API_KEY=$API_KEY"), "API_KEY=$API_KEY");
});

test("a JSON field is redacted for every secret key, in any letter case", () => {
  const keys = ["password", "passwd", "secret", "apikey", "api_key", "accesskey", "access_key", "authtoken", "auth_token", "accesstoken", "access_token", "refreshtoken", "refresh_token", "privatekey", "private_key", "clientsecret", "client_secret", "token", "cookie", "set-cookie", "authorization"];
  for (const key of keys) {
    for (const spelled of [key, key.toUpperCase(), key[0]!.toUpperCase() + key.slice(1)]) {
      assert.equal(redactSecrets(`{"${spelled}": "${VALUE}", "n": 1}`), `{"${spelled}": "[redacted]", "n": 1}`, spelled);
    }
  }
});

test("a bare credential is redacted for every known format", () => {
  const samples = [
    `Bearer ${BODY}`,
    ["eyJ" + BODY.slice(0, 12), BODY.slice(0, 12), BODY.slice(0, 12)].join("."),
    "sk-" + "ant-" + BODY,
    "sk-" + "proj-" + BODY,
    "sk-" + BODY,
    ...["p", "o", "u", "s", "r"].map((kind) => "gh" + kind + "_" + BODY),
    "github_" + "pat_" + BODY,
    "AI" + "za" + BODY,
    "AK" + "IA" + "ABCDEFGHIJKLMNOP",
    "AS" + "IA" + "ABCDEFGHIJKLMNOP",
    ...["b", "a", "p", "r", "s"].map((kind) => "xox" + kind + "-" + BODY.slice(0, 20)),
    "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END " + "PRIVATE KEY-----",
    "-----BEGIN " + "OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END " + "OPENSSH PRIVATE KEY-----",
  ];
  for (const sample of samples) {
    assert.equal(redactSecrets(`before ${sample} after`), "before [redacted] after", sample.slice(0, 12));
  }
});

test("several kinds in one text are all redacted, and text with none is returned unchanged", () => {
  const mixed = `curl -H "Authorization: Bearer ${BODY}" https://user:${VALUE}@host.test/x; TOKEN=${VALUE}; echo {"cookie": "${VALUE}"}`;
  const out = redactSecrets(mixed);
  assert.ok(!out.includes(BODY));
  assert.ok(!out.includes(VALUE));
  assert.equal(out.split("[redacted]").length - 1, 4);

  const plain = "npm test -- --watch=false\nexit code 1: 3 tests failed in src/task-queue.ts (keyboard, tokens-per-turn)\n";
  assert.equal(redactSecrets(plain), plain);
  assert.equal(redactSecrets(""), "");
});

// Round 4: forms that used to survive. Each is one way a credential is commonly written.
test("headers, flags, prose and provider token formats are redacted", () => {
  const hex = "0123456789abcdef0123456789abcdef";
  const cases: Array<[string, string]> = [
    [`curl -H "authorization: bearer ${BODY}" https://x.test`, `curl -H "authorization: [redacted]" https://x.test`],
    [`curl -H "Authorization: Basic ${"dXNlcjpz" + "dXBlcnNl"}" https://x.test`, `curl -H "Authorization: [redacted]" https://x.test`],
    [`curl -H "x-api-key: ${hex}" https://x.test`, `curl -H "x-api-key: [redacted]" https://x.test`],
    [`Cookie: session=${hex}`, "Cookie: [redacted]"],
    ["STRIPE_" + "SECRET_KEY=" + "sk_" + "live_" + BODY, "STRIPE_SECRET_KEY=[redacted]"],
    ["DJANGO_" + "SECRET_KEY=django-insecure-" + VALUE, "DJANGO_SECRET_KEY=[redacted]"],
    ["key " + "sk_" + "live_" + BODY + " was rejected", "key [redacted] was rejected"],
    ["key " + "rk_" + "live_" + BODY, "key [redacted]"],
    ["token " + "glp" + "at-" + BODY.slice(0, 20) + " used", "token [redacted] used"],
    ["npm" + "_" + BODY, "[redacted]"],
    ["hf" + "_" + BODY, "[redacted]"],
    ["ya" + "29." + BODY, "[redacted]"],
    ["https://hooks.slack.com/" + "services/T000/B000/" + BODY.slice(0, 24), "https://[redacted]"],
    [`mysql -u root --password ${VALUE} db`, "mysql -u root --password [redacted] db"],
    [`mysql -uroot -p${VALUE} db`, "mysql -uroot -p[redacted] db"],
    [`db password: ${VALUE}`, "db password: [redacted]"],
    [`password: "${VALUE}"`, `password: "[redacted]"`],
    [`{"SecretAccessKey":"${VALUE}"}`, `{"SecretAccessKey":"[redacted]"}`],
    [`{\\"password\\":\\"${VALUE}\\"}`, `{\\"password\\":\\"[redacted]\\"}`],
  ];
  for (const [input, expected] of cases) assert.equal(redactSecrets(input), expected, input.slice(0, 24));
});

test("numbers, names and validation prose next to a secret's name survive", () => {
  for (const plain of [
    "MAX_TOKENS=4096", "tokens: 1200", "max_tokens: 4096", "cache_key=abc", "PRIMARY_KEY=id", "token: 1200", "--token 4096",
    "The password: required field must be set", "Authorization: required for this endpoint", "--token-limit 4096",
    "npm_config_cache=/tmp/x", "mkdir -p build", "secret_key: ${SECRET_KEY}", "git commit --pass-through",
  ]) {
    assert.equal(redactSecrets(plain), plain, plain);
  }
});

// Forms the confirm review found unredacted, and the gates checked against white space the patterns allow.
test("flags with =, query strings, curl -u, quoted keys and any-case Bearer are redacted", () => {
  const cases: Array<[string, string]> = [
    [`tool --api-key=${VALUE} run`, "tool --api-key=[redacted] run"],
    [`GET /v1/items?apikey=${VALUE}&page=2`, "GET /v1/items?apikey=[redacted]&page=2"],
    [`tool --access-token=${VALUE}`, "tool --access-token=[redacted]"],
    [`curl -u admin:${VALUE} https://x.test`, "curl -u admin:[redacted] https://x.test"],
    [`curl -s --user "admin:${VALUE}" https://x.test`, `curl -s --user "admin:[redacted]" https://x.test`],
    [`{'password': '${VALUE}', 'n': 1}`, "{'password': '[redacted]', 'n': 1}"],
    [`send bEaReR ${BODY} now`, "send [redacted] now"],
    ["mysql -u root --password correcthorse db", "mysql -u root --password [redacted] db"],
    // A password may start with any character; only a whole variable or placeholder is left alone.
    ["mysql --password $up3rS3cret!x db", "mysql --password [redacted] db"],
    ["tool --password '{Ab12cd34ef}' run", "tool --password [redacted] run"],
    ["tool --pass [Xy12zz99]q", "tool --pass [redacted]"],
    ["tool --password ${DB_PASS:-literalDefault} run", "tool --password [redacted] run"],
    [`curl --user=admin:${VALUE} https://x.test`, "curl --user=admin:[redacted] https://x.test"],
    [`curl -uadmin:${VALUE} https://x.test`, "curl -uadmin:[redacted] https://x.test"],
    [`mysql\t-p${VALUE} db`, "mysql\t-p[redacted] db"],
    [`password\n: ${VALUE}`, "password\n: [redacted]"],
    [`Authorization : Bearer ${BODY}`, "Authorization : [redacted]"],
    [`x-api-key\r\n: ${"0123456789abcdef0123456789abcdef"}`, "x-api-key\r\n: [redacted]"],
    // An escaped string ends at its own closing quote, not at the last one on the line.
    [`const apiKey = \\"${VALUE}\\"; const name = \\"kept\\";`, `const apiKey = \\"[redacted]\\"; const name = \\"kept\\";`],
    [`API_KEY=\\"${VALUE}\\" run --label \\"kept\\"`, `API_KEY=\\"[redacted]\\" run --label \\"kept\\"`],
  ];
  for (const [input, expected] of cases) assert.equal(redactSecrets(input), expected, input.slice(0, 24));
});

// Only the gated header and `name: value` patterns can redact these values (no token format, no Bearer), so a gate
// that misses the white space before the colon shows up as a value left in place.
test("a name and its colon may be separated by any white space", () => {
  const hex = "0123456789abcdef0123456789abcdef";
  for (const gap of [" ", "\t", "  \t ", "\n", "\r\n", "\v", "\f", "\u00a0", "\u2003", "\u2028", "\ufeff"]) {
    assert.equal(redactSecrets(`x-api-key${gap}: ${hex}`), `x-api-key${gap}: [redacted]`, `header gap ${JSON.stringify(gap)}`);
    assert.equal(redactSecrets(`db password${gap}: ${VALUE}`), `db password${gap}: [redacted]`, `colon gap ${JSON.stringify(gap)}`);
  }
  // Not white space: the name is a different word and nothing is redacted.
  assert.equal(redactSecrets(`password~: ${VALUE}`), `password~: ${VALUE}`);
});

test("a password flag's value is redacted from four characters up", () => {
  assert.equal(redactSecrets("tool --password abcd run"), "tool --password [redacted] run");
  assert.equal(redactSecrets("tool --password abc run"), "tool --password abc run");
  assert.equal(redactSecrets("tool --password [redacted] run"), "tool --password [redacted] run");
});

test("variables, placeholders and look-alike names next to the new forms survive", () => {
  for (const plain of [
    "curl -u \"$USER:$PASS\" https://x.test", "curl --user-agent \"probe: 1\" https://x.test", "tool --sort-key=name",
    "tool --password $DB_PASSWORD", "tool --password ${DB_PASSWORD}", "tool --password <password>", "tool --password \"$DB_PASSWORD\"", "git commit --pass-through", "cache-key=abc", "monkey=banana",
    "curl -u admin: https://x.test", "curl -d \"at=$(date -u +%Y-%m-%dT%H:%M)\" https://x.test", "curl -fsS https://x.test | docker run -i -u 1000:1000 img",
    "curl -h shows: -u, --user <user:password>", "curl -O https://x.test/a && flatpak install --user https://x.test/app.flatpakref",
    "hasApiKey = false", "const authToken = null;",
  ]) {
    assert.equal(redactSecrets(plain), plain, plain);
  }
});

test("a long line of repeated command words is scanned in linear time", () => {
  for (const word of ["curl ", "mysql ", "curl -x ", "password ", "token: ", "--password", "\\\"key\\\" "]) {
    const text = word.repeat(Math.ceil(200_000 / word.length));
    // CPU time, not wall-clock: a busy machine makes a test wait, it does not make it compute more. A quadratic
    // scan of this input burns seconds of CPU; a linear one a few milliseconds.
    const start = process.cpuUsage();
    redactSecrets(text);
    const used = process.cpuUsage(start);
    const ms = (used.user + used.system) / 1000;
    assert.ok(ms < 500, `${JSON.stringify(word)} repeated to 200 KB used ${Math.round(ms)} ms of CPU`);
  }
});
