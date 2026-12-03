#requires -Version 5.1
<#
.SYNOPSIS
  Sends averaged air quality data from an Envista ARM database (SQL Server) to the Meteoportal
  ingest API: POST {portalUrl}/api/v1/ingest/{stationCode}.

.DESCRIPTION
  Reads 1-minute data from the Envista station table (for example S001T01) READ-ONLY, averages
  it into intervals of averagingMin minutes the way Envista reports do (only values whose status
  is valid in TB_DATA_STATUS, at least minValidPct percent of the minutes of the interval) and
  posts the averages in batches. Time stamps are interval ends in local time, as in Envista.
  Re-sending is safe: the portal upserts by time / pollutant / averaging.

  Nothing to install: Windows PowerShell 5.1 and .NET Framework are part of Windows.
  Run it once an hour at hh:01 from Task Scheduler (install-task.cmd); the portal averages the
  half-hour values into hours (hh-1:00, hh:00] itself.

  Exit codes: 0 ok, 1 config or database error, 2 station key or station rejected,
  3 portal unreachable (the next run sends the same period again).

.PARAMETER Config
  JSON config. Default: envista-push.config.json next to the script.
.PARAMETER Check
  Test the database and the station key, send nothing.
.PARAMETER DryRun
  Send nothing; write the records to envista-push.dryrun.csv next to the script.
.PARAMETER Since
  Start of a one-off period in local time (2026-11-25 or "2026-11-25 06:00"): checks and backfill.
  The period is processed in chunks of 7 days; the saved state is not changed.
.PARAMETER Until
  End of that period in local time. Default: now.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File envista-push.ps1 -Check
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File envista-push.ps1 -DryRun -Since 2026-11-25 -Until 2026-11-28
#>
[CmdletBinding()]
param(
  [string]$Config,
  [switch]$Check,
  [switch]$DryRun,
  [string]$Since,
  [string]$Until
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2.0

$ScriptVersion = '1.0.0'
$Here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $Config) { $Config = Join-Path $Here 'envista-push.config.json' }
$LogFile = Join-Path $Here 'envista-push.log'
$StateFile = Join-Path $Here 'envista-push.state.json'
$DryRunFile = Join-Path $Here 'envista-push.dryrun.csv'
$Inv = [Globalization.CultureInfo]::InvariantCulture
$Epoch = New-Object DateTime 2000, 1, 1

# ---------------------------------------------------------------------------------------------
# Log
# ---------------------------------------------------------------------------------------------

function Write-Log([string]$Level, [string]$Message) {
  $line = '{0} {1,-5} {2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss', $Inv), $Level, $Message
  Write-Host $line
  try {
    if ((Test-Path -LiteralPath $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -gt 2MB) {
      Move-Item -Force -LiteralPath $LogFile -Destination ($LogFile + '.1')
    }
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
  } catch {
    # The log must never stop the transfer.
  }
}

# ---------------------------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------------------------

function Get-Opt($Object, [string]$Name, $Default) {
  $p = $Object.PSObject.Properties[$Name]
  if ($null -eq $p -or $null -eq $p.Value -or ($p.Value -is [string] -and $p.Value -eq '')) {
    return $Default
  }
  return $p.Value
}

