# A disposable development environment for a local directory

Use the runtime files in a chosen directory to start a separate development instance. The tool gives each run its own addresses, data and lifecycle. It can run native processes, container workloads and local test doubles. An overlay records only the decisions the source files cannot make. A missing decision prevents startup.

**Fresh implementation.** Implement from this specification and public tool references. Write new source, tests, fixtures, examples and documentation. Do not obtain or consult a private reference implementation or use another project's source, tests, identifiers, fixtures, configuration, directory structure or operational records as a template. Use invented applications and data. Generic techniques and independently selected open-source dependencies are in scope.

**Name and license.** The command and the project are `sbx`. The npm package is `@ryanhelms/sbx`. Keep the package name in package metadata and the command name in a single branding module (`src/branding.ts`). Keep the schema and on-disk state version IDs independent of the display name. The project is licensed under Apache-2.0: ship `LICENSE` in the package and name the license in the manifest. Keep the package private and never publish it to a registry without owner approval.

**This document.** It is normative and terse. `README.md` is the user guide and holds the reference tables: every command and flag, every settings key and overlay field, and every code. The two must not disagree. Where they do, the code decides and both are fixed.

## Inventory and overlay

`--tree <directory>` selects the exact root. Resolve its canonical path and reject a missing root. The current directory is the default. It can be a Git worktree or a plain directory. Git detection adds revision and worktree metadata. It never checks out, creates or deletes a worktree. Read and validate all known profiles, then select workloads for the requested run.

- Use a source-neutral inventory. A source reader emits workload IDs, source locations, profile predicates, roles (long-running or job), image/build or launch descriptors, ports, dependency conditions, health, storage and environment declarations. Each environment record has a workload, key, value kind, source location and merge origin. Services and jobs refer to IDs. If different readers describe one workload, require an explicit join and precedence.
- The built-in readers are `compose` and `overlay`. A reader plug-in adds another. The Compose reader works as follows. It detects one unambiguous root Compose file or uses the declared file. Read statically with duplicate-key rejection and bounded local YAML anchors and merge keys. Preserve unresolved expressions as data. Support environment maps and lists, images and local build contexts, commands, published port targets, named volumes, internal dependencies and profiles. Reject unfamiliar Compose composition affecting the plan. Never run Compose to discover the plan or read dotenv, credential stores, remote includes or shell values. An `env_file` needs an explicit replacement or a tracked key-only declaration for coverage. Image internals and app-loaded config are outside the discovered inventory.
- Classify every discovered workload as `native`, `container`, `fake` or `exclude`. A fake supplies the original logical endpoint through another declared runner. An exclusion requires a reason. Remove or rewire dependencies on exclusions explicitly. Classify every environment row as `keep` a literal/approved literal default, `bind` a typed run value or approved literal, `generate` a scoped test value, or `drop`. Include rows of excluded workloads and inactive profiles. Avoid blanket drop rules. A finite rule can select a group of workloads and known keys. A reviewed rule may cover a new key by matching its semantic type and source shape.
- In a config-free Compose run, the `compose-local` defaults classify standard image/build workloads as containers. Keep conventional commands and ordered dependency conditions, map declared publications to random loopback ports, give every run its own network and ephemeral volumes, and keep safe numeric/boolean settings and exact dependency DNS names. Publish the supported image recipes and their generated inputs: `redis`, `postgres`, `mysql` and `mariadb`. Do not guess values for arbitrary strings, credentials or unresolved substitutions. Reject unsupported fields or unapproved external mounts, networks, devices, privileges and host ports. Explain how to add a safe overlay decision.
- Exact entries override named groups, which override enabled defaults. Reject equal-priority conflicts, missing dependencies, invalid target references and cycles. An exact override that no longer matches should report stale configuration. Report all uncovered workload and environment rows with source locations and the inherited source when relevant. `validate` and `up` use the same compiler. Failure happens before a build, pull, plugin, app process or listener starts. `plan` can explain every outcome with redacted values. A configuration change enters a new plan rather than applying silently to the running one.
- A recipe is data, checked against `schema/recipe-v1alpha1.json`. A repo adds its own under `.sbx/recipes/`, at most 64 files of 64 KiB each. A repo recipe beats a pack recipe, which beats a built-in one, and a recipe limited by `tags` beats one for every tag. Two recipes from one source for the same image and tags fail with `RECIPE_CONFLICT`. The plan applies `generated` and `seeder`. `generated` belongs to the `compose-local` defaults: it applies to a container the Compose file declares and not to one the overlay declares, which binds its own values. `seeder` applies to a seed job whichever source declared its database. `ports`, `probe`, `storage` and `connection` are checked and reserved. `recipes [--tree]` lists the recipes and the one each image matched.
- Publish the plan format as `schema/plan-v1.json`. It covers the plan the compiler returns and the redacted report that `plan` and `validate` print.

## Detection

`detect` reads facts from the files a repo already holds. It runs only when asked, writes nothing and runs no repo code. Only `init --detect` uses its facts.

- A detector is `{ type, tiers, files, detect({ files, present }) }`. `files` lists the patterns it wants. The core walks the tree once, does every read and hands a detector only the text of matching files. `present` lists patterns for files that matter by name only. The core names them and never opens them. A detector never touches the filesystem, a process or the network.
- A fact has a `kind`, the fields that name its subject, the fields it claims, a `tier`, the `detector` and a `source` with `file`, `line` and an optional short `quote`. Environment facts hold key names only. Check every fact against `schema/facts-v1alpha1.json`, the tiers its detector declared and the files it was given. Leave out a fact that fails and report a warning.
- The tiers are `declared`, `configured`, `inferred` and `suggested`, highest first. Merge facts with the same kind and subject. The highest tier wins and lower facts stay as `overridden` with their evidence. Agreeing facts in the winning tier share one result with all evidence. Disagreeing facts in the winning tier become a `DETECT_CONFLICT` decision that lists the candidates. Never pick one. Runtime versions are compared as ranges: `20` and `20.11.1` agree, and so do `>=20` and `20.11`. Keep the most specific exact version with the evidence of both. Two versions that don't overlap, or two ranges with no exact version, still disagree. Mark `inferred` and `suggested` results for review. Keep the output order fixed.
- The first detectors are `compose` (declared, through the Compose reader), `dev-containers` (declared), `github-actions-services` and `gitlab-ci-services` (declared services, configured runtime versions), `package-manifests` (configured, with inferred service needs from client libraries), `lockfile-hints` (inferred) and `procfile` (declared). Name a service after its recipe when one matches the image.
- The later detectors are:

  | Detector | Tier | Reads |
  | --- | --- | --- |
  | `dockerfile` | declared | The last stage: base image, `EXPOSE`, `ENTRYPOINT` and `CMD`, an HTTP `HEALTHCHECK` path, `ENV` key names, `WORKDIR`. `ARG` defaults only. |
  | `kubernetes` | declared | Plain manifests in the usual folders: Deployments, StatefulSets, DaemonSets and Services. Skip a file with `{{`. Never use Secret data or an `env` value. |
  | `runtime-versions` | configured | `.nvmrc`, `.node-version`, `.python-version`, `.ruby-version`, `.go-version`, `.java-version`, `.tool-versions`, `mise.toml`, `rust-toolchain`, the `go.mod` `toolchain` line. |
  | `monorepo-tools` | configured | Workspace files of pnpm, npm, Lerna, Nx, Go and Cargo. Each member folder is a workload with a `path`. |
  | `framework-settings` | configured, inferred | Next, Nuxt, Vite, Angular, Django, Rails, Spring and ASP.NET config. A stated port is configured. A default port, command or health path is inferred. Never evaluate a script config. |
  | `migrations` | configured | Prisma, Knex, Sequelize, TypeORM, Drizzle, Alembic, Django, Rails, Flyway, Liquibase, golang-migrate and plain SQL folders. Migration and seed jobs, and the kind of database. |
  | `env-templates` | inferred | `.env.example`, `.env.sample`, `.env.template` and `.env.dist`, only with `--env-templates`. Key names only. |
  | `task-runners` | suggested | Task names in `Makefile`, `justfile`, `Taskfile.yml`, `package.json`, `composer.json`, `tox.ini`, `noxfile.py` and `Rakefile`. |

- Read a connection URL only up to its scheme. Report commands and never run them.
- `--env-templates` opts in to env templates. The core keeps the key of each line and drops the value, comments and other lines before a detector is called. Only a detector marked for templates is given one. Never read a real dotenv file under any flag.
- Never open `.git`, dependency and build folders, secret-looking files, env templates without `--env-templates`, anything a `.gitignore` hides, or a symbolic link. Support a documented subset of gitignore syntax. A broken file is a located warning and never a failure.
- Bound the scan: 20,000 entries, depth 16, 512 KiB per file, a 256 KiB prefix of a lockfile, 8 MiB in total, 2,000 facts, 500 files for one detector and 10 seconds. Report a reached limit as `DETECT_LIMIT` under `limits.hit`.
- In a monorepo, several app folders are a `DETECT_CONFLICT` decision of kind `app`. Workspace members count as app folders. `--app <directory>` selects one.
- Print `{ version, tree, facts, decisions, warnings, skipped, limits }`. Exit 0 for a complete report, 1 for an open decision or a reached limit, and 2 for invalid input.

The agent port (`src/agent/`) is optional. Its gateways are `none`, the default, and `acp`. `ai.agent` binds it as `{type, command, allow}` in machine or private settings only. `ai` in shared repo settings fails with `SETTINGS_SCOPE`. `command[0]` is an absolute path outside the tree. Never search `PATH` for it. Hash it before each use and record its real path and SHA-256 in the report.

