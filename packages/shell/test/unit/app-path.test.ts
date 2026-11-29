import { afterEach, describe, expect, it, vi } from 'vitest';
import { appPath } from '../../src/app-path';

/**
 * The deployment base is the one thing separating a build served at the origin root from one served
 * under a repository path, and a full-document navigation that ignores it leaves the application.
 */
describe('appPath', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('leaves a root deployment untouched', () => {
    expect(appPath('/sign-in')).toBe('/sign-in');
    expect(appPath('/')).toBe('/');
  });

  it('mounts the path under a deployment base', () => {
    vi.stubEnv('BASE_URL', '/seamnex/');
    expect(appPath('/sign-in')).toBe('/seamnex/sign-in');
    expect(appPath('/')).toBe('/seamnex/');
  });
});
