// Rasterize the same vector as the workspace header. Run manually with Playwright.
import { readFile, readdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const app = 'safari/ImageCrate/Shared (App)';
const assets = app + '/Assets.xcassets';
const icons = assets + '/AppIcon.appiconset';
const html = await readFile('extension/workspace.html', 'utf8');
const mark = html.match(/<svg class="brand-icon"[^>]*>.*?<\/svg>/s)[0];
const browser = await chromium.launch({channel: process.env.CHROME_CHANNEL || 'chrome'});
try {
  // Keep the compositor viewport fixed while exporting different sizes.
  const page = await browser.newPage({viewport: {width: 1024, height: 1024}});
  async function render(path, size, mac = false) {
    await page.setContent(`<style>
      body { margin: 0; display: grid; place-items: center; width: ${size}px; height: ${size}px; --bg: white; }
      div { display: grid; place-items: center; background: white; width: ${mac ? 82 : 100}%;
            aspect-ratio: 1; border-radius: ${mac || path.startsWith('extension/') ? 22 : 0}%; }
      svg { width: ${size <= 32 ? 92 : 78}%; }
    </style><div>${mark}</div>`);
    await page.screenshot({path, clip: {x: 0, y: 0, width: size, height: size}, omitBackground: mac || path.startsWith('extension/')});
  }
  for (const size of [16, 32, 48, 64, 128]) await render(`extension/icons/icon-${size}.png`, size);
  for (const name of await readdir(icons)) {
    const match = name.match(/^(mac|universal)-icon-(\d+)@(\d)x\.png$/);
    if (match) await render(icons + '/' + name, Number(match[2]) * Number(match[3]), match[1] === 'mac');
  }
  await render(assets + '/LargeIcon.imageset/icon-128.png', 128);
  await render(app + '/Resources/Icon.png', 288);
} finally {
  await browser.close();
}