- Contact an agent only for `detect --suggest [--suggest-file <pattern>]...` and `init --detect --suggest [--suggest-file <pattern>]...`. Without the flag, read no settings and start nothing. With `none`, start nothing and report the warning `AGENT_NONE`.
- Speak Agent Client Protocol version 1 as the client, over the agent's stdio, as JSON-RPC 2.0 lines: `initialize`, `session/new`, `session/prompt`. Declare `fs.readTextFile`, `fs.writeTextFile` and `terminal` as false. Give the session an empty private directory as `cwd` and no MCP servers. Stop on any other protocol version.
- Start the agent with the plug-in host's process rules: no shell, a fixed environment, its own process group, bounded lines and output, and a kill of the whole group on a limit. Allow 10 seconds to start and 60 seconds for the prompt.
- Refuse everything the agent asks of the client. Answer `session/request_permission` with a reject option when one is offered and with `cancelled` otherwise. Answer any other request, such as `fs/*` or `terminal/*`, with JSON-RPC error -32601. Count each refusal in the report. End the session after 32 requests.
- Keep only `agent_message_chunk` text for the session, up to 64 KiB.
- Send only files the scan already listed, so every skip rule holds, that match the allow-list: `README.md` and `CONTRIBUTING.md` at the root, plus `allow` from machine or private settings and `--suggest-file`. Send at most 8 files, 32 KiB of each and 96 KiB in all, as JSON strings inside one text prompt. Never send a path of the repo.
- Take one JSON block from the reply: `{facts: [{kind, source: {file, line}, ...fields}]}`. For each fact, set `tier: suggested` and `detector: agent` whatever the reply says. Drop a fact that cites a file that was not sent. Take the quote from the cited line. Redact every string like a detector's. Refuse the kinds `workload` and `compose-file`. Keep at most 50 facts and check each against the facts schema.
- Merge the facts after every detector, so they sit at the lowest tier and the fact limit drops them first. They never override a higher tier and always need review. A suggested runtime version goes through the same version merge as any tier: under a higher tier it is kept in `overridden` with `agrees`, and it changes no kept value.
- In `init --detect --suggest`, take every `suggested` fact with agent evidence out before matching. Give each the decision `DETECT_SUGGESTED`, which the draft prints as a comment. Never draft an active line from one.
- Turn any failure of the agent or its reply into a warning with an `AGENT_` code, the detector `agent` and the settings line that bound it. Give no facts and keep the rest of the report.
- With `--suggest`, add `agent: { type, tool, files, facts, refused, error }` to the report.

## From facts to a draft overlay

`init --detect [--write]` runs detection, scans the machine, matches each need and drafts an overlay. It installs nothing, pulls nothing and starts nothing. Plain `init` is unchanged.

- **Machine scan.** Report `{ version, engines, runtimes, managers, images }`. Ask the bound engine for its identity and its local images, as `providers test` does. Ask each known runtime and package manager for its version with a fixed name and a fixed argument. Take a tool only from an absolute `PATH` folder outside the tree, and pass over a file or link that leads into the tree. Run it from `/` without a shell, with a time limit, bounded output and a cleaned environment that tells version managers not to download. Never run anything from the repo. The scan is a function of its inputs, so a test passes a fake machine.
- **Matching.** Record for each choice the rule, the facts and what the scan showed.

  | Rule | When | Result |
  | --- | --- | --- |
  | `declared-image` | A file names the app's image. | Container from that image. |
  | `native-runtime` | The app has a start command and its runtime is installed at a version the repo accepts. | Native. Bind a known dev server's port flag to the run's port. |
  | `runtime-image` | The runtime is missing or wrong, the runtime image is local and the engine has `mount`. | Container with the app folder mounted read-only. Always the decision `DETECT_MOUNT`. |
  | `service-recipe` | A recipe covers the backing service. | Container at the named version with the recipe's generated password. |
  | `service-image` | No recipe covers it. | Container from the named image. |
  | `service-nearest` | The named version is not local and another version is. | The nearest local version. Always the decision `DETECT_VERSION_NEAREST`. |
  | `job-app-runner` | A migration or seed job has a plain command. | A `beforeReady` job in the app's runner that needs the database. |
  | `env-connection` | An env key names exactly one detected service. | Bind it to the run's address for that service. |

- **Decisions.** A need with no safe match is a decision with a code: `DETECT_RUNTIME_MISSING`, `DETECT_RUNTIME_VERSION`, `DETECT_IMAGE_NOT_LOCAL`, `DETECT_VERSION_NEAREST`, `DETECT_MOUNT`, `DETECT_COMMAND`, `DETECT_JOB`, `DETECT_EXTERNAL_API`, `DETECT_ENVIRONMENT`, `DETECT_SUGGESTED`, or `PROVIDER_UNBOUND` with a setup hint when no engine answers. Never pull an image or install a runtime to settle one.
- **Draft.** Emit a `sandbox/v1alpha2` overlay as text. Each line that comes from a file carries a comment with the file, the line and the tier. Mark a guess with `REVIEW:` and an open decision with `DECISION NEEDED`. Write env key names, typed references and `${generated.<name>}`. Never write a value read from an env file or a CI variable.
- **Output.** Print `{ version: 1, tree, apiVersion, file, draft, overlay, proposal, matching, decisions, unresolved, machine, warnings, limits }`. `--write` creates `.sbx/sandbox.yaml` with mode `0600` and never replaces a file. Any overlay already in the tree stops it with `CONFIG_EXISTS`.
- **After the write.** The plan compiles from the overlay alone. Detection is not run again. Discovery finds `.sbx/sandbox.yaml` when the root holds no `sandbox.yaml`.

### `sandbox/v1alpha2`

`sandbox/v1alpha2` extends `sandbox/v1alpha1`. A `v1alpha1` overlay is still accepted and compiles to the same plan.

- `source: {kind: detected}` marks a self-contained overlay drafted from facts, and `source: {kind: overlay}` in `v1alpha2` likewise treats each entry under `services` as a workload without requiring an empty `workload: {}` block. Env keys bound by `environment` rules are declared for it.
- `templates.<id>` defines reusable service blueprints instantiated via `use: <id>` with compile-time `${self.id}` substitution and inline `route` / `check` desugaring. Template inheritance cycles fail with `DEPENDENCY_CYCLE`.
- `profiles.<name>` may declare positive topologies via `services` (an ID list or an inline service/override map, mutually exclusive with `sourceProfiles`, `include` and `omit`), optional `jobs` and per-profile `inputs`, paired with optional top-level `defaultProfile`. Positive profiles automatically pull in transitive required dependencies and record `selection` provenance (`profile` vs `dependency`). `--input <name=value>` overrides declared inputs within their allowed `values`.
- Gateway `routes` and `checks` are validated across the full workload catalog and scoped to active target workloads in the selected `v1alpha2` profile. `trust review` and `enroll` without `--profile` approve the deduplicated capability union across declared `v1alpha2` profiles.
- `environment[].services` may be a list of workload IDs, each selected exactly.
- `${generated.<name>}` is a random value made for each run, 24 bytes as hex, shared by every use of the name. The run's secret source makes it. Allow it in environment values only. Keep it out of the plan, the grant and every report, and redact it from logs.
- `services.<id>.mount: {path, target}` asks for the `mount` capability.

### The `mount` capability

A container may be given one host path: a directory of the tree, read-only.

- The plan holds `{kind: tree, path, target, readOnly: true}`. `path` is a real directory in the tree with no link in it. Refuse a build, and a volume at or under `target`.
- Trust review lists a `mount` row with the real host directory. Refuse a run whose grant lacks that exact row with `TRUST_MOUNT`. Check the directory again just before the container is created.
- An engine has `mount` only by listing it. Refuse a plan that needs it on another engine with `PROVIDER_CAPABILITY`. Docker lists it. Podman does not, because its volumes are already sent as binds. The plug-in manifest schema does not accept `mount`, so a runtime plug-in never has it and is never sent a mount request.
- The core sends the engine one `mount: {source, target}` request field, only for a granted workload. Docker turns it into exactly one read-only bind and starts the command in `target`. Its request and intent checks refuse any other bind. `engineOptions` never carries a mount.
- State the risk where it is proposed: the container can read every file in that directory, and a read-only tree limits what the app can do.

## The alpha schema

Publish JSON Schema for every file format under `schema/`: the overlay (`sandbox-v1alpha1.json`, `sandbox-v1alpha2.json`), settings (`config-v1alpha1.json`), recipes (`recipe-v1alpha1.json`), detection facts (`facts-v1alpha1.json`), the plan (`plan-v1.json`), the plug-in manifest (`plugin-v1alpha1.json`), the plug-in protocol (`plugin-protocol-v1.json`) and the signed approval (`approval-v1.json`). Discovery takes the overlay from `sandbox.yaml`, `.sbx/sandbox.yaml` or one frontend file under `.sbx/`. The root has `apiVersion: sandbox/v1alpha1`, optional `source` and `defaults`, and the blocks below. Reject unknown fields for the selected schema. All paths are relative to `--tree` unless they are paths supplied directly by the trusted caller. Check confinement again after symlink resolution. Both JSON and YAML data forms are accepted. No executable syntax in references.

