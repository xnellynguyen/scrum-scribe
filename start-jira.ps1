param([switch]$ResetSecrets)

$ErrorActionPreference = 'Stop'

# These are non-secret connection details for the configured personal Jira tenant.
$env:JIRA_BASE_URL = 'https://nellynguyen.atlassian.net'
$env:JIRA_EMAIL = 'nhi58155@gmail.com'

$secretFile = Join-Path $PSScriptRoot '.scrum-scribe-secrets.clixml'
if ($ResetSecrets -and (Test-Path -LiteralPath $secretFile)) { Remove-Item -LiteralPath $secretFile -Force }

$savedSecrets = if (Test-Path -LiteralPath $secretFile) { Import-Clixml -LiteralPath $secretFile } else { $null }
if ($savedSecrets -and $savedSecrets.JiraToken -and $savedSecrets.OpenAiKey) {
  $secureToken = $savedSecrets.JiraToken
  $secureOpenAiKey = $savedSecrets.OpenAiKey
  Write-Host 'Using credentials saved for this Windows account.' -ForegroundColor Green
} else {
  Write-Host 'One-time Scrum Scribe setup' -ForegroundColor Cyan
  $secureToken = Read-Host 'Atlassian API token' -AsSecureString
  $secureOpenAiKey = Read-Host 'OpenAI API key (required for GenAI Agents 1 and 2)' -AsSecureString
  [PSCustomObject]@{ JiraToken = $secureToken; OpenAiKey = $secureOpenAiKey } | Export-Clixml -LiteralPath $secretFile -Force
  Write-Host 'Credentials saved securely for this Windows account.' -ForegroundColor Green
}
$tokenPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
$openAiPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureOpenAiKey)
try {
  $env:JIRA_API_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($tokenPointer)
  $env:OPENAI_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($openAiPointer)
  node server.js
}
finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($tokenPointer)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($openAiPointer)
  Remove-Item Env:JIRA_API_TOKEN -ErrorAction SilentlyContinue
  Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue
}
