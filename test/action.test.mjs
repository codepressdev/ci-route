// The Action from a checkout of only this package: copy the package folder
// alone to a temporary directory, read action.yml the way the runner does, and
// run its `main` with node as a `node24` step runs it: inputs as INPUT_<NAME>
// (defaults filled in), GITHUB_OUTPUT as a file, Actions OIDC and /place as
// loopback servers. No install step, nothing outside the copy.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
let checkout;
let servers = [];

before(() => {
  checkout = fs.mkdtempSync(path.join(os.tmpdir(), "ci-route-checkout-"));
  fs.cpSync(PACKAGE, checkout, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes("node_modules"),
  });
});
after(() => {
  for (const server of servers) server.close();
  fs.rmSync(checkout, { recursive: true, force: true });
});

/** The parts of action.yml a runner reads: inputs with defaults, and `runs`. */
function readAction(dir) {
  const text = fs.readFileSync(path.join(dir, "action.yml"), "utf8");
  const inputs = {};
  let section = "";
  let current = null;
  const runs = {};
  for (const line of text.split("\n")) {
    const top = /^(\w+):/.exec(line);
    if (top) {
      section = top[1];
      continue;
    }
    if (section === "inputs") {
      const name = /^ {2}([\w-]+):\s*$/.exec(line);
      if (name) inputs[(current = name[1])] = { required: false };
      const field = /^ {4}(required|default):\s*(.*)$/.exec(line);
      if (field && current)
        inputs[current][field[1]] =
          field[1] === "required"
            ? field[2] === "true"
            : JSON.parse(field[2].startsWith('"') ? field[2] : `"${field[2]}"`);
    }
    if (section === "runs") {
      const field = /^ {2}(\w+):\s*(.*)$/.exec(line);
      if (field) runs[field[1]] = field[2];
    }
  }
  return { text, inputs, runs };
}

async function listen(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function runAction(inputs, env) {
  const { inputs: declared, runs } = readAction(checkout);
  const output = path.join(checkout, `output-${Math.random()}`);
  const event = path.join(checkout, "event.json");
  fs.writeFileSync(
    event,
    JSON.stringify({ repository: { full_name: "acme/widgets" } }),
  );
  const values = Object.fromEntries(
    Object.entries(declared).map(([name, spec]) => [
      `INPUT_${name.toUpperCase()}`,
      inputs[name] ?? spec.default ?? "",
    ]),
  );
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [path.join(checkout, runs.main)],
    {
      cwd: os.tmpdir(),
      env: {
        PATH: process.env.PATH,
        ...values,
        GITHUB_RUN_ID: "41",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_WORKFLOW: "CI",
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: event,
        GITHUB_REPOSITORY: "acme/widgets",
        GITHUB_OUTPUT: output,
        ...env,
      },
    },
  );
  return { stdout, output: fs.readFileSync(output, "utf8") };
}

test("action.yml is a node24 Action whose entry and every path stay inside the package", () => {
  const { text, inputs, runs } = readAction(checkout);
  assert.equal(runs.using, "node24");
  assert.equal(runs.main, "src/route.mjs");
  const main = path.resolve(checkout, runs.main);
  assert.ok(main.startsWith(checkout + path.sep) && fs.existsSync(main));
  assert.doesNotMatch(text, /\.\.\//);
  assert.deepEqual(
    Object.entries(inputs)
      .filter(([, spec]) => spec.required)
      .map(([name]) => name),
    ["jobs", "place_url", "audience"],
  );
  assert.equal(
    inputs.trusted_events.default,
    "push schedule workflow_dispatch repository_dispatch pull_request",
  );
  assert.equal(inputs.tolerant_classes.default, "");
  // No runtime dependencies: every import is a node built-in or a package file.
  const source = fs.readFileSync(main, "utf8");
  for (const [, from] of source.matchAll(/^import .* from "([^"]+)";$/gm))
    assert.ok(from.startsWith("node:") || from.startsWith("."), from);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(checkout, "package.json"), "utf8"),
  );
  assert.equal(manifest.dependencies, undefined);
});

test("run from the copy, it asks the token and /place servers and writes the routes", async () => {
  const seen = {};
  const tokenUrl = await listen((req, res) => {
    seen.token = { url: req.url, authorization: req.headers.authorization };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ value: "oidc-token" }));
  });
  const placeUrl = await listen((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.place = {
        authorization: req.headers.authorization,
        body: JSON.parse(body),
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          routes: {
            small: { route: "server", expected_wait_s: 0, reason: "idle" },
            medium: { route: "hosted", expected_wait_s: 600, reason: "busy" },
          },
        }),
      );
    });
  });
  const { output } = await runAction(
    {
      jobs: '{"small": 3, "medium": 1}',
      place_url: `${placeUrl}/place`,
      audience: "widgets-ci",
    },
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: `${tokenUrl}/token`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
    },
  );
  assert.equal(
    output,
    'route_small=server\nroute_medium=hosted\nreasons={"small":"idle","medium":"busy"}\n',
  );
  assert.equal(seen.token.url, "/token?audience=widgets-ci");
  assert.equal(seen.token.authorization, "Bearer request-token");
  assert.equal(seen.place.authorization, "Bearer oidc-token");
  assert.deepEqual(seen.place.body, {
    v: 1,
    run_id: "41",
    run_attempt: "1",
    workflow: "CI",
    counts: { small: 3, medium: 1 },
  });
});

// A --import preload: the retry's delay (at most 1.5 s) passes at once.
const NO_RETRY_DELAY = `--import data:text/javascript,${encodeURIComponent(
  "const real = setTimeout; globalThis.setTimeout = (fn, ms, ...args) => real(fn, ms <= 1500 ? 0 : ms, ...args);",
)}`;

test("an unreachable /place is asked twice, leaves every route empty and the step exits 0", async () => {
  let tokens = 0;
  const tokenUrl = await listen((req, res) => {
    tokens++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ value: "oidc-token" }));
  });
  // A port that was just free: nothing listens there.
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const { stdout, output } = await runAction(
    {
      jobs: '{"small": 3, "medium": 1}',
      place_url: `http://127.0.0.1:${port}/place`,
      audience: "widgets-ci",
    },
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: `${tokenUrl}/token`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      NODE_OPTIONS: NO_RETRY_DELAY,
    },
  );
  assert.equal(output, "route_small=\nroute_medium=\nreasons={}\n");
  assert.equal(
    stdout,
    "ci-route: attempt=1 failed (place)\nci-route: attempt=2 failed (place)\n" +
      "::warning title=ci-route::CI placement unavailable (place); every route output is empty.\n",
  );
  assert.equal(tokens, 1);
});

test("a redirect from /place is not followed and not retried", async () => {
  const asked = [];
  const origin = await listen((req, res) => {
    asked.push(req.url.split("?")[0]);
    if (req.url === "/place") {
      res.writeHead(302, { Location: "/elsewhere" });
      return res.end();
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ value: "oidc-token" }));
  });
  const { stdout, output } = await runAction(
    {
      jobs: '{"small": 3}',
      place_url: `${origin}/place`,
      audience: "widgets-ci",
    },
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/token`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      NODE_OPTIONS: NO_RETRY_DELAY,
    },
  );
  assert.deepEqual(asked, ["/token", "/place"]);
  assert.equal(output, "route_small=\nreasons={}\n");
  assert.equal(
    stdout,
    "ci-route: attempt=1 failed (place HTTP 302)\n" +
      "::warning title=ci-route::CI placement unavailable (place HTTP 302); every route output is empty.\n",
  );
});
