[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$ProjectRoot = (Split-Path -Parent $PSScriptRoot),
    [string]$PublishRegistry = "https://registry.npmjs.org/",
    [ValidateSet("public", "restricted")]
    [string]$Access = "public",
    [string]$Otp = "",
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$resolvedProjectRoot = (Resolve-Path -LiteralPath $ProjectRoot).Path
$packageJsonPath = Join-Path $resolvedProjectRoot "package.json"
$package = Get-Content -LiteralPath $packageJsonPath -Raw | ConvertFrom-Json
if ($package.name -cne "@jadchene/codex-goal" -or -not $package.version) {
    throw "Expected @jadchene/codex-goal with a version in $packageJsonPath."
}

$target = "$($package.name)@$($package.version) on $PublishRegistry ($Access)"
$action = if ($DryRun) { "Preview npm publish" } else { "Publish to npm" }
if (-not $PSCmdlet.ShouldProcess($target, $action)) { return }

Push-Location -LiteralPath $resolvedProjectRoot
try {
    # npm 优先使用作用域配置。为当前命令同时指定两个源，避免登录和发布指向不同地址。
    $registryArguments = @("--registry", $PublishRegistry, "--@jadchene:registry=$PublishRegistry")
    $publishArguments = @("publish", "--access", $Access) + $registryArguments
    if ($DryRun) {
        $publishArguments += @("--dry-run", "--offline")
    }
    else {
        & npm whoami @registryArguments *> $null
        if ($LASTEXITCODE -ne 0) {
            & npm login @registryArguments
            if ($LASTEXITCODE -ne 0) { throw "npm login failed with exit code $LASTEXITCODE." }
        }
        if ($Otp) { $publishArguments += "--otp=$Otp" }
    }

    & npm @publishArguments
    if ($LASTEXITCODE -ne 0) { throw "npm publish failed with exit code $LASTEXITCODE." }
}
finally {
    Pop-Location
}

if ($DryRun) { Write-Host "Preview complete. No package was published." }
else { Write-Host "Published $target." }
