import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const version = String(pkg.version || '0.0.0');

await mkdir('web', { recursive: true });
await copyFile('dist/index.html', 'web/Plexus.html');
await writeFile(
  'web/README.txt',
  [
    'Plexus — веб-версия',
    '',
    '1. Откройте Plexus.html двойным кликом в Chrome, Edge или другом современном браузере.',
    '2. Создайте профиль и обменяйтесь кодами приглашения с другом.',
    '3. Для работы нужен интернет: сообщения идут через публичные relay-узлы в зашифрованном виде.',
    '',
    'Веб-версия не устанавливается и не требует сервера. Все данные хранятся в localStorage браузера.',
    'Рекомендуемая версия для Windows — Plexus.exe из папки release.',
    '',
  ].join('\n'),
  'utf8',
);

const artifacts = [];
try {
  const entries = await readdir('release', { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.(exe|msi|zip)$/i.test(entry.name)) continue;
    artifacts.push(path.join('release', entry.name));
  }
} catch {
  /* release folder may not exist yet */
}

if (artifacts.length) {
  const lines = [];
  for (const file of artifacts.sort()) {
    const buffer = await readFile(file);
    const hash = createHash('sha256').update(buffer).digest('hex');
    const size = (await stat(file)).size;
    lines.push(`${hash}  ${path.basename(file)}  (${(size / 1024 / 1024).toFixed(1)} МБ)`);
  }
  await writeFile('release/SHA256SUMS.txt', `${lines.join('\n')}\n`, 'utf8');
  await writeFile(
    'release/README.txt',
    [
      `Plexus ${version} — мессенджер без серверов`,
      '======================================',
      '',
      `1. Plexus-${version}-portable.exe — запустить двойным кликом. Установка не нужна.`,
      `2. Plexus-Setup-${version}.exe — обычный установщик для Windows.`,
      '',
      'При первом запуске Windows SmartScreen может предупредить: файл не подписан',
      'платным сертификатом. Нажмите «Подробнее» → «Выполнить в любом случае».',
      '',
      'Проверка целостности:',
      `  Get-FileHash .\\Plexus-${version}-portable.exe -Algorithm SHA256`,
      'Сравните результат с SHA256SUMS.txt.',
      '',
      'Данные хранятся в %APPDATA%\\Plexus. Ключ доступа можно показать и сохранить',
      'в настройках Plexus. Подробная инструкция — в README.md проекта.',
      '',
    ].join('\n'),
    'utf8',
  );
  console.log(lines.join('\n'));
}

const htmlSize = (await stat('web/Plexus.html')).size;
console.log(`web/Plexus.html: ${(htmlSize / 1024).toFixed(0)} КБ`);
