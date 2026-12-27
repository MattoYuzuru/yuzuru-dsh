# DeepDive Win32 Native Helper (Static Script, No Dynamic Eval)
# Supports: -Probe, -Bridge, -Computer
param(
  [switch]$Probe,
  [switch]$Bridge,
  [switch]$Computer
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.Drawing -ErrorAction SilentlyContinue
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue
Add-Type -AssemblyName UIAutomationTypes -ErrorAction SilentlyContinue

$nativeCode = @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DeepDiveWin32 {
  public const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
  public const int GWL_EXSTYLE = -20;
  public const int WS_EX_LAYERED = 0x00080000;
  public const int WS_EX_TRANSPARENT = 0x00000020;
  public const int WS_EX_TOOLWINDOW = 0x00000080;
  public const int WS_EX_NOACTIVATE = 0x08000000;
  public const int WS_EX_TOPMOST = 0x00000008;
  public const uint INPUT_MOUSE = 0;
  public const uint INPUT_KEYBOARD = 1;
  public const uint MOUSEEVENTF_MOVE = 0x0001;
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  public const uint KEYEVENTF_UNICODE = 0x0004;
  public const uint KEYEVENTF_KEYUP = 0x0002;

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint dwAffinity);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();

  [DllImport("user32.dll")]
  public static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
}
"@

try {
  Add-Type -TypeDefinition $nativeCode -Language CSharp -ErrorAction SilentlyContinue
  [DeepDiveWin32]::SetProcessDPIAware() | Out-Null
} catch {}

function Get-ForegroundWindowInfo {
  $hwnd = [DeepDiveWin32]::GetForegroundWindow()
  if ($hwnd -eq [IntPtr]::Zero) { return $null }
  $sb = New-Object System.Text.StringBuilder 512
  [void][DeepDiveWin32]::GetWindowText($hwnd, $sb, $sb.Capacity)
  [uint32]$procId = 0
  [void][DeepDiveWin32]::GetWindowThreadProcessId($hwnd, [ref]$procId)
  $procName = ''
  try { $procName = (Get-Process -Id $procId -ErrorAction Stop).ProcessName + '.exe' } catch {}
  $rect = New-Object DeepDiveWin32+RECT
  [void][DeepDiveWin32]::GetWindowRect($hwnd, [ref]$rect)
  return @{ hwnd = $hwnd; pid = $procId; app = $procName; title = $sb.ToString(); rect = $rect }
}

function Find-TargetWindow([string]$bundleId) {
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
  $target = $procs | Where-Object {
    ($_.ProcessName + '.exe') -ieq $bundleId -or $_.ProcessName -ieq $bundleId
  } | Select-Object -First 1
  return $target
}

function Capture-RegionAndOcr([int]$x, [int]$y, [int]$w, [int]$h) {
  $rows = @()
  $lines = @()
  try {
    $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    $g.Dispose()
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Bmp)
    $bmp.Dispose()
    $bytes = $ms.ToArray()
    $ms.Dispose()
    # WinRT Windows.Media.Ocr decoding when available
    $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    $writer = New-Object Windows.Storage.Streams.DataWriter($ras)
    $writer.WriteBytes($bytes)
    [void]$writer.StoreAsync().GetAwaiter().GetResult()
    [void]$ras.Seek(0)
    $dec = [Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras).GetAwaiter().GetResult()
    $sbmp = $dec.GetSoftwareBitmapAsync().GetAwaiter().GetResult()
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($engine -ne $null) {
      $ocr = $engine.RecognizeAsync($sbmp).GetAwaiter().GetResult()
      foreach ($ln in $ocr.Lines) {
        $txt = [string]$ln.Text
        if (-not [string]::IsNullOrWhiteSpace($txt)) {
          $lines += $txt.Trim()
          $firstWord = $ln.Words | Select-Object -First 1
          $rx = if ($firstWord) { [Math]::Round([double]$firstWord.BoundingRect.X / [Math]::Max(1, $w), 4) } else { 0.5 }
          $ry = if ($firstWord) { [Math]::Round([double]$firstWord.BoundingRect.Y / [Math]::Max(1, $h), 4) } else { 0.5 }
          $rows += @{ x = [Math]::Max(0, [Math]::Min(1, $rx)); y = [Math]::Max(0, [Math]::Min(1, $ry)); text = $txt.Trim() }
        }
      }
    }
    $ras.Dispose()
  } catch {}
  return @{ lines = $lines; rows = $rows; audit = ($lines -join "`n") }
}

