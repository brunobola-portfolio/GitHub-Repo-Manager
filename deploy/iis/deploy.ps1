<#
.SYNOPSIS
    Deploys a released GitHub Repo Manager package onto a Windows server:
    validates the artifact, backs up what is running, swaps it with the
    service stopped, verifies the result, and rolls back on its own if the
    application does not come back healthy.

.DESCRIPTION
    Compatible with Windows PowerShell 5.1 (what ships with Windows Server)
    and PowerShell 7. Self-contained on purpose: the normal way to use it is
    to copy this one file to the server.

    ONE VERSION = ONE IMMUTABLE ARTIFACT. The package is
    `github-repo-manager-<version>-win-x64.zip`, built by CI and smoke-tested
    there (it boots, the native module loads, /api/health/ready answers). It
    is never rebuilt on the server: a production box has no business running
    `npm ci` against the network, and a build that happens twice can differ
    twice.

    Order of guarantees — no destructive step runs before the previous one is
    confirmed:

      1. Package validated (zip opens; contains server\, dist\ and a
         package.json whose version matches the file name).
      2. Enough free disk for the backup plus the new content.
      3. New version unpacked next to the install (same volume) and checked,
         WHILE THE OLD ONE KEEPS SERVING.
      4. Service stopped (releases the file handles, and stops traffic
         reaching a half-swapped tree).
      5. Swap by two directory renames: the running install becomes the
         backup, the unpacked one becomes the install. Seconds, not the ten
         minutes that copying ~37,000 files with the service down took. If a
         rename is refused (something still holds a handle), it falls back to
         a verified multi-threaded copy.
      6. Service started.
      7. Health verified over HTTP: /api/health reports the version we just
         installed, and /api/health/ready reports every dependency ok.
      8. If verification fails: automatic rollback to the step-5 backup (the
         previous install, renamed back), and the service restarted from it.

    WHAT IS NEVER TOUCHED. DATA_DIR lives outside the install tree precisely
    so an upgrade cannot reach it: the .env and the logs are not part of the
    swap and are not in the backup. Migrations run at boot, from the
    application itself.

    THE DATABASE. A new build migrates the database when it boots, and an
    older build refuses to start on a newer schema. So with the service
    stopped, step 4 copies DATA_DIR\manager.db (and its -wal/-shm files) to
    <AppRoot>.db-<stamp>. The automatic rollback in step 8 puts that copy
    back, because nothing has been written since. A manual -Rollback later
    does not: by then the copy is missing every payment and change made
    since the deploy, so it only restores the database with -RestoreDatabase.

.PARAMETER ZipPath
    Path to the release zip on disk. Required unless -FromRelease, -Rollback
    or -ListBackups is used.

.PARAMETER FromRelease
    Fetch the zip from a GitHub Release instead of reading it from disk:
    'latest', or a tag such as 'v4.18.1'.

.PARAMETER AppRoot
    The install directory the service runs from (e.g. C:\apps\GitHubRepoManager).

.PARAMETER ServiceName
    NSSM service name. Defaults to GitHubRepoManager.

.PARAMETER HealthUrl
    Where to verify. Defaults to http://127.0.0.1:3001/api/health — the local
    origin, not the public host: this checks the process, not the proxy.

.PARAMETER Rollback
    Restore the most recent backup (or -BackupName) and restart. Runs the same
    verification afterwards.

.PARAMETER RestoreDatabase
    With -Rollback: also put back the database copy taken before the deploy
    being undone. Everything written since that deploy is lost, and the
    script prints the copy's time first. Needed when the undone version
    migrated the schema, because the older build will not start on it.

.PARAMETER DataDir
    Where manager.db lives. Read from the service's .env (GRM_ENV_FILE ->
    DATA_DIR) when omitted.

.PARAMETER ListBackups
    Print the available backups and exit.

.PARAMETER KeepBackups
    How many backups to retain after a successful deploy. Default 3.

.PARAMETER DryRun
    Validate the package and report the plan; change nothing.

.EXAMPLE
    .\deploy.ps1 -FromRelease latest -AppRoot C:\apps\GitHubRepoManager

