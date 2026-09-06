const esbuild = require('esbuild');
const path = require('node:path');
esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../frontend/editor-source.js')],
  outfile: path.join(__dirname, '../frontend/assets/editor.bundle.js'),
  bundle: true, format: 'esm', platform: 'browser', target: ['chrome110', 'safari16'],
  minify: true, legalComments: 'eof',
});
