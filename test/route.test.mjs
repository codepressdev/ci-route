import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUDGET_MS,
  FIRST_ATTEMPT_MS,
  MAX_ATTEMPTS,
  PROTOCOL_VERSION,
  RETRY_DELAY_MS,
  TRUSTED_EVENTS,
  main,
  parseAnswer,
  parsePlaceUrl,
  route,
  trustedEvent,
  validPoolSpeed,
} from "../src/route.mjs";
import {
  REPOSITORY,
  harness,
  untilAborted,
  writtenOutputs,
} from "./harness.mjs";

const answer = {
  routes: {
    small: { route: "server", expected_wait_s: 0, reason: "idle" },
    medium: { route: "hosted", expected_wait_s: 900, reason: "backlog" },
  },
};
const empty = { route_small: "", route_medium: "" };

test("one token for the audience and one v1 POST write each class's route and reason", async () => {
  const { seen, options } = harness({
    inputs: { jobs: { small: 2, medium: 1 }, stage: "e2e-route" },
    place: { status: 200, answer },
  });
  const outputs = await main(options);
  assert.deepEqual(outputs, { route_small: "server", route_medium: "hosted" });
  assert.equal(seen.tokens.length, 1);
  const token = new URL(seen.tokens[0]);
  assert.equal(token.searchParams.get("audience"), "widgets-ci");
  assert.equal(token.searchParams.get("existing"), "1");
  assert.deepEqual(seen.posts, [
    {
      url: "https://ci.example.com/place",
      authorization: "Bearer oidc-token",
      body: {
        v: PROTOCOL_VERSION,
        run_id: "41",
        run_attempt: "1",
        workflow: "CI",
        stage: "e2e-route",
        counts: { small: 2, medium: 1 },
      },
    },
  ]);
  assert.equal(PROTOCOL_VERSION, 1);
  assert.deepEqual(writtenOutputs(seen.writes.output), {
    route_small: "server",
    route_medium: "hosted",
    reasons: JSON.stringify({ small: "idle", medium: "backlog" }),
  });
  assert.match(seen.writes.summary, /\| medium \| hosted \| 900 \|\n$/);
  assert.deepEqual([seen.warnings, seen.errors], [[], []]);
  assert.deepEqual(seen.logs, ["ci-route: attempt=1 answered"]);
  assert.deepEqual(seen.delays, []);
});

test("a class the answer leaves out, or a class nobody asked for, is not written as a route", async () => {
  const { options } = harness({
    inputs: { jobs: { small: 1, large: 0 } },
    place: {
      status: 200,
      answer: { routes: { ...answer.routes, fast: answer.routes.small } },
    },
  });
  assert.deepEqual(await main(options), {
    route_small: "server",
    route_large: "",
  });
});

test("an additive top-level pool_speed object in /place responses is validated and passed through route() with zero errors", async () => {
  for (const pool_speed of [
    {
      degraded: false,
      slowdown_ratio: 1.05,
      busy_cores_5m: 54.2,
      cpu_cores: 192,
      active_vcpus: 78,
      cpu_psi: 0.12,
      basis: "busy_cores_5m",
      window_s: 300,
      sample_age_s: 6.4,
    },
    {
      degraded: true,
      slowdown_ratio: null,
      busy_cores_5m: null,
      cpu_cores: null,
      active_vcpus: null,
      cpu_psi: null,
      basis: "no_samples",
      window_s: 300,
      sample_age_s: null,
    },
    {
      degraded: false,
    },
  ]) {
    assert.equal(validPoolSpeed(pool_speed), true, JSON.stringify(pool_speed));
    const parsed = parseAnswer({ ...answer, pool_speed }, ["small", "medium"]);
    assert.deepEqual(parsed.poolSpeed, pool_speed);
    assert.equal(parsed.poolSpeedMalformed, false);
    const { seen, options } = harness({
      inputs: { jobs: { small: 2, medium: 1 } },
      place: { status: 200, answer: { ...answer, pool_speed } },
    });
    const result = await route(options);
    assert.deepEqual(result.outputs, {
      route_small: "server",
      route_medium: "hosted",
    });
    assert.deepEqual(result.poolSpeed, pool_speed);
    assert.deepEqual([seen.warnings, seen.errors], [[], []]);
  }
  // Absent pool_speed returns poolSpeed: null without any warning.
  const absent = harness({
    inputs: { jobs: { small: 2, medium: 1 } },
    place: { status: 200, answer },
  });
  const absentResult = await route(absent.options);
  assert.deepEqual(absentResult.outputs, {
    route_small: "server",
    route_medium: "hosted",
  });
  assert.equal(absentResult.poolSpeed, null);
  assert.deepEqual([absent.seen.warnings, absent.seen.errors], [[], []]);
});

