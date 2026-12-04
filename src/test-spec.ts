import type {TestSpec} from './contracts.js';

export const DEFAULT_TEST_TIMEOUT_MS = 900000;
export const MAX_SUITES = 20;

const MAX_SUITE_LENGTH = 200;
const SAFE_SUITE = /^[A-Za-z0-9_@./:=+-]+$/;

export function validateSuites(
  spec: TestSpec,
  suites: string[],
): {ok: true} | {ok: false; error: string} {
  if (suites.length === 0) {
    return {ok: false, error: 'no test suites given'};
  }
  if (suites.length > MAX_SUITES) {
    return {
      ok: false,
      error: `${suites.length} test suites given; at most ${MAX_SUITES} allowed`,
    };
  }
  const pattern = new RegExp(spec.suitePattern);
  for (const suite of suites) {
    if (suite.length > MAX_SUITE_LENGTH) {
      return {
        ok: false,
        error: `test suite ${JSON.stringify(suite)} is longer than ${MAX_SUITE_LENGTH} characters`,
      };
    }
    if (suite.startsWith('-')) {
      return {
        ok: false,
        error: `test suite ${JSON.stringify(suite)} must not start with -`,
      };
    }
    if (!SAFE_SUITE.test(suite)) {
      return {
        ok: false,
        error: `test suite ${JSON.stringify(suite)} contains characters outside ${SAFE_SUITE.source}`,
      };
    }
    const match = pattern.exec(suite);
    if (match === null || match[0] !== suite) {
      return {
        ok: false,
        error: `test suite ${JSON.stringify(suite)} does not match ${spec.suitePattern}`,
      };
    }
  }
  return {ok: true};
}

export function fillTestCommand(spec: TestSpec, suites: string[]): string {
  const item = spec.item ?? '{suite}';
  const filled = suites
    .map(suite => item.replaceAll('{suite}', () => suite))
    .join(spec.join ?? ',');
  return spec.command.replace('{suites}', () => filled);
}

export function testRunSlot(runId: string): string {
  return `factory_${runId.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;
}
