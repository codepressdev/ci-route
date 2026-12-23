// ci-route: ask a ci-runners scheduler's /place where each runner class of
// this run should go, and write one `route_<class>` output per class.
//
// The caller gives the job table (class -> how many jobs of that class this
// run will start), the /place URL and the OIDC audience the scheduler expects
// (its config.json `router_oidc.audience`). The client mints an Actions OIDC
// token for that audience, posts the counts with protocol `v: 1`, and writes
// each answered class's route: "server", "hosted", or empty. Any error leaves
// every output empty, so a job keeps whatever routing it has without the
// router, and the step itself never fails. The one exception is a class the
// caller lists in `tolerant_classes` (a flaky remote pool, say): a malformed
// answer for it drops only that class. A request that got no answer, a 429 or a
// 5xx is tried once more after a short random delay.
//
// Node built-ins and fetch only: the Action runs with no install step.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export const PROTOCOL_VERSION = 1;
// The whole call: both attempts (token, /place and its body) and the delay.
export const BUDGET_MS = 15_000;
// The first attempt's share. The scheduler may work on a request for up to 10 s
// and saves its decision per run, attempt and stage, so a second request it
// accepts meanwhile gets that same decision. It starts at 6.5 s at the latest
// and has at least 8.5 s left, past the 10 s at which the first one settles.
export const FIRST_ATTEMPT_MS = 5_000;
export const MAX_ATTEMPTS = 2;
// Always random, so runs that failed together do not ask again together.
export const RETRY_DELAY_MS = Object.freeze({ min: 500, max: 1_500 });
export const MAX_CLASSES = 64;
export const CLASS_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
// The same stage rule as the scheduler's request parsing.
export const STAGE = /^[a-z][a-z0-9-]{0,63}$/;
// Events whose run is the repository's own code. A pull_request counts only
// when its head and base are this repository and the head is not a fork.
export const TRUSTED_EVENTS = Object.freeze([
  "push",
  "schedule",
  "workflow_dispatch",
  "repository_dispatch",
  "pull_request",
]);
// Never trusted, whatever `trusted_events` lists: it runs with the base
// repository's token for a pull request from anywhere, forks included.
export const NEVER_TRUSTED = Object.freeze(["pull_request_target"]);
const EVENT_NAME = /^[a-z][a-z_]{0,63}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** A named configuration or request error. Its message never holds provider text. */
export class RouteError extends Error {
  constructor(message) {
    super(message);
    this.name = "RouteError";
  }
}

/** A request worth one more try: no answer (timeout, network), a 429 or a 5xx. */
class RetryableError extends RouteError {}

const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The job table: a JSON object of class name -> nonnegative integer count. */
export function parseJobs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "")
    throw new RouteError("jobs is required");
  let jobs;
  try {
    jobs = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw new RouteError("jobs must be a JSON object of class counts");
  }
  if (!record(jobs))
    throw new RouteError("jobs must be a JSON object of class counts");
  const entries = Object.entries(jobs);
  if (entries.length > MAX_CLASSES)
    throw new RouteError(`jobs may name at most ${MAX_CLASSES} classes`);
  for (const [kind, count] of entries) {
    if (!CLASS_NAME.test(kind))
      throw new RouteError("jobs names an invalid class");
    if (!Number.isSafeInteger(count) || count < 0)
      throw new RouteError("jobs counts must be nonnegative integers");
  }
  return Object.fromEntries(entries);
}

/** The /place URL: https, or plain http to this machine's loopback only. */
export function parsePlaceUrl(raw) {
  if (!raw) throw new RouteError("place_url is required");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new RouteError("place_url must be an https URL");
  }
  if (url.username || url.password)
    throw new RouteError("place_url must not carry credentials");
  if (
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  )
    return url.href;
  throw new RouteError("place_url must be an https URL");
}

export function parseAudience(raw) {
  if (typeof raw !== "string" || !raw.trim())
    throw new RouteError("audience is required");
  return raw.trim();
}

