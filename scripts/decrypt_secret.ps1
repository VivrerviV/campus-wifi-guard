param([string]$Path = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

if (-not $Path) {
    $Path = Join-Path (Split-Path $PSScriptRoot -Parent) 'credentials.dat'
}
if (-not (Test-Path -LiteralPath $Path)) { throw "credentials file not found: $Path" }

$bytes = [IO.File]::ReadAllBytes($Path)
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)

# Emit Base64 as pure ASCII so Windows PowerShell 5.1 pipe encoding cannot
# corrupt non-ASCII usernames for the Node.js caller.
$b64 = [Convert]::ToBase64String($plain)
$stdout = [Console]::OpenStandardOutput()
$outBytes = [Text.Encoding]::ASCII.GetBytes($b64)
$stdout.Write($outBytes, 0, $outBytes.Length)
$stdout.Flush()