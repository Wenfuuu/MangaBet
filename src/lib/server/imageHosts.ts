// The chapter page names its CDN at runtime (`var cdns`), so the exact subdomain
// rotates. Matching on the base domain keeps rotation working without leaving the
// proxy open to arbitrary URLs.
const ALLOWED_IMAGE_DOMAINS = ['2xstorage.com', 'waitst.com', 'mangabats.com'];

export function isAllowedImageUrl(url: URL): boolean {
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
	const host = url.hostname.toLowerCase();
	return ALLOWED_IMAGE_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}
