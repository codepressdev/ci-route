// This client against the ci-runners scheduler's own /place code: the real
// placement.validate_request and PlacementRouter, in one stdlib-Python child.
// No network or server. Needs Python 3.10+ as python3, and the runtime package
// beside this one (the monorepo); a checkout of this package alone skips it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/route.mjs";
import { harness } from "./harness.mjs";

const runtime = new URL("../../ci-runners/linux/placement.py", import.meta.url);
const skip = fs.existsSync(runtime)
  ? false
  : "the ci-runners package is not beside this one";

let child;
let lines;
async function scheduler(line) {
  if (!child) {
    child = spawn(
      "python3",
      [fileURLToPath(new URL("./scheduler-stub.py", import.meta.url))],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    lines = readline
      .createInterface({ input: child.stdout })
      [Symbol.asyncIterator]();
  }
  child.stdin.write(`${JSON.stringify(line)}\n`);
  const { value, done } = await lines.next();
  assert.ok(!done, "scheduler stub exited");
  return JSON.parse(value);
}
after(() => child?.kill());

async function place(inputs, headroom, runId) {
  const posts = [];
  const { options } = harness({ inputs, env: { GITHUB_RUN_ID: runId } });
  const token = options.fetchImpl;
  options.fetchImpl = async (url, init) => {
    if (!init.method) return token(url, init);
    const body = JSON.parse(init.body);
    posts.push(body);
    const { status, body: answer } = await scheduler({ body, headroom });
    return { status, json: async () => answer };
  };
  return { outputs: await main(options), posts };
}

test(
  "the scheduler accepts the v1 request and its routes become the outputs",
  { skip },
  async () => {
    await scheduler({ reset: true });
    const idle = await place(
      { jobs: { small: 2, medium: 1, large: 0 } },
      { small: 4, medium: 2 },
      "11",
    );
    assert.equal(idle.posts[0].v, 1);
    assert.deepEqual(idle.outputs, {
      route_small: "server",
      route_medium: "server",
      // A class with no jobs gets no answer, so its route stays empty.
      route_large: "",
    });
    const busy = await place({ jobs: { small: 0, medium: 40 } }, {}, "12");
    assert.equal(busy.outputs.route_medium, "hosted");
  },
);

test(
  "a later stage gets its own decision in the same run",
  { skip },
  async () => {
    await scheduler({ reset: true });
    const entry = await place({ jobs: { medium: 1 } }, { medium: 2 }, "21");
    const later = await place(
      { jobs: { medium: 30 }, stage: "e2e-route" },
      {},
      "21",
    );
    assert.equal(later.posts[0].stage, "e2e-route");
    assert.equal(entry.outputs.route_medium, "server");
    assert.equal(later.outputs.route_medium, "hosted");
  },
);

test(
  "a class the scheduler does not know is refused, so every route stays empty",
  { skip },
  async () => {
    const { outputs } = await place(
      { jobs: { small: 1, gpu: 1 } },
      { small: 4 },
      "31",
    );
    assert.deepEqual(outputs, { route_small: "", route_gpu: "" });
  },
);
