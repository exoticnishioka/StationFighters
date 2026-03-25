param(
    [switch]$KeepArtifacts
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Get-FreeTcpPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try {
        return ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
    }
    finally {
        $listener.Stop()
    }
}

function Invoke-Json {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Method,

        [Parameter(Mandatory = $true)]
        [string]$Uri,

        [hashtable]$Headers,

        $Body
    )

    $params = @{
        Method = $Method
        Uri = $Uri
    }

    if ($Headers) {
        $params.Headers = $Headers
    }

    if ($null -ne $Body) {
        $params.ContentType = "application/json"
        $params.Body = ($Body | ConvertTo-Json -Depth 8)
    }

    Invoke-RestMethod @params
}

function Wait-NodeStatus {
    param(
        [Parameter(Mandatory = $true)]
        [string]$BaseUrl,

        [Parameter(Mandatory = $true)]
        [hashtable]$Headers,

        [Parameter(Mandatory = $true)]
        [string]$NodeId,

        [Parameter(Mandatory = $true)]
        [string]$ExpectedStatus,

        [int]$TimeoutMs = 3000
    )

    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ((Get-Date) -lt $deadline) {
        $nodes = Invoke-Json -Method "GET" -Uri "$BaseUrl/api/v1/nodes" -Headers $Headers
        $node = @($nodes | Where-Object { $_.node_id -eq $NodeId })[0]
        if ($node -and $node.status -eq $ExpectedStatus) {
            return $node
        }
        Start-Sleep -Milliseconds 50
    }

    throw "node $NodeId did not reach status $ExpectedStatus in ${TimeoutMs}ms"
}

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$controlRoot = Join-Path $repoRoot "control"
$binaryPath = Join-Path $controlRoot "target\debug\sf-app.exe"
$fixturePath = Join-Path $repoRoot "tests\fixtures\e2e\night_run_hit_sequence.json"
$fixture = Get-Content -Raw -Encoding utf8 $fixturePath | ConvertFrom-Json

$tempRoot = Join-Path $env:TEMP ("station_fighters_smoke_" + [guid]::NewGuid().ToString("N"))
$dataDir = Join-Path $tempRoot "var"
$dbPath = Join-Path $dataDir "station_fighters.db"
$mirrorPath = Join-Path $dataDir "public-scoreboard.json"
$stdoutLog = Join-Path $tempRoot "control-core.stdout.log"
$stderrLog = Join-Path $tempRoot "control-core.stderr.log"
$port = Get-FreeTcpPort
$baseUrl = "http://127.0.0.1:$port"
$process = $null
$success = $false

$overrideKeys = @(
    "SF_RUNTIME_HOST",
    "SF_RUNTIME_PORT",
    "SF_RUNTIME_DATA_DIR",
    "SF_RUNTIME_DATABASE_PATH",
    "SF_RUNTIME_NODE_HEALTH_TICK_MS",
    "SF_RUNTIME_NODE_STALE_AFTER_MS",
    "SF_RUNTIME_NODE_DEGRADED_AFTER_MS",
    "SF_RUNTIME_NODE_DISABLED_AFTER_MS",
    "SF_FIREBASE_ENABLED",
    "SF_FIREBASE_LOCAL_MIRROR_PATH"
)
$originalEnv = @{}

