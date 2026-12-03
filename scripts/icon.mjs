import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import pngToIco from 'png-to-ico';

await mkdir('build', { recursive: true });
const svg = await readFile('build/icon.svg', 'utf8');

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 });
  await page.setContent(
    `<style>html,body{margin:0;padding:0;width:512px;height:512px;background:transparent;overflow:hidden}</style>${svg}`,
  );
  await page.screenshot({ path: 'build/icon.png', omitBackground: true });
} finally {
  await browser.close();
}

const ico = await pngToIco('build/icon.png');
await writeFile('build/icon.ico', ico);
console.log('icon: build/icon.png + build/icon.ico');
