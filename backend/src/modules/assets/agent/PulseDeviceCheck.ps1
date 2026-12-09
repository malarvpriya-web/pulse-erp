<#
.SYNOPSIS
  Pulse device check: registers a company laptop/desktop with Pulse and shows
  what is installed, what is missing and what is not allowed.

.DESCRIPTION
  Run this ONCE, as Administrator, while setting up a machine for an employee:

    powershell -ExecutionPolicy Bypass -File .\PulseDeviceCheck.ps1 `
        -Server "https://your-pulse-server/api" -EnrollmentKey "pdk_xxxx"

  It will:
    1. Read hardware (make, model, serial, CPU, RAM, disk), Windows version,
       installed programs and security settings (antivirus, firewall,
       BitLocker, Windows updates, local administrators).
    2. Send them to Pulse, which compares them with the company's
       Required / Not allowed software list.
    3. Print what is missing and what must be removed.
    4. Apply the company controls set in Pulse (Controls tab):
         - USB pen drives / external disks / phones: blocked, read-only or allowed
           (IT can unlock one PC for a few hours from Pulse)
         - map the NAS share as a drive letter for every user
         - move Desktop and Documents onto the NAS (existing files are COPIED,
           never moved or deleted)
         - install the company remote access agent (MeshCentral) so IT can
           view and control the screen from Pulse
    5. Schedule a daily re-check and a 15-minute policy check (as SYSTEM).
    6. Keep itself up to date: when Pulse has a newer version of this script,
       it downloads it, checks its fingerprint and replaces its own copy.

  It does NOT read files, e-mails, browsing history or keystrokes.

  Options:
    -InstallMissing   Install missing programs that have a winget ID in Pulse.
    -NoSchedule       Do not create the scheduled tasks.
    -CheckIn          Used by the daily task (reads the saved device token).
    -Policy           Used by the 15-minute task: fetch and apply the controls.
    -Uninstall        Remove the tasks, controls, remote agent and saved settings.
#>
[CmdletBinding()]
param(
  [string]$Server,
  [string]$EnrollmentKey,
  [switch]$InstallMissing,
  [switch]$NoSchedule,
  [switch]$CheckIn,
  [switch]$Policy,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$AgentVersion = '1.2.0'
$Home_   = Join-Path $env:ProgramData 'PulseDeviceCheck'
$Config  = Join-Path $Home_ 'config.json'
$LogFile = Join-Path $Home_ 'last-report.txt'
$UserDir = Join-Path $env:ProgramData 'PulseDeviceCheck-User'
$TaskName = 'Pulse Device Check'
$PolicyTask = 'Pulse Device Policy'
$UserTask = 'Pulse NAS Folders'
$UsbPolicyKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\RemovableStorageDevices'
$UsbStorKey = 'HKLM:\SYSTEM\CurrentControlSet\Services\USBSTOR'
# Removable disks, CD/DVD, phones and cameras (WPD, two classes).
$UsbClasses = @('{53f5630d-b6bf-11d0-94f2-00a0c91efb8b}', '{53f56308-b6bf-11d0-94f2-00a0c91efb8b}',
                '{6AC27878-A6FA-4155-BA85-F98F491D4F33}', '{F33FDC04-D1AC-4E8E-9A30-19BBD4B108AE}')
$MeshExe = Join-Path $env:ProgramFiles 'Mesh Agent\MeshAgent.exe'

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Test-Admin {
  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Try-Get([scriptblock]$Block, $Default = $null) {
  try { $v = & $Block; if ($null -eq $v) { return $Default } return $v } catch { return $Default }
}
function Write-Line([string]$Text, [string]$Color = 'Gray') { Write-Host $Text -ForegroundColor $Color }

# -----------------------------------------------------------------------------
# Uninstall
# -----------------------------------------------------------------------------
if ($Uninstall) {
  if (-not (Test-Admin)) { Write-Line 'Run PowerShell as Administrator.' Red; exit 1 }
  foreach ($t in @($TaskName, $PolicyTask, $UserTask)) { Try-Get { Unregister-ScheduledTask -TaskName $t -Confirm:$false } | Out-Null }
  # Give USB back and remove the remote agent. Desktop/Documents stay where
  # they are (on the NAS) so nobody loses access to their files.
  Try-Get { Remove-ItemProperty -Path $UsbPolicyKey -Name 'Deny_All' -ErrorAction Stop } | Out-Null
  foreach ($c in $UsbClasses) { Try-Get { Remove-Item -Path (Join-Path $UsbPolicyKey $c) -Recurse -Force -ErrorAction Stop } | Out-Null }
  Try-Get { Set-ItemProperty -Path $UsbStorKey -Name 'Start' -Value 3 -Type DWord } | Out-Null
  if (Test-Path $MeshExe) { Try-Get { & $MeshExe -fulluninstall | Out-Null } | Out-Null }
  foreach ($d in @($Home_, $UserDir)) { if (Test-Path $d) { Remove-Item $d -Recurse -Force } }
  Write-Line 'Pulse device check, USB lock and remote agent removed from this machine. (Retire the device in Pulse as well.)' Green
  exit 0
}

if (-not (Test-Admin)) {
  Write-Line 'Please run PowerShell as Administrator (right-click > Run as administrator).' Red
  exit 1
}

# -----------------------------------------------------------------------------
# Collect
# -----------------------------------------------------------------------------
function Get-InstalledSoftware {
  $paths = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  # Per-user installs (Zoom, Teams, VS Code user setup ...) for every loaded profile.
  foreach ($sid in (Try-Get { Get-ChildItem Registry::HKEY_USERS -ErrorAction Stop | Where-Object { $_.PSChildName -match '^S-1-5-21-[\d-]+$' } } @())) {
    $paths += "Registry::HKEY_USERS\$($sid.PSChildName)\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
  }
  $list = foreach ($p in $paths) {
    Get-ItemProperty -Path $p -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -and $_.SystemComponent -ne 1 -and -not $_.ParentKeyName -and $_.ReleaseType -notmatch 'Update|Hotfix' } |
      ForEach-Object {
        $d = $null
        if ($_.InstallDate -match '^\d{8}$') { $d = '{0}-{1}-{2}' -f $_.InstallDate.Substring(0,4), $_.InstallDate.Substring(4,2), $_.InstallDate.Substring(6,2) }
        [pscustomobject]@{
          name = [string]$_.DisplayName
          version = [string]$_.DisplayVersion
          publisher = [string]$_.Publisher
          install_date = $d
        }
      }
  }
  return @($list | Sort-Object name, version -Unique)
}

function Get-AntivirusState {
  # Security Center knows third-party antivirus too (workstations only).
  $products = Try-Get { Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop } @()
  foreach ($p in $products) {
    $state = [int]$p.productState
    $on = ((($state -shr 12) -band 0xF) -eq 1)
    if ($on) {
      return @{ on = $true; name = [string]$p.displayName; updated = ((($state -shr 4) -band 0xF) -eq 0) }
    }
  }
  $mp = Try-Get { Get-MpComputerStatus -ErrorAction Stop }
  if ($mp) {
    $fresh = $null
    if ($mp.AntivirusSignatureLastUpdated) { $fresh = ((Get-Date) - $mp.AntivirusSignatureLastUpdated).TotalDays -le 7 }
    return @{ on = [bool]$mp.AntivirusEnabled; name = 'Microsoft Defender'; updated = $fresh }
  }
  if ($products.Count -gt 0) { return @{ on = $false; name = [string]$products[0].displayName; updated = $null } }
  return @{ on = $null; name = $null; updated = $null }
}

function Get-DeviceUid($serial) {
  $bad = '^(to be filled.*|default string|system serial number|0+|none|n/?a|)$'
  if ($serial -and ($serial.Trim() -notmatch $bad)) { return 'SN-' + $serial.Trim() }
  $guid = Try-Get { (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Cryptography' -Name MachineGuid).MachineGuid }
  return 'MG-' + $guid
}

function Get-DeviceInfo {
  $cs   = Get-CimInstance Win32_ComputerSystem
  $bios = Get-CimInstance Win32_BIOS
  $os   = Get-CimInstance Win32_OperatingSystem
  $cpu  = @(Get-CimInstance Win32_Processor)[0]
  $sysDrive = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$($env:SystemDrive)'"
  $chassis  = Try-Get { @((Get-CimInstance Win32_SystemEnclosure).ChassisTypes) } @()
  $isLaptop = ($cs.PCSystemType -eq 2) -or (@($chassis | Where-Object { $_ -in 8,9,10,11,12,14,18,21,30,31,32 }).Count -gt 0)

  $ip = Try-Get {
    $route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop | Sort-Object RouteMetric | Select-Object -First 1
    (Get-NetIPAddress -InterfaceIndex $route.ifIndex -AddressFamily IPv4 -ErrorAction Stop | Select-Object -First 1).IPAddress
  }
  $macs = Try-Get { @(Get-NetAdapter -Physical -ErrorAction Stop | Where-Object { $_.MacAddress } | ForEach-Object { "$($_.Name): $($_.MacAddress)" }) } @()

  $bitlocker = Try-Get {
    $v = Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction Stop
    [string]$v.ProtectionStatus -eq 'On'
  }
  if ($null -eq $bitlocker) {
    # Windows Home (Device Encryption) has no BitLocker cmdlets; WMI still answers.
    $bitlocker = Try-Get {
      $ev = Get-CimInstance -Namespace root/cimv2/Security/MicrosoftVolumeEncryption -ClassName Win32_EncryptableVolume -Filter "DriveLetter='$($env:SystemDrive)'" -ErrorAction Stop
      if ($ev) { [int]$ev.ProtectionStatus -eq 1 } else { $null }
    }
  }
  $fw = Try-Get {
    $profiles = @(Get-NetFirewallProfile -ErrorAction Stop)
    (@($profiles | Where-Object { -not $_.Enabled }).Count -eq 0)
  }
  $lastUpdate = Try-Get {
    $h = Get-HotFix -ErrorAction Stop | Where-Object { $_.InstalledOn } | Sort-Object InstalledOn -Descending | Select-Object -First 1
    $h.InstalledOn.ToString('yyyy-MM-dd')
  }
  $reboot = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') -or
            (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')
  $admins = Try-Get { @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { [string]$_.Name }) } @()
  if ($admins.Count -eq 0) {
    $admins = Try-Get { @(net localgroup Administrators | Select-Object -Skip 6 | Where-Object { $_ -and $_ -notmatch 'command completed' }) } @()
  }
  $av = Get-AntivirusState

  return [ordered]@{
    # The DNS host name keeps its case ("Malar", not "MALAR"): it is the name the
    # remote agent reports, and Pulse opens a screen by matching it exactly.
    hostname        = $($h = [Net.Dns]::GetHostName(); if ($h) { $h } else { $env:COMPUTERNAME })
    device_type     = $(if ($isLaptop) { 'Laptop' } else { 'Desktop' })
    manufacturer    = [string]$cs.Manufacturer
    model           = [string]$cs.Model
    serial_number   = [string]$bios.SerialNumber
    bios_version    = [string]$bios.SMBIOSBIOSVersion
    os_name         = [string]$os.Caption
    os_version      = [string]$os.Version
    os_build        = [string]$os.BuildNumber
    os_install_date = $(if ($os.InstallDate) { $os.InstallDate.ToString('yyyy-MM-dd') } else { $null })
    cpu             = ([string]$cpu.Name).Trim()
    cpu_cores       = [int]$cpu.NumberOfCores
    ram_gb          = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
    disk_total_gb   = $(if ($sysDrive) { [math]::Round($sysDrive.Size / 1GB, 1) } else { $null })
    disk_free_gb    = $(if ($sysDrive) { [math]::Round($sysDrive.FreeSpace / 1GB, 1) } else { $null })
    ip_address      = $ip
    mac_addresses   = [object[]]$macs
    logged_in_user  = [string]$cs.UserName
    domain_or_workgroup = $(if ($cs.PartOfDomain) { [string]$cs.Domain } else { "Workgroup: $($cs.Workgroup)" })
    bitlocker_on    = $bitlocker
    antivirus_on    = $av.on
    antivirus_name  = $av.name
    antivirus_updated = $av.updated
    firewall_on     = $fw
    last_os_update  = $lastUpdate
    pending_reboot  = [bool]$reboot
    local_admins    = [object[]]$admins
    agent_version   = $AgentVersion
  }
}

function Send-Report([string]$Url, [hashtable]$Headers, $Body) {
  $json  = $Body | ConvertTo-Json -Depth 6 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  return Invoke-RestMethod -Method Post -Uri $Url -Headers $Headers -Body $bytes -ContentType 'application/json; charset=utf-8' -TimeoutSec 60
}

function Read-ErrorMessage($err) {
  try {
    if ($err.ErrorDetails -and $err.ErrorDetails.Message) {
      $j = $err.ErrorDetails.Message | ConvertFrom-Json
      if ($j.message) { return $j.message }
    }
    $r = $err.Exception.Response
    if ($r) {
      $s = New-Object IO.StreamReader($r.GetResponseStream())
      $j = $s.ReadToEnd() | ConvertFrom-Json
      if ($j.message) { return "$($j.message) (HTTP $([int]$r.StatusCode))" }
    }
  } catch { }
  return $err.Exception.Message
}

# -----------------------------------------------------------------------------
# Report on screen
# -----------------------------------------------------------------------------
function Show-Result($dev, $software, $res) {
  $okc = 'Green'; $bad = 'Red'; $warn = 'Yellow'
  $lines = New-Object System.Collections.Generic.List[string]
  function Out-Both([string]$t, [string]$c = 'Gray') { Write-Line $t $c; $lines.Add($t) }

  Out-Both ''
  Out-Both '==================== PULSE DEVICE CHECK ====================' Cyan
  Out-Both ("Computer   : {0}  ({1})" -f $dev.hostname, $dev.device_type)
  Out-Both ("Make/Model : {0} {1}" -f $dev.manufacturer, $dev.model)
  Out-Both ("Serial No. : {0}" -f $dev.serial_number)
  Out-Both ("Windows    : {0}  build {1}" -f $dev.os_name, $dev.os_build)
  Out-Both ("CPU / RAM  : {0}  /  {1} GB" -f $dev.cpu, $dev.ram_gb)
  Out-Both ("Disk {0}    : {1} GB free of {2} GB" -f $env:SystemDrive, $dev.disk_free_gb, $dev.disk_total_gb)
  Out-Both ("Programs   : {0} installed" -f $software.Count)
  Out-Both ''
  Out-Both '--- Security ---' Cyan
  function Flag($label, $value, $okText, $badText) {
    if ($value -eq $true) { Out-Both ("  [OK] {0}: {1}" -f $label, $okText) $okc }
    elseif ($value -eq $false) { Out-Both ("  [X]  {0}: {1}" -f $label, $badText) $bad }
    else { Out-Both ("  [?]  {0}: could not check" -f $label) $warn }
  }
  Flag 'Antivirus' $dev.antivirus_on ("on ({0})" -f $dev.antivirus_name) 'OFF'
  if ($dev.antivirus_on) { Flag 'Antivirus definitions' $dev.antivirus_updated 'up to date' 'OUT OF DATE' }
  Flag 'Firewall' $dev.firewall_on 'on' 'OFF'
  Flag 'BitLocker disk encryption' $dev.bitlocker_on 'on' 'OFF'
  Out-Both ("  Last Windows update: {0}" -f $(if ($dev.last_os_update) { $dev.last_os_update } else { 'unknown' }))
  Out-Both ("  Local administrators: {0}" -f (($dev.local_admins) -join ', '))

  if ($res) {
    Out-Both ''
    Out-Both '--- Needs to be installed ---' Cyan
    if (@($res.missing).Count -eq 0) { Out-Both '  Nothing missing.' $okc }
    foreach ($m in @($res.missing)) {
      $hint = ''
      if ($m.winget_id) { $hint = "   (winget install --id $($m.winget_id) -e)" }
      Out-Both ("  [ ] {0}{1}" -f $m.name, $hint) $bad
    }
    Out-Both ''
    Out-Both '--- Not allowed: remove ---' Cyan
    if (@($res.blocked).Count -eq 0) { Out-Both '  None found.' $okc }
    foreach ($b in @($res.blocked)) { Out-Both ("  [!] {0}" -f $b) $bad }

    $other = @($res.issues | Where-Object { $_.code -notin 'missing','blocked' })
    if ($other.Count) {
      Out-Both ''
      Out-Both '--- Other things to fix ---' Cyan
      foreach ($i in $other) { Out-Both ("  - {0}" -f $i.text) $(if ($i.severity -eq 'high') { $bad } else { $warn }) }
    }
    Out-Both ''
    $label = @{ compliant = 'READY - meets company standard'; attention = 'NEEDS ATTENTION'; non_compliant = 'NOT READY - fix the items above' }[$res.compliance_status]
    $col = @{ compliant = $okc; attention = $warn; non_compliant = $bad }[$res.compliance_status]
    Out-Both ("RESULT: {0}" -f $label) $col
  }
  Out-Both '=============================================================' Cyan
  Out-Both 'This is a company device. Its hardware, programs and security settings are recorded in Pulse.'
  try { $lines | Set-Content -Path $LogFile -Encoding UTF8 } catch { }
}

function Install-Missing($res) {
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if (-not $winget) { Write-Line 'winget is not available on this machine; install the missing programs by hand.' Yellow; return $false }
  $any = $false
  foreach ($m in @($res.missing)) {
    if (-not $m.winget_id) { Write-Line ("  Skipped {0}: no winget ID set in Pulse" -f $m.name) Yellow; continue }
    Write-Line ("  Installing {0} ..." -f $m.name) Cyan
    & winget install --id $m.winget_id -e --silent --accept-package-agreements --accept-source-agreements --disable-interactivity
    if ($LASTEXITCODE -eq 0) { Write-Line '    done' Green; $any = $true } else { Write-Line ("    failed (exit {0})" -f $LASTEXITCODE) Red }
  }
  return $any
}

function Protect-Folder {
  if (-not (Test-Path $Home_)) { New-Item -ItemType Directory -Path $Home_ | Out-Null }
  # Only SYSTEM and Administrators may read the saved device token.
  & icacls $Home_ /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
}

function Register-DailyTask {
  $target = Join-Path $Home_ 'PulseDeviceCheck.ps1'
  if ($PSCommandPath -and ($PSCommandPath -ne $target)) { Copy-Item -Path $PSCommandPath -Destination $target -Force }
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest

  $action  = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$target`" -CheckIn"
  $trigger = @(
    (New-ScheduledTaskTrigger -Daily -At '11:00'),
    (New-ScheduledTaskTrigger -AtStartup)
  )
  $trigger[1].Delay = 'PT10M'
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

  # Every 15 minutes: fetch the controls (USB unlock / lock reaches the PC fast).
  $pAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$target`" -Policy"
  $pTrigger = @(
    (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)),
    (New-ScheduledTaskTrigger -AtStartup)
  )
  $pTrigger[1].Delay = 'PT2M'
  $pSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
  Register-ScheduledTask -TaskName $PolicyTask -Action $pAction -Trigger $pTrigger -Settings $pSettings -Principal $principal -Force | Out-Null
}

# -----------------------------------------------------------------------------
# Company controls
# -----------------------------------------------------------------------------
function Get-UsbState {
  $all = Try-Get { (Get-ItemProperty -Path $UsbPolicyKey -Name 'Deny_All' -ErrorAction Stop).Deny_All }
  $start = Try-Get { (Get-ItemProperty -Path $UsbStorKey -Name 'Start' -ErrorAction Stop).Start }
  if ($all -eq 1 -or $start -eq 4) { return 'blocked' }
  $w = Try-Get { (Get-ItemProperty -Path (Join-Path $UsbPolicyKey $UsbClasses[0]) -Name 'Deny_Write' -ErrorAction Stop).Deny_Write }
  if ($w -eq 1) { return 'readonly' }
  return 'open'
}

function Set-UsbPolicy([string]$Mode) {
  if ((Get-UsbState) -eq $(if ($Mode -eq 'allow') { 'open' } elseif ($Mode -eq 'readonly') { 'readonly' } else { 'blocked' })) { return }
  if (-not (Test-Path $UsbPolicyKey)) { New-Item -Path $UsbPolicyKey -Force | Out-Null }
  if ($Mode -eq 'block') {
    Set-ItemProperty -Path $UsbPolicyKey -Name 'Deny_All' -Value 1 -Type DWord
    Set-ItemProperty -Path $UsbStorKey -Name 'Start' -Value 4 -Type DWord
  } else {
    Try-Get { Remove-ItemProperty -Path $UsbPolicyKey -Name 'Deny_All' -ErrorAction Stop } | Out-Null
    Set-ItemProperty -Path $UsbStorKey -Name 'Start' -Value 3 -Type DWord
    foreach ($c in $UsbClasses) {
      $k = Join-Path $UsbPolicyKey $c
      if ($Mode -eq 'readonly') {
        if (-not (Test-Path $k)) { New-Item -Path $k -Force | Out-Null }
        Set-ItemProperty -Path $k -Name 'Deny_Write' -Value 1 -Type DWord
      } else {
        Try-Get { Remove-Item -Path $k -Recurse -Force -ErrorAction Stop } | Out-Null
      }
    }
  }
  # Make Windows pick the new rule up without a restart.
  Try-Get { & gpupdate /target:computer /force | Out-Null } | Out-Null
}

function Test-NasReachable([string]$Share) {
  if (-not $Share) { return $null }
  $hostName = ($Share.TrimStart('\') -split '\\')[0]
  $c = New-Object Net.Sockets.TcpClient
  try {
    $t = $c.BeginConnect($hostName, 445, $null, $null)
    $ok = $t.AsyncWaitHandle.WaitOne(3000) -and $c.Connected
    return [bool]$ok
  } catch { return $false } finally { $c.Close() }
}

function Get-FoldersOnNas {
  # Desktop of every signed-in user (HKU loaded profiles). $null when nobody is signed in.
  $found = @()
  foreach ($sid in (@(Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^S-1-5-21-[\d-]+$' }))) {
    $v = Try-Get { (Get-ItemProperty "Registry::HKEY_USERS\$($sid.PSChildName)\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders" -Name Desktop -ErrorAction Stop).Desktop }
    if ($v) { $found += ([string]$v).StartsWith('\\') }
  }
  if ($found.Count -eq 0) { return $null }
  return (@($found | Where-Object { -not $_ }).Count -eq 0)
}

function Get-ControlState($Pol) {
  $share = $null
  if ($Pol -and $Pol.nas) { $share = $Pol.nas.share }
  return [ordered]@{
    usb_state       = Get-UsbState
    remote_agent_on = [bool](Try-Get { (Get-Service -Name 'Mesh Agent' -ErrorAction Stop).Status -eq 'Running' } $false)
    folders_on_nas  = Get-FoldersOnNas
    nas_reachable   = Test-NasReachable $share
    agent_version   = $AgentVersion
  }
}

# Pulse sends the current script version and its SHA-256 with every policy
# answer. A different version: download it, check the fingerprint and that it
# parses, then replace the stored copy the scheduled tasks run. The new copy
# takes over from the next run.
function Update-Self($Cfg, $Agent) {
  if (-not $Agent -or -not $Agent.version -or ([string]$Agent.version -eq $AgentVersion)) { return }
  $target = Join-Path $Home_ 'PulseDeviceCheck.ps1'
  $tmp = "$target.new"
  try {
    Invoke-WebRequest -Uri ($Cfg.server.TrimEnd('/') + '/it-devices/agent/script') -OutFile $tmp -UseBasicParsing -TimeoutSec 120
    $hash = (Get-FileHash -Path $tmp -Algorithm SHA256).Hash.ToLower()
    if ($Agent.sha256 -and ($hash -ne ([string]$Agent.sha256).ToLower())) { throw 'fingerprint does not match' }
    $errs = $null
    [void][Management.Automation.Language.Parser]::ParseFile($tmp, [ref]$null, [ref]$errs)
    if ($errs.Count -gt 0) { throw 'downloaded script does not parse' }
    Move-Item -Path $tmp -Destination $target -Force
    "$(Get-Date -Format s)  Updated from $AgentVersion to $($Agent.version)" | Add-Content -Path (Join-Path $Home_ 'updates.log')
  } catch {
    "$(Get-Date -Format s)  Update to $($Agent.version) failed: $($_.Exception.Message)" | Add-Content -Path (Join-Path $Home_ 'errors.log')
    Try-Get { Remove-Item -Path $tmp -Force -ErrorAction Stop } | Out-Null
  }
}

# Runs at every sign-in, as the signed-in user: maps the NAS drive and, if set,
# points Desktop + Documents at the NAS. Existing files are COPIED (robocopy
# /E /XO), never moved or deleted.
$UserScript = @'
$ErrorActionPreference = 'SilentlyContinue'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$p = Get-Content (Join-Path $dir 'user-policy.json') -Raw | ConvertFrom-Json
if (-not $p -or -not $p.share) { exit 0 }
$letter = "$($p.drive_letter):"
if (-not (Test-Path "$letter\")) { & net use $letter $p.share /persistent:yes | Out-Null }
if (-not ($p.redirect -and $p.redirect_root)) { exit 0 }
$root = [Environment]::ExpandEnvironmentVariables([string]$p.redirect_root)
if (-not (Test-Path $root)) { exit 0 }
$usf = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders'
$sf  = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders'
$changed = $false
foreach ($pair in @(@('Desktop', 'Desktop'), @('Personal', 'Documents'))) {
  $target = Join-Path $root $pair[1]
  if (-not (Test-Path $target)) { New-Item -ItemType Directory -Path $target -Force | Out-Null }
  if (-not (Test-Path $target)) { continue }
  $cur = [Environment]::ExpandEnvironmentVariables([string](Get-ItemProperty $usf -Name $pair[0]).($pair[0]))
  if ($cur -and ($cur.TrimEnd('\') -ne $target.TrimEnd('\'))) {
    if (Test-Path $cur) { & robocopy $cur $target /E /XO /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null }
    Set-ItemProperty -Path $usf -Name $pair[0] -Value $target -Type ExpandString
    Set-ItemProperty -Path $sf -Name $pair[0] -Value $target
    $changed = $true
  }
}
if ($changed) { Stop-Process -Name explorer -Force }
'@

function Set-NasPolicy($Nas) {
  if (-not $Nas) {
    Try-Get { Unregister-ScheduledTask -TaskName $UserTask -Confirm:$false } | Out-Null
    return
  }
  if (-not (Test-Path $UserDir)) { New-Item -ItemType Directory -Path $UserDir | Out-Null }
  # Users may read and run; only SYSTEM and Administrators may change.
  & icacls $UserDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
  $json = [ordered]@{ share = $Nas.share; drive_letter = $Nas.drive_letter; redirect = [bool]$Nas.redirect; redirect_root = $Nas.redirect_root } | ConvertTo-Json
  $polFile = Join-Path $UserDir 'user-policy.json'
  $scriptFile = Join-Path $UserDir 'PulseUserFolders.ps1'
  $old = Try-Get { Get-Content $polFile -Raw } ''
  Set-Content -Path $polFile -Value $json -Encoding ASCII
  Set-Content -Path $scriptFile -Value $UserScript -Encoding ASCII
  $exists = [bool](Try-Get { Get-ScheduledTask -TaskName $UserTask -ErrorAction Stop })
  if (-not $exists) {
    $a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scriptFile`""
    $t = New-ScheduledTaskTrigger -AtLogOn
    $t.Delay = 'PT30S'
    $s = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    $pr = New-ScheduledTaskPrincipal -GroupId 'S-1-5-32-545' -RunLevel Limited
    Register-ScheduledTask -TaskName $UserTask -Action $a -Trigger $t -Settings $s -Principal $pr -Force | Out-Null
  }
  # New or changed settings: run it now for whoever is signed in.
  if (-not $exists -or ($old -ne $json)) { Try-Get { Start-ScheduledTask -TaskName $UserTask } | Out-Null }
}

