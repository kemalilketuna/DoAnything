# Install or update DoAnything: .\install.ps1 [--no-host] [--home <dir>] [--user-data-dir <dir>] [--allow-unsigned] | --uninstall
# Without a clone: irm https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.ps1 | iex
# --no-host: only the extension, to run scripts; no da, native host or agent skill:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/kemalilketuna/DoAnything/main/install.ps1))) --no-host
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch {}

$RepoUrl = 'https://github.com/kemalilketuna/DoAnything'
$NodeMin = '22.18'
$OriginalArgs = @($args)
$OrigDir = (Get-Location).Path

function Die([string]$Message) {
  [Console]::Error.WriteLine("error: $Message")
  exit 1
}

function Resolve-FromOrig([string]$PathArg) {
  if ([System.IO.Path]::IsPathRooted($PathArg)) { return [System.IO.Path]::GetFullPath($PathArg) }
  return [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($OrigDir, $PathArg))
}

function Get-RedirectTarget([string]$Url) {
  $req = [System.Net.HttpWebRequest]::Create($Url)
  $req.Method = 'HEAD'
  $req.AllowAutoRedirect = $true
  $req.UserAgent = 'DoAnything-Installer'
  $resp = $req.GetResponse()
  try {
    return $resp.ResponseUri.AbsoluteUri
  } finally {
    $resp.Close()
  }
}

function Download-File([string]$Url, [string]$OutFile) {
  try {
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing -ErrorAction Stop | Out-Null
    return (Test-Path -LiteralPath $OutFile)
  } catch {
    if (Test-Path -LiteralPath $OutFile) { Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue }
    return $false
  }
}

# Optional and stronger than a checksum: proves the release workflow built $File (a SHA256SUMS in the same release cannot).
# Returns a status line; warns visibly when gh cannot check it, aborts when gh says it was not built by this repo's workflow.
function Test-Attestation([string]$File, [string]$Name) {
  $why = ''
  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { $why = 'gh not available' }
  else {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & gh auth status *> $null
    $loggedIn = $LASTEXITCODE -eq 0
    if ($loggedIn) { & gh attestation verify $File --repo ($RepoUrl -replace '^https://github\.com/', '') *> $null }
    $attested = $LASTEXITCODE -eq 0
    $ErrorActionPreference = $prevEap
    if (-not $loggedIn) { $why = 'gh not logged in' }
    elseif (-not $attested) { Die "$Name could not be verified as built by this repo's release workflow and may have been tampered with; do not install it, and report it at $RepoUrl/issues" }
    else { return 'provenance verified' }
  }
  Write-Warning "only the checksum of $Name was checked, not who built it ($why); install gh and run gh auth login for full verification"
  return "provenance not checked: $why"
}

# Aborts unless SHA256SUMS ($Sums) lists $Name with $File's hash (sha256sum format: "<hex>  <name>" or "<hex> *<name>").
function Assert-Sum([string]$File, [string]$Name, [string]$Sums) {
  $want = $null
  foreach ($line in Get-Content -LiteralPath $Sums) {
    $f = $line -split '\s+', 2
    if ($f.Count -eq 2 -and ($f[1] -eq $Name -or $f[1] -eq "*$Name")) { $want = $f[0].ToLowerInvariant(); break }
  }
  if (-not $want) { Die "SHA256SUMS has no entry for $Name" }
  $got = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($got -ne $want) { Die "checksum mismatch for $Name (expected $want, got $got); not installing" }
}

