param(
    [Parameter(Mandatory = $true)]
    [string]$PlayId,

    [string]$DatabasePath = "C:\project\StationFighter\control\var\station_fighters.db",

    [ValidateSet("play", "events")]
    [string]$Mode = "play"
)

$ErrorActionPreference = "Stop"
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$controlRoot = Join-Path $repoRoot "control"

Push-Location $controlRoot
try {
    cargo run -p sf-replay --bin replay -- --db $DatabasePath $Mode $PlayId
}
finally {
    Pop-Location
}
