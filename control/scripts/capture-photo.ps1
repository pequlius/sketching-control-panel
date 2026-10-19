<#
  Takes one photo with a webcam / document camera using Windows' built-in
  WinRT MediaCapture API (no extra software needed). Used by the control
  server when a capture button on the MIDI panel is pressed.

    powershell -NoProfile -ExecutionPolicy Bypass -File capture-photo.ps1 -Out <file.jpg> [-Device <name substring>]
    powershell -NoProfile -ExecutionPolicy Bypass -File capture-photo.ps1 -List

  -Device picks the first camera whose name contains the text (case-insensitive);
  without it, or if nothing matches, the first camera is used.
  Prints one JSON line to stdout: {"ok":true,"path":...,"device":...} or
  {"ok":false,"error":...}. Exit code 0 on success, 1 on failure.
#>
param(
  [string]$Out,
  [string]$Device = "",
  [int]$WarmupMs = 800,
  [switch]$List
)

$ErrorActionPreference = "Stop"

function Emit($obj) { [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress)) }

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.Capture.MediaCapture, Windows.Media.Capture, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.MediaProperties.ImageEncodingProperties, Windows.Media.MediaProperties, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.StorageFolder, Windows.Storage, ContentType = WindowsRuntime] | Out-Null

  # PowerShell 5.1 cannot await WinRT operations directly: convert them to .NET tasks
  $asTaskOp = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } |
    Select-Object -First 1
  $asTaskAction = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } |
    Select-Object -First 1
  function AwaitOp($op, [Type]$type) {
    $task = $asTaskOp.MakeGenericMethod($type).Invoke($null, @($op))
    if (-not $task.Wait(15000)) { throw "timed out" }
    $task.Result
  }
  function AwaitAction($action) {
    $task = $asTaskAction.Invoke($null, @($action))
    if (-not $task.Wait(15000)) { throw "timed out" }
  }

  $devices = AwaitOp ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync(
      [Windows.Devices.Enumeration.DeviceClass]::VideoCapture)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
  $devices = @($devices | Where-Object { $_.IsEnabled })

  if ($List) {
    Emit @{ ok = $true; devices = @($devices | ForEach-Object { $_.Name }) }
    exit 0
  }
  if (-not $Out) { throw "missing -Out" }
  if ($devices.Count -eq 0) { throw "no camera found" }

  $chosen = $null
  if ($Device) { $chosen = $devices | Where-Object { $_.Name -like "*$Device*" } | Select-Object -First 1 }
  if (-not $chosen) { $chosen = $devices[0] }

  $settings = New-Object Windows.Media.Capture.MediaCaptureInitializationSettings
  $settings.VideoDeviceId = $chosen.Id
  $settings.StreamingCaptureMode = [Windows.Media.Capture.StreamingCaptureMode]::Video
  $settings.PhotoCaptureSource = [Windows.Media.Capture.PhotoCaptureSource]::Auto

  $capture = New-Object Windows.Media.Capture.MediaCapture
  try {
    AwaitAction ($capture.InitializeAsync($settings))

    # Cameras start at a low default resolution: use the largest one offered.
    # Webcams usually have no separate photo stream, so photos come from the
    # preview/record stream; set the largest size on whichever streams exist.
    $controller = $capture.VideoDeviceController
    foreach ($type in @([Windows.Media.Capture.MediaStreamType]::Photo, [Windows.Media.Capture.MediaStreamType]::VideoRecord, [Windows.Media.Capture.MediaStreamType]::VideoPreview)) {
      try {
        $best = $controller.GetAvailableMediaStreamProperties($type) |
          Where-Object { $_.Width -and $_.Height } |
          Sort-Object { [int64]$_.Width * $_.Height } -Descending |
          Select-Object -First 1
        if ($best) { AwaitAction ($controller.SetMediaStreamPropertiesAsync($type, $best)) }
      } catch { }  # stream type not supported by this camera
    }

    # Give auto exposure and white balance a moment to settle
    Start-Sleep -Milliseconds $WarmupMs

    $outPath = [System.IO.Path]::GetFullPath($Out)
    $folder = AwaitOp ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync([System.IO.Path]::GetDirectoryName($outPath))) ([Windows.Storage.StorageFolder])
    $file = AwaitOp ($folder.CreateFileAsync([System.IO.Path]::GetFileName($outPath),
        [Windows.Storage.CreationCollisionOption]::ReplaceExisting)) ([Windows.Storage.StorageFile])

    AwaitAction ($capture.CapturePhotoToStorageFileAsync(
        [Windows.Media.MediaProperties.ImageEncodingProperties]::CreateJpeg(), $file))
  } finally {
    $capture.Dispose()
  }

  Emit @{ ok = $true; path = $outPath; device = $chosen.Name }
  exit 0
} catch {
  # WinRT errors arrive wrapped (MethodInvocationException > AggregateException >
  # the real error); only the innermost message says what went wrong
  $msg = $_.Exception.GetBaseException().Message
  # 0xC00D3704 / "in use" / "lack of hardware resources": another app (Camera,
  # IPEVO Visualizer, Teams, Zoom) holds the camera
  Emit @{ ok = $false; error = $msg.Trim() }
  exit 1
}
