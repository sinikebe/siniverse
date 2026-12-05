# CI-assigned application versions

The four applications start a new version epoch at `0.0.1`. Package and lockfile
versions remain `0.0.1` as the local/PR fallback. Previous release and cache
histories are archived, not deleted. Builds receive `SINIVERSE_VERSION` without
`v` and render it before calculating service worker/cache fingerprints. Footers
add `v` for display and work offline, without a runtime version fetch.

## Immutable source of truth

- Production: `siniverse-version/main/vX.Y.Z`.
- Dev once a production baseline exists: `siniverse-aligned-version/dev/vX.Y.Z`.
- Historical dev and dev before its first production: `siniverse-version/dev/vX.Y.Z`.

An annotated Git tag targets the exact tested/deployed application SHA. Its JSON
records schema/epoch, repository, channel, SHA, version, bump, PR, priorTag,
optional exact dev promotion source, automationRef and assigning runId.
Aligned dev assignments record `versionPolicy: production-aligned-dev-v1` and an
exact `productionBase`. The separate prefix keeps legacy assignments readable
when a visible version number is reused. A commit promoted to main can have one
dev tag in each production series, with the newest series used for dev builds.
The main tag records the exact source tag used at promotion.
Lightweight tags, malformed metadata, ambiguous SHA mappings and collisions fail.
The implementation creates new tag objects/refs only; no tags are moved/deleted,
and no branch commits, PAT or release service are introduced.

`deployment.json` records injected appVersion, versionTag, source and automation
SHAs. The read-only app job verifies the tag at context creation and again before
publication. Retries reuse the exact mapping for the commit in its production
series, including after a failed deployment. CI and its HTTPS probe verify
publication.

## Increment policy

The first dev assignment remains exactly `0.0.1`. Every subsequent integration
on dev increments patch once, regardless of PR titles, breaking markers or
`semver:*` labels. A merge commit counts once; commits imported from its feature
branch are not counted again. Multiple direct commits each receive a patch.

Every same-repository dev-to-main promotion increments the previous production
minor once and resets patch to zero. The first promotion is `0.1.0`. When the
live production probe passes, CI dispatches the existing dev workflow. If
production becomes `0.2.0`, the promoted source aligns to `0.2.0` on dev. Each
integration after that source receives `0.2.1`, `0.2.2`, and so on. If dev has
already advanced when the dispatch starts, CI assigns those patches in order
and publishes the current head.

On first adoption, an integration limited to the caller pins and contribution
rules can serve as the alignment commit when it immediately follows the promoted
source. An integration containing application files counts as the first patch.
A fast-forward of dev to its production merge commit also keeps the baseline.

An untagged dev source fails immediately with a retry instruction after dev
assigns its version. The version job rejects rewrites that lose the prior anchor.
Before publishing dev, CI verifies that the sealed build still uses the active
series of production.

## Queue, replay and permissions

Only the separate trusted version job receives tag-write permissions. Public
repository/main/dev guards run before runner allocation. It checks out pinned
central tools only, uses GitHub APIs, never executes application code and never
receives Cloudflare credentials. PRs and validation-only dispatches skip this job.
The app job remains contents-read; existing merged-branch cleanup stays separate.

Assignment is serialized per repository with `queue: max` and
`cancel-in-progress: false`. Replay remains necessary for superseded events and
finite queues. Paginated compare responses prove the previous anchor is an
ancestor and provide the complete range. Paginated closed PR metadata is filtered
by exact merge_commit_sha plus target base.ref before ambiguity checks. Historical
duplicates outside the range are ignored; associated-PR guesses are not used.
Commit parents establish the channel's first-parent integration path. Every
pending dev integration counts once, including intermediate direct commits;
side-branch ancestors imported by merges do not count. Every main integration
must be an exact approved dev-to-main promotion. All comparisons are completed
and validated before any missing assignment is created.

Public identity and current head are re-read before each tag creation. Stale runs
skip assignment/publication; the next current run replays missing merges.
Atomic ref collisions fail without force, deletion or branch writes.
No persistent cache or additional Actions artifact is introduced.

## Legacy Pages

Both selected main/dev heads must have successful CI. Pages resolves their exact
tags and injects `SINIVERSE_PAGES_MAIN_VERSION` and `SINIVERSE_PAGES_DEV_VERSION`
into `ci:pages`. Existing redirects/recovery are preserved. Heads and version
mappings are rechecked before publishing the existing ephemeral Pages artifact.

## Bootstrap and pin rollout

Working PRs always target dev. The owner tests dev before explicitly approving
a dev-to-main promotion from the same repository. Other main PR sources and
direct main pushes cannot assign or publish a production version. No workflow
automatically merges or promotes main. The app job uses contents-read and
pull-requests-read only to recheck that exact production provenance.

1. Review/test central code while retaining the currently pinned caller.
2. Merge the central PR into dev with a merge commit, preserving its reviewed source SHA.
3. Adopt the byte-identical CI caller in four apps and Pages caller in
   Finapp/Garapp, all pinned to that same new immutable SHA.
4. Publish and test dev first. Promote only through an explicitly approved
   same-repository dev-to-main PR, preserving distinct work. Dev begins at `0.0.1`
   and advances by patches; production starts at `0.1.0` and advances by minors.

Normal PR/merge runs validate the rollout. No extra manual dispatch is required.
Permanent main/dev and immutable tags remain; feature branches use safe cleanup.
