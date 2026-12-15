import { spawn } from "node:child_process";

export const SIGNUP_URL = "https://app.getwebfetch.com/signup?source=cli";

export function signupBrowserCommand(platform: NodeJS.Platform): [string, ...string[]] {
  if (platform === "win32") {
    // "start" is a cmd.exe builtin, not an executable. Use the default URL
    // association via PowerShell. The URL is fixed, never user-provided input.
    return [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Start-Process -FilePath '${SIGNUP_URL}' -ErrorAction Stop`,
    ];
  }
  return [platform === "darwin" ? "open" : "xdg-open", SIGNUP_URL];
}

export function openSignupBrowser(
  platform = process.platform,
  spawnProcess: typeof spawn = spawn,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const [command, ...args] = signupBrowserCommand(platform);
    const child = spawnProcess(command, args, {
      stdio: "ignore",
      detached: platform !== "win32",
      windowsHide: true,
    });
    child.once("error", reject);
    if (platform === "win32") {
      // Start-Process returns after handing off to the registered browser, so
      // check its status rather than just whether PowerShell started.
      child.once("exit", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`browser launcher exited with ${signal ?? code}`));
      });
    } else {
      // Some xdg-open configurations wait for the browser. Do not wait here.
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    }
  });
}