function Read-Config([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { throw "Config not found: $Path" }
  $raw = Get-Content -Raw -Encoding UTF8 -LiteralPath $Path | ConvertFrom-Json
  $errors = New-Object System.Collections.Generic.List[string]

  $c = [ordered]@{}
  $c.PortalUrl = ([string](Get-Opt $raw 'portalUrl' '')).TrimEnd('/')
  if ($c.PortalUrl -notmatch '^https?://') { $errors.Add('portalUrl: portal address, e.g. https://havo.tj') }
  $c.StationCode = [string](Get-Opt $raw 'stationCode' '')
  if ($c.StationCode -notmatch '^[A-Za-z0-9_-]{2,32}$') { $errors.Add('stationCode: station code from the portal registry') }
  $c.ApiKey = [string](Get-Opt $raw 'apiKey' '')
  if ($c.ApiKey -like 'PASTE-*') { $c.ApiKey = '' }
  if (-not $c.ApiKey) { $c.ApiKey = [string]$env:METEO_STATION_API_KEY }
  # A dry run reads only the database, so it works before the station key exists.
  if (-not $c.ApiKey -and -not $DryRun) { $errors.Add('apiKey: station API key (or the METEO_STATION_API_KEY environment variable)') }

  $c.SqlServer = [string](Get-Opt $raw 'sqlServer' '.')
  $c.Database = [string](Get-Opt $raw 'database' 'AQ')
  $c.SqlUser = [string](Get-Opt $raw 'sqlUser' '')
  $c.SqlPassword = [string](Get-Opt $raw 'sqlPassword' '')
  $c.Table = [string](Get-Opt $raw 'table' 'S001T01')
  if ($c.Table -notmatch '^[A-Za-z0-9_]{1,64}$') { $errors.Add('table: Envista data table, e.g. S001T01') }

  $c.SourceMinutes = [int](Get-Opt $raw 'sourceMinutes' 1)
  $c.AveragingMin = [int](Get-Opt $raw 'averagingMin' 30)
  if ($c.SourceMinutes -lt 1 -or $c.AveragingMin -lt $c.SourceMinutes -or (1440 % $c.AveragingMin) -ne 0 -or ($c.AveragingMin % $c.SourceMinutes) -ne 0) {
    $errors.Add('averagingMin must divide 1440 and be a multiple of sourceMinutes (5, 10, 15, 20, 30, 60 ...)')
  }
  $c.MinValidPct = [double](Get-Opt $raw 'minValidPct' 75)
  if ($c.MinValidPct -le 0 -or $c.MinValidPct -gt 100) { $errors.Add('minValidPct: 1..100') }
  $c.LookbackHours = [int](Get-Opt $raw 'lookbackHours' 72)
  $c.OverlapHours = [int](Get-Opt $raw 'overlapHours' 3)
  $c.ResyncDays = [int](Get-Opt $raw 'resyncDays' 7)
  $c.BatchSize = [int](Get-Opt $raw 'batchSize' 500)
  if ($c.BatchSize -lt 1 -or $c.BatchSize -gt 1000) { $errors.Add('batchSize: 1..1000') }
  $c.TimeoutSec = [int](Get-Opt $raw 'timeoutSec' 60)
  $c.Retries = [int](Get-Opt $raw 'retries' 4)
  $c.UtcOffset = [string](Get-Opt $raw 'utcOffset' '')
  if ($c.UtcOffset -and $c.UtcOffset -notmatch '^[+-]\d{2}:\d{2}$') { $errors.Add('utcOffset: like +05:00, or leave it out to use the Windows time zone') }

  $channels = New-Object System.Collections.Generic.List[object]
  $rawChannels = Get-Opt $raw 'channels' $null
  if ($null -eq $rawChannels) {
    $errors.Add('channels: map of Envista channel number to { pollutant, unit }')
  } else {
    foreach ($p in $rawChannels.PSObject.Properties) {
      $n = 0
      if (-not [int]::TryParse($p.Name, [ref]$n) -or $n -lt 1 -or $n -gt 200) {
        $errors.Add("channels: '$($p.Name)' is not a channel number")
        continue
      }
      $pollutant = [string](Get-Opt $p.Value 'pollutant' '')
      if (-not $pollutant) { $errors.Add("channels.$($p.Name).pollutant is empty"); continue }
      $channels.Add([pscustomobject]@{
          Channel   = $n
          Pollutant = $pollutant
          Unit      = [string](Get-Opt $p.Value 'unit' '')
        })
    }
    if ($channels.Count -eq 0) { $errors.Add('channels: no channels') }
  }
  $c.Channels = $channels

  if ($errors.Count -gt 0) { throw ('Config errors: ' + ($errors -join '; ')) }
  return [pscustomobject]$c
}

# ---------------------------------------------------------------------------------------------
# Time
# ---------------------------------------------------------------------------------------------

function Format-Short([datetime]$Time) {
  return $Time.ToString('yyyy-MM-dd HH:mm', $Inv)
}

function Get-BucketFloor([datetime]$Time, [int]$Minutes) {
  $m = [math]::Floor(($Time - $Epoch).TotalMinutes / $Minutes) * $Minutes
  return $Epoch.AddMinutes($m)
}

function Format-LocalTime([datetime]$Time, [string]$UtcOffset) {
  $text = $Time.ToString("yyyy-MM-dd'T'HH:mm:ss", $Inv)
  if ($UtcOffset) { return $text + $UtcOffset }
  $off = [TimeZoneInfo]::Local.GetUtcOffset($Time)
  $sign = if ($off -lt [TimeSpan]::Zero) { '-' } else { '+' }
  $off = $off.Duration()
  return $text + $sign + $off.Hours.ToString('00', $Inv) + ':' + $off.Minutes.ToString('00', $Inv)
}

function ConvertTo-LocalDate([string]$Text) {
  $formats = [string[]]@('yyyy-MM-dd', 'yyyy-MM-dd HH:mm', 'yyyy-MM-ddTHH:mm', 'yyyy-MM-dd HH:mm:ss',
    'dd.MM.yyyy', 'dd.MM.yyyy HH:mm', 'dd.MM.yy', 'dd.MM.yy HH:mm')
  $t = [datetime]::MinValue
  if (-not [datetime]::TryParseExact($Text.Trim(), $formats, $Inv, [Globalization.DateTimeStyles]::None, [ref]$t)) {
    throw "Cannot read the date '$Text' (use 2026-11-25 or '2026-11-25 06:00')"
  }
  return $t
}

# ---------------------------------------------------------------------------------------------
# State (last sent interval, last full re-send, fingerprint of the last payload)
# ---------------------------------------------------------------------------------------------

function Read-State {
  $s = [pscustomobject]@{ LastEnd = $null; LastResync = $null; LastHash = '' }
  if (-not (Test-Path -LiteralPath $StateFile)) { return $s }
  try {
    $raw = Get-Content -Raw -Encoding UTF8 -LiteralPath $StateFile | ConvertFrom-Json
    $fmt = 'yyyy-MM-ddTHH:mm:ss'
    $v = [string](Get-Opt $raw 'lastEnd' '')
    if ($v) { $s.LastEnd = [datetime]::ParseExact($v, $fmt, $Inv) }
    $v = [string](Get-Opt $raw 'lastResync' '')
    if ($v) { $s.LastResync = [datetime]::ParseExact($v, $fmt, $Inv) }
    $s.LastHash = [string](Get-Opt $raw 'lastHash' '')
  } catch {
    Write-Log 'WARN' "State file is damaged and will be rewritten: $($_.Exception.Message)"
  }
  return $s
}

function Save-State($State) {
  $fmt = 'yyyy-MM-ddTHH:mm:ss'
  $o = [ordered]@{
    version    = 1
    lastEnd    = if ($State.LastEnd) { $State.LastEnd.ToString($fmt, $Inv) } else { $null }
    lastResync = if ($State.LastResync) { $State.LastResync.ToString($fmt, $Inv) } else { $null }
    lastHash   = $State.LastHash
    savedAt    = (Get-Date).ToString($fmt, $Inv)
  }
  $tmp = $StateFile + '.tmp'
  Set-Content -LiteralPath $tmp -Value (ConvertTo-Json -InputObject $o) -Encoding UTF8
  Move-Item -Force -LiteralPath $tmp -Destination $StateFile
}

# ---------------------------------------------------------------------------------------------
# Database (read only)
# ---------------------------------------------------------------------------------------------

function Get-ConnectionString($Cfg) {
  $b = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
  $b['Data Source'] = $Cfg.SqlServer
  $b['Initial Catalog'] = $Cfg.Database
  $b['Application Name'] = 'meteo-envista-push'
  $b['Connect Timeout'] = 30
  if ($Cfg.SqlUser) {
    $b['User ID'] = $Cfg.SqlUser
    $b['Password'] = $Cfg.SqlPassword
  } else {
    $b['Integrated Security'] = $true
  }
  return $b.ConnectionString
}

function Invoke-Sql([string]$ConnectionString, [string]$Sql, [hashtable]$Parameters) {
  $conn = New-Object System.Data.SqlClient.SqlConnection $ConnectionString
  try {
    $conn.Open()
    $cmd = $conn.CreateCommand()
    $cmd.CommandText = $Sql
    $cmd.CommandTimeout = 300
    if ($Parameters) {
      foreach ($k in $Parameters.Keys) { [void]$cmd.Parameters.AddWithValue($k, $Parameters[$k]) }
    }
    $table = New-Object System.Data.DataTable
    $reader = $cmd.ExecuteReader()
    try { $table.Load($reader) } finally { $reader.Dispose() }
    return , $table
  } finally {
    $conn.Dispose()
  }
}

function Get-ValidStatusList([string]$ConnectionString) {
  $t = Invoke-Sql $ConnectionString 'SELECT STT_DataStatusCode FROM TB_DATA_STATUS WHERE STT_DataStatusValid = 1' @{}
  $codes = @($t.Rows | ForEach-Object { [int]$_[0] } | Sort-Object -Unique)
  if ($codes.Count -eq 0) { $codes = @(1) }
  return ($codes -join ',')
}

# Averages for intervals ending in ($From, $To]. Returns rows with bucket_end, vN (average), cN (valid minutes).
function Get-Averages($Cfg, [string]$ConnectionString, [string]$ValidList, [datetime]$From, [datetime]$To) {
  $cols = foreach ($ch in $Cfg.Channels) {
    $n = $ch.Channel
    "AVG(CASE WHEN Status$n IN ($ValidList) THEN CAST(Value$n AS float) END) AS v$n, " +
    "SUM(CASE WHEN Status$n IN ($ValidList) THEN 1 ELSE 0 END) AS c$n"
  }
  $sql = @"
SET NOCOUNT ON;
SELECT x.b AS bucket_end, COUNT(*) AS n_rows, $($cols -join ', ')
FROM (
  SELECT DATEADD(minute, ((DATEDIFF(minute, '20000101', d.Date_Time) + @avg - 1) / @avg) * @avg, '20000101') AS b, d.*
  FROM [$($Cfg.Table)] AS d WITH (NOLOCK)
  WHERE d.Date_Time > @from AND d.Date_Time <= @to
) AS x
GROUP BY x.b
ORDER BY x.b;
"@
  return , (Invoke-Sql $ConnectionString $sql @{ '@avg' = $Cfg.AveragingMin; '@from' = $From; '@to' = $To })
}

function ConvertTo-Records($Cfg, $Table) {
  $required = [int][math]::Ceiling(($Cfg.AveragingMin / $Cfg.SourceMinutes) * $Cfg.MinValidPct / 100.0)
  $records = New-Object System.Collections.Generic.List[object]
  $lastEnd = $null
  foreach ($row in $Table.Rows) {
    $end = [datetime]$row['bucket_end']
    $any = $false
    foreach ($ch in $Cfg.Channels) {
      $v = $row["v$($ch.Channel)"]
      $count = $row["c$($ch.Channel)"]
      if ($v -is [DBNull] -or $count -is [DBNull] -or [int]$count -lt $required) { continue }
      $r = [ordered]@{
        time         = Format-LocalTime $end $Cfg.UtcOffset
        pollutant    = $ch.Pollutant
        value        = [math]::Round([double]$v, 4)
        averagingMin = $Cfg.AveragingMin
      }
      if ($ch.Unit) { $r.unit = $ch.Unit }
      $records.Add($r)
      $any = $true
    }
    if ($any) { $lastEnd = $end }
  }
  return [pscustomobject]@{ Records = $records; LastEnd = $lastEnd; Required = $required }
}

# ---------------------------------------------------------------------------------------------
# Portal
# ---------------------------------------------------------------------------------------------

function Read-ErrorBody($Response) {
  try {
    $reader = New-Object System.IO.StreamReader($Response.GetResponseStream())
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
  } catch {
    return ''
  }
}

function Send-Json($Cfg, [string]$Json) {
  $url = '{0}/api/v1/ingest/{1}' -f $Cfg.PortalUrl, [uri]::EscapeDataString($Cfg.StationCode)
  $headers = @{ Authorization = 'Bearer ' + $Cfg.ApiKey }
  $agent = 'meteo-envista-push/{0} ({1}; powershell {2})' -f $ScriptVersion, $Cfg.StationCode, $PSVersionTable.PSVersion
  $bytes = [Text.Encoding]::UTF8.GetBytes($Json)
  for ($attempt = 1; ; $attempt++) {
    $status = 0
    $body = ''
    $retryAfter = 0
    try {
      $resp = Invoke-WebRequest -Uri $url -Method Post -Headers $headers -Body $bytes `
        -ContentType 'application/json; charset=utf-8' -UserAgent $agent -TimeoutSec $Cfg.TimeoutSec -UseBasicParsing
      return [pscustomobject]@{ Status = [int]$resp.StatusCode; Body = [string]$resp.Content }
    } catch [System.Net.WebException] {
      $r = $_.Exception.Response
      if ($null -ne $r) {
        $status = [int]$r.StatusCode
        $body = Read-ErrorBody $r
        $ra = $r.Headers['Retry-After']
        if ($ra) { [void][int]::TryParse($ra, [ref]$retryAfter) }
        if ($status -ne 429 -and $status -lt 500) {
          return [pscustomobject]@{ Status = $status; Body = $body }
        }
      } else {
        $body = $_.Exception.Message
      }
    } catch {
      $body = $_.Exception.Message
    }
    if ($attempt -gt $Cfg.Retries) {
      return [pscustomobject]@{ Status = 0; Body = "after $attempt attempts: HTTP $status $body" }
    }
    $wait = [math]::Max($retryAfter, [math]::Pow(2, $attempt))
    Write-Log 'WARN' ("Portal did not answer (HTTP {0}): {1}; retry in {2} s" -f $status, ($body -replace '\s+', ' ').Trim(), $wait)
    Start-Sleep -Seconds $wait
  }
}

# Sends records in batches. Returns 0 when everything was delivered, otherwise the exit code.
function Send-Records($Cfg, $Records) {
  $total = $Records.Count
  for ($i = 0; $i -lt $total; $i += $Cfg.BatchSize) {
    $n = [math]::Min($Cfg.BatchSize, $total - $i)
    $batch = $Records.GetRange($i, $n)
    $json = ConvertTo-Json -InputObject $batch.ToArray() -Depth 4 -Compress
    $res = Send-Json $Cfg $json
    $first = $batch[0].time
    $last = $batch[$n - 1].time
    switch ($res.Status) {
      { $_ -eq 200 -or $_ -eq 422 } {
        $level = 'INFO'
        $msg = "Batch $first .. $last ($n records): HTTP $($res.Status)"
        try {
          $j = $res.Body | ConvertFrom-Json
          $msg += (", accepted {0} (new {1}, updated {2}), rejected {3}" -f $j.accepted, $j.inserted, $j.updated, $j.rejected)
          if ([int]$j.rejected -gt 0) {
            $level = 'WARN'
            $msg += '; reasons: ' + (ConvertTo-Json -InputObject @($j.errors | Select-Object -First 5) -Depth 4 -Compress)
          }
        } catch {
          $msg += ': ' + $res.Body
        }
        Write-Log $level $msg
      }
      { $_ -eq 401 -or $_ -eq 403 } {
        Write-Log 'ERROR' "Portal rejected the station (HTTP $($res.Status)): check stationCode, apiKey and that the station is active. $($res.Body)"
        return 2
      }
      0 {
        Write-Log 'ERROR' "Portal unreachable: $($res.Body)"
        return 3
      }
      default {
        Write-Log 'ERROR' "Portal answered HTTP $($res.Status): $($res.Body)"
        return 1
      }
    }
  }
  return 0
}

function Get-Fingerprint([string]$Text) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text))
    return ([BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

# ---------------------------------------------------------------------------------------------
# Modes
# ---------------------------------------------------------------------------------------------

function Invoke-Check($Cfg, [string]$ConnectionString) {
  $code = 0
  try {
    $t = Invoke-Sql $ConnectionString "SELECT COUNT(*) AS n, MAX(Date_Time) AS last_time FROM [$($Cfg.Table)] WITH (NOLOCK) WHERE Date_Time > DATEADD(day, -1, GETDATE())" @{}
    $row = $t.Rows[0]
    $lastTime = if ($row['last_time'] -is [DBNull]) { 'none' } else { Format-Short ([datetime]$row['last_time']) }
    Write-Log 'INFO' ("Database {0}/{1}, table {2}: {3} rows in the last 24 h, last {4}" -f $Cfg.SqlServer, $Cfg.Database, $Cfg.Table, $row['n'], $lastTime)
    $names = $null
    if ($Cfg.Table -match '^S0*(\d+)T\d+$') {
      $names = Invoke-Sql $ConnectionString 'SELECT MON_MonitorChanel AS ch, MOT_MonitorName AS name, UNI_UnitsName AS unit FROM viewStationMonitorName WHERE MON_StationSerialCode = @st' @{ '@st' = [int]$Matches[1] }
    }
    foreach ($ch in $Cfg.Channels) {
      $match = if ($names) { @($names.Rows | Where-Object { [int]$_['ch'] -eq $ch.Channel }) } else { @() }
      $envista = if ($match.Count -gt 0) { '{0} ({1})' -f $match[0]['name'], $match[0]['unit'] } else { '?' }
      Write-Log 'INFO' ("Channel {0,2}: Envista {1} -> portal {2} {3}" -f $ch.Channel, $envista, $ch.Pollutant, $ch.Unit)
    }
  } catch {
    Write-Log 'ERROR' "Database: $($_.Exception.Message)"
    $code = 1
  }
  # An empty array is refused by validation (400) only after the key is accepted; a wrong key gives 401.
  $res = Send-Json $Cfg '[]'
  switch ($res.Status) {
    400 { Write-Log 'INFO' "Portal $($Cfg.PortalUrl): station $($Cfg.StationCode) and key accepted" }
    { $_ -eq 401 -or $_ -eq 403 } { Write-Log 'ERROR' "Portal rejected the station or key (HTTP $($res.Status)): $($res.Body)"; $code = 2 }
    0 { Write-Log 'ERROR' "Portal unreachable: $($res.Body)"; $code = 3 }
    default { Write-Log 'WARN' "Portal answered HTTP $($res.Status): $($res.Body)" }
  }
  return $code
}

function Invoke-Run($Cfg) {
  $cs = Get-ConnectionString $Cfg
  if ($Check) { return (Invoke-Check $Cfg $cs) }

  $now = Get-Date
  $completeTo = Get-BucketFloor $now $Cfg.AveragingMin
  $manual = [bool]$Since
  $state = Read-State
  $resync = $false

  if ($manual) {
    $from = Get-BucketFloor (ConvertTo-LocalDate $Since) $Cfg.AveragingMin
    $to = if ($Until) { Get-BucketFloor (ConvertTo-LocalDate $Until) $Cfg.AveragingMin } else { $completeTo }
    if ($to -gt $completeTo) { $to = $completeTo }
  } else {
    $to = $completeTo
    if ($state.LastEnd) {
      $from = $state.LastEnd.AddHours(-$Cfg.OverlapHours)
      $resync = ($null -eq $state.LastResync) -or (($now - $state.LastResync).TotalHours -ge 24)
      if ($resync) {
        $r = $to.AddDays(-$Cfg.ResyncDays)
        if ($r -lt $from) { $from = $r }
      }
    } else {
      $from = $to.AddHours(-$Cfg.LookbackHours)
      $resync = $true
    }
    $from = Get-BucketFloor $from $Cfg.AveragingMin
  }
  if ($from -ge $to) {
    Write-Log 'INFO' ("Nothing to do: period {0} .. {1} is empty" -f (Format-Short $from), (Format-Short $to))
    return 0
  }

  $valid = Get-ValidStatusList $cs
  $chunkDays = if ($manual) { 7 } else { 3650 }
  $mode = if ($DryRun) { 'dry run' } elseif ($manual) { 'period' } elseif ($resync) { 'full re-send' } else { 'update' }
  Write-Log 'INFO' ("Run {0}: intervals ending after {1} up to {2}, {3} min averages" -f $mode, (Format-Short $from), (Format-Short $to), $Cfg.AveragingMin)

  if ($DryRun -and (Test-Path -LiteralPath $DryRunFile)) { Remove-Item -LiteralPath $DryRunFile }
  $sent = 0
  $lastEnd = $null
  $chunkFrom = $from
  while ($chunkFrom -lt $to) {
    $chunkTo = $chunkFrom.AddDays($chunkDays)
    if ($chunkTo -gt $to) { $chunkTo = $to }
    $table = Get-Averages $Cfg $cs $valid $chunkFrom $chunkTo
    $result = ConvertTo-Records $Cfg $table
    $records = $result.Records
    if ($result.LastEnd) { $lastEnd = $result.LastEnd }

    if ($DryRun) {
      $records | ForEach-Object {
        [pscustomobject]@{
          time         = $_.time
          pollutant    = $_.pollutant
          value        = ([double]$_.value).ToString('0.####', $Inv)
          unit         = [string]$_['unit']
          averagingMin = $_.averagingMin
        }
      } | Export-Csv -LiteralPath $DryRunFile -NoTypeInformation -Encoding UTF8 -Append
      Write-Log 'INFO' ("{0} intervals, {1} records (valid minutes needed: {2}) -> {3}" -f $table.Rows.Count, $records.Count, $result.Required, $DryRunFile)
    } elseif ($records.Count -gt 0) {
      if (-not $manual -and -not $resync) {
        $fp = Get-Fingerprint (ConvertTo-Json -InputObject $records.ToArray() -Depth 4 -Compress)
        if ($fp -eq $state.LastHash) {
          Write-Log 'INFO' 'No new data since the last run'
          return 0
        }
        $state.LastHash = $fp
      }
      $code = Send-Records $Cfg $records
      if ($code -ne 0) { return $code }
      $sent += $records.Count
    } else {
      $rows = 0
      foreach ($row in $table.Rows) { $rows += [int]$row['n_rows'] }
      Write-Log 'INFO' ("No complete intervals in {0} .. {1} ({2} source rows)" -f (Format-Short $chunkFrom), (Format-Short $chunkTo), $rows)
    }
    $chunkFrom = $chunkTo
  }

  if (-not $DryRun -and -not $manual) {
    if ($lastEnd) { $state.LastEnd = $lastEnd }
    if ($resync) { $state.LastResync = $now }
    Save-State $state
  }
  if (-not $DryRun) { Write-Log 'INFO' "Done: $sent records sent" }
  return 0
}

# ---------------------------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------------------------

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Newer .NET already negotiates TLS 1.2+.
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\MeteoEnvistaPush')
$owned = $false
try {
  # An abandoned mutex (previous run killed) is acquired anyway: WaitOne throws, the mutex is ours.
  try { $owned = $mutex.WaitOne(0) } catch { $owned = $true }
  if (-not $owned) {
    Write-Log 'WARN' 'Previous run is still working, this run is skipped'
    exit 0
  }
  $cfg = Read-Config $Config
  $exitCode = Invoke-Run $cfg
} catch {
  Write-Log 'ERROR' $_.Exception.Message
  $exitCode = 1
} finally {
  if ($owned) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
exit $exitCode