function Ensure-OverlayForm($formRef) {
  if ($formRef.Value -ne $null) { return $formRef.Value }
  try {
    $form = New-Object System.Windows.Forms.Form
    $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
    $form.ShowInTaskbar = $false
    $form.TopMost = $true
    $form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
    $form.BackColor = [System.Drawing.Color]::Magenta
    $form.TransparencyKey = [System.Drawing.Color]::Magenta
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $form.Bounds = $bounds
    $form.Add_Shown({
      $ex = [DeepDiveWin32]::GetWindowLong($form.Handle, [DeepDiveWin32]::GWL_EXSTYLE)
      $flags = [DeepDiveWin32]::WS_EX_LAYERED -bor [DeepDiveWin32]::WS_EX_TRANSPARENT -bor [DeepDiveWin32]::WS_EX_TOOLWINDOW -bor [DeepDiveWin32]::WS_EX_NOACTIVATE -bor [DeepDiveWin32]::WS_EX_TOPMOST
      [void][DeepDiveWin32]::SetWindowLong($form.Handle, [DeepDiveWin32]::GWL_EXSTYLE, ($ex -bor $flags))
      [void][DeepDiveWin32]::SetWindowDisplayAffinity($form.Handle, [DeepDiveWin32]::WDA_EXCLUDEFROMCAPTURE)
    })
    $formRef.Value = $form
    return $form
  } catch {
    return $null
  }
}

if ($Probe) {
  $hasForms = ([System.AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.GetName().Name -eq 'System.Windows.Forms' }) -ne $null
  $hasUia = ([System.AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.GetName().Name -eq 'UIAutomationClient' }) -ne $null
  $hasDisplay = [Environment]::UserInteractive -and ([DeepDiveWin32]::GetSystemMetrics(0) -gt 0)
  $hasOcr = $false
  try {
    $ocrType = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]
    $hasOcr = $ocrType -ne $null
  } catch {}
  $out = @{
    ok = $true
    powershell = $true
    winforms = $hasForms
    uia = $hasUia
    display = $hasDisplay
    ocr = $hasOcr
    capture = $hasDisplay
    overlay = ($hasForms -and $hasDisplay)
  } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($out)
  exit 0
}

