$ErrorActionPreference = 'Stop'
$env:APP_HOST = '127.0.0.1'
$env:APP_PORT = '8124'
$env:APP_DATA_DIR = Join-Path $PSScriptRoot 'web\data'
$env:APP_DB = Join-Path $PSScriptRoot 'web\data\app.db'

Write-Host "Starting Francaise Review (Lesson 97 Drill Copy) at http://$($env:APP_HOST):$($env:APP_PORT)"
Write-Host "Using isolated DB: $($env:APP_DB)"
node (Join-Path $PSScriptRoot 'web\server\index.mjs')
