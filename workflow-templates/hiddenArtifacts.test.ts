// @vitest-environment node
//
// Like actionPins.test.ts, gateSteps.test.ts and pnpmSetup.test.ts, this suite
// reads workflow files off disk and resolves them relative to
// `import.meta.url`. Under the project-default jsdom environment that URL is
// rewritten to an http: one and `fileURLToPath` throws, so this file opts back
// into the node environment — it needs a filesystem, not a DOM.

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import { parseUsesSteps, type UsesStep } from './pnpmSetup'
import {
  parseArtifactPaths,
  isHiddenPath,
  findHiddenArtifactProblems,
  formatHiddenArtifactProblem,
  UPLOAD_ARTIFACT_ACTION,
  INCLUDE_HIDDEN_INPUT,
} from './hiddenArtifacts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** Build a step without repeating the unchanging fields at every call site. */
function step(overrides: Partial<UsesStep> & Pick<UsesStep, 'uses'>): UsesStep {
  const at = overrides.uses.indexOf('@')
  return {
    name: null,
    action: at === -1 ? overrides.uses : overrides.uses.slice(0, at),
    with: {},
    file: 'w.yml',
    line: 1,
    ...overrides,
  }
}

/** An upload step, which is what almost every case here needs. */
function upload(inputs: Record<string, string>, overrides: Partial<UsesStep> = {}): UsesStep {
  return step({ uses: `${UPLOAD_ARTIFACT_ACTION}@v7`, with: inputs, ...overrides })
}

// ---------------------------------------------------------------------------
// parseArtifactPaths
// ---------------------------------------------------------------------------

