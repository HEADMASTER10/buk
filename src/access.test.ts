import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  _resetAccessLogForTest,
  classifyClient,
  extractClientIp,
  getAccessLog,
  recordAccess,
} from './access.js';

function fakeReq(opts: {
  ip?: string;
  xff?: string;
  ua?: string;
  apiKey?: string;
  method?: string;
  url?: string;
} = {}) {
  const headers: Record<string, string> = {};
  if (opts.xff) headers['x-forwarded-for'] = opts.xff;
  if (opts.ua !== undefined) headers['user-agent'] = opts.ua;
  if (opts.apiKey) headers['x-api-key'] = opts.apiKey;
  return {
    headers,
    ip: opts.ip ?? '127.0.0.1',
    socket: { remoteAddress: opts.ip ?? '127.0.0.1' } as never,
    method: opts.method ?? 'GET',
    originalUrl: opts.url ?? '/api/me',
    path: opts.url ?? '/api/me',
  };
}

describe('Access Log — IP & Client Classification', () => {
  it('extracts client IP from X-Forwarded-For and strips IPv4-mapped IPv6 prefix', () => {
    assert.equal(
      extractClientIp(fakeReq({ xff: '203.0.113.42, 10.0.0.1', ip: '10.0.0.1' })),
      '203.0.113.42'
    );
    assert.equal(extractClientIp(fakeReq({ ip: '::ffff:198.51.100.7' })), '198.51.100.7');
    assert.equal(extractClientIp(fakeReq({ ip: '::1' })), '127.0.0.1');
  });

  it('classifies browsers vs API clients accurately', () => {
    const chromeMac = classifyClient(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    );
    assert.equal(chromeMac.channel, 'browser');
    assert.equal(chromeMac.client, 'Chrome 131 · macOS');

    const safariIphone = classifyClient(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
    );
    assert.equal(safariIphone.channel, 'browser');
    assert.equal(safariIphone.client, 'Safari 18 · iPhone');

    const curl = classifyClient('curl/8.5.0');
    assert.equal(curl.channel, 'api');
    assert.equal(curl.client, 'curl/8.5.0');

    const py = classifyClient('python-requests/2.32.3');
    assert.equal(py.channel, 'api');
    assert.equal(py.client, 'python-requests/2.32.3');

    const browserWithApiKey = classifyClient(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      { hasApiKey: true }
    );
    assert.equal(browserWithApiKey.channel, 'api');
    assert.equal(browserWithApiKey.client, 'Chrome 130 · Windows');

    const emptyUa = classifyClient('');
    assert.equal(emptyUa.channel, 'api');
  });
});

describe('Access Log — Recording, Throttling & Summary', () => {
  beforeEach(() => {
    _resetAccessLogForTest();
  });

  it('records browser logins, throttles repeated active-session visits, and tracks API & failed hits', () => {
    const browserReq = fakeReq({
      xff: '198.51.100.10',
      ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      method: 'POST',
      url: '/api/login',
    });

    const e1 = recordAccess({ event: 'login', user: 'alice', req: browserReq, details: 'Signed in' });
    assert.ok(e1);
    assert.equal(e1.channel, 'browser');
    assert.equal(e1.ip, '198.51.100.10');

    // First visit recorded, second immediate visit from same user+ip+browser throttled
    const v1 = recordAccess({ event: 'visit', user: 'alice', req: fakeReq({ xff: '198.51.100.10', ua: browserReq.headers['user-agent'] }) });
    const v2 = recordAccess({ event: 'visit', user: 'alice', req: fakeReq({ xff: '198.51.100.10', ua: browserReq.headers['user-agent'] }) });
    assert.ok(v1);
    assert.equal(v2, null);

    // API ingestion & failed login
    const apiEvt = recordAccess({
      event: 'api_ingest',
      user: 'ai-pipeline',
      req: fakeReq({ xff: '203.0.113.99', ua: 'python-requests/2.32.3', apiKey: 'secret', method: 'POST', url: '/api/ingest/entries' }),
      channel: 'api',
      details: 'Saved 3 entries',
    });
    assert.ok(apiEvt);

    const failEvt = recordAccess({
      event: 'failed_login',
      user: 'baduser',
      req: fakeReq({ xff: '203.0.113.55', ua: 'curl/8.5.0', method: 'POST', url: '/api/login' }),
      details: 'Invalid username or password',
    });
    assert.ok(failEvt);

    const log = getAccessLog(100);
    assert.equal(log.items.length, 4);
    assert.equal(log.summary.last24hBrowser, 2);
    assert.equal(log.summary.last24hApi, 2);
    assert.equal(log.summary.last24hFailed, 1);
    assert.equal(log.summary.uniqueIps24h, 3);
    assert.deepEqual(
      log.summary.users.map((u) => u.user).sort(),
      ['ai-pipeline', 'alice']
    );
  });
});
