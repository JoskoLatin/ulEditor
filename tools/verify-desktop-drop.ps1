# Drags files onto a window with the real mouse. Called by verify-desktop-drop.mjs.
#
# There is no other way to ask: a drop on Windows is OLE, and OLE takes it from
# where the pointer is. So this waits until nobody has touched the machine for a
# while, takes the pointer for about two seconds and puts it back.
param([int]$AppPid, [string]$Paths, [int]$IdleSeconds = 8, [int]$WaitSeconds = 300)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using System.Drawing;
public static class Dragger {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUT { public uint size; public uint time; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUT i);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, uint d, IntPtr e);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  public static void PerMonitor() { SetThreadDpiAwarenessContext(new IntPtr(-4)); }
  public static double Idle() {
    var i = new LASTINPUT(); i.size = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i);
    return unchecked((uint)Environment.TickCount - i.time) / 1000.0;
  }
  public static string Drag(IntPtr target, string[] files) {
    RECT r; GetWindowRect(target, out r);
    var back = Cursor.Position;
    /* Above everything for the length of the drag, or the drop lands in whatever covers it. */
    SetWindowPos(target, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
    var effect = DragDropEffects.None;
    var form = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, TopMost = true,
      ShowInTaskbar = false, Location = new Point(r.L + 60, r.B - 140), Size = new Size(60, 60), BackColor = Color.Teal };
    form.MouseDown += (s, e) => {
      effect = form.DoDragDrop(new DataObject(DataFormats.FileDrop, files), DragDropEffects.Copy | DragDropEffects.Move | DragDropEffects.Link);
      form.Close();
    };
    form.Shown += (s, e) => {
      var t = new System.Threading.Thread(() => {
        int x = r.L + 90, y = r.B - 110, tx = (r.L + r.R) / 2, ty = (r.T + r.B) / 2;
        SetCursorPos(x, y); System.Threading.Thread.Sleep(150);
        mouse_event(0x0002, 0, 0, 0, IntPtr.Zero); System.Threading.Thread.Sleep(200);
        for (int i = 1; i <= 20; i++) { SetCursorPos(x + (tx - x) * i / 20, y + (ty - y) * i / 20); mouse_event(0x0001, 0, 0, 0, IntPtr.Zero); System.Threading.Thread.Sleep(30); }
        System.Threading.Thread.Sleep(300);
        mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
      });
      t.IsBackground = true; t.Start();
    };
    Application.Run(form);
    SetWindowPos(target, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
    Cursor.Position = back;
    return effect.ToString();
  }
}
'@
[Dragger]::PerMonitor()
$until = (Get-Date).AddSeconds($WaitSeconds)
while ([Dragger]::Idle() -lt $IdleSeconds) {
  if ((Get-Date) -gt $until) { 'busy'; exit 2 }
  Start-Sleep -Milliseconds 500
}
$handle = (Get-Process -Id $AppPid).MainWindowHandle
if ($handle -eq [IntPtr]::Zero) { 'no window'; exit 3 }
'dropped: ' + [Dragger]::Drag($handle, $Paths.Split('|'))