| Field | Contract |
| --- | --- |
| `source` | `{kind: compose, path: compose.yaml}`, `{kind: overlay}` for a self-contained manifest, `{kind: plugin, reader: <name>}` for an installed reader plug-in, or `{kind: detected}` in `sandbox/v1alpha2`. A manifest declares workload inputs with `services.<id>.workload` and environment inputs with `services.<id>.workload.env`. With a Compose source, the same fields can add local fixture workloads under unused IDs. These go through the same classifier. |
| `defaults` | `compose-local` or `explicit`. Omission means `compose-local` when a Compose file is detected. |
| `services.<id>` | `run` specifies the disposition. `argv`, `cwd`, `image`, `imageSource`, `build`, `endpoint`, `needs`, `replaceNeeds`, `storage`, `probe` and `watch` override or add runtime behavior. `mount` exists in `sandbox/v1alpha2` only. `engineOptions.<type>` holds tuning for one engine type, checked by that type's own allow-list. `exclude` requires `reason`. For `fake`, set `replacement` to a declared runnable service. Runtime-specific fields are checked for that runner. An `addEnv` map declares sandbox-only bindings and errors if it collides with a source key. `outputs` declares typed values derived from effective env, assigned endpoints or fixture exports. |
| `environment` | List of rules with a known `services` selector and maps or key lists for `keep`, `bind`, `generate` and `drop`. `keep` optionally permits a restricted literal default form. `generate` names a run-scoped key ID, byte count and encoding. Consumers of the same ID share the value. `bind` may use run endpoint and resource outputs, selected inputs and literal fixtures. |
| `profiles` | Name, source profile selection, explicit additional/omitted workload IDs and named route targets. Classification covers all, including currently disabled workloads. |
| `inputs` and `jobs` | Inputs have typed defaults, finite values or confined file paths. Jobs use argv and declared env or a seed specification, with `build`, `beforeReady` or `afterReady` stage, dependencies, timeout, and fail/warn policy. Build jobs declare input paths, excluded paths, outputs and consumers. A conditional job declares the boolean input that enables it. A skipped conditional job satisfies dependencies and reports the skip. A scheduled job reaches success before its dependency is satisfied. |
| `identities` | Test identities by ID. References expose a stable username and an `example.test` email. The password is independently generated for each run and can be bound in workload and check environments. |
| `instance` and `routes` | TTL and an optional longer maximum (`maxTtlSeconds`), an optional `isolation` (`shared-vm` or `vm-per-container`), optional expiry when the root vanishes, local listeners and routes. Each listener has loopback bind, assigned port, optional local host label and TLS mode. HTTPS accepts certificate/key files and a CA or an approved certificate-provider argv with a declared output schema. Each route declares listener, match (`exact` or segment `prefix`), target service, optional prefix strip and WebSocket support. Allow a local reject response. Choose exact before prefix and longest prefix first. Equal precedence conflicts fail. |
| `checks` | Named HTTP assertions or bounded argv checks with approved context. Report assertions and meaningful failures separately from readiness. Declare authenticated or mutating checks explicitly. An HTTP check may name a check plug-in as `runner`. A run has at most 32 checks. A check has 5 seconds by default and 30 at most, and a batch has 60. |

`services.<id>.envFiles` maps exact Compose `env_file` path strings to `{keys: [...]}` for a complete key-only declaration or `{replace: true}` to discard the file wholesale. Tracked keys enter environment coverage as missing values and follow Compose environment precedence. Added replacement bindings go in `addEnv`. The compiler never opens the files.

Use typed tokens such as `${services.cache.hostPort}`, `${listeners.ui.origin}` and `${inputs.mode}` in scalar values or one argv element. Never interpolate a shell expression. Port allocation and generated values occur after approval. Preflight can type-check references without a bound port. Pass endpoints appropriate to the caller's network. Native callers use engine-published loopback ports for container resources. Container callers use private DNS. No default path from containers into a host-native application. Require a supported, explicitly approved mechanism or reject that topology. Resolve only approved references. An app cannot invent a gateway target by sending a URL. A fixture can publish typed outputs through a size-bounded JSON file in its private run directory. The runner passes the file path to the fixture, validates it after its probe and withholds sensitive fields from logs and plan output. An expected output that is absent or invalid prevents dependent workloads from starting.

Two services suffice for a starter Compose app. Here the image's default cache storage is anonymous and owned by the run. The image built from `.` listens on the declared target and uses the private DNS name. This example has no overlay.

```yaml
services:
  catalog:
    build: .
    ports:
      - { target: 8080, published: '8080', app_protocol: http }
    environment: { CACHE_HOST: cache }
    depends_on: [cache]
  cache:
    image: redis:alpine
```

## Seed an empty database

A job declares exactly one of `argv` or `seed`. Seed jobs run in `beforeReady`
or `afterReady`, with job dependencies, `enabledBy`, `timeoutMs`, and
`onFailure`. Order the seed after the app's migration job and place any app
seed job before or after it as appropriate. A seed job requires its database
workload to be a long-running container in the selected run. The plan and
trust review include the seed job's settings. `up --seed <number>` overrides
the stored seed number for this run without changing the approval.

The following describes the default `postgres` seeder. The other seeders
follow the same contract and are described under Seeders below.

The runner uses the owned container's `psql` through the local engine. It
verifies the container's exact journaled ID and ownership marks. The client
starts with a clean environment and connects to the Unix socket at
`/var/run/postgresql` on the standard Postgres port. Only literal database
and role names are accepted. Password authentication and configurable
connection strings, hosts, ports, and sockets are outside this contract.
An existing source database is outside the contract.

The runner reads the database catalog after migration and passes its schema
model to a deterministic, engine-independent row generator. The default
schema is `public`, the default seed number is 1, and the default count is
10 rows per table. Per-table overrides can skip a table with a reason, leave
it to the app, or supply a row count. An override must match one table in the
selected schemas. Tables with rows are left alone. Referencing tables can
use the keys already present, including keys assigned by database defaults.
Foreign tables and partitions that would route into foreign tables are
ineligible.

Rows follow foreign key order with sorted ties. Supported columns include
standard scalar types, length and precision modifiers, enums, and domains
over supported types. The generator handles ordinary primary keys, unique
constraints and column indexes, including composite keys, and foreign keys
including composite and self references. The database supplies identity,
serial, generated, and other defaulted values where applicable. Database
defaults, database-generated values, existing rows and app-owned rows
have their own sources of variation. Same-seed repeatability applies to
the generator's values with the same schema, options and available keys.

Each table is inserted atomically, with `search_path` set to the table's
schema and then `public` for the insert and its deferred checks, so the app's
triggers can use unqualified names. Generated numbers are positive. A job
that finds no table in the selected schemas fails with `SEED_NO_TABLES`.
The job's deadline is 120 seconds unless `timeoutMs` sets another, up to 600
seconds. A statement waits at most 5 seconds for a lock. The database enforces arbitrary CHECK
and exclusion constraints, expression and partial unique indexes, and
references in required foreign key cycles. The generator does not solve
those constraints. A failure under a default row count is reported and the
job proceeds. A table with an explicit row count that cannot be filled
fails the job, subject to its failure policy. The run record and `up`
result include the seed number and per-table `seeded`, `skipped` or `app`
outcome. The report includes an inserted count or a stable reason and,
when returned by Postgres, the SQLSTATE and constraint name. It never
contains row values. The job bounds row counts, catalog and statement size,
and execution time.

### Seeders

A seeder is the dialect for one kind of database. The plan chooses it for each
seed job and stores it as `seeder` in the job: `seed.seeder` from the overlay,
else the `seeder` of the recipe that matches the database workload's image,
with repo recipes before built-in ones, else `postgres`. An unknown seeder
fails planning with `PROVIDER_UNKNOWN`. The run uses the stored seeder and
looks nothing up. The seeder is part of the seed capability, so a different
seeder needs a new grant.

Every seeder keeps the rules above. It reaches the database only through a
command in the owned container, with a cleaned environment and no network
address. It writes one table in one transaction that checks again that the
table is empty. It shares the row, catalog, statement and time limits and
the report format. Seeders are `postgres`, `mysql` and `sqlite`.

`mysql` serves MySQL and MariaDB. It runs the image's `mysql` or `mariadb`
client over `/var/run/mysqld/mysqld.sock` with `--no-defaults`. A schema is a
database, and `schemas` defaults to the `name` database. The official images
require a password over the socket. A fixed shell script reads it inside the
container from `MYSQL_ROOT_PASSWORD` or `MARIADB_ROOT_PASSWORD` for `root`,
or from `MYSQL_PASSWORD` or `MARIADB_PASSWORD` for another user, drops every
other variable and passes it to the client as `MYSQL_PWD`. The password is
never part of the plan, the run record or an argv. The catalog comes from
`information_schema`. A table is written under a write lock after a check
of its creation time and its emptiness. Statements never hold a backslash,
because the client and the server read it differently: such a value is
written in hex and such a name is refused.

`sqlite` fills a database file inside a container workload. The seed block
gives `file`, an absolute path in the container, in place of `user`, `name`
and `schemas`. A seed block with `file` needs a seeder that fills a file, and
such a seeder needs `file`. The seeder runs the image's `sqlite3`, version
3.37 or newer, without an init file, and opens the file read-write without
creating it. The only schema is `main`. The catalog comes from the pragma
table functions. Declared types map to generator types by SQLite's affinity
rules. A table is written in a `BEGIN IMMEDIATE` transaction with a 5-second
busy timeout and foreign keys enforced.

