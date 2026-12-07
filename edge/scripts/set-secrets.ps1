# Cadastra GROQ_API_KEY e ADMIN_TOKEN como segredos da função na Cloudflare, lendo do .env local.
# Os valores não são exibidos na tela nem gravados no repositório.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$vars = @{}
Get-Content (Join-Path $root '.env') | Where-Object { $_ -match '^[A-Z_]+=' } | ForEach-Object {
  $k, $v = $_ -split '=', 2; $vars[$k] = $v.Trim().Trim('"')
}
$env:CLOUDFLARE_API_TOKEN = $vars['CLOUDFLARE_API_TOKEN']
$env:CLOUDFLARE_ACCOUNT_ID = $vars['CLOUDFLARE_ACCOUNT_ID']
Push-Location (Join-Path $root 'edge')
try {
  foreach ($name in 'GROQ_API_KEY', 'ADMIN_TOKEN') {
    if (-not $vars[$name]) { throw "$name não encontrado no .env" }
    $vars[$name] | npx wrangler secret put $name
  }
} finally { Pop-Location }
