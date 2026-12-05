import * as fs from 'node:fs';
import * as path from 'node:path';
import * as esbuild from 'esbuild';

const isServe = process.argv.includes('--serve');
const distDir = path.resolve('dist');
const assetsDir = path.join(distDir, 'assets');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(assetsDir, { recursive: true });

const buildOptions = {
  entryPoints: ['src/main.tsx'],
  bundle: true,
  minify: !isServe,
  sourcemap: isServe,
  format: 'esm',
  target: ['es2022'],
  jsx: 'automatic',
  outdir: assetsDir,
  entryNames: isServe ? 'app' : 'app-[hash]',
  metafile: true,
  loader: {
    '.css': 'css',
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(isServe ? 'development' : 'production'),
  },
};

function writeIndexHtml(jsFile, cssFile) {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>ISEP Cloud Lab - Amazon DCV Portal</title>
    ${cssFile ? `<link rel="stylesheet" href="/assets/${cssFile}" />` : ''}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/assets/${jsFile}"></script>
  </body>
</html>
`;
  fs.writeFileSync(path.join(distDir, 'index.html'), html, 'utf8');
}

if (isServe) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  writeIndexHtml('app.js', 'app.css');
  const { host, port } = await ctx.serve({ servedir: distDir, port: 5173 });
  console.log(`Frontend dev server running at http://${host}:${port}`);
} else {
  const result = await esbuild.build(buildOptions);
  const outputs = Object.keys(result.metafile.outputs).map((p) => path.basename(p));
  const jsFile = outputs.find((f) => f.endsWith('.js'));
  const cssFile = outputs.find((f) => f.endsWith('.css'));

  if (!jsFile) {
    throw new Error('esbuild produced no JS entry file');
  }
  writeIndexHtml(jsFile, cssFile);
  console.log(`Built frontend -> dist/index.html (${jsFile}, ${cssFile ?? 'no css'})`);
}