.EXAMPLE
    .\deploy.ps1 -ZipPath C:\tmp\github-repo-manager-4.18.1-win-x64.zip `
                 -AppRoot C:\apps\GitHubRepoManager

.EXAMPLE
    .\deploy.ps1 -AppRoot C:\apps\GitHubRepoManager -Rollback
#>
[CmdletBinding(SupportsShouldProcess = $false)]
param(
    [string] $ZipPath,

    [string] $FromRelease,

    [Parameter(Mandatory = $true)]
    [string] $AppRoot,

    [string] $ServiceName = 'GitHubRepoManager',

    [string] $HealthUrl = 'http://127.0.0.1:3001/api/health',

    [switch] $Rollback,

    [string] $BackupName,

    [switch] $RestoreDatabase,

    [string] $DataDir,

    [switch] $ListBackups,

    [int] $KeepBackups = 3,

    [int] $HealthTimeoutSeconds = 120,

    [switch] $DryRun
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Repo = 'brunobola-portfolio/GitHub-Repo-Manager'

# ---------------------------------------------------------------- output ----

function Write-Section { param([string] $Title)
    Write-Host ''
    Write-Host "== $Title" -ForegroundColor Cyan
}
function Write-Ok     { param([string] $M, [string] $D) Write-Host "   [ok]   $M" -ForegroundColor Green; if ($D) { Write-Host "          $D" -ForegroundColor DarkGray } }
function Write-Step   { param([string] $M) Write-Host "   ...    $M" -ForegroundColor Gray }
function Write-WarnLn { param([string] $M) Write-Host "   [warn] $M" -ForegroundColor Yellow }
function Write-Fail   { param([string] $M) Write-Host "   [FAIL] $M" -ForegroundColor Red }

function Assert-Admin {
    $identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this from an elevated PowerShell — stopping a service and writing to Program Files both need it.'
    }
}

# ------------------------------------------------------------- discovery ----

function Get-BackupRoot {
    param([string] $Root)
    $parent = Split-Path -Parent $Root
    $leaf   = Split-Path -Leaf   $Root
    return @{ Parent = $parent; Pattern = "$leaf.backup-*" }
}

function Get-Backups {
    param([string] $Root)
    $b = Get-BackupRoot -Root $Root
    if (-not (Test-Path $b.Parent)) { return @() }
    # Newest first by the stamp in the name (yyyyMMdd-HHmmss sorts as text).
    # Not CreationTime: a backup made by renaming the live install keeps the
    # install's original creation date, and pruning by it would delete the
    # backup just taken.
    Get-ChildItem -Path $b.Parent -Directory -Filter $b.Pattern -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending
}

# ------------------------------------------------------------ validation ----

function Get-ZipEntries {
    param([string] $Path)
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
    $zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
    try { return @($zip.Entries | ForEach-Object { $_.FullName }) }
    finally { $zip.Dispose() }
}

function Read-ZipText {
    param([string] $Path, [string] $Entry)
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
    $zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $e = $zip.Entries | Where-Object { $_.FullName -eq $Entry } | Select-Object -First 1
        if (-not $e) { return $null }
        $reader = New-Object System.IO.StreamReader($e.Open())
        try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally { $zip.Dispose() }
}

function Test-Package {
    param([string] $Path)

    if (-not (Test-Path $Path)) { throw "Package not found: $Path" }
    $size = (Get-Item $Path).Length
    if ($size -lt 1MB) { throw "Package is only $([math]::Round($size/1KB)) KB — that is not a build." }

    $entries = Get-ZipEntries -Path $Path

    # The zip may or may not be wrapped in a single top-level folder; find the
    # prefix that holds package.json so both shapes work.
    $manifest = $entries | Where-Object { $_ -match '(^|/)package\.json$' } |
                Sort-Object { ($_ -split '/').Count } | Select-Object -First 1
    if (-not $manifest) { throw 'Package has no package.json — wrong archive.' }
    $prefix = if ($manifest -match '/') { $manifest -replace 'package\.json$', '' } else { '' }

    foreach ($required in @('server/', 'dist/')) {
        if (-not ($entries | Where-Object { $_ -like "$prefix$required*" })) {
            throw "Package is missing $required — this is not a server build."
        }
    }

    $pkgJson = Read-ZipText -Path $Path -Entry $manifest
    $version = ($pkgJson | ConvertFrom-Json).version
    if (-not $version) { throw 'Package.json inside the zip has no version.' }

    # The file name carries the version; if the two disagree, somebody renamed
    # a build, and every later "which version is live" answer becomes a guess.
    $named = [regex]::Match((Split-Path -Leaf $Path), '(\d+\.\d+\.\d+)')
    if ($named.Success -and $named.Groups[1].Value -ne $version) {
        throw "File name says $($named.Groups[1].Value) but package.json says $version — refusing a mislabelled artifact."
    }

    return @{ Version = $version; Prefix = $prefix; Entries = $entries.Count; SizeMb = [math]::Round($size/1MB, 1) }
}

function Get-ReleaseAsset {
    param([string] $Tag)

    $api = if ($Tag -eq 'latest') { "https://api.github.com/repos/$Repo/releases/latest" }
           else { "https://api.github.com/repos/$Repo/releases/tags/$Tag" }

    Write-Step "Querying $api"
    $headers = @{ 'User-Agent' = 'grm-deploy'; 'Accept' = 'application/vnd.github+json' }
    if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $env:GITHUB_TOKEN" }
    $release = Invoke-RestMethod -Uri $api -Headers $headers -TimeoutSec 60

    $asset = $release.assets | Where-Object { $_.name -like '*-win-x64.zip' } | Select-Object -First 1
    if (-not $asset) { throw "Release $($release.tag_name) has no *-win-x64.zip asset." }

    $dest = Join-Path ([System.IO.Path]::GetTempPath()) $asset.name
    Write-Step "Downloading $($asset.name) ($([math]::Round($asset.size/1MB,1)) MB)"
    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $dest -Headers $headers -TimeoutSec 900

    # Verify against the published checksum when the release carries one.
    $sha = $release.assets | Where-Object { $_.name -eq "$($asset.name).sha256" } | Select-Object -First 1
    if ($sha) {
        $expected = (Invoke-WebRequest -Uri $sha.browser_download_url -Headers $headers -TimeoutSec 120).Content
        $expected = ([regex]::Match($expected, '[A-Fa-f0-9]{64}')).Value
        $actual   = (Get-FileHash -Path $dest -Algorithm SHA256).Hash
        if ($expected -and $actual -ne $expected) {
            Remove-Item $dest -Force -ErrorAction SilentlyContinue
            throw "Checksum mismatch on $($asset.name). Downloaded file discarded."
        }
        Write-Ok 'Checksum verified' $actual.Substring(0, 16)
    } else {
        Write-WarnLn 'Release has no .sha256 sidecar — integrity not verified.'
    }

    return $dest
}

# ------------------------------------------------------------- mechanics ----

function Get-ServiceSafe {
    param([string] $Name)
    Get-Service -Name $Name -ErrorAction SilentlyContinue
}

function Stop-App {
    param([string] $Name)
    $svc = Get-ServiceSafe -Name $Name
    if (-not $svc) { Write-WarnLn "Service '$Name' not installed — nothing to stop."; return $false }
    if ($svc.Status -eq 'Stopped') { Write-Ok "Service '$Name' already stopped"; return $true }
    Write-Step "Stopping $Name"
    Stop-Service -Name $Name -Force
    (Get-ServiceSafe -Name $Name).WaitForStatus('Stopped', '00:01:00')
    Write-Ok "Service stopped"
    return $true
}

function Start-App {
    param([string] $Name)
    $svc = Get-ServiceSafe -Name $Name
    if (-not $svc) { Write-WarnLn "Service '$Name' not installed — start it yourself."; return }
    Write-Step "Starting $Name"
    Start-Service -Name $Name
    (Get-ServiceSafe -Name $Name).WaitForStatus('Running', '00:01:00')
    Write-Ok 'Service running'
}

# ---------------------------------------------------------- database copy ----
function Get-EnvValue {
    param([string] $Path, [string] $Key)
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
    foreach ($line in Get-Content -LiteralPath $Path) {
        if ($line -match "^\s*$([regex]::Escape($Key))\s*=\s*(.*)$") {
            $value = $Matches[1].Trim().Trim('"').Trim("'")
            if ($value) { return $value }
        }
    }
    return $null
}

# install-service.ps1 hands the service its .env through NSSM's
# AppEnvironmentExtra (GRM_ENV_FILE=...), which NSSM keeps in the registry.
function Resolve-DataDir {
    param([string] $Name, [string] $Explicit)
    if ($Explicit) { return $Explicit }
    $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$Name\Parameters"
    $extra = (Get-ItemProperty -Path $key -Name AppEnvironmentExtra -ErrorAction SilentlyContinue).AppEnvironmentExtra
    $envFile = $null
    foreach ($pair in @($extra)) {
        if ($pair -match '^GRM_ENV_FILE=(.+)$') { $envFile = $Matches[1] }
    }
    return Get-EnvValue -Path $envFile -Key 'DATA_DIR'
}

$DbFiles = @('manager.db', 'manager.db-wal', 'manager.db-shm')

function Save-DbCopy {
    param([string] $From, [string] $To)
    if (-not (Test-Path -LiteralPath (Join-Path $From 'manager.db'))) { return $false }
    New-Item -ItemType Directory -Path $To -Force | Out-Null
    # The copy sits beside the app, outside DATA_DIR, so it would inherit the
    # app's parent ACL. It holds the same user data and key hashes as the live
    # database: take DATA_DIR's effective ACL, inherited rules made explicit,
    # before any file lands in it.
    $acl = Get-Acl -LiteralPath $From
    $acl.SetAccessRuleProtection($true, $true)
    Set-Acl -LiteralPath $To -AclObject $acl
    foreach ($name in $DbFiles) {
        $src = Join-Path $From $name
        if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $To $name) -Force }
    }
    return $true
}

# The copy is the whole database as it was: a -wal or -shm left by the newer
# build would be replayed onto the old file, so those are removed first.
function Restore-DbCopy {
    param([string] $From, [string] $To)
    foreach ($name in $DbFiles) {
        $live = Join-Path $To $name
        if (Test-Path -LiteralPath $live) { Remove-Item -LiteralPath $live -Force }
        $saved = Join-Path $From $name
        if (Test-Path -LiteralPath $saved) { Copy-Item -LiteralPath $saved -Destination $live -Force }
    }
}

function Get-DbCopies {
    param([string] $Root)
    $parent = Split-Path -Parent $Root
    $leaf = Split-Path -Leaf $Root
    Get-ChildItem -Path $parent -Directory -Filter "$leaf.db-*" -ErrorAction SilentlyContinue | Sort-Object Name -Descending
}

function Copy-TreeFast {
    # robocopy, multi-threaded: the fallback when a rename is refused. /MIR
    # makes $To an exact copy of $From (extra files removed). Exit codes 0-7
    # are success variants; 8 and above mean something was not copied.
    param([string] $From, [string] $To)
    New-Item -ItemType Directory -Path $To -Force | Out-Null
    & robocopy $From $To /MIR /MT:16 /R:5 /W:2 /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy $From -> $To failed with exit code $LASTEXITCODE" }
    $global:LASTEXITCODE = 0
}

function Get-FileCount {
    param([string] $Path)
    (Get-ChildItem $Path -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object).Count
}

function Invoke-Swap {
    # Make $Incoming the install and keep the current install as $Keep, by two
    # renames. Both directories are siblings of $Root, so a rename is a
    # metadata change on one volume. Returns 'rename' or 'copy'.
    param([string] $Root, [string] $Incoming, [string] $Keep)
    # Directory.Move, not Rename-Item: the unpacked tree can sit one level
    # down (a zip with a top-level folder), and Rename-Item only renames in
    # place. On one volume Directory.Move is still a rename, never a copy.
    try {
        [System.IO.Directory]::Move($Root, $Keep)
    } catch {
        Write-WarnLn "Could not rename the install ($($_.Exception.Message.Split([char]10)[0])) — copying instead"
        Copy-TreeFast -From $Root -To $Keep
        $before = Get-FileCount $Root; $saved = Get-FileCount $Keep
        if ($saved -lt $before) { throw "Backup incomplete ($saved of $before files) — refusing to continue without a way back." }
        try {
            Copy-TreeFast -From $Incoming -To $Root
        } catch {
            # A file locked against writing stops the copy halfway, which would
            # leave two versions mixed in one tree. Mirror the backup back.
            $reason = $_.Exception.Message
            Copy-TreeFast -From $Keep -To $Root
            throw "Could not copy the new version in ($reason); the previous install was restored."
        }
        return 'copy'
    }
    try {
        [System.IO.Directory]::Move($Incoming, $Root)
    } catch {
        $reason = $_.Exception.Message
        # Put the old install back where the service expects it before failing.
        [System.IO.Directory]::Move($Keep, $Root)
        throw "Could not move the new version into place: $reason"
    }
    return 'rename'
}

function Test-Health {
    param([string] $Url, [string] $ExpectVersion, [int] $TimeoutSeconds)

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $lastError = 'never answered'
    while ((Get-Date) -lt $deadline) {
        try {
            $health = Invoke-RestMethod -Uri $Url -TimeoutSec 10
            if ($health.status -ne 'ok') { $lastError = "status=$($health.status)"; Start-Sleep -Seconds 3; continue }
            if ($ExpectVersion -and $health.version -ne $ExpectVersion) {
                # The old build answering is the most dangerous "success" there
                # is: healthy, and not what you deployed.
                $lastError = "version=$($health.version), expected $ExpectVersion"
                Start-Sleep -Seconds 3; continue
            }
            $readyUrl = ($Url -replace '/api/health$', '/api/health/ready')
            $ready = Invoke-RestMethod -Uri $readyUrl -TimeoutSec 10
            if ($ready.status -ne 'ready') { $lastError = "ready=$($ready.status) $($ready.checks | ConvertTo-Json -Compress)"; Start-Sleep -Seconds 3; continue }
            return @{ Ok = $true; Version = $health.version; Checks = $ready.checks }
        } catch {
            $lastError = $_.Exception.Message.Split([char]10)[0]
            Start-Sleep -Seconds 3
        }
    }
    return @{ Ok = $false; Error = $lastError }
}

# ------------------------------------------------------------------ main ----

Write-Host ''
Write-Host 'GitHub Repo Manager — deploy' -ForegroundColor White

if ($ListBackups) {
    Write-Section 'Backups'
    $backups = Get-Backups -Root $AppRoot
    if (-not $backups) { Write-WarnLn 'None.'; exit 0 }
    $backups | ForEach-Object {
        $count = (Get-ChildItem $_.FullName -Recurse -File -ErrorAction SilentlyContinue | Measure-Object).Count
        Write-Host ("   {0,-46} {1}  {2} files" -f $_.Name, $_.CreationTime.ToString('yyyy-MM-dd HH:mm'), $count)
    }
    exit 0
}

if (-not (Test-Path $AppRoot)) { throw "AppRoot does not exist: $AppRoot" }

# ---- Rollback path -----------------------------------------------------
if ($Rollback) {
    Write-Section '1. Selecting backup'
    $backups = Get-Backups -Root $AppRoot
    if (-not $backups) { throw 'No backups to roll back to.' }
    $chosen = if ($BackupName) { $backups | Where-Object { $_.Name -eq $BackupName } | Select-Object -First 1 }
              else { $backups | Select-Object -First 1 }
    if (-not $chosen) { throw "Backup not found: $BackupName" }
    Write-Ok "Restoring $($chosen.Name)" $chosen.CreationTime.ToString('yyyy-MM-dd HH:mm:ss')

    if ($DryRun) { Write-WarnLn 'DryRun — stopping here.'; exit 0 }

    Assert-Admin

    $dbCopy = Get-DbCopies -Root $AppRoot | Select-Object -First 1
    $rollbackDataDir = Resolve-DataDir -Name $ServiceName -Explicit $DataDir
    if ($RestoreDatabase) {
        if (-not $dbCopy) { throw 'No database copy to restore.' }
        if (-not $rollbackDataDir) { throw 'Could not find DATA_DIR; pass -DataDir.' }
    }

    Write-Section '2. Restoring'
    [void](Stop-App -Name $ServiceName)
    # A copy, not a rename: the chosen backup stays available after this.
    Copy-TreeFast -From $chosen.FullName -To $AppRoot
    Write-Ok 'Content restored'
    if ($RestoreDatabase) {
        Write-WarnLn "Restoring the database as of $($dbCopy.CreationTime.ToString('yyyy-MM-dd HH:mm:ss')); everything written since is lost."
        Restore-DbCopy -From $dbCopy.FullName -To $rollbackDataDir
        Write-Ok 'Database restored' $dbCopy.FullName
    } elseif ($dbCopy) {
        Write-Step "Database left as it is. If this version will not start on it, run again with -RestoreDatabase to use $($dbCopy.Name) (taken $($dbCopy.CreationTime.ToString('yyyy-MM-dd HH:mm')); later changes are lost)."
    }
    Start-App -Name $ServiceName

    Write-Section '3. Verifying'
    $verdict = Test-Health -Url $HealthUrl -ExpectVersion $null -TimeoutSeconds $HealthTimeoutSeconds
    if (-not $verdict.Ok) { Write-Fail "Rollback restored but the app is not healthy: $($verdict.Error)"; exit 1 }
    Write-Ok "Healthy on version $($verdict.Version)"
    Write-Host ''
    Write-Host 'Rolled back.' -ForegroundColor Green
    exit 0
}

# ---- Deploy path -------------------------------------------------------
Write-Section '1. Package'

if ($FromRelease) {
    if ($ZipPath) { throw 'Pass either -ZipPath or -FromRelease, not both.' }
    $ZipPath = Get-ReleaseAsset -Tag $FromRelease
}
if (-not $ZipPath) { throw 'Pass -ZipPath or -FromRelease.' }

$pkg = Test-Package -Path $ZipPath
Write-Ok "Valid package: v$($pkg.Version)" "$($pkg.Entries) entries, $($pkg.SizeMb) MB"

$current = $null
$currentManifest = Join-Path $AppRoot 'package.json'
if (Test-Path $currentManifest) {
    $current = (Get-Content $currentManifest -Raw | ConvertFrom-Json).version
    Write-Ok "Currently installed: v$current"
    if ($current -eq $pkg.Version) {
        Write-WarnLn "Same version already installed. Continuing — a redeploy of the same version is a valid repair."
    }
}

Write-Section '2. Disk'
$drive = (Get-Item $AppRoot).PSDrive
$needed = ((Get-ChildItem $AppRoot -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum) + ($pkg.SizeMb * 3MB)
if ($drive.Free -lt $needed) {
    throw "Not enough free space on $($drive.Name): need ~$([math]::Round($needed/1GB,2)) GB, have $([math]::Round($drive.Free/1GB,2)) GB."
}
Write-Ok "Free space sufficient" "$([math]::Round($drive.Free/1GB,1)) GB available"

if ($DryRun) {
    Write-Section 'DryRun'
    Write-Ok "Would deploy v$($pkg.Version) into $AppRoot and verify at $HealthUrl"
    Write-Step 'Nothing was changed. Elevation is only required from step 3 onwards.'
    exit 0
}

# Everything above this line only reads. Everything below moves files and
# stops a service, so the elevation check belongs exactly here.
Assert-Admin

Write-Section '3. Unpacking next to the install (still serving)'
$stamp      = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupPath = "$AppRoot.backup-$stamp"
# A sibling of AppRoot, so it is on the same volume and the swap can be a
# rename. Never %TEMP%, which may be another drive.
$staging    = "$AppRoot.next-$stamp"
# An interrupted earlier run can leave its unpacked tree behind.
Get-ChildItem -Path (Split-Path -Parent $AppRoot) -Directory -Filter "$(Split-Path -Leaf $AppRoot).next-*" -ErrorAction SilentlyContinue |
    ForEach-Object { Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
[System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $staging)
$newRoot = if ($pkg.Prefix) { Join-Path $staging ($pkg.Prefix.TrimEnd('/')) } else { $staging }
$stagedVersion = (Get-Content (Join-Path $newRoot 'package.json') -Raw | ConvertFrom-Json).version
if ($stagedVersion -ne $pkg.Version) {
    Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
    throw "Unpacked tree reports v$stagedVersion, expected v$($pkg.Version)."
}
# Carry over any permission an operator granted on the install directory;
# a renamed-in directory would otherwise only inherit from its parent.
Set-Acl -LiteralPath $newRoot -AclObject (Get-Acl -LiteralPath $AppRoot)
Write-Ok "v$($pkg.Version) unpacked ($(Get-FileCount $newRoot) files)" $newRoot

Write-Section '4. Stopping the service'
$downSince = Get-Date
[void](Stop-App -Name $ServiceName)

$dataDirResolved = Resolve-DataDir -Name $ServiceName -Explicit $DataDir
$dbCopyPath = "$AppRoot.db-$stamp"
$dbSaved = $false
if ($dataDirResolved -and (Save-DbCopy -From $dataDirResolved -To $dbCopyPath)) {
    $dbSaved = $true
    Write-Ok 'Database copied while stopped' $dbCopyPath
} else {
    Write-WarnLn 'No database copy taken (DATA_DIR not found; pass -DataDir). A rollback will not be able to undo a migration.'
}

Write-Section '5. Swapping'
try {
    $mode = Invoke-Swap -Root $AppRoot -Incoming $newRoot -Keep $backupPath
} catch {
    # Invoke-Swap only throws with the previous install back in place; bring
    # the site back up on it rather than leave the service stopped.
    Write-Fail "Swap failed: $($_.Exception.Message)"
    Start-App -Name $ServiceName
    $after = Test-Health -Url $HealthUrl -ExpectVersion $null -TimeoutSeconds $HealthTimeoutSeconds
    if ($after.Ok) { Write-Ok "Still serving v$($after.Version)" } else { Write-Fail "The previous install did not come back healthy: $($after.Error)" }
    exit 1
} finally {
    if (Test-Path $staging) { Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue }
}
Write-Ok "v$($pkg.Version) in place by $mode; the previous install is the backup" $backupPath

Write-Section '6. Starting the service'
Start-App -Name $ServiceName

Write-Section '7. Verifying'
$verdict = Test-Health -Url $HealthUrl -ExpectVersion $pkg.Version -TimeoutSeconds $HealthTimeoutSeconds

if ($verdict.Ok) {
    Write-Ok "Healthy on v$($verdict.Version)" ($verdict.Checks | ConvertTo-Json -Compress)
    Write-Ok "Service was down for $([math]::Round(((Get-Date) - $downSince).TotalSeconds)) s"

    Write-Section '8. Pruning old backups'
    $stale = Get-Backups -Root $AppRoot | Select-Object -Skip $KeepBackups
    foreach ($old in $stale) {
        Remove-Item $old.FullName -Recurse -Force -ErrorAction SilentlyContinue
        Write-Step "Removed $($old.Name)"
    }
    Get-DbCopies -Root $AppRoot | Select-Object -Skip $KeepBackups |
        ForEach-Object { Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue; Write-Step "Removed $($_.Name)" }
    Write-Ok "Keeping the $KeepBackups most recent"
    # Versions set aside by an automatic rollback: keep the latest for its logs.
    Get-ChildItem -Path (Split-Path -Parent $AppRoot) -Directory -Filter "$(Split-Path -Leaf $AppRoot).failed-*" -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending | Select-Object -Skip 1 |
        ForEach-Object { Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue; Write-Step "Removed $($_.Name)" }

    Write-Host ''
    Write-Host "Deployed v$($pkg.Version)." -ForegroundColor Green
    Write-Host "Roll back with: .\deploy.ps1 -AppRoot '$AppRoot' -Rollback" -ForegroundColor DarkGray
    exit 0
}

# ---- Automatic rollback ------------------------------------------------
Write-Fail "Verification failed: $($verdict.Error)"
Write-Section '8. Rolling back'
[void](Stop-App -Name $ServiceName)
# The failed version moves aside (kept for its logs and for inspection, not
# counted as a backup) and the previous install renames back.
$failedPath = "$AppRoot.failed-$stamp"
[void](Invoke-Swap -Root $AppRoot -Incoming $backupPath -Keep $failedPath)
# The failed build may have migrated the schema on boot, and the previous
# build refuses a newer one. Nothing else has written since the copy, so
# putting it back loses nothing.
if ($dbSaved) {
    Restore-DbCopy -From $dbCopyPath -To $dataDirResolved
    Write-Ok 'Database restored to its pre-deploy copy'
}
Start-App -Name $ServiceName

$after = Test-Health -Url $HealthUrl -ExpectVersion $null -TimeoutSeconds $HealthTimeoutSeconds
if ($after.Ok) {
    Write-Ok "Rolled back to v$($after.Version) — the site is up on the previous build"
    Write-Host ''
    Write-Host "Deploy of v$($pkg.Version) failed and was reverted." -ForegroundColor Yellow
    Write-Host "Logs: check <DATA_DIR>\logs\service-err.log" -ForegroundColor DarkGray
    exit 1
}

Write-Fail 'Rollback restored the files but the app is still not healthy.'
Write-Host "The previous install is back in $AppRoot; the failed version is at $failedPath" -ForegroundColor Yellow
Write-Host 'This is a .env / database / port problem, not a package problem — service-err.log will say which.' -ForegroundColor Yellow
exit 2