function Install-RemoteAgent([string]$Url) {
  if (-not $Url) { return }
  if (Try-Get { Get-Service -Name 'Mesh Agent' -ErrorAction Stop }) { return }
  $exe = Join-Path $Home_ 'meshagent-setup.exe'
  try {
    Invoke-WebRequest -Uri $Url -OutFile $exe -UseBasicParsing -TimeoutSec 300
    & $exe -fullinstall | Out-Null
    Start-Sleep -Seconds 5
  } catch {
    "$(Get-Date -Format s)  Remote agent install failed: $($_.Exception.Message)" | Add-Content -Path (Join-Path $Home_ 'errors.log')
  } finally {
    Try-Get { Remove-Item $exe -Force -ErrorAction Stop } | Out-Null
  }
}

function Apply-Policy($Pol) {
  if (-not $Pol) { return }
  try { Set-UsbPolicy ([string]$Pol.usb) } catch { "$(Get-Date -Format s)  USB policy failed: $($_.Exception.Message)" | Add-Content -Path (Join-Path $Home_ 'errors.log') }
  try { Set-NasPolicy $Pol.nas } catch { "$(Get-Date -Format s)  NAS policy failed: $($_.Exception.Message)" | Add-Content -Path (Join-Path $Home_ 'errors.log') }
  Install-RemoteAgent ([string]$Pol.remote_agent_url)
}

