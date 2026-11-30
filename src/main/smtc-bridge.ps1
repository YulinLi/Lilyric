# Persistent Windows SMTC (System Media Transport Controls) bridge
# with built-in UI Automation fallback for Apple Music Windows App timeline reporting.
# Emits one UTF-8 JSON line per poll tick to stdout.
param(
    [int]$IntervalMs = 350
)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$uiaAvailable = $false
try {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $uiaAvailable = $true
} catch {
    $uiaAvailable = $false
}

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRt {
    param($WinRtTask, $ResultType)
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(3000) | Out-Null
    if ($netTask.IsCompleted -and -not $netTask.IsFaulted) {
        return $netTask.Result
    }
    return $null
}

# Cached Apple Music UIA elements to avoid walking the full UI tree on every tick
$script:appleSlider = $null
$script:appleElapsedText = $null
$script:appleRemainingText = $null
$script:appleUiaLastScanMs = 0

function Parse-MmSsToMs {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return -1 }
    $clean = $Text.Trim() -replace '^[−\-–]', ''
    if ($clean -match '^(\d{1,2}):(\d{2})$') {
        return (([int]$Matches[1]) * 60 + ([int]$Matches[2])) * 1000
    }
    if ($clean -match '^(\d{1,2}):(\d{2}):(\d{2})$') {
        return (([int]$Matches[1]) * 3600 + ([int]$Matches[2]) * 60 + ([int]$Matches[3])) * 1000
    }
    return -1
}

function Try-GetAppleMusicUiaTimeline {
    param([long]$NowMs)
    if (-not $uiaAvailable) { return $null }

    try {
        # 1. Fast path: cached LCD elapsed/remaining text pair
        if ($null -ne $script:appleElapsedText) {
            try {
                $elMs = Parse-MmSsToMs ([string]$script:appleElapsedText.Current.Name)
                if ($elMs -ge 0) {
                    $durMs = 0
                    if ($null -ne $script:appleRemainingText) {
                        $remText = [string]$script:appleRemainingText.Current.Name
                        $remMs = Parse-MmSsToMs $remText
                        if ($remMs -ge 0) {
                            $durMs = if ($remText.Trim() -match '^[−\-–]') { $elMs + $remMs } else { $remMs }
                        }
                    }
                    return @{ positionMs = $elMs; durationMs = $durMs }
                }
            } catch {
                $script:appleElapsedText = $null
                $script:appleRemainingText = $null
            }
        }

        # 2. Fast path: cached playback slider
        if ($null -ne $script:appleSlider) {
            try {
                $patternObj = $null
                if ($script:appleSlider.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$patternObj)) {
                    $rv = [System.Windows.Automation.RangeValuePattern]$patternObj
                    $maxVal = [double]$rv.Current.Maximum
                    $curVal = [double]$rv.Current.Value
                    if ($maxVal -gt 1) {
                        $scale = if ($maxVal -gt 10000) { 1 } else { 1000 }
                        return @{
                            positionMs = [math]::Round($curVal * $scale)
                            durationMs = [math]::Round($maxVal * $scale)
                        }
                    }
                }
            } catch {
                $script:appleSlider = $null
            }
        }

        # Rescan UI tree at most once every 3 seconds
        if (($NowMs - $script:appleUiaLastScanMs) -lt 3000) {
            return $null
        }
        $script:appleUiaLastScanMs = $NowMs

        $proc = Get-Process -Name 'AppleMusic' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
        if ($null -eq $proc) { return $null }

        $root = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
        if ($null -eq $root) { return $null }

        # Scan Sliders first
        $sliderCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Slider
        )
        $sliders = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $sliderCond)
        foreach ($sl in $sliders) {
            try {
                $aid = [string]$sl.Current.AutomationId
                $name = [string]$sl.Current.Name
                $patternObj = $null
                if (-not $sl.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$patternObj)) {
                    continue
                }
                $rv = [System.Windows.Automation.RangeValuePattern]$patternObj
                $maxVal = [double]$rv.Current.Maximum
                $isVolume = ($aid -match 'volume|vol' -or $name -match 'volume|音量')
                if ($isVolume) { continue }
                if ($aid -match 'scrubber|progress|timeline|lcd|seek' -or $name -match 'seek|progress|time|時間|進度' -or $maxVal -gt 101) {
                    $script:appleSlider = $sl
                    $curVal = [double]$rv.Current.Value
                    $scale = if ($maxVal -gt 10000) { 1 } else { 1000 }
                    return @{
                        positionMs = [math]::Round($curVal * $scale)
                        durationMs = [math]::Round($maxVal * $scale)
                    }
                }
            } catch {}
        }

        # Fallback: scan LCD Text elements matching elapsed ("1:23") & remaining ("-2:45")
        $textCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Text
        )
        $texts = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $textCond)
        $foundElapsed = $null
        $foundRemaining = $null
        foreach ($tx in $texts) {
            try {
                $val = ([string]$tx.Current.Name).Trim()
                $aid = [string]$tx.Current.AutomationId
                if ($aid -match 'CurrentTime|Elapsed' -or ($null -eq $foundElapsed -and $val -match '^\d{1,2}:\d{2}$')) {
                    if ((Parse-MmSsToMs $val) -ge 0) { $foundElapsed = $tx }
                } elseif ($aid -match 'RemainingTime|Duration' -or ($null -eq $foundRemaining -and $val -match '^[−\-–]\d{1,2}:\d{2}$')) {
                    if ((Parse-MmSsToMs $val) -ge 0) { $foundRemaining = $tx }
                }
                if ($null -ne $foundElapsed -and $null -ne $foundRemaining) { break }
            } catch {}
        }
        if ($null -ne $foundElapsed -and $null -ne $foundRemaining) {
            $script:appleElapsedText = $foundElapsed
            $script:appleRemainingText = $foundRemaining
            $elMs = Parse-MmSsToMs ([string]$foundElapsed.Current.Name)
            $remText = [string]$foundRemaining.Current.Name
            $remMs = Parse-MmSsToMs $remText
            $durMs = if ($remText.Trim() -match '^[−\-–]') { $elMs + $remMs } else { $remMs }
            return @{ positionMs = $elMs; durationMs = $durMs }
        }
    } catch {
        $script:appleSlider = $null
        $script:appleElapsedText = $null
        $script:appleRemainingText = $null
    }
    return $null
}