test("malformed pool_speed logs a warning, returns poolSpeed: null, and preserves answered routes", async () => {
  for (const bad of [
    null,
    [],
    "normal",
    {},
    { degraded: "false" },
    { degraded: 0 },
    { degraded: false, slowdown_ratio: "bad" },
    { degraded: false, busy_cores_5m: Number.NaN },
    { degraded: false, cpu_cores: Number.POSITIVE_INFINITY },
    { degraded: false, active_vcpus: "78" },
    { degraded: false, cpu_psi: false },
    { degraded: false, window_s: "300" },
    { degraded: false, sample_age_s: {} },
    { degraded: false, basis: 123 },
  ]) {
    assert.equal(validPoolSpeed(bad), false, JSON.stringify(bad));
    const parsed = parseAnswer({ ...answer, pool_speed: bad }, [
      "small",
      "medium",
    ]);
    assert.equal(parsed.poolSpeed, null, JSON.stringify(bad));
    assert.equal(parsed.poolSpeedMalformed, true, JSON.stringify(bad));
    const { seen, options } = harness({
      inputs: { jobs: { small: 2, medium: 1 } },
      place: { status: 200, answer: { ...answer, pool_speed: bad } },
    });
    const result = await route(options);
    assert.deepEqual(result.outputs, {
      route_small: "server",
      route_medium: "hosted",
    });
    assert.equal(result.poolSpeed, null);
    assert.deepEqual(seen.warnings, [
      "CI placement answered malformed pool_speed; ignoring pool speed.",
    ]);
    assert.deepEqual(seen.errors, []);
  }
  // A /place error also returns poolSpeed: null.
  const failed = harness({
    inputs: { jobs: { small: 2, medium: 1 } },
    place: { status: 503, answer: { error: "unavailable" } },
  });
  const failedResult = await route(failed.options);
  assert.deepEqual(failedResult.outputs, empty);
  assert.equal(failedResult.poolSpeed, null);
});

for (const [missing, inputs] of [
  ["place_url", { place_url: "" }],
  ["audience", { audience: "" }],
  ["audience", { audience: "   " }],
  ["jobs", { jobs: "" }],
]) {
  test(`a missing ${missing} is a named error, asks nothing and leaves the outputs empty`, async () => {
    const { seen, options } = harness({
      inputs,
      place: { status: 200, answer },
    });
    const outputs = await main(options);
    assert.deepEqual(seen.errors, [`${missing} is required`]);
    assert.deepEqual([seen.tokens, seen.posts], [[], []]);
    if (missing !== "jobs") assert.deepEqual(outputs, empty);
    assert.equal(writtenOutputs(seen.writes.output).reasons, "{}");
    assert.equal(writtenOutputs(seen.writes.output).route_small ?? "", "");
  });
}

