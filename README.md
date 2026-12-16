# Self Checkout Simulator

A desktop demo of a configurable self-checkout environment. It simulates scanning products, weighing items, loyalty cards, promotions, checkout and receipt printing. It does not connect to a retailer, payment provider, fiscal device or real inventory system.

## Platforms

- Windows 10 and 11 (64-bit)
- Linux (64-bit AppImage)

## Run from source

Requirements: Node.js 22 or newer and npm.

```sh
npm ci
npm start
```

The demonstration admin PIN is `1234`. Change the demo employees from the admin panel before using your own dataset.

## Build locally

```sh
npm run dist
```

Build output is written to `dist/`. Windows builds need to be produced on Windows and Linux builds on Linux.

## Releases and in-app updates

Update the version in `package.json` and `package-lock.json`, then create and push a matching version tag such as `v1.0.1`. GitHub Actions builds the Windows installer and Linux AppImage, then attaches both installers and the update metadata to a GitHub Release. Packaged apps check for updates at launch; the admin panel can also check, download and install an update.

The application data and uploaded images are stored in the user's application data directory, separately from the installed program files. Bootstrap is bundled locally, so the admin panel works offline.

## License

MIT. See [LICENSE](LICENSE).

The admin panel includes Bootstrap under its MIT license; see [third-party notices](assets/vendor/THIRD_PARTY_NOTICES.md).
