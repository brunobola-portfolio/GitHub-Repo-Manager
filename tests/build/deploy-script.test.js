/*
 * The server deploy has to be able to undo itself.
 *
 * Before deploy.ps1 the documented upgrade was `git checkout; npm ci; npm run
 * build` on the production box: a clone, a toolchain and a network build,
 * with no backup, no verification and no way back. The platform next door has
 * had a verified-backup-and-rollback script for months; this is the same
 * contract for a service rather than a static site.
 *
 * These assert the guarantees exist in the script and that the guide teaches
 * them. Whether PowerShell parses is checked by CI on Windows, not here.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'

const NEWLINE = String.fromCharCode(10)

const SCRIPT = 'deploy/iis/deploy.ps1'
const GUIDE = 'docs/guides/deploy-iis-windows.md'

describe('the IIS deploy script', () => {
    it('exists where the guide sends people', () => {
        expect(existsSync(SCRIPT)).toBe(true)
        expect(readFileSync(GUIDE, 'utf8')).toContain('deploy.ps1')
    })

    const src = existsSync(SCRIPT) ? readFileSync(SCRIPT, 'utf8') : ''

    it('unpacks and checks the new version before it stops anything', () => {
        // Everything slow happens while the old build still serves; the
        // service is down only for the swap itself.
        const unpack = src.indexOf("Write-Section '3. Unpacking next to the install (still serving)'")
        const verify = src.indexOf('Unpacked tree reports v')
        const stop = src.indexOf("Write-Section '4. Stopping the service'")
        expect(unpack).toBeGreaterThan(-1)
        expect(verify).toBeGreaterThan(unpack)
        expect(stop).toBeGreaterThan(verify)
    })

    it('stages beside the install, never in %TEMP% (a rename needs the same volume)', () => {
        expect(src).toContain('$staging    = "$AppRoot.next-$stamp"')
        expect(src).not.toMatch(/GetTempPath\(\)\)\s*"grm-deploy/)
    })

    it('keeps the previous install as the backup before it places the new one', () => {
        const fn = src.slice(src.indexOf('function Invoke-Swap'), src.indexOf('function Test-Health'))
        const keep = fn.indexOf('[System.IO.Directory]::Move($Root, $Keep)')
        const place = fn.indexOf('[System.IO.Directory]::Move($Incoming, $Root)')
        expect(keep).toBeGreaterThan(-1)
        expect(place).toBeGreaterThan(keep)
    })

    it('never deletes the install tree to make room', () => {
        // The old swap emptied AppRoot and copied into it: a failure halfway
        // left a mixed tree with the service stopped.
        expect(src).not.toMatch(/Get-ChildItem -Path \$AppRoot -Force \| Remove-Item/)
    })

    it('restores the previous install and restarts it when the swap cannot complete', () => {
        expect(src).toContain('the previous install was restored')
        const swapFail = src.slice(src.indexOf('Write-Fail "Swap failed'))
        expect(swapFail.indexOf('Start-App -Name $ServiceName')).toBeGreaterThan(-1)
        expect(swapFail.indexOf('exit 1')).toBeGreaterThan(swapFail.indexOf('Start-App -Name $ServiceName'))
    })

    it('refuses a backup it could not complete', () => {
        // A partial backup is worse than none: it looks like a way back.
        expect(src).toContain('Backup incomplete')
        expect(src).toMatch(/refusing to continue without a way back/i)
    })

    it('checks the version it deployed, not merely that something answers', () => {
        // The dangerous "success" is the OLD build still running: healthy, and
        // not what you deployed.
        expect(src).toContain('ExpectVersion')
        expect(src).toMatch(/expected \$ExpectVersion/)
        expect(src).toContain('/api/health/ready')
    })

    it('rolls back on its own when verification fails', () => {
        const verify = src.indexOf("Write-Section '7. Verifying'")
        const rollback = src.indexOf("Write-Section '8. Rolling back'")
        expect(verify).toBeGreaterThan(-1)
        expect(rollback).toBeGreaterThan(verify)
        expect(src).toMatch(/Deploy of v\$\(\$pkg\.Version\) failed and was reverted/)
    })

    it('refuses an artifact whose file name disagrees with its manifest', () => {
        expect(src).toMatch(/refusing a mislabelled artifact/i)
    })

    it('verifies the download against the published checksum', () => {
        expect(src).toContain('Get-FileHash')
        expect(src).toMatch(/Checksum mismatch/)
    })

    it('never rebuilds on the server', () => {
        // The whole point of the immutable artifact. Checked against executable
        // lines only — the header explains WHY it does not run npm, and that
        // explanation is not an invocation.
        const executable = src.split(NEWLINE)
            .filter((l) => !l.trimStart().startsWith('#') && !l.trimStart().startsWith('.'))
            .join(NEWLINE)
        expect(executable).not.toMatch(new RegExp(String.raw`(^|[;&|\s])npm\s+(ci|install|run)\b`, 'm'))
    })

    it('leaves DATA_DIR alone, and says so', () => {
        expect(src).toMatch(/DATA_DIR/)
        expect(src).toMatch(/never touched/i)
    })

    it('only requires elevation once it is about to change something', () => {
        // -DryRun and -ListBackups read; making them need an admin shell would
        // stop people checking before they commit.
        const dryRunExit = src.indexOf('Elevation is only required from step 3 onwards')
        const assertAdmin = src.lastIndexOf('Assert-Admin')
        expect(dryRunExit).toBeGreaterThan(-1)
        expect(assertAdmin).toBeGreaterThan(dryRunExit)
    })
})

describe('the workflow that used to pretend to deploy', () => {
    it('is gone, not merely disabled', () => {
        // Its only surviving job was a pre-deploy gate for two deploy jobs
        // that no longer exist, behind a variable nobody ever set. ci.yml is
        // what actually runs on every push.
        expect(existsSync('.github/workflows/deploy.yml')).toBe(false)
        expect(existsSync('.github/workflows/ci.yml')).toBe(true)
    })

    it('leaves no badge or doc pointing at it', () => {
        for (const doc of ['README.md', 'docs/operations.md', '.github/dependabot.yml']) {
            expect(readFileSync(doc, 'utf8'), doc).not.toContain('deploy.yml')
        }
    })
})

describe('HSTS asks only for what can be honoured', () => {
    it('does not send preload from a subdomain', () => {
        // The preload list only accepts apex domains; the apex here sends a
        // bare max-age. A directive nothing can act on is noise.
        // The header set moved out of server/index.js (which calls app.listen at
        // import time and is therefore untestable) into its own module in
        // 4.25.5. This gate kept reading the old file, found no `hsts:` and
        // silently compared an empty string — the one way a string gate can
        // pass while guarding nothing, and the reason CI went red for two
        // releases. Guard the anchor itself so a future move fails loudly.
        const hardening = readFileSync('server/lib/http-hardening.js', 'utf8')
        const at = hardening.indexOf('hsts:')
        expect(at, 'hsts config is no longer in server/lib/http-hardening.js — re-point this gate').toBeGreaterThan(-1)
        const hsts = hardening.slice(at, at + 200)
        expect(hsts).not.toContain('preload')
        // `toContain('includeSubDomains')` was satisfied by `includeSubDomains:
        // false` — the token, not the setting. Assert the value.
        expect(hsts).toMatch(/includeSubDomains:\s*true/)
    })
})

/*
 * A new build migrates the database on boot and an older build refuses a
 * newer schema, so rolling back a release that migrated left the site down:
 * nothing had copied the database before the swap.
 */
