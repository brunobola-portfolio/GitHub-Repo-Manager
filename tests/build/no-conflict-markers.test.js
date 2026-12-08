import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/*
 * A merge was committed with its conflict markers still in CHANGELOG.md and
 * reached main with every check green: nothing read the file. `npm run
 * release` copies the Unreleased block into the release notes, so the
 * markers would have shipped in them.
 */
const MARKER = /^(<{7}|>{7}) /m

describe('no committed file carries merge-conflict markers', () => {
    it('finds none in any tracked text file', () => {
        const files = execFileSync('git', ['ls-files', '--', '*.md', '*.js', '*.jsx', '*.mjs', '*.json', '*.css', '*.html', '*.yml', '*.ps1'], { encoding: 'utf8' })
            .split('\n')
            .filter(Boolean)
        expect(files.length).toBeGreaterThan(100)
        const offenders = files.filter((file) => {
            try { return MARKER.test(readFileSync(file, 'utf8')) } catch { return false }
        })
        expect(offenders).toEqual([])
    })
})