test("invalid configuration values are named errors with empty outputs", async () => {
  for (const [inputs, message] of [
    [{ jobs: "[1]" }, "jobs must be a JSON object of class counts"],
    [{ jobs: { small: -1 } }, "jobs counts must be nonnegative integers"],
    [{ jobs: { small: 1.5 } }, "jobs counts must be nonnegative integers"],
    [{ jobs: { Small: 1 } }, "jobs names an invalid class"],
    [{ stage: "E2E" }, "stage must be a lowercase job id"],
    [
      { place_url: "ftp://ci.example.com/place" },
      "place_url must be an https URL",
    ],
    [
      { place_url: "https://user:secret@ci.example.com/place" },
      "place_url must not carry credentials",
    ],
    [
      { trusted_events: "pull_request_target" },
      "trusted_events may not name pull_request_target",
    ],
    [{ tolerant_classes: "Mac" }, "tolerant_classes names an invalid class"],
  ]) {
    const { seen, options } = harness({
      inputs,
      place: { status: 200, answer },
    });
    await main(options);
    assert.deepEqual(seen.errors, [message], JSON.stringify(inputs));
    assert.deepEqual(seen.posts, []);
  }
});

test("plain http reaches only this machine's loopback; any other http host is refused with empty outputs", async () => {
  for (const url of [
    "http://127.0.0.1:8080/place",
    "http://[::1]:8080/place",
    "http://localhost:8080/place",
    "https://ci.example.com/place",
  ])
    assert.equal(parsePlaceUrl(url), new URL(url).href);
  for (const url of [
    "http://ci.example.com/place",
    "http://192.0.2.10/place",
    "http://127.0.0.2/place",
    "http://localhost.example.com/place",
  ]) {
    const { seen, options } = harness({
      inputs: { place_url: url },
      place: { status: 200, answer },
    });
    assert.deepEqual(await main(options), empty, url);
    assert.deepEqual(seen.errors, ["place_url must be an https URL"]);
    assert.deepEqual([seen.tokens, seen.posts], [[], []]);
  }
});

test("without Actions OIDC (no id-token: write) nothing is asked and every route is empty", async () => {
  const { seen, options } = harness({
    env: { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" },
    place: { status: 200, answer },
  });
  assert.deepEqual(await main(options), empty);
  assert.deepEqual([seen.tokens, seen.posts, seen.errors], [[], [], []]);
  assert.deepEqual(seen.warnings, [
    "CI placement unavailable (oidc); every route output is empty.",
  ]);
});

test("every failure after the configuration empties every route and names only a fixed stage, whatever tolerant_classes lists", async () => {
  for (const tolerant of ["", "small medium"])
    for (const [place, stage] of [
      [{ status: 500, answer }, "place HTTP 500"],
      [{ status: 401, answer: { error: "unauthorized" } }, "place HTTP 401"],
      [{ status: 204, answer }, "place HTTP 204"],
      [{ unreachable: true }, "place"],
      [{ status: 200, invalid_json: true }, "answer"],
      [{ status: 200, answer: null }, "answer"],
      [{ status: 200, answer: {} }, "answer"],
      [{ status: 200, answer: { routes: [] } }, "answer"],
    ]) {
      const { seen, options } = harness({
        inputs: { tolerant_classes: tolerant },
        place,
      });
      assert.deepEqual(await main(options), empty, JSON.stringify(place));
      assert.equal(writtenOutputs(seen.writes.output).reasons, "{}");
      assert.deepEqual(seen.warnings, [
        `CI placement unavailable (${stage}); every route output is empty.`,
      ]);
    }
  for (const small of [
    { route: "queued", expected_wait_s: 0 },
    { route: "server", expected_wait_s: -1 },
    { route: "server" },
    "server",
    null,
  ]) {
    const { options } = harness({
      place: { status: 200, answer: { routes: { ...answer.routes, small } } },
    });
    assert.deepEqual(await main(options), empty, JSON.stringify(small));
  }
});

test("a failed token request empties every route", async () => {
  const { seen, options } = harness({ place: { status: 200, answer } });
  options.fetchImpl = async () => ({ status: 403, json: async () => ({}) });
  assert.deepEqual(await main(options), empty);
  assert.deepEqual(seen.logs, ["ci-route: attempt=1 failed (oidc)"]);
  assert.deepEqual(seen.warnings, [
    "CI placement unavailable (oidc); every route output is empty.",
  ]);
});

/** Run main() on mocked timers; `at` stamps each request with its time in ms. */
async function runTimed(t, { seen, options }, random) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  delete options.sleep;
  options.random = () => random;
  const at = { tokens: [], posts: [] };
  const inner = options.fetchImpl;
  options.fetchImpl = (url, init) => {
    (init.method ? at.posts : at.tokens).push(Date.now());
    return inner(url, init);
  };
  let outputs;
  const run = main(options).then((value) => (outputs = value));
  while (!outputs && Date.now() < 2 * BUDGET_MS) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!outputs) t.mock.timers.tick(100);
  }
  await run;
  return { outputs, at, elapsed: Date.now(), seen };
}

