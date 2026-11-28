import { expect, test } from "bun:test";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { openSignupBrowser, signupBrowserCommand, SIGNUP_URL } from "../src/signup-browser.ts";

test("signup uses the native browser launcher on each OS", () => {
  expect(signupBrowserCommand("darwin")).toEqual(["open", SIGNUP_URL]);
  expect(signupBrowserCommand("linux")).toEqual(["xdg-open", SIGNUP_URL]);
  expect(signupBrowserCommand("win32")).toEqual([
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Start-Process -FilePath '${SIGNUP_URL}' -ErrorAction Stop`,
  ]);
});

function mockLauncher(event: "spawn" | "exit" | "error", ...args: unknown[]) {
  let unrefCount = 0;
  const child = Object.assign(new EventEmitter(), { unref: () => ++unrefCount });
  const run = ((_command: string, _args: string[]) => {
    queueMicrotask(() => child.emit(event, ...args));
    return child;
  }) as unknown as typeof spawn;
  return { run, unrefCount: () => unrefCount };
}

test("Linux leaves browser running without waiting for it to exit", async () => {
  const mock = mockLauncher("spawn");
  await openSignupBrowser("linux", mock.run);
  expect(mock.unrefCount()).toBe(1);
});

test("a missing launcher rejects asynchronously rather than crashing the CLI", async () => {
  const mock = mockLauncher("error", new Error("ENOENT"));
  await expect(openSignupBrowser("linux", mock.run)).rejects.toThrow("ENOENT");
});

test("Windows reports failure from PowerShell after it starts", async () => {
  await openSignupBrowser("win32", mockLauncher("exit", 0, null).run);
  await expect(openSignupBrowser("win32", mockLauncher("exit", 1, null).run)).rejects.toThrow(
    "browser launcher exited with 1",
  );
});
