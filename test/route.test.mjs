import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUDGET_MS,
  PROTOCOL_VERSION,
  TRUSTED_EVENTS,
  main,
  parseAnswer,
  parsePlaceUrl,
  route,
  trustedEvent,
  validPoolSpeed,
} from "../src/route.mjs";
import { REPOSITORY, harness, writtenOutputs } from "./harness.mjs";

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
  assert.match(seen.writes.summary, /\| medium \| hosted \| 900 \|/);
  assert.deepEqual([seen.warnings, seen.errors], [[], []]);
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
  assert.deepEqual(seen.warnings, [
    "CI placement unavailable (oidc); every route output is empty.",
  ]);
});

test("one budget aborts a /place call that never answers", async () => {
  const { seen, options } = harness();
  let fire;
  options.setTimer = (callback, ms) => {
    assert.equal(ms, BUDGET_MS);
    fire = callback;
    return 7;
  };
  let cleared;
  options.clearTimer = (id) => (cleared = id);
  const token = options.fetchImpl;
  options.fetchImpl = (url, init) =>
    init.method
      ? new Promise((_, reject) => {
          init.signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
          fire();
        })
      : token(url, init);
  assert.deepEqual(await main(options), empty);
  assert.equal(cleared, 7);
  assert.deepEqual(seen.warnings, [
    "CI placement unavailable (place); every route output is empty.",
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
