<#
  Oakland printer spike, part 2: does the VEEDA R7S accept ESC/POS sent RAW through Windows?

  The printer has no COM port (it's a USB printer-class device), so Chrome can't reach it directly.
  This script sends raw ESC/POS bytes through the Windows print queue, the same path a Tauri
  desktop till would use. Installs nothing, changes no settings.

  Run on the till laptop, in PowerShell, from this folder:
    powershell -ExecutionPolicy Bypass -File .\raw-print-test.ps1
  Options:
    -Printer "VEEDA R7S"   which Windows printer to use (default: VEEDA R7S)
    -Only text|ticket      run just one of the two prints
    -DryRun                build the bytes and save them to a file instead of printing
#>
param(
  [string]$Printer = "VEEDA R7S",
  [ValidateSet("all", "text", "ticket")][string]$Only = "all",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class RawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }

  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool ClosePrinter(IntPtr handle);
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int StartDocPrinter(IntPtr handle, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFO info);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndDocPrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool StartPagePrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndPagePrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool WritePrinter(IntPtr handle, byte[] bytes, int count, out int written);

  public static int Send(string printer, string docName, byte[] data) {
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenPrinter failed for '" + printer + "'");
    try {
      var info = new DOCINFO { pDocName = docName, pDataType = "RAW" };
      if (StartDocPrinter(h, 1, info) == 0) throw new Win32Exception(Marshal.GetLastWin32Error(), "StartDocPrinter failed");
      try {
        if (!StartPagePrinter(h)) throw new Win32Exception(Marshal.GetLastWin32Error(), "StartPagePrinter failed");
        int written;
        if (!WritePrinter(h, data, data.Length, out written)) throw new Win32Exception(Marshal.GetLastWin32Error(), "WritePrinter failed");
        EndPagePrinter(h);
        return written;
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
  }
}
"@

# ---------- ESC/POS helpers ----------
$ESC = 0x1B; $GS = 0x1D; $LF = 0x0A
function Txt([string]$s) { [System.Text.Encoding]::ASCII.GetBytes($s) }
function Join-Bytes { param([object[]]$Parts) $out = New-Object System.Collections.Generic.List[byte]; foreach ($p in $Parts) { foreach ($b in $p) { $out.Add([byte]$b) } }; ,$out.ToArray() }
$INIT    = @($ESC, 0x40)
$CENTER  = @($ESC, 0x61, 1)
$LEFT    = @($ESC, 0x61, 0)
$BOLD    = @($ESC, 0x45, 1)
$NOBOLD  = @($ESC, 0x45, 0)
$BIG     = @($GS, 0x21, 0x11)   # double width + height
$NORMAL  = @($GS, 0x21, 0x00)
$FEED4   = @($ESC, 0x64, 4)
$CUT     = @($GS, 0x56, 0x42, 0x00)  # feed and partial cut

$line = "-" * 48 + "`n"   # 80 mm paper, 72 mm printable at 203 dpi = 48 characters

$textTest = Join-Bytes @(
  $INIT, $CENTER, $BOLD, (Txt "OAKLAND RAW TEST`n"), $NOBOLD,
  (Txt "If this line is clean, ESC/POS works`n"),
  (Txt "0123456789 abc ABC`n"), $FEED4, $CUT
)

$stamp = Get-Date -Format "dd/MM/yyyy HH:mm"
$ticket = Join-Bytes @(
  $INIT, $CENTER, $BOLD, (Txt "OAKLAND AMUSEMENT PARK`n"), $NOBOLD, (Txt $line),
  $BIG, $BOLD, (Txt "ROLLER COASTER`n"), $NOBOLD, $NORMAL,
  (Txt "ADULT  -  NGN 2,000`n"), (Txt $line),
  $LEFT, (Txt "No. T1-000123`n"), (Txt "$stamp   Till 1`n"),
  $CENTER, (Txt "One ride. Not refundable.`n"), $FEED4, $CUT
)

$jobs = @()
if ($Only -in "all", "text")   { $jobs += ,@("Oakland raw text test", $textTest) }
if ($Only -in "all", "ticket") { $jobs += ,@("Oakland sample ticket", $ticket) }

foreach ($job in $jobs) {
  $name = $job[0]; $bytes = $job[1]
  if ($DryRun) {
    $file = Join-Path $PSScriptRoot (($name -replace '\W', '-') + ".bin")
    [System.IO.File]::WriteAllBytes($file, $bytes)
    Write-Host "DRY RUN: $name -> $file ($($bytes.Length) bytes)"
    continue
  }
  try {
    $n = [RawPrinter]::Send($Printer, $name, $bytes)
    Write-Host "Sent '$name' to '$Printer': $n of $($bytes.Length) bytes" -ForegroundColor Green
  } catch {
    Write-Host "FAILED '$name': $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Printers on this machine:"; Get-Printer | Select-Object Name, PortName, DriverName | Format-Table -AutoSize
    Read-Host "Take a photo of this, then press Enter to close" | Out-Null
    exit 1
  }
  Start-Sleep -Seconds 2
}

if (-not $DryRun) {
  Write-Host ""
  Write-Host "Now look at the paper:"
  Write-Host "  Clean text and a cut      -> ESC/POS works. Take a photo of both prints."
  Write-Host "  Symbols, or codes printed -> not ESC/POS (or the driver isn't passing RAW). Photo it."
  Write-Host "  Nothing at all            -> open the print queue, photo any error."
}

# Keep the window open when started with right-click > Run with PowerShell
if (-not $DryRun) { Read-Host "`nPress Enter to close" | Out-Null }
