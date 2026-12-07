import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The archive's module scan (`patches/expo-modules-autolinking@58.0.15.patch`). The scanner that
 * finds `@ExpoModule` classes runs only on a Mac, from Xcode's build phase, so nothing here can run
 * it — but a scan that times out links only the modules declared in `expo-module.config.json`,
 * dropping every class declared only by the annotation (as `expo-application` declares its own),
 * which is what breaks an archive. A pnpm patch raises the scanner's timeout well past the stock 5s
 * and lets `EXPO_MODULES_SCAN_TIMEOUT` raise it further. This pins that patch: bumping
 * expo-modules-autolinking without re-making it fails here instead of in a 10-minute archive.
 */

const require_ = createRequire(import.meta.url);
// Resolve the copy `expo` itself loads, so this follows the patch pnpm applied, not a path guess.
const autolinkingRequire = createRequire(require_.resolve('expo/package.json'));
const scannerModule = autolinkingRequire(
  join(dirname(autolinkingRequire.resolve('expo-modules-autolinking')), 'platforms/apple/moduleScanner.js'),
) as {
  scanExpoModulesAsync(
    scanner: { scanModules(roots: string[], options?: { timeout?: number }): Promise<unknown> },
    packageRoots: Record<string, string>,
  ): Promise<unknown>;
};

const SOME_PACKAGE_ROOT = dirname(autolinkingRequire.resolve('expo-modules-autolinking'));

/** The timeout the patched code hands the scanner, with `EXPO_MODULES_SCAN_TIMEOUT` unset. */
async function timeoutWithNoOverride(): Promise<number> {
  const previous = process.env.EXPO_MODULES_SCAN_TIMEOUT;
  delete process.env.EXPO_MODULES_SCAN_TIMEOUT;
  try {
    return await capturedTimeout();
  } finally {
    if (previous === undefined) delete process.env.EXPO_MODULES_SCAN_TIMEOUT;
    else process.env.EXPO_MODULES_SCAN_TIMEOUT = previous;
  }
}

async function capturedTimeout(): Promise<number> {
  let timeout = -1;
  await scannerModule.scanExpoModulesAsync(
    {
      scanModules: async (_roots, options) => {
        timeout = options?.timeout ?? -1;
        return { schemaVersion: 1, modules: [], warnings: [], stats: {} };
      },
    },
    { 'some-package': SOME_PACKAGE_ROOT },
  );
  return timeout;
}

describe('the module-scan timeout patch', () => {
  it('asks the scanner for far more than the stock 5s, so a cold scan on a loaded machine cannot trip it', async () => {
    expect(await timeoutWithNoOverride()).toBeGreaterThan(5000);
  });

  it('lets EXPO_MODULES_SCAN_TIMEOUT raise it further, and ignores a value that is not a positive number', async () => {
    process.env.EXPO_MODULES_SCAN_TIMEOUT = '45000';
    expect(await capturedTimeout()).toBe(45000);
    process.env.EXPO_MODULES_SCAN_TIMEOUT = 'not a number';
    expect(await capturedTimeout()).toBe(await timeoutWithNoOverride());
    delete process.env.EXPO_MODULES_SCAN_TIMEOUT;
  });
});