function Show-Controls($Pol) {
  if (-not $Pol) { return }
  $st = Get-ControlState $Pol
  Write-Line ''
  Write-Line '--- Company controls ---' Cyan
  $usbText = @{ blocked = 'BLOCKED (pen drives, external disks, phones)'; readonly = 'read-only (nothing can be copied out)'; open = 'allowed' }[$st.usb_state]
  Write-Line ("  USB storage : {0}" -f $usbText)
  if ($Pol.usb_unlock_until) { Write-Line ("                unlocked by IT until {0}" -f $Pol.usb_unlock_until) Yellow }
  if ($Pol.nas) {
    Write-Line ("  NAS drive   : {0}: = {1}  ({2})" -f $Pol.nas.drive_letter, $Pol.nas.share, $(if ($st.nas_reachable) { 'reachable' } else { 'NOT reachable from this PC' })) $(if ($st.nas_reachable) { 'Gray' } else { 'Yellow' })
    if ($Pol.nas.redirect) { Write-Line ("  Desktop/Documents -> {0}  (applied at the next sign-in)" -f $Pol.nas.redirect_root) }
  } else { Write-Line '  NAS drive   : not set in Pulse' }
  if ($Pol.remote_agent_url) {
    Write-Line ("  Remote access agent : {0}" -f $(if ($st.remote_agent_on) { 'installed and running' } else { 'NOT running' })) $(if ($st.remote_agent_on) { 'Green' } else { 'Yellow' })
  } else { Write-Line '  Remote access agent : not set in Pulse' }
}