An `identities` entry has the shape `<id>: {}`. Identity references are
typed strings. Usernames equal their IDs and email addresses use
`example.test`. Passwords come from the system's secure random source for
each run. `logins [ID]` is the only command that exposes them. The tool
holds them in the run's private store, withholds them from diagnostics, and
removes them during cleanup. An application seed job stores the login using
the application's own password handling.

## CLI and state

All lifecycle commands accept `--tree` for workspace scoping. Once a run exists, prefer its opaque ID. An ambiguous name requires an ID. `ls` can explicitly list the user's store. Each response has a versioned JSON form for automation. Send progress to stderr in JSON mode. Exit 0 on successful results, 1 on an operational/check failure, and 2 on invalid input, configuration or missing approval. Include a stable error code and source location where applicable.

| Command | Result |
| --- | --- |
| `inventory` | Print the source inventory. It prints literal values as written, so it is the one report that is not redacted. |
| `doctor`, `init` | Report prerequisites for the selected profile. Print a suggested overlay and unresolved decisions. `init --write` creates a new file without overwriting existing config. `init --detect` drafts the overlay from detected facts and the machine scan. |
| `validate`, `plan --explain` | Compile without running code. `--config` selects a caller-provided, data-only overlay. Show the full inventory, profile, dispositions, replaced fields and runtime capability requests. Redact secrets and opaque input values by default. |
| `trust review`, `trust enroll`, `trust check`, `trust revoke` | Review the canonical plan; install or revoke machine-managed grants through the operator interface. `revoke` needs a terminal (`TRUST_OPERATOR_REQUIRED`), and so does `enroll` without `--approval`. `enroll --approval` takes the signed approval of a registered app instead. Verify the P-256 signature over the exact bytes received before reading them. Refuse an unregistered key, an altered or expired approval, one that expires more than ten minutes ahead, another project and another review. Record its one-time value before saving the grant, and keep that record until well after the expiry, also after a revocation. `check` compares the plan with the grant without one. A checkout cannot supply its own trusted policy. |
| `approver add`, `approver ls`, `approver remove` | Register, list and remove the public keys of host apps that may approve plans. `add` and `remove` need a terminal. `add` asks for the fingerprint that the app shows and compares it with the key file. A signature proves which key signed, not that a person was present: that is the app's duty. |
| `up` | Recompile, verify grants, allocate, start and wait for required probes. Return the run ID, revision when available, listener origins and status. On failure return the run ID if allocated, the failed step and log location. `--ttl` sets this run's lifetime within the approved maximum. `--detach` returns the same result once the run is ready and leaves the supervisor in its own session. |
| `extend ID` | Ask the live supervisor to keep a run for at least `--ttl` seconds from now. Never move an expiry closer. Count the approved maximum from the start of the run, and refuse a longer request with `RUN_LIFETIME_LIMIT`. Without a declared maximum, the approved TTL is the maximum. Save the new expiry before it takes effect or is reported. |
| `logins [ID]` | Read test identities for one run in the operator's private store and selected tree. An ID is required if several runs match. Cleanup removes the identity file. |
| `ls`, `check`, `logs` | Report fresh status or explicit unknown. Run declared assertions against the chosen run. Read bounded, private logs. |
| `exec ID --workload ID` | Run one command, or a shell, in a running service, with its input and a terminal on request. The live supervisor checks the plan and grant again. The client then checks the generation, engine identity and ownership marks, and starts the command itself. Pass its exit code through, and keep standard output for the command alone. End the command when the client closes or the run ends, never the service. A native command runs as the user, with `confinement: none`, and without the variables that hold secrets. Never record its output. |
| `logs ID --follow` | Print the kept output of each active workload and job as versioned JSON lines, then new output until the run ends. Give each record of a workload the next sequence number, its stream and its bytes, exact for native processes and as the engine stored them for containers. Keep the newest output of each workload in two private segments of 1 MiB. Print a `gap` line wherever output was dropped, interrupted or withheld. Each line carries a cursor that `--since` resumes from. Redact secrets before output is stored, across chunk boundaries and for each stream. |
| `status [ID]` | Print the stored record summary of one run and, when its supervisor answers, the live summary. `live` says which. `--watch` prints the run's events as JSON lines, old then new, until the run is `stopped` or `failed` or the user interrupts. It reads the private events file and the journal only. |
| `watch` | Follow every run of a tree or, with `--all`, a store as versioned JSON lines: a snapshot first, then ordered changes with a rising `sequence`. Each line carries a cursor that `--since` resumes from. Replay the events that a disconnected client missed, and print a `gap` line for whatever cannot be replayed. Report state, links, expiry and pending cleanup from a fixed list of fields, never secrets, test logins, process IDs or engine IDs. Read the journals and event files only. With `--usage <seconds>`, also ask the supervisor of each live run for the CPU time, memory, memory limit, network traffic and process count of its workloads. Report a value that cannot be measured as `unavailable`, never as zero. Never let a slow supervisor delay other lines, and never replay a sample. |
| `capabilities` | Print the commands, versioned features, built-in runtimes and published schema versions of the installed package. Read nothing else. |
| `image pull REFERENCE` | Pull one public image through the bound Docker, Podman or Apple engine. On Apple's, also take the engine image that this release names, once the approved plan has a container. Take only an exact `<repository>@sha256:<digest>` that a container of the approved plan uses, and check the whole grant before asking the engine anything. Refuse a tag, any other reference, and a reference meant for an image plug-in or a build. sbx sends no registry credentials, but Apple's command may use logins saved with it. Print progress and one result as versioned JSON lines, and confirm the digest on the engine before the result. `up` never pulls. |
| `machine create`, `machine ls`, `machine remove` | Write, list and remove the template of a blank Linux machine: a private directory with one overlay, used as `--tree`. Take only an image by exact digest. Write memory and CPU limits for every built-in container engine, and a process limit where the engine has one, a lifetime of one hour and a maximum of eight. Copy `--files` into the template and mount the copy read-only: never mount a directory outside the tree. Write a template whole or not at all, never over another one, and refuse to remove one that has a run. Approval, runs and cleanup are those of any tree. Do not call it strong isolation. |
| `config render` | Print the overlay as the plain JSON that sbx checks, with the source file, the frontend and the evaluator's path, SHA-256 and version. A YAML or JSON overlay is printed as parsed. |
| `providers ls`, `providers test`, `config explain` | List ports, provider types, instances and bindings with the layer that chose each. Probe an instance's identity without creating anything. Show every setting with its layer and source position. |
| `detect` | Read facts from repo files and merge them by trust tier. Print facts, evidence, decisions, skip counts and limits. Write nothing and run nothing. `--suggest` also asks the agent that machine settings bound, when there is one. |
| `recipes` | List the built-in recipes. With `--tree`, add the repo's recipes and the recipe each image matched. |
| `plugin add`, `plugin ls`, `plugin remove`, `plugin test` | Install, list, remove and test plug-ins in the machine's plug-in store. |
| `spi status`, `spi context-provider` | Report Harness SPI contract bindings and detected harnesses, or serve `context-provider@1` (`collect`) over v0.2 NDJSON stdio for active runs. |
| `down`, `gc` | Drain one owned run. `down` first cleans up under the run lock. If a live supervisor holds the lock, it sends `drain`. If that is not accepted in two seconds, it writes the stop file. It then waits a bounded time for the lock. GC previews expired or definitively dead owned runs; `--apply` executes the listed reconciliation after rechecking ownership. An invalid edited manifest cannot block authorized cleanup. |

The flags are `--tree`, `--compose`, `--config`, `--profile`, `--input`, `--docker-socket`, `--grant-store` (default `~/.sbx-grants`), `--run-store` (default `~/.sbx-runs`), `--plugin-store` (default `~/.config/sbx/plugins`), `--linked-root`, `--exec-dir`, `--seed`, `--ttl`, `--detach`, `--explain`, `--write`, `--detect`, `--app`, `--env-templates`, `--suggest`, `--suggest-file`, `--acp`, `--harness`, `--harness-or-first-available`, `--prompt`, `--all`, `--watch`, `--since`, `--follow`, `--workload`, `--interactive`, `--tty`, `--shell`, `--cwd`, `--heartbeat`, `--usage`, `--approval`, `--key`, `--image`, `--files`, `--machine-store` (default `~/.sbx-machines`) and `--apply`. `--acp` post-processes non-interactive command results through an ACP or `agent-invocation@0.1` harness (or an ordered `--harness-or-first-available` fallback chain) and validates the reply against the command's exact output schema before returning it; it is refused on `up`, `trust`, `approver`, `image`, `machine`, `exec`, `logins`, `watch`, `logs --follow`, `volume rm`, `status --watch` and `spi context-provider`. `--docker-socket` always means Docker and is the flag layer of the runtime binding. `--help` prints the usage, and `--json` changes only the help output. An unknown command, flag or argument fails with `INVALID_ARGUMENT` and exit 2. A command that fails without a code of its own reports `DISCOVERY_FAILED`, `PLAN_FAILED`, `TRUST_FAILED`, `RUN_FAILED` or `PLUGIN_FAILED` and exits 1.