export function parseStage(raw) {
  if (!raw) return "";
  if (!STAGE.test(raw))
    throw new RouteError("stage must be a lowercase job id");
  return raw;
}

/** Today's trusted events plus any the caller names, by exact name. */
export function parseTrustedEvents(raw) {
  const names = String(raw ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);
  for (const name of names) {
    if (!EVENT_NAME.test(name))
      throw new RouteError("trusted_events names an invalid event");
    if (NEVER_TRUSTED.includes(name))
      throw new RouteError(`trusted_events may not name ${name}`);
  }
  return [...new Set([...TRUSTED_EVENTS, ...names])];
}

/** Whether this run is the repository's own code: never a fork's. */
export function trustedEvent(
  eventName,
  event,
  repository,
  allowed = TRUSTED_EVENTS,
) {
  if (
    typeof repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !record(event) ||
    event.repository?.full_name !== repository ||
    NEVER_TRUSTED.includes(eventName) ||
    !allowed.includes(eventName)
  )
    return false;
  if (eventName !== "pull_request") return true;
  return (
    event.pull_request?.head?.repo?.full_name === repository &&
    event.pull_request?.head?.repo?.fork === false &&
    event.pull_request?.base?.repo?.full_name === repository
  );
}

function readEvent(env, readFile) {
  try {
    return JSON.parse(readFile(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return undefined;
  }
}

/** A class's answer: "server" or "hosted", with a finite wait or null. */
export function validRoute(value) {
  return (
    record(value) &&
    ["server", "hosted"].includes(value.route) &&
    (value.expected_wait_s === null ||
      (typeof value.expected_wait_s === "number" &&
        Number.isFinite(value.expected_wait_s) &&
        value.expected_wait_s >= 0))
  );
}

const POOL_SPEED_NUMBERS = Object.freeze([
  "slowdown_ratio",
  "busy_cores_5m",
  "cpu_cores",
  "active_vcpus",
  "cpu_psi",
  "window_s",
  "sample_age_s",
]);

/** Optional top-level /place pool_speed telemetry. */
export function validPoolSpeed(value) {
  if (!record(value) || typeof value.degraded !== "boolean") return false;
  for (const key of POOL_SPEED_NUMBERS) {
    if (
      !Object.hasOwn(value, key) ||
      value[key] === undefined ||
      value[key] === null
    )
      continue;
    if (typeof value[key] !== "number" || !Number.isFinite(value[key]))
      return false;
  }
  if (
    Object.hasOwn(value, "basis") &&
    value.basis !== undefined &&
    value.basis !== null &&
    typeof value.basis !== "string"
  )
    return false;
  return true;
}

/** Classes whose malformed answer drops only that class (space or comma separated). */
export function parseTolerantClasses(raw) {
  const names = String(raw ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);
  if (names.some((name) => !CLASS_NAME.test(name)))
    throw new RouteError("tolerant_classes names an invalid class");
  return [...new Set(names)];
}

/**
 * The answered routes for the table's classes, the tolerant classes dropped
 * for a malformed answer, and the validated optional top-level `pool_speed`
 * (`null` when absent or malformed). A class the answer leaves out keeps an
 * empty route. A malformed class fails the whole answer unless it is tolerant;
 * a malformed `pool_speed` drops only `poolSpeed` without failing `routes`.
 */
export function parseAnswer(body, classes, tolerant = []) {
  if (!record(body) || !record(body.routes))
    throw new RouteError("malformed placement answer");
  const routes = {};
  const dropped = [];
  for (const kind of classes) {
    if (!Object.hasOwn(body.routes, kind)) continue;
    if (validRoute(body.routes[kind])) routes[kind] = body.routes[kind];
    else if (tolerant.includes(kind)) dropped.push(kind);
    else throw new RouteError("malformed placement answer");
  }
  const hasPoolSpeed =
    Object.hasOwn(body, "pool_speed") && body.pool_speed !== undefined;
  const poolSpeed =
    hasPoolSpeed && validPoolSpeed(body.pool_speed) ? body.pool_speed : null;
  const poolSpeedMalformed = hasPoolSpeed && poolSpeed === null;
  return { routes, dropped, poolSpeed, poolSpeedMalformed };
}

/** The request body /place reads (protocol v1). */
export function placeBody(env, jobs, stage) {
  return {
    v: PROTOCOL_VERSION,
    run_id: env.GITHUB_RUN_ID,
    run_attempt: env.GITHUB_RUN_ATTEMPT,
    workflow: env.GITHUB_WORKFLOW,
    ...(stage ? { stage } : {}),
    counts: jobs,
  };
}

const input = (env, name) => env[`INPUT_${name.toUpperCase()}`] ?? "";

/**
 * One request; a non-200 status throws, retryable only for a 429 or a 5xx.
 * A redirect is never followed: it is read as its own 3xx status.
 */
async function ask(fetchImpl, url, init, onStatus = () => {}) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, redirect: "manual" });
  } catch {
    throw new RetryableError("no answer");
  }
  const { status } = response;
  if (status === 200) return response;
  onStatus(status);
  throw status === 429 || (status >= 500 && status <= 599)
    ? new RetryableError("refused for now")
    : new RouteError("refused");
}

