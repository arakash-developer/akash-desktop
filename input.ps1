# AKASH TV input helper: moves the mouse and sends keystrokes from the phone.
# Runs as a long-lived process: one command per line on stdin, one JSON line on stdout.
#   move <dx> <dy> | down <left|right|middle> | up <left|right|middle> | click <left|right|middle>
#   | scroll <amount> | key <name> | text <base64>
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding  = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace AkashInput {
  [StructLayout(LayoutKind.Sequential)]
  struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)]
  struct INPUT { public uint type; public INPUTUNION u; }

  public static class Input {
    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004,
      MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010, MOUSEEVENTF_MIDDLEDOWN = 0x0020,
      MOUSEEVENTF_MIDDLEUP = 0x0040, MOUSEEVENTF_WHEEL = 0x0800;
    const uint KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004;

    [DllImport("user32.dll")] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    static void SendMouse(uint flags, int dx = 0, int dy = 0, uint data = 0) {
      var inp = new INPUT[1];
      inp[0].type = INPUT_MOUSE;
      inp[0].u.mi = new MOUSEINPUT { dx = dx, dy = dy, mouseData = data, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }
    static void SendKey(ushort vk, ushort scan, uint flags) {
      var inp = new INPUT[1];
      inp[0].type = INPUT_KEYBOARD;
      inp[0].u.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void Move(int dx, int dy) { SendMouse(MOUSEEVENTF_MOVE, dx, dy); }
    public static void ButtonDown(string btn) { SendMouse(btn == "right" ? MOUSEEVENTF_RIGHTDOWN : btn == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN); }
    public static void ButtonUp(string btn) { SendMouse(btn == "right" ? MOUSEEVENTF_RIGHTUP : btn == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP); }
    public static void Click(string btn) { ButtonDown(btn); ButtonUp(btn); }
    public static void Scroll(int amount) { SendMouse(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)amount)); }
    public static void KeyTap(ushort vk) { SendKey(vk, 0, 0); SendKey(vk, 0, KEYEVENTF_KEYUP); }
    public static void TypeChar(char c) { SendKey(0, c, KEYEVENTF_UNICODE); SendKey(0, c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP); }
  }
}
'@

# Virtual-key codes for the named keys the phone can send besides plain text
$VK = @{
  enter = 0x0D; backspace = 0x08; tab = 0x09; esc = 0x1B; space = 0x20; delete = 0x2E;
  left = 0x25; up = 0x26; right = 0x27; down = 0x28; home = 0x24; end = 0x23;
  pageup = 0x21; pagedown = 0x22; win = 0x5B
}

[Console]::Out.WriteLine((@{ ok = $true; ready = $true } | ConvertTo-Json -Compress))
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $parts = $line.Trim() -split ' ', 2
  $cmd = $parts[0]; $rest = if ($parts.Length -gt 1) { $parts[1] } else { '' }
  try {
    switch ($cmd) {
      'move'   { $p = $rest -split ' '; [AkashInput.Input]::Move([int]$p[0], [int]$p[1]) }
      'down'   { [AkashInput.Input]::ButtonDown($rest) }
      'up'     { [AkashInput.Input]::ButtonUp($rest) }
      'click'  { [AkashInput.Input]::Click($rest) }
      'scroll' { [AkashInput.Input]::Scroll([int]$rest) }
      'key'    { if ($VK.ContainsKey($rest)) { [AkashInput.Input]::KeyTap([uint16]$VK[$rest]) } }
      'text'   {
        $bytes = [Convert]::FromBase64String($rest)
        $s = [Text.Encoding]::UTF8.GetString($bytes)
        foreach ($c in $s.ToCharArray()) { [AkashInput.Input]::TypeChar($c) }
      }
    }
    $out = @{ ok = $true }
  } catch {
    $out = @{ ok = $false; error = $_.Exception.Message }
  }
  [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress))
}
