# sbx

sbx starts a disposable development instance of the app in a local directory.
It reads the runtime files the directory already holds and compiles them into a
plan. It runs the plan only after you approve it. Each run gets its own loopback
ports, data and lifetime, and a journal that cleanup follows.

sbx can discover, validate, explain, approve, run and reconcile journaled
instances. Its configuration schemas are still `v1alpha1` and `v1alpha2`, so
file formats and stored state may change between 0.x releases. The npm package
is `@ryanhelms/sbx` and the command is `sbx`. The package is not published to an
npm registry. It ships as a tarball on a GitHub Release. sbx is licensed under
[Apache-2.0](#license).

[SPEC.md](SPEC.md) is the normative specification. This file is the user guide
and the reference.

## Contents

- [Requirements and install](#requirements-and-install)
  - [Build and install the tarball](#build-and-install-the-tarball)
- [Quick start](#quick-start)
- [Examples](#examples)
- [Concepts](#concepts)
  - [Ports and providers](#ports-and-providers)
  - [The plan](#the-plan)
  - [Trust](#trust)
  - [Runs](#runs)
- [Configuration](#configuration)
  - [Overlay reference](#overlay-reference)
  - [Overlay decisions](#overlay-decisions)
  - [The default Compose plan](#the-default-compose-plan)
  - [Recipes](#recipes)
  - [`sandbox/v1alpha2`](#sandboxv1alpha2)
  - [Mounting the tree into a container](#mounting-the-tree-into-a-container)
  - [Engine options](#engine-options)
  - [Jobs and builds](#jobs-and-builds)
  - [Loopback gateway, routes and TLS](#loopback-gateway-routes-and-tls)
  - [Checks](#checks)
  - [Fixture outputs](#fixture-outputs)
  - [Environment that sbx sets](#environment-that-sbx-sets)
  - [Writing the overlay in CUE, Jsonnet or Pkl](#writing-the-overlay-in-cue-jsonnet-or-pkl)
  - [Settings files and precedence](#settings-files-and-precedence)
- [Commands reference](#commands-reference)
  - [`inventory`, `validate` and `plan`](#inventory-validate-and-plan)
  - [`doctor`](#doctor)
  - [`init`](#init)
  - [`trust`](#trust-1)
  - [`up`, `ls`, `check`, `logs` and `logins`](#up-ls-check-logs-and-logins)
  - [Lifetimes and background runs](#lifetimes-and-background-runs)
  - [`status`](#status)
  - [`exec`](#exec)
  - [`image pull`](#image-pull)
  - [`machine`](#machine)
  - [`logs --follow`](#logs---follow)
  - [`down` and `gc`](#down-and-gc)
  - [`recipes`, `providers`, `config`, `detect` and `plugin`](#recipes-providers-config-detect-and-plugin)
- [Engines](#engines)
  - [Docker](#docker)
  - [Podman](#podman)
  - [Apple's container](#apples-container)
  - [Kubernetes](#kubernetes)
  - [Native](#native)
- [Detection](#detection)
  - [Detecting facts from repo files](#detecting-facts-from-repo-files)
  - [Drafting an overlay from detected facts](#drafting-an-overlay-from-detected-facts)
  - [Suggestions from an agent](#suggestions-from-an-agent)
  - [Post-processing command results with `--acp`](#post-processing-command-results-with---acp)
  - [Harness SPI integrations](#harness-spi-integrations)
- [Plug-ins](#plug-ins)
  - [Plug-in kinds](#plug-in-kinds)
  - [Writing a reader](#writing-a-reader)
  - [The protocol](#the-protocol)
  - [Installing and using a plug-in](#installing-and-using-a-plug-in)
  - [The conformance gate](#the-conformance-gate)
  - [Image sources](#image-sources)
  - [The reference plug-in](#the-reference-plug-in)
  - [Plug-ins and trust](#plug-ins-and-trust)
- [Seeding](#seeding)
  - [Postgres and test logins](#postgres-and-test-logins)
  - [Seed MySQL, MariaDB or SQLite](#seed-mysql-mariadb-or-sqlite)
- [The safety model](#the-safety-model)
- [Known limits](#known-limits)
  - [Not built](#not-built)
- [Codes reference](#codes-reference)
  - [General codes](#general-codes)
  - [Source and plan codes](#source-and-plan-codes)
  - [Settings and provider codes](#settings-and-provider-codes)
  - [Frontend codes](#frontend-codes)
  - [Detection codes](#detection-codes)
  - [Trust codes](#trust-codes)
  - [Run and engine codes](#run-and-engine-codes)
  - [Check codes](#check-codes)
  - [Seed codes](#seed-codes)
  - [Plug-in codes](#plug-in-codes)
- [Development](#development)
  - [Plugin Forge checks](#plugin-forge-checks)
  - [Gated tests](#gated-tests)
  - [Conformance](#conformance)
  - [Packaging](#packaging)
  - [Signed releases](#signed-releases)
- [License](#license)

## Requirements and install

| Need | Detail |
| --- | --- |
| Node.js | 24.x. `doctor` reports `NODE_UNSUPPORTED` for another version. |
| Operating system | macOS or Linux. Native workloads and the stores need POSIX process groups, ownership and permissions. Windows is not supported. |
| A container engine | Only for container workloads: Docker Engine 28 or newer on Linux, Docker Desktop with Engine 28 or newer on macOS, Podman 6.2 or newer on Linux, Apple's `container` 1.8 or newer on a Mac with Apple silicon, or a local Kubernetes cluster. See [Engines](#engines). |
| Images | Already on the engine. A run never pulls. [`image pull`](#image-pull) gets one approved image. |
| Optional tools | `cue`, `jsonnet` or `pkl` for a [frontend](#writing-the-overlay-in-cue-jsonnet-or-pkl). `kubectl` for Kubernetes. An Agent Client Protocol agent for `--suggest`. |

### Build and install the tarball

Use Node.js 24. With the locked dependencies installed in the product checkout,
run the packaging command from that checkout.

```sh
npm ci --ignore-scripts
npm ci --prefix tools --ignore-scripts
node scripts/package-alpha.mts "$release_dir"
```

The command writes the versioned tarball, its `.sha256` sidecar and
`installation.json` to the chosen release directory after verifying the exact
tarball. The tarball takes npm's name for a scoped package:
`ryanhelms-sbx-<version>.tgz`. The record gives the host and Node version, offline install output,
and smoke test exits. The smoke test runs against a plain directory and a
separate fixture with linked-worktree metadata. The command expects the three
output filenames to be available and exits on a collision.

Install the tarball into a local prefix. The bundled dependencies keep this
installation offline even with an empty npm cache.

```sh
scratch="$(mktemp -d)"
mkdir "$scratch/home" "$scratch/prefix"
HOME="$scratch/home" npm install --offline --ignore-scripts --no-audit --no-fund \
  --global=false --no-save --no-package-lock --prefix "$scratch/prefix" \
  --cache "$scratch/cache" --userconfig "$scratch/user.npmrc" \
  --globalconfig "$scratch/global.npmrc" "$release_dir/ryanhelms-sbx-0.2.0-alpha.2.tgz"
"$scratch/prefix/node_modules/.bin/sbx" --help
```

The package installs to `node_modules/@ryanhelms/sbx` and its command is `sbx`.
To put `sbx` on your `PATH`, install the tarball globally. Either give npm the
file, or give it the URL of the asset on the GitHub Release.

```sh
npm install -g ./ryanhelms-sbx-0.1.0.tgz
npm install -g https://github.com/Helms-AI/sbx/releases/download/v0.1.0/ryanhelms-sbx-0.1.0.tgz
```

These commands install the latest full release. This README also covers commands
that so far ship only in the `0.2.0-alpha.2` pre-release: `watch --all`,
`watch --usage`, `capabilities`, `up --ttl`, `up --detach`, `extend`,
`logs --follow`, `exec`, `image pull`, `machine`, `approver` and
`trust enroll --approval`. To try them, install the pre-release instead:

```sh
npm install -g https://github.com/Helms-AI/sbx/releases/download/v0.2.0-alpha.2/ryanhelms-sbx-0.2.0-alpha.2.tgz
```

`@ryanhelms/sbx` is not on an npm registry, so `npm install @ryanhelms/sbx`
does not work. See [Packaging](#packaging).

### Settings compatibility across releases

Alpha.0 through alpha.3, 0.1.0, 0.2.0-alpha.1 and 0.2.0-alpha.2 read `sbx.config/v1alpha1`. Alpha.0 rejects the
`spi`, `ai.default` and `ai.harnesses` fields with `INVALID_SETTINGS`.
If the checkout accepts a config that the installed command rejects, check
which executable your shell selects with `command -v sbx`. Alpha.0 predates
the version flag. For a managed installation, run the following from this
checkout to upgrade the shim and check the installed command.

```sh
node scripts/ensure-sbx.mts --expected-version 0.2.0-alpha.2 --no-shell-rc
sbx --version
sbx providers ls
```

For an npm installation, use a tarball above. Alpha.1 and later releases
accept these settings without editing the config. Alpha.2 introduced persistent
Docker volumes and the zero-port Docker startup fix.

Since alpha.3, a source checkout uses `bin/sbx.ts`. Update scripts that invoke
`node bin/sbx.js` directly from the checkout. The release tarball still ships
compiled `bin/sbx.js` and exposes the same `sbx` command.

To repeat the offline comparison of alpha.0 and alpha.1, place their tarballs
and matching `.sha256` files in one directory. Run
`SBX_TEST_RELEASE_DIR="$release_dir" node --test test/settings-upgrade.test.mts`.
The test pins the release digests and upgrades only a temporary home.

## Quick start

From a checkout, install the locked dependencies and look at two fixtures. These
commands start nothing and need no engine.

```sh
npm ci --ignore-scripts
./bin/sbx.ts inventory --tree test/fixtures/kiln        # what the Compose file declares
./bin/sbx.ts plan --explain --tree test/fixtures/kiln   # the plan, with every decision explained
./bin/sbx.ts validate --tree test/fixtures/sundial      # compile, then check the bound providers
./bin/sbx.ts doctor --tree test/fixtures/sundial        # Node, platform and engine prerequisites
```

To run a plan, approve it first. `trust enroll` needs a terminal, because a
person must paste the review ID. The sundial fixture runs two native Node.js
programs, so the grant must name the directory that holds `node`.

```sh
mkdir -m 700 "$HOME/.sbx-grants"
tools="$(dirname "$(node -p process.execPath)")"                          # the real directory of node
./bin/sbx.ts trust review --tree test/fixtures/sundial --exec-dir "$tools"   # capabilities and a review ID
./bin/sbx.ts trust enroll --tree test/fixtures/sundial --exec-dir "$tools"   # paste the review ID
./bin/sbx.ts up --tree test/fixtures/sundial                                 # stays in the foreground
```

In a second terminal:

```sh
./bin/sbx.ts status --tree test/fixtures/sundial
./bin/sbx.ts down --tree test/fixtures/sundial
```

An installed `sbx` takes the same arguments. The rest of this file writes `sbx`.
For a repo with no Compose file, start with [`sbx init --detect`](#drafting-an-overlay-from-detected-facts).
For container workloads, set up an [engine](#engines) first.

## Examples

[`examples/`](examples/README.md) holds ten small sandboxes, one directory each: a Compose app with no
overlay, a native overlay, Postgres seeding, gateway routes and checks, Podman and Kubernetes profiles, a
detected repo, CUE and Jsonnet overlays, a repo recipe and a reader plug-in. Each has a README with the
commands to run and what they print. `validate` and `plan` work on all of them with no container engine. The
examples are in the repo and not in the npm package.

```sh
./bin/sbx.ts plan --explain --tree examples/01-compose-postgres-redis
```

## Concepts

### Ports and providers

See the [extension guide](EXTENDING.md) for implementation paths, protocol boundaries and recovery guarantees.

A **port** is one job that sbx hands to a replaceable part. A **provider** is one
implementation of a port, named by its `type`. Each port has a registry, a
written contract beside the registry and one conformance suite. A provider is
selectable only after it passes that suite. The core looks a provider up by type
and never names a tool itself.

| Port | Built-in providers | Bindable in settings | Plug-in kind | Conformance suite | What a provider does |
| --- | --- | --- | --- | --- | --- |
| `runtime` | `docker`, `podman`, `apple`, `kubernetes` | Yes: `bindings.runtime`, or `--docker-socket` | `runtime` | `test/conformance/runtime.ts` | Creates, starts, watches and removes the container workloads of a run. One engine for each run. |
| `processes` | `native` | Yes: `bindings.processes` | None | `test/conformance/runtime.ts`, with `workloads: 'native'` | Starts, watches and stops native programs. It is the runtime port for native workloads. |
| `source reader` | `compose`, `overlay` | No. The overlay's `source.kind` selects it. | `reader` | `test/conformance/source.ts` | Turns repo files into inventory rows. |
| `recipe` | `builtin`, `repo` | No. Every source is asked. | `recipe-pack` | `test/conformance/recipes.ts` | Supplies safe defaults for known images. |
| `seeder` | `postgres`, `mysql`, `sqlite` | No. `seed.seeder` on a job or a recipe selects it. | `seeder` | `test/conformance/seeder.ts` | Fills an empty database with generated rows. |
| `evidence` | `linux`, `darwin` | Yes: `bindings.evidence`, by type name | `evidence` | `test/conformance/evidence.ts` | Proves that a listener belongs to the run. |
| `image source` | `preloaded` | No. `imageSource` on a container selects it. | `image` | `test/conformance/images.ts` | Resolves an image reference to the exact ID on the engine. `preloaded` never pulls and never builds. |
| `secret source` | `generated` | No | None | `test/conformance/secrets.ts` | Makes the random test values and test logins of one run. |
| `check runner` | `http`, `command` | No. `runner` on an HTTP check selects a plug-in. | `check` | `test/conformance/checks.ts` | Runs one declared check and answers pass or fail with a code. |
| `store` | `local-files` | No | None | `test/conformance/store.ts` | Keeps run records, locks, private files and grants in private directories. |
| `agent` | `none`, `acp`, `spi` | Yes: `ai.agent` / `ai.harnesses`, in machine or private settings only | None | None. `test/agent.test.mts` and `test/acp-enhance.test.mts` cover it. | Asks an AI agent for suggested facts or schema-validated `--acp` output filtering. Optional and off by default. See [Suggestions from an agent](#suggestions-from-an-agent). |

`sbx providers ls` prints the first ten rows with their registered types. It
marks the three ports that settings bind with `configurable: true`. It does not
list the agent port. Three more registries follow the same pattern and are not
ports: the commands, the detectors and the configuration frontends.

A runtime provider lists its **capabilities**. `validate` fails with
`PROVIDER_CAPABILITY` when the plan needs one that the bound provider lacks.

| Capability | Meaning | `docker` | `podman` | `apple` | `kubernetes` | `native` |
| --- | --- | --- | --- | --- | --- | --- |
| `containers`, `networks`, `volumes`, `images` | Runs container workloads on a private run network, with run volumes, from local images. | Yes | Yes | Yes | Yes | No |
| `publish` | The engine publishes an endpoint on `127.0.0.1`. | Yes | Yes | Yes | No | No |
| `forward` | sbx opens each TCP endpoint itself, with a forwarding process it owns. Stands in for `publish` when every endpoint is TCP. | No | No | No | Yes | No |
| `scoped-volumes` | A volume lives inside the run network's boundary. | No | No | Yes | Yes | No |
| `exec` | Runs a command in a workload. Seed jobs need it. | Yes | Yes | Yes | Yes | No |
| `state`, `logs` | Reports workload state and health, and reads recent output. | Yes | Yes | Yes | Yes | No |
| `find` | Looks up objects by ownership marks, only to settle a create with no reply. | Yes | Yes | Yes | Yes | No |
| `mount` | Mounts one tree directory read-only. See [Mounting the tree](#mounting-the-tree-into-a-container). | Yes | No | No | No | No |
| `shared-vm` | Runs all containers of a run in one virtual machine. See [Apple's container](#apples-container). | No | No | Yes | No | No |
| `vm-per-container` | Runs each container in a virtual machine of its own. | No | No | Yes | No | No |
| `processes` | Runs native programs in a supervised process group. | No | No | No | No | Yes |

Pulling and building an image are capabilities an image source must list: `pull`
and `build`. No built-in source lists either, so images must already be on the
engine. A plan that names a build shows a `build` row in `trust review`, and a
run still refuses it. An [image plug-in](#image-sources) can list them.

### The plan

Every command that runs or checks anything first compiles a **plan** from the
source files and the overlay. `validate`, `plan`, `trust` and `up` use the same
compiler, and it starts nothing.

`--tree` selects the exact root and defaults to the current directory.
Use `--compose <file>` to choose one Compose file in the tree. Discovery rejects
ambiguous root files and automatic override stacking. Git metadata comes from the
primary or linked-worktree layout. An unavailable revision is reported as `null`.

The compiler reads `sandbox.yaml` from the selected tree when present, or
`.sbx/sandbox.yaml` when the root has none.
`--config <file>` explicitly selects a YAML or JSON overlay, or a frontend file. Relative command-line
paths for `--config` resolve against the tree. Paths declared inside the overlay
are tree-relative and checked again after symlink resolution. Use
`--profile <name>` to select a known profile. Workload and environment coverage
includes inactive and excluded workloads.

The plan format is published at [`schema/plan-v1.json`](schema/plan-v1.json).
The schema covers the plan the compiler returns and the redacted report that
`plan` and `validate` print. Every plan field is listed there, so a tool that
reads the JSON can check it first.

### Trust

Nothing runs before a person approves it. `trust review` compiles the plan and
prints every capability it asks for, with a review ID. `trust enroll` stores a
**grant** for the checkout family in the grant store, outside the checkout.
`trust check` and `up` compile the plan again and compare it with the grant. A
capability outside the grant stops the command with a `TRUST_` code and exit 2.
The commands are in [`trust`](#trust-1). The codes are in
[Trust codes](#trust-codes).

A review lists these capability kinds: `lifetime`, `network`, `alias`,
`publication`, `endpoint`, `listener`, `route`, `image`, `imageSource`, `build`,
`mount`, `path`, `input`, `executable`, `command`, `environment`, `output`,
`probe`, `job`, `seed`, `identity`, `check`, `engineOptions`, `frontend` and
`plugin`.

Inspect the capability summary and the selected manifest and profile before
entering the review ID at the enrollment prompt. Enrollment recompiles the plan
and requires the current review ID. Repeating enrollment replaces the grant for
that family with the newly reviewed scope. A host app that a person registered can
[approve with a signature](#signed-approval) instead. Revocation asks for confirmation and
works even if the manifest has become invalid.

Omit `--linked-root` for a plain directory or a Git enrollment limited to the
primary checkout. Repeat it to allow multiple roots. A linked worktree must be
registered in the same Git common directory and land under one of those roots,
including worktrees created after enrollment. A plain-directory grant covers its
canonical directory identity.

`--exec-dir` identifies trusted directories to search for host executables,
in the order supplied. Supply it for native services, jobs, host argv probes
and checks, or certificate providers. Pass checkout scripts as arguments to a
pinned host interpreter. The grant pins the resolved executable path, file
identity, and SHA-256. It also records the installed package digest, the
launcher identity, and the Node binary's identity and version. Changes to the
installed sources, schema, package metadata, documentation or bundled
dependencies require a new review. Enroll again after upgrading from an earlier
launcher. Routine edits to checkout files can use the existing grant.
Changes to reviewed capabilities such as images, mounts, command arguments,
typed input values, or writable paths require review when they leave its scope.
Image scope uses exact reference strings. Use a digest reference when approval
must select immutable image content.

The grant also records the provider behind each port the plan uses: `runtime`
for containers and `processes` for native programs. It records the provider's
type and version. A built-in provider has the package version. `trust review`
lists them under `providers`, with the instance this machine resolved:

```json
"providers": {
  "runtime": { "type": "docker", "version": "0.2.0-alpha.2", "instance": "docker-local" },
  "processes": { "type": "native", "version": "0.2.0-alpha.2", "instance": "native" }
}
```

`up` and `trust check` fail with `TRUST_PROVIDER` when the resolved type or
version differs from the grant. Review and enroll again to accept it. The
instance name and its socket path are facts about one machine. They are shown
and not pinned, so the same grant fits a machine that names its engine
differently. The trust commands resolve providers from the settings files and
`--profile`. A grant made before providers were recorded has no `providers`
field. It stands for the built-in `docker` and `native` types. New reviews of
an unchanged plan get a new review ID, because the grant now holds this field.

### Runs

A **run** is one started instance of a plan. `up` supervises it in the
foreground. A **workload** is one service or job of the run. A run has an opaque
ID, a generation and one of seven states:

| State | Meaning |
| --- | --- |
| `starting` | Resources, jobs and workloads are starting. |
| `ready` | Every required endpoint, container and build has current evidence. |
| `degraded` | A resource is missing, a build failed or is running, or a listener is absent or foreign. |
| `unknown` | The evidence is stale or can't be read. |
| `stopping` | Cleanup has begun. A run stays here until cleanup finishes. |
| `stopped` | Cleanup finished. The run never changes again. |
| `failed` | Startup or the run failed. It can only be cleaned up. |

A run changes state only along one table of allowed moves. Cleanup can begin
from every state except `stopped`.

#### Journal and intents

Each object is made in two steps. The engine first plans the request into an
intent: plain data that says exactly what it will create, in the engine's own
terms. For Docker that is the API request body. The journal stores the intent
before anything is created, then the exact ID that came back. Run values in an
intent, such as the environment and the command, are stored as SHA-256 digests,
so no generated value stays on disk. A journal written by an earlier version
has no intents and still cleans up the same way.

#### Creates with no reply

A create that the engine refuses with a client error is dropped from the journal.
If no reply reached the journal, or the engine failed, the object may exist.
Each intent is written with its own ownership marks: store, run, generation and
object. Cleanup asks the engine for objects of that kind with exactly those
marks. One exact match is adopted into the journal and removed like any
recorded object. No match closes the intent, but only in a later command, since
the command that sent the create may still have it in flight. Any other answer
stays `CREATION_UNCERTAIN` and nothing is touched. This lookup is used for
nothing else. sbx never searches an engine for objects to remove. An engine
with no such lookup reports the intent on every pass and leaves the object
alone.

#### Events

Each run from `up` also writes `<run-store>/<run-id>.events.jsonl` beside its
log. The file is private to your account and holds one JSON event per line.
Every event has `at`, `run`, `generation` and `type`. The types are:

- `status`: a state change, with `from`, `to`, `reason` and `step`.
- `probe`: a readiness result, with `step`, `outcome` and `code`.
- `build`: a build batch `start` or `finish`, with `builds`, `outcome` and `code`.
- `job`: a job `start` or `finish`, with `job`, `status`, `exitCode` and `code`.
- `seed`: the same for a seed job, with a count of `tables` for each outcome.
- `check`: a check batch, with each check's `id`, `status` and `code`.

Events carry IDs, states and codes. They never carry environment values,
arguments, URLs, passwords or response bodies. The file stops at 256 KiB and
then ends with one `truncated` line. Like the log, it is kept with the journal
after cleanup.

#### Control endpoint

A live supervisor opens a private control endpoint on loopback. It takes
three requests: `check` runs the check batch, `status` returns the summary
above, and `drain` asks the run to stop. The key is in the run's private work
directory. Each request and reply carries a proof made with that key, and a
proof for one request does not pass for another. Requests have no body. A
request is used once and expires after 15 seconds. The supervisor answers an
authenticated request of any other type with `CONTROL_REQUEST`, and gives
every unauthenticated request the same empty refusal.

#### Listener ownership

The supervisor verifies that each listening socket that could accept
connections on the assigned loopback address and port is held by the workload or a descendant in its
supervised process group. The check includes wildcard and potentially
dual-stack sockets and multiple listeners using the same port. Readiness at
startup and every `sbx check` do not reuse an earlier result; they make a new
observation or join one already running. While the run serves,
supervision renews it about once a second, and the gateway forwards on a
success no more than two seconds old, because one lookup takes far longer
than a request. Missing or foreign listeners make the run degraded. Unreadable evidence
makes it unknown. Both fail with `ENDPOINT_OWNERSHIP`. The gateway rejects the
request or WebSocket upgrade with HTTP 503 and `X-Sbx-Error-Code`. Linux needs
readable IPv4 and IPv6 TCP tables and process information in procfs. macOS
uses the system `nettop` and `lsof` tools.

This is an operating-system snapshot. A listener that is replaced can receive
forwarded requests for up to two seconds, until the next observation, and
existing streams can outlive their listener.
The check does not authenticate application content, establish exclusive
custody of a socket descriptor shared between processes, or limit where
native programs can bind. Use application authentication where needed.
Cleanup uses the supervisor’s process handles independently of these lookups.

## Configuration

Three kinds of file configure sbx:

| File | Where | Who writes it | Holds |
| --- | --- | --- | --- |
| The **overlay** | `sandbox.yaml`, `.sbx/sandbox.yaml`, or one frontend file under `.sbx/`. `--config <file>` selects another. | The repo | The decisions the source files can't make: how each workload runs, what each environment key becomes, jobs, routes and checks. |
| **Recipes** | `.sbx/recipes/*.yaml`, `*.yml` or `*.json` | The repo | Defaults for known images. |
| **Settings** | `~/.config/sbx/config.yaml`, `.sbx/config.yaml` and a private file for each checkout | The machine and the repo | Which provider fills each port. |

A tree needs no overlay when its root holds one Compose file that the
[default Compose plan](#the-default-compose-plan) covers.

### Overlay reference

The overlay is YAML or JSON data. Two versions exist:
[`sandbox/v1alpha1`](schema/sandbox-v1alpha1.json) and
[`sandbox/v1alpha2`](schema/sandbox-v1alpha2.json). Unknown fields are refused
with `INVALID_OVERLAY`. Paths inside the overlay are relative to the tree and
are checked again after links are resolved.

| Top-level field | Meaning |
| --- | --- |
| `apiVersion` | `sandbox/v1alpha1` or `sandbox/v1alpha2`. Required. |
| `source` | Where workloads come from: `{kind: compose, path: <file>}`, `{kind: overlay}` for a self-contained overlay, `{kind: plugin, reader: <name>}` for a [reader plug-in](#plug-ins), or `{kind: detected}` in `v1alpha2`. Without it, sbx looks for one Compose file at the root. |
| `defaults` | `compose-local` or `explicit`. `compose-local` is the default with a Compose source. `explicit` turns the default classification off. |
| `defaultProfile` | `v1alpha2` only: the profile selected when `--profile` is omitted. |
| `templates.<id>` | `v1alpha2` only: reusable service blueprints instantiated with `use: <id>` and compile-time `${self.id}` substitution. |
| `services.<id>` | How one workload runs. See the next table. |
| `environment` | A list of rules. Each has `services` and one or more of `keep`, `bind`, `generate`, `drop` and `match`. See [Overlay decisions](#overlay-decisions). |
| `profiles.<name>` | Positive topology (`services` as an ID list or inline service map, optional `jobs` and `inputs`) or Compose delta (`sourceProfiles`, `include`, `omit`), plus `routes`. `--profile <name>` selects one. |
| `inputs.<id>` | A typed input: `type` (`string`, `number`, `boolean`, `file`, `port` or `url`), `default`, `values` and `sensitive`. Referenced as `${inputs.<id>}`. |
| `identities.<id>` | A test login, written `<id>: {}`. At most 32. See [Seeding](#seeding). |
| `jobs.<id>` | A one-shot command or a seed job. See [Jobs and builds](#jobs-and-builds). |
| `instance` | `ttlSeconds`, `maxTtlSeconds`, `expireWhenTreeVanishes`, [`isolation`](#apples-container) and `listeners.<id>`. See [Lifetimes and background runs](#lifetimes-and-background-runs) and [Loopback gateway, routes and TLS](#loopback-gateway-routes-and-tls). |
| `routes.<id>` | A gateway route: `listener`, `match: {kind: exact or prefix, path}`, then `target` or `reject`, and optionally `stripPrefix` and `websocket`. |
| `checks.<id>` | An HTTP check (`url`) or an argv check (`argv`). See [Checks](#checks). |

| `services.<id>` field | Meaning |
| --- | --- |
| `run` | `native`, `container`, `fake` or `exclude`. |
| `reason` | Required with `exclude`, and only there. |
| `replacement` | Required with `fake`: the ID of the workload that stands in. |
| `workload` | Declares a workload the source doesn't hold: `role` (`long-running` or `job`), `profiles`, `image`, `build`, `argv`, `cwd`, `endpoint`, `needs`, `storage`, `probe` and `env`. An `env` value of `null` declares a key with no value. |
| `argv`, `cwd` | The command and its working directory. A native workload needs `argv`. |
| `image`, `build` | A literal image reference, or a local build context as a path or `{context, dockerfile}`. |
| `imageSource` | `preloaded`, the default, or an installed [image plug-in](#image-sources). |
| `endpoint` | `{port, bind, protocol, scheme}`. `port` is a number, `auto` or a `${...}` reference. `bind` is `127.0.0.1` or `::1`. `protocol` is `tcp` or `udp`. `scheme` is `http` or `https`. |
| `needs`, `replaceNeeds` | Dependencies, each an ID or `{target, condition, required}`. `condition` is `started`, `healthy` or `completedSuccessfully`. `replaceNeeds` replaces the source's list. |
| `storage` | Run volumes: `[{source, target, readOnly, noCopy}]`. |
| `probe` | Readiness: `{kind: http, url}`, `{kind: tcp}` or `{kind: argv, argv}`, with an optional `timeoutMs`. |
| `watch` | Paths that restart a native workload when they change. |
| `envFiles` | Coverage for a Compose `env_file`: `{keys: [...]}` or `{replace: true}`. |
| `addEnv` | Sandbox-only environment bindings. A key that the source declares fails with `ENV_COLLISION`. |
| `outputs.<name>` | A typed value others can reference: `{type, from, sensitive}`. See [Fixture outputs](#fixture-outputs). |
| `engineOptions.<type>` | Tuning for one engine type. See [Engine options](#engine-options). |
| `mount` | `v1alpha2` only: `{path, target}`. See [Mounting the tree](#mounting-the-tree-into-a-container). |

A value may hold typed references such as `${services.cache.hostPort}`,
`${services.dial.origin}`, `${listeners.panel.origin}`, `${inputs.mode}`,
`${identities.lark.password}`, `${services.issuer.outputs.pass}` and, in
`v1alpha2`, `${generated.<name>}`. A reference fills one scalar or one argv
element. No shell reads it. An unknown reference fails with
`INVALID_REFERENCE`, and one of the wrong type with `REFERENCE_TYPE`.

### Overlay decisions

The [sandbox/v1alpha1 JSON Schema](schema/sandbox-v1alpha1.json) defines the
accepted fields. The [sundial fixture](test/fixtures/sundial/sandbox.yaml) uses
`source: {kind: overlay}` and declares native workloads. Its plan keeps
`DISPLAY_MODE`, binds `PHASE` to a typed input, and binds `DIAL_PORT`
to the dial’s assigned host port. The compiler retains these references as
structured data until a run can resolve them.

Service IDs in `environment[].services` select exact rows. For a finite group,
use a named selector such as `{group: readers, workloads: [dial, dial-reader]}`.
Exact rules take precedence over named groups and defaults. A reviewed `match`
can cover future literal rows by type and declaration origin. Use explicit
decisions for arbitrary literals and unresolved expressions. For a source
expression such as `${SAMPLE_RATE:-4}`, `keep: {SAMPLE_RATE: {default: 4}}`
approves only the identical literal fallback.

To cover an `env_file`, add an entry under `services.<id>.envFiles` keyed by the
exact Compose path spelling. Use `{keys: [...]}` to declare all keys with
missing values, then bind, generate, or drop each effective row. Inline Compose
environment entries take precedence. Use `{replace: true}` to discard the
file’s contributions and supply any sandbox-only bindings through `addEnv`.
The compiler does not open these files, dotenv files, or shell environments.

### Persistent storage on Docker

In a `sandbox/v1alpha2` service, request retention for an individual named volume.

```yaml
storage:
  - source: state
    target: /data
    lifecycle: persistent
```

`sbx plan` shows `lifetime: persistent` and `noCopy: true`. This prevents the engine
from copying files from the image into an empty volume. Application startup code
can still write files. Check any seed scripts before reusing storage.

Check the `persistentVolume` row in `sbx trust review` for the intended checkout,
profile, runtime instance, volume and access mode. Changing runtime options or
switching a read-only mount to writable requires a new review.

Docker keeps the volume across `down` and `gc` for the same run store, real
checkout, profile, engine and source. Only one run may attach it at a time.
Reconcile a crashed run before retrying. SBX refuses to recreate a missing
registered volume or attach an object with different ownership marks. Keep the
private run store and back up application data independently. Starting with a
different store or checkout creates a separate volume.

Other providers refuse persistent storage. Omitting `lifecycle` or
setting it to `run` keeps the existing disposable behavior. A run-scoped volume
can be deleted by teardown or garbage collection.

### Inspect, back up and remove a retained volume

```sh
sbx volume ls
sbx volume inspect state --profile dev
```

Listing reads the private journal for this checkout. Inspect verifies the
selected Docker engine, creation stamp and ownership marks. Use the same
`--tree`, `--run-store`, profile and Docker settings as the original run.
The JSON result lists the logical source, opaque ID, profile, state and lease.

Before removing storage, quiesce application writers, take an application-native
backup including consumer or transaction state, and verify its checksum outside
the run store. Restore into an empty volume in an isolated checkout with seed
scripts disabled. Compare application records and checkpoints, restart, and
repeat the comparison. Keep the original volume until recovery is proven.

After teardown, `sbx volume rm state --profile dev --confirm <id>` deletes the
verified, inactive volume permanently. Substitute the ID from inspect.
The next startup can create empty storage. Missing, replaced or leased volumes
are refused. Neither `down` nor `gc` authorizes deletion.

### The default Compose plan

`compose-local` keeps conventional commands, ordered dependencies, numeric and
boolean settings, and literal DNS names of declared container dependencies. It
maps declared publications to assigned loopback ports, requests a run-owned
private network, and uses ephemeral named volumes. Explicit non-loopback
addresses, bind mounts, privileges, and other unsupported Compose attachments
produce errors. The container supervisor allocates resources for supported plans
after approval.

In the overlay-free [kiln fixture](test/fixtures/kiln/compose.yaml), the plan
classifies `kiln` and `glaze` as containers. `kiln` waits for `glaze` to be
healthy, maps target port 8090 to an assigned port on `127.0.0.1`, and keeps
`CACHE_HOST`, `BATCH_SIZE`, and `METRICS`. `glaze` uses the Redis recipe and
gets a run-owned `glaze-data` volume mounted at `/data`.

### Recipes

A recipe gives safe defaults for one official image.

| Official image | Default recipe |
| --- | --- |
| `redis` | Use the image defaults. The recipe has no generated environment inputs. |
| `postgres` | Generate a 24-byte hex test password under `POSTGRES_PASSWORD` when Compose and the overlay leave the key undeclared. A declared source key still needs an environment decision. Seed jobs use the `postgres` seeder. |
| `mysql` | Generate a 24-byte hex test password under `MYSQL_ROOT_PASSWORD` in the same way. Seed jobs use the `mysql` seeder. |
| `mariadb` | Generate a 24-byte hex test password under `MARIADB_ROOT_PASSWORD` in the same way. Seed jobs use the `mysql` seeder. |

Recipes are data, checked against [`schema/recipe-v1alpha1.json`](schema/recipe-v1alpha1.json).
A repo can add its own as YAML or JSON files under `.sbx/recipes/`. A repo recipe
beats a built-in one for the same image, and a recipe limited to a tag with
`tags` beats one for every tag. Two repo recipes for the same image and tags are
an error. Every value a recipe generates appears in the plan, so a changed
recipe needs a new trust review. A recipe may also describe `ports`, a `probe`,
`storage` paths, `connection` strings and a `seeder`. The plan applies
`generated` and uses `seeder` to choose the seeder of a seed job. The other
fields are listed for later use.

`generated` is part of the `compose-local` defaults. It applies only to a
container that the Compose file declares, in a plan whose `defaults` are
`compose-local`. A container that the overlay declares, as under
`source: {kind: overlay}`, gets no generated value from a recipe, and neither
does any workload under `defaults: explicit`. Declare the key under
`workload.env` and bind it in the overlay's `environment`, as
[example 03](examples/03-postgres-seeding/sandbox.yaml) does for
`POSTGRES_PASSWORD`. `seeder` has no such limit: a seed job takes the seeder of
the recipe that matches its database image, whichever source declared the
container.

`recipes` lists the built-in recipes. `recipes --tree <directory>` adds the
repo's recipes and shows which recipe each image in the source matched.

### `sandbox/v1alpha2`

`sandbox/v1alpha2` extends `sandbox/v1alpha1` while keeping `v1alpha1` overlays
100% compatible:

| Addition | Meaning |
| --- | --- |
| `source: {kind: detected}` & `source: {kind: overlay}` | Self-contained overlays need no empty `workload: {}` block on `services.<id>`. Env keys bound by `environment` rules are declared automatically. |
| `templates.<id>` & `use: <id>` | Reusable service blueprints with compile-time `${self.id}` expansion across `argv`, `storage`, `addEnv`, `probe`, and inline `route` / `check` entries. |
| Positive `profiles.<name>.services` & `defaultProfile` | Declare positively what **is** in a profile (as an ID list `[alpha, beta]` or an inline service/override map `{alpha: {use: agent, ...}}`). Transitive required `needs` and service references activate automatically with `selection` provenance. Cannot be mixed with `include`, `omit` or `sourceProfiles` in the same profile. |
| `profiles.<name>.inputs` & `--input <name=value>` | Select typed `inputs` values per profile or on the command line within the declared `values` allow-list. |
| Workload-scoped `routes` & `checks` | Gateway routes and checks (top-level or inline `route` / `check` on a service or template) are validated across all profiles up front and automatically omitted when their target workload is inactive in the selected profile. |
| Multi-profile `trust` grants | `sbx trust review` / `enroll` without `--profile` approves the union of declared `v1alpha2` profiles so one grant covers switching profiles without re-enrolling. |
| `environment[].services: [a, b]` | A list selects each named workload exactly. |
| `${generated.<name>}` | A random test value made for each run: 24 bytes as hex. Every use of one name gets the same value. It is allowed in environment values only. The plan, the grant and the reports hold the reference and never the value. Logs redact it. |
| `services.<id>.mount: {path, target}` | Asks for the `mount` capability, described below. |

The planner also finds `.sbx/sandbox.yaml` when the tree root has no
`sandbox.yaml`. Having both is an error, as for any two overlays. The schema is
published at [`schema/sandbox-v1alpha2.json`](schema/sandbox-v1alpha2.json).

### Mounting the tree into a container

A container never sees a host path, with one exception: the `mount`
capability. It is narrow:

```yaml
services:
  web:
    run: container
    image: node:20
    mount: {path: ".", target: /workspace}   # read-only, always
    argv: [npm, run, dev, --, --port, "3000", --hostname, "0.0.0.0"]
    endpoint: {port: 3000}
```

- One mount per workload. `path` is a real directory inside the tree. No part of
  it may be a link.
- It is always read-only. The overlay has no field that asks for more.
- `target` is an absolute path in the container. System directories such as
  `/proc`, `/etc` and `/run` are refused. The command starts in `target`.
- It needs a local `image`. It can't be combined with `build`, and no volume may
  sit at or under `target`.
- Trust review lists it as a `mount` row with the real host directory. A run
  without that row in its grant stops with `TRUST_MOUNT`. The directory is
  checked again just before the container is created.
- The engine must list the `mount` capability. Docker does. Podman,
  Apple's `container` and Kubernetes do not. A runtime plug-in can't: the manifest schema does not
  accept `mount`. On an engine without it,
  `validate` fails with `PROVIDER_CAPABILITY`, and the engine is never sent a
  mount request.
- Docker gets exactly one read-only bind of that directory. Its request check
  refuses any other bind, a writable bind and a bind the grant didn't name.
  `engineOptions` can't add one.

Know the risks before you approve it:

- **The container can read every file in that directory.** That includes `.git`,
  a real `.env` and anything else `detect` refuses to open. Mount a subfolder if
  the app allows it.
- **Read-only limits what works.** The app can't write a build cache or install
  packages into the tree, and a native dependency built for your host may not
  load in the container. Installing the runtime is the better fix. The mount is
  a fallback.
- The image is still code you chose to run. The mount doesn't make it safer.

`init --detect` proposes a mount only when the runtime is missing or wrong, the
runtime image is already local and the engine can mount. The draft marks it for
review, and it is always a `DETECT_MOUNT` decision.

### Engine options

The plan asks an engine for neutral resources: a private network for the run,
volumes, workloads and loopback endpoints. It never names an engine's own
objects. When one workload needs engine-only tuning, put it in the overlay under
that engine's type:

```yaml
services:
  api:
    engineOptions:
      docker:
        memory: 512m
        cpus: 1.5
      kubernetes:
        resources: {cpu: 500m, memory: 512Mi}
```

Each engine type owns the schema of its options and checks them, whichever
engine is bound. Other engines ignore them. Options for a type that isn't
registered on this machine stay in the plan, unchecked and unused. The plan
lists them under `warnings` as `ENGINE_OPTIONS_IGNORED`, with the file, line and
column. `plan` and `validate` show option names and redact their values.

The Docker schema is an allow-list. Anything not in this table fails with
`INVALID_ENGINE_OPTIONS` at the field:

| Option | Value | Effect |
| --- | --- | --- |
| `memory` | A size such as `512m` or `2g` (units `k`, `m`, `g`) | Memory limit. |
| `shmSize` | A size | Size of `/dev/shm`. |
| `cpus` | A number above 0 | CPU limit. |
| `pidsLimit` | An integer from 1 | Process limit. |
| `ulimits` | `core`, `memlock`, `nofile`, `nproc` or `stack`, each `{soft, hard}` | Resource limits. |
| `tmpfs` | A map from an absolute container path to `{}` or `{size}` | In-memory mounts, at most 16. |
| `platform` | `linux/<arch>` or `linux/<arch>/<variant>` | Which platform of the image to run. |
| `stopSignal` | `SIGTERM`, `SIGINT`, `SIGQUIT`, `SIGHUP`, `SIGUSR1` or `SIGUSR2` | The signal that asks the workload to stop. |
| `user` | A user, or `user:group`, by name or number | Who the workload's command runs as. |

No option can weaken a safety rule. The list holds no privileged mode, no host
network, PID or IPC namespace, no added capability, no host path or bind mount,
no device, no publication and no label. The native engine takes no options.

`engineOptions.podman` takes the same options, except `platform`. Podman's
Docker API ignores a platform and would run the local image as it is, so sbx
does not offer the option. A workload on Podman gets only `engineOptions.podman`.

`engineOptions.apple` takes the same options as Podman. They apply to the container
inside the virtual machine.

The Kubernetes schema is an allow-list too. It holds one option:

| Option | Value | Effect |
| --- | --- | --- |
| `resources` | `{cpu, memory}`, and optionally `requests: {cpu, memory}` and `limits: {cpu, memory}` | CPU and memory of the pod's container. `cpu` and `memory` set the request and the limit to the same amount. `requests` and `limits` override them. CPU is a quantity such as `500m` or `1.5`. Memory is a quantity such as `512Mi` or `1Gi`. |

Nothing else is accepted: no node selector, runtime class, service account,
security context, host field, label or annotation.

Engine options are part of the grant. Adding or changing one fails `trust
check` and `up` with `TRUST_ENGINE_OPTIONS` until you review and enroll again. A
plan without engine options compiles to the same plan and the same grant as
before.

### Jobs and builds

A job has a `stage` (`build`, `beforeReady` or `afterReady`) and exactly one of
`argv` or `seed`. It may set `cwd`, `environment`, `needs`, `timeoutMs`,
`onFailure` (`fail` or `warn`) and `enabledBy`, the boolean input that turns it
on. An argv job has 30 seconds unless `timeoutMs` sets another limit. A build
job also declares `inputs`, `exclude`, `outputs` and `consumers`. Seed jobs are
described under [Seeding](#seeding).

Jobs run in dependency order across `build`, `beforeReady` and `afterReady`.
A skipped conditional job satisfies dependencies. A warned failure appears in
status and blocks workloads that require that job. Build jobs and native watch
paths use debounced polling. Put staged build outputs under `SBX_BUILD_STAGE`
at their declared checkout-relative paths. The supervisor publishes staged
outputs after a successful build with stable inputs, then restarts native
consumers. In-place tools also work. The supervisor serializes builds for a
checkout within the same temporary directory, marks their evidence degraded
while they run, and restores declared outputs after a failed build.

**Declare only generated paths as outputs.** Publishing and restoring replace
each output as a whole, including anything saved into it during a build.
Preflight refuses an output that contains a build input or directory, watched
path, overlay, Compose file, environment file, declared file input or listener
TLS file. An abrupt
interruption can leave partial in-place outputs. Cleanup reports the private
backup path when recovery is pending. A changed plan takes effect on a new
run.

### Loopback gateway, routes and TLS

A listener gets an assigned port on `127.0.0.1` and keeps it across workload
reloads. Declare routes in the overlay. Exact matches win, followed by the
longest matching segment prefix. A prefix can be stripped without changing the
query string. Use `reject` for a local status response or `websocket: true` to
allow an HTTP/1.1 upgrade. A native target must pass an HTTP readiness probe
and the listener ownership check. A container target needs one published TCP
port. The gateway supplies `X-Sbx-Run-Id` and `X-Sbx-Run-Generation` on
verified responses.

```yaml
instance:
  listeners:
    panel: {}
routes:
  dial:
    listener: panel
    match: {kind: prefix, path: /dial}
    stripPrefix: true
    target: dial
checks:
  ready:
    url: "${listeners.panel.origin}/dial/ready"
    status: 200
    bodyIncludes: dial
```

For HTTPS, set `tls: {cert: cert.pem, key: key.pem, ca: ca.pem}` on the
listener. The paths must refer to files inside the checkout. Alternatively,
approve a `tls.provider` argv command with
`output: {cert: file, key: file, ca: file}`. The command writes the PEM files
inside `SBX_TLS_DIR` and writes an object with those three relative paths to
`SBX_TLS_OUTPUT`. The supervisor verifies the certificate and its name against
the supplied CA before advertising the listener. HTTPS negotiates HTTP/2 or
HTTP/1.1 and forwards via HTTP/1.1. The CA is passed explicitly to the built-in
HTTPS client. For another client, supply the CA through that client's verified
TLS configuration.

Without `hostLabel`, the certificate needs an IP SAN for `127.0.0.1`.
With `hostLabel: panel`, the origin uses
`<run-generation>.panel.localhost`, so a DNS SAN for `*.panel.localhost`
covers newly assigned names and keeps browser cookies separate across runs.
The host label and port must match the request authority. A WebSocket
`Origin` header, when present, must match the listener origin. Keep certificate
files and declared file inputs outside build outputs.

### Checks

`sbx check` runs the chosen live run's approved checks and reports each result
separately from readiness. HTTP checks require a managed listener or service
origin. They verify the gateway's run ID and generation or the service's
endpoint ownership, default to GET and status 200,
and accept an optional `bodyIncludes` assertion over a response of up to 1 MiB.
HTTP status and assertion results are reported without response bodies. Use a
bounded argv check with `authenticated: true` and declared environment bindings
for scenarios that need synthetic credentials. Declare `mutating: true` for
mutating checks. Argv checks run in the checkout with the run's isolated home
and private temp directory. An argv check can compare the response's run ID
with `SBX_RUN_ID`. Each check defaults to five seconds with a 30-second
maximum. A batch permits up to 32 checks and has a 60-second deadline.

### Fixture outputs

For fixture data, declare a native workload's typed output with
`from: "${fixture.pass}"`. The workload writes a JSON object with a
`pass` field to `SBX_FIXTURE_EXPORTS` in its private launch directory.
Publish it atomically before readiness succeeds. An output of type `file`
must identify an existing file relative to that directory. Consumers can
reference the output as `${services.issuer.outputs.pass}`, including through
a logical fake that selects the issuer as its replacement. Mark sensitive
outputs with `sensitive: true`. The run log omits output from the publisher and
commands that receive sensitive outputs.

### Environment that sbx sets

A native workload, job or check gets only its declared environment and these
variables. The overlay can't replace them.

| Variable | Given to | Value |
| --- | --- | --- |
| `HOME`, `TMPDIR`, `TMP`, `TEMP` | Every native command | Private directories of the run. |
| `SBX_RUN_ID` | Every native command | The run ID. |
| `SBX_HOST`, `SBX_PORT` | A native workload with an endpoint | `127.0.0.1` and the assigned port. |
| `SBX_FIXTURE_EXPORTS` | A native workload with fixture outputs | The file to write the exports to. |
| `SBX_BUILD_STAGE` | A build job | The directory for staged outputs. |
| `SBX_TLS_DIR`, `SBX_TLS_OUTPUT` | A certificate provider | Where to write the PEM files and the JSON that names them. |

### Writing the overlay in CUE, Jsonnet or Pkl

YAML stays the main format. If you want reuse, types or loops, write the overlay
in CUE, Jsonnet or Pkl. sbx runs the language's own evaluator to turn the file
into plain JSON. It then treats that JSON exactly like a YAML overlay: same
schema, same plan, same approval. The richer language never runs inside the plan.

sbx picks the frontend by file extension. With no `--config`, it looks for
`sandbox.yaml` at the root, then `.sbx/sandbox.yaml`, `.sbx/sandbox.cue`,
`.sbx/sandbox.jsonnet` and `.sbx/sandbox.pkl`. If more than one exists, it fails with `CONFIG_AMBIGUOUS`.
The [frontend fixtures](test/fixtures/frontends) hold one sandbox in all four
languages. They compile to the same plan.

```cue
// .sbx/sandbox.cue
package sandbox
#Redis: {run: "container", workload: image: "redis:7"}
apiVersion: "sandbox/v1alpha1"
source: kind: "overlay"
services: {
	sessions: #Redis
	jobs:     #Redis
}
```

Values known only at run time still use `${...}` references, in every language.

**Where the evaluator comes from.** Only your machine says where an evaluator
is. Set it in machine settings, or in the private settings of one checkout:

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
tools:
  cue: {path: /opt/homebrew/bin/cue}
  jsonnet: {path: /opt/homebrew/bin/jsonnet}
  pkl: {path: /opt/homebrew/bin/pkl}
```

sbx never searches `PATH` and never takes the path from the repo. A `tools`
block in `.sbx/config.yaml` fails with `SETTINGS_SCOPE`. The evaluator must live
outside the tree. sbx hashes it before each use.

**What evaluation may not do.** It can't read the clock, random numbers,
environment variables or the network, and it can't run programs. It reads files
inside the tree only. The evaluator runs without a shell, with an almost empty
environment, an empty temporary home, a 20-second limit and a 512 KiB output
limit. sbx kills its whole process group when a limit is hit. The config file
must be a regular file inside the tree, at most 512 KiB, and not a link.

| Language | How it runs | Enforced by the evaluator's flags and environment | Enforced by a scan before it runs |
| --- | --- | --- | --- |
| CUE (tested with v0.18.0) | `cue export --out json <file>` | No `--inject` or `--inject-vars`, so tags stay unset. `CUE_REGISTRY=none`, so no module is fetched. With no `cue.mod` at the tree root it runs in an empty directory, where only the standard library can be imported. | `@tag`, `@embed` and `@extern` are refused. An import must be the standard library or a package of the module at the tree root. Package directories and their `.cue` files must not be links. `cue.mod/pkg`, `usr` and `gen` are refused. |
| Jsonnet (tested with go-jsonnet v0.22.0) | `jsonnet -- <file>` | No `--ext-*`, `--tla-*` or `--jpath`, and no `JSONNET_PATH`. So `std.extVar` fails and imports resolve only beside the importing file. | Jsonnet has no flag that confines imports. sbx reads every import of the file and of the files it imports. Each must be a relative path to a regular file inside the tree, with no link on the way. `importbin` is refused. |
| Pkl (tested with 0.33.1) | `pkl eval --format json --color never --root-dir <tree> --allowed-modules file: --allowed-resources 'file:,prop:pkl\.outputFormat$' --no-cache --no-project --settings pkl:settings --timeout <s> --working-dir <empty dir> <file>` | Modules and `read()` reach only files under the tree, checked after links. `env:`, `prop:`, `https:` and `package:` are refused. No project file, package cache, external reader or user settings is loaded. | `pkl:platform` and `pkl:release` are refused, in the file and in modules it imports by a plain relative path. Pkl loads its standard library whatever the flags say. |

The Pkl scan is the one weak check: a module reached through a glob or an
escaped string is not scanned. It could report the operating system or the Pkl
version. It still can't read the environment, files outside the tree or the
network. Memory is not limited beyond the time limit.

**`sbx config render`** prints the JSON that sbx checks:

```sh
sbx config render                          # the default overlay
sbx config render --config .sbx/sandbox.pkl
```

```json
{
  "version": 1,
  "source": {
    "file": ".sbx/sandbox.cue",
    "frontend": "cue",
    "tool": {"path": "/opt/homebrew/bin/cue", "sha256": "f176…", "version": "0.18.0"}
  },
  "config": {"apiVersion": "sandbox/v1alpha1", "services": {}}
}
```

For a YAML or JSON overlay, `config` is the parsed file and `frontend` and `tool`
are `null`. `config render` does not apply the overlay schema. `validate` does.
An error in rendered JSON names the source file and a JSON pointer, such as
`{"file": ".sbx/sandbox.cue", "line": 1, "column": 1, "path": "/services/jobs"}`.

**Approval.** Review and approval use only the rendered JSON. The plan gains a
`frontend` entry, `trust review` shows it, and the grant pins the evaluator's
path and SHA-256, the SHA-256 of the source file and the SHA-256 of the rendered
JSON. sbx renders again on every `trust check` and `up`. If the evaluator, the
source or the output changed, it fails with `TRUST_FRONTEND` until you review
again. Plans and grants for YAML overlays are unchanged.

The codes are listed under [Frontend codes](#frontend-codes).

### Settings files and precedence

A provider is an outside tool that sbx uses, such as Docker. Settings files pick
which provider fills each port. With no settings files, containers use `docker`
and processes use `native`, and Docker needs `--docker-socket`.

There are three settings files. All use `apiVersion: sbx.config/v1alpha1` and the
[config schema](schema/config-v1alpha1.json).

| Name | File | Owner | May hold |
| --- | --- | --- | --- |
| Machine settings | `~/.config/sbx/config.yaml`, or `$XDG_CONFIG_HOME/sbx/config.yaml` when that variable is an absolute path | Your machine | `providers`, `defaults`, `bindings`, `profiles`, `tools`, `ai` |
| Shared repo settings | `.sbx/config.yaml` in the tree | The repo, checked in | `bindings`, `profiles`, `supports` |
| Private settings | `~/.config/sbx/trees/<hash>.yaml`, beside the machine file | Your machine, for one checkout | `providers`, `bindings`, `profiles`, `tools`, `ai` |

The private file for a checkout lives beside the machine file, outside every
checkout. `<hash>` is the SHA-256 of the tree root's real path, in hex.
`sbx providers ls` and `sbx config explain` print the exact path under `files`.
No file inside a checkout can define an instance or a location. In the tree sbx
reads only `.sbx/config.yaml`. It ignores `.sbx/config.local.yaml` and any other
settings-like file.

| Settings key | Allowed in | Meaning |
| --- | --- | --- |
| `apiVersion` | Every file | `sbx.config/v1alpha1`. Required. Another value fails with `UNSUPPORTED_VERSION`. |
| `providers.<name>` | Machine, private | A provider instance: `type` and that type's options. At most 64. |
| `defaults.<type>` | Machine | The instance that `{type: <type>}` means on this machine. |
| `bindings.<port>` | Every file | An instance name or `{type: <type>}`. Used for `runtime`, `processes` and `evidence`. |
| `profiles.<name>.bindings` | Every file | Bindings that apply with `--profile <name>`. |
| `tools.<frontend>.path` | Machine, private | The absolute path of a frontend evaluator: `cue`, `jsonnet` or `pkl`. |
| `ai.agent` | Machine, private | `{type, command, target, allow}`. Default agent binding. See [Suggestions from an agent](#suggestions-from-an-agent). |
| `ai.default` | Machine, private | Default harness key under `ai.harnesses` (or Harness SPI target) when `--harness` is omitted. |
| `ai.harnesses.<id>` | Machine, private | Named harness gateways (`type: acp \| spi \| none`) selectable via `--harness` or `--harness-or-first-available`. |
| `spi` | Machine, private | Toggleable Harness SPI bindings (`discovery`, `invocation`, `dlp`, `secrets`, `policyGuard`, `voiceProfile`, `messaging`). See [Harness SPI integrations](#harness-spi-integrations). |
| `supports.<port>` | Read from the shared file | Provider types the repo is tested on. It is advisory. `providers ls` reports `supported: true` or `false` for the bound type, and nothing is refused. |

A settings file is at most 64 KiB.

Your machine defines the engines:

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
providers:
  docker-local:
    type: docker
    socket: /var/run/docker.sock
defaults:
  docker: docker-local        # what `{type: docker}` means on this machine
bindings:
  runtime: docker-local
```

The repo asks for an engine by type, or by a name the machine defines:

```yaml
# .sbx/config.yaml
apiVersion: sbx.config/v1alpha1
bindings:
  runtime: {type: docker}
profiles:
  alt:
    bindings:
      runtime: docker-alt     # an instance the machine must define
supports:
  runtime: [docker]
```

- An **instance** is one configured provider with a name, a `type` and that type's
  options. Each type owns the schema of its options. Docker and Podman take `socket`. Apple's
  `container` takes `container`.
  Kubernetes takes `context`, `kubectl`, `kubeconfig` and `namespacePrefix`. See
  [Kubernetes](#kubernetes).
- A **binding** says which instance fills a port. It is an instance name or
  `{type: <type>}`. A type becomes `defaults.<type>` from the machine file. If
  there is none, it becomes the built-in instance of that type.
- Settings bind three ports: `runtime` (the one container engine of a run), `processes`
  (native programs) and `evidence` (who owns a listening port). `evidence` is
  bound by type name: `darwin`, `linux` or an installed evidence plug-in. The
  default is the source for your platform. Bindings for other ports are kept
  but not used yet. `providers ls` lists them under `ignored`.
- `--profile <name>` also selects `profiles.<name>.bindings` from the settings files.
  Commands that compile a plan still need the overlay or the source to know that profile.

**Precedence.** Each port is decided by the first layer that binds it:
command-line flag (`--docker-socket`), profile, private settings for the
checkout, shared repo settings, machine settings, built-in default. Inside the profile layer the
files keep the same order: private, shared, machine.

**The location rule.** Only machine or private settings say where an engine is.
A shared repo file may name an instance or a type. It may not hold `providers`,
and no binding may carry options such as a socket, context, host or executable
path. sbx refuses such a file with `PROVIDER_LOCATION`. A checkout can ask but
can't grant. The shared file must be a regular file at its fixed path.
A symbolic link is refused. `down` and `gc` read nothing inside the checkout,
so nothing a checkout holds can block or redirect cleanup. They follow the run
journal, not today's bindings. See [`down` and `gc`](#down-and-gc).

**Local engines only.** An engine location must be on this machine. For Docker
and Podman that is an absolute path to a Unix socket. A location that reads as a remote
address, such as `tcp://host:2375`, `ssh://host` or `host:2376`, is refused with
`PROVIDER_REMOTE`. This holds in settings, for `--docker-socket` and for a
location recorded in a run journal. Docker over TCP is refused even on
loopback. No setting allows a remote engine.

```sh
sbx providers ls                     # ports, types, instances, and what is bound from which layer
sbx providers test                   # probe each bound instance
sbx providers test docker-local      # probe one instance
sbx config explain                   # every setting, with its layer, file, line and column
sbx config explain bindings.runtime  # which layer chose the engine
```

`providers test` opens the instance and asks for its identity. For Docker this
is the same check `doctor` runs. It reports the capabilities and never starts or
removes anything. It exits 1 when an instance is not ready. `config explain`
marks a value `overridden` when a higher layer replaced it. Settings hold names
and locations only, never secrets, so every value is shown. All three commands
accept `--tree`, `--profile` and `--docker-socket`.

The codes are listed under [Settings and provider codes](#settings-and-provider-codes).

## Commands reference

Every command prints one versioned JSON result on stdout. Errors go to stderr as
`{"version": 1, "error": {"code", "message", "location"}}`. Progress and
operator prompts also go to stderr. `sbx --help` prints the usage, and
`sbx --help --json` prints it as JSON.

| Exit | Meaning |
| --- | --- |
| 0 | Success. |
| 1 | An operational failure or a failed check. Also: a missing `doctor` prerequisite, a `providers test` instance that is not ready, a `detect` report with an open decision or a reached limit, a failed `plugin test` check, and cleanup that is still pending. |
| 2 | Invalid input or configuration, or missing approval. |

| Command | What it does | Example |
| --- | --- | --- |
| `inventory [--tree] [--compose]` | Prints what the Compose file declares. It includes literal values, so review the output before sharing it. | `sbx inventory --tree test/fixtures/observatory` |
| `doctor [--tree] [--compose] [--config] [--profile] [--docker-socket]` | Compiles the plan and reports its prerequisites. | `sbx doctor --tree test/fixtures/sundial` |
| `validate [--tree] [--compose] [--config] [--profile]` | Compiles the plan, resolves the bound providers and checks that they can run it, then prints the explained, redacted plan. It contacts no engine. It does read machine settings and hash a program an instance names, so a missing `kubectl` fails here with `PROVIDER_EXECUTABLE`. | `sbx validate --tree test/fixtures/sundial` |
| `plan [--explain] [--tree] [--compose] [--config] [--profile]` | Prints the redacted plan. `--explain` adds the reason for every outcome. It compiles only: it does not resolve providers, so it succeeds where `validate` fails with a provider code such as `PROVIDER_UNBOUND`, `PROVIDER_EXECUTABLE` or `PROVIDER_CAPABILITY`. | `sbx plan --explain --tree test/fixtures/kiln` |
| `init [--write] [--tree] [--compose] [--config] [--profile]` | Prints a draft overlay and the unresolved decisions. `--write` creates `sandbox.yaml`. | `sbx init --tree test/fixtures/kiln` |
| `init --detect [--write] [--tree] [--app] [--env-templates] [--profile] [--docker-socket] [--suggest [--suggest-file]...]` | Drafts a `sandbox/v1alpha2` overlay from detected facts and a scan of the machine. `--write` creates `.sbx/sandbox.yaml`. | `sbx init --detect --tree test/fixtures/detect/worked` |
| `trust review` and `trust enroll [--grant-store] [--tree] [--compose] [--config] [--profile] [--linked-root]... [--exec-dir]...` | Reviews the plan's capabilities. Enrolls a grant after a person pastes the review ID. | `sbx trust review --tree "$checkout" --exec-dir "$tool_bin"` |
| `trust check [--grant-store] [--tree] [--compose] [--config] [--profile]` | Checks the plan against the grant, without a terminal. | `sbx trust check --tree "$checkout"` |
| `trust enroll --approval <file\|-> [enroll flags]` | Enrolls with the [signed approval](#signed-approval) of a registered app, without a terminal. | `sbx trust enroll --tree "$checkout" --approval -` |
| `trust revoke [--grant-store] [--tree]` | Removes the grant after a typed confirmation. | `sbx trust revoke --tree "$checkout"` |
| `approver add <name> --key <file>`, `approver ls`, `approver remove <fingerprint>` | Registers, lists and removes the apps that may approve plans. `add` and `remove` need a terminal. | `sbx approver add Workshop --key workshop.pem` |
| `up [--grant-store] [--run-store] [--tree] [--compose] [--config] [--profile] [--docker-socket] [--seed <number>] [--ttl <seconds>] [--detach]` | Checks the grant, starts the run and supervises it in the foreground, or in the background with `--detach`. | `sbx up --tree "$checkout" --seed 42` |
| `ls [--run-store] [--tree \| --all]` | Lists the runs of a tree, or of the whole store. | `sbx ls --all` |
| `status [<run-id>] [--run-store] [--tree] [--watch]` | Prints the stored and the live summary of a run. `--watch` prints its events as JSON lines. | `sbx status --watch --tree "$checkout"` |
| `watch [--run-store] [--tree \| --all] [--since <cursor>] [--heartbeat <seconds>] [--usage <seconds>]` | Follows every run of a tree or store on one stream of JSON lines. | `sbx watch --all` |
| `extend <run-id> --ttl <seconds> [--run-store] [--tree]` | Keeps a live run for at least that many seconds from now. | `sbx extend "$run_id" --ttl 600 --tree "$checkout"` |
| `check [<run-id>] [--run-store] [--tree]` | Runs the approved checks of a live run. | `sbx check --tree "$checkout"` |
| `logins [<run-id>] [--run-store] [--tree]` | Prints the test logins of a live run. | `sbx logins --tree "$checkout"` |
| `exec <run-id> --workload <id> [--interactive] [--tty] [--shell] [--cwd <path>] [--run-store] [--tree] [-- <command>...]` | Runs a command, or opens a shell, in a running service. | `sbx exec "$run_id" --workload web --shell --tree "$checkout"` |
| `image pull <repository>@sha256:<digest> [plan flags] [--grant-store] [--docker-socket]` | Pulls one image that the approval names by digest. Prints JSON lines. | `sbx image pull "$image"` |
| `machine create <name> --image <repository>@sha256:<digest> [--files <directory>] [--machine-store]` | Writes the template of a [blank Linux machine](#machine). Starts nothing. | `sbx machine create blank --image "$image"` |
| `machine ls`, `machine remove <name> [--run-store]` | Lists the templates, or removes one that has no run. | `sbx machine remove blank` |
| `logs <run-id> [--run-store] [--tree]` | Prints the start of the run log, at most 128 KiB. | `sbx logs "$run_id" --tree "$checkout"` |
| `logs <run-id> --follow [--workload <id>] [--since <cursor>] [--run-store] [--tree]` | Prints the kept output of each workload as JSON lines, then new output as it arrives. | `sbx logs "$run_id" --follow --tree "$checkout"` |
| `down [<run-id>] [--run-store] [--tree] [--docker-socket]` | Stops a run and cleans it up from its journal. | `sbx down --tree "$checkout"` |
| `gc [--run-store] [--tree] [--docker-socket] [--apply]` | Previews the runs that can be collected. `--apply` cleans them up. | `sbx gc --apply --tree "$checkout"` |
| `recipes [--tree]` | Lists the built-in recipes. With `--tree`, adds the repo's recipes and the recipe each image matched. | `sbx recipes --tree test/fixtures/kiln` |
| `providers ls [--tree] [--profile] [--docker-socket]` | Lists ports, provider types, instances and bindings, with the layer that chose each. | `sbx providers ls --tree test/fixtures/kiln` |
| `providers test [<instance>] [--tree] [--profile] [--docker-socket]` | Probes each bound instance, or one named instance. It creates nothing. | `sbx providers test docker-local` |
| `config explain [<setting>] [--tree] [--profile] [--docker-socket]` | Prints every setting with its layer, file, line and column. | `sbx config explain bindings.runtime` |
| `config render [--tree] [--config]` | Prints the overlay as the plain JSON that sbx checks. | `sbx config render --tree test/fixtures/sundial` |
| `detect [--tree] [--app] [--env-templates] [--suggest [--suggest-file]...]` | Reads facts from repo files. It writes nothing and runs nothing. | `sbx detect --tree test/fixtures/detect/worked` |
| `plugin add <directory> [--plugin-store]` | Copies a plug-in into the machine's plug-in store. | `sbx plugin add ./plugins/procfile-reader` |
| `plugin ls [--plugin-store]` | Lists installed plug-ins and whether each passed its test. | `sbx plugin ls` |
| `plugin remove <name> [--plugin-store]` | Removes a plug-in and its test record. | `sbx plugin remove procfile-reader` |
| `plugin test <name> [--plugin-store]` | Runs the protocol and conformance checks. A pass makes the plug-in selectable. | `sbx plugin test procfile-reader` |
| `capabilities` | Lists the commands, features, runtimes and schema versions of the installed sbx. | `sbx capabilities` |

| Flag | Commands | Meaning |
| --- | --- | --- |
| `--tree <directory>` | All but `plugin` and `capabilities` | The exact root. Defaults to the current directory. |
| `--compose <file>` | `inventory`, `doctor`, `validate`, `plan`, `init`, `trust`, `up` | Chooses one Compose file in the tree. `init --detect` and `trust revoke` do not take it. Naming a Compose source in the overlay as well fails with `INVALID_ARGUMENT`. |
| `--config <file>` | `doctor`, `validate`, `plan`, `init`, `trust`, `up`, `config render` | Selects the overlay. A relative path resolves against the tree. |
| `--profile <name>` | `doctor`, `validate`, `plan`, `init`, `trust`, `up`, `providers`, `config explain` | Selects an overlay profile and `profiles.<name>.bindings` in settings. |
| `--input <name=value>` | `doctor`, `validate`, `plan`, `trust` except `revoke`, `up` | Repeatable. Binds a declared typed input within its approved `values` domain. |
| `--docker-socket <path>` | `doctor`, `init --detect`, `up`, `down`, `gc`, `providers`, `config explain` | An absolute path to a local Docker socket. It is the flag layer of the runtime binding. It always means Docker. |
| `--grant-store <directory>` | `trust`, `up` | The grant store. Defaults to `~/.sbx-grants`. |
| `--run-store <directory>` | `up`, `ls`, `status`, `watch`, `extend`, `check`, `logins`, `logs`, `down`, `gc` | The run store. Defaults to `~/.sbx-runs`. |
| `--plugin-store <directory>` | `plugin`, `doctor`, `validate`, `plan`, `init`, `trust` except `revoke`, `up`, `down`, `gc`, `recipes`, `providers`, `config explain` | The plug-in store. Defaults to `~/.config/sbx/plugins`. |
| `--linked-root <directory>`, `--exec-dir <directory>` | `trust review`, `trust enroll` | Repeatable. Worktree roots and trusted executable directories of the grant. |
| `--seed <number>` | `up` | A safe integer that replaces the seed number of every seed job for this run. |
| `--ttl <seconds>` | `up`, `extend` | A lifetime from 1 to 999999999 seconds, within the approved maximum. |
| `--detach` | `up` | Returns when the run is ready and leaves it running. |
| `--explain` | `plan` | Adds the reason for each outcome. |
| `--write` | `init` | Creates the overlay file. It never replaces a file. |
| `--detect`, `--app <directory>`, `--env-templates`, `--suggest`, `--suggest-file <pattern>` | `init`, `detect` | See [Detection](#detection). `--suggest-file` needs `--suggest`. With `--detect`, `init` takes no `--config`, `--compose` or `--plugin-store`. |
| `--all` | `ls`, `watch` | Selects the whole store. Not with `--tree`. |
| `--since <cursor>` | `watch`, `logs --follow` | Resumes after the line that carried the cursor. |
| `--follow` | `logs` | Streams output until the run ends. |
| `--workload <id>` | `logs --follow`, `exec` | Selects one workload or job. `exec` needs a service. |
| `--interactive` | `exec` | Passes standard input to the command. |
| `--tty` | `exec` | Gives the command a terminal. Needs one itself. |
| `--shell` | `exec` | Opens the first available shell. Implies `--interactive`, and `--tty` in a terminal. |
| `--cwd <path>` | `exec` | The command's working directory. Absolute in a container, or relative to the service's own for a native service. |
| `--heartbeat <seconds>` | `watch` | Seconds of silence before a `heartbeat` line, from 1 to 3600. Defaults to 15. |
| `--usage <seconds>` | `watch` | Reports what each live run uses this often, from 1 to 3600 seconds. Off by default. |
| `--watch` | `status` | Follows the run's events. |
| `--apply` | `gc` | Cleans up the listed runs. |
| `--help`, `-h`, `--json` | Every command | `--json` is accepted everywhere and changes only the help output. |

An unknown command, flag or argument fails with `INVALID_ARGUMENT`, prints the
usage on stderr and exits 2.

### `inventory`, `validate` and `plan`

`validate` and `plan --explain` return versioned JSON with source locations,
workload dispositions, environment decisions, dependencies, replaced fields,
and capability requests. Literal environment values, input values, and
command arguments are redacted in both commands. `inventory` includes literal
values and unresolved expressions as written in Compose, so review its output
before sharing. Invalid input exits 2 and reports a stable error code on stderr.

```sh
sbx inventory --tree test/fixtures/observatory
sbx validate --tree test/fixtures/sundial
sbx plan --explain --tree test/fixtures/kiln
```

### `doctor`

`doctor --tree <directory>` compiles the selected profile and reports its Node,
native platform and local engine prerequisites. Pass `--docker-socket <path>` to
check an explicitly selected engine for a container profile, or bind one in
settings (see [Settings files and precedence](#settings-files-and-precedence)). If the engine can't do
something the plan needs, the result lists each gap under `PROVIDER_CAPABILITY`.
`validate` fails with the same code when the bound provider type can't run the plan.
`doctor` exits 1 when a prerequisite is `missing`. Each missing one has a code.

```sh
sbx doctor --tree test/fixtures/sundial
sbx doctor --tree "$checkout" --docker-socket /var/run/docker.sock
```

### `init`

`init` prints a draft overlay and any unresolved decisions. `init --write`
creates `sandbox.yaml` without overwriting an existing file. `init --detect`
drafts an overlay for a repo with no Compose file. See
[Drafting an overlay from detected facts](#drafting-an-overlay-from-detected-facts).
If the tree already holds the file, `--write` fails with `CONFIG_EXISTS`.

```sh
sbx init --tree test/fixtures/kiln     # print the draft
sbx init --write --tree "$checkout"    # create sandbox.yaml
```

### `trust`

Use an operator-controlled installation of `sbx` and a grant directory owned by
your account with mode 0700. Create `~/.sbx-grants` or provide an existing
absolute directory with `--grant-store`. Place both outside the primary checkout
and any linked-worktree roots you approve. The grant directory holds private
machine policy.

```sh
mkdir -m 700 "$HOME/.sbx-grants"
sbx trust review --tree "$checkout" \
  --linked-root "$worktree_parent" --exec-dir "$tool_bin"
sbx trust enroll --tree "$checkout" \
  --linked-root "$worktree_parent" --exec-dir "$tool_bin"
sbx trust check --tree "$checkout" --json
sbx trust revoke --tree "$checkout"
```

Use the same `--grant-store` override on trust commands and `up` when choosing
a different directory.

In CI, trusted setup supplies the installation and grant directory outside the
tested checkout. Run `trust check` without a terminal for versioned JSON and a
stable denial code on stderr. Success exits 0 and an approval denial exits 2.
Grants are tied to the machine’s store and checkout identities, so provision
them where the checks will run. `trust check` performs preflight only. The
execution layer must check again immediately before effects.

#### Signed approval

A host app can approve a plan with its own prompt, such as Touch ID, in place of
the terminal. First a person registers the app's public key, once, in a terminal:

```sh
sbx approver add Workshop --key workshop.pem
```

sbx asks for the key fingerprint that the app shows, and stops if the key file
holds another key. The key is a P-256 public key in PEM form. Its fingerprint is
the SHA-256 of its DER form (SPKI) in lowercase hex.

For each approval, the app then does this:

1. Runs `sbx trust review` itself and shows the person the capabilities.
2. Builds the payload from that review, with a new random `nonce` and an expiry at
   most ten minutes ahead:

   ```json
   {"version":1,"purpose":"sbx-trust-approval","reviewId":"…","project":"…","nonce":"…","expiresAt":"2026-12-22T21:35:00Z"}
   ```

3. Asks the person to confirm, and signs the UTF-8 bytes of the payload with ECDSA
   over SHA-256. In CryptoKit that is `signature(for:)` and its `derRepresentation`.
4. Passes the result to `sbx trust enroll --approval -`, with the same flags as the
   review:

   ```json
   {"version":1,"approver":"<fingerprint>","payload":"<base64 of the signed bytes>","signature":"<base64 of the DER signature>"}
   ```

Both formats are in [`schema/approval-v1.json`](schema/approval-v1.json). sbx
compiles the plan again. It refuses an approval that was altered, has expired,
was used before, comes from an unregistered key, or names another project or
review. The review ID alone approves nothing.

- **sbx sees a signature, not a person.** The app must keep its key where every
  signature needs the person, such as the Secure Enclave with user presence.
- **Removing an app stops new approvals only.** Grants it approved stay until
  `sbx trust revoke`, which always needs a terminal.
- **It has the same limit as every approval.** Code with unrestricted access to
  your account can still change the grant store or drive a terminal. See
  [The safety model](#the-safety-model).

### `up`, `ls`, `check`, `logs` and `logins`

The default run directory is `~/.sbx-runs`. An approved `up` creates it if
needed. To override the default, pass an existing absolute `--run-store`
directory with mode 0700 owned by your account. Keep the run store outside the
checkout and separate from the grant store. The supervisor records the store, run,
lifetime and resource identities before starting workloads. Each mutation locks
one run. The journal survives process exit and retains a record of successful
cleanup.

By default `up` runs in the foreground. It prints a versioned JSON result after startup,
with the run ID, revision, status, listener origins, workload endpoints and log path, then keeps
supervising the run. Use a second terminal to read status and logs or request
shutdown. Ctrl-C, an elapsed TTL, or an enabled tree-disappearance policy also
drains the run.

```sh
sbx up --tree "$checkout"
# In a second terminal, using the same tree and run store
sbx ls --tree "$checkout"
sbx status --tree "$checkout"
sbx status --watch --tree "$checkout"
sbx check --tree "$checkout"
sbx logs "$run_id" --tree "$checkout"
sbx down --tree "$checkout"
sbx gc --tree "$checkout"
sbx gc --apply --tree "$checkout"
```

`status`, `check` and `down` select the tree's sole active run when the ID is
omitted. If several runs match, use `ls` to find the opaque run ID and supply
it. An explicit ID also selects retained journal records.
`ls --all` lists the selected store. Status becomes `unknown` when the latest
readiness evidence expires. The `pending` field of `ls` lists the IDs of runs
whose cleanup did not finish. They stay `stopping` until `down` or `gc --apply`
completes it. Logs capture bounded native output and recent
container output when the engine logging driver supports reading it.
`down` and `gc` read the journal directly, so they also work after an overlay
edit or grant revocation. Use the recorded canonical tree path if the tree has
vanished. GC previews eligible runs by default and rechecks eligibility under
the run lock for `--apply`. Unreachable engines leave cleanup pending.

### Lifetimes and background runs

```sh
sbx up --detach --ttl 600 --tree "$checkout"        # returns when the run is ready
sbx extend "$run_id" --ttl 600 --tree "$checkout"   # at least 600 more seconds from now
```

`up --detach` prints the same JSON as `up` once the run is ready, then exits 0.
The supervisor keeps running in its own session, so the run survives the
terminal or program that started it. If the start fails, `up --detach` reports
the same error and exit code as `up`. Ctrl-C before the run is ready stops the
start and cleans up. Later errors go to the journal, so read them with `status`.

The supervisor ends a run at its expiry and cleans it up. The approval sets the
limit:

| `instance` in the overlay | Lifetime without `--ttl` | Longest lifetime |
| --- | --- | --- |
| `ttlSeconds: 600`, `maxTtlSeconds: 3600` | 600 seconds | 3600 seconds |
| `ttlSeconds: 600` | 600 seconds | 600 seconds |
| `maxTtlSeconds: 3600` | 3600 seconds | 3600 seconds |
| Neither | No expiry | No limit |

`maxTtlSeconds` needs `sandbox/v1alpha2`. Adding or changing it needs a new
trust review. The limit counts from the start of the run, so extending again and
again can't pass it. A longer request fails with `RUN_LIFETIME_LIMIT` and
changes nothing. With `ttlSeconds` alone, a run can be extended only if `--ttl`
started it with a shorter lifetime.

`extend` prints the `expiresAt` that now applies, in milliseconds. It never
moves an expiry closer, and a run without an expiry stays that way, with
`expiresAt: null`. If it fails with `CONTROL_UNAVAILABLE`, read `expiresAt` from
`status` before you rely on either value.

A lifetime is enforced only while the supervisor is alive. If the supervisor
itself is killed or the machine restarts, run `gc --apply`.

### `status`

`sbx status` prints one JSON document for the chosen run. `run` is the stored
record summary, as `ls` shows it. `live` says whether the run's supervisor
answered. When it did, `supervisor` holds its current `state`, `reason`,
`step`, `generation`, `observedAt`, `buildGeneration`, `jobs` and `workloads`.
The answer carries no environment values, passwords or URLs. A supervisor
that does not answer within two seconds counts as not live.

`sbx status --watch` prints the run's events as JSON lines. It prints the
events already in the file, then each new one. It ends when the run is
`stopped` or `failed`, or on Ctrl-C, and exits 0. It reads the events file and
the journal only, so it never waits on the supervisor. It accepts the file
only as a private regular file owned by your account and never follows a
link. It reads no further than the 256 KiB limit and prints the `truncated`
line when there is one. A run that never reaches a final state keeps the
watch open until Ctrl-C.

### `exec`

`sbx exec "$run_id" --workload web --shell` opens a shell in a running service.
To run one command, name it after `--`:

```sh
sbx exec "$run_id" --workload web -- npm run migrate
```

The command gets your input with `--interactive` and a terminal with `--tty`.
Full-screen programs, window changes and Ctrl-C work as they do in your own
terminal. Without `--tty`, standard output and standard error stay separate.
`sbx` prints nothing on standard output itself, and exits with the command's own
exit code. If `sbx` fails, it exits with 1 or 2 and prints a JSON error on
standard error. sbx does not record the output.

| | Container | Native service |
| --- | --- | --- |
| Where it runs | Inside the container, as its user. | **On this machine, as you.** Nothing confines it. |
| Environment | The container's, which can include secrets. | The service's, with its private `HOME` and `TMPDIR`. Variables that hold a secret are left out, and named on standard error. `PATH`, `TERM` and the locale come from you when the service does not set them. |
| Shell that `--shell` opens | `bash`, `ash` or `/bin/sh`. | Yours, from `SHELL`. |

Every command starts with a check. The live run confirms that its plan and grant
are unchanged, then `sbx` confirms the run, its generation and the container's
ownership marks. `sbx trust review` lists an `exec` row for each service, with
`confinement` set to `container` or `none`. Approving it allows any command.

Closing `sbx` ends the command and never the service. Two limits apply:

- A force-quit (`kill -9`) leaves no time to end the command. In a container it then runs until the run ends. A native one is yours to stop.
- To end a command, a container needs `/bin/sh`, `tr` and `/proc`. Without them, or if the command cleared its environment, `sbx` reports `EXEC_ABANDONED`. A background process that cleared its environment can't be found at all.

Docker, Podman, Apple's `container` and native services are supported. Kubernetes and plug-in engines
are not.


### `image pull`

`sbx up` never pulls. To get an image first, pin its digest in the plan, approve
the plan, then pull that exact reference:

```sh
sbx image pull docker.io/library/busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
```

It prints JSON lines. The last line of a pull that worked is the result:

```json
{"version":1,"type":"progress","reference":"…","layers":3,"layersDownloaded":1,"downloadedBytes":5242880,"totalBytes":20971520}
{"version":1,"type":"result","reference":"…","digest":"sha256:…","id":"sha256:…","pulled":true}
```

- **Only approved digests.** The reference must match the plan character for
  character. Anything else stops with `TRUST_IMAGE` before sbx contacts the
  engine. A tag alone stops with `IMAGE_REFERENCE`, even when it is approved.
- **`--profile`** selects which profile's images count, as it does for `up`.
- **`pulled`** is `false` when the engine already held the image. sbx then
  contacts no registry. If the workload sets a `platform`, sbx always asks for it.
- **`totalBytes`** covers the layers whose size is known so far, so it can grow. It
  is `null` before the first.
- **Public images only.** sbx sends no registry credentials. Pull a private image
  with the engine's own command. [Apple's `container`](#apples-container) differs.
- **Docker, Podman and Apple's `container` only.** Kubernetes and plug-in engines stop with
  `PROVIDER_CAPABILITY`.
- **The image stays.** It belongs to no run, so `down` and `gc` leave it on the
  engine.

### `machine`

A blank machine is a plain Linux container with no project behind it. `machine
create` writes a template: a private folder under `~/.sbx-machines` that holds one
overlay. It prints that folder as `tree`, and every other command takes it as `--tree`:

```sh
image=docker.io/library/busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
sbx machine create blank --image "$image"
tree=~/.sbx-machines/blank
sbx trust review --tree "$tree"
sbx trust enroll --tree "$tree"
sbx image pull "$image" --tree "$tree" --docker-socket "$socket"
sbx up --detach --tree "$tree" --docker-socket "$socket"
sbx exec <run-id> --workload machine --tty --interactive --shell --tree "$tree"
sbx down <run-id> --tree "$tree" --docker-socket "$socket"
```

- **Use Docker, Podman or Apple's `container`.** On Kubernetes and plug-in engines a machine can start, but
  `exec` can't open it.
- **Approval is per template.** One approval covers every run of it. Another template,
  or a change to the image or the limits, needs a new one. The approval covers the
  path of the copied files, not what is in them.
- **Limits:** 2 GB of memory, 2 CPUs and, except on Kubernetes, 512 processes. An
  engine that can't apply them refuses the run. An engine from a plug-in gets none:
  add its own `engineOptions` block to the template before you approve it.
- **Lifetime:** one hour. `up --ttl` and `extend` can take it to eight hours.
- **`--files <directory>` copies a folder into the template**, and the machine sees
  that copy read-only at `/files`. Later changes to the folder don't reach it. The
  copy leaves out secrets, links, what `.gitignore` hides, and dependency and
  output folders. `skipped` counts them. It takes at most 4096 files, 16 MiB in one
  file and 128 MiB in all. This needs Docker: the other engines
  can't mount it.
- **The image must have `sh`**, and must not set an entrypoint that changes the
  command. Commands run as the image's user, which is often root. With `--files`
  they start in `/files`, unless you pass `--cwd`.

> [!IMPORTANT]
> This is a clean workspace, not strong isolation. The machine shares the engine's
> kernel, except on [Apple's `container`](#apples-container), and it can reach the internet,
> except on Kubernetes. Don't run code in it that
> you wouldn't run in any other container.

`down` removes the container, its network and its volumes. The template, its copy of
the files, the pulled image and the run's record stay. `machine remove` deletes the
template and refuses while the run store holds a live run of it. If the template
vanishes some other way, its run stops.

### `logs --follow`

`sbx logs "$run_id" --follow` prints one JSON object per line with `version`,
`type` and `cursor`. It starts with the output sbx kept, continues with new
output, and ends when the run does. On a finished run it prints what was kept
and exits 0.

| `type` | Meaning |
| --- | --- |
| `output` | Output of one `workload`, a service or a job. `stream` is `stdout`, `stderr` or `combined`. `data` holds the bytes in Base64, because output need not be text and a chunk can end inside a character. They are exact for native processes. For containers they are what the engine stored, and Docker replaces bytes that are not valid UTF-8. |
| `gap` | Output is missing here. `reason` says why. |
| `end` | The run ended. `status` is its final state. |

`output` and `gap` lines also carry `at` and `sequence`. The sequence counts the
records of one workload. Lines of one workload are in order. Lines of different
workloads are merged by time. To resume, pass the `cursor` of the last line you
handled to `--since`.

| `reason` | Meaning |
| --- | --- |
| `OUTPUT_DROPPED` | `dropped` records are gone. sbx keeps between 1 and 2 MiB of the newest records for each workload, and older ones make room. |
| `OUTPUT_INTERRUPTED` | The engine's stream broke, the container started again, or sbx stopped the container. Output may be missing or repeated at this point. What a container writes while sbx stops it is not recorded. |
| `OUTPUT_WITHHELD` | The workload receives a secret, so sbx records none of its output. |

Test passwords, generated values and secrets are replaced with `[redacted]`, even
when one is split between two chunks. Docker, Podman and Apple's `container` stream as output arrives.
Kubernetes and plug-in engines are read every two seconds once the run is ready,
at most 60 lines at a time, with both streams as `combined`.

A reader that falls behind doesn't slow the run. It gets an `OUTPUT_DROPPED` line
for what it missed.

The kept output stays in the run store after the run ends, in a private directory
beside the run log. `down` and `gc` don't delete it.

`sbx logs` without `--follow` is unchanged: one JSON document with the first 128
KiB of the whole run.

### `watch`

`sbx watch --all` follows every run in the store from one process. Each line is
one JSON object with `version`, `sequence`, `at`, `cursor` and `type`.

| `type` | Meaning |
| --- | --- |
| `snapshot` | Always the first line. `runs` holds the current state of every selected run. `resumed` says whether `--since` was used. |
| `run` | One run changed: its status, expiry, links, workloads or cleanup. `run` replaces what you held for that ID. |
| `event` | One entry of a run's event file, as `status --watch` prints it. It is history and never changes the state. |
| `gap` | Something can't be replayed. `run` names the run and `reason` says why. |
| `usage` | What the workloads of one run use. Only with `--usage`. |
| `heartbeat` | Nothing changed for a while. |

`sequence` rises by one on each line, so a missing number means a lost line. To
resume, pass the `cursor` of the last line you handled to `--since`. The stream
sends a new snapshot and then the events you missed, and `sequence` continues.
A cursor from another store fails with `WATCH_CURSOR`.

The `gap` reasons are `EVENTS_TRUNCATED` (the event file reached 256 KiB),
`EVENTS_RESET` or `EVENTS_INVALID` (the file was replaced or is not private),
`RUN_MISSING`, `RUN_REPLACED` and `RUN_RECORD_INVALID`. After a gap, trust the
state in `snapshot` and `run` lines.

A run with `cleanup.pending` still has resources or processes to remove. The
stream carries no environment values, passwords, log paths, process IDs or
container IDs. Without `--usage` it reads the journals only. It never waits on a
supervisor.
Each workload has a `generation` that changes whenever it starts again.
With the default store, it also waits for the first run to create the store. It
ends on Ctrl-C, or at the next line after its reader goes away.

#### Resource use

`sbx watch --all --usage 5` also asks each live run what it uses, every five
seconds. Without `--usage`, nothing is measured.

```json
{"type":"usage","run":"…","answered":true,"workloads":{"web":{
  "generation":"…","sampledAt":"2026-12-22T20:29:24.323Z","cpuSeconds":1.5,"memoryBytes":4194304,"memoryLimitBytes":"none",
  "networkReceivedBytes":486,"networkSentBytes":84,"processes":3}}}
```

- **`unavailable`** stands for a value that could not be measured. It is never
  reported as zero. `sampledAt` is then `null` if nothing was measured, and
  `answered` is `false` if the run's supervisor could not be asked. Kubernetes and plug-in engines report `unavailable` for every value.
- **`cpuSeconds`** and the network values are totals since the workload started.
  To get a rate, divide the difference between two samples of a workload by the
  time between their `sampledAt`. Start again when `generation` changes.
- **`memoryBytes`** leaves out cached files that a container can drop, where the
  engine reports them. `memoryLimitBytes` is `none` without a limit.
- **A native service** is measured by its process group. Memory that its
  processes share is counted once for each. CPU time comes in steps of 0.01
  seconds. Network use is `unavailable`.
  A process that ends before a sample sees it is missing from `cpuSeconds`, so
  builds and other short commands are undercounted. Processes that leave the
  group, and commands started by `sbx exec`, are not counted.

Samples are not kept, so `--since` never replays them. A client that reads
slowly gets only the newest sample of each run.

### `capabilities`

`sbx capabilities` prints what the installed version supports, without reading
a checkout, a store or an engine. `features` maps each feature a client may
depend on to the version of its contract. Check it before you use a feature.

### `down` and `gc`

`sbx down` tries three things in order:

1. It takes the run lock and cleans up from the journal. This works when no
   supervisor is running.
2. If a supervisor holds the lock, it sends `drain`. The supervisor replies
   that it accepted, then stops the run as it does on Ctrl-C.
3. If the endpoint is absent, does not reply within two seconds, or fails
   authentication, it writes the stop file that the supervisor also watches.

After step 2 or 3, `down` waits up to 20 seconds in total for the lock, then
confirms cleanup from the journal.

**Cleanup follows the journal, not today's settings.** At `up` the journal
records the provider behind each port: the instance name, type, version and the
options that reach it on this machine, such as the socket path. It also records
the engine identity. `down` and `gc` reopen that provider from the record. They
don't need the tree, the settings files or `--docker-socket`, and changing your
bindings can't strand a run. Before anything is removed, the engine must report
the recorded identity. If it doesn't, nothing is removed, the run reports
`ENGINE_CHANGED` and its record stays. A record whose provider type is no longer
installed fails with `PROVIDER_UNKNOWN` and also stays. `--docker-socket` still
works as an explicit override, and the identity check applies to it too. A run
recorded before this field existed has no provider in its journal. For it,
`down` and `gc` use `--docker-socket` or the machine and private settings, as
before. The machine's settings files must still parse.

### `recipes`, `providers`, `config`, `detect` and `plugin`

| Command | Described in |
| --- | --- |
| `recipes` | [Recipes](#recipes) |
| `providers ls`, `providers test`, `config explain` | [Settings files and precedence](#settings-files-and-precedence) |
| `config render` | [Writing the overlay in CUE, Jsonnet or Pkl](#writing-the-overlay-in-cue-jsonnet-or-pkl) |
| `detect`, `init --detect` | [Detection](#detection) |
| `plugin add`, `plugin ls`, `plugin remove`, `plugin test` | [Installing and using a plug-in](#installing-and-using-a-plug-in) and [The conformance gate](#the-conformance-gate) |

## Engines

An engine runs the workloads of a run. `runtime` is bound to one container
engine for each run, and `processes` to the native engine beside it. The same
overlay runs on each container engine. Only the settings change.

| | `docker` | `podman` | `apple` | `kubernetes` | `native` |
| --- | --- | --- | --- | --- | --- |
| Runs | Containers | Containers | Containers in one virtual machine for each run | Pods on a local cluster | Host programs |
| Supported on | Docker Engine 28+ on Linux. Docker Desktop with Engine 28+ on macOS. | Podman 6.2+ on Linux, rootless or rootful | Apple's `container` 1.8+ on a Mac with Apple silicon | A cluster on this machine. kind is tested. | macOS and Linux |
| Reached through | A local Unix socket | A local Unix socket | One pinned `container` program | One pinned `kubectl` | Nothing |
| Set up with | `--docker-socket`, or an instance with `socket` | An instance with `socket` | An instance with `container` | An instance with `context` and `kubectl` | Nothing. It is the default. |
| Endpoints | Published by the engine on `127.0.0.1` | Published on `127.0.0.1` and read back | Published on `127.0.0.1` | `kubectl port-forward` on `127.0.0.1`, TCP only | The program binds `127.0.0.1` itself |
| Outbound network | Allowed | Allowed | Allowed | Denied, where the cluster enforces `NetworkPolicy` | Allowed |
| Tree mount | Yes | No | No | No | Not applicable: it runs in the tree |
| Engine options | [Nine](#engine-options) | The same, without `platform` | The same, without `platform` | `resources` | None |
| Engine identity | Daemon ID | `podman:rootless:<digest>` or `podman:rootful:<digest>` | `apple:<digest>` of the service's data folder | Context, `kube-system` UID and server URL | None |

Rules that hold on every engine:

- Engines are local only. See [The safety model](#the-safety-model).
- Images must already be on the engine. A run pulls and builds nothing itself.
  [`image pull`](#image-pull) gets one approved image first.
- Every object is created from a journaled intent and removed by exact ID and
  ownership marks.
- A changed engine identity stops cleanup with `ENGINE_CHANGED`.

### Docker

Docker is the default type of the `runtime` port. It has no default socket, so
no engine opens until you name one. Pass `--docker-socket` to `doctor`, `up`,
`providers` or `init --detect`, or define an instance in machine settings:

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
providers:
  docker-local:
    type: docker
    socket: /var/run/docker.sock
defaults:
  docker: docker-local
bindings:
  runtime: docker-local
```

```sh
sbx doctor --tree "$checkout" --docker-socket /var/run/docker.sock
sbx providers test docker-local
```

- The socket is an absolute path to a local Unix socket (`ENGINE_SOCKET`
  otherwise). Docker over TCP is refused, even on loopback (`PROVIDER_REMOTE`).
  Docker Desktop on macOS also offers a socket for each user at
  `~/.docker/run/docker.sock`.
- The engine must report Linux containers and version 28 or newer. On macOS it
  must be Docker Desktop. Anything else fails with `ENGINE_UNSUPPORTED`.
- The run uses preloaded Linux images, a run-owned bridge network, named
  volumes and engine-assigned publications on `127.0.0.1`.
  [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/)
- A Compose healthcheck must be an explicit `CMD` argv list.
- Docker alone has the `mount` capability.
- `down` and `gc` reopen the engine from the run journal. They need
  `--docker-socket` only for a run recorded without a provider, or as an
  explicit override.
- Container and network cleanup use full Docker IDs. Docker uses `Name` as the
  local volume key, so sbx allocates an opaque key and verifies the returned
  key, creation time and ownership labels before removal. Docker exposes
  inspection and deletion as separate operations.
  [Docker Engine API](https://docs.docker.com/reference/api/engine/version/v1.48/)

### Podman

The `podman` type runs containers on a local Podman service. It uses Podman's
Docker-compatible API, so it shares the Docker adapter. It needs Podman 6.2 or
newer on Linux. Rootless and rootful services both work.

Start the API socket, load the images, and name the socket in machine settings:

```sh
systemctl --user enable --now podman.socket   # rootless: $XDG_RUNTIME_DIR/podman/podman.sock
podman pull docker.io/library/busybox:1.37
```

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
providers:
  podman-local:
    type: podman
    socket: /run/user/1000/podman/podman.sock
defaults:
  podman: podman-local
bindings:
  runtime: podman-local
```

A repo can then ask for `runtime: {type: podman}`. There is no flag for the
Podman socket and no default socket: each user has their own. `--docker-socket`
always means Docker. `doctor`, `providers test`, grants and run journals name the
instance as they do for Docker, and `down` and `gc` reopen it from the journal.

What differs from Docker:

- **Identity.** sbx asks `/version` and Podman's own `/libpod/info`. The service
  must name itself `Podman Engine`, be 6.2 or newer and run on Linux. Podman has
  no daemon ID, so the identity is `podman:rootless:<digest>` or
  `podman:rootful:<digest>`. The digest covers the host name and the storage
  paths. A service with other storage is another engine, and a run stops with
  `ENGINE_CHANGED`. An upgrade keeps the identity.
- **Linux only.** A published port lands where the service runs. On macOS and
  Windows that is a virtual machine, not this machine's loopback, so the
  provider fails with `ENGINE_UNSUPPORTED` there.
- **Loopback is proven, not assumed.** A Podman network cannot default a
  publication to `127.0.0.1` as a Docker bridge can. Every publication names
  `127.0.0.1`. After each start sbx reads the bindings back from the container
  list and from the container itself. If any is on another address, it stops the
  workload and fails with `ENGINE_PUBLICATION`.
- **Volumes** are passed as named binds (`<volume>:<target>:ro|rw[,nocopy]`),
  because Podman ignores `nocopy` on a mount. A mount target that holds a colon
  is refused.
- **Health checks.** Podman ignores `start_interval`. Checks in the start period
  run at the normal interval.
- **`platform`** is not an engine option. See [Engine options](#engine-options).

Rootless notes: the service runs as you, and so do the containers. Memory, CPU
and process limits need cgroup v2 with those controllers delegated to your user.
A `ulimits` value above your own hard limit fails at start. Ports below 1024
inside a container are fine, because sbx lets Podman choose the loopback port.

### Apple's container

The `apple` type runs each sandbox in a virtual machine (VM) of its own, with
[Apple's `container`](https://github.com/apple/container) 1.8 or newer on a Mac
with Apple silicon. By default, every container of the run is inside one VM, in a small
Docker engine that sbx starts there. Docker Desktop is not needed.

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
providers:
  vm:
    type: apple
    container: /usr/local/bin/container
bindings:
  runtime: vm
```

```sh
container system start
sbx trust review --tree "$tree"     # shows the engine image under providers.runtime.isolation
sbx trust enroll --tree "$tree"
sbx image pull <engineImage> --tree "$tree"   # once for each release of sbx that names a new one
sbx image pull <repository>@sha256:<digest> --tree "$tree"
sbx up --detach --tree "$tree"
```

`instance.isolation` in the overlay says how the containers of a run share VMs. It
needs `sandbox/v1alpha2`:

| `instance.isolation` | Meaning |
| --- | --- |
| Not set | The engine decides. `apple` uses one VM for the run. |
| `shared-vm` | One VM for the run. An engine that can't do that is refused with `PROVIDER_CAPABILITY`. |
| `vm-per-container` | One VM for each container. An engine that can't do that is refused with `PROVIDER_CAPABILITY`. |

Setting or changing it needs a new review. `status` and `ls` report the mode in use
as `isolation`.

With `vm-per-container`:

- **Containers call each other by name**, as they do in one VM, whichever starts first.
  They reach every port of each other, except 64000 to 64511, which sbx uses.
  Programs on this Mac reach only the endpoints of the plan.
- **Containers can't share a volume.** Such a plan is refused with `INVALID_ATTACHMENT`.
- **It takes more memory and time.** Each VM has its own engine and its own copy of the
  image. All VMs start before the first container does, four at a time. A run has
  at most 64.

- **Program.** `container` is an absolute path and is never searched for. Approval
  pins it by path and SHA-256, as it does `kubectl`. A changed program stops with
  `TRUST_PROVIDER` or `ENGINE_CONTAINER`.
- **Network.** Each run gets an Apple network of its own, so the VMs of one run can't
  reach the VMs of another. Outbound traffic is allowed.
- **Ports.** Apple's `container` publishes on `127.0.0.1` only. The ports are reserved when the
  VM starts. If a client closes its sending side before the reply arrives, the reply
  is lost. Browsers and WebSocket clients don't do that.
- **Memory.** The VM gets the memory limits of its containers added up, plus 512 MB
  for the engine, and at least 2 GB. A container without a limit counts as 512 MB.
  The VM never gets more than half of this Mac's memory. A VM for a single container gets at
  least 1 GB, and a run whose VMs would need more than half in total is refused with `ENGINE_REQUEST`.
- **Images** must be for `linux/arm64`. They are copied into the VM at each start, which
  takes a few seconds for a large image.
- **`image pull`** uses Apple's own command, so it can use registry logins that you
  saved with that command. It reports no progress between start and result.
- **Not available:** `mount`, so also `machine create --files`, volumes that outlive the
  run, and `platform`.
- **Sockets.** sbx talks to each VM through a socket below `~/.sbx-vms`, which only
  you can open. `down` and `gc` remove it with the VM.

> [!IMPORTANT]
> A VM has its own Linux kernel, so a container does not share one with other
> sandboxes. The containers of one run share that kernel, unless each has a VM of
> its own. The engine inside a VM
> runs with full rights over the VM. This setup has not had a separate security
> review, so don't rely on it to contain code that you don't trust.

### Kubernetes

The `kubernetes` provider type runs the container workloads of a plan on a
cluster on this machine. The same `sandbox.yaml` runs on Docker or on the
cluster. Only the settings change. [kind](https://kind.sigs.k8s.io/) is the
tested cluster tool. k3d, minikube and Docker Desktop may work and are untested.
`providers test` names the tool it found.

Set up a kind cluster and load the images the plan uses. sbx never pulls or
loads an image on a cluster:

```sh
kind create cluster --name sbx
# once for each image of the plan
docker save --platform linux/arm64 busybox:1.37 -o busybox.tar
kind load image-archive busybox.tar --name sbx
```

Use the platform of the cluster's nodes: `linux/arm64` or `linux/amd64`. The
shorter `kind load docker-image busybox:1.37 --name sbx` is fine when Docker
holds the image for one platform only. It fails with `content digest ... not
found` when Docker uses the containerd image store and holds a multi-platform
image.

Your machine says where the cluster is and which `kubectl` reaches it:

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
providers:
  docker-local:
    type: docker
    socket: /var/run/docker.sock
  kind-dev:
    type: kubernetes
    context: kind-sbx                 # must point at a cluster on this machine
    kubectl: /usr/local/bin/kubectl   # absolute path, never searched for
    kubeconfig: /home/me/.kube/config # optional, defaults to ~/.kube/config
    namespacePrefix: sbx-             # optional, the default
defaults:
  docker: docker-local
  kubernetes: kind-dev
bindings:
  runtime: docker-local
```

The repo picks engines by type, and offers the cluster under a profile:

```yaml
# .sbx/config.yaml
apiVersion: sbx.config/v1alpha1
bindings:
  runtime: {type: docker}
profiles:
  k8s:
    bindings:
      runtime: {type: kubernetes}
supports:
  runtime: [docker, kubernetes]
```

```sh
sbx providers test kind-dev      # identity, the cluster tool found, capabilities
sbx validate --profile k8s       # fails early when the plan needs what the cluster cannot do
sbx trust review --profile k8s   # the grant pins the provider type and kubectl
sbx up --profile k8s             # same app, now in its own namespace
```

**What each resource becomes.**

| Resource | Docker | Kubernetes (local cluster) |
| --- | --- | --- |
| Run boundary | Labels on every object | One namespace for each run network, named `<prefix><object token>` |
| Network | Bridge network | The namespace, with a `NetworkPolicy` that allows traffic inside it and DNS only |
| Volume | Named volume | `PersistentVolumeClaim` in the namespace, 1Gi, default storage class |
| Workload | Container | One bare `Pod` with `restartPolicy: Never`, and a headless `Service` for each network alias |
| Endpoint | Published on `127.0.0.1` | `kubectl port-forward --address 127.0.0.1`, started and owned by sbx |
| Health | Engine health check | Readiness probe that runs the health command |
| Engine identity | Daemon ID | Context name, UID of the `kube-system` namespace, and server URL |
| Cleanup proof | Exact ID and labels | Exact UID and labels. A delete carries the UID as a precondition |

**Safety rules.**

- The cluster must be local. Before any other call sbx reads the context's
  server URL with `kubectl config view --minify`. The host must be `127.0.0.1`,
  `::1` or `localhost`, over HTTPS, with no proxy. Anything else fails with
  `PROVIDER_REMOTE`. No setting allows a remote cluster. Every later call names
  that server itself, so a kubeconfig that changes afterwards cannot redirect it.
- A context that uses a credential plug-in (`exec` or `auth-provider`) is refused
  with `ENGINE_UNSUPPORTED`. sbx starts no program but `kubectl`.
- `kubectl` comes only from machine or private settings. It must live outside the
  tree. The grant and the run journal pin it by real path and SHA-256. sbx hashes
  it before use and again when the file changes. A different program fails with
  `TRUST_PROVIDER` at `up` and with `ENGINE_KUBECTL` afterwards.
- Every call passes `--context`, `--kubeconfig`, `--request-timeout` and
  `--server`. It runs without a shell, with an empty environment, in its own
  process group, with a time limit and bounded output. Manifests go in as JSON on
  stdin.
- A journal ID holds the object's kind, namespace, name and UID. A namespace is
  deleted only when its UID still matches. The delete request carries the UID as
  a precondition, so the API server refuses it if another namespace took the
  name. sbx then waits until the namespace is gone.
- A pod never has `privileged`, `hostNetwork`, `hostPID`, `hostIPC`, a `hostPath`
  volume or a `hostPort`. Each pod drops all capabilities and adds back five:
  `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID` and `SETUID`. An official database
  image needs them to own its data directory and switch from root to its own
  user. No option adds another. Each pod forbids privilege escalation, uses the `RuntimeDefault` seccomp profile, mounts
  no service account token and gets no service links. The namespace enforces the
  `baseline` Pod Security Standard as a second check. Images may run as root.
- An endpoint is never a `NodePort`, `LoadBalancer`, `Ingress` or host port. sbx
  picks a free loopback port and starts the port-forward as its own process. The
  journal records it before it starts. The listener-ownership proof covers it,
  and the supervisor starts it again if it exits.
- A changed cluster identity blocks cleanup with `ENGINE_CHANGED`, as on Docker.
- `down` and `gc` reopen the cluster from the run journal alone, with the pinned
  `kubectl`.

**Limits.**

- **NetworkPolicy enforcement depends on the cluster's network plug-in.** sbx
  writes the policy for every run and cannot see whether it is enforced. Recent
  kind releases enforce it. On a plug-in that does not, pods of different runs
  can reach each other.
- **No outbound traffic. This differs from Docker.** On Docker a workload can
  reach the internet and the host. On a cluster that enforces the policy it can
  reach only the other workloads of its run, and DNS. A workload that downloads
  something at start, or calls an outside API, works on Docker and fails here.
  No setting opens it.
- **Images are local only.** Each pod uses `imagePullPolicy: Never`. An image that
  is not on every node fails with `IMAGE_NOT_LOCAL` and the command that loads
  it. A node lists a loaded image after a few seconds. A node that holds very
  many images lists only the largest.
- **No builds.** As on Docker, an image must exist before `up`.
- **TCP endpoints only.** A port-forward carries TCP. A plan with a UDP endpoint
  fails `validate` with `PROVIDER_CAPABILITY`.
- **Workload names are DNS labels.** A workload ID or alias with an uppercase
  letter, a dot or an underscore is refused, because the Service takes that name.
- **Few capabilities.** A workload that needs a capability outside the five
  above, such as binding a port below 1024 as a non-root user or `NET_RAW` for
  `ping`, will not work.
- **Health is a readiness probe only.** No liveness probe is set, so the cluster
  never restarts or kills a workload. sbx supervises it.
- **Cost.** Each API call starts `kubectl` once. A removal waits until the object
  is gone, so `down` takes several seconds.

### Native

The `native` type fills the `processes` port. It needs no setup and takes no
options and no engine options. `doctor` reports
`NATIVE_PLATFORM_UNSUPPORTED` on any platform but macOS and Linux.

Native workloads on macOS and Linux get a private home and temporary directory,
declared environment values, and approved executable paths. Run native programs
in the foreground so their descendants stay in the supervised process group.
Configure the app to bind to `127.0.0.1` and its automatically assigned port
using `SBX_HOST`, `SBX_PORT`, or typed arguments such as
`${services.dial.hostPort}`. Exit 98 after a bind collision to request a retry
with a fresh port. HTTP readiness uses the app's ordinary response status.
TCP readiness opens a connection without expecting a greeting.

Limits of the native engine:

- A native workload runs as your user, with your user's authority. It is not
  confined by the operating system. See [The safety model](#the-safety-model).
- An endpoint must be TCP on `127.0.0.1` at an automatically assigned port.
  Another shape fails with `RUN_UNSUPPORTED`.
- Each host executable must resolve through a directory given with
  `--exec-dir`. Pass checkout scripts as arguments to a pinned interpreter.
- sbx can't limit where a native program binds or what it reaches.

## Detection

Detection reads the files a repo already holds. `sbx detect` prints the facts.
`sbx init --detect` turns them into a draft overlay. `--suggest` adds
suggestions from an AI agent. Detection runs only when you ask for it. No other
command uses it.

### Detecting facts from repo files

`sbx detect [--tree <directory>] [--app <directory>] [--env-templates]
[--suggest [--suggest-file <pattern>]...]` reads the files a repo already holds and prints what they say about running it. It writes nothing and
runs nothing.

Small **detectors** each read one kind of file and report **facts**. A fact is
one claim with its source:

```json
{"kind": "service-need", "service": "postgres", "version": "16", "image": "postgres:16",
 "tier": "declared", "detector": "github-actions-services",
 "source": {"file": ".github/workflows/ci.yml", "line": 14, "quote": "image: postgres:16"}}
```

The fact kinds are `workload`, `start-command`, `test-command`, `build-command`,
`setup-command`, `port`, `runtime-version`, `service-need`, `environment-key`,
`migration-job`, `seed-job`, `health-path`, `package-manager`, `framework` and
`compose-file`. An `environment-key` fact holds a key name. No fact has a field
for an environment value. Commands and quotes have inline `KEY=value` pairs and
URL passwords replaced with `[redacted]`.

Every fact has one of four trust tiers, highest first:

| Tier | Meaning |
| --- | --- |
| `declared` | The file says how to run the app. |
| `configured` | Build or framework settings show commands, versions or tools. |
| `inferred` | A dependency suggests a backing service. |
| `suggested` | Prose or a guess, such as the name of a task. |

| Detector | Tier | Files | Facts |
| --- | --- | --- | --- |
| `compose` | declared | `compose.yaml`, `compose.yml`, `docker-compose.yaml`, `docker-compose.yml` at the root | Workloads, images, commands, port targets, environment key names, and a service need for an image a recipe knows. It uses the reader that `inventory` uses. |
| `dev-containers` | declared | `.devcontainer/devcontainer.json`, `.devcontainer.json` | Image or Dockerfile, runtimes from the image and from `features`, `forwardPorts`, the linked Compose file, `postCreateCommand` as a setup command, and `containerEnv` and `remoteEnv` key names. Comments and trailing commas are allowed. |
| `github-actions-services` | declared, configured | `.github/workflows/*.yml`, `*.yaml` | Declared: each `jobs.*.services` image, its ports and its `env` key names. Configured: versions from `setup-node`, `setup-python`, `setup-go`, `setup-java`, `setup-dotnet`, `setup-ruby`, `setup-bun`, `setup-deno` and `pnpm/action-setup`. |
| `gitlab-ci-services` | declared, configured | `.gitlab-ci.yml` | Declared: `services` at the top, under `default` and in jobs, and `variables` key names. Configured: the runtime of an `image` such as `python:3.12`. |
| `package-manifests` | configured, inferred | `package.json`, `pyproject.toml`, `requirements.txt`, `go.mod`, `Gemfile`, `Cargo.toml` | Configured: `dev` or `start`, `test` and `build` scripts as `npm run <name>` commands, `engines.node`, `packageManager`, runtime versions and frameworks. Inferred: a client library such as `pg`, `mysql2` or `ioredis` as a service need. |
| `lockfile-hints` | inferred | `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `poetry.lock`, `uv.lock`, `Pipfile.lock`, `Gemfile.lock`, `go.sum`, `Cargo.lock` | The package manager, and client libraries as service needs. |
| `procfile` | declared | `Procfile`, `Procfile.dev` | One workload and start command per process type. `web` also gets a port read from `PORT`. |
| `dockerfile` | declared | `Dockerfile`, `Dockerfile.*`, `*.dockerfile` | From the last stage: the runtime version of the base image, or a service need when the base is a service image, `EXPOSE` ports, `ENTRYPOINT` and `CMD` as the start command, the path of an HTTP `HEALTHCHECK`, `ENV` key names and `WORKDIR`. An `ARG` default fills in `$NAME`. `Dockerfile.worker` describes a workload named `worker`. |
| `kubernetes` | declared | YAML with `apiVersion` and `kind` under `k8s/`, `kubernetes/`, `kube/`, `deploy/`, `deployment/`, `deployments/`, `manifests/` and `charts/*/templates/` | Each Deployment, StatefulSet and DaemonSet as a workload with its image, container ports, `env` names, command and the path of an HTTP probe. Service ports go to the workload the selector picks. A file with `{{` is a Helm template and is skipped. Secret and ConfigMap data, `value`, `valueFrom` and `envFrom` are never used. Kustomize and Helm are not rendered. |
| `runtime-versions` | configured | `.nvmrc`, `.node-version`, `.python-version`, `.ruby-version`, `.go-version`, `.java-version`, `.tool-versions`, `mise.toml`, `.mise.toml`, `rust-toolchain`, `rust-toolchain.toml`, `go.mod` | The runtime version. An alias such as `lts/iron` gives the runtime without a version. The `toolchain` line of `go.mod` counts only when there is no `go` line. |
| `monorepo-tools` | configured | At the root: `pnpm-workspace.yaml`, `package.json` `workspaces`, `lerna.json`, `turbo.json`, `nx.json`, `go.work` and a Cargo `[workspace]`. Anywhere: Nx `project.json`. | Each member folder that exists as a workload with its `path`. Nx counts only a project of type `application`. `turbo.json`, `nx.json` and `lerna.json` also name the tool as a framework. |
| `framework-settings` | configured, inferred | `next.config.*`, `nuxt.config.*`, `vite.config.*`, `angular.json`, `manage.py`, `config/application.rb`, `src/main/resources/application.properties`, `.yml` and `.yaml`, `Program.cs`, `Properties/launchSettings.json` | Configured: the framework, a port the file states (Angular `serve`, Spring `server.port`, ASP.NET URLs), Spring's kind of database and services, and `launchSettings.json` key names. Inferred: the framework's default port, start command and health path. The script configs of Next, Nuxt and Vite are never opened. Their name is enough. |
| `migrations` | configured | Prisma, Knex, Sequelize, TypeORM, Drizzle, Alembic, Django, Rails, Flyway, Liquibase and golang-migrate files, and `*.sql` in `migrations/` or `seeds/` | A `migration-job` or `seed-job` with the tool's usual command, such as `npx prisma migrate deploy`. Plain SQL files give a job without a command. The kind of database comes from `prisma/schema.prisma`, `ormconfig.json`, `drizzle.config.*`, `alembic.ini`, `config/database.yml`, `flyway.conf` and `liquibase.properties`. Migration and seed files are never opened. |
| `env-templates` | inferred | `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, only with `--env-templates` | The key names. See below. |
| `task-runners` | suggested | `Makefile`, `justfile`, `Taskfile.yml`, `package.json` and `composer.json` scripts, `tox.ini`, `noxfile.py`, `Rakefile` | A task named like `dev`, `test`, `build`, `setup`, `migrate` or `seed` as a command, such as `make dev`. Only the name is read. In `package.json` it covers the scripts that `package-manifests` leaves out. |

An image is named after its recipe, so `postgres:16` in CI and `pg` in a
lockfile describe the same `postgres` service. An image without a recipe is
named after the image itself. The app described by the root folder is the
workload `web`. An image or version written as an expression, such as a CI
matrix value, is left out.

A job is named `migrate` or `seed` for the root app and `<folder>-migrate` for
another folder. A connection URL is read only up to its scheme, so
`jdbc:postgresql://...` gives `postgres` and nothing else. Commands are facts to
show you. `detect` never runs one.

#### Merge rules

- Facts with the same kind and subject describe one thing and are merged.
- The highest tier wins. Lower facts are kept under `overridden`, each with its
  source and `agrees: true` or `false`.
- Facts in the winning tier that agree share one result and all of their `evidence`.
- Runtime versions agree when one continues the other, or satisfies its range.
  `20` and `20.11.1` agree. So do `>=20` and `20.11`. The most specific version
  is kept, here `20.11.1`, with the evidence of both. `18` and `20` still
  disagree. So do two ranges with no exact version between them.
- Facts in the winning tier that disagree become a decision with the code
  `DETECT_CONFLICT`. It lists each candidate and its evidence. The fact stays in
  the list with the disputed fields named under `conflicts` and left empty. sbx
  never picks one.
- `inferred` and `suggested` facts carry `review: true`. A person must accept them.
- The output order is fixed and doesn't depend on the order of files or detectors.

In a monorepo, several folders can each hold an app. That is also a
`DETECT_CONFLICT` decision, of kind `app`. `--app <directory>` selects one.
Its workload is then `web`, and the manifests, lockfiles and Procfiles of the
other app folders are left out. Files at the root still count. A workspace file,
such as `pnpm-workspace.yaml`, adds its member folders to the same decision.

#### Env templates

An env template is read only when you pass `--env-templates`. The core then
keeps the key name of each line and drops the rest before any detector sees it.
A value, a comment or a line that is not `KEY=value` is never stored, logged or
quoted. The evidence quote is the key. Each key is an `inferred` fact that a
person reviews. `.env`, `.env.local` and every other real dotenv file are never
read, with or without the flag.

#### What detection reads and skips

The core walks the tree once and does every read. A detector gets only the text
of the files that match its patterns. It never touches the filesystem, starts a
process or uses the network. No repo code runs: no package script, no
`require`, no templating tool. Some files matter by name only, such as
`next.config.js` or a migration. A detector is told they exist and they are
never opened.

Detection skips these and never opens them:

- `.git`, `node_modules`, `vendor` and other dependency, build and tool folders,
  such as `dist`, `build`, `target`, `.venv` and `.next`.
- Secret-looking files: `.env` and `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`,
  `id_rsa*` and the other SSH key names, `.npmrc`, `.yarnrc.yml`, `.netrc`,
  `.pypirc`, `.pgpass`, `credentials*`, `secret*`, `*.tfvars`, `*.tfstate`,
  `kubeconfig`, and the folders `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker` and
  `secrets`.
- Env templates such as `.env.example`, unless you pass `--env-templates`.
- Anything a `.gitignore` in the tree hides.
- Every symbolic link, wherever it points.

The `.gitignore` support is a subset. It covers files at the root and in
folders, comments, `!` negation, a trailing `/` for folders, a leading or inner
`/` that anchors a pattern, `*`, `?`, `[...]`, `**` and backslash escapes. A file
inside an ignored folder can't be included again, as in Git. It doesn't read
`.git/info/exclude` or a global excludes file, and it doesn't know which files
are tracked.

| Limit | Value |
| --- | --- |
| `maxEntries`, directory entries looked at | 20,000 |
| `maxDepth`, folders below the root | 16 |
| `maxFileBytes`, one file read whole | 512 KiB |
| `maxPrefixBytes`, the part of a lockfile that is read | 256 KiB |
| `maxTotalBytes`, all reads together | 8 MiB |
| `maxFacts` | 2,000 |
| `maxDetectorFiles`, files one detector is given | 500 |
| `maxMilliseconds` | 10,000 |

A reached limit is listed under `limits.hit` with the code `DETECT_LIMIT`. A
file over `maxFileBytes`, a folder below `maxDepth` or a file past
`maxDetectorFiles` is left out and the scan goes on. The other limits stop the scan. A `.gitignore` over 64 KiB also stops
it, because its rules decide what is safe to open.

#### Output

```json
{
  "version": 1,
  "tree": { "root": "/work/lantern-shop", "kind": "git", "git": {} },
  "facts": [
    {
      "kind": "service-need", "service": "postgres", "version": "16", "image": "postgres:16", "tier": "declared",
      "evidence": [{ "detector": "github-actions-services", "file": ".github/workflows/ci.yml", "line": 14,
                     "quote": "image: postgres:16" }],
      "overridden": [{ "tier": "inferred", "detector": "package-manifests", "agrees": true,
                       "source": { "file": "package.json", "line": 13, "quote": "\"pg\" in dependencies" } }]
    }
  ],
  "decisions": [],
  "warnings": [],
  "skipped": { "env-template": 1 },
  "limits": { "maxEntries": 20000, "hit": [] }
}
```

`skipped` counts entries by reason: `folder`, `secret`, `env-template`,
`gitignored`, `symlink`, `depth`, `too-large`, `detector-limit`, `other-app`,
`special` and `unreadable`. A file a detector can't parse becomes a warning with its file and
line, and the other files still count. A warning can name a field and never
quotes a value. The
report format is published at [`schema/facts-v1alpha1.json`](schema/facts-v1alpha1.json),
and every detector's facts are checked against it.

`detect` exits 0 for a complete report. It exits 1 when the report has an open
decision or a reached limit, and still prints the whole report. It exits 2 for
invalid input, such as an `--app` outside the tree.

For the [worked fixture](test/fixtures/detect/worked), a Next.js and Prisma app
with CI service containers and no Compose file, the facts are: the `web`
workload with `npm run dev` from `package.json` line 6, `postgres` 16 from
`ci.yml` line 14 with Prisma and `pg` as agreeing evidence, `redis` 7 from
`ci.yml` line 20 with `ioredis` as agreeing evidence, the `migrate` job
`npx prisma migrate deploy` from `prisma/migrations`, Node 20 from `.nvmrc` and
the CI setup step, the frameworks `next` and `prisma`, and npm as the package
manager. With `--env-templates` and a `.env.example`, each of its keys, such as
`DATABASE_URL`, `REDIS_URL` and `STRIPE_SECRET_KEY`, is an inferred
`environment-key` fact for `web`.

### Drafting an overlay from detected facts

`sbx init --detect` turns the detected facts into a draft overlay for this
machine. The pipeline has four steps:

1. **Detect.** The detectors read the repo's files and report facts, as `sbx detect` does.
2. **Scan the machine.** sbx looks at what is installed: the bound container
   engine, the language runtimes and package managers on `PATH`, and the images
   the engine already holds.
3. **Match.** Each need is matched to something the machine has. Every choice
   records the rule that made it, the facts behind it and what the scan showed.
4. **Draft.** The choices become a `sandbox/v1alpha2` overlay with a comment on
   each line that names its evidence.

```sh
sbx init --detect --env-templates            # print the proposal
sbx init --detect --env-templates --write    # also create .sbx/sandbox.yaml
sbx validate                                 # compile the plan from the written overlay
```

Then review and enroll the tree, and start it with `up`, as for any overlay.
See [`trust`](#trust-1).

`init --detect` installs nothing, pulls nothing and starts nothing. It takes
`--tree`, `--app <directory>`, `--env-templates` and `--profile` as `detect`
does, and `--docker-socket <path>` to name the engine. Plain `init` and
`init --write` run no detection.

After `--write`, the plan is compiled from the overlay alone. Detection is not
run again, so a later change to `package.json` or a CI file changes nothing
until you draft again. Review and trust work as for any other overlay.

#### What the machine scan runs

The scan runs only programs that are already installed, and asks each one only
for its version:

| Looked for | Command |
| --- | --- |
| Node, Python, Ruby, Go, Java, Rust, PHP, Bun, Deno | `<tool> --version` (`go version` for Go) |
| npm, pnpm, yarn, pip, Poetry, uv, Bundler, Cargo | `<tool> --version` |
| The bound container engine | The same read-only identity request as `providers test`, then its list of local images |

- The names and arguments are fixed. Nothing in the repo can add or change one.
- A tool is taken only from an absolute `PATH` folder outside the tree. Relative
  and empty entries are dropped. A file that is in the tree, or a link that
  leads into it, is passed over. So `node_modules/.bin/node` is never run, even
  when it is first on `PATH`.
- Each command starts in `/`, without a shell, with a 3 second limit and 16 KiB
  of output. Its environment holds `PATH`, `HOME`, `LC_ALL` and settings that
  tell Corepack, Go and rustup not to download anything.
- A version manager shim answers from `/`, so it reports its default version and
  not the one a file in the repo selects.
- A macOS placeholder in `/usr/bin` that would offer to install the real tool
  counts as not installed.
- The engine is opened only if settings or `--docker-socket` name it. Nothing is
  created, pulled, started or removed. Without an engine the scan says so and
  goes on.

#### Matching rules

| Need | Rule | Result |
| --- | --- | --- |
| An app whose image a file names | `declared-image` | Container from that image. |
| An app with a start command, and its runtime installed at a version the repo accepts | `native-runtime` | Native. The port flag of a known dev server is bound to the run's port. |
| The same app, with the runtime missing or wrong, and the runtime image already local | `runtime-image` | Container from the runtime image, with the app folder mounted read-only. Always a `DETECT_MOUNT` decision. |
| A backing service that a recipe covers | `service-recipe` | Container at the version the facts name, with the recipe's generated password. |
| A backing service with no recipe | `service-image` | Container from the named image. |
| A backing service whose named version is not local, with another version of it local | `service-nearest` | Container from the nearest local version. Always a `DETECT_VERSION_NEAREST` decision. |
| A migration or seed job | `job-app-runner` | A `beforeReady` job in the app's runner, with the app's environment. It needs the database. |
| An env key that names one detected service, such as `DATABASE_URL` or `REDIS_URL` | `env-connection` | Bound to the run's address for that service, with its generated password. |

Runtime versions agree when one continues the other or satisfies its range. See
[Merge rules](#merge-rules). An installed `20.11.1` matches `.nvmrc` `20` and
`>=20`.

A need with no safe match becomes a decision. sbx never picks for you, never
pulls an image and never installs a runtime.

The decision codes are listed under [Detection codes](#detection-codes).

#### The proposal

`init --detect` prints JSON with `version: 1`:

| Field | Holds |
| --- | --- |
| `draft` | The overlay as YAML text, with its comments. |
| `overlay` | The same overlay as data. |
| `file` | Where `--write` puts it: `.sbx/sandbox.yaml`. `written` is set after a write. |
| `proposal` | One row per item: what is proposed, its tier and its evidence in a sentence. |
| `matching` | One row per choice: `item`, `runner`, `rule`, `why`, the `facts` and what the `machine` showed. |
| `decisions`, `unresolved` | The open decisions, each with a code, the item and a message. |
| `machine` | The scan: `engines`, `runtimes`, `managers` and `images`. |
| `warnings`, `limits` | As in the `detect` report. |

For the [worked fixture](test/fixtures/detect/worked) with a `.env.example`, on
a machine with Docker, Node 20.11.1 and local `postgres:16` and `redis:7`
images, the draft is:

```yaml
# DECISION NEEDED (DETECT_ENVIRONMENT): STRIPE_SECRET_KEY (from .env.example). Choose drop, or bind to a fake.
apiVersion: sandbox/v1alpha2
source: {kind: detected}
services:
  web:
    run: native          # evidence: package.json:6 (configured); node 20.11.1 matches .nvmrc:1
    argv: [npm, run, dev, --, --port, "${services.web.hostPort}"]
    endpoint: {port: auto}  # the run chooses the port and passes it as SBX_PORT
    needs: [migrate, redis]
  postgres:
    run: container       # evidence: .github/workflows/ci.yml:14 (declared); also prisma/schema.prisma:2 (configured), ...; postgres recipe
    image: postgres:16
    endpoint: {port: 5432}  # evidence: .github/workflows/ci.yml:18 (declared)
  redis:
    run: container       # evidence: .github/workflows/ci.yml:20 (declared); also package-lock.json:9 (inferred), ...; redis recipe
    image: redis:7
    endpoint: {port: 6379}  # evidence: .github/workflows/ci.yml:22 (declared)
jobs:
  migrate:
    stage: beforeReady   # evidence: prisma/migrations/0001_init/migration.sql:1 (configured)
    argv: [npx, prisma, migrate, deploy]
    needs: [postgres]
environment:
  - services: [web, migrate]
    bind:
      # REVIEW: evidence: .env.example:1 (inferred); matched to postgres
      DATABASE_URL: "postgres://postgres:${generated.pg-password}@127.0.0.1:${services.postgres.hostPort}/postgres"
      # REVIEW: evidence: .env.example:2 (inferred); matched to redis
      REDIS_URL: "redis://127.0.0.1:${services.redis.hostPort}"
  - services: [postgres]
    bind:
      # evidence: .github/workflows/ci.yml:16 (declared); postgres recipe generates it, a value is never read
      POSTGRES_PASSWORD: "${generated.pg-password}"
  # DECISION NEEDED: STRIPE_SECRET_KEY (from .env.example). Choose drop, or bind to a fake.
```

- Each line that comes from a file names the file, the line and the tier.
- `REVIEW:` marks a guess: an inferred fact, a default port or a mount.
- `DECISION NEEDED` marks what you must settle before the plan is complete.
- The draft holds no secret. It has env key names, references such as
  `${services.postgres.hostPort}` and `${generated.pg-password}`, and nothing
  read from an env file or a CI variable.

`--write` creates `.sbx/sandbox.yaml` for its owner only (mode `0600`, in a
`0700` folder). It never replaces a file. If the tree already holds an overlay,
at `sandbox.yaml`, `.sbx/sandbox.yaml` or in a frontend language, it stops with
`CONFIG_EXISTS`. Remove or rename that file first.

### Suggestions from an agent

sbx can ask an AI agent to read a repo's docs and suggest facts. This is
optional and off by default. Without it, detection never starts or contacts an
agent.

Turn it on in machine or private settings. A repo cannot: `ai` in the repo's
`.sbx/config.yaml` fails with `SETTINGS_SCOPE`.

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
ai:
  agent:
    type: acp                                  # or none, the default
    command: [/usr/local/bin/my-agent, --acp]  # absolute path, outside the tree
    allow: [docs/**]                           # optional: more files it may see
```

Then ask for suggestions:

```sh
sbx detect --suggest
sbx detect --suggest --suggest-file 'docs/setup.md'
```

`--suggest` is the only way an agent is contacted. The agent is any program
that speaks the [Agent Client Protocol](https://agentclientprotocol.com),
version 1, on its stdio. sbx is the client.

**What the agent sees.** Only the text of the files you allow. By default that
is `README.md` and `CONTRIBUTING.md` at the root of the tree. `allow` in
machine or private settings and `--suggest-file` add patterns in `.gitignore`
syntax. The core reads the files. The skip rules of detection still apply, so
a secret file, a file that `.gitignore` hides or a link is never sent, whatever
the patterns say. At most 8 files are sent, 32 KiB of each and 96 KiB in all.
The agent gets no path to the repo.

**What the agent can do.** Answer with text. sbx starts it like a plug-in: no
shell, a fixed small environment, an empty private directory, its own process
group, bounded output, 10 seconds to start and 60 seconds to answer. sbx tells it that the
client has no file system and no terminal. If the agent asks to read or write
a file or to run a terminal, sbx answers with an error. If it asks for
permission, sbx rejects the request. The report lists each refusal under
`agent.refused`. A real agent that needs credentials needs a wrapper script
that the machine owns.

**What comes back.** sbx takes one JSON block from the reply and checks each
fact against the facts schema. Then, whatever the agent claimed:

- The tier is `suggested` and the detector is `agent`. An agent can't claim a
  higher tier.
- A fact must cite a file the agent was sent. Any other fact is dropped. The
  quote in the evidence is the cited line, taken by sbx.
- Values are redacted like any detector's. An environment fact holds a key
  name only.
- At most 50 facts are kept. An agent can't suggest an image, a build or a
  Compose file.

A suggested fact merges at the lowest tier. It never overrides a fact from a
file, it always carries `review: true`, and a person must accept it. This is
why an agent's facts are always suggestions: prose and a model's reading of it
are guesses, and a guess never runs unreviewed.

`sbx init --detect --suggest [--suggest-file <pattern>]...` asks the same
agent while it drafts. No suggestion becomes a line of the overlay. Each one is
a `# DECISION NEEDED (DETECT_SUGGESTED)` comment at the top of the draft and an
entry in `decisions`. To accept one, write it in the overlay yourself. Runtime
versions merge as they do for every tier: a suggested `20` agrees with a
`.nvmrc` that says `20.11.1` and changes nothing, and a suggested `18` is kept
under `overridden` and loses.

A reply that is malformed, too large, too slow or hostile gives a warning with
an `AGENT_` code and no facts. The warning names the settings line that bound
the agent. The rest of the report is unaffected. The codes are listed under
[Detection codes](#detection-codes).

With `--suggest`, the report gains an `agent` block:

```json
"agent": {
  "type": "acp",
  "tool": { "path": "/usr/local/bin/my-agent", "sha256": "…" },
  "files": [{ "file": "README.md", "bytes": 1840, "truncated": false }],
  "facts": 3,
  "refused": [{ "method": "fs/read_text_file", "count": 1 }]
}
```

The program is hashed before each use, and `tool` records its real path and
SHA-256.

### Post-processing command results with `--acp`

Non-interactive inspection commands (`plan`, `validate`, `detect`, `inventory`,
`doctor`, `init`, `ls`, `status` without `--watch`, `check`, `logs`, `down`,
`gc`, `recipes`, `providers`, `config`, `plugin`, `spi status`, `capabilities`, and `--help`)
can filter or enrich their output through an AI harness while preserving the
exact output schema of the command:

```sh
sbx plan --explain --acp --harness=claude \
  --prompt "Keep only active workloads and rewrite explanations concisely"

sbx doctor --acp --harness-or-first-available=claude,codex,antigravity \
  --prompt "Clarify missing prerequisites with actionable fix hints"
```

- **Exact schema contract:** The AI receives `{ request, originalResponse, responseSchema, instruction }` with no tools, filesystem access, or terminal. Its reply is validated with Ajv against the command's output schema before printing (`--help` returns a plain string without `--json`, and `{ version: 1, usage }` with `--json`). The command's deterministic exit code (`0` or `1`) is preserved.
- **Ordered failover (`--harness-or-first-available`):** Tries each listed harness in exact user-given order until one is available and returns a schema-valid response. If none succeed, sbx exits `2` and lists every tried harness and failure code under `error.attempts`.
- **Forbidden commands:** `--acp` is rejected (`INVALID_ARGUMENT`, exit `2`) on `up`, `trust`, `logins`, `exec`, `watch`, `status --watch`, `logs --follow`, and `spi context-provider`.

### Harness SPI integrations

sbx includes a zero-dependency [Harness SPI](https://harness-spi.helms.ai)
container (`~/.config/harness-spi` or `HARNESS_SPI_HOME`) supporting `static`,
`state`, and isolated process-group `exec` (v0.2 NDJSON) transports. Shared repo
`.sbx/config.yaml` cannot set `spi` (`SETTINGS_SCOPE`).

```yaml
# ~/.config/sbx/config.yaml
apiVersion: sbx.config/v1alpha1
ai:
  default: claude
  harnesses:
    claude: { type: spi, target: claude }
    codex:  { type: acp, command: [/usr/local/bin/codex, --acp] }
spi:
  discovery: true          # harness-discovery@1 + harness-catalog@1 (fail-open)
  invocation: true         # agent-invocation@0.1 (fail-open)
  dlp: false               # dlp-sanitizer@0.1 pipeline before AI egress (fail-closed when true)
  secrets: false           # secret-provider@0.1 for ${secrets.<NAME>} in v1alpha2 (fail-closed when true)
  policyGuard: false       # policy-guard@1 before native commands & HTTP checks (fail-closed when true)
  voiceProfile: false      # voice-profile@0.1 directives for --acp prompts (true | "<provider-id>")
  messaging:
    enabled: false         # agent-messaging@1 run status & check-failure alerts (fail-open)
    recipient: room://sbx
```

- Agent selection uses ready or degraded targets from the selected provider. If that registration changes before invocation, sbx refuses the stale selection. Catalog definitions use the first valid entry for each ID in provider order.
- Voice directives come from the validated profile’s `systemPrompt`. Notifications send `to`, `body` and a run/generation `correlationId`. Only an explicit `delivered: true` counts as delivery. Notification failures never change run state.
- `sbx spi status [--tree <directory>]` reports active SPI home, detected harnesses, and the binding tier/provider of all consumed and provided contracts.
- `sbx spi context-provider [--run-store <directory>]` implements `context-provider@1` (`collect` over v0.2 NDJSON stdio) so coding harnesses can inject live sandbox run IDs, gateway origins, and loopback ports into agent context. Include `contract: "context-provider@1"` and an absolute `params.repoRoot` in the request. Missing workspace scope returns an empty collection. Stale runs contribute no endpoint addresses.
- `${secrets.<NAME>}` in `sandbox/v1alpha2` keeps only the secret key name in the compiled plan and pins `{ kind: "secret", scope: { phase, name } }` in the trust grant (`TRUST_SECRET`). At `sbx up`, values are resolved in memory via `secret-provider@0.1` (`resolve-env`), scrubbed from logs, and never written to the run journal or events file.

## Plug-ins

A plug-in is a separate program that fills one port. sbx starts it, sends it
JSON-RPC 2.0 requests on stdin and reads its answers on stdout. The core asks
and the plug-in answers. Only the core reads the repo, writes the journal
and decides what is trusted.

### Plug-in kinds

Seven ports are open to plug-ins. The manifest's `kind` names the port. The
secret source, store and agent ports take no plug-in, and neither does the
`processes` binding.

| Kind | Port | Calls | How it is selected |
| --- | --- | --- | --- |
| `reader` | Source reader | `read` | `source: {kind: plugin, reader: <name>}` in the overlay |
| `recipe-pack` | Recipes | `recipes` | Every installed pack that passed its test is asked. Repo recipes beat pack recipes, and pack recipes beat built-in ones. |
| `runtime` | Runtime | `identify`, `plan`, `create`, `inspect`, `remove`, and optionally `image`, `start`, `state`, `exec`, `logs`, `find` | `bindings.runtime: <name>` in settings |
| `seeder` | Seeder | `seed` | `seed.seeder: <name>` on a job, or `seeder` in a recipe |
| `evidence` | Ownership evidence | `listeners` | `bindings.evidence: <name>` in settings |
| `check` | Check runner | `check` | `runner: <name>` on an HTTP check |
| `image` | Image source | `resolve`, and optionally `build` | `imageSource: <name>` on a container in the overlay |

A plug-in receives data and returns data. The core checks every reply against
[the protocol schema](schema/plugin-protocol-v1.json) and keeps each safety
decision itself.

| Kind | A plug-in may | A plug-in may not |
| --- | --- | --- |
| `reader` | Turn the text of the files its manifest lists into workload rows. | Open a file or see a path. The core reads the files inside the tree, with a size limit. |
| `recipe-pack` | Return up to 64 recipes of 64 KiB each. | Return anything but recipe data. Each recipe must match the recipe schema, so it holds no command and no file path. A pack cannot override a repo recipe. |
| `runtime` | Create, inspect and remove objects on its engine when the core asks. | Choose names or marks, or decide what a run owns. See the runtime rules below. |
| `seeder` | Build the argv for a database client and read that client's output. | Run anything or reach the database. The core runs each argv through its own `execute` and keeps table order, row limits, deadlines, cancellation and the report. A reply may hold counts and error codes but no row values. |
| `evidence` | Report which processes listen on a port, and the guard's parent and group. | Say that a listener is owned. The core decides from the reply. A timeout, an error, an incomplete reply or an extra field leaves the answer unknown, and unknown is not owned. |
| `check` | Judge a response: `passed`, and a `CHECK_` code when it failed. | Make a request or see a URL, a header, a cookie or the environment. The core makes the request and sends the check ID, the status and at most 256 KiB of body. Any other reply fails the check with `CHECK_RUNNER`. |
| `image` | Name the exact ID of an image, and pull or build it when its manifest says so and the grant approved it. | Start a workload, choose the build context or vouch for its own answer. The core copies the context, checks the grant and looks every ID up on the engine. |

The runtime rules:

- The core sends `plan` with neutral requests: a network, a volume or a
  workload, each with its name and ownership marks. The plug-in answers one
  intent for each, in its engine's own terms. An intent is data. The core
  refuses one for another engine, kind or name.
- A request with `engineOptions` or with an endpoint off `127.0.0.1` is
  refused before the plug-in sees it. A runtime plug-in takes no engine options.
- The core writes the intent to the journal before it sends `create`. It sends
  only an intent the plug-in planned, unchanged.
- After `create` the core inspects the object. The object must carry the run's
  exact marks, or the run stops with `OWNERSHIP_MISMATCH`.
- The core inspects again before `start`, `state`, `exec`, `logs` and
  `remove`. It acts only on the exact ID with the exact marks.
- Each object `find` returns must carry every mark the core asked for.
- A port published on any address but `127.0.0.1` fails with
  `ENGINE_PUBLICATION`.
- `identify` must answer `<plug-in name>:<engine id>`. The journal records it,
  and cleanup refuses another engine.
- A plug-in that hangs or exits reads as an engine that cannot be reached
  (`ENGINE_UNAVAILABLE`). The next call starts the plug-in again, so cleanup is
  still attempted.
- A runtime manifest lists its `capabilities`, as a built-in runtime does.

Only machine or private settings can bind `runtime` or `evidence` to a
plug-in. A checkout can ask but cannot grant: a binding in the repo's
`.sbx/config.yaml` that names a plug-in fails with `PLUGIN_BINDING`.
`sbx providers ls` lists an installed runtime or evidence plug-in among that
port's types, and `trust review` shows the bound one.

A check plug-in joins the check runner registry beside `http` and `command`.
The checks stage picks it by the check's `runner`.

### Writing a reader

A plug-in is a directory with an `sbx-plugin.yaml` manifest at its top. The
schema is [`schema/plugin-v1alpha1.json`](schema/plugin-v1alpha1.json).

```yaml
# procfile-reader/sbx-plugin.yaml
apiVersion: sbx.plugin/v1alpha1
name: procfile-reader
kind: reader
version: 0.1.0
command: [node, main.mts]
reads: [Procfile]
```

| Field | Meaning |
| --- | --- |
| `apiVersion` | `sbx.plugin/v1alpha1`. |
| `name` | The plug-in's name and the provider type it registers. Lowercase letters, digits and hyphens. |
| `kind` | The port it fills: `reader`, `recipe-pack`, `runtime`, `seeder`, `evidence`, `check` or `image`. |
| `version` | The plug-in's own version, as `major.minor.patch`. |
| `protocolVersion` | Optional. The protocol it speaks. Defaults to 1, the only version. |
| `command` | The argv that starts it. No shell runs it and `PATH` is not searched. The first word is a file inside the plug-in directory. The word `node` stands for the Node.js that runs sbx, and the next word is then a script inside the plug-in directory. |
| `reads` | What a reader needs: up to 16 literal file paths, relative to the tree root. Environment files and Git metadata are refused. Readers only, and required there. |
| `capabilities` | Runtime and image plug-ins only. A runtime must list what it can do, from `containers`, `networks`, `volumes`, `images`, `publish`, `exec`, `state`, `logs` and `find`. An image source lists `pull`, `build` or neither. |
| `locations` | Runtime plug-ins only: up to four names of instance options that say where the engine is. Each is an absolute path on this machine, and only machine or private settings set it. |

The program answers two calls. The core reads each file in `reads` itself and
sends the text, so a reader never gets a file path.

```ts
// plugins/procfile-reader/main.mts
import { createInterface } from 'node:readline';

type Id = number | string;
interface Request { id: Id; method: string; params?: unknown }
interface Workload { id: string; role: 'service'; argv: string[]; location: { file: 'Procfile'; line: number } }
interface Init { protocolVersion: 1; name: 'procfile-reader'; methods: ['read'] }
type Reply = { id: Id; result: Init | { workloads: Workload[] } } | { id: Id; error: { code: number; message: string } };
function send(msg: Reply): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}
function request(value: unknown): value is Request {
  return !!value && typeof value === 'object' && 'jsonrpc' in value && value.jsonrpc === '2.0' &&
    'id' in value && (typeof value.id === 'number' || typeof value.id === 'string') &&
    'method' in value && typeof value.method === 'string';
}

createInterface({ input: process.stdin }).on('line', (line: string): void => {
  const message: unknown = JSON.parse(line);
  if (!request(message)) return;
  const { id, method, params } = message;
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: 1, name: 'procfile-reader', methods: ['read'] } });
  }
  if (method === 'read') {
    if (!params || typeof params !== 'object' || !('files' in params) || !params.files ||
      typeof params.files !== 'object' || !('Procfile' in params.files) || typeof params.files.Procfile !== 'string') {
      return send({ id, error: { code: -32602, message: 'Expected Procfile text' } });
    }
    const workloads = params.files.Procfile.split('\n').filter(Boolean).map((row, i): Workload => {
      const [name = '', ...rest] = row.split(':');
      return { id: name.trim(), role: 'service', argv: rest.join(':').trim().split(/\s+/),
        location: { file: 'Procfile', line: i + 1 } };
    });
    return send({ id, result: { workloads } });
  }
  send({ id, error: { code: -32601, message: 'Unknown method' } });
});
```

This example splits commands on spaces to stay short. A real reader would
handle quoting.

### The protocol

Each message is one line of JSON, ending in a newline. The exchange for the
reader above looks like this:

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"kind":"reader"}}
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"name":"procfile-reader","methods":["read"]}}
{"jsonrpc":"2.0","id":2,"method":"read","params":{"files":{"Procfile":"web: node server.js\n"}}}
{"jsonrpc":"2.0","id":2,"result":{"workloads":[{"id":"web","role":"service","argv":["node","server.js"],"location":{"file":"Procfile","line":1}}]}}
{"jsonrpc":"2.0","method":"shutdown"}
```

- `initialize` comes first. The reply names the protocol version, the plug-in
  and the methods it offers. A version other than 1 is an error, never a guess.
  The name must match the manifest, and the methods must cover the port.
- `read` carries `files`, a map from each path in `reads` that exists in the
  tree to its text. Each file is at most 512 KiB. The reply lists `workloads`.
  A row has an `id` and a `location` with `file` and `line`, and may have
  `role` (`service`), `argv`, `image` and a `column`. The file must be one the
  reader was sent.
- `shutdown` is a notification, so it has no `id` and gets no reply. sbx then
  closes stdin and the plug-in should exit.
- A plug-in only answers. A line that is not a response to a request the core
  made ends the session. To refuse a request, answer with a JSON-RPC `error`.

Every reply is checked against
[`schema/plugin-protocol-v1.json`](schema/plugin-protocol-v1.json) before the
core uses it. A reply with an unknown field is refused. A reader's rows then
get the same shape check as the built-in readers.

A plug-in runs with these limits:

| Limit | Value |
| --- | --- |
| Time to answer `initialize` | 5 seconds |
| Time to answer any other call | 10 seconds |
| Time to exit after `shutdown` | 1 second |
| One reply line | 1 MiB |
| All stdout in one session | 8 MiB |
| stderr kept | 64 KiB. The rest is read and dropped. stderr is never parsed. |
| Plug-in directory | 512 files, 16 MiB, 8 levels deep, regular files only |

The process gets a fixed environment (`PATH=/usr/bin:/bin`, `LANG=C`, and
`HOME` and `TMPDIR` set to its working directory) and nothing from your shell.
Its working directory is a new, empty, private directory, which sbx removes
afterwards. It runs in its own process group. When the session ends for any
reason, sbx kills the whole group. A plug-in that hangs, crashes or breaks a
limit fails its step with a `PLUGIN_` code, and cleanup still runs.

The codes are listed under [Plug-in codes](#plug-in-codes).

A plug-in is not confined by the operating system. It runs as your user, like
a native workload. Read a plug-in before you add it.

### Installing and using a plug-in

```sh
sbx plugin add ./procfile-reader     # copies it and records its version and SHA-256
sbx plugin ls
sbx plugin test procfile-reader      # runs the conformance checks and records a pass
sbx plugin remove procfile-reader
```

Only the machine installs a plug-in. `plugin add` copies the directory into
the plug-in store, which is `~/.config/sbx/plugins` or
`$XDG_CONFIG_HOME/sbx/plugins`. Pass `--plugin-store <directory>` to use
another store, on the plug-in commands and on the commands that compile a plan
or resolve providers. The flag table under [Commands reference](#commands-reference)
lists them. The store must be writable by you alone and must
sit outside the checkout. Adding a name that is already installed is refused,
so remove the old version first.

`plugin add` records one SHA-256 over the whole directory: every directory
name and every file's path, mode and bytes. sbx hashes the installed copy
again before every start. If any file differs, the plug-in does not start and
the command fails with `PLUGIN_CHANGED`.

### The conformance gate

A plug-in cannot be used until `sbx plugin test <name>` has passed.

`plugin test` checks the hash, starts the plug-in, completes `initialize`,
sends an unknown method and expects an error, and expects a clean exit after
`shutdown`. Then it runs the port's conformance checks. These are the checks
the built-in providers pass, from `src/conformance/`. Each result has an ID
that starts with `conformance/`. It exits 1 when a check fails.

When every check passes, sbx writes `<name>.tested.json` in the plug-in store.
The record holds the plug-in's version, its directory SHA-256 and the suite
version. The result then says `"selectable": true`.

A plug-in with no record for its current hash and the current suite version is
refused with `PLUGIN_UNTESTED`. An untested recipe pack is not asked at all.
`plugin ls` shows `"tested": true` for a plug-in with a current record.
`plugin remove` deletes the record, and `plugin add` starts without one. So
a changed plug-in must be added again, tested again and reviewed again.

Some checks need things `plugin test` does not have. The result lists them
under `skipped`, in plain words:

- `reader`: sample trees and malformed files. The core opens the files, so a
  reader never sees them.
- `runtime`: the workload lifecycle, crash recovery and loopback connections.
  They need an image on a real engine. `plugin test` plans, creates, finds and
  removes a network, and checks that unsafe workload requests are refused. Run the full suite from `test/conformance/runtime.ts` against your
  engine before you rely on it.
- `seeder`: table order, limits, the report and cancellation. The core runs
  those steps for every seeder.
- `check`: the request and its timeout. The core makes every request.

### Image sources

By default sbx uses the `preloaded` image source. It never pulls and never
builds: the image must already be on the engine. An `image` plug-in is another
source. A container picks one by name:

```yaml
apiVersion: sandbox/v1alpha1
source: {kind: overlay}
services:
  web: {run: container, workload: {image: "web:dev"}, imageSource: buildpack-image}
```

`image` is the reference the source is asked for. A workload with
`imageSource` takes no `build` and no `mount`, in `sandbox/v1alpha1` and
`sandbox/v1alpha2` alike. The plan refuses either mix with
`INVALID_RUNNER_FIELD`. `imageSource: preloaded` is the default and
changes nothing.

The manifest of an image plug-in lists what it does beyond a lookup:
`capabilities: [pull]`, `[build]` or neither. Both need network access.

**A pull or a build needs approval.** `trust review` shows one `imageSource`
row for each workload that uses such a source:

```json
{ "kind": "imageSource", "id": "web",
  "scope": { "source": "buildpack-image", "version": "0.1.0", "sha256": "…",
             "capability": "build", "network": true, "context": "…" } }
```

The row names the plug-in by version and hash, the capability, that it
reaches the network and, for a build, the SHA-256 of the build context. A run
whose grant lacks that exact row stops with `TRUST_IMAGE_SOURCE` before the
plug-in starts. Nothing else implies the row: not `engineOptions`, and not a
setting in the repo. A change to a file in the context changes the digest, so
it needs a new review.

**The build context is a copy the core makes.** It holds the files detection
may read: no secret file, nothing `.gitignore` hides, no link and no
dependency or output folder such as `node_modules`, `vendor` or `dist`. The
limits are 4,096 files, 16 MiB for one file and 128 MiB in all. A tree past a
limit is refused (`IMAGE_CONTEXT_LIMIT`). The plug-in gets the copy's path and
never the repo's.

**The core verifies the answer.** The plug-in returns an image ID. sbx looks
that ID up on the engine of the run. If the engine does not hold exactly that
ID, the run stops with `IMAGE_UNVERIFIED`. The image's volumes come from the
engine, never from the plug-in.

**Options come from the machine.** A plug-in's options are the provider
instance named after it in machine or private settings, such as the path of a
builder. A repo cannot define an instance (`PROVIDER_LOCATION`), and an option
that points into the tree is refused (`IMAGE_SETTINGS`).

[`plugins/buildpack-image`](plugins/buildpack-image) is a reference image
source. It wraps a builder CLI that the machine configured, such as Cloud
Native Buildpacks `pack build` or Railpack, to build an app image with no
Dockerfile. It is in the repo and not in the npm package. It was tested with a
fake builder only and was not run against a real `pack` or Railpack.

### The reference plug-in

[`plugins/procfile-reader`](plugins/procfile-reader) is the reader shown
above, with its own README. It is in the repo and not in the npm package. Copy
it to start your own.

```sh
sbx plugin add ./plugins/procfile-reader
sbx plugin test procfile-reader
sbx plan --tree test/fixtures/procfile-app
```

A repo asks for a reader by name in its overlay. It cannot install one.

```yaml
apiVersion: sandbox/v1alpha1
source: { kind: plugin, reader: procfile-reader }
services:
  web: { run: native, argv: [node, server.js] }
```

If the machine has no reader by that name, planning stops with
`PLUGIN_NOT_INSTALLED`. If it has not passed `plugin test`, planning stops
with `PLUGIN_UNTESTED`. The rows a reader returns are inventory, like Compose
rows. They go through the same planner, approval and cleanup. The overlay
still decides how each workload runs, and a native workload still takes its
`argv` from the overlay.

### Plug-ins and trust

`trust review` lists each plug-in the plan uses as a `plugin` capability with
its kind, version and directory SHA-256, and for a reader the files it reads.
That covers the reader, each recipe pack, each seeder, check runner and image
source a plan names, and a runtime or evidence plug-in bound in settings. Enrollment pins
those values in the grant. Under `trust check` and `up`, sbx starts a plug-in
only when its installed version and hash match the grant. A different version
fails with `TRUST_PLUGIN` before the plug-in runs, and you review again.
`trust review` itself starts the installed reader, because the plan depends on
its rows. Grants for plans that use no plug-in are unchanged.

## Seeding

A seed job fills an empty database in a container of the run with generated
rows. `identities` add test logins. The seeders are `postgres`, `mysql` (for
MySQL and MariaDB) and `sqlite`. The reasons a table is skipped are listed
under [Seed codes](#seed-codes).

### Postgres and test logins

Start a fresh Postgres container in the run and have your app run its
migrations first. Add this to the overlay, substituting your existing
database workload and migration job IDs. The database role must be able
to connect without a password over the container's local socket.

```yaml
identities:
  lark: {}

jobs:
  populate:
    stage: beforeReady
    needs: [migrate]
    seed:
      database: kiln
      user: wren
      name: shale
      schemas: [public]
      seed: 1
      rows: 10
      tables:
        public.ledger: { skip: "The audit collector owns this table" }
        public.accounts: { app: true }
        public.folios: { rows: 25 }
  create-login:
    stage: afterReady
    needs: [populate]
    argv: [node, scripts/create-test-login.js]
    environment:
      LOGIN: "${identities.lark.username}"
      LOGIN_EMAIL: "${identities.lark.email}"
      LOGIN_PASSWORD: "${identities.lark.password}"
```

The app's `create-test-login.js` job stores the password using the app's
own password handling. The same references work in a service's `addEnv`
or environment bindings and an argv check's `environment`. Identity IDs
use up to 48 ASCII letters, digits, underscores or hyphens and start with
a letter or digit. The username is the ID, the email ends in
`@example.test`, and a new random password is generated for every run.
Use `sbx logins <run-id> --tree <directory>` to view the run's logins.
Pass `--run-store` if you used a custom store. Cleanup removes the
credentials.

Review and approve the seed job as part of `sbx trust review` and enrollment.
`sbx up --seed 42` changes the generated data without a new grant. Defaults
are seed 1, schema `public` and 10 rows per table. A seed job has a
1,000-row limit per table, a 10,000-row limit overall, a 256-table catalog
limit, a 96 KiB limit per SQL command, and a 120-second default deadline
that `timeoutMs` can raise to 600 seconds. A statement waits at most 5
seconds for a lock, so a table your running app holds is reported as refused. A job that finds no table in its
schemas fails with `SEED_NO_TABLES`; check that it runs after the migration.
The `seeds` field in the `up` output and run record
shows what was seeded, skipped, or left to the app. A table with existing
rows is left alone and its keys are available for references. An explicit
row count that cannot be filled fails the job unless `onFailure: warn`
is set. An unrecognized table override is a job error.

The generator targets ordinary Postgres columns and keys. Generated numbers
are positive. Each insert runs with `search_path` set to the table's schema
and then `public`, so triggers can use unqualified names. Database
defaults such as `now()`, identity and sequence values, generated columns,
and data supplied by the app can vary between runs. Test passwords always
vary. Foreign tables and partition trees containing them are skipped.
Partition children are populated through their eligible parent only. A
table override on a child prevents seeding through its parent.
Arrays receive empty values. System schemas, views, arbitrary custom types,
expression and partial unique indexes, arbitrary CHECK and exclusion constraints, and required foreign-key cycles
are outside the generator's support. PostgreSQL can still refuse a table
and the report records the refusal without row values.

The image must provide `psql`, and PostgreSQL must accept a passwordless
local connection over `/var/run/postgresql` on port 5432. The job reports
`SEED_PSQL_UNAVAILABLE` or `SEED_PASSWORD_REQUIRED` when those prerequisites
are missing. The seeder uses
the database container started by the run. Remote servers and cloning an
existing database are outside its scope.

### Seed MySQL, MariaDB or SQLite

The plan chooses one seeder for each seed job and records it as `seeder` in
the job. It takes `seed.seeder` from the overlay when that is set. Otherwise
it takes the `seeder` of the recipe that matches the database workload's
image, and repo recipes count. Otherwise it uses `postgres`. An unknown name
fails planning with `PROVIDER_UNKNOWN`. The seeder is part of the reviewed
seed capability, so a different seeder needs a new grant. Grants made before
the plan recorded the seeder need one new review.

| Seeder | Chosen for | Seed block | Default `schemas` |
| --- | --- | --- | --- |
| `postgres` | `postgres` images, and when nothing else applies | `user`, `name` | `public` |
| `mysql` | `mysql` and `mariadb` images | `user`, `name` | the `name` database |
| `sqlite` | `seeder: sqlite` only | `file` | `main` |

The row limits, the 96 KiB statement limit, the deadline, the 5-second lock
wait, the table rules and the report are the same for every seeder.

```yaml
jobs:
  populate:
    stage: beforeReady
    needs: [migrate]
    seed:
      database: kiln        # a mysql or mariadb image
      user: root
      name: shale
  fill:
    stage: beforeReady
    needs: [migrate]
    seed:
      database: disk        # any container with the file and sqlite3
      seeder: sqlite
      file: /data/app.db
```

**MySQL and MariaDB.** A schema is a database. `schemas` defaults to the
`name` database and may list others the user can read. Table rules use
`<database>.<table>`. The image must provide `mysql` or `mariadb` and `/bin/sh`.
The client connects over the socket at `/var/run/mysqld/mysqld.sock` and reads
no option file. The official images set a password for every account. The
seeder takes it inside the container from the image's own environment:
`MYSQL_ROOT_PASSWORD` or `MARIADB_ROOT_PASSWORD` for `root`, and
`MYSQL_PASSWORD` or `MARIADB_PASSWORD` for any other user. The password never
enters the plan, the run record or a command line, and the overlay cannot
set it. A user that logs in over the socket without a password also works.
A failed login is `SEED_PASSWORD_REQUIRED`. A missing client is
`SEED_CLIENT_UNAVAILABLE`. `*_ROOT_PASSWORD_FILE` is not read.

Each table is written under `LOCK TABLES ... WRITE` in one transaction that
first checks that the table is still empty and was not created again. Every
`TINYINT` column gets 0 or 1. `TIMESTAMP` values stay before 2038. `SET`
columns get one label. `YEAR`, spatial and other unlisted types are
unsupported, so a required column of such a type skips the table with
`SEED_TYPE_UNSUPPORTED`. A table or column name that holds a backslash is
skipped with `SEED_INVALID_VALUE`. Prefix and expression unique indexes are
left to the database. The report gives the SQLSTATE of a refusal and no
constraint name.

**SQLite.** The database is a file in a container, so `database` names the
container workload that holds it and `file` gives its absolute path there.
`file` replaces `user`, `name` and `schemas`. The image must provide `sqlite3`
3.37 or newer. The file must exist; the seeder never creates it. The only
schema is `main`, and table rules use `main.<table>`. Each table is written
in a `BEGIN IMMEDIATE` transaction with foreign keys enforced. Declared types
map by SQLite's affinity rules, after the common names `BOOLEAN`, `DATE`,
`TIME`, `DATETIME`, `TIMESTAMP`, `UUID` and `JSON`. A column without a type
gets text. An `INTEGER PRIMARY KEY` is left to SQLite. Virtual tables and
their shadow tables are skipped with `SEED_FOREIGN_TABLE`. A refusal is
reported as SQLSTATE `23000` for a constraint and `HYT00` for a locked
database. SQLite has no statement timeout, so the job deadline ends a slow
statement.

## The safety model

These rules hold for every command. Other sections refer to them and add only
what is specific to one feature.

1. **Nothing runs without approval.** `up` starts a plan only when a grant
   covers every capability it asks for. A checkout can ask for a capability. It
   can't grant one. Grants live outside the checkout, and an unattended command
   can't enroll one. See [Trust](#trust).
2. **The repo is read as data.** Discovery, planning and detection run no repo
   code. sbx never runs Compose, a package script or a templating tool to learn
   the plan. It never opens a dotenv file, a credential store or a shell
   environment. Paths are confined to the tree and checked again after links are
   resolved.
3. **Only the machine says where things are.** The location of an engine, of
   `kubectl`, of a frontend evaluator, of an agent and of a plug-in comes from
   machine settings, private settings or a flag. A shared repo file may name an
   instance or a type and nothing more (`PROVIDER_LOCATION`, `SETTINGS_SCOPE`,
   `PLUGIN_BINDING`). sbx never searches `PATH` for such a program, and the
   program must live outside the tree.
4. **Engines are local.** A location that reads as a remote address fails with
   `PROVIDER_REMOTE` in settings, in a flag and in a run journal. No setting
   allows a remote engine.
5. **Endpoints are on loopback.** Every published or forwarded port is on
   `127.0.0.1`. An engine that binds another address stops the workload with
   `ENGINE_PUBLICATION`. The gateway forwards only to workloads the run owns.
6. **No added privilege.** A container never gets privileged mode, a host
   network, PID or IPC namespace, an added capability, a device or a host path.
   The one host path is the read-only [tree mount](#mounting-the-tree-into-a-container),
   and the grant must name it. [Engine options](#engine-options) are an
   allow-list that can't weaken this.
7. **sbx removes only what it made.** It journals an intent before each create
   and keeps the exact ID that came back. It removes an object only by exact ID
   with the run's ownership marks, on the engine whose identity the journal
   recorded. It never deletes by name, by image or by a broad label, and never
   searches an engine for things to remove. An ambiguous object is left alone and
   reported (`OWNERSHIP_MISMATCH`, `ENGINE_CHANGED`, `CREATION_UNCERTAIN`).
8. **Cleanup follows the journal.** `down` and `gc` read nothing inside the
   checkout, so nothing a checkout holds can block or redirect cleanup. See
   [`down` and `gc`](#down-and-gc).
9. **Test secrets exist only at run time.** Generated values and login passwords
   appear in no plan, grant, report, journal or event. Logs cut them. `plan` and
   `validate` redact literal environment values, input values and command
   arguments. `inventory` is the exception: it prints the Compose file's values
   as written. Only `logins` shows a test login.
10. **Programs are pinned.** The grant pins the launcher, the Node.js binary,
    each host executable, `kubectl`, the frontend evaluator and every plug-in by
    path or version and SHA-256. A changed one needs a new review.
11. **Helper programs are bounded.** A plug-in, an evaluator, an agent, `kubectl`
    and the machine scan each start without a shell, with a fixed small
    environment, in their own process group, with a time limit and bounded
    output. sbx kills the whole group when a limit is hit.
12. **Stores are private.** The grant store, the run store and the plug-in store
    are directories owned by you, writable by you alone and outside the
    checkout. Journals and event files are private regular files and are never
    read through a link.

What this does not give you:

Native code runs with the current user's authority. Code or an agent with
unrestricted access under that user can bypass approval by modifying the
installation or policy or invoking tooling directly. Enforcing approval
against hostile code requires a separate principal or VM that controls the
launcher, policy, and engine.

## Known limits

- **No operating-system sandbox.** Native workloads, plug-ins, agents and
  frontend evaluators run as your user. sbx bounds their input, output, time
  and environment. It does not confine what they can read or reach.
- **Approval holds against mistakes, not hostile code.** See
  [The safety model](#the-safety-model).
- **A run never pulls or builds with a built-in source.** Its images must already
  be on the engine. [`image pull`](#image-pull) gets one approved public image. A plan with a `build` is reviewed and then refused at run.
  Only an [image plug-in](#image-sources) can pull or build.
- **The buildpack reference plug-in is untested against a real builder.** It
  was run with a fake builder only, not with `pack` or Railpack.
- **Docker.** Engine 28 or newer. On macOS only Docker Desktop is accepted. A
  Docker bridge does not restrict outbound traffic.
- **Podman.** 6.2 or newer, on Linux only. It has no `mount` capability and no
  `platform` option. Rootless limits need cgroup v2 delegation.
- **Apple's `container`.** 1.8 or newer, on Apple silicon only, for `linux/arm64`
  images. It has no `mount` capability, no volumes that outlive a run and no
  `platform` option. CI can't start its virtual machines, so its real tests run on a
  developer's Mac. See its [limits](#apples-container).
- **Kubernetes.** Only kind is tested. `NetworkPolicy` enforcement depends on
  the cluster's network plug-in, and sbx can't see whether it is enforced. Where
  it is enforced, outbound traffic is denied, which differs from Docker. An
  image is matched by its tag on each node, not by a content ID. Endpoints are
  TCP only. A volume is always a 1Gi claim on the default storage class. See the
  [Kubernetes limits](#kubernetes).
- **Real-engine tests are gated.** `npm test` uses fake engines. The Docker,
  Podman, Apple, Kubernetes, CUE, Jsonnet and Pkl tests run only when you set their
  [environment variables](#gated-tests). CI sets them in separate jobs, on
  Linux only, except the Apple ones.
- **Evaluator memory is not limited.** A frontend evaluator has a time limit and
  an output limit only. The Pkl scan is best effort.
- **Windows is not supported.** WSL2 is untested.
- **Settings bind four ports.** `runtime`, `processes`, `evidence` and the agent.
  A binding for another port is kept and ignored. `supports` is advisory.
- **Runtime plug-ins are narrower than built-in engines.** A runtime plug-in
  can't declare `mount`, `forward` or `scoped-volumes`, and takes no engine
  options. `plugin test` can't run its workload lifecycle.
- **Recipes apply two fields.** The plan uses `generated` and `seeder`. `ports`,
  `probe`, `storage` and `connection` are checked and not yet used. `generated`
  reaches only Compose-declared containers under the `compose-local` defaults,
  not a container the overlay declares. See [Recipes](#recipes).
- **Listener ownership is a snapshot.** A replaced listener can receive
  forwarded requests for up to two seconds.
- **Seeding reaches only a container of the run**, over its local socket or
  file. Remote servers and cloning a database are out of scope. The generator's
  own limits are listed under [Seeding](#seeding).
- **Detection is static.** Kustomize and Helm are not rendered, script configs
  are not evaluated, and the `.gitignore` support is a subset.
- **Sizes are fixed.** A run has at most 32 checks. The run log keeps 128 KiB,
  the events file 256 KiB and the journal 1 MiB. An overlay is at most 512 KiB.

### Not built

The design review also proposed two things that this version does not have:

- **VM engines**, such as Lima or Firecracker, behind the runtime port.
- **A separate-user mode**, where the launcher, the policy and the engine
  belong to another account than the code that runs.

Either would be needed to enforce approval against hostile code. Remote
engines are also not built, and no setting allows one.

## Codes reference

Every error, decision, warning and check result has a stable code. An error
prints as `{"version": 1, "error": {"code", "message", "location"}}` on stderr.
`location` holds `file`, `line` and `column` when a field can be fixed.

### General codes

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENT` | An unknown command, flag or argument, or an invalid plug-in name. The message is the usage. Also: a Compose source named both in the overlay and with `--compose`. |
| `TREE_NOT_FOUND` | `--tree` is not an existing directory. |
| `INVALID_GIT_METADATA` | The Git worktree metadata is malformed or inconsistent. |
| `PATH_NOT_FOUND` | A file or directory the plan names does not exist in the tree. |
| `PATH_OUTSIDE_TREE` | A path leaves the tree, also after links are resolved. |
| `INVALID_PATH` | A path in the overlay is not a literal path relative to the tree. |
| `INVALID_FILE` | The file is not a regular file, or a link where none is allowed. |
| `FILE_LIMIT` | An input file is over its size limit. |
| `INVALID_YAML` | The file is not valid YAML 1.2 or JSON, or has a duplicate key. |
| `YAML_LIMIT` | YAML nesting, alias expansion or recursion is over the limit. |
| `DISCOVERY_FAILED`, `PLAN_FAILED`, `TRUST_FAILED`, `RUN_FAILED`, `PLUGIN_FAILED` | The command failed with an error that carries no code. This is a defect in sbx. Exit 1. |
| `PROVIDER_INVALID`, `PROVIDER_CONFLICT`, `SOURCE_RESPONSE`, `DETECT_INVALID`, `RUN_STATE`, `RUN_CLOSED` | Internal consistency checks: a provider registered wrongly or twice, a reader or a report with the wrong shape, a state change the table forbids. |
| `MACHINE_NAME` | A machine name has 1 to 40 lowercase letters, digits or inner dashes. |
| `MACHINE_EXISTS` | A template already has this name. |
| `MACHINE_UNKNOWN` | No template has this name. |
| `MACHINE_IN_USE` | The template still has a run. Stop it first. |
| `MACHINE_FILES` | `--files` is not a directory, overlaps the machine store, changed during the copy or is over the limits. |
| `MACHINE_STORE` | The machine store is a link, belongs to someone else, or is open to other accounts. |
| `MACHINE_INVALID` | `machine ls` shows this as the `problem` of a damaged template. Remove it and create it again. |

### Source and plan codes

| Code | Meaning |
| --- | --- |
| `COMPOSE_NOT_FOUND` | The root holds no Compose file. |
| `COMPOSE_AMBIGUOUS` | The root holds several Compose files. Choose one with `--compose` or `source.path`. |
| `INVALID_COMPOSE` | The Compose file has a field of the wrong shape. |
| `UNSUPPORTED_COMPOSE` | The Compose file uses something sbx does not read, such as a dotenv file as the source or a build path that is not local and relative. |
| `UNRESOLVED_SOURCE` | A Compose profile name or dependency option is an expression, not a literal. |
| `SOURCE_NOT_FOUND` | The tree holds none of the files a reader plug-in reads. |
| `UNSUPPORTED_VERSION` | The overlay or a settings file has another `apiVersion`. |
| `INVALID_OVERLAY` | The overlay breaks its schema, or is not a YAML or JSON file. |
| `CONFIG_AMBIGUOUS` | The tree holds more than one default overlay file. |
| `CONFIG_EXISTS` | `init --write` found an overlay already in the tree. |
| `UNCOVERED` | Classification is incomplete. `issues` lists each `UNCOVERED_WORKLOAD` (choose `native`, `container`, `fake` or `exclude`), `UNCOVERED_ENVIRONMENT` (choose `keep`, `bind`, `generate` or `drop`) and `UNCOVERED_ENV_FILE` (declare the keys or replace the file). |
| `STALE_SELECTOR` | A service override or an `envFiles` entry no longer matches the source. |
| `WORKLOAD_COLLISION` | A declared workload or job uses an ID that is taken. |
| `RULE_CONFLICT` | Two environment rules match one row at equal priority, or a named group changes its members. |
| `INVALID_KEEP` | `keep` names a row that is not a literal, or a default that differs from the source's. |
| `ENV_COLLISION` | An `addEnv` key collides with a source key. |
| `GENERATION_CONFLICT` | Consumers of one generated ID disagree on its byte count or encoding. |
| `MISSING_RUNNER_INPUT` | A native workload has no `argv`, or a container has no `image` or `build`. |
| `INVALID_RUNNER_FIELD` | A field does not fit the selected runner. Also `imageSource` with `build` or `mount`. |
| `INVALID_IMAGE` | The image is not a literal name with an optional tag or digest. |
| `INVALID_COMMAND` | A command has no executable. |
| `INVALID_INPUT` | An input value is not a literal of its type, or a default is outside `values`. |
| `INVALID_LIFETIME` | `ttlSeconds` is longer than `maxTtlSeconds`. |
| `INVALID_REFERENCE` | A `${...}` reference names nothing this consumer can use. |
| `REFERENCE_TYPE` | A value or reference has the wrong type for its field. |
| `INVALID_DEPENDENCY` | A dependency targets something that does not run, is declared twice, or asks for success from a workload that never exits. |
| `DEPENDENCY_CYCLE` | The workloads, or their outputs and environment values, form a cycle. |
| `INVALID_REPLACEMENT` | A `fake` does not name a runnable long-running replacement. |
| `INVALID_PROFILE` | A profile names an unknown source profile or workload. |
| `INVALID_ATTACHMENT` | A TCP probe without a TCP endpoint, a container target port that is not a fixed number, or a volume shared by containers under `isolation: vm-per-container`. |
| `UNSAFE_ATTACHMENT` | A Compose publication on an address that is not loopback, or in `ingress` mode. |
| `UNSAFE_MOUNT` | A tree mount through a link, with a `build`, or with a volume at or under its target. |
| `INVALID_ROUTE` | Route options that do not fit its match or action. |
| `ROUTE_CONFLICT` | Two routes with the same match precedence. |
| `INVALID_CHECK` | A mutating HTTP check without `mutating: true`. |
| `INVALID_SEED_TARGET` | A seed job whose database is not a long-running container. |
| `INVALID_ENGINE_OPTIONS` | An engine option outside the engine type's allow-list. |
| `ENGINE_OPTIONS_IGNORED` | A warning in the plan: options for an engine type this machine has not registered. |
| `RECIPE_INVALID`, `RECIPE_CONFLICT`, `RECIPE_LIMIT` | A recipe breaks its schema. Two recipes match one image with the same tags. More than 64 repo recipe files, or a pack recipe over 64 KiB. |

### Settings and provider codes

| Code | Meaning |
| --- | --- |
| `PROVIDER_UNBOUND` | A binding names an instance that isn't defined, or a type with no default instance on this machine. |
| `PROVIDER_UNKNOWN` | A binding, an instance, a seed job or a run journal names a type that isn't registered. |
| `PROVIDER_CAPABILITY` | The bound provider can't fill the port, or lacks something the plan needs. |
| `PROVIDER_LOCATION` | The shared repo file defines an instance, or a binding carries options. |
| `PROVIDER_REMOTE` | An instance, a flag or a run journal names an engine that is not on this machine. |
| `PROVIDER_EXECUTABLE` | A bound instance names a program, such as `kubectl`, that is missing, not executable or inside the tree. |
| `PLUGIN_BINDING` | The shared repo file binds a port to a plug-in. |
| `SETTINGS_SCOPE` | `defaults` appears outside the machine file, or `tools`, `ai` or `spi` appears in the shared repo file. |
| `INVALID_SETTINGS`, `UNSUPPORTED_VERSION` | A file breaks the schema, or an instance's options break its type's schema. |
| `INVALID_FILE`, `PATH_OUTSIDE_TREE` | The shared repo file is a link. |
| `SETTING_NOT_FOUND` | `config explain` was given a setting that doesn't exist. |
| `ENGINE_SOCKET` | A socket path that is not absolute, or a folder for engine sockets that others can open. |
| `ENGINE_SOCKET_REQUIRED` | `doctor`, `providers test`, `image pull` or the machine scan: the bound engine has no location yet. |
| `NODE_UNSUPPORTED`, `NATIVE_PLATFORM_UNSUPPORTED` | `doctor` prerequisites: Node.js is not 24.x, or the platform is not macOS or Linux. |

Each settings error carries the file, line and column of the field to fix.

### Frontend codes

| Code | Meaning |
| --- | --- |
| `FRONTEND_UNAVAILABLE` | No evaluator is set for this language, or it is missing, not executable or inside the tree. |
| `FRONTEND_ESCAPE` | The scan refused a construct. The location names the file and line. |
| `FRONTEND_FAILED` | The evaluator exited with an error. The message carries up to 4 KiB of its stderr. |
| `FRONTEND_OUTPUT` | The output is not JSON, not UTF-8, too large or too deeply nested. |
| `FRONTEND_TIMEOUT` | The evaluator ran past the time limit. |
| `CONFIG_AMBIGUOUS` | The tree holds more than one default overlay file. |
| `TRUST_FRONTEND` | The evaluator, the source file or the rendered JSON differs from the grant. |

### Detection codes

Decisions of `detect` and `init --detect`. A report with a decision exits 1.

| Code | Meaning |
| --- | --- |
| `DETECT_CONFLICT` | Facts in the winning tier disagree, or several folders each hold an app. sbx never picks one. |
| `DETECT_RUNTIME_MISSING` | The runtime is not installed, and its image is not local. |
| `DETECT_RUNTIME_VERSION` | The installed runtime is another version than the repo asks for. |
| `DETECT_IMAGE_NOT_LOCAL` | The engine does not hold the image. Pull it yourself, then draft again. |
| `DETECT_VERSION_NEAREST` | The draft uses another local version of the image. |
| `DETECT_MOUNT` | The draft asks for the `mount` capability. See [Mounting the tree](#mounting-the-tree-into-a-container). |
| `DETECT_COMMAND` | The start command needs a shell or is unknown. Write `argv` yourself. |
| `DETECT_JOB` | A job has no clear command or no runner to share. |
| `DETECT_EXTERNAL_API` | A client library of an outside API, such as S3. Choose a fake or leave it out. |
| `DETECT_ENVIRONMENT` | An env key with no safe binding. Choose `drop`, or `bind` to a fake. |
| `DETECT_SUGGESTED` | Only with `--suggest`: a fact that an agent alone stands behind. The draft does not use it. |
| `PROVIDER_UNBOUND` | Containers are needed and no engine answered. The message says how to set one up. |

Limits and warnings. A warning names its file and never quotes a value.

| Code | Meaning |
| --- | --- |
| `DETECT_LIMIT` | A scan limit was reached. Listed under `limits.hit`. The report exits 1. |
| `DETECT_INVALID_FILE` | A detector could not parse a file. The other files still count. |
| `DETECTOR_FAILED` | A detector failed and gave no facts. |
| `DETECTOR_RESPONSE` | Some facts of a detector were malformed and left out. |
| `AGENT_NONE` | `--suggest` was passed and no agent is set up. Nothing was asked. |
| `AGENT_NO_FILES` | The tree holds none of the files the agent may see. Nothing was asked. |
| `AGENT_LIMIT` | More than 8 files matched, the agent gave more than 50 facts, or it sent too much text or too many requests. |
| `AGENT_REFUSED` | The agent asked the client for a file, a terminal or a permission. Each request was refused. |
| `AGENT_RESPONSE` | The reply held no JSON block of facts, or some facts were malformed. |
| `AGENT_SOURCE` | Some facts cited a file the agent was not given and were left out. |
| `AGENT_TIMEOUT`, `AGENT_PROTOCOL`, `AGENT_VERSION`, `AGENT_ERROR`, `AGENT_EXITED`, `AGENT_START`, `AGENT_ABORTED` | The agent was too slow, broke the protocol, spoke another ACP version, answered with an error, exited early, could not be started or was cancelled. It gave no facts. |
| `AGENT_UNAVAILABLE` | An error, not a warning: the agent program is missing, not executable or inside the tree, or no requested harness is available. Exit 2. |
| `DLP_UNAVAILABLE`, `DLP_DENIED` | `spi.dlp` is enabled and no `dlp-sanitizer@0.1` provider answered, or a DLP stage denied outbound AI egress. Exit 2. |

### Trust codes

Every trust denial exits 2.

| Code | Meaning |
| --- | --- |
| `TRUST_NOT_ENROLLED` | No grant covers this checkout family. |
| `TRUST_OPERATOR_REQUIRED` | `trust enroll` without `--approval`, `trust revoke`, `approver add` or `approver remove` ran without a terminal, or without the typed confirmation. |
| `TRUST_REVIEW_CHANGED` | The pasted or signed review ID does not match the current plan. Review again. |
| `TRUST_APPROVAL_INVALID` | The signed approval is malformed, or was changed after it was signed. |
| `TRUST_APPROVAL_EXPIRED` | The signed approval has expired, or its expiry is more than ten minutes ahead. |
| `TRUST_APPROVAL_USED` | The signed approval was used before. |
| `TRUST_APPROVAL_PROJECT` | The signed approval is for another project. |
| `TRUST_APPROVER_UNKNOWN` | No registered app has this key. |
| `TRUST_APPROVER_KEY` | The public key or name cannot be registered, or the key is not the one the app shows. |
| `TRUST_STORE` | The grant store is not an absolute directory you own with mode 0700 outside the checkout, or the grant belongs to another store. |
| `TRUST_POLICY` | The grant is invalid or has an unsupported version. |
| `TRUST_POLICY_CHANGED`, `TRUST_CHECKOUT`, `TRUST_PATH` | The grant, the checkout or a resolved path changed while the command ran. |
| `TRUST_PLATFORM` | The platform has no POSIX ownership and permissions. |
| `TRUST_LAUNCHER` | The launcher, its package or the Node.js binary differs from the grant, or is inside the checkout. |
| `TRUST_WORKTREE_LOCATION` | A linked worktree is outside the approved roots, or `--linked-root` was given for a plain directory. |
| `TRUST_EXECUTABLE` | A host executable is not in an approved `--exec-dir`, is inside the checkout, or changed. |
| `TRUST_PROVIDER` | The resolved provider type, version or pinned program differs from the grant. |
| `TRUST_PLUGIN` | The installed plug-in version or hash is not the one the grant approved. |
| `TRUST_FRONTEND` | The evaluator, the source file or the rendered JSON differs from the grant. |
| `TRUST_ENGINE_OPTIONS` | An engine option is outside the grant. |
| `TRUST_IMAGE`, `TRUST_BUILD`, `TRUST_IMAGE_SOURCE` | An image reference, a build, or an image source's pull or build is outside the grant. |
| `TRUST_MOUNT` | The tree mount is outside the grant, or its directory changed. |
| `TRUST_NETWORK` | A network, alias, publication, endpoint, listener or route is outside the grant. Also a port input with no default and no finite values. |
| `TRUST_INPUT`, `TRUST_SEED`, `TRUST_SECRET` | A typed input value, a seed job's settings, or a `${secrets.<NAME>}` key is outside the grant. |
| `TRUST_CAPABILITY` | Any other capability outside the grant. |

### Run and engine codes

Errors of `up`, `ls`, `status`, `check`, `logs`, `logins`, `down` and `gc`, and
the `reason` of a state change.

| Code | Meaning |
| --- | --- |
| `RUN_NOT_FOUND` | No run has that ID, or no active run matches the tree. |
| `RUN_AMBIGUOUS` | Several runs match the tree. Use `ls` and pass a run ID. |
| `INVALID_RUN_ID` | The argument is not a run ID. |
| `RUN_TREE_MISMATCH` | The run belongs to another tree. |
| `RUN_STORE` | The run store is not a directory you own with mode 0700 outside the checkout and the grant store. |
| `RUN_RECORD_INVALID`, `RUN_RECORD_LIMIT` | The journal is invalid or belongs to another store, or is over 1 MiB. |
| `RUN_LOG_UNAVAILABLE`, `RUN_EVENTS_UNAVAILABLE`, `RUN_LOGINS_UNAVAILABLE` | The run has no log, no events file, or no logins because it stopped. |
| `RUN_LOG_INVALID` | The events file or an output file is not a private regular file. |
| `EXEC_WORKLOAD` | `--workload` names no active service of the run. |
| `EXEC_UNAVAILABLE` | The service or the run is not running. |
| `EXEC_APPROVAL` | The plan or the grant changed since the run started. |
| `EXEC_UNSUPPORTED` | The run's engine cannot open commands. |
| `EXEC_TERMINAL` | `--tty` was used without a terminal. |
| `EXEC_CWD` | `--cwd` is not an existing directory, or not an absolute path in a container. |
| `EXEC_SHELL` | The service has no shell. |
| `EXEC_START` | A native command was not found or cannot be run. In a container the engine reports this with exit code 126 or 127. |
| `EXEC_ABANDONED` | `sbx` could not confirm that a command in a container ended. |
| `LOG_CURSOR` | The `--since` cursor of `logs --follow` is invalid or belongs to another run. |
| `LOG_WORKLOAD` | `--workload` names no active workload or job of the run. |
| `RUN_UNSUPPORTED` | The plan is valid and this runner can't run it. The message names the field, such as a missing input default or more than 32 checks. |
| `RUN_START_FAILED`, `RUN_CANCELLED` | The run stopped during startup, or was cancelled. |
| `RUN_CLEANUP_PENDING` | The run stopped and cleanup did not finish. `issues` lists why. Run `down` or `gc --apply`. |
| `RUN_BUSY` | Another command holds the run lock. |
| `RUN_LIFETIME_LIMIT` | `--ttl` asks for a longer lifetime than the approval allows. |
| `PLAN_CHANGED` | The checked plan changed under a live run. Start a new run. |
| `PORT_ALLOCATION`, `LISTENER_BIND` | No free loopback port, or the gateway could not bind its listener. |
| `PROCESS_START`, `PROCESS_PATH_CHANGED` | A native command could not start, or its approved executable or directory changed. |
| `PROCESS_UNAVAILABLE`, `PROCESS_IDENTITY_CHANGED` | Cleanup issues: a recorded process can't be verified, or its PID now belongs to another process. It is not signalled. |
| `WORKLOAD_EXITED` | A workload exited before it was ready. |
| `RESOURCE_MISSING`, `RESOURCE_UNKNOWN` | A run value or a resource is gone, or its state can't be read. |
| `PROBE_FAILED`, `PROBE_IDENTITY` | A readiness probe failed, or its URL is not the workload's own loopback endpoint. |
| `ENDPOINT_OWNERSHIP` | A listener is absent, foreign or can't be verified. See [Listener ownership](#listener-ownership). |
| `EVIDENCE_STALE` | `ls` and `status`: the last readiness evidence expired, so the state reads `unknown`. |
| `DEPENDENCY_FAILED` | A job that a workload needs did not succeed. |
| `JOB_FAILED`, `JOB_TIMEOUT` | A job exited with an error, or ran past its deadline. |
| `BUILD_FAILED`, `BUILD_PENDING`, `BUILD_RESTORE_PENDING` | A build failed, is running, or left a backup to restore. |
| `BUILD_BUSY`, `BUILD_LOCK` | Another supervisor is building in this checkout, or the build lock directory is not private. |
| `BUILD_OUTPUT_MISSING`, `BUILD_OUTPUT_PATH` | A build did not produce a declared output, or an output holds Git metadata or a dotenv file. |
| `WATCH_CURSOR` | The `--since` cursor is invalid or belongs to another run store. |
| `WATCH_PATH`, `WATCH_LIMIT` | A build or watch path is not a regular file or directory or moved, or holds more than 8,192 entries. |
| `FIXTURE_EXPORT` | A workload did not publish its declared fixture outputs with the right types. |
| `TLS_CONFIG`, `TLS_PROVIDER`, `TLS_IDENTITY` | The certificate files can't be loaded, the certificate provider failed, or the certificate does not verify for the listener and CA. |
| `CONTROL_REQUEST`, `CONTROL_BUSY`, `CONTROL_UNAVAILABLE`, `CONTROL_IDENTITY` | The supervisor's control endpoint: an unknown request, a busy endpoint, no answer, or a key that does not match the run. |
| `ENGINE_UNAVAILABLE` | The engine can't be reached or verified. Cleanup stays pending. |
| `ENGINE_UNSUPPORTED` | The engine is not a supported kind, version or platform, or its context uses a credential plug-in. |
| `ENGINE_CHANGED` | The engine's identity differs from the run journal. Nothing is removed. |
| `ENGINE_RESPONSE`, `ENGINE_OPERATION`, `ENGINE_REQUEST` | The engine or a runtime plug-in answered with something unexpected, refused an operation, or was sent a request it must not accept. |
| `ENGINE_TIMEOUT` | Kubernetes: `kubectl`, a pod start (120 seconds) or a removal (90 seconds) ran past its limit. |
| `ENGINE_PUBLICATION` | A port was published on another address than `127.0.0.1`, or not as requested. |
| `ENGINE_OPTIONS` | The engine refused an engine option at run time. |
| `ENGINE_EXEC_START` | Docker could not start a command inside a container. A seeder reads it as a missing client program. |
| `ENGINE_KUBECTL` | `kubectl` is missing, can't run or differs from the pinned program. |
| `ENGINE_CONTAINER` | Apple's `container` is not set, is missing, can't run or differs from the pinned program. |
| `IMAGE_NOT_LOCAL` | The engine, or a cluster node, does not hold the image. Get it with the engine's own command, or with [`image pull`](#image-pull) if the plan pins its digest. |
| `IMAGE_REFERENCE` | `image pull` and `machine create` need `<repository>@sha256:<digest>`. A tag alone is refused. |
| `IMAGE_PULL_FAILED` | The registry or the engine did not deliver the image. The message says why, when sbx can tell. |
| `IMAGE_PULL_CANCELLED` | The pull was interrupted. |
| `IMAGE_UNVERIFIED` | An image plug-in named an ID that the engine does not hold, or a pull ended without the approved digest. |
| `IMAGE_CONTEXT_LIMIT`, `IMAGE_CONTEXT_CHANGED` | The build context is over a limit, or changed while it was copied. |
| `IMAGE_SETTINGS` | An option of an image source points into the tree. |
| `OWNERSHIP_MISMATCH` | An object's exact ID, ownership marks or creation identity differ. It is left alone. |
| `CREATION_UNCERTAIN` | A create was journaled and no reply was recorded. The object may exist. See [Creates with no reply](#creates-with-no-reply). |
| `SECRET_UNAVAILABLE`, `SECRET_MISSING` | A plan references `${secrets.<NAME>}` while `spi.secrets` is off or no `secret-provider@0.1` answered, or the provider omitted a requested secret name. |
| `POLICY_UNAVAILABLE`, `POLICY_DENIED` | `spi.policyGuard` is enabled and no `policy-guard@1` provider answered, or a guard stage denied a native command or HTTP check. |
| `REMOVE_FAILED` | A cleanup issue: a removal failed for another reason. |

### Check codes

`sbx check` reports one result for each check. A failed check has one of:

| Code | Meaning |
| --- | --- |
| `CHECK_STATUS` | The HTTP status is not the expected one. |
| `CHECK_BODY` | The body does not hold `bodyIncludes`. |
| `CHECK_BODY_LIMIT` | The response is over the body limit of 1 MiB. |
| `CHECK_IDENTITY` | The response did not come from this run and generation. |
| `CHECK_EXIT` | An argv check exited with an error. |
| `CHECK_TIMEOUT` | The check ran past its time limit. |
| `CHECK_UNAVAILABLE` | The endpoint or the supervisor could not be reached. |
| `CHECK_RUNNER` | A check plug-in failed or gave an answer that is not pass or fail with a code. |
| `CHECK_BUSY` | Another check batch is running. |
| `CHECK_APPROVAL` | The plan changed and the checks are no longer the approved ones. |
| `ENDPOINT_OWNERSHIP` | The listener behind the check is not owned by the run. |

### Seed codes

Errors that fail the seed job:

| Code | Meaning |
| --- | --- |
| `SEED_NO_TABLES` | The selected schemas hold no table. Check that the job runs after the migration. |
| `SEED_TABLE_UNKNOWN` | A table rule matches no table, or more than one. |
| `SEED_TABLE_FAILED` | A table with an explicit row count could not be filled. |
| `SEED_PSQL_UNAVAILABLE`, `SEED_CLIENT_UNAVAILABLE` | The image has no `psql`, or no `mysql`, `mariadb` or `sqlite3` client. |
| `SEED_PASSWORD_REQUIRED` | The database refused the login over the local socket. |
| `SEED_CONNECTION` | The database or file name is not valid, or the SQLite file can't be opened. |
| `SEED_CATALOG`, `SEED_CATALOG_LIMIT` | The catalog is invalid, or holds more than 256 tables. |
| `SEED_RESPONSE`, `SEED_QUERY` | The client returned something unexpected, or SQLite refused a query. |
| `JOB_TIMEOUT` | The job ran past its deadline. |

Reasons a table is `skipped` in the report:

| Code | Meaning |
| --- | --- |
| `SEED_CONFIG_SKIP` | The overlay skips the table. |
| `SEED_NOT_EMPTY` | The table already has rows. |
| `SEED_REFUSED` | The database refused the insert. The report gives the SQLSTATE. |
| `SEED_UNSAFE_TABLE` | The table changed or was created again while it was written. |
| `SEED_FOREIGN_TABLE` | A foreign table, or a virtual table in SQLite. |
| `SEED_PARTITION_CHILD`, `SEED_PARTITION_POLICY` | A partition child, which is filled through its parent, or a parent whose child has a rule. |
| `SEED_TYPE_UNSUPPORTED` | A required column has a type the generator does not know. |
| `SEED_INVALID_VALUE` | A name or value can't be written safely, such as a name with a backslash on MySQL. |
| `SEED_LIMIT`, `SEED_TOTAL_LIMIT`, `SEED_STATEMENT_LIMIT`, `SEED_GENERATION_LIMIT`, `SEED_UNIQUE_LIMIT` | Over 1,000 rows for the table, over 10,000 rows for the job, a statement over 96 KiB, over 100,000 generated cells, or no unique value found. |
| `SEED_INTERRUPTED` | The job was cancelled or ran out of time before this table. |

### Plug-in codes

| Code | Cause |
| --- | --- |
| `PLUGIN_TIMEOUT` | No answer in time. |
| `PLUGIN_PROTOCOL` | A line that is not JSON, not a response, or answers no request. A missing port method. |
| `PLUGIN_VERSION` | Another protocol version, in the manifest or in `initialize`. |
| `PLUGIN_RESPONSE` | A reply that does not match its schema or its request. |
| `PLUGIN_ERROR` | The plug-in answered with a JSON-RPC error. |
| `PLUGIN_LIMIT` | A reply line or the total output is too large. |
| `PLUGIN_EXITED` | The plug-in exited before sbx closed it. |
| `PLUGIN_START` | The program could not be started. |
| `PLUGIN_ABORTED` | The command was cancelled. |
| `PLUGIN_CHANGED` | The installed files differ from the install record. |
| `PLUGIN_INVALID` | The directory or manifest breaks a rule. |
| `PLUGIN_UNTESTED` | `plugin test` has not passed for the installed files. |
| `PLUGIN_BINDING` | Shared repo settings tried to bind a port to a plug-in. |
| `PLUGIN_NOT_INSTALLED`, `PLUGIN_EXISTS`, `PLUGIN_STORE` | The store has no such plug-in, already has one by that name, or is not a safe directory. |
| `PLUGIN_UNSUPPORTED` | The manifest names a kind this sbx can't host. Every kind in the manifest schema is hosted today. |
| `TRUST_PLUGIN` | The installed version is not the one the grant approved. |
| `CHECK_RUNNER` | A check runner failed or gave an answer that is not pass or fail with a code. |
| `IMAGE_UNVERIFIED`, `IMAGE_SETTINGS`, `IMAGE_CONTEXT_LIMIT`, `IMAGE_CONTEXT_CHANGED`, `TRUST_IMAGE_SOURCE` | Image sources. See [Run and engine codes](#run-and-engine-codes) and [Trust codes](#trust-codes). |

A failing runtime plug-in reads as an engine: `PLUGIN_TIMEOUT`, `PLUGIN_EXITED`,
`PLUGIN_START` and `PLUGIN_ABORTED` become `ENGINE_UNAVAILABLE`, `PLUGIN_ERROR`
becomes `ENGINE_OPERATION`, and the others become `ENGINE_RESPONSE`.

## Development

Use Node.js 24. For checkout development, use a cache containing the locked
dependency tarballs, then run the tests and compile the fixtures.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm ci --prefix tools --offline --ignore-scripts --no-audit --no-fund
npm run build
npm test
./bin/sbx.ts inventory --tree test/fixtures/observatory
./bin/sbx.ts plan --explain --tree test/fixtures/kiln
./bin/sbx.ts validate --tree test/fixtures/sundial
./bin/sbx.ts plan --explain --tree test/fixtures/sundial
```

The compiler has a separate lockfile under `tools/` so it stays outside the
runtime dependency tree and package identity. Use explicit relative extensions
for source imports. Node 24 runs erasable TypeScript in the checkout. The
staged build rewrites imports to JavaScript, preserves the launcher layout
and prints its fresh output directory under `dist/`. Run `npm run typecheck`
to check the CLI, runtime, tools, plugins, examples and tests without emitting
files. The build rejects JavaScript in these directories. The Next 14 discovery
fixture retains its required `next.config.mjs` filename. The build checks
that its entire contents are the empty configuration.

`npm test` runs the TypeScript test suites. Local tests use fake engines,
plugins, agents and evaluators and need no external network access. The
gateway tests run `/usr/bin/openssl` to make a temporary CA and key, and pass
the CA explicitly to test clients. CI also runs separate engine and frontend jobs.

Run `npm run coverage` after installing the root and tools dependencies to run
the same suite with coverage. The preload records Node children that inherit
the test environment. Explicitly isolated child environments stay clean.
The inventory includes executable JavaScript and TypeScript in `src`, `bin`,
`plugins`, `scripts` and `examples`, with zero hits for unexecuted files.
CI requires more than 95% each for lines, statements, functions and branches
using raw counts. A failed suite or an unmeasured metric also fails the job.
See `dist/coverage/summary.json` for file totals and
`dist/coverage/coverage-final.json` for Istanbul locations.

### Plugin Forge checks

Plugin Forge 0.14.0 checks the root Claude, Codex, Antigravity and Cursor
manifests against the release metadata in `capabilities.json`, `package.json`
and `package-lock.json`. The four files in `.forge/` record adoption and
the baseline for these files, CI, Git hook tooling and Rulebook configuration.
Review drift with `plugin-forge check --repo "$PWD"`. The pinned GitHub
Action runs on pull requests, weekly and on demand. Errors fail the job.

Run `node scripts/check-lifecycle.mts` to check staged versions and adoption
metadata with Node.js 24. To run it before each commit, use
`git config --local core.hooksPath .githooks` if you have no custom hooks.
If you already use a hook, call `.githooks/pre-commit` before its other checks.

Forge does not cover the SessionStart hooks in `hooks.json` and
`hooks/hooks.json`, the `scripts/ensure-sbx.mts` bootstrap, or the sbx
extensions under `plugins/`. Keep using the [tarball process](#build-and-install-the-tarball)
for owner-approved GitHub Releases. Forge does not publish sbx.

### Gated tests

The tests against real tools are skipped unless you set their variables. Each
needs its images already loaded: sbx pulls nothing.

CI runs them on Linux in four jobs beside `test`: `docker`, `podman`,
`kubernetes` and `frontends`. The `podman` job runs in a Fedora container with
systemd, because Podman runs health checks from systemd timers. The
`kubernetes` job uses a kind cluster.

| Variable | Also set | Runs | Needs |
| --- | --- | --- | --- |
| `SBX_TEST_DOCKER=1` | `SBX_TEST_DOCKER_SOCKET`, default `/var/run/docker.sock` | `test/docker.test.mts`, `test/conformance.test.mts`, `test/seed.test.mts`, `test/seeders.test.mts` | Docker Engine 28+, or Docker Desktop with Engine 28+. `busybox:1.37`. For the seeders: `mysql:8.4`, `mariadb:11.8` and `keinos/sqlite3:latest`, or the images named by `SBX_TEST_MYSQL_IMAGE`, `SBX_TEST_MARIADB_IMAGE` and `SBX_TEST_SQLITE_IMAGE`. |
| `SBX_TEST_PODMAN=1` | `SBX_TEST_PODMAN_SOCKET`, required | `test/conformance.test.mts`, `test/podman.test.mts` | Linux, beside a Podman 6.2+ service. `busybox:1.37`. |
| `SBX_TEST_APPLE=1` | `SBX_TEST_CONTAINER`, default `/usr/local/bin/container` | `test/apple.test.mts`, `test/conformance.test.mts` | A Mac with Apple silicon and a running `container` 1.8+. `busybox:1.37` and the engine image. CI does not run them. |
| `SBX_TEST_KUBERNETES=1` | `SBX_TEST_KUBECTL` and `SBX_TEST_KUBE_CONTEXT`, required. `SBX_TEST_KUBECONFIG`, optional. | `test/kubernetes.test.mts`, `test/conformance.test.mts` | A local cluster with `busybox:1.37` on its nodes. |
| `SBX_TEST_CUE`, `SBX_TEST_JSONNET`, `SBX_TEST_PKL` | Each is the absolute path of that evaluator. | The real-evaluator cases of `test/frontends.test.mts` | CUE v0.18.0, go-jsonnet v0.22.0 or Pkl 0.33.1 are the tested versions. |

```sh
SBX_TEST_DOCKER=1 node --test test/docker.test.mts
# With an explicitly selected Docker Desktop socket
SBX_TEST_DOCKER=1 SBX_TEST_DOCKER_SOCKET="$HOME/.docker/run/docker.sock" node --test test/docker.test.mts
# The seed jobs and the three seeders
SBX_TEST_DOCKER=1 SBX_TEST_DOCKER_SOCKET=/var/run/docker.sock \
  node --test test/docker.test.mts test/seed.test.mts test/seeders.test.mts

SBX_TEST_PODMAN=1 SBX_TEST_PODMAN_SOCKET="$XDG_RUNTIME_DIR/podman/podman.sock" \
  node --test test/conformance.test.mts test/podman.test.mts

SBX_TEST_APPLE=1 node --test test/apple.test.mts test/conformance.test.mts

SBX_TEST_KUBERNETES=1 SBX_TEST_KUBECTL=/usr/local/bin/kubectl SBX_TEST_KUBE_CONTEXT=kind-sbx \
  node --test test/kubernetes.test.mts test/conformance.test.mts
# SBX_TEST_KUBECONFIG=/abs/kubeconfig selects a kubeconfig other than ~/.kube/config

SBX_TEST_CUE=/opt/homebrew/bin/cue SBX_TEST_JSONNET=/opt/homebrew/bin/jsonnet \
  SBX_TEST_PKL=/opt/homebrew/bin/pkl node --test test/frontends.test.mts
```

The Docker test uses the preloaded image, checks the gateway and the direct
publication, and prints the IDs it creates and verifies removed.

### Conformance

Each port has one suite in [`test/conformance/`](test/conformance/README.md),
written as a function that takes a provider factory. The table under
[Ports and providers](#ports-and-providers) names each file.
`test/conformance.test.mts` runs every suite for the built-in providers. The
runtime suite runs against an in-memory fake engine by default, and against a
real Docker, Podman, Apple or Kubernetes engine with the variables above.

The checks of the runtime, source reader, recipe, seeder and evidence ports
live in `src/conformance/` and ship in the package, so `sbx plugin test` runs
the same ones. A new provider is selectable only after it passes its port's
suite.

### Packaging

`node scripts/package-alpha.mts "$release_dir"` builds and verifies the tarball.
See [Build and install the tarball](#build-and-install-the-tarball). The
package is named `@ryanhelms/sbx`, and its tarball is
`ryanhelms-sbx-<version>.tgz`. It holds compiled `bin/`, `src/`, `schema/`, `capabilities.json`, `README.md`,
`LICENSE` and `NOTICE.md`, with `ajv` and `yaml` bundled. `plugins/`, `test/` and `scripts/` are in the repo and not
in the package. `test/package.test.mts` checks the file list, an offline install
and the help text. It also checks
that a changed `LICENSE` changes the installed-package hash that trust records.

The release is a GitHub Release that carries the tarball, its `.sha256` file
and `installation.json`. Publication to an npm registry is not approved. The
manifest keeps `"private": true`, so `npm publish` refuses to run.

### Signed releases

> [!NOTE]
> No published release is signed yet. `v0.1.0`, `v0.2.0-alpha.1` and
> `v0.2.0-alpha.2` stay unsigned.

A signed release adds three files:

| File | Content |
| --- | --- |
| `release.json` | The version, the oldest Node.js that runs it, the schema versions, and the name, size and SHA-256 of every other file. |
| `release.json.sig` | The Ed25519 signature of the exact bytes of `release.json`: 64 bytes in padded base64, with at most one newline after it. |
| `<tarball>.sig` | The same kind of signature, over the tarball alone. `scripts/ensure-sbx.mts` checks it when it is given a key. |

To check a release, download all its files into an empty directory. Then run this from
a checkout of this repository. It needs no network and no dependencies:

```sh
node scripts/verify-release.mts <release-directory> <version>
```

It fails if a file was changed, is missing or isn't listed. The trusted keys are in that
script. Never take a key from the release itself.

For another program that reads `release.json`:

1. Check the signature over the received bytes before you parse them.
2. Refuse another `version` or `purpose`, and ignore fields you don't know.
3. Compare the release version, then each file's size and SHA-256.
4. Choose the key by `keyId`, the SHA-256 of the raw 32-byte key. Before sbx changes its
   key, a release signed with the old key names the new one.

**To publish**, start the `release` workflow from `main`. It builds and checks the tarball
without any secret and shows its digests. The key is in the protected GitHub environment
`release`, so signing waits until the owner approves that run. Without `publish`, the
workflow signs with a throwaway key and publishes nothing.

## License

sbx is licensed under the Apache License, Version 2.0. See [`LICENSE`](LICENSE).
The bundled dependencies keep their own licenses, which [`NOTICE.md`](NOTICE.md)
lists.

### Isolated JetStream recovery test

Use preloaded Linux images for NATS Server and a compatible NATS CLI. The
following opt-in test was exercised with NATS Server 2.15.3 Alpine and NATS
CLI 0.5.0. Set the three variables to the approved local image references
and Docker socket before running the test.

```sh
SBX_TEST_NATS_IMAGE="$server_image" SBX_TEST_NATS_BOX="$client_image" \
  SBX_TEST_DOCKER_SOCKET="$socket" node --test test/jetstream.test.mts
```

The test creates a temporary checkout and private stores. SBX starts a broker
and CLI client on a private network with no published ports. The fixture uses
synthetic messages, a durable consumer and a separate backup volume. It checks
acknowledged and pending sequences, duplicate suppression and new writes across
teardown and expiry. A child supervisor exits abruptly after lease acquisition
and again after workload startup. The test checks that a competing run is refused
until reconciliation, repeats teardown and verifies the original volume ID.
The persistence CI job runs this test and the zero-port Node fixture with
digest-pinned images and fails on skipped cases.

The recovery test verifies checksums before restoring the backup to empty
storage, then compares message payloads and resumes delivery. Cleanup targets
only the fixture's journal and confirmed volume IDs.

For an actual migration, quiesce producers, consumers and services that can
change stream or consumer state. Inventory every stream, KV bucket, object
store and durable consumer. Take a current application-level backup including
consumers and keep a verified copy outside the run store. Rehearse recovery in
isolation with seed scripts disabled. Compare configuration, sequences, payloads,
acknowledgements and pending deliveries before connecting clients. Keep the
source intact. If the replacement has accepted writes, preserve those changes
before rolling back. Application-specific state outside JetStream needs its
own recovery checks.

### Checking Node extensions across a restart

A broker health check alone cannot verify an application worker. In the
Agent Bus fixture, the Alpine authority image lacked Node. The supervisor
skipped both `traffic` and `response-time`, so that workaround did not test
event processing or checkpoint recovery. Alpine on the broker is fine.

To repeat the compatibility check, use a temporary project, grant store and
run journal. Start all containers through SBX on a private network without
published ports. Use the following inputs from the application repositories.

- Run NATS Server 2.15.3 with `-js -sd /data`. Give only the broker a
  persistent volume at `/data`. Use a separate NATS CLI 0.5.0 client to
  read checkpoints on the same network.
- Mount the Linux Agent Bus binary (revision `9a458e9`) and synthetic config
  read-only in a `node:24-bookworm-slim` authority. Point both the NATS
  adapter and mailbox at `nats://broker:4222` with provisioning enabled.
  Use namespace `fixture`, fresh identities and an empty authority cache.
  Run `agent-bus nats serve nats`.
- Pack `traffic` (`97c9970`) and `response-time` (`45d3a22`) with
  `agent-bus extension pack`. Serve the manifests, checksums and archives
  through a temporary release API on the installer's loopback interface.
  Set `AGENT_BUS_EXTENSION_API_BASE` there and run
  `agent-bus extension install ryanhelms/agent-bus-<name>@v0.1.0 --enable --json`
  for each package. Leave static extensions disabled.

Wait for both entries in `agent-bus extension supervisor --json` to show
`ready`, positive PIDs and zero dead letters. Send a signed direct question
with `--marker QUESTION --needs answer` and have the recipient reply to its
actual ID with `--marker ANSWER`. Use distinct recipient aliases for new
sessions. A retained directory can resolve a reused alias to multiple sessions.

Check `agent-bus extension health <name> --json` for `source=supervisor`.
A standalone probe can return empty counters before a worker is ready.
For a quiet fixture, verify the following metrics.

| Worker | Expected after one pair |
| --- | --- |
| traffic | Two messages, both direct, one question, one answer, one reply and one request needing an answer |
| response-time | One request, one answer, zero outstanding and last latency equal to the difference between envelope timestamps |

Read `ext.cp.<name>` in KV bucket `ABEXT_CHECKPOINT_fixture` for each
worker. Poll until the supervisor's `last_seq` matches the stored `seq`. Pause writes,
bring down only the fixture run and restart with the same broker volume,
a fresh authority and the release API offline. Wait for new supervisors to
take over the leases. Check for unchanged checkpoints and zero processed
posts before sending a second unique pair. Require the same metrics for
that pair alone and advancing checkpoints for both workers. Filtered events
can advance a checkpoint even when the worker has counted no messages.

In the isolated Node 24 run, both checkpoints went from 4 to 4 to 8.
Fresh workers counted zero old posts with the package server offline.
The two pairs measured 140 ms and 81 ms respectively, matching their
timestamps. Neither worker reported a dead letter. Sequence numbers and
latencies vary with the fixture. This tests completed pairs across a quiet
restart. It does not establish recovery of an unanswered in-memory request.
