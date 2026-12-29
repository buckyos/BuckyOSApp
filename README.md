# Tauri + React + Typescript

This template should help get you started developing with Tauri, React and Typescript in Vite.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)

## Windows & MacOS:
pnpm i

pnpm run tauri dev

## Android:
pnpm run tauri android init

pnpm run tauri android dev

## iOS

iPhone only, iOS 17 or newer. Needs Xcode, `rustup target add aarch64-apple-ios aarch64-apple-ios-sim`, and the network for the first build (SwiftPM fetches `swift-rs` for Tauri's Swift package).

```bash
pnpm run build:ios-sim
```

builds for the simulator into `src-tauri/gen/apple/build/arm64-sim/BuckyOS.app`; `xcrun simctl install <device> <that path>` installs it. The script removes the bundle of the last build first: Tauri would fail at the last step with "Directory not empty" and leave the old one there.

- The native side is Swift: `src-tauri/ios/ClientPlugin`, a Tauri plugin that `build.rs` compiles and links (Tauri's own Swift package is copied to `.tauri/` in it). Rust calls it by `run_mobile_plugin_async`; what needs an answer at once goes through the C functions in `ClientBridge.h`.
- `src-tauri/Info.ios.plist` has what is only iOS's (`Info.plist` is also macOS's). Tauri merges both into `gen/apple/buckyosapp_iOS/Info.plist` at every build; the merged file is committed. A key taken out of them has to be taken out there too.
- `gen/apple/ShareExtension` receives what other apps share: a target of its own (`com.buckyos.buckyosapp.share`) that meets the client in the App Group `group.com.buckyos.buckyosapp`, so signing for a device needs both in the developer account. Tauri does not know its `Info.plist`: a new version of the client has to be entered there by hand.
- `project.yml` is what `project.pbxproj` was generated from; without xcodegen, change both.

## Shared packages

What the client has in common with the [buckyos](https://github.com/buckyos/buckyos) Desktop and node tools comes from [buckyos-client-libs](https://github.com/buckyos/buckyos-client-libs) (Apache-2.0); no buckyos checkout is needed:

- `@buckyos/desktop-shared` (npm): Zone API wrappers, Activity, appearance, design tokens. It uses this project's copy of the WebSDK (npm package `buckyos`).
- `buckyos-node-control` (Cargo, desktop only): starting, stopping and querying the local BuckyOS. It is a Git dependency on branch `main`; `cargo update -p buckyos-node-control` moves `Cargo.lock` to a newer commit.

Change them there; its README has how to try a change here before it is released.

Order of releases: the WebSDK, then buckyos-client-libs, then this repository. The summary of each CI build lists the versions it used.

## 应用图标

矢量源文件为 `src/assets/app-icon.svg`（圆形底）。iOS 图标不能透明，另用满版紫色底的 `src/assets/app-icon-ios.svg`，两者的 B 图形相同，改一处时另一处也要改。启动页、欢迎页和关于页使用 `src/assets/app-icon.png`，桌面安装包与托盘使用 `src-tauri/icons/` 下的对应尺寸资源。

使用项目已有的 Tauri CLI 重新生成平台图标：

```bash
pnpm exec tauri icon src/assets/app-icon.svg --ios-color '#5267DB'
pnpm exec tauri icon src/assets/app-icon-ios.svg -o /tmp/buckyos-ios-icon
cp /tmp/buckyos-ios-icon/ios/*.png src-tauri/icons/ios/
magick mogrify -alpha remove -alpha off src-tauri/icons/ios/*.png
magick src-tauri/icons/android/mipmap-xxxhdpi/ic_launcher.png -resize 72x72 src-tauri/icons/android/mipmap-hdpi/ic_launcher.png
magick src-tauri/icons/android/mipmap-xxxhdpi/ic_launcher_round.png -resize 72x72 src-tauri/icons/android/mipmap-hdpi/ic_launcher_round.png
```

ImageMagick 命令移除 iOS 图标的 alpha 通道，并确保 Android hdpi 启动图为 72×72。生成后，将 `src-tauri/icons/icon.png` 同步到 `src/assets/app-icon.png`；将 `src-tauri/icons/ios/` 中的 PNG 同步到 `src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/`；将 `src-tauri/icons/android/` 同步到 `src-tauri/gen/android/app/src/main/res/`，并将其中 `mipmap-xxxhdpi/ic_launcher.png` 同步到 `src-tauri/icons/ic_launcher.png`。Android 自适应图标使用蓝色背景填充透明区域；iOS 图标全部来自满版源图，不用第一条命令生成的那套。

## License

BuckyOSApp first-party code is licensed under the [Apache License 2.0](LICENSE); see [NOTICE](NOTICE) for retained notices. Releases up to 0.7.1+build261219 stay under the license they were distributed with. Third-party dependencies and bundled assets keep their own licenses. The BuckyOS runtime is a separate program under [AGPL-3.0-only](https://github.com/buckyos/buckyos/blob/main/LICENSE); this license does not replace its terms.

Every Tauri build runs `scripts/third-party-notices.mjs`, which lists the crates, npm packages and native libraries of its target with their license texts in `dist/licenses`. The app shows them in Settings > About > Open source licenses, and the Windows payload also carries them as files. A dependency without a license text stops the build: add the text to `licenses/standard`, or a native library to `licenses/native` and the script.

When distributing binaries, keep LICENSE, NOTICE and the third-party notices with them, and provide the source code that the licenses of the bundled components ask for.