function New-ZipFromDir([string]$SourceDir, [string]$DestPath) {
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  if (Test-Path -LiteralPath $DestPath) { Remove-Item -LiteralPath $DestPath -Force }
  $src = (Resolve-Path -LiteralPath $SourceDir).Path.TrimEnd('\', '/')
  $zip = [System.IO.Compression.ZipFile]::Open($DestPath, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($f in Get-ChildItem -LiteralPath $src -Recurse -File) {
      $entry = $f.FullName.Substring($src.Length + 1).Replace('\', '/')
      [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $zip,
        $f.FullName,
        $entry,
        [System.IO.Compression.CompressionLevel]::Optimal
      ) | Out-Null
    }
  } finally {
    $zip.Dispose()
  }
}

# Parse CLI flags without a param() block so POSIX-style --flags work identically in PS 5.1 and PS 7.
$HomeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }
$HomeGiven = $false
$AllowUnsigned = $false
$Uninstall = $false
$NoHost = $false
for ($i = 0; $i -lt $OriginalArgs.Count; $i++) {
  $a = $OriginalArgs[$i]
  if ($a -eq '--home') {
    if ($i + 1 -ge $OriginalArgs.Count -or $OriginalArgs[$i + 1].StartsWith('--')) { Die '--home needs a value' }
    $HomeDir = Resolve-FromOrig $OriginalArgs[$i + 1]
    $HomeGiven = $true
    $i++
  } elseif ($a -eq '--allow-unsigned') {
    $AllowUnsigned = $true
  } elseif ($a -eq '--uninstall') {
    $Uninstall = $true
  } elseif ($a -eq '--no-host') {
    $NoHost = $true
  }
}

$NoOpen = $HomeGiven -or (-not [string]::IsNullOrEmpty($env:NO_OPEN))
$App = Join-Path $HomeDir '.doanything\app'

$HostCmd = Join-Path $HomeDir '.doanything\bin\host.cmd' # the first thing an install with the host writes
if ($NoHost -and -not $Uninstall -and (Test-Path -LiteralPath $HostCmd)) {
  # Dropping the app dir under it would leave a host that cannot start.
  Die "da and its host are installed; for the extension only, first run install.ps1 --uninstall (in $App, or in your clone), then this again. Scripts stay in the browser"
}

# Only for a clone, or where the release's da.exe does not run.
function Assert-Node([string]$Why) {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Die "Node.js $NodeMin+ is required $Why. Get it from https://nodejs.org or: winget install OpenJS.NodeJS.LTS"
  }
  # Node runs the TypeScript host directly (type stripping) without flags from 22.18.
  & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)"
  if ($LASTEXITCODE -ne 0) { Die "Node $(& node -v) is too old, need $NodeMin+ $Why (https://nodejs.org or: winget install OpenJS.NodeJS.LTS)" }
}

# Windows locks a running .exe (the browser keeps the host alive) but lets it be renamed: the old da.exe steps aside, and
# is deleted now, or by the next run once the browser has let go of it.
function Move-OldDa([string]$AppDir) {
  $data = Join-Path $HomeDir '.doanything'
  $exe = Join-Path $AppDir 'dist\da.exe'
  if (Test-Path -LiteralPath $exe) {
    Move-Item -LiteralPath $exe -Destination (Join-Path $data ("da-old-" + [System.Guid]::NewGuid().ToString('N') + '.exe'))
  }
  Get-ChildItem -Path $data -Filter 'da-old-*.exe' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
}

# One-liner (irm ... | iex) mode: no checkout next to us, so fetch the latest release into $App and run its install.ps1.
$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { '' }
$ExtPkg = if ($ScriptDir) { Join-Path $ScriptDir 'extension\package.json' } else { '' }
if (-not $ScriptDir -or -not (Test-Path -LiteralPath $ExtPkg)) {
  try {
    $finalUrl = Get-RedirectTarget "$RepoUrl/releases/latest"
  } catch {
    Die "cannot reach $RepoUrl"
  }
  $Tag = ($finalUrl.TrimEnd('/') -split '/')[-1]
  if ($Tag -notlike 'v*') { Die "no release found at $RepoUrl/releases" }

  $TmpBase = Join-Path ([System.IO.Path]::GetTempPath()) ("doanything-" + [System.Guid]::NewGuid().ToString('N'))
  # The tarball is built and checksummed by the release workflow (not GitHub's on-the-fly archive).
  $Src = "doanything-$($Tag.Substring(1))-src.tar.gz"
  $TmpSums = Join-Path $TmpBase 'SHA256SUMS'
  $TmpSrc = Join-Path $TmpBase $Src
  $TmpOut = Join-Path $TmpBase 'src'
  New-Item -ItemType Directory -Path $TmpOut -Force | Out-Null
  try {
    if (-not (Download-File "$RepoUrl/releases/download/$Tag/SHA256SUMS" $TmpSums)) {
      Die "release $Tag has no SHA256SUMS (published before checksums); refusing to install unverified code"
    }
    if (-not (Download-File "$RepoUrl/releases/download/$Tag/$Src" $TmpSrc)) { Die "download of $Tag failed" }
    Assert-Sum $TmpSrc $Src $TmpSums
    $Prov = "checksum verified; $(Test-Attestation $TmpSrc $Src)"
    # tar.exe (bsdtar) ships with Windows 10 1803+.
    & tar.exe -xzf $TmpSrc -C $TmpOut --strip-components=1
    if ($LASTEXITCODE -ne 0) { Die "unpacking $Src failed" }
    Move-OldDa $App
    if (Test-Path -LiteralPath $App) { Remove-Item -LiteralPath $App -Recurse -Force }
    $AppParent = Split-Path -Parent $App
    if (-not (Test-Path -LiteralPath $AppParent)) { New-Item -ItemType Directory -Path $AppParent -Force | Out-Null }
    Move-Item -LiteralPath $TmpOut -Destination $App
  } finally {
    if (Test-Path -LiteralPath $TmpBase) { Remove-Item -LiteralPath $TmpBase -Recurse -Force -ErrorAction SilentlyContinue }
  }

  Write-Host "DoAnything $Tag in $App ($Prov)"
  $PsExe = if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh' } else { 'powershell.exe' }
  & $PsExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $App 'install.ps1') @OriginalArgs
  exit $LASTEXITCODE
}