function Send-PolicyState($Cfg, $Pol) {
  return Send-Report ($Cfg.server.TrimEnd('/') + '/it-devices/agent/policy') @{ 'X-Device-Token' = $Cfg.token } @{
    device_uid = $Cfg.device_uid; state = (Get-ControlState $Pol)
  }
}

# -----------------------------------------------------------------------------
# Main
# -----------------------------------------------------------------------------
if ($Policy) {
  if (-not (Test-Path $Config)) { exit 1 }
  $cfg = Get-Content $Config -Raw | ConvertFrom-Json
  try {
    $r = Send-PolicyState $cfg $null
    Apply-Policy $r.policy
    Send-PolicyState $cfg $r.policy | Out-Null
    Update-Self $cfg $r.policy.agent
    exit 0
  } catch {
    "$(Get-Date -Format s)  Policy check failed: $(Read-ErrorMessage $_)" | Add-Content -Path (Join-Path $Home_ 'errors.log')
    exit 1
  }
}

if ($CheckIn) {
  if (-not (Test-Path $Config)) { Write-Line 'Not set up yet. Run the setup with -Server and -EnrollmentKey.' Red; exit 1 }
  $cfg = Get-Content $Config -Raw | ConvertFrom-Json
  $dev = Get-DeviceInfo
  $sw  = Get-InstalledSoftware
  try {
    $res = Send-Report ($cfg.server.TrimEnd('/') + '/it-devices/agent/checkin') @{ 'X-Device-Token' = $cfg.token } @{
      device_uid = $cfg.device_uid; device = $dev; software = [object[]]$sw; state = (Get-ControlState $null)
    }
    Show-Result $dev $sw $res
    Apply-Policy $res.policy
    Try-Get { Send-PolicyState $cfg $res.policy } | Out-Null
    Update-Self $cfg $res.policy.agent
    exit 0
  } catch {
    $msg = Read-ErrorMessage $_
    "$(Get-Date -Format s)  Check-in failed: $msg" | Add-Content -Path (Join-Path $Home_ 'errors.log')
    Write-Line "Check-in failed: $msg" Red
    exit 1
  }
}

