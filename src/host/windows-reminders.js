import { spawn } from 'node:child_process';
import path from 'node:path';

// The helper receives a fixed category message over stdin. Task text, target
// URLs and credentials never enter the tray process.
const balloonScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if (-not [Environment]::UserInteractive) { exit 2 }
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$message = [Console]::In.ReadToEnd()
$icon = [Windows.Forms.NotifyIcon]::new()
$timer = [Windows.Forms.Timer]::new()
$script:clicked = $false
try {
  $icon.Icon = [Drawing.SystemIcons]::Information
  $icon.Text = 'ACMS'
  $icon.BalloonTipTitle = 'ACMS'
  $icon.BalloonTipText = $message
  $icon.BalloonTipIcon = [Windows.Forms.ToolTipIcon]::Info
  $open = { $script:clicked = $true; [Windows.Forms.Application]::ExitThread() }
  $icon.add_BalloonTipClicked($open)
  $icon.add_MouseClick($open)
  $timer.Interval = 20000
  $timer.add_Tick({ [Windows.Forms.Application]::ExitThread() })
  $icon.Visible = $true
  $icon.ShowBalloonTip(15000)
  $timer.Start()
  [Windows.Forms.Application]::Run()
  if ($script:clicked) { [Console]::Out.Write('open') }
} finally {
  $icon.Visible = $false
  $timer.Dispose()
  $icon.Dispose()
}`;

export function windowsReminders() {
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  const env = { SystemRoot: system, WINDIR: system };
  for (const key of ['SystemDrive', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'])
    if (process.env[key]) env[key] = process.env[key];
  return {
    supported: process.platform === 'win32',
    show(message, signal) {
      return new Promise((resolve, reject) => {
        const child = spawn(path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(balloonScript, 'utf16le').toString('base64')],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal, env });
        let reply = '', failed = false;
        const timeout = setTimeout(() => child.kill(), 35000);
        child.stdin.on('error', () => {});
        child.stdout.setEncoding('utf8').on('data', part => { reply = (reply + part).slice(-32); });
        child.once('error', () => { failed = true; });
        child.once('close', code => {
          clearTimeout(timeout);
          if (code !== 0 || failed) reject(new Error('本机通知未确认，请检查 Windows 通知设置与当前交互桌面。'));
          else resolve(reply.trim() === 'open');
        });
        child.stdin.end(message, 'utf8');
      });
    },
    open(url) {
      return new Promise((resolve, reject) => {
        const child = spawn(path.join(system, 'explorer.exe'), [url], { windowsHide: true, stdio: 'ignore', env });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
    },
  };
}
