/*
 * scripts/release.mjs pushes the release commit and its tag together, so the
 * Release workflow starts before CI has said anything about that commit, and
 * release.yml only runs on a tag: a broken gate shows up after a deploy. These
 * tests pin both layers: the script refuses a main whose CI has not passed,
 * and the deploy job waits for CI on the exact commit the release job checked.
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { ciVerdict } from '../../scripts/lib/release-lib.mjs'

const wf = readFileSync('.github/workflows/release.yml', 'utf8')
const gate = wf.slice(wf.indexOf('\n  ci-gate:'), wf.indexOf('\n  deploy:'))
const deployJob = wf.slice(wf.indexOf('\n  deploy:'))
const script = readFileSync('scripts/release.mjs', 'utf8')

describe('release.yml deploys only after CI passed on the tagged commit', () => {
    it('has a ci-gate job that the deploy job needs', () => {
        expect(gate.length).toBeGreaterThan(20)
        expect(deployJob).toMatch(/needs: \[release, windows, ci-gate\]/)
    })

    it('checks the commit the release job verified, not a fresh resolution of the tag', () => {
        expect(gate).toMatch(/needs: release\n/)
        expect(gate).toMatch(/SHA: \$\{\{ needs\.release\.outputs\.sha \}\}/)
        expect(gate).toMatch(/actions\/workflows\/ci\.yml\/runs\?head_sha=\$SHA&event=push/)
        expect(gate).not.toMatch(/github\.ref_name|inputs\.tag/)
    })

    it('passes only on a completed success and fails on any other conclusion', () => {
        expect(gate).toMatch(/if \[ "\$status" = "completed" \]; then\n\s+if \[ "\$conclusion" = "success" \]; then\n\s+echo "CI passed[^\n]*\n\s+exit 0/)
        const afterSuccess = gate.slice(gate.indexOf('exit 0'))
        expect(afterSuccess).toMatch(/::error::CI on \$SHA ended as[^\n]*\n\s+exit 1/)
    })

    it('gives up with a failure, never a pass, when CI does not finish in time', () => {
        expect(gate).toMatch(/deadline=\$\(\( \$\(date \+%s\) \+ 80 \* 60 \)\)/)
        expect(gate).toMatch(/-ge "\$deadline" \]; then\n\s+echo "::error::[^\n]*\n\s+exit 1/)
        expect(gate).toMatch(/timeout-minutes: 90/)
    })

    it('can read workflow runs and nothing more', () => {
        expect(gate).toMatch(/permissions:\n\s+actions: read\n/)
        expect(gate).toMatch(/GH_TOKEN: \$\{\{ github\.token \}\}/)
    })

    it('runs under the same condition as the deploy, so a skipped gate never blocks a non-deploying release', () => {
        const cond = /if: \$\{\{ startsWith\(github\.ref, 'refs\/tags\/v'\) && vars\.AUTO_DEPLOY == 'true' \}\}/
        expect(gate).toMatch(cond)
        expect(deployJob).toMatch(cond)
    })
})

describe('release.mjs refuses to cut a release from a main CI has not passed', () => {
    it('checks origin and CI before writing any file', () => {
        const check = script.indexOf('const ci = ciVerdict(')
        expect(check).toBeGreaterThan(-1)
        expect(script.indexOf("git('fetch', '--no-tags', 'origin', 'main')")).toBeLessThan(check)
        expect(script).toMatch(/if \(head !== git\('rev-parse', 'origin\/main'\)\) fail\(/)
        expect(script).toMatch(/if \(!ci\.ok\) fail\(ci\.reason\)/)
        expect(check).toBeLessThan(script.indexOf('writeFileSync(changelogPath'))
        expect(check).toBeLessThan(script.indexOf("if (dryRun) {"))
    })

    it('asks gh for the CI run of exactly this commit on main', () => {
        expect(script).toMatch(/'run', 'list', '--workflow', 'ci\.yml', '--branch', 'main', '--commit', head,/)
    })

    it('accepts only a completed, successful run', () => {
        const sha = 'abcdef1234567890'
        expect(ciVerdict({ status: 'completed', conclusion: 'success', url: 'u' }, sha).ok).toBe(true)
        expect(ciVerdict(undefined, sha).ok).toBe(false)
        expect(ciVerdict({ status: 'in_progress', conclusion: '', url: 'u' }, sha).ok).toBe(false)
        expect(ciVerdict({ status: 'queued', conclusion: '', url: 'u' }, sha).ok).toBe(false)
        for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'action_required']) {
            expect(ciVerdict({ status: 'completed', conclusion, url: 'u' }, sha).ok).toBe(false)
        }
    })

    it('says which commit and what to do in the refusal', () => {
        const r = ciVerdict({ status: 'completed', conclusion: 'failure', url: 'https://ci/run/1' }, 'abcdef1234567890')
        expect(r.reason).toContain('abcdef123')
        expect(r.reason).toContain('https://ci/run/1')
    })
})