if ($Computer) {
  $raw = [Console]::In.ReadToEnd()
  $req = $raw | ConvertFrom-Json
  $op = [string]$req.operation
  if ($op -eq 'inspect') {
    $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | ForEach-Object { $_.ProcessName + '.exe' } | Select-Object -Unique | Sort-Object
    [Console]::Out.WriteLine((@{ ok = $true; accessibility = $true; apps = @($procs) } | ConvertTo-Json -Compress))
    exit 0
  }
  $bundle = [string]$req.bundleId
  $target = Find-TargetWindow $bundle
  if ($target -eq $null) {
    [Console]::Out.WriteLine((@{ ok = $false; code = 'APP_NOT_UNIQUE_OR_CLOSED' } | ConvertTo-Json -Compress))
    exit 0
  }
  if ($op -eq 'focus') {
    $focused = [DeepDiveWin32]::SetForegroundWindow($target.MainWindowHandle)
    [Console]::Out.WriteLine((@{ ok = [bool]$focused; code = $(if ($focused) { $null } else { 'FOCUS_FAILED' }) } | ConvertTo-Json -Compress))
    exit 0
  }
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($target.MainWindowHandle)
    if ($root -eq $null) {
      [Console]::Out.WriteLine((@{ ok = $false; code = 'WINDOW_REQUIRED' } | ConvertTo-Json -Compress))
      exit 0
    }
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    $buttons = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    if ($op -eq 'controls') {
      $names = @()
      foreach ($b in $buttons) {
        $nm = [string]$b.Current.Name
        if (-not [string]::IsNullOrWhiteSpace($nm) -and $nm.Length -le 80 -and $b.Current.IsEnabled) {
          $names += $nm
          if ($names.Count -ge 60) { break }
        }
      }
      [Console]::Out.WriteLine((@{ ok = $true; buttons = @($names) } | ConvertTo-Json -Compress))
      exit 0
    }
    if ($op -eq 'press') {
      $label = [string]$req.label
      $matches = @()
      foreach ($b in $buttons) {
        if ($b.Current.Name -eq $label -and $b.Current.IsEnabled) { $matches += $b }
      }
      if ($matches.Count -ne 1) {
        [Console]::Out.WriteLine((@{ ok = $false; code = 'BUTTON_CHANGED' } | ConvertTo-Json -Compress))
        exit 0
      }
      $pattern = $null
      if ($matches[0].TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
        [Console]::Out.WriteLine((@{ ok = $true } | ConvertTo-Json -Compress))
      } else {
        # Fallback to SendInput click at element bounding center
        $r = $matches[0].Current.BoundingRectangle
        $cx = [int](($r.Left + $r.Right) / 2)
        $cy = [int](($r.Top + $r.Bottom) / 2)
        $sw = [Math]::Max(1, [DeepDiveWin32]::GetSystemMetrics(0))
        $sh = [Math]::Max(1, [DeepDiveWin32]::GetSystemMetrics(1))
        $ax = [int](($cx * 65535) / $sw)
        $ay = [int](($cy * 65535) / $sh)
        $inputs = New-Object 'DeepDiveWin32+INPUT[]' 3
        $inputs[0].type = [DeepDiveWin32]::INPUT_MOUSE; $inputs[0].u.mi.dx = $ax; $inputs[0].u.mi.dy = $ay; $inputs[0].u.mi.dwFlags = [DeepDiveWin32]::MOUSEEVENTF_MOVE -bor [DeepDiveWin32]::MOUSEEVENTF_ABSOLUTE
        $inputs[1].type = [DeepDiveWin32]::INPUT_MOUSE; $inputs[1].u.mi.dwFlags = [DeepDiveWin32]::MOUSEEVENTF_LEFTDOWN
        $inputs[2].type = [DeepDiveWin32]::INPUT_MOUSE; $inputs[2].u.mi.dwFlags = [DeepDiveWin32]::MOUSEEVENTF_LEFTUP
        $sent = [DeepDiveWin32]::SendInput(3, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf([type][DeepDiveWin32+INPUT]))
        [Console]::Out.WriteLine((@{ ok = ($sent -eq 3); code = $(if ($sent -eq 3) { $null } else { 'PRESS_UNCONFIRMED' }) } | ConvertTo-Json -Compress))
      }
      exit 0
    }
  } catch {
    [Console]::Out.WriteLine((@{ ok = $false; code = 'ACCESSIBILITY_REQUIRED' } | ConvertTo-Json -Compress))
    exit 0
  }
  [Console]::Out.WriteLine((@{ ok = $false; code = 'UNSUPPORTED_OPERATION' } | ConvertTo-Json -Compress))
  exit 0
}

