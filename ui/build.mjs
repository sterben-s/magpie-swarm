import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SRC_DIR = path.join(__dirname, 'src');
const OUT_FILE = path.resolve(__dirname, '../dist/swarm-app.html');

async function build() {
  const [htmlTemplate, rawCss] = await Promise.all([
    fs.readFile(path.join(SRC_DIR, 'index.html'), 'utf8'),
    fs.readFile(path.join(SRC_DIR, 'styles.css'), 'utf8'),
  ]);

  const jsResult = await esbuild.build({
    entryPoints: [path.join(SRC_DIR, 'main.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    charset: 'utf8',
    minify: true,
    write: false,
  });

  if (!jsResult.outputFiles || jsResult.outputFiles.length === 0) {
    throw new Error('esbuild did not produce any JS output');
  }

  const cssResult = await esbuild.transform(rawCss, {
    loader: 'css',
    charset: 'utf8',
    minify: true,
  });

  // 防止内联脚本中意外出现 </script> 提前闭合标签
  const safeJs = jsResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  const safeCss = cssResult.code.replace(/<\/style>/gi, '<\\/style>');

  const finalHtml = htmlTemplate
    .replace('/* __INLINE_CSS__ */', () => safeCss)
    .replace('/* __INLINE_JS__ */', () => safeJs);

  await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });
  await fs.writeFile(OUT_FILE, finalHtml, 'utf8');

  const stat = await fs.stat(OUT_FILE);
  const kb = (stat.size / 1024).toFixed(2);
  console.log(`Built ${OUT_FILE} (${stat.size} bytes / ${kb} KiB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
