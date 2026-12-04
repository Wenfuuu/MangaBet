import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAllowedImageUrl } from './imageHosts.ts';

const allowed = (raw: string) => isAllowedImageUrl(new URL(raw));

test('accepts the manga CDN and its rotating subdomains', () => {
	assert.equal(allowed('https://img-r1.2xstorage.com/a/1.webp'), true);
	assert.equal(allowed('https://imgs-9.2xstorage.com/a/1.webp'), true);
	assert.equal(allowed('https://storage.waitst.com/a.jpg'), true);
	assert.equal(allowed('https://www.mangabats.com/thumb.jpg'), true);
});

test('rejects other hosts, including lookalikes', () => {
	assert.equal(allowed('https://example.com/big.iso'), false);
	assert.equal(allowed('https://evil2xstorage.com/a.webp'), false);
	assert.equal(allowed('https://2xstorage.com.evil.net/a.webp'), false);
});

test('rejects non-http schemes', () => {
	assert.equal(allowed('ftp://img-r1.2xstorage.com/a.webp'), false);
});
