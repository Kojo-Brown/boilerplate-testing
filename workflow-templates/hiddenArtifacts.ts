// Auditing the artifact uploads that name a hidden path.
//
// Why this exists: `actions/upload-artifact` excludes hidden files unless it is
// told not to. Its own `action.yml` at v7 declares
//
//     include-hidden-files:
//       description: >
//         If true, hidden files will be included in the artifact.
//         If false, hidden files will be excluded from the artifact.
//       default: 'false'
//
// and a file is hidden if any segment of its path begins with a dot. So a
// `path:` of `.flake/` matches a directory full of files and then discards
// every one of them, and the action reports the result as
//
//     No files were found with the provided path: .flake/
//
// which reads exactly like a directory that was never written. That wording is
// what makes this defect expensive: the obvious reading sends you looking at
// the step that should have produced the files, which in `flake.yml`'s case had
// produced them correctly all along.
//
// `flake.yml` is where it was found. The nightly job ran the quarantine suite
// (232 files, 4626 tests, all passing), rendered the dashboard — which reported
// "4626 tests over 1 run", so it had *read* the attempt records out of
// `.flake/quarantine-attempts.jsonl` — and then failed uploading the directory
// it had just read, because `if-no-files-found: error` turns an empty match
// into a failed job. Three nights in a row, 2026-11-26 to 2026-11-28.
//
// #61 had fixed this workflow's pnpm setup a day earlier and verified that
// "both artifact paths exist afterwards" by running the job's commands
// locally. That was true and insufficient: `upload-artifact` is the one step a
// local run of the commands cannot exercise, so the hidden-file filter was
// never in the picture.
//
// ---------------------------------------------------------------------------
// The quiet half
// ---------------------------------------------------------------------------
// A red nightly is the loud version. The same mistake with
// `if-no-files-found: ignore`, or alongside a second path that is not hidden,
// produces a green job and an artifact that is missing files nobody asked
// after. Three of the four steps this audit first flagged were that kind:
// `ci.yml`'s `.lighthouseci/` upload and the template's, both on `ignore`, and
// `flaky-quarantine.yml`'s, where `quarantine-results/` satisfies the
// `error` check and `.flake/` is dropped in silence. Those would not have
// surfaced on their own, which is the argument for auditing the shape rather
// than fixing the one job that went red.
//
// ---------------------------------------------------------------------------
// Scope: both directories, unlike `pnpmSetup.ts`
// ---------------------------------------------------------------------------
// `pnpmSetup.ts` audits `.github/workflows` only, because the right answer
// there depends on a consumer's package.json and the templates cannot be
// judged against a manifest this repository has never seen. This rule has no
// such dependency: if a `path:` entry has a dot segment, the files under it are
// hidden in anyone's repository, and `include-hidden-files: true` is needed
// wherever that path is written. So `workflow-templates/` is audited too — a
// template that ships this bug ships it to every consumer who copies the file.
//
// The invariant is one-sided on purpose. A step that sets
// `include-hidden-files: true` while naming no hidden path is harmless, and
// flagging it would be noise rather than a finding.

import { type UsesStep } from './pnpmSetup'

/** The action this audit is about. */
export const UPLOAD_ARTIFACT_ACTION = 'actions/upload-artifact'

/** The `with:` input naming what to upload. */
export const PATH_INPUT = 'path'

/** The `with:` input that turns off the hidden-file filter. */
export const INCLUDE_HIDDEN_INPUT = 'include-hidden-files'

/** The `with:` input deciding whether an empty match fails the job. */
export const IF_NO_FILES_FOUND_INPUT = 'if-no-files-found'

/** An upload step whose hidden paths would be discarded, and the detail why. */
export interface HiddenArtifactProblem {
  /** The offending step. */
  step: UsesStep
  /** Path entries whose files the action would exclude as hidden. */
  hidden: readonly string[]
  /** Path entries that are not hidden, and so still match normally. */
  visible: readonly string[]
  /** The step's `if-no-files-found:`, or `undefined` when it declares none. */
  ifNoFilesFound: string | undefined
}