describe('the IIS deploy keeps a database copy it can roll back to', () => {
    const src = readFileSync(SCRIPT, 'utf8')

    it('copies the database while the service is stopped, before the swap', () => {
        const stop = src.indexOf("Write-Section '4. Stopping the service'")
        const copy = src.indexOf('Save-DbCopy -From $dataDirResolved')
        const swap = src.indexOf("Write-Section '5. Swapping'")
        expect(stop).toBeGreaterThan(-1)
        expect(copy).toBeGreaterThan(stop)
        expect(swap).toBeGreaterThan(copy)
    })

    it('puts the copy back in the automatic rollback, before the old build starts', () => {
        const rollback = src.indexOf("Write-Section '8. Rolling back'")
        const restore = src.indexOf('Restore-DbCopy -From $dbCopyPath', rollback)
        const start = src.indexOf('Start-App -Name $ServiceName', rollback)
        expect(restore).toBeGreaterThan(rollback)
        expect(start).toBeGreaterThan(restore)
    })

    it('restores the database on a manual rollback only when asked', () => {
        // Days later the copy is missing every payment since the deploy.
        const manual = src.slice(src.indexOf('if ($Rollback) {'), src.indexOf('# ---- Deploy path'))
        expect(manual).toMatch(/if \(\$RestoreDatabase\) \{[\s\S]*Restore-DbCopy -From \$dbCopy\.FullName/)
        expect(manual.match(/Restore-DbCopy/g)).toHaveLength(1)
    })

    it('locks the copy down with DATA_DIR ACL before any file lands in it', () => {
        // The copy sits outside DATA_DIR and would otherwise inherit a wider ACL.
        const fn = src.slice(src.indexOf('function Save-DbCopy'), src.indexOf('function Restore-DbCopy'))
        const lock = fn.indexOf('Set-Acl -LiteralPath $To -AclObject $acl')
        expect(fn).toMatch(/\$acl = Get-Acl -LiteralPath \$From/)
        expect(fn).toMatch(/SetAccessRuleProtection\(\$true, \$true\)/)
        expect(lock).toBeGreaterThan(-1)
        expect(fn.indexOf('Copy-Item')).toBeGreaterThan(lock)
    })

    it('drops a -wal or -shm left by the newer build when restoring', () => {
        const fn = src.slice(src.indexOf('function Restore-DbCopy'), src.indexOf('function Get-DbCopies'))
        expect(fn).toMatch(/Remove-Item -LiteralPath \$live/)
        expect(src).toMatch(/\$DbFiles = @\('manager\.db', 'manager\.db-wal', 'manager\.db-shm'\)/)
    })
})
