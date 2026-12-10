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
        expect(removals).toEqual(['Remove-WebBinding -Name $SiteName -Protocol http -Port 80 -HostHeader $HostName'])
    })

    it('takes back the binding it added when http still does not redirect', () => {
        const undos = script.match(/if \(\$added\) \{ Undo-Binding \$siteName \$hostName/g) ?? []
        expect(undos).toHaveLength(2)
        expect(script.indexOf('$uncovered.Count -gt 0')).toBeLessThan(script.indexOf('if ($added) { Undo-Binding'))
        const lastWarn = script.indexOf('still not redirecting')
        expect(script.indexOf('if ($added) { Undo-Binding', lastWarn)).toBeGreaterThan(lastWarn)
        expect(script).toMatch(/\$added = \$true\s+New-WebBinding/)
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