/**
 * Split a `path:` input into its entries.
 *
 * `path:` takes either a single entry or a newline-separated list written as a
 * block scalar; `parseUsesSteps` hands the latter over already joined with
 * `\n`. Blank lines and comment lines are dropped, as are the `!`-prefixed
 * negations, which remove matches rather than adding an upload and so have
 * nothing to say about hidden files.
 */
export function parseArtifactPaths(value: string | undefined): string[] {
  if (value === undefined) return []

  return value
    .split('\n')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '' && !entry.startsWith('#') && !entry.startsWith('!'))
}

/**
 * Whether every file matched by `entry` is hidden, by the rule the action
 * applies: a path is hidden if one of its segments begins with a dot.
 *
 * `.` and `..` begin with a dot and are not hidden — they are the current and
 * parent directory — so `./dist` is a normal path. A leading `/` or a Windows
 * drive letter is not something this repository's workflows write and is left
 * to read as an ordinary segment.
 *
 * An entry carrying a `${{ }}` expression is judged on its literal segments
 * only; an expression could expand to anything, so a hidden segment next to one
 * is still reported and an entry that is hidden *only* after expansion is not
 * something this audit claims to catch.
 */
export function isHiddenPath(entry: string): boolean {
  return entry
    .split('/')
    .some((segment) => segment.startsWith('.') && segment !== '.' && segment !== '..')
}

/**
 * Audit the artifact uploads among `steps`.
 *
 * Steps for other actions are ignored, as are uploads that name no hidden path
 * and uploads that already set `include-hidden-files: true`. Returns one
 * problem per offending step; an empty array means every hidden path named in
 * these files is one the action would actually upload.
 */
export function findHiddenArtifactProblems(
  steps: readonly UsesStep[],
): HiddenArtifactProblem[] {
  const problems: HiddenArtifactProblem[] = []

  for (const step of steps) {
    if (step.action !== UPLOAD_ARTIFACT_ACTION) continue

    const entries = parseArtifactPaths(step.with[PATH_INPUT])
    const hidden = entries.filter(isHiddenPath)
    if (hidden.length === 0) continue

    // Only the literal `true` switches the filter off. An unset input defaults
    // to `'false'` per the action's metadata.
    if (step.with[INCLUDE_HIDDEN_INPUT]?.trim().toLowerCase() === 'true') continue

    problems.push({
      step,
      hidden,
      visible: entries.filter((entry) => !isHiddenPath(entry)),
      ifNoFilesFound: step.with[IF_NO_FILES_FOUND_INPUT],
    })
  }

  return problems
}

/** Render a problem as the one-line message a failing audit prints. */
export function formatHiddenArtifactProblem(problem: HiddenArtifactProblem): string {
  const { step, hidden, visible, ifNoFilesFound } = problem
  const where = `${step.file}:${step.line}`
  const which = step.name === null ? step.uses : `"${step.name}"`
  const paths = hidden.map((entry) => `\`${entry}\``).join(', ')

  // Whether this shows up as a red job or as a quietly incomplete artifact is
  // worth saying, because it is the difference between the one step that was
  // found by failing and the three that had to be found by reading.
  const consequence =
    visible.length === 0 && ifNoFilesFound === 'error'
      ? `nothing is left to upload, and \`${IF_NO_FILES_FOUND_INPUT}: error\` fails the job with ` +
        `"No files were found with the provided path"`
      : `those files are dropped from the artifact without failing the step, so the upload ` +
        `looks successful and the artifact is incomplete`

  return (
    `${where}: step ${which} uploads ${paths}, whose files ${UPLOAD_ARTIFACT_ACTION} excludes ` +
    `as hidden — ${consequence}. Add \`${INCLUDE_HIDDEN_INPUT}: true\` to the step.`
  )
}
