import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { RELEASE_COMMANDS } from '../scripts/release-preflight.mjs';

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const publishWorkflow = await readFile(new URL('../.github/workflows/publish-npm.yml', import.meta.url), 'utf8');

test('package metadata exposes release artifacts and public entrypoints', () => {
  assert.equal(packageJson.name, '@kingsoftcloud/ksadk-web');
  assert.match(packageJson.version, /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
  assert.deepEqual(packageJson.publishConfig, { access: 'public' });
  assert.equal(packageJson.scripts['build:lib'], 'vite build --config vite.lib.config.ts && tsc -p tsconfig.lib.json && node scripts/a2ui-types.mjs');
  assert.equal(packageJson.scripts['build:demo'], 'VITE_DEMO_MODE=1 VITE_BASE_PATH=./ vite build --outDir dist-demo');
  assert.equal(packageJson.scripts['build:all'], 'npm run build:ksadk && npm run build:hosted && npm run build:demo && npm run build:lib');
  assert.equal(packageJson.scripts['test:node'], 'node --test tests/*.test.mjs');
  assert.equal(packageJson.scripts['release:provenance'], 'node scripts/release-provenance.mjs');
  assert.equal(packageJson.scripts['release:preflight'], 'node scripts/release-preflight.mjs');

  assert.deepEqual(Object.keys(packageJson.exports).sort(), [
    '.',
    './capabilities',
    './chat/composer',
    './chat/timeline',
    './components',
    './conversation',
    './file-preview',
    './hooks',
    './runtime',
    './styles',
    './teams',
    './teams/components',
    './teams/execution',
    './teams/styles',
    './types',
  ]);
  assert.equal(packageJson.exports['./runtime'].types, './dist-lib/public/runtime.d.ts');
  assert.equal(packageJson.exports['./runtime'].import, './dist-lib/runtime.js');
  assert.equal(packageJson.exports['./components'].types, './dist-lib/public/components.d.ts');
  assert.equal(packageJson.exports['./chat/timeline'].import, './dist-lib/chat-timeline.js');
  assert.equal(packageJson.exports['./chat/composer'].import, './dist-lib/chat-composer.js');
  assert.equal(packageJson.exports['./hooks'].import, './dist-lib/hooks.js');
  assert.equal(packageJson.exports['./conversation'].types, './dist-lib/public/conversation.d.ts');
  assert.equal(packageJson.exports['./conversation'].import, './dist-lib/conversation.js');
  assert.equal(packageJson.exports['./capabilities'].types, './dist-lib/public/capabilities.d.ts');
  assert.equal(packageJson.exports['./types'].types, './dist-lib/public/types.d.ts');
  assert.equal(packageJson.exports['./styles'], './dist-lib/styles.css');

  assert.ok(packageJson.files.includes('dist-lib'));
  assert.ok(packageJson.files.includes('dist-ksadk'));
  assert.ok(packageJson.files.includes('README.md'));
  assert.ok(packageJson.files.includes('CHANGELOG.md'));
  assert.ok(packageJson.files.includes('LICENSE'));
  assert.ok(packageJson.files.includes('RELEASE_PROVENANCE.json'));
  assert.ok(packageJson.files.includes('schemas'));
});

test('release checks build the library before testing SSR and exercise AG-UI', () => {
  const scripts = RELEASE_COMMANDS.map(([, args]) => args.join(' '));
  const build = scripts.indexOf('run build:all');
  assert.ok(build >= 0 && build < scripts.indexOf('run test:node'));
  assert.ok(scripts.includes('run test:e2e:agui'));
});

test('react is a peer dependency for hosted-ui consumers', () => {
  assert.equal(packageJson.peerDependencies.react, '^19.2.4');
  assert.equal(packageJson.peerDependencies['react-dom'], '^19.2.4');
  assert.equal(packageJson.devDependencies.react, '^19.2.4');
  assert.equal(packageJson.devDependencies['react-dom'], '^19.2.4');
  assert.equal(packageJson.dependencies.react, undefined);
  assert.equal(packageJson.dependencies['react-dom'], undefined);
});

test('npm publishing uses trusted publishing instead of repository tokens', () => {
  assert.match(publishWorkflow, /id-token:\s+write/);
  assert.match(publishWorkflow, /npm publish --access public --provenance/);
  assert.doesNotMatch(publishWorkflow, /NODE_AUTH_TOKEN|NPM_TOKEN/);
  assert.match(
    publishWorkflow,
    /actions\/checkout@v4\s+with:\s+fetch-depth:\s+0/,
  );
  assert.match(publishWorkflow, /playwright install --with-deps chromium/);
  assert.match(publishWorkflow, /npm run release:preflight/);
});

test('successful npm release automatically deploys the matching Pages bundle', () => {
  assert.match(publishWorkflow, /actions\/upload-pages-artifact@v3/);
  assert.match(publishWorkflow, /path:\s+dist-demo/);
  assert.match(publishWorkflow, /deploy-pages:\s*[\s\S]*needs:\s+publish/);
  assert.match(publishWorkflow, /pages:\s+write/);
  assert.match(publishWorkflow, /actions\/deploy-pages@v4/);
});