describe('parseArtifactPaths', () => {
  it('reads a single entry', () => {
    expect(parseArtifactPaths('.flake/')).toEqual(['.flake/'])
  })

  it('reads a newline-separated list', () => {
    expect(parseArtifactPaths('quarantine-results/\n.flake/')).toEqual([
      'quarantine-results/',
      '.flake/',
    ])
  })

  it('trims surrounding whitespace from each entry', () => {
    expect(parseArtifactPaths('  dist/  \n\t.flake/ ')).toEqual(['dist/', '.flake/'])
  })

  it('drops blank lines', () => {
    expect(parseArtifactPaths('dist/\n\n\n.flake/')).toEqual(['dist/', '.flake/'])
  })

  it('drops comment lines', () => {
    expect(parseArtifactPaths('# the build\ndist/')).toEqual(['dist/'])
  })

  it('drops `!` negations, which remove matches rather than adding an upload', () => {
    expect(parseArtifactPaths('dist/\n!dist/.cache/')).toEqual(['dist/'])
  })

  it('returns nothing for an undeclared path', () => {
    expect(parseArtifactPaths(undefined)).toEqual([])
  })

  it('returns nothing for an empty path', () => {
    expect(parseArtifactPaths('')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// isHiddenPath
// ---------------------------------------------------------------------------

describe('isHiddenPath', () => {
  it('calls a leading dot directory hidden', () => {
    expect(isHiddenPath('.flake/')).toBe(true)
  })

  it('calls a dot directory nested mid-path hidden', () => {
    expect(isHiddenPath('reports/.cache/out.json')).toBe(true)
  })

  it('calls a dot file hidden', () => {
    expect(isHiddenPath('config/.env.example')).toBe(true)
  })

  it('calls an ordinary path visible', () => {
    expect(isHiddenPath('quarantine-results/')).toBe(false)
  })

  it('does not treat `.` as hidden — it is the current directory', () => {
    expect(isHiddenPath('./dist')).toBe(false)
  })

  it('does not treat `..` as hidden — it is the parent directory', () => {
    expect(isHiddenPath('../dist')).toBe(false)
  })

  it('does not call a dot inside a segment hidden', () => {
    // `selection.txt` and `v1.2` have dots that are not leading ones.
    expect(isHiddenPath('impact/selection.txt')).toBe(false)
    expect(isHiddenPath('out/v1.2/report.html')).toBe(false)
  })

  it('judges an expression entry on its literal segments', () => {
    expect(isHiddenPath('${{ runner.temp }}/.flake')).toBe(true)
    expect(isHiddenPath('${{ runner.temp }}/out')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// findHiddenArtifactProblems
// ---------------------------------------------------------------------------

describe('findHiddenArtifactProblems', () => {
  it('flags a hidden path with no `include-hidden-files`', () => {
    const problems = findHiddenArtifactProblems([
      upload({ path: '.flake/', 'if-no-files-found': 'error' }),
    ])

    expect(problems).toHaveLength(1)
    expect(problems[0]?.hidden).toEqual(['.flake/'])
    expect(problems[0]?.visible).toEqual([])
    expect(problems[0]?.ifNoFilesFound).toBe('error')
  })

  it('accepts a hidden path once `include-hidden-files: true` is set', () => {
    expect(
      findHiddenArtifactProblems([upload({ path: '.flake/', [INCLUDE_HIDDEN_INPUT]: 'true' })]),
    ).toEqual([])
  })

  it('accepts `True` and whitespace around it, as YAML would', () => {
    expect(
      findHiddenArtifactProblems([upload({ path: '.flake/', [INCLUDE_HIDDEN_INPUT]: ' True ' })]),
    ).toEqual([])
  })

  it('still flags a step that sets `include-hidden-files: false` explicitly', () => {
    expect(
      findHiddenArtifactProblems([upload({ path: '.flake/', [INCLUDE_HIDDEN_INPUT]: 'false' })]),
    ).toHaveLength(1)
  })

  it('ignores an upload whose paths are all visible', () => {
    expect(findHiddenArtifactProblems([upload({ path: 'dist/' })])).toEqual([])
  })

  it('ignores an upload that declares no path at all', () => {
    expect(findHiddenArtifactProblems([upload({ name: 'bare' })])).toEqual([])
  })

  it('flags the hidden half of a mixed path list and records the visible half', () => {
    // The shape that stays green while losing files: the visible entry
    // satisfies `if-no-files-found: error` and the hidden one is dropped.
    const [problem] = findHiddenArtifactProblems([
      upload({ path: 'quarantine-results/\n.flake/', 'if-no-files-found': 'error' }),
    ])

    expect(problem?.hidden).toEqual(['.flake/'])
    expect(problem?.visible).toEqual(['quarantine-results/'])
  })

  it('ignores steps for other actions', () => {
    expect(
      findHiddenArtifactProblems([
        step({ uses: 'actions/download-artifact@v8', with: { path: '.flake/' } }),
        step({ uses: 'actions/checkout@v7' }),
      ]),
    ).toEqual([])
  })

  it('returns no problems for an empty step list', () => {
    expect(findHiddenArtifactProblems([])).toEqual([])
  })

  it('reports one problem per offending step', () => {
    expect(
      findHiddenArtifactProblems([
        upload({ path: '.flake/' }, { file: 'a.yml' }),
        upload({ path: '.lighthouseci/' }, { file: 'b.yml' }),
      ]),
    ).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// formatHiddenArtifactProblem
// ---------------------------------------------------------------------------

describe('formatHiddenArtifactProblem', () => {
  it('names the file, line, step and remedy', () => {
    const [problem] = findHiddenArtifactProblems([
      upload(
        { path: '.flake/', 'if-no-files-found': 'error' },
        { name: 'Upload attempt records', file: '.github/workflows/flake.yml', line: 113 },
      ),
    ])

    const message = formatHiddenArtifactProblem(problem!)
    expect(message).toContain('.github/workflows/flake.yml:113')
    expect(message).toContain('"Upload attempt records"')
    expect(message).toContain('`.flake/`')
    expect(message).toContain(`${INCLUDE_HIDDEN_INPUT}: true`)
  })

  it('says the job fails when the hidden path was the only one and the check is `error`', () => {
    const [problem] = findHiddenArtifactProblems([
      upload({ path: '.flake/', 'if-no-files-found': 'error' }),
    ])
    expect(formatHiddenArtifactProblem(problem!)).toContain('No files were found')
  })

  it('says the artifact is quietly incomplete when a visible path keeps the step green', () => {
    const [problem] = findHiddenArtifactProblems([
      upload({ path: 'quarantine-results/\n.flake/', 'if-no-files-found': 'error' }),
    ])
    expect(formatHiddenArtifactProblem(problem!)).toContain('incomplete')
  })

  it('says the artifact is quietly incomplete under `if-no-files-found: ignore`', () => {
    const [problem] = findHiddenArtifactProblems([
      upload({ path: '.lighthouseci/', 'if-no-files-found': 'ignore' }),
    ])
    expect(formatHiddenArtifactProblem(problem!)).toContain('incomplete')
  })

  it('falls back to the action reference for an unnamed step', () => {
    const [problem] = findHiddenArtifactProblems([upload({ path: '.flake/' })])
    expect(formatHiddenArtifactProblem(problem!)).toContain(`${UPLOAD_ARTIFACT_ACTION}@v7`)
  })
})

// ---------------------------------------------------------------------------
// This repository's workflows and the templates it ships
// ---------------------------------------------------------------------------
//
// Both directories — see the header of hiddenArtifacts.ts for why this rule,
// unlike `pnpmSetup.ts`'s, is checkable against a template.

function workflowFiles(...segments: string[]): string[] {
  const dir = join(repoRoot, ...segments)
  return readdirSync(dir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .map((name) => join(dir, name))
    .sort()
}

function auditedFiles(): string[] {
  return [...workflowFiles('.github', 'workflows'), ...workflowFiles('workflow-templates')]
}

describe('repository workflows and shipped templates', () => {
  const files = auditedFiles()
  const steps = files.flatMap((file) =>
    parseUsesSteps(readFileSync(file, 'utf8'), relative(repoRoot, file)),
  )
  const uploads = steps.filter((s) => s.action === UPLOAD_ARTIFACT_ACTION)

  it('finds workflow files to audit in both directories', () => {
    // Guards against the audit silently passing because a glob went stale.
    expect(files.some((file) => file.includes('.github'))).toBe(true)
    expect(files.some((file) => file.includes('workflow-templates'))).toBe(true)
  })

  it('finds artifact upload steps to audit', () => {
    // Guards against the audit silently passing because the parser went stale
    // against a step shape someone rewrote.
    expect(uploads.length).toBeGreaterThan(0)
  })

  it('reads a multi-entry `path:` block scalar rather than a bare `|`', () => {
    // The block-scalar case is the one a bare `key: value` parser drops, and
    // dropping it would make this audit blind to every mixed path list — the
    // shape that fails quietly. Assert the parser actually resolves one.
    const multi = uploads.filter((s) => parseArtifactPaths(s.with['path']).length > 1)
    expect(multi.length).toBeGreaterThan(0)
    for (const step of multi) expect(step.with['path']).not.toBe('|')
  })

  it('uploads every hidden path with `include-hidden-files: true`', () => {
    const problems = findHiddenArtifactProblems(steps)
    expect(problems.map(formatHiddenArtifactProblem)).toEqual([])
  })
})