Store run records outside the source directory in a private, per-user store. Give each installation/store, run and lifetime generation an opaque independent ID. Capture engine identity and immutable engine object IDs. Write an intent before creating an object, then retain its returned ID and ownership marks. Use atomic state updates, a narrow per-run mutation lock, and verified process start identities/handles. Teardown verifies the current engine, the exact ID and run marks. Never delete by display name, PID alone, image or broad label. Leave ambiguous objects alone and report them. Keep pending work if the engine is unreachable. Record the provider behind each port at `up`: instance name, type, version and the options that reach it on this machine. `down` and `gc` reopen that provider through the registry, from the journal alone. They need no tree, settings file or flag. A flag is an explicit override. Records without this field still load and fall back to the flag or the machine's settings. Remove nothing unless the engine reports the recorded identity. A runtime may offer `find(kind, marks)`, declared as the `find` capability. Use it only to settle a journaled create intent with no reply: adopt one exact match, close the intent in a later command when nothing matches, and otherwise leave it `CREATION_UNCERTAIN`. Never use it to discover objects. Stop only owned process trees. After an abrupt exit, reconcile on the next safe invocation. TTL runs while the supervisor is alive. Other runs stay available during cleanup. No machine-wide sandbox count gate.

### Named volume lifetimes

Only explicit `sandbox/v1alpha2` storage entries, including template entries, accept
`lifecycle: run` or `lifecycle: persistent`. Normalize the field to `lifetime` on
the plan mount. Omission means `run`. Compose defaults, recipe-generated storage
and implicit image volumes remain run-owned. For a persistent mount set
`noCopy: true` and reject an explicit false. Within the selected profile all active
mounts of a source must agree on lifetime. A persistent source permits at most one
writable mount, including across services.

Persistent mounts require the explicit `persistent-volumes` runtime capability.
Approval requires a distinct `persistentVolume` row for each workload, real
checkout root, profile, runtime instance, source, target and access mode. Pin the
runtime options by digest without exposing their values. An ordinary mount grant
cannot authorize retention. Docker advertises this capability. Keep one
private record per store, real checkout, selected profile, engine identity and
logical source. Journal intent before creation, check the exact name, creation
stamp and volume-specific ownership marks before use, and refuse missing or
changed objects. Record the attachment key in the run before taking the lease.
Release only that run’s lease after its resources are reconciled. A failed
cleanup retains the lease for retry. Neither teardown nor GC deletes persistent
volumes. On unsupported runtimes refuse startup with
`PROVIDER_CAPABILITY` before allocating run resources. Never downgrade retained
storage to a run-owned volume.

Use `volume ls` for checkout-local journal inventory, optionally filtered by
profile. `volume inspect <source>` verifies the selected profile and engine,
volume identity, ownership marks and creation time. `volume rm <source>
--confirm <id>` requires the inspected ID and no lease. Serialize deletion
with acquisition, verify absence before forgetting the record and never force
removal. All three accept `--tree`, `--profile` and `--run-store`. Inspect
and removal also accept `--docker-socket`. Return version 1 JSON with a
`volumes` array and the `removed` ID on successful deletion.

## Settings and provider wiring

Settings choose which provider fills each port. They use `apiVersion: sbx.config/v1alpha1` and `schema/config-v1alpha1.json`. The keys are `providers`, `defaults`, `bindings`, `profiles.<name>.bindings`, `tools`, `ai`, `spi` and `supports`. `spi` configures machine/private Harness SPI integrations (`harness-discovery@1`, `harness-catalog@1`, `agent-invocation@0.1`, `dlp-sanitizer@0.1`, `secret-provider@0.1` for `${secrets.<NAME>}` in `sandbox/v1alpha2`, `policy-guard@1`, `voice-profile@0.1` and `agent-messaging@1`). `supports.<port>` lists the provider types a repo is tested on. It is advisory: `providers ls` reports it and nothing is refused. There are three files: machine settings at `~/.config/sbx/config.yaml` (`XDG_CONFIG_HOME` is honoured when absolute), shared repo settings at `.sbx/config.yaml`, and private settings for one checkout at `<config home>/sbx/trees/<SHA-256 hex of the tree root's real path>.yaml`. The private file is kept on the machine, outside every checkout, so no file in a repo can define an instance or a location. Read all three as static, bounded data. The shared file must be a regular file at that exact path inside the tree. Refuse links. Read no other path, and ignore any other settings-like file in the tree.

A provider instance has a name, a `type` and options. Each provider type owns the schema of its options and lists which options are locations. A binding maps a port to an instance name or to `{type}`. A type resolves to `defaults.<type>` from machine settings, then to the built-in instance of that type. The bindable ports are `runtime`, the one container engine of a run, `processes` for native programs, and `evidence`, which is bound by type name. A binding for any other port is kept, ignored and listed by `providers ls` under `ignored`. Built-in defaults are `docker` and `native`. The built-in `docker` instance has no socket, so no engine opens until a flag or settings supply one. The built-in `podman` instance has none either, and only settings supply one.

One composition root (`src/wiring/`) resolves each port in this order: flag, profile, private, shared, machine, built-in default. The first layer that binds the port decides it. The result records the instance and the layer, file, line and column that chose it. `up`, `doctor`, `validate`, the trust commands except `revoke`, `providers` and `config explain` use the tree's settings. `down` and `gc` read nothing inside the tree, so a checkout can't block or redirect cleanup. They reopen the provider each run journal records. The flag overrides it. The machine and private settings must parse, and their bindings serve only a run recorded without a provider. When Node's permission model denies `validate` the machine file, it checks the plan alone.

Only machine or private settings may say where an engine is, and both live outside the checkout. Only they may define instances. `defaults` are machine-only. A shared file that holds `providers`, or any binding that carries options, fails with `PROVIDER_LOCATION`. `defaults` elsewhere, or `tools` or `ai` in the shared file, fails with `SETTINGS_SCOPE`. A shared binding to a plug-in fails with `PLUGIN_BINDING`. Another `apiVersion` fails with `UNSUPPORTED_VERSION`. A shared file that is a link fails with `INVALID_FILE` or `PATH_OUTSIDE_TREE`. A binding to an undefined instance, or to a type with no default, fails with `PROVIDER_UNBOUND`. An unregistered type fails with `PROVIDER_UNKNOWN`. A provider that can't fill its port, or lacks a capability the plan needs, fails with `PROVIDER_CAPABILITY`. A file or option set that breaks its schema fails with `INVALID_SETTINGS`. `config explain` of an unknown setting fails with `SETTING_NOT_FOUND`. Every error carries a source location.

## Runtime providers

Ask a runtime for neutral resources only. A request is one of: the private network of a run, a run volume, or a workload. A workload request holds the exact image ID, `argv`, `entrypoint`, `env`, the run network's exact ID with aliases, mounts of run volumes by exact ID, endpoints and an optional health command. An endpoint is a workload port on `127.0.0.1`, at a port the engine picks (`auto`) or one sbx chose. Every request carries the object's run-scoped name and ownership marks. No request names an engine's object, driver or option. Engine words live only in that engine's adapter.

Create each object in two steps. `plan(requests)` returns one intent for each request and reaches nothing. An intent is plain JSON in the engine's own terms and says exactly what will be created. The same request gives the same intent. `create(intent)` creates exactly that and returns the exact ID. It refuses an intent its own plan could not have made. Journal the intent before `create` runs. An intent lists the paths that hold run values as `sealed`, and the journal keeps a SHA-256 digest of each in place of the value. A request the engine cannot keep safely fails in `plan`, before anything is journaled. The journal records a workload under the kind `container`, as before. Records without an intent still load and clean up by exact ID and marks.

A workload may carry `engineOptions.<type>` in the overlay. Each runtime provider type owns a JSON Schema for its options, as it does for its settings. Check every known type's options against its schema at plan time, whichever engine is bound, and fail with `INVALID_ENGINE_OPTIONS` at the field. Keep options for an unregistered type in the plan, unchecked and unused, with an `ENGINE_OPTIONS_IGNORED` warning that carries a location. At run time a workload gets only the options of the engine that runs it, and that engine checks them again. A schema is an allow-list of tuning. It must not hold a way to set a privilege, a host namespace, a capability, a host path, a device, a publication or a label. Docker allows `memory`, `shmSize`, `cpus`, `pidsLimit`, `ulimits`, `tmpfs`, `platform`, `stopSignal` and `user`. Podman allows the same without `platform`, which its Docker API ignores, and so does `apple`. A type with no schema takes none. Each `engineOptions.<type>` is a capability in the grant, so a change needs a new review (`TRUST_ENGINE_OPTIONS`). A plan without engine options keeps the same plan output and grant.

The `docker` runtime type talks to a local Docker Engine over a Unix socket. Its one setting is `socket`, a location. Accept an engine that reports Linux containers and version 28 or newer. On macOS accept Docker Desktop only. Refuse anything else with `ENGINE_UNSUPPORTED`, and a socket path that is not absolute with `ENGINE_SOCKET`. Docker lists the `mount` capability. The `native` type fills the `processes` binding on macOS and Linux. It takes no settings and no engine options.

The `podman` runtime type reuses the Docker adapter over Podman's Docker-compatible API socket. Its one setting is `socket`, a location. Keep only these differences. Identity: accept a service whose `/version` names `Podman Engine`, version 6.2 or newer on Linux, and that answers Podman's own `/libpod/info` with the same version and `serviceIsRemote: false`. Refuse anything else, and refuse to run off Linux, with `ENGINE_UNSUPPORTED`. Podman returns a random `ID` for every `/info`, so name the engine `podman:rootless:<digest>` or `podman:rootful:<digest>`, where the digest is the SHA-256 of the host name, the rootless flag, and the graph, run and volume roots. Requests: send no Docker bridge options on the network, mount run volumes as named binds `<volume>:<target>:ro|rw[,nocopy]` and refuse a target with a colon, and leave out the health start interval. Publication: name `127.0.0.1` in every binding, and after every start read the bindings from the container list and from the container's own settings. If any is not `127.0.0.1`, stop the workload and fail with `ENGINE_PUBLICATION`. Everything else, including exact IDs, marks, `find`, `exec` and the intent check, is the Docker adapter's. Podman is selectable because the runtime conformance suite passes on rootless and rootful Podman 6.2.

