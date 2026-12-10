<#
.SYNOPSIS
    Makes http:// on the BolaLabs hosts redirect to https:// instead of
    answering 404. Run once, as Administrator, on the IIS server.

.DESCRIPTION
    Compatible with Windows PowerShell 5.1 and PowerShell 7.

    Seen from outside on 8 Dec 2026: http://bolalabs.pt and
    http://repomanager.bolalabs.pt answered `404` with `Server:
    Microsoft-HTTPAPI/2.0`. That header means HTTP.sys found no IIS site bound
    to port 80 for the host, so the request never reached a redirect rule.
    The HTTPS side was fine.

    For each host this script:
      1. finds the IIS site that already serves it over HTTPS (by the 443
         binding's host header), so no site name has to be guessed;
      2. adds the missing http binding on port 80 to that same site;
      3. checks http://<host>/ on this machine. If it still does not redirect,
         and the site has no URL Rewrite rule of its own for it, it turns on
         the IIS 10 site-level `hsts.redirectHttpToHttps`.

    The RepoManager site redirects through the "GRM force HTTPS" rule in its
    web.config, which leaves /.well-known/acme-challenge/ on plain HTTP, so it
    only needs the binding. The bolalabs.pt site redirects at site level, the
    way deploy/iis/setup-server.ps1 in the site repository sets it up.

    If http still does not redirect at the end, the binding added in step 2
    is removed again, so the host never serves plain HTTP.

    Idempotent: a binding that exists is left alone, and a second run only
    reports.

.PARAMETER HostNames
    Hosts to fix. Defaults to the three public BolaLabs hosts.

.PARAMETER WhatIf
    Report what would change without changing anything.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\enable-http-redirect.ps1 -WhatIf
    powershell -ExecutionPolicy Bypass -File .\enable-http-redirect.ps1
#>
[CmdletBinding()]
param(
    [string[]]$HostNames = @('bolalabs.pt', 'www.bolalabs.pt', 'repomanager.bolalabs.pt'),
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this from an elevated PowerShell (Run as Administrator).'
}

Import-Module WebAdministration

function Find-HttpsSite([string]$HostName) {
    foreach ($site in Get-Website) {
        $bindings = @(Get-WebBinding -Name $site.Name -Protocol https -ErrorAction SilentlyContinue)
        foreach ($b in $bindings) {
            if ($b.bindingInformation -like "*:443:$HostName") { return $site.Name }
        }
    }
    return $null
}

function Undo-Binding([string]$SiteName, [string]$HostName) {
    # A port-80 binding that does not redirect would serve the site over plain
    # HTTP, which is worse than the 404 it replaced. Take back only the binding
    # this run added, then look again: say it is gone only if it is.
    try {
        Remove-WebBinding -Name $SiteName -Protocol http -Port 80 -HostHeader $HostName -ErrorAction Stop
    } catch {
        Write-Warning "${HostName}: could not remove the http:80 binding: $($_.Exception.Message)"
    }
    # A failed lookup counts as "still there": the safe answer is the one that
    # sends the operator to check by hand.
    try {
        $left = @(Get-WebBinding -Name $SiteName -Protocol http -ErrorAction Stop) |
            Where-Object { $_.bindingInformation -like "*:80:$HostName" }
    } catch {
        $left = $true
    }
    if ($left) {
        Write-Error "${HostName}: the http:80 binding is still on site '$SiteName' and http does not redirect. Remove it in IIS Manager now." -ErrorAction Continue
        return $false
    }
    Write-Warning "${HostName}: removed the http:80 binding again; http keeps answering 404 until the redirect is fixed."
    return $true
}

function Test-Redirects([string]$HostName) {
    # Ask this machine directly with the public Host header, so the result does
    # not depend on DNS or on a firewall in front of the server.
    try {
        $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1/")
        $req.Host = $HostName
        $req.AllowAutoRedirect = $false
        $req.Timeout = 10000
        $res = $req.GetResponse()
        $code = [int]$res.StatusCode
        $location = $res.Headers['Location']
        $res.Close()
    } catch [System.Net.WebException] {
        if (-not $_.Exception.Response) { return @{ Ok = $false; Detail = $_.Exception.Message } }
        $code = [int]$_.Exception.Response.StatusCode
        $location = $_.Exception.Response.Headers['Location']
        $_.Exception.Response.Close()
    }
    $ok = ($code -ge 301 -and $code -le 308) -and ($location -like "https://$HostName*")
    return @{ Ok = $ok; Detail = "$code $location" }
}

$appcmd = Join-Path $env:windir 'System32\inetsrv\appcmd.exe'
$changed = 0
$stillOpen = @()

foreach ($hostName in $HostNames) {
    $siteName = Find-HttpsSite $hostName
    if (-not $siteName) {
        Write-Warning "${hostName}: no IIS site serves it over HTTPS on this server; skipped."
        continue
    }

    $added = $false
    $verified = $false
    try {
        $http = @(Get-WebBinding -Name $siteName -Protocol http -ErrorAction SilentlyContinue) |
            Where-Object { $_.bindingInformation -like "*:80:$hostName" }
        if ($http) {
            Write-Host "${hostName}: site '$siteName' already has http:80."
        } elseif ($WhatIf) {
            Write-Host "${hostName}: would add http:80 to site '$siteName'."
            continue
        } else {
            $added = $true
            New-WebBinding -Name $siteName -Protocol http -Port 80 -HostHeader $hostName
            Write-Host "${hostName}: added http:80 to site '$siteName'."
            $changed++
        }

        $check = Test-Redirects $hostName
        if ($check.Ok) {
            $verified = $true
            Write-Host "${hostName}: http redirects ($($check.Detail))."
            continue
        }

        if ($WhatIf) {
            Write-Host "${hostName}: does not redirect yet ($($check.Detail)); would turn on the site-level redirect for '$siteName'."
            continue
        }
        # Site-level redirect applies to every host on the site, so only when each
        # of its http hosts also has an https binding.
        $httpHosts = @(Get-WebBinding -Name $siteName -Protocol http | ForEach-Object { ($_.bindingInformation -split ':')[2] })
        $httpsHosts = @(Get-WebBinding -Name $siteName -Protocol https | ForEach-Object { ($_.bindingInformation -split ':')[2] })
        $uncovered = @($httpHosts | Where-Object { $httpsHosts -notcontains $_ })
        if ($uncovered.Count -gt 0) {
            Write-Warning "${hostName}: '$siteName' also serves $($uncovered -join ', ') without HTTPS; not forcing a site-wide redirect. Add a URL Rewrite rule instead."
            continue
        }
        & $appcmd set config -section:system.applicationHost/sites "/[name='$siteName'].hsts.redirectHttpToHttps:True" /commit:apphost | Out-Null
        $changed++
        $again = Test-Redirects $hostName
        if ($again.Ok) {
            $verified = $true
            Write-Host "${hostName}: turned on the site-level redirect; http now redirects ($($again.Detail))."
        } else {
            Write-Warning "${hostName}: still not redirecting ($($again.Detail)). Check the site in IIS Manager."
        }
    } catch {
        Write-Warning "${hostName}: stopped on an error: $($_.Exception.Message)"
    } finally {
        # Runs on every exit from the block above, including continue and an
        # error, so a binding this run added never outlives a failed check.
        if ($added -and -not $verified) {
            if (Undo-Binding $siteName $hostName) { $changed-- } else { $stillOpen += $hostName }
        }
    }
}

if ($stillOpen.Count -gt 0) {
    Write-Host "FAILED: http:80 may still serve plain HTTP for $($stillOpen -join ', '). Remove those bindings in IIS Manager." -ForegroundColor Red
    exit 1
}
if ($WhatIf) { Write-Host 'WhatIf: nothing was changed.' }
elseif ($changed -eq 0) { Write-Host 'Nothing to change.' }
else { Write-Host "Done: $changed change(s). From outside, check: curl -I http://bolalabs.pt/" }
