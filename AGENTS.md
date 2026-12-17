# Beatmap Lens engineering guide

## Owners

- `packages/beatmap-lens/`: independently published npm toolkit; keep APIs DOM-free and separate from campaign policy, local storage, and ensomi runtimes.
- `apps/inspector/`: human inspection and review UI plus local service; follow `apps/inspector/DESIGN.md` for interface changes.
- `harness/`: read-only source evidence and human examples for workers.
- `annotation/`: discovery, selection, annotation, independent audit, delivery, learning, and evaluation (whole-chart discovery and selected-section annotation carry different coverage claims).
- Shared agent skills mirror into `.agent/skills/` (Antigravity) and `.agents/skills/` (Codex) via `~/ensomi/bin/sync-skills`; keep `mania-pattern-judgment` for annotation/calibration. Record durable research decisions in `research-relay` (`ensomi-labs/commons`, branch `s3d-i/relay-notes`), never obsolete `agent-notes`.

Directory organization does not create another published package. The toolkit and Inspector may develop toward intelligent mapper assistance independently of annotation research.

## Implementation

- Treat valid `.osu` files as baseline input; handle malformed/unsupported input only when requested or evidenced.
- Prefer direct data flow, small focused functions, clear names, and minimal state; avoid speculative fallbacks, validation layers, abstractions, and invalid-input tests.
- Keep package support at 4K-10K; Inspector prioritizes 4K-7K. Annotation workflows document their supported key counts separately.
- Keep one implementation of source identity, judgment contracts, and human review transitions; app adapters may consume it without expanding public API.
- Support paired ensomi development by configuring repo, dataset, and runtime paths explicitly rather than assuming one machine layout.
- Manage Python tooling with root `pyproject.toml` and `uv.lock` (`uv sync --locked`, `uv run --locked python`, local `.venv`). Ensomi audio extraction keeps its own configured runtime.
- Breaking repository changes are allowed; do not add old-path wrappers or preserve obsolete controller behavior without a live consumer.
- Preserve real human records and their meanings; repo cleanup is not authority to alter Foundation definitions, judgment guidance, or expert assessments.

## Documentation and research

Write docs in English: reusable operating instructions in `docs/annotation/`, self-contained conclusions in `docs/research/`, design decisions in `docs/decisions/`. Job roles belong beside annotation code.
Public docs may cite compact source-linked findings (beatmap identity, section, judgment) and local path examples, and must keep required facts self-contained instead of relying on unavailable local reports. Explain why a skill iterated and what evidence checks it without full run histories.
Use `.local/` for local data, workspaces, runs, caches, and notes; distinguish valuable human review records from disposable outputs before cleanup, and never copy private corpora or raw logs into public docs.

## Verification

Run focused checks for changed behavior and the repo check before the final milestone. Deterministic tests verify tools and workflow contracts; skill length checks do not verify annotation quality.
Judgment-affecting skill, role, prompt, or evidence-tool updates must pass the annotation regression gate: collect current High-confidence human labels from the canonical workspace, freeze one gold suite for both sides, and keep every selected cell correct across repeated candidate runs. Missing or stale gold/evidence is not a pass; never alter human confidence, gold, or baselines to make a candidate pass.
Verify the live human Review page after service or workflow migration, and state tested scope plus untested semantic coverage precisely.

## Facts shared with other Ensomi repositories

Shared facts (released model files, revision, license, versions/pins, protocol messages, generation rules) are mapped in ensomi-model's [`docs/ecosystem.md`](https://github.com/ensomi-labs/ensomi-model/blob/main/docs/ecosystem.md). Before changing one, follow `.agent/skills/ensomi-cross-repo-changes/SKILL.md` (canonical in `ensomi-model/.agents/skills/ensomi-cross-repo-changes/SKILL.md`).
