# past.app/cli.ps1 — the Past command line: Bun, then the `pastapp` package (its bin is `past`).
#   irm past.app/cli.ps1 | iex
$ErrorActionPreference = "Stop"
$bin = Join-Path $HOME ".bun\bin"
$onpath = ($env:Path -split ";") -contains $bin
$env:Path = "$bin;$env:Path"
if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
  Write-Host "Installing Bun (bun.sh)…"
  irm https://bun.sh/install.ps1 | iex
}
bun install -g pastapp@latest
Write-Host ""
Write-Host "Past CLI installed."
if (-not $onpath) { Write-Host "Open a new PowerShell, or: `$env:Path = `"$bin;`$env:Path`"" }
Write-Host "Then, with the code from the page (palette › Add a computer):"
Write-Host "  past login https://past.app/<handle> <code>"