/** A 200's JSON. A body cut off by the timeout or the network is retryable. */
async function readJson(response) {
  try {
    return await response.json();
  } catch (problem) {
    throw problem instanceof SyntaxError
      ? new RouteError("answer is not JSON")
      : new RetryableError("answer was cut off");
  }
}

/** The step summary's line about a retry; empty when one attempt was enough. */
export function attemptSummary({ attempts, answered }) {
  if (attempts < 2) return "";
  return answered
    ? `\nPlacement answered on attempt ${attempts} of ${MAX_ATTEMPTS}.\n`
    : `\nNo placement answer after ${attempts} attempts.\n`;
}

export async function route({
  env = process.env,
  fetchImpl = globalThis.fetch,
  readFile = fs.readFileSync,
  appendFile = fs.appendFileSync,
  warn = (message) => console.log(`::warning title=ci-route::${message}`),
  error = (message) => console.log(`::error title=ci-route::${message}`),
  log = (message) => console.log(message),
  budgetMs = BUDGET_MS,
  firstAttemptMs = FIRST_ATTEMPT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  sleep = (ms) => new Promise((resolve) => setTimer(resolve, ms)),
  random = Math.random,
} = {}) {
  let classes = [];
  let routes = {};
  let poolSpeed = null;
  let attempts = 0;
  let answered = false;
  const timers = [];
  // An abort signal that fires `ms` from now.
  const deadline = (ms) => {
    const controller = new AbortController();
    timers.push(setTimer(() => controller.abort(), ms));
    return controller.signal;
  };
  // A fixed stage name for the warning, never provider text (which may carry
  // request URLs or credentials); only a /place status code is appended.
  let stage = "setup";
  try {
    // Configuration first: each problem is a named error.
    let jobs, placeUrl, audience, placementStage, allowed, tolerant;
    try {
      jobs = parseJobs(input(env, "jobs"));
      classes = Object.keys(jobs);
      placeUrl = parsePlaceUrl(input(env, "place_url"));
      audience = parseAudience(input(env, "audience"));
      placementStage = parseStage(input(env, "stage"));
      allowed = parseTrustedEvents(input(env, "trusted_events"));
      tolerant = parseTolerantClasses(input(env, "tolerant_classes"));
    } catch (problem) {
      if (problem instanceof RouteError) error(problem.message);
      throw problem;
    }
    // Nothing to place: an empty table, or a later stage with no jobs.
    const counts = Object.values(jobs);
    if (!counts.length || (placementStage && counts.every((n) => n === 0)))
      return finish();
    stage = "event";
    if (
      !trustedEvent(
        env.GITHUB_EVENT_NAME,
        readEvent(env, readFile),
        env.GITHUB_REPOSITORY,
        allowed,
      )
    )
      throw new RouteError("untrusted event");
    stage = "oidc";
    if (
      !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
      !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
    )
      throw new RouteError("Actions OIDC unavailable (id-token: write)");
    const tokenUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    tokenUrl.searchParams.set("audience", audience);
    const mintToken = async (signal) => {
      stage = "oidc";
      const minted = await readJson(
        await ask(fetchImpl, tokenUrl, {
          headers: {
            Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
          },
          signal,
        }),
      );
      if (typeof minted?.value !== "string" || !minted.value)
        throw new RouteError("invalid OIDC token response");
      return minted.value;
    };
    const askPlace = async (bearer, signal) => {
      stage = "place";
      const response = await ask(
        fetchImpl,
        placeUrl,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bearer}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(placeBody(env, jobs, placementStage)),
          signal,
        },
        (status) => {
          if (Number.isInteger(status)) stage = `place HTTP ${status}`;
        },
      );
      stage = "answer";
      return parseAnswer(await readJson(response), classes, tolerant);
    };
    const whole = deadline(budgetMs);
    const first = deadline(Math.min(firstAttemptMs, budgetMs));
    let token;
    let answer;
    while (!answered) {
      attempts++;
      const signal = attempts === 1 ? first : whole;
      try {
        token ??= await mintToken(signal);
        answer = await askPlace(token, signal);
        answered = true;
        log(`ci-route: attempt=${attempts} answered`);
      } catch (problem) {
        log(`ci-route: attempt=${attempts} failed (${stage})`);
        if (attempts >= MAX_ATTEMPTS || !(problem instanceof RetryableError))
          throw problem;
        const { min, max } = RETRY_DELAY_MS;
        await sleep(Math.round(min + random() * (max - min)));
      }
    }
    routes = answer.routes;
    poolSpeed = answer.poolSpeed;
    if (answer.dropped.length)
      warn(
        `CI placement answered a malformed ${answer.dropped.join(", ")} route; only that route is empty.`,
      );
    if (answer.poolSpeedMalformed)
      warn("CI placement answered malformed pool_speed; ignoring pool speed.");
  } catch {
    routes = {};
    poolSpeed = null;
    warn(`CI placement unavailable (${stage}); every route output is empty.`);
  } finally {
    for (const timer of timers) clearTimer(timer);
  }
  return finish();

  function finish() {
    const outputs = Object.fromEntries(
      classes.map((kind) => [`route_${kind}`, routes[kind]?.route ?? ""]),
    );
    const reasons = Object.fromEntries(
      classes
        .filter((kind) => typeof routes[kind]?.reason === "string")
        .map((kind) => [kind, routes[kind].reason]),
    );
    const summary =
      "## CI placement\n\n| Class | Route | Expected wait (s) |\n| --- | --- | --- |\n" +
      classes
        .map(
          (kind) =>
            `| ${kind} | ${outputs[`route_${kind}`] || "none"} | ${routes[kind]?.expected_wait_s ?? "—"} |\n`,
        )
        .join("") +
      attemptSummary({ attempts, answered });
    for (const [file, text] of [
      [
        env.GITHUB_OUTPUT,
        Object.entries(outputs)
          .map(([key, value]) => `${key}=${value}\n`)
          .join("") + `reasons=${JSON.stringify(reasons)}\n`,
      ],
      [env.GITHUB_STEP_SUMMARY, classes.length ? summary : ""],
    ]) {
      if (!file || !text) continue;
      try {
        appendFile(file, text, "utf8");
      } catch {
        warn("Could not write the placement outputs or summary.");
      }
    }
    return { outputs, routes, poolSpeed, attempts, answered };
  }
}

export async function main(options = {}) {
  return (await route(options)).outputs;
}

// Run as the Action's entry (`node src/route.mjs`), through any symlink.
const entry = (() => {
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return "";
  }
})();
if (entry === import.meta.url) {
  await main();
  // fetch keeps idle sockets open for the server's keep-alive time; the step
  // is done once stdout is flushed.
  process.stdout.write("", () => process.exit(0));
}
