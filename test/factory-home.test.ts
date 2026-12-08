import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {
  PACKAGE_ROOT,
  packageRootOf,
  resolveFactoryHome,
} from '../src/factory-home.js';

const ROOT = '/opt/factory';

void test('uses FACTORY_HOME as given when it is set', () => {
  assert.deepEqual(resolveFactoryHome({FACTORY_HOME: '/srv/home'}, ROOT), {
    path: '/srv/home',
    source: 'env',
  });
  assert.deepEqual(resolveFactoryHome({FACTORY_HOME: 'rel/home'}, ROOT), {
    path: 'rel/home',
    source: 'env',
  });
});

void test('defaults to the package root when FACTORY_HOME is unset or empty', () => {
  const expected = {path: ROOT, source: 'default'};
  assert.deepEqual(resolveFactoryHome({}, ROOT), expected);
  assert.deepEqual(resolveFactoryHome({FACTORY_HOME: ''}, ROOT), expected);
});

void test('the default is never the current directory', () => {
  const home = resolveFactoryHome({}, ROOT);
  assert.notEqual(home.path, process.cwd());
});

void test('the package root is two levels up from build/src', () => {
  const url = pathToFileURL('/opt/factory/build/src/cli.js').href;
  assert.equal(packageRootOf(url), path.resolve('/opt/factory'));
});

void test('PACKAGE_ROOT is the folder that holds build/', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  assert.equal(PACKAGE_ROOT, path.resolve(testDir, '..', '..'));
  assert.deepEqual(resolveFactoryHome({}), {
    path: PACKAGE_ROOT,
    source: 'default',
  });
});
