# Places the Harness Hub browser window: hands the focus back when the browser takes it, puts the
# window at the top of the normal windows without activating it, and keeps it topmost only when
# asked. Modes: raise (new window or bring forward), topmost-on, topmost-off.
# Prints "ready" after noting the window in front, reads the browser pid from stdin, and ends
# after a few seconds because a busy computer can activate the browser late.
# Failures are ignored so the window still opens.
param(
  [string]$Mode = "raise",
  [switch]$Topmost
)
$ErrorActionPreference = "SilentlyContinue"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AhWindow {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int width, int height, uint flags);

  // The browser's main window. Its tooltips and bubbles are windows too, and lie above it.
  public static IntPtr Find(uint target) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((window, state) => {
      if (!IsWindowVisible(window) || GetWindow(window, 4) != IntPtr.Zero || GetWindowTextLength(window) == 0) return true;
      uint processId;
      GetWindowThreadProcessId(window, out processId);
      if (processId == target) {
        found = window;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  // SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE
  private const uint FLAGS = 0x0013;

  // Stay topmost (HWND_TOPMOST = -1) or at the top of the normal windows (HWND_TOPMOST then
  // HWND_NOTOPMOST = -2), always without taking the keyboard focus.
  public static void Topmost(IntPtr window, bool on) {
    SetWindowPos(window, new IntPtr(on ? -1 : -2), 0, 0, 0, 0, FLAGS);
  }

  [DllImport("user32.dll")]
  static extern void NotifyWinEvent(uint eventId, IntPtr window, int objectId, int childId);

  // A covered browser window stops drawing until it hears that windows moved, and raising it without
  // activating it is no such event. Announce one (EVENT_OBJECT_LOCATIONCHANGE), or it shows old content.
  public static void BringInFront(IntPtr window, bool stayTopmost) {
    SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, FLAGS);
    if (!stayTopmost) SetWindowPos(window, new IntPtr(-2), 0, 0, 0, 0, FLAGS);
    NotifyWinEvent(0x800B, window, 0, 0);
  }

  public static bool HasForeground(IntPtr window) {
    return GetForegroundWindow() == window;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Point { public int X, Y; }

  [DllImport("user32.dll")]
  static extern bool GetCursorPos(out Point point);

  [DllImport("user32.dll")]
  static extern IntPtr WindowFromPoint(Point point);

  [DllImport("user32.dll")]
  static extern IntPtr GetAncestor(IntPtr window, uint which);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetClassName(IntPtr window, StringBuilder name, int size);

  [DllImport("user32.dll")]
  static extern short GetAsyncKeyState(int key);

  [DllImport("user32.dll")]
  static extern IntPtr GetWindow(IntPtr window, uint which);

  [DllImport("user32.dll")]
  static extern int GetWindowTextLength(IntPtr window);

  [DllImport("user32.dll")]
  static extern bool IsIconic(IntPtr window);

  [DllImport("user32.dll")]
  public static extern bool IsWindow(IntPtr window);

  static int choseAt;
  static bool chose;

  // Down now, or pressed since the last look.
  static bool Pressed(int key) {
    return (GetAsyncKeyState(key) & 0x8001) != 0;
  }

  static bool PointerOnWindowOrTaskbar(IntPtr window) {
    Point point;
    if (!GetCursorPos(out point)) return false;
    IntPtr under = GetAncestor(WindowFromPoint(point), 2);
    if (under == window) return true;
    StringBuilder name = new StringBuilder(64);
    GetClassName(under, name, name.Capacity);
    return name.ToString() == "Shell_TrayWnd" || name.ToString() == "Shell_SecondaryTrayWnd";
  }

  // Ways to choose the window: a click on it or on the taskbar, left Alt (Alt+Tab; the right one types
  // characters such as @) or a Windows key. Other keys do not count: someone typing their next prompt
  // must keep the focus, wherever the mouse pointer rests.
  public static void WatchInput(IntPtr window) {
    bool click = Pressed(0x01) | Pressed(0x02);
    bool keys = Pressed(0xA4) | Pressed(0x5B) | Pressed(0x5C);
    // The first look also reports keys pressed long before, and nobody can choose a window that is not there.
    if (window == IntPtr.Zero) return;
    if (!keys && !(click && PointerOnWindowOrTaskbar(window))) return;
    chose = true;
    choseAt = Environment.TickCount;
  }

  public static bool ChosenByUser() {
    return chose && unchecked(Environment.TickCount - choseAt) < 1000;
  }

  // The window noted before, or the next real one below the window when that one is gone.
  public static void GiveBack(IntPtr previous, IntPtr hubWindow) {
    if (previous == hubWindow || !IsWindow(previous) || !IsWindowVisible(previous)) {
      previous = hubWindow;
      do { previous = GetWindow(previous, 2); }
      while (previous != IntPtr.Zero && (!IsWindowVisible(previous) || IsIconic(previous) || GetWindowTextLength(previous) == 0));
    }
    if (previous != IntPtr.Zero) SetForegroundWindow(previous);
  }
}
"@

try {
  $modeName = ("$Mode".ToLowerInvariant() -replace "_", "-" -replace "\s+", "-")
  if ($modeName -ne "raise" -and $modeName -ne "topmost-on" -and $modeName -ne "topmost-off") { exit 0 }
  $previous = [IntPtr]::Zero
  if ($modeName -eq "raise") { $previous = [AhWindow]::GetForegroundWindow() }
  [Console]::Out.WriteLine("ready")
  [Console]::Out.Flush()

  $line = [Console]::In.ReadLine()
  $target = 0
  if (-not [int]::TryParse($line, [ref]$target) -or $target -le 0) { exit 0 }

  $watch = [Diagnostics.Stopwatch]::StartNew()
  $window = [IntPtr]::Zero
  $foundAt = 0.0
  $placed = $false
  while ($watch.Elapsed.TotalSeconds -lt 20) {
    [AhWindow]::WatchInput($window)
    if ($window -eq [IntPtr]::Zero) {
      $window = [AhWindow]::Find([uint32]$target)
      if ($window -ne [IntPtr]::Zero) { $foundAt = $watch.Elapsed.TotalSeconds }
    }
    if ($window -ne [IntPtr]::Zero) {
      if (-not [AhWindow]::IsWindow($window)) { break }

      if ($modeName -eq "topmost-on") {
        [AhWindow]::Topmost($window, $true)
        break
      }
      if ($modeName -eq "topmost-off") {
        [AhWindow]::Topmost($window, $false)
        break
      }

      if ($previous -eq $window) {
        # It already was the active window: nothing to give back.
        [AhWindow]::BringInFront($window, [bool]$Topmost)
        break
      }

      $stole = $false
      if ([AhWindow]::HasForeground($window)) {
        if ([AhWindow]::ChosenByUser()) {
          if ($Topmost) { [AhWindow]::Topmost($window, $true) }
          break
        }
        [AhWindow]::GiveBack($previous, $window)
        $stole = $true
      }
      if ((-not $placed) -or $stole) {
        [AhWindow]::BringInFront($window, [bool]$Topmost)
        $placed = $true
      }
      if ($watch.Elapsed.TotalSeconds - $foundAt -gt 5) { break }
    }
    Start-Sleep -Milliseconds 30
  }
} catch {
  # A failed placement must never delay or block the window.
  exit 0
}