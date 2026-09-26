# past.app/cli.ps1 — the Past command line: the `pastapp` package (its bin is `past`) on Node 24+ when this machine
# has one, else on Bun, installed here.
#   irm past.app/cli.ps1 | iex
$ErrorActionPreference = "Stop"
$node = Get-Command node -ErrorAction SilentlyContinue
if ($node -and [int](node -p 'process.versions.node.split(".")[0]') -ge 24) {
  npm install -g pastapp@latest
  $hint = ""
} else {
  $bin = Join-Path $HOME ".bun\bin"
  $onpath = ($env:Path -split ";") -contains $bin
  $env:Path = "$bin;$env:Path"
  if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
    Write-Host "Installing Bun (bun.sh)…"
    irm https://bun.sh/install.ps1 | iex
  }
  bun install -g pastapp@latest
  $hint = if ($onpath) { "" } else { "Open a new PowerShell, or: `$env:Path = `"$bin;`$env:Path`"" }
}
Write-Host ""
Write-Host "Past CLI installed."
if ($hint) { Write-Host $hint }
Write-Host "Then, with the code from the page (Settings › Devices › Add a computer):"
Write-Host "  past login https://past.app/<handle> <code>"