The `apple` runtime type (`src/run/apple/`) drives Apple's `container` 1.8 or newer on a Mac with Apple silicon, through one program that is pinned like `kubectl` and started with an empty environment. Refuse anything else with `ENGINE_UNSUPPORTED`. Its one setting is `container`, an absolute path (`ENGINE_CONTAINER` otherwise). The engine identity is the SHA-256 of the service's data folder. `instance.isolation` is a required capability of the same name: `shared-vm` or `vm-per-container`. Refuse an engine without it with `PROVIDER_CAPABILITY`. `apple` lists both and uses `shared-vm` when the plan names no mode. Refuse a `vm-per-container` plan in which two containers use the same volume (`INVALID_ATTACHMENT`). Record the effective mode and the engine image's digest in the trust review and in the journaled intent of the run network, and report the mode in `status`. A plan without the setting keeps the same plan output and grant.

Map neutral resources this way. A run network is one Apple network and its virtual machines, all with the same marks: one machine with the network's name, or one for each workload, named by the network and the workload's place in the plan. Start all of them with the network, so that every address is known before the first workload is created. Removing the network lists and removes every machine of its name, also after a failed or interrupted start. A machine runs a Docker engine from an image pinned by digest in sbx, and never fetches it. Volumes and workloads are objects of that engine, so an exact ID holds the machine's name and the engine's own ID, and removing the machine removes them all. With a machine for each workload, a workload gets the names of the others as host entries, looked up when it is created, and its machine passes TCP and UDP traffic from the other machines of the run to it, except on the ports sbx publishes. Traffic from the host itself reaches published ports only. The core passes the endpoints and limits of every workload with the network request, because the size and the published ports of a machine are fixed when it starts. Publish on `127.0.0.1` only, and refuse a machine with any other publication. Take an image only as the `linux/arm64` variant that was resolved, and check the archive's content before loading it. Reach the engine through a socket in a directory of mode 0700. Apply workload limits in the engine: stop the start if a control group is refused. Do not describe this as safe for untrusted code before a separate security review.

The `kubernetes` runtime type (`src/run/kubernetes/`) drives a cluster on this machine through one `kubectl` program and no client library. Its instance options are `context`, `kubectl`, `kubeconfig` and `namespacePrefix`. All are machine facts. `kubectl` is an absolute path outside the tree and is never searched for. A provider type lists the options that name a program as `executables`. The wiring pins each by real path and SHA-256 when it resolves a bound instance (`PROVIDER_EXECUTABLE` when it cannot). The grant holds the pins beside the type and version, and the run journal records them. The adapter hashes the program before its first use and again whenever the file's identity changes, and refuses another program with `ENGINE_KUBECTL`. Start `kubectl` without a shell, with an empty environment, in its own process group, with a time limit and bounded output. Pass `--context`, `--kubeconfig`, `--request-timeout` and the checked `--server` on every call. Send manifests as JSON on stdin and read JSON back.

Before any other call, read the context's server URL with `kubectl config view --minify -o json`. Require HTTPS to `127.0.0.1`, `::1` or `localhost` with no proxy, else fail with `PROVIDER_REMOTE`. Refuse a context with a credential plug-in. The engine identity is the context name, the UID of the `kube-system` namespace and the server URL. It survives a restart and differs between clusters. kind is the tested cluster tool. Report others as untested.

Map neutral resources this way. A network is one namespace, named from the prefix and the object token, with the ownership marks as labels, the `baseline` Pod Security level, and a `NetworkPolicy` that allows traffic inside the namespace and DNS. Enforcement depends on the cluster's network plug-in, so state it as a limit. The policy denies outbound traffic too, which Docker allows. Keep it denied and document the difference. A volume is a `PersistentVolumeClaim` in that namespace. A provider that declares `scoped-volumes` gets the run network's exact ID in each volume request. A workload is one bare `Pod` with `restartPolicy: Never`, the exact image with `imagePullPolicy: Never`, no service account token, no service links, all capabilities dropped except `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID` and `SETUID` (which official database images need to own their data and switch user), no privilege escalation and the `RuntimeDefault` seccomp profile, plus one headless `Service` for each network alias. Never set `privileged`, `hostNetwork`, `hostPID`, `hostIPC`, `hostPath`, `hostPort` or an added capability. Do not force a non-root user. Health is a readiness probe. A pod is created with a scheduling gate, and `start` removes the gate. `engineOptions.kubernetes` allows `resources` only. An exact ID holds the kind, namespace, name and UID. Delete with the UID as a precondition in the request, so the API server refuses when another object has the name, then wait a bounded time until the object is gone. `find` selects by the marks as labels and checks each result again. `exec` confirms the pod's UID and marks first.

The cluster publishes nothing. A runtime may declare `forward` in place of `publish`. Then sbx opens each TCP endpoint itself: it picks a free loopback port, asks the runtime for the forwarding command, and starts it through the process runtime. The forwarder is journaled before it starts, runs in a process group of the run, is covered by the listener-ownership proof, and is started again when it exits. For Kubernetes the command is `kubectl port-forward --address 127.0.0.1`. A plan with a non-TCP endpoint needs `publish` and fails `validate` with `PROVIDER_CAPABILITY`. Images are local only: check that every node lists the image, and fail with `IMAGE_NOT_LOCAL` and the command that loads it. sbx loads nothing itself.

Engines are local only. A location that reads as a remote address, such as `tcp://`, `ssh://` or `host:port`, fails with `PROVIDER_REMOTE` in settings, in a flag and in a run journal. No setting allows one. Allowing a remote engine needs its own design.

## Configuration frontends

An overlay may be written in CUE, Jsonnet or Pkl. A frontend (`src/frontends/`) is chosen by file extension and renders the file to plain JSON by running that language's evaluator. sbx then reads the JSON exactly like a YAML overlay: same schema, same compiler, same plan. Default discovery takes `sandbox.yaml`, `.sbx/sandbox.cue`, `.sbx/sandbox.jsonnet` or `.sbx/sandbox.pkl`. More than one fails with `CONFIG_AMBIGUOUS`. A frontend file must be a regular file inside the tree, within the overlay size limit, with no link on its path. Locations in rendered JSON carry the source file and a JSON pointer in `path`.

Only machine or private settings name an evaluator, under `tools.<type>.path`, as an absolute path. `tools` in the shared repo file fails with `SETTINGS_SCOPE`. Never search `PATH`. The evaluator must be outside the tree. Hash it before each use.

Evaluation has no ambient authority. Start the evaluator without a shell or stdin, in its own process group, with only the environment the frontend sets, an empty temporary home, a time limit and bounded stdout and stderr. Kill the group when a limit is hit. No clock, randomness, environment variable, network or program call is reachable, and reads stay inside the tree after links are resolved. Each frontend states what its evaluator's flags enforce and what a static scan enforces before the evaluator runs:

- CUE: `cue export --out json <file>` with `CUE_REGISTRY=none` and no injection flags. With no `cue.mod` at the tree root it runs in an empty directory. The scan refuses `@tag`, `@embed` and `@extern`, any import outside the standard library and the tree's own module, linked package files or directories, and vendored `cue.mod/pkg`, `usr` and `gen`.
- Jsonnet: `jsonnet -- <file>` with no external variables, top-level arguments or library paths. Jsonnet cannot confine imports, so the scan reads every import transitively. Each must be a relative path to a regular file inside the tree with no link on the way. `importbin` is refused.
- Pkl: `pkl eval --format json` with `--root-dir <tree>`, `--allowed-modules file:`, `--allowed-resources` limited to `file:` and the output-format property, `--no-cache`, `--no-project`, `--settings pkl:settings` and `--timeout`. The scan refuses `pkl:platform` and `pkl:release` in the file and in modules imported by a plain relative path. This scan is best effort and guards machine facts only.

Rendering the same file twice gives the same bytes. The plan records `frontend`: type, source file, SHA-256 of the source, SHA-256 of the rendered JSON, and the evaluator's path and SHA-256. Trust adds one `frontend` capability with those values, so review and approval cover only the rendered JSON, and a change to the evaluator, the source or the output fails with `TRUST_FRONTEND` until a new review. A YAML overlay adds nothing, so its plan and grant are unchanged. Codes: `FRONTEND_UNAVAILABLE`, `FRONTEND_ESCAPE`, `FRONTEND_FAILED` (with bounded stderr), `FRONTEND_OUTPUT`, `FRONTEND_TIMEOUT`.

## Execution, freshness and gateway

Start resources and dependency jobs before their consumers. Apply per-operation deadlines, cancellation, bounded retries for idempotent operations and reverse-order cleanup for partial starts. Use an isolated home and temporary paths, explicit env and resolved argv. Avoid shell interpretation. The engine gets only approved build and run inputs. Data volumes, networks and port publications belong to this run. For a native service, require an explicit loopback bind or an owned socket/bound-port report. When a legacy process needs a port number, bound retry on a bind collision and verify the endpoint before exposing it. Do not advertise a Node-specific shim as an operating system restriction.