# -- First-time setup --------------------------------------------------------
if (-not $Server -or -not $EnrollmentKey) {
  Write-Line 'Usage: .\PulseDeviceCheck.ps1 -Server "https://your-pulse-server/api" -EnrollmentKey "pdk_..."' Yellow
  Write-Line 'Get both from Pulse > Employee Records > Laptops & Desktops > Set up a device.' Yellow
  exit 1
}
$Server = $Server.TrimEnd('/')

Write-Line 'Checking this computer ...' Cyan
$dev = Get-DeviceInfo
$sw  = Get-InstalledSoftware
$uid = Get-DeviceUid $dev.serial_number

try {
  $res = Send-Report "$Server/it-devices/agent/enroll" @{ 'X-Enrollment-Key' = $EnrollmentKey } @{
    device_uid = $uid; device = $dev; software = [object[]]$sw
  }
} catch {
  Show-Result $dev $sw $null
  Write-Line ''
  Write-Line ("Could not register with Pulse: {0}" -f (Read-ErrorMessage $_)) Red
  exit 1
}

Protect-Folder
[ordered]@{ server = $Server; device_uid = $uid; token = $res.device_token; enrolled_at = (Get-Date).ToString('s') } |
  ConvertTo-Json | Set-Content -Path $Config -Encoding UTF8

