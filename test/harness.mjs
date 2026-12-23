// Shared test inputs: a trusted push run of acme/widgets with Actions OIDC,
// and a fetch stub that answers the token request and replays one /place reply.
export const REPOSITORY = "acme/widgets";
export const PUSH_EVENT = { repository: { full_name: REPOSITORY } };

export function runEnv(inputs = {}, env = {}) {
  return {
    INPUT_JOBS: JSON.stringify({ small: 2, medium: 1 }),
    INPUT_PLACE_URL: "https://ci.example.com/place",
    INPUT_AUDIENCE: "widgets-ci",
    INPUT_STAGE: "",
    INPUT_TRUSTED_EVENTS: "",
    INPUT_TOLERANT_CLASSES: "",
    ...Object.fromEntries(
      Object.entries(inputs).map(([name, value]) => [
        `INPUT_${name.toUpperCase()}`,
        typeof value === "string" ? value : JSON.stringify(value),
      ]),
    ),
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example.com/token?existing=1",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
    GITHUB_RUN_ID: "41",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_WORKFLOW: "CI",
    GITHUB_EVENT_NAME: "push",
    GITHUB_EVENT_PATH: "event.json",
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_OUTPUT: "output",
    GITHUB_STEP_SUMMARY: "summary",
    ...env,
  };
}

/**
 * Options for main(): `place` is the /place reply ({status, answer},
 * {unreachable: true}, {hangs: true} or {status, invalid_json: true}), or a list
 * of them, one per request (the last one repeats); `event` is the event payload.
 * Records the token URLs, the /place bodies, warnings, errors, log lines, retry
 * delays (which pass at once) and writes.
 */
export function harness({
  inputs,
  env,
  event = PUSH_EVENT,
  place = { status: 200, answer: { routes: {} } },
} = {}) {
  const seen = {
    tokens: [],
    posts: [],
    warnings: [],
    errors: [],
    logs: [],
    delays: [],
    writes: {},
  };
  const replies = [place].flat();
  const options = {
    env: runEnv(inputs, env),
    readFile: (file) => {
      if (file !== "event.json") throw new Error("unexpected read");
      return JSON.stringify(event);
    },
    appendFile: (file, text) => {
      seen.writes[file] = (seen.writes[file] ?? "") + text;
    },
    warn: (message) => seen.warnings.push(message),
    error: (message) => seen.errors.push(message),
    log: (message) => seen.logs.push(message),
    sleep: async (ms) => {
      seen.delays.push(ms);
    },
    fetchImpl: async (url, init = {}) => {
      if (!init.method) {
        seen.tokens.push(String(url));
        return { status: 200, json: async () => ({ value: "oidc-token" }) };
      }
      seen.posts.push({
        url: String(url),
        authorization: init.headers.Authorization,
        body: JSON.parse(init.body),
      });
      const reply = replies[Math.min(seen.posts.length, replies.length) - 1];
      if (reply.unreachable) throw new TypeError("fetch failed");
      if (reply.hangs) return untilAborted(init.signal);
      return {
        status: reply.status,
        json: async () => {
          if (reply.invalid_json) throw new SyntaxError("Unexpected token");
          return reply.answer;
        },
      };
    },
  };
  return { seen, options };
}

/** What a fetch or a body read that never answers does: reject on the abort. */
export const untilAborted = (signal) =>
  new Promise((_, reject) => {
    const abort = () => reject(new DOMException("aborted", "AbortError"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort);
  });

/** The route_<class> outputs written to GITHUB_OUTPUT, and reasons. */
export function writtenOutputs(text = "") {
  return Object.fromEntries(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  );
}