try {
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

    foreach ($key in $overrideKeys) {
        $originalEnv[$key] = [Environment]::GetEnvironmentVariable($key, "Process")
    }

    [Environment]::SetEnvironmentVariable("SF_RUNTIME_HOST", "127.0.0.1", "Process")
    [Environment]::SetEnvironmentVariable("SF_RUNTIME_PORT", "$port", "Process")
    [Environment]::SetEnvironmentVariable("SF_RUNTIME_DATA_DIR", $dataDir, "Process")
    [Environment]::SetEnvironmentVariable("SF_RUNTIME_DATABASE_PATH", $dbPath, "Process")
    [Environment]::SetEnvironmentVariable("SF_RUNTIME_NODE_HEALTH_TICK_MS", "50", "Process")
    [Environment]::SetEnvironmentVariable("SF_RUNTIME_NODE_STALE_AFTER_MS", "100", "Process")
    [Environment]::SetEnvironmentVariable("SF_RUNTIME_NODE_DEGRADED_AFTER_MS", "200", "Process")
    [Environment]::SetEnvironmentVariable("SF_RUNTIME_NODE_DISABLED_AFTER_MS", "350", "Process")
    [Environment]::SetEnvironmentVariable("SF_FIREBASE_ENABLED", "false", "Process")
    [Environment]::SetEnvironmentVariable("SF_FIREBASE_LOCAL_MIRROR_PATH", $mirrorPath, "Process")

    Push-Location $controlRoot
    try {
        cargo build -p sf-app | Out-Null
    }
    finally {
        Pop-Location
    }

    $process = Start-Process -FilePath $binaryPath `
        -WorkingDirectory $controlRoot `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog `
        -PassThru

    $health = $null
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        Start-Sleep -Milliseconds 500
        try {
            $health = Invoke-Json -Method "GET" -Uri "$baseUrl/api/v1/health"
            break
        }
        catch {
            if ($process.HasExited) {
                throw "control core exited early. stdout: $stdoutLog stderr: $stderrLog"
            }
        }
    }

    if (-not $health) {
        throw "health endpoint did not become ready in time. stdout: $stdoutLog stderr: $stderrLog"
    }

    $login = Invoke-Json -Method "POST" -Uri "$baseUrl/api/v1/auth/login" -Body @{
        username = "admin"
        password = "test"
        operator_name = "Smoke Operator"
    }
    $headers = @{ Authorization = "Bearer $($login.token)" }

    $created = Invoke-Json -Method "POST" -Uri "$baseUrl/api/v1/plays" -Headers $headers -Body @{
        player_name = $fixture.player_name
    }
    $playId = $created.play.play_id

    Invoke-Json -Method "POST" -Uri "$baseUrl/api/v1/plays/$playId/prepare" -Headers $headers | Out-Null
    Invoke-Json -Method "POST" -Uri "$baseUrl/api/v1/plays/$playId/start" -Headers $headers | Out-Null

    foreach ($hit in $fixture.hits) {
        Invoke-Json -Method "POST" -Uri "$baseUrl/api/v1/dev/sim/events" -Headers $headers -Body @{
            event_type = $hit.event_type
            node_id = $hit.node_id
            target_id = $hit.target_id
        } | Out-Null
    }

    $ended = Invoke-Json -Method "POST" -Uri "$baseUrl/api/v1/plays/$playId/end" -Headers $headers
    $replay = Invoke-Json -Method "GET" -Uri "$baseUrl/api/v1/plays/$playId/replay" -Headers $headers
    $publicMirror = Invoke-Json -Method "GET" -Uri "$baseUrl/mirror/public-scoreboard.json"
    $localMirror = Get-Content -Raw -Encoding utf8 $mirrorPath | ConvertFrom-Json

    if ($ended.play.official_score -ne $fixture.expected.official_score) {
        throw "ended play score mismatch: expected $($fixture.expected.official_score) actual $($ended.play.official_score)"
    }
    if ($replay.report.official_score -ne $fixture.expected.official_score) {
        throw "replay score mismatch: expected $($fixture.expected.official_score) actual $($replay.report.official_score)"
    }
    if ($replay.report.confirmed_hits.Count -ne $fixture.expected.confirmed_hits) {
        throw "confirmed hit count mismatch: expected $($fixture.expected.confirmed_hits) actual $($replay.report.confirmed_hits.Count)"
    }
    if ($replay.report.rejected_hits.Count -ne $fixture.expected.rejected_hits) {
        throw "rejected hit count mismatch: expected $($fixture.expected.rejected_hits) actual $($replay.report.rejected_hits.Count)"
    }
    if ($publicMirror.official_score -ne $fixture.expected.official_score) {
        throw "HTTP mirror mismatch: expected $($fixture.expected.official_score) actual $($publicMirror.official_score)"
    }
    if ($localMirror.official_score -ne $fixture.expected.official_score) {
        throw "local mirror file mismatch: expected $($fixture.expected.official_score) actual $($localMirror.official_score)"
    }

    $healthNodeId = "sim-node-health"
    $heartbeat = Invoke-Json -Method "POST" -Uri "$baseUrl/api/v1/dev/sim/events" -Headers $headers -Body @{
        event_type = "heartbeat"
        node_id = $healthNodeId
    }
    $healthyNode = @($heartbeat.nodes | Where-Object { $_.node_id -eq $healthNodeId })[0]
    if (-not $healthyNode -or $healthyNode.status -ne "healthy") {
        throw "expected $healthNodeId to be healthy immediately after heartbeat"
    }

    $staleNode = Wait-NodeStatus -BaseUrl $baseUrl -Headers $headers -NodeId $healthNodeId -ExpectedStatus "stale"
    $degradedNode = Wait-NodeStatus -BaseUrl $baseUrl -Headers $headers -NodeId $healthNodeId -ExpectedStatus "degraded"
    $disabledNode = Wait-NodeStatus -BaseUrl $baseUrl -Headers $headers -NodeId $healthNodeId -ExpectedStatus "disabled"

    Write-Host "Smoke test passed"
    Write-Host "play_id=$playId"
    Write-Host "official_score=$($replay.report.official_score)"
    Write-Host "confirmed_hits=$($replay.report.confirmed_hits.Count)"
    Write-Host "rejected_hits=$($replay.report.rejected_hits.Count)"
    Write-Host "node_statuses=$($healthyNode.status)->$($staleNode.status)->$($degradedNode.status)->$($disabledNode.status)"
    Write-Host "artifacts=$tempRoot"

    $success = $true
}
finally {
    if ($process -and -not $process.HasExited) {
        Stop-Process -Id $process.Id -Force
        Wait-Process -Id $process.Id -Timeout 10 -ErrorAction SilentlyContinue
    }

    foreach ($key in $overrideKeys) {
        [Environment]::SetEnvironmentVariable($key, $originalEnv[$key], "Process")
    }

    if ($success -and -not $KeepArtifacts) {
        for ($attempt = 0; $attempt -lt 5; $attempt++) {
            try {
                Remove-Item -Recurse -Force $tempRoot
                break
            }
            catch {
                if ($attempt -eq 4) {
                    throw
                }
                Start-Sleep -Milliseconds 500
            }
        }
    }
    else {
        Write-Warning "Smoke artifacts kept at $tempRoot"
    }
}