Show-Result $dev $sw $res

if ($InstallMissing -and @($res.missing).Count -gt 0) {
  Write-Line ''
  Write-Line 'Installing missing programs ...' Cyan
  if (Install-Missing $res) {
    Write-Line 'Re-checking ...' Cyan
    $dev = Get-DeviceInfo
    $sw  = Get-InstalledSoftware
    try {
      $res = Send-Report "$Server/it-devices/agent/checkin" @{ 'X-Device-Token' = $res.device_token } @{
        device_uid = $uid; device = $dev; software = [object[]]$sw
      }
      Show-Result $dev $sw $res
    } catch { Write-Line ("Re-check failed: {0}" -f (Read-ErrorMessage $_)) Red }
  }
}

$cfgNow = Get-Content $Config -Raw | ConvertFrom-Json
if ($res.policy) {
  Write-Line ''
  Write-Line 'Applying company controls (USB, NAS drive, remote access) ...' Cyan
  Apply-Policy $res.policy
  Show-Controls $res.policy
  Try-Get { Send-PolicyState $cfgNow $res.policy } | Out-Null
}

if (-not $NoSchedule) {
  Register-DailyTask
  Write-Line ''
  Write-Line ("Daily re-check scheduled (task '{0}', 11:00 and at start-up)." -f $TaskName) Green
  Write-Line ("Controls are re-applied every 15 minutes (task '{0}')." -f $PolicyTask) Green
}
Write-Line ("Registered in Pulse as device #{0}." -f $res.device_id) Green
