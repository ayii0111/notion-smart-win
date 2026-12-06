# notion-smart for Claude Code on Windows - uninstall
#   irm https://raw.githubusercontent.com/ayii0111/notion-smart-win/main/uninstall.ps1 | iex
# (kept ASCII-only so Windows PowerShell 5.1 reads it correctly with or without a BOM)

& {
    $ErrorActionPreference = 'Stop'
    $Plugin = 'notion-smart'
    $Market = 'notion-smart-win'
    $Id = "$Plugin@$Market"

    if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { throw "[$Plugin] claude not found" }

    Write-Host "Uninstalling $Id ..." -ForegroundColor Cyan
    $plugins = & claude plugin list 2>&1 | Out-String
    if ($plugins -match [regex]::Escape($Id)) {
        $out = & claude plugin uninstall $Id 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "[$Plugin] claude plugin uninstall failed:`n$out" }
        Write-Host "  - plugin removed: $Id" -ForegroundColor Green
    }
    $markets = & claude plugin marketplace list 2>&1 | Out-String
    if ($markets -match "(?m)\b$([regex]::Escape($Market))\s*$") {
        $out = & claude plugin marketplace remove $Market 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "[$Plugin] claude plugin marketplace remove failed:`n$out" }
        Write-Host "  - marketplace removed: $Market" -ForegroundColor Green
    }
    Write-Host "$Plugin has been uninstalled. Restart Claude Code, or run /reload-plugins in it." -ForegroundColor Cyan
}
