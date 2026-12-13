// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'

const ci = readFileSync('.github/workflows/ci.yml', 'utf8')
const cla = readFileSync('.github/workflows/cla.yml', 'utf8')

// The text of one top-level job, from its key to the next job key.
function jobBlock(source, key) {
    const start = source.search(new RegExp(`^  ${key}:\\s*$`, 'm'))
    if (start === -1) return null
    const rest = source.slice(start + 1)
    const next = rest.search(/^ {2}[a-z][\w-]*:\s*$/m)
    return next === -1 ? source.slice(start) : source.slice(start, start + 1 + next)
}

function displayName(block, key) {
    const match = block.match(/^ {4}name:\s*(.+)$/m)
    return match ? match[1].trim() : key
}

describe('ci.yml keeps the checks branch protection requires', () => {
    // GitHub matches required checks on the display name. A renamed job leaves
    // every pull request blocked with no red check to point at.
    for (const key of ['lint', 'test', 'build', 'e2e']) {
        it(`has a job that reports as "${key}"`, () => {
            const block = jobBlock(ci, key)
            expect(block, `job ${key}`).not.toBeNull()
            expect(displayName(block, key)).toBe(key)
        })
    }
})

describe('ci.yml jobs cannot hang for hours', () => {
    const jobsSection = ci.slice(ci.search(/^jobs:\s*$/m))
    const keys = [...jobsSection.matchAll(/^ {2}([a-z][\w-]*):\s*$/gm)].map((m) => m[1])

    it('finds the jobs it checks', () => {
        expect(keys.length).toBeGreaterThanOrEqual(7)
    })

    for (const key of keys) {
        it(`${key} has a timeout-minutes`, () => {
            expect(jobBlock(ci, key)).toMatch(/^ {4}timeout-minutes:\s*\d+/m)
        })
    }
})

describe('ci.yml critical path', () => {
    it('starts the e2e shards without waiting for the build job', () => {
        // The shards run against the dev server in mock mode and never read
        // dist/, so a dependency on build only adds its duration to every PR.
        const block = jobBlock(ci, 'e2e-shard')
        expect(block).not.toBeNull()
        expect(block).not.toMatch(/^ {4}needs:/m)
    })
})

describe('cla.yml', () => {
    it('does not use the archived CLA action that stopped starting', () => {
        expect(cla).not.toContain('contributor-assistant/github-action')
    })

    it('never checks out pull request code under pull_request_target', () => {
        expect(cla).toContain('pull_request_target')
        expect(cla).not.toMatch(/actions\/checkout/)
        expect(cla).not.toMatch(/^\s*run:/m)
    })

    it('reports a commit status a signing comment can turn green', () => {
        expect(cla).toContain('createCommitStatus')
        expect(cla).toMatch(/issue_comment:/)
    })
})