For native TCP endpoints on macOS and Linux, verify that the assigned `127.0.0.1` port has a listener and that every socket that could accept there belongs to the workload’s live supervised process group. Include descendants, wildcard and potentially dual-stack listeners, and multiple sockets sharing a port. Do not reuse an earlier result for readiness at startup or for `check`; make a new observation or join one already running. While the run serves, renew it during supervision, and let the gateway forward only on a success observed within a short, stated window. An absent or foreign listener degrades readiness. Inaccessible ownership evidence makes readiness unknown. Both failures report `ENDPOINT_OWNERSHIP` and refuse forwarding and checks that depend on the endpoint. Native applications can use their ordinary HTTP responses, WebSocket handshakes and TCP protocol. Container publications continue to use engine ownership evidence. The gateway supplies its run ID and generation for listener checks.

Port ownership is a snapshot. A listener can change between the observation and a connection made within that window, and an already-connected stream can outlive the listener. This check does not authenticate an application or the content it serves, establish exclusive custody of a descriptor passed between processes, or restrict where native processes can bind. Listener observations are never used to select a process to signal or stop.

A live supervisor serves one private control endpoint on loopback with four requests: `check`, `status`, `drain` and `extend`. Authenticate each request and reply with a per-run key kept in the private store, and bind the proof to the request type and, for `extend`, to its number of seconds. Accept each request once, within a short time window, with no body. Refuse an unknown authenticated request with a code and every unauthenticated request without detail. `status` returns state, reason, step, generation, jobs and workloads, never secrets. `drain` starts the same shutdown as the stop file and replies once it is accepted.

A run is `starting`, `ready`, `degraded`, `unknown`, `stopping`, `stopped` or `failed`. Change the stored state only through one table of allowed moves. Cleanup may begin from every state except `stopped`, and no run leaves `stopped`. Publish each state change, readiness result, build, job, seed and check batch as a small event to in-process subscribers, and append it to a private, size-capped event file beside the run log. Events hold IDs, states and codes, never secrets. A failing subscriber does not affect the run. `ls` names runs with unfinished cleanup in `pending`. Readiness requires current evidence from required endpoints, owned containers and build state. A missing resource or failed build is degraded. Stale or inaccessible evidence is unknown. Capture probe time, reason and generation. Keep probes cheap and separate from full scenario checks. Build only on declared inputs. Debounce saves, handle additions and deletions, and offer polling when native events miss changes. Queue a new generation when a change lands mid-build. Release outputs and restart consumers after success. If a tool cannot stage writes, exclude competing writers and surface any partial or stale output. Preserve working output where possible. Report CPU and memory when available.

Keep the public gateway socket open on loopback from selection through teardown. Give browser runs distinct local host labels because cookies can span ports. Support HTTP and operator-provisioned HTTPS. The package never installs a certificate authority or disables certificate checks. For HTTPS, accept an explicitly approved certificate/key provider and CA for tool probes. Use HTTP/2 and HTTP/1.1 at the front and HTTP/1.1 to the initial upstreams. Validate Host/authority and applicable WebSocket Origin, verify TLS, remove connection-specific headers and caller-supplied forwarding metadata, and keep query strings and method/body intact. Stream bodies and events with backpressure and cancellation. Support HTTP/1.1 WebSocket upgrade. Upstream targets must resolve to the owned run. Include a minimal run identity assertion so checks cannot silently hit a different instance.

## Approval covers a repository, within a bounded grant

One human reviews enrolled source roots, trusted executable and allowed capabilities. For Git, key enrollment to the canonical common-directory identity, owner, approved linked-worktree roots and trusted launcher identity. Verify each new worktree's membership and location. For a plain directory, enroll that root. Approval covers normal code edits and eligible new worktrees without prompts, within the granted policy. An unattended command cannot authorize itself. Pass CI policy from trusted setup outside the tested checkout. Invalidate or request review for a different repository, unapproved worktree/location or executable, changed plugin binary, and proposed capability outside the envelope. The same applies to new mutable paths, registry/image/build scope, explicit external mounts and network scope. Keep artifact/version pins and the policy outside the source root. A branch can request a capability and cannot grant it. Recheck changed plan inputs before execution. The grant records the provider type and version behind each port the plan uses, and the path and SHA-256 of each program that provider starts, such as `kubectl`. A built-in provider has the package version. A run whose resolved type or version differs fails with `TRUST_PROVIDER` and needs a new review. The instance name and its location are machine facts: the review shows the instance, and the grant pins neither. A grant without this field stands for the built-in types.

This isolates ordinary local development runs. Native processes can still act with the current user's authority. An agent with unrestricted access under that user can bypass or edit a same-user installation. To enforce approval against hostile code, place the launcher, policy and engine under a separate principal or VM and remove direct access. Keep ambient credentials, personal homes, auth sockets, secret files and real secret bindings out of normal execution. Typed, generated test credentials and local fakes cover test data. Block privileged containers, host networking, shared engine sockets and remote engine contexts in the alpha. A private bridge and loopback publishing do not enforce outbound isolation. Avoid claiming otherwise. Default probes never call a real identity or third-party service.

## Extension boundaries and verified hosts

The initial extension interfaces are data readers, container recipes, native command recipes, fixtures, jobs and checks. Built-ins share the same typed input and output contracts. A repo can declare a small fake server or mock issuer as a local workload with exported endpoint/fixture data. The app owns authenticating its synthetic identities and the shape of its fixtures. Routes and checks consume typed outputs. The plug-in protocol below accepts pinned plug-in directories with a separate API version, declared capabilities, bounded I/O and validation of returned data. A plugin cannot own the store or bypass cleanup. Publish schema migrations before stabilizing v1. An unsupported version fails explicitly.

Each extension point is a port with a registry of providers. Each port has a written contract beside its registry.

| Port | Registry | Built-in providers | Contract in short |
| --- | --- | --- | --- |
| Runtime | `src/run/providers.ts` | `docker`, `podman`, `apple`, `kubernetes`, `native` | Exact IDs and marks, loopback-only endpoints, neutral requests, a pinned engine. |
| Source reader | `src/sources/index.ts` | `compose`, `overlay` | Static, bounded reads inside the tree. Returns neutral inventory rows. |
| Recipes | `src/recipes/index.ts` | `builtin`, `repo` | Schema-checked data. Generates test values and never stores one. |
| Seeder | `src/seed/index.ts` | `postgres`, `mysql`, `sqlite` | Reaches the database only through the given `execute`. |
| Evidence | `src/run/ownership.ts` | `linux`, `darwin` | Answers true only when the run's group holds every listener. Signals nothing. |
| Image source | `src/images/index.ts` | `preloaded` | `resolve(reference, engine)` returns the exact local image ID. Never contact a registry. `pull` and `build` are capabilities a source must list and the grant must approve. No built-in source lists either. |
| Secret source | `src/secrets/index.ts` | `generated` | `open()` gives the generated values and test logins of one run. Values exist only at run time, never in a plan, a grant, a report, the journal or an event. A login password is cut from logs. Only `logins` shows a login. |
| Check runner | `src/checks/index.ts` | `http`, `command` | `run(check, host)` is bounded in time and size. It answers pass or fail with a code, and sends a credential only where the check declares it. |
| Store | `src/store/index.ts` | `local-files` | Run records, locks, private files and grants. A private per-user location outside the tree, atomic writes, exclusive locks and strict record validation. |
| Agent | `src/agent/index.ts` | `none`, `acp`, `spi` | Takes one text prompt and returns text. The agent gets no path, file access, terminal or tool. Optional and off by default. |

Settings bind the runtime port for containers (`runtime`) and for native processes (`processes`), the evidence port by type name, and the agent port through `ai.agent`. The other ports are fixed. `providers ls` lists every port but the agent port with its types, and marks the bindable ones. The runtime capabilities are `processes`, `containers`, `networks`, `volumes`, `scoped-volumes`, `images`, `publish`, `forward`, `exec`, `state`, `logs`, `find` and `mount`. A plan that needs one the bound runtime lacks fails `validate` with `PROVIDER_CAPABILITY`. A plan that needs an image capability its source does not list fails with `PROVIDER_CAPABILITY`.

Each port but the agent port has one conformance suite in `test/conformance/`, written as a function that takes a provider factory: `runtime.ts`, `source.ts`, `recipes.ts`, `seeder.ts`, `evidence.ts`, `images.ts`, `secrets.ts`, `checks.ts` and `store.ts`. The suites cover ownership by exact ID and marks, cleanup after a crash, loopback-only publishing, intents that are stable plain data and are journaled before the create, refused engine options, static reading inside the tree, schema-checked recipes, seeding only through the given `execute` with no row values in reports, evidence that fails closed, image lookup by exact ID with no registry contact, secret values that appear in no plan, grant, report, journal or event and passwords cut from logs, checks that are bounded and answer with a code only, and stores that are private, atomic, locked and strict. The checks of the runtime, source reader, recipe, seeder and evidence ports live in `src/conformance/` and ship in the package, so `sbx plugin test` runs the same ones. The files in `test/conformance/` register them with `node:test`. Built-in providers run them in `test/conformance.test.mts`, and the runtime suite also runs against a real Docker engine when `SBX_TEST_DOCKER=1` (with `SBX_TEST_DOCKER_SOCKET`), against a real Podman service when `SBX_TEST_PODMAN=1` (with `SBX_TEST_PODMAN_SOCKET`) and against a real local cluster when `SBX_TEST_KUBERNETES=1` (with `SBX_TEST_KUBECTL`, `SBX_TEST_KUBE_CONTEXT` and optionally `SBX_TEST_KUBECONFIG`). `SBX_TEST_CUE`, `SBX_TEST_JSONNET` and `SBX_TEST_PKL` name real evaluators for the frontend tests. `npm test` runs the TypeScript suites with local fixtures by default. CI also runs dedicated Docker, Podman, Kubernetes, persistence and frontend jobs. A new provider is selectable only after it passes its port's suite.

