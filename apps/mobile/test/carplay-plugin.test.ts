import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CARPLAY_ROLE, CARPLAY_SCENE_DELEGATE, withCarPlayAppDelegate, withCarPlayScene, withOneWindow } from '../plugins/with-carplay';

/** The scene manifest Expo SDK 58's template writes (its SceneDelegate, the iOS 27 SDK's scene life cycle). */
const PHONE = { UIApplicationSupportsMultipleScenes: false, UISceneConfigurations: { UIWindowSceneSessionRoleApplication: [{ UISceneConfigurationName: 'Default Configuration', UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).SceneDelegate' }] } };

describe('CarPlay in the app’s Info.plist and config (D221)', () => {
  it('gives native action lists, alerts and voice statuses a visible exit', () => {
    // The portable tests exercise the choices. These calls supply the actual CarPlay exit controls.
    const native = readFileSync(new URL('../modules/book-club-native/ios/CarPlayController.swift', import.meta.url), 'utf8');
    expect(native).toMatch(/case "message":\s+present\(CPAlertTemplate[^\n]*\n\s*CPAlertAction\(title: "OK", style: \.default\)/);
    expect(native).toMatch(/case "menu":\s+showMenu\(nav, on: interface\)/);
    expect(native).toMatch(/private func showMenu\([\s\S]*interface\.pushTemplate\(list,/);
    expect(native).toMatch(/limitedUserInterfacesChanged[\s\S]*drawMenuPage\(0, pages: nav\.menuPages\(limitedTo: limit\)/);
    expect(native).toMatch(/leadingNavigationBarButtons = \[CPBarButton\(title: next\.cancel \?\? "Cancel"\)/);
  });

  it('uses the same internal import access in Siri and the CarPlay delegate', () => {
    const delegate = readFileSync(new URL('../plugins/carplay/BookClubCarPlaySceneDelegate.swift', import.meta.url), 'utf8');
    const siri = readFileSync(new URL('../plugins/siri/BookClubSiriIntents.swift', import.meta.url), 'utf8');
    const internalModules = new Set(Array.from(delegate.matchAll(/^internal import (\w+)\b/gm), (match) => match[1]));
    const sharedImports = Array.from(siri.matchAll(/^(?:(\w+) )?import (\w+)\b/gm)).filter((match) => internalModules.has(match[2]));
    expect(sharedImports.map((match) => match[2])).toContain('BookClubNative');
    for (const [, access, module] of sharedImports) expect(access, module).toBe('internal');
  });

  it('adds the car’s scene with its own delegate, and leaves the phone’s exactly as it was', () => {
    const out = withCarPlayScene({ CFBundleName: 'Book Club', UIApplicationSceneManifest: PHONE });
    const manifest = out.UIApplicationSceneManifest as typeof PHONE & { UISceneConfigurations: Record<string, unknown> };
    expect(manifest.UISceneConfigurations[CARPLAY_ROLE]).toEqual([{ UISceneClassName: 'CPTemplateApplicationScene', UISceneConfigurationName: 'CarPlay', UISceneDelegateClassName: CARPLAY_SCENE_DELEGATE }]);
    expect(manifest.UISceneConfigurations.UIWindowSceneSessionRoleApplication).toEqual(PHONE.UISceneConfigurations.UIWindowSceneSessionRoleApplication);
    // The car's screen is a second scene of the app (D232): Apple's own CarPlay manifest sets this, and
    // documents that with it false UIKit never creates more than one scene.
    expect(manifest.UIApplicationSupportsMultipleScenes).toBe(true);
    expect(out.CFBundleName).toBe('Book Club');
    expect(withCarPlayScene(out)).toEqual(out); // a second prebuild
  });

  it('keeps the app to one window now that it supports several scenes: a second window closes before React Native starts in it (D232)', () => {
    // Expo SDK 58's template (expo/template.tgz, ios/HelloWorld/SceneDelegate.swift), as prebuild writes it.
    const template = 'internal import Expo\n\n@objc(SceneDelegate)\nclass SceneDelegate: ExpoAppSceneDelegate {\n  // Extension point for config plugins.\n}\n';
    const out = withOneWindow(template);
    expect(out).toContain('import UIKit\n');
    expect(out).toContain('override func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {');
    expect(out.indexOf('BookClubReactStartup.shared.prepare(window: true)')).toBeLessThan(out.indexOf('super.scene(scene, willConnectTo: session, options: connectionOptions)'));
    // The refusal comes before the template's own start of React Native in the new window.
    expect(out.indexOf('requestSceneSessionDestruction(session')).toBeGreaterThan(0);
    expect(out.indexOf('requestSceneSessionDestruction(session')).toBeLessThan(out.indexOf('super.scene(scene, willConnectTo: session, options: connectionOptions)'));
    expect(out.trimEnd().endsWith('}')).toBe(true);
    // A link the second window was opened for goes to the window there is, which comes forward.
    expect(out).toContain('scene(existing, openURLContexts: connectionOptions.urlContexts)');
    expect(out.indexOf('requestSceneSessionActivation(existing.session')).toBeLessThan(out.indexOf('requestSceneSessionDestruction(session'));
    expect(withOneWindow(out)).toBe(out); // a second prebuild
    // A file an older version of the plugin wrote is not kept without a word.
    expect(() => withOneWindow(out.replace('requestSceneSessionActivation', 'requestSceneActivation'))).toThrow(/clean prebuild/);
    expect(() => withOneWindow('class SceneDelegate: UIResponder {}\n')).toThrow(/SceneDelegate\.swift is not the Expo SDK 58 template/);
  });

  it('uses the selected startup bundle before the existing Metro or embedded fallback', () => {
    const template = '  override func bundleURL() -> URL? {\n#if DEBUG\n    return metro\n#else\n    return embedded\n#endif\n  }\n';
    const out = withCarPlayAppDelegate(template);
    expect(out).toContain('if let url = BookClubReactStartup.bundleURL { return url } // D265\n#if DEBUG');
    expect(out).toContain('return embedded');
    expect(out).toContain('override func createRootViewController() -> UIViewController {\n    BookClubPhoneViewController()');
    expect(withCarPlayAppDelegate(out)).toBe(out);
    expect(() => withCarPlayAppDelegate('class AppDelegate {}')).toThrow(/SDK 58 bundleURL/);
  });

  it('never unwraps React Native’s release dev-menu default when a car starts JavaScript (D345)', () => {
    // Release React Native returns nil from +defaultConfiguration; Swift imports it implicitly unwrapped.
    const swift = readFileSync(new URL('../plugins/carplay/BookClubCarPlaySceneDelegate.swift', import.meta.url), 'utf8');
    expect(swift).not.toMatch(/\?\?\s*RCTDevMenuConfiguration\.default\(\)/);
    expect(swift).toContain('devMenuConfiguration: Self.devMenuConfiguration(factory.devMenuConfiguration)');
    expect(swift).toContain('let fallback: RCTDevMenuConfiguration? = RCTDevMenuConfiguration.default()');
    expect(swift).toContain('return fallback ?? RCTDevMenuConfiguration()');
  });

  it('fails loudly on an app that is not scene-based, rather than make a manifest up', () => {
    expect(() => withCarPlayScene({ CFBundleName: 'Book Club' })).toThrow(/UIApplicationSceneManifest/);
  });

  it('is in a store build once the repository says so (the entitlement granted, the App ID carrying it)', async () => {
    const { STORE_TARGETS, carPlayEnabled } = await import('../app.config');
    // On in the repository since build 7 (Apple granted the audio entitlement on 2026-11-27): every
    // machine computing the runtime version sees the same config (D180).
    expect(STORE_TARGETS.carplay).toBe(true);
    expect(carPlayEnabled({})).toBe(true);
    const off = { carplay: false };
    expect(carPlayEnabled({}, off)).toBe(false);
    expect(carPlayEnabled({ BOOKCLUB_CARPLAY: '0' }, off)).toBe(false);
    expect(carPlayEnabled({ BOOKCLUB_CARPLAY: '1' }, off)).toBe(true);
  });

  it('reaches the plugin as `enabled`, whatever BOOKCLUB_CARPLAY says, now the repository has it on', async () => {
    const enabled = async (value: string | undefined) => {
      vi.resetModules();
      if (value === undefined) delete process.env.BOOKCLUB_CARPLAY;
      else process.env.BOOKCLUB_CARPLAY = value;
      const plugins = (await import('../app.config')).default.plugins ?? [];
      const entry = plugins.find((p) => Array.isArray(p) && p[0] === './plugins/with-carplay') as [string, { enabled: boolean }] | undefined;
      return entry?.[1].enabled;
    };
    const before = process.env.BOOKCLUB_CARPLAY;
    try {
      expect(await enabled(undefined)).toBe(true);
      expect(await enabled('0')).toBe(true);
      expect(await enabled('1')).toBe(true);
    } finally {
      if (before === undefined) delete process.env.BOOKCLUB_CARPLAY;
      else process.env.BOOKCLUB_CARPLAY = before;
    }
  });
});