$Root = (Resolve-Path -LiteralPath $ScriptDir).Path

$Da = Join-Path $Root 'dist\da.exe' # the release's compiled da: CLI, host and installer in one; a clone has none and runs its .ts files

function Invoke-InstallTs([string[]]$TsArgs) {
  Push-Location $OrigDir
  try {
    if (Test-Path -LiteralPath $Da) { & $Da __install @TsArgs } else { & node (Join-Path $Root 'host\install.ts') @TsArgs }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  } finally {
    Pop-Location
  }
}

if ($Uninstall) {
  # Neither: a --no-host install, nothing registered to undo.
  if ((Test-Path -LiteralPath $Da) -or (Test-Path -LiteralPath $HostCmd)) {
    if (-not (Test-Path -LiteralPath $Da)) { Assert-Node 'to uninstall' }
    Invoke-InstallTs $OriginalArgs
  }
  $normRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd('\')
  $normApp = [System.IO.Path]::GetFullPath($App).TrimEnd('\')
  if ($normRoot.Equals($normApp, [System.StringComparison]::OrdinalIgnoreCase)) {
    Move-OldDa $App
    Remove-Item -LiteralPath $App -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "removed $App"
  }
  exit 0
}

Push-Location $Root
try {
  $PnpmVersion = (Get-Content -Raw -LiteralPath 'package.json' | ConvertFrom-Json).packageManager -replace '^pnpm@', ''

  $UseGlobalPnpm = $false
  if (Get-Command pnpm -ErrorAction SilentlyContinue) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & pnpm --version 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0) { $UseGlobalPnpm = $true }
    } catch {} finally {
      $ErrorActionPreference = $prevEap
    }
  }

  function Invoke-Pnpm([string[]]$PnpmArgs) {
    if ($UseGlobalPnpm) {
      & pnpm @PnpmArgs
    } else {
      & npx -y "pnpm@$PnpmVersion" @PnpmArgs
    }
    if ($LASTEXITCODE -ne 0) { Die "pnpm $($PnpmArgs -join ' ') failed" }
  }

  $Version = (Get-Content -Raw -LiteralPath 'extension\package.json' | ConvertFrom-Json).version
  $Url = ''
  if ((Test-Path -LiteralPath (Join-Path $Root '.git')) -and (Get-Command git -ErrorAction SilentlyContinue)) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $origin = (& git remote get-url origin 2>$null)
      if ($LASTEXITCODE -eq 0 -and $origin) {
        $Url = ($origin.Trim() -replace '^git@github\.com:', 'https://github.com/' -replace '\.git$', '')
      }
    } catch {} finally {
      $ErrorActionPreference = $prevEap
    }
  }
  if (-not $Url) { $Url = $RepoUrl }
  $Rel = "$Url/releases/download/v$Version"

  # Use the release's prebuilt extension when the extension sources match tag v$Version; otherwise build locally.
  $Prebuilt = $false
  $OutDir = Join-Path $Root 'extension\.output'
  $Zip = Join-Path $OutDir 'chrome.zip'
  $Sums = Join-Path $OutDir 'SHA256SUMS'
  $ChromeOut = Join-Path $OutDir 'chrome-mv3'
  if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }

  $MatchesRelease = $false
  if (-not $HomeGiven) {
    if (-not (Test-Path -LiteralPath (Join-Path $Root '.git'))) {
      $MatchesRelease = $true
    } elseif (Get-Command git -ErrorAction SilentlyContinue) {
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & git diff --quiet "v$Version" -- extension shared pnpm-lock.yaml 2>$null
        if ($LASTEXITCODE -eq 0) { $MatchesRelease = $true }
      } catch {} finally {
        $ErrorActionPreference = $prevEap
      }
    }
  }

  if ($MatchesRelease -and (Download-File "$Rel/SHA256SUMS" $Sums) -and (Download-File "$Rel/doanything-$Version-chrome.zip" $Zip)) {
    Assert-Sum $Zip "doanything-$Version-chrome.zip" $Sums
    Test-Attestation $Zip "doanything-$Version-chrome.zip" | Out-Null
    if (Test-Path -LiteralPath $ChromeOut) { Remove-Item -LiteralPath $ChromeOut -Recurse -Force }
    Expand-Archive -LiteralPath $Zip -DestinationPath $ChromeOut -Force
    $Prebuilt = $true
    Write-Host "Using the prebuilt v$Version release."
    # A clone keeps running its own .ts files, so edits to the host take effect. (Windows on ARM runs the x64 build.)
    $DaName = "doanything-$Version-da-windows-x64.zip"
    if (-not $NoHost -and -not (Test-Path -LiteralPath (Join-Path $Root '.git')) -and (Select-String -LiteralPath $Sums -SimpleMatch $DaName -Quiet)) {
      $DaZip = Join-Path $OutDir 'da.zip'
      if (-not (Download-File "$Rel/$DaName" $DaZip)) { Die "could not download $Rel/$DaName; run the installer again" }
      Assert-Sum $DaZip $DaName $Sums
      Test-Attestation $DaZip $DaName | Out-Null
      Move-OldDa $Root
      Expand-Archive -LiteralPath $DaZip -DestinationPath (Join-Path $Root 'dist') -Force
      Remove-Item -LiteralPath $DaZip -Force
      $runs = $false
      try { & $Da help | Out-Null; $runs = $LASTEXITCODE -eq 0 } catch {}
      if (-not $runs) {
        Remove-Item -LiteralPath $Da -Force
        Write-Warning 'da.exe does not run on this system (blocked by antivirus or policy?); using Node instead'
      }
    }
  } else {
    Assert-Node 'to build the extension'
    # Server deps (workerd etc., ~350 MB) are only needed to test/deploy the sync server.
    Invoke-Pnpm @('install', '--frozen-lockfile', '--filter', '!@doanything/server')
    Invoke-Pnpm @('build')
  }
  foreach ($f in @($Zip, $Sums)) { if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue } }
  if (-not $NoHost -and -not (Test-Path -LiteralPath $Da)) { Assert-Node 'for da here' }

  $LocalApp = if ($HomeGiven) { Join-Path $HomeDir 'AppData\Local' } elseif ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HomeDir 'AppData\Local' }
  $Pf = if ($env:ProgramFiles) { $env:ProgramFiles } else { 'C:\Program Files' }
  $Pf86 = if (${env:ProgramFiles(x86)}) { ${env:ProgramFiles(x86)} } else { 'C:\Program Files (x86)' }

  # Gecko browsers found: the same places as gecko/apps.ts (a test compares them), which --no-host has nothing to run with.
  $Gecko = @(@(
    @('zen', @("$Pf\Zen Browser\zen.exe", "$LocalApp\Zen Browser\zen.exe", "$Pf\Zen\zen.exe"), 'zen.exe'),
    @('firefox', @("$Pf\Mozilla Firefox\firefox.exe", "$Pf86\Mozilla Firefox\firefox.exe", "$LocalApp\Mozilla Firefox\firefox.exe"), 'firefox.exe'),
    @('firefox-developer-edition', @("$Pf\Firefox Developer Edition\firefox.exe", "$LocalApp\Firefox Developer Edition\firefox.exe"), ''),
    @('nightly', @("$Pf\Firefox Nightly\firefox.exe", "$LocalApp\Firefox Nightly\firefox.exe"), '')
  ) | Where-Object {
    ($_[1] | Where-Object { Test-Path -LiteralPath $_ }) -or ($_[2] -and (Get-Command $_[2] -ErrorAction SilentlyContinue))
  } | ForEach-Object { $_[0] })
  function Has-Gecko([string]$Name) { return ($Gecko -contains $Name) }

  $Interactive = $false
  try { $Interactive = (-not [Console]::IsInputRedirected) -and (-not [Console]::IsOutputRedirected) } catch {}
  if ((Has-Gecko 'zen') -and (-not $NoHost) -and (-not $AllowUnsigned) -and $Interactive) {
    Write-Host 'Zen only runs add-ons signed by Mozilla; DoAnything built from source is not.'
    Write-Host 'Saying yes sets xpinstall.signatures.required=false in your Zen profile (user.js); install.ps1 --uninstall reverts it.'
    $ans = Read-Host 'Allow unsigned add-ons in Zen? [y/N]'
    if ($ans -in @('y', 'Y', 'yes', 'Yes')) { $AllowUnsigned = $true }
  }

  $InstallArgs = @($OriginalArgs)
  if ($AllowUnsigned -and ($InstallArgs -notcontains '--allow-unsigned')) {
    $InstallArgs += '--allow-unsigned'
  }
  if (-not $NoHost) { Invoke-InstallTs $InstallArgs }

  # Add %USERPROFILE%\.doanything\bin to the User PATH unless --home was passed.
  $BinDir = Join-Path $HomeDir '.doanything\bin'
  if (-not $HomeGiven -and -not $NoHost) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = if ($userPath) { @($userPath -split ';' | Where-Object { $_.Trim() -ne '' }) } else { @() }
    $normBin = $BinDir.TrimEnd('\').ToLowerInvariant()
    $already = $false
    foreach ($part in $parts) {
      if ($part.Trim().TrimEnd('\').ToLowerInvariant() -eq $normBin) { $already = $true; break }
    }
    if (-not $already) {
      $nextPath = if ($parts.Count -gt 0) { ($parts + $BinDir) -join ';' } else { $BinDir }
      [Environment]::SetEnvironmentVariable('Path', $nextPath, 'User')
      Write-Host "Added $BinDir to your User PATH."
    }
    $sessParts = if ($env:PATH) { @($env:PATH -split ';') } else { @() }
    $inSess = $false
    foreach ($part in $sessParts) {
      if ($part.Trim().TrimEnd('\').ToLowerInvariant() -eq $normBin) { $inSess = $true; break }
    }
    if (-not $inSess) {
      $env:PATH = if ($env:PATH) { "$env:PATH;$BinDir" } else { $BinDir }
    }
  }

  $DistDir = Join-Path $Root 'dist'
  $Xpi = Join-Path $DistDir "doanything-$Version-unsigned.xpi"
  $Signed = Join-Path $DistDir "doanything-$Version.xpi"
  if ($Gecko.Count -gt 0) {
    if (-not (Test-Path -LiteralPath $DistDir)) { New-Item -ItemType Directory -Path $DistDir -Force | Out-Null }
    if (Test-Path -LiteralPath $Xpi) { Remove-Item -LiteralPath $Xpi -Force }
    if (Test-Path -LiteralPath $Signed) { Remove-Item -LiteralPath $Signed -Force }
    if (-not $HomeGiven -and $Url) {
      if (Download-File "$Rel/doanything-$Version.xpi" $Signed) {
        # Checked like the rest: a Zen that allows unsigned add-ons would take a tampered XPI.
        $XpiSums = Join-Path $DistDir 'SHA256SUMS'
        if (-not (Download-File "$Rel/SHA256SUMS" $XpiSums)) { Die "release v$Version has no SHA256SUMS; refusing to use its XPI unverified" }
        Assert-Sum $Signed "doanything-$Version.xpi" $XpiSums
        Test-Attestation $Signed "doanything-$Version.xpi" | Out-Null
        Remove-Item -LiteralPath $XpiSums -Force -ErrorAction SilentlyContinue
      }
    }
    if ($Prebuilt) {
      if (-not (Test-Path -LiteralPath $Signed)) { Die "could not download $Rel/doanything-$Version.xpi" }
      $Xpi = $Signed
    } else {
      New-ZipFromDir (Join-Path $Root 'extension\.output\firefox-mv3') $Xpi
    }
  }

  # Detect Brave, Edge and Chrome on Windows (User Data dirs or installed executables; same paths as host/store.ts).
  $EdgeExe = @(
    (Join-Path $Pf86 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $Pf 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $LocalApp 'Microsoft\Edge\Application\msedge.exe')
  ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  $HasEdge = [bool]($EdgeExe -or (Test-Path -LiteralPath (Join-Path $LocalApp 'Microsoft\Edge\User Data')))

  $ChromeExe = @(
    (Join-Path $Pf 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $Pf86 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $LocalApp 'Google\Chrome\Application\chrome.exe')
  ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  $HasChrome = [bool](
    $ChromeExe -or
    (Test-Path -LiteralPath (Join-Path $LocalApp 'Google\Chrome\User Data')) -or
    (Test-Path -LiteralPath (Join-Path $LocalApp 'Google\ChromeForTesting\User Data')) -or
    (Test-Path -LiteralPath (Join-Path $LocalApp 'Chromium\User Data'))
  )

  $BraveExe = @(
    (Join-Path $Pf 'BraveSoftware\Brave-Browser\Application\brave.exe'),
    (Join-Path $Pf86 'BraveSoftware\Brave-Browser\Application\brave.exe'),
    (Join-Path $LocalApp 'BraveSoftware\Brave-Browser\Application\brave.exe')
  ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  $HasBrave = [bool]($BraveExe -or (Test-Path -LiteralPath (Join-Path $LocalApp 'BraveSoftware\Brave-Browser\User Data')))

  $Ext = $ChromeOut
  if (-not $HasEdge -and -not $HasChrome -and -not $HasBrave -and $Gecko.Count -eq 0) {
    $HasEdge = $true
  }

  if ($HasBrave) {
    Write-Host @"

Brave, last step (one time):
  1. Open brave://extensions and turn on "Developer mode" (top right).
  2. Click "Load unpacked" and pick: $Ext
  3. Open the extension's "Details" and turn on "Allow User Scripts".
After an update (rerun the install command) click the reload icon on the extension card.
"@
  }

  if ($HasEdge) {
    Write-Host @"

Edge, last step (one time):
  1. Open edge://extensions and turn on "Developer mode" (left sidebar).
  2. Click "Load unpacked" and pick: $Ext
  3. Open the extension's "Details" and turn on "Allow User Scripts".
After an update (rerun the install command) click the reload icon on the extension card.
"@
  }

  if ($HasChrome) {
    Write-Host @"

Chrome, last step (one time):
  1. Open chrome://extensions and turn on "Developer mode" (top right).
  2. Click "Load unpacked" and pick: $Ext
  3. Open the extension's "Details" and turn on "Allow User Scripts".
After an update (rerun the install command) click the reload icon on the extension card.
"@
  }

  if ($NoHost) {
    if ($Gecko.Count -gt 0 -and (Test-Path -LiteralPath $Signed)) {
      Write-Host "`nZen, Firefox: open the signed add-on in the browser (Ctrl+O): $Signed"
    }
  } elseif ((Has-Gecko 'zen') -and (-not $HomeGiven) -and $Interactive) {
    Write-Host ''
    if (Test-Path -LiteralPath $Da) { & $Da start zen --restart --install $Xpi }
    else { & node (Join-Path $Root 'host\da.ts') start zen --restart --install $Xpi }
    if ($LASTEXITCODE -ne 0) {
      Write-Host "Retry: da start zen --restart --install `"$Xpi`""
    }
  } elseif (Has-Gecko 'zen') {
    Write-Host @"

Zen: quit it if it is running, then:
  da start zen --restart --install "$Xpi"
"@
  }

  if (Has-Gecko 'firefox') {
    if (Test-Path -LiteralPath $Signed) {
      if (-not $NoHost) { Write-Host "`nFirefox: install the signed add-on: da start firefox --install `"$Signed`"" }
    } elseif (-not $HomeGiven) {
      Write-Host "no signed build for $Version; maintainers: push tag v$Version to release it"
    }
  }

  # One extensions page is opened: Brave if installed, then Chrome, then Edge.
  if (-not $NoOpen -and ($HasBrave -or $HasEdge -or $HasChrome)) {
    try {
      if ($HasBrave) {
        if ($BraveExe) { Start-Process -FilePath $BraveExe -ArgumentList 'brave://extensions' | Out-Null }
        else { Start-Process 'brave' -ArgumentList 'brave://extensions' | Out-Null }
      } elseif ($HasChrome) {
        if ($ChromeExe) { Start-Process -FilePath $ChromeExe -ArgumentList 'chrome://extensions' | Out-Null }
        else { Start-Process 'chrome' -ArgumentList 'chrome://extensions' | Out-Null }
      } elseif ($HasEdge) {
        if ($EdgeExe) { Start-Process -FilePath $EdgeExe -ArgumentList 'edge://extensions' | Out-Null }
        else { Start-Process 'msedge' -ArgumentList 'edge://extensions' | Out-Null }
      }
    } catch {}
    try {
      Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList "`"$Ext`"" | Out-Null
    } catch {}
  }

  Write-Host ''
  if ($NoHost) { Write-Host 'Then open a link to a .user.js file in the browser: the extension offers to install it.' }
  else { Write-Host 'Then run: da doctor' }
} finally {
  Pop-Location
}