[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null

$manager = Await-WinRt ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])

if ($null -eq $manager) {
    $errPayload = @{ error = 'Unable to initialize Windows SMTC SessionManager' } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($errPayload)
    [Console]::Out.Flush()
    exit 1
}

while ($true) {
    try {
        $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $currentSession = $manager.GetCurrentSession()
        $currentAppId = if ($null -ne $currentSession) { $currentSession.SourceAppUserModelId } else { '' }
        $sessions = $manager.GetSessions()
        $items = @()

        foreach ($s in $sessions) {
            try {
                $props = Await-WinRt ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
                $playback = $s.GetPlaybackInfo()
                $timeline = $s.GetTimelineProperties()

                $title = if ($null -ne $props -and $null -ne $props.Title) { [string]$props.Title } else { '' }
                $artist = if ($null -ne $props -and $null -ne $props.Artist) { [string]$props.Artist } else { '' }
                $album = if ($null -ne $props -and $null -ne $props.AlbumTitle) { [string]$props.AlbumTitle } else { '' }
                $status = if ($null -ne $playback) { [string]$playback.PlaybackStatus } else { 'Unknown' }
                $playbackRate = 1.0
                if ($null -ne $playback -and $null -ne $playback.PlaybackRate) {
                    $r = [double]$playback.PlaybackRate
                    if ($r -gt 0.2 -and $r -le 4.0) { $playbackRate = $r }
                }

                $posMs = 0
                $durMs = 0
                $lastUpdatedMs = 0
                $timelineSource = 'smtc'

                if ($null -ne $timeline) {
                    $posMs = [math]::Round($timeline.Position.TotalMilliseconds)
                    $endMs = [math]::Round($timeline.EndTime.TotalMilliseconds)
                    if ($endMs -gt 0) { $durMs = $endMs }
                    if ($timeline.LastUpdatedTime.Year -ge 2000) {
                        $lastUpdatedMs = $timeline.LastUpdatedTime.ToUnixTimeMilliseconds()
                    }
                }

                $appId = [string]$s.SourceAppUserModelId

                # Fallback to UI Automation for Apple Music Windows App when SMTC omits timeline
                if ($appId -match 'AppleMusic' -and $durMs -le 0 -and $posMs -le 0) {
                    $uia = Try-GetAppleMusicUiaTimeline -NowMs $nowMs
                    if ($null -ne $uia) {
                        $posMs = $uia.positionMs
                        $durMs = $uia.durationMs
                        $lastUpdatedMs = $nowMs
                        $timelineSource = 'uia'
                    } else {
                        $timelineSource = 'none'
                    }
                }

                $items += @{
                    appId          = $appId
                    isCurrent      = ($appId -eq $currentAppId)
                    title          = $title
                    artist         = $artist
                    album          = $album
                    status         = $status
                    playbackRate   = $playbackRate
                    positionMs     = $posMs
                    durationMs     = $durMs
                    lastUpdatedMs  = $lastUpdatedMs
                    timelineSource = $timelineSource
                }
            } catch {
                # Session may have closed mid-read; skip cleanly.
            }
        }

        $payload = @{
            capturedAtMs = $nowMs
            sessions     = $items
        } | ConvertTo-Json -Depth 4 -Compress

        [Console]::Out.WriteLine($payload)
        [Console]::Out.Flush()
    } catch {
        $errObj = @{
            capturedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            sessions     = @()
            error        = $_.Exception.Message
        } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($errObj)
        [Console]::Out.Flush()
    }

    Start-Sleep -Milliseconds $IntervalMs
}
