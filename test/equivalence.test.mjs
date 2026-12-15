// The router client this package replaces, re-expressed as job tables: each
// recorded call's posted counts become `jobs`, a stub /place replays the reply
// that call got, and this client must post the same counts and write the same
// route_<class> outputs. A switchover overlay reuses test/fixtures/live-routes.json
// to check that it builds the same `jobs` from the same `inputs`.
//
// The client runs every case as a trusted push: which events may ask is this
// client's own rule (route.test.mjs), not part of the table -> route mapping.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { main, parseAnswer, validRoute } from "../src/route.mjs";
import { harness } from "./harness.mjs";

const fixture = JSON.parse(
  fs.readFileSync(new URL("./fixtures/live-routes.json", import.meta.url)),
);
const posted = fixture.cases.filter((c) => c.jobs);

async function replay(c, tolerant) {
  const { seen, options } = harness({
    inputs: {
      jobs: c.jobs,
      stage: c.inputs.stage,
      tolerant_classes: tolerant.join(" "),
    },
    place: c.place,
  });
  return { outputs: await main(options), seen };
}

test("the fixture holds every recorded call, most of them answered by /place", () => {
  assert.equal(fixture.cases.length, 141);
  assert.equal(posted.length, 117);
  assert.deepEqual(fixture.tolerant_classes, ["macos-arm64", "linux-arm64"]);
  assert.ok(posted.filter((c) => c.place.status === 200).length >= 60);
});

test("each recorded job table posts the same counts and writes the same routes", async () => {
  for (const c of posted) {
    const { outputs, seen } = await replay(c, fixture.tolerant_classes);
    const name = `${c.source.test} ${JSON.stringify(c.jobs)}`;
    assert.equal(seen.posts.length, 1, name);
    assert.deepEqual(seen.posts[0].body.counts, c.jobs, name);
    assert.equal(seen.posts[0].body.v, 1, name);
    assert.equal(seen.posts[0].body.stage ?? "", c.inputs.stage, name);
    for (const [key, route] of Object.entries(c.routes))
      assert.equal(outputs[key] ?? "", route, `${name} ${key}`);
    for (const key of Object.keys(outputs))
      assert.equal(outputs[key], c.routes[key] ?? "", `${name} ${key}`);
  }
});

test("a call that asked nothing wrote no route", () => {
  for (const c of fixture.cases.filter((c) => !c.jobs))
    assert.ok(
      Object.values(c.routes).every((route) => route === ""),
      c.source.test,
    );
});

// The recorded answers in which only a remote class is malformed: the old
// client kept every other class there.
const remoteMalformed = posted.filter((c) => {
  if (c.place.status !== 200 || !c.place.answer?.routes) return false;
  const bad = Object.keys(c.jobs).filter(
    (kind) =>
      Object.hasOwn(c.place.answer.routes, kind) &&
      !validRoute(c.place.answer.routes[kind]),
  );
  return (
    bad.length > 0 && bad.every((k) => fixture.tolerant_classes.includes(k))
  );
});

test("without tolerant_classes, the six malformed-remote answers empty every route", async () => {
  assert.equal(remoteMalformed.length, 6);
  for (const c of remoteMalformed) {
    assert.ok(
      Object.values(c.routes).some(Boolean),
      "the old client kept some",
    );
    const { outputs } = await replay(c, []);
    assert.ok(
      Object.values(outputs).every((route) => route === ""),
      c.source.test,
    );
    assert.throws(() => parseAnswer(c.place.answer, Object.keys(c.jobs)));
  }
});
