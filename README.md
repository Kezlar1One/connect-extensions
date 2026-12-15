# connect-extensions

Custom extensions for Trimble Connect for Browser, hosted with GitHub Pages.

Each extension lives in its own folder with a `manifest.json`. To add one to a project
(project admins only): open the project in Trimble Connect for Browser → **Settings → Extensions**,
paste the manifest URL, click **Add**, then enable it.

| Extension | Type | Manifest URL |
|---|---|---|
| Hello World | Project | https://kezlar1one.github.io/connect-extensions/hello-world/manifest.json |
| Floorplan Extraction (was Slice viewer test) | 3D Viewer | https://kezlar1one.github.io/connect-extensions/slice-viewer-test/manifest.json |
| Slice loader test | Project | https://kezlar1one.github.io/connect-extensions/slice-loader-test/manifest.json |

Don't put passwords, API keys or other secrets in this repository. Anything hosted on GitHub Pages
can be read by anyone who has the URL.

Docs: [Workspace API](https://components.connect.trimble.com/trimble-connect-workspace-api/index.html) ·
[Developer guide](https://developer.trimble.com/docs/connect/guides/extend/)