test("a first /place that times out is asked once more with the same token, and the second answer is used", async (t) => {
  const { outputs, at, seen } = await runTimed(
    t,
    harness({ place: [{ hangs: true }, { status: 200, answer }] }),
    0,
  );
  assert.deepEqual(outputs, { route_small: "server", route_medium: "hosted" });
  assert.equal(seen.tokens.length, 1);
  assert.deepEqual(at.posts, [0, FIRST_ATTEMPT_MS + RETRY_DELAY_MS.min]);
  assert.deepEqual(seen.posts[1], seen.posts[0]);
  assert.deepEqual(seen.logs, [
    "ci-route: attempt=1 failed (place)",
    "ci-route: attempt=2 answered",
  ]);
  assert.match(
    seen.writes.summary,
    /\| medium \| hosted \| 900 \|\n\nPlacement answered on attempt 2 of 2\.\n$/,
  );
  assert.deepEqual([seen.warnings, seen.errors], [[], []]);
});

for (const random of [0, 1])
  test(`two attempts that never answer empty every route with one warning when the budget ends (random ${random})`, async (t) => {
    const { outputs, at, elapsed, seen } = await runTimed(
      t,
      harness({ place: { hangs: true } }),
      random,
    );
    assert.deepEqual(outputs, empty);
    assert.equal(writtenOutputs(seen.writes.output).reasons, "{}");
    assert.deepEqual(seen.warnings, [
      "CI placement unavailable (place); every route output is empty.",
    ]);
    assert.equal(elapsed, BUDGET_MS);
    assert.equal(at.posts.length, MAX_ATTEMPTS);
    // The scheduler settles the first request within 10 s of it: the second is
    // still waiting then, so it gets that decision.
    assert.ok(at.posts[1] < 10_000 && BUDGET_MS > 10_000);
    assert.deepEqual(seen.logs, [
      "ci-route: attempt=1 failed (place)",
      "ci-route: attempt=2 failed (place)",
    ]);
    assert.match(
      seen.writes.summary,
      /\n\nNo placement answer after 2 attempts\.\n$/,
    );
  });

test("a token request that never answers is retried in the same budget", async (t) => {
  const run = harness({ place: { status: 200, answer } });
  const inner = run.options.fetchImpl;
  let asked = 0;
  run.options.fetchImpl = (url, init) =>
    !init.method && ++asked === 1
      ? untilAborted(init.signal)
      : inner(url, init);
  const { outputs, at, seen } = await runTimed(t, run, 1);
  assert.deepEqual(outputs, { route_small: "server", route_medium: "hosted" });
  assert.deepEqual(at.tokens, [0, FIRST_ATTEMPT_MS + RETRY_DELAY_MS.max]);
  assert.equal(seen.posts.length, 1);
  assert.deepEqual(seen.logs, [
    "ci-route: attempt=1 failed (oidc)",
    "ci-route: attempt=2 answered",
  ]);
});

test("an answer cut off part-way is retried", async () => {
  const { seen, options } = harness({ place: { status: 200, answer } });
  const inner = options.fetchImpl;
  options.fetchImpl = async (url, init) => {
    const response = await inner(url, init);
    return init.method && seen.posts.length === 1
      ? {
          status: 200,
          json: async () => {
            throw new TypeError("terminated");
          },
        }
      : response;
  };
  assert.equal((await main(options)).route_small, "server");
  assert.deepEqual(seen.logs, [
    "ci-route: attempt=1 failed (answer)",
    "ci-route: attempt=2 answered",
  ]);
});