if ($Bridge) {
  [Console]::Out.WriteLine((@{ kind = 'ready'; protocol = 1; platform = 'win32' } | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  $overlayRef = [ref]$null
  $primitives = @()
  $clickThrough = $true
  while (($line = [Console]::In.ReadLine()) -ne $null) {
    if ($line.Length -gt 262144 -or [string]::IsNullOrWhiteSpace($line)) { continue }
    try {
      $msg = $line | ConvertFrom-Json
      $cmd = [string]$msg.cmd
      if ($cmd -eq 'quit' -or $cmd -eq 'close') { break }
      if ($cmd -eq 'configure') {
        [Console]::Out.WriteLine((@{ kind = 'state'; phase = 'idle'; source = '' } | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
      } elseif ($cmd -eq 'window' -or $cmd -eq 'snapshot' -or $cmd -eq 'call') {
        $fg = Get-ForegroundWindowInfo
        $source = $cmd
        [Console]::Out.WriteLine((@{ kind = 'state'; phase = 'picking'; source = $source } | ConvertTo-Json -Compress))
        [Console]::Out.WriteLine((@{ kind = 'state'; phase = 'recording'; source = $source; app = $(if ($fg) { $fg.app } else { 'Desktop' }) } | ConvertTo-Json -Compress))
        if ($cmd -eq 'snapshot' -and $fg) {
          $w = [Math]::Max(1, $fg.rect.Right - $fg.rect.Left)
          $h = [Math]::Max(1, $fg.rect.Bottom - $fg.rect.Top)
          $ocr = Capture-RegionAndOcr $fg.rect.Left $fg.rect.Top $w $h
          [Console]::Out.WriteLine((@{ kind = 'frame'; marked = $true; atMs = 0; app = $fg.app; labels = @($ocr.lines | Select-Object -First 36) } | ConvertTo-Json -Compress))
          [Console]::Out.WriteLine((@{ kind = 'state'; phase = 'review'; source = 'snapshot' } | ConvertTo-Json -Compress))
        }
        [Console]::Out.Flush()
      } elseif ($cmd -eq 'read') {
        $fg = Get-ForegroundWindowInfo
        $reqId = [string]$msg.request
        if ($fg) {
          $w = [Math]::Max(1, $fg.rect.Right - $fg.rect.Left)
          $h = [Math]::Max(1, $fg.rect.Bottom - $fg.rect.Top)
          $ocr = Capture-RegionAndOcr $fg.rect.Left $fg.rect.Top $w $h
          [Console]::Out.WriteLine((@{ kind = 'reading'; request = $reqId; audit = $ocr.audit; rows = @($ocr.rows) } | ConvertTo-Json -Compress))
        } else {
          [Console]::Out.WriteLine((@{ kind = 'reading'; request = $reqId; audit = ''; rows = @() } | ConvertTo-Json -Compress))
        }
        [Console]::Out.Flush()
      } elseif ($cmd -eq 'overlay.configure') {
        if ($msg.clickThrough -ne $null) { $clickThrough = [bool]$msg.clickThrough }
        $form = Ensure-OverlayForm $overlayRef
        if ($form -ne $null -and $form.IsHandleCreated) {
          $ex = [DeepDiveWin32]::GetWindowLong($form.Handle, [DeepDiveWin32]::GWL_EXSTYLE)
          if ($clickThrough) { $ex = $ex -bor [DeepDiveWin32]::WS_EX_TRANSPARENT } else { $ex = $ex -band (-bnot [DeepDiveWin32]::WS_EX_TRANSPARENT) }
          [void][DeepDiveWin32]::SetWindowLong($form.Handle, [DeepDiveWin32]::GWL_EXSTYLE, $ex)
        }
      } elseif ($cmd -eq 'overlay.render') {
        $primitives = @($msg.primitives)
        if ($primitives.Count -gt 0) {
          $form = Ensure-OverlayForm $overlayRef
          if ($form -ne $null) {
            if (-not $form.Visible) { $form.Show() }
            $form.Invalidate()
          }
        } elseif ($overlayRef.Value -ne $null) {
          $overlayRef.Value.Hide()
        }
        [Console]::Out.WriteLine((@{ kind = 'overlay.ack'; count = $primitives.Count } | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
      } elseif ($cmd -eq 'stop' -or $cmd -eq 'discard') {
        [Console]::Out.WriteLine((@{ kind = 'state'; phase = 'idle'; source = ''; reason = 'stopped' } | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
      }
    } catch {}
  }
  if ($overlayRef.Value -ne $null) { try { $overlayRef.Value.Close() } catch {} }
}
