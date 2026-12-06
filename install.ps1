# notion-smart for Claude Code on Windows - caches and summarizes Notion MCP reads
# Install:
#   irm https://raw.githubusercontent.com/ayii0111/notion-smart-win/main/install.ps1 | iex
# or download, review, then run:
#   irm https://raw.githubusercontent.com/ayii0111/notion-smart-win/main/install.ps1 -OutFile install.ps1
#   .\install.ps1
# Re-running it updates the plugin.
# (kept ASCII-only so Windows PowerShell 5.1 reads it correctly with or without a BOM)

# Runs inside a script block: `irm | iex` runs this text in the caller's session,
# so it must never call `exit` (that would close the window).
& {
    $ErrorActionPreference = 'Stop'
    $Plugin = 'notion-smart'
    $Market = 'notion-smart-win'
    $Source = 'ayii0111/notion-smart-win'
    $MacPlugin = 'notion-smart'   # the macOS version, which registers the same slash command
    $Id = "$Plugin@$Market"

    function Invoke-Claude {
        $out = & claude @args 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "[$Plugin] claude $($args -join ' ') failed:`n$out" }
        $out
    }

    Write-Host "Installing $Id ..." -ForegroundColor Cyan
    if ($env:OS -ne 'Windows_NT') { throw "[$Plugin] this plugin is for Windows; install $MacPlugin instead" }
    if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { throw "[$Plugin] claude not found; install Claude Code first" }

    $markets = Invoke-Claude plugin marketplace list
    if ($markets -match "(?m)\b$([regex]::Escape($Market))\s*$") {
        [void](Invoke-Claude plugin marketplace update $Market)
        Write-Host "  + marketplace updated: $Market" -ForegroundColor Green
    } else {
        [void](Invoke-Claude plugin marketplace add $Source)
        Write-Host "  + marketplace added: $Source" -ForegroundColor Green
    }

    $plugins = Invoke-Claude plugin list
    if ($plugins -match [regex]::Escape($Id)) {
        [void](Invoke-Claude plugin update $Id)
        Write-Host "  + plugin updated: $Id" -ForegroundColor Green
    } else {
        [void](Invoke-Claude plugin install $Id --scope user)
        Write-Host "  + plugin installed: $Id" -ForegroundColor Green
    }
    # Same plugin name from another marketplace (e.g. custom-tools) is the macOS version.
    if ($plugins -match "\b$([regex]::Escape($MacPlugin))@(?!$([regex]::Escape($Market))\b)") {
        Write-Warning "[$Plugin] the macOS version ($MacPlugin) is also installed and registers the same command; remove it: claude plugin uninstall $MacPlugin@<marketplace>"
    }

    Write-Host "Done! Restart Claude Code, or run /reload-plugins in it." -ForegroundColor Cyan
    Write-Host "Uninstall: irm https://raw.githubusercontent.com/$Source/main/uninstall.ps1 | iex"
}
