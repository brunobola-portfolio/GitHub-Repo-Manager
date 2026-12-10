// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

// deploy/iis/enable-http-redirect.ps1 only ever runs on the production IIS
// box, so nothing in CI executes it. These checks pin the three choices that
// keep it safe to run there.
const script = readFileSync(new URL('../../deploy/iis/enable-http-redirect.ps1', import.meta.url), 'utf8')

describe('enable-http-redirect.ps1', () => {
    it('finds each site by the host it already serves over HTTPS, never by a guessed name', () => {
        expect(script).toMatch(/-like "\*:443:\$HostName"/)
        expect(script).not.toMatch(/-Name\s+'(bolalabs|RepoManager|Default Web Site)'/i)
    })

    it('adds only an http binding on port 80', () => {
        expect(script).toMatch(/New-WebBinding -Name \$siteName -Protocol http -Port 80 -HostHeader \$hostName/)
        expect(script).not.toMatch(/Remove-Website|Stop-Website/)
        const removals = script.match(/Remove-WebBinding[^\r\n]*/g) ?? []
        expect(removals).toEqual(['Remove-WebBinding -Name $SiteName -Protocol http -Port 80 -HostHeader $HostName -ErrorAction Stop'])
    })

    it('takes back the binding it added on every path that did not prove a redirect', () => {
        expect(script).toMatch(/\$added = \$true\s+New-WebBinding/)
        // The undo lives in a finally, so continue, a failed check and an
        // exception all reach it; only a redirect seen on the wire skips it.
        expect(script).toMatch(/\} finally \{[\s\S]*?if \(\$added -and -not \$verified\) \{\s+if \(Undo-Binding \$siteName \$hostName\)/)
        const proofs = script.match(/\$verified = \$true/g) ?? []
        expect(proofs).toHaveLength(2)
        expect(script).toMatch(/if \(\$check\.Ok\) \{\s+\$verified = \$true/)
        expect(script).toMatch(/if \(\$again\.Ok\) \{\s+\$verified = \$true/)
    })

    it('reports the rollback done only after checking the binding is gone', () => {
        const undo = script.slice(script.indexOf('function Undo-Binding'), script.indexOf('function Test-Redirects'))
        const recheck = undo.indexOf('Get-WebBinding')
        expect(recheck).toBeGreaterThan(undo.indexOf('Remove-WebBinding'))
        expect(undo.indexOf('return $false')).toBeGreaterThan(recheck)
        expect(undo.indexOf('removed the http:80 binding again')).toBeGreaterThan(undo.indexOf('return $false'))
        expect(undo).toMatch(/Get-WebBinding[^\r\n]*-ErrorAction Stop[\s\S]*?\} catch \{\s+\$left = \$true/)
    })

    it('exits non-zero, before any success line, when a rollback could not be confirmed', () => {
        expect(script).toMatch(/if \(Undo-Binding \$siteName \$hostName\) \{ \$changed-- \} else \{ \$stillOpen \+= \$hostName \}/)
        const fail = script.indexOf('if ($stillOpen.Count -gt 0)')
        expect(fail).toBeGreaterThan(-1)
        expect(script.indexOf('exit 1', fail)).toBeGreaterThan(fail)
        expect(script.indexOf('exit 1', fail)).toBeLessThan(script.indexOf('Write-Host "Done:'))
    })

    it('forces the site-wide redirect only when every http host on the site has HTTPS', () => {
        const guard = script.indexOf('$uncovered.Count -gt 0')
        const apply = script.indexOf('hsts.redirectHttpToHttps:True')
        expect(guard).toBeGreaterThan(-1)
        expect(apply).toBeGreaterThan(guard)
    })

    it('has a dry run that changes nothing', () => {
        expect(script).toMatch(/\[switch\]\$WhatIf/)
        const firstWrite = script.indexOf('New-WebBinding -Name')
        expect(script.lastIndexOf('if ($WhatIf)', firstWrite)).toBeGreaterThan(-1)
    })
})
