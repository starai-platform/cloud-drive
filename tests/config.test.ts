import { describe, expect, it } from 'vitest';
import { loadConfig } from '../apps/api/src/config.js';

const production = {
  NODE_ENV: 'production',
  ADMIN_ORIGIN: 'https://drive.example.com',
  DOWNLOAD_ORIGIN: 'https://drive.example.com',
  COOKIE_SECURE: 'true',
};

describe('production download origins', () => {
  it('accepts one HTTPS origin for management and downloads', () => {
    const config = loadConfig(production);
    expect(config.adminOrigin).toBe(config.downloadOrigin);
    expect(config.cookieSecure).toBe(true);
  });
  it('retains separate HTTPS download hosts', () => {
    expect(loadConfig({ ...production, DOWNLOAD_ORIGIN: 'https://download.example.com' }).downloadOrigin).toBe('https://download.example.com');
  });
  it.each([
    { ADMIN_ORIGIN: 'http://drive.example.com' },
    { DOWNLOAD_ORIGIN: 'http://drive.example.com' },
    { COOKIE_SECURE: 'false' },
  ])('rejects insecure production configuration: %j', override => {
    expect(() => loadConfig({ ...production, ...override })).toThrow('Production requires HTTPS origins and Secure cookies');
  });
});