test("a 429 or 5xx is retried once after a random delay; any other status, or a malformed answer, never is", async () => {
  for (const [place, retried] of [
    [{ status: 429, answer: {} }, true],
    [{ status: 500, answer: {} }, true],
    [{ status: 502, answer: {} }, true],
    [{ status: 503, answer: {} }, true],
    [{ status: 524, answer: {} }, true],
    [{ unreachable: true }, true],
    [{ status: 204, answer }, false],
    [{ status: 400, answer: {} }, false],
    [{ status: 401, answer: {} }, false],
    [{ status: 403, answer: {} }, false],
    [{ status: 404, answer: {} }, false],
    [{ status: 200, invalid_json: true }, false],
    [{ status: 200, answer: {} }, false],
  ]) {
    const name = JSON.stringify(place);
    const { seen, options } = harness({ place });
    options.random = () => 0.5;
    assert.deepEqual(await main(options), empty, name);
    assert.equal(seen.tokens.length, 1, name);
    assert.equal(seen.posts.length, retried ? 2 : 1, name);
    assert.deepEqual(seen.delays, retried ? [1_000] : [], name);
    assert.equal(seen.warnings.length, 1, name);
    assert.equal(/attempts?/.test(seen.writes.summary), retried, name);
  }
});

test("the token and /place share the one retry", async () => {
  const { seen, options } = harness({ place: { status: 503, answer: {} } });
  const inner = options.fetchImpl;
  let asked = 0;
  options.fetchImpl = async (url, init) =>
    !init.method && ++asked === 1
      ? { status: 502, json: async () => ({}) }
      : inner(url, init);
  assert.deepEqual(await main(options), empty);
  assert.deepEqual([asked, seen.posts.length, seen.delays.length], [2, 1, 1]);
  assert.deepEqual(seen.warnings, [
    "CI placement unavailable (place HTTP 503); every route output is empty.",
  ]);
});

test("an empty table, or a later stage with no jobs, asks for nothing; an entry call with zero counts still asks", async () => {
  for (const inputs of [
    { jobs: {} },
    { jobs: { small: 0, medium: 0 }, stage: "e2e-route" },
  ]) {
    const { seen, options } = harness({
      inputs,
      place: { status: 200, answer },
    });
    const outputs = await main(options);
    assert.deepEqual([seen.tokens, seen.posts, seen.warnings], [[], [], []]);
    assert.ok(Object.values(outputs).every((value) => value === ""));
  }
  const { seen, options } = harness({
    inputs: { jobs: { small: 0, medium: 0 } },
    place: { status: 200, answer },
  });
  assert.deepEqual(await main(options), {
    route_small: "server",
    route_medium: "hosted",
  });
  assert.equal(seen.posts.length, 1);
});

const pullRequest = (head, fork, base = REPOSITORY) => ({
  repository: { full_name: REPOSITORY },
  pull_request: {
    head: { repo: { full_name: head, fork } },
    base: { repo: { full_name: base } },
  },
});

test("the trusted events are today's list; merge_group is refused unless trusted_events names it", async () => {
  assert.deepEqual(TRUSTED_EVENTS, [
    "push",
    "schedule",
    "workflow_dispatch",
    "repository_dispatch",
    "pull_request",
  ]);
  const event = { repository: { full_name: REPOSITORY } };
  for (const name of [
    "merge_group",
    "pull_request_target",
    "workflow_run",
    "issue_comment",
  ]) {
    const { seen, options } = harness({
      env: { GITHUB_EVENT_NAME: name },
      event,
      place: { status: 200, answer },
    });
    assert.deepEqual(await main(options), empty, name);
    assert.deepEqual([seen.tokens, seen.posts], [[], []]);
    assert.deepEqual([seen.logs, seen.delays], [[], []]);
    assert.deepEqual(seen.warnings, [
      "CI placement unavailable (event); every route output is empty.",
    ]);
  }
  const { options } = harness({
    inputs: { trusted_events: "merge_group, workflow_run" },
    env: { GITHUB_EVENT_NAME: "merge_group" },
    event,
    place: { status: 200, answer },
  });
  assert.deepEqual(await main(options), {
    route_small: "server",
    route_medium: "hosted",
  });
});