Plug-ins follow that protocol. A plug-in is a directory with an `sbx-plugin.yaml` manifest (`schema/plugin-v1alpha1.json`) that names it, the port it fills, its version, the argv that starts it and, for a reader, the files it reads. A runtime manifest lists `capabilities`, from `containers`, `networks`, `volumes`, `images`, `publish`, `exec`, `state`, `logs` and `find`, and may list `locations`. An image manifest may list `pull` and `build`. The host starts it without a shell, with a fixed environment, in an empty private directory and in its own process group. It speaks JSON-RPC 2.0, one JSON message per line, on stdin and stdout. The core sends `initialize` with protocol version 1 and refuses any other version in the reply. It then sends the port's calls and finally a `shutdown` notification. Every reply is checked against `schema/plugin-protocol-v1.json` and against size limits before use: 1 MiB per message, 8 MiB of output per session, and 64 KiB of stderr kept and never parsed. `initialize` has 5 seconds and other calls have 10. A timeout, a malformed or oversize reply, an early exit or a cancelled command ends the session with a `PLUGIN_` code and kills the whole process group, and the step's cleanup still runs.

A plug-in receives only the data its port passes and returns only data. The core keeps every safety decision: static bounded reads, loopback-only endpoints, the journal, removal by ID and marks, and trust. Seven ports are open to plug-ins. The secret source, store and agent ports are not. `src/plugins/protocol.ts` holds one row per kind: its port, its methods, and a request and a reply schema for each method.

| Kind | Methods | Selected by | The core still decides |
| --- | --- | --- | --- |
| `reader` | `read` | `source: {kind: plugin, reader: <name>}` in the overlay | Which files are read, inside the tree and within a size limit. The reader gets text and never a path. Rows carry a file and a line. |
| `recipe-pack` | `recipes` | Every installed pack that passed its test, in name order | Recipes are data, checked against the recipe schema, at most 64 per pack and 64 KiB each. Repo beats pack beats built-in. |
| `runtime` | `identify`, `plan`, `create`, `inspect`, `remove`; optional `image`, `start`, `state`, `exec`, `logs`, `find` | `bindings.runtime` in machine or private settings | `plan` takes neutral requests and returns one intent each, as opaque engine data. The core refuses an intent for another engine, kind or name, a request with engine options and an endpoint off `127.0.0.1`. The journal holds the intent before `create`, and only a planned intent is created, unchanged. Names and marks are the core's. Every object is inspected again and matched by exact ID and marks before use and before removal. `find` results are checked mark by mark. Published ports must be on `127.0.0.1`. The engine identity is `<name>:<id>` and is checked on cleanup. A hung or dead plug-in is `ENGINE_UNAVAILABLE`, and cleanup is still attempted with a new process. |
| `seeder` | `seed` | `seed.seeder` on a job, or a recipe's seeder | The plug-in builds argv and parses output. The core runs each argv through its own `execute` and keeps table order, row limits, deadlines, cancellation and the report. A reply holds counts and codes, never row values. |
| `evidence` | `listeners` | `bindings.evidence` in machine or private settings | The plug-in reports listeners and the guard's parent and group. The core decides ownership. Anything but a complete, well-formed reply is unknown, and unknown is not owned. |
| `image` | `resolve`; optional `build` | `services.<id>.imageSource` in the overlay | The manifest lists `pull` or `build`. Either needs an approved `imageSource` row: plug-in version and hash, capability, `network: true` and, for a build, the context digest. The core makes the context, a bounded private copy of the tree under the skip rules of detection, and checks the row again before the plug-in starts. It looks the returned ID up on the run's engine and refuses one the engine does not hold (`IMAGE_UNVERIFIED`). Options come from the machine's provider instance of the same name. |
| `check` | `check` | `runner: <name>` on an HTTP check. The plug-in joins the check runner registry. | The core makes the request and compares the status. The runner gets the check ID, the status and at most 256 KiB of body. It gets no URL, header, cookie or environment. It answers pass or fail with a `CHECK_` code. Any other answer is `CHECK_RUNNER`. |

Shared repo settings cannot bind a port to a plug-in (`PLUGIN_BINDING`). A plug-in is selectable only after `sbx plugin test <name>` passed. The command runs the generic protocol checks and the port's conformance checks, and it lists under `skipped` what it could not run: for a runtime, the checks that need an image on a real engine. On a pass it records the plug-in's version, directory hash and the suite version in `<store>/<name>.tested.json`. A plug-in without a record for its current hash and the current suite version is refused with `PLUGIN_UNTESTED`, and an untested recipe pack is not asked. Removing a plug-in removes its record, so a changed plug-in is added, tested and reviewed again.

`plugins/procfile-reader` is the reference plug-in: a reader for `Procfile` rows in plain Node.js with no dependencies. It is in the repo and not in the package.

`plugins/buildpack-image` is a reference image source. It wraps a builder CLI that machine settings name, such as Cloud Native Buildpacks `pack` or Railpack, and builds an app image with no Dockerfile. It is in the repo and not in the package. It is tested with a fake builder only.

The default image source stays `preloaded`, which never pulls and never builds. A workload without `imageSource`, or with `imageSource: preloaded`, compiles to the same plan and the same grant as before. A workload with another `imageSource` names its `image` and takes no `build` and no `mount`, in both overlay versions. Refuse either mix with `INVALID_RUNNER_FIELD`. A run without the workload's `imageSource` row in its grant stops with `TRUST_IMAGE_SOURCE`. No engine option and no repo setting implies that row.

Only the machine installs a plug-in. `sbx plugin add <directory>` copies it into the machine's plug-in store (`~/.config/sbx/plugins`, or under `XDG_CONFIG_HOME`) and records its version and one SHA-256 over the whole directory: each file's path, mode and bytes. Links and special files are refused. `plugin ls`, `plugin remove <name>` and `plugin test <name>` list, remove and exercise installed plug-ins. A repo can only name a plug-in. A missing one fails with `PLUGIN_NOT_INSTALLED` and nothing is installed for it. The host hashes the installed directory again before every start and refuses a changed one with `PLUGIN_CHANGED`. A plug-in a plan uses is a capability in `trust review`, pinned in the grant by version and directory hash. That includes recipe packs, seeders and check runners the plan names, and a runtime or evidence plug-in bound in settings. Under `trust check` and `up`, a plug-in whose installed version or hash is outside the grant is not started and fails with `TRUST_PLUGIN`. Grants for plans without plug-ins are unchanged.

Implement the CLI as an npm package with Node.js 24, with no install script. Workloads can use any language available on the host or in their configured image. Verify Docker Engine on Linux and Docker Desktop on macOS first. Require Docker Engine 28 or later for Linux localhost publishing and check its actual bind behavior. Use an explicitly accepted local engine context. Test actual bind behavior and engine network semantics. Podman 6.2 or later on Linux, and Apple's `container` 1.8 or later on Apple silicon, are supported through their own provider types. Mark WSL2, native Windows, Podman on macOS and other Docker-compatible engines experimental until their own ownership, file watching, TLS and network checks pass. No cloud service is required. The alpha ships as a versioned, checksummed npm tarball, `ryanhelms-sbx-<version>.tgz`, on a GitHub Release. Registry publication is not approved. Sign every release from the first signed version on: `release.json` lists each file with its size and SHA-256, and an Ed25519 signature covers its exact bytes. The private key exists only in a protected GitHub environment, and the owner approves each use. Verification needs no network and takes the trusted keys from the source, never from the release.

## Codes and exit status

Every error, decision, warning and check result carries a stable code. Print an error on stderr as `{"version": 1, "error": {"code", "message", "location"}}`. Exit 0 on success. Exit 2 for invalid input, a failed discovery or plan, a trust denial and a run that can't be selected. Exit 1 for a run, engine, plug-in or check failure, a `doctor` report with a missing prerequisite, a `providers test` that fails, and a detection report with a decision or a reached limit. Adding a code is compatible. Changing the meaning of a code is not. The README's codes reference lists every user-facing code by area.

## Limits and what is not built

- Native workloads, plug-ins, agents and frontend evaluators run as the user. sbx bounds their input, output, time and environment and adds no operating-system sandbox. Evaluator memory is not limited.
- Approval protects against mistakes and stale state. It is not enforced against hostile code that runs as the same user.
- Built-in image sources never pull and never build, so a run never does either. Images must already be on the engine. The one exception outside a run is `sbx image pull`, which pulls one digest that the current grant names. The buildpack reference plug-in has run against a fake builder only.
- Docker needs Engine 28 or newer, and Docker Desktop on macOS. Podman needs 6.2 or newer on Linux and has no `mount`. Apple's `container` needs 1.8 or newer on Apple silicon, runs `linux/arm64` images only, and has no `mount` and no volumes that outlive a run. Kubernetes is tested on kind only. Its `NetworkPolicy` depends on the cluster's network plug-in and denies outbound traffic where enforced. It matches an image by tag on each node.
- The tests against real engines and real evaluators are opt-in and are not part of CI.
- Not built: VM engines behind the runtime port, a separate-user mode, and remote engines.
