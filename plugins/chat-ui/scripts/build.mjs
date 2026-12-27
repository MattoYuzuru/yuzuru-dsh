import { build } from 'esbuild'
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const read = p => readFile(p, 'utf8')
const browser = { bundle: true, platform: 'browser', target: 'chrome120', minify: true, charset: 'utf8', legalComments: 'inline' }

await mkdir('assets/vendor', { recursive: true })

// 1. Prebuilt Mermaid vendor bundle (served lazily by host.js /api/chat-ui/vendor/mermaid.js)
const frame = await build({ ...browser, entryPoints: ['src/diagram-frame.js'], format: 'iife', write: false })
const mermaidEngine = await read('node_modules/mermaid/dist/mermaid.min.js') + '\n;' + frame.outputFiles[0].text
if (/<\/script/i.test(mermaidEngine)) throw Error('Unsafe embedded script terminator in mermaid vendor bundle')
await writeFile('assets/vendor/mermaid.js', mermaidEngine)

// 2. Prebuilt ECharts tree-shaken vendor bundle (served lazily by host.js /api/chat-ui/vendor/echarts.js)
await build({
  ...browser,
  entryPoints: ['scripts/echarts-vendor.js'],
  format: 'iife',
  outfile: 'assets/vendor/echarts.js',
})

// 3. Lightweight main plugin client bundle (<250 KB)
await build({
  ...browser,
  entryPoints: ['src/client.js'],
  external: ['react'],
  format: 'cjs',
  outfile: 'client.js',
  banner: {
    js: 'window.__ModuleLoader__.load({id:"@local/dsh-chat-ui",factory:function(require){var module={exports:{}},exports=module.exports;',
  },
  footer: {
    js: 'return module.exports;}});',
  },
})

const clientStat = await stat('client.js')
const maxClientBytes = 250 * 1024
if (clientStat.size >= maxClientBytes) {
  throw Error(`client.js bundle size ${clientStat.size} bytes exceeds ${maxClientBytes} bytes`)
}

// 4. Refresh THIRD_PARTY.txt notices
const notices = []
const lock = JSON.parse(await read('package-lock.json'))
for (const [folder, pkg] of Object.entries(lock.packages)) {
  if (!folder || !pkg.version || folder.includes('esbuild')) continue
  const files = await readdir(folder).catch(() => [])
  const licences = files.filter(n => /^(?:license|notice|copyright)(?:[.-]|$)/i.test(n))
  const texts = await Promise.all(licences.map(n => read(folder + '/' + n).catch(() => '')))
  notices.push([folder.replace(/^node_modules\//, ''), pkg.version, pkg.license, ...texts].join('\n'))
}
await writeFile('THIRD_PARTY.txt', notices.join('\n\n-----\n'))

console.log(`Built client.js (${(clientStat.size / 1024).toFixed(1)} KB) and assets/vendor/{mermaid,echarts}.js OK`)
