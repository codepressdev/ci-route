# ci-route

> **This repository is a mirror.** ci-route is developed in CodePress's
> monorepo and synced here, one commit per upstream change. Issues and pull
> requests are welcome: a maintainer ports an accepted pull request upstream,
> and the next sync brings it here. See [CONTRIBUTING.md](./CONTRIBUTING.md).
> Licensed under [Apache-2.0](./LICENSE); [NOTICE](./NOTICE) covers its
> third-party notices.

> **Work in progress, not used by our CI yet.** Our workflows still use the live `.github/actions/ci-route` and `scripts/ci-route-run.mjs`. This package moves in only at the switchover.

A GitHub Action that asks a [ci-runners](https://github.com/codepressdev/ci-runners/blob/main/README.md) scheduler where each runner class of a run should go: to its self-hosted runners (`server`) or to hosted runners (`hosted`). You give it a job table: how many jobs of each class the run will start. It writes one `route_<class>` output per class, and your jobs' `runs-on` reads them.

The Action is plain Node.js (`node24`) with **no runtime dependencies**: `src/route.mjs` uses only Node built-ins and `fetch`. Nothing is bundled and nothing is installed when it runs.

## Usage

```yaml
jobs:
  route:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # required: /place is signed with an Actions OIDC token
    outputs:
      small: ${{ steps.route.outputs.route_small }}
      medium: ${{ steps.route.outputs.route_medium }}
    steps:
      - id: route
        uses: acme/ci-route@<sha>
        with:
          jobs: '{"small": 4, "medium": 1}'
          place_url: https://ci.example.com/place
          audience: widgets-ci

  test:
    needs: route
    runs-on: ${{ needs.route.outputs.small == 'hosted' && 'ubuntu-latest' || fromJSON(vars.RUNNER_LINUX_SMALL || '"ubuntu-latest"') }}

  build:
    needs: route
    runs-on: ${{ needs.route.outputs.medium == 'hosted' && 'ubuntu-latest' || fromJSON(vars.RUNNER_LINUX_MEDIUM || '"ubuntu-latest"') }}
```

`RUNNER_LINUX_SMALL` and `RUNNER_LINUX_MEDIUM` are the route variables the ci-runners route guard sets to each class's self-hosted labels while the host is healthy and unsets when it is not, so `server`, or an empty route, follows the variable and `hosted` always goes to the hosted label. ci-runners' `docs/router-action.md` and `docs/hosted-fallback.md` explain them.

**The calling job needs `permissions: id-token: write`.** Without it every output is empty.

## Inputs

| Input              | Required | What it is                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `jobs`             | yes      | The job table, a JSON object of runner class → job count, e.g. `{"small": 4, "medium": 1}`. Class names are lowercase letters, digits and `-`. Each class gets a `route_<class>` output.                                                                                                                                                                           |
| `place_url`        | yes      | The scheduler's `/place` URL. Must be `https`. Plain `http` is accepted only for `127.0.0.1`, `::1` and `localhost`.                                                                                                                                                                                                                                               |
| `audience`         | yes      | The OIDC audience the scheduler accepts. Set it to the value of `router_oidc.audience` in the scheduler's `config.json`. The scheduler has no built-in audience: it answers 401 to any other audience, and to every request when `router_oidc.audience` is unset.                                                                                                  |
| `stage`            | no       | A name for a later placement call in the same run (a lowercase job id, e.g. `e2e-route`), so that call gets its own decision instead of repeating the run's first one. Leave it empty for the first call. A staged call whose counts are all zero asks for nothing.                                                                                                |
| `trusted_events`   | no       | Event names whose runs may ask, added to the default list by exact name (space- or comma-separated). The default is `push schedule workflow_dispatch repository_dispatch pull_request`. A `pull_request` is trusted only when its head and base are this repository and the head is not a fork. `pull_request_target` is never trusted, and naming it is an error. |
| `tolerant_classes` | no       | Classes whose malformed answer empties only that class's route, for example a remote pool's classes (`macos-arm64 linux-arm64`). Empty by default: a malformed answer for any class empties every route. A listed class never rescues a malformed class that is not listed.                                                                                        |

## Outputs

- `route_<class>`, for each class in `jobs`: `server`, `hosted`, or empty. An empty route means the job should keep the routing it uses without the router.
- `reasons`: a JSON object with the scheduler's reason for each answered class, e.g. `{"small":"idle"}`. It is `{}` when placement is unavailable.

Before the step finishes it also writes a table of classes, routes and expected waits to the step summary, and says there when it needed a second attempt.

## When outputs are empty

The step never fails. Every output is empty, and the log says why with a warning (or an error annotation for configuration), when:

- an input is missing or invalid (`place_url is required`, `audience is required`, `jobs must be a JSON object of class counts`, …);
- the event is not trusted (a fork's pull request, `merge_group` unless listed, …);
- the job has no `id-token: write`;
- the token request or `/place` still fails after the [retry](#retry), or answers anything but 200, 429 or a 5xx;
- the answer is not JSON, has no `routes` object, or gives a class outside `tolerant_classes` a route other than `server`/`hosted` with a finite, non-negative `expected_wait_s` (or `null`).

Warnings name only a fixed stage and a status code, never server text or tokens.

## Retry

The token request and `/place` share one retry. It follows a timeout, a network error, a 429 or a 5xx, after a random delay of 0.5 to 1.5 seconds, and uses the token again when there is one. Any other status, a malformed answer, an untrusted event and invalid configuration are not retried.

The whole call takes at most 15 seconds. The first attempt gets 5 of them and the second gets the rest, at least 8.5. The scheduler works on one request for up to 10 seconds and saves its decision per run, attempt and stage, so a second request that arrives while the first is still in progress gets the same decision and reserves nothing more. The exception is a scheduler that is still reloading its signing keys: it answers the second request 401, which is not retried, so every output is empty.

The log has one line per attempt: `ci-route: attempt=1 answered`, or `ci-route: attempt=1 failed (<stage>)`. Only the final failure is a warning.

## Protocol

The Action posts `{"v": 1, "run_id", "run_attempt", "workflow", "stage"?, "counts": {class: n}}` with `Authorization: Bearer <OIDC token>`. The scheduler answers `{"routes": {class: {"route", "expected_wait_s", "reason"}}}`. Schedulers also accept a request without `v` as version 1, so older clients keep working.

## Tests

```sh
pnpm test
```

Tests run with `node --test` over `test/*.test.mjs`, after the leak gate:

- `route.test.mjs`: the client's rules.
- `action.test.mjs`: copies this folder alone to a temporary directory and runs the Action there the way a runner does.
- `equivalence.test.mjs`: replays `test/fixtures/live-routes.json`, the calls the router client this package replaces made in its own tests. It checks that each recorded job table gets the same counts posted and the same routes written.
- `scheduler.test.mjs`: runs this client against the scheduler's own request parsing and placement code. It needs Python 3.10+ as `python3` and `../ci-runners` beside this package, and is skipped without them.
