# One click of the real mouse in a window. Called by verify-desktop-link-click.mjs.
#
# What the core looks at is when Windows last saw the mouse or the keyboard, and
# a click sent through the debugging port is not one Windows saw. So this waits
# until nobody has touched the machine for a while, clicks, and puts the pointer
# back.
param([int]$AppPid, [int]$X, [int]$Y, [int]$IdleSeconds = 8, [int]$WaitSeconds = 400, [switch]$Nudge)
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Hand {
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint size; public uint time; }
  [StructLayout(LayoutKind.Sequential)] public struct Spot { public int X, Y; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput i);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out Spot p);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref Spot p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int ht, uint f);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  public static void PerMonitor() { SetThreadDpiAwarenessContext(new IntPtr(-4)); }
  public static double Idle() {
    var i = new LastInput(); i.size = 8; GetLastInputInfo(ref i);
    return unchecked((uint)Environment.TickCount - i.time) / 1000.0;
  }
}
'@
[Hand]::PerMonitor()
# The pointer moved one step and back: somebody is at the machine, and nothing more.
if ($Nudge) { [Hand]::mouse_event(1, 1, 0, 0, [IntPtr]::Zero); [Hand]::mouse_event(1, -1, 0, 0, [IntPtr]::Zero); 'nudged'; exit 0 }
$until = (Get-Date).AddSeconds($WaitSeconds)
while ([Hand]::Idle() -lt $IdleSeconds) {
  if ((Get-Date) -gt $until) { 'busy'; exit 2 }
  Start-Sleep -Milliseconds 500
}
$window = (Get-Process -Id $AppPid).MainWindowHandle
if ($window -eq [IntPtr]::Zero) { 'no window'; exit 3 }
# Above everything for the length of the click, or it lands in whatever covers it.
[void][Hand]::SetWindowPos($window, [IntPtr](-1), 0, 0, 0, 0, 3)
$back = New-Object Hand+Spot; [void][Hand]::GetCursorPos([ref]$back)
$spot = New-Object Hand+Spot; $spot.X = $X; $spot.Y = $Y
[void][Hand]::ClientToScreen($window, [ref]$spot)
[void][Hand]::SetCursorPos($spot.X, $spot.Y); Start-Sleep -Milliseconds 200
[Hand]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 60
[Hand]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 300
[void][Hand]::SetWindowPos($window, [IntPtr](-2), 0, 0, 0, 0, 3)
[void][Hand]::SetCursorPos($back.X, $back.Y)
'clicked'
