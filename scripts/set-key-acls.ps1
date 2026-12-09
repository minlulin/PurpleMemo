# Tighten the ACLs on the release signing material (audit H1).
#
# `.keys/` and the Android keystore password file ship with inherited
# `Authenticated Users: Modify` and `Users: Read`, which lets any local account
# read or replace the trusted updater key. Custody is the only protection this
# project has for that key (docs/RELEASE.md, "Signing key custody"), so the
# file-system permissions are part of it.
#
# One step, folder and files together: the folder gets an inheritable grant for
# the current user, Administrators and SYSTEM, inheritance is removed, and each
# file inside is reset so it carries only what it inherits. Run it after cloning
# or restoring the machine:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/set-key-acls.ps1
#
# Principals are given by SID, so the grant works on any system language.
# Localised names ("Administrators", "SYSTEM") resolve differently per locale,
# which is how an earlier by-name attempt produced an empty account entry.

$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent $PSScriptRoot
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value

# S-1-5-32-544 = Administrators, S-1-5-18 = SYSTEM.
$principals = @("*$me", "*S-1-5-32-544", "*S-1-5-18")

$targets = @(
  (Join-Path $repo ".keys"),
  (Join-Path $repo "src-tauri\gen\android\key.properties")
)

foreach ($target in $targets) {
  if (-not (Test-Path -LiteralPath $target)) {
    Write-Host "skip (not present): $target"
    continue
  }
  # Drop any earlier explicit entry first: /grant:r only replaces an ACE with
  # the same flags, so a plain entry from an older pass would survive beside the
  # new inheritable one and the listing would show each principal twice.
  # A folder needs the inheritable form so its files follow it; a file must not
  # carry (OI)(CI), which icacls rejects - and a failed grant after the removal
  # above would leave the file with no ACL at all.
  $grants = if (Test-Path -LiteralPath $target -PathType Container) {
    @("*$me`:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F")
  }
  else {
    @("*$me`:(F)", "*S-1-5-32-544:(F)", "*S-1-5-18:(F)")
  }
  # Remove any older entry that carried different flags; /grant:r only replaces
  # an ACE with matching flags. Then grant exactly the three principals, and
  # fail loudly: a failed grant here would leave the path with no ACL.
  & icacls $target /remove:g @principals 2>$null | Out-Null
  & icacls $target /inheritance:r /grant:r @grants | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls /grant failed on $target (exit $LASTEXITCODE)" }
  Write-Host "tightened: $target"
}

# Files under .keys now inherit the folder's three entries. A reset drops any
# explicit entry left from an earlier pass, so what you see is what it inherits.
$keys = Join-Path $repo ".keys"
if (Test-Path -LiteralPath $keys) {
  Get-ChildItem -LiteralPath $keys -File | ForEach-Object {
    & icacls $_.FullName /remove:g @principals 2>$null | Out-Null
    & icacls $_.FullName /reset | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls /reset failed on $($_.FullName)" }
  }
}

# ASCII only: Windows PowerShell 5.1 reads a BOM-less script as ANSI, and a
# non-ASCII dash inside a string turns into a quote and breaks parsing.
Write-Host "done. Verify with: icacls .keys, icacls .keys\*, and icacls src-tauri\gen\android\key.properties"
