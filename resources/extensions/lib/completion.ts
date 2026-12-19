import { execFile } from "node:child_process";

// No prompting, package installation or writes to the terminal. Keep prompt text,
// directory names, filenames and model output out of desktop notifications.
const toast = [
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
  "$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText01)",
  "$xml.GetElementsByTagName('text')[0].InnerText = 'Pi: __BODY__'",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Pi').Show($toast)",
].join("; ");

export function notificationCommand(body: string, platform = process.platform, wsl = !!process.env.WSL_DISTRO_NAME) {
  if (platform === "darwin") {
    return { bin: "/usr/bin/osascript", args: ["-e", 'on run argv\ndisplay notification (item 1 of argv) with title "Pi"\nend run', "--", body] };
  }
  if (platform === "win32" || wsl) {
    const script = toast.replace("__BODY__", () => body.replaceAll("'", "''"));
    return { bin: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", script] };
  }
  return { bin: "notify-send", args: ["--urgency=low", "Pi", body] };
}

export function notifyAfter(value = process.env.PI_KIT_NOTIFY_AFTER) {
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

export function completionAlerts() {
  const minimum = notifyAfter();
  if (!minimum || !process.stdin.isTTY || !process.stdout.isTTY) return;
  let away = false;
  // Fullscreen Pi already enables focus reporting and consumes these sequences
  // before extension key handlers. Observe only standalone focus reports; do not
  // enable terminal modes, consume input, or infer absence from typing inactivity.
  const focus = (chunk: string | Buffer) => {
    if (chunk.length !== 3) return;
    if (chunk.toString() === "\x1b[O") away = true;
    if (chunk.toString() === "\x1b[I") away = false;
  };
  process.stdin.on("data", focus);
  return {
    dispose() { process.stdin.off("data", focus); },
    completed(elapsed: number, diff?: { added: number; removed: number }) {
      if (!away || elapsed < minimum) return;
      const seconds = Math.floor(elapsed / 1000);
      const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
      const git = diff ? ` · Git +${diff.added} -${diff.removed}` : "";
      const { bin, args } = notificationCommand(`Task completed in ${time}${git}`);
      execFile(bin, args, { windowsHide: true, timeout: 5000, cwd: process.env.WSL_DISTRO_NAME ? "/" : undefined }, () => {});
    },
  };
}
