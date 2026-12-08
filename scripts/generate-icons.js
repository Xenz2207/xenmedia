// Keep every app icon derived from the logo displayed on the home page.
const fs = require('fs');
const path = require('path');
const { Resvg } = require('@resvg/resvg-js');

const root = path.resolve(__dirname, '..');
const logo = fs.readFileSync(path.join(root, 'public/logo.svg'), 'utf8');
const body = logo.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
const background = '<rect width="128" height="128" fill="#090B10"/>';
const svg = (content) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none">${content}</svg>`;
const standard = svg(background + body);
const maskable = svg(`${background}<g transform="translate(19.2 19.2) scale(.7)">${body}</g>`);
// Adaptive foreground has no baked-in tile; Android supplies the background and mask.
const foregroundBody = body
  .replace(/<rect\b[^>]*data-tile="true"[^>]*\/>/g, '');
const foreground = svg(`<g transform="translate(22.4 22.4) scale(.65)">${foregroundBody}</g>`);
const round = svg(`<defs><clipPath id="round"><circle cx="64" cy="64" r="64"/></clipPath></defs><g clip-path="url(#round)">${background}${body}</g>`);

function write(relative, data) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
}

function png(relative, source, size) {
  const result = new Resvg(source, { fitTo: { mode: 'width', value: size } }).render();
  write(relative, result.asPng());
}

for (const size of [192, 512]) {
  png(`public/icons/icon-${size}.png`, standard, size);
  png(`public/icons/icon-maskable-${size}.png`, maskable, size);
}
png('public/apple-touch-icon.png', standard, 180);
png('public/icons/favicon-32.png', standard, 32);
png('android-icons/play-store-512.png', standard, 512);

for (const [density, size, layerSize] of [
  ['mdpi', 48, 108], ['hdpi', 72, 162], ['xhdpi', 96, 216],
  ['xxhdpi', 144, 324], ['xxxhdpi', 192, 432],
]) {
  const dir = `android-icons/res/mipmap-${density}`;
  png(`${dir}/ic_launcher.png`, standard, size);
  png(`${dir}/ic_launcher_round.png`, round, size);
  png(`${dir}/ic_launcher_foreground.png`, foreground, layerSize);
}
const adaptive = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
</adaptive-icon>
`;
for (const name of ['ic_launcher', 'ic_launcher_round']) {
  write(`android-icons/res/mipmap-anydpi-v26/${name}.xml`, adaptive);
}
write('android-icons/res/values/ic_launcher_background.xml', `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#090B10</color>
</resources>
`);
console.log('Generated PWA, iPhone, and Android launcher icons from public/logo.svg.');
