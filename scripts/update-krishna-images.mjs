import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const defaultSource =
  'C:/Users/Jothi Mani/.grok/agent-host-daemon/projects/D-xvox-bhagavad-gita/assets/Gemini_Generated_Image_ze7rlsze7rlsze7r-fd2528b6-bc55-4d36-965b-1f87479edf26.jpg';

const sourceJpg = path.resolve(process.argv[2] || defaultSource);
const outDir = path.resolve('public/krishna');
const destJpg = path.join(outDir, 'lord_krishna_avatar_hd.jpg');

if (!fs.existsSync(sourceJpg)) {
  console.error('Source image not found:', sourceJpg);
  process.exit(1);
}

fs.mkdirSync(path.join(outDir, 'backup_old'), { recursive: true });

for (const file of ['portrait-1200.webp', 'portrait-desktop.webp', 'portrait-mobile.webp', 'avatar-512.webp', 'avatar-192.webp']) {
  const target = path.join(outDir, file);
  if (fs.existsSync(target)) {
    fs.copyFileSync(target, path.join(outDir, 'backup_old', file));
  }
}

console.log('Copying master JPG...');
fs.copyFileSync(sourceJpg, destJpg);

async function generateWebP() {
  const meta = await sharp(destJpg).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const landscape = width >= height;

  console.log('Generating responsive Krishna portrait assets from', sourceJpg, `(${width}×${height}, ${landscape ? 'landscape' : 'portrait'})`);

  if (landscape) {
    await sharp(destJpg)
      .resize(1920, 1080, { fit: 'fill' })
      .webp({ quality: 92 })
      .toFile(path.join(outDir, 'portrait-desktop.webp'));
    console.log('✓ portrait-desktop.webp (1920×1080)');

    const cropWidth = Math.min(width, Math.round(height * (9 / 16)));
    const cropHeight = Math.min(height, Math.round(cropWidth * (16 / 9)));
    const left = Math.max(0, Math.round((width - cropWidth) / 2));
    const top = Math.max(0, Math.round((height - cropHeight) / 2));

    await sharp(destJpg)
      .extract({ left, top, width: cropWidth, height: cropHeight })
      .resize(1080, 1920, { fit: 'fill' })
      .webp({ quality: 90 })
      .toFile(path.join(outDir, 'portrait-mobile.webp'));
    console.log(`✓ portrait-mobile.webp (1080×1920, extracted ${cropWidth}×${cropHeight}@${left},${top})`);
  } else {
    await sharp(destJpg)
      .resize(1080, 1920, { fit: 'cover', position: 'attention' })
      .webp({ quality: 90 })
      .toFile(path.join(outDir, 'portrait-mobile.webp'));
    console.log('✓ portrait-mobile.webp (1080×1920)');

    await sharp(destJpg)
      .resize(1920, 1080, { fit: 'cover', position: 'attention' })
      .webp({ quality: 92 })
      .toFile(path.join(outDir, 'portrait-desktop.webp'));
    console.log('✓ portrait-desktop.webp (1920×1080)');
  }

  await sharp(destJpg)
    .resize(1200, 1200, { fit: 'cover', position: 'attention' })
    .webp({ quality: 92 })
    .toFile(path.join(outDir, 'portrait-1200.webp'));
  console.log('✓ portrait-1200.webp (1200×1200)');

  await sharp(destJpg)
    .resize(512, 512, { fit: 'cover', position: 'attention' })
    .webp({ quality: 92 })
    .toFile(path.join(outDir, 'avatar-512.webp'));
  console.log('✓ avatar-512.webp');

  await sharp(destJpg)
    .resize(192, 192, { fit: 'cover', position: 'attention' })
    .webp({ quality: 90 })
    .toFile(path.join(outDir, 'avatar-192.webp'));
  console.log('✓ avatar-192.webp');

  console.log('All Krishna image assets updated.');
}

generateWebP().catch((error) => {
  console.error(error);
  process.exit(1);
});