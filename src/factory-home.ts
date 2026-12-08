import path from 'node:path';
import {fileURLToPath} from 'node:url';

export type FactoryHomeSource = 'env' | 'default';

export interface FactoryHome {
  path: string;
  source: FactoryHomeSource;
}

/**
 * The package root of a module built to `build/src/<name>.js`: two levels up
 * from the module's folder.
 */
export function packageRootOf(moduleUrl: string): string {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..', '..');
}

/** factory's package root, from this module's place in `build/src`. */
export const PACKAGE_ROOT = packageRootOf(import.meta.url);

/**
 * FACTORY_HOME as given when it is set and not empty, else the package root.
 * Never the current directory: a host may start factory inside the target
 * repo.
 */
export function resolveFactoryHome(
  env: NodeJS.ProcessEnv = process.env,
  packageRoot: string = PACKAGE_ROOT,
): FactoryHome {
  const value = env.FACTORY_HOME;
  if (value !== undefined && value !== '') {
    return {path: value, source: 'env'};
  }
  return {path: packageRoot, source: 'default'};
}