test("a pull request asks only from this repository's own branch, never a fork's, whatever trusted_events lists", async () => {
  const own = harness({
    env: { GITHUB_EVENT_NAME: "pull_request" },
    event: pullRequest(REPOSITORY, false),
    place: { status: 200, answer },
  });
  assert.equal((await main(own.options)).route_small, "server");
  for (const event of [
    pullRequest("someone/widgets", true),
    pullRequest(REPOSITORY, true),
    pullRequest(REPOSITORY, undefined),
    pullRequest(REPOSITORY, false, "acme/gadgets"),
  ]) {
    const { seen, options } = harness({
      inputs: { trusted_events: "pull_request" },
      env: { GITHUB_EVENT_NAME: "pull_request" },
      event,
      place: { status: 200, answer },
    });
    assert.deepEqual(await main(options), empty);
    assert.deepEqual(seen.posts, []);
  }
  // Another repository's event payload, or none, is never trusted.
  assert.equal(
    trustedEvent(
      "push",
      { repository: { full_name: "acme/gadgets" } },
      REPOSITORY,
    ),
    false,
  );
  assert.equal(trustedEvent("push", undefined, REPOSITORY), false);
  assert.equal(
    trustedEvent(
      "pull_request_target",
      pullRequest(REPOSITORY, false),
      REPOSITORY,
      [...TRUSTED_EVENTS, "pull_request_target"],
    ),
    false,
  );
});

const remoteAnswer = (remote) => ({
  routes: {
    ...answer.routes,
    "macos-arm64": remote,
    "linux-arm64": { route: "server", expected_wait_s: 0, reason: "idle" },
  },
});
const remoteJobs = { small: 2, medium: 1, "macos-arm64": 1, "linux-arm64": 1 };

test("a malformed tolerant class drops only that class; without tolerant_classes it empties every route", async () => {
  const tolerant = harness({
    inputs: { jobs: remoteJobs, tolerant_classes: "macos-arm64,linux-arm64" },
    place: { status: 200, answer: remoteAnswer({ route: "queued" }) },
  });
  assert.deepEqual(await main(tolerant.options), {
    route_small: "server",
    route_medium: "hosted",
    "route_macos-arm64": "",
    "route_linux-arm64": "server",
  });
  assert.deepEqual(tolerant.seen.warnings, [
    "CI placement answered a malformed macos-arm64 route; only that route is empty.",
  ]);
  assert.equal(
    writtenOutputs(tolerant.seen.writes.output).reasons,
    JSON.stringify({ small: "idle", medium: "backlog", "linux-arm64": "idle" }),
  );

  const strict = harness({
    inputs: { jobs: remoteJobs },
    place: { status: 200, answer: remoteAnswer({ route: "queued" }) },
  });
  assert.ok(Object.values(await main(strict.options)).every((v) => v === ""));
});

test("a tolerant class cannot rescue a malformed class that is not listed", async () => {
  const { seen, options } = harness({
    inputs: { jobs: remoteJobs, tolerant_classes: "macos-arm64 linux-arm64" },
    place: {
      status: 200,
      answer: {
        routes: {
          ...remoteAnswer({ route: "server", expected_wait_s: 0 }).routes,
          medium: { route: "hosted", expected_wait_s: "soon" },
        },
      },
    },
  });
  assert.ok(Object.values(await main(options)).every((v) => v === ""));
  assert.deepEqual(seen.warnings, [
    "CI placement unavailable (answer); every route output is empty.",
  ]);
});
